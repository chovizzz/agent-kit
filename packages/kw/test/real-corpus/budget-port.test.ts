import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createAnswerQuotaChargedView } from '../../src/budget/answer-daily.js';
import type { AnswerLedgerDir } from '../../src/budget/answer-daily.js';
import { createAnswerGate } from '../../src/budget/answer-gate.js';
import { createMemoryAnswerLedger } from '../../src/budget/answer-ledger.js';
import { createBudgetGate } from '../../src/budget/gate.js';
import { createMemoryLedger } from '../../src/budget/ledger.js';
import { realBuildId } from '../../src/budget/quota-id.js';
import { createQuotaChargedView } from '../../src/budget/quota-view.js';
import { KwError } from '../../src/ports/errors.js';
import { quotaIdentity } from '../../src/realcorpus/budget.js';
import type { BudgetRequest } from '../../src/realcorpus/budget.js';
import { createQuotaBudgetPort } from '../../src/realcorpus/budget-port.js';
import type { QuotaUsedReader } from '../../src/realcorpus/budget-port.js';
import type { BudgetConfirmation } from '../../src/realcorpus/records.js';
import { buildPlanOf, evalPlanOf, planDigest } from '../../src/realcorpus/run-plan.js';
import type {
  BuildPlan,
  BuildPlanInput,
  EvalPlan,
  EvalPlanInput,
} from '../../src/realcorpus/run-plan.js';
import { BUDGET, ManualClock, ManualScheduler } from '../helpers/budget-env.js';
import { IDENT } from '../helpers/answer-env.js';
import { holds } from '../helpers/prop.js';

/**
 * KW5 S5.2c-1b(CONTRACT §19.24b 第 7 条):`createQuotaBudgetPort.approve` 的四步:请求自洽 / 计划重算一致 / 估算 <= 确认额度 / 额度尚余 / 无副作用。
 * 全部合成值(无真实端点、凭据)。
 */
const H = (c: string): string => c.repeat(64);
const buildInput = (): BuildPlanInput => ({
  corpus_lock_sha256: H('1'),
  adapter: 'gateway',
  protocol: null,
  wire_version: 'wire-v1',
  models: { extract: 'model-e', verify: 'model-v' },
  prompt_versions: { extract: 'pe-1', verify: 'pv-1' },
  templates_sha256: { extract: 'e'.repeat(64), verify: 'f'.repeat(64) },
  chunker_version: 'ch-1',
  output_caps: { extract: 512, verify: 128 },
  retry_max_attempts: 2,
  calls: { extract: 10, verify: 40 },
  tokens: { extract: 20_000, verify: 30_000 },
});
const evalInput = (): EvalPlanInput => ({
  build_plan_sha256: H('2'),
  eval_lock_sha256: H('3'),
  arms: { model_id: 'model-a', budget: { max_tool_calls: 4, max_read_chars: 2000 } },
  answer_model: 'model-a',
  wire_version: 'wire-v1',
  protocol: null,
  answer_prompt_version: 'ap-1',
  output_cap_tokens: 512,
  output_max_bytes: 4096,
  retry_max_attempts: 2,
  sample_size: 11,
  tokens: { answer_wiki: 30_000, answer_control: 20_000 },
});
const bPlan = (): BuildPlan => buildPlanOf(buildInput());
const ePlan = (): EvalPlan => evalPlanOf(evalInput());

