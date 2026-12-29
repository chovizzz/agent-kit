/**
 * 冻结件:`kw-merge-1`(引入来源口径之前)的合并函数,逐字拷贝(只改了 import 路径、去掉锚点注释、`createMerger` 的返回类型只留 `merge`)。
 * 用途只有一个:证明全 `explicit` 的输入下,新旧两版的结果逐字节相同(CONTRACT §24 第 19 条)。**不得随 src 一起修改。**
 */
import { KwError } from '../../src/ports/errors.js';
import type {
  Fact,
  IssuedRecord,
  LostReason,
  MergeInput,
  MergeResult,
  Merger,
  ReasonCode,
  RecordAuthenticator,
  RejectedHint,
  Status,
  ValueRow,
} from '../../src/ports/types.js';
import { canonicalJson, sha256Canonical, sha256Hex } from '../../src/util/hash.js';

/** 判定表版本(写入 contrib.json 与 RELEASE.json)。表变更只能新增版本。 */
export const MERGER_RULES_VERSION = 'kw-merge-1';

type Group = {
  value_norm: string;
  recs: IssuedRecord[]; // F 桶,按 record_id 升序
  supporting: IssuedRecord[]; // H 桶中值相同者(只附加证据)
  explicit: boolean;
  future: boolean;
  A: number;
  D: string | undefined;
};

const effOf = (c: IssuedRecord, snapshotDate: string): boolean =>
  c.has_effective_statement &&
  (c.claim.effective_date === undefined || c.claim.effective_date <= snapshotDate);

function buildGroup(
  value_norm: string,
  recs: IssuedRecord[],
  supporting: IssuedRecord[],
  snapshotDate: string,
): Group {
  const effs = recs.filter((c) => effOf(c, snapshotDate));
  const explicit = effs.length > 0;
  const future = recs.some(
    (c) =>
      c.has_effective_statement &&
      c.claim.effective_date !== undefined &&
      c.claim.effective_date > snapshotDate,
  );
  // 组权威由一条具体记录承载:explicit 时只算已生效记录(防止拼出不存在的授权)
  const carriers = explicit ? effs : recs;
  const A = Math.max(...carriers.map((c) => c.authority));
  const dates = carriers
    .map((c) => c.claim.effective_date)
    .filter((d): d is string => d !== undefined);
  const D = dates.length === 0 ? undefined : dates.reduce((a, b) => (a >= b ? a : b));
  return { value_norm, recs, supporting, explicit, future, A, D };
}

type Edge = { from: string; to: string };

/** P4:取代边的有效性(E1–E4);E5 已在出处校验阶段(取代引文失败则 supersedes 已被剥离)。 */
export function computeEdges(
  groups: Map<string, Group>,
  hedgedRecs: IssuedRecord[],
  snapshotDate: string,
  rejections: Record<string, number>,
): Edge[] {
  const bump = (k: string): void => {
    rejections[k] = (rejections[k] ?? 0) + 1;
  };
  const edges = new Map<string, Edge>();
  for (const c of hedgedRecs) if (c.claim.supersedes) bump('edge_not_effective'); // H 桶永不产生取代边
  for (const g of groups.values()) {
    for (const c of g.recs) {
      const sup = c.claim.supersedes;
      if (!sup) continue;
      if (!effOf(c, snapshotDate)) {
        bump('edge_not_effective');
        continue;
      }
      const w = groups.get(sup.target_value_norm);
      if (!w || w.value_norm === g.value_norm) {
        bump('edge_unresolved');
        continue;
      }
      if (c.authority < w.A) {
        bump('edge_authority_lower');
        continue;
      }
      if (
        c.claim.effective_date !== undefined &&
        w.D !== undefined &&
        c.claim.effective_date < w.D
      ) {
        bump('edge_date_inverted');
        continue;
      }
      edges.set(`${g.value_norm}\0${w.value_norm}`, { from: g.value_norm, to: w.value_norm });
    }
  }
  return [...edges.values()].sort((a, b) => (a.from + '\0' + a.to < b.from + '\0' + b.to ? -1 : 1));
}

/** Tarjan SCC:返回大小 ≥ 2 的分量成员集合(环组)。 */
export function cycleMembers(nodes: string[], edges: Edge[]): Set<string> {
  const adj = new Map<string, string[]>();
  for (const n of nodes) adj.set(n, []);
  for (const e of edges) adj.get(e.from)?.push(e.to);
  let idx = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out = new Set<string>();
  const strong = (v: string): void => {
    index.set(v, idx);
    low.set(v, idx);
    idx++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!index.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v) as number, low.get(w) as number));
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v) as number, index.get(w) as number));
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = [];
      for (;;) {
        const w = stack.pop() as string;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length >= 2) for (const m of comp) out.add(m);
    }
  };
  for (const n of nodes) if (!index.has(n)) strong(n);
  return out;
}

