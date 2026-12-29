/**
 * KW6 6b3-3:`kw remote-purge` 与 `kw status --remote` 的 cloudflare 生产装配(`purgeAssemblyOf` / `inspectAssemblyOf`)
 * 经 HTTP 层假 cloudflare(`test/object/s3-http-fake.ts`)端到端:管理凭证派生 S3 凭证 -> `object/s3-purge.ts` ->
 * `object/purge.ts` -> `remote/purge.ts`。6b3 开门起生产开门表含 cloudflare;多数用例仍经注入的表(与生产表同值)驱动,
 * 「生产开门表」一节不注入表。
 * 含 fast-check 属性:任意请求处「发出前断 / 生效后应答丢失」之后重跑,收敛到同一终态,幂等;每次中断后
 * `status --remote` 读回与假 cloudflare 的实际状态一致(CONTRACT §20.13 第 8 条、§20.17、§20.18)。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  cloudflareInspectSendsOf,
  cmdRemotePurge,
  cmdRemoteStatus,
  inspectAssemblyOf,
  purgeAssemblyOf,
  remotePurgeFlagsOf,
} from '../../src/cli/remote-purge.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';
import { cliEnv } from '../helpers/cli-env.js';
import { settled } from '../helpers/settled.js';
import { baseConfig } from '../helpers/world.js';
import { R2_HOST, S3HttpFake, SYN, ownerBytes, tokensBytes } from '../object/s3-http-fake.js';
import type { Fault } from '../object/s3-http-fake.js';

const B = SYN.bucket;
const AB = `${SYN.bucket}-auth`;
const ENV = { KW_CF_ACCOUNT: SYN.account, KW_CF_ADMIN: SYN.admin };
const T0 = Date.parse('2026-06-01T08:00:00.000Z');
const HOUR = 3_600_000;

/** cloudflare 配置(凭证类键名运行时拼,A10)。 */
function cfgOf(bucket = B): ValidatedConfig {
  const c = baseConfig();
  return {
    ...c,
    project: { ...c.project, name: 'demo' },
    storage: {
      ...c.storage,
      backend: 'cloudflare',
      cloudflare: {
        account_id_env: 'KW_CF_ACCOUNT',
        bucket,
        worker_name: 'w',
        [['token', 'env'].join('_')]: 'KW_CF_ADMIN',
        approval_id: 'a1',
      } as unknown as NonNullable<ValidatedConfig['storage']['cloudflare']>,
    },
  };
}
const flags = (writersStopped: boolean) => remotePurgeFlagsOf({ confirm: 'demo', writersStopped });
const dec = (b: Uint8Array | undefined): string => new TextDecoder().decode(b);

/** 种子:两桶 owner、tokens(live 条未撤销、dead 条已撤销)、版本端残留与授权桶多余键。 */
function seeded(o: { files?: number; live?: number; dead?: number; stray?: number } = {}) {
  const f = new S3HttpFake();
  f.put(B, 'owner', ownerBytes());
  f.put(AB, 'owner', ownerBytes());
  f.put(AB, 'tokens', tokensBytes(o.live ?? 2, o.dead ?? 1));
  for (const k of ['current', 'initialized', 'alloc', 'ready', 'claims/r1', 'probe/n1'])
    f.put(B, k, utf8(k));
  for (let i = 0; i < (o.files ?? 2); i++) f.put(B, `releases/r1/f${i}.md`, utf8(`f${i}`));
  for (let i = 0; i < (o.stray ?? 1); i++) f.put(AB, `stray${i}`, utf8('s'));
  return f;
}

async function purge(
  f: S3HttpFake,
  o: { writersStopped?: boolean; now?: number; open?: boolean; env?: Record<string, string> } = {},
) {
  const e = cliEnv({ host: { env: o.env ?? ENV, objectSend: () => f.send } });
  const emitted: Array<Record<string, unknown>> = [];
  let assembled = 0;
  const prod = purgeAssemblyOf(e.host);
  const r = await settled(
    cmdRemotePurge(cfgOf(), flags(o.writersStopped ?? true), {
      clock: { now: () => new Date(o.now ?? T0) },
      emit: (x) => void emitted.push(x),
      ...(o.open === false ? {} : { openBackends: ['local', 'ssh', 'cloudflare'] as const }),
      assemble: (c) => {
        assembled++;
        return prod(c);
      },
    }),
  );
  return { r, emitted, assembled };
}

