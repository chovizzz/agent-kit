#!/usr/bin/env node
// KW7 7b 走通的三项检查(CONTRACT §21.9):纯判定供 vitest 用,命令行供 run.sh 在宿主或容器里跑。
//   needles  --root <目录> [--root …] [--exclude <目录> …]   合成凭据值零命中(M-DIST-WALK-NO-SECRET)。
//            待查的值从环境变量 KW_WALK_NEEDLES 读(多个值以换行分隔),不经参数、不打印;只打印命中数与命中文件路径。
//   cfneedles --root <目录> [--root …]
//            cf 场景的收尾扫描(§21.14 第 2 条):路径、链接目标与文件内容都查,待查值另加由 KW_OBJ_REAL_ADMIN
//            派生的对象签名值;只打印计数,出错只打印固定一行。
//   newfiles --list <文件> --allow <目录> [--allow …] [--ignore <路径> …]
//            起点标记之后新增的文件只落在许可目录下(M-DIST-WALK-HOME-DIFF);列表是 find 的输出,一行一个路径。
//   remote   --list <文件>   存放目录第一层只有发布产物与 setup 的三份记录。
//   claudeargv --list <文件> --config <kw.yaml>   假 claude 记下的参数(一行一个)恰为 INSTALL 的注册命令形状。
//   purged   --list <文件>   清除之后存放目录第一层恰为 owner 与撤销记录。
//   revoke   --id <编号> --rc <退出码> --out <文件> --err <文件>   撤销清除各步的退出码与输出;remote-purge 另带
//            --list <清除前的存放目录列表>(删除数由它定),status-purged 另带 --revoked-at <清除步输出的时间>。
//   since    --mark <文件> --root <目录> [--root …] [--exclude <目录> …]
//            列出 ctime 晚于标记文件的常规文件与符号链接,一行一个(newfiles 的输入)。不用容器里的 find:
//            busybox find 没有按 ctime 与文件比较的谓词,而 npm 解包把 mtime 设成 tgz 里的固定时间。
// 退出码:0 通过;1 有命中或违例;2 用法或读不到输入(读不到 = 拒,不当作零命中)。
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 字节里各待查值出现的总次数。空值或短于 12 字节的值 = 抛(太短的值会误报,也说明装配错了)。
 * @param {Uint8Array} bytes @param {readonly string[]} needles
 */
export function countNeedles(bytes, needles) {
  const hay = Buffer.from(bytes);
  let n = 0;
  for (const s of needles) {
    if (typeof s !== 'string' || Buffer.byteLength(s) < 12) throw new Error('walk-scan: needle');
    const nb = Buffer.from(s, 'utf8');
    // MUTATION-ANCHOR: M-DIST-WALK-NO-SECRET(不计数 / 只查首个值 -> 植入的合成凭据不判红)
    for (let at = hay.indexOf(nb); at >= 0; at = hay.indexOf(nb, at + 1)) n++;
  }
  return n;
}

/**
 * cf 场景的待查值再加上现场清理与 setup 实际使用的对象签名值 = 管理令牌值的 SHA-256(与
 * `object/cf-credentials.ts` 的派生同一口径)。只在本进程内存里算:不经 shell 变量、参数或文件。
 * 没有管理令牌 = 抛(扫不全 = 拒)。
 * @param {readonly string[]} needles @param {string | undefined} adminValue
 */
export function withDerivedNeedles(needles, adminValue) {
  if (adminValue === undefined || adminValue === '') throw new Error('walk-scan: derive');
  // MUTATION-ANCHOR: M-DIST-WALK-CF-DERIVED
  return [...needles, createHash('sha256').update(adminValue, 'utf8').digest('hex')];
}

/**
 * 目录树里的路径名、链接目标与常规文件内容里各待查值出现的总次数(不跟随链接)。读不全一律抛。
 * @param {string} root @param {readonly string[]} needles
 */
export function countInTree(root, needles) {
  let files = 0;
  let hits = 0;
  const walk = (/** @type {string} */ p) => {
    const st = lstatSync(p);
    hits += countNeedles(Buffer.from(p, 'utf8'), needles);
    if (st.isDirectory()) {
      for (const n of readdirSync(p)) walk(join(p, n));
      return;
    }
    files++;
    if (st.isSymbolicLink()) hits += countNeedles(Buffer.from(readlinkSync(p), 'utf8'), needles);
    else if (st.isFile()) hits += countNeedles(readFileSync(p), needles);
  };
  walk(root);
  return { files, hits };
}

