/**
 * KW6 6b3-4 `setup/tokens.ts`(§20.21 第 3 条):`tokens` 记录的纯判定。形状与 Worker 的 `parseTokensDoc` 同一口径;
 * 登记只追加、撤销只补字段;已撤销 / 已过期 / 不属本项目的摘要永不再登记。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_TOKEN_RECORDS,
  TOKEN_TTL_MS,
  TokensShapeError,
  parseTokenRows,
  planRegister,
  planRevoke,
  queryTokenDigest,
  standingOf,
  recordIdOf,
  tokenRowsBytes,
} from '../../src/setup/tokens.js';
import type { TokenRow } from '../../src/setup/tokens.js';
import { utf8 } from '../../src/util/hash.js';
import { TokensInvalid, parseTokensDoc, tokenDigest } from '../../worker/auth.js';
import { holds } from '../helpers/prop.js';

const T0 = Date.parse('2026-06-01T08:00:00.000Z');
const SCOPE = { project: 'demo', corpusClass: 'fixture' } as const;
const val = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);

/** 解析的结局(只出枚举或条数,不把函数或错误对象交给断言)。 */
const parseOutcome = (b: Uint8Array): string => {
  try {
    return `ok:${parseTokenRows(b).length}`;
  } catch (e) {
    return e instanceof TokensShapeError ? 'shape' : 'other';
  }
};
const workerOutcome = (b: Uint8Array): string => {
  try {
    return `ok:${parseTokensDoc(b).length}`;
  } catch (e) {
    // 别的异常(TypeError 之类的缺陷)不算「拒绝」
    return e instanceof TokensInvalid ? 'shape' : 'other';
  }
};

function registered(n: number): readonly TokenRow[] {
  let rows: readonly TokenRow[] = [];
  for (let i = 1; i <= n; i++) {
    const p = planRegister(rows, queryTokenDigest(val(i)), SCOPE, T0, T0 + TOKEN_TTL_MS);
    expect(p.kind).toBe('write');
    rows = (p as Extract<typeof p, { kind: 'write' }>).rows;
  }
  return rows;
}

