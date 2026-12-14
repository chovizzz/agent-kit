import { afterEach, describe, expect, it } from 'vitest';
import { approveAndConstruct, wirePipeline } from '../../src/cli/compose.js';
import type { CacheStats } from '../../src/cache/cached-extractor.js';
import type { Chunk } from '../../src/ports/types.js';
import { cliEnv } from '../helpers/cli-env.js';
import { KEY, VENDORS } from '../helpers/http-adapter-env.js';
import type { Kind } from '../helpers/http-adapter-env.js';
import { installSeams, realCfg } from '../helpers/real-compose-env.js';
import type { Counts } from '../helpers/real-compose-env.js';
import { parseCassette, startReplayServer } from '../helpers/replay-server.js';
import type { ReplayServer } from '../helpers/replay-server.js';

/** 放行线 5:缓存经组合根真装配 + 回环桩;命中 = 桩零连接零字节。 */
const live: ReplayServer[] = [];
afterEach(async () => {
  for (const s of live.splice(0)) await s.close({ allowMismatch: true }).catch(() => undefined);
});

const body = (kind: Kind): string => {
  const v = VENDORS[kind];
  const text = JSON.stringify({
    candidates: [
      {
        quote: 'Alpha is done',
        statement_type: 'status',
        entity_type: 'task',
        entity_key: 'Alpha',
        attribute: 'status',
        value: 'done',
        statement: 'Alpha is done',
      },
    ],
  });
  return JSON.stringify(v.ok(text, v.usage(7, 3)));
};
const stub = async (kind: Kind): Promise<ReplayServer> => {
  const v = VENDORS[kind];
  const s = await startReplayServer(
    parseCassette({ steps: [{ respond: { status: 200, body: body(kind) } }] }),
    { expectCred: v.auth(KEY) },
  );
  live.push(s);
  return s;
};

const chunk = (id: string, text = 'Alpha is done.'): Chunk =>
  ({
    chunk_id: id,
    source_block_id: 'sb',
    file: 'docs/a.md',
    file_sha256: 'f'.repeat(64),
    format: 'markdown',
    span: { start: 0, end: 1 },
    text,
    context: {},
    blocks: [],
  }) as Chunk;

async function wire(kind: Kind, endpoint: string, envEndpoint = endpoint, alsoApproved?: string) {
  const cli = cliEnv();
  const counts: Counts = { transports: 0, factories: 0 };
  installSeams(cli, kind, counts);
  (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: envEndpoint, KW_TEST_API_KEY: KEY };
  const base = await realCfg(cli, kind, endpoint);
  const cfg = {
    ...base,
    egress: {
      ...base.egress,
      approvals:
        alsoApproved === undefined
          ? base.egress.approvals
          : [
              ...base.egress.approvals,
              ...base.egress.approvals.map((a) => ({
                ...a,
                id: `${a.id}-also`,
                endpoint: alsoApproved,
              })),
            ],
    },
    model: {
      ...base.model,
      budget: {
        ...base.model.budget,
        call_max_tokens: 10 ** 6,
        build_max_tokens: 10 ** 7,
        daily_max_tokens: 10 ** 8,
      },
    },
  };
  const approved = await approveAndConstruct(cfg, cli.host);
  cli.mem.mkdirp(`${cfg.paths.data_dir}/ledger`, 0o700); // 真构建由流水线建好;这里只绕过 runBuild
  const { deps, cacheStats } = wirePipeline(cfg, cli.host, approved, 'b-1');
  const env = (cli.host as { env: Record<string, string> }).env;
  return {
    deps,
    env,
    cacheStats,
    stats: () => (deps.extractor as unknown as { cacheStats: CacheStats }).cacheStats,
  };
}

