import { EXTRACT_SYSTEM } from '../helpers/extract-system.js';
import { describe, expect, it } from 'vitest';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import { createApprovalGate } from '../../src/approval/gate.js';
import { createModelCandidateSource, parseCandidates } from '../../src/model/extract.js';
import type { ExtractStats } from '../../src/model/extract.js';
import {
  JUDGE_SYSTEM,
  VERIFY_OUTPUT_CAP,
  createModelSupportJudge,
  judgeUser,
  parseVerdicts,
  worstCaseJudgeRequest,
} from '../../src/model/judge.js';
import { createModelPipeline } from '../../src/model/pipeline.js';
import { reservationOf } from '../../src/model/reservation.js';
import type { ModelPipeline, PipelineResult } from '../../src/ports/model.js';
import type { Chunk, JudgeRequest } from '../../src/ports/types.js';
import {
  allApprovals,
  approvalFor,
  FAKE_DEST,
  makeModelEnv,
  OK_TEXT,
  scriptOf,
} from '../helpers/model-env.js';
import { ManualClock, ManualScheduler, tick } from '../helpers/budget-env.js';

const stats = (): ExtractStats => ({
  denied: [],
  model_declared_span_ignored: 0,
  candidates_truncated: 0,
});
const cand = (o: Record<string, unknown> = {}): Record<string, unknown> => ({
  quote: 'q',
  statement_type: 'status',
  entity_type: 'task',
  entity_key: 'Alpha',
  attribute: 'status',
  value: 'v',
  statement: 's',
  ...o,
});
const wrap = (...c: unknown[]): string => JSON.stringify({ candidates: c });

describe('ModelPipeline:重试 / 审批拒绝 / 超时(§6.2)', () => {
  it('retryable 后第二次成功:两次各自预留与结算,最终 ok', async () => {
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'server_error' } }, { ok: { text: OK_TEXT } }),
      budget: { build_max_tokens: 100_000, call_max_tokens: 10_000 },
    });
    const r = await e.call('hello');
    expect(r.kind).toBe('ok');
    expect(e.adapter.calls).toBe(2);
  });

  it('retryable 用尽 max_attempts -> 返回 retryable,适配器恰被调用 max_attempts 次', async () => {
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'rate_limit' } }),
      maxAttempts: 3,
      budget: { build_max_tokens: 100_000, call_max_tokens: 10_000 },
    });
    const r = await e.call('hello');
    expect(r.kind).toBe('retryable');
    expect(e.adapter.calls).toBe(3);
  });

  it('审批被拒(目的地被改):denied(approval),适配器零调用,账本零预留', async () => {
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: { build_max_tokens: 100_000, call_max_tokens: 10_000 },
    });
    e.dest.current = { ...FAKE_DEST, account: 'other' };
    const r = await e.call('hello');
    expect(r).toEqual({ kind: 'denied', layer: 'approval' });
    expect(e.adapter.calls).toBe(0);
    expect(e.mem.exists(e.ledgerPath) ? e.mem.readText(e.ledgerPath) : '').toBe('');
  });

  it('审批缺该用途:denied(approval)', async () => {
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      approvals: [approvalFor('verify')],
      budget: { build_max_tokens: 100_000, call_max_tokens: 10_000 },
    });
    expect(await e.call('hello', { purpose: 'extract' })).toEqual({
      kind: 'denied',
      layer: 'approval',
    });
    expect(e.adapter.calls).toBe(0);
  });

  it('超时:返回 retryable(timeout),预留不释放(再次预留同量级被拒)', async () => {
    const e = makeModelEnv({
      script: scriptOf({ hang: true }),
      maxAttempts: 1,
      timeoutMs: 1000,
      budget: { build_max_tokens: 150, call_max_tokens: 150 },
    });
    const p = e.call('x'.repeat(100), { out: 50 });
    await tick();
    await tick();
    await e.sched.advance(1000);
    const r = await p;
    expect(r).toMatchObject({ kind: 'retryable', cause: 'timeout' });
    const again = await e.call('x'.repeat(100), { out: 50 });
    expect(again).toEqual({ kind: 'denied', layer: 'build' });
  });
});

