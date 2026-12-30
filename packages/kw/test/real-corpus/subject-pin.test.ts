import { describe, expect, it } from 'vitest';
import { sourcesCurrencyPinned, sourcesCurrencySha256 } from '../../src/realcorpus/currency-pin.js';
import type { CurrencySource } from '../../src/realcorpus/currency-pin.js';
import { sha256Hex } from '../../src/util/hash.js';

/** KW5-X(CONTRACT §29):主体声明并入验收记录的 `sources_currency_sha256`。 */
const plain: CurrencySource = { id: 'docs', format: 'markdown' };
const crane: CurrencySource = { ...plain, subject: { type: 'task', key: 'Paper Crane' } };

describe('主体声明与验收记录', () => {
  it('摘要的原像:声明了才多一个键;没有声明时与已公布的向量相同', () => {
    expect(sourcesCurrencySha256([crane])).toBe(
      sha256Hex(
        '{"kw_sources_currency":1,"sources":[{"currency":"explicit","format":"markdown","id":"docs","subject":{"key":"Paper Crane","type":"task"}}]}',
      ),
    );
    expect(sourcesCurrencySha256([plain])).toBe(
      '9a573c20a73a3680428f27189333512ecd8691dd479ef2d05af3b601fa0b4bc4',
    );
  });
  it('记录缺键:有声明即拒,没有声明照旧放行', () => {
    for (const absent of [undefined, null]) {
      expect(sourcesCurrencyPinned(absent, [crane])).toBe(false);
      expect(sourcesCurrencyPinned(absent, [plain, { ...crane, id: 'b' }])).toBe(false);
      expect(sourcesCurrencyPinned(absent, [plain])).toBe(true);
    }
  });
  it('记录带键:只放行同一份声明;换键、换类型、去掉、换来源都拒', () => {
    const pin = sourcesCurrencySha256([crane]);
    expect(sourcesCurrencyPinned(pin, [crane])).toBe(true);
    for (const other of [
      plain,
      { ...crane, subject: { type: 'task', key: 'Paper Boat' } },
      { ...crane, subject: { type: 'service', key: 'Paper Crane' } },
      { ...crane, id: 'docs2' },
      { ...crane, currency: 'stated' as const },
    ])
      expect(sourcesCurrencyPinned(pin, [other]), JSON.stringify(other)).toBe(false);
    expect(sourcesCurrencyPinned(sourcesCurrencySha256([plain]), [crane])).toBe(false);
  });
  it('形状不认识的声明:带键与缺键都不算相符', () => {
    for (const subject of [null, 'x', { type: 'task' }, { type: 'task', key: 'a\nb' }]) {
      const s = [{ ...plain, subject } as never];
      expect(sourcesCurrencyPinned(undefined, s)).toBe(false);
      if (subject !== null && typeof subject === 'object')
        expect(sourcesCurrencyPinned(sourcesCurrencySha256(s), s)).toBe(false);
    }
  });
});
