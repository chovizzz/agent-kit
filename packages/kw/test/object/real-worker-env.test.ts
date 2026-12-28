/**
 * KW6 6b3-5 `object-real` Worker 用例的边界(`test/object-real/worker-env.ts`,纯函数):开关与凭证闸、平台 API /
 * S3 / Worker 调用三道闸、有上限的轮询。离线,零网络;发送端是计数假件。
 */
import { describe, expect, it } from 'vitest';
import type { AdminHttpRequest, PurgeHttpRequest } from '../../src/object/https-send.js';
import type { HttpResponse } from '../../src/object/s3.js';
import { KwError } from '../../src/ports/errors.js';
import { ObjectRealConfigError } from '../object-real/env.js';
import type { ObjectRealOn } from '../object-real/env.js';
import {
  CLEANUP_LIMITS,
  WK,
  WK_VARS,
  apiAllowed,
  apiGuardAdmin,
  apiGuardDelete,
  assertSceneClean,
  cleanupScene,
  isFault,
  mkBucketName,
  pollUntil,
  readWorkerRealEnv,
  s3GuardWk,
  sceneLine,
  workerGuard,
  workerOrigin,
} from '../object-real/worker-env.js';
import type { ScenePorts } from '../object-real/worker-env.js';

const SCHEME = ['https', ''].join(':');
const ACCOUNT = 'a1'.repeat(16);
const API = `${SCHEME}//api.cloudflare.com`;
const R2 = `${SCHEME}//${ACCOUNT}.r2.cloudflarestorage.com`;
const BASE = `/client/v4/accounts/${ACCOUNT}`;
const ADMIN_VAR = 'KW_OBJ_REAL_ADMIN';
const ADMIN = `Tk_${'x9'.repeat(20)}`;
const RID = 'c4'.repeat(16);
const RVAL = 'e5'.repeat(32);
const ON = {
  kind: 'on',
  origin: R2,
  bucket: 'kw-itest',
  authBucket: 'kw-itest-auth',
  account: ACCOUNT,
  publish: { id: '1'.repeat(32), value: '2'.repeat(64) },
  read: { id: '3'.repeat(32), value: '4'.repeat(64) },
  pull: { id: '5'.repeat(32), value: '6'.repeat(64) },
  secrets: ['planted-base'],
} as const satisfies ObjectRealOn;

const envOn = (over: Record<string, string | undefined> = {}) => ({
  [WK_VARS.switch]: '1',
  [ADMIN_VAR]: ADMIN,
  [WK_VARS.readId]: RID,
  [WK_VARS.readValue]: RVAL,
  ...over,
});

/** 断言 `f` 抛配置错误(没抛是断言失败),交回该错误供核对错误名与变量名清单。 */
function caught(f: () => unknown): ObjectRealConfigError {
  let thrown: unknown;
  expect(() => {
    try {
      f();
    } catch (e) {
      thrown = e;
      throw e;
    }
  }).toThrow(ObjectRealConfigError);
  return thrown as ObjectRealConfigError;
}

const req = (
  method: string,
  path: string,
  o: { origin?: string; host?: string; body?: string } = {},
) => ({
  method,
  origin: o.origin ?? API,
  path,
  headers: { host: o.host ?? 'api.cloudflare.com' },
  body: new TextEncoder().encode(o.body ?? ''),
});

function counting() {
  const seen: string[] = [];
  const send = async (r: { method: string; path: string }): Promise<HttpResponse> => {
    seen.push(`${r.method} ${r.path}`);
    return { status: 200, headers: {}, body: new Uint8Array(0) };
  };
  return { seen, send };
}

async function refused(p: Promise<unknown>): Promise<boolean> {
  try {
    await p;
    return false;
  } catch (e) {
    return e instanceof KwError && e.detail['reason'] === 'object_real_guard';
  }
}

