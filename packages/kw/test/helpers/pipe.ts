import { createChunker } from '../../src/chunk/chunker.js';
import { createAuthenticator } from '../../src/evidence/auth.js';
import { FakeSupportJudge } from '../../src/evidence/judge.js';
import { createEvidenceVerifier } from '../../src/evidence/verifier.js';
import type { EvidenceVerifier, VerifyOutcome } from '../../src/evidence/verifier.js';
import { KwError } from '../../src/ports/errors.js';
import type { SealedSnapshot } from '../../src/ports/snapshot.js';
import type {
  Candidate,
  Chunk,
  FileRejection,
  RecordAuthenticator,
  SupportJudge,
} from '../../src/ports/types.js';
import { createScanner } from '../../src/scan/scanner.js';
import { makeWorld } from './world.js';
import type { World } from './world.js';

export type Pipe = {
  w: World;
  snap: SealedSnapshot;
  chunks: Chunk[];
  fileRejections: FileRejection[];
  auth: RecordAuthenticator;
  verifier: EvidenceVerifier;
  /** 第一个块(或按文件名过滤)。 */
  chunkOf(file: string, nth?: number): Chunk;
  /** 用默认候选字段补全后核验。 */
  verify(chunk: Chunk, over: Partial<Candidate> & { quote: string }): Promise<VerifyOutcome>;
};

export const DEFAULT_CANDIDATE = {
  statement_type: 'status',
  entity_type: 'task',
  entity_key: 'Alpha',
  attribute: 'status',
  value: 'done',
  statement: 'Alpha is done',
} as const;

export async function buildPipe(
  setup: (w: World) => void,
  opts: { judge?: SupportJudge } = {},
): Promise<Pipe> {
  const w = makeWorld();
  setup(w);
  const snap = await w.freeze();
  const chunker = createChunker({ fs: w.rec, sources: w.cfg.sources });
  const chunks: Chunk[] = [];
  const fileRejections: FileRejection[] = [];
  for await (const c of chunker.chunk(snap)) {
    if ('kind' in c && c.kind === 'file_rejected') fileRejections.push(c);
    else chunks.push(c as Chunk);
  }
  const auth = createAuthenticator();
  const verifier = createEvidenceVerifier({
    cfg: w.cfg,
    judge: opts.judge ?? new FakeSupportJudge(),
    auth,
    scanner: createScanner(w.cfg.egress.scan),
  });
  return {
    w,
    snap,
    chunks,
    fileRejections,
    auth,
    verifier,
    chunkOf(file, nth = 0) {
      const l = chunks.filter((c) => c.file === file);
      const c = l[nth];
      if (!c) throw new Error(`no chunk ${nth} for ${file} (have ${l.length})`);
      return c;
    },
    verify(chunk, over) {
      return verifier.verify(
        { ...DEFAULT_CANDIDATE, chunk_id: chunk.chunk_id, ...over },
        chunk,
        snap,
      );
    },
  };
}

export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

export function issuedRecord(o: VerifyOutcome) {
  if (o.kind !== 'issued')
    throw new Error(`expected issued, got ${o.kind}:${'code' in o ? o.code : ''}`);
  return o.record;
}
