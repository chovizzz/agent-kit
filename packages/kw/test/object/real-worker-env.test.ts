/**
 * KW6 6b3-5 `object-real` Worker 用例的边界(`test/object-real/worker-env.ts`,纯函数):开关与凭证闸、平台 API /
 * S3 / Worker 调用三道闸、有上限的轮询。离线,零网络;发送端是计数假件。
 */
import { describe, expect, it } from 'vitest';
import type { AdminHttpRequest, PurgeHttpRequest } from '../../src/object/https-send.js';
import type { HttpResponse } from '../../src/object/s3.js';
import { KwError } from '../../src/ports/errors.js';
import { WORKER_RATE_LIMIT } from '../../src/util/worker-bindings.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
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
  countWrites,
  isFault,
  mkBucketName,
  observabilityShape,
  pollSettling,
  RATE_PROBE,
  rateProbeNext,
  rateProbeSound,
  rateRound,
  rateSeen,
  pollUntil,
  readWorkerRealEnv,
  recoveredOk,
  s3GuardWk,
  sceneLine,
  setupArgs,
  setupFailureLine,
  workerGuard,
  workerOrigin,
} from '../object-real/worker-env.js';
import type { RateHit, RateProbe, ScenePorts } from '../object-real/worker-env.js';
import { judgeAttempts } from './redo.js';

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

