import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { wireInputUpperBound } from '../../src/adapters/wire-bound.js';
import { gatewayCodec } from '../../src/adapters/wire-gateway.js';
import { claudeApiCodec } from '../../src/adapters/wire-claude-api.js';
import { estimateAnswerControl, estimateAnswerWiki } from '../../src/eval/answer-estimate.js';
import type { AnswerEstimateInput } from '../../src/eval/answer-estimate.js';

/**
 * KW5 S5.3b-3a:评测答题估算草案(纯函数)。参考实现在测试里用「真的把最坏历史物化成字符串、
 * 再调用既有的 `wireInputUpperBound`」逐轮累加,与被测的闭式公式独立。轮数 / 工具调用上限一律来自入参。
 */
const WIRE = gatewayCodec.wire_version;
const MODELS = ['model-a', 'model-bbbbbb'];
const boundOf =
  (wire: string, models: readonly string[]): AnswerEstimateInput['bound'] =>
  (r) =>
    wireInputUpperBound(wire, models, r);
const BASE: AnswerEstimateInput = {
  bound: boundOf(WIRE, MODELS),
  system: 'SYNTHETIC SYSTEM TEXT',
  question_count: 3,
  question_max_chars: 120,
  fixed_user_chars: 40,
  max_tool_calls: 4,
  max_read_chars: 600,
  output_cap_tokens: 64,
  output_max_bytes: 200,
  per_round_framing_chars: 30,
  retry_max_attempts: 2,
  limits: {
    call_max_tokens: 1_000_000,
    eval_max_tokens: 1_000_000_000,
    daily_max_tokens: 1_000_000_000,
    today_charged: 0,
  },
};
const withIn = (o: Partial<AnswerEstimateInput>): AnswerEstimateInput => ({ ...BASE, ...o });

/** 参考实现:逐轮物化最坏用户部分(每码元取最坏的控制字符,JSON 里 6 字节),走真实的 `wireInputUpperBound`。 */
function reference(i: AnswerEstimateInput): { tokens: number; first: number; last: number } {
  const rounds = i.max_tool_calls + 1;
  let perQuestion = 0;
  let first = 0;
  let last = 0;
  for (let k = 1; k <= rounds; k++) {
    const units =
      i.fixed_user_chars +
      i.question_max_chars +
      (k - 1) * (i.output_max_bytes + i.per_round_framing_chars) +
      (k >= 2 ? i.max_read_chars : 0);
    const input = i.bound({ system: i.system, user: '\u0001'.repeat(units) });
    if (k === 1) first = input;
    last = input;
    perQuestion += i.retry_max_attempts * (input + i.output_cap_tokens);
  }
  return { tokens: perQuestion * i.question_count, first, last };
}

const codeOf = (fn: () => unknown): { code?: string; detail?: unknown } => {
  try {
    fn();
    return {};
  } catch (e) {
    const x = e as { code?: string; detail?: unknown };
    return { code: x.code, detail: x.detail };
  }
};

