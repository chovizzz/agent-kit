import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { renderEstimateReport } from '../../src/realcorpus/estimate-report.js';
import { buildPlanOf, planCanonical, planDigest } from '../../src/realcorpus/run-plan.js';
import type { BuildPlanInput } from '../../src/realcorpus/run-plan.js';
import { KwError } from '../../src/ports/errors.js';
import { holds } from '../helpers/prop.js';

/**
 * KW5 S5.2b-1(CONTRACT §19.21):`kw_run_plan:1` 与 `kw_estimate_report:1` 的纯函数层。
 * 全部合成值(模型名 / 版本串运行时拼装;无真实端点、路径、凭据)。
 */
const HEX = (c: string): string => c.repeat(64);
const base = (): BuildPlanInput => ({
  corpus_lock_sha256: HEX('a'),
  adapter: 'gateway',
  protocol: 'chat_completions',
  wire_version: ['wire', 'v1'].join('-'),
  models: { extract: 'model-e', verify: 'model-v' },
  prompt_versions: { extract: 'pe-1', verify: 'pv-1' },
  templates_sha256: { extract: 'e'.repeat(64), verify: 'f'.repeat(64) },
  chunker_version: 'chunker-1',
  output_caps: { extract: 512, verify: 256 },
  retry_max_attempts: 3,
  calls: { extract: 13, verify: 130 },
  tokens: { extract: 1000, verify: 2000 },
});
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
  it('规范 JSON 文本逐字节固定;键集精确;curate 恒 0;worst = per_pass × retry', () => {
    const p = buildPlanOf(base());
    expect(planCanonical(p)).toBe(
      '{"adapter":"gateway","calls":{"extract":13,"verify":130},"chunker_version":"chunker-1",' +
        `"corpus_lock_sha256":"${HEX('a')}","kind":"build","kw_run_plan":"kw_run_plan:1",` +
        '"models":{"extract":"model-e","verify":"model-v"},"output_caps":{"extract":512,"verify":256},' +
        '"prompt_versions":{"extract":"pe-1","verify":"pv-1"},"protocol":"chat_completions",' +
        '"retry_max_attempts":3,' +
        `"templates_sha256":{"extract":"${'e'.repeat(64)}","verify":"${'f'.repeat(64)}"},` +
        '"tokens":{"curate":0,"extract":1000,"per_pass":3000,"verify":2000,"worst":9000},' +
        '"wire_version":"wire-v1"}',
    );
    expect(planDigest(p)).toBe(createHash('sha256').update(planCanonical(p)).digest('hex'));
    expect(Object.isFrozen(p) && Object.isFrozen(p.tokens) && Object.isFrozen(p.models)).toBe(true);
  });
  it('非网关适配器:protocol 显式为 null(不省略);该字段入摘要', () => {
    const a = buildPlanOf({ ...base(), protocol: null });
    expect(planCanonical(a)).toContain('"protocol":null');
    expect(planDigest(a)).not.toBe(planDigest(buildPlanOf(base())));
  });
});

describe('P2:worst = per_pass × retry_max_attempts(BigInt 精确;溢出必拒)', () => {
  it('随机 (extract, verify, retry) 逐一与 BigInt 相等', async () => {
    await holds(
      fc.property(
        fc.integer({ min: 0, max: 2 ** 40 }),
        fc.integer({ min: 0, max: 2 ** 40 }),
        fc.integer({ min: 1, max: 5 }),
        (extract, verify, retry) => {
          const p = buildPlanOf({
            ...base(),
            retry_max_attempts: retry,
            tokens: { extract, verify },
          });
          // 此处必须逐一等于 BigInt 乘积:不乘 retry 即红(锚点在 run-plan.ts)
          expect(BigInt(p.tokens.worst)).toBe((BigInt(extract) + BigInt(verify)) * BigInt(retry));
          expect(p.tokens.per_pass).toBe(extract + verify);
        },
      ),
      { numRuns: 200 },
    );
  });
  it('必超界反例:per_pass 本身或乘积超过安全整数 -> E_CONFIG overflow(不返回丢精度的数)', () => {
    const big = Number.MAX_SAFE_INTEGER;
    expect(outcome(() => buildPlanOf({ ...base(), tokens: { extract: big, verify: 1 } }))).toBe(
      'E_CONFIG:overflow',
    );
    expect(
      outcome(() =>
        buildPlanOf({
          ...base(),
          retry_max_attempts: 2,
          tokens: { extract: 2 ** 52, verify: 0 },
        }),
      ),
    ).toBe('E_CONFIG:overflow');
    expect(
      outcome(() =>
        buildPlanOf({ ...base(), retry_max_attempts: 5, tokens: { extract: 2 ** 51, verify: 0 } }),
      ),
    ).toBe('E_CONFIG:overflow');
    // 正向控制:恰好不溢出
    expect(
      buildPlanOf({ ...base(), retry_max_attempts: 1, tokens: { extract: big - 1, verify: 1 } })
        .tokens.worst,
    ).toBe(big);
  });
});