const under = (/** @type {string} */ p, /** @type {string} */ dir) =>
  p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

/**
 * 新增文件里落在许可目录之外的(按路径前缀,逐段匹配:`/h/.kwx` 不算 `/h/.kw` 之下)。
 * @param {readonly string[]} paths @param {readonly string[]} allow @param {readonly string[]} [ignore]
 */
export function newFileProblems(paths, allow, ignore = []) {
  if (allow.some((d) => !d.startsWith('/') || d === '/')) throw new Error('walk-scan: allow');
  const out = [];
  for (const p of paths) {
    if (p === '' || ignore.includes(p)) continue;
    // MUTATION-ANCHOR: M-DIST-WALK-HOME-DIFF(放过许可目录外的新增文件 -> 写到 HOME 别处不判红)
    if (!allow.some((d) => under(p, d))) out.push(`outside:${p}`);
  }
  return out;
}

/** 存放目录第一层允许的名字(setup 的三份记录 + 发布存储的布局,CONTRACT §11.1 / §20.5)。 */
export const REMOTE_TOP = Object.freeze([
  'owner',
  'ready',
  'alloc.json',
  'current',
  'journal.jsonl',
  'releases',
  'leases',
]);

/** @param {readonly string[]} names 存放目录第一层的名字 */
export function remoteLayoutProblems(names) {
  const out = names.filter((n) => n !== '' && !REMOTE_TOP.includes(n)).map((n) => `foreign:${n}`);
  for (const must of ['owner', 'ready', 'current', 'releases'])
    if (!names.includes(must)) out.push(`missing:${must}`);
  return out;
}

/**
 * 假 `claude` 记下的参数须恰为 `mcp add --scope user kw-demo -- kw mcp --config <cfg>`(逐项相等,不多不少)。
 * @param {readonly string[]} argv @param {string} cfg
 */
export function claudeArgvProblems(argv, cfg) {
  const want = ['mcp', 'add', '--scope', 'user', 'kw-demo', '--', 'kw', 'mcp', '--config', cfg];
  const out = [];
  if (argv.length !== want.length) out.push(`argv_length:${argv.length}`);
  // MUTATION-ANCHOR: M-DIST-WALK-MCP-REGISTER(不逐项比 -> 子命令、名字或配置路径写错不判红)
  for (let i = 0; i < want.length; i++) if (argv[i] !== want[i]) out.push(`argv:${i}`);
  return out;
}

/** 清除之后存放目录第一层须恰为这两个名字(CONTRACT §20.19 第 3 条)。 */
export const PURGED_TOP = Object.freeze(['owner', 'revoked']);

/** @param {readonly string[]} names 清除之后存放目录第一层的名字 */
export function purgedLayoutProblems(names) {
  const out = names.filter((n) => n !== '' && !PURGED_TOP.includes(n)).map((n) => `left:${n}`);
  for (const must of PURGED_TOP) if (!names.includes(must)) out.push(`missing:${must}`);
  return out;
}

const isIsoTime = (/** @type {unknown} */ s) =>
  typeof s === 'string' &&
  Number.isFinite(Date.parse(s)) &&
  new Date(Date.parse(s)).toISOString() === s;

/** `kw status --remote` 的撤销前读数。 */
const NOT_REVOKED = '{"purge":"not_revoked"}\n';

/**
 * 撤销清除三步的期望(§20.19 第 6、7 条):退出码都是 0,stdout 逐字节相等。动态值由调用方给:
 * `deleted` = 清除前目录第一层除 `owner` 外的条目数;`revokedAt` = 清除步输出的时间(复查步须读回同一个)。
 * 缺给 = 抛(不放宽成任意值)。清除步自己的 `revoked_at` 只要求是 `toISOString` 形态。
 * @param {string} id @param {string} out
 * @param {{ deleted?: number, revokedAt?: string }} known
 * @returns {string | null} 期望的 stdout;null = 实际输出里取不出合规的动态值
 */
