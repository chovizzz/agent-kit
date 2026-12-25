/**
 * KW6 6b3-3 `object-real`:撤销清除在真 R2 上(CONTRACT §20.13 第 11 条 RC12 的子集,§20.17、§20.18)。
 * 只在 `vitest.object-real.config.ts` 里跑;开关与凭证见 `env.ts`,本文件另要管理凭证(`KW_OBJ_REAL_ADMIN`)。
 *
 * 生产代码路径:管理凭证派生 S3 凭证(`object/cf-credentials.ts`,真平台核验接口)-> `object/s3-purge.ts`(真签名
 * DELETE / 列举 / 条件写)-> `object/purge.ts` -> `remote/purge.ts`(`cmdRemotePurge` / `cmdRemoteStatus`)。
 * 与生产装配的差别只有一层带前缀的视图(版本端 `<ns>v/`、授权桶 `<ns>a/`):测试桶是共用的,不能整桶清除。
 * 派生出的凭证是整账户 R2 读写,发送端外包两桶闸与命名空间闸(`purge-env.ts`)。
 *
 * 覆盖:未声明停写 -> purge_pending(3);删除中途中断后 status 读回 purge_incomplete;续做 -> purged(0),撤销记录
 * 是第一次写成的字节;再跑空操作;撤销后发布 / pull 的命名空间核对拒(E_REMOTE_REVOKED);清除后迟到写 -> 残留可见,
 * 超过 24 小时 purge_overdue;签名被拒 -> unreachable(不报无残留);错误不回显凭证。约 130 个请求。
 * 结束时删掉本次运行命名空间下两桶的全部键并复核为零;开始时用管理凭证清 24 小时前的旧命名空间(只在 `itest/` 下)。
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cmdRemotePurge, cmdRemoteStatus } from '../../src/cli/remote-purge.js';
import type { InspectAssembly, PurgeAssembly } from '../../src/cli/remote-purge.js';
import { VERIFY_MAX_BYTES, adminS3Pair, r2OriginOf } from '../../src/object/cf-credentials.js';
import type { S3Pair } from '../../src/object/cf-credentials.js';
import {
  HTTPS_SEND_DEFAULTS,
  createHttpsPurgeSend,
  createHttpsSend,
} from '../../src/object/https-send.js';
import type { PurgeHttpSend } from '../../src/object/https-send.js';
import { createObjectPurgePort } from '../../src/object/purge.js';
import { createObjectInitReader } from '../../src/object/release-source.js';
import { createS3PurgeStores } from '../../src/object/s3-purge.js';
import { createS3ObjectStore } from '../../src/object/s3.js';
import { checkInit } from '../../src/remote/resolve.js';
import type { InitWant } from '../../src/remote/resolve.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { sanitizeUnexpected } from '../object/primitives.js';
import {
  ObjectRealCleanupError,
  confirmCleanup,
  hookError,
  inflightTracker,
  prefixedStore,
  readObjectRealEnv,
  runNamespace,
  staleNamespaces,
  sweepPrefix,
} from './env.js';
import { apiGuard, nsGuard, prefixedPurgeStores, readAdminValue } from './purge-env.js';
import { realWorld } from './world.js';

const env = readObjectRealEnv(process.env);
const DAY_MS = 24 * 60 * 60 * 1000;
const HOOK_TIMEOUT_MS = 600_000;
const CLEANUP_DEADLINE_MS = 540_000;
/** 有结局不确定的写时,清理的复查轮数与间隔(与 `primitives.test.ts` 同口径)。 */
const CLEANUP_RECHECKS = 3;
const CLEANUP_WAIT_MS = 20_000;
const clock = { now: () => new Date() };

