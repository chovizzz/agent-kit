import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createBudgetGate } from '../../src/budget/gate.js';
import { createMemoryLedger } from '../../src/budget/ledger.js';
import { realBuildId } from '../../src/budget/quota-id.js';
import { createQuotaChargedView } from '../../src/budget/quota-view.js';
import { KwError } from '../../src/ports/errors.js';
import type { BatchBudgetRequest } from '../../src/realcorpus/batch-budget.js';
import { createBatchQuotaBudgetPort } from '../../src/realcorpus/batch-budget-port.js';
import type {
  BatchQuotaRequest,
  QuotaChargedReader,
} from '../../src/realcorpus/batch-budget-port.js';
import { planDigest } from '../../src/realcorpus/run-plan.js';
import { QUALITY_CALLS, qualityPlanOf, smokePlanOf } from '../../src/realcorpus/synthetic-plan.js';
import type { SyntheticPlan, SyntheticPlanInput } from '../../src/realcorpus/synthetic-plan.js';
import { BUDGET, ManualClock, ManualScheduler } from '../helpers/budget-env.js';
import { holds } from '../helpers/prop.js';

/** KW5 S5.2c-1a(CONTRACT §19.24a):`createBatchQuotaBudgetPort.approve` 的四步:自洽 / 估算 <= 确认额度 / 额度尚余 / 无副作用。全部合成值。 */
const QID = 'c'.repeat(64);
const base = (): SyntheticPlanInput => ({
  pairs_sha256: 'a'.repeat(64),
  wire_version: ['wire', 'v1'].join('-'),
  judge_prompt_version: 'jp-1',
  model: 'model-v',
  output_cap: 512,
  retry_max_attempts: 3,
  calls: QUALITY_CALLS,
  input_tokens: 40_000,
});
const quality = (): SyntheticPlan => qualityPlanOf(base());
const smoke = (): SyntheticPlan => smokePlanOf({ ...base(), calls: 1, input_tokens: 900 });
const reqOf = (p: SyntheticPlan, o: Partial<BatchQuotaRequest> = {}): BatchQuotaRequest => ({
  kind: p.kind,
  plan: p,
  plan_sha256: planDigest(p),
  quota_id: QID,
  max_tokens: p.tokens.worst,
  ...o,
});
const reader = (n: number | (() => never)): QuotaChargedReader => ({
  charged: () => (typeof n === 'number' ? Promise.resolve(n) : Promise.reject(n())),
});
const outcome = async (r: BatchBudgetRequest, charged: number | (() => never) = 0) => {
  const [s] = await Promise.allSettled([
    createBatchQuotaBudgetPort({ quota: reader(charged) }).approve(r),
  ]);
  if (s.status === 'fulfilled') return 'OK';
  const e = s.reason as unknown;
  return e instanceof KwError ? `${e.code}:${String(e.detail['part'])}` : `RAW:${String(e)}`;
};