function revokeStdout(id, out, known) {
  if (id === 'status-remote') return NOT_REVOKED;
  if (id === 'status-purged') {
    if (!isIsoTime(known.revokedAt)) throw new Error('walk-scan: revoked-at');
    return `{"live_tokens":0,"purge":"purged","residue":0,"revoked_at":"${known.revokedAt}"}\n`;
  }
  const n = known.deleted;
  if (n === undefined || !Number.isSafeInteger(n) || n < 1) throw new Error('walk-scan: deleted');
  const at = /^revoked_at: (.+)$/m.exec(out)?.[1];
  if (!isIsoTime(at)) return null;
  return `purge: purged\nrevoked_at: ${at}\ntokens_revoked: 0\ndeleted: ${n}\nresidue: 0\nlive_tokens: 0\nwriters: locked\n`;
}

const REVOKE_STEPS = Object.freeze(['status-remote', 'remote-purge', 'status-purged']);

/**
 * @param {string} id @param {number} rc @param {string} out @param {string} err
 * @param {{ deleted?: number, revokedAt?: string }} [known]
 */
export function revokeProblems(id, rc, out, err, known = {}) {
  if (!REVOKE_STEPS.includes(id)) throw new Error('walk-scan: revoke step');
  const want = revokeStdout(id, out, known);
  const problems = [];
  if (rc !== 0) problems.push(`rc:${rc}`);
  // MUTATION-ANCHOR: M-DIST-WALK-PURGE-STATE(不核输出 -> 没删净、删除数不对、复查读回别的状态或时间也放过)
  if (out !== want) problems.push('stdout');
  // 三步都是成功路径:错误行一条都不许有
  if (err.split('\n').some((l) => l.startsWith('error: '))) problems.push('stderr');
  return problems;
}

/**
 * 目录树里 ctime 晚于 markNs 的常规文件与符号链接(不跟随链接;排除的目录整棵跳过)。
 * 遍历中消失的条目跳过;其余读错误一律抛(读不全 = 拒,不当作没有新文件)。
 * @param {string} root @param {bigint} markNs @param {readonly string[]} [exclude]
 */
export function changedSince(root, markNs, exclude = []) {
  /** @type {string[]} */
  const out = [];
  const gone = (/** @type {unknown} */ e) =>
    /** @type {{ code?: unknown }} */ (e)?.code === 'ENOENT';
  const walk = (/** @type {string} */ d) => {
    if (exclude.some((x) => under(d, x))) return;
    let names;
    try {
      names = readdirSync(d);
    } catch (e) {
      if (d !== root && gone(e)) return;
      throw e;
    }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try {
        st = lstatSync(p, { bigint: true });
      } catch (e) {
        if (gone(e)) continue;
        throw e;
      }
      if (st.isDirectory()) walk(p);
      // MUTATION-ANCHOR: M-DIST-WALK-SINCE(改比 mtime -> 解包出来的旧 mtime 文件漏列)
      else if ((st.isFile() || st.isSymbolicLink()) && st.ctimeNs > markNs) out.push(p);
    }
  };
  walk(root);
  return out;
}

/** 目录树里的常规文件(不跟随符号链接;排除的目录整棵跳过)。 */
function filesUnder(/** @type {string} */ root, /** @type {readonly string[]} */ exclude) {
  /** @type {string[]} */
  const out = [];
  const walk = (/** @type {string} */ d) => {
    if (exclude.some((x) => under(d, x))) return;
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(p);
    }
  };
  walk(root);
  return out;
}

