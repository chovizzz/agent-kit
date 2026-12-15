#!/usr/bin/env node
/**
 * 「一 PR 一级」检查(R21-0.2,docs/contracts.md W0-44)的 I/O 壳:读 git,把事实交给 scripts/lib/phase-step.mjs 的纯函数判定。
 *
 * 用法:node scripts/check-phase-step.mjs [--base <ref>]   (缺省 origin/main;须在 git 工作树内运行,CI 检出需 fetch-depth: 0)
 * 取数:`merge-base <base> HEAD` 作为比较基点;基点与 HEAD(已提交内容)各读一次 src/contracts/rsi.ts;`diff --name-only --no-renames -z` 取改动路径。
 * 任一取数失败 / 浅克隆 / base 解析不出 = 拒(fail-closed),不会因读不到而通过。
 * 退出码:0 通过 | 1 拒(stderr 每行 `PHASE_STEP_<码>: …`)| 2 用法错。
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { PHASE_FILE, phaseStepViolations } from './lib/phase-step.mjs';

function usage(msg) {
  if (msg) console.error(`check-phase-step: ${msg}`);
  console.error('用法: node scripts/check-phase-step.mjs [--base <ref>]');
  process.exit(2);
}

let base;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--base') {
    if (base !== undefined) usage('--base 重复');
    const v = args[++i];
    if (v === undefined || v === '' || v.startsWith('-')) usage('--base 缺值或形态不对');
    base = v;
  } else usage(`未知参数 ${args[i]}`);
}
base ??= 'origin/main';

function fail(code, msg) {
  console.error(`${code}: ${msg}`);
  process.exit(1);
}

function git(...a) {
  return execFileSync('git', a, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** 严格 UTF-8 解码 git blob(非法字节直接抛,不做替换字符的有损解码;保留 BOM):「除常量外逐字相同」的比较不能建立在有损解码上 */
function blobText(spec) {
  const buf = execFileSync('git', ['show', spec], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
}

let baseText;
let headText;
let baseMode;
let headMode;
let changed;
try {
  if (git('rev-parse', '--is-shallow-repository').trim() !== 'false') {
    fail('PHASE_STEP_SHALLOW', '浅克隆(或无法确认完整历史):CI 检出需 fetch-depth: 0');
  }
} catch (e) {
  fail('PHASE_STEP_GIT_FAILED', `git 不可用或不在仓库内:${String(e?.message ?? e).split('\n')[0]}`);
}
let mb;
try {
  git('rev-parse', '--verify', '--quiet', `${base}^{commit}`);
  mb = git('merge-base', base, 'HEAD').trim();
} catch {
  fail('PHASE_STEP_BASE_UNRESOLVED', `基线 ${base} 解析不出,或与 HEAD 没有共同祖先`);
}
try {
  // 先取两端 tree mode,再决定是否读 blob:符号链接 / 子模块 / 缺失条目不读内容(`git show` 对它们读到的不是源码,
  // 对不在本仓库的 gitlink 对象甚至会先失败),交纯函数按 mode 拒(PHASE_STEP_SCOPE)。
  // `git ls-tree` 行形如 `<mode> blob <sha>\t<path>`;取不到 mode 则留空,由纯函数按「缺失 = 拒」处理
  const modeOf = (rev) => /^(\d{6}) /.exec(git('ls-tree', rev, '--', PHASE_FILE))?.[1];
  baseMode = modeOf(mb);
  headMode = modeOf('HEAD');
  const regular = (m) => m === '100644' || m === '100755';
  if (regular(baseMode) && regular(headMode)) {
    baseText = blobText(`${mb}:${PHASE_FILE}`);
    headText = blobText(`HEAD:${PHASE_FILE}`);
  }
  changed = git('diff', '--name-only', '--no-renames', '-z', mb, 'HEAD')
    .split('\0')
    .filter((p) => p !== '');
} catch (e) {
  fail(
    'PHASE_STEP_GIT_FAILED',
    `读取 ${PHASE_FILE} 或改动清单失败:${String(e?.message ?? e).split('\n')[0]}`,
  );
}

const v = phaseStepViolations({ baseText, headText, changed, baseMode, headMode });
if (v.length > 0) {
  for (const x of v) console.error(x);
  process.exit(1);
}
console.log(`check-phase-step: 相位提升不超过一级,范围合规(基点 ${mb.slice(0, 12)})`);
