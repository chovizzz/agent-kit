import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { deepFreeze } from '../../src/eval/freeze.js';
import { factIdFor } from '../../src/merge/merger.js';
import type {
  Fact,
  IssuedRecord,
  LostReason,
  MergeInput,
  RejectedHint,
} from '../../src/ports/types.js';
import { codeOf } from '../helpers/pipe.js';
import { PROJECT, SNAPSHOT_DATE, lostReason, makeKit } from '../helpers/records.js';
import type { RecSpec } from '../helpers/records.js';

/** 固定种子 + 每条性质 >= 1000 次(ROADMAP 1a 放行线 2)。种子变更须走评审:回归集靠它复现。 */
const RUNS = { numRuns: 1000, seed: 20261209 } as const;

const kit = makeKit({ cacheFrozenVerify: true });

const VALUES = ['a', 'b', 'c', 'd'] as const;
const KEYS = ['k1', 'k2'] as const;
const DATES = [undefined, '2026-05-01', '2026-06-01', '2026-07-01'] as const;

const specArb = fc.record({
  value: fc.constantFrom(...VALUES),
  authority: fc.constantFrom(10, 50, 90),
  eff: fc.boolean(),
  date: fc.constantFrom(...DATES),
  hedged: fc.constantFrom(false, false, false, true),
  supersedes: fc.constantFrom<string | undefined>(undefined, undefined, 'a', 'b', 'c', 'd'),
  key: fc.constantFrom(...KEYS),
});

type Spec = Omit<RecSpec, 'n'>;
const specsArb = fc.array(specArb, { maxLength: 12 });

const stripUndef = (s: Spec): Spec =>
  Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)) as Spec;
/**
 * 构造缓存(只提速,输入与断言不变):本文件各性质共用同一个固定种子,多数性质的第一个生成器又都是 envArb,
 * 所以它们按顺序看到的是同一串 specs;逐个性质重复构造(多次摘要 + 一次签名)是纯重复。
 * 键是规格的完整 JSON,值是深冻结的记录数组,各性质只读使用(派生记录一律展开成新对象再签名);
 * 合并若改写入参会当场抛 TypeError 而红,不会悄悄污染别的性质。
 */
const buildMemo = new Map<string, readonly IssuedRecord[]>();
const build = (specs: Spec[]): IssuedRecord[] => {
  const k = JSON.stringify(specs);
  let r = buildMemo.get(k);
  if (r === undefined) {
    r = deepFreeze(specs.map((s, n) => kit.rec({ ...stripUndef(s), n })));
    buildMemo.set(k, r);
  }
  return r as IssuedRecord[];
};

const hintArb = fc.record({
  key: fc.constantFrom(...KEYS),
  authority: fc.constantFrom(10, 50, 90),
  value_norm: fc.constantFrom('a', 'b', 'c', 'd', 'zzz'),
  date: fc.constantFrom(...DATES),
});
const hintsArb = fc.array(hintArb, { maxLength: 4 });
const lostArb = fc.subarray([...KEYS]);

type Hint = { key: string; authority: number; value_norm: string; date: string | undefined };
type Env = { specs: Spec[]; hints: Hint[]; lostKeys: string[] };
const envArb: fc.Arbitrary<Env> = fc.record({
  specs: specsArb,
  hints: hintsArb,
  lostKeys: lostArb,
});

/** fact_id 只取决于 key(值 / 序号不进事实键):按 key 缓存,省去每次为取一个 id 而构造并签名一条记录。 */
const factIdMemo = new Map<string, string>();
function factIdOfKey(key: string): string {
  let id = factIdMemo.get(key);
  if (id === undefined) {
    id = factIdFor(PROJECT, kit.rec({ value: 'a', key }));
    factIdMemo.set(key, id);
  }
  return id;
}
function inputOf(env: Env, records: IssuedRecord[]): Partial<MergeInput> {
  const lost = new Map<string, LostReason[]>();
  for (const k of env.lostKeys) lost.set(factIdOfKey(k), [lostReason()]);
  const hints: RejectedHint[] = env.hints.map((h) => ({
    fact_id: factIdOfKey(h.key),
    authority: h.authority,
    value_norm: h.value_norm,
    reason: 'quote_not_found',
    ...(h.date !== undefined ? { effective_date: h.date } : {}),
  }));
  void records;
  return { lost, hints };
}

const effOf = (r: IssuedRecord): boolean =>
  r.has_effective_statement &&
  (r.claim.effective_date === undefined || r.claim.effective_date <= SNAPSHOT_DATE);

