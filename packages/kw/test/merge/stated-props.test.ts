import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { factIdFor } from '../../src/merge/merger.js';
import type {
  IssuedRecord,
  LostReason,
  MergeInput,
  MergeResult,
  RejectedHint,
  StatedBlock,
  StatedHold,
} from '../../src/ports/types.js';
import { canonicalJson } from '../../src/util/hash.js';
import { createMerger as createBaselineMerger } from '../helpers/merger-baseline.js';
import { holds } from '../helpers/prop.js';
import { copyOf, lostReason, makeKit, PROJECT, SNAPSHOT_DATE } from '../helpers/records.js';
import type { RecSpec } from '../helpers/records.js';

/** KW5-CUR C3 的合并属性(CONTRACT §24 第 18、19 条)。固定种子;每条属性都断言自己确实走到了有意义的分支。 */

const kit = makeKit();
const RUNS = { numRuns: 1500, seed: 20261230 } as const;
/**
 * 次数多的三条属性各分成 4 个用例:总次数不变,每个用例只付四分之一,机器忙时离超时上限更远。
 * 种子不换,用 `path` 跳过前几份的样本,四份拼起来就是不拆时的同一串样本(换种子会丢掉恰好抽中的少见反例)。
 * 分支计数按用例各算各的,每份的下限是整条属性的下限除以份数(向上取整):各份都过,合计必不低于整条的下限。
 */
const SHARDS = [0, 1, 2, 3];
const shardRuns = (total: number, i: number) =>
  ({
    numRuns: total / SHARDS.length,
    seed: RUNS.seed,
    path: String((total / SHARDS.length) * i),
  }) as const;
const shardFloor = (total: number): number => Math.ceil(total / SHARDS.length);

const VALUES = ['a', 'b', 'c'] as const;
const BLOCKS: ReadonlyArray<readonly StatedBlock[]> = [
  ['other_value'],
  ['other_value', 'same_value'],
  ['other_value', 'future'],
  ['other_value', 'same_value', 'future'],
];
const authority = fc.constantFrom(10, 50, 90);
const date = fc.constantFrom(undefined, undefined, '2026-05-01', '2026-06-01', '2026-07-01');
const value = fc.constantFrom(...VALUES);
const supersedes = fc.constantFrom<string | undefined>(undefined, undefined, ...VALUES);
const common = { value, authority, date, supersedes };

type Kind =
  | { eff: boolean }
  | { eff: boolean; stated: true }
  | { eff: boolean; blocks: readonly StatedBlock[] };
const plain: fc.Arbitrary<Kind> = fc.boolean().map((eff) => ({ eff }));
const stated: fc.Arbitrary<Kind> = fc
  .constantFrom(false, false, true)
  .map((eff) => ({ eff, stated: true as const }));
const blocked: fc.Arbitrary<Kind> = fc.record({
  // 签发侧不会同时写出生效标志;这里照样造,证明资格先看阻断
  eff: fc.boolean(),
  blocks: fc.constantFrom(...BLOCKS),
});

type Spec = {
  c: { value: string; authority: number; date?: string; supersedes?: string };
  hedged: boolean;
  kind: Kind;
};
const specOf = (kind: fc.Arbitrary<Kind>): fc.Arbitrary<Spec> =>
  fc
    .record({
      c: fc.record(common),
      hedged: fc.constantFrom(false, false, false, true),
      kind,
    })
    .map((s) => ({
      ...s,
      c: Object.fromEntries(Object.entries(s.c).filter(([, v]) => v !== undefined)) as Spec['c'],
    }));
const recOf = (s: Spec, n: number): IssuedRecord => {
  const spec: RecSpec = { ...s.c, hedged: s.hedged, ...s.kind, n };
  return kit.rec(spec);
};
const FACT = factIdFor(PROJECT, kit.rec({ value: 'a' }));

const holdArb: fc.Arbitrary<StatedHold> = fc.record({
  fact_id: fc.constant(FACT),
  authority,
  value_norm: fc.constantFrom(...VALUES, 'zzz'),
  reason: fc.constantFrom('negated' as const, 'not_verified' as const),
  blocks: fc.constantFrom(...BLOCKS),
});
const hintArb: fc.Arbitrary<RejectedHint> = fc
  .record({ authority, value_norm: fc.constantFrom(...VALUES, 'zzz'), d: date })
  .map(({ d, ...h }) => ({
    fact_id: FACT,
    reason: 'quote_not_found' as const,
    ...h,
    ...(d !== undefined ? { effective_date: d } : {}),
  }));