/** @param {string[]} argv */
function main(argv) {
  const [verb, ...rest] = argv;
  /** @type {Record<string, string[]>} */
  const flags = {
    '--root': [],
    '--exclude': [],
    '--allow': [],
    '--ignore': [],
    '--list': [],
    '--mark': [],
    '--config': [],
    '--id': [],
    '--rc': [],
    '--out': [],
    '--err': [],
    '--revoked-at': [],
  };
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i];
    const v = rest[i + 1];
    if (!(k in flags) || v === undefined || v === '') {
      process.stderr.write('walk-scan: usage\n');
      return 2;
    }
    flags[k].push(v);
  }
  if (verb === 'needles') {
    const needles = (process.env['KW_WALK_NEEDLES'] ?? '').split('\n').filter((s) => s !== '');
    if (needles.length === 0 || flags['--root'].length === 0) {
      process.stderr.write('walk-scan: needles missing\n');
      return 2;
    }
    let hits = 0;
    let files = 0;
    for (const r of flags['--root'])
      for (const f of filesUnder(r, flags['--exclude'])) {
        files++;
        const n = countNeedles(readFileSync(f), needles);
        if (n > 0) process.stdout.write(`walk-scan: hit ${f}\n`);
        hits += n;
      }
    process.stdout.write(`walk-scan: needles files=${files} hits=${hits}\n`);
    return hits === 0 ? 0 : 1;
  }
  if (verb === 'cfneedles') {
    try {
      const given = (process.env['KW_WALK_NEEDLES'] ?? '').split('\n').filter((s) => s !== '');
      if (given.length === 0 || flags['--root'].length === 0) throw new Error('walk-scan: usage');
      const needles = withDerivedNeedles(given, process.env['KW_OBJ_REAL_ADMIN']);
      let files = 0;
      let hits = 0;
      for (const r of flags['--root']) {
        const c = countInTree(r, needles);
        files += c.files;
        hits += c.hits;
      }
      process.stdout.write(`walk-scan: cfneedles files=${files} hits=${hits}\n`);
      return hits === 0 ? 0 : 1;
    } catch {
      // 错误原文带路径,路径里可能就是待查值:只给固定一行
      process.stderr.write('walk-scan: cfneedles error\n');
      return 2;
    }
  }
  if (verb === 'since') {
    if (flags['--mark'].length !== 1 || flags['--root'].length === 0) {
      process.stderr.write('walk-scan: usage\n');
      return 2;
    }
    const markNs = lstatSync(flags['--mark'][0], { bigint: true }).ctimeNs;
    for (const r of flags['--root'])
      for (const p of changedSince(r, markNs, flags['--exclude'])) process.stdout.write(`${p}\n`);
    return 0;
  }
  if (verb === 'revoke') {
    const [id, rc, outFile, errFile] = ['--id', '--rc', '--out', '--err'].map((k) =>
      flags[k].length === 1 ? flags[k][0] : undefined,
    );
    if (id === undefined || rc === undefined || outFile === undefined || errFile === undefined) {
      process.stderr.write('walk-scan: usage\n');
      return 2;
    }
    const listFile = flags['--list'].length === 1 ? flags['--list'][0] : undefined;
    const problems = revokeProblems(
      id,
      Number(rc),
      readFileSync(outFile, 'utf8'),
      readFileSync(errFile, 'utf8'),
      {
        ...(listFile === undefined
          ? {}
          : {
              deleted: readFileSync(listFile, 'utf8')
                .split('\n')
                .filter((n) => n !== '' && n !== 'owner').length,
            }),
        ...(flags['--revoked-at'].length === 1 ? { revokedAt: flags['--revoked-at'][0] } : {}),
      },
    );
    for (const p of problems) process.stdout.write(`walk-scan: ${p}\n`);
    process.stdout.write(`walk-scan: revoke ${id} problems=${problems.length}\n`);
    return problems.length === 0 ? 0 : 1;
  }
  if (flags['--list'].length !== 1) {
    process.stderr.write('walk-scan: --list required\n');
    return 2;
  }
  const list = readFileSync(flags['--list'][0], 'utf8').split('\n');
  if (verb === 'claudeargv' && flags['--config'].length !== 1) {
    process.stderr.write('walk-scan: usage\n');
    return 2;
  }
  const problems =
    verb === 'claudeargv'
      ? claudeArgvProblems(list.at(-1) === '' ? list.slice(0, -1) : list, flags['--config'][0])
      : verb === 'newfiles'
        ? newFileProblems(list, flags['--allow'], flags['--ignore'])
        : verb === 'remote'
          ? remoteLayoutProblems(list)
          : verb === 'purged'
            ? purgedLayoutProblems(list)
            : null;
  if (problems === null) {
    process.stderr.write('walk-scan: usage\n');
    return 2;
  }
  for (const p of problems) process.stdout.write(`walk-scan: ${p}\n`);
  process.stdout.write(`walk-scan: ${verb} problems=${problems.length}\n`);
  return problems.length === 0 ? 0 : 1;
}

const isMain = (() => {
  try {
    return (
      process.argv[1] !== undefined &&
      fileURLToPath(import.meta.url) === realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
})();
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 2;
  }
}
