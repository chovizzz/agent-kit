/**
 * `kw eval-judge --estimate`(real 配置;CONTRACT §19.25,S5.2c-2)的估算入口:合成批(`judge_quality` / `smoke`)的计划与上界。
 * 能力面刻意收窄:入口只收只读 fs 与对集所在根;**不读任何环境变量**(宿主的 env 对象根本不传进来)、不读 key / 端点、不读 pin / grant /
 * 真语料预算确认、不读 `egress.synthetic_batch` 指向的两个文件(它们此时尚不存在)、不构造传输 / 适配器、不发网络、无子进程。
 * 唯一读取:冻结对集三个文件(经 `loadFrozenPairs` 互核);计划的输入上界来自不经适配器的纯函数 `wireInputUpperBound`。
 * 本模块是 `real-estimate.ts` 的兄弟:不引 `compose` / `eval-judge` 等组合根(`test/gates` 钉住传递闭包)。
 */
import { httpWireVersion } from '../adapters/codecs.js';
import { wireInputUpperBound } from '../adapters/wire-bound.js';
import type { ValidatedConfig } from '../config/types.js';
import { fsPortOfReadOnly, readOnlyFsOf } from '../fs/read-only.js';
import type { ReadOnlyFs } from '../fs/read-only.js';
import {
  JUDGE_PROMPT_VERSION,
  JUDGE_SYSTEM,
  judgeUser,
  VERIFY_OUTPUT_CAP,
} from '../model/judge.js';
import { KwError } from '../ports/errors.js';
import type { ReportSink } from '../realcorpus/estimate-report.js';
import { planDigest } from '../realcorpus/run-plan.js';
import { qualityPlanOf, smokePlanOf } from '../realcorpus/synthetic-plan.js';
import type { QualityPlan, SmokePlan, SyntheticPlan } from '../realcorpus/synthetic-plan.js';
import { REAL_PIN_ENV_PREFIX } from '../realcorpus/pins.js';
// MUTATION-ANCHOR: M-SYNBATCH-JUDGE-EST-CLOSURE(改引组合根 `eval-judge` 取对集 -> 传递闭包依赖闸红)
import { loadFrozenPairs } from './judge-pairs-load.js';

/** 宿主侧入参:只读 fs 与对集根;没有 env、时钟、写类 fs 方法。 */
export type JudgeEstimateHost = { fs: ReadOnlyFs; fixtureRoot: string };

export type JudgeEstimateResult = {
  fields: Record<string, unknown>;
  exit: 0;
  /** 仅在注入了 `ReportSink` 时出现。 */
  reports?: { judge_quality: 'written' | 'unchanged'; smoke: 'written' | 'unchanged' };
};

const reserved = (n: string | undefined): boolean =>
  n !== undefined && (n.startsWith(REAL_PIN_ENV_PREFIX) || n === 'KW_CONFIG');

export async function runJudgeEstimate(
  host: JudgeEstimateHost,
  cfg: ValidatedConfig,
  sink?: ReportSink<SyntheticPlan>,
): Promise<JudgeEstimateResult> {
  // 变量名冲突检查先于一切读取(本入口不读 env,检查仍保留:同一配置在 `build --estimate` 下同样被拒,口径一致)
  const ee = cfg.model.endpoint_env;
  const ak = cfg.model.api_key_env;
  // MUTATION-ANCHOR: M-SYNBATCH-NAME-CLASH(去掉 -> 配置把密钥 / 端点变量名指向 pin 名或互相同名仍出报告)
  if ((ee !== undefined && ee === ak) || reserved(ee) || reserved(ak))
    throw new KwError('E_CONFIG', { path: 'model.endpoint_env', reason: 'aliases_key' });
  const adapterId = cfg.model.adapter;
  if (adapterId !== 'gateway' && adapterId !== 'claude-api')
    throw new KwError('E_CONFIG', { path: 'model.adapter', reason: 'wire_version' });
  const models = cfg.model.models;
  if (models === undefined)
    throw new KwError('E_CONFIG', { path: 'model.models', reason: 'missing' });
  // MUTATION-ANCHOR: M-SYNBATCH-NO-READ(此处对 `cfg.egress.synthetic_batch` 的两个路径做 stat / 打开 / 读 -> P22 的 fs 调用计数红;本入口只许读冻结对集)
  const wire = httpWireVersion(adapterId, cfg.model.protocol);
  const fs = fsPortOfReadOnly(readOnlyFsOf(host.fs));
  const { freeze, pairs } = await loadFrozenPairs({ fs, fixtureRoot: host.fixtureRoot });
  // 每个调用的输入上界:与真发送同一请求构造(`judgeUser` + `JUDGE_SYSTEM`)、同一上界公式;模型名只取 verify
  const bounds = pairs.map((p) =>
    wireInputUpperBound(wire, [models.verify], {
      system: JUDGE_SYSTEM,
      user: judgeUser({ chunk_text: p.chunk_text, quote: p.quote, fields: p.fields }),
    }),
  );
  const common = {
    pairs_sha256: freeze.pairs_sha256,
    wire_version: wire,
    judge_prompt_version: JUDGE_PROMPT_VERSION,
    model: models.verify,
    output_cap: VERIFY_OUTPUT_CAP,
    retry_max_attempts: cfg.model.retry.max_attempts,
  };
  const quality: QualityPlan = qualityPlanOf({
    ...common,
    calls: pairs.length,
    input_tokens: bounds.reduce((a, b) => a + b, 0),
  });
  // 冒烟只发 1 次调用,发哪一对不由计划决定 -> 输入上界取全对集的最大值(不低于任何一对的实际上界)
  const smoke: SmokePlan = smokePlanOf({
    ...common,
    calls: 1,
    input_tokens: Math.max(...bounds),
  });
  const summary = (p: QualityPlan | SmokePlan): Record<string, unknown> => ({
    plan_sha256: planDigest(p),
    calls: p.calls,
    per_pass: p.tokens.per_pass,
    worst: p.tokens.worst,
  });
  const fields: Record<string, unknown> = {
    estimate_scope: 'synthetic_batch',
    judge_quality: summary(quality),
    smoke: summary(smoke),
    note: 'not_a_budget_confirmation',
  };
  // 不带写端口 = 零写入(默认路径)
  if (sink === undefined) return { fields, exit: 0 };
  const q = await sink.commit(quality);
  const s = await sink.commit(smoke);
  return {
    fields,
    exit: 0,
    reports: {
      judge_quality: q.written ? 'written' : 'unchanged',
      smoke: s.written ? 'written' : 'unchanged',
    },
  };
}