describe('tokens 记录(§20.21 第 3 条)', () => {
  it('摘要口径与 Worker 相同;标识由摘要确定性推出', () => {
    expect(queryTokenDigest(val(1))).toBe(tokenDigest(val(1)));
    expect(recordIdOf(queryTokenDigest(val(1)))).toBe(recordIdOf(queryTokenDigest(val(1))));
    expect(recordIdOf(queryTokenDigest(val(1)))).not.toBe(recordIdOf(queryTokenDigest(val(2))));
    expect(recordIdOf(queryTokenDigest(val(1)))).toMatch(/^tk-[0-9a-f]{20}$/);
  });

  it('登记出的文档被 Worker 的解析接受,往返字节不变', () => {
    const rows = registered(3);
    const b = tokenRowsBytes(rows);
    expect(workerOutcome(b)).toBe('ok:3');
    expect(new TextDecoder().decode(tokenRowsBytes(parseTokenRows(b)))).toBe(
      new TextDecoder().decode(b),
    );
  });

  it.each([
    ['不是 JSON', '{'],
    ['外壳多键', '{"v":1,"tokens":[],"x":1}'],
    ['版本不对', '{"v":2,"tokens":[]}'],
    ['记录多键', null],
    ['标识重复', null],
    ['时间不是规范形态', null],
  ])('畸形(%s):与 Worker 一样拒', (name, text) => {
    let b: Uint8Array;
    if (text !== null) b = utf8(text);
    else {
      const rows = registered(2).map((r) => ({ ...r })) as Array<Record<string, unknown>>;
      if (name === '记录多键') (rows[0] as Record<string, unknown>)['x'] = 1;
      if (name === '标识重复')
        (rows[1] as Record<string, unknown>)['token_id'] = (rows[0] as TokenRow).token_id;
      if (name === '时间不是规范形态')
        (rows[0] as Record<string, unknown>)['created_at'] = '2026-06-01';
      b = utf8(JSON.stringify({ v: 1, tokens: rows }));
    }
    expect(parseOutcome(b)).toBe('shape');
    expect(workerOutcome(b)).toBe('shape');
  });

  it.each(['摘要重复', '超过上限', '撤销时间不是规范形态'])(
    '畸形边界(%s):与 Worker 一样拒',
    (name) => {
      const rows = registered(MAX_TOKEN_RECORDS).map((r) => ({ ...r })) as Array<
        Record<string, unknown>
      >;
      const first = rows[0] as Record<string, unknown>;
      // 对照:满 100 条的原文两边都认
      const good = utf8(JSON.stringify({ v: 1, tokens: rows }));
      expect([parseOutcome(good), workerOutcome(good)]).toEqual(['ok:100', 'ok:100']);
      if (name === '摘要重复') (rows[1] as Record<string, unknown>)['sha256'] = first['sha256'];
      if (name === '超过上限')
        rows.push({ ...first, token_id: 'tk-extra', sha256: 'ab'.repeat(32) });
      if (name === '撤销时间不是规范形态') first['revoked_at'] = '2026-06-01';
      const b = utf8(JSON.stringify({ v: 1, tokens: rows }));
      expect([parseOutcome(b), workerOutcome(b)]).toEqual(['shape', 'shape']);
    },
  );

  it('处境:有效 / 已撤销 / 已过期 / 不属本项目 / 不在', () => {
    const rows = registered(1);
    const d = queryTokenDigest(val(1));
    expect(standingOf(rows, d, SCOPE, T0)).toBe('live');
    expect(standingOf(rows, d, SCOPE, T0 + TOKEN_TTL_MS)).toBe('expired');
    expect(standingOf(rows, d, { project: 'other', corpusClass: 'fixture' }, T0)).toBe('foreign');
    expect(standingOf(rows, d, { project: 'demo', corpusClass: 'real' }, T0)).toBe('foreign');
    expect(standingOf(rows, queryTokenDigest(val(9)), SCOPE, T0)).toBe('unregistered');
    const rv = planRevoke(rows, (rows[0] as TokenRow).token_id, T0);
    expect(rv.kind).toBe('write');
    const after = (rv as Extract<typeof rv, { kind: 'write' }>).rows;
    expect(standingOf(after, d, SCOPE, T0)).toBe('revoked');
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-NO-RESURRECT
  it.each([
    ['已撤销', 'revoke', 'token_revoked'],
    ['已过期', 'expire', 'token_expired'],
  ])('永不再登记(%s)', (_n, how, reason) => {
    let rows = registered(1);
    let now = T0;
    if (how === 'revoke') {
      const p = planRevoke(rows, (rows[0] as TokenRow).token_id, T0);
      rows = (p as Extract<typeof p, { kind: 'write' }>).rows;
    } else now = T0 + TOKEN_TTL_MS;
    const p = planRegister(rows, queryTokenDigest(val(1)), SCOPE, now, now + TOKEN_TTL_MS);
    expect(p).toEqual({ kind: 'refuse', reason });
  });

  it.each([
    ['别的项目', { project: 'other', corpusClass: 'fixture' as const }],
    ['别的语料类别', { project: 'demo', corpusClass: 'real' as const }],
  ])('永不再登记(摘要登记在%s下)', (_n, scope) => {
    const p = planRegister(registered(1), queryTokenDigest(val(1)), scope, T0, T0 + 1);
    expect(p).toEqual({ kind: 'refuse', reason: 'token_foreign' });
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-TOKEN-TTL-ORDER
  it.each([
    ['到期早于创建', T0 + 2000],
    ['到期等于创建', T0 + 1000],
  ])('有效期倒置(%s,两者都在现在之后)-> foreign,不算有效', (_n, createdMs) => {
    const rows = registered(1).map((r) => ({
      ...r,
      created_at: new Date(createdMs).toISOString(),
      expires_at: new Date(T0 + 1000).toISOString(),
    }));
    const d = queryTokenDigest(val(1));
    expect(standingOf(rows, d, SCOPE, T0)).toBe('foreign');
    expect(planRegister(rows, d, SCOPE, T0, T0 + 1)).toEqual({
      kind: 'refuse',
      reason: 'token_foreign',
    });
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-TOKENS-CAP
  it('满 100 条:拒绝登记,不挤掉旧记录', () => {
    const rows = registered(MAX_TOKEN_RECORDS);
    expect(planRegister(rows, queryTokenDigest('ee'.repeat(32)), SCOPE, T0, T0 + 1)).toEqual({
      kind: 'refuse',
      reason: 'tokens_full',
    });
    expect(
      planRegister(registered(99), queryTokenDigest('ee'.repeat(32)), SCOPE, T0, T0 + 1).kind,
    ).toBe('write');
  });

  it('有效期:须晚于现在且不超过 90 天', () => {
    const d = queryTokenDigest(val(1));
    expect(planRegister([], d, SCOPE, T0, T0)).toEqual({ kind: 'refuse', reason: 'token_ttl' });
    expect(planRegister([], d, SCOPE, T0, T0 + TOKEN_TTL_MS + 1)).toEqual({
      kind: 'refuse',
      reason: 'token_ttl',
    });
    expect(planRegister([], d, SCOPE, T0, T0 + TOKEN_TTL_MS).kind).toBe('write');
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-REVOKE-IDEMPOTENT
  it('撤销:已撤销 -> already;没有 -> token_unknown;只改目标记录', () => {
    const rows = registered(3);
    const id = (rows[1] as TokenRow).token_id;
    const p = planRevoke(rows, id, T0 + 5);
    expect(p.kind).toBe('write');
    const next = (p as Extract<typeof p, { kind: 'write' }>).rows;
    expect(next.map((r) => r.revoked_at ?? null)).toEqual([
      null,
      new Date(T0 + 5).toISOString(),
      null,
    ]);
    expect(planRevoke(next, id, T0 + 9)).toEqual({ kind: 'already' });
    expect(planRevoke(next, 'tk-none', T0)).toEqual({ kind: 'refuse', reason: 'token_unknown' });
  });

  it('属性:任意登记 / 撤销序列,已有记录只会多出 revoked_at,不删不改', async () => {
    const step = fc.oneof(
      fc.integer({ min: 1, max: 12 }).map((n) => ({ k: 'reg' as const, n })),
      fc.nat(20).map((i) => ({ k: 'rev' as const, i })),
      fc.integer({ min: 1, max: 40 }).map((d) => ({ k: 'tick' as const, d })),
    );
    await holds(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        let rows: readonly TokenRow[] = [];
        let now = T0;
        const deadOnce = new Set<string>();
        for (const s of steps) {
          const before = rows;
          if (s.k === 'tick') now += s.d * 86_400_000;
          else if (s.k === 'reg') {
            const d = queryTokenDigest(val(s.n));
            const p = planRegister(rows, d, SCOPE, now, now + TOKEN_TTL_MS);
            if (deadOnce.has(d)) expect(p.kind).toBe('refuse');
            if (p.kind === 'write') rows = p.rows;
          } else if (rows.length > 0) {
            const p = planRevoke(rows, (rows[s.i % rows.length] as TokenRow).token_id, now);
            if (p.kind === 'write') rows = p.rows;
          }
          for (const [i, old] of before.entries()) {
            const cur = rows[i] as TokenRow;
            expect(cur.token_id).toBe(old.token_id);
            expect([
              cur.sha256,
              cur.created_at,
              cur.expires_at,
              cur.project,
              cur.corpus_class,
            ]).toEqual([old.sha256, old.created_at, old.expires_at, old.project, old.corpus_class]);
            if (old.revoked_at !== undefined) expect(cur.revoked_at).toBe(old.revoked_at);
          }
          for (const r of rows)
            if (r.revoked_at !== undefined || !(now < Date.parse(r.expires_at)))
              deadOnce.add(r.sha256);
          expect(workerOutcome(tokenRowsBytes(rows))).toBe(`ok:${rows.length}`);
        }
      }),
      { numRuns: 200 },
    );
  });
});
