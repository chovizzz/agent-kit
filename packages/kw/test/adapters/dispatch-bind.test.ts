import { describe, expect, it } from 'vitest';
import { createApprovalGate } from '../../src/approval/gate.js';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import { checkDispatch } from '../../src/adapters/dispatch.js';
import { createTransportAdapter } from '../../src/adapters/transport.js';
import type {
  DispatchVoucher,
  ModelRequest,
  SendAuthorization,
  VoucherClaimRequest,
} from '../../src/ports/model.js';
import { FAKE_DEST, approvalFor, scriptOf } from '../helpers/model-env.js';
import { makeBudgetEnv } from '../helpers/budget-env.js';

/** KW1h #1/#2:派发闸只认 Gate 签发的 voucher(按对象身份)并核请求 / 授权绑定;任何不符都零发送。 */
const NOW = new Date('2026-06-01T08:00:00Z');
const SYSTEM = 's';
const USER = 'u'.repeat(40);
const IN_UPPER = 41; // bytes(system)+bytes(user)
const OUT_CAP = 10;

const approvals = createApprovalGate({
  approvals: [
    approvalFor('extract'),
    approvalFor('verify'),
    approvalFor('extract', { id: 'ap-other', adapter: 'other' }),
  ],
});
const authFor = (
  purpose: 'extract' | 'verify' = 'extract',
  adapter = 'fake',
): SendAuthorization => {
  const a = approvals.authorize({ ...FAKE_DEST, adapter }, ['docs'], purpose, NOW);
  if ('kind' in a) throw new Error('denied');
  return a;
};
const sig = (): AbortSignal => new AbortController().signal;

function world() {
  const env = makeBudgetEnv();
  const seen: string[] = [];
  const vouchers = {
    claim: (v: DispatchVoucher, x: { call_id: string; input_upper: number; output_cap: number }) =>
      (
        env.gate as unknown as {
          claimVoucher: (v: DispatchVoucher, x: unknown) => 'ok' | 'reused' | 'forged' | 'mismatch';
        }
      ).claimVoucher(v, x),
  };
  const adapter = new FakeModelAdapter({
    script: scriptOf({ ok: { text: 't' } }),
    verifier: approvals,
    vouchers,
    onBypass: (k) => void seen.push(k),
  });
  const issue = async (
    callId = 'c',
    inUpper = IN_UPPER,
    outCap = OUT_CAP,
  ): Promise<DispatchVoucher> => {
    const r = await env.gate.reserve({
      build_id: 'b-1',
      call_id: callId,
      attempt: 1,
      purpose: 'extract',
      input_upper: inUpper,
      output_cap: outCap,
    });
    if (r.kind !== 'reserved') throw new Error('denied');
    return r.voucher;
  };
  const req = (v: DispatchVoucher, over: Partial<ModelRequest> = {}): ModelRequest => ({
    purpose: 'extract',
    system: SYSTEM,
    user: USER,
    max_output_tokens: OUT_CAP,
    call_id: 'c',
    auth: authFor(),
    voucher: v,
    ...over,
  });
  return { env, adapter, seen, issue, req };
}

