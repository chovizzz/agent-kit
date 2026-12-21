/**
 * 发版闸的检出核验(docs/contracts.md W0-44 第 15 条):`git status` 干净 + `HEAD === sha` 并不证明「Node 将要执行的闸脚本就是该提交里的内容」。
 * 本模块在闸运行器起任何构建 / 闸命令之前核对两件事,任何一项不过或读不出都返回一条原因(fail-closed;只有返回 undefined 才算通过):
 * ① 完整检出:`git worktree add` 会继承源 worktree 的 sparse-checkout,被省略的跟踪文件(例如提交根目录的 RELEASE_FREEZE)既不让
 *    `git status` 报脏、HEAD 也仍等于目标 sha。所以拒绝启用了 core.sparseCheckout 的检出,拒绝任何索引条目带 skip-worktree / assume-unchanged 等
 *    非常规标志(`ls-files -v` 首字符不是 H),并要求索引文件名集合与目标提交的树逐项相同。
 * ② 闸脚本绑定 blob:被执行的闸入口、它们静态 import 的本地模块(传递闭包)与 scripts/lib 下全部文件,在目标提交的树里必须是普通 blob
 *    (mode 100644 / 100755,不是符号链接 / 子模块 / 目录);磁盘上它必须是只有一个硬链接的普通文件,真实路径恰等于「检出根真实路径 + 相对路径」
 *    (任何一级符号链接都会让它不等),且文件字节的 git blob 哈希恰等于树里记的对象 id(未提交的改动、过滤器改写都会不等)。
 * 读取经 O_NOFOLLOW 打开的同一个文件描述符做 fstat 与读字节,不在「检查」与「读取」之间重新按路径解析。
 * 不覆盖:本核验之后到 Node 实际启动之间,同一用户本地进程改写文件的竞态(同本脚本其它处的「本地信任域内并发」残余);
 * 构建产物(node_modules/.cache 下由 build 生成的模块)不是提交内容,不在绑定范围。
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import * as path from 'node:path';

/** 闸运行器会用 node 直接执行的入口(相对检出根,POSIX 分隔) */
export const GATE_ENTRIES = [
  'scripts/build-payload.mjs',
  'scripts/check-publish.mjs',
  'scripts/tgz-digest.mjs',
  'scripts/check-release-tgz.mjs',
];
/** 该目录下的全部跟踪文件无条件纳入绑定(不论是否被 import) */
export const GATE_LIB_DIR = 'scripts/lib/';

const ok = (r) => r.status === 0 && r.signal === null && r.error === undefined;
const first = (s) => String(s ?? '').split('\n')[0];
const errText = (e) => {
  try {
    return String(e?.message ?? e).split('\n')[0];
  } catch {
    return '(无法格式化的错误)';
  }
};
/** 字面量相对说明符:import / export-from / 动态 import / require / createRequire(...)(...);引号含反引号。扫原文、不剥注释:
 *  剥注释会被字符串里的「/*」「//」骗过而漏扫(fail-open);注释里的相对说明符也一并核验,目标不在树里即拒(宁可误拒)。
 *  关键字与引号之间允许空白与块注释(import 后夹一段块注释再跟说明符也能扫到) */