describe('P1:摘要对每个字段敏感、对键序不敏感、不含路径 / 时间形状', () => {
  const mutators: Array<(i: BuildPlanInput) => BuildPlanInput> = [
    (i) => ({ ...i, corpus_lock_sha256: HEX('b') }),
    (i) => ({ ...i, adapter: `${i.adapter}2` }),
    (i) => ({ ...i, protocol: i.protocol === null ? 'responses' : null }),
    (i) => ({ ...i, wire_version: `${i.wire_version}2` }),
    (i) => ({ ...i, models: { ...i.models, extract: `${i.models.extract}2` } }),
    (i) => ({ ...i, models: { ...i.models, verify: `${i.models.verify}2` } }),
    (i) => ({ ...i, prompt_versions: { ...i.prompt_versions, extract: 'pe-2' } }),
    (i) => ({ ...i, prompt_versions: { ...i.prompt_versions, verify: 'pv-2' } }),
    (i) => ({ ...i, templates_sha256: { ...i.templates_sha256, extract: 'a'.repeat(64) } }),
    (i) => ({ ...i, templates_sha256: { ...i.templates_sha256, verify: 'a'.repeat(64) } }),
    (i) => ({ ...i, chunker_version: 'chunker-2' }),
    (i) => ({ ...i, output_caps: { ...i.output_caps, extract: i.output_caps.extract + 1 } }),
    (i) => ({ ...i, output_caps: { ...i.output_caps, verify: i.output_caps.verify + 1 } }),
    (i) => ({ ...i, retry_max_attempts: i.retry_max_attempts + 1 }),
    (i) => ({ ...i, calls: { ...i.calls, extract: i.calls.extract + 1 } }),
    (i) => ({ ...i, calls: { ...i.calls, verify: i.calls.verify + 1 } }),
    (i) => ({ ...i, tokens: { ...i.tokens, extract: i.tokens.extract + 1 } }),
    (i) => ({ ...i, tokens: { ...i.tokens, verify: i.tokens.verify + 1 } }),
  ];
  // 名字原样进序列化文本:输入里不放日期形状(如 `a0000-00-00`),下面查到的就只能是代码自己加的
  const nameArb = fc
    .stringMatching(/^[a-z][a-z0-9-]{0,20}$/)
    .filter((n) => !/\d{4}-\d\d-\d\d/.test(n));
  const inputArb: fc.Arbitrary<BuildPlanInput> = fc.record({
    corpus_lock_sha256: fc.stringMatching(/^[0-9a-f]{64}$/),
    adapter: nameArb,
    protocol: fc.option(nameArb, { nil: null }),
    wire_version: nameArb,
    models: fc.record({ extract: nameArb, verify: nameArb }),
    prompt_versions: fc.record({ extract: nameArb, verify: nameArb }),
    templates_sha256: fc.record({
      extract: fc.stringMatching(/^[0-9a-f]{64}$/),
      verify: fc.stringMatching(/^[0-9a-f]{64}$/),
    }),
    chunker_version: nameArb,
    output_caps: fc.record({
      extract: fc.integer({ min: 1, max: 9999 }),
      verify: fc.integer({ min: 1, max: 9999 }),
    }),
    retry_max_attempts: fc.integer({ min: 1, max: 4 }),
    calls: fc.record({ extract: fc.nat(1000), verify: fc.nat(1000) }),
    tokens: fc.record({ extract: fc.nat(10 ** 9), verify: fc.nat(10 ** 9) }),
  });
  it('单点变更 -> 摘要必变(任一字段:模型 / 协议 / 提示词版本 / 重试 / 任一 token 数 / 调用数 ...)', async () => {
    await holds(
      fc.property(inputArb, fc.integer({ min: 0, max: mutators.length - 1 }), (i, k) => {
        const m = (mutators[k] as (x: BuildPlanInput) => BuildPlanInput)(i);
        expect(planDigest(buildPlanOf(m))).not.toBe(planDigest(buildPlanOf(i)));
      }),
      { numRuns: 300 },
    );
  });
  it('同一入参重复构造 -> 字节与摘要恒等(确定性);键序打乱后重新规范化 -> 摘要不变', async () => {
    const shuffle = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(shuffle);
      if (typeof v === 'object' && v !== null)
        return Object.fromEntries(
          Object.entries(v)
            .reverse()
            .map(([k, x]) => [k, shuffle(x)]),
        );
      return v;
    };
    await holds(
      fc.property(inputArb, (i) => {
        const a = buildPlanOf(i);
        expect(planCanonical(buildPlanOf(i))).toBe(planCanonical(a));
        const reshaped = shuffle(JSON.parse(JSON.stringify(a))) as typeof a;
        expect(planDigest(reshaped)).toBe(planDigest(a));
      }),
      { numRuns: 100 },
    );
  });
  it('序列化文本不含路径 / 时间形状(合成名取值域内);报告字节只由计划决定', async () => {
    await holds(
      fc.property(inputArb, (i) => {
        const p = buildPlanOf(i);
        const t = planCanonical(p);
        expect(/\/|\.\.|T\d\d:|\d{4}-\d\d-\d\d/.test(t.replace(/"kw_run_plan:1"/, ''))).toBe(false);
        const r1 = renderEstimateReport(p);
        const r2 = renderEstimateReport(buildPlanOf(i));
        expect(Buffer.from(r1).equals(Buffer.from(r2))).toBe(true);
      }),
      { numRuns: 100 },
    );
  });
});

