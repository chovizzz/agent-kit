/**
 * `scripts/release-tag.mjs` 的真实端口(docs/contracts.md W0-44 第 12 条):git、临时 worktree、构建与验收闸运行器。
 * 核心(release-tag-core.mjs)只依赖端口形状,不 import 这里;只有 CLI 壳在组装处把它们接上。
 *
 * 不提供**验收记录取数口**:全量 PASS 记录的来源由 W10b 交付,这里没有默认实现(无口即拒,不得默认放行)。
 * 所有子进程只经显式传入的 env,不隐式继承进程环境;`scrubEnv` 只转发白名单变量(不转发 NPM_TOKEN / NODE_AUTH_TOKEN 等发布凭据)。
 * 这只保证「不转发这些变量」,不声称隔离了由 HOME 读取的 npm / git 配置文件。
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { verifyWorktreeBinding } from './release-tree-binding.mjs';

const ENV_ALLOW = /^(PATH|HOME|LANG|TZ|TMPDIR|LC_[A-Z_]+)$/;

/** 白名单环境:只留 PATH / HOME / LANG / TZ / TMPDIR / LC_*。其余(含任何令牌类变量)一律不转发 */
export function scrubEnv(parentEnv) {
  const out = {};
  if (parentEnv === null || typeof parentEnv !== 'object') return out;
  for (const [k, v] of Object.entries(parentEnv)) {
    if (ENV_ALLOW.test(k) && typeof v === 'string') out[k] = v;
  }
  return out;
}

/** 给 git 端口的环境:在 {@link scrubEnv} 之上多转发 SSH_AUTH_SOCK(推送 tag 要用调用者自己的 ssh 代理) */
export function gitEnv(parentEnv) {
  const out = scrubEnv(parentEnv);
  const sock = parentEnv?.SSH_AUTH_SOCK;
  if (typeof sock === 'string') out.SSH_AUTH_SOCK = sock;
  return out;
}

/** 同步执行(不经 shell)。启动失败 / 被信号杀 / 超时都体现在返回值里,不抛 */
export function defaultExec(cmd, args, opts) {
  const r = spawnSync(cmd, [...args], {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    shell: false,
    timeout: opts.timeoutMs ?? 3_600_000,
    maxBuffer: 64 * 1024 * 1024,
    ...(typeof opts.input === 'string' ? { input: opts.input } : {}),
  });
  return {
    status: r.status,
    signal: r.signal ?? null,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error === undefined ? undefined : String(r.error.message ?? r.error),
  };
}

/** 条目是否存在(lstat,不跟随符号链接;任何类型都算)。只有 ENOENT 才是「不存在」,其它错误抛(fail-closed) */
function defaultLstatExists(p) {
  try {
    lstatSync(p);
    return true;
  } catch (e) {
    if (e?.code === 'ENOENT') return false;
    throw e;
  }
}
const ok = (r) => r.status === 0 && r.signal === null && r.error === undefined;
const first = (s) => String(s ?? '').split('\n')[0];
const HEX40 = /^[0-9a-f]{40}$/;
/**
 * 所有 git 子进程都禁用对象替换(refs/replace/*):替换对象会让「判祖先 / 检出 / 闸」读到与 sha 不符的历史或树,
 * 而 `HEAD === sha` 的字符串比较发现不了。linked worktree 与原仓库共享这些 ref,所以在环境里统一关掉。
 */
const noReplace = (env) => ({ ...env, GIT_NO_REPLACE_OBJECTS: '1' });
/** URL 重写类拒绝:带稳定码,核心据此报 TAG_URL_REWRITE(而不是笼统的 NOT_ON_MAIN / EXISTS) */
const rewriteError = (why) =>
  Object.assign(new Error(`TAG_URL_REWRITE: ${why}`), { code: 'TAG_URL_REWRITE' });
const errText = (e) => {
  try {
    return String(e?.message ?? e).split('\n')[0];
  } catch {
    return '(无法格式化的错误)';
  }
};