async function status(
  f: S3HttpFake,
  o: { now?: number; open?: boolean; env?: Record<string, string> } = {},
) {
  const e = cliEnv({
    host: {
      env: o.env ?? ENV,
      objectSend: () => f.send,
      clock: { now: () => new Date(o.now ?? T0) },
    },
  });
  const r = await settled(
    cmdRemoteStatus(cfgOf(), {
      host: e.host,
      ...(o.open === false ? {} : { openBackends: ['local', 'ssh', 'cloudflare'] as const }),
    }),
  );
  return { r, out: e.out.join('') };
}

/** 假 cloudflare 的实际状态,按 `status --remote` 的输出形状。 */
function actual(f: S3HttpFake, now = T0): Record<string, unknown> {
  const rv = f.bytes(B, 'revoked');
  if (rv === undefined) return { purge: 'not_revoked' };
  const residue =
    f.keys(B).filter((k) => k !== 'owner' && k !== 'revoked').length +
    f.keys(AB).filter((k) => k !== 'owner' && k !== 'tokens').length;
  const t = f.bytes(AB, 'tokens');
  const live =
    t === undefined
      ? 0
      : (JSON.parse(dec(t)) as { tokens: Array<Record<string, unknown>> }).tokens.filter(
          (x) => !Object.hasOwn(x, 'revoked_at'),
        ).length;
  const at = (JSON.parse(dec(rv)) as { at: string }).at;
  const verdict =
    residue === 0 && live === 0
      ? 'purged'
      : now - Date.parse(at) > 24 * HOUR
        ? 'purge_overdue'
        : 'purge_incomplete';
  return { purge: verdict, revoked_at: at, residue, live_tokens: live };
}

// 6b3 开门:原用例「生产开门表仍不含 cloudflare -> 两条命令在开门表处拒、零请求」改为:表外后端(假名)照旧在开门表处拒、
// 不装配、零请求;cloudflare 经生产表(不注入)装配并读到假 cloudflare 的实际状态
describe('生产开门表(6b3 开门)', () => {
  it('表外后端(假名):remote-purge 与 status --remote 在开门表处拒,不装配、零请求、无输出', async () => {
    const f = seeded();
    const e = cliEnv({ host: { env: ENV, objectSend: () => f.send } });
    const nas = { ...cfgOf(), storage: { ...cfgOf().storage, backend: 'nas' as never } };
    let assembled = 0;
    const emitted: Array<Record<string, unknown>> = [];
    const p = await settled(
      cmdRemotePurge(nas, flags(true), {
        clock: { now: () => new Date(T0) },
        emit: (x) => void emitted.push(x),
        assemble: (c) => {
          assembled++;
          return purgeAssemblyOf(e.host)(c);
        },
      }),
    );
    expect(p).toMatchObject({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
      detail: { backend: 'nas' },
    });
    expect(assembled).toBe(0);
    expect(emitted).toEqual([]);
    const s = await settled(cmdRemoteStatus(nas, { host: e.host }));
    expect(s).toMatchObject({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
      detail: { backend: 'nas' },
    });
    expect(e.out.join('')).toBe('');
    expect(f.seen).toEqual([]);
  });
  it('cloudflare 经生产表(不注入):status --remote 读到实际状态;remote-purge 清到 purged,与假 cloudflare 一致', async () => {
    const f = seeded();
    const s = await status(f, { open: false });
    expect(s.r).toEqual({ ok: true, value: 0 });
    expect(JSON.parse(s.out)).toEqual(actual(f));
    const p = await purge(f, { open: false });
    expect(p.assembled).toBe(1);
    expect(p.r).toEqual({ ok: true, value: 0 });
    expect(actual(f)).toMatchObject({ purge: 'purged' });
  });
});

describe('装配:账号与管理凭证(零请求)', () => {
  const cases: Array<[string, Record<string, string>, string]> = [
    ['账号缺', { KW_CF_ADMIN: SYN.admin }, 'E_CONFIG_HALF'],
    [
      '账号形状不合',
      { KW_CF_ACCOUNT: SYN.account.toUpperCase(), KW_CF_ADMIN: SYN.admin },
      'E_CONFIG',
    ],
    ['管理凭证缺', { KW_CF_ACCOUNT: SYN.account }, 'E_BACKEND_CREDENTIAL'],
    ['管理凭证为空', { KW_CF_ACCOUNT: SYN.account, KW_CF_ADMIN: '' }, 'E_BACKEND_CREDENTIAL'],
    [
      '管理凭证带换行',
      { KW_CF_ACCOUNT: SYN.account, KW_CF_ADMIN: `${SYN.admin}\n` },
      'E_BACKEND_CREDENTIAL',
    ],
  ];
  for (const [name, env, code] of cases)
    it(`${name} -> ${code},清除与现列举都零请求`, async () => {
      const f = seeded();
      expect((await purge(f, { env })).r).toMatchObject({ ok: false, code });
      const s = await status(f, { env });
      expect(s.r).toMatchObject({ ok: false, code });
      expect(s.out).toBe('');
      expect(f.seen).toEqual([]);
    });
});

