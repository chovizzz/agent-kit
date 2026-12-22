import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { denyAllBatchBudgetPort } from '../../src/realcorpus/batch-budget.js';
import { estimateReportName, renderEstimateReport } from '../../src/realcorpus/estimate-report.js';
import { buildPlanOf, planCanonical, planDigest } from '../../src/realcorpus/run-plan.js';
import { QUALITY_CALLS, qualityPlanOf, smokePlanOf } from '../../src/realcorpus/synthetic-plan.js';
import type { SyntheticPlanInput } from '../../src/realcorpus/synthetic-plan.js';
import { holds } from '../helpers/prop.js';

/**
 * KW5 S5.2c-2(CONTRACT §19.25):`judge_quality` / `smoke` 计划、报告字节与恒拒占位的纯函数层。全部合成值。
 */
const HEX = (c: string): string => c.repeat(64);
const qBase = (): SyntheticPlanInput => ({
  pairs_sha256: HEX('a'),
  wire_version: ['wire', 'v1'].join('-'),
  judge_prompt_version: 'jp-1',
  model: 'model-v',
  output_cap: 512,
  retry_max_attempts: 3,
  calls: QUALITY_CALLS,
  input_tokens: 40_000,
});
const sBase = (): SyntheticPlanInput => ({ ...qBase(), calls: 1, input_tokens: 900 });
const outcome = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
    throw e;
  }
  return 'NO_ERROR';
};

describe('计划字节与字段(golden)', () => {
  it('质量批:规范 JSON 逐字节固定;worst = per_pass × retry;冻结', () => {
    const p = qualityPlanOf(qBase());
    expect(planCanonical(p)).toBe(
      `{"calls":48,"judge_prompt_version":"jp-1","kind":"judge_quality","kw_run_plan":"kw_run_plan:1",` +
        `"model":"model-v","output_cap":512,"pairs_sha256":"${HEX('a')}","retry_max_attempts":3,` +
        '"tokens":{"input":40000,"output":24576,"per_pass":64576,"worst":193728},"wire_version":"wire-v1"}',
    );
    expect(planDigest(p)).toBe(createHash('sha256').update(planCanonical(p)).digest('hex'));
    expect(Object.isFrozen(p) && Object.isFrozen(p.tokens)).toBe(true);
  });
  it('冒烟批:同形、kind = smoke、calls = 1;与质量批同入参摘要不同', () => {
    const p = smokePlanOf(sBase());
    expect(p.kind).toBe('smoke');
    expect(p.calls).toBe(1);
    expect(p.tokens).toEqual({ input: 900, output: 512, per_pass: 1412, worst: 4236 });
    expect(planDigest(p)).not.toBe(planDigest(qualityPlanOf(qBase())));
    expect(Object.keys(p).sort()).toEqual(Object.keys(qualityPlanOf(qBase())).sort());
  });
  it('build 计划仍以键序固定的规范 JSON 起头(RunPlan 联合只增成员;golden 向量由 run-plan.test.ts 逐字节钉住)', () => {
    const p = buildPlanOf({
      corpus_lock_sha256: HEX('a'),
      adapter: 'gateway',
      protocol: 'chat_completions',
      wire_version: 'wire-v1',
      models: { extract: 'model-e', verify: 'model-v' },
      prompt_versions: { extract: 'pe-1', verify: 'pv-1' },
      templates_sha256: { extract: 'e'.repeat(64), verify: 'f'.repeat(64) },
      chunker_version: 'chunker-1',
      output_caps: { extract: 512, verify: 256 },
      retry_max_attempts: 3,
      calls: { extract: 13, verify: 130 },
      tokens: { extract: 1000, verify: 2000 },
    });
    expect(planDigest(p)).toBe(createHash('sha256').update(planCanonical(p)).digest('hex'));
    expect(planCanonical(p).startsWith('{"adapter":"gateway"')).toBe(true);
  });
});

describe('P19:调用数(M-SYNBATCH-CALLS)', () => {
  it('质量批 calls 必须恰为对集大小;冒烟 calls ≤ 1', () => {
    for (const n of [0, 1, 47, 49, 96])
      expect(
        outcome(() => qualityPlanOf({ ...qBase(), calls: n })),
        `q${n}`,
      ).toBe('E_CONFIG:bad_value');
    expect(qualityPlanOf(qBase()).calls).toBe(48);
    for (const n of [0, 1]) expect(smokePlanOf({ ...sBase(), calls: n }).calls).toBe(n);
    for (const n of [2, 3, 48, -1, 0.5])
      expect(
        outcome(() => smokePlanOf({ ...sBase(), calls: n })),
        `s${n}`,
      ).toBe('E_CONFIG:bad_value');
  });
});

