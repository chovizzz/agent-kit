import { describe, expect, it } from 'vitest';
import { authorizeSend, createApprovalGate } from '../../src/approval/gate.js';
import { checkDispatch } from '../../src/adapters/dispatch.js';
import type { DispatchDeps } from '../../src/adapters/dispatch.js';
import { FakeModelAdapter, parseFakeScript } from '../../src/adapters/fake.js';
import { createTransportAdapter, interpretStatus } from '../../src/adapters/transport.js';
import type { Transport } from '../../src/adapters/transport.js';
import { createVoucherIssuer, consumeOnce } from '../../src/budget/voucher.js';
import type { DispatchVoucher, ModelRequest, SendAuthorization } from '../../src/ports/model.js';
import { KwError } from '../../src/ports/errors.js';
import {
  FAKE_DEST,
  allApprovals,
  approvalFor,
  makeModelEnv,
  scriptOf,
} from '../helpers/model-env.js';
import { tick } from '../helpers/budget-env.js';

const NOW = new Date('2026-06-01T08:00:00Z');
const gate = createApprovalGate({ approvals: allApprovals() });
const auth = (purpose: 'extract' | 'verify' | 'curate' = 'extract'): SendAuthorization => {
  const a = gate.authorize(FAKE_DEST, ['docs'], purpose, NOW);
  if ('kind' in a) throw new Error('denied');
  return a;
};
// 经真 issuer 签发(KW1h #1:适配器只认 Gate 签发的 voucher 对象);额度放宽,绑定语义见 dispatch-bind.test.ts
const issuer0 = createVoucherIssuer(new Uint8Array(32), () => undefined);
let attemptNo = 0;
const voucher = (callId = 'c'): DispatchVoucher =>
  issuer0.issue('b', callId, attemptNo++, 2000, 1000, 1000);
const deps = (over: Partial<DispatchDeps> = {}): DispatchDeps => ({
  adapterId: 'fake',
  verifier: gate,
  vouchers: issuer0,
  inputUpperBound: () => 41,
  ...over,
});
const R = (x: Partial<ModelRequest>): Partial<ModelRequest> => ({
  purpose: 'extract',
  call_id: 'c',
  system: 's',
  user: 'u'.repeat(40),
  max_output_tokens: 10,
  ...x,
});
const req = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  purpose: 'extract',
  system: 's',
  user: 'u'.repeat(40),
  max_output_tokens: 10,
  call_id: 'c',
  // 授权与 voucher 都随本次请求的 purpose / call_id 签出(绑定语义:KW1h #1/#2)
  auth: auth(over.purpose ?? 'extract'),
  voucher: voucher(over.call_id ?? 'c'),
  ...over,
});
const sig = (): AbortSignal => new AbortController().signal;

