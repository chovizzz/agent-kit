import { parseStructured } from '../chunk/structured.js';
import type { StructCfg } from '../chunk/structured.js';
import type { ValidatedConfig } from '../config/types.js';
import type { SealedSnapshot } from '../ports/snapshot.js';
import type {
  Candidate,
  Chunk,
  IssuedRecord,
  RecordAuthenticator,
  RejectedHint,
  SupportJudge,
} from '../ports/types.js';
import { scanOrFail } from '../scan/scanner.js';
import type { Scanner } from '../scan/scanner.js';
import { compileSafeRegex } from '../util/regex.js';
import { normalizeText } from '../util/norm.js';
import { bindEvidence, resolveIdentity } from './bind.js';
import type { BindContext, BindFile } from './bind.js';
import type { VerifierRejectCode } from './codes.js';
import { factIdOf, issue } from './issue.js';

export type VerifyOutcome =
  | { kind: 'issued'; record: IssuedRecord; notes: { supersede_edge_rejected: boolean } }
  | { kind: 'rejected'; code: VerifierRejectCode; hint?: RejectedHint }
  | { kind: 'gap'; code: 'semantic_unsupported' | 'judge_refused'; hint?: RejectedHint }
  | { kind: 'judge_failed'; cause: 'retryable' | 'protocol_error' | 'usage_unknown' };

export interface EvidenceVerifier {
  verify(c: Candidate, chunk: Chunk | undefined, snap: SealedSnapshot): Promise<VerifyOutcome>;
}

export type VerifierDeps = {
  cfg: Pick<ValidatedConfig, 'project' | 'egress' | 'sources'>;
  judge: SupportJudge;
  /** 只需要 sign:Verifier 持签发端,Merger 只持 verify。 */
  auth: Pick<RecordAuthenticator, 'sign'>;
  scanner: Scanner;
};

export function createEvidenceVerifier(deps: VerifierDeps): EvidenceVerifier {
  const { cfg } = deps;
  const keyPatterns = new Map<string, RegExp>();
  for (const [name, et] of Object.entries(cfg.project.entity_types)) {
    keyPatterns.set(
      name,
      compileSafeRegex(et.key.pattern, `project.entity_types.${name}.key.pattern`, 'u'),
    );
  }
  const srcById = new Map(cfg.sources.map((s) => [s.id, s]));
  const fileCache = new Map<string, BindFile>();

  const loadFile = async (snap: SealedSnapshot, path: string): Promise<BindFile | undefined> => {
    const key = `${snap.manifest.snapshot_id}\0${path}`;
    const hit = fileCache.get(key);
    if (hit) return hit;
    const entry = snap.manifest.files.find((f) => f.path === path);
    if (!entry) return undefined;
    const bytes = await snap.readVerified(path);
    const src = srcById.get(entry.source_id);
    let parsed: BindFile['parsed'];
    if ((entry.format === 'json' || entry.format === 'csv') && src) {
      const sc: StructCfg = {
        format: entry.format,
        duplicate_key: src.duplicate_key,
        csv: src.csv,
        json: src.json,
      };
      parsed = parseStructured(bytes, sc);
    }
    const f: BindFile = {
      path,
      sha256: entry.frozen_sha256,
      authority: entry.authority,
      scope: entry.scope,
      bytes,
      ...(parsed ? { parsed } : {}),
    };
    fileCache.set(key, f);
    return f;
  };

  return {
    async verify(c, chunk, snap): Promise<VerifyOutcome> {
      const file = chunk ? await loadFile(snap, chunk.file) : undefined;
      const ctx: BindContext = {
        snapshot_id: snap.manifest.snapshot_id,
        entity_types: cfg.project.entity_types,
        key_patterns: keyPatterns,
        statement_types: cfg.egress.statement_types,
      };
      const r = bindEvidence(c, chunk, file, ctx);
      if (!r.ok) {
        let hint: RejectedHint | undefined;
        // MUTATION-ANCHOR: M-HINT
        if ((r.code === 'quote_not_found' || r.code === 'quote_ambiguous') && chunk && file) {
          // 键可确定(实体类型 / 键 / 属性通过,作用域恒可确定)时产生 RejectedHint
          const idn = resolveIdentity(c, chunk, ctx);
          if (idn.ok) {
            hint = {
              fact_id: factIdOf(
                cfg.project.name,
                c.entity_type,
                idn.entityKey,
                c.attribute,
                c.scope ?? file.scope,
              ),
              authority: file.authority,
              ...(c.effective_date !== undefined ? { effective_date: c.effective_date } : {}),
              value_norm: normalizeText(c.value),
              reason: r.code,
            };
          }
        }
        return { kind: 'rejected', code: r.code, ...(hint ? { hint } : {}) };
      }
      const b = r.bound;
      // 模型派生文本在签发前用同一扫描器检查(语义支持不是敏感信息检查)
      const derived = [b.statement, b.value, b.scope, b.entity_key, b.attribute];
      if (b.supersedes) derived.push(b.supersedes.target_value);
      if (derived.some((t) => scanOrFail(deps.scanner, t).length > 0)) {
        return { kind: 'rejected', code: 'derived_text_sensitive' };
      }
      return issue(b, {
        judge: deps.judge,
        auth: deps.auth,
        language: cfg.project.language,
        project: cfg.project.name,
      });
    },
  };
}