/**
 * git 端口。`createTag` 返回本次所建 tag 对象 id(并核对它剥到的提交就是 sha);`pushTag(tag, objectId)` 按**该对象 id** 推到
 * `refs/tags/<tag>`(不在推送时重新解析可变 ref),显式 refspec、`--no-follow-tags`、永不 force;`deleteLocalTag(tag, objectId)`
 * 只在 ref 仍指向该对象时删除(并发改动不误删)。`sign` 缺省 true(官方 tag 签名);仅测试用临时仓库传 false。
 * 读(fetch / ls-remote)与写(push)必须是同一个远端端点:`origin` 的取数 URL 与推送 URL 各恰一个且逐字相同,否则抛;
 * 该 URL 在本端口实例内**只解析并固定一次**(一次发布 = 一个实例),此后 fetch / ls-remote / push 都直接用这个 URL,
 * 不再按可变的 `origin` 名解析;中途 `origin` 被改指别处 = 拒。
 * 祖先判定前拒绝带 `info/grafts` 的仓库(graft 能改写 merge-base 看到的父链,与禁用 refs/replace 同一类风险)。
 * **残余(如实登记)**:`createTag` 之后到读取 ref 之间,同一用户的本地进程若并发改写同名 ref,端口只能核对「读到的对象剥到的提交 = sha」
 * 并按对象 id 推送 / 条件回滚,不能证明读到的就是本次所建对象(签名 tag 无法脱离 ref 名预先生成);这属于本地信任域内的并发,不在本脚本防御范围。
 */
