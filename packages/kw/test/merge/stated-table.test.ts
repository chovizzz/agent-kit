import { describe, expect, it } from 'vitest';
import { createMerger, MERGER_RULES_VERSION } from '../../src/merge/merger.js';
import type { IssuedRecord, MergeInput, StatedBlock } from '../../src/ports/types.js';
import { codeOf } from '../helpers/cfg-env.js';
import {
  copyOf,
  hintFor,
  holdFor,
  makeKit,
  PROJECT,
  rowOf,
  SNAPSHOT_DATE,
} from '../helpers/records.js';

/**
 * KW5-CUR C3(CONTRACT §24 第 18 条):`kw-merge-2` 新增的判定。
 * 每个「不现行」的用例都带一个只差被测条件的正向对照,免得因为别的原因碰巧不现行。
 */

const kit = makeKit();
const CURRENT = { status: 'current', reason: 'current' };
const STATED = { status: 'current', reason: 'current_stated' };
const no = (reason: string) => ({ status: 'unconfirmed', reason });
const SHADOWED = no('shadowed_by_unverified');
const CONFLICT = { status: 'conflict', reason: 'same_authority_disagreement' };
const SAME: readonly StatedBlock[] = ['other_value', 'same_value'];
const LATER: readonly StatedBlock[] = ['other_value', 'future'];
const row = (rs: IssuedRecord[], value: string, extra?: Partial<MergeInput>) =>
  rowOf(kit.fact(rs, extra), value);

describe('合格陈述现行(R6、R9)', () => {
  it('版本与原因', () => {
    expect(MERGER_RULES_VERSION).toBe('kw-merge-2');
    const s = kit.rec({ value: '5', stated: true });
    expect(row([s], '5')).toEqual(STATED);
    expect(kit.fact([s]).outcome).toBe('current');
  });
  it('没有标志 -> no_effective_statement;明示与陈述都有 -> current(I17)', () => {
    expect(row([kit.rec({ value: '5', eff: false })], '5')).toEqual(no('no_effective_statement'));
    expect(row([kit.rec({ value: '5', eff: true, stated: true })], '5')).toEqual(CURRENT);
  });
  it('日期等于快照日算已到;晚于快照日 -> future_effective', () => {
    expect(row([kit.rec({ value: '5', stated: true, date: SNAPSHOT_DATE })], '5')).toEqual(STATED);
    expect(row([kit.rec({ value: '5', stated: true, date: '2026-07-01' })], '5')).toEqual(
      no('future_effective'),
    );
  });
  it('丢源后不现行', () => {
    const s = kit.rec({ value: '5', stated: true });
    expect(row([s], '5')).toEqual(STATED);
    expect(row([s], '5', { lost: kit.lostFor([s]) })).toEqual(no('lost_source'));
  });
});

describe('陈述不参与排名(I12)', () => {
  const low = kit.rec({ value: '5', stated: true, authority: 50 });
  it('同值组里有更高权威的未确认提及:不能借它的权威', () => {
    expect(row([low], '5')).toEqual(STATED);
    const f = kit.fact([low, kit.rec({ value: '5', eff: false, authority: 90, n: 1 })]);
    expect(rowOf(f, '5')).toEqual(no('no_effective_statement'));
    expect(f.rows[0]?.max_authority).toBe(90);
  });
  it('他值不因此上位:高权威的未确认提及仍压住低权威的陈述', () => {
    const rs = [low, kit.rec({ value: '8', eff: false, authority: 90, n: 1 })];
    expect(row(rs, '5')).toEqual(no('outranked'));
    expect(row(rs, '8')).toEqual(no('no_effective_statement'));
  });
  it('同权威不同值:仍是冲突,不因一方合格而胜出', () => {
    const rs = [low, kit.rec({ value: '8', eff: false, authority: 50, n: 1 })];
    expect([row(rs, '5'), row(rs, '8')]).toEqual([CONFLICT, CONFLICT]);
  });
});

