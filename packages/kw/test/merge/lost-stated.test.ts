import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { blockIdOf, buildContrib, computeLostSources } from '../../src/merge/lost.js';
import type { BlockState, ContribIndex, LostInput } from '../../src/merge/lost.js';
import { factIdFor } from '../../src/merge/merger.js';
import type { IssuedRecord, SourceBlock, StatedBlock } from '../../src/ports/types.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import {
  buildContrib as baselineContrib,
  computeLostSources as baselineLost,
} from '../helpers/lost-baseline.js';
import { holds } from '../helpers/prop.js';
import { copyOf, makeKit, PROJECT, rowOf, SNAPSHOT_DATE } from '../helpers/records.js';
import type { RecSpec } from '../helpers/records.js';

/** KW5-CUR C3(CONTRACT §24 第 19 条):陈述与丢源墓碑。 */

const kit = makeKit();
const FILES = { gone: 'docs/gone.md', other: 'docs/other.md', fresh: 'docs/fresh.md' } as const;
type Name = keyof typeof FILES;
const NAMES = Object.keys(FILES) as Name[];
const id = (n: Name): string => blockIdOf(FILES[n], 's1');
const sha = (n: Name): string => sha256Hex(`text ${n}`);
const rec = (n: Name, s: Omit<RecSpec, 'block'>): IssuedRecord =>
  kit.rec({ ...s, block: `${FILES[n]}\0s1` });
const blocks = (...ns: Name[]): Map<string, SourceBlock & { file: string }> =>
  new Map(
    ns.map((n) => [
      id(n),
      { source_block_id: id(n), stable_key: 's1', text_sha256: sha(n), file: FILES[n] },
    ]),
  );
const FACT = factIdFor(PROJECT, kit.rec({ value: '5' }));

const input = (prev: ContribIndex, issued: IssuedRecord[], ok: Name[]): LostInput => ({
  prev,
  prevReleaseId: 'rel-1',
  cur: new Map<string, BlockState>(ok.map((n) => [id(n), { status: 'ok', text_sha256: sha(n) }])),
  rejectedFiles: new Set(),
  renamed: new Map(),
  ack: [],
  issued,
  curBlocks: blocks(...ok),
  snapshot_date: SNAPSHOT_DATE,
  sinceRelease: 'rel-2',
  project: PROJECT,
});
/** 上一版:`gone` 块贡献过该键,已丢;墓碑由真函数立出。 */
const first = buildContrib([rec('gone', { value: '5' })], blocks('gone'), new Map(), PROJECT);
const tombed = buildContrib([], new Map(), computeLostSources(input(first, [], [])), PROJECT);
const tombs = (i: LostInput): string[] => (computeLostSources(i).get(FACT) ?? []).map((t) => t.id);

describe('仅凭陈述不能替丢失的来源作证(I14)', () => {
  it('新块的合格陈述 -> 墓碑保留、不现行;同一条另有明示生效语句 -> 解除并现行', () => {
    expect(tombed.keys[FACT]?.tombstones).toHaveLength(1);
    for (const prev of [first, tombed]) {
      const stated = [rec('fresh', { value: '5', stated: true })];
      const i = input(prev, stated, ['fresh']);
      expect(tombs(i)).toEqual([id('gone')]);
      expect(rowOf(kit.fact(stated, { lost: computeLostSources(i) }), '5')).toEqual({
        status: 'unconfirmed',
        reason: 'lost_source',
      });
      const both = [rec('fresh', { value: '5', stated: true, eff: true })];
      const j = input(prev, both, ['fresh']);
      expect(tombs(j)).toEqual([]);
      expect(rowOf(kit.fact(both, { lost: computeLostSources(j) }), '5')?.status).toBe('current');
    }
  });
});

describe('去重先于丢源检查(I23)', () => {
  it('同 id 的两份只有一份带生效标志 -> 不算新证据,墓碑保留', () => {
    const strong = rec('fresh', { value: '5', eff: true, stated: true });
    const weak = copyOf(kit, strong, { has_effective_statement: false });
    const own = rec('other', { value: '5', stated: true, n: 1 });
    expect(tombs(input(tombed, [strong, own], ['fresh', 'other']))).toEqual([]);
    for (const rs of [
      [strong, weak, own],
      [own, weak, strong],
    ])
      expect(tombs(input(tombed, rs, ['fresh', 'other']))).toEqual([id('gone')]);
  });
});

