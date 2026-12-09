import { createAuthenticator } from '../../src/evidence/auth.js';
import { MERGER_RULES_VERSION, createMerger, factIdFor } from '../../src/merge/merger.js';
import type {
  Fact,
  IssuedRecord,
  LostReason,
  MergeInput,
  MergeResult,
  RecordAuthenticator,
  RejectedHint,
} from '../../src/ports/types.js';
import { normalizeText } from '../../src/util/norm.js';
import { sha256Canonical, sha256Hex } from '../../src/util/hash.js';

export const PROJECT = 'demo';
export const SNAPSHOT_DATE = '2026-06-01';

export type RecSpec = {
  value: string;
  authority?: number;
  /** has_effective_statement(缺省 true) */
  eff?: boolean;
  date?: string;
  hedged?: boolean;
  /** 取代边目标值(原文,经规范化) */
  supersedes?: string;
  key?: string;
  attribute?: string;
  scope?: string;
  block?: string;
  /** 区分内容相同的记录(进 record_id) */
  n?: number;
};

export type Kit = {
  auth: RecordAuthenticator;
  rec(s: RecSpec): IssuedRecord;
  merge(records: IssuedRecord[], extra?: Partial<MergeInput>): MergeResult;
  /** 对每条记录取其(单个)事实的行:`byValue('a')` 之类 */
  fact(records: IssuedRecord[], extra?: Partial<MergeInput>, key?: string): Fact;
  lostFor(records: IssuedRecord[], key?: string): Map<string, LostReason[]>;
};

export function makeKit(): Kit {
  const auth = createAuthenticator();
  const rec = (s: RecSpec): IssuedRecord => {
    const key = s.key ?? 'alpha';
    const block = s.block ?? `blk-${key}-${s.n ?? 0}-${s.value}`;
    const quote = `quote ${s.value} ${s.n ?? 0}`;
    const evidenceBase = {
      snapshot_id: 'g00000001-aaaaaaaa',
      file: `docs/${block}.md`,
      file_sha256: sha256Hex(block),
      chunk_id: sha256Hex(`c${block}`).slice(0, 32),
      locator: { kind: 'md' as const, start: 0, end: quote.length },
      quote_sha256: sha256Hex(quote),
    };
    const evidence = {
      ...evidenceBase,
      source_block_id: sha256Hex(block).slice(0, 32),
      evidence_id: sha256Canonical(evidenceBase).slice(0, 32),
    };
    const claim: IssuedRecord['claim'] = {
      entity_type: 'task',
      entity_key: `k:${key}`,
      attribute: s.attribute ?? 'status',
      scope: s.scope ?? '*',
      value: s.value,
      value_norm: normalizeText(s.value),
      statement: `${key} ${s.value}`,
      statement_type: 'status',
      ...(s.date !== undefined ? { effective_date: s.date } : {}),
      ...(s.supersedes !== undefined
        ? { supersedes: { target_value_norm: normalizeText(s.supersedes), evidence } }
        : {}),
    };
    const record_id = sha256Canonical({
      evidence_id: evidence.evidence_id,
      key,
      value: s.value,
      n: s.n ?? 0,
      attribute: claim.attribute,
      scope: claim.scope,
      a: s.authority ?? 50,
      e: s.eff ?? true,
      d: s.date ?? null,
      h: s.hedged ?? false,
      s: s.supersedes ?? null,
    }).slice(0, 32);
    return auth.sign({
      v: 1,
      record_id,
      evidence,
      quote,
      claim,
      authority: s.authority ?? 50,
      hedged: s.hedged ?? false,
      has_effective_statement: s.eff ?? true,
      verdicts: { entity: 'supported', attribute: 'supported' },
    });
  };
  const merger = createMerger(auth);
  const merge = (records: IssuedRecord[], extra: Partial<MergeInput> = {}): MergeResult =>
    merger.merge({
      records,
      lost: new Map(),
      hints: [],
      snapshot_date: SNAPSHOT_DATE,
      rules_version: MERGER_RULES_VERSION,
      project: PROJECT,
      ...extra,
    });
  return {
    auth,
    rec,
    merge,
    fact(records, extra, key = 'alpha') {
      const f = merge(records, extra).facts.find((x) => x.entity_key === `k:${key}`);
      if (!f) throw new Error('no fact');
      return f;
    },
    lostFor(records, key = 'alpha') {
      const r = records.find((x) => x.claim.entity_key === `k:${key}`);
      if (!r) throw new Error('no record for key');
      return new Map([[factIdFor(PROJECT, r), [lostReason()]]]);
    },
  };
}

export function lostReason(over: Partial<LostReason> = {}): LostReason {
  return {
    id: 'blk-lost',
    file: 'docs/lost.md',
    status: 'rejected',
    authority: 50,
    latest_date: null,
    since_release: 'r1',
    ...over,
  };
}

export function hintFor(r: IssuedRecord, over: Partial<RejectedHint> = {}): RejectedHint {
  return {
    fact_id: factIdFor(PROJECT, r),
    authority: 90,
    value_norm: 'zzz',
    reason: 'quote_not_found',
    ...over,
  };
}

/** 行 -> `status/reason`,按值取。 */
export function rowOf(f: Fact, value: string): { status: string; reason: string } | undefined {
  const r = f.rows.find((x) => x.value_norm === normalizeText(value));
  return r ? { status: r.status, reason: r.reason } : undefined;
}
