import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Format, SourceCurrency } from '../../src/ports/types.js';
import { sourcesCurrencyPinned, sourcesCurrencySha256 } from '../../src/realcorpus/currency-pin.js';
import type { CurrencySource } from '../../src/realcorpus/currency-pin.js';
import { parseAcceptanceRecord } from '../../src/realcorpus/records.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { outcome, scenario, sha } from './env.js';

/** KW5-CUR C1(CONTRACT §24 第 5 条):验收记录的可选键 `sources_currency_sha256`。全部合成值。 */
const src = (id: string, currency?: SourceCurrency, format: Format = 'markdown'): CurrencySource =>
  currency === undefined ? { id, format } : { id, format, currency };

describe('规范化与摘要', () => {
  it('契约里的向量:单来源 stated', () => {
    expect(sourcesCurrencySha256([src('docs', 'stated')])).toBe(
      'f79b49e7cce8a038f8c066f56fd1607299f1f9ed02c02b775e76f5425fb940c8',
    );
    expect(sourcesCurrencySha256([src('docs', 'explicit')])).toBe(
      '9a573c20a73a3680428f27189333512ecd8691dd479ef2d05af3b601fa0b4bc4',
    );
  });
  it('缺键与 explicit 同一摘要;次序无关;id、format、口径任一变化即变;不盖其余字段', () => {
    const base = [src('a', 'stated'), src('b')];
    const d = sourcesCurrencySha256(base);
    expect(sourcesCurrencySha256([src('b', 'explicit'), src('a', 'stated')])).toBe(d);
    expect(
      sourcesCurrencySha256([{ ...src('a', 'stated'), authority: 9 } as never, src('b')]),
    ).toBe(d);
    for (const other of [
      [src('a', 'stated'), src('b', 'stated')],
      [src('a'), src('b', 'stated')],
      [src('a2', 'stated'), src('b')],
      [src('a', 'stated', 'text'), src('b')],
      [src('a', 'stated')],
    ])
      expect(sourcesCurrencySha256(other)).not.toBe(d);
  });
});

describe('四种组合', () => {
  const strict = [src('a'), src('b', 'explicit')];
  const stated = [src('a', 'stated'), src('b')];
  it('缺键:全 explicit 放行,有 stated 拒;带键:一律要相符', () => {
    expect([undefined, null].map((p) => sourcesCurrencyPinned(p, strict))).toEqual([true, true]);
    expect([undefined, null].map((p) => sourcesCurrencyPinned(p, stated))).toEqual([false, false]);
    expect(sourcesCurrencyPinned(sourcesCurrencySha256(strict), strict)).toBe(true);
    expect(sourcesCurrencyPinned(sourcesCurrencySha256(stated), stated)).toBe(true);
    expect(sourcesCurrencyPinned(sourcesCurrencySha256(stated), strict)).toBe(false);
    expect(sourcesCurrencyPinned(sourcesCurrencySha256(strict), stated)).toBe(false);
    expect(sourcesCurrencyPinned('nothex', strict)).toBe(false);
  });
  it('取值不认识:缺键与带键都不算相符(不当作 explicit)', () => {
    for (const bad of ['STATED', true, null, '']) {
      const list = [{ ...src('a'), currency: bad } as never];
      expect(sourcesCurrencyPinned(undefined, list)).toBe(false);
      expect(sourcesCurrencyPinned(sourcesCurrencySha256(list), list)).toBe(false);
    }
  });
  it('属性:一份口径的摘要只放行同一份口径;有 stated 时缺键恒拒', async () => {
    const arb = fc.uniqueArray(
      fc.record({
        id: fc.stringMatching(/^[a-c]$/),
        format: fc.constantFrom<Format>('markdown', 'text'),
        currency: fc.constantFrom<SourceCurrency>('explicit', 'stated'),
      }),
      { minLength: 1, maxLength: 3, selector: (s) => s.id },
    );
    const norm = (l: readonly CurrencySource[]): string =>
      canonicalJson([...l].sort((a, b) => (a.id < b.id ? -1 : 1)));
    const seen = { same: 0, diff: 0 };
    await holds(
      fc.property(arb, arb, fc.boolean(), (a, other, same) => {
        const b = same ? [...a].reverse() : other;
        const eq = norm(a) === norm(b);
        seen[eq ? 'same' : 'diff']++;
        expect(sourcesCurrencyPinned(sourcesCurrencySha256(a), b)).toBe(eq);
        expect(sourcesCurrencyPinned(undefined, a)).toBe(a.every((s) => s.currency === 'explicit'));
      }),
      { numRuns: 300 },
    );
    expect(seen.same).toBeGreaterThan(50);
    expect(seen.diff).toBeGreaterThan(50);
  });
});

describe('记录解析与通过物', () => {
  const rec = (extra: Record<string, unknown>): Uint8Array =>
    utf8(
      canonicalJson({
        accepted_by: 'acceptor-label',
        accepted_on: '2026-12-15',
        grant_sha256: sha('a'),
        reachability_evidence_sha256: sha('e'),
        public_reachable: true,
        ...extra,
      }) + '\n',
    );
  it('缺键不出键;合法摘要带出;形状错 / 相近键名 -> acceptance_shape', async () => {
    const parse = (b: Uint8Array) => parseAcceptanceRecord(b, sha256Hex(b)).value;
    expect('sources_currency_sha256' in parse(rec({}))).toBe(false);
    expect(parse(rec({ sources_currency_sha256: sha('b') })).sources_currency_sha256).toBe(
      sha('b'),
    );
    for (const extra of [
      { sources_currency_sha256: 'B'.repeat(64) },
      { sources_currency_sha256: '' },
      { sources_currency_sha256: null },
      { source_currency_sha256: sha('b') },
    ])
      expect(await outcome((async () => parse(rec(extra)))())).toEqual({
        code: 'E_REAL_CORPUS_GATE',
        detail: { reason: 'attestation', part: 'acceptance_shape' },
      });
  });
  it('闸把记录里的摘要带进通过物;不带键时通过物没有该键;额度身份与该键无关', async () => {
    const s = await scenario();
    const plain = await s.run('build');
    expect('sources_currency_sha256' in plain).toBe(false);
    s.over.acceptance = { sources_currency_sha256: sha('b') };
    s.seal();
    const pinned = await s.run('build');
    expect(pinned.sources_currency_sha256).toBe(sha('b'));
    expect(pinned.acceptance_sha256).not.toBe(plain.acceptance_sha256);
    expect(pinned.budget.quota_id).toBe(plain.budget.quota_id);
  });
});
