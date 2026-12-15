/**
 * `kw eval-judge`(CONTRACT §16.6,S2.5c):真判定器经完整 ModelPipeline(预算 / 审批 / 账本全在)跑冻结对集,
 * 写 `D/eval/judge-quality-<run>.json`,并用 verifyQualityReport 同口径给出是否可作放行线 4 证据。
 * 组合根层:负责读对集、装配、落盘;打分与报告构造在 `eval/judge-run.ts`(纯)。
 */
import { httpWireVersion } from '../adapters/registry.js';
import { judgePairs, buildQualityReport } from '../eval/judge-run.js';
import { assertContractScale, digestOf, parseFreeze, parsePairs } from '../eval/judge-pairs.js';
import type { Freeze, JudgePair } from '../eval/judge-pairs.js';
import { verifyQualityReport } from '../eval/judge-quality.js';
import type { QualityReport } from '../eval/judge-quality.js';
import type { ValidatedConfig } from '../config/types.js';
import { mkdirs, readSmallFile, writeNewFile } from '../fs/util.js';
import {
  createModelSupportJudge,
  JUDGE_PROMPT_VERSION,
  VERIFY_OUTPUT_CAP,
} from '../model/judge.js';
import { KwError } from '../ports/errors.js';
import { isLoopbackHost, splitEndpoint } from '../util/endpoint.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import { approveForJudgeEval, guardOf, JUDGE_EVAL_CATEGORY, wireModel } from './compose.js';
import type { CliHost } from './host.js';

const bad = (reason: string): never => {
  throw new KwError('E_EVAL_JUDGE_PAIRS', { reason });
};

async function readFrozen(host: CliHost, name: string): Promise<Uint8Array> {
  let b: Uint8Array | null;
  try {
    b = await readSmallFile(host.fs, `${host.fixtureRoot}/judge-quality/${name}`);
  } catch {
    return bad(`unreadable:${name}`);
  }
  return b ?? bad(`missing:${name}`);
}

/** 读冻结对集:FREEZE.json、PAIRS.sha256、pairs.json 三者互相核对;任何不符 -> E_EVAL_JUDGE_PAIRS(在构造适配器之前)。 */
export async function loadFrozenPairs(
  host: CliHost,
): Promise<{ freeze: Freeze; pairs: JudgePair[] }> {
  const freeze = parseFreeze(await readFrozen(host, 'FREEZE.json'));
  const digests = new TextDecoder().decode(await readFrozen(host, 'PAIRS.sha256'));
  if (digestOf(digests, 'pairs.json') !== freeze.pairs_sha256) bad('digest_file_mismatch');
  const pairs = parsePairs(await readFrozen(host, 'pairs.json'), freeze.pairs_sha256);
  assertContractScale(pairs);
  return { freeze, pairs };
}

export async function cmdEvalJudge(
  host: CliHost,
  cfg: ValidatedConfig,
  emit: (fields: Record<string, unknown>) => void,
): Promise<void> {
  const { freeze, pairs } = await loadFrozenPairs(host);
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
      prompt_version: JUDGE_PROMPT_VERSION,
      wire_version: httpWireVersion(adapter, m.protocol),
      tokens_charged: usage.build_charged,
      run_at: host.clock.now().toISOString(),
    });
    outcome = 'stopped';
  } finally {
    await budget.closeBuild(runId, outcome);
  }

  const path = `${D}/eval/judge-quality-${runId}.json`;
  const tmp = `${path}.tmp-${host.proc.newNonce()}`;
  await guard.checkOutput(`${D}/eval`);
  await writeNewFile(host.fs, tmp, utf8(canonicalJson(report) + '\n'));
  await host.fs.rename(tmp, path);

  const counts = { n_unsupported: report.n_unsupported, n_supported: report.n_supported };
  const v = verifyQualityReport(report, freeze, counts);
  emit({
    report_file: path,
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
