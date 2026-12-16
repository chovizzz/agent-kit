import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createApprovalGate } from '../../src/approval/gate.js';
import { createAnswerBudgetShim } from '../../src/budget/answer-shim.js';
import { createModelPipeline } from '../../src/model/pipeline.js';
import { ManualScheduler } from '../helpers/budget-env.js';
import { approvalFor } from '../helpers/model-env.js';
import { proveSameModel } from '../../src/budget/answer-ledger.js';
import { reconcileObservations } from '../../src/budget/answer-shim.js';
import { ANSWER_SYSTEM_CONTROL, ANSWER_SYSTEM_WIKI } from '../../src/eval/answer-prompt.js';
import type { AnswerRoundRequest } from '../../src/eval/arms-model.js';
import { ReadMeter } from '../../src/eval/meter.js';
import type { WikiView } from '../../src/eval/answerer.js';
import { KwError } from '../../src/ports/errors.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { createScanner, DEFAULT_SCAN } from '../../src/scan/scanner.js';
import { IDENT_SHA } from '../helpers/answer-env.js';
import {
  CORPUS,
  GUIDE,
  QUESTIONS,
  act,
  answerWorld,
  finalAnswer,
  finalRefuse,
  okText,
  toolCall,
} from '../helpers/answer-pipe-env.js';
import type { World } from '../helpers/answer-pipe-env.js';
import { settled } from '../helpers/settled.js';
import { syntheticAwsKey } from '../helpers/synthetic-keys.js';

/**
 * 答题管线端到端(不经 CLI):臂 -> 发送端口(签发来源记录)-> 管线(来源校验 -> 出站扫描 -> 审批 -> 答题额度预留 -> 适配器)。
 * 适配器是录制桩,零联网。全部合成数据。
 */
const meter = (calls = 3, chars = 100_000): ReadMeter =>
  new ReadMeter({ max_tool_calls: calls, max_read_chars: chars });
const view: WikiView = {
  readPage: (id) =>
    id === 'facts.json'
      ? Promise.resolve({ text: '{"facts":{"f1":{}}}' })
      : Promise.reject(new KwError('E_PAGE_UNKNOWN')),
  readFact: () => Promise.reject(new KwError('E_FACT_UNKNOWN')),
};
const req = (arm: 'wiki' | 'control', id = 'q-alpha', round = 1): AnswerRoundRequest => ({
  arm,
  query: { id, question: 'ignored by sender' },
  ordinal: 0,
  round,
  transcript: [],
});
const ledgerOf = async (w: World) => w.env.answer.withLock((tx) => Promise.resolve(tx.replay()));
const rowsOf = async (w: World) => [...(await ledgerOf(w)).res.values()];
const markScanner = (mark: string): Scanner => ({
  scan(text: string) {
    const at = text.indexOf(mark);
    return at < 0 ? [] : [{ rule: 'synthetic', start: at, end: at + mark.length }];
  },
});