const GRANT = H('4');
const conf = (
  p: BuildPlan | EvalPlan,
  o: Partial<BudgetConfirmation> = {},
): BudgetConfirmation => ({
  by: 'owner-label',
  on: '2026-12-15',
  plan_sha256: planDigest(p),
  grant_sha256: GRANT,
  build_max_tokens: p.kind === 'build' ? p.tokens.worst : 1_000_000,
  ...(p.kind === 'eval' ? { eval_max_tokens: p.tokens.worst_total } : {}),
  ...o,
});
const reqOf = (
  p: BuildPlan | EvalPlan,
  o: Partial<BudgetRequest> = {},
  c?: BudgetConfirmation,
): BudgetRequest => {
  const confirmation = c ?? conf(p);
  return {
    kind: p.kind,
    confirmation,
    quotaId: quotaIdentity(confirmation),
    plan: { digest: planDigest(p), value: p },
    ...o,
  };
};
const reader = (n: number | (() => never)): QuotaUsedReader => ({
  charged: () => (typeof n === 'number' ? Promise.resolve(n) : Promise.reject(n())),
});
const NEVER: QuotaUsedReader = {
  charged: () => Promise.reject(new Error('wrong reader consulted')),
};
const outcome = async (
  r: BudgetRequest,
  charged: number | (() => never) = 0,
  side: 'main' | 'answer' = r.kind === 'eval' ? 'answer' : 'main',
): Promise<string> => {
  const port = createQuotaBudgetPort({
    main: side === 'main' ? reader(charged) : NEVER,
    answer: side === 'answer' ? reader(charged) : NEVER,
  });
  const [s] = await Promise.allSettled([port.approve(r)]);
  if (s.status === 'fulfilled') return 'OK';
  const e = s.reason as unknown;
  return e instanceof KwError ? `${e.code}:${String(e.detail['part'])}` : `RAW:${String(e)}`;
};
const U = (part: string): string => `E_REAL_BUDGET_UNCONFIRMED:${part}`;