describe('voucher 来源:按 Gate 签发的对象身份认领(#1)', () => {
  it('对照:Gate 签发的 voucher + 有效授权 -> 放行,恰好一次', async () => {
    const w = world();
    const v = await w.issue();
    expect(await w.adapter.call(w.req(v), sig())).toMatchObject({ kind: 'ok' });
    expect(w.adapter.calls).toBe(1);
    expect(w.seen).toEqual([]);
  });
  it('自造 {id, consume:()=>ok} -> no_voucher,零发送,计一次旁路', async () => {
    const w = world();
    const forged = { id: 'x'.repeat(64), consume: () => 'ok' as const };
    const r = await w.adapter.call(w.req(forged), sig());
    expect(r).toMatchObject({ kind: 'protocol_error', code: 'no_voucher' });
    expect(w.adapter.calls).toBe(0);
    expect(w.seen).toEqual(['no_voucher']);
  });
  it('克隆 Gate 签发的 voucher({...v})不是同一对象 -> no_voucher', async () => {
    const w = world();
    const v = await w.issue();
    const r = await w.adapter.call(w.req({ id: v.id, consume: () => v.consume() }), sig());
    expect(r).toMatchObject({ code: 'no_voucher' });
    expect(w.adapter.calls).toBe(0);
  });
  it('另一个 Gate 签发的 voucher(别的进程 / 别的 gate_key)-> no_voucher', async () => {
    const w = world();
    const other = makeBudgetEnv();
    const r0 = await other.gate.reserve({
      build_id: 'b-1',
      call_id: 'c',
      attempt: 1,
      purpose: 'extract',
      input_upper: IN_UPPER,
      output_cap: OUT_CAP,
    });
    if (r0.kind !== 'reserved') throw new Error('denied');
    expect(await w.adapter.call(w.req(r0.voucher), sig())).toMatchObject({ code: 'no_voucher' });
    expect(w.adapter.calls).toBe(0);
  });
  it('voucher 绑 call_id:用于别的 call_id 的请求 -> 拒,零发送', async () => {
    const w = world();
    const v = await w.issue('c');
    const r = await w.adapter.call(w.req(v, { call_id: 'other-call' }), sig());
    expect(r).toMatchObject({ kind: 'protocol_error', code: 'voucher_mismatch' });
    expect(w.adapter.calls).toBe(0);
  });
  it('请求受预留约束:实际输入超过 input_upper -> 拒,零发送', async () => {
    const w = world();
    const v = await w.issue('c', IN_UPPER - 1);
    expect(await w.adapter.call(w.req(v), sig())).toMatchObject({ code: 'voucher_mismatch' });
    expect(w.adapter.calls).toBe(0);
  });
  it('请求受预留约束:max_output_tokens 超过 output_cap -> 拒,零发送', async () => {
    const w = world();
    const v = await w.issue('c', IN_UPPER, OUT_CAP);
    const r = await w.adapter.call(w.req(v, { max_output_tokens: OUT_CAP + 1 }), sig());
    expect(r).toMatchObject({ code: 'voucher_mismatch' });
    expect(w.adapter.calls).toBe(0);
  });
  it('预留之内的更小请求允许(上界语义,不是等式)', async () => {
    const w = world();
    const v = await w.issue('c', IN_UPPER + 100, OUT_CAP + 5);
    expect(await w.adapter.call(w.req(v), sig())).toMatchObject({ kind: 'ok' });
  });
  it('认领端口运行时缺失 -> 一律拒(fail-closed),即便 voucher 来自真 Gate', async () => {
    const w = world();
    const v = await w.issue();
    const bare = new FakeModelAdapter({
      script: scriptOf({ ok: { text: 't' } }),
      verifier: approvals,
    } as never);
    expect(await bare.call(w.req(v), sig())).toMatchObject({ kind: 'protocol_error' });
    expect(bare.calls).toBe(0);
  });
  it('第二次认领同一 voucher -> voucher_reused;Gate 恰记一次 double_dispatch(适配器不双计)', async () => {
    const w = world();
    const v = await w.issue();
    expect(await w.adapter.call(w.req(v), sig())).toMatchObject({ kind: 'ok' });
    expect(await w.adapter.call(w.req(v), sig())).toMatchObject({ code: 'voucher_reused' });
    expect(w.adapter.calls).toBe(1);
    const vd = await w.env.gate.verdict('b-1');
    expect(vd.violations.filter((x) => x.code === 'double_dispatch')).toEqual([
      { code: 'double_dispatch', count: 1 },
    ]);
  });
  it('verifier 运行时缺失(绕过类型)-> no_authorization,不抛 TypeError,零发送', async () => {
    const w = world();
    const v = await w.issue();
    const r = checkDispatch(w.req(v), {
      adapterId: 'fake',
      vouchers: { claim: () => 'ok' },
      inputUpperBound: () => IN_UPPER,
    } as never);
    expect(r).toMatchObject({ kind: 'protocol_error', code: 'no_authorization' });
  });
  it('传输适配器同一闸:自造 voucher -> 零 post', async () => {
    let posts = 0;
    const w = world();
    const vouchers = {
      claim: (v: DispatchVoucher, x: VoucherClaimRequest) => w.env.gate.claimVoucher(v, x),
    };
    const t = createTransportAdapter({
      id: 'fake',
      bound: 'enforced',
      transport: { post: async () => (posts++, { status: 200, body: '{"text":"x"}' }) },
      verifier: approvals,
      vouchers,
    });
    const forged = { id: 'x', consume: () => 'ok' as const };
    expect(await t.call(w.req(forged), sig())).toMatchObject({ code: 'no_voucher' });
    expect(posts).toBe(0);
  });
});

describe('授权绑定与消费顺序(#1 consume 最后 / #2 绑定)', () => {
  it('purpose 不符:extract 请求拿 verify 授权 -> no_authorization,零发送', async () => {
    const w = world();
    const v = await w.issue();
    const r = await w.adapter.call(w.req(v, { auth: authFor('verify') }), sig());
    expect(r).toMatchObject({ code: 'no_authorization' });
    expect(w.adapter.calls).toBe(0);
  });
  it('适配器不符:授权给 other 的目的地 -> no_authorization,零发送', async () => {
    const w = world();
    const v = await w.issue();
    const r = await w.adapter.call(w.req(v, { auth: authFor('extract', 'other') }), sig());
    expect(r).toMatchObject({ code: 'no_authorization' });
    expect(w.adapter.calls).toBe(0);
  });
  it('无授权调用不烧掉合法 voucher:随后带合法授权的同一 voucher 仍可用一次', async () => {
    const w = world();
    const v = await w.issue();
    expect(await w.adapter.call({ ...w.req(v), auth: undefined } as never, sig())).toMatchObject({
      code: 'no_authorization',
    });
    expect(await w.adapter.call(w.req(v), sig())).toMatchObject({ kind: 'ok' });
    expect(await w.adapter.call(w.req(v), sig())).toMatchObject({ code: 'voucher_reused' });
  });
  it('(T7.9b 经适配器的集成)重复派发 -> protocol_error 且 send 次数不增,verdict 记 double_dispatch', async () => {
    const w = world();
    const v = await w.issue();
    await w.adapter.call(w.req(v), sig());
    const again = await w.adapter.call(w.req(v), sig());
    expect(again).toMatchObject({ kind: 'protocol_error', code: 'voucher_reused' });
    expect(w.adapter.calls).toBe(1);
    expect((await w.env.gate.verdict('b-1')).violations).toContainEqual({
      code: 'double_dispatch',
      count: 1,
    });
  });
});
