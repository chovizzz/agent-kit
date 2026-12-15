import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { gatewayCodec } from '../../src/adapters/wire-gateway.js';
import { gatewayResponsesCodec } from '../../src/adapters/wire-gateway-responses.js';
import type { ModelResult } from '../../src/ports/model.js';
import { rBody, rMessage, rText, rUsage, responsesVendor } from './vendors.js';
import { runWireSuite } from './wire-suite.js';

runWireSuite(responsesVendor);

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const dec = (b: unknown, status = 200): ModelResult =>
  gatewayResponsesCodec.decode({ status, headers: {}, body: enc(JSON.stringify(b)) });
const U11 = { kind: 'exact', input_tokens: 1, output_tokens: 1 } as const;
const withUsage = (o: unknown, status: unknown = 'completed', inc: unknown = null) =>
  rBody(o, status, rUsage(1, 1), inc);
const okMsg = (t = 'T') => rMessage([rText(t)]);
const blocks = (b: Record<string, unknown>): Array<Record<string, unknown>> =>
  (
    (b['output'] as Array<{ content: Array<Record<string, unknown>> }>)[0] as {
      content: Array<Record<string, unknown>>;
    }
  ).content;

describe('responses 专属:请求', () => {
  it('wire_version 是新值,且不等于旧聊天补全版本(只增)', () => {
    expect(gatewayResponsesCodec.wire_version).toBe('openai-responses@2026-12');
    expect(gatewayResponsesCodec.wire_version).not.toBe(gatewayCodec.wire_version);
  });
  it('只发已核实的键(M-RESP-MAXTOK 的另一半:不夹带 store / tools / messages 等)', () => {
    const w = gatewayResponsesCodec.encode(
      { system: 'S', user: 'U', max_output_tokens: 7 },
      { model: 'm', temperature: 0.5 },
    );
    expect(Object.keys(JSON.parse(w.body) as object).sort()).toEqual([
      'input',
      'instructions',
      'max_output_tokens',
      'model',
      'stream',
      'temperature',
    ]);
    const e = gatewayResponsesCodec.encode(
      { system: '', user: 'U', max_output_tokens: 7 },
      { model: 'm', temperature: 0 },
    );
    expect(Object.keys(JSON.parse(e.body) as object).sort()).toEqual([
      'input',
      'max_output_tokens',
      'model',
      'stream',
      'temperature',
    ]);
  });
  it('固定 Bearer 方案头', () => {
    expect(gatewayResponsesCodec.authHeader('abc')).toEqual({
      name: 'authorization',
      value: 'Bearer abc',
    });
  });
});