describe('仅凭陈述没有取代效力(I13)', () => {
  const old = kit.rec({ value: '5', stated: true });
  it('只有陈述的记录带取代边 -> 冲突;同一条另有明示生效语句 -> 照旧取代', () => {
    const only = kit.rec({ value: '7', stated: true, supersedes: '5', n: 1 });
    const out = kit.merge([old, only]);
    expect(out.facts[0]?.rows.map((r) => r.status)).toEqual(['conflict', 'conflict']);
    expect(out.edge_rejections).toEqual({ edge_not_effective: 1 });
    const both = kit.rec({ value: '7', stated: true, eff: true, supersedes: '5', n: 1 });
    expect(row([old, both], '7')).toEqual(CURRENT);
    expect(row([old, both], '5')).toEqual({ status: 'superseded', reason: 'superseded' });
  });
});

describe('护栏不合格时两条入口都关(I21)', () => {
  it('记录同时写着明示生效与 stated_blocks:不现行、不产生取代边', () => {
    const old = kit.rec({ value: '5' });
    const next = (blocks?: readonly StatedBlock[]) =>
      kit.rec({
        value: '7',
        eff: true,
        supersedes: '5',
        n: 1,
        ...(blocks !== undefined ? { blocks } : {}),
      });
    expect(row([old, next()], '7')).toEqual(CURRENT);
    const out = kit.merge([old, next(['other_value'])]);
    expect(out.edge_rejections).toEqual({ edge_not_effective: 1 });
    expect(out.facts[0]?.rows.map((r) => r.status)).toEqual(['conflict', 'conflict']);
    expect(row([next(['other_value'])], '7')).toEqual(no('no_effective_statement'));
  });
  it('记录同时写着 stated_current 与 stated_blocks:不按陈述现行', () => {
    const at = (blocks?: readonly StatedBlock[]) =>
      row(
        [kit.rec({ value: '7', stated: true, ...(blocks !== undefined ? { blocks } : {}) })],
        '7',
      );
    expect(at()).toEqual(STATED);
    expect(at(['other_value'])).toEqual(no('no_effective_statement'));
  });
});

describe('提示与不合格记录的阻断(I15)', () => {
  const g = kit.rec({ value: '5', stated: true, authority: 50 });
  const e = kit.rec({ value: '5', authority: 50 });
  it.each([
    ['陈述', g, STATED],
    ['明示', e, CURRENT],
  ] as const)('%s现行的值:他值的提示权威不低于它 -> 降级;低于它 -> 不变', (_n, r, ok) => {
    expect(row([r], '5')).toEqual(ok);
    expect(row([r], '5', { holds: [holdFor(r, { authority: 50 })] })).toEqual(SHADOWED);
    expect(row([r], '5', { holds: [holdFor(r, { authority: 49 })] })).toEqual(ok);
  });
  it.each([
    ['陈述', g, STATED],
    ['明示', e, CURRENT],
  ] as const)('%s现行的值:同值提示带 same_value -> 降级;只带 other_value -> 不变', (_n, r, ok) => {
    const at = (blocks: readonly StatedBlock[]) =>
      row([r], '5', { holds: [holdFor(r, { value_norm: '5', blocks })] });
    expect(at(SAME)).toEqual(SHADOWED);
    expect(at(['other_value'])).toEqual(ok);
  });
  it('提示不是证据:不新增行、不出现在证据里;别的事实的提示不起作用', () => {
    const f = kit.fact([g], { holds: [holdFor(g)] });
    expect(f.rows.map((r) => r.value)).toEqual(['5']);
    expect(f.rows[0]?.evidence.map((x) => x.record_id)).toEqual([g.record_id]);
    const elsewhere = holdFor(kit.rec({ value: '5', key: 'beta' }));
    expect(row([g], '5', { holds: [elsewhere] })).toEqual(STATED);
  });
  it('不合格的记录:F 桶低权威的不压,H 桶同权威的他值照样压', () => {
    const low = kit.rec({ value: '8', blocks: ['other_value'], authority: 49, n: 1 });
    expect(row([g, low], '5')).toEqual(STATED);
    const draft = kit.rec({ value: '8', blocks: ['other_value'], hedged: true, n: 1 });
    expect(row([g, draft], '5')).toEqual(SHADOWED);
    // 对照:没有阻断信息的草案(严格来源)不影响现行
    expect(row([g, kit.rec({ value: '8', eff: false, hedged: true, n: 1 })], '5')).toEqual(STATED);
  });
});