export function createGitPort({
  repoRoot,
  env: baseEnv,
  exec = defaultExec,
  sign = true,
  pathExists = existsSync,
  lstatExists = defaultLstatExists,
}) {
  const env = noReplace(baseEnv);
  const git = (...a) => exec('git', a, { cwd: repoRoot, env, timeoutMs: 120_000 });
  const must = (r, what) => {
    if (!ok(r)) throw new Error(`${what}: ${first(r.stderr) || r.error || `exit ${r.status}`}`);
    return r.stdout;
  };
  /** origin 的读端与写端必须恰各一个且相同(pushurl / 多 url 会让「远端没有该 tag」只在读端成立);首次解析后固定,返回该 URL */
  let pinned;
  const isNick = (v) => !v.includes('/') && v !== '.' && v !== '..';
  const legacyRemoteProblem = (name) => {
    for (const sub of ['remotes', 'branches']) {
      // 只去掉 git 追加的那一个换行,不 trim:名字里的首尾空白是路径的一部分
      // 读取失败(rev-parse 失败 / lstat 抛出非 ENOENT)与「找到登记项」同族:统一报 TAG_URL_REWRITE(不落到别的稳定码)
      let found;
      try {
        const gp = must(
          git('rev-parse', '--git-path', `${sub}/${name}`),
          'git rev-parse --git-path',
        ).replace(/\n$/, '');
        if (gp === '') throw new Error('无法定位旧式 remote 登记目录');
        // lstat(不跟随符号链接):任何类型的条目(文件 / 目录 / 悬空链接)都算存在;读不出(非 ENOENT)也拒
        found = lstatExists(path.resolve(repoRoot, gp));
      } catch (e) {
        throw rewriteError(`无法确认没有旧式 remote 定义 ${sub}/${name}:${errText(e)}`);
      }
      if (found) {
        throw rewriteError(`存在旧式 remote 定义 ${sub}/${name}:git 会按名字解析它,拒绝`);
      }
    }
  };
  const endpoint = () => {
    // URL 重写(url.*.insteadOf / pushInsteadOf,任何作用域)会让「get-url 看到的」与「fetch / ls-remote / push 实际连的」脱钩
    // (位置参数 URL 在每条命令里还会被再重写一次,读写规则可以不同):任何重写配置都拒;读不出配置也拒(只有明确的「没有」才放行)
    const rw = git('config', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$');
    if (!(rw.status === 1 && rw.signal === null && rw.error === undefined && rw.stdout === '')) {
      throw rewriteError(
        ok(rw)
          ? '发现 url.*.insteadOf / pushInsteadOf 重写配置:拒绝(读写端点可能被分别改写)'
          : `无法确认没有 URL 重写配置:${first(rw.stderr) || rw.error || `exit ${rw.status}`}`,
      );
    }
    // 旧式 remote 定义($GIT_DIR/remotes/<名> 与 branches/<名>,任何文件类型,含悬空符号链接)不一定出现在 `git remote` 列表里,
    // 却仍会被 git 按名字解析:origin 本身一旦有这类登记就拒;
    legacyRemoteProblem('origin');
    // 原始配置值:`config -z` 按 NUL 切分、不经任何行处理;恰一条,与 get-url 的输出逐字节相等才放行(不比较有损解码后的字符串)
    const rawCfg = git('config', '-z', '--get-all', 'remote.origin.url');
    if (!ok(rawCfg) || !rawCfg.stdout.endsWith('\0')) {
      throw rewriteError(
        `无法读取 remote.origin.url 的原始配置值(或没有显式 url):拒绝:${first(rawCfg.stderr) || rawCfg.error || `exit ${rawCfg.status}`}`,
      );
    }
    const rawEntries = rawCfg.stdout.slice(0, -1).split('\0');
    const raw = rawEntries[0];
    // 值不能无损传回 git(非 UTF-8 字节解码后成 U+FFFD)、含控制字符 / 换行、为空、不止一条(含 include 进来的)一律拒
    if (
      rawEntries.length !== 1 ||
      raw === '' ||
      /[\p{Cc}\u2028\u2029]/u.test(raw) ||
      raw.includes('\uFFFD')
    ) {
      throw rewriteError(
        'origin 的原始 url 配置不是单一、无控制字符、可无损传回 git 的值(多条 / 空值 / 控制字符 / 非 UTF-8):拒绝',
      );
    }
    const fetchUrls = must(git('remote', 'get-url', '--all', 'origin'), 'git remote get-url');
    const pushUrls = must(
      git('remote', 'get-url', '--all', '--push', 'origin'),
      'git remote get-url --push',
    );
    if (fetchUrls !== `${raw}\n` || pushUrls !== `${raw}\n`) {
      throw rewriteError('origin 的读端 / 写端 URL 与原始配置值不逐字节相等:拒绝');
    }
    const f = [raw];
    // 显式 pushurl 一律拒(即使与读端相同):只有明确的「没有」才放行
    const pu = git('config', '--get-all', 'remote.origin.pushurl');
    if (!(pu.status === 1 && pu.signal === null && pu.error === undefined && pu.stdout === '')) {
      throw new Error('origin 配置了显式 pushurl(或无法确认没有):拒绝');
    }
    if (pinned !== undefined && pinned !== f[0]) {
      throw new Error('origin 在本次发布中途改指了别的端点:拒绝');
    }
    // 位置参数形式的 URL 若恰好与某个 remote 同名,git 会把它当 remote 名解析(到另一个端点):歧义,拒绝
    const names = must(git('remote'), 'git remote')
      .split('\n')
      .filter((l) => l !== '');
    if (names.includes(f[0])) {
      throw new Error('origin 的 URL 与某个 remote 同名,git 会把它当 remote 名解析:歧义,拒绝');
    }
    // 同理:URL 若恰与某个旧式 remote 名相同(git 只对「像名字」的参数查旧式定义)
    if (isNick(f[0])) legacyRemoteProblem(f[0]);
    pinned = f[0];
    return pinned;
  };
  /**
   * ref 是否存在:'exists'(解析出对象)/ 'absent'(明确不存在)/ 抛(无法确认)。
   * rev-parse 退出 1 既可能是「没有这个 ref」,也可能是 ref 坏了 / 是悬空符号 ref(此时 git 会在 stderr 给 warning):
   * 只有「退出 1 且 stderr 为空」才算明确不存在,其余一律不当作不存在
   */
  const refState = (ref) => {
    const v = git('rev-parse', '--verify', '--quiet', ref);
    if (ok(v)) return 'exists';
    if (v.status === 1 && v.signal === null && v.error === undefined && v.stderr.trim() === '') {
      return 'absent';
    }
    throw new Error(
      `无法确认 ref ${ref} 是否存在:${first(v.stderr) || v.error || `exit ${v.status}`}`,
    );
  };
  /** 私有 ref 的删除必须确认生效:删除命令本身失败 = 抛(不再忽略其结果),删后还要「明确不存在」 */
  const dropRef = (ref) => {
    must(git('update-ref', '--no-deref', '-d', ref), `git update-ref -d ${ref}`);
    if (refState(ref) !== 'absent') throw new Error(`私有 ref ${ref} 删除未生效`);
  };
  /**
   * 条件删除一个本地 ref:只有它**不是符号 ref**且当前值恰为 `old` 才删,且删除本身不解引用。
   * ①先 `symbolic-ref --quiet`:是符号 ref(退出 0)或读不出(退出非 1 / 有 stderr)即抛,绝不动它指向的目标;
   * ②再用 `update-ref --no-deref --stdin` 事务(start / delete <ref> <old> / prepare / commit)原子核对旧值并删除,
   *   `--no-deref` 保证即使 ①②之间 ref 被换成符号 ref,被删的也只是该 ref 自身而不是它指向的 tag;
   * ③删后必须「明确不存在」,否则抛。
   */
  const deleteRefIfIs = (ref, old) => {
    if (!HEX40.test(old) || /[\u0000-\u0020\u007f]/.test(ref)) {
      throw new Error('条件删除 ref:参数格式异常');
    }
    const sym = git('symbolic-ref', '--quiet', ref);
    if (ok(sym)) throw new Error(`ref ${ref} 是符号 ref:拒绝删除`);
    if (
      sym.status !== 1 ||
      sym.signal !== null ||
      sym.error !== undefined ||
      sym.stderr.trim() !== ''
    ) {
      throw new Error(
        `无法确认 ref ${ref} 不是符号 ref:${first(sym.stderr) || sym.error || `exit ${sym.status}`}`,
      );
    }
    must(
      exec('git', ['update-ref', '--no-deref', '--stdin'], {
        cwd: repoRoot,
        env,
        timeoutMs: 120_000,
        input: `start\ndelete ${ref} ${old}\nprepare\ncommit\n`,
      }),
      `git update-ref -d ${ref}`,
    );
    if (refState(ref) !== 'absent') throw new Error(`ref ${ref} 删除未生效`);
  };
  return {
    resolveCommit(rev) {
      const r = git('rev-parse', '--verify', '--quiet', `${rev}^{commit}`);
      if (!ok(r)) return undefined;
      const v = r.stdout.trim();
      return /^[0-9a-f]{40}$/.test(v) ? v : undefined;
    },
    /**
     * 把远端 main fetch 到**本次调用独占**的私有 ref(不经共享的 refs/remotes/origin/main),读出提交值后立刻删除该 ref,
     * 再对该值判祖先;fetch 失败 / 读不出即抛。强制更新(`+`),所以主干被改写后按改写后的值判
     */
    isAncestorOfMain(sha) {
      const url = endpoint();
      const gp = must(
        git('rev-parse', '--git-path', 'info/grafts'),
        'git rev-parse --git-path',
      ).trim();
      if (gp !== '' && pathExists(path.resolve(repoRoot, gp))) {
        throw new Error('仓库带 info/grafts(会改写父链):拒绝判祖先');
      }
      const ref = `refs/release-tag/main-${randomUUID()}`;
      let tip;
      try {
        // 只带显式私有 refspec;`--no-prune --no-prune-tags`(命令行优先于 fetch.prune / fetch.pruneTags / remote.<n>.prune*,
        // 覆盖全部配置作用域)保证这次 fetch 不会增删本地任何 tag / 分支。`--no-prune-tags` 需 git >= 2.17
        must(
          git(
            'fetch',
            '--no-tags',
            '--no-prune',
            '--no-prune-tags',
            '--no-recurse-submodules',
            url,
            `+refs/heads/main:${ref}`,
          ),
          'git fetch main',
        );
        tip = must(
          git('rev-parse', '--verify', `${ref}^{commit}`),
          'git rev-parse fetched main',
        ).trim();
      } finally {
        dropRef(ref);
      }
      if (!HEX40.test(tip)) throw new Error('fetch 到的 main 不是 40 位提交');
      const r = git('merge-base', '--is-ancestor', sha, tip);
      if (r.status === 0 && ok(r)) return true;
      if (r.status === 1 && r.signal === null && r.error === undefined) return false;
      throw new Error(`git merge-base --is-ancestor: ${first(r.stderr) || r.error}`);
    },
    /** 本地 ref 存在,或远端 ls-remote 命中 = true;两处都确认不存在 = false;任何读失败抛(不等于「不存在」) */
    tagExists(tag) {
      const url = endpoint();
      if (refState(`refs/tags/${tag}`) === 'exists') return true;
      const remote = git('ls-remote', '--exit-code', '--tags', url, `refs/tags/${tag}`);
      if (ok(remote)) return true;
      if (remote.status === 2 && remote.signal === null && remote.error === undefined) return false;
      throw new Error(`git ls-remote: ${first(remote.stderr) || remote.error || remote.status}`);
    },
    createTag(tag, sha) {
      must(git('tag', sign ? '-s' : '-a', '-m', `agent-kit ${tag.slice(1)}`, tag, sha), 'git tag');
      const id = must(git('rev-parse', '--verify', `refs/tags/${tag}`), 'git rev-parse tag').trim();
      const pr = git('rev-parse', '--verify', `${id}^{commit}`);
      const peeled = ok(pr) ? pr.stdout.trim() : '';
      if (!HEX40.test(id) || peeled !== sha) {
        // ref 在创建与读取之间被换掉:只在仍是刚读到的对象时才删,然后拒绝
        let cleanup = '';
        try {
          deleteRefIfIs(`refs/tags/${tag}`, id);
        } catch (e) {
          cleanup = `;清理也失败:${errText(e)}`;
        }
        throw new Error(`刚创建的 tag 没有指向待打提交(ref 被并发改动?)${cleanup}`);
      }
      return id;
    },
    pushTag(tag, objectId) {
      if (typeof objectId !== 'string' || !HEX40.test(objectId)) {
        throw new Error('pushTag 需要本次创建的 tag 对象 id');
      }
      const url = endpoint();
      // --recurse-submodules=no:继承的 push.recurseSubmodules=only 会让 git 跳过主仓库的 ref 更新却退出 0
      must(
        git(
          'push',
          '--no-follow-tags',
          '--recurse-submodules=no',
          url,
          `${objectId}:refs/tags/${tag}`,
        ),
        'git push tag',
      );
      // 推后再复核一次端点(push 期间本地 hook 可能改了配置,下一条 git 命令会重新应用重写 / remote 名解析):
      // 复核失败 = 推送已执行、结果未知,必须是不带 TAG_URL_REWRITE 码的普通错(否则核心会当作「未发起推送」)
      try {
        endpoint();
      } catch (e) {
        throw new Error(`推送已执行,但推后复核端点失败(远端结果未知):${errText(e)}`);
      }
      // 推后核远端:目标 tag 必须存在且指向本次对象 id;退出码 0 不等于远端真收到(不符 = 抛,核心报推送失败,不报 pushed)
      const seen = must(
        git('ls-remote', '--refs', url, `refs/tags/${tag}`),
        'git ls-remote(推后核对)',
      );
      const hit = seen
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => l.split('\t'))
        .filter((f) => f[1] === `refs/tags/${tag}` || f.length !== 2);
      // 命中行必须恰两个字段 <id>\t<ref>(多余字段 = 格式异常,拒)
      if (hit.length !== 1 || hit[0].length !== 2 || hit[0][0] !== objectId) {
        throw new Error(
          `推送后远端没有指向 ${objectId} 的 refs/tags/${tag}(推送退出 0 但远端结果不符)`,
        );
      }
    },
    deleteLocalTag(tag, objectId) {
      deleteRefIfIs(`refs/tags/${tag}`, objectId);
    },
  };
}

