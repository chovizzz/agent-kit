import { describe, expect, it } from 'vitest';
import { resolveEligibility } from '../../src/merge/eligibility.js';
import type { IssuedRecord, RecordView } from '../../src/ports/types.js';
import { copyOf, makeKit } from '../helpers/records.js';

/** KW5-CUR C3(CONTRACT §24 第 17 条):验签之后算一次的派生资格。 */

const kit = makeKit();
const permutations = <T>(xs: readonly T[]): T[][] =>
  xs.length <= 1
    ? [[...xs]]
    : xs.flatMap((x, i) =>
        permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
      );
const flags = (v: RecordView | undefined) =>
  v && {
    hedged: v.hedged,
    effective: v.effective,
    stated: v.stated,
    rejected: v.rejected,
    mismatch: v.mismatch,
    blocks: v.blocks,
  };
/** 各份的任意次序(含重复)都得到同一条派生资格。 */
function only(copies: readonly IssuedRecord[]): RecordView {
  const seen = permutations(copies).map((p) => resolveEligibility([...p, p[0] as IssuedRecord]));
  for (const e of seen) {
    expect(e.unique).toHaveLength(1);
    expect(e).toEqual(seen[0]);
  }
  return seen[0]?.unique[0] as RecordView;
}

describe('单份记录', () => {
  it('合格陈述原样;带 stated_blocks 的不合格,即使同时写着生效标志', () => {
    expect(flags(only([kit.rec({ value: '5', stated: true })]))).toEqual({
      hedged: false,
      effective: false,
      stated: true,
      rejected: false,
      mismatch: false,
      blocks: [],
    });
    const both = kit.rec({ value: '5', eff: true, blocks: ['other_value', 'future'] });
    expect(flags(only([both]))).toEqual({
      hedged: false,
      effective: false,
      stated: false,
      rejected: true,
      mismatch: false,
      blocks: ['other_value', 'future'],
    });
  });
  it('资格只看 stated_blocks:单独出现 stated_reject 不影响', () => {
    const r = kit.rec({ value: '5', stated: true });
    const odd = copyOf(kit, r, { stated_reject: 'draft' });
    expect(flags(only([odd]))).toMatchObject({ stated: true, rejected: false });
  });
});

describe('同 record_id 多份:取最弱(I16)', () => {
  const base = kit.rec({ value: '5', eff: true, stated: true, date: '2026-03-01' });
  it.each<[string, Parameters<typeof copyOf>[2]]>([
    ['hedged 不同', { hedged: true }],
    ['生效语句标志不同', { has_effective_statement: false }],
    ['日期不同', { date: '2026-04-01' }],
    ['一份没有日期', { date: null }],
    ['权威不同', { authority: 10 }],
  ])('%s -> 两个标志都为假,补上 other_value', (_n, over) => {
    const v = only([base, copyOf(kit, base, over)]);
    expect(flags(v)).toMatchObject({
      effective: false,
      stated: false,
      rejected: true,
      mismatch: true,
      blocks: ['other_value'],
    });
  });
  it('标志都相同,只有一份带阻断 -> 不一致(不只是取并集)', () => {
    const r = kit.rec({ value: '5', eff: true });
    const blocked = copyOf(kit, r, { stated_reject: 'future', stated_blocks: ['future'] });
    expect(flags(only([r, blocked]))).toMatchObject({
      effective: false,
      rejected: true,
      mismatch: true,
      blocks: ['other_value', 'future'],
    });
  });
  it('一份有日期、一份没有 -> 保留那个日期', () => {
    expect(only([base, copyOf(kit, base, { date: null })]).date).toBe('2026-03-01');
  });
  it('只有一份合格陈述、另一份没有这个标志 -> 不一致', () => {
    const plain = kit.rec({ value: '5', eff: false });
    const v = only([plain, copyOf(kit, plain, { stated_current: true })]);
    expect(flags(v)).toMatchObject({
      effective: false,
      stated: false,
      rejected: true,
      mismatch: true,
      blocks: ['other_value'],
    });
  });
  it('hedged 取或,日期取最晚,权威取最高', () => {
    const v = only([base, copyOf(kit, base, { hedged: true, date: '2026-04-01', authority: 90 })]);
    expect({ hedged: v.hedged, date: v.date, authority: v.authority }).toEqual({
      hedged: true,
      date: '2026-04-01',
      authority: 90,
    });
  });
  it('只有阻断集合不同:取并集,按固定次序,不算不一致', () => {
    const r = kit.rec({ value: '5', blocks: ['other_value', 'future'], reject: 'future' });
    const s = copyOf(kit, r, {
      stated_reject: 'stale_value',
      stated_blocks: ['other_value', 'same_value'],
    });
    expect(flags(only([r, s]))).toEqual({
      hedged: false,
      effective: false,
      stated: false,
      rejected: true,
      mismatch: false,
      blocks: ['other_value', 'same_value', 'future'],
    });
  });
  it('明示现行证据 + 同 id 的旧值、未来两份:不合格,三种效果都在', () => {
    const ok = kit.rec({ value: '5' });
    const stale = copyOf(kit, ok, {
      has_effective_statement: false,
      stated_reject: 'stale_value',
      stated_blocks: ['other_value', 'same_value'],
    });
    const later = copyOf(kit, ok, {
      has_effective_statement: false,
      stated_reject: 'future',
      stated_blocks: ['other_value', 'future'],
    });
    expect(flags(only([ok, stale, later]))).toMatchObject({
      effective: false,
      rejected: true,
      mismatch: true,
      blocks: ['other_value', 'same_value', 'future'],
    });
  });
});

describe('严格来源原样通过', () => {
  it('同 id 多份:丢源检查看到全部,合并只取规范 JSON 最小的一份,不算不一致', () => {
    const a = kit.rec({ value: '5' });
    const b = copyOf(kit, a, { hedged: true });
    for (const rs of [
      [a, b],
      [b, a],
    ]) {
      const e = resolveEligibility(rs);
      expect(e.issued.map((v) => v.rec)).toEqual(rs);
      expect(e.issued.map((v) => v.effective)).toEqual([true, true]);
      expect(e.unique).toHaveLength(1);
      expect(e.unique[0]).toMatchObject({ hedged: false, rejected: false, mismatch: false });
      expect(e.mismatched).toBe(0);
    }
  });
  it('返回值整份冻结(含数组与 blocks),签发记录本身不动', () => {
    const plain = kit.rec({ value: '5' });
    const marked = kit.rec({ value: '6', blocks: ['other_value'], reject: 'future', n: 1 });
    const e = resolveEligibility([plain, marked]);
    expect(e.unique).toHaveLength(2);
    expect([e, e.issued, e.unique].map((x) => Object.isFrozen(x))).toEqual([true, true, true]);
    for (const v of [...e.issued, ...e.unique]) {
      expect(Object.isFrozen(v)).toBe(true);
      expect(Object.isFrozen(v.blocks)).toBe(true);
      expect(v.rec === plain || v.rec === marked).toBe(true);
    }
    expect([plain, marked].some((r) => Object.isFrozen(r))).toBe(false);
  });
  it('不改写输入', () => {
    const a = kit.rec({ value: '5', stated: true });
    const b = copyOf(kit, a, { hedged: true });
    const before = JSON.stringify([a, b]);
    expect(resolveEligibility([a, b]).mismatched).toBe(1);
    expect(JSON.stringify([a, b])).toBe(before);
    expect([a, b].every((r) => kit.auth.verify(r))).toBe(true);
  });
});