describe('被有效取代的值不再阻断', () => {
  const next = kit.rec({ value: '7', supersedes: '5', authority: 50 });
  const old = kit.rec({ value: '5', blocks: SAME, reject: 'stale_value', authority: 50, n: 1 });
  it('不合格的旧值被明示取代 -> 新值现行;没有取代边 -> 冲突', () => {
    expect(row([next, old], '7')).toEqual(CURRENT);
    expect(row([kit.rec({ value: '7', authority: 50 }), old], '7')).toEqual(CONFLICT);
  });
  it('旧值权威更高:边不成立,新值不现行', () => {
    const high = kit.rec({ value: '5', blocks: SAME, authority: 90, n: 1 });
    expect(row([next, high], '7')).toEqual(no('outranked'));
  });
  it('旧值的提示:组里另有合格记录才随之免除;只有不合格记录凑成的组不免除', () => {
    const holds = [holdFor(next, { value_norm: '5', authority: 50 })];
    const clean = kit.rec({ value: '5', authority: 50, n: 2 });
    expect(row([next, clean], '7', { holds })).toEqual(CURRENT);
    expect(row([next], '7', { holds })).toEqual(SHADOWED);
    expect(row([next, old], '7', { holds })).toEqual(SHADOWED);
  });
  it('提示或草案的权威高于取代边:不免除', () => {
    const clean = kit.rec({ value: '5', authority: 50, n: 2 });
    const hold = (authority: number) => [holdFor(next, { value_norm: '5', authority })];
    expect(row([next, clean], '7', { holds: hold(51) })).toEqual(SHADOWED);
    const draft = (authority: number) =>
      kit.rec({ value: '5', blocks: ['other_value'], hedged: true, authority, n: 3 });
    expect(row([next, clean, draft(50)], '7')).toEqual(CURRENT);
    expect(row([next, clean, draft(51)], '7')).toEqual(SHADOWED);
    // 组里有明示记录时,不合格的 F 桶记录不进组权威:边照样成立,但不能因此免除它的异议
    const vague = (authority: number) =>
      kit.rec({ value: '5', blocks: ['other_value'], authority, n: 5 });
    expect(row([next, clean, vague(50)], '7')).toEqual(CURRENT);
    expect(row([next, clean, vague(90)], '5')?.status).toBe('superseded');
    expect(row([next, clean, vague(90)], '7')).toEqual(SHADOWED);
    // 同一条边由两条记录发出:取较高的权威
    // (组内按 id 排序,所以换多条不同 id,两种先后都覆盖到)
    const before = new Set<boolean>();
    for (let n = 4; n < 12; n++) {
      const strong = kit.rec({ value: '7', supersedes: '5', authority: 90, n });
      const weak = kit.rec({ value: '7', supersedes: '5', authority: 50, n });
      before.add(strong.record_id < weak.record_id);
      expect(row([strong, weak, clean], '7', { holds: hold(90) })).toEqual(CURRENT);
    }
    expect(before.size).toBe(2);
  });
  it('两个值都取代同一个旧值:按较高的那条边算,与值的先后无关', () => {
    const clean = kit.rec({ value: '5', authority: 50, n: 2 });
    for (const [top, low] of [
      ['7', '9'],
      ['9', '7'],
    ] as const) {
      const strong = kit.rec({ value: top, supersedes: '5', authority: 90 });
      const weak = kit.rec({ value: low, supersedes: '5', authority: 50 });
      const at = (authority: number) =>
        row([strong, weak, clean], top, {
          holds: [holdFor(strong, { value_norm: '5', authority })],
        });
      expect(at(90)).toEqual(CURRENT);
      expect(at(91)).toEqual(SHADOWED);
    }
  });
});

