import { describe, expect, it } from 'vitest';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import * as compose from '../../src/cli/compose.js';
import { KwError } from '../../src/ports/errors.js';
import { cliEnv, CONFIG, FIXTURE_ROOT } from '../helpers/cli-env.js';

type Wiring = {
  vouchers: { claim(v: unknown, x: unknown): string };
  onBypass: (k: 'no_voucher' | 'voucher_reused' | 'no_authorization') => void;
  bind(
    budget: { reportBypass(b: string): void; claimVoucher(v: unknown, x: unknown): string },
    buildId: string,
  ): void;
};

describe('KW1h #1 默认装配:onBypass 与认领端口经延迟绑定接到 BudgetGate', () => {
  it('createDispatchWiring:bind 之前认领一律 forged;bind 前的上报 flush 一次;voucher_reused 不在此计(Gate 已计)', () => {
    const mk = (compose as unknown as { createDispatchWiring: () => Wiring }).createDispatchWiring;
    const w = mk();
    expect(w.vouchers.claim({ id: 'x' }, {})).toBe('forged');
    w.onBypass('no_voucher');
    w.onBypass('no_authorization');
    w.onBypass('voucher_reused');
    const counted: string[] = [];
    w.bind({ reportBypass: (b) => void counted.push(b), claimVoucher: () => 'ok' }, 'b-9');
    expect(counted).toEqual(['b-9', 'b-9']);
    w.onBypass('no_voucher'); // bind 之后直通
    w.onBypass('voucher_reused');
    expect(counted).toEqual(['b-9', 'b-9', 'b-9']);
    expect(w.vouchers.claim({ id: 'x' }, {})).toBe('ok'); // 绑定后委托给 Gate
  });
  it('approveAndConstruct:工厂拿到的 verifier 不含 authorize;vouchers 与 onBypass 必在', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    let got: Record<string, unknown> | undefined;
    e.host.adapterFactory = (a) => {
      got = a as unknown as Record<string, unknown>;
      return new FakeModelAdapter({ script: a.script, verifier: a.verifier } as never);
    };
    await compose.approveAndConstruct(await e.cfg(), e.host);
    const v = (got as { verifier: object }).verifier;
    expect('authorize' in v).toBe(false);
    expect('check' in v).toBe(false);
    expect(typeof (got as { vouchers?: { claim?: unknown } }).vouchers?.claim).toBe('function');
    expect(typeof (got as { onBypass?: unknown }).onBypass).toBe('function');
  });
  it('真 compose 端到端:一次无 voucher 的派发 -> 退 4 E_BUDGET_VETO,账本 double_dispatch 恰 1', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    // 一次抽取失败不得先于预算否决把构建停掉:放宽失败率闸,让 verdict 的 double_dispatch 成为唯一否决原因
    e.mem.overwrite(
      CONFIG,
      e.mem
        .readText(CONFIG)
        .replace('model:\n', 'model:\n  failure:\n    max_rate: 1\n    policy_stop_streak: 99\n'),
    );
    let stripped = false;
    e.host.adapterFactory = (a) => {
      const x = a as unknown as { vouchers?: unknown; onBypass?: unknown };
      const inner = new FakeModelAdapter({
        script: a.script,
        verifier: a.verifier,
        ...(x.vouchers ? { vouchers: x.vouchers } : {}),
        ...(x.onBypass ? { onBypass: x.onBypass } : {}),
        ...(a.judge ? { judge: a.judge } : {}),
      } as never);
      return {
        id: inner.id,
        bound: inner.bound,
        inputUpperBound: (r) => inner.inputUpperBound(r),
        call(req, signal) {
          if (!stripped) {
            stripped = true;
            return inner.call({ ...req, voucher: undefined } as never, signal);
          }
          return inner.call(req, signal);
        },
      };
    };
    const r = await e.run(['build', '--config', CONFIG]);
    expect(`${r.code}|${r.err.split(' ')[1]}`).toBe('4|E_BUDGET_VETO');
    // 违规明细不进 stderr(E_BUDGET_VETO 详情为空),以账本为准
    const ledger = `${(await e.cfg()).paths.data_dir}/ledger/usage.jsonl`;
    const dd = e.mem
      .readText(ledger)
      .split('\n')
      .filter((l) => l.includes('"double_dispatch"'))
      .map((l) => (JSON.parse(l) as { count: number }).count);
    expect(dd).toEqual([1]);
  });
});

describe('KW1h r2 默认工厂装配(G-DEFAULT-FACTORY-ONBYPASS / G-DISPATCH-REBOUND / G-SCRIPT-JSON)', () => {
  it('默认工厂造出的适配器:无 voucher 的派发经 onBypass 上报到绑定的 Gate(上报 1 次)', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    expect(e.host.adapterFactory).toBeUndefined(); // 确实走默认工厂
    const a = await compose.approveAndConstruct(await e.cfg(), e.host);
    const counted: string[] = [];
    a.dispatch.bind(
      { reportBypass: (b: string) => void counted.push(b), claimVoucher: () => 'ok' } as never,
      'b-7',
    );
    const r = await a.adapter.call(
      { purpose: 'extract', system: '', user: 'u', max_output_tokens: 1, call_id: 'c' } as never,
      new AbortController().signal,
    );
    expect(r).toMatchObject({ kind: 'protocol_error', code: 'no_voucher' });
    expect(counted).toEqual(['b-7']);
  });
  it('同一 wiring 重复 bind -> E_INTERNAL dispatch_wiring_rebound', () => {
    const w = compose.createDispatchWiring();
    const budget = { reportBypass: () => undefined, claimVoucher: () => 'ok' } as never;
    w.bind(budget, 'b-1');
    let err: unknown;
    try {
      w.bind(budget, 'b-2');
    } catch (x) {
      err = x;
    }
    expect(err).toBeInstanceOf(KwError);
    expect((err as KwError).code).toBe('E_INTERNAL');
    expect((err as KwError).detail).toMatchObject({ reason: 'dispatch_wiring_rebound' });
  });
  it.each([
    ['非法 JSON', new TextEncoder().encode('{not json')],
    ['非 UTF-8', Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d])],
  ])(
    'fake-script.json 是%s -> E_CONFIG detail.reason=script_json(不是原样 SyntaxError)',
    async (_n, bytes) => {
      const e = cliEnv();
      expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
      const cfg = await e.cfg(); // 先取配置(配置校验也可能读脚本),再损坏脚本
      const p = `${FIXTURE_ROOT}/fake-script.json`;
      e.mem.overwrite(p, bytes);
      let err: unknown;
      try {
        await compose.approveAndConstruct(cfg, e.host);
      } catch (x) {
        err = x;
      }
      expect(err).toBeInstanceOf(KwError);
      expect((err as KwError).code).toBe('E_CONFIG');
      expect((err as KwError).detail).toMatchObject({ path: p, reason: 'script_json' });
    },
  );
});