export type ClassifyCtx = {
  groups: Map<string, Group>;
  S: Set<string>; // 被有效取代的组
  cycles: Set<string>;
  supersededBy: Map<string, string[]>; // value_norm -> 取代者 value_norm
  lost: LostReason[];
  hints: RejectedHint[];
};

type Classified = { status: Status; reason: ReasonCode; dissent?: boolean };

/** R1–R9(自上而下取第一条命中)。 */
export function classifyRows(ctx: ClassifyCtx): Map<string, Classified> {
  const out = new Map<string, Classified>();
  const pool = [...ctx.groups.values()].filter((g) => !ctx.S.has(g.value_norm));
  const Astar = pool.length === 0 ? -1 : Math.max(...pool.map((g) => g.A));
  const T = pool.filter((g) => g.A === Astar);
  const lostNonEmpty = ctx.lost.length > 0;
  const shadow = (g: Group): boolean =>
    ctx.hints.some(
      (h) =>
        h.value_norm !== g.value_norm &&
        h.authority >= g.A &&
        !(h.effective_date !== undefined && g.D !== undefined && h.effective_date < g.D),
    );
  for (const g of ctx.groups.values()) {
    const v = g.value_norm;
    if (ctx.S.has(v))
      out.set(v, { status: 'superseded', reason: 'superseded' }); // R1
    else if (g.A < Astar)
      out.set(v, { status: 'unconfirmed', reason: 'outranked', dissent: true }); // R2
    else if (ctx.cycles.has(v))
      out.set(v, { status: 'conflict', reason: 'supersede_cycle' }); // R3
    else if (T.length >= 2)
      out.set(v, { status: 'conflict', reason: 'same_authority_disagreement' }); // R4
    else if (!g.explicit && g.future)
      out.set(v, { status: 'unconfirmed', reason: 'future_effective' }); // R5
    else if (!g.explicit)
      out.set(v, { status: 'unconfirmed', reason: 'no_effective_statement' }); // R6
    else if (lostNonEmpty)
      out.set(v, { status: 'unconfirmed', reason: 'lost_source' }); // R7
    else if (shadow(g))
      out.set(v, { status: 'unconfirmed', reason: 'shadowed_by_unverified' }); // R8
    else out.set(v, { status: 'current', reason: 'current' }); // R9
  }
  return out;
}

const STATE_ORDER: Record<Status, number> = {
  current: 0,
  conflict: 1,
  unconfirmed: 2,
  superseded: 3,
};

function rowIdOf(factId: string, valueNorm: string): string {
  return sha256Hex(`${factId}\0${valueNorm}`).slice(0, 12);
}

function evidenceOf(recs: IssuedRecord[]): ValueRow['evidence'] {
  return [...recs]
    .sort((a, b) => (a.record_id < b.record_id ? -1 : a.record_id > b.record_id ? 1 : 0))
    .map((r) => ({ record_id: r.record_id, ref: r.evidence, quote: r.quote }));
}

function pickValue(recs: IssuedRecord[]): string {
  const best = [...recs].sort(
    (a, b) => b.authority - a.authority || (a.record_id < b.record_id ? -1 : 1),
  )[0];
  return (best as IssuedRecord).claim.value;
}