const byFact = (facts: Fact[], key: string): Fact | undefined =>
  facts.find((f) => f.entity_key === `k:${key}`);
const statusMap = (facts: Fact[]): Map<string, string> =>
  new Map(
    facts.flatMap((f) =>
      f.rows.map((r) => [`${f.fact_id}/${r.row_id}`, `${r.status}/${r.reason}`] as const),
    ),
  );

describe('PM1 全函数', () => {
  it('任意合法输入不抛错;每个值组恰有一行;每行状态 ∈ 四值', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs);
        const out = kit.merge(recs, inputOf(env, recs));
        for (const key of KEYS) {
          const mine = recs.filter((r) => r.claim.entity_key === `k:${key}`);
          const f = byFact(out.facts, key);
          if (mine.length === 0) {
            expect(f).toBeUndefined();
            continue;
          }
          const norms = new Set(mine.map((r) => r.claim.value_norm));
          expect(f?.rows.map((r) => r.value_norm).sort()).toEqual([...norms].sort());
          for (const row of f?.rows ?? [])
            expect(['current', 'superseded', 'conflict', 'unconfirmed']).toContain(row.status);
        }
      }),
      RUNS,
    );
  });
});

describe('PM2 顺序无关 / PM3 幂等去重', () => {
  it('PM2 merge(shuffle(records)) 深度相等', () => {
    fc.assert(
      fc.property(envArb, fc.array(fc.nat(), { minLength: 12, maxLength: 12 }), (env, rnd) => {
        const recs = build(env.specs);
        const keyed = recs.map((r, i) => ({ r, k: rnd[i] as number }));
        const shuffled = keyed.sort((a, b) => a.k - b.k).map((x) => x.r);
        const inp = inputOf(env, recs);
        expect(kit.merge(shuffled, inp)).toEqual(kit.merge(recs, inp));
      }),
      RUNS,
    );
  });
  it('PM3 记录重复追加 -> 结果不变', () => {
    fc.assert(
      fc.property(envArb, fc.nat(12), (env, cut) => {
        const recs = build(env.specs);
        const inp = inputOf(env, recs);
        expect(kit.merge([...recs, ...recs.slice(0, cut), ...recs], inp)).toEqual(
          kit.merge(recs, inp),
        );
      }),
      RUNS,
    );
  });
});

describe('PM4–PM6, PM9, PM14 结构性质', () => {
  it('PM4 至多一个 current;有 current 时无 conflict 行', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs);
        for (const f of kit.merge(recs, inputOf(env, recs)).facts) {
          const cur = f.rows.filter((r) => r.status === 'current');
          expect(cur.length).toBeLessThanOrEqual(1);
          if (cur.length === 1) expect(f.rows.some((r) => r.status === 'conflict')).toBe(false);
          expect(f.outcome).toBe(
            cur.length
              ? 'current'
              : f.rows.some((r) => r.status === 'conflict')
                ? 'conflict'
                : 'unconfirmed',
          );
        }
      }),
      RUNS,
    );
  });
  it('PM5 current 的前提:存在 eff 记录;lost=∅;权威 ≥ 事实内所有非 superseded 的 F 行(「不是被取代的组」由 PM9 与差分用例覆盖)', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs);
        const inp = inputOf(env, recs);
        for (const f of kit.merge(recs, inp).facts) {
          for (const row of f.rows.filter((r) => r.status === 'current')) {
            const mine = recs.filter((r) => row.record_ids.includes(r.record_id));
            expect(mine.some((r) => !r.hedged && effOf(r))).toBe(true);
            expect(f.flags.lost).toEqual([]);
            expect(inp.lost?.get(f.fact_id)).toBeUndefined();
            for (const o of f.rows) {
              if (o.status === 'superseded' || o.reason === 'hedged') continue;
              expect(row.max_authority).toBeGreaterThanOrEqual(o.max_authority);
            }
          }
        }
      }),
      RUNS,
    );
  });
  it('PM6 丢源不出现行:lost ≠ ∅ => 该事实无 current 行(T5.4)', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs);
        const inp = inputOf(env, recs);
        const out = kit.merge(recs, inp);
        for (const f of out.facts) {
          if (inp.lost?.has(f.fact_id))
            expect(f.rows.some((r) => r.status === 'current')).toBe(false);
        }
      }),
      RUNS,
    );
  });
  it('PM9 superseded 有据:有至少一条有效边指向它,发出者权威 ≥ 其权威且 eff', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs);
        for (const f of kit.merge(recs, inputOf(env, recs)).facts) {
          for (const row of f.rows.filter((r) => r.status === 'superseded')) {
            expect(row.superseded_by?.length ?? 0).toBeGreaterThan(0);
            for (const id of row.superseded_by ?? []) {
              const from = f.rows.find((r) => r.row_id === id);
              expect(from).toBeDefined();
              const issuers = recs.filter(
                (r) =>
                  from?.record_ids.includes(r.record_id) &&
                  !r.hedged &&
                  effOf(r) &&
                  r.claim.supersedes?.target_value_norm === row.value_norm &&
                  r.authority >= row.max_authority,
              );
              expect(issuers.length).toBeGreaterThan(0);
            }
          }
        }
      }),
      RUNS,
    );
  });
  it('PM8 取代需引文:去掉所有 supersedes 的输入 => 无 superseded 行', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs.map((s) => ({ ...s, supersedes: undefined })));
        for (const f of kit.merge(recs, inputOf(env, recs)).facts) {
          expect(f.rows.some((r) => r.status === 'superseded')).toBe(false);
        }
      }),
      RUNS,
    );
  });
  it('PM14 组权威由已生效记录承载:current 行的 A(g) 等于其某条 eff 记录的权威', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs);
        for (const f of kit.merge(recs, inputOf(env, recs)).facts) {
          for (const row of f.rows.filter((r) => r.status === 'current')) {
            const effAuth = recs
              .filter((r) => row.record_ids.includes(r.record_id) && effOf(r))
              .map((r) => r.authority);
            expect(effAuth).toContain(row.max_authority);
            expect(row.max_authority).toBe(Math.max(...effAuth));
          }
        }
      }),
      RUNS,
    );
  });
  it('PM14 构造:权威 90 未生效 + 权威 10 已生效的组 A(g)=10,不得越过权威 50 的已生效他值', () => {
    const rs = [
      kit.rec({ value: 'g', authority: 90, eff: false }),
      kit.rec({ value: 'g', authority: 10, n: 1 }),
      kit.rec({ value: 'h', authority: 50, n: 2 }),
    ];
    const f = kit.fact(rs);
    expect(f.rows.find((r) => r.value_norm === 'h')?.status).toBe('current');
  });
});