describe('object-real Worker 用例的边界(6b3-5)', () => {
  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-SWITCH
  it('开关:基础开关关或本开关未设 / 为空 -> off;不是 1 -> 加载即抛', () => {
    expect(readWorkerRealEnv(envOn(), { kind: 'off' })).toEqual({ kind: 'off' });
    expect(readWorkerRealEnv(envOn({ [WK_VARS.switch]: undefined }), ON)).toEqual({ kind: 'off' });
    expect(readWorkerRealEnv(envOn({ [WK_VARS.switch]: '' }), ON)).toEqual({ kind: 'off' });
    const e = caught(() => readWorkerRealEnv(envOn({ [WK_VARS.switch]: 'yes' }), ON));
    expect([e.reason, e.names]).toEqual(['switch_value', [WK_VARS.switch]]);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-CRED-SHAPE
  it('开着时管理凭证与只读凭证必填、形状须合;消息只列变量名,不带值', () => {
    const a = caught(() => readWorkerRealEnv(envOn({ [ADMIN_VAR]: '' }), ON));
    expect([a.reason, a.names]).toEqual(['missing', [ADMIN_VAR]]);
    const m = caught(() => readWorkerRealEnv(envOn({ [WK_VARS.readValue]: undefined }), ON));
    expect([m.reason, m.names]).toEqual(['missing', [WK_VARS.readValue]]);
    const bad = caught(() =>
      readWorkerRealEnv(
        envOn({ [WK_VARS.readId]: `${RID} `, [WK_VARS.readValue]: RVAL.toUpperCase() }),
        ON,
      ),
    );
    expect([bad.reason, bad.names]).toEqual([
      'credential_shape',
      [WK_VARS.readId, WK_VARS.readValue],
    ]);
    expect(String(bad)).not.toContain(RID);
    const ok = readWorkerRealEnv(envOn(), ON);
    expect(ok.kind).toBe('on');
    if (ok.kind === 'on') {
      expect(ok.read).toEqual({ id: RID, value: RVAL });
      expect(ok.secrets).toEqual(['planted-base', ADMIN, RID, RVAL]);
    }
  });

  it('资源名固定、带 kw-itest 前缀;探测桶名只认 8 位十六进制', () => {
    for (const n of [WK.bucket, WK.authBucket, WK.worker])
      expect(n.startsWith('kw-itest')).toBe(true);
    expect(WK.authBucket).toBe(`${WK.bucket}-auth`);
    expect(mkBucketName('0a1b2c3d')).toBe('kw-itest-mk-0a1b2c3d');
    expect(() => mkBucketName('0A1B2C3D')).toThrow(KwError);
    expect(() => mkBucketName('x')).toThrow(KwError);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-API-GUARD
  it('平台 API 闸:只放行本用例的方法与路径;别的桶、别的 Worker、别的账号、删 Worker 桶都零发送拒', async () => {
    const allowed = [
      req('GET', `${BASE}/tokens/verify`),
      req('GET', '/client/v4/user/tokens/verify'),
      req('GET', `${BASE}/r2/buckets/${WK.bucket}`),
      req('GET', `${BASE}/r2/buckets/${WK.authBucket}/domains/managed`),
      req('GET', `${BASE}/r2/buckets/kw-itest-mk-0a1b2c3d/domains/custom`),
      req('DELETE', `${BASE}/r2/buckets/kw-itest-mk-0a1b2c3d`),
      req('POST', `${BASE}/r2/buckets`, { body: JSON.stringify({ name: WK.bucket }) }),
      req('GET', `${BASE}/r2/buckets?name_contains=kw-itest-mk-&per_page=100`),
      req('GET', `${BASE}/workers/scripts/${WK.worker}/settings`),
      req('PUT', `${BASE}/workers/scripts/${WK.worker}`),
      req('DELETE', `${BASE}/workers/scripts/${WK.worker}`),
      req('POST', `${BASE}/workers/scripts/${WK.worker}/subdomain`),
      req('GET', `${BASE}/workers/scripts/${WK.worker}/subdomain`),
      req('GET', `${BASE}/workers/subdomain`),
    ];
    for (const r of allowed) expect(apiAllowed(ACCOUNT, r), `${r.method} ${r.path}`).toBe(true);
    const other = 'b2'.repeat(16);
    const denied = [
      req('GET', `${BASE}/r2/buckets/kw-itest`),
      req('GET', `${BASE}/r2/buckets/kw-prod`),
      req('GET', `${BASE}/r2/buckets/kw-itest-wkx`),
      req('GET', `${BASE}/r2/buckets/kw-itest-mk-zz`),
      req('DELETE', `${BASE}/r2/buckets/${WK.bucket}`),
      req('DELETE', `${BASE}/r2/buckets/${WK.authBucket}`),
      req('DELETE', `${BASE}/r2/buckets/kw-itest-mk-0a1b2c3d/domains/managed`),
      req('POST', `${BASE}/r2/buckets`, { body: JSON.stringify({ name: 'kw-prod' }) }),
      req('POST', `${BASE}/r2/buckets`, { body: JSON.stringify({ name: WK.bucket, x: 1 }) }),
      req('POST', `${BASE}/r2/buckets`, { body: '{' }),
      req('GET', `${BASE}/r2/buckets`),
      req('PUT', `${BASE}/workers/scripts/kw-prod-query`),
      req('DELETE', `${BASE}/workers/scripts/kw-prod-query`),
      req('GET', `/client/v4/accounts/${other}/workers/subdomain`),
      req('GET', `${BASE}/workers/subdomain`, { origin: R2 }),
      req('GET', `${BASE}/workers/subdomain`, { host: 'evil.example.invalid' }),
      req('PUT', `${BASE}/workers/subdomain`),
      req('GET', `${BASE}/workers/scripts/kw-prod-query/subdomain`),
      req('POST', `${BASE}/workers/scripts/kw-prod-query/subdomain`),
    ];
    for (const r of denied) expect(apiAllowed(ACCOUNT, r), `${r.method} ${r.path}`).toBe(false);

    const c = counting();
    const g = apiGuardAdmin(c.send, ACCOUNT);
    expect(
      await refused(g(req('PUT', `${BASE}/workers/scripts/kw-prod-query`) as AdminHttpRequest)),
    ).toBe(true);
    expect(c.seen).toEqual([]);
    await g(req('GET', `${BASE}/workers/subdomain`) as AdminHttpRequest);
    expect(c.seen).toHaveLength(1);

    const d = counting();
    const gd = apiGuardDelete(d.send, ACCOUNT);
    expect(
      await refused(gd(req('PUT', `${BASE}/workers/scripts/${WK.worker}`) as PurgeHttpRequest)),
    ).toBe(true);
    expect(
      await refused(gd(req('DELETE', `${BASE}/r2/buckets/${WK.bucket}`) as PurgeHttpRequest)),
    ).toBe(true);
    expect(d.seen).toEqual([]);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-S3-GUARD
  it('S3 闸:只两个 Worker 桶、配置端点;列举只认三个参数;根路径与别的桶零发送拒', async () => {
    const c = counting();
    const g = s3GuardWk(c.send, R2);
    const s3 = (method: string, path: string, origin = R2) =>
      g({ method, origin, path, headers: {}, body: new Uint8Array(0) } as PurgeHttpRequest);
    for (const [m, p] of [
      ['GET', `/${WK.bucket}/owner`],
      ['DELETE', `/${WK.authBucket}/tokens`],
      ['GET', `/${WK.bucket}?list-type=2&prefix=`],
      ['GET', `/${WK.bucket}?list-type=2&prefix=&continuation-token=x`],
    ] as const)
      expect(await refused(s3(m, p)), `${m} ${p}`).toBe(false);
    const n = c.seen.length;
    for (const [m, p, o] of [
      ['GET', '/kw-itest/owner', R2],
      ['GET', '/', R2],
      ['GET', `/${WK.bucket}?list-type=2&delete=1`, R2],
      ['DELETE', `/${WK.bucket}?list-type=2`, R2],
      ['GET', `/${WK.bucket}`, R2],
      ['GET', `/${WK.bucket}/owner`, `${SCHEME}//other.example.invalid`],
    ] as const)
      expect(await refused(s3(m, p, o)), `${m} ${p}`).toBe(true);
    expect(c.seen).toHaveLength(n);
  });

  it('Worker 调用闸:只这一个 origin 的 /mcp;子域不合文法即抛', async () => {
    expect(() => workerOrigin('Bad_Sub')).toThrow(KwError);
    expect(() => workerOrigin('')).toThrow(KwError);
    const o = workerOrigin('sub1');
    expect(o).toBe(`${SCHEME}//${WK.worker}.sub1.workers.dev`);
    const c = counting();
    const g = workerGuard(c.send, o);
    const call = (origin: string, path: string) =>
      g({ method: 'POST', origin, path, headers: {}, body: new Uint8Array(0) });
    expect(await refused(call(o, '/mcp'))).toBe(false);
    expect(await refused(call(o, '/mcp?probe=1'))).toBe(false);
    expect(await refused(call(o, '/other'))).toBe(true);
    expect(await refused(call(workerOrigin('sub2'), '/mcp'))).toBe(true);
    expect(c.seen).toHaveLength(2);
  });

  it('故障判定:5xx、网络错算;闸的拒绝(KwError)与 4xx 不算', () => {
    expect(isFault({ status: 503 })).toBe(true);
    expect(isFault({ status: 403 })).toBe(false);
    expect(isFault({ error: new Error('net') })).toBe(true);
    expect(isFault({ error: new KwError('E_INTERNAL', { reason: 'object_real_guard' }) })).toBe(
      false,
    );
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-POLL-BOUND
  it('有上限的轮询:到次数或到时停,探测抛错计数,成立时报距开始的毫秒数', async () => {
    let t = 0;
    const now = () => t;
    let calls = 0;
    const never = await pollUntil({
      maxTries: 5,
      deadlineMs: 1_000_000,
      now,
      probe: async () => {
        calls++;
        t += 10;
        if (calls % 2 === 0) throw new Error('x');
        return false;
      },
    });
    expect(never).toEqual({ ms: null, tries: 5, errors: 2 });
    t = 0;
    const late = await pollUntil({
      maxTries: 1000,
      deadlineMs: 35,
      now,
      probe: async () => ((t += 10), false),
    });
    expect([late.ms, late.tries]).toEqual([null, 4]);
    t = 0;
    let n = 0;
    const hit = await pollUntil({
      maxTries: 10,
      deadlineMs: 1000,
      now,
      probe: async () => ((t += 7), ++n === 3),
    });
    expect(hit).toEqual({ ms: 21, tries: 3, errors: 0 });
  });
});

/** 内存里的现场;`over` 换掉个别动作造故障。`calls` 记每次动作。 */
function scene(over: (s: ScenePorts) => Partial<ScenePorts> = () => ({})) {
  const state = {
    worker: true,
    keys: new Map<string, Set<string>>([
      [WK.bucket, new Set(['owner', 'alloc', 'ready', 'current', 'itest/x/y'])],
      [WK.authBucket, new Set(['owner', 'tokens'])],
    ]),
    probes: new Set(['kw-itest-mk-0a1b2c3d']),
  };
  const calls: string[] = [];
  const real: ScenePorts = {
    deleteWorker: async () => {
      const had = state.worker;
      state.worker = false;
      return had ? 200 : 404;
    },
    workerStatus: async () => (state.worker ? 200 : 404),
    listKeys: async (b) => [...(state.keys.get(b) ?? [])],
    deleteKey: async (b, k) => (state.keys.get(b)?.delete(k), 204),
    listProbeBuckets: async () => [...state.probes],
    deleteProbeBucket: async (n) => (state.probes.delete(n), 200),
  };
  const merged = { ...real, ...over(real) };
  const ports: ScenePorts = {
    deleteWorker: () => (calls.push('deleteWorker'), merged.deleteWorker()),
    workerStatus: () => (calls.push('workerStatus'), merged.workerStatus()),
    listKeys: (b) => (calls.push(`listKeys ${b}`), merged.listKeys(b)),
    deleteKey: (b, k) => (calls.push(`deleteKey ${b}/${k}`), merged.deleteKey(b, k)),
    listProbeBuckets: () => (calls.push('listProbeBuckets'), merged.listProbeBuckets()),
    deleteProbeBucket: (n) => (calls.push(`deleteProbeBucket ${n}`), merged.deleteProbeBucket(n)),
  };
  return { state, calls, ports };
}
const times = (calls: readonly string[], c: string): number => calls.filter((x) => x === c).length;
const down = async (): Promise<never> => {
  throw new Error('net');
};
const still = (): number => 0;

describe('object-real Worker 用例的现场清理(6b3-5)', () => {
  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-CLEANUP-ALL
  it('清掉 Worker、两桶全部对象(含桶根键)与探测桶,只碰这两个桶', async () => {
    const s = scene();
    const r = await cleanupScene(s.ports, still);
    expect(r).toEqual({ keysLeft: 0, workerPresent: false, probesLeft: 0, unknown: [] });
    expect([s.state.worker, s.state.probes.size]).toEqual([false, 0]);
    expect([...s.state.keys.values()].map((k) => k.size)).toEqual([0, 0]);
    const listed = s.calls.filter((c) => c.startsWith('listKeys ')).map((c) => c.split(' ')[1]);
    expect([...new Set(listed)]).toEqual([WK.bucket, WK.authBucket]);
    expect(() => assertSceneClean(r)).not.toThrow();
    expect(sceneLine(r)).toBe('keys_left=0 worker_present=false mk_buckets_left=0');
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-CLEANUP-ALL
  it('删除一直失败:每项至多 3 次,不挡后面的项,残留判失败并点名', async () => {
    const s = scene(() => ({
      deleteWorker: down,
      deleteKey: async () => 500,
    }));
    const r = await cleanupScene(s.ports, still);
    expect(times(s.calls, 'deleteWorker')).toBe(CLEANUP_LIMITS.tries);
    expect(times(s.calls, `deleteKey ${WK.authBucket}/tokens`)).toBe(CLEANUP_LIMITS.tries);
    expect(s.state.probes.size).toBe(0);
    expect(r).toEqual({ keysLeft: 7, workerPresent: true, probesLeft: 0, unknown: [] });
    expect(() => assertSceneClean(r)).toThrow('residue=[keys,worker] unknown=[]');
  });

  it('删除前两次失败、第三次成功:算清掉', async () => {
    let n = 0;
    const s = scene((real) => ({
      deleteWorker: async () => (++n < CLEANUP_LIMITS.tries ? down() : real.deleteWorker()),
    }));
    const r = await cleanupScene(s.ports, still);
    expect(r.workerPresent).toBe(false);
    expect(() => assertSceneClean(r)).not.toThrow();
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-CLEANUP-UNKNOWN-FAILS
  it.each([
    [
      '授权桶列举失败',
      (real: ScenePorts): Partial<ScenePorts> => ({
        listKeys: async (b) => (b === WK.authBucket ? down() : real.listKeys(b)),
      }),
      `keys:${WK.authBucket}`,
    ],
    ['读 Worker 设置网络失败', (): Partial<ScenePorts> => ({ workerStatus: down }), 'worker'],
    [
      '读 Worker 设置应答 500',
      (): Partial<ScenePorts> => ({ workerStatus: async () => 500 }),
      'worker',
    ],
    ['探测桶列举失败', (): Partial<ScenePorts> => ({ listProbeBuckets: down }), 'mk_buckets'],
  ])('查不到(%s):判失败并打印是哪一项', async (_n, over, item) => {
    const s = scene(over);
    const r = await cleanupScene(s.ports, still);
    expect(r.unknown).toEqual([item]);
    expect(() => assertSceneClean(r)).toThrow(`unknown=[${item}]`);
  });

  it('时间用完:不再删,复核仍各查一次,判失败', async () => {
    let t = 0;
    const s = scene();
    const r = await cleanupScene(s.ports, () => (t += CLEANUP_LIMITS.budgetMs));
    expect(s.calls.filter((c) => c.startsWith('delete'))).toEqual([]);
    expect(times(s.calls, 'workerStatus')).toBe(1);
    expect(r).toEqual({ keysLeft: 7, workerPresent: true, probesLeft: 1, unknown: [] });
    expect(() => assertSceneClean(r)).toThrow('residue=[keys,worker,mk_buckets]');
  });
});