describe('approve:放行与四类拒绝(估算上界 / 额度尚余 / 计划自洽 / 额度未绑定)', () => {
  it('正:cap = worst 且额度未被占用 -> 放行(质量批与冒烟批)', async () => {
    expect(await outcome(reqOf(quality()))).toBe('OK');
    expect(await outcome(reqOf(smoke()))).toBe('OK');
  });
  it('估算 > 确认额度 -> estimate_exceeds(差 1 即拒;恰等放行)', async () => {
    const p = quality();
    expect(await outcome(reqOf(p, { max_tokens: p.tokens.worst - 1 }))).toBe(
      'E_REAL_BUDGET_UNCONFIRMED:estimate_exceeds',
    );
    expect(await outcome(reqOf(p, { max_tokens: p.tokens.worst }))).toBe('OK');
  });
  it('额度尚余:余量 < 整批 worst -> quota_exhausted(但 >= 单笔);余量恰 = worst 放行', async () => {
    const p = quality();
    const cap = p.tokens.worst * 2;
    const want = (n: string): string => `E_REAL_BUDGET_UNCONFIRMED:${n}`;
    // 余量 = worst - 1:够若干笔、不够整批
    expect(await outcome(reqOf(p, { max_tokens: cap }), cap - p.tokens.worst + 1)).toBe(
      want('quota_exhausted'),
    );
    expect(await outcome(reqOf(p, { max_tokens: cap }), cap - p.tokens.worst)).toBe('OK');
    // 余量 < 一次最小调用(output_cap)
    expect(await outcome(reqOf(p, { max_tokens: cap }), cap - p.output_cap + 1)).toBe(
      want('quota_exhausted'),
    );
    // 已计额超过确认额度(余量为负)
    expect(await outcome(reqOf(p, { max_tokens: cap }), cap + 5)).toBe(want('quota_exhausted'));
  });
  it('计划不自洽 / 被改小 / 摘要不符 / kind 不符 -> plan_changed;kind 非法 -> kind', async () => {
    const p = quality();
    const forged = { ...p, tokens: { ...p.tokens, worst: 1 } } as SyntheticPlan;
    const extra = { ...p, extra: 1 } as unknown as SyntheticPlan;
    const lowOut = { ...p, tokens: { ...p.tokens, per_pass: 1 } } as SyntheticPlan;
    const pc = 'E_REAL_BUDGET_UNCONFIRMED:plan_changed';
    expect(await outcome(reqOf(forged, { plan_sha256: planDigest(forged) }))).toBe(pc);
    expect(await outcome(reqOf(lowOut, { plan_sha256: planDigest(lowOut) }))).toBe(pc);
    expect(await outcome(reqOf(extra, { plan_sha256: planDigest(extra) }))).toBe(pc);
    expect(await outcome(reqOf(p, { plan_sha256: 'f'.repeat(64) }))).toBe(pc);
    expect(await outcome(reqOf(p, { kind: 'smoke' }))).toBe(pc);
    expect(await outcome(reqOf(p, { plan: undefined as never }))).toBe(pc);
    expect(await outcome(reqOf(p, { kind: 'x' as never }))).toBe('E_REAL_BUDGET_UNCONFIRMED:kind');
  });
  it('额度未绑定(缺 / 非法额度身份 / 额度数值)-> quota_unbound(不取缺省)', async () => {
    const p = quality();
    const qu = 'E_REAL_BUDGET_UNCONFIRMED:quota_unbound';
    for (const o of [
      { quota_id: undefined },
      { quota_id: 'C'.repeat(64) },
      { quota_id: QID.slice(1) },
      { max_tokens: undefined },
      { max_tokens: 0 },
      { max_tokens: -5 },
      { max_tokens: 1.5 },
      { max_tokens: Number.NaN },
    ] as Array<Partial<BatchQuotaRequest>>)
      expect(await outcome(reqOf(p, o)), JSON.stringify(o)).toBe(qu);
  });
  it('额度读取失败 / 读出非法值 -> ledger_unreadable(拒,不当 0)', async () => {
    const lu = 'E_REAL_BUDGET_UNCONFIRMED:ledger_unreadable';
    const p = quality();
    expect(
      await outcome(reqOf(p), () => {
        throw new KwError('E_LEDGER_BUSY');
      }),
    ).toBe(lu);
    expect(
      await outcome(reqOf(p), () => {
        throw new Error('boom');
      }),
    ).toBe(lu);
    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])
      expect(await outcome(reqOf(p), bad), String(bad)).toBe(lu);
  });
});