describe('object-real Worker 用例的轮询、参数与闸(6b3-5 返修)', () => {
  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-API-ADMIN-METHODS
  it('管理接口闸只放 GET / PUT / POST:清单里允许的删除路径经它也零发送拒', async () => {
    const del = req('DELETE', `${BASE}/r2/buckets/kw-itest-mk-0a1b2c3d`);
    expect(apiAllowed(ACCOUNT, del)).toBe(true);
    const c = counting();
    const g = apiGuardAdmin(c.send, ACCOUNT);
    expect(await refused(g(del as unknown as AdminHttpRequest))).toBe(true);
    expect(c.seen).toEqual([]);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-S3-QUERY
  it('S3 闸:查询串里再含问号即零发送拒', async () => {
    const c = counting();
    const g = s3GuardWk(c.send, R2);
    for (const path of [
      `/${WK.bucket}?list-type=2&prefix=?delete`,
      `/${WK.bucket}?list-type=2?delete=1`,
      `/${WK.bucket}/owner??x`,
    ])
      expect(
        await refused(g({ method: 'GET', origin: R2, path, headers: {}, body: new Uint8Array(0) })),
        path,
      ).toBe(true);
    expect(c.seen).toEqual([]);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-FAULT-GUARD-ONLY
  it('故障判定:只排除闸的拒绝,别的 KwError 仍算故障', () => {
    expect(isFault({ error: new KwError('E_BACKEND_IO', { reason: 'timeout' }) })).toBe(true);
    expect(isFault({ error: new KwError('E_INTERNAL', { reason: 'https_request' }) })).toBe(true);
    expect(isFault({ error: new KwError('E_BACKEND_IO', { reason: 'object_real_guard' }) })).toBe(
      true,
    );
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-POLL-GUARD-THROWS
  it('轮询遇到闸的拒绝立即上抛,不重试', async () => {
    let calls = 0;
    const p = pollUntil({
      maxTries: 5,
      deadlineMs: 1000,
      now: still,
      probe: async () => {
        calls++;
        throw new KwError('E_INTERNAL', { reason: 'object_real_guard' });
      },
    });
    expect(await refused(p)).toBe(true);
    expect(calls).toBe(1);
  });

  /** 一次尝试:轮询(第 n 次探测由 `answer` 给出)之后做一条断言;交回判定。 */
  async function judged(answer: (n: number) => number, after: () => void) {
    let faults = 0;
    const r = await judgeAttempts({
      faults: () => faults,
      attempt: async () => {
        let n = 0;
        // 时钟每读一次进 1:次数上限被拿掉时仍在时限处停下,不把变异跑成死循环
        let t = 0;
        const p = await pollSettling({
          maxTries: 4,
          deadlineMs: 1000,
          now: () => ++t,
          onFault: () => faults++,
          call: async () => {
            const status = answer(++n);
            if (status === 0) throw new Error('net');
            return { status };
          },
          hit: (s) => s.status === 401,
        });
        expect(p.ms).not.toBeNull();
        after();
      },
    });
    return [r.verdict, r.attempts, faults];
  }
  const boom = (): never => {
    throw new Error('assertion');
  };

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-POLL-NOT-FAULT
  it('收敛轮询:期间的瞬态错不计故障,收敛后的断言失败判失败、不重做', async () => {
    expect(await judged((n) => [0, 503][n - 1] ?? 401, boom)).toEqual(['fail', 1, 0]);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-POLL-NOT-FAULT
  it.each([
    ['网络错', 0],
    ['5xx', 503],
  ])('收敛轮询:到上限仍未收敛且期间有传输错(%s)才计故障', async (_n, status) => {
    expect(await judged(() => status, boom)).toEqual(['inconclusive', 2, 2]);
  });

  it('收敛轮询:未收敛但没有传输错,判失败', async () => {
    expect(await judged(() => 200, boom)).toEqual(['fail', 1, 0]);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-CLEANUP-NOT-FAULT
  it.each([
    ['清理成功', false, ['fail', 1]],
    ['清理抛错', true, ['inconclusive', 2]],
  ])('清理期间的瞬态错(%s):恢复了不计故障,没恢复照记', async (_n, broken, want) => {
    let faults = 0;
    const r = await judgeAttempts({
      faults: () => faults,
      attempt: async () => {
        await recoveredOk({ get: () => faults, set: (v) => (faults = v) }, async () => {
          faults++;
          if (broken) throw new Error('cleanup');
        });
        boom();
      },
    });
    expect([r.verdict, r.attempts]).toEqual(want);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-REVOKE-ARGS
  it('setup 参数:撤销与轮换不带只读凭证旗标,命令不再判旗标冲突', async () => {
    const read = ['--read-id-env', 'KW_RID', '--read-secret-env', 'KW_RVAL'];
    const rid = `tk-${'0a'.repeat(10)}`;
    const head = ['setup', 'cloudflare', '--config', CONFIG, '--json'];
    expect(setupArgs(CONFIG, [])).toEqual([...head, ...read]);
    expect(setupArgs(CONFIG, ['--check'])).toEqual([...head, ...read, '--check']);
    for (const extra of [['--revoke', rid], ['--rotate']]) {
      expect(setupArgs(CONFIG, extra)).toEqual([...head, ...extra]);
      // 没有配置文件,命令在读配置处停下;旗标冲突则更早被拒
      const r = await cliEnv().run(setupArgs(CONFIG, extra));
      expect(r.code).not.toBe(0);
      expect(r.err.includes('flag_conflict')).toBe(false);
    }
    const old = await cliEnv().run([...head, ...read, '--revoke', rid]);
    expect([old.code, old.err.includes('flag_conflict')]).toEqual([2, true]);
  });

  it('setup 失败诊断行:只取固定文法的 step 与 reason,不带原文', () => {
    const err = `planted-value {"code":"E_SETUP_STEP","step":"cloudflare.token","reason":"token_revoked"}`;
    expect(setupFailureLine(3, err)).toBe(
      'WK-SETUP-FAIL code=3 step=cloudflare.token reason=token_revoked',
    );
    expect(setupFailureLine(2, '"reason":"Has Space/value"')).toBe(
      'WK-SETUP-FAIL code=2 step=- reason=-',
    );
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-WRITE-COUNT
  it('写请求计数:PUT / POST / DELETE / PATCH 记,GET / HEAD 不记,请求照发', async () => {
    const c = counting();
    let n = 0;
    const g = countWrites(c.send, () => n++);
    for (const method of ['GET', 'HEAD', 'PUT', 'POST', 'DELETE', 'PATCH'])
      await g({ method, path: '/x' });
    expect([n, c.seen.length]).toEqual([4, 6]);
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
    expect(r).toEqual({
      keysLeft: 0,
      workerPresent: false,
      probesLeft: 0,
      unknown: [],
      keyResidue: [],
    });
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
    expect(r).toEqual({
      keysLeft: 7,
      workerPresent: true,
      probesLeft: 0,
      unknown: [],
      keyResidue: [WK.bucket, WK.authBucket],
    });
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

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-CLEANUP-BOTH-BUCKETS
  it.each([
    [WK.bucket, WK.authBucket],
    [WK.authBucket, WK.bucket],
  ])('一个桶(%s)查不到:另一个桶的残留照样点名', async (broken, other) => {
    const s = scene((real) => ({
      listKeys: async (b) => (b === broken ? down() : real.listKeys(b)),
      deleteKey: async () => 500,
    }));
    const r = await cleanupScene(s.ports, still);
    expect([r.unknown, r.keyResidue]).toEqual([[`keys:${broken}`], [other]]);
    expect(() => assertSceneClean(r)).toThrow(`residue=[keys] unknown=[keys:${broken}]`);
    expect(() => assertSceneClean(r)).toThrow(`key_buckets=[${other}]`);
  });

  it('时间用完:不再删,复核仍各查一次,判失败', async () => {
    let t = 0;
    const s = scene();
    const r = await cleanupScene(s.ports, () => (t += CLEANUP_LIMITS.budgetMs));
    expect(s.calls.filter((c) => c.startsWith('delete'))).toEqual([]);
    expect(times(s.calls, 'workerStatus')).toBe(1);
    expect(r).toEqual({
      keysLeft: 7,
      workerPresent: true,
      probesLeft: 1,
      unknown: [],
      keyResidue: [WK.bucket, WK.authBucket],
    });
    expect(() => assertSceneClean(r)).toThrow('residue=[keys,worker,mk_buckets]');
  });
});

describe('object-real Worker 开门块的两项核实(纯函数)', () => {
  const env = (result: unknown) => ({ success: true, errors: [], result });
  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-OBS-ENVELOPE
  it('observabilityShape:只记键名与布尔,别的值一律不出现', () => {
    const planted = 'planted-value-q7';
    const full = env({
      bindings: [{ name: 'X', type: 'plain_text', text: planted }],
      logpush: false,
      observability: {
        enabled: false,
        head_sampling_rate: 1,
        logs: { enabled: false, invocation_logs: true, head_sampling_rate: 1 },
        traces: { enabled: true, destinations: [planted] },
        [planted.toUpperCase()]: planted,
      },
    });
    const line = observabilityShape(full);
    expect(line).toBe(
      'obs=keys:?,enabled,head_sampling_rate,logs,traces enabled=false ' +
        'logs=keys:enabled,head_sampling_rate,invocation_logs/enabled=false ' +
        'traces=keys:destinations,enabled/enabled=true logpush=false',
    );
    expect(line.includes(planted)).toBe(false);
    expect(line.toLowerCase().includes(planted)).toBe(false);
  });
  it('observabilityShape:分项没有 enabled、为 null、不是对象;顶层缺;信封不对', () => {
    expect(
      observabilityShape(
        env({ observability: { enabled: false, logs: { persist: true }, traces: null } }),
      ),
    ).toBe(
      'obs=keys:enabled,logs,traces enabled=false logs=keys:persist/enabled=absent traces=null logpush=absent',
    );
    expect(observabilityShape(env({ observability: { enabled: 'no', logs: 3 } }))).toBe(
      'obs=keys:enabled,logs enabled=bad logs=bad traces=absent logpush=absent',
    );
    // 分项里的未知键与数组:同样只记 `?` / bad
    expect(
      observabilityShape(
        env({
          observability: { enabled: true, logs: { 'X-Planted': 1, enabled: 'y' }, traces: [] },
        }),
      ),
    ).toBe(
      'obs=keys:enabled,logs,traces enabled=true logs=keys:?,enabled/enabled=bad traces=bad logpush=absent',
    );
    expect(observabilityShape(env({ observability: [] }))).toBe(
      'obs=bad enabled=absent logs=absent traces=absent logpush=absent',
    );
    expect(observabilityShape(env({ logpush: true }))).toBe(
      'obs=absent enabled=absent logs=absent traces=absent logpush=true',
    );
    expect(observabilityShape(env({ observability: null, logpush: 'x' }))).toBe(
      'obs=null enabled=absent logs=absent traces=absent logpush=bad',
    );
    for (const bad of [
      null,
      'x',
      { success: false, result: {} },
      { success: true },
      { success: true, result: [] },
      { success: 'true', result: {} },
    ])
      expect(observabilityShape(bad), JSON.stringify(bad)).toBe('obs=unreadable');
  });

  const FIXED_BODY = '{"error":"rate_limited"}';
  const ok: RateHit = { status: 200, text: '{}', cacheControl: 'no-store' };
  const limited: RateHit = { status: 429, text: FIXED_BODY, cacheControl: 'no-store' };
  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-RATE-FIXED、M-OREAL-WK-RATE-SEEN
  it('rateRound / rateSeen:固定 429 才算限流;须同轮有 200、没有别的应答', () => {
    const r = rateRound([ok, limited, ok, limited, limited], FIXED_BODY);
    expect(r).toEqual({ ok: 2, limited: 3, other: 0, errors: 0, bad429: 0, otherStatus: 0 });
    expect(rateSeen(r)).toBe(true);
    // 没有 429:不成立(下一轮或失败)
    expect(rateSeen(rateRound([ok, ok], FIXED_BODY))).toBe(false);
    // 一律 429(阈值成了 0):不成立
    expect(rateSeen(rateRound([limited, limited], FIXED_BODY))).toBe(false);
    // 429 而体不是固定字节(平台自己的限流页)、缺 no-store、别的状态、传输失败:都记 other,不成立
    const others: Array<[RateHit, 'errors' | 'bad429' | 'otherStatus']> = [
      [{ status: 429, text: 'Too Many Requests', cacheControl: 'no-store' }, 'bad429'],
      [{ status: 429, text: FIXED_BODY, cacheControl: undefined }, 'bad429'],
      [{ status: 429, text: FIXED_BODY, cacheControl: 'no-store, max-age=0' }, 'bad429'],
      [{ status: 503, text: '{"error":"unavailable"}', cacheControl: 'no-store' }, 'otherStatus'],
      [{ error: true }, 'errors'],
    ];
    for (const [o, kind] of others) {
      const x = rateRound([ok, limited, o], FIXED_BODY);
      expect(x, JSON.stringify(o)).toEqual({
        ok: 1,
        limited: 1,
        other: 1,
        errors: 0,
        bad429: 0,
        otherStatus: 0,
        [kind]: 1,
      });
      expect(rateSeen(x), JSON.stringify(o)).toBe(false);
    }
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-RATE-VOLUME
  it('限速探测的发送方式(§20.24 第 10 条):生产取值下够判;每一项调弱都不够', () => {
    const rate = WORKER_RATE_LIMIT;
    expect(rateProbeSound(RATE_PROBE, rate)).toBe(true);
    // 每批少于 limit、总数至少 10 × limit、持续至少两个窗口
    expect(RATE_PROBE.batch).toBeLessThan(rate.limit);
    expect(RATE_PROBE.batch * RATE_PROBE.minBatches).toBeGreaterThanOrEqual(10 * rate.limit);
    expect(RATE_PROBE.minMs).toBeGreaterThanOrEqual(2 * rate.period * 1000);
    const weak: Array<Partial<RateProbe>> = [
      { batch: 0 },
      { batch: rate.limit },
      { minBatches: Math.floor((10 * rate.limit) / RATE_PROBE.batch) - 1 },
      { minMs: 2 * rate.period * 1000 - 1 },
      { maxBatches: RATE_PROBE.minBatches - 1 },
    ];
    for (const w of weak)
      expect(rateProbeSound({ ...RATE_PROBE, ...w }, rate), JSON.stringify(w)).toBe(false);
    // limit 变大而探测不跟着变大:不够
    expect(rateProbeSound(RATE_PROBE, { limit: 1000, period: 10 })).toBe(false);
  });

  // MUTATION-ANCHOR(测试侧): M-OREAL-WK-RATE-STOP
  it('限速探测何时停:见到即停;批数与时长都到下限,或到上限,才判没见到', () => {
    const p = RATE_PROBE;
    const at = (batches: number, elapsedMs: number, seen = false) =>
      rateProbeNext(p, { batches, elapsedMs, seen });
    expect(at(1, 0, true)).toBe('seen');
    expect(at(p.maxBatches, p.minMs, true)).toBe('seen');
    expect(at(1, 0)).toBe('continue');
    // 批数到了下限而时长不够、时长够了而批数不够:都继续
    expect(at(p.minBatches, p.minMs - 1)).toBe('continue');
    expect(at(p.minBatches - 1, p.minMs * 10)).toBe('continue');
    expect(at(p.minBatches, p.minMs)).toBe('exhausted');
    // 上限:时长不够也停
    expect(at(p.maxBatches, 0)).toBe('exhausted');
    expect(at(p.maxBatches - 1, 0)).toBe('continue');
  });
});
