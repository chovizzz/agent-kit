#!/usr/bin/env node
// KW7 7b 走通的三项检查(CONTRACT §21.9):纯判定供 vitest 用,命令行供 run.sh 在宿主或容器里跑。
//   needles  --root <目录> [--root …] [--exclude <目录> …]   合成凭据值零命中(M-DIST-WALK-NO-SECRET)。
//            待查的值从环境变量 KW_WALK_NEEDLES 读(多个值以换行分隔),不经参数、不打印;只打印命中数与命中文件路径。
//   newfiles --list <文件> --allow <目录> [--allow …] [--ignore <路径> …]
//            起点标记之后新增的文件只落在许可目录下(M-DIST-WALK-HOME-DIFF);列表是 find 的输出,一行一个路径。
//   remote   --list <文件>   存放目录第一层只有发布产物与 setup 的三份记录。
//   since    --mark <文件> --root <目录> [--root …] [--exclude <目录> …]
//            列出 ctime 晚于标记文件的常规文件与符号链接,一行一个(newfiles 的输入)。不用容器里的 find:
//            busybox find 没有按 ctime 与文件比较的谓词,而 npm 解包把 mtime 设成 tgz 里的固定时间。
// 退出码:0 通过;1 有命中或违例;2 用法或读不到输入(读不到 = 拒,不当作零命中)。
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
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
  if (flags['--list'].length !== 1) {
    process.stderr.write('walk-scan: --list required\n');
    return 2;
  }
  const list = readFileSync(flags['--list'][0], 'utf8').split('\n');
  const problems =
    verb === 'newfiles'
      ? newFileProblems(list, flags['--allow'], flags['--ignore'])
      : verb === 'remote'
        ? remoteLayoutProblems(list)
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