describe('同组的未来记录(I25)', () => {
  const g = kit.rec({ value: '5', stated: true, authority: 50 });
  it('记录或提示带 future -> future_effective;只对没有明示生效语句的组', () => {
    const later = kit.rec({ value: '5', blocks: LATER, reject: 'future', n: 1 });
    expect(row([g], '5')).toEqual(STATED);
    expect(row([g, later], '5')).toEqual(no('future_effective'));
    const holds = [holdFor(g, { value_norm: '5', blocks: LATER })];
    expect(row([g], '5', { holds })).toEqual(no('future_effective'));
    expect(row([kit.rec({ value: '5' }), later], '5')).toEqual(CURRENT);
  });
  it('权威低于本组的不算', () => {
    const later = kit.rec({ value: '5', blocks: LATER, authority: 49, n: 1 });
    expect(row([g, later], '5')).toEqual(STATED);
  });
});

describe('不合格的记录不作现行证据(I24)', () => {
  it('「此前为 5」与「为 5」同组 -> 不现行,后者有明示生效语句也一样', () => {
    const stale = kit.rec({ value: '5', blocks: SAME, reject: 'stale_value', n: 1 });
    for (const [r, ok] of [
      [kit.rec({ value: '5', stated: true }), STATED],
      [kit.rec({ value: '5' }), CURRENT],
    ] as const) {
      expect(row([r], '5')).toEqual(ok);
      expect(row([r, stale], '5')).toEqual(SHADOWED);
    }
  });
  it('同值草案、不合格的同值记录:现行不变,证据与展示值都没有它们', () => {
    // 展示值按 (权威, id) 选;给不合格的一条更高权威会改组权威,所以用同权威、写法不同的多条
    const shown: string[] = [];
    for (let n = 0; n < 8; n++) {
      const good = kit.rec({ value: 'five', stated: true, n });
      const draft = kit.rec({
        value: 'FIVE',
        blocks: ['other_value'],
        reject: 'draft',
        hedged: true,
        n,
      });
      const vague = kit.rec({ value: 'Five', blocks: ['other_value'], n });
      const f = kit.fact([good, draft, vague]);
      expect(rowOf(f, 'five')).toEqual(STATED);
      expect(f.rows).toHaveLength(1);
      expect(f.rows[0]?.evidence.map((x) => x.record_id)).toEqual([good.record_id]);
      // 组内的记录仍全部列出
      expect(f.rows[0]?.record_ids).toEqual([good.record_id, vague.record_id].sort());
      shown.push(f.rows[0]?.value ?? '');
    }
    expect([...new Set(shown)]).toEqual(['five']);
  });
  it('明示现行的行:合格的普通提及仍列为证据,不合格的与它的草案不列', () => {
    const good = kit.rec({ value: 'five' });
    const plain = kit.rec({ value: 'five', eff: false, n: 1 });
    const vague = kit.rec({ value: 'Five', blocks: ['other_value'], n: 2 });
    const draft = kit.rec({
      value: 'FIVE',
      blocks: ['other_value'],
      hedged: true,
      authority: 90,
      n: 3,
    });
    const f = kit.fact([good, plain, vague, draft]);
    expect(rowOf(f, 'five')).toEqual(CURRENT);
    expect(f.rows[0]?.evidence.map((x) => x.record_id)).toEqual(
      [good.record_id, plain.record_id].sort(),
    );
    expect(f.rows[0]?.max_evidence_authority).toBe(50);
  });
  it('没有现行的行照旧列出全部记录', () => {
    const vague = kit.rec({ value: 'Five', blocks: ['other_value'] });
    const f = kit.fact([vague]);
    expect(rowOf(f, 'five')).toEqual(no('no_effective_statement'));
    expect(f.rows[0]?.evidence.map((x) => x.record_id)).toEqual([vague.record_id]);
    expect(f.rows[0]?.value).toBe('Five');
  });
  it('没有现行的行里只要有合格记录,就不显示不合格的写法', () => {
    const plain = kit.rec({ value: 'five', eff: false });
    const vague = kit.rec({ value: 'Five', blocks: ['other_value'], authority: 90, n: 1 });
    const f = kit.fact([plain, vague]);
    expect(rowOf(f, 'five')).toEqual(no('no_effective_statement'));
    expect(f.rows[0]?.value).toBe('five');
  });
});