describe.each(['gateway', 'claude-api'] as const)('%s:抽取缓存 × 真装配', (kind) => {
  it('C5.2 第二次同文本(新块 id):桩连接数与字节数都不增,结果候选一致、块 id 为新', async () => {
    const A = await stub(kind);
    const w = await wire(kind, A.origin);
    const r1 = await w.deps.extractor.extract(chunk('c-1'));
    expect(r1.kind).toBe('ok');
    const snap = { conns: A.connections, bytes: A.bytesIn, reqs: A.requests.length };
    expect(snap.reqs).toBe(1);
    const r2 = await w.deps.extractor.extract(chunk('c-2'));
    expect(r2.kind).toBe('ok');
    expect(A.connections).toBe(snap.conns);
    expect(A.bytesIn).toBe(snap.bytes);
    expect(A.requests).toHaveLength(1);
    expect(r2.kind === 'ok' && r2.candidates.map((c) => c.chunk_id)).toEqual(['c-2']);
    expect(w.stats()).toMatchObject({ hits: 1, misses: 1, writes: 1 });
  });

  it('S2.7 wirePipeline 的 cacheStats 出口:返回装饰层的同一份计数(命中 +1 随之可见),供偏差报告取 cache_hits', async () => {
    const A = await stub(kind);
    const w = await wire(kind, A.origin);
    expect(w.cacheStats()?.hits).toBe(0);
    await w.deps.extractor.extract(chunk('c-1'));
    await w.deps.extractor.extract(chunk('c-2'));
    expect(w.cacheStats()).toBe(w.stats());
    expect(w.cacheStats()?.hits).toBe(1);
  });

  it('键含目的地:env 改投未批准的 B -> 不读旧缓存(bypass 不命中),审批拒绝,A / B 都不再收到任何字节', async () => {
    const A = await stub(kind);
    const B = await stub(kind);
    const w = await wire(kind, A.origin);
    await w.deps.extractor.extract(chunk('c-1'));
    const aBytes = A.bytesIn;
    w.env['KW_TEST_ENDPOINT'] = B.origin;
    const r = await w.deps.extractor.extract(chunk('c-2'));
    expect(r).toEqual({ kind: 'failed', cause: 'budget_denied' });
    expect(A.bytesIn).toBe(aBytes);
    expect(B.connections).toBe(0);
    expect(B.bytesIn).toBe(0);
    expect(w.stats().hits).toBe(0);
  });

  it('漂移:请求经已批准的 A 发出、响应期间 env 改投同样已批准的 B -> 条目落在 A 的键下,B 的同文本不命中(须真发给 B)', async () => {
    const A = await stub(kind);
    const B = await stub(kind);
    const w = await wire(kind, A.origin, A.origin, B.origin);
    // 发送瞬间(适配器现取凭据)把端点切到 B:此时请求已签给 A、已在发往 A
    let armed = true;
    Object.defineProperty(w.env, 'KW_TEST_API_KEY', {
      configurable: true,
      get() {
        if (armed) {
          armed = false;
          w.env['KW_TEST_ENDPOINT'] = B.origin;
        }
        return KEY;
      },
    });
    const r1 = await w.deps.extractor.extract(chunk('c-1'));
    expect(r1.kind).toBe('ok');
    expect(A.requests).toHaveLength(1);
    expect(w.env['KW_TEST_ENDPOINT']).toBe(B.origin);
    expect(w.stats()).toMatchObject({ writes: 1 });
    const r2 = await w.deps.extractor.extract(chunk('c-2'));
    expect(r2.kind).toBe('ok');
    expect(w.stats().hits).toBe(0);
    expect(B.requests).toHaveLength(1);
  });

  it('端点变量被删(目的地不可解析):绕过缓存(不读不写),管线拒绝,零外发', async () => {
    const A = await stub(kind);
    const w = await wire(kind, A.origin);
    await w.deps.extractor.extract(chunk('c-1'));
    const aBytes = A.bytesIn;
    delete w.env['KW_TEST_ENDPOINT'];
    const r = await w.deps.extractor.extract(chunk('c-2'));
    expect(r).toEqual({ kind: 'failed', cause: 'budget_denied' });
    expect(A.bytesIn).toBe(aBytes);
    expect(w.stats()).toMatchObject({ hits: 0, bypassed: 1 });
  });
});
