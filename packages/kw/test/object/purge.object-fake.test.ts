/**
 * KW6 6r2 RC12 在 `object-fake` 上:对象后端发布实现与清除端口(`object/purge.ts`)都是真代码,只把对象原语换成内存实现
 * (版本桶与授权桶各一份)。另测:清除后 Worker 对旧令牌 401、对清除后才出现的未撤销令牌 403(命名空间已撤销)。
 */
import { describe, expect, it } from 'vitest';
import { AUTH_KEYS, KEYS } from '../../src/object/port.js';
import type { ObjectAuthPurgeStore, ObjectPurgeStore } from '../../src/object/port.js';
import { createObjectPurgePort } from '../../src/object/purge.js';
import { createObjectBackend } from '../../src/object/publish-target.js';
import { KwError } from '../../src/ports/errors.js';
import { runPurge } from '../../src/remote/purge.js';
import { utf8 } from '../../src/util/hash.js';
import { assembleWorker } from '../../worker/index.js';
import { outcome } from '../helpers/outcome.js';
import { describePurge } from '../remote/purge.suite.js';
import { START_MS, tokenOf, tokenRecord, tokensDoc } from '../worker/world.js';
import { request } from '../worker/call.js';
import { rateDouble } from '../worker/rate-double.js';
import { BUCKET, TARGET_ID, destinationOf, ownerBucketsOf, setupRecords } from './env.js';
import { MemObjects } from './mem-store.js';

const LIVE = tokenOf('purge-live');
const OLD = tokenOf('purge-old');

function buckets() {
  const versions = new MemObjects();
  const auth = new MemObjects();
  for (const [k, v] of setupRecords(BUCKET)) versions.set(k, v);
  auth.set(AUTH_KEYS.owner, versions.objects.get(KEYS.owner)!.bytes);
  auth.set(
    AUTH_KEYS.tokens,
    tokensDoc([
      tokenRecord({ id: 't-live', bearer: LIVE }),
      tokenRecord({ id: 't-old', bearer: OLD, revoked_at: START_MS - 1000 }),
    ]),
  );
  let n = 0;
  const backend = () =>
    createObjectBackend({
      store: versions.store(),
      targetId: TARGET_ID,
      destination: destinationOf(BUCKET),
      ownerBuckets: ownerBucketsOf(BUCKET),
      credentialsPresent: () => true,
      newNonce: () => `pn${n++}`,
    });
  const port = () =>
    createObjectPurgePort({ versions: versions.purgeStore(), auth: auth.purgeStore() });
  return { versions, auth, backend, port };
}

const liveTokens = (auth: MemObjects): number => {
  const t = auth.objects.get(AUTH_KEYS.tokens);
  if (t === undefined) return 0;
  const doc = JSON.parse(new TextDecoder().decode(t.bytes)) as { tokens: object[] };
  return doc.tokens.filter((r) => !Object.hasOwn(r, 'revoked_at')).length;
};

const down = (): ObjectPurgeStore & ObjectAuthPurgeStore => {
  const fail = async (): Promise<never> => {
    throw new KwError('E_BACKEND_IO', { reason: 'network' });
  };
  return { get: fail, list: fail, createIfAbsent: fail, replaceIfMatch: fail, remove: fail };
};

describePurge({
  name: 'object-fake',
  create: async () => {
    const b = buckets();
    return {
      kind: 'cloudflare',
      backend: b.backend,
      port: b.port,
      unreachablePort: () => createObjectPurgePort({ versions: down(), auth: down() }),
      names: async () => [...b.versions.objects.keys()],
      authState: async () => ({ keys: [...b.auth.objects.keys()], live: liveTokens(b.auth) }),
      liveTokensSeeded: 1,
      stray: async () => b.versions.set('releases/r-stray/index.md', utf8('# stray\n')),
      keep: [KEYS.owner, KEYS.revoked],
      close: async () => undefined,
    };
  },
});