/** 同 id 的另一份:加阻断、去掉标志、改 hedged 或日期。 */
type Variant = 'blocked' | 'unflagged' | 'hedged' | 'date' | 'future_date';
const VARIANTS: readonly Variant[] = ['blocked', 'unflagged', 'hedged', 'date', 'future_date'];
function variantOf(r: IssuedRecord, v: Variant, blocks: readonly StatedBlock[]): IssuedRecord {
  if (v === 'hedged') return copyOf(kit, r, { hedged: !r.hedged });
  if (v === 'date') return copyOf(kit, r, { date: '2026-05-15' });
  // 晚于快照日:同 id 的另一份带未来日期
  if (v === 'future_date') return copyOf(kit, r, { date: '2026-07-15' });
  const { mac: _mac, stated_current: _s, stated_reject: _j, stated_blocks: _b, ...rest } = r;
  void [_mac, _s, _j, _b];
  return kit.auth.sign({
    ...rest,
    has_effective_statement: false,
    ...(v === 'blocked' ? { stated_reject: 'window' as const, stated_blocks: blocks } : {}),
  });
}

type Env = { records: IssuedRecord[]; holds: StatedHold[]; hints: RejectedHint[]; lost: boolean };
const env = (kind: fc.Arbitrary<Kind>, maxLength = 5): fc.Arbitrary<Env> =>
  fc.record({
    records: fc
      .array(specOf(kind), { minLength: 1, maxLength })
      .map((ss) => ss.map((s, i) => recOf(s, i))),
    holds: fc.oneof(
      { weight: 3, arbitrary: fc.constant<StatedHold[]>([]) },
      { weight: 1, arbitrary: fc.array(holdArb, { maxLength: 2 }) },
    ),
    hints: fc.oneof(
      { weight: 3, arbitrary: fc.constant<RejectedHint[]>([]) },
      { weight: 1, arbitrary: fc.array(hintArb, { maxLength: 2 }) },
    ),
    lost: fc.constantFrom(false, false, false, false, true),
  });
const mixed = fc.oneof(
  { weight: 2, arbitrary: plain },
  { weight: 4, arbitrary: stated },
  { weight: 1, arbitrary: blocked },
);
const lostOf = (on: boolean): Map<string, LostReason[]> =>
  new Map(on ? [[FACT, [lostReason()]]] : []);
const run = (e: Env): MergeResult =>
  kit.merge(e.records, { holds: e.holds, hints: e.hints, lost: lostOf(e.lost) });
const currents = (m: MergeResult): string[] =>
  m.facts.flatMap((f) => f.rows.filter((r) => r.status === 'current').map((r) => r.value_norm));
const reasons = (m: MergeResult): string[] => m.facts.flatMap((f) => f.rows.map((r) => r.reason));

const counter = () => {
  const n: Record<string, number> = {};
  return {
    hit: (k: string, on = true): void => {
      if (on) n[k] = (n[k] ?? 0) + 1;
    },
    atLeast: (min: number, ...keys: string[]): void => {
      for (const k of keys) expect(n[k] ?? 0, k).toBeGreaterThanOrEqual(min);
    },
  };
};

