import { EXTRACT_SYSTEM } from '../helpers/extract-system.js';
import { describe, expect, it } from 'vitest';
import { createFsCandidateCache } from '../../src/cache/candidate-cache.js';
import { createCachedExtractor } from '../../src/cache/cached-extractor.js';
import { createModelCandidateSource } from '../../src/model/extract.js';
import { PathGuard } from '../../src/paths/guard.js';
import type { Destination, ModelPipeline, PipelineResult, Usage } from '../../src/ports/model.js';
import type { Candidate, CandidateSource, Chunk, ExtractResult } from '../../src/ports/types.js';
import { sha256Hex } from '../../src/util/hash.js';
import { FaultFs } from '../helpers/fault-fs.js';
import { MemFs } from '../helpers/mem-fs.js';
import { buildPipe, issuedRecord } from '../helpers/pipe.js';

const D = '/home/u/.kw/demo';
const DIR = `${D}/cache/extract`;
const exact: Usage = { kind: 'exact', input_tokens: 10, output_tokens: 5 };

const chunkOf = (id: string, text = '块文本'): Chunk =>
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

const modelText = (quotes: string[]): string =>
  JSON.stringify({
    candidates: quotes.map((q) => ({
      quote: q,
      statement_type: 'status',
      entity_type: 'task',
      entity_key: 'Alpha',
      attribute: 'status',
      value: 'done',
      statement: 'Alpha is done',
    })),
  });

function files(mem: MemFs): string[] {
  return mem.exists(DIR) ? mem.walk(DIR).filter((p) => !p.endsWith('/')) : [];
}

function setup(
  over: {
    fault?: (ff: FaultFs) => void;
    keyOf?: (c: Chunk) => string | null;
    writeKeyOf?: (c: Chunk, sentTo: Destination | undefined) => string | null;
  } = {},
) {
  const mem = new MemFs();
  mem.mkdirp(D, 0o700);
  const guard = new PathGuard({ fs: mem, uid: 1000, toolRepoRoot: '/repo', allowInsideGit: false });
  let n = 0;
  const ff = new FaultFs(mem);
  over.fault?.(ff);
  const cache = createFsCandidateCache({
    fs: ff,
    dir: DIR,
    guard,
    newNonce: () => `n${n++}`,
  });
  const calls: string[] = [];
  let next: PipelineResult = { kind: 'ok', text: modelText(['q1']), usage: exact };
  const pipeline: ModelPipeline = {
    async call(req) {
      calls.push(req.call_id);
      return next;
    },
  };
  const ex = createCachedExtractor({
    cache,
    keyOf: over.keyOf ?? ((c) => sha256Hex(c.text)),
    ...(over.writeKeyOf ? { writeKeyOf: over.writeKeyOf } : {}),
    makeInner: (onExact) =>
      createModelCandidateSource({
        system: EXTRACT_SYSTEM,
        pipeline,
        buildId: 'b',
        categoryOf: () => 'docs',
        maxOutputTokens: 100,
        onExact,
      }),
  });
  return { mem, cache, ex, calls, set: (r: PipelineResult) => (next = r) };
}

describe('C5.2 命中:不调模型、结果与首次一致、块 id 取当前', () => {
  it('第二次同文本不同块 id:零调用;候选相同、chunk_id 是新的;stats 计命中', async () => {
    const s = setup();
    const r1 = await s.ex.extract(chunkOf('c-1'));
    const r2 = await s.ex.extract(chunkOf('c-2'));
    expect(s.calls).toHaveLength(1);
    expect(r1.kind === 'ok' && r1.candidates.map((c) => c.chunk_id)).toEqual(['c-1']);
    expect(r2.kind === 'ok' && r2.candidates.map((c) => c.chunk_id)).toEqual(['c-2']);
    const strip = (r: ExtractResult): unknown =>
      r.kind === 'ok' ? r.candidates.map((c) => ({ ...c, chunk_id: undefined })) : null;
    expect(strip(r2)).toEqual(strip(r1));
    expect(s.ex.cacheStats).toMatchObject({ hits: 1, misses: 1, corrupt: 0, writes: 1 });
  });
  it('不同文本 -> 各自未命中各调一次', async () => {
    const s = setup();
    await s.ex.extract(chunkOf('c-1', 'A'));
    await s.ex.extract(chunkOf('c-2', 'B'));
    expect(s.calls).toHaveLength(2);
    expect(s.ex.cacheStats.hits).toBe(0);
  });
  it('stats 出口保留:denials 仍读得到 inner 的 stats.denied', async () => {
    const s = setup();
    s.set({ kind: 'denied', layer: 'build' });
    const r = await s.ex.extract(chunkOf('c-1'));
    expect(r).toEqual({ kind: 'failed', cause: 'budget_denied' });
    expect(s.ex.stats.denied).toEqual(['build']);
  });
});

