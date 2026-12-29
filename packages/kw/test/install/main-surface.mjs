// 主包发布面与五处冻结机制的路径集合(CONTRACT §21.3)及两层判定的纯函数。零 IO。
// 本文件放在 test/ 下而不是 packages/kw/scripts/ 下:后者按 M-DIST-MAIN-UNTOUCHED 不得出现这些路径。

/** 仓库根相对路径,逐字匹配。 */
export const MAIN_SURFACE_EXACT = Object.freeze([
  'package.json',
  'RELEASE_FREEZE',
  '.github/workflows/release.yml',
  '.github/workflows/dist-tag.yml',
  'scripts/check-publish.mjs',
  'scripts/check-release-tgz.mjs',
  'scripts/tgz-digest.mjs',
  'scripts/release-tag.mjs',
  'scripts/check-freeze-version.mjs',
  'test/build/publish-freeze.test.ts',
]);
/** 前缀匹配(目录)。 */
export const MAIN_SURFACE_PREFIXES = Object.freeze(['scripts/lib/']);
/** 模式匹配。 */
export const MAIN_SURFACE_PATTERNS = Object.freeze([/^test\/build\/release-[^/]*\.test\.ts$/]);
/** ci.yml 里须逐字节不变的冻结步骤名(§21.3 表第 4 行)。 */
export const CI_FREEZE_STEP = 'Release freeze keeps version at 0.1.0';
export const CI_PATH = '.github/workflows/ci.yml';

/** @param {readonly string[]} changed 仓库根相对路径(`git diff --name-only` 的输出) */
export function mainSurfaceHits(changed) {
  return changed.filter(
    (p) =>
      MAIN_SURFACE_EXACT.includes(p) ||
      MAIN_SURFACE_PREFIXES.some((d) => p.startsWith(d)) ||
      MAIN_SURFACE_PATTERNS.some((re) => re.test(p)),
  );
}

const indentOf = (/** @type {string} */ l) => l.length - l.trimStart().length;

/**
 * 取 ci.yml 里冻结步骤的文本块:紧贴其上、同缩进的注释行 + `- name:` 行 + 其后缩进更深的行(去掉末尾空行)。
 * 找不到或出现不止一次 → null。
 * @param {string} text
 */
export function ciFreezeStepBlock(text) {
  const lines = text.split('\n');
  const at = lines
    .map((l, i) => (l.trim() === `- name: ${CI_FREEZE_STEP}` ? i : -1))
    .filter((i) => i >= 0);
  if (at.length !== 1) return null;
  const i0 = at[0];
  const ind = indentOf(lines[i0]);
  let start = i0;
  while (start > 0 && lines[start - 1].trim().startsWith('#') && indentOf(lines[start - 1]) === ind)
    start--;
  let end = i0 + 1;
  while (end < lines.length && (lines[end].trim() === '' || indentOf(lines[end]) > ind)) end++;
  while (end > i0 + 1 && lines[end - 1].trim() === '') end--;
  return lines.slice(start, end).join('\n');
}

/**
 * 分支交集判定(M-DIST-MAIN-DIFF-EMPTY)。`ciBase` / `ciHead` 只在 ci.yml 有改动时需要。
 * @param {{ changed: readonly string[]; ciBase?: string; ciHead?: string }} input
 */
export function mainDiffProblems(input) {
  // MUTATION-ANCHOR: M-DIST-MAIN-DIFF-EMPTY(不求交集 / ci.yml 冻结步骤不比对 -> 改 release.yml 或冻结步骤注释的分支不判红)
  const problems = mainSurfaceHits(input.changed).map((p) => `main_surface:${p}`);
  if (input.changed.includes(CI_PATH)) {
    const a = input.ciBase === undefined ? null : ciFreezeStepBlock(input.ciBase);
    const b = input.ciHead === undefined ? null : ciFreezeStepBlock(input.ciHead);
    if (a === null || b === null) problems.push('ci_freeze_step:missing');
    else if (a !== b) problems.push('ci_freeze_step:changed');
  }
  return problems;
}