describe('估算与 reserve 共用同一个单次预留量函数(§7.7)', () => {
  it('同一请求:reservationOf 的值 == ModelPipeline 向 BudgetGate 提交的预留量', async () => {
    const approvals = createApprovalGate({ approvals: allApprovals() });
    const adapter = new FakeModelAdapter({
      script: scriptOf({ ok: { text: '{}' } }),
      verifier: approvals,
      vouchers: { claim: () => 'forged' }, // 本用例的预算桩恒拒,适配器不会被调用
    });
    const asked: Array<{ input_upper: number; output_cap: number }> = [];
    const clock = new ManualClock();
    const pipeline = createModelPipeline({
      budget: {
        reserve: (r) => {
          asked.push({ input_upper: r.input_upper, output_cap: r.output_cap });
          return Promise.resolve({ kind: 'denied', layer: 'call' });
        },
        settle: () => Promise.resolve(),
      },
      approvals,
      adapter,
      clock,
      scheduler: new ManualScheduler(clock),
      resolveDestination: () => FAKE_DEST,
      timeoutMs: 1000,
      maxAttempts: 1,
    });
    const jreq = worstCaseJudgeRequest('块文本 chunk');
    const user = judgeUser(jreq);
    await pipeline.call(
      {
        purpose: 'verify',
        system: JUDGE_SYSTEM,
        user,
        max_output_tokens: VERIFY_OUTPUT_CAP,
        call_id: 'c1',
      },
      { buildId: 'b', categories: ['docs'] },
    );
    expect(asked).toEqual([
      reservationOf(adapter, { system: JUDGE_SYSTEM, user }, VERIFY_OUTPUT_CAP),
    ]);
  });

  it('保守上界请求不小于任何真实 buildJudgeRequest 的序列化(字段取上界)', () => {
    const real: JudgeRequest = {
      chunk_text: 'Alpha status: in-progress.',
      quote: 'Alpha status: in-progress.',
      fields: { entity: 'task:Alpha', attribute: 'status', statement: 's', value: 'in-progress' },
    };
    const worst = worstCaseJudgeRequest(real.chunk_text);
    expect(judgeUser(worst).length).toBeGreaterThan(judgeUser(real).length);
  });
});

describe('抽取:parseCandidates 严格校验(信任边界)', () => {
  it('合法 -> 候选(chunk_id 取自代码,不取模型值);声明的 span 被忽略并计数', () => {
    const s = stats();
    const r = parseCandidates(wrap(cand({ chunk_id: 'evil', span: [1, 2] })), 'c-1', s);
    expect(r).toHaveLength(1);
    expect(r?.[0]?.chunk_id).toBe('c-1');
    expect(s.model_declared_span_ignored).toBe(1);
  });

  it.each([
    ['非 JSON', 'not json'],
    ['顶层不是对象', '[]'],
    ['缺 candidates', '{}'],
    ['候选不是对象', wrap(1)],
    ['缺 quote', wrap(cand({ quote: undefined }))],
    ['statement_type 不在枚举', wrap(cand({ statement_type: 'rumor' }))],
    ['scope 类型错', wrap(cand({ scope: 3 }))],
    ['effective_claimed 类型错', wrap(cand({ effective_claimed: 'yes' }))],
    ['supersedes 缺 quote', wrap(cand({ supersedes: { target_value: 'a' } }))],
    ['field 形状错', wrap(cand({ field: { kind: 'json', record_index: 1.5, pointer: '/a' } }))],
  ])('畸形(%s)-> 整个响应作废(null),好候选不被部分接收', (_n, text) => {
    expect(parseCandidates(text, 'c-1', stats())).toBeNull();
  });

  it('一好一坏 -> 整体 null', () => {
    expect(parseCandidates(wrap(cand(), cand({ value: 5 })), 'c-1', stats())).toBeNull();
  });

  it('超过每块上限 8 个 -> 截断并计数', () => {
    const s = stats();
    const r = parseCandidates(wrap(...Array.from({ length: 10 }, () => cand())), 'c-1', s);
    expect(r).toHaveLength(8);
    expect(s.candidates_truncated).toBe(2);
  });
});

const chunk = {
  chunk_id: 'c-1',
  file: 'docs/a.md',
  format: 'md',
  text: 'Alpha status: in-progress.',
} as unknown as Chunk;
const stubPipeline = (r: PipelineResult): ModelPipeline => ({ call: () => Promise.resolve(r) });
const usage = { kind: 'exact', input_tokens: 1, output_tokens: 1 } as const;