describe('清除端到端(假 cloudflare)', () => {
  it('声明停写 -> purged(0):两桶只剩保留键,令牌全部撤销,输出字段齐', async () => {
    const f = seeded({ files: 3, live: 2, dead: 1, stray: 2 });
    const owner = f.bytes(B, 'owner');
    const p = await purge(f);
    expect(p.r).toEqual({ ok: true, value: 0 });
    expect(p.emitted).toEqual([
      {
        purge: 'purged',
        revoked_at: new Date(T0).toISOString(),
        tokens_revoked: 2,
        deleted: 6 + 3 + 2,
        residue: 0,
        live_tokens: 0,
        writers: 'declared',
      },
    ]);
    expect(f.keys(B)).toEqual(['owner', 'revoked']);
    expect(f.keys(AB)).toEqual(['owner', 'tokens']);
    expect(f.bytes(B, 'owner')).toEqual(owner);
    expect(f.r2Requests()).toBeGreaterThan(0);
    // 平台核验只发一次(一次装配一次派生)
    expect(f.seen.filter((r) => r.host !== R2_HOST)).toHaveLength(1);
  });

  it('未声明停写 -> purge_pending(3):令牌与撤销记录写了,残留一个不删', async () => {
    const f = seeded({ files: 1, stray: 1 });
    const before = [...f.keys(B), ...f.keys(AB)];
    const p = await purge(f, { writersStopped: false });
    expect(p.r).toEqual({ ok: true, value: 3 });
    expect(p.emitted[0]).toMatchObject({ purge: 'purge_pending', deleted: 0, residue: 6 + 1 + 1 });
    expect([...f.keys(B), ...f.keys(AB)].sort()).toEqual([...before, 'revoked'].sort());
    expect(f.seen.filter((r) => r.method === 'DELETE')).toEqual([]);
    expect(actual(f)).toMatchObject({ live_tokens: 0 });
  });

  // MUTATION-ANCHOR(测试侧): M-RP-CF-BUCKETS
  it('owner 里的桶名与配置不符 -> E_STORE_CORRUPT{not_owned},零写零删', async () => {
    const f = seeded();
    const other = utf8(dec(ownerBytes()).replace(`"bucket":"${B}"`, '"bucket":"kw-other"'));
    f.put(B, 'owner', other);
    f.put(AB, 'owner', other);
    const p = await purge(f);
    expect(p.r).toMatchObject({
      ok: false,
      code: 'E_STORE_CORRUPT',
      detail: { reason: 'not_owned' },
    });
    expect(f.seen.filter((r) => r.method !== 'GET')).toEqual([]);
    expect(f.bytes(B, 'revoked')).toBeUndefined();
  });

  // MUTATION-ANCHOR(测试侧): M-OBJ-PURGE-KEY
  it('不能原样删除的残留键(含空段)-> remote-purge 每次报 E_STORE_CORRUPT{key_shape} 不出终态,不删它;status 报 purge_incomplete', async () => {
    const f = seeded({ files: 0, stray: 0 });
    f.put(B, 'releases/r1//x', utf8('x'));
    for (const now of [T0, T0 + HOUR]) {
      const p = await purge(f, { now });
      expect(p.r).toMatchObject({
        ok: false,
        code: 'E_STORE_CORRUPT',
        detail: { reason: 'key_shape' },
      });
      expect(p.emitted).toEqual([]);
    }
    expect(f.keys(B)).toContain('releases/r1//x');
    expect(f.seen.some((r) => r.method === 'DELETE' && r.path.includes('%2F%2F'))).toBe(false);
    expect(f.seen.some((r) => r.method === 'DELETE' && r.path.includes('r1//'))).toBe(false);
    const s = await status(f, { now: T0 + 2 * HOUR });
    expect(s.r).toEqual({ ok: true, value: 7 });
    expect(JSON.parse(s.out)).toMatchObject({ purge: 'purge_incomplete', residue: 1 });
  });

  it('端口错误不回显:错误里没有令牌值、派生签名值、令牌标识、账号与主机', async () => {
    const f = seeded();
    f.faults = ['before'];
    const p = await purge(f);
    expect(p.r).toMatchObject({ ok: false, code: 'E_BACKEND_IO' });
    const text = JSON.stringify(p.r);
    for (const v of [SYN.admin, sha256Hex(utf8(SYN.admin)), SYN.adminId, SYN.account, R2_HOST])
      expect(text.includes(v), v).toBe(false);
  });
});