describe('C5.2b 写入键取实际发送的目的地(sent_to),不在写时重新现取', () => {
  const GW = ['https:', '', 'gw-a.example:443'].join('/');
  const SENT: Destination = { adapter: 'gateway', endpoint: GW, account: 'acct' };
  const writeKey = (c: Chunk, d: Destination | undefined): string | null =>
    d === undefined ? null : sha256Hex(`${d.endpoint}\0${c.text}`);
  it('管线结果带 sent_to -> 写入键由它派生(与读侧现取的键不同,条目仍落在发送目的地的键下)', async () => {
    const seen: Array<Destination | undefined> = [];
    const s = setup({
      keyOf: (c) => sha256Hex(`current\0${c.text}`),
      writeKeyOf: (c, d) => {
        seen.push(d);
        return writeKey(c, d);
      },
    });
    s.set({ kind: 'ok', text: modelText(['q1']), usage: exact, sent_to: SENT });
    await s.ex.extract(chunkOf('c-1'));
    expect(seen).toEqual([SENT]);
    const want = sha256Hex(`${GW}\0块文本`);
    expect(files(s.mem)).toEqual([`${want.slice(0, 2)}/${want}.json`]);
    // 读侧键(现取目的地)没有条目 -> 不命中、再调一次
    await s.ex.extract(chunkOf('c-2'));
    expect(s.calls).toHaveLength(2);
    expect(s.ex.cacheStats.hits).toBe(0);
  });
  it('管线结果没有 sent_to -> writeKeyOf 收到 undefined,返回 null -> 不写(不回退到现取)', async () => {
    const seen: Array<Destination | undefined> = [];
    const s = setup({
      writeKeyOf: (c, d) => {
        seen.push(d);
        return writeKey(c, d);
      },
    });
    await s.ex.extract(chunkOf('c-1'));
    expect(seen).toEqual([undefined]);
    expect(files(s.mem)).toEqual([]);
    expect(s.ex.cacheStats.writes).toBe(0);
  });
});

describe('C5.5 只缓存 ok 且用量精确:其余一律不落盘', () => {
  const nonCacheable: Array<[string, PipelineResult]> = [
    ['ok + usage unknown', { kind: 'ok', text: modelText(['q']), usage: { kind: 'unknown' } }],
    ['usage_unknown 带文本', { kind: 'usage_unknown', text: modelText(['q']), cause: 'x' }],
    ['policy_refusal', { kind: 'policy_refusal', code: 'p', usage: exact }],
    ['retryable', { kind: 'retryable', cause: 'timeout', usage: { kind: 'unknown' } }],
    ['protocol_error', { kind: 'protocol_error', code: 'bad', usage: exact }],
    ['denied', { kind: 'denied', layer: 'daily' }],
    ['ok 但文本解析失败', { kind: 'ok', text: 'not json', usage: exact }],
    ['ok 但候选畸形', { kind: 'ok', text: '{"candidates":[{"quote":1}]}', usage: exact }],
  ];
  for (const [name, r] of nonCacheable)
    it(`${name} -> 缓存目录无任何文件,下一次仍调用`, async () => {
      const s = setup();
      s.set(r);
      await s.ex.extract(chunkOf('c-1'));
      expect(files(s.mem)).toEqual([]);
      await s.ex.extract(chunkOf('c-2'));
      expect(s.calls).toHaveLength(2);
      expect(s.ex.cacheStats.writes).toBe(0);
    });
  it('对照:ok + exact -> 恰一个文件', async () => {
    const s = setup();
    await s.ex.extract(chunkOf('c-1'));
    expect(files(s.mem)).toHaveLength(1);
  });
});