describe('worst = per_pass × retry_max_attempts(BigInt 精确;溢出必拒;M-SYNBATCH-RETRY-MULT)', () => {
  it('随机 (input, cap, retry) 逐一与 BigInt 相等', async () => {
    await holds(
      fc.property(
        fc.integer({ min: 0, max: 2 ** 40 }),
        fc.integer({ min: 1, max: 4096 }),
        fc.integer({ min: 1, max: 5 }),
        (input, cap, retry) => {
          const p = qualityPlanOf({
            ...qBase(),
            input_tokens: input,
            output_cap: cap,
            retry_max_attempts: retry,
          });
          const per = BigInt(input) + BigInt(QUALITY_CALLS) * BigInt(cap);
          expect(BigInt(p.tokens.per_pass)).toBe(per);
          expect(BigInt(p.tokens.worst)).toBe(per * BigInt(retry));
          expect(p.tokens.output).toBe(QUALITY_CALLS * cap);
        },
      ),
      { numRuns: 200 },
    );
  });
  it('必超界反例 -> E_CONFIG overflow;正向控制恰好不溢出', () => {
    const big = Number.MAX_SAFE_INTEGER;
    expect(outcome(() => qualityPlanOf({ ...qBase(), input_tokens: big }))).toBe(
      'E_CONFIG:overflow',
    );
    expect(
      outcome(() => qualityPlanOf({ ...qBase(), retry_max_attempts: 2, input_tokens: 2 ** 52 })),
    ).toBe('E_CONFIG:overflow');
    expect(
      qualityPlanOf({
        ...qBase(),
        retry_max_attempts: 1,
        output_cap: 1,
        input_tokens: big - QUALITY_CALLS,
      }).tokens.worst,
    ).toBe(big);
  });
});

describe('P18:摘要对每个字段敏感(M-SYNBATCH-PLAN-WIRE)', () => {
  const mutators: Array<[string, (i: SyntheticPlanInput) => SyntheticPlanInput]> = [
    ['pairs_sha256(只换对集)', (i) => ({ ...i, pairs_sha256: HEX('b') })],
    ['wire_version(只换协议)', (i) => ({ ...i, wire_version: `${i.wire_version}2` })],
    ['judge_prompt_version', (i) => ({ ...i, judge_prompt_version: 'jp-2' })],
    ['model(只换模型)', (i) => ({ ...i, model: `${i.model}2` })],
    ['output_cap', (i) => ({ ...i, output_cap: i.output_cap + 1 })],
    ['retry_max_attempts', (i) => ({ ...i, retry_max_attempts: i.retry_max_attempts + 1 })],
    ['input_tokens', (i) => ({ ...i, input_tokens: i.input_tokens + 1 })],
  ];
  it.each(mutators)('%s 变 -> 质量批与冒烟批摘要都变', (_n, m) => {
    expect(planDigest(qualityPlanOf(m(qBase())))).not.toBe(planDigest(qualityPlanOf(qBase())));
    expect(planDigest(smokePlanOf(m(sBase())))).not.toBe(planDigest(smokePlanOf(sBase())));
  });
  const nameArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/);
  it('随机入参 + 随机单点变更 -> 摘要必变;同入参重复构造 -> 字节恒等;文本不含路径 / 时间形状', async () => {
    const arb: fc.Arbitrary<SyntheticPlanInput> = fc.record({
      pairs_sha256: fc.stringMatching(/^[0-9a-f]{64}$/),
      wire_version: nameArb,
      judge_prompt_version: nameArb,
      model: nameArb,
      output_cap: fc.integer({ min: 1, max: 9999 }),
      retry_max_attempts: fc.integer({ min: 1, max: 4 }),
      calls: fc.constant(QUALITY_CALLS),
      input_tokens: fc.nat(10 ** 9),
    });
    await holds(
      fc.property(arb, fc.integer({ min: 0, max: mutators.length - 1 }), (i, k) => {
        const m = (mutators[k] as [string, (x: SyntheticPlanInput) => SyntheticPlanInput])[1];
        const a = qualityPlanOf(i);
        expect(planDigest(qualityPlanOf(m(i)))).not.toBe(planDigest(a));
        expect(planCanonical(qualityPlanOf(i))).toBe(planCanonical(a));
        expect(
          /\/|\.\.|T\d\d:|\d{4}-\d\d-\d\d/.test(planCanonical(a).replace('kw_run_plan:1', '')),
        ).toBe(false);
      }),
      { numRuns: 200 },
    );
  });
  it('摘要不含 wire_version 字段的反例对照:同一入参只差协议版本,摘要必须不同(旧确认失效)', () => {
    const a = qualityPlanOf(qBase());
    const b = qualityPlanOf({ ...qBase(), wire_version: 'wire-v2' });
    expect(planDigest(a)).not.toBe(planDigest(b));
    expect(planCanonical(a)).toContain('"wire_version":"wire-v1"');
  });
});