describe('只减不增:加入任意不合格记录或提示,现行的行只会变少', () => {
  it.each(SHARDS)(
    '不合格记录(两桶、任意权威 / 日期 / 取代声明)、同 id 的另一份、两种提示,任意叠加(第 %i 份)',
    async (shard) => {
      const seen = counter();
      await holds(
        fc.property(
          env(mixed),
          fc.array(specOf(blocked), { maxLength: 3 }),
          fc.array(
            fc.record({
              at: fc.nat(),
              v: fc.constantFrom(...VARIANTS),
              blocks: fc.constantFrom(...BLOCKS),
            }),
            { maxLength: 1 },
          ),
          fc.array(holdArb, { maxLength: 2 }),
          fc.array(hintArb, { maxLength: 1 }),
          (base, extra, copies, moreHolds, moreHints) => {
            const more: Env = {
              ...base,
              records: [
                ...base.records,
                ...extra.map((s, i) => recOf(s, 100 + i)),
                ...copies.flatMap((c) => {
                  const r = base.records[c.at % base.records.length] as IssuedRecord;
                  // 「另一份」只在来自 stated 来源时合成最弱;严格来源的多份照旧取代表,不属于本条
                  return c.v === 'blocked' || r.stated_current || r.stated_blocks
                    ? [variantOf(r, c.v, c.blocks)]
                    : [];
                }),
              ],
              holds: [...base.holds, ...moreHolds],
              hints: [...base.hints, ...moreHints],
            };
            const before = run(base);
            const was = currents(before);
            const now = currents(run(more));
            expect(was).toEqual(expect.arrayContaining(now));
            expect(now.length).toBeLessThanOrEqual(was.length);
            const grew = more.records.length > base.records.length;
            seen.hit('stated 起步', reasons(before).includes('current_stated'));
            seen.hit('加记录后仍现行', grew && now.length > 0);
            seen.hit('加记录后掉下来', grew && was.length > now.length);
            seen.hit('原本不现行', was.length === 0);
          },
        ),
        shardRuns(6000, shard),
      );
      seen.atLeast(
        shardFloor(100),
        'stated 起步',
        '加记录后仍现行',
        '加记录后掉下来',
        '原本不现行',
      );
    },
  );
});

describe('次序与重复无关', () => {
  it.each(SHARDS)(
    '记录(含同 id 的多份)、两种提示换序或重复 -> 结果完全相同(第 %i 份)',
    async (shard) => {
      const seen = counter();
      await holds(
        fc.property(
          env(mixed),
          fc.array(
            fc.record({
              at: fc.nat(),
              v: fc.constantFrom(...VARIANTS),
              blocks: fc.constantFrom(...BLOCKS),
            }),
            { maxLength: 3 },
          ),
          fc.array(fc.nat(), { minLength: 40, maxLength: 40 }),
          (base, copies, rnd) => {
            const records = [
              ...base.records,
              ...copies.map((c) =>
                variantOf(base.records[c.at % base.records.length] as IssuedRecord, c.v, c.blocks),
              ),
            ];
            const mix = <T>(xs: readonly T[], from: number): T[] =>
              [...xs, ...xs.filter((_, i) => (rnd[from + i] as number) % 2 === 0)]
                .map((x, i) => ({ x, k: rnd[(from + 7 * i) % rnd.length] as number }))
                .sort((p, q) => p.k - q.k)
                .map((p) => p.x);
            const a = run({ ...base, records });
            const b = run({
              ...base,
              records: mix(records, 0),
              holds: mix(base.holds, 10),
              hints: mix(base.hints, 20),
            });
            expect(b).toEqual(a);
            seen.hit('有同 id 的多份', copies.length > 0);
            seen.hit('陈述现行', reasons(a).includes('current_stated'));
            seen.hit('被压住', reasons(a).includes('shadowed_by_unverified'));
          },
        ),
        // 同 id 的多份常让整个事实不现行,样本取多些,让陈述现行的情形也有足够次数
        shardRuns(4000, shard),
      );
      seen.atLeast(shardFloor(50), '有同 id 的多份', '陈述现行', '被压住');
    },
  );
});

describe('PC1 标志只改 R6', () => {
  it('给任意子集加上 stated_current:原因不是 no_effective_statement 的行不变,其余只会变成五种之一', async () => {
    const seen = counter();
    const ALLOWED = [
      'no_effective_statement',
      'future_effective',
      'lost_source',
      'shadowed_by_unverified',
      'current_stated',
    ];
    await holds(
      fc.property(
        env(fc.oneof({ weight: 5, arbitrary: plain }, { weight: 1, arbitrary: blocked })),
        fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        (base, pick) => {
          const flagged = base.records.map((r, i) =>
            pick[i] && r.stated_blocks === undefined ? copyOf(kit, r, { stated_current: true }) : r,
          );
          const was = run(base).facts.flatMap((f) => f.rows);
          const now = new Map(
            run({ ...base, records: flagged })
              .facts.flatMap((f) => f.rows)
              .map((r) => [r.row_id, r]),
          );
          expect(now.size).toBe(was.length);
          for (const w of was) {
            const r = now.get(w.row_id);
            if (w.reason !== 'no_effective_statement')
              expect([r?.status, r?.reason]).toEqual([w.status, w.reason]);
            else {
              expect(ALLOWED).toContain(r?.reason);
              expect(r?.status).toBe(r?.reason === 'current_stated' ? 'current' : 'unconfirmed');
              seen.hit(r?.reason ?? '');
            }
          }
        },
      ),
      RUNS,
    );
    seen.atLeast(5, ...ALLOWED);
  });
});