describe('C5.4 缓存不存请求体 / 响应原文 / 块全文', () => {
  it('请求独有的哨兵(块里未被引文覆盖的位置、块 id、文件名)与响应里的非候选文本都不在缓存字节里', async () => {
    const s = setup();
    const sentinel = ['SENT', 'INEL', '-', 'in-chunk-only'].join('');
    const text = `${sentinel} 前缀。引文 q1 在此。`;
    s.set({
      kind: 'ok',
      text: '{"note":"RESPONSE-ONLY-NOTE",' + modelText(['q1']).slice(1),
      usage: exact,
    });
    await s.ex.extract(chunkOf('chunk-id-sentinel', text));
    const all = files(s.mem)
      .map((f) => s.mem.readText(`${DIR}/${f}`))
      .join('\n');
    expect(all.length).toBeGreaterThan(0);
    for (const bad of [
      sentinel,
      'chunk-id-sentinel',
      'RESPONSE-ONLY-NOTE',
      'docs/a.md',
      'kw extract v1',
    ])
      expect(all, bad).not.toContain(bad);
  });
});

describe('C5.6 损坏条目 = 未命中并重新调用,不抛;自愈', () => {
  it('篡改后 -> corrupt 计数 + 调模型 + 重写;随后命中', async () => {
    const s = setup();
    await s.ex.extract(chunkOf('c-1'));
    const f = files(s.mem)[0] as string;
    s.mem.writeFile(`${DIR}/${f}`, '{"v":1', 0o600);
    const r = await s.ex.extract(chunkOf('c-2'));
    expect(r.kind).toBe('ok');
    expect(s.calls).toHaveLength(2);
    expect(s.ex.cacheStats.corrupt).toBe(1);
    await s.ex.extract(chunkOf('c-3'));
    expect(s.calls).toHaveLength(2);
    expect(s.ex.cacheStats.hits).toBe(1);
  });
  it('缓存实现自己抛错(违反端口)-> 装饰层兜住,按 corrupt 处理并调模型', async () => {
    const ex = createCachedExtractor({
      cache: {
        get: () => Promise.reject(new Error('boom')),
        put: () => Promise.reject(new Error('boom')),
      },
      keyOf: () => 'k',
      makeInner: (onExact) =>
        createModelCandidateSource({
          system: EXTRACT_SYSTEM,
          pipeline: { call: async () => ({ kind: 'ok', text: modelText(['q']), usage: exact }) },
          buildId: 'b',
          categoryOf: () => 'docs',
          maxOutputTokens: 1,
          onExact,
        }),
    });
    expect((await ex.extract(chunkOf('c'))).kind).toBe('ok');
    expect(ex.cacheStats).toMatchObject({ corrupt: 1, write_failed: 1 });
  });
});

describe('写失败 / 绕过', () => {
  it('写入失败(rename 抛 I/O 错)-> 抽取结果仍 ok,计 write_failed,最终路径无文件', async () => {
    const s = setup({ fault: (ff) => ff.failWhen((op) => op === 'rename') });
    const r = await s.ex.extract(chunkOf('c-1'));
    expect(r.kind).toBe('ok');
    expect(s.ex.cacheStats).toMatchObject({ writes: 0, write_failed: 1 });
  });
  it('keyOf 返回 null(目的地不可解析)-> 绕过:不读不写,每次都调模型,计 bypassed', async () => {
    const s = setup({ keyOf: () => null });
    await s.ex.extract(chunkOf('c-1'));
    await s.ex.extract(chunkOf('c-2'));
    expect(s.calls).toHaveLength(2);
    expect(files(s.mem)).toEqual([]);
    expect(s.ex.cacheStats).toMatchObject({ bypassed: 2, hits: 0, misses: 0 });
  });
  it('命中不经 inner:inner 被替换成「一调用就抛」的源,命中仍返回结果', async () => {
    const s = setup();
    await s.ex.extract(chunkOf('c-1'));
    const boom: CandidateSource & { stats: never } = {
      stats: { denied: [], model_declared_span_ignored: 0, candidates_truncated: 0 } as never,
      extract: () => Promise.reject(new Error('must not be called')),
    };
    const ex2 = createCachedExtractor({
      cache: s.cache,
      keyOf: (c) => sha256Hex(c.text),
      makeInner: () => boom,
    });
    expect((await ex2.extract(chunkOf('c-9'))).kind).toBe('ok');
  });
});

