import { describe, expect, it } from 'vitest';
import { createCachedExtractor } from '../../src/cache/cached-extractor.js';
import { createModelCandidateSource, extractUser } from '../../src/model/extract.js';
import { EXTRACT_SYSTEM } from '../helpers/extract-system.js';
import { createModelSupportJudge, JUDGE_SYSTEM, judgeUser } from '../../src/model/judge.js';
import type { ModelPipeline, PipelineResult } from '../../src/ports/model.js';
import type { Candidate, Chunk } from '../../src/ports/types.js';
import { makeModelEnv, scriptOf } from '../helpers/model-env.js';
import {
  candidateOf,
  chunkOf,
  FILE,
  judgeReqOf,
  newProvenance,
  QUOTE,
} from '../helpers/provenance-env.js';

/**
 * KW5 S5.3b-2:抽取 / 判定两个生产者接入来源标签——发送字节与既有请求逐字节相同、候选记录由抽取阶段在产出时签发、
 * 链断 / 缓存命中缺证据 / 重启后 = 零请求(不补签、不降级)。全部合成数据。
 */
const BUDGET = { build_max_tokens: 100_000, call_max_tokens: 10_000 };
const candText = (quote: string): string =>
  JSON.stringify({
    candidates: [
      {
        quote,
        statement_type: 'status',
        entity_type: 'service',
        entity_key: 'window',
        attribute: 'opens',
        value: 'Tuesday',
        statement: 'Opens Tuesday',
      },
    ],
  });
const VERDICTS = JSON.stringify({
  verdicts: {
    entity: 'supported',
    attribute: 'supported',
    statement: 'supported',
    value: 'supported',
  },
});
const asChunk = (o: Parameters<typeof chunkOf>[0] = {}): Chunk => chunkOf(o) as unknown as Chunk;
const viaTagged = (e: ReturnType<typeof makeModelEnv>): ModelPipeline => ({
  call: (req) => e.callTagged(req as never),
});

describe('抽取:带来源发送,字节与既有请求相同', () => {
  it('system / user 与既有拼法逐字节相同;候选记录在产出时签发', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: candText(QUOTE) } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    const src = createModelCandidateSource({
      system: EXTRACT_SYSTEM,
      pipeline: viaTagged(e),
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 100,
      provenance: p,
    });
    const r = await src.extract(asChunk());
    expect(r.kind).toBe('ok');
    expect(e.sent).toEqual([{ system: EXTRACT_SYSTEM, user: extractUser(asChunk()) }]);
    expect(p.hasCandidates(chunkOf(), [candidateOf()])).toBe(true);
  });
  it('引文不是块子串的候选:抽取结果仍返回,但没有候选记录(后续 verify 无来源)', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: candText('INVENTED QUOTE') } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    const src = createModelCandidateSource({
      system: EXTRACT_SYSTEM,
      pipeline: viaTagged(e),
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 100,
      provenance: p,
    });
    expect((await src.extract(asChunk())).kind).toBe('ok');
    expect(p.hasCandidates(chunkOf(), [candidateOf('INVENTED QUOTE')])).toBe(false);
    expect(p.verifySend(judgeReqOf({ quote: 'INVENTED QUOTE' }))).toBeNull();
  });
  it('文件不在锁内 / 摘要不符:该块失败(provenance),零请求;不记入 stats.denied', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: candText(QUOTE) } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    const inner = viaTagged(e);
    let calls = 0;
    const src = createModelCandidateSource({
      system: EXTRACT_SYSTEM,
      pipeline: { call: (r, c) => (calls++, inner.call(r, c)) },
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 100,
      provenance: p,
    });
    for (const o of [{ file: 'docs/other.md' }, { file_sha256: 'e'.repeat(64) }]) {
      expect(await src.extract(asChunk(o))).toEqual({ kind: 'failed', cause: 'provenance' });
    }
    // 无记录就停在抽取阶段:不退回裸请求去碰管线(不靠管线入口兜底)
    expect(calls).toBe(0);
    expect(e.adapter.calls).toBe(0);
    expect(src.stats.denied).toEqual([]);
  });
  it('管线拒绝 provenance -> 该块失败(provenance);其余层语义不变', async () => {
    const p = newProvenance();
    const stub: ModelPipeline = {
      call: async (): Promise<PipelineResult> => ({ kind: 'denied', layer: 'provenance' }),
    };
    const src = createModelCandidateSource({
      system: EXTRACT_SYSTEM,
      pipeline: stub,
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 100,
      provenance: p,
    });
    expect(await src.extract(asChunk())).toEqual({ kind: 'failed', cause: 'provenance' });
    expect(src.stats.denied).toEqual([]);
  });
});