describe('两臂多轮:每次发起都先预留再结算', () => {
  it('control:grep -> read -> 最终;wiki:facts_index -> 最终;两臂各自的预留行与适配器调用一一对应,对账与同模型证明通过', async () => {
    const script = [
      toolCall('grep', { pattern: 'tuesday' }),
      toolCall('read', { path: 'docs/guide.md' }),
      finalAnswer({
        kind: 'answer',
        value: 'Tuesday',
        cite: { path: 'docs/guide.md', quote: 'opens on Tuesday' },
      }),
      toolCall('facts_index'),
      finalRefuse,
    ];
    const w = answerWorld({ respond: (_r, n) => okText(script[n] as string) });
    const c = await w.controlArm().run(QUESTIONS[0] as never, meter());
    expect(c.kind).toBe('answer');
    const k = await w.wikiArm(view).run(QUESTIONS[0] as never, meter());
    expect(k).toEqual({ kind: 'refuse' });
    expect(w.adapterCalls.n).toBe(5);
    expect(w.sent.every((s) => s.purpose === 'answer')).toBe(true);
    expect(w.sent.map((s) => s.call_id)).toEqual([
      'control-q0-r1',
      'control-q0-r2',
      'control-q0-r3',
      'wiki-q0-r1',
      'wiki-q0-r2',
    ]);
    const st = await ledgerOf(w);
    const rows = [...st.res.values()];
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.settle !== undefined)).toBe(true);
    expect(rows.every((r) => r.reserve.bucket === 'eval_answer')).toBe(true);
    reconcileObservations(
      rows.map((r) => r.reserve),
      'run-1',
      w.observer,
    );
    const proof = proveSameModel(st, {
      run_id: 'run-1',
      expected_ident_sha256: IDENT_SHA,
      observed: w.observer.observation(),
    });
    expect(proof.identity_proof).toBe('ok');
    expect(proof.rows).toEqual({ wiki: 2, control: 3 });
  });
  it('系统提示按臂区分;用户载荷含题面、上一轮输出与受控摘录 请求里能看到的才是被允许的证据', async () => {
    const script = [toolCall('read', { path: 'docs/guide.md' }), finalRefuse];
    const w = answerWorld({ respond: (_r, n) => okText(script[n] as string) });
    await w.controlArm().run(QUESTIONS[0] as never, meter());
    expect(w.sent[0]?.system).toBe(ANSWER_SYSTEM_CONTROL);
    expect(w.sent[0]?.user).toContain(QUESTIONS[0]?.question);
    expect(w.sent[1]?.user).toContain(GUIDE.split('\n')[1] as string);
    const v = answerWorld({ respond: () => okText(finalRefuse) });
    await v.wikiArm(view).run(QUESTIONS[0] as never, meter());
    expect(v.sent[0]?.system).toBe(ANSWER_SYSTEM_WIKI);
  });
  it('属性:任意应答序列 成功 / 可重试 / 协议错 / 拒绝,每条预留行都有结算,观测的预留键与账本行逐项对上', async () => {
    const outcome = fc.constantFrom('ok_tool', 'ok_final', 'retry', 'proto', 'policy');
    let ran = 0;
    const res = await fc.check(
      fc.asyncProperty(fc.array(outcome, { minLength: 1, maxLength: 10 }), async (seq) => {
        const w = answerWorld({
          maxAttempts: 2,
          respond: (_r, n) => {
            const o = seq[Math.min(n, seq.length - 1)];
            const usage = { kind: 'exact' as const, input_tokens: 5, output_tokens: 5 };
            if (o === 'retry') return { kind: 'retryable', cause: 'server_error', usage };
            if (o === 'proto') return { kind: 'protocol_error', code: 'http_500', usage };
            if (o === 'policy') return { kind: 'policy_refusal', code: 'p', usage };
            return okText(o === 'ok_tool' ? toolCall('facts_index') : finalRefuse);
          },
        });
        await settled(w.wikiArm(view, 2).run(QUESTIONS[0] as never, meter(2)));
        await settled(w.controlArm(2).run(QUESTIONS[1] as never, meter(2)));
        const rows = await rowsOf(w);
        ran++;
        expect(rows.length).toBe(w.adapterCalls.n);
        expect(rows.every((r) => r.settle !== undefined)).toBe(true);
        const o = w.observer.observation();
        expect(o.wiki.reserved + o.control.reserved).toBe(rows.length);
        // 发起按尝试计:重试不会让预留多于发起(否则同模型证明会误拒)
        expect(o.wiki.reserved).toBeLessThanOrEqual(o.wiki.initiated);
        expect(o.control.reserved).toBeLessThanOrEqual(o.control.initiated);
        reconcileObservations(
          rows.map((r) => r.reserve),
          'run-1',
          w.observer,
        );
      }),
      { numRuns: 80, seed: 20261216 },
    );
    expect(res.failed, `seed=${res.seed} ce=${JSON.stringify(res.counterexample)}`).toBe(false);
    expect(ran).toBeGreaterThan(0);
  });
});

