import { afterEach, describe, expect, it } from 'vitest';
import { buildExtractKey } from '../../src/cache/key.js';
import {
  EXTRACT_PROMPT_VERSION,
  extractPromptCfgOf,
  extractSystemOf,
} from '../../src/model/extract.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { CHUNKER_VERSION, CONTRACT_VERSION } from '../../src/util/versions.js';
import { normalizeEndpoint } from '../../src/util/endpoint.js';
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

/** M-RESP-CACHE-KEY 的生产路径:协议经 wirePipeline(组合根)传入键,不靠直接调用纯函数。 */
describe('协议 × 抽取缓存键(经 wirePipeline)', () => {
  it('同一目的地 / 同一文本:缺省协议先写;切 responses 不命中旧条目、另写新键;同协议各自命中;缺省键与不含协议字段的手算键一致', async () => {
    const g = VENDORS.gateway;
    const r = VENDORS['gateway-responses'];
    const text = body('gateway'); // 复用同一抽取结果文本,只换外壳
    const inner = JSON.parse(text) as { choices: Array<{ message: { content: string } }> };
    const payload = inner.choices[0]!.message.content;
    const A = await startReplayServer(
      parseCassette({
        steps: [
          { respond: { status: 200, body: JSON.stringify(g.ok(payload, g.usage(7, 3))) } },
          { respond: { status: 200, body: JSON.stringify(r.ok(payload, r.usage(7, 3))) } },
        ],
      }),
      { expectCred: g.auth(KEY) },
    );
    live.push(A);
    const cli = cliEnv();
    const counts: Counts = { transports: 0, factories: 0 };
    installSeams(cli, 'gateway', counts);
    (cli.host as { env: unknown }).env = { KW_TEST_ENDPOINT: A.origin, KW_TEST_API_KEY: KEY };
    const base = await realCfg(cli, 'gateway', A.origin);
    const cfgG = {
      ...base,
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
    const cfgR = { ...cfgG, model: { ...cfgG.model, protocol: 'responses' as const } };
    cli.mem.mkdirp(`${cfgG.paths.data_dir}/ledger`, 0o700);
    const wireOf = async (cfg: typeof cfgG) => {
      const approved = await approveAndConstruct(cfg, cli.host);
      return wirePipeline(cfg, cli.host, approved, 'b-1');
    };
    const statsOf = (w: Awaited<ReturnType<typeof wireOf>>): CacheStats =>
      (w.deps.extractor as unknown as { cacheStats: CacheStats }).cacheStats;

    const wg = await wireOf(cfgG);
    expect((await wg.deps.extractor.extract(chunk('c-1'))).kind).toBe('ok');
    expect(A.requests.map((q) => q.path)).toEqual(['/chat/completions']);

    // 切协议:同文本不得命中缺省协议写下的条目 -> 真发 /responses,并另写新键
    const wr = await wireOf(cfgR);
    expect((await wr.deps.extractor.extract(chunk('c-2'))).kind).toBe('ok');
    expect(statsOf(wr).hits).toBe(0);
    expect(A.requests.map((q) => q.path)).toEqual(['/chat/completions', '/responses']);

    // 各自协议再取:都命中,桩不再收到请求
    expect((await wr.deps.extractor.extract(chunk('c-3'))).kind).toBe('ok');
    expect((await (await wireOf(cfgG)).deps.extractor.extract(chunk('c-4'))).kind).toBe('ok');
    expect(A.requests).toHaveLength(2);
    expect(statsOf(wr).hits).toBe(1);

    // 缓存目录里恰有两个键:缺省 = 不含协议字段的手算键(逐字节不变),responses = 加协议字段的键
    const run = {
      adapter: 'gateway',
      model: 'm-x',
      temperature: cfgG.model.params.temperature,
      max_output_tokens: cfgG.model.params.max_output_tokens,
      endpoint: A.origin,
      system: extractSystemOf(extractPromptCfgOf(cfgG)),
    };
    const kDefault = buildExtractKey(chunk('x'), run);
    const kResp = buildExtractKey(chunk('x'), { ...run, protocol: 'responses' });
    // 独立手算:旧键的字段集合 + protocol: 'responses',不经生产的键函数
    const handResp = sha256Hex(
      canonicalJson({
        kind: 'extract',
        chunk_text_sha256: sha256Hex(chunk('x').text),
        chunker_version: CHUNKER_VERSION,
        prompt_version: EXTRACT_PROMPT_VERSION,
        contract_version: CONTRACT_VERSION,
        adapter: 'gateway',
        model: 'm-x',
        temperature: run.temperature,
        max_output_tokens: run.max_output_tokens,
        destination_sha256: sha256Hex(normalizeEndpoint(A.origin) ?? ''),
        system_sha256: sha256Hex(run.system),
        protocol: 'responses',
      }),
    );
    expect(kResp).toBe(handResp);
    expect(kDefault).not.toBeNull();
    expect(kResp).not.toBe(kDefault);
    const files = cli.mem
      .walk(`${cfgG.paths.data_dir}/cache/extract`)
      .filter((f) => f.endsWith('.json'))
      .map((f) =>
        f
          .split('/')
          .pop()!
          .replace(/\.json$/, ''),
      )
      .sort();
    expect(files).toEqual([kDefault, kResp].sort());
  });
});
