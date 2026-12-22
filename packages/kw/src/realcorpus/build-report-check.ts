/**
 * build 估算报告的**纯核对**(CONTRACT §19.22 第 3 条,S5.2b-2):`kw eval --estimate` 读到 `D/eval/estimate-build-<摘要>.json` 的字节后,
 * 在这里判定它是不是「本工具上一块落盘的、与参数 / 语料锁一致的 build 报告」。零 IO。
 * 判据:① 字节 = 用报告里的 `plan` 经 `buildPlanOf`(重新校验形状与派生值)与 `renderEstimateReport` 重新渲染的字节(含规范排版、键集、
 *   `required`、`note`、结尾换行,任何一字节不同即拒);② `planDigest(plan)` = 文件名摘要 = 参数摘要;③ `kind = 'build'`;
 *   ④ `plan.corpus_lock_sha256` = 已验证的语料锁摘要。
 * 失败一律 `E_REFUSED{build_plan_mismatch}`(缺文件的 `build_report_missing` 由读取方报,不在此)。
 */
import { KwError } from '../ports/errors.js';
import { decodeStrict } from '../util/hash.js';
import { renderEstimateReport } from './estimate-report.js';
import { buildPlanOf, planDigest } from './run-plan.js';
import type { BuildPlan } from './run-plan.js';

const mismatch = (): KwError => new KwError('E_REFUSED', { reason: 'build_plan_mismatch' });
const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

export function verifyBuildReport(i: {
  bytes: Uint8Array;
  /** 文件名里的摘要(= 参数摘要;调用方已核两者相等)。 */
  planSha256: string;
  /** 已验证的语料锁摘要。 */
  corpusLockSha256: string;
}): BuildPlan {
  let plan: BuildPlan;
  try {
    const j: unknown = JSON.parse(decodeStrict(i.bytes));
    if (!isObj(j) || !isObj(j['plan']) || j['kind'] !== 'build') throw mismatch();
    const p = j['plan'];
    if (
      !isObj(p['models']) ||
      !isObj(p['prompt_versions']) ||
      !isObj(p['templates_sha256']) ||
      !isObj(p['tokens'])
    )
      throw mismatch();
    if (!isObj(p['output_caps']) || !isObj(p['calls'])) throw mismatch();
    plan = buildPlanOf({
      corpus_lock_sha256: p['corpus_lock_sha256'] as string,
      adapter: p['adapter'] as string,
      protocol: p['protocol'] as string | null,
      wire_version: p['wire_version'] as string,
      models: p['models'] as BuildPlan['models'],
      prompt_versions: p['prompt_versions'] as BuildPlan['prompt_versions'],
      templates_sha256: p['templates_sha256'] as BuildPlan['templates_sha256'],
      chunker_version: p['chunker_version'] as string,
      output_caps: p['output_caps'] as BuildPlan['output_caps'],
      retry_max_attempts: p['retry_max_attempts'] as number,
      calls: p['calls'] as BuildPlan['calls'],
      tokens: p['tokens'] as { extract: number; verify: number },
    });
  } catch {
    throw mismatch();
  }
  const want = renderEstimateReport(plan);
  // MUTATION-ANCHOR: M-EVALEST-BUILD-REPORT-BYTES(不比对重新渲染的字节 / 只比摘要 -> 改过 required / note / 键集的报告被接受)
  if (i.bytes.length !== want.length || i.bytes.some((b, k) => b !== want[k])) throw mismatch();
  // MUTATION-ANCHOR: M-EVALEST-BUILD-DIGEST(不核 planDigest = 文件名 = 参数 -> 文件名与内容对不上的报告被接受)
  if (planDigest(plan) !== i.planSha256) throw mismatch();
  // MUTATION-ANCHOR: M-EVALEST-BUILD-CORPUS(不核 corpus_lock_sha256 -> 别的语料的 build 报告被绑定)
  if (plan.corpus_lock_sha256 !== i.corpusLockSha256) throw mismatch();
  return plan;
}