describe('RejectedHint 与陈述比新旧', () => {
  it('只用承载组权威的合格陈述的日期:不合格记录更晚的日期不能让提示过时', () => {
    const g = kit.rec({ value: '5', stated: true, date: '2026-03-01' });
    const vague = kit.rec({ value: '5', blocks: ['other_value'], date: '2026-05-01', n: 1 });
    const at = (date: string, rs: IssuedRecord[]) =>
      row(rs, '5', { hints: [hintFor(g, { effective_date: date })] });
    expect(at('2026-02-01', [g, vague])).toEqual(STATED);
    expect(at('2026-04-01', [g])).toEqual(SHADOWED);
    expect(at('2026-04-01', [g, vague])).toEqual(SHADOWED);
  });
});

describe('同 id 的各份不一致(I16)', () => {
  it('明示现行证据 + 同 id 的旧值、未来两份:任意次序都不现行', () => {
    const ok = kit.rec({ value: '5' });
    const other = (blocks: readonly StatedBlock[]) =>
      copyOf(kit, ok, {
        has_effective_statement: false,
        stated_reject: 'window',
        stated_blocks: blocks,
      });
    const [s, l] = [other(SAME), other(LATER)];
    expect(row([ok], '5')).toEqual(CURRENT);
    const outs = [
      [ok, s, l],
      [ok, l, s],
      [s, ok, l],
      [l, s, ok],
    ].map((rs) => kit.merge(rs));
    for (const o of outs) {
      expect(o.facts[0]?.rows.map((r) => r.status)).toEqual(['unconfirmed']);
      expect(o).toEqual(outs[0]);
    }
  });
  it('整个事实都不现行:降级一份明示记录不会让别的值上位', () => {
    const top = kit.rec({ value: '5', authority: 90, stated: true, eff: true });
    const low = kit.rec({ value: '8', stated: true, authority: 50, n: 1 });
    const split = copyOf(kit, top, { hedged: true });
    expect(row([top, low], '5')).toEqual(CURRENT);
    // 两份合成后进 H 桶,5 不再有组;8 成了唯一的组,仍不得现行
    expect(row([top, split, low], '8')).toEqual(SHADOWED);
    expect(row([low], '8')).toEqual(STATED);
  });
});

describe('派生资格只能用在它依据的那批记录上', () => {
  const merger = createMerger(kit.auth);
  const a = kit.rec({ value: '5', stated: true });
  const b = kit.rec({ value: '8', stated: true, n: 1 });
  const input = (records: IssuedRecord[]): MergeInput => ({
    records,
    lost: new Map(),
    hints: [],
    holds: [],
    snapshot_date: SNAPSHOT_DATE,
    rules_version: MERGER_RULES_VERSION,
    project: PROJECT,
  });
  const attempt = (f: () => unknown) => codeOf(Promise.resolve().then(f));
  it('自己算的、同一批 -> 与不给时结果相同;另一批、少一条、别处造的 -> E_INTERNAL', async () => {
    const el = merger.resolve([a, b]);
    expect(merger.merge({ ...input([a, b]), eligibility: el })).toEqual(
      merger.merge(input([a, b])),
    );
    const bad = { code: 'E_INTERNAL', detail: { reason: 'eligibility' } };
    for (const i of [
      { ...input([a]), eligibility: el },
      { ...input([b, a]), eligibility: el },
      { ...input([a, b]), eligibility: { ...el } },
      { ...input([a, b]), eligibility: createMerger(kit.auth).resolve([a, b]) },
    ])
      expect(await attempt(() => merger.merge(i))).toEqual(bad);
  });
  it('记录在算完之后被改 -> 仍按未签拒收', async () => {
    const c = { ...a };
    const el = merger.resolve([c]);
    c.authority = 99;
    expect((await attempt(() => merger.merge({ ...input([c]), eligibility: el }))).code).toBe(
      'E_RECORD_UNSIGNED',
    );
    expect(() => merger.resolve([c])).toThrow(
      expect.objectContaining({ code: 'E_RECORD_UNSIGNED' }),
    );
  });
});