/**
 * worktree 端口:`add` 在新建临时目录里 `git worktree add --detach`;**add 失败时自行回收部分产物**(目录与登记项),
 * 返回后由核心负责 `remove`。`remove` 清理登记项与目录,任一步失败即抛(核心据此拒绝)。
 */
export function createWorktreePort({
  repoRoot,
  env: baseEnv,
  exec = defaultExec,
  makeTmp = (prefix) => mkdtempSync(path.join(tmpdir(), prefix)),
  removeTmp = (dir) => rmSync(dir, { recursive: true, force: true }),
}) {
  const env = noReplace(baseEnv);
  const git = (...a) => exec('git', a, { cwd: repoRoot, env, timeoutMs: 600_000 });
  const owned = new Map();
  return {
    add(sha) {
      const parent = makeTmp('release-tag-');
      const dir = path.join(parent, 'wt');
      let r;
      try {
        r = git('worktree', 'add', '--detach', dir, sha);
      } catch (e) {
        r = { status: null, signal: null, stdout: '', stderr: '', error: errText(e) };
      }
      if (!ok(r)) {
        // 只回收本次的目录与登记项(不做仓库级 prune,避免动到别人的条目);回收失败的诊断并入主错误
        const diag = [];
        try {
          // 归属按规范化后的**完整路径**认(临时父目录经 realpath 后与 git 记的路径一致),不是 basename 后缀
          const mine = new Set([path.resolve(dir)]);
          try {
            mine.add(path.join(realpathSync(parent), 'wt'));
          } catch {
            // 父目录已不存在:只剩 resolve 后的路径
          }
          const find = () => {
            // -z:路径不加引号、以 NUL 分隔;一条登记项的字段在 'worktree <路径>' 之后到下一个 'worktree ' 之前
            const list = git('worktree', 'list', '--porcelain', '-z');
            if (!ok(list)) return undefined;
            return list.stdout
              .split('\0')
              .some((l) => l.startsWith('worktree ') && mine.has(l.slice('worktree '.length)));
          };
          const before = find();
          if (before === undefined) diag.push('无法确认登记项是否已回收(worktree list 读取失败)');
          else if (before) {
            // 初始化中断会留下带锁的登记项:单个 --force 删不掉,先解锁(没锁则 unlock 失败,忽略),再 --force --force
            git('worktree', 'unlock', dir);
            const rm = git('worktree', 'remove', '--force', '--force', dir);
            if (!ok(rm)) diag.push(`登记项未清掉:${first(rm.stderr) || rm.error || rm.status}`);
            if (find() !== false) diag.push('登记项仍在(或无法再次确认):需人工 git worktree 处理');
          }
        } catch (e) {
          diag.push(errText(e));
        }
        try {
          removeTmp(parent);
        } catch (e) {
          diag.push(`目录回收失败:${errText(e)}`);
        }
        throw new Error(
          `git worktree add: ${first(r.stderr) || r.error || `exit ${r.status}`}${diag.length > 0 ? `;${diag.join(';')}` : ''}`,
        );
      }
      owned.set(dir, parent);
      return dir;
    },
    remove(dir) {
      const parent = owned.get(dir);
      if (parent === undefined) throw new Error('不是本端口所建的 worktree');
      const r = git('worktree', 'remove', '--force', dir);
      if (!ok(r)) throw new Error(`git worktree remove: ${first(r.stderr) || r.error}`);
      removeTmp(parent);
      owned.delete(dir);
    },
  };
}

