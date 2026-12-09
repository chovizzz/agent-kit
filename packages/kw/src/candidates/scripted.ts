import type { Candidate, CandidateSource, Chunk, ExtractResult } from '../ports/types.js';

/**
 * 1a 的 `CandidateSource` fake:直接给候选,不经 ModelAdapter、不经预算(ROADMAP)。
 * 按 chunk 选脚本:`byChunk(chunk)` 返回该块的结果;缺省 = 无候选(`ok + []`)。
 */
export class ScriptedCandidateSource implements CandidateSource {
  constructor(
    private readonly byChunk: (chunk: Chunk) => ExtractResult | Candidate[] | undefined,
  ) {}
  async extract(chunk: Chunk): Promise<ExtractResult> {
    const r = this.byChunk(chunk);
    if (r === undefined) return { kind: 'ok', candidates: [] };
    if (Array.isArray(r))
      return { kind: 'ok', candidates: r.map((c) => ({ ...c, chunk_id: chunk.chunk_id })) };
    return r;
  }
}
