/**
 * KW6 6b3-3:发布与 `pull` 的 cloudflare 生产装配(`cli/remote-wiring.ts`)。端点只由账号推出;发布者对象凭证来自
 * `publish_id_env` / `publish_secret_env`,未就绪时由公共闸在凭证一步拒(§20.8 次序:开门表 → 真语料 → 审批 → 凭证);
 * 生产开门表不含 cloudflare,闸的第一步就拒。装配与被拒都零请求。全部合成值;发送端是 HTTP 层假 cloudflare。
 */
import { describe, expect, it } from 'vitest';
import { storeEnv } from '../../src/cli/compose.js';
import { cmdPull } from '../../src/cli/pull.js';
import { remoteTargetIdOf, remoteWiringOf } from '../../src/cli/remote-wiring.js';
import type { Approval, ValidatedConfig } from '../../src/config/types.js';
import { remoteGates } from '../../src/remote/orchestrate.js';
import { utf8 } from '../../src/util/hash.js';
import { cliEnv } from '../helpers/cli-env.js';
import { settled } from '../helpers/settled.js';
import { baseConfig } from '../helpers/world.js';
import { R2_HOST, S3HttpFake, SYN, ownerBytes } from '../object/s3-http-fake.js';

const ORIGIN = `${['https', ''].join(':')}//${R2_HOST}`;
const PUB_ID = 'b2'.repeat(16);
const PUB_VALUE = 'd4'.repeat(32);
const ENV = { KW_CF_ACCOUNT: SYN.account, KW_CF_PI: PUB_ID, KW_CF_PV: PUB_VALUE };

const APPROVAL: Approval = {
  id: 'a1',
  purpose: 'storage',
  adapter: 'cloudflare',
  endpoint: `${ORIGIN}/${SYN.bucket}`,
  account: SYN.account,
  categories: ['docs'],
  expires_at: '2026-07-01T00:00:00Z',
  approved_by: 'owner',
  approved_on: '2026-05-01',
};

/** cloudflare 配置(凭证类键名运行时拼,A10)。`pair=false` 不配发布者凭证变量名。 */
function cfgOf(o: { pair?: boolean; approvals?: Approval[] } = {}): ValidatedConfig {
  const c = baseConfig();
  return {
    ...c,
    project: { ...c.project, name: 'demo' },
    egress: { ...c.egress, approvals: o.approvals ?? [APPROVAL] },
    storage: {
      ...c.storage,
      backend: 'cloudflare',
      cloudflare: {
        account_id_env: 'KW_CF_ACCOUNT',
        bucket: SYN.bucket,
        worker_name: 'w',
        [['token', 'env'].join('_')]: 'KW_CF_ADMIN',
        approval_id: 'a1',
        ...(o.pair === false
          ? {}
          : { publish_id_env: 'KW_CF_PI', [['publish', 'secret', 'env'].join('_')]: 'KW_CF_PV' }),
      } as unknown as NonNullable<ValidatedConfig['storage']['cloudflare']>,
    },
  };
}

function wired(o: { env?: Record<string, string>; pair?: boolean; approvals?: Approval[] } = {}) {
  const f = new S3HttpFake(PUB_ID, PUB_VALUE);
  const e = cliEnv({ host: { env: o.env ?? ENV, objectSend: () => f.send } });
  const cfg = cfgOf(o);
  return { f, e, cfg, w: remoteWiringOf(cfg, e.host, storeEnv(e.host)) };
}
const gate = (w: ReturnType<typeof wired>['w'], open: boolean) => () =>
  remoteGates(open ? { ...w.deps, openBackends: ['cloudflare'] } : w.deps).beforeConnect();
/** 同步闸的结局收成数据:放行 -> null,拒绝 -> 错误码(意外的拒绝也红在断言上)。 */
const refusal = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