describe('清除后的 Worker(RC12 Worker 一项)', () => {
  const want = {
    project: 'demo',
    corpusClass: 'fixture',
    backend: 'cloudflare',
    buckets: ownerBucketsOf(BUCKET),
  } as const;
  const clock = { now: () => new Date('2026-06-01T08:00:00Z') };
  const workerOf = (b: ReturnType<typeof buckets>) =>
    assembleWorker({
      versions: b.versions.store(),
      auth: b.auth.store(),
      scope: {
        project: 'demo',
        corpusClass: 'fixture',
        bucket: BUCKET,
        authBucket: `${BUCKET}-auth`,
      },
      targetId: TARGET_ID,
      now: () => START_MS,
      log: () => undefined,
      rate: rateDouble(() => START_MS),
    });
  const call = async (b: ReturnType<typeof buckets>, bearer: string): Promise<number> =>
    (await workerOf(b).fetch(request({ bearer, tool: { name: 'kw_index', args: {} } }))).status;

  it('清除前合法令牌可用;清除后该令牌 401;清除后另塞一条未撤销令牌 -> 403(撤销记录先于一切命名空间判定)', async () => {
    const b = buckets();
    expect(await call(b, LIVE)).not.toBe(401);
    expect(await runPurge({ port: b.port(), want, clock, writersStopped: true })).toMatchObject({
      state: 'purged',
      tokens_revoked: 1,
    });
    expect(await call(b, LIVE)).toBe(401);
    const fresh = tokenOf('purge-after');
    const doc = JSON.parse(
      new TextDecoder().decode(b.auth.objects.get(AUTH_KEYS.tokens)!.bytes),
    ) as {
      tokens: Record<string, unknown>[];
    };
    b.auth.set(
      AUTH_KEYS.tokens,
      tokensDoc([...doc.tokens, tokenRecord({ id: 't-after', bearer: fresh })]),
    );
    expect(await call(b, fresh)).toBe(403);
  });

  it('令牌一步:只给未撤销的记录加 revoked_at,已撤销的时间不变;其余键原样(M-RC-PURGE-TOKENS)', async () => {
    const b = buckets();
    const before = JSON.parse(
      new TextDecoder().decode(b.auth.objects.get(AUTH_KEYS.tokens)!.bytes),
    ) as { tokens: Record<string, unknown>[] };
    expect(await b.port().revokeTokens('2026-06-01T08:00:00.000Z')).toBe(1);
    const after = JSON.parse(
      new TextDecoder().decode(b.auth.objects.get(AUTH_KEYS.tokens)!.bytes),
    ) as { tokens: Record<string, unknown>[] };
    expect(after.tokens).toEqual([
      { ...before.tokens[0], revoked_at: '2026-06-01T08:00:00.000Z' },
      before.tokens[1],
    ]);
    expect(await b.port().revokeTokens('2026-06-02T08:00:00.000Z')).toBe(0);
    expect(b.auth.calls.filter((c) => c.startsWith('replace '))).toHaveLength(1);
  });

  it('tokens 外壳不合 -> E_STORE_CORRUPT{tokens_shape},清除停在第 1 步:撤销记录与版本对象都未动', async () => {
    const b = buckets();
    b.auth.set(AUTH_KEYS.tokens, utf8('{"v":2,"tokens":[]}'));
    const keys = [...b.versions.objects.keys()].sort();
    expect(await outcome(runPurge({ port: b.port(), want, clock, writersStopped: true }))).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'tokens_shape',
    });
    expect([...b.versions.objects.keys()].sort()).toEqual(keys);
  });

  it('两桶 owner 字节不同 -> E_STORE_CORRUPT{not_owned},零写', async () => {
    const b = buckets();
    b.auth.set(AUTH_KEYS.owner, utf8('{"v":1}'));
    expect(await outcome(runPurge({ port: b.port(), want, clock, writersStopped: true }))).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
    expect([...b.versions.calls, ...b.auth.calls].filter((c) => !/^(get|list) /.test(c))).toEqual(
      [],
    );
  });
});