describe('PM7 hedged 惰性 / PM10 权威单调 / PM11 提示单调', () => {
  it('PM7 追加任意 hedged 记录不改变任何非 H1 行的状态', () => {
    fc.assert(
      fc.property(envArb, specsArb, (env, extra) => {
        const recs = build(env.specs);
        const inp = inputOf(env, recs);
        const hedged = extra.map((x, i) => kit.rec({ ...stripUndef(x), hedged: true, n: 100 + i }));
        const before = statusMap(kit.merge(recs, inp).facts);
        const after = statusMap(kit.merge([...recs, ...hedged], inp).facts);
        for (const [k, v] of before) {
          if (v.endsWith('/hedged')) continue;
          expect(after.get(k)).toBe(v);
        }
      }),
      RUNS,
    );
  });
  it('PM10 把某 current 行的所有记录权威调高(≤100):该行不会变成 outranked 或 conflict', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs);
        const inp = inputOf(env, recs);
        const base = kit.merge(recs, inp);
        for (const f of base.facts) {
          const cur = f.rows.find((r) => r.status === 'current');
          if (!cur) continue;
          const raised = recs.map((r) => {
            if (!cur.record_ids.includes(r.record_id)) return r;
            const { mac: _m, ...rest } = r;
            void _m;
            return kit.auth.sign({ ...rest, authority: 100 });
          });
          const after = byFact(kit.merge(raised, inp).facts, f.entity_key.slice(2));
          const row = after?.rows.find((r) => r.value_norm === cur.value_norm);
          expect(row?.reason).not.toBe('outranked');
          expect(row?.status).not.toBe('conflict');
        }
      }),
      RUNS,
    );
  });
  it('PM11 追加 hint 不会使任何行从非 current 变为 current', () => {
    fc.assert(
      fc.property(envArb, hintsArb, (env, more) => {
        const recs = build(env.specs);
        const inp = inputOf(env, recs);
        const bigger = inputOf({ ...env, hints: [...env.hints, ...more] }, recs);
        const before = statusMap(kit.merge(recs, inp).facts);
        const after = statusMap(kit.merge(recs, bigger).facts);
        for (const [k, v] of after) {
          if (v.startsWith('current/')) expect(before.get(k)?.startsWith('current/')).toBe(true);
        }
      }),
      RUNS,
    );
  });
  it('PM11 对偶:追加 lost 同样只降级', () => {
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs);
        const before = statusMap(kit.merge(recs, inputOf(env, recs)).facts);
        const more = inputOf({ ...env, lostKeys: [...KEYS] }, recs);
        const after = statusMap(kit.merge(recs, more).facts);
        for (const [k, v] of after)
          if (v.startsWith('current/')) expect(before.get(k)?.startsWith('current/')).toBe(true);
      }),
      RUNS,
    );
  });
});

