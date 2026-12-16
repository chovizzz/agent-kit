import { describe, expect, it } from 'vitest';
import { createCachedExtractor } from '../../src/cache/cached-extractor.js';
import {
  createModelCandidateSource,
  EXTRACT_SYSTEM,
  extractUser,
} from '../../src/model/extract.js';
import { createModelSupportJudge, JUDGE_SYSTEM, judgeUser } from '../../src/model/judge.js';
import type { ModelPipeline, PipelineResult } from '../../src/ports/model.js';
import type { Candidate, Chunk } from '../../src/ports/types.js';
import { makeModelEnv, scriptOf } from '../helpers/model-env.js';
import {
  chunkOf,
  FILE,
  judgeReqOf,
  newProvenance,
  QUOTE,
  TEXT,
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
      pipeline: viaTagged(e),
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 100,
      provenance: p,
    });
    const r = await src.extract(asChunk());
    expect(r.kind).toBe('ok');
    expect(e.sent).toEqual([{ system: EXTRACT_SYSTEM, user: extractUser(asChunk()) }]);
    expect(p.hasCandidates({ text: TEXT }, [QUOTE])).toBe(true);
  });
  it('引文不是块子串的候选:抽取结果仍返回,但没有候选记录(后续 verify 无来源)', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: candText('INVENTED QUOTE') } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    const src = createModelCandidateSource({
      pipeline: viaTagged(e),
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 100,
      provenance: p,
    });
    expect((await src.extract(asChunk())).kind).toBe('ok');
    expect(p.hasCandidates({ text: TEXT }, ['INVENTED QUOTE'])).toBe(false);
    expect(p.verifySend(judgeReqOf({ quote: 'INVENTED QUOTE' }))).toBeNull();
  });
  it('文件不在锁内 / 摘要不符:该块失败(provenance),零请求;不记入 stats.denied', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: candText(QUOTE) } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    const src = createModelCandidateSource({
      pipeline: viaTagged(e),
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 100,
      provenance: p,
    });
    for (const o of [{ file: 'docs/other.md' }, { file_sha256: 'e'.repeat(64) }]) {
      expect(await src.extract(asChunk(o))).toEqual({ kind: 'failed', cause: 'provenance' });
    }
    expect(e.adapter.calls).toBe(0);
    expect(src.stats.denied).toEqual([]);
  });
  it('管线拒绝 provenance -> 该块失败(provenance);其余层语义不变', async () => {
    const p = newProvenance();
    const stub: ModelPipeline = {
      call: async (): Promise<PipelineResult> => ({ kind: 'denied', layer: 'provenance' }),
    };
    const src = createModelCandidateSource({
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
