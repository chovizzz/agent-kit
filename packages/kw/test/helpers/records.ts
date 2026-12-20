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

/** 递归判定是否已冻结(只读判定,不改对象)。 */
function isDeepFrozen(x: unknown, seen = new Set<object>()): boolean {
  if (typeof x !== 'object' || x === null) return true;
  if (!Object.isFrozen(x)) return false;
  if (seen.has(x)) return true;
  seen.add(x);
  for (const v of Object.values(x)) if (!isDeepFrozen(v, seen)) return false;
  return true;
}

/**
 * 验证结果缓存(只提速):对「已深冻结」的记录对象,`verify` 是其内容的纯函数,内容永远不会再变,
 * 所以同一个对象的验证结果可按对象身份缓存;未冻结的对象(含被篡改的副本)每次都真验。
 * 合并仍对每条记录调用 `verify`(M-MERGE-MAC 的调用点不变),篡改类负例用未冻结副本,不会命中缓存。
 */
function cachedFrozenVerify(auth: RecordAuthenticator): Pick<RecordAuthenticator, 'verify'> {
  const memo = new WeakMap<object, boolean>();
  return {
    verify(r) {
      const hit = memo.get(r);
      if (hit !== undefined) return hit;
      const ok = auth.verify(r);
      if (isDeepFrozen(r)) memo.set(r, ok);
      return ok;
    },
  };
}

/** 证据里只取决于 (block, quote) 的纯函数部分(多条记录共用同一 block / quote 时只算一次)。 */
type EvidencePure = {
  file_sha256: string;
  chunk_id: string;
  source_block_id: string;
  quote_sha256: string;
  evidence_id: string;
};
const evidenceMemo = new Map<string, EvidencePure>();
function evidencePure(block: string, quote: string): EvidencePure {
  const k = `${block}\u0000${quote}`;
  let e = evidenceMemo.get(k);
  if (e === undefined) {
    const file_sha256 = sha256Hex(block);
    const chunk_id = sha256Hex(`c${block}`).slice(0, 32);
    const quote_sha256 = sha256Hex(quote);
    const evidenceBase = {
      snapshot_id: 'g00000001-aaaaaaaa',
      file: `docs/${block}.md`,
      file_sha256,
      chunk_id,
      locator: { kind: 'md' as const, start: 0, end: quote.length },
      quote_sha256,
    };
    e = {
      file_sha256,
      chunk_id,
      source_block_id: file_sha256.slice(0, 32),
      quote_sha256,
      evidence_id: sha256Canonical(evidenceBase).slice(0, 32),
    };
    evidenceMemo.set(k, e);
  }
  return e;
}

export function makeKit(opts: { cacheFrozenVerify?: boolean } = {}): Kit {
  const auth = createAuthenticator();
  const rec = (s: RecSpec): IssuedRecord => {
    const key = s.key ?? 'alpha';
    const block = s.block ?? `blk-${key}-${s.n ?? 0}-${s.value}`;
    const quote = `quote ${s.value} ${s.n ?? 0}`;
    const pure = evidencePure(block, quote);
    // 每条记录各持一份新对象(不共享引用):测试里会就地改写记录来造篡改用例。
    const evidence = {
      snapshot_id: 'g00000001-aaaaaaaa',
      file: `docs/${block}.md`,
      file_sha256: pure.file_sha256,
      chunk_id: pure.chunk_id,
      locator: { kind: 'md' as const, start: 0, end: quote.length },
      quote_sha256: pure.quote_sha256,
      source_block_id: pure.source_block_id,
      evidence_id: pure.evidence_id,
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
  const merger = createMerger(opts.cacheFrozenVerify === true ? cachedFrozenVerify(auth) : auth);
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
