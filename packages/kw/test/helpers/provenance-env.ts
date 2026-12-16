import { EXTRACT_SYSTEM } from '../../src/model/extract.js';
import { JUDGE_SYSTEM } from '../../src/model/judge.js';
import { createProvenance } from '../../src/model/provenance.js';
import type { ChunkFacts, Provenance } from '../../src/model/provenance.js';
import type { FinalPayload, SendSpec, SourceRecord } from '../../src/ports/provenance.js';
import type { Candidate, JudgeRequest } from '../../src/ports/types.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';

/** 合成数据:路径 / 摘要 / 文本都是占位值,不含任何真内容。 */
export const GRANT = 'a'.repeat(64);
export const CORPUS = 'b'.repeat(64);
export const FILE = 'docs/guide.md';
export const FILE_SHA = 'c'.repeat(64);
export const TEXT = '# Guide\nThe synthetic window opens on Tuesday.\n';
export const QUOTE = 'The synthetic window opens on Tuesday.';

export const chunkOf = (o: Partial<ChunkFacts> = {}): ChunkFacts => ({
  chunk_id: 'chunk-1',
  file: FILE,
  file_sha256: FILE_SHA,
  format: 'markdown',
  span: { start: 0, end: TEXT.length },
  text: TEXT,
  ...o,
});

export const newProvenance = (
  o: { grant?: string; corpus?: string; files?: Map<string, string> } = {},
): Provenance =>
  createProvenance({
    grantSha256: o.grant ?? GRANT,
    corpusSha256: o.corpus ?? CORPUS,
    files: o.files ?? new Map([[FILE, FILE_SHA]]),
    templates: { extract_system: EXTRACT_SYSTEM, verify_system: JUDGE_SYSTEM },
  });

export const judgeReqOf = (o: Partial<JudgeRequest> = {}): JudgeRequest => ({
  chunk_text: TEXT,
  quote: QUOTE,
  fields: {
    entity: 'service:window',
    attribute: 'opens',
    statement: 'Opens Tuesday',
    value: 'Tuesday',
  },
  ...o,
});

export type Ctx = {
  purpose: 'extract' | 'verify';
  call_id: string;
  attempt: number;
  token: object;
};
/** 管线为每次尝试新建一个令牌;测试里用 `fresh(ctx)` 模拟「另一次装配」。 */
export const CTX_X: Ctx = {
  purpose: 'extract',
  call_id: 'x-1',
  attempt: 1,
  token: Object.freeze({}),
};
export const CTX_V: Ctx = {
  purpose: 'verify',
  call_id: 'v-1',
  attempt: 1,
  token: Object.freeze({}),
};
export const fresh = (c: Ctx, o: Partial<Ctx> = {}): Ctx => ({
  ...c,
  token: Object.freeze({}),
  ...o,
});

/** 一个合法的抽取载荷(经装配器生成)与其装配材料。 */
export function extractFixture(p: Provenance = newProvenance(), c: Ctx = CTX_X) {
  const chunk = p.recordChunk(chunkOf()) as SourceRecord;
  const send = p.extractSend(chunk);
  const asm = p.gate.assemble(send, c);
  if (!asm.ok) throw new Error(`fixture: ${asm.reason}`);
  return { p, chunk, send, asm, payload: payloadOf(asm, c) };
}

export function verifyFixture(p: Provenance = newProvenance(), c: Ctx = CTX_V) {
  const chunk = p.recordChunk(chunkOf()) as SourceRecord;
  const cand = p.recordCandidate(chunk, QUOTE) as SourceRecord;
  const req = judgeReqOf();
  const send = p.verifySend(req) as SendSpec;
  const asm = p.gate.assemble(send, c);
  if (!asm.ok) throw new Error(`fixture: ${asm.reason}`);
  return { p, chunk, cand, req, send, asm, payload: payloadOf(asm, c) };
}

type Asm = Extract<ReturnType<Provenance['gate']['assemble']>, { ok: true }>;
export function payloadOf(asm: Asm, c: Ctx, over: Partial<FinalPayload> = {}): FinalPayload {
  return {
    purpose: c.purpose,
    system: asm.system,
    user: asm.user,
    max_output_tokens: 100,
    call_id: c.call_id,
    attempt: c.attempt,
    attempt_token: c.token,
    destination: { adapter: 'fake', endpoint: 'none:', account: 'acct' },
    adapter: 'fake',
    protocol: '',
    model: '',
    tags: asm.tags,
    exempt: asm.exempt,
    ...over,
  };
}

/** 抽取阶段产出的完整候选(与 `candText(QUOTE)` 解析结果逐字段一致)。 */
export const candidateOf = (quote: string = QUOTE, over: Partial<Candidate> = {}): Candidate => ({
  chunk_id: 'chunk-1',
  quote,
  statement_type: 'status',
  entity_type: 'service',
  entity_key: 'window',
  attribute: 'opens',
  value: 'Tuesday',
  statement: 'Opens Tuesday',
  ...over,
});
/** 与抽取阶段同口径:引文 + 完整候选摘要一起登记。 */
export const recordFull = (p: Provenance, chunk: SourceRecord, c: Candidate): SourceRecord | null =>
  p.recordCandidate(chunk, c.quote, sha256Hex(canonicalJson(c)));

export const legacyVerifyUser = (r: JudgeRequest): string => canonicalJson(r);
