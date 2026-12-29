#!/usr/bin/env node
// KW7 7b:从 INSTALL.md 抽出标了号的命令块与 YAML 编辑块(CONTRACT §21.9「同源与不留密」)。
// 纯函数 parseInstall / syncProblems / resolve 供 vitest 用;命令行供 run.sh 取「这一步要执行的文本」:
//   node walk-steps.mjs ids <场景> <角色>             按序打印编号
//   node walk-steps.mjs cmd <编号> [--sub k=v ...]     打印换好占位符的命令(一行)
//   node walk-steps.mjs edit <编号> [--sub k=v ...]    打印换好占位符的 YAML 片段
//   --sub-env k=变量名                               占位符的取值从该环境变量读(不进进程参数,账号标识用)
//   node walk-steps.mjs check                          INSTALL 与计划的同源检查,有问题退出 1
// 走通脚本只经这里拿命令,自己不写任何 kw / npm 安装命令(结构测试钉住)。
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EDITS, HARNESS_DONE, NO_WALK, PLACEHOLDERS, PLAN } from './walk-plan.mjs';

const BLOCK_MARK = /^<!-- kw-(step|edit|nowalk): ([a-z0-9][a-z0-9-]*) -->$/;
const MANUAL_MARK = /^<!-- kw-manual: ([a-z0-9][a-z0-9-]*) -->/;
const PLACEHOLDER = /<([a-z_]+)>/g;

/**
 * 解析 INSTALL:每个围栏代码块的上一行(跳过空行)必须是一条块标记;步骤块恰好一行命令。
 * @param {string} md
 */
export function parseInstall(md) {
  const lines = md.split('\n');
  /** @type {Map<string, string>} */
  const steps = new Map();
  /** @type {Map<string, string>} */
  const edits = new Map();
  /** @type {Set<string>} */
  const nowalk = new Set();
  /** @type {Set<string>} */
  const manual = new Set();
  /** @type {string[]} */
  const problems = [];
  const seen = new Set();
  /** @type {{ kind: string; id: string; line: number } | null} */
  let pending = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const mm = MANUAL_MARK.exec(l);
    if (mm !== null) {
      if (manual.has(mm[1])) problems.push(`dup_manual:${mm[1]}`);
      manual.add(mm[1]);
      continue;
    }
    const bm = BLOCK_MARK.exec(l);
    if (bm !== null) {
      if (pending !== null) problems.push(`dangling_marker:${pending.id}`);
      pending = { kind: bm[1], id: bm[2], line: i + 1 };
      continue;
    }
    if (l.startsWith('```')) {
      let j = i + 1;
      while (j < lines.length && !lines[j].startsWith('```')) j++;
      if (j >= lines.length) {
        problems.push(`unclosed_block:${i + 1}`);
        break;
      }
      const body = lines.slice(i + 1, j);
      const at = i + 1;
      i = j;
      if (pending === null) {
        problems.push(`unmarked_block:${at}`);
        continue;
      }
      const { kind, id } = pending;
      pending = null;
      if (seen.has(id)) {
        problems.push(`dup_block:${id}`);
        continue;
      }
      seen.add(id);
      if (kind === 'step') {
        const cmds = body.filter((x) => x.trim() !== '');
        if (cmds.length !== 1) problems.push(`step_lines:${id}`);
        else steps.set(id, cmds[0].trim());
      } else if (kind === 'edit') {
        edits.set(id, body.join('\n') + '\n');
      } else nowalk.add(id);
      continue;
    }
    // 标记与围栏之间只允许空行
    if (pending !== null && l.trim() !== '') {
      problems.push(`dangling_marker:${pending.id}`);
      pending = null;
    }
  }
  if (pending !== null) problems.push(`dangling_marker:${pending.id}`);
  return { steps, edits, nowalk, manual, problems };
}

const sortedDiff = (/** @type {Iterable<string>} */ a, /** @type {Set<string>} */ b) =>
  [...new Set(a)].filter((x) => !b.has(x)).sort();

/**
 * 同源检查(M-DIST-DOC-WALK-SYNC):文档标了号的块 = 计划里出现的编号;代做集合与不执行集合各自钉住;占位符在登记表内。
 * @param {string} md
 * @param {{ plan?: Record<string, Record<string, readonly string[]>>; harnessDone?: readonly string[]; noWalk?: readonly string[]; edits?: Record<string, unknown> }} [o]
 */