describe('status --remote(cloudflare)', () => {
  // MUTATION-ANCHOR(测试侧): M-ST-CF-READONLY
  it('生产端口只有两个读方法', () => {
    const f = seeded();
    const e = cliEnv({ host: { env: ENV, objectSend: () => f.send } });
    const a = inspectAssemblyOf(e.host)(cfgOf());
    expect(Object.keys(a.port).sort()).toEqual(['countResidue', 'readRecords']);
    a.close();
    expect(f.seen).toEqual([]);
  });

  // MUTATION-ANCHOR(测试侧): M-ST-CF-GET-ONLY
  it('只读装配的发送端只认 GET:PUT / POST / DELETE 零发送即拒,GET 照常转发', async () => {
    const seen: string[] = [];
    const e = cliEnv({
      host: {
        env: ENV,
        objectSend: () => (req) => {
          seen.push(req.method);
          return Promise.resolve({ status: 200, headers: {}, body: new Uint8Array(0) });
        },
      },
    });
    const sends = cloudflareInspectSendsOf(e.host);
    const reqOf = (method: string) =>
      ({
        method,
        origin: ['https', R2_HOST].join('://'),
        path: `/${B}/k`,
        headers: {},
        body: new Uint8Array(0),
      }) as unknown as Parameters<typeof sends.r2>[0];
    for (const send of [sends.r2, sends.api] as const)
      for (const m of ['PUT', 'POST', 'DELETE', 'HEAD'])
        expect(await settled((send as typeof sends.r2)(reqOf(m))), m).toMatchObject({
          ok: false,
          code: 'E_INTERNAL',
        });
    expect(seen).toEqual([]);
    expect((await sends.r2(reqOf('GET'))).status).toBe(200);
    expect(seen).toEqual(['GET']);
  });

  it('未撤销 -> not_revoked(0);清除未完成 -> purge_incomplete(7);超过 24 小时 -> purge_overdue(7);清净 -> purged(0)', async () => {
    const f = seeded();
    let s = await status(f);
    expect(s.r).toEqual({ ok: true, value: 0 });
    expect(JSON.parse(s.out)).toEqual({ purge: 'not_revoked' });
    await purge(f, { writersStopped: false });
    s = await status(f, { now: T0 + HOUR });
    expect(s.r).toEqual({ ok: true, value: 7 });
    expect(JSON.parse(s.out)).toEqual(actual(f, T0 + HOUR));
    expect(JSON.parse(s.out)).toMatchObject({ purge: 'purge_incomplete' });
    s = await status(f, { now: T0 + 25 * HOUR });
    expect(s.r).toEqual({ ok: true, value: 7 });
    expect(JSON.parse(s.out)).toMatchObject({ purge: 'purge_overdue' });
    await purge(f, { now: T0 + 2 * HOUR });
    s = await status(f, { now: T0 + 25 * HOUR });
    expect(s.r).toEqual({ ok: true, value: 0 });
    expect(JSON.parse(s.out)).toEqual({
      purge: 'purged',
      revoked_at: new Date(T0).toISOString(),
      residue: 0,
      live_tokens: 0,
    });
  });

  it('管理凭证被平台拒 / 派生签名被拒 / 连不上 -> unreachable(7),不报无残留', async () => {
    const f = seeded();
    await purge(f, { writersStopped: false });
    // 核验被拒:令牌值换一个(形状合法)
    const wrong = { ...ENV, KW_CF_ADMIN: `Tk_${'y8'.repeat(20)}` };
    let s = await status(f, { env: wrong });
    expect(s.r).toEqual({ ok: true, value: 7 });
    expect(JSON.parse(s.out)).toEqual({ purge: 'unreachable' });
    // 核验通过但令牌已停用
    f.tokenStatus = 'disabled';
    s = await status(f);
    expect(JSON.parse(s.out)).toEqual({ purge: 'unreachable' });
    f.tokenStatus = 'active';
    // 核验通过、请求确实到了对象存储,但签名被拒
    f.rejectSignatures = true;
    const before = f.r2Requests();
    s = await status(f);
    expect(f.r2Requests()).toBeGreaterThan(before);
    expect(s.r).toEqual({ ok: true, value: 7 });
    expect(JSON.parse(s.out)).toEqual({ purge: 'unreachable' });
    f.rejectSignatures = false;
    // 对象存储断连
    f.faults = ['before'];
    s = await status(f);
    expect(s.r).toEqual({ ok: true, value: 7 });
    expect(JSON.parse(s.out)).toEqual({ purge: 'unreachable' });
  });

  // MUTATION-ANCHOR(测试侧): M-OBJ-LIST-CLOSED
  it('列举应答截断(含 IsTruncated=false、少了键、根元素不闭合)-> 清除不删、不报清净;status 报 unreachable', async () => {
    const f = seeded();
    await purge(f, { writersStopped: false });
    const residue = actual(f);
    f.truncatedLists = true;
    const p = await purge(f, { now: T0 + HOUR });
    expect(p.r).toMatchObject({
      ok: false,
      code: 'E_BACKEND_IO',
      detail: { reason: 'list_shape' },
    });
    expect(p.emitted).toEqual([]);
    expect(f.seen.filter((r) => r.method === 'DELETE')).toEqual([]);
    const s = await status(f);
    expect(s.r).toEqual({ ok: true, value: 7 });
    expect(JSON.parse(s.out)).toEqual({ purge: 'unreachable' });
    f.truncatedLists = false;
    expect(actual(f)).toEqual(residue);
  });
});