describe('approve:放行与拒绝(自洽 / 重算一致 / 估算上界 / 额度尚余)', () => {
  it('正:cap = 估算上界且额度未被占用 -> 放行(build 取主账本视图,eval 取答题账本视图,不串)', async () => {
    expect(await outcome(reqOf(bPlan()))).toBe('OK');
    expect(await outcome(reqOf(ePlan()))).toBe('OK');
  });

  it('缺 plan -> plan_unwired(没有重算就没有「计划与确认一致」)', async () => {
    for (const p of [bPlan(), ePlan()]) {
      expect(await outcome(reqOf(p, { plan: undefined }))).toBe(U('plan_unwired'));
      expect(await outcome(reqOf(p, { plan: null as never }))).toBe(U('plan_unwired'));
    }
  });

  it('重算摘要与确认里的 plan_sha256 不等 -> plan_changed(确认文件摘要不被拿来自比)', async () => {
    for (const p of [bPlan(), ePlan()]) {
      const c = conf(p, { plan_sha256: H('f') });
      expect(await outcome(reqOf(p, {}, c))).toBe(U('plan_changed'));
    }
  });

  it('计划不自洽 / 被改小 / 摘要与计划不符 / 种类不符 / 非对象 -> plan_changed;kind 非法 -> kind', async () => {
    const p = bPlan();
    const small = { ...p, tokens: { ...p.tokens, worst: 1 } } as BuildPlan;
    const lowPer = { ...p, tokens: { ...p.tokens, per_pass: 1 } } as BuildPlan;
    const extra = { ...p, extra: 1 } as unknown as BuildPlan;
    for (const f of [small, lowPer, extra]) {
      // 摘要与确认都「自洽地」指向被伪造的计划:仍因计划不能由自身字段重建而拒
      const c = conf(f);
      expect(await outcome(reqOf(f, {}, c))).toBe(U('plan_changed'));
    }
    const e = ePlan();
    const eSmall = { ...e, tokens: { ...e.tokens, worst_total: 1 } } as EvalPlan;
    expect(await outcome(reqOf(eSmall, {}, conf(eSmall)))).toBe(U('plan_changed'));
    // 摘要字段与计划不符
    expect(await outcome(reqOf(p, { plan: { digest: H('9'), value: p } }))).toBe(U('plan_changed'));
    // 请求种类与计划种类不符
    expect(await outcome(reqOf(p, { kind: 'eval' }))).toBe(U('plan_changed'));
    expect(await outcome(reqOf(e, { kind: 'build' }))).toBe(U('plan_changed'));
    expect(await outcome(reqOf(p, { plan: { digest: planDigest(p), value: null as never } }))).toBe(
      U('plan_changed'),
    );
    expect(await outcome(reqOf(p, { kind: 'smoke' as never }))).toBe(U('kind'));
  });

  it('估算 > 确认额度 -> estimate_exceeds(差 1 即拒;恰等放行)', async () => {
    const b = bPlan();
    const e = ePlan();
    expect(await outcome(reqOf(b, {}, conf(b, { build_max_tokens: b.tokens.worst - 1 })))).toBe(
      U('estimate_exceeds'),
    );
    expect(await outcome(reqOf(b, {}, conf(b, { build_max_tokens: b.tokens.worst })))).toBe('OK');
    expect(
      await outcome(reqOf(e, {}, conf(e, { eval_max_tokens: e.tokens.worst_total - 1 }))),
    ).toBe(U('estimate_exceeds'));
    expect(await outcome(reqOf(e, {}, conf(e, { eval_max_tokens: e.tokens.worst_total })))).toBe(
      'OK',
    );
  });

  it('额度尚余:余量 < 一次 attempt 的需求 -> quota_exhausted;恰等放行(build 与 eval)', async () => {
    const b = bPlan();
    const bc = conf(b, { build_max_tokens: b.tokens.worst * 2 });
    expect(await outcome(reqOf(b, {}, bc), b.tokens.worst + 1)).toBe(U('quota_exhausted'));
    expect(await outcome(reqOf(b, {}, bc), b.tokens.worst)).toBe('OK');
    expect(await outcome(reqOf(b, {}, bc), b.tokens.worst * 2 + 5)).toBe(U('quota_exhausted'));

    const e = ePlan();
    // 额度 = k 次 attempt:已用 2 个 attempt 的量后,第 3 次恰够;再多 1 个 token 不够
    const need = e.tokens.worst_per_attempt;
    expect(e.tokens.worst_total).toBe(need * 3);
    expect(await outcome(reqOf(e), need * 2)).toBe('OK');
    expect(await outcome(reqOf(e), need * 2 + 1)).toBe(U('quota_exhausted'));
    expect(await outcome(reqOf(e), need * 3)).toBe(U('quota_exhausted'));
  });

  it('余量 < 一次最小调用 -> quota_exhausted,即使该计划自身没有需求(零调用计划;build 取 min(output_caps),eval 取 output_cap_tokens)', async () => {
    const zb = buildPlanOf({
      ...buildInput(),
      calls: { extract: 0, verify: 0 },
      tokens: { extract: 0, verify: 0 },
    });
    expect(zb.tokens.worst).toBe(0);
    const cb = conf(zb, { build_max_tokens: 1000 });
    // n_min = min(512, 128) = 128
    expect(await outcome(reqOf(zb, {}, cb), 1000 - 127)).toBe(U('quota_exhausted'));
    expect(await outcome(reqOf(zb, {}, cb), 1000 - 128)).toBe('OK');
    const ze = evalPlanOf({ ...evalInput(), tokens: { answer_wiki: 0, answer_control: 0 } });
    expect(ze.tokens.worst_per_attempt).toBe(0);
    const ce = conf(ze, { eval_max_tokens: 1000 });
    expect(await outcome(reqOf(ze, {}, ce), 1000 - 511)).toBe(U('quota_exhausted'));
    expect(await outcome(reqOf(ze, {}, ce), 1000 - 512)).toBe('OK');
  });

  it('额度未绑定:身份与确认记录推出的不符 / 缺 / 大写;确认额度缺失 / 非法 -> quota_unbound(不取缺省)', async () => {
    const b = bPlan();
    const e = ePlan();
    const id = quotaIdentity(conf(b));
    for (const q of [undefined, '', 'C'.repeat(64), id.slice(1), H('e')])
      expect(await outcome(reqOf(b, { quotaId: q as never })), String(q)).toBe(U('quota_unbound'));
    // 身份必须由「plan + grant」推出:grant 变了,旧身份不再成立
    expect(
      await outcome(reqOf(b, { quotaId: quotaIdentity(conf(b, { grant_sha256: H('7') })) })),
    ).toBe(U('quota_unbound'));
    for (const bad of [undefined, 0, -5, 1.5, Number.NaN])
      expect(
        await outcome(reqOf(b, {}, conf(b, { build_max_tokens: bad as never }))),
        String(bad),
      ).toBe(U('quota_unbound'));
    const noEval = conf(e);
    delete (noEval as { eval_max_tokens?: number }).eval_max_tokens;
    expect(await outcome(reqOf(e, {}, noEval))).toBe(U('quota_unbound'));
    expect(await outcome(reqOf(e, {}, conf(e, { eval_max_tokens: 0 })))).toBe(U('quota_unbound'));
    expect(await outcome(reqOf(b, { confirmation: undefined as never }))).toBe(U('quota_unbound'));
  });

  it('额度读取失败 / 读出非法值 -> ledger_unreadable(拒,不当 0);只问自己那一侧的视图', async () => {
    for (const p of [bPlan(), ePlan()]) {
      expect(
        await outcome(reqOf(p), () => {
          throw new KwError('E_LEDGER_BUSY');
        }),
      ).toBe(U('ledger_unreadable'));
      expect(
        await outcome(reqOf(p), () => {
          throw new Error('boom');
        }),
      ).toBe(U('ledger_unreadable'));
      for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])
        expect(await outcome(reqOf(p), bad), String(bad)).toBe(U('ledger_unreadable'));
    }
    // 问错了一侧的视图(build 去问答题视图)会读到 NEVER 的拒绝 -> 表现为 ledger_unreadable,而不是放行
    expect(await outcome(reqOf(bPlan()), 0, 'answer')).toBe(U('ledger_unreadable'));
    expect(await outcome(reqOf(ePlan()), 0, 'main')).toBe(U('ledger_unreadable'));
  });
});