export function syncProblems(md, o = {}) {
  const plan = o.plan ?? PLAN;
  const harnessDone = o.harnessDone ?? HARNESS_DONE;
  const noWalk = o.noWalk ?? NO_WALK;
  const editOps = o.edits ?? EDITS;
  const doc = parseInstall(md);
  const out = [...doc.problems];
  const walked = new Set(Object.values(plan).flatMap((roles) => Object.values(roles).flat()));
  const docBlocks = new Set([...doc.steps.keys(), ...doc.edits.keys()]);
  // MUTATION-ANCHOR: M-DIST-DOC-WALK-SYNC(只比一个方向 / 不比 -> 文档多一步或脚本多跑一步不判红)
  for (const id of sortedDiff(docBlocks, walked)) out.push(`doc_only:${id}`);
  for (const id of sortedDiff(walked, docBlocks)) out.push(`walk_only:${id}`);
  for (const id of walked) {
    const isEdit = id.startsWith('edit-');
    if (isEdit !== doc.edits.has(id) && docBlocks.has(id)) out.push(`kind_mismatch:${id}`);
    if (isEdit && !Object.hasOwn(editOps, id)) out.push(`edit_op_missing:${id}`);
  }
  for (const id of Object.keys(editOps)) if (!walked.has(id)) out.push(`edit_op_unused:${id}`);
  const hd = new Set(harnessDone);
  for (const id of sortedDiff(doc.manual, hd)) out.push(`manual_doc_only:${id}`);
  for (const id of sortedDiff(hd, doc.manual)) out.push(`manual_walk_only:${id}`);
  const nw = new Set(noWalk);
  for (const id of sortedDiff(doc.nowalk, nw)) out.push(`nowalk_doc_only:${id}`);
  for (const id of sortedDiff(nw, doc.nowalk)) out.push(`nowalk_walk_only:${id}`);
  const known = new Set(PLACEHOLDERS);
  for (const [id, text] of [...doc.steps, ...doc.edits])
    for (const m of text.matchAll(PLACEHOLDER))
      if (!known.has(m[1])) out.push(`placeholder_unknown:${id}:${m[1]}`);
  // 账号标识只许出现在编辑片段里:命令行会进日志与进程参数
  for (const [id, text] of doc.steps)
    if (text.includes('<account_id>')) out.push(`placeholder_in_command:${id}:account_id`);
  return out;
}

/**
 * 换占位符;没给值的占位符、给了不在登记表里的键、值里带换行 = 抛(不留半换的文本)。
 * @param {string} text @param {Record<string, string>} subs
 */
export function resolve(text, subs) {
  const known = new Set(PLACEHOLDERS);
  for (const [k, v] of Object.entries(subs)) {
    if (!known.has(k)) throw new Error(`walk-steps: unknown placeholder ${k}`);
    if (/[\n\r]/.test(v) || v === '') throw new Error(`walk-steps: bad value for ${k}`);
  }
  return text.replace(PLACEHOLDER, (all, k) => {
    if (!Object.hasOwn(subs, k)) throw new Error(`walk-steps: unresolved ${all}`);
    return subs[k];
  });
}

/**
 * 命令行的占位符取值:`--sub 名=值` 直接给,`--sub-env 名=变量名` 从环境读(值不进进程参数)。别的旗标、缺 `=`、
 * 变量名不合形状或变量没设 = 抛。
 * @param {readonly string[]} args @param {Readonly<Record<string, string | undefined>>} env
 */
export function subsFrom(args, env) {
  /** @type {Record<string, string>} */
  const subs = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const pair = args[i + 1];
    if ((flag !== '--sub' && flag !== '--sub-env') || pair === undefined)
      throw new Error('walk-steps: usage');
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new Error('walk-steps: usage');
    const key = pair.slice(0, eq);
    let value = pair.slice(eq + 1);
    if (flag === '--sub-env') {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(value)) throw new Error('walk-steps: usage');
      const v = env[value];
      if (v === undefined || v === '') throw new Error(`walk-steps: unset ${value}`);
      value = v;
    }
    subs[key] = value;
  }
  return subs;
}

const INSTALL_PATH = fileURLToPath(new URL('../../../docs/INSTALL.md', import.meta.url));

/** @param {string[]} argv */
function main(argv) {
  const md = readFileSync(INSTALL_PATH, 'utf8');
  const [verb, a, b, ...rest] = argv;
  const problems = syncProblems(md);
  if (problems.length > 0) {
    for (const p of problems) process.stderr.write(`walk-steps: ${p}\n`);
    return 1;
  }
  const doc = parseInstall(md);
  if (verb === 'check') {
    process.stdout.write('walk-steps: in sync\n');
    return 0;
  }
  if (verb === 'ids') {
    const ids = PLAN[/** @type {keyof typeof PLAN} */ (a)]?.[b];
    if (ids === undefined || rest.length > 0) throw new Error('walk-steps: unknown scenario/role');
    process.stdout.write(ids.join('\n') + '\n');
    return 0;
  }
  if (verb === 'cmd' || verb === 'edit') {
    const src = verb === 'cmd' ? doc.steps.get(a) : doc.edits.get(a);
    if (src === undefined) throw new Error(`walk-steps: no ${verb} block ${a}`);
    const subs = subsFrom(b === undefined ? [] : [b, ...rest], process.env);
    process.stdout.write(resolve(src, subs) + (verb === 'cmd' ? '\n' : ''));
    return 0;
  }
  throw new Error('walk-steps: usage');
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
