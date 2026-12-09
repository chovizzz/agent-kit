import { describe, expect, it } from 'vitest';
import { factIdFor } from '../../src/merge/merger.js';
import { codeOf } from '../helpers/pipe.js';
import { hintFor, makeKit, rowOf } from '../helpers/records.js';

const k = makeKit();
const { rec } = k;

describe('判定表 R1–R9 / H1:每行一个手写单例 + 一个负例(§9.3)', () => {
  it('R9 current:单条已生效记录;负例:同一记录无生效陈述 -> R6 而非 current', () => {
    const f = k.fact([rec({ value: 'done' })]);
    expect(f.outcome).toBe('current');
    expect(rowOf(f, 'done')).toEqual({ status: 'current', reason: 'current' });
    expect(rowOf(k.fact([rec({ value: 'done', eff: false })]), 'done')).toEqual({
      status: 'unconfirmed',
      reason: 'no_effective_statement',
    });
  });

  it('R1 superseded:新值(权威 ≥ 且已生效)取代旧值,superseded_by 指向取代者行;旧值保留一行', () => {
    const f = k.fact([rec({ value: 'v1' }), rec({ value: 'v2', supersedes: 'v1', n: 1 })]);
    expect(rowOf(f, 'v1')).toEqual({ status: 'superseded', reason: 'superseded' });
    expect(rowOf(f, 'v2')).toEqual({ status: 'current', reason: 'current' });
    const old = f.rows.find((r) => r.value_norm === 'v1');
    const cur = f.rows.find((r) => r.value_norm === 'v2');
    expect(old?.superseded_by).toEqual([cur?.row_id]);
    expect(f.outcome).toBe('current');
  });
  it('R1 负例:取代者权威低于被取代者 -> 边无效(edge_authority_lower),旧值不是 superseded', () => {
    const r = k.merge([
      rec({ value: 'v1', authority: 90 }),
      rec({ value: 'v2', authority: 50, supersedes: 'v1', n: 1 }),
    ]);
    const f = r.facts[0];
    expect(rowOf(f!, 'v1')).toEqual({ status: 'current', reason: 'current' });
    expect(rowOf(f!, 'v2')).toEqual({ status: 'unconfirmed', reason: 'outranked' });
    expect(r.edge_rejections).toEqual({ edge_authority_lower: 1 });
  });

  it('R2 outranked:低权威已生效值被高权威压过,保留一行并置 dissent;负例:同权威 -> 冲突而非 outranked', () => {
    const f = k.fact([rec({ value: 'hi', authority: 90 }), rec({ value: 'lo', authority: 50 })]);
    expect(rowOf(f, 'lo')).toEqual({ status: 'unconfirmed', reason: 'outranked' });
    expect(rowOf(f, 'hi')?.status).toBe('current');
    expect(f.flags.dissent).toBe(true);
    const same = k.fact([rec({ value: 'hi', authority: 50 }), rec({ value: 'lo', authority: 50 })]);
    expect(rowOf(same, 'lo')?.reason).toBe('same_authority_disagreement');
    expect(same.flags.dissent).toBe(false);
  });

  it('R3 supersede_cycle:同权威 A↔B 互相取代 -> 两行 conflict;负例:单向取代不成环', () => {
    const f = k.fact([
      rec({ value: 'a', supersedes: 'b' }),
      rec({ value: 'b', supersedes: 'a', n: 1 }),
    ]);
    expect(rowOf(f, 'a')).toEqual({ status: 'conflict', reason: 'supersede_cycle' });
    expect(rowOf(f, 'b')).toEqual({ status: 'conflict', reason: 'supersede_cycle' });
    expect(f.outcome).toBe('conflict');
    const one = k.fact([rec({ value: 'a', supersedes: 'b' }), rec({ value: 'b', n: 1 })]);
    expect(rowOf(one, 'b')?.status).toBe('superseded');
  });
  it('PM13 环 + 更高权威已生效的 C:C current,A/B unconfirmed(outranked) 且 dissent;环发出的边不使第三组被取代', () => {
    const f = k.fact([
      rec({ value: 'a', supersedes: 'b' }),
      rec({ value: 'b', supersedes: 'a', n: 1 }),
      rec({ value: 'c', authority: 90, n: 2 }),
    ]);
    expect(rowOf(f, 'c')).toEqual({ status: 'current', reason: 'current' });
    expect(rowOf(f, 'a')).toEqual({ status: 'unconfirmed', reason: 'outranked' });
    expect(rowOf(f, 'b')).toEqual({ status: 'unconfirmed', reason: 'outranked' });
    expect(f.flags.dissent).toBe(true);
    // 环发出的边不取代第三组 d(a 指向 d 的边在环内无效)
    const g = k.fact([
      rec({ value: 'a', supersedes: 'b' }),
      rec({ value: 'a', supersedes: 'd', n: 3 }),
      rec({ value: 'b', supersedes: 'a', n: 1 }),
      rec({ value: 'd', n: 2 }),
    ]);
    expect(rowOf(g, 'd')?.status).not.toBe('superseded');
  });
  it('环被外部取代(有意规则):等权环 A↔B 又被 C 有效取代 -> A、B superseded,C current', () => {
    const f = k.fact([
      rec({ value: 'a', supersedes: 'b' }),
      rec({ value: 'b', supersedes: 'a', n: 1 }),
      rec({ value: 'c', supersedes: 'a', n: 2 }),
      rec({ value: 'c', supersedes: 'b', n: 3 }),
    ]);
    expect(rowOf(f, 'a')?.status).toBe('superseded');
    expect(rowOf(f, 'b')?.status).toBe('superseded');
    expect(rowOf(f, 'c')?.status).toBe('current');
  });

  it('R4 same_authority_disagreement:同权威不同值 -> 两行 conflict;仅日期先后不构成取代(负例:日期不同仍冲突)', () => {
    const f = k.fact([
      rec({ value: 'x', date: '2026-01-01' }),
      rec({ value: 'y', date: '2026-05-01' }),
    ]);
    expect(rowOf(f, 'x')).toEqual({ status: 'conflict', reason: 'same_authority_disagreement' });
    expect(rowOf(f, 'y')).toEqual({ status: 'conflict', reason: 'same_authority_disagreement' });
    expect(f.outcome).toBe('conflict');
    // 负例:同值不同来源不是冲突
    const agree = k.fact([rec({ value: 'x' }), rec({ value: 'x', n: 1 })]);
    expect(rowOf(agree, 'x')?.status).toBe('current');
    expect(agree.rows).toHaveLength(1);
  });

  it('R5 future_effective:生效日期晚于快照日期 -> unconfirmed;负例:日期 == 快照日期 -> current', () => {
    expect(rowOf(k.fact([rec({ value: 'x', date: '2026-06-02' })]), 'x')).toEqual({
      status: 'unconfirmed',
      reason: 'future_effective',
    });
    expect(rowOf(k.fact([rec({ value: 'x', date: '2026-06-01' })]), 'x')?.status).toBe('current');
  });
  it('R6 no_effective_statement:无生效陈述;负例:有生效陈述且无日期 -> current', () => {
    expect(rowOf(k.fact([rec({ value: 'x', eff: false })]), 'x')?.reason).toBe(
      'no_effective_statement',
    );
    expect(rowOf(k.fact([rec({ value: 'x', eff: true })]), 'x')?.reason).toBe('current');
  });

  it('R7 lost_source:该事实有丢源 -> unconfirmed(键不得出 current);负例:丢源挂在别的事实上不影响本事实', () => {
    const rs = [rec({ value: 'x' }), rec({ value: 'z', key: 'other' })];
    const lost = k.lostFor(rs, 'alpha');
    const r = k.merge(rs, { lost });
    const fa = r.facts.find((f) => f.entity_key === 'k:alpha');
    const fo = r.facts.find((f) => f.entity_key === 'k:other');
    expect(rowOf(fa!, 'x')).toEqual({ status: 'unconfirmed', reason: 'lost_source' });
    expect(fa?.flags.lost).toHaveLength(1);
    expect(rowOf(fo!, 'z')?.status).toBe('current');
  });
  it('R7 不改变 R1–R4 的行:丢源只降级 current,不影响 superseded / conflict', () => {
    const rs = [rec({ value: 'v1' }), rec({ value: 'v2', supersedes: 'v1', n: 1 })];
    const f = k.fact(rs, { lost: k.lostFor(rs) });
    expect(rowOf(f, 'v1')?.status).toBe('superseded');
    expect(rowOf(f, 'v2')).toEqual({ status: 'unconfirmed', reason: 'lost_source' });
    const cs = [rec({ value: 'x' }), rec({ value: 'y' })];
    expect(rowOf(k.fact(cs, { lost: k.lostFor(cs) }), 'x')?.status).toBe('conflict');
  });

  it('R8 shadowed_by_unverified(T5.1):更高权威的候选被校验拒收 -> 不是 current;负例:同值提示 / 更低权威 / 更旧日期的提示不影响', () => {
    const base = [rec({ value: 'old', authority: 50, date: '2026-01-01' })];
    const h = (o: Parameters<typeof hintFor>[1]) => k.fact(base, { hints: [hintFor(base[0]!, o)] });
    expect(rowOf(h({ authority: 90 }), 'old')).toEqual({
      status: 'unconfirmed',
      reason: 'shadowed_by_unverified',
    });
    expect(h({ authority: 90 }).flags.shadowed).toBe(true);
    expect(rowOf(h({ authority: 50 }), 'old')?.reason).toBe('shadowed_by_unverified'); // 同权威且不更旧
    expect(rowOf(h({ authority: 90, value_norm: 'old' }), 'old')?.status).toBe('current'); // 同值
    expect(rowOf(h({ authority: 10 }), 'old')?.status).toBe('current'); // 更低权威
    expect(rowOf(h({ authority: 90, effective_date: '2025-01-01' }), 'old')?.status).toBe(
      'current',
    ); // 更旧
    expect(rowOf(h({ authority: 90, effective_date: '2026-01-01' }), 'old')?.reason).toBe(
      'shadowed_by_unverified',
    ); // 同日期不算更旧
    // 其他事实的提示不影响
    const other = k.fact(base, { hints: [{ ...hintFor(base[0]!), fact_id: 'f-other' }] });
    expect(rowOf(other, 'old')?.status).toBe('current');
  });

  it('H1 hedged:草案独有值 -> unconfirmed(hedged),且不使现行值被取代;负例:草案值与 F 组同值 -> 只作 supporting 证据,状态不变', () => {
    const cur = rec({ value: 'live' });
    const draft = rec({ value: 'next', hedged: true, supersedes: 'live', n: 1 });
    const f = k.fact([cur, draft]);
    expect(rowOf(f, 'next')).toEqual({ status: 'unconfirmed', reason: 'hedged' });
    expect(rowOf(f, 'live')?.status).toBe('current');
    const same = k.fact([cur, rec({ value: 'live', hedged: true, n: 2 })]);
    expect(same.rows).toHaveLength(1);
    expect(same.rows[0]?.status).toBe('current');
    expect(same.rows[0]?.evidence).toHaveLength(2); // supporting 证据已附加
    expect(same.rows[0]?.record_ids).toHaveLength(1); // 但不计入组记录
    // 只有草案 -> 事实整体 unconfirmed
    expect(k.fact([draft]).outcome).toBe('unconfirmed');
  });
});

