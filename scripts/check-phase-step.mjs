#!/usr/bin/env node
/**
 * 「一 PR 一级」检查(R21-0.2,docs/contracts.md W0-44)的 I/O 壳:读 git,把事实交给 scripts/lib/phase-step.mjs 的纯函数判定。
 *
 * 用法:node scripts/check-phase-step.mjs [--base <40 位提交 sha>]   (须在 git 工作树内运行,CI 检出需 fetch-depth: 0)
 *   - 显式 --base(CI 用):必须是 40 位小写十六进制的不可变提交 sha,不得全零(首次 push / 新分支的 `before`),且必须是 HEAD 的祖先;
 *     不满足 = 拒(PHASE_STEP_BASE_UNRESOLVED / PHASE_STEP_BASE_NOT_ANCESTOR),不回退到可变引用。比较基点就是该 sha。
 *   - 无参(只供本地手跑):`merge-base origin/main HEAD` 作为比较基点;CI 里不得无参调用(ci.yml 与其接线测试钉死)。
 * 取数:基点与 HEAD(已提交内容)各读一次 src/contracts/rsi.ts;`diff --ignore-submodules=none --name-only --no-renames -z` 取改动路径
 *   (显式关掉子模块忽略:`.gitmodules` / 配置里的 `ignore = all` 不得让既有 gitlink 的更新从路径清单里消失)。
 * 任一取数失败 / 浅克隆 / base 解析不出 = 拒(fail-closed),不会因读不到而通过。
 * 退出码:0 通过 | 1 拒(stderr 每行 `PHASE_STEP_<码>: …`)| 2 用法错。
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { PHASE_FILE, phaseStepViolations } from './lib/phase-step.mjs';

function usage(msg) {
  if (msg) console.error(`check-phase-step: ${msg}`);
  console.error('用法: node scripts/check-phase-step.mjs [--base <40 位提交 sha>]');
  process.exit(2);
}

let base;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--base') {
    if (base !== undefined) usage('--base 重复');
    const v = args[++i];
    if (v === '')
      fail('PHASE_STEP_BASE_UNRESOLVED', '--base 为空(事件没有提供基线 sha):不默认放行');
    if (v === undefined || v.startsWith('-')) usage('--base 缺值或形态不对');
    base = v;
  } else usage(`未知参数 ${args[i]}`);
}
const explicitBase = base !== undefined;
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
if (explicitBase) {
  if (!/^[0-9a-f]{40}$/.test(base)) {
    fail(
      'PHASE_STEP_BASE_UNRESOLVED',
      `显式基线必须是 40 位小写十六进制的提交 sha(收到 ${JSON.stringify(base)}),不接受分支名 / 引用`,
    );
  }
  if (/^0{40}$/.test(base)) {
    fail('PHASE_STEP_BASE_UNRESOLVED', '基线 sha 全零(首次 push / 新分支没有「之前」):不默认放行');
  }
  let resolved;
  try {
    resolved = git('rev-parse', '--verify', '--quiet', `${base}^{commit}`).trim();
  } catch {
    fail('PHASE_STEP_BASE_UNRESOLVED', `基线 ${base} 在本仓库里不是提交`);
  }
  // `^{commit}` 会剥离 annotated tag:解析结果必须与输入逐字相同(输入就是提交本身,不是指向提交的 tag 对象)
  if (resolved !== base) {
    fail('PHASE_STEP_BASE_UNRESOLVED', `基线 ${base} 不是提交本身(指向 ${resolved} 的 tag 对象?)`);
  }
  try {
    git('merge-base', '--is-ancestor', base, 'HEAD');
  } catch (e) {
    if (e?.status === 1) {
      fail(
        'PHASE_STEP_BASE_NOT_ANCESTOR',
        `基线 ${base} 不是 HEAD 的祖先(强推 / 基线已过期 / 检出与基线不对应)`,
      );
    }
    fail('PHASE_STEP_BASE_UNRESOLVED', `无法核对基线 ${base} 是否为 HEAD 的祖先`);
  }
  mb = base;
} else {
  try {
    git('rev-parse', '--verify', '--quiet', `${base}^{commit}`);
    mb = git('merge-base', base, 'HEAD').trim();
  } catch {
    fail('PHASE_STEP_BASE_UNRESOLVED', `基线 ${base} 解析不出,或与 HEAD 没有共同祖先`);
  }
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
  changed = git('diff', '--ignore-submodules=none', '--name-only', '--no-renames', '-z', mb, 'HEAD')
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