describe('ApprovalGate.authorize / verify(§6.3)', () => {
  it('通过才签出凭证:endpoint 规范化,mac 可验;篡改任一字段 mac 失效', () => {
    const a = gate.authorize(
      { adapter: 'fake', endpoint: 'NONE:', account: 'acct' },
      ['docs'],
      'extract',
      NOW,
    );
    if ('kind' in a) throw new Error('denied');
    expect(a.destination.endpoint).toBe('none:');
    expect(gate.verify(a)).toBe(true);
    expect(gate.verify({ ...a, purpose: 'verify' })).toBe(false);
    expect(gate.verify({ ...a, categories: ['docs', 'x'] })).toBe(false);
    expect(gate.verify({ ...a, destination: { ...a.destination, account: 'other' } })).toBe(false);
    expect(gate.verify({ ...a, nonce: 'other' })).toBe(false);
    expect(gate.verify({ ...a, mac: 'zz' })).toBe(false);
    // 另一个进程的 gate_key 签不出本进程认的凭证
    const other = createApprovalGate({ approvals: allApprovals() });
    expect(other.verify(a)).toBe(false);
  });
  it('拒绝:无审批 -> E_APPROVAL_MISSING;目的地不符 / 过期 / 缺用途 -> E_APPROVAL_DESTINATION', () => {
    const none = createApprovalGate({ approvals: [] });
    expect(none.authorize(FAKE_DEST, ['docs'], 'extract', NOW)).toEqual({
      kind: 'denied',
      layer: 'approval',
      code: 'E_APPROVAL_MISSING',
    });
    expect(
      gate.authorize({ ...FAKE_DEST, account: 'other' }, ['docs'], 'extract', NOW),
    ).toMatchObject({
      kind: 'denied',
      code: 'E_APPROVAL_DESTINATION',
    });
    expect(
      gate.authorize(FAKE_DEST, ['docs'], 'extract', new Date('2027-02-01T00:00:00Z')),
    ).toMatchObject({
      code: 'E_APPROVAL_DESTINATION',
    });
    const onlyExtract = createApprovalGate({ approvals: [approvalFor('extract')] });
    expect(onlyExtract.authorize(FAKE_DEST, ['docs'], 'curate', NOW)).toMatchObject({
      code: 'E_APPROVAL_DESTINATION',
    });
  });
});

describe('发送前核对按调用点的实参判定(M-APPROVAL-SEND)', () => {
  it('authorizeSend:类别超出审批 -> denied;审批已过期 -> denied;通过时凭证带请求的类别(拷贝)', () => {
    expect(authorizeSend(gate, FAKE_DEST, ['docs', 'secrets'], 'extract', NOW)).toMatchObject({
      kind: 'denied',
      code: 'E_APPROVAL_DESTINATION',
    });
    const g = createApprovalGate({
      approvals: [approvalFor('extract', { expires_at: '2026-05-31T00:00:00Z' })],
    });
    expect(authorizeSend(g, FAKE_DEST, ['docs'], 'extract', NOW)).toMatchObject({
      kind: 'denied',
      code: 'E_APPROVAL_DESTINATION',
    });
    const cats = ['docs'];
    const a = authorizeSend(gate, FAKE_DEST, cats, 'extract', NOW);
    if ('kind' in a) throw new Error('denied');
    expect(a.categories).toEqual(['docs']);
    expect(a.categories).not.toBe(cats);
  });
  it('authorize 签出的凭证类别 == 请求类别(不得被清空),且 mac 覆盖类别', () => {
    const a = gate.authorize(FAKE_DEST, ['docs'], 'extract', NOW);
    if ('kind' in a) throw new Error('denied');
    expect(a.categories).toEqual(['docs']);
    expect(gate.verify({ ...a, categories: [] })).toBe(false);
  });
  it('verify:mac 必须是 64 位小写十六进制(同一 mac 的大写形式不被接受)', () => {
    const a = gate.authorize(FAKE_DEST, ['docs'], 'extract', NOW);
    if ('kind' in a) throw new Error('denied');
    expect(gate.verify(a)).toBe(true);
    expect(gate.verify({ ...a, mac: a.mac.toUpperCase() })).toBe(false);
    expect(gate.verify({ ...a, mac: a.mac.slice(0, 62) })).toBe(false);
  });
});