describe('不合格的记录不算原块恢复(I27)', () => {
  it('原块重新产出合格的记录 -> 解除;产出的是草案、旧值、日期存疑 -> 保留', () => {
    const own = rec('other', { value: '5', stated: true, n: 1 });
    const at = (r: IssuedRecord) => tombs(input(tombed, [r, own], ['gone', 'other']));
    expect(at(rec('gone', { value: '5', stated: true }))).toEqual([]);
    expect(at(rec('gone', { value: '5', eff: false }))).toEqual([]);
    for (const s of [
      { blocks: ['other_value'] as StatedBlock[], reject: 'draft' as const, hedged: true },
      { blocks: ['other_value', 'same_value'] as StatedBlock[], reject: 'stale_value' as const },
      { blocks: ['other_value'] as StatedBlock[], reject: 'date' as const },
    ])
      expect(at(rec('gone', { value: '5', ...s })), s.reject).toEqual([id('gone')]);
  });
  it('没有墓碑时,原块仍在产出(即使不合格)-> 不因此新立墓碑', () => {
    const r = rec('gone', { value: '5', blocks: ['other_value'] });
    expect(tombs(input(first, [r], ['gone']))).toEqual([]);
    expect(tombs(input(first, [], ['gone']))).toEqual([id('gone')]);
  });
  it('贡献块照记:不合格的记录也写进 contrib', () => {
    const c = buildContrib(
      [rec('gone', { value: '5', blocks: ['other_value'] })],
      blocks('gone'),
      new Map(),
      PROJECT,
    );
    expect(c.keys[FACT]?.blocks.map((b) => b.id)).toEqual([id('gone')]);
  });
});

const flags = fc.constantFrom<Partial<RecSpec>>({ eff: true }, { eff: false });
const recArb = (kind: fc.Arbitrary<Partial<RecSpec>>) =>
  fc.record({
    at: fc.constantFrom(...NAMES),
    kind,
    authority: fc.constantFrom(10, 50, 90),
    hedged: fc.constantFrom(false, false, true),
    date: fc.constantFrom(undefined, '2026-05-01', '2026-07-01'),
  });
type RecIn = {
  at: Name;
  kind: Partial<RecSpec>;
  authority: number;
  hedged: boolean;
  date?: string | undefined;
};
const toRec = (r: RecIn, n: number): IssuedRecord =>
  rec(r.at, {
    value: '5',
    authority: r.authority,
    hedged: r.hedged,
    ...(r.date !== undefined ? { date: r.date } : {}),
    ...r.kind,
    n,
  });