describe('判定:带来源发送;链断 / 重启后零请求', () => {
  const extractFirst = async (p: ReturnType<typeof newProvenance>) => {
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: candText(QUOTE) } }, { ok: { text: VERDICTS } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    const pipeline = viaTagged(e);
    await createModelCandidateSource({
      system: EXTRACT_SYSTEM,
      pipeline,
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 100,
      provenance: p,
    }).extract(asChunk());
    return { e, pipeline };
  };
  it('抽取记录过的候选 -> 判定请求字节 = JUDGE_SYSTEM + judgeUser(req),结果 ok', async () => {
    const p = newProvenance();
    const { e, pipeline } = await extractFirst(p);
    const j = createModelSupportJudge({
      pipeline,
      buildId: 'b',
      categories: ['docs'],
      maxOutputTokens: 512,
      provenance: p,
    });
    const req = judgeReqOf();
    const r = await j.judge(req);
    expect(r.kind).toBe('ok');
    expect(e.sent[1]).toEqual({ system: JUDGE_SYSTEM, user: judgeUser(req) });
    expect(j.denied).toEqual([]);
  });
  it('畸形判定请求(getter / 异常代理 / 多余键)从 judge() 入口进来:不执行、不抛,零请求,记 provenance 拒绝', async () => {
    const p = newProvenance();
    const { e, pipeline } = await extractFirst(p);
    const j = createModelSupportJudge({
      pipeline,
      buildId: 'b',
      categories: ['docs'],
      maxOutputTokens: 512,
      provenance: p,
    });
    const before = e.sent.length;
    let ran = 0;
    const getter = Object.defineProperty({ ...judgeReqOf() }, 'quote', {
      enumerable: true,
      get: () => (ran++, QUOTE),
    });
    const boom = new Proxy(judgeReqOf(), {
      ownKeys() {
        throw new Error('trap');
      },
    });
    const bad = [getter, boom, { ...judgeReqOf(), extra: 1 }];
    for (const b of bad)
      expect(await j.judge(b as never)).toEqual({ kind: 'failed', cause: 'protocol_error' });
    expect(ran).toBe(0);
    expect(j.denied).toEqual(['provenance', 'provenance', 'provenance']);
    expect(e.sent.length).toBe(before);
  });
  it('链断(引文从未被抽取阶段签发)-> 零请求,记 provenance 拒绝供构建否决', async () => {
    const p = newProvenance();
    const { e, pipeline } = await extractFirst(p);
    const before = e.adapter.calls;
    const j = createModelSupportJudge({
      pipeline,
      buildId: 'b',
      categories: ['docs'],
      maxOutputTokens: 512,
      provenance: p,
    });
    expect(await j.judge(judgeReqOf({ quote: 'Tuesday' }))).toEqual({
      kind: 'failed',
      cause: 'protocol_error',
    });
    expect(j.denied).toEqual(['provenance']);
    expect(e.adapter.calls).toBe(before);
  });
  it('模拟重启(新实例,登记清空):同一判定请求零请求(M-S53B-TAG-NO-BACKFILL)', async () => {
    const { e, pipeline } = await extractFirst(newProvenance());
    const before = e.adapter.calls;
    const j = createModelSupportJudge({
      pipeline,
      buildId: 'b',
      categories: ['docs'],
      maxOutputTokens: 512,
      provenance: newProvenance(),
    });
    expect((await j.judge(judgeReqOf())).kind).toBe('failed');
    expect(j.denied).toEqual(['provenance']);
    expect(e.adapter.calls).toBe(before);
  });
  it('对照:不给 provenance 的判定器保持既有行为(裸 system / user)', async () => {
    const e = makeModelEnv({ script: scriptOf({ ok: { text: VERDICTS } }), budget: BUDGET });
    const j = createModelSupportJudge({
      pipeline: {
        call: (req) =>
          Promise.resolve(e.call((req as { user: string }).user, { purpose: 'verify' })) as never,
      },
      buildId: 'b',
      categories: ['docs'],
      maxOutputTokens: 512,
    });
    expect((await j.judge(judgeReqOf())).kind).toBe('ok');
  });
});