if (env.kind === 'off') {
  describe.skip('object-real 撤销清除(KW_OBJ_REAL 未开启:整套跳过,零请求)', () => {
    it('RC12 子集', () => undefined);
  });
} else {
  const cfg = env;
  const admin = readAdminValue(process.env);
  const ns = runNamespace(new Date(), randomBytes(4).toString('hex'));
  const buckets = [cfg.bucket, cfg.authBucket];
  let requests = 0;
  /** 用例发出的写(PUT / DELETE)里结局不确定的个数(抛错、409、5xx):清理据此复查。 */
  let uncertain = 0;
  /** 用例侧的在途登记:清理前先封口(之后零发送即拒)再等已发出的收敛,超时用例的迟到调用不会与清扫交错。 */
  const inflight = inflightTracker();
  /** 每个用例之间的中断开关:剩几次 DELETE 之后零发送拒(模拟进程在删除中途退出)。 */
  let cutAfterDeletes = Infinity;
  const counted =
    (s: PurgeHttpSend): PurgeHttpSend =>
    (req) => {
      if (req.method === 'DELETE' && cutAfterDeletes-- <= 0)
        return Promise.reject(new Error('PURGE_TEST_CUT'));
      requests++;
      return s(req);
    };
  const tracked =
    (s: PurgeHttpSend): PurgeHttpSend =>
    (req) =>
      inflight.track(async () => {
        const write = req.method !== 'GET';
        try {
          const r = await s(req);
          if (write && (r.status === 409 || r.status >= 500)) uncertain++;
          return r;
        } catch (e) {
          if (write) uncertain++;
          throw e;
        }
      });
  const purgeSend = createHttpsPurgeSend();
  const runSend = tracked(
    counted(nsGuard(purgeSend, { origin: cfg.origin, buckets, scope: { kind: 'run', ns } })),
  );
  const sweepSend = counted(
    nsGuard(purgeSend, { origin: cfg.origin, buckets, scope: { kind: 'any-run' } }),
  );
  const apiSend = apiGuard(
    createHttpsSend({ ...HTTPS_SEND_DEFAULTS, maxResponseBytes: VERIFY_MAX_BYTES }),
    cfg.account,
  );
  /** 生产派生(真平台核验接口);一次运行只核验一次。 */
  const derive = adminS3Pair({ adminValue: admin, account: cfg.account, send: apiSend });
  const raw = createS3PurgeStores(
    { origin: r2OriginOf(cfg.account), bucket: cfg.bucket, credential: derive },
    { send: runSend, clock },
  );
  const sweepRaw = createS3PurgeStores(
    { origin: r2OriginOf(cfg.account), bucket: cfg.bucket, credential: derive },
    { send: sweepSend, clock },
  );
  const views = prefixedPurgeStores(raw, ns);
  const w = realWorld(cfg);
  /** 发布者视图(版本桶,`<ns>v/`):种子与迟到写用发布者凭证。 */
  const publisher = inflight.wrap(prefixedStore(w.publisherVersions(), `${ns}v/`));
  const want: InitWant = {
    project: 'demo',
    corpusClass: 'fixture',
    backend: 'cloudflare',
    buckets: { bucket: cfg.bucket, authBucket: cfg.authBucket },
  };
  const ownerBytes = utf8(
    canonicalJson({
      auth_bucket: cfg.authBucket,
      bucket: cfg.bucket,
      corpus_class: 'fixture',
      project: 'demo',
      proto: 1,
      v: 1,
    }),
  );
  const purgeCfg = {
    project: { name: 'demo', corpus: 'fixture' },
    storage: { backend: 'cloudflare' },
  } as unknown as Parameters<typeof cmdRemotePurge>[0];
  const assemble: PurgeAssembly = () => ({
    port: createObjectPurgePort(views),
    want,
    close: () => undefined,
  });
  const inspectWith =
    (v: typeof views): InspectAssembly =>
    () => {
      const p = createObjectPurgePort(v);
      return {
        port: { readRecords: () => p.readRecords(), countResidue: () => p.countResidue() },
        want,
        close: () => undefined,
      };
    };
  const OPEN = ['cloudflare'] as const;
  /** 不得出现在任何错误文本里的值。 */
  const secretsOf = async (): Promise<string[]> => {
    const pair = Object.values(await credential()) as string[];
    return [...cfg.secrets, admin, sha256Hex(utf8(admin)), ...pair];
  };
  /** 只向断言传布尔值:失败报告里不出现任何一个值。`extra` 是用例自己造出的敏感值。 */
  const noEcho = async (x: unknown, extra: readonly string[] = []): Promise<void> => {
    const text = [JSON.stringify(x), String((x as { message?: unknown })?.message)].join('\n');
    const leaked = [...(await secretsOf()), ...extra].filter((v) => text.includes(v)).length;
    expect(leaked).toBe(0);
  };

  async function runPurgeCmd(writersStopped: boolean, now = new Date()) {
    const emitted: Array<Record<string, unknown>> = [];
    try {
      const code = await cmdRemotePurge(
        purgeCfg,
        { confirm: 'demo', writersStopped },
        {
          clock: { now: () => now },
          emit: (f) => void emitted.push(f),
          openBackends: OPEN,
          assemble,
        },
      );
      return { ok: true as const, code, out: emitted[0] };
    } catch (e) {
      await noEcho(e);
      return { ok: false as const, code: (e as { code?: string }).code, out: undefined };
    }
  }
  async function statusCmd(o: { now?: Date; v?: typeof views } = {}) {
    const out: string[] = [];
    const code = await cmdRemoteStatus(
      purgeCfg as unknown as Parameters<typeof cmdRemoteStatus>[0],
      {
        host: {
          clock: { now: () => o.now ?? new Date() },
          stdout: (t: string) => void out.push(t),
        } as unknown as Parameters<typeof cmdRemoteStatus>[1]['host'],
        openBackends: OPEN,
        assemble: inspectWith(o.v ?? views),
      },
    );
    return { code, out: JSON.parse(out.join('')) as Record<string, unknown> };
  }
  const step = (name: string): void => console.log(`PURGE-STEP ${name} requests=${requests}`);

  /** 清扫一个运行命名空间(两桶,管理凭证);返回列到与删后仍在的键数。 */
  const sweep = (prefix: string, signal: AbortSignal) =>
    sweepPrefix(
      prefix,
      [sweepRaw.versions, sweepRaw.auth].map((s) => ({
        list: (p: string) => s.list(p),
        async remove(k: string) {
          await s.remove(k);
          return true;
        },
      })),
      { signal, concurrency: 4 },
    );
  const hookSafe =
    (stage: 'stale' | 'run', f: (signal: AbortSignal) => Promise<void>) =>
    async (): Promise<void> => {
      const signal = AbortSignal.timeout(CLEANUP_DEADLINE_MS);
      try {
        await f(signal);
      } catch (e) {
        throw hookError(e, (x) => sanitizeUnexpected(x), { signal, stage });
      }
    };

  beforeAll(
    hookSafe('stale', async (signal) => {
      const old = staleNamespaces(
        [...(await sweepRaw.versions.list('itest/')), ...(await sweepRaw.auth.list('itest/'))],
        new Date(),
        DAY_MS,
      );
      let left = 0;
      for (const p of old) left += (await sweep(p, signal)).left;
      console.log(`PURGE-STALE namespaces=${old.length} left=${left} requests=${requests}`);
      if (left > 0) throw new ObjectRealCleanupError('stale', left);
    }),
    HOOK_TIMEOUT_MS,
  );

  afterAll(
    hookSafe('run', async (signal) => {
      cutAfterDeletes = Infinity;
      // 先封口再等用例侧在途请求收敛,然后清扫;有结局不确定的写(本用例的与发布者的)时有界复查
      inflight.close();
      await inflight.drain();
      const pending = (): number => uncertain + w.uncertainWrites();
      const v = await confirmCleanup({
        sweep: () => sweep(ns, signal),
        uncertainWrites: pending,
        rechecks: CLEANUP_RECHECKS,
        waitMs: CLEANUP_WAIT_MS,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        signal,
      });
      console.log(
        `PURGE-CLEANUP ${v.status} ns=${ns} uncertain_writes=${pending()} rechecks=${v.rechecks} late_found=${v.lateFound} left=${v.left} requests=${requests}`,
      );
      if (v.left > 0) throw new ObjectRealCleanupError('run', v.left);
    }),
    HOOK_TIMEOUT_MS,
  );

  describe('object-real 撤销清除(RC12 子集)', () => {
    let first: Uint8Array | undefined;

    it('派生:端点只由账号推出;管理凭证经真平台核验派生出 32 / 64 位小写十六进制的一对', async () => {
      // 只向断言传布尔值:端点含账号,派生值可直接签名,失败报告里都不能出现
      expect(r2OriginOf(cfg.account) === cfg.origin).toBe(true);
      const pair: S3Pair = await credential();
      const [id, value] = Object.values(pair) as [string, string];
      expect(/^[0-9a-f]{32}$/.test(id)).toBe(true);
      expect(value === sha256Hex(utf8(admin))).toBe(true);
      step('derive');
    });

    it('种子:两桶 owner、令牌记录(2 条未撤销、1 条已撤销)、版本端 8 个残留、授权桶 1 个多余键', async () => {
      for (const k of [
        'owner',
        'current',
        'initialized',
        'alloc',
        'ready',
        'claims/r1',
        'releases/r1/a.md',
        'releases/r1/RELEASE.json',
        'probe/n1',
      ])
        expect((await publisher.createIfAbsent(k, k === 'owner' ? ownerBytes : utf8(k))).fact).toBe(
          'applied',
        );
      const authStore = prefixedStore(
        createS3ObjectStore(
          { origin: cfg.origin, bucket: cfg.authBucket, region: 'auto', ...(await credential()) },
          { send: runSend, clock },
        ),
        `${ns}a/`,
      );
      const tokens = utf8(
        canonicalJson({
          v: 1,
          tokens: [
            { id: 't1', scope: 'read' },
            { id: 't2', scope: 'read' },
            { id: 't3', scope: 'read', revoked_at: '2026-01-01T00:00:00.000Z' },
          ],
        }),
      );
      for (const [k, b] of [
        ['owner', ownerBytes],
        ['tokens', tokens],
        ['stray', utf8('s')],
      ] as const)
        expect((await authStore.createIfAbsent(k, b)).fact).toBe('applied');
      const s = await statusCmd();
      expect(s).toEqual({ code: 0, out: { purge: 'not_revoked' } });
      step('seed');
    });

    it('未声明停写 -> purge_pending(3):令牌撤销、撤销记录写成,一个残留都不删', async () => {
      const r = await runPurgeCmd(false);
      expect(r).toMatchObject({ ok: true, code: 3 });
      expect(r.out).toMatchObject({
        purge: 'purge_pending',
        tokens_revoked: 2,
        deleted: 0,
        residue: 9,
        live_tokens: 0,
        writers: 'undeclared',
      });
      first = (await views.versions.get('revoked'))?.bytes;
      expect(first).toBeDefined();
      step('pending');
    });

    it('撤销后共用的命名空间核对(checkInit,发布与 pull 都经它)读回真 R2 上的撤销记录即拒:E_REMOTE_REVOKED', async () => {
      let code: unknown;
      try {
        await checkInit(await createObjectInitReader(publisher).readInit(), want);
      } catch (e) {
        code = (e as { code?: unknown }).code;
      }
      expect(code).toBe('E_REMOTE_REVOKED');
      step('revoked_gate');
    });

    it('删除中途中断(3 个删除之后进程退出)-> 端口错误;status 读回 purge_incomplete(7),残留数与实际一致', async () => {
      cutAfterDeletes = 3;
      const r = await runPurgeCmd(true);
      cutAfterDeletes = Infinity;
      expect(r).toMatchObject({ ok: false, code: 'E_BACKEND_IO' });
      const s = await statusCmd();
      expect(s.code).toBe(7);
      expect(s.out).toMatchObject({ purge: 'purge_incomplete', residue: 6, live_tokens: 0 });
      expect((await views.versions.get('revoked'))?.bytes).toEqual(first);
      step('interrupted');
    });

    it('续做 -> purged(0):两桶只剩保留键,撤销记录是第一次写成的字节;再跑一次是空操作', async () => {
      const r = await runPurgeCmd(true);
      expect(r).toMatchObject({ ok: true, code: 0 });
      expect(r.out).toMatchObject({ purge: 'purged', deleted: 6, residue: 0, live_tokens: 0 });
      expect([...(await views.versions.list(''))].sort()).toEqual(['owner', 'revoked']);
      expect([...(await views.auth.list(''))].sort()).toEqual(['owner', 'tokens']);
      expect((await views.versions.get('revoked'))?.bytes).toEqual(first);
      expect((await views.versions.get('owner'))?.bytes).toEqual(ownerBytes);
      const again = await runPurgeCmd(true);
      expect(again).toMatchObject({ ok: true, code: 0 });
      expect(again.out).toMatchObject({ purge: 'purged', deleted: 0, tokens_revoked: 0 });
      expect(again.out?.['revoked_at']).toBe(
        (JSON.parse(new TextDecoder().decode(first)) as { at: string }).at,
      );
      const s = await statusCmd();
      expect(s.code).toBe(0);
      expect(s.out).toMatchObject({ purge: 'purged', residue: 0, live_tokens: 0 });
      step('purged');
    });

    it('清除后迟到写(发布者凭证未撤销)-> 残留可见 purge_incomplete(7);超过 24 小时 purge_overdue(7)', async () => {
      expect((await publisher.createIfAbsent('releases/r2/late.md', utf8('late'))).fact).toBe(
        'applied',
      );
      const s = await statusCmd();
      expect(s.code).toBe(7);
      expect(s.out).toMatchObject({ purge: 'purge_incomplete', residue: 1 });
      const later = await statusCmd({ now: new Date(Date.now() + 25 * 60 * 60 * 1000) });
      expect(later.code).toBe(7);
      expect(later.out).toMatchObject({ purge: 'purge_overdue', residue: 1 });
      step('late');
    });

    it('签名被平台拒(派生签名值改一位)-> unreachable(7),不报无残留;错误不回显', async () => {
      const [id, value] = Object.values(await credential()) as [string, string];
      const badValue = `${value.slice(0, -1)}${value.endsWith('0') ? '1' : '0'}`;
      const bad = prefixedPurgeStores(
        createS3PurgeStores(
          {
            origin: cfg.origin,
            bucket: cfg.bucket,
            credential: async () =>
              ({ ['accessKey' + 'Id']: id, ['secretAccess' + 'Key']: badValue }) as S3Pair,
          },
          { send: runSend, clock },
        ),
        ns,
      );
      let readErr: unknown;
      try {
        await bad.versions.get('owner');
      } catch (e) {
        readErr = e;
      }
      await noEcho(readErr, [badValue]);
      expect(readErr).toMatchObject({ code: 'E_BACKEND_IO', detail: { reason: 'auth' } });
      const s = await statusCmd({ v: bad });
      expect(s).toEqual({ code: 7, out: { purge: 'unreachable' } });
      step('unreachable');
    });
  });
}