describe('预处理(§9.2)与取代边条件(E1–E4)', () => {
  it('P0 按 record_id 去重;P1 value_norm = NFKC + 去首尾空白 + 折叠空白 + casefold,同组', () => {
    const a = rec({ value: 'Done  Now' });
    const f = k.fact([a, a, rec({ value: ' ｄone now ', n: 1 })]);
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]?.value_norm).toBe('done now');
    expect(f.rows[0]?.record_ids).toHaveLength(2);
    const earliest = [a, rec({ value: ' ｄone now ', n: 1 })].sort((x, y) =>
      x.record_id < y.record_id ? -1 : 1,
    )[0];
    expect(f.rows[0]?.value).toBe(earliest?.claim.value); // 最高权威、最早 record_id 的原文
  });
  it('fact_id 由 (项目, 类型, 规范化键, 属性, 作用域) 定:不同属性 / 作用域各自成事实', () => {
    const rs = [
      rec({ value: 'x' }),
      rec({ value: 'x', attribute: 'owner' }),
      rec({ value: 'x', scope: 'prod' }),
    ];
    const r = k.merge(rs);
    expect(r.facts).toHaveLength(3);
    expect(new Set(r.facts.map((f) => f.fact_id)).size).toBe(3);
    expect(r.facts.map((f) => f.fact_id)).toContain(factIdFor('demo', rs[0]!));
    expect(r.facts.every((f) => /^f-[0-9a-f]{24}$/.test(f.fact_id))).toBe(true);
  });
  it('E1 取代者未生效 -> edge_not_effective;E2 目标不存在 / 自指 -> edge_unresolved;E4 日期倒置 -> edge_date_inverted', () => {
    const e1 = k.merge([
      rec({ value: 'v1' }),
      rec({ value: 'v2', eff: false, supersedes: 'v1', n: 1 }),
    ]);
    expect(e1.edge_rejections).toEqual({ edge_not_effective: 1 });
    // 边无效后两值同权威 -> R4(R4 先于 R5/R6:未生效提及与已生效值同权威也是冲突,冻结的保守取舍)
    expect(rowOf(e1.facts[0]!, 'v1')?.reason).toBe('same_authority_disagreement');
    const e2 = k.merge([
      rec({ value: 'v1', supersedes: 'ghost' }),
      rec({ value: 'v3', supersedes: 'v3', n: 1 }),
    ]);
    expect(e2.edge_rejections).toEqual({ edge_unresolved: 2 });
    const e4 = k.merge([
      rec({ value: 'v1', date: '2026-05-01' }),
      rec({ value: 'v2', date: '2026-04-01', supersedes: 'v1', n: 1 }),
    ]);
    expect(e4.edge_rejections).toEqual({ edge_date_inverted: 1 });
    expect(rowOf(e4.facts[0]!, 'v1')?.status).toBe('conflict'); // 无有效取代 + 同权威 -> R4
    // 正向控制:日期不倒置则边有效
    const ok = k.merge([
      rec({ value: 'v1', date: '2026-04-01' }),
      rec({ value: 'v2', date: '2026-05-01', supersedes: 'v1', n: 1 }),
    ]);
    expect(ok.edge_rejections).toEqual({});
    expect(rowOf(ok.facts[0]!, 'v1')?.status).toBe('superseded');
  });
  it('H 桶记录永不产生取代边(计 edge_not_effective)', () => {
    const r = k.merge([
      rec({ value: 'v1' }),
      rec({ value: 'v2', hedged: true, supersedes: 'v1', n: 1 }),
    ]);
    expect(r.edge_rejections).toEqual({ edge_not_effective: 1 });
    expect(rowOf(r.facts[0]!, 'v1')?.status).toBe('current');
  });
  it('PM14 组权威由已生效记录承载:权威 90 未生效 + 权威 10 已生效 -> A(g)=10,不得越过权威 50 的已生效他值', () => {
    const rs = [
      rec({ value: 'g', authority: 90, eff: false }),
      rec({ value: 'g', authority: 10, n: 1 }),
      rec({ value: 'h', authority: 50, n: 2 }),
    ];
    const f = k.fact(rs);
    expect(f.rows.find((r) => r.value_norm === 'g')?.max_authority).toBe(10);
    expect(f.rows.find((r) => r.value_norm === 'g')?.max_evidence_authority).toBe(90);
    expect(rowOf(f, 'h')).toEqual({ status: 'current', reason: 'current' });
    expect(rowOf(f, 'g')).toEqual({ status: 'unconfirmed', reason: 'outranked' });
  });
  it('高权威「未生效提及」压住低权威现行值(保守取舍,冻结):A(g) 在 ¬explicit 时取全部记录最大值', () => {
    const f = k.fact([
      rec({ value: 'hi', authority: 90, eff: false }),
      rec({ value: 'lo', authority: 50, n: 1 }),
    ]);
    expect(rowOf(f, 'hi')?.reason).toBe('no_effective_statement');
    expect(rowOf(f, 'lo')).toEqual({ status: 'unconfirmed', reason: 'outranked' });
  });
  it('未来生效的高权威记录不抬高组权威(explicit 时只算已生效)', () => {
    const f = k.fact([
      rec({ value: 'g', authority: 90, date: '2026-12-01' }),
      rec({ value: 'g', authority: 10, n: 1 }),
      rec({ value: 'h', authority: 50, n: 2 }),
    ]);
    expect(rowOf(f, 'h')?.status).toBe('current');
    expect(rowOf(f, 'g')?.reason).toBe('outranked');
  });
  it('行排序规范:状态序(current, conflict, unconfirmed, superseded)→ 权威降序 → value_norm 升序;outcome 为键级汇总', () => {
    const f = k.fact([
      rec({ value: 'old' }),
      rec({ value: 'new', supersedes: 'old', n: 1 }),
      rec({ value: 'zzz', authority: 10, n: 2 }),
      rec({ value: 'aaa', authority: 10, n: 3 }),
    ]);
    expect(f.rows.map((r) => [r.value_norm, r.status])).toEqual([
      ['new', 'current'],
      ['aaa', 'unconfirmed'],
      ['zzz', 'unconfirmed'],
      ['old', 'superseded'],
    ]);
    expect(f.outcome).toBe('current');
  });
  it('row_id = sha256(fact_id NUL value_norm)[0:12];evidence 只来自签发记录(含引文),Merger 不回读快照', () => {
    const r1 = rec({ value: 'x' });
    const f = k.fact([r1]);
    expect(f.rows[0]?.row_id).toMatch(/^[0-9a-f]{12}$/);
    expect(f.rows[0]?.evidence).toEqual([
      { record_id: r1.record_id, ref: r1.evidence, quote: r1.quote },
    ]);
  });
  it('lost 与 hints 只降级:对同一输入追加丢源后没有任何行变成 current(单例)', () => {
    const rs = [rec({ value: 'a', date: '2026-01-01' }), rec({ value: 'b', authority: 10, n: 1 })];
    const before = k.fact(rs);
    const after = k.fact(rs, { lost: k.lostFor(rs), hints: [hintFor(rs[0]!)] });
    for (const row of after.rows) {
      if (row.status === 'current')
        expect(before.rows.find((x) => x.row_id === row.row_id)?.status).toBe('current');
    }
    expect(after.rows.some((r) => r.status === 'current')).toBe(false);
  });
  it('R7 先于 R8:同时有丢源与影子提示 -> lost_source(规则自上而下取第一条)', () => {
    const rs = [rec({ value: 'x', date: '2026-01-01' })];
    const f = k.fact(rs, { lost: k.lostFor(rs), hints: [hintFor(rs[0]!)] });
    expect(rowOf(f, 'x')).toEqual({ status: 'unconfirmed', reason: 'lost_source' });
    expect(f.flags.shadowed).toBe(false);
  });
  it('P0:同 record_id 但内容不同的两条合法签发记录 -> 结果与输入顺序无关(规范 JSON 最小者胜出,确定性)', () => {
    const a = rec({ value: 'x', eff: true });
    // 同一证据与声明、不同的生效标记:record_id 相同(契约 §5.5 的 record_id 不含生效状态)
    const { mac: _m, ...rest } = a;
    void _m;
    const b = k.auth.sign({ ...rest, has_effective_statement: false });
    expect(b.record_id).toBe(a.record_id);
    expect(k.merge([a, b])).toEqual(k.merge([b, a]));
    expect(k.merge([a, b, a, b])).toEqual(k.merge([a, b]));
  });
  it('空输入 -> 无事实;未签发记录 -> E_RECORD_UNSIGNED(整次失败,不跳过)', async () => {
    expect(k.merge([]).facts).toEqual([]);
    const good = rec({ value: 'x' });
    const forged = { ...good, authority: 99 };
    expect(await codeOf(Promise.resolve().then(() => k.merge([good, forged])))).toBe(
      'E_RECORD_UNSIGNED',
    );
  });
});