describe('PM12 未签发拒收(负例)', () => {
  it('任一记录的 mac 被改动 / 内容被改动 -> E_RECORD_UNSIGNED', async () => {
    await fc.assert(
      fc.asyncProperty(
        specsArb.filter((a) => a.length > 0),
        fc.nat(),
        fc.constantFrom('mac', 'authority', 'value'),
        async (specs, at, what) => {
          const recs = build(specs);
          const i = at % recs.length;
          const r = recs[i] as IssuedRecord;
          const bad: IssuedRecord =
            what === 'mac'
              ? { ...r, mac: (r.mac.startsWith('0') ? '1' : '0') + r.mac.slice(1) }
              : what === 'authority'
                ? { ...r, authority: r.authority === 10 ? 50 : 10 }
                : { ...r, claim: { ...r.claim, value: r.claim.value + 'x' } };
          const mixed = recs.map((x, j) => (j === i ? bad : x));
          expect(await codeOf(Promise.resolve().then(() => kit.merge(mixed)))).toBe(
            'E_RECORD_UNSIGNED',
          );
        },
      ),
      RUNS,
    );
  });
});

describe('PM13 环', () => {
  it('同权威 A↔B 互相取代 => 两行 conflict(supersede_cycle),发出边不使第三组被取代;加更高权威已生效 C => C current、A/B unconfirmed(outranked) 且 dissent,PM4 仍成立', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(10, 50, 90),
        fc.constantFrom(...DATES),
        fc.boolean(),
        (auth, date, withThird) => {
          const dateSpec = date === undefined ? {} : { date };
          const rs = [
            kit.rec({ value: 'a', supersedes: 'b', authority: auth, ...dateSpec }),
            kit.rec({ value: 'b', supersedes: 'a', authority: auth, n: 1, ...dateSpec }),
            ...(withThird ? [kit.rec({ value: 'd', authority: auth, n: 2 })] : []),
          ];
          const cyc = kit.fact(rs);
          const future = date !== undefined && date > SNAPSHOT_DATE;
          if (!future) {
            expect(cyc.rows.find((r) => r.value_norm === 'a')?.reason).toBe('supersede_cycle');
            expect(cyc.rows.find((r) => r.value_norm === 'b')?.reason).toBe('supersede_cycle');
            expect(cyc.rows.find((r) => r.value_norm === 'd')?.status ?? 'conflict').not.toBe(
              'superseded',
            );
          }
          if (auth < 90) {
            const c = kit.rec({ value: 'c', authority: 90, n: 9 });
            const f = kit.fact([...rs, c]);
            expect(f.rows.find((r) => r.value_norm === 'c')?.status).toBe('current');
            for (const v of ['a', 'b'])
              expect(f.rows.find((r) => r.value_norm === v)).toMatchObject({
                status: 'unconfirmed',
                reason: 'outranked',
              });
            expect(f.flags.dissent).toBe(true);
            expect(f.rows.filter((r) => r.status === 'current').length).toBe(1);
            expect(f.rows.some((r) => r.status === 'conflict')).toBe(false);
          }
        },
      ),
      RUNS,
    );
  });
});

/* ---- 差分:独立的参考实现(暴力 / 传递闭包),逐行比对判定表 R1–R9、H1 ---- */

type Oracle = Map<string, string>; // value_norm -> status/reason(单事实)