describe('P21 最小调用公式与整批需求(属性)', () => {
  it('approve 放行 <=> worst <= cap 且 cap - 已计额 >= worst;余量 < output_cap 时任何单笔预留必被额度层拒(n_min 是真下界)', async () => {
    await holds(
      fc.asyncProperty(
        fc.constantFrom(quality, smoke),
        fc.integer({ min: 0, max: 400_000 }),
        fc.integer({ min: 0, max: 400_000 }),
        async (mk, capExtra, charged) => {
          const p = mk();
          const cap = p.tokens.worst + capExtra;
          const got = await outcome(reqOf(p, { max_tokens: cap }), charged);
          const remaining = cap - charged;
          if ((got === 'OK') !== remaining >= p.tokens.worst) return false;
          if (remaining < p.output_cap && charged <= cap) {
            // 真账本上复核:预留到已计额 = charged 后,任何 n >= output_cap 的单笔预留都被拒
            const clock = new ManualClock();
            const ledger = createMemoryLedger(clock);
            const gate = createBudgetGate({
              ledger,
              clock,
              budget: {
                ...BUDGET,
                call_max_tokens: 10_000_000,
                build_max_tokens: 1e9,
                daily_max_tokens: 1e9,
                max_concurrency: 100,
              },
              timeoutMs: 120_000,
              corpus: 'fixture',
              adapterBound: 'enforced',
              scheduler: new ManualScheduler(clock),
              quota: { id: QID, maxTokens: cap },
            });
            if (charged > 0 && charged <= cap) {
              const pre = await gate.reserve({
                build_id: realBuildId(QID, 'n0'),
                call_id: 'pre',
                attempt: 1,
                purpose: 'verify',
                input_upper: charged - 1,
                output_cap: 1,
              });
              if (pre.kind !== 'reserved') return false;
            }
            const one = await gate.reserve({
              build_id: realBuildId(QID, 'n0'),
              call_id: 'one',
              attempt: 1,
              purpose: 'verify',
              input_upper: 0,
              output_cap: p.output_cap,
            });
            if (one.kind !== 'denied') return false;
          }
          return true;
        },
      ),
      { numRuns: 40, seed: 20261218 },
    );
  });
});

const outcome2 = async (
  port: ReturnType<typeof createBatchQuotaBudgetPort>,
  r: BatchBudgetRequest,
): Promise<string> => {
  const [s] = await Promise.allSettled([port.approve(r)]);
  if (s.status === 'fulfilled') return 'OK';
  const e = s.reason as unknown;
  return e instanceof KwError ? `${e.code}:${String(e.detail['part'])}` : `RAW:${String(e)}`;
};

describe('approve 无副作用(不占额度)与端到端:额度只在逐笔预留时占用', () => {
  it('重复 approve 不改变账本;预留之后同一额度的下一次 approve 看到已计额', async () => {
    const clock = new ManualClock();
    const ledger = createMemoryLedger(clock);
    const view = createQuotaChargedView(ledger);
    const port = createBatchQuotaBudgetPort({ quota: view });
    const p = smoke();
    const cap = p.tokens.worst * 2;
    const gate = createBudgetGate({
      ledger,
      clock,
      budget: {
        ...BUDGET,
        call_max_tokens: 100_000,
        build_max_tokens: 1e9,
        daily_max_tokens: 1e9,
        max_concurrency: 50,
      },
      timeoutMs: 120_000,
      corpus: 'fixture',
      adapterBound: 'enforced',
      scheduler: new ManualScheduler(clock),
      quota: { id: QID, maxTokens: cap },
    });
    const r = reqOf(p, { max_tokens: cap });
    for (let i = 0; i < 5; i++) await port.approve(r);
    expect(ledger.text()).toBe('');
    const got = await gate.reserve({
      build_id: realBuildId(QID, 'n0'),
      call_id: 'c1',
      attempt: 1,
      purpose: 'verify',
      input_upper: p.tokens.worst + 1 - p.output_cap,
      output_cap: p.output_cap,
    });
    expect(got.kind).toBe('reserved');
    // 已计额 = worst + 1,余量 = worst - 1 < 整批需求:下一次 approve 早拒(先于装配)
    expect(await outcome2(port, r)).toBe('E_REAL_BUDGET_UNCONFIRMED:quota_exhausted');
  });
});