describe('答案不进上下文', () => {
  it('题目带 fact_key / expect / source_ref 金丝雀:适配器收到的 system 与 user 里 0 次 预期答案在批准证据里自然出现则允许', async () => {
    const q = {
      ...QUESTIONS[0],
      fact_key: 'task/ZZCANARYKEY/status',
      expect: { value: 'ZZCANARYVALUE' },
      source_ref: 'ZZCANARYREF',
    };
    const script = [toolCall('grep', { pattern: 'tuesday' }), finalRefuse];
    const w = answerWorld({ respond: (_r, n) => okText(script[n] as string) });
    await w.controlArm().run(q as never, meter());
    const bytes = JSON.stringify(w.sent);
    for (const c of ['ZZCANARYKEY', 'ZZCANARYVALUE', 'ZZCANARYREF', 'fact_key', 'source_ref'])
      expect(bytes).not.toContain(c);
    // 正确答案 Tuesday 作为批准摘录里的原文自然出现:允许发送
    expect(w.sent[1]?.user).toContain('Tuesday');
  });
});

describe('拒绝路径:零请求或按失败计', () => {
  it('出站扫描命中摘录里的密钥形串:第二轮 denied outbound_scan,适配器只收到第一轮;臂抛 E_EVAL_BUDGET', async () => {
    const key = syntheticAwsKey();
    const corpus = new Map([['docs/k.md', `line ${key} end\n`]]);
    const script = [toolCall('read', { path: 'docs/k.md' }), finalRefuse];
    const w = answerWorld({
      corpus,
      outbound: createScanner(DEFAULT_SCAN),
      respond: (_r, n) => okText(script[n] as string),
    });
    const r = await settled(w.controlArm().run(QUESTIONS[0] as never, meter()));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('E_EVAL_BUDGET');
    expect(w.adapterCalls.n).toBe(1);
    expect(JSON.stringify(w.sent)).not.toContain(key);
    expect(await rowsOf(w)).toHaveLength(1);
  });
  it('出站扫描命中模型上一轮输出:同样零请求 模型输出也是出站字节', async () => {
    const script = [
      act({ action: 'tool', tool: 'read', args: { path: 'docs/MARKX.md' } }),
      finalRefuse,
    ];
    const w = answerWorld({
      outbound: markScanner('MARKX'),
      respond: (_r, n) => okText(script[n] as string),
    });
    const r = await settled(w.controlArm().run(QUESTIONS[0] as never, meter()));
    expect(r.ok).toBe(false);
    expect(w.adapterCalls.n).toBe(1);
  });
  it('缺答题预算端口 -> denied ledger,零预留零请求;观测里只有发起没有预留', async () => {
    const w = answerWorld({ noAnswerBudget: true });
    const out = await w.senderOf('wiki').send(req('wiki'));
    expect(out).toEqual({ kind: 'failed', why: 'denied:ledger' });
    expect(w.adapterCalls.n).toBe(0);
    expect(w.observer.observation().wiki).toEqual({ initiated: 1, reserved: 0 });
    expect(await rowsOf(w)).toHaveLength(0);
  });
  it('题目不在冻结集 -> question_not_frozen,零请求且不记发起;臂不符 -> arm_mismatch', async () => {
    const w = answerWorld();
    expect(await w.senderOf('wiki').send(req('wiki', 'q-unknown'))).toEqual({
      kind: 'failed',
      why: 'question_not_frozen',
    });
    expect(await w.senderOf('wiki').send(req('control'))).toEqual({
      kind: 'failed',
      why: 'arm_mismatch',
    });
    expect(w.adapterCalls.n).toBe(0);
    expect(w.observer.observation().wiki.initiated).toBe(0);
  });
  it('协议错误 含 403按失败计,不是拒答:应拒答的题照样抛 E_EVAL_BUDGET,而不是返回 refuse', async () => {
    const w = answerWorld({
      respond: () => ({
        kind: 'protocol_error',
        code: 'http_403',
        usage: { kind: 'exact', input_tokens: 1, output_tokens: 0 },
      }),
    });
    const r = await settled(w.wikiArm(view).run(QUESTIONS[0] as never, meter()));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('E_EVAL_BUDGET');
    // 发送端的短码用独立的世界核(同一调用键已结算过,不重复使用)
    const w2 = answerWorld({
      respond: () => ({
        kind: 'protocol_error',
        code: 'http_403',
        usage: { kind: 'exact', input_tokens: 1, output_tokens: 0 },
      }),
    });
    const out = await w2.senderOf('wiki').send(req('wiki'));
    expect(out).toEqual({ kind: 'failed', why: 'protocol_error:http_403' });
  });
  it('策略拒绝与用量未知各自落固定短码', async () => {
    const policy = answerWorld({
      respond: () => ({
        kind: 'policy_refusal',
        code: 'p',
        usage: { kind: 'exact', input_tokens: 1, output_tokens: 0 },
      }),
    });
    expect(await policy.senderOf('wiki').send(req('wiki'))).toEqual({
      kind: 'failed',
      why: 'policy_refusal',
    });
    const unknown = answerWorld({ respond: () => ({ kind: 'usage_unknown', cause: 'x' }) });
    expect(await unknown.senderOf('wiki').send(req('wiki'))).toEqual({
      kind: 'failed',
      why: 'usage_unknown',
    });
  });
  it('协议错误码只收短码:适配器给的长文本或含空白的码一律写成 other', async () => {
    for (const code of ['x'.repeat(5000), 'has space', 'UPPER', '']) {
      const w = answerWorld({
        respond: () => ({ kind: 'protocol_error', code, usage: { kind: 'unknown' } }),
      });
      expect(await w.senderOf('wiki').send(req('wiki'))).toEqual({
        kind: 'failed',
        why: 'protocol_error:other',
      });
    }
  });
  it('可重试一次后成功:账本两行 尝试 1 与 2,各自结算,观测键与账本逐项一致', async () => {
    const w = answerWorld({
      maxAttempts: 2,
      respond: (_r, n) =>
        n === 0
          ? {
              kind: 'retryable',
              cause: 'server_error',
              usage: { kind: 'exact', input_tokens: 1, output_tokens: 0 },
            }
          : okText(finalRefuse),
    });
    expect(await w.senderOf('wiki').send(req('wiki'))).toEqual({ kind: 'ok', text: finalRefuse });
    const rows = await rowsOf(w);
    expect(rows.map((r) => r.reserve.attempt).sort()).toEqual([1, 2]);
    expect(rows.every((r) => r.settle !== undefined)).toBe(true);
    // 每次尝试各自结算自己的用量(1+0 与 10+5),不共用同一个结算
    const byAttempt = [...rows].sort((x, y) => x.reserve.attempt - y.reserve.attempt);
    expect(byAttempt.map((r) => r.settle?.charged)).toEqual([1, 15]);
    expect(w.observer.observation().wiki).toEqual({ initiated: 2, reserved: 2 });
    reconcileObservations(
      rows.map((r) => r.reserve),
      'run-1',
      w.observer,
    );
  });
  it('额度耗尽:eval 上限极小 -> denied 预算层,零请求', async () => {
    const w = answerWorld({ evalMax: 1 });
    const out = await w.senderOf('wiki').send(req('wiki'));
    expect(out.kind).toBe('failed');
    expect(w.adapterCalls.n).toBe(0);
  });
  it('账本里不出现评审桶 eval_judge:答题只落 eval_answer', async () => {
    const w = answerWorld();
    await w.senderOf('wiki').send(req('wiki'));
    const text = JSON.stringify(await rowsOf(w));
    expect(text).toContain('eval_answer');
    expect(text).not.toContain('eval_judge');
  });
  it('主账本不被答题调用触碰 主预算桩的结算会抛,走到即失败', async () => {
    const w = answerWorld();
    const out = await w.senderOf('control').send(req('control'));
    expect(out.kind).toBe('ok');
    expect(w.env.mem.exists('/data/ledger/usage.jsonl')).toBe(false);
  });
});