export function factIdFor(project: string, r: IssuedRecord): string {
  const c = r.claim;
  return (
    'f-' +
    sha256Canonical([project, c.entity_type, c.entity_key, c.attribute, c.scope]).slice(0, 24)
  );
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mergeFact(
  factId: string,
  recs: IssuedRecord[],
  input: MergeInput,
  edgeRejections: Record<string, number>,
): Fact {
  const first = recs[0] as IssuedRecord;
  const hedged = recs.filter((r) => r.hedged);
  const fRecs = recs.filter((r) => !r.hedged);
  // P3 分组
  const byNorm = new Map<string, IssuedRecord[]>();
  for (const r of fRecs) {
    const l = byNorm.get(r.claim.value_norm) ?? [];
    l.push(r);
    byNorm.set(r.claim.value_norm, l);
  }
  const hByNorm = new Map<string, IssuedRecord[]>();
  for (const r of hedged) {
    const l = hByNorm.get(r.claim.value_norm) ?? [];
    l.push(r);
    hByNorm.set(r.claim.value_norm, l);
  }
  const groups = new Map<string, Group>();
  for (const k of [...byNorm.keys()].sort(cmp)) {
    groups.set(
      k,
      buildGroup(k, byNorm.get(k) as IssuedRecord[], hByNorm.get(k) ?? [], input.snapshot_date),
    );
  }
  // P4–P6
  const edges = computeEdges(groups, hedged, input.snapshot_date, edgeRejections);
  const cycles = cycleMembers([...groups.keys()], edges);
  const valid = edges.filter((e) => !cycles.has(e.from));
  const S = new Set(valid.map((e) => e.to));
  const supersededBy = new Map<string, string[]>();
  for (const e of valid) {
    const l = supersededBy.get(e.to) ?? [];
    l.push(e.from);
    supersededBy.set(e.to, l);
  }
  const lost = input.lost.get(factId) ?? [];
  const hints = input.hints.filter((h) => h.fact_id === factId);
  const cls = classifyRows({ groups, S, cycles, supersededBy, lost, hints });

  const rows: ValueRow[] = [];
  for (const g of groups.values()) {
    const c = cls.get(g.value_norm) as Classified;
    const all = [...g.recs, ...g.supporting];
    rows.push({
      row_id: rowIdOf(factId, g.value_norm),
      value: pickValue(g.recs),
      value_norm: g.value_norm,
      status: c.status,
      reason: c.reason,
      ...(c.status === 'superseded'
        ? {
            superseded_by: (supersededBy.get(g.value_norm) ?? [])
              .map((v) => rowIdOf(factId, v))
              .sort(cmp),
          }
        : {}),
      record_ids: g.recs.map((r) => r.record_id).sort(cmp),
      evidence: evidenceOf(all),
      max_evidence_authority: Math.max(...g.recs.map((r) => r.authority)),
      max_authority: g.A,
      ...(g.D !== undefined ? { latest_date: g.D } : {}),
    });
  }
  // H1:H 桶独有值
  for (const [norm, hs] of [...hByNorm.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    if (groups.has(norm)) continue;
    const dates = hs.map((r) => r.claim.effective_date).filter((d): d is string => d !== undefined);
    rows.push({
      row_id: rowIdOf(factId, norm),
      value: pickValue(hs),
      value_norm: norm,
      status: 'unconfirmed',
      reason: 'hedged',
      record_ids: hs.map((r) => r.record_id).sort(cmp),
      evidence: evidenceOf(hs),
      max_evidence_authority: Math.max(...hs.map((r) => r.authority)),
      max_authority: Math.max(...hs.map((r) => r.authority)),
      ...(dates.length > 0 ? { latest_date: dates.reduce((a, b) => (a >= b ? a : b)) } : {}),
    });
  }
  rows.sort(
    (a, b) =>
      STATE_ORDER[a.status] - STATE_ORDER[b.status] ||
      b.max_authority - a.max_authority ||
      cmp(a.value_norm, b.value_norm),
  );
  const outcome: Fact['outcome'] = rows.some((r) => r.status === 'current')
    ? 'current'
    : rows.some((r) => r.status === 'conflict')
      ? 'conflict'
      : 'unconfirmed';
  return {
    fact_id: factId,
    entity_type: first.claim.entity_type,
    entity_key: first.claim.entity_key,
    attribute: first.claim.attribute,
    scope: first.claim.scope,
    outcome,
    rows,
    flags: {
      lost,
      shadowed: rows.some((r) => r.reason === 'shadowed_by_unverified'),
      dissent: rows.some((r) => r.reason === 'outranked'),
    },
  };
}

/** 判定表 Merger:纯函数、确定性、全函数(不抛业务错误,除 E_RECORD_UNSIGNED)。 */
export function createMerger(auth: Pick<RecordAuthenticator, 'verify'>): Pick<Merger, 'merge'> {
  return {
    merge(input: MergeInput): MergeResult {
      // M-MERGE-MAC:整次合并先逐条验 MAC,任一不符整次失败(不跳过)
      assertSigned(input.records, auth);
      // P0 去重(按 record_id;同 id 取规范 JSON 最小者,保证顺序无关)
      const byId = new Map<string, IssuedRecord>();
      for (const r of input.records) {
        const prev = byId.get(r.record_id);
        if (!prev || canonicalJson(r) < canonicalJson(prev)) byId.set(r.record_id, r);
      }
      const recs = [...byId.values()].sort((a, b) => cmp(a.record_id, b.record_id));
      const byFact = new Map<string, IssuedRecord[]>();
      for (const r of recs) {
        const id = factIdFor(input.project, r);
        const l = byFact.get(id) ?? [];
        l.push(r);
        byFact.set(id, l);
      }
      const edge_rejections: Record<string, number> = {};
      const facts = [...byFact.keys()]
        .sort(cmp)
        .map((id) => mergeFact(id, byFact.get(id) as IssuedRecord[], input, edge_rejections));
      return { facts, edge_rejections };
    },
  };
}

export function assertSigned(
  records: IssuedRecord[],
  auth: Pick<RecordAuthenticator, 'verify'>,
): void {
  for (const r of records) {
    if (!auth.verify(r)) throw new KwError('E_RECORD_UNSIGNED', { record_id: String(r.record_id) });
  }
}