describe('缓存命中缺证据 = 未命中(M-S53B-TAG-NO-BACKFILL;缓存键与条目格式不改)', () => {
  const cand: Candidate = {
    chunk_id: 'chunk-1',
    quote: QUOTE,
    statement_type: 'status',
    entity_type: 'service',
    entity_key: 'window',
    attribute: 'opens',
    value: 'Tuesday',
    statement: 'Opens Tuesday',
  };
  const setup = (has: boolean | undefined) => {
    const calls: string[] = [];
    const ex = createCachedExtractor({
      cache: {
        get: async () => ({ kind: 'hit', candidates: [cand] }),
        put: async () => undefined,
      },
      keyOf: () => 'k',
      makeInner: () => ({
        extract: async (c: Chunk) => {
          calls.push(c.chunk_id);
          return { kind: 'ok' as const, candidates: [cand] };
        },
      }),
      ...(has === undefined ? {} : { hitHasProvenance: () => has }),
    });
    return { ex, calls };
  };
  it('缺证据:不放行命中,改走 inner 重新抽取;计未命中', async () => {
    const s = setup(false);
    expect((await s.ex.extract(asChunk())).kind).toBe('ok');
    expect(s.calls).toEqual(['chunk-1']);
    expect(s.ex.cacheStats).toMatchObject({ hits: 0, misses: 1 });
  });
  it('有证据:命中,零 inner 调用;未给开关(夹具路径)= 既有行为', async () => {
    const a = setup(true);
    await a.ex.extract(asChunk());
    expect(a.calls).toEqual([]);
    expect(a.ex.cacheStats.hits).toBe(1);
    const b = setup(undefined);
    await b.ex.extract(asChunk());
    expect(b.calls).toEqual([]);
  });
  it('FILE 常量自检:合成路径不含真内容', () => {
    expect(FILE).toBe('docs/guide.md');
  });
});

describe('缓存装饰器接真实证据查询(与组合根同一钩子形态)', () => {
  /** 内存缓存:put 存,get 按块 id 重盖(与真实缓存同语义),不经任何证据。 */
  const memCache = () => {
    const m = new Map<string, Candidate[]>();
    return {
      m,
      cache: {
        get: async (k: string, chunkId: string) => {
          const c = m.get(k);
          return c === undefined
            ? ({ kind: 'miss' } as const)
            : ({
                kind: 'hit',
                candidates: c.map((x) => ({ ...x, chunk_id: chunkId })),
              } as const);
        },
        put: async (k: string, c: readonly Candidate[]) => void m.set(k, [...c]),
      },
    };
  };
  const mkEx = (
    p: ReturnType<typeof newProvenance>,
    mc: ReturnType<typeof memCache>,
    value = 'Tuesday',
  ) => {
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: candText(QUOTE).replace('Tuesday', value) } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    const ex = createCachedExtractor({
      cache: mc.cache,
      keyOf: () => 'k',
      writeKeyOf: () => 'k',
      makeInner: (onExact) =>
        createModelCandidateSource({
          system: EXTRACT_SYSTEM,
          pipeline: viaTagged(e),
          buildId: 'b',
          categoryOf: () => 'docs',
          maxOutputTokens: 100,
          provenance: p,
          onExact,
        }),
      hitHasProvenance: (chunk, cands) => p.hasCandidates(chunk, cands),
    });
    return { e, ex };
  };
  it('同一实例、同一块:第一次 miss 抽取并写缓存,第二次命中零请求;缓存读取本身不补签', async () => {
    const p = newProvenance();
    const mc = memCache();
    const { e, ex } = mkEx(p, mc);
    expect((await ex.extract(asChunk())).kind).toBe('ok');
    expect(e.adapter.calls).toBe(1);
    expect((await ex.extract(asChunk())).kind).toBe('ok');
    expect(e.adapter.calls).toBe(1);
    expect(ex.cacheStats).toMatchObject({ hits: 1, misses: 1 });
  });
  it('重启后(新实例、缓存里是旧条目):命中缺证据 -> 重新抽取(请求发出),命中数 0', async () => {
    const mc = memCache();
    await mkEx(newProvenance(), mc).ex.extract(asChunk());
    expect(mc.m.size).toBe(1);
    const second = mkEx(newProvenance(), mc);
    expect((await second.ex.extract(asChunk())).kind).toBe('ok');
    expect(second.e.adapter.calls).toBe(1);
    expect(second.ex.cacheStats).toMatchObject({ hits: 0, misses: 1 });
  });
  it('同文本异块:另一块有证据不算;旧条目里引文相同、其余字段不同的候选不算命中', async () => {
    const p = newProvenance();
    const mc = memCache();
    await mkEx(p, mc).ex.extract(asChunk());
    const b = mkEx(p, mc);
    await b.ex.extract(asChunk({ chunk_id: 'chunk-2' }));
    expect(b.e.adapter.calls).toBe(1);
    // 旧条目被改成「引文相同、value 不同」的候选:该块自己产出的完整候选不含它 -> 不命中
    const q = newProvenance();
    const mc2 = memCache();
    const first = mkEx(q, mc2);
    await first.ex.extract(asChunk());
    mc2.m.set('k', [{ ...(mc2.m.get('k') as Candidate[])[0], value: 'Friday' } as Candidate]);
    const again = mkEx(q, mc2);
    await again.ex.extract(asChunk());
    expect(again.e.adapter.calls).toBe(1);
  });
});