describe('估算草案:与物化参考实现逐项相等', () => {
  it('固定例:多轮(4 次工具调用 = 5 轮)的总额 / 首轮 / 末轮输入上界 / 预留笔数', () => {
    const r = estimateAnswerWiki(BASE);
    const ref = reference(BASE);
    expect(r).toMatchObject({
      plan: 'answer_wiki',
      status: 'draft',
      rounds: 5,
      reservations: 3 * 5 * 2,
      tokens: ref.tokens,
      first_round_input_upper: ref.first,
      last_round_input_upper: ref.last,
    });
    // 末轮的历史确实比首轮大(多轮累积没有被漏掉)
    expect(r.last_round_input_upper).toBeGreaterThan(r.first_round_input_upper);
  });

  it('属性:任意合法入参下闭式结果 = 物化参考实现(含 max_tool_calls = 0 的单轮配置)', () => {
    const arb = fc.record({
      question_count: fc.integer({ min: 0, max: 5 }),
      question_max_chars: fc.integer({ min: 0, max: 50 }),
      fixed_user_chars: fc.integer({ min: 0, max: 30 }),
      max_tool_calls: fc.integer({ min: 0, max: 6 }),
      max_read_chars: fc.integer({ min: 0, max: 200 }),
      output_cap_tokens: fc.integer({ min: 1, max: 64 }),
      output_max_bytes: fc.integer({ min: 0, max: 80 }),
      per_round_framing_chars: fc.integer({ min: 0, max: 20 }),
      retry_max_attempts: fc.integer({ min: 1, max: 4 }),
    });
    const r = fc.check(
      fc.property(arb, fc.string({ maxLength: 20 }), (o, system) => {
        const i = withIn({ ...o, system });
        const got = estimateAnswerControl(i);
        const ref = reference(i);
        return (
          got.tokens === ref.tokens &&
          got.first_round_input_upper === ref.first &&
          got.last_round_input_upper === ref.last &&
          got.rounds === o.max_tool_calls + 1
        );
      }),
      { numRuns: 60, seed: 20261216 },
    );
    expect(r.failed, `seed=${r.seed} counterexample=${JSON.stringify(r.counterexample)}`).toBe(
      false,
    );
  });

  it('轮数只来自入参(M-S53B3-ESTIMATE-ROUNDS):max_tool_calls 0..6 对应 1..7 轮,单轮配置不含任何历史项', () => {
    for (let t = 0; t <= 6; t++) {
      const r = estimateAnswerWiki(withIn({ max_tool_calls: t }));
      expect(r.rounds, `t=${t}`).toBe(t + 1);
      expect(r.tokens, `t=${t}`).toBe(reference(withIn({ max_tool_calls: t })).tokens);
    }
    const single = estimateAnswerWiki(withIn({ max_tool_calls: 0 }));
    expect(single.first_round_input_upper).toBe(single.last_round_input_upper);
  });

  it('历史项各自有贡献(M-S53B3-ESTIMATE-HISTORY):读入量 / 单轮输出字节 / 骨架字符数各自增大都使总额变大', () => {
    const base = estimateAnswerWiki(BASE).tokens;
    for (const o of [
      { max_read_chars: BASE.max_read_chars + 1 },
      { output_max_bytes: BASE.output_max_bytes + 1 },
      { per_round_framing_chars: BASE.per_round_framing_chars + 1 },
      { question_max_chars: BASE.question_max_chars + 1 },
      { fixed_user_chars: BASE.fixed_user_chars + 1 },
      { retry_max_attempts: BASE.retry_max_attempts + 1 },
      { output_cap_tokens: BASE.output_cap_tokens + 1 },
      { question_count: BASE.question_count + 1 },
    ])
      expect(estimateAnswerWiki(withIn(o)).tokens, JSON.stringify(o)).toBeGreaterThan(base);
  });

  it('两个计划项只在标签上不同;不修改入参(深冻结入参照常工作)', () => {
    const frozen = Object.freeze({
      ...BASE,
      models: Object.freeze([...MODELS]),
      limits: Object.freeze({ ...BASE.limits }),
    });
    const w = estimateAnswerWiki(frozen);
    const c = estimateAnswerControl(frozen);
    expect(w.plan).toBe('answer_wiki');
    expect(c.plan).toBe('answer_control');
    expect({ ...w, plan: 'x' }).toEqual({ ...c, plan: 'x' });
  });
});

describe('信封上界:用户文本每码元最多使上界增加 6 字节(信封部分由注入的上界承担)', () => {
  it('属性:任意字符串(含孤立代理项 / 控制字符 / 引号反斜线 / 多字节)作为 user,注入上界的增量 <= 6 * 码元数', () => {
    for (const wire of [WIRE, claudeApiCodec.wire_version]) {
      const r = fc.check(
        fc.property(
          fc.string({ unit: 'binary', maxLength: 80 }),
          fc.string({ unit: 'binary', maxLength: 30 }),
          (user, system) => {
            const real = wireInputUpperBound(wire, MODELS, { system, user });
            const base = wireInputUpperBound(wire, MODELS, { system, user: '' });
            return real <= base + 6 * user.length;
          },
        ),
        { numRuns: 200, seed: 20261216 },
      );
      expect(
        r.failed,
        `${wire} seed=${r.seed} counterexample=${JSON.stringify(r.counterexample)}`,
      ).toBe(false);
    }
  });
});

describe('超限标志与边界', () => {
  const one = estimateAnswerWiki(
    withIn({ question_count: 1, max_tool_calls: 0, retry_max_attempts: 1 }),
  );
  const single = (o: Partial<AnswerEstimateInput['limits']>): AnswerEstimateInput =>
    withIn({
      question_count: 1,
      max_tool_calls: 0,
      retry_max_attempts: 1,
      limits: { ...BASE.limits, ...o },
    });
  it('call:单笔预留 = 末轮输入上界 + 输出 cap;恰好等于上限不超,多 1 超', () => {
    const per = one.last_round_input_upper + BASE.output_cap_tokens;
    expect(estimateAnswerWiki(single({ call_max_tokens: per })).over.call).toBe(false);
    expect(estimateAnswerWiki(single({ call_max_tokens: per - 1 })).over.call).toBe(true);
  });
  it('call 取末轮:多轮时单笔上限按末轮(最大)的预留判,不是首轮', () => {
    const multi = (call: number): AnswerEstimateInput =>
      withIn({
        question_count: 1,
        max_tool_calls: 2,
        retry_max_attempts: 1,
        limits: { ...BASE.limits, call_max_tokens: call },
      });
    const e = estimateAnswerWiki(multi(1_000_000_000));
    const last = e.last_round_input_upper + BASE.output_cap_tokens;
    const first = e.first_round_input_upper + BASE.output_cap_tokens;
    expect(first).toBeLessThan(last);
    expect(estimateAnswerWiki(multi(last)).over.call).toBe(false);
    // 上限恰好容纳首轮、容不下末轮:必须判超
    expect(estimateAnswerWiki(multi(last - 1)).over.call).toBe(true);
    expect(estimateAnswerWiki(multi(first)).over.call).toBe(true);
  });
  it('eval:总额 <= eval_max_tokens 不超;多 1 超(与预算确认的「相等」是另一回事,这里只判超)', () => {
    expect(estimateAnswerWiki(single({ eval_max_tokens: one.tokens })).over.eval).toBe(false);
    expect(estimateAnswerWiki(single({ eval_max_tokens: one.tokens - 1 })).over.eval).toBe(true);
  });
  it('daily:今日已计 + 总额 与 daily_max_tokens 比较', () => {
    const l = { daily_max_tokens: one.tokens + 500, today_charged: 500 };
    expect(estimateAnswerWiki(single(l)).over.daily).toBe(false);
    expect(estimateAnswerWiki(single({ ...l, today_charged: 501 })).over.daily).toBe(true);
  });
});