describe('入参校验(负例:一律 E_CONFIG bad_value,不构造)', () => {
  it.each([
    ['sha 非 64 位', (i: SyntheticPlanInput) => ({ ...i, pairs_sha256: 'AB' })],
    ['sha 大写', (i: SyntheticPlanInput) => ({ ...i, pairs_sha256: HEX('A') })],
    ['空模型名', (i: SyntheticPlanInput) => ({ ...i, model: '' })],
    ['控制字符', (i: SyntheticPlanInput) => ({ ...i, wire_version: 'a\nb' })],
    ['retry 为 0', (i: SyntheticPlanInput) => ({ ...i, retry_max_attempts: 0 })],
    ['输出上限为 0', (i: SyntheticPlanInput) => ({ ...i, output_cap: 0 })],
    ['负 token', (i: SyntheticPlanInput) => ({ ...i, input_tokens: -1 })],
    ['NaN token', (i: SyntheticPlanInput) => ({ ...i, input_tokens: Number.NaN })],
    ['入参为 null', () => null as never],
  ])('%s', (_name, f) => {
    expect(outcome(() => qualityPlanOf(f(qBase())))).toBe('E_CONFIG:bad_value');
    expect(outcome(() => smokePlanOf(f(sBase())))).toBe('E_CONFIG:bad_value');
  });
});

describe('估算报告字节(合成批)', () => {
  it('键集精确;required = { min_max_tokens: worst };名字只由摘要与 kind 决定;无 limits / over / 时间', () => {
    for (const p of [qualityPlanOf(qBase()), smokePlanOf(sBase())]) {
      const text = new TextDecoder().decode(renderEstimateReport(p));
      expect(text.endsWith('\n')).toBe(true);
      const j = JSON.parse(text) as Record<string, unknown>;
      expect(Object.keys(j).sort()).toEqual([
        'kind',
        'kw_estimate_report',
        'note',
        'plan',
        'plan_sha256',
        'required',
      ]);
      expect(j['required']).toEqual({ min_max_tokens: p.tokens.worst });
      expect(j['kind']).toBe(p.kind);
      expect(j['plan_sha256']).toBe(planDigest(p));
      expect(estimateReportName(p.kind, planDigest(p))).toBe(
        `estimate-${p.kind}-${planDigest(p)}.json`,
      );
      for (const w of ['limits', 'over', 'daily', 'endpoint', 'min_build_max_tokens'])
        expect(text.includes(w), w).toBe(false);
    }
  });
  it('字节只由计划决定:同入参两次渲染逐字节相等', () => {
    const a = renderEstimateReport(qualityPlanOf(qBase()));
    const b = renderEstimateReport(qualityPlanOf(qBase()));
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });
});

describe('P23:恒拒占位 denyAllBatchBudgetPort(M-SYNBATCH-DENYALL)', () => {
  it('对任意请求恒 reject E_REAL_BUDGET_UNCONFIRMED{port_not_wired}', async () => {
    await holds(
      fc.asyncProperty(
        fc.constantFrom('judge_quality', 'smoke'),
        fc.integer({ min: 0, max: 10 ** 6 }),
        fc.integer({ min: 1, max: 5 }),
        async (kind, input, retry) => {
          const input_tokens = input;
          const plan =
            kind === 'smoke'
              ? smokePlanOf({ ...sBase(), input_tokens, retry_max_attempts: retry })
              : qualityPlanOf({ ...qBase(), input_tokens, retry_max_attempts: retry });
          const r = await Promise.allSettled([
            denyAllBatchBudgetPort.approve({ kind, plan, plan_sha256: planDigest(plan) }),
          ]);
          expect(r[0]?.status).toBe('rejected');
          const reason = (r[0] as PromiseRejectedResult).reason as KwError;
          expect(reason).toBeInstanceOf(KwError);
          expect(reason.code).toBe('E_REAL_BUDGET_UNCONFIRMED');
          expect(reason.detail).toEqual({ part: 'port_not_wired' });
        },
      ),
      { numRuns: 60 },
    );
  });
  it('畸形请求同样恒拒(不因请求内容放行)', async () => {
    for (const bad of [undefined, null, {}, { kind: 'smoke' }] as never[]) {
      const r = await Promise.allSettled([denyAllBatchBudgetPort.approve(bad)]);
      expect(r[0]?.status).toBe('rejected');
      expect(((r[0] as PromiseRejectedResult).reason as KwError).detail).toEqual({
        part: 'port_not_wired',
      });
    }
  });
});