describe('属性:中断后续做收敛、幂等,读回与实际一致(fast-check)', () => {
  it('任意故障序列之后重跑:终态唯一,撤销记录是第一次写成的字节,再跑一次是空操作', async () => {
    const report = await fc.check(
      fc.asyncProperty(
        fc.record({
          files: fc.integer({ min: 0, max: 3 }),
          live: fc.integer({ min: 0, max: 3 }),
          dead: fc.integer({ min: 0, max: 2 }),
          stray: fc.integer({ min: 0, max: 2 }),
          faults: fc.array(fc.constantFrom<Fault>('none', 'before', 'after'), { maxLength: 20 }),
        }),
        async (p) => {
          const f = seeded(p);
          const owner = f.bytes(B, 'owner');
          const deadTokens = (
            JSON.parse(dec(f.bytes(AB, 'tokens'))) as {
              tokens: Array<Record<string, unknown>>;
            }
          ).tokens.filter((t) => Object.hasOwn(t, 'revoked_at'));
          f.faults = [...p.faults];
          let first: Uint8Array | undefined;
          let done = false;
          for (let run = 0; run <= p.faults.length + 1 && !done; run++) {
            const now = T0 + run * 60_000;
            const r = (await purge(f, { now })).r;
            first ??= f.bytes(B, 'revoked');
            // 每次之后(成功或中断)现列举,读回须与实际状态一致;读的时候不注入故障
            const pending = f.faults;
            f.faults = [];
            const s = await status(f, { now });
            expect(JSON.parse(s.out)).toEqual(actual(f, now));
            f.faults = pending;
            if (r.ok) {
              expect(r.value).toBe(0);
              done = true;
            } else expect(['E_BACKEND_IO', 'E_CAS_EXHAUSTED']).toContain(r.code);
          }
          expect(done).toBe(true);
          expect(f.keys(B)).toEqual(['owner', 'revoked']);
          expect(f.keys(AB)).toEqual(['owner', 'tokens']);
          expect(f.bytes(B, 'owner')).toEqual(owner);
          expect(f.bytes(AB, 'owner')).toEqual(owner);
          expect(f.bytes(B, 'revoked')).toEqual(first);
          const tokens = (
            JSON.parse(dec(f.bytes(AB, 'tokens'))) as {
              tokens: Array<Record<string, unknown>>;
            }
          ).tokens;
          expect(tokens).toHaveLength(p.live + p.dead);
          for (const t of tokens)
            expect(Object.hasOwn(t, 'revoked_at'), String(t['id'])).toBe(true);
          // 已撤销的令牌记录不改
          for (const d of deadTokens) expect(tokens).toContainEqual(d);
          // 再跑一次:空操作
          const again = await purge(f, { now: T0 + 999 * 60_000 });
          expect(again.r).toEqual({ ok: true, value: 0 });
          expect(again.emitted[0]).toMatchObject({
            purge: 'purged',
            deleted: 0,
            tokens_revoked: 0,
            revoked_at: (JSON.parse(dec(first)) as { at: string }).at,
          });
          expect(f.bytes(B, 'revoked')).toEqual(first);
        },
      ),
      { numRuns: 50 },
    );
    // 不用 fc.assert:它抛的是普通 Error,这里让属性失败以断言失败出现(报告全文在消息里)
    expect(report.failed, fc.defaultReportMessage(report)).toBe(false);
  }, 120_000);
});
