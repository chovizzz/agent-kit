// kw 发布前置的纯判定(CONTRACT §21.2 第 2–3 条、§21.1 第 4 条)。输入是文本与字节,输出是问题清单;零 IO。
// 独立实现:不复用仓库根的发布脚本(§21.3 M-DIST-MAIN-UNTOUCHED);tar 解包与摘要沿用本目录的 pack-gate.mjs。
import { KW_PACKAGE_NAME, PackGateError, readTarEntries, sha256Hex } from './pack-gate.mjs';

/** kw 版本 tag 的完整文法(§21.2 第 1 条);只有 `-rc.N` 一种预发布形态。 */
export const KW_TAG_RE =
  /^kw-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.(0|[1-9][0-9]*))?$/;
export const KW_TAG_PREFIX = 'kw-v';
/** 祖先核对的目标引用写死:调用方不能把「main」换成别的分支。 */
export const MAIN_REF = 'origin/main';

const COMMIT_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const TOOL_VERSION_RE = /^export const TOOL_VERSION = '([^'\n]*)';$/gm;

/**
 * tag 合文法 → 去掉 `kw-v` 的版本;否则 null。
 * @param {unknown} tag
 */
export function kwTagVersion(tag) {
  // MUTATION-ANCHOR: M-DIST-TAG-SHAPE(放宽文法 -> kw-v0.1、kw-v01.0.0、kw-v0.1.0-beta.1 进入发布)
  if (typeof tag !== 'string' || !KW_TAG_RE.test(tag)) return null;
  return tag.slice(KW_TAG_PREFIX.length);
}

/**
 * 从 `src/util/versions.ts` 的源码取 `TOOL_VERSION`:恰好一处 `export const TOOL_VERSION = '…';`,否则 null。
 * 读源码而不是构建产物:发布前置跑在构建之前。
 * @param {string} source
 */
export function toolVersionOf(source) {
  const hits = [...source.matchAll(TOOL_VERSION_RE)];
  return hits.length === 1 ? hits[0][1] : null;
}

/**
 * 发布前置(§21.2 第 3 条 ①②):tag 文法、tag 提交即检出的 HEAD 且在 main 上、tag 版本 = package.json = TOOL_VERSION。
 * `onMain` / `head` 由调用方经 git 得到;读不到时传 `'error'`(按拒绝处理)。
 * @param {{
 *   tag: string;
 *   commit: string;
 *   head: string | 'error';
 *   onMain: boolean | 'error';
 *   packageJsonText: string | null;
 *   versionsSource: string | null;
 * }} input
 * @returns {string[]}
 */
export function preflightProblems(input) {
  /** @type {string[]} */
  const problems = [];
  const version = kwTagVersion(input.tag);
  if (version === null) problems.push('tag:shape');
  if (!COMMIT_RE.test(input.commit)) problems.push('commit:shape');
  else {
    if (input.head === 'error') problems.push('commit:head_unreadable');
    else if (input.head !== input.commit) problems.push('commit:not_head');
    // MUTATION-ANCHOR: M-DIST-TAG-ON-MAIN(不核祖先 -> 分支上的提交打 tag 也能发布)
    if (input.onMain === 'error') problems.push('tag:ancestry_unreadable');
    else if (input.onMain !== true) problems.push('tag:not_on_main');
  }
  /** @type {unknown} */
  let pkgVersion;
  try {
    const pkg = input.packageJsonText === null ? null : JSON.parse(input.packageJsonText);
    pkgVersion = typeof pkg === 'object' && pkg !== null ? pkg.version : undefined;
  } catch {
    pkgVersion = undefined;
  }
  const toolVersion = input.versionsSource === null ? null : toolVersionOf(input.versionsSource);
  if (typeof pkgVersion !== 'string') problems.push('version:package_json_unreadable');
  if (toolVersion === null) problems.push('version:tool_version_unreadable');
  if (version !== null) {
    // MUTATION-ANCHOR: M-DIST-TAG-VERSION-MATCH(不核版本 -> tag 与 package.json / TOOL_VERSION 不符仍发布)
    if (typeof pkgVersion === 'string' && pkgVersion !== version)
      problems.push('version:package_json');
    if (toolVersion !== null && toolVersion !== version) problems.push('version:tool_version');
  }
  return problems;
}

/**
 * 待发 tgz 的发布核对(§21.1 第 4 条):摘要等于门禁记下的摘要;包内 package.json 的 name 恰为 kw、version 等于 tag 版本。
 * 摘要不符即停,不再解包(字节已不是被检查过的那一份)。
 * @param {{ tag: string; tgz: Uint8Array; expectedSha256: string | undefined }} input
 * @returns {{ problems: string[]; sha256: string }}
 */
export function tgzProblems(input) {
  const sha256 = sha256Hex(input.tgz);
  const version = kwTagVersion(input.tag);
  if (version === null) return { problems: ['tag:shape'], sha256 };
  // MUTATION-ANCHOR: M-DIST-TGZ-DIGEST(发布前不复核摘要 -> 门禁之后被替换的 tgz 仍被发布)
  if (input.expectedSha256 === undefined || !SHA256_RE.test(input.expectedSha256))
    return { problems: ['digest:missing'], sha256 };
  if (input.expectedSha256 !== sha256) return { problems: ['digest:mismatch'], sha256 };
  let entries;
  try {
    entries = readTarEntries(input.tgz);
  } catch (e) {
    return { problems: [e instanceof PackGateError ? e.reason : 'tar:error'], sha256 };
  }
  const manifests = entries.filter((e) => e.path === 'package/package.json');
  if (manifests.length !== 1) return { problems: ['manifest:unreadable'], sha256 };
  /** @type {unknown} */
  let pkg;
  try {
    pkg = JSON.parse(manifests[0].data.toString('utf8'));
  } catch {
    return { problems: ['manifest:unreadable'], sha256 };
  }
  if (typeof pkg !== 'object' || pkg === null || Array.isArray(pkg))
    return { problems: ['manifest:unreadable'], sha256 };
  const m = /** @type {Record<string, unknown>} */ (pkg);
  /** @type {string[]} */
  const problems = [];
  // MUTATION-ANCHOR: M-DIST-PUBLISH-NAME(发布核对不看包名 / 版本 -> kw 工作流发出主包或别的版本)
  if (m['name'] !== KW_PACKAGE_NAME) problems.push('manifest:name');
  if (m['version'] !== version) problems.push('manifest:version');
  return { problems, sha256 };
}