describe('responses 专属:状态(M-RESP-STATUS-CLOSED)', () => {
  it('failed -> response_failed;不读 error 文本', () => {
    const b = { ...withUsage([], 'failed'), error: { code: 'server_error', message: 'boom' } };
    expect(dec(b)).toEqual({ kind: 'protocol_error', code: 'response_failed', usage: U11 });
  });
  it('in_progress / cancelled / queued / 未知串 / 非串 / 缺失 -> unexpected_status(带回用量)', () => {
    for (const st of ['in_progress', 'cancelled', 'queued', 'weird', 7, null, {}]) {
      expect(dec(withUsage([okMsg()], st)), String(st)).toEqual({
        kind: 'protocol_error',
        code: 'unexpected_status',
        usage: U11,
      });
    }
    const noStatus = withUsage([okMsg()]);
    delete noStatus['status'];
    expect(dec(noStatus)).toMatchObject({ code: 'unexpected_status' });
  });
  it('incomplete:max_output_tokens -> truncated_output;content_filter -> policy_refusal;其它 / 缺失 -> unexpected_finish', () => {
    const inc = (d: unknown) => dec(withUsage([okMsg('p')], 'incomplete', d));
    expect(inc({ reason: 'max_output_tokens' })).toEqual({
      kind: 'protocol_error',
      code: 'truncated_output',
      usage: U11,
    });
    expect(inc({ reason: 'content_filter' })).toEqual({
      kind: 'policy_refusal',
      code: 'content_filter',
      usage: U11,
    });
    for (const d of [{ reason: 'other' }, {}, null, 'x', { reason: 3 }])
      expect(inc(d), JSON.stringify(d)).toMatchObject({
        kind: 'protocol_error',
        code: 'unexpected_finish',
      });
  });
  it('incomplete 先验结构再归类:带 output 时按 completed 同一封闭规则;未知项 / 未知块 / 错型 -> protocol_error,content_filter 也不计拒答', () => {
    const bad: Array<[string, unknown, string]> = [
      ['未知输出项', [{ type: 'function_call' }], 'unexpected_output_item'],
      ['项缺 type', [{}], 'bad_response'],
      ['output 非数组', 'x', 'bad_response'],
      ['未知块', [rMessage([{ type: 'image' }])], 'bad_response'],
      ['文本块错型', [rMessage([{ type: 'output_text', text: 5 }])], 'bad_response'],
      ['content 非数组', [rMessage('x')], 'bad_response'],
    ];
    for (const reason of ['content_filter', 'max_output_tokens', 'other'])
      for (const [name, out, code] of bad)
        expect(dec(withUsage(out, 'incomplete', { reason })), `${reason}/${name}`).toEqual({
          kind: 'protocol_error',
          code,
          usage: U11,
        });
  });
  it('incomplete:前面的消息合法、后面的消息含未知块 / 未知项 -> 仍是 protocol_error(不只验第一条)', () => {
    for (const reason of ['content_filter', 'max_output_tokens']) {
      expect(
        dec(withUsage([okMsg('a'), rMessage([{ type: 'image' }])], 'incomplete', { reason })),
        reason,
      ).toEqual({ kind: 'protocol_error', code: 'bad_response', usage: U11 });
      expect(
        dec(withUsage([okMsg('a'), { type: 'function_call' }], 'incomplete', { reason })),
        reason,
      ).toEqual({ kind: 'protocol_error', code: 'unexpected_output_item', usage: U11 });
    }
  });
  it('incomplete 的 output 可缺 / 为空 / 只有 reasoning 或部分消息:仍按 reason 归类', () => {
    const noOut = withUsage([], 'incomplete', { reason: 'content_filter' });
    delete noOut['output'];
    expect(dec(noOut)).toEqual({ kind: 'policy_refusal', code: 'content_filter', usage: U11 });
    expect(dec(withUsage([], 'incomplete', { reason: 'content_filter' }))).toMatchObject({
      kind: 'policy_refusal',
    });
    expect(
      dec(withUsage([{ type: 'reasoning' }], 'incomplete', { reason: 'max_output_tokens' })),
    ).toMatchObject({ code: 'truncated_output' });
    expect(
      dec(withUsage([rMessage([])], 'incomplete', { reason: 'max_output_tokens' })),
    ).toMatchObject({ code: 'truncated_output' });
  });
  it('object 不是 response(含聊天补全体)-> bad_response,用量照样带回', () => {
    const chat = { ...withUsage([okMsg()]), object: 'chat.completion' };
    expect(dec(chat)).toEqual({ kind: 'protocol_error', code: 'bad_response', usage: U11 });
    const none = withUsage([okMsg()]);
    delete none['object'];
    expect(dec(none)).toMatchObject({ code: 'bad_response' });
  });
  it('非 2xx 不读体:403(内容审核)-> http_403,usage unknown;429 / 5xx 仍是旧映射', () => {
    expect(dec(withUsage([okMsg()]), 403)).toEqual({
      kind: 'protocol_error',
      code: 'http_403',
      usage: { kind: 'unknown' },
    });
    expect(dec({}, 429)).toMatchObject({ kind: 'retryable', cause: 'rate_limit' });
    expect(dec({}, 503)).toMatchObject({ kind: 'retryable', cause: 'server_error' });
  });
});

