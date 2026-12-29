import { describe, expect, it } from 'vitest';
import { createApprovalGate } from '../../src/approval/gate.js';
import { httpAdapterFactories } from '../../src/adapters/registry.js';
import { createVoucherIssuer } from '../../src/budget/voucher.js';
import { TransportError } from '../../src/ports/http.js';
import type { HttpTransport, WireRequest, WireResponse } from '../../src/ports/http.js';
import type { ModelRequest, ModelResult, Purpose } from '../../src/ports/model.js';
import { approvalFor } from '../helpers/model-env.js';
import { claudeVendor, gatewayVendor, responsesVendor } from './vendors.js';
import type { Vendor } from './wire-suite.js';

/**
 * CONTRACT §19.26-c6:配了答题模型的真 HTTP 适配器按闸放行 `answer`。全部离线(录制传输,`example.invalid` 端点,合成凭据)。
 * 放行只加一处取模型名;派发前检查、编码、发送、响应校验与错误归类与 extract / verify 是同一条代码路径——下面用「同一响应,两种用途结果相同」钉住。
 */
const NOW = new Date('2026-06-01T08:00:00Z');
const ENDPOINT = 'https://example.invalid/v1';
const ANSWER = 'm-answer';
const live = new AbortController().signal;
type Variant = {
  name: string;
  id: 'gateway' | 'claude-api';
  protocol?: 'responses';
  vendor: Vendor;
};
const VARIANTS: Variant[] = [
  { name: 'gateway chat', id: 'gateway', vendor: gatewayVendor },
  { name: 'gateway responses', id: 'gateway', protocol: 'responses', vendor: responsesVendor },
  { name: 'claude-api', id: 'claude-api', vendor: claudeVendor },
];
const respond = (status: number, body: unknown): WireResponse => ({
  status,
  headers: {},
  body: new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)),
});

function world(
  v: Variant,
  o: {
    reply?: () => WireResponse | Promise<WireResponse>;
    approved?: Purpose[];
    answerModel?: string;
  } = {},
) {
  const dest = { adapter: v.id, endpoint: ENDPOINT, account: 'acct' };
  const gate = createApprovalGate({
    approvals: (o.approved ?? ['extract', 'verify', 'answer']).map((p) => approvalFor(p, dest)),
  });
  const issuer = createVoucherIssuer(new Uint8Array(32), () => undefined);
  const posts: Array<{ endpoint: string; req: WireRequest; cred: string }> = [];
  let keyReads = 0;
  const transport: HttpTransport = {
    async post(endpoint, req, cred) {
      posts.push({ endpoint, req, cred: cred.value });
      return o.reply === undefined
        ? respond(200, v.vendor.ok('done', v.vendor.usage(3, 2)))
        : await o.reply();
    },
  };
  const adapter = httpAdapterFactories[v.id]({
    ...(v.protocol !== undefined ? { protocol: v.protocol } : {}),
    models: { extract: 'm-x', verify: 'm-v', curate: 'm-c' },
    answerModel: o.answerModel ?? ANSWER,
    temperature: 0,
    verifier: gate,
    vouchers: issuer,
    transport,
    secret: () => {
      keyReads++;
      return 'synthetic-credential';
    },
  });
  let n = 0;
  const req = (
    purpose: ModelRequest['purpose'],
    over: Partial<ModelRequest> & { inputUpper?: number; authFor?: Purpose } = {},
  ): ModelRequest => {
    const { inputUpper, authFor, ...rest } = over;
    const call_id = `c${n++}`;
    const auth = gate.authorize(dest, ['docs'], authFor ?? purpose, NOW);
    if ('kind' in auth) throw new Error('denied');
    const base = { system: 'SYS', user: 'USER' };
    const upper = inputUpper ?? adapter.inputUpperBound(base);
    return {
      purpose,
      ...base,
      max_output_tokens: 16,
      call_id,
      auth,
      voucher: issuer.issue('b', call_id, 1, upper + 16, upper, 16),
      ...rest,
    };
  };
  return { adapter, req, posts, keyReads: () => keyReads };
}