describe('P16 计划重算同源:对任一计划字段的单点变更,确认一律失效', () => {
  it('build:重算 = 确认放行;改任一字段(重算与确认不同)-> plan_changed', async () => {
    const mut: Array<(i: BuildPlanInput) => void> = [
      (i) => void (i.corpus_lock_sha256 = H('5')),
      (i) => void (i.adapter = 'claude-api'),
      (i) => void (i.protocol = 'proto-x'),
      (i) => void (i.wire_version = 'wire-v2'),
      (i) => void (i.models.extract = 'model-e2'),
      (i) => void (i.models.verify = 'model-v2'),
      (i) => void (i.prompt_versions.extract = 'pe-2'),
      (i) => void (i.prompt_versions.verify = 'pv-2'),
      (i) => void (i.templates_sha256.extract = 'a'.repeat(64)),
      (i) => void (i.templates_sha256.verify = 'a'.repeat(64)),
      (i) => void (i.chunker_version = 'ch-2'),
      (i) => void (i.output_caps.extract = 513),
      (i) => void (i.output_caps.verify = 129),
      (i) => void (i.retry_max_attempts = 3),
      (i) => void (i.calls.extract = 11),
      (i) => void (i.calls.verify = 41),
      (i) => void (i.tokens.extract = 20_001),
      (i) => void (i.tokens.verify = 29_999),
    ];
    const base = bPlan();
    expect(await outcome(reqOf(base))).toBe('OK');
    await holds(
      fc.asyncProperty(fc.integer({ min: 0, max: mut.length - 1 }), async (k) => {
        const i = buildInput();
        (mut[k] as (i: BuildPlanInput) => void)(i);
        const changed = buildPlanOf(i);
        // 确认指向原计划;重算(请求里的 plan)是变更后的计划
        const got = await outcome(reqOf(changed, {}, conf(base, { build_max_tokens: 10_000_000 })));
        return got === U('plan_changed');
      }),
      { numRuns: 40, seed: 20261219 },
    );
  });

  it('eval:同上(含 build 计划摘要、锁摘要、臂预算、答题模型、轮数 / 样本量)', async () => {
    const mut: Array<(i: EvalPlanInput) => void> = [
      (i) => void (i.build_plan_sha256 = H('5')),
      (i) => void (i.eval_lock_sha256 = H('6')),
      (i) => void (i.arms.model_id = 'model-b'),
      (i) => void (i.arms.budget.max_tool_calls = 5),
      (i) => void (i.arms.budget.max_read_chars = 2001),
      (i) => void (i.answer_model = 'model-b'),
      (i) => void (i.wire_version = 'wire-v2'),
      (i) => void (i.protocol = 'proto-x'),
      (i) => void (i.answer_prompt_version = 'ap-2'),
      (i) => void (i.output_cap_tokens = 513),
      (i) => void (i.output_max_bytes = 4097),
      (i) => void (i.retry_max_attempts = 3),
      (i) => void (i.sample_size = 12),
      (i) => void (i.tokens.answer_wiki = 30_001),
      (i) => void (i.tokens.answer_control = 19_999),
    ];
    const base = ePlan();
    await holds(
      fc.asyncProperty(fc.integer({ min: 0, max: mut.length - 1 }), async (k) => {
        const i = evalInput();
        (mut[k] as (i: EvalPlanInput) => void)(i);
        const changed = evalPlanOf(i);
        const got = await outcome(reqOf(changed, {}, conf(base, { eval_max_tokens: 100_000_000 })));
        return got === U('plan_changed');
      }),
      { numRuns: 40, seed: 20261219 },
    );
  });
});