const REL_IMPORT =
  // MUTATION-ANCHOR: M-BIND-SCAN-RAW
  /(?:\bfrom(?:\s|\/\*[\s\S]*?\*\/)*|\bimport(?:\s|\/\*[\s\S]*?\*\/)*\(?(?:\s|\/\*[\s\S]*?\*\/)*|\brequire(?:\s|\/\*[\s\S]*?\*\/)*\((?:\s|\/\*[\s\S]*?\*\/)*|\)(?:\s|\/\*[\s\S]*?\*\/)*\((?:\s|\/\*[\s\S]*?\*\/)*)(['"`])(\.{1,2}\/[^'"`\n]*)\1/g;

/** 解析 `git ls-tree -r -z` 输出为 Map<路径, {mode, type, id}>;格式异常抛 */
function parseTree(out) {
  const m = new Map();
  for (const rec of out.split('\0')) {
    if (rec === '') continue;
    const tab = rec.indexOf('\t');
    const meta = tab < 0 ? [] : rec.slice(0, tab).split(' ');
    if (tab < 0 || meta.length !== 3) throw new Error('ls-tree 输出格式异常');
    m.set(rec.slice(tab + 1), { mode: meta[0], type: meta[1], id: meta[2] });
  }
  return m;
}

/** 读出文件字节(O_NOFOLLOW + 同一 fd 的 fstat):不是单链接的普通文件即抛。导出仅供单测直接钉住 O_NOFOLLOW / 非普通文件两道防线 */
export function readBound(abs) {
  const fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('不是普通文件');
    if (st.nlink !== 1) throw new Error(`有 ${st.nlink} 个硬链接`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

const blobId = (bytes, idLen) => {
  const algo = idLen === 64 ? 'sha256' : 'sha1';
  return createHash(algo).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

/**
 * 核验 `dir`(已 `git worktree add` 出来的检出)与提交 `sha`。返回 undefined = 通过;否则返回一条原因字符串。绝不抛。
 * `exec(cmd, args, {cwd, env, timeoutMs})` 同端口的 Exec 形状;`env` 是已清洗的环境。
 */
export function verifyWorktreeBinding({ dir, sha, exec, env }) {
  try {
    if (typeof sha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
      return 'sha 不是完整小写十六进制提交号';
    }
    const git = (...a) => exec('git', a, { cwd: dir, env, timeoutMs: 120_000 });
    // ① 完整检出
    const sp = git('config', '--type=bool', '--get', 'core.sparseCheckout');
    if (ok(sp)) {
      if (sp.stdout.trim() !== 'false')
        return '检出启用了 sparse-checkout(被省略的文件不会让 git status 报脏):拒绝';
    } else if (!(
      sp.status === 1 &&
      sp.signal === null &&
      sp.error === undefined &&
      sp.stderr.trim() === ''
    )) {
      return `无法确认没有启用 sparse-checkout:${first(sp.stderr) || sp.error || `exit ${sp.status}`}`;
    }
    const lsTree = git('ls-tree', '-r', '-z', sha);
    if (!ok(lsTree))
      return `git ls-tree 失败:${first(lsTree.stderr) || lsTree.error || `exit ${lsTree.status}`}`;
    const tree = parseTree(lsTree.stdout);
    const lsFiles = git('ls-files', '-v', '-z');
    if (!ok(lsFiles))
      return `git ls-files 失败:${first(lsFiles.stderr) || lsFiles.error || `exit ${lsFiles.status}`}`;
    const indexed = [];
    for (const rec of lsFiles.stdout.split('\0')) {
      if (rec === '') continue;
      if (!rec.startsWith('H '))
        return `索引条目带非常规标志(skip-worktree / assume-unchanged 等):${JSON.stringify(rec.slice(0, 80))}`;
      indexed.push(rec.slice(2));
    }
    const want = [...tree.keys()].sort();
    indexed.sort();
    if (indexed.length !== want.length || indexed.some((p, i) => p !== want[i])) {
      return '索引的文件集合与目标提交的树不一致(检出不完整或被改动)';
    }
    // ② 闸脚本绑定 blob:入口 + 传递 import 闭包 + scripts/lib 下全部文件
    const need = new Set(GATE_ENTRIES);
    for (const p of tree.keys()) if (p === 'scripts/lib' || p.startsWith(GATE_LIB_DIR)) need.add(p);
    const realDir = realpathSync(dir);
    const done = new Set();
    const queue = [...need];
    while (queue.length > 0) {
      const rel = queue.pop();
      if (done.has(rel)) continue;
      done.add(rel);
      const ent = tree.get(rel);
      if (ent === undefined) return `闸脚本 ${rel} 不在目标提交里`;
      if (ent.type !== 'blob' || (ent.mode !== '100644' && ent.mode !== '100755')) {
        return `闸脚本 ${rel} 在目标提交里不是普通 blob(mode ${ent.mode} ${ent.type})`;
      }
      if (ent.id.length !== 40 && ent.id.length !== 64) return `闸脚本 ${rel} 的对象 id 格式异常`;
      const abs = path.join(realDir, ...rel.split('/'));
      let real;
      try {
        real = realpathSync(abs);
      } catch (e) {
        return `闸脚本 ${rel} 无法解析真实路径:${errText(e)}`;
      }
      if (real !== abs) return `闸脚本 ${rel} 的真实路径不在检出内的原位(符号链接?):拒绝`;
      let bytes;
      try {
        bytes = readBound(abs);
      } catch (e) {
        return `闸脚本 ${rel} 不是可信的普通文件:${errText(e)}`;
      }
      if (blobId(bytes, ent.id.length) !== ent.id)
        return `闸脚本 ${rel} 的内容与目标提交里的 blob 不一致`;
      if (/\.(mjs|js|cjs)$/.test(rel)) {
        const text = bytes.toString('utf8');
        for (const mt of text.matchAll(REL_IMPORT)) {
          const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), mt[2]));
          if (target === '..' || target.startsWith('../') || path.posix.isAbsolute(target))
            return `闸脚本 ${rel} import 了检出外的路径 ${mt[2]}`;
          queue.push(target);
        }
      }
    }
    return undefined;
  } catch (e) {
    return `检出核验出错(按拒绝处理):${errText(e)}`;
  }
}