describe('createModelCandidateSource 结果映射', () => {
  const run = (r: PipelineResult) =>
    createModelCandidateSource({
      system: EXTRACT_SYSTEM,
      pipeline: stubPipeline(r),
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 10,
    }).extract(chunk);

  it('畸形文本 -> failed protocol_error', async () => {
    expect(await run({ kind: 'ok', text: '{"candidates":[1]}', usage: usage })).toEqual({
      kind: 'failed',
      cause: 'protocol_error',
    });
  });
  it('policy_refusal -> refused;retryable -> retries_exhausted;denied -> budget_denied 且记层', async () => {
    expect(await run({ kind: 'policy_refusal', code: 'x', usage: usage })).toEqual({
      kind: 'refused',
    });
    expect(await run({ kind: 'retryable', cause: 'network', usage: usage })).toEqual({
      kind: 'failed',
      cause: 'retries_exhausted',
    });
    const src = createModelCandidateSource({
      system: EXTRACT_SYSTEM,
      pipeline: stubPipeline({ kind: 'denied', layer: 'daily' }),
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 10,
    });
    expect(await src.extract(chunk)).toEqual({ kind: 'failed', cause: 'budget_denied' });
    expect(src.stats.denied).toEqual(['daily']);
  });
  it('usage_unknown 带文本仍解析;无文本 -> protocol_error', async () => {
    expect(await run({ kind: 'usage_unknown', text: wrap(cand()), cause: 'x' })).toMatchObject({
      kind: 'ok',
    });
    expect(await run({ kind: 'usage_unknown', cause: 'x' })).toEqual({
      kind: 'failed',
      cause: 'protocol_error',
    });
  });
});

describe('判定器:parseVerdicts / covered', () => {
  const req: JudgeRequest = { chunk_text: 't', quote: 'q', fields: { entity: 'e', value: 'v' } };
  const judge = (r: PipelineResult) =>
    createModelSupportJudge({
      pipeline: stubPipeline(r),
      buildId: 'b',
      categories: ['docs'],
      maxOutputTokens: 10,
    }).judge(req);
  const ok = (v: unknown): PipelineResult => ({
    kind: 'ok',
    text: JSON.stringify({ verdicts: v }),
    usage: usage,
  });

  it.each([
    ['非 JSON', 'x'],
    ['无 verdicts', '{}'],
    ['verdicts 是数组', '{"verdicts":[]}'],
    ['未知字段名', '{"verdicts":{"bogus":"supported"}}'],
    ['未知裁决值', '{"verdicts":{"entity":"maybe"}}'],
  ])('parseVerdicts 畸形(%s)-> protocol_error', (_n, t) => {
    expect(parseVerdicts(t)).toEqual({ kind: 'failed', cause: 'protocol_error' });
  });

  it('答案缺请求中的字段 -> protocol_error(不流到 issue 抛 E_JUDGE_INCOMPLETE)', async () => {
    expect(await judge(ok({ entity: 'supported' }))).toEqual({
      kind: 'failed',
      cause: 'protocol_error',
    });
  });
  it('覆盖全部字段 -> ok;多答的字段允许', async () => {
    expect(
      await judge(ok({ entity: 'supported', value: 'partial', scope: 'supported' })),
    ).toMatchObject({
      kind: 'ok',
    });
  });
  it('各失败映射 + denied 记层', async () => {
    const j = createModelSupportJudge({
      pipeline: stubPipeline({ kind: 'denied', layer: 'build' }),
      buildId: 'b',
      categories: ['docs'],
      maxOutputTokens: 10,
    });
    expect(await j.judge(req)).toEqual({ kind: 'failed', cause: 'protocol_error' });
    expect(j.denied).toEqual(['build']);
    expect(await judge({ kind: 'policy_refusal', code: 'x', usage: usage })).toEqual({
      kind: 'failed',
      cause: 'policy_refusal',
    });
    expect(await judge({ kind: 'usage_unknown', cause: 'x' })).toEqual({
      kind: 'failed',
      cause: 'usage_unknown',
    });
  });
});