function oracle(
  recs: IssuedRecord[],
  lost: boolean,
  hints: Array<{ authority: number; value_norm: string; date?: string | undefined }>,
): Oracle {
  const out: Oracle = new Map();
  const F = recs.filter((r) => !r.hedged);
  const H = recs.filter((r) => r.hedged);
  const norms = [...new Set(F.map((r) => r.claim.value_norm))].sort();
  type G = {
    n: string;
    A: number;
    D: string | undefined;
    explicit: boolean;
    future: boolean;
    recs: IssuedRecord[];
  };
  const gs: G[] = norms.map((n) => {
    const rs = F.filter((r) => r.claim.value_norm === n);
    const effs = rs.filter(effOf);
    const carriers = effs.length > 0 ? effs : rs;
    const ds = carriers
      .map((r) => r.claim.effective_date)
      .filter((d): d is string => d !== undefined);
    return {
      n,
      A: Math.max(...carriers.map((r) => r.authority)),
      D: ds.length ? ds.sort().at(-1) : undefined,
      explicit: effs.length > 0,
      future: rs.some(
        (r) =>
          r.has_effective_statement &&
          r.claim.effective_date !== undefined &&
          r.claim.effective_date > SNAPSHOT_DATE,
      ),
      recs: rs,
    };
  });
  const g = (n: string): G | undefined => gs.find((x) => x.n === n);
  const edge = new Set<string>();
  for (const x of gs) {
    for (const r of x.recs) {
      const t = r.claim.supersedes?.target_value_norm;
      if (t === undefined || !effOf(r)) continue;
      const w = g(t);
      if (!w || w.n === x.n) continue;
      if (r.authority < w.A) continue;
      if (r.claim.effective_date !== undefined && w.D !== undefined && r.claim.effective_date < w.D)
        continue;
      edge.add(`${x.n}>${w.n}`);
    }
  }
  const reach = (a: string, b: string): boolean => {
    const seen = new Set<string>();
    const stack = [a];
    while (stack.length) {
      const cur = stack.pop() as string;
      for (const e of edge) {
        const [f, t] = e.split('>') as [string, string];
        if (f === cur && !seen.has(t)) {
          seen.add(t);
          stack.push(t);
        }
      }
    }
    return seen.has(b);
  };
  const inCycle = (n: string): boolean => norms.some((m) => m !== n && reach(n, m) && reach(m, n));
  const S = new Set<string>();
  for (const e of edge) {
    const [f, t] = e.split('>') as [string, string];
    if (!inCycle(f)) S.add(t);
  }
  const pool = gs.filter((x) => !S.has(x.n));
  const Astar = Math.max(...pool.map((x) => x.A));
  const T = pool.filter((x) => x.A === Astar);
  for (const x of gs) {
    const shadow = hints.some(
      (h) =>
        h.value_norm !== x.n &&
        h.authority >= x.A &&
        !(h.date !== undefined && x.D !== undefined && h.date < x.D),
    );
    let v: string;
    if (S.has(x.n)) v = 'superseded/superseded';
    else if (x.A < Astar) v = 'unconfirmed/outranked';
    else if (inCycle(x.n)) v = 'conflict/supersede_cycle';
    else if (T.length >= 2) v = 'conflict/same_authority_disagreement';
    else if (!x.explicit)
      v = x.future ? 'unconfirmed/future_effective' : 'unconfirmed/no_effective_statement';
    else if (lost) v = 'unconfirmed/lost_source';
    else if (shadow) v = 'unconfirmed/shadowed_by_unverified';
    else v = 'current/current';
    out.set(x.n, v);
  }
  for (const r of H)
    if (!out.has(r.claim.value_norm)) out.set(r.claim.value_norm, 'unconfirmed/hedged');
  return out;
}

describe('差分:Merger 与独立参考实现逐行一致(覆盖 R1–R9、H1 全表)', () => {
  it('随机输入下每个值行的 status/reason 一致', () => {
    const seenRules = new Set<string>();
    fc.assert(
      fc.property(envArb, (env) => {
        const recs = build(env.specs);
        const inp = inputOf(env, recs);
        const out = kit.merge(recs, inp);
        for (const key of KEYS) {
          const mine = recs.filter((r) => r.claim.entity_key === `k:${key}`);
          if (mine.length === 0) continue;
          const want = oracle(
            mine,
            env.lostKeys.includes(key),
            env.hints
              .filter((h) => h.key === key)
              .map((h) => ({ authority: h.authority, value_norm: h.value_norm, date: h.date })),
          );
          const f = byFact(out.facts, key) as Fact;
          const got = new Map(f.rows.map((r) => [r.value_norm, `${r.status}/${r.reason}`]));
          expect(got).toEqual(want);
          for (const v of got.values()) seenRules.add(v);
        }
      }),
      RUNS,
    );
    // 生成器本身要能到达全表(否则「覆盖全表」是空话):每条规则至少被随机命中过一次
    for (const need of [
      'superseded/superseded',
      'unconfirmed/outranked',
      'conflict/supersede_cycle',
      'conflict/same_authority_disagreement',
      'unconfirmed/future_effective',
      'unconfirmed/no_effective_statement',
      'unconfirmed/lost_source',
      'unconfirmed/shadowed_by_unverified',
      'current/current',
      'unconfirmed/hedged',
    ])
      expect(seenRules.has(need), need).toBe(true);
  });
});
