import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { projectQuestionsForEstimate, projectionOf } from '../../src/eval/estimate-input.js';
import { KwError } from '../../src/ports/errors.js';
import { renderEstimateReport } from '../../src/realcorpus/estimate-report.js';
import {
  buildPlanOf,
  EVAL_ATTEMPTS_K,
  evalPlanOf,
  planCanonical,
  planDigest,
} from '../../src/realcorpus/run-plan.js';
import type { EvalPlanInput } from '../../src/realcorpus/run-plan.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';

/**
 * KW5 S5.2b-2(CONTRACT §19.22):`eval` 计划、报告字节与题集投影的纯函数层。全部合成值,无路径 / 端点 / 凭据。
 */
const HEX = (c: string): string => c.repeat(64);
const base = (): EvalPlanInput => ({
  build_plan_sha256: HEX('a'),
  eval_lock_sha256: HEX('b'),
  arms: { model_id: 'model-x', budget: { max_tool_calls: 8, max_read_chars: 1000 } },
  answer_model: 'model-x',
  wire_version: ['wire', 'v1'].join('-'),
  protocol: 'chat_completions',
  answer_prompt_version: 'ap-1',
  output_cap_tokens: 512,
  output_max_bytes: 4096,
  retry_max_attempts: 3,
  sample_size: 11,
  tokens: { answer_wiki: 1000, answer_control: 2000 },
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

describe('eval 计划字节与字段(golden)', () => {
  it('规范 JSON 文本逐字节固定;judge 恒 0;rounds = max_tool_calls + 1;k = 3;worst_total = worst_per_attempt × 3', () => {
    const p = evalPlanOf(base());
    expect(planCanonical(p)).toBe(
      '{"answer_model":"model-x","answer_prompt_version":"ap-1",' +
        `"arms":{"budget":{"max_read_chars":1000,"max_tool_calls":8},"model_id":"model-x"},"attempts_k":3,` +
        `"build_plan_sha256":"${HEX('a')}","eval_lock_sha256":"${HEX('b')}","kind":"eval","kw_run_plan":"kw_run_plan:1",` +
        '"output_cap_tokens":512,"output_max_bytes":4096,"protocol":"chat_completions","retry_max_attempts":3,' +
        '"rounds":9,"sample_size":11,' +
        '"tokens":{"answer_control":2000,"answer_wiki":1000,"judge":0,"per_attempt":3000,"worst_per_attempt":9000,"worst_total":27000},' +
        '"wire_version":"wire-v1"}',
    );
    expect(Object.isFrozen(p) && Object.isFrozen(p.tokens) && Object.isFrozen(p.arms)).toBe(true);
    expect(EVAL_ATTEMPTS_K).toBe(3);
  });
  it('k 不取入参:即便调用方夹带 attempts_k / judge / 派生字段,结果仍是契约常量', () => {
    const p = evalPlanOf({
      ...base(),
      attempts_k: 7,
      rounds: 1,
      tokens: { ...base().tokens, judge: 9, worst_total: 1, per_attempt: 1 },
    } as unknown as EvalPlanInput);
    expect(p.attempts_k).toBe(3);
    expect(p.rounds).toBe(9);
    expect(p.tokens.judge).toBe(0);
    expect(p.tokens.worst_total).toBe(27000);
  });
  it('非网关适配器:protocol 显式 null,入摘要', () => {
    const a = evalPlanOf({ ...base(), protocol: null });
    expect(planCanonical(a)).toContain('"protocol":null');
    expect(planDigest(a)).not.toBe(planDigest(evalPlanOf(base())));
  });
});

describe('P6:worst_per_attempt = (wiki + control) × retry;worst_total = × 3(BigInt 精确;溢出必拒)', () => {
  it('随机输入逐一与 BigInt 相等', async () => {
    await holds(
      fc.property(
        fc.integer({ min: 0, max: 2 ** 38 }),
        fc.integer({ min: 0, max: 2 ** 38 }),
        fc.integer({ min: 1, max: 5 }),
        (wiki, control, retry) => {
          const p = evalPlanOf({
            ...base(),
            retry_max_attempts: retry,
            tokens: { answer_wiki: wiki, answer_control: control },
          });
          const per = BigInt(wiki) + BigInt(control);
          expect(BigInt(p.tokens.per_attempt)).toBe(per);
          // 不乘 retry / 不乘 3(或 k 取别的值)即红(锚点在 run-plan.ts)
          expect(BigInt(p.tokens.worst_per_attempt)).toBe(per * BigInt(retry));
          expect(BigInt(p.tokens.worst_total)).toBe(per * BigInt(retry) * 3n);
        },
      ),
      { numRuns: 200 },
    );
  });
  it('必超界反例:每一层乘积越过安全整数 -> E_CONFIG overflow;恰好不溢出则放行', () => {
    const big = Number.MAX_SAFE_INTEGER;
    const ov = (t: { answer_wiki: number; answer_control: number }, retry: number): string =>
      outcome(() => evalPlanOf({ ...base(), retry_max_attempts: retry, tokens: t }));
    expect(ov({ answer_wiki: big, answer_control: 1 }, 1)).toBe('E_CONFIG:overflow');
    expect(ov({ answer_wiki: 2 ** 52, answer_control: 0 }, 2)).toBe('E_CONFIG:overflow');
    // 仅 × 3 越界:per × retry 还在安全范围内
    expect(ov({ answer_wiki: 2 ** 52, answer_control: 0 }, 1)).toBe('E_CONFIG:overflow');
    expect(ov({ answer_wiki: Math.floor(big / 3), answer_control: 0 }, 1)).toBe('NO_ERROR');
  });
});

describe('P1:摘要对每个字段敏感、对键序不敏感、不含路径 / 时间形状', () => {
  const mutators: Array<(i: EvalPlanInput) => EvalPlanInput> = [
    (i) => ({ ...i, build_plan_sha256: HEX('c') }),
    (i) => ({ ...i, eval_lock_sha256: HEX('c') }),
    (i) => ({ ...i, arms: { ...i.arms, model_id: `${i.arms.model_id}2` } }),
    (i) => ({
      ...i,
      arms: {
        ...i.arms,
        budget: { ...i.arms.budget, max_tool_calls: i.arms.budget.max_tool_calls + 1 },
      },
    }),
    (i) => ({
      ...i,
      arms: {
        ...i.arms,
        budget: { ...i.arms.budget, max_read_chars: i.arms.budget.max_read_chars + 1 },
      },
    }),
    (i) => ({ ...i, answer_model: `${i.answer_model}2` }),
    (i) => ({ ...i, wire_version: `${i.wire_version}2` }),
    (i) => ({ ...i, protocol: i.protocol === null ? 'responses' : null }),
    (i) => ({ ...i, answer_prompt_version: 'ap-2' }),
    (i) => ({ ...i, output_cap_tokens: i.output_cap_tokens + 1 }),
    (i) => ({ ...i, output_max_bytes: i.output_max_bytes + 1 }),
    (i) => ({ ...i, retry_max_attempts: i.retry_max_attempts + 1 }),
    (i) => ({ ...i, sample_size: i.sample_size + 1 }),
    (i) => ({ ...i, tokens: { ...i.tokens, answer_wiki: i.tokens.answer_wiki + 1 } }),
    (i) => ({ ...i, tokens: { ...i.tokens, answer_control: i.tokens.answer_control + 1 } }),
  ];
  const nameArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/);
  const inputArb: fc.Arbitrary<EvalPlanInput> = fc.record({
    build_plan_sha256: fc.stringMatching(/^[0-9a-f]{64}$/),
    eval_lock_sha256: fc.stringMatching(/^[0-9a-f]{64}$/),
    arms: fc.record({
      model_id: nameArb,
      budget: fc.record({
        max_tool_calls: fc.integer({ min: 0, max: 255 }),
        max_read_chars: fc.integer({ min: 0, max: 99999 }),
      }),
    }),
    answer_model: nameArb,
    wire_version: nameArb,
    protocol: fc.option(nameArb, { nil: null }),
    answer_prompt_version: nameArb,
    output_cap_tokens: fc.integer({ min: 1, max: 9999 }),
    output_max_bytes: fc.integer({ min: 0, max: 9999 }),
    retry_max_attempts: fc.integer({ min: 1, max: 4 }),
    sample_size: fc.integer({ min: 1, max: 500 }),
    tokens: fc.record({ answer_wiki: fc.nat(10 ** 9), answer_control: fc.nat(10 ** 9) }),
  });
  it('单点变更 -> 摘要必变', async () => {
    await holds(
      fc.property(inputArb, fc.integer({ min: 0, max: mutators.length - 1 }), (i, k) => {
        const m = (mutators[k] as (x: EvalPlanInput) => EvalPlanInput)(i);
        expect(planDigest(evalPlanOf(m))).not.toBe(planDigest(evalPlanOf(i)));
      }),
      { numRuns: 300 },
    );
  });
  it('确定性;键序打乱后重新规范化摘要不变;序列化文本无路径 / 时间形状;报告字节只由计划决定', async () => {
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
        const a = evalPlanOf(i);
        expect(planCanonical(evalPlanOf(i))).toBe(planCanonical(a));
        expect(planDigest(shuffle(JSON.parse(JSON.stringify(a))) as typeof a)).toBe(planDigest(a));
        const t = planCanonical(a);
        expect(/\/|\.\.|T\d\d:|\d{4}-\d\d-\d\d/.test(t.replace(/"kw_run_plan:1"/, ''))).toBe(false);
        expect(
          Buffer.from(renderEstimateReport(a)).equals(
            Buffer.from(renderEstimateReport(evalPlanOf(i))),
          ),
        ).toBe(true);
      }),
      { numRuns: 100 },
    );
  });
});

