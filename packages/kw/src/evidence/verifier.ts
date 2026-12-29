import { parseStructured } from '../chunk/structured.js';
import type { ValidatedConfig } from '../config/types.js';
import type { SealedSnapshot } from '../ports/snapshot.js';
import type {
  Candidate,
  Chunk,
  RecordAuthenticator,
  RejectedHint,
  StatedReject,
  SupportJudge,
} from '../ports/types.js';
import { currencyOf } from '../source/currency.js';
import { parseParamsOf } from '../source/parse-params.js';
import { scanOrFail } from '../scan/scanner.js';
import type { Scanner } from '../scan/scanner.js';
import { compileSafeRegex } from '../util/regex.js';
import { normalizeText } from '../util/norm.js';
import { bindEvidence, resolveIdentity } from './bind.js';
import type { BindContext, BindFile } from './bind.js';
import type { VerifierRejectCode } from './codes.js';
import { indexGuardFile } from './guard-window.js';
import { factIdOf, issue } from './issue.js';
import type { IssueOutcome } from './issue.js';
import type { StatedContext } from './stated.js';

export type VerifyOutcome =
  | (Extract<IssueOutcome, { kind: 'issued' }> & {
      /** 只用于计数的子键(§24):`stated` 来源没有提升的记录才有,由封闭枚举拼成,不含任何文本。 */
      diag?: readonly StatedDiagKey[];
    })
  | { kind: 'rejected'; code: VerifierRejectCode; hint?: RejectedHint }
  | Exclude<IssueOutcome, { kind: 'issued' }>;

export type StatedDiagKey = 'stated_reject' | `stated_reject.${StatedReject}`;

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
  type LoadedFile = BindFile & { stated?: StatedContext };
  const fileCache = new Map<string, LoadedFile>();

  const loadFile = async (snap: SealedSnapshot, path: string): Promise<LoadedFile | undefined> => {
    const key = `${snap.manifest.snapshot_id}\0${path}`;
    const hit = fileCache.get(key);
    if (hit) return hit;
    const entry = snap.manifest.files.find((f) => f.path === path);
    if (!entry) return undefined;
    const bytes = await snap.readVerified(path);
    let parsed: BindFile['parsed'];
    if (entry.format === 'json' || entry.format === 'csv') {
      // 解析参数只读清单(M-REBUILD-PARSE 的单一 helper),与 Chunker 一致
      const pp = parseParamsOf(snap.manifest, entry.source_id);
      parsed = parseStructured(bytes, {
        format: entry.format,
        duplicate_key: pp.duplicate_key,
        csv: pp.csv,
        json: pp.json,
      });
    }
    // 现行口径只读封存清单(M-CUR-MANIFEST-ONLY),不读当前配置
    // MUTATION-ANCHOR: M-CUR-STATED-WIRE(恒 explicit -> stated 来源的记录不带新键)
    const stated: StatedContext | undefined =
      currencyOf(snap.manifest, entry.source_id) === 'stated'
        ? {
            index:
              entry.format === 'markdown' || entry.format === 'text'
                ? indexGuardFile(bytes, entry.format)
                : null,
            snapshot_date: snap.manifest.created_at.slice(0, 10),
          }
        : undefined;
    const f: LoadedFile = {
      path,
      sha256: entry.frozen_sha256,
      authority: entry.authority,
      scope: entry.scope,
      bytes,
      ...(parsed ? { parsed } : {}),
      ...(stated ? { stated } : {}),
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
      const out = await issue(b, {
        judge: deps.judge,
        auth: deps.auth,
        language: cfg.project.language,
        project: cfg.project.name,
        ...(file?.stated ? { stated: file.stated } : {}),
      });
      if (out.kind !== 'issued' || out.record.stated_reject === undefined) return out;
      return { ...out, diag: ['stated_reject', `stated_reject.${out.record.stated_reject}`] };
    },
  };
}