describe('输入校验与溢出(E_CONFIG,不返回丢精度的数)', () => {
  it('非计数值 -> E_CONFIG{path: eval.estimate.<字段>, reason: bad_value}', () => {
    const cases: Array<[string, Partial<AnswerEstimateInput>]> = [
      ['question_count', { question_count: -1 }],
      ['question_max_chars', { question_max_chars: 1.5 }],
      ['fixed_user_chars', { fixed_user_chars: Number.NaN }],
      ['max_tool_calls', { max_tool_calls: -1 }],
      ['max_read_chars', { max_read_chars: Number.POSITIVE_INFINITY }],
      ['output_cap_tokens', { output_cap_tokens: 0 }],
      ['output_max_bytes', { output_max_bytes: -5 }],
      ['per_round_framing_chars', { per_round_framing_chars: '3' as never }],
      ['retry_max_attempts', { retry_max_attempts: 0 }],
      ['limits.today_charged', { limits: { ...BASE.limits, today_charged: -1 } }],
      ['limits.call_max_tokens', { limits: { ...BASE.limits, call_max_tokens: Number.NaN } }],
    ];
    for (const [field, o] of cases)
      expect(
        codeOf(() => estimateAnswerWiki(withIn(o))),
        field,
      ).toEqual({
        code: 'E_CONFIG',
        detail: { path: `eval.estimate.${field}`, reason: 'bad_value' },
      });
    expect(codeOf(() => estimateAnswerWiki({ ...BASE, limits: undefined } as never))).toEqual({
      code: 'E_CONFIG',
      detail: { path: 'eval.estimate.input', reason: 'bad_value' },
    });
  });
  it('注入的上界拒绝时原样传播:未知 wire_version -> E_CONFIG;空模型表 -> E_CONFIG_HALF;返回非计数 -> E_INTERNAL', () => {
    expect(
      codeOf(() => estimateAnswerWiki(withIn({ bound: boundOf('no-such-wire', MODELS) }))),
    ).toMatchObject({ code: 'E_CONFIG' });
    expect(codeOf(() => estimateAnswerWiki(withIn({ bound: boundOf(WIRE, []) })))).toMatchObject({
      code: 'E_CONFIG_HALF',
    });
    for (const v of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])
      expect(
        codeOf(() => estimateAnswerWiki(withIn({ bound: () => v }))),
        String(v),
      ).toEqual({
        code: 'E_INTERNAL',
        detail: { reason: 'estimate_bound' },
      });
  });
  it('溢出:乘积越过安全整数 -> E_CONFIG{overflow};逼近但未越过的值照常精确', () => {
    for (const o of [
      { question_count: Number.MAX_SAFE_INTEGER },
      { max_tool_calls: Number.MAX_SAFE_INTEGER },
      { max_read_chars: Number.MAX_SAFE_INTEGER },
      { retry_max_attempts: Number.MAX_SAFE_INTEGER, question_count: 2 },
    ])
      expect(
        codeOf(() => estimateAnswerWiki(withIn(o))),
        JSON.stringify(o),
      ).toEqual({
        code: 'E_CONFIG',
        detail: { path: 'eval.estimate', reason: 'overflow' },
      });
    // 安全整数端点:总额恰为 MAX_SAFE_INTEGER 时精确返回,再多 6(一个码元)就溢出
    const exact = (units: number) =>
      withIn({
        bound: () => 0,
        system: '',
        question_count: 1,
        question_max_chars: 0,
        fixed_user_chars: units,
        max_tool_calls: 0,
        max_read_chars: 0,
        output_cap_tokens: 1,
        output_max_bytes: 0,
        per_round_framing_chars: 0,
        retry_max_attempts: 1,
      });
    const edge = 1501199875790165; // 6 * edge + 1 = 2^53 - 1
    expect(estimateAnswerWiki(exact(edge)).tokens).toBe(Number.MAX_SAFE_INTEGER);
    expect(codeOf(() => estimateAnswerWiki(exact(edge + 1)))).toEqual({
      code: 'E_CONFIG',
      detail: { path: 'eval.estimate', reason: 'overflow' },
    });
    const big = estimateAnswerWiki(withIn({ question_count: 1_000_000, max_tool_calls: 1000 }));
    expect(Number.isSafeInteger(big.tokens)).toBe(true);
    expect(big.rounds).toBe(1001);
  });
});