/** kw 自己的门禁脚本与工作流里不得出现的主包发布面 / 冻结字样。 */
const FORBIDDEN_MENTIONS = Object.freeze([
  'RELEASE_FREEZE',
  'check-publish',
  'freeze-gate',
  'check-freeze-version',
  'check-release-tgz',
  'tgz-digest',
  'release-tag.mjs',
  'publish-freeze',
  'workflows/release.yml',
  'workflows/dist-tag.yml',
]);

/** 唯一的第三方裸说明符放行:按「文件 + 说明符」两项都逐字相同。 */
const BARE_ALLOWED = Object.freeze({
  file: 'packages/kw/scripts/lib/pack-imports.mjs',
  spec: 'typescript',
});

/**
 * 常驻静态扫描(M-DIST-MAIN-UNTOUCHED,门禁脚本部分):`relDir` 是文件相对仓库根的目录(如 `packages/kw/scripts/lib`)。
 * 相对 import 解析后须仍在 `packages/kw/scripts/` 内;裸说明符只许 `node:` 内置模块(另有 `BARE_ALLOWED` 一项);
 * 不得提到冻结与主包发布面。`name` 是文件名;不给就没有任何放行。
 * @param {string} relDir @param {string} text @param {string} [name]
 */
export function mainUntouchedViolations(relDir, text, name) {
  // MUTATION-ANCHOR: M-DIST-MAIN-UNTOUCHED(放过越界 import 或冻结字样 -> kw 门禁复用根脚本 / 读冻结文件不判红)
  const out = [];
  for (const w of FORBIDDEN_MENTIONS) if (text.includes(w)) out.push(`mention:${w}`);
  if (/(?:^|[^A-Za-z0-9_])\.\.\/(?:\.\.\/)*package\.json/.test(text))
    out.push('mention:package.json');
  const specs = [
    ...text.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g),
    ...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ...text.matchAll(/\bimport\s+['"]([^'"]+)['"]/g),
    ...text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
  ].map((m) => m[1]);
  for (const s of specs) {
    if (s.startsWith('node:')) continue;
    if (s === BARE_ALLOWED.spec && `${relDir}/${name}` === BARE_ALLOWED.file) continue;
    if (!s.startsWith('.')) {
      out.push(`import:${s}`);
      continue;
    }
    const parts = relDir.split('/');
    for (const c of s.split('/')) {
      if (c === '..') parts.pop();
      else if (c !== '.') parts.push(c);
    }
    if (!parts.join('/').startsWith('packages/kw/scripts/')) out.push(`import:${s}`);
  }
  return out;
}

/**
 * 常驻静态扫描(M-DIST-MAIN-UNTOUCHED,工作流部分,7c):kw 的发布 / dist-tag 工作流不提主包发布面与冻结字样,
 * 不调仓库根 `scripts/`、不碰根 `package.json`(只许 `packages/kw/` 下的),不引用本仓库的其他工作流或本地 action。
 * @param {string} text
 */
export function workflowMainViolations(text) {
  // MUTATION-ANCHOR: M-DIST-MAIN-UNTOUCHED(工作流扫描放过根脚本 / 冻结字样 -> kw 工作流读冻结文件或调主包发布脚本不判红)
  const out = [];
  for (const w of FORBIDDEN_MENTIONS) if (text.includes(w)) out.push(`mention:${w}`);
  for (const m of text.matchAll(/(?:^|[^A-Za-z0-9_./-])((?:[A-Za-z0-9_.-]+\/)*)scripts\//g))
    if (m[1] !== 'packages/kw/') out.push(`root_scripts:${m[1]}scripts/`);
  for (const m of text.matchAll(/(?:^|[^A-Za-z0-9_./-])((?:[A-Za-z0-9_.-]+\/)*)package\.json/g))
    if (m[1] !== 'packages/kw/' && m[1] !== './packages/kw/')
      out.push(`root_package_json:${m[1]}package.json`);
  if (/\buses:\s*['"]?\.\//.test(text)) out.push('uses:local');
  return out;
}