describe('PC5 与既有结构性质(加入陈述之后仍成立)', () => {
  it('有墓碑无现行;至多一个现行值且此时无冲突;取代与证据都有出处', async () => {
    const seen = counter();
    await holds(
      fc.property(env(mixed), (e) => {
        const m = run(e);
        const byId = new Map(e.records.map((r) => [r.record_id, r]));
        const reached = (r: IssuedRecord): boolean =>
          r.claim.effective_date === undefined || r.claim.effective_date <= SNAPSHOT_DATE;
        for (const f of m.facts) {
          const cur = f.rows.filter((r) => r.status === 'current');
          expect(cur.length).toBeLessThanOrEqual(e.lost ? 0 : 1);
          if (cur.length > 0) expect(f.rows.map((r) => r.status)).not.toContain('conflict');
          for (const r of cur) {
            const basis = r.evidence.map((x) => byId.get(x.record_id) as IssuedRecord);
            expect(basis.length).toBeGreaterThan(0);
            expect(basis.every((x) => x.stated_blocks === undefined)).toBe(true);
            const carries = (x: IssuedRecord): boolean =>
              !x.hedged &&
              reached(x) &&
              x.authority === r.max_authority &&
              (r.reason === 'current' ? x.has_effective_statement : x.stated_current === true);
            expect(basis.some(carries)).toBe(true);
            if (r.reason === 'current_stated')
              expect(basis.every((x) => x.stated_current === true && reached(x))).toBe(true);
            seen.hit(r.reason);
          }
          for (const r of f.rows.filter((x) => x.status === 'superseded')) {
            seen.hit('superseded');
            const issuers = e.records.filter(
              (x) =>
                x.claim.supersedes?.target_value_norm === r.value_norm &&
                x.claim.value_norm !== r.value_norm &&
                !x.hedged &&
                x.has_effective_statement &&
                x.stated_blocks === undefined &&
                reached(x) &&
                x.authority >= r.max_authority,
            );
            expect(issuers.length).toBeGreaterThan(0);
          }
        }
        seen.hit('有墓碑', e.lost);
      }),
      RUNS,
    );
    seen.atLeast(50, 'current', 'current_stated', 'superseded', '有墓碑');
  });
});

describe('没有 stated 来源时与 kw-merge-1 逐字节相同(PC2)', () => {
  it.each(SHARDS)('任意严格来源的记录(含同 id 的多份)、提示与墓碑(第 %i 份)', async (shard) => {
    const seen = counter();
    const baseline = createBaselineMerger(kit.auth);
    await holds(
      fc.property(
        env(plain, 7),
        fc.array(
          fc.record({
            at: fc.nat(),
            v: fc.constantFrom<Variant>('unflagged', 'hedged', 'date', 'future_date'),
          }),
          { maxLength: 2 },
        ),
        (e, copies) => {
          const records = [
            ...e.records,
            ...copies.map((c) =>
              variantOf(e.records[c.at % e.records.length] as IssuedRecord, c.v, ['other_value']),
            ),
          ];
          const input: MergeInput = {
            records,
            lost: lostOf(e.lost),
            hints: e.hints,
            holds: [],
            snapshot_date: SNAPSHOT_DATE,
            rules_version: 'kw-merge-1',
            project: PROJECT,
          };
          const was = baseline.merge(input);
          // MUTATION-ANCHOR: M-CUR-EXPLICIT-PASS
          expect(canonicalJson(kit.merge(records, input))).toBe(canonicalJson(was));
          for (const r of reasons(was)) seen.hit(r);
          seen.hit('同 id 多份', copies.length > 0);
        },
      ),
      // 环要三条以上特定记录才成形,样本取多些,让下面每种原因都有足够次数
      shardRuns(5000, shard),
    );
    seen.atLeast(
      shardFloor(10),
      'current',
      'superseded',
      'outranked',
      'supersede_cycle',
      'same_authority_disagreement',
      'future_effective',
      'no_effective_statement',
      'lost_source',
      'shadowed_by_unverified',
      'hedged',
      '同 id 多份',
    );
  });
});
