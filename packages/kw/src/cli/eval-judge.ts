/**
 * `kw eval-judge`(CONTRACT §16.6,S2.5c):真判定器经完整 ModelPipeline(预算 / 审批 / 账本全在)跑冻结对集,
 * 写 `D/eval/judge-quality-<run>.json`,并用 verifyQualityReport 同口径给出是否可作放行线 4 证据。
 * 组合根层:负责读对集、装配、落盘;打分与报告构造在 `eval/judge-run.ts`(纯)。
 */
import { httpWireVersion } from '../adapters/registry.js';
import { judgePairs, buildQualityReport } from '../eval/judge-run.js';
import { verifyQualityReport } from '../eval/judge-quality.js';
import type { QualityReport } from '../eval/judge-quality.js';
import type { ValidatedConfig } from '../config/types.js';
import { mkdirs, writeNewFile } from '../fs/util.js';
import { createModelSupportJudge, judgePromptOf, VERIFY_OUTPUT_CAP } from '../model/judge.js';
import { declaresSubject } from '../util/source-subject.js';
import { KwError } from '../ports/errors.js';
import { isLoopbackHost, splitEndpoint } from '../util/endpoint.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import { approveForJudgeEval, guardOf, JUDGE_EVAL_CATEGORY, wireModel } from './compose.js';
import type { CliHost } from './host.js';
import { loadFrozenPairs } from './judge-pairs-load.js';

export { loadFrozenPairs } from './judge-pairs-load.js';

export async function cmdEvalJudge(
  host: CliHost,
  cfg: ValidatedConfig,
  emit: (fields: Record<string, unknown>) => void,
): Promise<void> {
  const subject = declaresSubject(cfg.sources);
  const prompt = judgePromptOf(subject);
  const { freeze, pairs } = await loadFrozenPairs(host, subject);
  // 审批 / 凭据 / 传输安全先于任何构造与发送(失败即停,工厂与传输都未被调用)
  const approved = approveForJudgeEval(cfg, host);
  const m = cfg.model;
  const verifyModel = m.models?.verify;
  const adapter = m.adapter;
  if (verifyModel === undefined || (adapter !== 'gateway' && adapter !== 'claude-api'))
    throw new KwError('E_CONFIG_HALF', { path: 'model.models' });
  const ep = splitEndpoint(approved.dest.endpoint);
  if (ep === null)
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'bad_endpoint' });

  const D = cfg.paths.data_dir;
  const guard = guardOf(cfg, host);
  await guard.createPrivateDir(D);
  await guard.createPrivateDir(cfg.storage.local.root);
  await mkdirs(host.fs, `${D}/ledger`);
  await guard.createPrivateDir(`${D}/eval`);
  const stamp = host.clock.now().toISOString().replace(/\D/g, '').slice(0, 14);
  const runId = `e${stamp}-${host.proc.newNonce()}`;

  const { budget, model } = wireModel(cfg, host, approved, runId);
  await budget.openBuild(runId);
  const judge = createModelSupportJudge({
    pipeline: model,
    buildId: runId,
    categories: [JUDGE_EVAL_CATEGORY],
    maxOutputTokens: VERIFY_OUTPUT_CAP,
    prompt,
  });
  let outcome: 'stopped' | 'failed' = 'failed';
  let report: QualityReport;
  try {
    const { rejected } = await judgePairs(pairs, judge);
    const usage = await budget.usage(runId);
    report = buildQualityReport(pairs, rejected, freeze, {
      adapter,
      model: verifyModel,
      // 自报字段:由组合根按解析出的 origin 写入;不可独证(验收另核提交与网关登记)
      endpoint_kind: isLoopbackHost(ep.hostname) ? 'loopback' : 'remote',
      endpoint_origin_sha256: sha256Hex(ep.origin),
      prompt_version: prompt.version,
      wire_version: httpWireVersion(adapter, m.protocol),
      tokens_charged: usage.build_charged,
      run_at: host.clock.now().toISOString(),
    });
    outcome = 'stopped';
  } finally {
    await budget.closeBuild(runId, outcome);
  }

  const file = `eval/judge-quality-${runId}.json`;
  const path = `${D}/${file}`;
  const tmp = `${path}.tmp-${host.proc.newNonce()}`;
  await guard.checkOutput(`${D}/eval`);
  await writeNewFile(host.fs, tmp, utf8(canonicalJson(report) + '\n'));
  await host.fs.rename(tmp, path);

  const counts = { n_unsupported: report.n_unsupported, n_supported: report.n_supported };
  const v = verifyQualityReport(report, freeze, counts);
  emit({
    // 相对 data_dir:输出不带本机目录名(§19.26-dp)
    // MUTATION-ANCHOR: M-JUDGE-REPORT-RELPATH
    report_file: file,
    verdict: report.verdict,
    missed: report.missed,
    false_rejected: report.false_rejected,
    recall: report.recall,
    false_reject: report.false_reject,
    tokens_charged: report.tokens_charged,
    denied: judge.denied.length,
    accepted: v.ok,
  });
  if (!v.ok) throw new KwError('E_EVAL_JUDGE_FAIL', { reasons: v.reasons.join(',') });
}
