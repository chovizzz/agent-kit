/**
 * KW6 6b3-3:发布与 `pull` 的 cloudflare 生产装配(`cli/remote-wiring.ts`)。端点只由账号推出;发布者对象凭证来自
 * `publish_id_env` / `publish_secret_env`,未就绪时由公共闸在凭证一步拒(§20.8 次序:开门表 → 真语料 → 审批 → 凭证);
 * 6b3 开门起生产开门表含 cloudflare,闸一律用生产装配给的表(表外后端用假后端名证明仍在第一步拒)。装配与被拒都零请求。
 * 全部合成值;发送端是 HTTP 层假 cloudflare。
 */
import { describe, expect, it } from 'vitest';
import { storeEnv } from '../../src/cli/compose.js';
import { cmdPull } from '../../src/cli/pull.js';
import { remoteTargetIdOf, remoteWiringOf } from '../../src/cli/remote-wiring.js';
import type { Approval, ValidatedConfig } from '../../src/config/types.js';
import { checkStorageApproval } from '../../src/approval/check.js';
import { remoteGates, remotePull } from '../../src/remote/orchestrate.js';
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
function cfgOf(
  o: { pair?: boolean; approvals?: Approval[]; allow?: string[] } = {},
): ValidatedConfig {
  const c = baseConfig();
  return {
    ...c,
    project: { ...c.project, name: 'demo' },
    egress: {
      ...c.egress,
      approvals: o.approvals ?? [APPROVAL],
      ...(o.allow === undefined ? {} : { allow_categories: o.allow }),
    },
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

function wired(
  o: {
    env?: Record<string, string>;
    pair?: boolean;
    approvals?: Approval[];
    allow?: string[];
  } = {},
) {
  const f = new S3HttpFake(PUB_ID, PUB_VALUE);
  const e = cliEnv({ host: { env: o.env ?? ENV, objectSend: () => f.send } });
  const cfg = cfgOf(o);
  return { f, e, cfg, w: remoteWiringOf(cfg, e.host, storeEnv(e.host)) };
}
/** 生产装配给的闸参数(开门表 = 生产常量表)。 */
const gate = (w: ReturnType<typeof wired>['w']) => () => remoteGates(w.deps).beforeConnect();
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

  // 6b3 开门:原用例「生产开门表不含 cloudflare -> 闸第一步拒」改为对表外后端(假名 `nas`)断言,同样零请求;
  // cloudflare 自己经生产表放行(闸通过、零请求)
  it('表外后端(假名)在闸的第一步 E_BACKEND_UNAVAILABLE,零请求;cloudflare 经生产表放行', async () => {
    const { f, e, cfg, w } = wired();
    const outside = { ...w.deps, backend: { ...w.deps.backend, kind: 'nas' as never } };
    expect(() => remoteGates(outside).beforeConnect()).toThrow(
      expect.objectContaining({ code: 'E_BACKEND_UNAVAILABLE', detail: { backend: 'nas' } }),
    );
    expect(
      await settled(
        cmdPull(
          e.host,
          { ...cfg, storage: { ...cfg.storage, backend: 'nas' } } as never,
          () => undefined,
        ),
      ),
    ).toMatchObject({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
      detail: { backend: 'nas' },
    });
    expect(f.seen).toEqual([]);
    // cloudflare 经生产表:闸整段通过(开门表、真语料、审批、凭证),闸本身零请求;kw pull 的端到端在 cloudflare-gate.test.ts
    expect(refusal(gate(w))).toBeNull();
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

describe('发布者对象凭证(§20.8 次序)', () => {
  // MUTATION-ANCHOR(测试侧): M-CF-CRED-PRESENT
  it('就绪 -> 闸通过;键未配 / 变量缺 / 空 / 形状不合 -> E_BACKEND_CREDENTIAL;都零请求', () => {
    const ok = wired();
    expect(refusal(gate(ok.w))).toBeNull();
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
      expect(gate(x.w), JSON.stringify(o)).toThrow(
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
    expect(gate(x.w)).toThrow(expect.objectContaining({ code: 'E_APPROVAL_MISSING' }));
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

/**
 * §20.9 对 cloudflare(§20.12 第 6 行):目的地 = 账号推出的 https origin 加 `/<版本桶>`,`adapter` = `cloudflare`,
 * `account` = 账号标识(逐字)。先按 `storage.cloudflare.approval_id` 取唯一记录再判定;负例逐条独立,闸与 `pull`
 * 都在零请求处拒。上传前与提交发送前的再核走 CLI 端到端(`cloudflare-gate.test.ts`)。
 */
describe('§20.9 存放审批对 cloudflare(生产装配推出的目的地)', () => {
  const OTHER_ACCOUNT = 'e6'.repeat(16);
  const at = (over: Partial<Approval>): Approval => ({ ...APPROVAL, ...over });
  const EP = APPROVAL.endpoint;
  const cases: Array<[string, { approvals?: Approval[]; allow?: string[] }, string]> = [
    ['缺记录', { approvals: [] }, 'E_APPROVAL_MISSING'],
    ['没有该 approval_id', { approvals: [at({ id: 'a2' })] }, 'E_APPROVAL_MISSING'],
    ['approval_id 重复(不唯一)', { approvals: [APPROVAL, at({})] }, 'E_APPROVAL_MISSING'],
    [
      '到期时刻 = 现在',
      { approvals: [at({ expires_at: '2026-06-01T08:00:00Z' })] },
      'E_APPROVAL_DESTINATION',
    ],
    ['adapter 是 ssh', { approvals: [at({ adapter: 'ssh' })] }, 'E_APPROVAL_DESTINATION'],
    ['账号是别的账号', { approvals: [at({ account: OTHER_ACCOUNT })] }, 'E_APPROVAL_DESTINATION'],
    [
      '账号大小写不同(逐字比)',
      { approvals: [at({ account: SYN.account.toUpperCase() })] },
      'E_APPROVAL_DESTINATION',
    ],
    ['换桶', { approvals: [at({ endpoint: `${ORIGIN}/kw-other` })] }, 'E_APPROVAL_DESTINATION'],
    ['授权桶', { approvals: [at({ endpoint: `${EP}-auth` })] }, 'E_APPROVAL_DESTINATION'],
    [
      '别的账号推出的 origin',
      { approvals: [at({ endpoint: EP.replace(SYN.account, OTHER_ACCOUNT) })] },
      'E_APPROVAL_DESTINATION',
    ],
    ['只有 origin 没有桶', { approvals: [at({ endpoint: ORIGIN })] }, 'E_APPROVAL_DESTINATION'],
    [
      '非缺省端口',
      { approvals: [at({ endpoint: EP.replace(R2_HOST, `${R2_HOST}:8443`) })] },
      'E_APPROVAL_DESTINATION',
    ],
    [
      '明文 http',
      {
        approvals: [at({ endpoint: EP.replace(['https', ''].join(':'), ['http', ''].join(':')) })],
      },
      'E_APPROVAL_DESTINATION',
    ],
    ['桶后多一段路径', { approvals: [at({ endpoint: `${EP}/x` })] }, 'E_APPROVAL_DESTINATION'],
    [
      '用途 export(不顶替 storage)',
      { approvals: [at({ purpose: 'export' })] },
      'E_APPROVAL_DESTINATION',
    ],
    ['用途 extract', { approvals: [at({ purpose: 'extract' })] }, 'E_APPROVAL_DESTINATION'],
    ['类别不覆盖 allow_categories', { allow: ['docs', 'notes'] }, 'E_APPROVAL_DESTINATION'],
  ];
  it.each(cases)('%s -> %s;闸与 pull 都零请求', async (_n, o, code) => {
    const x = wired(o);
    expect(refusal(gate(x.w))).toBe(code);
    const pulled = await settled(remotePull({ ...x.w.deps, pull: x.w.pull }));
    expect(pulled).toMatchObject({ ok: false, code });
    expect(x.f.seen).toEqual([]);
  });

  it('对照:显式 :443 与主机大小写规范化后相同 -> 放行;到期前一毫秒 -> 放行;零请求', () => {
    for (const a of [
      at({ endpoint: EP.replace(R2_HOST, `${R2_HOST.toUpperCase()}:443`) }),
      at({ expires_at: '2026-06-01T08:00:00.001Z' }),
      at({ categories: ['docs', 'notes'] }),
    ]) {
      const x = wired({ approvals: [a] });
      expect(refusal(gate(x.w)), JSON.stringify(a)).toBeNull();
      expect(x.f.seen).toEqual([]);
    }
  });

  // MUTATION-ANCHOR(测试侧): M-APPR-ID-BOUND(cloudflare 目的地)
  it('先按 approval_id 取唯一记录再判定:同目的地两条记录换序结果不变;编号对上的不合格时不退回另一条', () => {
    const { w } = wired();
    const dest = w.deps.backend.destination;
    const good = at({ id: 'a1' });
    const expired = at({ id: 'a2', expires_at: '2026-01-01T00:00:00Z' });
    const exportSame = at({ id: 'a3', purpose: 'export' });
    const now = new Date('2026-06-01T08:00:00Z');
    for (const list of [
      [good, expired, exportSame],
      [exportSame, expired, good],
    ]) {
      expect(checkStorageApproval(list, 'a1', dest, ['docs'], now)).toEqual({
        ok: true,
        approval_id: 'a1',
      });
      expect(checkStorageApproval(list, 'a2', dest, ['docs'], now)).toEqual({
        ok: false,
        code: 'E_APPROVAL_DESTINATION',
      });
      expect(checkStorageApproval(list, 'a3', dest, ['docs'], now)).toEqual({
        ok: false,
        code: 'E_APPROVAL_DESTINATION',
      });
    }
    // 生产装配:配置指向 export 那一条时,即使同目的地另有合格的 storage 记录也拒
    const x = wired({ approvals: [good, exportSame] });
    const pointAtExport = { ...x.w.deps, cfg: { ...x.w.deps.cfg, approvalId: 'a3' } };
    expect(refusal(() => remoteGates(pointAtExport).beforeConnect())).toBe(
      'E_APPROVAL_DESTINATION',
    );
    expect(x.f.seen).toEqual([]);
  });

  it('目的地取自装配:adapter = cloudflare、endpoint = 账号推出的 origin 加 /<版本桶>、account = 账号标识', () => {
    const { w } = wired();
    expect(w.deps.backend.destination).toEqual({
      adapter: 'cloudflare',
      endpoint: `${ORIGIN}/${SYN.bucket}`,
      account: SYN.account,
    });
    expect(w.deps.cfg.approvalId).toBe('a1');
    expect(w.deps.cfg.allowCategories).toEqual(['docs']);
  });
});
