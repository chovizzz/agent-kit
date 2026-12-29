import { KwError } from '../ports/errors.js';
import type {
  Eligibility,
  Fact,
  IssuedRecord,
  LostReason,
  MergeInput,
  MergeResult,
  Merger,
  ReasonCode,
  RecordAuthenticator,
  RecordView,
  RejectedHint,
  StatedBlock,
  Status,
  ValueRow,
} from '../ports/types.js';
import { sha256Canonical, sha256Hex } from '../util/hash.js';
import { resolveEligibility } from './eligibility.js';

/** 判定表版本(写入 contrib.json 与 RELEASE.json)。表变更只能新增版本。 */
export const MERGER_RULES_VERSION = 'kw-merge-2';

type Group = {
  value_norm: string;
  recs: RecordView[]; // F 桶,按 record_id 升序
  supporting: RecordView[]; // H 桶中值相同者(只附加证据)
  explicit: boolean;
  future: boolean;
  A: number;
  D: string | undefined;
  /** 合格且日期已到的陈述(§24 第 18 条);不参与 A / D / explicit。 */
  stated: RecordView[];
  /** 没有明示生效语句,而组权威由一条合格陈述承载。 */
  sta: boolean;
  /** 与 `RejectedHint` 比新旧的日期:明示组 = D;陈述组只取承载组权威的合格陈述的日期。 */
  freshness: string | undefined;
};

/** 一条不确定的值(不合格的签发记录,或 `StatedHold`):只能降级。 */
type Blocker = {
  value_norm: string;
  authority: number;
  blocks: readonly StatedBlock[];
  /** 来自 F 桶记录(在组里)。 */
  grouped: boolean;
};

const dateReached = (c: RecordView, snapshotDate: string): boolean =>
  c.date === undefined || c.date <= snapshotDate;
const effOf = (c: RecordView, snapshotDate: string): boolean =>
  c.effective && dateReached(c, snapshotDate);
const latest = (cs: readonly RecordView[]): string | undefined =>
  cs
    .map((c) => c.date)
    .filter((d): d is string => d !== undefined)
    .reduce<string | undefined>((a, b) => (a !== undefined && a >= b ? a : b), undefined);

function buildGroup(
  value_norm: string,
  recs: RecordView[],
  supporting: RecordView[],
  snapshotDate: string,
): Group {
  const effs = recs.filter((c) => effOf(c, snapshotDate));
  const explicit = effs.length > 0;
  const future = recs.some((c) => (c.effective || c.stated) && !dateReached(c, snapshotDate));
  // 组权威由一条具体记录承载:explicit 时只算已生效记录(防止拼出不存在的授权)
  // MUTATION-ANCHOR: M-CUR-NO-RANK(把合格陈述并进 carriers -> 高权威的未确认提及不再压住低权威的陈述)
  const carriers = explicit ? effs : recs;
  const A = Math.max(...carriers.map((c) => c.authority));
  const D = latest(carriers);
  const stated = recs.filter((c) => c.stated && dateReached(c, snapshotDate));
  const bearing = stated.filter((c) => c.authority === A);
  return {
    value_norm,
    recs,
    supporting,
    explicit,
    future,
    A,
    D,
    stated,
    // MUTATION-ANCHOR: M-CUR-STA-AUTHORITY(不核权威 -> 低权威的陈述借同组高权威的未确认提及现行)
    sta: !explicit && bearing.length > 0,
    // MUTATION-ANCHOR: M-CUR-HINT-FRESHNESS(改用 D -> 不合格记录的日期让提示被判为过时,陈述因此现行)
    freshness: explicit ? D : latest(bearing),
  };
}

/** `authority`:发出这条边的记录里最高的权威。 */
type Edge = { from: string; to: string; authority: number };