describe('voucher(§7.3)', () => {
  it('consumeOnce:第一次 ok,之后 reused 并通知', () => {
    const st = { used: false };
    let n = 0;
    expect(consumeOnce(st, () => n++)).toBe('ok');
    expect(consumeOnce(st, () => n++)).toBe('reused');
    expect(consumeOnce(st, () => n++)).toBe('reused');
    expect(n).toBe(2);
  });
  it('issuer:同键签发返回同一对象(消费状态共享);不同 attempt / tokens 是不同凭证', () => {
    const iss = createVoucherIssuer(new Uint8Array(32), () => undefined);
    const a = iss.issue('b', 'c', 1, 100, 60, 40);
    expect(iss.issue('b', 'c', 1, 100, 60, 40)).toBe(a);
    expect(iss.issue('b', 'c', 2, 100, 60, 40).id).not.toBe(a.id);
    expect(iss.issue('b', 'c', 1, 101, 61, 40).id).not.toBe(a.id);
    expect(a.id).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('checkDispatch(M-BUDGET-NOVOUCHER 的函数级见证)', () => {
  it('无 voucher / 重复消费 / 无授权 / mac 不符 -> 拒绝且上报;全部有效 -> null', () => {
    const seen: string[] = [];
    const report = (k: string): void => void seen.push(k);
    expect(checkDispatch(R({ auth: auth() }), deps({ onBypass: report }))).toMatchObject({
      code: 'no_voucher',
    });
    const v = voucher();
    const a = auth();
    expect(checkDispatch(R({ voucher: v, auth: a }), deps({ onBypass: report }))).toBeNull();
    expect(checkDispatch(R({ voucher: v, auth: a }), deps({ onBypass: report }))).toMatchObject({
      code: 'voucher_reused',
    });
    expect(checkDispatch(R({ voucher: voucher() }), deps({ onBypass: report }))).toMatchObject({
      code: 'no_authorization',
    });
    expect(
      checkDispatch(
        R({ voucher: voucher(), auth: { ...a, nonce: 'x' } }),
        deps({ onBypass: report }),
      ),
    ).toMatchObject({
      code: 'no_authorization',
    });
    expect(seen).toEqual(['no_voucher', 'voucher_reused', 'no_authorization', 'no_authorization']);
  });
  it('verifier 必传:类型层不接受缺省;授权 mac 不符 -> no_authorization', () => {
    const seen: string[] = [];
    const report = (k: string): void => void seen.push(k);
    // @ts-expect-error verifier 是必传端口,不能缺省(缺省即「无从验证而放行」的 fail-open)
    expect(() => checkDispatch(R({ voucher: voucher(), auth: auth() }), undefined)).toThrow();
    // @ts-expect-error 构造 FakeModelAdapter 同样必须给 verifier
    void new FakeModelAdapter({ script: scriptOf({ ok: { text: '{}' } }) });
    expect(
      checkDispatch(
        R({ voucher: voucher(), auth: { ...auth(), mac: '0'.repeat(64) } }),
        deps({ onBypass: report }),
      ),
    ).toMatchObject({ code: 'no_authorization' });
    expect(
      checkDispatch(
        R({ voucher: voucher(), auth: null as unknown as SendAuthorization }),
        deps({ onBypass: report }),
      ),
    ).toMatchObject({ code: 'no_authorization' });
    expect(seen).toEqual(['no_authorization', 'no_authorization']);
  });
  // M-DISPATCH-VERIFIER-REQUIRED:真 gate 对缺失授权本就返回 false,与「先判缺失」结果相同,
  // 故用「什么都认」的验证端:只有 checkDispatch 自己先拒缺失授权,才会得到精确的 no_authorization。
  it.each([
    ['undefined', undefined],
    ['null', null],
  ])('验证端在场且放行一切时,auth=%s 仍被拒为 no_authorization(不调用 verify)', (_n, bad) => {
    const seen: string[] = [];
    let verifyCalls = 0;
    const permissive = {
      verify: (): boolean => {
        verifyCalls++;
        return true;
      },
    } as unknown as typeof gate;
    const r = checkDispatch(
      R({ voucher: voucher(), auth: bad as unknown as SendAuthorization }),
      deps({ verifier: permissive, onBypass: (k) => void seen.push(k) }),
    );
    expect(r).toEqual({
      kind: 'protocol_error',
      code: 'no_authorization',
      usage: { kind: 'unknown' },
    });
    expect(seen).toEqual(['no_authorization']);
    expect(verifyCalls).toBe(0);
  });
  it('对照:同一放行一切的验证端 + 有授权对象 -> 放行(null),verify 恰被调用一次', () => {
    let verifyCalls = 0;
    const permissive = {
      verify: (): boolean => {
        verifyCalls++;
        return true;
      },
    } as unknown as typeof gate;
    expect(
      checkDispatch(R({ voucher: voucher(), auth: auth() }), deps({ verifier: permissive })),
    ).toBeNull();
    expect(verifyCalls).toBe(1);
  });
});

describe('FakeModelAdapter(§6.5)', () => {
  const mk = (script: ReturnType<typeof scriptOf>, extra = {}) =>
    new FakeModelAdapter({ script, verifier: gate, vouchers: issuer0, ...extra });

  it('steps 按调用顺序逐步消耗,用尽后重复最后一步;同 call_id 重复调用也步进', async () => {
    const f = mk(scriptOf({ ok: { text: 'one' } }, { policy_refusal: { code: 'p' } }));
    const kinds: string[] = [];
    for (let i = 0; i < 3; i++) kinds.push((await f.call(req({ call_id: 'same' }), sig())).kind);
    expect(kinds).toEqual(['ok', 'policy_refusal', 'policy_refusal']);
  });
  it('match 先匹配先得;无匹配 -> protocol_error no_script_match(fail-closed)', async () => {
    const f = mk({
      responses: [
        { match: { purpose: 'verify' }, steps: [{ ok: { text: 'v' } }] },
        { match: { user_contains: 'needle' }, steps: [{ ok: { text: 'n' } }] },
      ],
    });
    expect(await f.call(req({ purpose: 'verify' }), sig())).toMatchObject({
      kind: 'ok',
      text: 'v',
    });
    expect(await f.call(req({ user: 'a needle b' }), sig())).toMatchObject({
      kind: 'ok',
      text: 'n',
    });
    expect(await f.call(req({ user: 'nothing' }), sig())).toMatchObject({
      kind: 'protocol_error',
      code: 'no_script_match',
    });
  });
  it('usage 缺省为精确 ceil(bytes/4);inputUpperBound = UTF-8 字节数', async () => {
    const f = mk(scriptOf({ ok: { text: 'abcdefghi' } })); // 9 字节 -> 3
    const r = await f.call(req({ system: 'ss', user: '你' }), sig()); // 2 + 3 = 5 字节 -> 2
    expect(r).toMatchObject({ usage: { kind: 'exact', input_tokens: 2, output_tokens: 3 } });
    expect(f.inputUpperBound({ system: 'ss', user: '你' })).toBe(5);
  });
  it('五种结果形状都能由脚本给出', async () => {
    const f = mk(
      scriptOf(
        { ok: { text: 't' } },
        { policy_refusal: { code: 'p' } },
        { retryable: { cause: 'rate_limit', retry_after_ms: 5 } },
        { protocol_error: { code: 'bad' } },
        { usage_unknown: { text: 'x' } },
      ),
    );
    const kinds: string[] = [];
    for (let i = 0; i < 5; i++) kinds.push((await f.call(req(), sig())).kind);
    expect(kinds).toEqual(['ok', 'policy_refusal', 'retryable', 'protocol_error', 'usage_unknown']);
  });
  it('hang 只在 AbortSignal 触发时以 retryable timeout(usage unknown)返回', async () => {
    const f = mk(scriptOf({ hang: true }));
    const ac = new AbortController();
    let done = false;
    const p = f.call(req(), ac.signal).then((r) => {
      done = true;
      return r;
    });
    await tick();
    expect(done).toBe(false);
    ac.abort();
    expect(await p).toEqual({ kind: 'retryable', cause: 'timeout', usage: { kind: 'unknown' } });
  });
  it('delay_ms 走可注入的虚拟时钟(测试不真等)', async () => {
    const waits: number[] = [];
    const f = mk(scriptOf({ delay_ms: 5000, ok: { text: 'late' } }), {
      sleep: async (ms: number) => void waits.push(ms),
    });
    expect(await f.call(req(), sig())).toMatchObject({ kind: 'ok', text: 'late' });
    expect(waits).toEqual([5000]);
  });
  it('没有 voucher / 授权:不发送(calls 不增加)', async () => {
    const f = mk(scriptOf({ ok: { text: 't' } }));
    expect(await f.call({ ...req(), voucher: undefined } as never, sig())).toMatchObject({
      code: 'no_voucher',
    });
    expect(await f.call({ ...req(), auth: undefined } as never, sig())).toMatchObject({
      code: 'no_authorization',
    });
    expect(f.calls).toBe(0);
  });
  it('purpose=verify 且脚本无匹配:由注入的判定器应答(声明式 judge_script 的落点)', async () => {
    const e = makeModelEnv({
      script: { responses: [] },
      judge: { judge: async () => ({ kind: 'ok', verdicts: { entity: 'supported' } }) },
    });
    const r = await e.call('{"chunk_text":"","quote":"","fields":{}}', { purpose: 'verify' });
    expect(r).toMatchObject({ kind: 'ok', text: '{"verdicts":{"entity":"supported"}}' });
  });
});

describe('parseFakeScript:脚本是文件输入,严格校验', () => {
  it.each([
    ['非对象', 5],
    ['未知顶层键', { responses: [], extra: 1 }],
    ['steps 为空', { responses: [{ match: {}, steps: [] }] }],
    ['未知 step 键', { responses: [{ match: {}, steps: [{ nope: 1 }] }] }],
    ['match 未知键', { responses: [{ match: { x: 1 }, steps: [{ hang: true }] }] }],
    ['purpose 非法', { responses: [{ match: { purpose: 'storage' }, steps: [{ hang: true }] }] }],
  ])('%s -> E_CONFIG', (_n, v) => {
    expect(() => parseFakeScript(v)).toThrow(KwError);
  });
  it('合法脚本通过', () => {
    expect(
      parseFakeScript({
        responses: [{ match: { purpose: 'extract' }, steps: [{ ok: { text: 'x' } }] }],
      }).responses,
    ).toHaveLength(1);
  });
});

describe('T7.11b 发送前核对与禁重定向', () => {
  it('(a) 构建前通过后目的地被改为 B:denied(approval),适配器未调用,零外发', async () => {
    const e = makeModelEnv({ script: scriptOf({ ok: { text: 't' } }) });
    expect((await e.call('hi')).kind).toBe('ok');
    const calls = e.adapter.calls;
    e.dest.current = { ...FAKE_DEST, endpoint: 'https://b.example:443' };
    expect(await e.call('hi')).toEqual({ kind: 'denied', layer: 'approval' });
    expect(e.adapter.calls).toBe(calls);
  });
  it('(a) 每次重试都再核一次:首发后目的地被改,重试 denied(approval),不再发送', async () => {
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'rate_limit', retry_after_ms: 1000 } }),
      maxAttempts: 3,
    });
    const p = e.call('hi');
    await tick(); // 首发完成,管线在 retry_after 休眠
    e.dest.current = { ...FAKE_DEST, account: 'someone-else' };
    await e.sched.advance(1000);
    expect(await p).toEqual({ kind: 'denied', layer: 'approval' });
    expect(e.adapter.calls).toBe(1);
  });
  it('(b) 已批准的 A 返回 3xx 指向 B:A 收到请求,B 零请求零字节,适配器返回 redirect_blocked', async () => {
    const seen: Record<string, number> = {};
    const transport: Transport = {
      async post(origin) {
        seen[origin] = (seen[origin] ?? 0) + 1;
        return origin === 'https://a.example:443'
          ? { status: 302, body: JSON.stringify({ location: 'https://b.example:443' }) }
          : { status: 200, body: '{"text":"leaked"}' };
      },
    };
    const approvals = createApprovalGate({
      approvals: [
        approvalFor('extract', {
          adapter: 'gw',
          endpoint: 'https://a.example:443',
          account: 'acct',
        }),
      ],
    });
    const adapter = createTransportAdapter({
      id: 'gw',
      bound: 'enforced',
      transport,
      verifier: approvals,
      vouchers: issuer0,
    });
    const a = approvals.authorize(
      { adapter: 'gw', endpoint: 'https://a.example', account: 'acct' },
      ['docs'],
      'extract',
      NOW,
    );
    if ('kind' in a) throw new Error('denied');
    const r = await adapter.call(req({ auth: a }), sig());
    expect(r).toMatchObject({ kind: 'protocol_error', code: 'redirect_blocked' });
    expect(seen).toEqual({ 'https://a.example:443': 1 });
  });
  it('interpretStatus(M-REDIRECT-BLOCK 的函数级见证):3xx 全部不跟随', () => {
    for (const s of [300, 301, 302, 303, 307, 308, 399])
      expect(interpretStatus(s, '')).toMatchObject({
        kind: 'protocol_error',
        code: 'redirect_blocked',
      });
    // 边界另一侧:299 走成功路径(此处 body 非 JSON -> bad_response),400 是普通 http_400
    expect(interpretStatus(299, 'x')).toMatchObject({ code: 'bad_response' });
    expect(interpretStatus(400, '')).toMatchObject({ code: 'http_400' });
    expect(interpretStatus(200, '{"text":"x","usage":{"input":1,"output":2}}')).toEqual({
      kind: 'ok',
      text: 'x',
      usage: { kind: 'exact', input_tokens: 1, output_tokens: 2 },
    });
    expect(interpretStatus(429, '')).toMatchObject({ kind: 'retryable', cause: 'rate_limit' });
    expect(interpretStatus(503, '')).toMatchObject({ kind: 'retryable', cause: 'server_error' });
    expect(interpretStatus(404, '')).toMatchObject({ kind: 'protocol_error', code: 'http_404' });
    expect(interpretStatus(200, 'not json')).toMatchObject({ code: 'bad_response' });
  });
  it('interpretStatus 信任边界:usage 为负数 / 小数 / 超安全整数 / 非数字 -> unknown(保守全额记账),不得当作 exact', () => {
    for (const u of [
      '{"input":-100,"output":0}',
      '{"input":1,"output":-1}',
      '{"input":1.5,"output":2}',
      '{"input":9007199254740993,"output":2}',
      '{"input":"1","output":2}',
    ])
      expect(interpretStatus(200, `{"text":"x","usage":${u}}`)).toEqual({
        kind: 'ok',
        text: 'x',
        usage: { kind: 'unknown' },
      });
    expect(interpretStatus(200, '{"text":"x","usage":{"input":0,"output":0}}')).toMatchObject({
      usage: { kind: 'exact', input_tokens: 0, output_tokens: 0 },
    });
  });
  it('传输适配器同样要求 voucher 与有效授权(无则不发送)', async () => {
    let posts = 0;
    const adapter = createTransportAdapter({
      id: 'fake', // 默认授权签给 fake 适配器的目的地;适配器 id 必须与授权的 destination.adapter 一致
      bound: 'enforced',
      transport: { post: async () => (posts++, { status: 200, body: '{"text":"x"}' }) },
      verifier: gate,
      vouchers: issuer0,
    });
    expect(await adapter.call({ ...req(), voucher: undefined } as never, sig())).toMatchObject({
      code: 'no_voucher',
    });
    expect(await adapter.call(req({ auth: { ...auth(), nonce: 'forged' } }), sig())).toMatchObject({
      code: 'no_authorization',
    });
    expect(posts).toBe(0);
    expect(await adapter.call(req(), sig())).toMatchObject({ kind: 'ok' });
    expect(posts).toBe(1);
  });
});