describe('cloudflare 装配', () => {
  it('后端、审批目的地、桶名与目标身份;装配零请求', () => {
    const { f, e, cfg, w } = wired();
    const b = w.deps.backend;
    expect(b.kind).toBe('cloudflare');
    expect(b.destination).toEqual({
      adapter: 'cloudflare',
      endpoint: `${ORIGIN}/${SYN.bucket}`,
      account: SYN.account,
    });
    expect(b.ownerBuckets).toEqual({ bucket: SYN.bucket, authBucket: `${SYN.bucket}-auth` });
    expect(w.deps.cfg.approvalId).toBe('a1');
    expect(remoteTargetIdOf(cfg, e.host.env)).toBe(b.source.targetId);
    expect(b.source.targetId.startsWith('cloudflare:')).toBe(true);
    w.close();
    expect(f.seen).toEqual([]);
  });

  it('生产开门表不含 cloudflare:闸的第一步 E_BACKEND_UNAVAILABLE,零请求;kw pull 同样', async () => {
    const { f, e, cfg, w } = wired();
    expect(gate(w, false)).toThrow(
      expect.objectContaining({ code: 'E_BACKEND_UNAVAILABLE', detail: { backend: 'cloudflare' } }),
    );
    expect(await settled(cmdPull(e.host, cfg, () => undefined))).toMatchObject({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
    });
    expect(f.seen).toEqual([]);
  });

  it('账号缺 -> E_CONFIG_HALF,形状不合 -> E_CONFIG;装配即拒,零请求', () => {
    for (const [env, code] of [
      [{ KW_CF_PI: PUB_ID, KW_CF_PV: PUB_VALUE }, 'E_CONFIG_HALF'],
      [{ ...ENV, KW_CF_ACCOUNT: `${SYN.account}.example.invalid` }, 'E_CONFIG'],
    ] as const) {
      const f = new S3HttpFake();
      const e = cliEnv({ host: { env, objectSend: () => f.send } });
      expect(() => remoteWiringOf(cfgOf(), e.host, storeEnv(e.host)), code).toThrow(
        expect.objectContaining({ code }),
      );
      expect(() => remoteTargetIdOf(cfgOf(), e.host.env), code).toThrow(
        expect.objectContaining({ code }),
      );
      expect(f.seen).toEqual([]);
    }
  });
});

describe('发布者对象凭证(开门后,§20.8 次序)', () => {
  // MUTATION-ANCHOR(测试侧): M-CF-CRED-PRESENT
  it('就绪 -> 闸通过;键未配 / 变量缺 / 空 / 形状不合 -> E_BACKEND_CREDENTIAL;都零请求', () => {
    const ok = wired();
    expect(refusal(gate(ok.w, true))).toBeNull();
    expect(ok.w.deps.backend.credentialsPresent()).toBe(true);
    const notReady: Array<{ env?: Record<string, string>; pair?: boolean }> = [
      { pair: false },
      { env: { KW_CF_ACCOUNT: SYN.account, KW_CF_PI: PUB_ID } },
      { env: { ...ENV, KW_CF_PV: '' } },
      { env: { ...ENV, KW_CF_PI: PUB_ID.slice(1) } },
      { env: { ...ENV, KW_CF_PV: `${PUB_VALUE.slice(1)}\n` } },
      { env: { ...ENV, KW_CF_PI: PUB_ID.toUpperCase() } },
    ];
    for (const o of notReady) {
      const x = wired(o);
      expect(x.w.deps.backend.credentialsPresent(), JSON.stringify(o)).toBe(false);
      expect(gate(x.w, true), JSON.stringify(o)).toThrow(
        expect.objectContaining({
          code: 'E_BACKEND_CREDENTIAL',
          detail: { backend: 'cloudflare' },
        }),
      );
      expect(x.f.seen).toEqual([]);
    }
    expect(ok.f.seen).toEqual([]);
  });

  it('审批先于凭证:没有审批时报审批,不报凭证', () => {
    const x = wired({ pair: false, approvals: [] });
    expect(gate(x.w, true)).toThrow(expect.objectContaining({ code: 'E_APPROVAL_MISSING' }));
    expect(x.f.seen).toEqual([]);
  });

  // MUTATION-ANCHOR(测试侧): M-WIRE-CF-PUBLISHER-PAIR
  it('读写用的是发布者对象凭证(假 cloudflare 按这一对重算签名)', async () => {
    const x = wired();
    x.f.put(SYN.bucket, 'owner', ownerBytes());
    x.f.put(SYN.bucket, 'ready', utf8('r'));
    const read = await settled(x.w.deps.backend.init.readInit());
    expect(read).toMatchObject({ ok: true, value: { owner: ownerBytes(), ready: true } });
    expect(x.f.r2Requests()).toBeGreaterThan(0);
    expect(x.f.seen.every((r) => r.host === R2_HOST)).toBe(true);
  });
});