describe('入参校验(负例:一律 E_CONFIG bad_value,不构造)', () => {
  it.each([
    ['sha 非 64 位小写 hex', (i: BuildPlanInput) => ({ ...i, corpus_lock_sha256: 'AB' })],
    ['sha 大写', (i: BuildPlanInput) => ({ ...i, corpus_lock_sha256: HEX('A') })],
    ['空模型名', (i: BuildPlanInput) => ({ ...i, models: { ...i.models, extract: '' } })],
    ['控制字符', (i: BuildPlanInput) => ({ ...i, adapter: 'a\nb' })],
    ['retry 为 0', (i: BuildPlanInput) => ({ ...i, retry_max_attempts: 0 })],
    ['retry 非整数', (i: BuildPlanInput) => ({ ...i, retry_max_attempts: 1.5 })],
    ['负 token', (i: BuildPlanInput) => ({ ...i, tokens: { ...i.tokens, verify: -1 } })],
    ['NaN 调用数', (i: BuildPlanInput) => ({ ...i, calls: { ...i.calls, extract: Number.NaN } })],
    [
      '输出上限为 0',
      (i: BuildPlanInput) => ({ ...i, output_caps: { ...i.output_caps, verify: 0 } }),
    ],
    ['子对象缺失', (i: BuildPlanInput) => ({ ...i, tokens: undefined as never })],
    ['子对象为 null', (i: BuildPlanInput) => ({ ...i, models: null as never })],
    ['子对象为数组', (i: BuildPlanInput) => ({ ...i, calls: [] as never })],
    ['协议为空串', (i: BuildPlanInput) => ({ ...i, protocol: '' })],
    [
      '模板摘要非 64 位 hex',
      (i: BuildPlanInput) => ({ ...i, templates_sha256: { ...i.templates_sha256, extract: 'zz' } }),
    ],
    [
      '模板摘要大写',
      (i: BuildPlanInput) => ({
        ...i,
        templates_sha256: { ...i.templates_sha256, verify: HEX('A') },
      }),
    ],
    ['模板摘要缺失', (i: BuildPlanInput) => ({ ...i, templates_sha256: undefined as never })],
    ['模板摘要为 null', (i: BuildPlanInput) => ({ ...i, templates_sha256: null as never })],
    [
      '模板摘要 63 位小写 hex(extract)',
      (i: BuildPlanInput) => ({
        ...i,
        templates_sha256: { ...i.templates_sha256, extract: 'a'.repeat(63) },
      }),
    ],
    [
      '模板摘要 65 位小写 hex(extract)',
      (i: BuildPlanInput) => ({
        ...i,
        templates_sha256: { ...i.templates_sha256, extract: 'a'.repeat(65) },
      }),
    ],
    [
      '模板摘要 63 位小写 hex(verify)',
      (i: BuildPlanInput) => ({
        ...i,
        templates_sha256: { ...i.templates_sha256, verify: 'a'.repeat(63) },
      }),
    ],
    [
      '模板摘要 65 位小写 hex(verify)',
      (i: BuildPlanInput) => ({
        ...i,
        templates_sha256: { ...i.templates_sha256, verify: 'a'.repeat(65) },
      }),
    ],
    [
      '模板摘要缺 extract 子键',
      (i: BuildPlanInput) => ({
        ...i,
        templates_sha256: { verify: i.templates_sha256.verify } as never,
      }),
    ],
    [
      '模板摘要缺 verify 子键',
      (i: BuildPlanInput) => ({
        ...i,
        templates_sha256: { extract: i.templates_sha256.extract } as never,
      }),
    ],
  ])('%s', (_name, f) => {
    expect(outcome(() => buildPlanOf(f(base())))).toBe('E_CONFIG:bad_value');
  });
});

describe('估算报告字节', () => {
  it('键集精确(只含 plan 与 required;无 limits / over / 时间 / 端点事实);required = worst;以换行结尾;摘要自洽', () => {
    const p = buildPlanOf(base());
    const bytes = renderEstimateReport(p);
    const text = new TextDecoder().decode(bytes);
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
    expect(j['kw_estimate_report']).toBe(1);
    expect(j['note']).toBe('not_a_budget_confirmation');
    expect(j['required']).toEqual({ min_build_max_tokens: 9000 });
    expect(j['plan_sha256']).toBe(planDigest(p));
    for (const w of ['limits', 'over', 'daily', 'endpoint', 'at"', 'time'])
      expect(text.includes(w), w).toBe(false);
  });
});