describe('responses 专属:输出项与内容块(M-RESP-ITEM-CLOSED / M-RESP-BLOCK-CLOSED)', () => {
  it('reasoning 项被忽略(不取文本),message 照常解出', () => {
    const r = { id: 'rs', type: 'reasoning', summary: [{ type: 'summary_text', text: 'SECRET' }] };
    expect(dec(withUsage([r, okMsg('hi')]))).toEqual({ kind: 'ok', text: 'hi', usage: U11 });
  });
  it('其它项类型(函数调用 / 搜索 / 未知)-> unexpected_output_item,哪怕 message 合法', () => {
    for (const t of ['function_call', 'web_search_call', 'mcp_call', 'zzz'])
      expect(dec(withUsage([{ type: t }, okMsg()])), t).toEqual({
        kind: 'protocol_error',
        code: 'unexpected_output_item',
        usage: U11,
      });
  });
  it('项无字符串 type / 项不是对象 / output 不是数组 -> bad_response', () => {
    for (const o of [[{}], [{ type: 3 }], [null], ['x'], 'x', {}, null])
      expect(dec(withUsage(o)), JSON.stringify(o)).toMatchObject({ code: 'bad_response' });
  });
  it('message 项恰好一个:零个(只有 reasoning)/ 两个 -> bad_response', () => {
    expect(dec(withUsage([{ type: 'reasoning' }]))).toMatchObject({ code: 'bad_response' });
    expect(dec(withUsage([okMsg('a'), okMsg('b')]))).toMatchObject({ code: 'bad_response' });
  });
  it('content 不是数组 / 空数组 / 无 output_text 块 -> bad_response', () => {
    for (const c of ['x', null, {}, []])
      expect(dec(withUsage([rMessage(c)])), JSON.stringify(c)).toMatchObject({
        code: 'bad_response',
      });
  });
  it('多个 output_text 块按序拼接', () => {
    expect(dec(withUsage([rMessage([rText('a'), rText('b')])]))).toMatchObject({
      kind: 'ok',
      text: 'ab',
    });
  });
  it('未知块类型 -> bad_response,且不因先遇到合法拒绝而被跳过(两种顺序)', () => {
    const ref = { type: 'refusal', refusal: 'no' };
    const unk = { type: 'audio', data: 'x' };
    for (const c of [[unk], [ref, unk], [unk, ref], [rText('a'), unk]])
      expect(dec(withUsage([rMessage(c)])), JSON.stringify(c)).toEqual({
        kind: 'protocol_error',
        code: 'bad_response',
        usage: U11,
      });
  });
  it('M-RESP-REFUSAL-STRUCT:refusal 块非空串 -> policy_refusal;空串 / 错类型 -> bad_response(不得变 ok)', () => {
    expect(dec(withUsage([rMessage([{ type: 'refusal', refusal: 'no' }])]))).toEqual({
      kind: 'policy_refusal',
      code: 'model_refusal',
      usage: U11,
    });
    expect(dec(withUsage([rMessage([rText('a'), { type: 'refusal', refusal: 'no' }])]))).toEqual({
      kind: 'policy_refusal',
      code: 'model_refusal',
      usage: U11,
    });
    for (const rf of ['', 3, null, {}])
      expect(dec(withUsage([rMessage([rText('keep'), { type: 'refusal', refusal: rf }])]))).toEqual(
        {
          kind: 'protocol_error',
          code: 'bad_response',
          usage: U11,
        },
      );
  });
  it('旁路键(未识别的字段名)不影响结果', () => {
    const b = {
      ...withUsage([{ ...okMsg('x'), extra_field: 1 }]),
      brand_new_top_level: { a: 1 },
      metadata: { k: 'v' },
    };
    expect(dec(b)).toEqual({ kind: 'ok', text: 'x', usage: U11 });
  });
  it('M-RESP-USAGE-STRICT:用量非法时文本照常交付且 usage unknown;usage 键用的是 input_tokens / output_tokens(不认聊天补全的键)', () => {
    const b = rBody([okMsg('t')], 'completed', { prompt_tokens: 1, completion_tokens: 1 });
    expect(dec(b)).toEqual({ kind: 'ok', text: 't', usage: { kind: 'unknown' } });
  });
});

/** 近似合法的响应体生成器:判别值取已知值 / 随机串 / 错类型,其余结构随机缺省。 */
const discr = (known: string[]) =>
  fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(...known) },
    { weight: 2, arbitrary: fc.string() },
    { weight: 1, arbitrary: fc.oneof(fc.integer(), fc.constant(null), fc.boolean()) },
  );
const arbBlock = fc.record(
  {
    type: discr(['output_text', 'refusal']),
    text: fc.oneof(fc.string(), fc.integer(), fc.constant(null)),
    refusal: fc.oneof(fc.string(), fc.integer(), fc.constant(null)),
  },
  { requiredKeys: ['type'] },
);
const arbItem = fc.record(
  {
    type: discr(['message', 'reasoning']),
    content: fc.oneof(fc.array(arbBlock, { maxLength: 3 }), fc.string(), fc.constant(null)),
  },
  { requiredKeys: ['type'] },
);
const arbBody = fc.record(
  {
    object: discr(['response']),
    status: discr(['completed', 'incomplete', 'failed']),
    incomplete_details: fc.oneof(
      fc.constant(null),
      fc.record({ reason: discr(['max_output_tokens', 'content_filter']) }),
    ),
    output: fc.oneof(fc.array(arbItem, { maxLength: 4 }), fc.string(), fc.constant(null)),
    usage: fc.oneof(fc.constant(undefined), fc.constant(rUsage(2, 3)), fc.anything()),
  },
  { requiredKeys: [] },
);