describe('入参校验(负例:一律 E_CONFIG bad_value,不构造)', () => {
  it.each([
    ['build 摘要非 hex', (i: EvalPlanInput) => ({ ...i, build_plan_sha256: 'AB' })],
    ['eval 锁摘要大写', (i: EvalPlanInput) => ({ ...i, eval_lock_sha256: HEX('A') })],
    ['空模型名', (i: EvalPlanInput) => ({ ...i, answer_model: '' })],
    ['控制字符', (i: EvalPlanInput) => ({ ...i, wire_version: 'a\nb' })],
    ['retry 为 0', (i: EvalPlanInput) => ({ ...i, retry_max_attempts: 0 })],
    ['题数为 0', (i: EvalPlanInput) => ({ ...i, sample_size: 0 })],
    ['负 token', (i: EvalPlanInput) => ({ ...i, tokens: { ...i.tokens, answer_wiki: -1 } })],
    ['输出上限为 0', (i: EvalPlanInput) => ({ ...i, output_cap_tokens: 0 })],
    [
      '工具调用数非整数',
      (i: EvalPlanInput) => ({
        ...i,
        arms: { ...i.arms, budget: { ...i.arms.budget, max_tool_calls: 1.5 } },
      }),
    ],
    ['子对象缺失', (i: EvalPlanInput) => ({ ...i, tokens: undefined as never })],
    [
      'arms.budget 为 null',
      (i: EvalPlanInput) => ({ ...i, arms: { ...i.arms, budget: null as never } }),
    ],
    ['协议为空串', (i: EvalPlanInput) => ({ ...i, protocol: '' })],
  ])('%s', (_name, f) => {
    expect(outcome(() => evalPlanOf(f(base())))).toBe('E_CONFIG:bad_value');
  });
});

