/**
 * I9(cloudflare):`owner` 记录里 `bucket` / `auth_bucket` 的**取值**须与配置的两个桶名相同(6b2;6b1 只核了键存在)。
 * 发布者、`pull` 与 Worker 共用 `checkInit`;不符按「owner 与本项目不符」拒(`E_STORE_CORRUPT{not_owned}`),
 * 在任何版本对象读写之前。次序不变:类别 -> 项目 -> 形状 -> 桶名 -> ready。
 */
import { describe, expect, it } from 'vitest';
import { KEYS } from '../../src/object/port.js';
import { remotePull } from '../../src/remote/orchestrate.js';
import { checkInit } from '../../src/remote/resolve.js';
import type { InitWant } from '../../src/remote/resolve.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import { MemFs } from '../helpers/mem-fs.js';
import { outcome } from '../helpers/outcome.js';
import { BUCKET, ENDPOINT, gateCfg, objectEnv, ownerBucketsOf, ownerRecord } from './env.js';

const owner = (over: Record<string, unknown> = {}) =>
  utf8(canonicalJson(ownerRecord(BUCKET, over)));
const want: InitWant = {
  project: 'demo',
  corpusClass: 'fixture',
  backend: 'cloudflare',
  buckets: ownerBucketsOf(BUCKET),
};
const run = (bytes: Uint8Array, w: InitWant = want, ready = true) =>
  outcome(
    Promise.resolve().then(() =>
      checkInit({ owner: bytes, ready, nonEmpty: true, readRevoked: async () => false }, w),
    ),
  );

describe('checkInit:cloudflare 的两个桶名取值', () => {
  it('相同 -> 通过', async () => {
    expect(await run(owner())).toMatchObject({ ok: true });
  });
  it.each([
    ['bucket 不同', { bucket: 'kw-other' }],
    ['auth_bucket 不同', { auth_bucket: 'kw-other-auth' }],
    ['auth_bucket 是版本桶名', { auth_bucket: BUCKET }],
  ])('%s -> E_STORE_CORRUPT{not_owned}', async (_n, over) => {
    expect(await run(owner(over))).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
  });
  it('次序:类别不符先于桶名;形状不符先于桶名;桶名先于 ready', async () => {
    expect(await run(owner({ bucket: 'kw-other', corpus_class: 'real' }))).toMatchObject({
      code: 'E_BACKEND_UNAVAILABLE',
      reason: 'corpus_class',
    });
    expect(await run(owner({ bucket: 'kw-other', proto: 2 }))).toMatchObject({
      reason: 'owner_shape',
    });
    expect(await run(owner({ bucket: 'kw-other' }), want, false)).toMatchObject({
      reason: 'not_owned',
    });
  });
  it('装配漏给配置桶名(cloudflare)-> E_INTERNAL,不放行', async () => {
    expect(await run(owner(), { ...want, buckets: null })).toEqual({
      ok: false,
      code: 'E_INTERNAL',
      reason: 'owner_buckets',
    });
  });
  it('ssh 形状不带桶名,不核', async () => {
    const ssh = utf8(canonicalJson({ v: 1, project: 'demo', proto: 1, corpus_class: 'fixture' }));
    expect(await run(ssh, { ...want, backend: 'ssh', buckets: null })).toMatchObject({ ok: true });
  });
});

describe('checkInit 次序:归属先于撤销记录,撤销记录先于 ready(§20.13b 第 3 条)', () => {
  const view = (bytes: Uint8Array, revoked: boolean, ready = true) => {
    let reads = 0;
    return {
      init: {
        owner: bytes,
        ready,
        nonEmpty: true,
        readRevoked: async () => {
          reads++;
          return revoked;
        },
      },
      reads: () => reads,
    };
  };
  // MUTATION-ANCHOR(测试侧): M-RC-REVOKED-AFTER-OWNER
  it.each([
    ['桶名不符', { bucket: 'kw-other' }, 'E_STORE_CORRUPT', 'not_owned'],
    ['项目不符', { project: 'other' }, 'E_STORE_CORRUPT', 'not_owned'],
    ['类别不符', { corpus_class: 'real' }, 'E_BACKEND_UNAVAILABLE', 'corpus_class'],
  ])('%s 且有撤销记录:按归属拒,撤销记录一次也没读', async (_n, over, code, reason) => {
    const v = view(owner(over), true);
    expect(await outcome(checkInit(v.init, want))).toEqual({ ok: false, code, reason });
    expect(v.reads()).toBe(0);
  });
  it('归属相符、有撤销记录、ready 已删 -> E_REMOTE_REVOKED(先于 not_ready),撤销记录读一次', async () => {
    const v = view(owner(), true, false);
    expect(await outcome(checkInit(v.init, want))).toMatchObject({
      ok: false,
      code: 'E_REMOTE_REVOKED',
    });
    expect(v.reads()).toBe(1);
  });
  it('对照:归属相符、无撤销记录、ready 缺 -> not_ready', async () => {
    const v = view(owner(), false, false);
    expect(await outcome(checkInit(v.init, want))).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_ready',
    });
  });
});

describe('发布者与 pull 经对象后端走到同一核对(零版本对象读写)', () => {
  it.each([
    ['bucket', { bucket: 'kw-other' }],
    ['auth_bucket', { auth_bucket: 'kw-other-auth' }],
  ])('owner 的 %s 与配置不符:发布 aborted、pull 拒,只读了归属记录', async (_n, over) => {
    const r = objectEnv();
    r.objects.set(KEYS.owner, owner(over));
    r.objects.calls.length = 0;
    const out = await r.publisher().publish(await r.req(1, 0, null));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_STORE_CORRUPT' });
    expect(r.objects.writes()).toEqual([]);

    const fs = new MemFs();
    let n = 0;
    const env = {
      clock: { now: () => new Date('2026-06-01T08:00:00Z') },
      host: 'h',
      pid: 700,
      isPidAlive: () => true,
      sleep: async () => undefined,
      newNonce: () => `m${n++}`,
      lockTimeoutMs: 50,
    };
    r.objects.calls.length = 0;
    const pulled = await outcome(
      remotePull({
        backend: r.backend(),
        openBackends: ['local', 'cloudflare'],
        cfg: gateCfg(`${ENDPOINT}/${BUCKET}`),
        clock: env.clock,
        pull: { mirror: { ...env, fs, root: '/m/store' }, stateDir: '/m/data/state', lock: env },
      }),
    );
    expect(pulled).toEqual({ ok: false, code: 'E_STORE_CORRUPT', reason: 'not_owned' });
    expect(r.objects.calls.filter((c) => !/^get (owner|ready)$/.test(c))).toEqual([]);
  });

  it('对照:桶名相同则照常发布', async () => {
    const r = objectEnv();
    const out = await r.publisher().publish(await r.req(1, 0, null));
    expect(out).toMatchObject({ kind: 'committed' });
  });
});