describe('approve 不占额度(结构性保证):真账本上有内容时重复 approve,账本字节不变', () => {
  it('build:主账本;eval:该额度身份的答题账本;重复装配不消耗额度', async () => {
    const clock = new ManualClock();
    const main = createMemoryLedger(clock);
    const b = bPlan();
    const bc = conf(b, { build_max_tokens: b.tokens.worst * 2 });
    const bid = quotaIdentity(bc);
    const mgate = createBudgetGate({
      ledger: main,
      clock,
      budget: { ...BUDGET, call_max_tokens: 1e9, build_max_tokens: 1e9, daily_max_tokens: 1e9 },
      timeoutMs: 120_000,
      corpus: 'fixture',
      adapterBound: 'enforced',
      scheduler: new ManualScheduler(clock),
      quota: { id: bid, maxTokens: bc.build_max_tokens },
    });
    const pre = await mgate.reserve({
      build_id: realBuildId(bid, 'n0'),
      call_id: 'c1',
      attempt: 1,
      purpose: 'verify',
      input_upper: 990,
      output_cap: 10,
    });
    expect(pre.kind).toBe('reserved');
    const e = ePlan();
    const ec = conf(e);
    const eid = quotaIdentity(ec);
    const ans = createMemoryAnswerLedger(clock, eid);
    const agate = createAnswerGate({
      main,
      answer: ans,
      clock,
      budget: { ...BUDGET, call_max_tokens: 1e9, build_max_tokens: 1e9, daily_max_tokens: 1e9 },
      evalMaxTokens: ec.eval_max_tokens as number,
      ident: IDENT,
      timeoutMs: 120_000,
      capScope: 'quota',
    });
    expect(
      (
        await agate.reserve({
          run_id: 'run-1',
          arm: 'wiki',
          call_id: 'c1',
          attempt: 1,
          input_upper: 90,
          output_cap: 10,
        })
      ).kind,
    ).toBe('reserved');
    const dir: AnswerLedgerDir = { list: () => Promise.resolve([eid]), open: () => ans };
    const port = createQuotaBudgetPort({
      main: createQuotaChargedView(main),
      answer: createAnswerQuotaChargedView(dir),
    });
    const mainBefore = main.text();
    const ansBefore = ans.text();
    expect(mainBefore).not.toBe('');
    expect(ansBefore).not.toBe('');
    for (let i = 0; i < 3; i++) {
      const got = await Promise.allSettled([
        port.approve(reqOf(b, {}, bc)),
        port.approve(reqOf(e, {}, ec)),
      ]);
      expect(got.map((g) => g.status)).toEqual(['fulfilled', 'fulfilled']);
    }
    expect(main.text()).toBe(mainBefore);
    expect(ans.text()).toBe(ansBefore);
  });
});

