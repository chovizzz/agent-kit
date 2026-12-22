/** 对象后端用例的小装配:内存原语 + 发布环境 + setup 应写下的归属 / 分配记录。 */
import { KEYS } from '../../src/object/port.js';
import type { ObjectStore } from '../../src/object/port.js';
import { createObjectBackend } from '../../src/object/publish-target.js';
import { createRemotePublisher } from '../../src/remote/orchestrate.js';
import type { RemoteGateCfg } from '../../src/remote/orchestrate.js';
import type { PublishRequest } from '../../src/publish/types.js';
import type { Anchor } from '../../src/ports/release.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import { makePubEnv } from '../helpers/pub-env.js';
import { storageApproval } from '../helpers/remote-mem.js';
import { MemObjects } from './mem-store.js';

export const ENDPOINT = 'https://store.example.invalid';
export const BUCKET = 'kw-demo';
export const ACCOUNT = 'acct-test';
export const TARGET_ID = `cloudflare:${ENDPOINT}/${BUCKET}`;

export const ownerRecord = (bucket: string, over: Record<string, unknown> = {}) => ({
  v: 1,
  project: 'demo',
  proto: 1,
  bucket,
  auth_bucket: `${bucket}-auth`,
  corpus_class: 'fixture',
  ...over,
});

/** `setup`(6b3)按固定次序写下的记录。 */
export function setupRecords(bucket: string): Array<[string, Uint8Array]> {
  return [
    [KEYS.owner, utf8(canonicalJson(ownerRecord(bucket)))],
    [KEYS.alloc, utf8(canonicalJson({ v: 1, generation_last: 0, revisions: {} }))],
    [KEYS.ready, utf8(canonicalJson({ v: 1 }))],
  ];
}

/** 配置的两个桶名(owner 记录里的取值须与之相同)。 */
export const ownerBucketsOf = (bucket: string) => ({ bucket, authBucket: `${bucket}-auth` });

export const destinationOf = (bucket: string) => ({
  adapter: 'cloudflare',
  endpoint: `${ENDPOINT}/${bucket}`,
  account: ACCOUNT,
});

export const gateCfg = (endpoint: string): RemoteGateCfg => ({
  project: { name: 'demo', corpus: 'fixture' },
  allowCategories: ['docs'],
  approvals: [storageApproval({ adapter: 'cloudflare', endpoint, account: ACCOUNT })],
  approvalId: 'st-1',
});

export function objectEnv(o: { wrap?: (s: ObjectStore) => ObjectStore } = {}) {
  const e = makePubEnv();
  const objects = new MemObjects();
  for (const [k, v] of setupRecords(BUCKET)) objects.set(k, v);
  const clock = { now: () => new Date('2026-06-01T08:00:00Z') };
  let n = 0;
  const backend = () => {
    const base = objects.store();
    return createObjectBackend({
      store: o.wrap ? o.wrap(base) : base,
      targetId: TARGET_ID,
      destination: destinationOf(BUCKET),
      ownerBuckets: ownerBucketsOf(BUCKET),
      credentialsPresent: () => true,
      newNonce: () => `nonce${n++}`,
    });
  };
  return {
    e,
    objects,
    backend,
    publisher: (b = backend()) =>
      createRemotePublisher({
        backend: b,
        openBackends: ['local', 'cloudflare'],
        cfg: gateCfg(`${ENDPOINT}/${BUCKET}`),
        clock,
        fs: e.mem,
        budget: e.budget,
      }),
    async req(
      gen: number,
      rev: number,
      base: Anchor | null,
      extra: { salt?: string; id?: string } = {},
    ): Promise<PublishRequest> {
      return { ...(await e.req(gen, rev, extra)), backend: 'cloudflare', base };
    },
  };
}