/** 闸的后半段(pack 之后):不清理 packDir(由调用方负责,保证清理失败不盖主失败) */
function packAndCheck(sh, packDir, tag, headSha, listTgz) {
  const pack = sh('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir]);
  if (!ok(pack)) return { stage: 'build_failed', headSha, detail: 'npm pack 失败' };
  const tgzs = listTgz(packDir);
  if (tgzs.length !== 1) return { stage: 'gate_red', headSha, detail: 'pack 目录不是恰好一个 tgz' };
  const tgz = path.join(packDir, tgzs[0]);
  const dg = sh('node', ['scripts/tgz-digest.mjs', 'print', tgz]);
  const digest = ok(dg) ? dg.stdout.trim() : '';
  if (!/^[0-9a-f]{64}$/.test(digest))
    return { stage: 'gate_red', headSha, detail: '摘要不是 64 位小写十六进制' };
  if (!ok(sh('node', ['scripts/check-release-tgz.mjs', tgz, '--tag', tag, '--sha256', digest]))) {
    return { stage: 'gate_red', headSha, detail: 'check-release-tgz 未过' };
  }
  if (!ok(sh('node', ['scripts/tgz-digest.mjs', 'verify', tgz, digest]))) {
    return { stage: 'gate_red', headSha, detail: '摘要复核未过' };
  }
  return { stage: 'passed', headSha };
}

/**
 * 在 worktree 里跑「同一道闸」(与 release.yml 的「Pack and gate」同一组脚本与参数,但**不声称与 CI 等价**:
 * CI 在 tag 触发后会独立重建并再跑一次,发布前另有摘要复核步)。脚本取自 worktree 里被打 tag 的那个提交自己的闸;
 * 旧提交没有这些脚本则对应步骤失败即拒。
 * 返回判别字段 `stage`:'passed' | 'dirty' | 'sha_mismatch' | 'build_failed' | 'gate_red'。每个步骤要求退出码 0、无信号、无启动错误。
 */
export function createGateRunner({
  env: baseEnv,
  exec = defaultExec,
  makeTmp = (prefix) => mkdtempSync(path.join(tmpdir(), prefix)),
  removeTmp = (dir) => rmSync(dir, { recursive: true, force: true }),
  listTgz = (dir) => readdirSync(dir).filter((f) => f.endsWith('.tgz')),
  verifyTree = verifyWorktreeBinding,
}) {
  const env = noReplace(baseEnv);
  return {
    run({ dir, tag, sha }) {
      const sh = (cmd, args) => exec(cmd, args, { cwd: dir, env });
      const st = sh('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
      if (!ok(st)) return { stage: 'gate_red', headSha: '', detail: 'git status 失败' };
      if (st.stdout !== '') return { stage: 'dirty', headSha: '', detail: 'worktree 不干净' };
      const head = sh('git', ['rev-parse', 'HEAD']);
      if (!ok(head)) return { stage: 'gate_red', headSha: '', detail: 'git rev-parse HEAD 失败' };
      const headSha = head.stdout.trim();
      if (headSha !== sha)
        return { stage: 'sha_mismatch', headSha, detail: '检出 SHA 与待打 SHA 不符' };
      // 完整检出 + 闸脚本绑定到目标提交的 blob(release-tree-binding.mjs):构建前核一次,构建后、跑闸前再核一次
      const bind = () => {
        const why = verifyTree({ dir, sha, exec, env });
        return why === undefined ? undefined : { stage: 'gate_red', headSha, detail: why };
      };
      const bound0 = bind();
      if (bound0 !== undefined) return bound0;
      const build = [
        ['pnpm', ['install', '--frozen-lockfile', '--ignore-scripts']],
        ['pnpm', ['run', 'build']],
        ['node', ['scripts/build-payload.mjs']],
      ];
      for (const [c, a] of build) {
        if (!ok(sh(c, a)))
          return { stage: 'build_failed', headSha, detail: `${c} ${a.join(' ')} 失败` };
      }
      const bound1 = bind();
      if (bound1 !== undefined) return bound1;
      if (!ok(sh('node', ['scripts/check-publish.mjs', '--tag', tag]))) {
        return { stage: 'gate_red', headSha, detail: 'check-publish 未过' };
      }
      const packDir = makeTmp('release-tag-pack-');
      let res;
      let thrown;
      let threw = false;
      try {
        res = packAndCheck(sh, packDir, tag, headSha, listTgz);
      } catch (e) {
        threw = true;
        thrown = e;
      }
      // 清理失败不得覆盖已形成的主失败(保留原阶段码,附清理诊断);原本全过则因清理失败而拒
      let cleanup;
      try {
        removeTmp(packDir);
      } catch (e) {
        cleanup = `pack 目录清理失败:${errText(e)}`;
      }
      if (threw) {
        if (cleanup !== undefined && thrown instanceof Error) thrown.message += `;${cleanup}`;
        throw thrown;
      }
      if (cleanup === undefined) return res;
      if (res.stage === 'passed') return { stage: 'gate_red', headSha, detail: cleanup };
      return { ...res, detail: `${res.detail ?? ''};${cleanup}` };
    },
  };
}

/** CLI 壳的组装:git / worktree / gate 的真实端口;**不含 acceptance**(无口即拒) */
export function createLocalPorts({ repoRoot, parentEnv, exec = defaultExec, gateIo = {} }) {
  const genv = gitEnv(parentEnv);
  const benv = scrubEnv(parentEnv);
  return {
    git: createGitPort({ repoRoot, env: genv, exec }),
    worktree: createWorktreePort({ repoRoot, env: genv, exec }),
    // gateIo:闸里读 tgz 列表 / 建清临时目录的注入口(只给测试用,让同一个组装能在假 exec 下跑到 passed)
    gate: createGateRunner({ env: benv, exec, ...gateIo }),
  };
}