describe('C5.3 重绑:缓存里的候选仍要过 bindEvidence', () => {
  const md = (w: Parameters<Parameters<typeof buildPipe>[0]>[0], name: string): void => {
    w.addSource('docs', '/c/docs');
    w.mem.writeFile(`/c/docs/${name}`, '# 标题\nAlpha status is done today.\n');
  };
  it('新快照(不同块 id、同文本):命中候选重盖块 id 后经 verifier 签发,证据的 chunk_id 是新块', async () => {
    const p1 = await buildPipe((w) => md(w, 'a.md'));
    const p2 = await buildPipe((w) => md(w, 'b.md'));
    const c1 = p1.chunkOf('docs/a.md');
    const c2 = p2.chunkOf('docs/b.md');
    expect(c1.text).toBe(c2.text);
    expect(c1.chunk_id).not.toBe(c2.chunk_id);
    const s = setup();
    s.set({ kind: 'ok', text: modelText(['Alpha status is done']), usage: exact });
    await s.ex.extract(c1);
    const r = await s.ex.extract(c2);
    expect(s.calls).toHaveLength(1);
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    const rec = issuedRecord(await p2.verifier.verify(r.candidates[0] as Candidate, c2, p2.snap));
    expect(rec.evidence.chunk_id).toBe(c2.chunk_id);
    expect(rec.evidence.snapshot_id).toBe(p2.snap.manifest.snapshot_id);
  });
  it('键相同但缓存体里的引文被篡改成块里没有的文字 -> 重绑失败(quote_not_found),不进事实', async () => {
    const p = await buildPipe((w) => md(w, 'a.md'));
    const c = p.chunkOf('docs/a.md');
    const s = setup();
    s.set({ kind: 'ok', text: modelText(['Alpha status is done']), usage: exact });
    await s.ex.extract(c);
    const f = files(s.mem)[0] as string;
    const path = `${DIR}/${f}`;
    const j = JSON.parse(s.mem.readText(path)) as { candidates: Array<{ quote: string }> };
    // 篡改后重算摘要(有写权限的本机进程能做到;威胁模型见 16.5):只能靠重绑挡住
    const tampered = {
      v: 1,
      key: f.split('/')[1]?.replace('.json', ''),
      candidates: [{ ...j.candidates[0], quote: 'Alpha status was never done' }],
    };
    const { canonicalJson } = await import('../../src/util/hash.js');
    s.mem.writeFile(
      path,
      JSON.stringify({ ...tampered, sha256: sha256Hex(canonicalJson(tampered)) }),
      0o600,
    );
    const r = await s.ex.extract(c);
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(s.calls).toHaveLength(1);
    const o = await p.verifier.verify(r.candidates[0] as Candidate, c, p.snap);
    expect(o.kind).toBe('rejected');
  });
  it('缓存的 field.record_index 错位(指向别的记录 / 不存在的记录)-> 绑定拒绝,不会绑到别的记录', async () => {
    const p = await buildPipe((w) => {
      w.addSource('j', '/c/j', {
        include: ['*.json'],
        format: 'json',
        json: { records_pointer: '', key_pointer: '/id' },
      });
      w.mem.writeFile(
        '/c/j/a.json',
        '[{"id":"T1","status":"alpha ok"},{"id":"T2","status":"beta ok"}]',
      );
    });
    const c = p.chunks.find((x) => x.file === 'j/a.json') as Chunk;
    const mk = (quote: string, record_index: number): Candidate => ({
      chunk_id: c.chunk_id,
      quote,
      statement_type: 'status',
      entity_type: 'task',
      entity_key: 'T1',
      attribute: 'status',
      value: 'ok',
      statement: 's',
      field: { kind: 'json', record_index, pointer: '/status' },
    });
    // 引文在记录 0,缓存里错位成记录 1(记录 1 的 /status 是 beta ok)
    expect((await p.verifier.verify(mk('alpha ok', 1), c, p.snap)).kind).toBe('rejected');
    // 不存在的记录
    expect((await p.verifier.verify(mk('alpha ok', 7), c, p.snap)).kind).toBe('rejected');
  });
});
