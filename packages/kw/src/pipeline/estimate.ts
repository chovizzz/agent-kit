import { estimatePlan } from '../budget/gate.js';
import { dailyCharged, dayOf } from '../budget/accounting.js';
import { replayBytes } from '../budget/ledger-core.js';
import type { CallPlan, Estimate } from '../budget/types.js';
import { chunkFile } from '../chunk/chunker.js';
import type { ValidatedConfig } from '../config/types.js';
import { readSmallFile } from '../fs/util.js';
import { CURATE_SYSTEM, curateUser } from '../model/curate.js';
import { CANDIDATES_PER_CHUNK_MAX, EXTRACT_SYSTEM, extractUser } from '../model/extract.js';
import {
  JUDGE_SYSTEM,
  VERIFY_OUTPUT_CAP,
  judgeUser,
  worstCaseJudgeRequest,
} from '../model/judge.js';
import { reservationOf } from '../model/reservation.js';
import {
  MAX_ATTRIBUTE_CHARS,
  MAX_ENTITY_TYPE_CHARS,
  MAX_KEY_CHARS,
  MAX_SCOPE_CHARS,
} from '../evidence/bind.js';
import { ParseReject } from '../parse/errors.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import type { ModelAdapter } from '../ports/model.js';
import { parseParamsOf } from '../source/parse-params.js';
import type { SourceReader } from '../source/reader.js';
import type { FactSummary } from '../render/types.js';

/**
 * 每事实摘要行的保守上界:各字段取绑定阶段的运行时上限(evidence/bind.ts 同源常量),按最坏转义填充
 * (控制字符 6 字节 / code point);fact_id 为 `f-` + 24 个十六进制字符,上界取 80。
 */
export const worstSummary = (): FactSummary => ({
  fact_id: 'x'.repeat(80) as FactSummary['fact_id'],
  entity_type: '\u0001'.repeat(MAX_ENTITY_TYPE_CHARS),
  entity_key: '\u0001'.repeat(MAX_KEY_CHARS),
  attribute: '\u0001'.repeat(MAX_ATTRIBUTE_CHARS),
  scope: '\u0001'.repeat(MAX_SCOPE_CHARS),
  outcome: 'unconfirmed' as FactSummary['outcome'],
});

export type EstimateDeps = {
  cfg: ValidatedConfig;
  fs: FsPort;
  clock: Clock;
  /** 必须是 dryRun 的 SourceReader(不写 D/ 下任何文件)。 */
  source: SourceReader;
  adapter: Pick<ModelAdapter, 'inputUpperBound'>;
};

/** 只读账本得到「今日已计」;不取锁、不创建文件(estimate 不写 D/ 下任何东西)。 */
export async function todayChargedReadOnly(
  d: Pick<EstimateDeps, 'cfg' | 'fs' | 'clock'>,
): Promise<number> {
  // 只有「文件不存在」才是 0;符号链接 / 非常规文件 / 超限 / I/O 错误一律上抛(fail-closed,不把未知当作额度充足)
  const b = await readSmallFile(d.fs, `${d.cfg.paths.data_dir}/ledger/usage.jsonl`);
  if (b === null) return 0;
  const st = replayBytes(b).state;
  return dailyCharged(st, dayOf(d.clock.now(), d.cfg.model.budget.timezone, st.lastDay));
}

/** `kw build --estimate`(§7.7):枚举 / 授权 / 打开 / 扫描 / 切块的 dry-run + 保守上界;不写快照、不分配代际。 */
export async function estimateBuild(d: EstimateDeps): Promise<Estimate & { chunks: number }> {
  const snap = await d.source.freeze(d.cfg, 0);
  const m = snap.manifest;
  const plan: CallPlan[] = [];
  let chunks = 0;
  const out = d.cfg.model.params.max_output_tokens;
  for (const f of m.files) {
    const b = await snap.readVerified(f.path);
    let cs;
    try {
      cs = chunkFile(
        m.snapshot_id,
        f.path,
        f.frozen_sha256,
        f.format,
        b,
        parseParamsOf(m, f.source_id),
      );
    } catch (e) {
      if (e instanceof ParseReject) continue;
      throw e;
    }
    for (const c of cs) {
      chunks++;
      plan.push({
        purpose: 'extract',
        ...reservationOf(d.adapter, { system: EXTRACT_SYSTEM, user: extractUser(c) }, out),
      });
      const one = reservationOf(
        d.adapter,
        { system: JUDGE_SYSTEM, user: judgeUser(worstCaseJudgeRequest(c.text, c.format)) },
        VERIFY_OUTPUT_CAP,
      );
      for (let i = 0; i < CANDIDATES_PER_CHUNK_MAX; i++) plan.push({ purpose: 'verify', ...one });
    }
  }
  const summaries = Array.from({ length: chunks * CANDIDATES_PER_CHUNK_MAX }, worstSummary);
  plan.push({
    purpose: 'curate',
    ...reservationOf(d.adapter, { system: CURATE_SYSTEM, user: curateUser(summaries) }, out),
  });
  const est = estimatePlan(plan, d.cfg.model.budget, await todayChargedReadOnly(d));
  if (!Number.isFinite(est.total)) throw new KwError('E_INTERNAL', { reason: 'estimate' });
  return { ...est, chunks };
}
