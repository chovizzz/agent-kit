import { estimatePlan } from '../budget/gate.js';
import { dailyCharged, dayOf } from '../budget/accounting.js';
import { replayBytes } from '../budget/ledger-core.js';
import type { CallPlan, Estimate } from '../budget/types.js';
import { chunkFile } from '../chunk/chunker.js';
import type { ValidatedConfig } from '../config/types.js';
import { readSmallFile } from '../fs/util.js';
import { CURATE_SYSTEM, curateUser } from '../model/curate.js';
import {
  CANDIDATES_PER_CHUNK_MAX,
  extractPromptCfgOf,
  extractSystemOf,
  extractUser,
} from '../model/extract.js';
import {
  VERIFY_OUTPUT_CAP,
  judgePromptOf,
  judgeUser,
  worstCaseJudgeRequest,
} from '../model/judge.js';
import { reservationOf } from '../model/reservation.js';
import {
  MAX_ATTRIBUTE_BYTES,
  MAX_ENTITY_TYPE_BYTES,
  MAX_KEY_BYTES,
  MAX_SCOPE_BYTES,
} from '../evidence/bind.js';
import { ParseReject } from '../parse/errors.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import type { ModelAdapter } from '../ports/model.js';
import { parseParamsOf } from '../source/parse-params.js';
import type { SourceReader } from '../source/reader.js';
import { subjectOf } from '../source/subject.js';
import { declaresSubject } from '../util/source-subject.js';
import type { FactSummary } from '../render/types.js';

/**
 * 每事实摘要行的保守上界(§7.7:≤ 200 字):各字段取绑定阶段的序列化字节上限(evidence/bind.ts 同源常量)填满,
 * 由真实序列化计量;fact_id 为 `f-` + 24 个十六进制字符,上界取 80。
 */
export const worstSummary = (): FactSummary => ({
  fact_id: 'x'.repeat(80) as FactSummary['fact_id'],
  entity_type: 'x'.repeat(MAX_ENTITY_TYPE_BYTES),
  entity_key: 'x'.repeat(MAX_KEY_BYTES),
  attribute: 'x'.repeat(MAX_ATTRIBUTE_BYTES),
  scope: 'x'.repeat(MAX_SCOPE_BYTES),
  outcome: 'unconfirmed' as FactSummary['outcome'],
});

export type EstimateDeps = {
  cfg: ValidatedConfig;
  fs: FsPort;
  clock: Clock;
  /** 必须是 dryRun 的 SourceReader(不写 D/ 下任何文件)。 */
  source: SourceReader;
  adapter: Pick<ModelAdapter, 'inputUpperBound'>;
  /**
   * 是否把 `curate` 计入(缺省 true,既有行为不变)。`corpus: real` 的构建不发 `curate` 请求(§19.12 ①),
   * 估算键恒为 0:real 估算入口传 `false`。
   */
  curate?: boolean;
  /**
   * 「今日已计」的读取函数(缺省 = 宽松的 `todayChargedReadOnly`,既有行为不变)。real 估算入口注入严格版本:
   * 只有可信父链下叶子不存在才算 0,其余(链接 / 非常规文件 / 半行 / 损坏 / 父链变化)一律上抛(§19.16)。
   */
  charged?: () => Promise<number>;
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
export async function estimateBuild(
  d: EstimateDeps,
): Promise<Estimate & { chunks: number; calls: { extract: number; verify: number } }> {
  const snap = await d.source.freeze(d.cfg, 0);
  const m = snap.manifest;
  const plan: CallPlan[] = [];
  let chunks = 0;
  const out = d.cfg.model.params.max_output_tokens;
  // MUTATION-ANCHOR: M-EXT2-ESTIMATE-SAME-SOURCE(估算改用别的系统提示词 -> 估算与真实请求不同源,同源用例红)
  const extractSystem = extractSystemOf(extractPromptCfgOf(d.cfg));
  const verifySystem = judgePromptOf(declaresSubject(d.cfg.sources)).system;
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
        subjectOf(m, f.source_id),
      );
    } catch (e) {
      if (e instanceof ParseReject) continue;
      throw e;
    }
    for (const c of cs) {
      chunks++;
      plan.push({
        purpose: 'extract',
        ...reservationOf(d.adapter, { system: extractSystem, user: extractUser(c) }, out),
      });
      const one = reservationOf(
        d.adapter,
        // MUTATION-ANCHOR: M-SUBJ-ESTIMATE(上界里不带声明 -> 估算低于真实判定请求)
        {
          system: verifySystem,
          user: judgeUser(worstCaseJudgeRequest(c.text, c.source_subject)),
        },
        VERIFY_OUTPUT_CAP,
      );
      for (let i = 0; i < CANDIDATES_PER_CHUNK_MAX; i++) plan.push({ purpose: 'verify', ...one });
    }
  }
  // MUTATION-ANCHOR: M-S53B-EST-NO-CURATE(real 估算计入 curate -> 估算含一次不会发出的整理调用,与 §19.12 ① 不符)
  if (d.curate !== false) {
    const summaries = Array.from({ length: chunks * CANDIDATES_PER_CHUNK_MAX }, worstSummary);
    plan.push({
      purpose: 'curate',
      ...reservationOf(d.adapter, { system: CURATE_SYSTEM, user: curateUser(summaries) }, out),
    });
  }
  const today = d.charged !== undefined ? await d.charged() : await todayChargedReadOnly(d);
  const est = estimatePlan(plan, d.cfg.model.budget, today);
  if (!Number.isFinite(est.total)) throw new KwError('E_INTERNAL', { reason: 'estimate' });
  // 各用途计划调用数(只增字段;S5.2b-1 的运行计划据此给出 calls)。curate 不计:real 路径恒不发
  const calls = { extract: 0, verify: 0 };
  for (const c of plan)
    if (c.purpose === 'extract') calls.extract++;
    else if (c.purpose === 'verify') calls.verify++;
  return { ...est, chunks, calls };
}