describe('P21 最小调用公式(真账本复核):n_min 是不会误拒的硬下界;approve 与单笔预留的区别', () => {
  it('build:余量 < n_min 时任何单笔预留必被额度层拒;n_min <= 余量 < worst 时 approve 拒而单笔预留放行;余量 >= worst approve 放行', async () => {
    const b = bPlan();
    const nMin = Math.min(b.output_caps.extract, b.output_caps.verify);
    await holds(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 300_000 }),
        fc.integer({ min: 0, max: 400_000 }),
        async (capExtra, pre) => {
          const cap = b.tokens.worst + capExtra;
          const charged = Math.min(pre, cap);
          const c = conf(b, { build_max_tokens: cap });
          const id = quotaIdentity(c);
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
            quota: { id, maxTokens: cap },
          });
          if (charged > 0) {
            const r = await gate.reserve({
              build_id: realBuildId(id, 'n0'),
              call_id: 'pre',
              attempt: 1,
              purpose: 'verify',
              input_upper: charged - 1,
              output_cap: 1,
            });
            if (r.kind !== 'reserved') return false;
          }
          const remaining = cap - charged;
          const port = createQuotaBudgetPort({
            main: createQuotaChargedView(ledger),
            answer: NEVER,
          });
          const [s] = await Promise.allSettled([port.approve(reqOf(b, {}, c))]);
          if (s.status === 'rejected' && !(s.reason instanceof KwError)) return false;
          const approved = s.status === 'fulfilled';
          if (approved !== remaining >= b.tokens.worst) return false;
          const one = await gate.reserve({
            build_id: realBuildId(id, 'n0'),
            call_id: 'one',
            attempt: 1,
            purpose: 'verify',
            input_upper: 0,
            output_cap: nMin,
          });
          // 单笔预留:余量 >= n_min 才放行(n_min 是硬下界:余量 < n_min 必拒;不是充分条件之外的误拒)
          if ((one.kind === 'reserved') !== remaining >= nMin) return false;
          return true;
        },
      ),
      { numRuns: 30, seed: 20261219 },
    );
  });

  it('eval:答题闸 quota 口径与 approve 同一份余量:余量 < worst_per_attempt -> approve 拒;答题账本已满的额度,新 run 的预留被拒', async () => {
    const e = ePlan();
    const clock = new ManualClock();
    const main = createMemoryLedger(clock);
    const cap = e.tokens.worst_total;
    // 答题账本文件的 id = 确认推出的额度身份
    const c = conf(e);
    const id = quotaIdentity(c);
    const ans2 = createMemoryAnswerLedger(clock, id);
    const dir2: AnswerLedgerDir = {
      list: () => Promise.resolve(ans2.text() === '' ? [] : [id]),
      open: () => ans2,
    };
    const gate2 = createAnswerGate({
      main,
      answer: ans2,
      clock,
      budget: {
        ...BUDGET,
        call_max_tokens: 10_000_000,
        build_max_tokens: 1e9,
        daily_max_tokens: 1e9,
        max_concurrency: 100,
      },
      evalMaxTokens: cap,
      ident: IDENT,
      timeoutMs: 120_000,
      capScope: 'quota',
    });
    const port2 = createQuotaBudgetPort({
      main: NEVER,
      answer: createAnswerQuotaChargedView(dir2),
    });
    const need = e.tokens.worst_per_attempt;
    const approve = async (): Promise<string> => {
      const [s] = await Promise.allSettled([port2.approve(reqOf(e, {}, c))]);
      if (s.status === 'fulfilled') return 'OK';
      expect(s.reason instanceof KwError, String(s.reason)).toBe(true);
      return String((s.reason as KwError).detail['part']);
    };
    expect(await approve()).toBe('OK');
    // 用掉 2 个 attempt 的量(分属两个 run):第 3 次恰够
    for (const run of ['run-1', 'run-2']) {
      const r = await gate2.reserve({
        run_id: run,
        arm: 'wiki',
        call_id: 'c1',
        attempt: 1,
        input_upper: need - 10,
        output_cap: 10,
      });
      expect(r.kind).toBe('reserved');
    }
    expect(await approve()).toBe('OK');
    // 再多占 1 个 token:不足一个 attempt -> approve 拒,而同一份余量下单笔小预留仍可放行
    const tiny = await gate2.reserve({
      run_id: 'run-3',
      arm: 'wiki',
      call_id: 'c1',
      attempt: 1,
      input_upper: 1,
      output_cap: 10,
    });
    expect(tiny.kind).toBe('reserved');
    expect(await approve()).toBe('quota_exhausted');
    const small = await gate2.reserve({
      run_id: 'run-4',
      arm: 'wiki',
      call_id: 'c1',
      attempt: 1,
      input_upper: 100,
      output_cap: 10,
    });
    expect(small.kind).toBe('reserved'); // n_min <= 余量 < need:单笔不一定拒
    // 余量用尽:任何 run 的预留都被额度层拒
    const rest = cap - (need * 2 + 11 + 110);
    const fill = await gate2.reserve({
      run_id: 'run-5',
      arm: 'wiki',
      call_id: 'c1',
      attempt: 1,
      input_upper: rest - 10,
      output_cap: 10,
    });
    expect(fill.kind).toBe('reserved');
    expect(
      await gate2.reserve({
        run_id: 'run-6',
        arm: 'wiki',
        call_id: 'c1',
        attempt: 1,
        input_upper: 1,
        output_cap: 10,
      }),
    ).toEqual({ kind: 'denied', layer: 'run' });
  });
});