describe('eval 估算报告字节与 build 报告字节不变', () => {
  it('eval 报告键集精确(只含 plan 与 required);required 两个数 = worst_total / worst_per_attempt;无 limits / over / 时间', () => {
    const p = evalPlanOf(base());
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
    expect(j['kind']).toBe('eval');
    expect(j['required']).toEqual({ min_eval_max_tokens: 27000, per_attempt_max_tokens: 9000 });
    expect(j['plan_sha256']).toBe(planDigest(p));
    for (const w of ['limits', 'over', 'daily', 'endpoint', 'time'])
      expect(text.includes(w), w).toBe(false);
  });
  it('build 报告字节逐字节不变(回归:新增 eval 分支不碰 build 的渲染)', () => {
    const p = buildPlanOf({
      corpus_lock_sha256: HEX('a'),
      adapter: 'gateway',
      protocol: null,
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
    const want =
      `{"kind":"build","kw_estimate_report":1,"note":"not_a_budget_confirmation","plan":${planCanonical(p)},` +
      `"plan_sha256":"${planDigest(p)}","required":{"min_build_max_tokens":9000}}\n`;
    expect(new TextDecoder().decode(renderEstimateReport(p))).toBe(want);
  });
});

describe('P5(单元层):题集投影只留题数与最长问题字符数', () => {
  const kf = ['fact', 'key'].join('_');
  const mk = (
    items: Array<{ q: string; canary: string }>,
  ): { bytes: Uint8Array; lock: { questions_sha256: string; sample_size: number } } => {
    const bytes = utf8(
      JSON.stringify({
        questions: items.map((it, i) => ({
          id: `i${i}`,
          question: it.q,
          expect: { kind: 'answer', [kf]: `${it.canary}-f`, value: `${it.canary}-v` },
          source_ref: `${it.canary}-s`,
        })),
      }),
    );
    return { bytes, lock: { questions_sha256: sha256Hex(bytes), sample_size: items.length } };
  };
  it('属性:返回对象自有键恰为 {count, question_max_chars};取值 = 题数 / 最长 UTF-16 码元数;序列化里没有金丝雀', async () => {
    await holds(
      fc.property(
        fc.array(fc.string({ maxLength: 60 }), { minLength: 1, maxLength: 12 }),
        fc.stringMatching(/^[0-9a-f]{12,16}$/),
        (qs, tag) => {
          const { bytes, lock } = mk(qs.map((q) => ({ q, canary: tag })));
          const r = projectQuestionsForEstimate(bytes, lock);
          expect(Reflect.ownKeys(r).sort()).toEqual(['count', 'question_max_chars']);
          expect(r.count).toBe(qs.length);
          expect(r.question_max_chars).toBe(Math.max(...qs.map((q) => q.length)));
          expect(JSON.stringify(r).includes(tag)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });
  it('M-C6-QUESTION-DOUBLE-ENCODE:普通题面仍取码元数;控制字符 / 孤立代理项题面折算后不低于两次编码的字节数', async () => {
    // 引号 / 反斜杠 / 换行 / 中文 / 代理对:两次编码后每码元不超过 6 字节,取值不变
    for (const q of [
      '"'.repeat(200),
      '\\'.repeat(200),
      '\n\t'.repeat(90),
      '中文题面'.repeat(50),
      '😀'.repeat(60),
    ])
      expect(projectionOf([{ question: q }]).question_max_chars).toBe(q.length);
    expect(projectionOf([{ question: '\u0001'.repeat(600) }]).question_max_chars).toBe(700);
    expect(projectionOf([{ question: '\ud800'.repeat(600) }]).question_max_chars).toBe(700);
    const size = (s: string): number => new TextEncoder().encode(JSON.stringify(s)).length;
    await holds(
      fc.property(
        fc.array(fc.string({ unit: 'binary', maxLength: 80 }), { maxLength: 6 }),
        (qs) => {
          const units = projectionOf(qs.map((question) => ({ question }))).question_max_chars;
          for (const q of qs) {
            expect(units).toBeGreaterThanOrEqual(q.length);
            // 外层编码的两个引号 + 题面两侧引号(各 2 字节)不计入题面
            expect(6 * units).toBeGreaterThanOrEqual(size(JSON.stringify(q)) - 6);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
  it('负例:字节与锁摘要不符 -> questions_digest(先于解析);题数与锁不符 -> sample_size_mismatch;形状非法 -> E_EVAL_QUESTIONS_DIGEST', () => {
    const { bytes, lock } = mk([{ q: 'abc', canary: 'zz' }]);
    expect(
      outcome(() => projectQuestionsForEstimate(bytes, { ...lock, questions_sha256: HEX('a') })),
    ).toBe('E_EVAL_FREEZE:questions_digest');
    expect(outcome(() => projectQuestionsForEstimate(bytes, { ...lock, sample_size: 2 }))).toBe(
      'E_EVAL_FREEZE:sample_size_mismatch',
    );
    const badBytes = utf8(canonicalJson({ questions: [{ id: 'a' }] }));
    expect(
      outcome(() =>
        projectQuestionsForEstimate(badBytes, {
          questions_sha256: sha256Hex(badBytes),
          sample_size: 1,
        }),
      ),
    ).toBe('E_EVAL_QUESTIONS_DIGEST:shape');
    expect(projectQuestionsForEstimate(bytes, lock)).toEqual({ count: 1, question_max_chars: 3 });
  });
});