/** P4:取代边的有效性(E1–E4);E5 已在出处校验阶段(取代引文失败则 supersedes 已被剥离)。 */
export function computeEdges(
  groups: Map<string, Group>,
  hedgedRecs: readonly RecordView[],
  snapshotDate: string,
  rejections: Record<string, number>,
): Edge[] {
  const bump = (k: string): void => {
    rejections[k] = (rejections[k] ?? 0) + 1;
  };
  const edges = new Map<string, Edge>();
  for (const c of hedgedRecs) if (c.rec.claim.supersedes) bump('edge_not_effective'); // H 桶永不产生取代边
  for (const g of groups.values()) {
    for (const c of g.recs) {
      const sup = c.rec.claim.supersedes;
      if (!sup) continue;
      // MUTATION-ANCHOR: M-CUR-NO-SUPERSEDE(合格陈述也算 -> 仅凭陈述产生取代边)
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
      if (c.date !== undefined && w.D !== undefined && c.date < w.D) {
        bump('edge_date_inverted');
        continue;
      }
      const at = `${g.value_norm}\0${w.value_norm}`;
      edges.set(at, {
        from: g.value_norm,
        to: w.value_norm,
        authority: Math.max(c.authority, edges.get(at)?.authority ?? 0),
      });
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
  /** 被取代的值 -> 有效取代边中最高的发出权威。 */
  settledAt: ReadonlyMap<string, number>;
  lost: LostReason[];
  hints: RejectedHint[];
  /** §24:不合格的签发记录(F、H 两桶)与 `StatedHold`。 */
  blockers: readonly Blocker[];
  /** 有同 id 而各份不一致的记录:本事实不得现行。 */
  contested: boolean;
};

type Classified = { status: Status; reason: ReasonCode; dissent?: boolean };

/** R1–R9(自上而下取第一条命中)。 */
export function classifyRows(ctx: ClassifyCtx): Map<string, Classified> {
  // MUTATION-ANCHOR: M-MERGE-SUPERSEDED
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
        !(
          h.effective_date !== undefined &&
          g.freshness !== undefined &&
          h.effective_date < g.freshness
        ),
    );
  const blocking = (g: Group): Blocker[] => ctx.blockers.filter((b) => b.authority >= g.A);
  // MUTATION-ANCHOR: M-CUR-FUTURE-BLOCK(不看 future 阻断 -> 漏报日期的「自未来某日起」同组时照常现行)
  const later = (g: Group): boolean =>
    g.future ||
    blocking(g).some((b) => b.value_norm === g.value_norm && b.blocks.includes('future'));
  /**
   * 那个值已被有效取代边取代,且发出边的权威不低于这条异议(§24 第 18 条)。组里有明示记录时,组权威不含不合格的记录,
   * 边没有拿它们比过;提示与 H 桶记录更不在组里,所以一律在这里比。
   * 后两者另要求组里有合格记录,否则补一条同值的不合格记录就能凑出一个组、让边成立,反而放行。
   */
  const settled = (b: Blocker): boolean =>
    ctx.S.has(b.value_norm) &&
    // MUTATION-ANCHOR: M-CUR-EXEMPT-AUTHORITY(不看 -> 低权威的取代边免除高权威的异议)
    (ctx.settledAt.get(b.value_norm) ?? -1) >= b.authority &&
    // MUTATION-ANCHOR: M-CUR-EXEMPT-GROUPED(不看 -> 加一条不合格记录,被提示压住的值反而上位)
    (b.grouped || (ctx.groups.get(b.value_norm)?.recs.some((r) => !r.rejected) ?? false));
  const uncertain = (g: Group): boolean =>
    // MUTATION-ANCHOR: M-CUR-CONTESTED(不看 -> 降级一份明示记录后,边与组权威跟着变,别的值反而上位)
    ctx.contested ||
    blocking(g).some((b) =>
      b.value_norm === g.value_norm
        ? // MUTATION-ANCHOR: M-CUR-SAME-VALUE(不看 -> 被标为旧值或被否定的值照常现行)
          b.blocks.includes('same_value')
        : // MUTATION-ANCHOR: M-CUR-NEGATES-SHADOW(不看 -> 被拒的竞争值不留痕,同键另一个值上位)
          // MUTATION-ANCHOR: M-CUR-SUPERSEDED-EXEMPT(去掉例外 -> 旧值的提及永远压住取代它的新值)
          b.blocks.includes('other_value') && !settled(b),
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
    else if (!g.explicit && later(g))
      out.set(v, { status: 'unconfirmed', reason: 'future_effective' }); // R5
    // MUTATION-ANCHOR: M-CUR-STATED-R6(不看 sta -> 合格陈述永远停在 no_effective_statement)
    else if (!g.explicit && !g.sta)
      out.set(v, { status: 'unconfirmed', reason: 'no_effective_statement' }); // R6
    else if (lostNonEmpty)
      out.set(v, { status: 'unconfirmed', reason: 'lost_source' }); // R7
    else if (shadow(g) || uncertain(g))
      out.set(v, { status: 'unconfirmed', reason: 'shadowed_by_unverified' }); // R8
    // MUTATION-ANCHOR: M-CUR-REASON-VISIBLE(一律写 current -> 看不出依据只是来源的陈述)
    else out.set(v, { status: 'current', reason: g.explicit ? 'current' : 'current_stated' }); // R9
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

function evidenceOf(recs: readonly RecordView[]): ValueRow['evidence'] {
  return [...recs]
    .sort((a, b) => cmp(a.rec.record_id, b.rec.record_id))
    .map((r) => ({ record_id: r.rec.record_id, ref: r.rec.evidence, quote: r.rec.quote }));
}

/** 展示值:不合格的记录不参选;一条合格的都没有时(只会是未现行的行)才从全部里选。 */
function pickValue(recs: readonly RecordView[]): string {
  const clean = recs.filter((r) => !r.rejected);
  // MUTATION-ANCHOR: M-CUR-VALUE-QUALIFIED(从全部里选 -> 行上显示的是被拒记录的写法)
  const best = [...(clean.length > 0 ? clean : recs)].sort(
    (a, b) => b.authority - a.authority || (a.rec.record_id < b.rec.record_id ? -1 : 1),
  )[0];
  return (best as RecordView).rec.claim.value;
}

/** 一行的依据:现行行只列合格的记录,按陈述现行的行只列合格陈述;其余行列全部。 */
function basisOf(g: Group, c: Classified): { recs: RecordView[]; evidence: RecordView[] } {
  // MUTATION-ANCHOR: M-CUR-EVIDENCE-QUALIFIED(列全部 -> 草案、旧值的引文成为现行行的证据)
  if (c.status !== 'current') return { recs: g.recs, evidence: [...g.recs, ...g.supporting] };
  if (c.reason === 'current_stated') return { recs: g.stated, evidence: g.stated };
  const recs = g.recs.filter((r) => !r.rejected);
  return { recs, evidence: [...recs, ...g.supporting.filter((r) => !r.rejected)] };
}

type ClaimKey = Pick<IssuedRecord['claim'], 'entity_type' | 'entity_key' | 'attribute' | 'scope'>;
export function factIdFor(project: string, r: { claim: ClaimKey }): string {
  const c = r.claim;
  return (
    'f-' +
    sha256Canonical([project, c.entity_type, c.entity_key, c.attribute, c.scope]).slice(0, 24)
  );
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const byValue = (recs: readonly RecordView[]): Map<string, RecordView[]> => {
  const m = new Map<string, RecordView[]>();
  for (const r of recs) {
    const l = m.get(r.rec.claim.value_norm) ?? [];
    l.push(r);
    m.set(r.rec.claim.value_norm, l);
  }
  return m;
};

function mergeFact(
  factId: string,
  recs: readonly RecordView[],
  input: MergeInput,
  edgeRejections: Record<string, number>,
): Fact {
  const first = (recs[0] as RecordView).rec;
  const hedged = recs.filter((r) => r.hedged);
  // P3 分组
  const byNorm = byValue(recs.filter((r) => !r.hedged));
  const hByNorm = byValue(hedged);
  const groups = new Map<string, Group>();
  for (const k of [...byNorm.keys()].sort(cmp)) {
    groups.set(
      k,
      buildGroup(k, byNorm.get(k) as RecordView[], hByNorm.get(k) ?? [], input.snapshot_date),
    );
  }
  // P4–P6
  const edges = computeEdges(groups, hedged, input.snapshot_date, edgeRejections);
  const cycles = cycleMembers([...groups.keys()], edges);
  const valid = edges.filter((e) => !cycles.has(e.from));
  const S = new Set(valid.map((e) => e.to));
  const supersededBy = new Map<string, string[]>();
  const settledAt = new Map<string, number>();
  for (const e of valid) {
    settledAt.set(e.to, Math.max(e.authority, settledAt.get(e.to) ?? 0));
    const l = supersededBy.get(e.to) ?? [];
    l.push(e.from);
    supersededBy.set(e.to, l);
  }
  const lost = input.lost.get(factId) ?? [];
  const hints = input.hints.filter((h) => h.fact_id === factId);
  const blockers: Blocker[] = [
    // MUTATION-ANCHOR: M-CUR-BLOCK-HEDGED(只看 F 桶 -> 草案里的竞争值不再阻断)
    ...recs.map((r) => ({
      value_norm: r.rec.claim.value_norm,
      authority: r.authority,
      blocks: r.blocks,
      grouped: !r.hedged,
    })),
    // MUTATION-ANCHOR: M-CUR-HOLDS-USED(不看提示 -> 被否定、没判成的值不再阻断)
    ...input.holds
      .filter((h) => h.fact_id === factId)
      .map((h) => ({
        value_norm: h.value_norm,
        authority: h.authority,
        blocks: h.blocks,
        grouped: false,
      })),
  ];
  const contested = recs.some((r) => r.mismatch);
  const cls = classifyRows({
    groups,
    S,
    cycles,
    supersededBy,
    settledAt,
    lost,
    hints,
    blockers,
    contested,
  });

  const rows: ValueRow[] = [];
  for (const g of groups.values()) {
    const c = cls.get(g.value_norm) as Classified;
    const basis = basisOf(g, c);
    rows.push({
      row_id: rowIdOf(factId, g.value_norm),
      value: pickValue(basis.recs),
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
      record_ids: g.recs.map((r) => r.rec.record_id).sort(cmp),
      evidence: evidenceOf(basis.evidence),
      max_evidence_authority: Math.max(...basis.recs.map((r) => r.authority)),
      max_authority: g.A,
      ...(g.D !== undefined ? { latest_date: g.D } : {}),
    });
  }
  // H1:H 桶独有值
  for (const [norm, hs] of [...hByNorm.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    if (groups.has(norm)) continue;
    const date = latest(hs);
    rows.push({
      row_id: rowIdOf(factId, norm),
      value: pickValue(hs),
      value_norm: norm,
      status: 'unconfirmed',
      reason: 'hedged',
      record_ids: hs.map((r) => r.rec.record_id).sort(cmp),
      evidence: evidenceOf(hs),
      max_evidence_authority: Math.max(...hs.map((r) => r.authority)),
      max_authority: Math.max(...hs.map((r) => r.authority)),
      ...(date !== undefined ? { latest_date: date } : {}),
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
export function createMerger(auth: Pick<RecordAuthenticator, 'verify'>): Merger {
  // 本实例算出的派生资格 -> 它所依据的那批记录(只认自己验过签的)
  const made = new WeakMap<Eligibility, readonly IssuedRecord[]>();
  const resolve = (records: readonly IssuedRecord[]): Eligibility => {
    // M-MERGE-MAC:整次合并先逐条验 MAC,任一不符整次失败(不跳过)
    assertSigned(records, auth);
    const el = resolveEligibility(records);
    made.set(el, [...records]);
    return el;
  };
  const reuse = (el: Eligibility, records: readonly IssuedRecord[]): Eligibility => {
    assertSigned(records, auth);
    const from = made.get(el);
    // MUTATION-ANCHOR: M-CUR-ELIGIBILITY-BOUND(不核 -> 别处造的资格、另一批记录的资格也能用来合并)
    if (from?.length !== records.length || from.some((r, i) => r !== records[i]))
      throw new KwError('E_INTERNAL', { reason: 'eligibility' });
    return el;
  };
  return {
    resolve,
    merge(input: MergeInput): MergeResult {
      // P0 去重(按 record_id)在派生资格里做
      const { unique } =
        input.eligibility === undefined
          ? resolve(input.records)
          : reuse(input.eligibility, input.records);
      const byFact = new Map<string, RecordView[]>();
      for (const r of unique) {
        const id = factIdFor(input.project, r.rec);
        const l = byFact.get(id) ?? [];
        l.push(r);
        byFact.set(id, l);
      }
      const edge_rejections: Record<string, number> = {};
      const facts = [...byFact.keys()]
        .sort(cmp)
        .map((id) => mergeFact(id, byFact.get(id) as RecordView[], input, edge_rejections));
      return { facts, edge_rejections };
    },
  };
}

export function assertSigned(
  records: readonly IssuedRecord[],
  auth: Pick<RecordAuthenticator, 'verify'>,
): void {
  // MUTATION-ANCHOR: M-MERGE-MAC
  for (const r of records) {
    if (!auth.verify(r)) throw new KwError('E_RECORD_UNSIGNED', { record_id: String(r.record_id) });
  }
}