describe.each(VARIANTS)('配了答题模型的适配器:$name', (v) => {
  it('M-C6-ANSWER-MODEL-NAME:审批与凭证都过 -> 恰一次发送,请求体用答题模型名与批准的端点;extract / verify 仍用各自的模型名', async () => {
    const w = world(v);
    const got = await w.adapter.call(w.req('answer'), live);
    expect(got).toEqual({
      kind: 'ok',
      text: 'done',
      usage: { kind: 'exact', input_tokens: 3, output_tokens: 2 },
    });
    expect(w.posts).toHaveLength(1);
    // 连接目标 = 授权凭证里的规范化端点(缺省端口补全)
    expect(w.posts[0]?.endpoint).toBe('https://example.invalid:443/v1');
    expect(w.posts[0]?.req.path).toBe(v.vendor.path);
    expect(w.keyReads()).toBe(1);
    const sent = v.vendor.readReq(JSON.parse(w.posts[0]?.req.body as string));
    expect(sent).toMatchObject({ system: 'SYS', user: 'USER', model: ANSWER });
    await w.adapter.call(w.req('extract'), live);
    await w.adapter.call(w.req('verify'), live);
    const names = w.posts.map((p) => v.vendor.readReq(JSON.parse(p.req.body)).model);
    expect(names).toEqual([ANSWER, 'm-x', 'm-v']);
  });

  it('响应校验与错误归类同一条路径:同一应答下 answer 与 extract 的结果逐字段相同', async () => {
    const vd = v.vendor;
    const u = vd.usage(5, 1);
    const cases: Array<[string, () => WireResponse, ModelResult['kind']]> = [
      ['ok', () => respond(200, vd.ok('t', u)), 'ok'],
      ['拒答', () => respond(200, vd.refusal(u)), 'policy_refusal'],
      ['截断', () => respond(200, vd.truncated(u)), 'protocol_error'],
      ['异常停止', () => respond(200, vd.foreignStop()), 'protocol_error'],
      ['无文本', () => respond(200, vd.noText()), 'protocol_error'],
      ['坏 JSON', () => respond(200, '{'), 'protocol_error'],
      ['403', () => respond(403, {}), 'protocol_error'],
      ['重定向', () => respond(302, {}), 'protocol_error'],
      ['429', () => respond(429, {}), 'retryable'],
      ['503', () => respond(503, {}), 'retryable'],
      [
        '未写出的连接失败',
        () => {
          throw new TransportError('network', { notSent: true });
        },
        'retryable',
      ],
      [
        '已写出的连接失败',
        () => {
          throw new TransportError('network');
        },
        'retryable',
      ],
      [
        '响应过大',
        () => {
          throw new TransportError('body_too_large');
        },
        'protocol_error',
      ],
    ];
    for (const [name, reply, kind] of cases) {
      const w = world(v, { reply });
      const a = await w.adapter.call(w.req('answer'), live);
      const x = await w.adapter.call(w.req('extract'), live);
      expect(a.kind, name).toBe(kind);
      expect(a, name).toEqual(x);
      expect(w.posts, name).toHaveLength(2);
    }
  });

  it('没有授权 / 额度就零请求、零读密钥:缺凭证、伪造凭证、他用途授权、缺授权、凭证额度小于请求、重复使用', async () => {
    const refused = async (
      code: string,
      make: (w: ReturnType<typeof world>) => ModelRequest,
      name: string,
    ): Promise<void> => {
      const w = world(v);
      const r = make(w);
      expect(await w.adapter.call(r, live), name).toMatchObject({ kind: 'protocol_error', code });
      expect(w.posts, name).toHaveLength(0);
      expect(w.keyReads(), name).toBe(0);
    };
    await refused(
      'no_voucher',
      (w) => ({ ...w.req('answer'), voucher: undefined as never }),
      '缺凭证',
    );
    await refused(
      'no_voucher',
      (w) => ({ ...w.req('answer'), voucher: { id: 'x', consume: () => 'ok' } }),
      '伪造凭证',
    );
    await refused('no_authorization', (w) => w.req('answer', { authFor: 'verify' }), '他用途授权');
    await refused(
      'no_authorization',
      (w) => ({ ...w.req('answer'), auth: undefined as never }),
      '缺授权',
    );
    await refused(
      'voucher_mismatch',
      (w) => w.req('answer', { inputUpper: 10 }),
      '额度小于输入上界',
    );
    await refused(
      'voucher_mismatch',
      (w) => ({ ...w.req('answer'), max_output_tokens: 17 }),
      '额度小于输出上限',
    );
    const w = world(v);
    const once = w.req('answer');
    await w.adapter.call(once, live);
    expect(await w.adapter.call(once, live)).toMatchObject({ code: 'voucher_reused' });
    expect(w.posts).toHaveLength(1);
    expect(w.keyReads()).toBe(1);
  });

  it('答题名更长时,按三个角色名的上界预留的凭证不够用 -> voucher_mismatch,零请求(两侧不同源就发不出去)', async () => {
    const long = 'a'.repeat(200);
    const short = world(v, { answerModel: 'a' });
    const w = world(v, { answerModel: long });
    const shortBound = short.adapter.inputUpperBound({ system: 'SYS', user: 'USER' });
    const got = await w.adapter.call(w.req('answer', { inputUpper: shortBound }), live);
    expect(got).toMatchObject({ kind: 'protocol_error', code: 'voucher_mismatch' });
    expect(w.posts).toHaveLength(0);
    expect(w.keyReads()).toBe(0);
  });
});