describe('原始答题请求构造不出', () => {
  it('把 corpus 里没有的路径当摘录来源 -> 签发失败,记为 record', async () => {
    const w = answerWorld();
    const out = await w.senderOf('control').send({
      ...req('control'),
      transcript: [
        {
          output: toolCall('read', { path: 'docs/none.md' }),
          result: {
            kind: 'excerpt',
            blocks: [{ file: 'docs/none.md', body: 'x', derivation: 'read' }],
          },
        },
      ],
    } as never);
    expect(out).toEqual({ kind: 'failed', why: 'record' });
    expect(w.adapterCalls.n).toBe(0);
  });
  it('摘录正文与锁内文件不符 伪造正文-> record 失败,零请求', async () => {
    const w = answerWorld();
    const out = await w.senderOf('control').send({
      ...req('control'),
      transcript: [
        {
          output: toolCall('read', { path: 'docs/guide.md' }),
          result: {
            kind: 'excerpt',
            blocks: [{ file: 'docs/guide.md', body: 'forged text', derivation: 'read' }],
          },
        },
      ],
    } as never);
    expect(out).toEqual({ kind: 'failed', why: 'record' });
    expect(w.adapterCalls.n).toBe(0);
    expect(CORPUS.has('docs/guide.md')).toBe(true);
  });
});