describe('responses 属性测试', () => {
  it('M-ADAPTER-NOTHROW:近似合法体与任意字节解码不抛,只返回联合', () => {
    fc.assert(
      fc.property(
        // 大部分样本固定 200,才会真正进入体解码;其余任意状态码只占小头
        fc.oneof(
          { arbitrary: fc.constant(200), weight: 8 },
          { arbitrary: fc.integer({ min: -5, max: 700 }), weight: 2 },
        ),
        fc.oneof(
          { arbitrary: arbBody.map((b) => enc(JSON.stringify(b))), weight: 6 },
          { arbitrary: fc.uint8Array({ maxLength: 120 }), weight: 1 },
          { arbitrary: fc.json().map((s) => enc(s)), weight: 1 },
        ),
        (status, body) => {
          const r = gatewayResponsesCodec.decode({ status, headers: {}, body });
          expect(['ok', 'policy_refusal', 'retryable', 'protocol_error']).toContain(r.kind);
          if (r.kind === 'ok') expect(typeof r.text).toBe('string');
        },
      ),
      { numRuns: 400 },
    );
  });
  it('封闭判别值:ok 只可能来自 object=response、status=completed、全部项 ∈ {message, reasoning}、全部块 = output_text', () => {
    fc.assert(
      fc.property(arbBody, (b) => {
        const r = dec(b);
        if (r.kind !== 'ok') return;
        const o = b as Record<string, unknown>;
        expect(o['object']).toBe('response');
        expect(o['status']).toBe('completed');
        const items = o['output'] as Array<Record<string, unknown>>;
        expect(Array.isArray(items)).toBe(true);
        expect(items.every((i) => i['type'] === 'message' || i['type'] === 'reasoning')).toBe(true);
        const msgs = items.filter((i) => i['type'] === 'message');
        expect(msgs).toHaveLength(1);
        const blocks = (msgs[0] as { content: Array<Record<string, unknown>> }).content;
        expect(blocks.every((x) => x['type'] === 'output_text')).toBe(true);
        expect(r.text).toBe(blocks.map((x) => x['text'] as string).join(''));
      }),
      { numRuns: 600 },
    );
  });
  it('从合法体出发逐项变异:畸形文本块 / 空或错型 refusal / 未知项 -> 明确的 protocol_error 或 policy_refusal,绝不是 ok', () => {
    const muts: Array<(b: Record<string, unknown>) => void> = [
      (b) => void (blocks(b)[0]!['text'] = 5),
      (b) => void (blocks(b)[0]!['text'] = null),
      (b) => void blocks(b).push({ type: 'refusal', refusal: '' }),
      (b) => void blocks(b).push({ type: 'refusal', refusal: 3 }),
      (b) => void blocks(b).push({ type: 'refusal', refusal: 'no' }),
      (b) => void blocks(b).push({ type: 'image' }),
      (b) => void (b['output'] as unknown[]).push({ type: 'function_call' }),
      (b) => void (b['output'] as unknown[]).push(okMsg('again')),
    ];
    fc.assert(
      fc.property(fc.integer({ min: 0, max: muts.length - 1 }), fc.string(), (k, t) => {
        const b = withUsage([okMsg(t)]);
        muts[k]!(b);
        const r = dec(b);
        expect(r.kind === 'ok', `mutation ${k}`).toBe(false);
        expect(['protocol_error', 'policy_refusal']).toContain(r.kind);
      }),
      { numRuns: 200 },
    );
  });
  it('任一判别值换成封闭集外的串 -> 不是 ok(明确的 protocol_error)', () => {
    const base = (): Record<string, unknown> => withUsage([okMsg('x')]);
    const muts: Array<[string, (b: Record<string, unknown>, v: string) => void]> = [
      ['object', (b, v) => void (b['object'] = v)],
      ['status', (b, v) => void (b['status'] = v)],
      [
        'item.type',
        (b, v) => void ((b['output'] as Array<Record<string, unknown>>)[0]!['type'] = v),
      ],
      [
        'block.type',
        (b, v) =>
          void ((b['output'] as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content[0]![
            'type'
          ] = v),
      ],
    ];
    fc.assert(
      fc.property(
        fc.string().filter((s) => !['response', 'completed', 'message', 'output_text'].includes(s)),
        (v) => {
          for (const [name, m] of muts) {
            const b = base();
            m(b, v);
            const r = dec(b);
            expect(r.kind, name).toBe('protocol_error');
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
