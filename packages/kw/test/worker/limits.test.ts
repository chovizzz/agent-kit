/**
 * §20.6:Worker 读取时独立执行 I8(历史 ≤ 1000 条;打开的版本按已核清单的单文件 ≤ 16 MiB 等上限)。
 * 直接对 `createWorker` 注入只读源与记录口:N / N+1 两侧都测,超限时零版本对象读取、错误不含内容。
 */
import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import type { Anchor, ReleaseJson } from '../../src/ports/release.js';
import type { ReleaseSource } from '../../src/ports/remote.js';
import { recomputeReleaseSha } from '../../src/publish/release-json.js';
import { REMOTE_LIMITS } from '../../src/remote/resolve.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { createWorker } from '../../worker/index.js';
import type { WorkerRecords } from '../../worker/index.js';
import { makePubEnv } from '../helpers/pub-env.js';
import { ownerRecord } from '../object/env.js';
import { TOOLS, send } from './call.js';
import { rateDouble } from './rate-double.js';
import { START_MS, tokenOf, tokenRecord, tokensDoc } from './world.js';

const T1 = tokenOf('limits');
const ownerBytes = utf8(canonicalJson(ownerRecord('kw-demo')));
const records: WorkerRecords = {
  tokens: async () => tokensDoc([tokenRecord({ id: 't1', bearer: T1 })]),
  namespace: async () => ({
    versionOwner: ownerBytes,
    authOwner: ownerBytes,
    ready: true,
    revoked: false,
  }),
};

function sourceOf(
  history: Anchor[],
  files: Map<string, Uint8Array>,
  gets: string[],
): ReleaseSource {
  const last = history.at(-1);
  return {
    targetId: 'cloudflare:test',
    readHead: async () => ({
      pointer: last === undefined ? null : { v: 1, ...last, commit_seq: history.length },
      history,
    }),
    get: async (id, path) => {
      gets.push(`${id}/${path}`);
      const b = files.get(`${id}/${path}`);
      if (b === undefined) throw new KwError('E_RELEASE_GONE');
      return b;
    },
    list: async () => [],
  };
}

const workerOn = (source: ReleaseSource) =>
  createWorker({
    source,
    records,
    scope: {
      project: 'demo',
      corpusClass: 'fixture',
      bucket: 'kw-demo',
      authBucket: 'kw-demo-auth',
    },
    now: () => START_MS,
    log: () => undefined,
    rate: rateDouble(() => START_MS),
  });

const anchors = (n: number): Anchor[] =>
  Array.from({ length: n }, (_, i) => ({
    release_id: `r-${i}`,
    generation: i + 1,
    revision: 0,
    release_sha256: sha256Hex(`x${i}`),
  }));

describe('Worker 读取侧 I8', () => {
  it(`历史恰 ${REMOTE_LIMITS.history} 条:照常打开(读清单)`, async () => {
    const gets: string[] = [];
    const s = await send(workerOn(sourceOf(anchors(REMOTE_LIMITS.history), new Map(), gets)), {
      tool: TOOLS[0],
      bearer: T1,
    });
    expect(s.tool?.payload).toEqual({ error: { code: 'E_RELEASE_GONE' } });
    expect(gets).toEqual([`r-${REMOTE_LIMITS.history - 1}/RELEASE.json`]);
  });

  it(`历史 ${REMOTE_LIMITS.history + 1} 条:拒,零版本对象读取`, async () => {
    const gets: string[] = [];
    const s = await send(workerOn(sourceOf(anchors(REMOTE_LIMITS.history + 1), new Map(), gets)), {
      tool: TOOLS[0],
      bearer: T1,
    });
    expect(s.tool).toEqual({ isError: true, payload: { error: { code: 'E_INTERNAL' } } });
    expect(gets).toEqual([]);
  });

  /** 一个清单声明某文件 `bytes` 字节的版本(只读清单即可判,不需要文件本身)。 */
  async function releaseDeclaring(bytes: number) {
    const e = makePubEnv();
    const { rendered } = await e.release(1, 0);
    const files = rendered.release.files.map((f) => (f.path === 'index.md' ? { ...f, bytes } : f));
    const body: ReleaseJson = { ...rendered.release, files };
    const rel: ReleaseJson = { ...body, release_sha256: recomputeReleaseSha(body) };
    const anchor: Anchor = {
      release_id: rel.release_id,
      generation: rel.generation,
      revision: rel.revision,
      release_sha256: rel.release_sha256,
    };
    return {
      anchor,
      files: new Map([[`${rel.release_id}/RELEASE.json`, utf8(canonicalJson(rel))]]),
    };
  }

  it('清单里单文件恰 16 MiB:kw_index 成功', async () => {
    const r = await releaseDeclaring(REMOTE_LIMITS.fileBytes);
    const s = await send(workerOn(sourceOf([r.anchor], r.files, [])), {
      tool: TOOLS[0],
      bearer: T1,
    });
    expect(s.tool?.isError).toBe(false);
  });

  it('清单里单文件 16 MiB + 1:拒,错误不含版本内容', async () => {
    const r = await releaseDeclaring(REMOTE_LIMITS.fileBytes + 1);
    const s = await send(workerOn(sourceOf([r.anchor], r.files, [])), {
      tool: TOOLS[0],
      bearer: T1,
    });
    expect(s.tool).toEqual({ isError: true, payload: { error: { code: 'E_INTERNAL' } } });
  });
});