const stateArb = fc.constantFrom('ok', 'ok', 'changed', 'failed', 'refused', 'rejected', 'gone');
const worldArb = fc.record({
  before: fc.array(recArb(flags), { minLength: 1, maxLength: 3 }),
  /** 上一版的墓碑:让哪些块在更早一版里丢掉。 */
  dead: fc.subarray(NAMES),
  now: fc.array(recArb(flags), { maxLength: 3 }),
  state: fc.record({ gone: stateArb, other: stateArb, fresh: stateArb }),
  /** 第一条签发记录另有同 id 的一份,差在哪。 */
  twin: fc.constantFrom('none', 'hedged', 'flag', 'date', 'authority'),
  noNews: fc.boolean(),
});
type LostWorld = typeof worldArb extends fc.Arbitrary<infer T> ? T : never;
function worldOf(w: LostWorld): { prev: ContribIndex; issued: IssuedRecord[]; i: LostInput } {
  const before = w.before.map((r, n) => toRec(r, n));
  // 上一版由冻结的旧实现造出,不依赖被测函数
  const older = baselineContrib(before, blocks(...NAMES), new Map(), PROJECT);
  const lost = baselineLost(
    input(
      older,
      [],
      NAMES.filter((n) => !w.dead.includes(n)),
    ),
  );
  // 只留 dead 的墓碑;其余块照旧在贡献里
  const kept = new Map(
    [...lost].map(([k, ts]) => [k, ts.filter((t) => w.dead.some((n) => id(n) === t.id))]),
  );
  const prev = baselineContrib(
    before.filter((r) => !w.dead.some((n) => id(n) === r.evidence.source_block_id)),
    blocks(...NAMES),
    kept,
    PROJECT,
  );
  const issued = w.now.map((r, n) => toRec(r, 50 + n));
  const r0 = issued[0];
  if (w.twin !== 'none' && r0 !== undefined)
    issued.push(
      copyOf(
        kit,
        r0,
        w.twin === 'hedged'
          ? { hedged: !r0.hedged }
          : w.twin === 'flag'
            ? { has_effective_statement: !r0.has_effective_statement }
            : w.twin === 'date'
              ? { date: '2026-05-20' }
              : { authority: 100 },
      ),
    );
  const cur = new Map<string, BlockState>();
  for (const n of NAMES) {
    const s = w.state[n];
    if (s === 'rejected' || s === 'gone') continue;
    cur.set(id(n), {
      status: s === 'failed' || s === 'refused' ? s : 'ok',
      text_sha256: s === 'changed' ? sha256Hex(`changed ${n}`) : sha(n),
    });
  }
  return {
    prev,
    issued,
    i: {
      ...input(prev, issued, NAMES),
      cur,
      // 与流水线相同:只含处理成功的块,摘要取当前文本
      curBlocks: new Map(
        [...blocks(...NAMES)].flatMap(([k, b]) => {
          const s = cur.get(k);
          return s?.status === 'ok' ? [[k, { ...b, text_sha256: s.text_sha256 }] as const] : [];
        }),
      ),
      rejectedFiles: new Set(NAMES.filter((n) => w.state[n] === 'rejected').map((n) => FILES[n])),
      disableNewEvidence: w.noNews,
    },
  };
}

describe('没有 stated 来源时与 kw-merge-1 的丢源函数逐字节相同(PC2)', () => {
  it('任意上一版、块状态与签发记录(含同 id 的多份)', async () => {
    let kept = 0;
    let none = 0;
    await holds(
      fc.property(worldArb, (w) => {
        const { issued, i } = worldOf(w);
        const now = computeLostSources(i);
        const was = baselineLost(i);
        expect(canonicalJson([...now])).toBe(canonicalJson([...was]));
        const all = blocks(...NAMES);
        expect(canonicalJson(buildContrib(issued, all, now, PROJECT).keys)).toBe(
          canonicalJson(baselineContrib(issued, all, was, PROJECT).keys),
        );
        if (was.size > 0) kept++;
        else none++;
      }),
      { numRuns: 1500, seed: 20261231 },
    );
    expect(kept).toBeGreaterThan(100);
    expect(none).toBeGreaterThan(100);
  });
});

describe('不合格的记录清不掉任何既有墓碑', () => {
  it('给任意签发结果加上任意不合格记录:原来保留的旧墓碑都还在', async () => {
    let hit = 0;
    const bad = fc.record({
      blocks: fc.constantFrom<StatedBlock[]>(
        ['other_value'],
        ['other_value', 'same_value'],
        ['other_value', 'future'],
      ),
      // 签发侧不会同时写出生效标志;这里照样造,证明资格先看阻断
      eff: fc.boolean(),
    });
    await holds(
      fc.property(worldArb, fc.array(recArb(bad), { minLength: 1, maxLength: 3 }), (w, extra) => {
        const { prev, issued, i } = worldOf(w);
        const old = new Set((prev.keys[FACT]?.tombstones ?? []).map((t) => t.id));
        const before = tombs(i).filter((t) => old.has(t));
        const after = tombs({
          ...i,
          issued: [...issued, ...extra.map((r, n) => toRec(r, 90 + n))],
        });
        expect(after).toEqual(expect.arrayContaining(before));
        if (before.length > 0) hit++;
      }),
      { numRuns: 1500, seed: 20261231 },
    );
    expect(hit).toBeGreaterThan(100);
  });
});