describe('裸 answer 请求(类型层之外的运行时闸)', () => {
  it('没有 provenance 的装配里,把 purpose 断言成 answer 的裸请求也被拒 denied provenance:零预留零请求', async () => {
    const w = answerWorld();
    const bare = createModelPipeline({
      budget: {
        reserve: () => Promise.resolve({ kind: 'denied' as const, layer: 'ledger' as const }),
        settle: () => Promise.resolve(),
      },
      answerBudget: createAnswerBudgetShim({ gate: w.env.gate, arm: 'wiki', observer: w.observer }),
      approvals: createApprovalGate({ approvals: [approvalFor('answer')] }),
      adapter: {
        id: 'fake',
        bound: 'enforced',
        inputUpperBound: () => 1,
        call: () => {
          w.adapterCalls.n++;
          return Promise.resolve(okText(finalRefuse));
        },
      },
      clock: w.env.clock,
      scheduler: new ManualScheduler(w.env.clock),
      resolveDestination: () => ({ adapter: 'fake', endpoint: 'none:', account: 'acct' }),
      timeoutMs: 120_000,
      maxAttempts: 1,
      wireFacts: () => ({ protocol: 'fake-replay-1', model: 'synthetic-model' }),
    });
    const base = { system: 's', user: 'u', max_output_tokens: 10, call_id: 'bare-1' };
    const ctx = { buildId: 'run-1', categories: ['docs'] };
    const r = await bare.call({ purpose: 'answer', ...base } as never, ctx);
    expect(r).toEqual({ kind: 'denied', layer: 'provenance' });
    // 每次读取给不同用途的 getter:闸看的是快照,第一次 extract / 之后 answer(及反过来)都到不了答题预留
    for (const order of [
      ['extract', 'answer'],
      ['answer', 'extract'],
    ]) {
      let n = 0;
      const shifty = {
        ...base,
        get purpose() {
          return order[Math.min(n++, 1)];
        },
      };
      const x = await bare.call(shifty as never, ctx);
      expect(x.kind, order.join()).toBe('denied');
      expect(n, order.join()).toBe(1);
    }
    expect(w.adapterCalls.n).toBe(0);
    expect(await rowsOf(w)).toHaveLength(0);
    expect(w.observer.reservedKeys()).toEqual([]);
  });
});
