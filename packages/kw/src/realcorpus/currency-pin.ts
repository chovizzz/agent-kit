/**
 * 来源现行口径绑定到验收记录(CONTRACT §24 第 5 条;写法照 `registry_root_sha256`,§20.13a 第 6 条)。纯函数,零 IO。
 * 摘要只盖每个来源的 `id`、`format` 与现行口径(缺省的 `explicit` 显式写出);`authority`、`scope`、`category` 等其余字段不在内。
 */
import type { Format, SourceCurrency } from '../ports/types.js';
import { sha256Canonical } from '../util/hash.js';
import { isHex } from './records.js';

/** 封存口径的最小视图:普通构建取通过物里的来源,`--rebuild` 取快照清单的 `sources[]`。 */
export type CurrencySource = {
  readonly id: string;
  readonly format: Format;
  readonly currency?: SourceCurrency;
};

/** 只认三种运行时取值(缺键、`explicit`、`stated`);其余不当作 `explicit`。 */
const known = (s: CurrencySource): boolean =>
  s.currency === undefined || s.currency === 'explicit' || s.currency === 'stated';
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** 规范 JSON `{"kw_sources_currency":1,"sources":[{"currency","format","id"}…按 id 升序]}` 的 sha256。 */
export function sourcesCurrencySha256(sources: readonly CurrencySource[]): string {
  return sha256Canonical({
    kw_sources_currency: 1,
    sources: sources
      .map((s) => ({
        id: s.id,
        format: s.format,
        currency: s.currency === 'stated' ? 'stated' : 'explicit',
      }))
      .sort((a, b) => cmp(a.id, b.id)),
  });
}

/**
 * 记录缺键:只有全部来源都是 `explicit` 才算相符(行为与本键出现之前相同);
 * 记录带键:一律核摘要相等,含全 `explicit` 的情形。有来源的取值不认识 -> 两种情形都不算相符。
 */
export function sourcesCurrencyPinned(
  pin: string | null | undefined,
  sources: readonly CurrencySource[],
): boolean {
  // MUTATION-ANCHOR: M-CUR-PIN-KNOWN(去掉 -> 不认识的取值按 explicit 放行)
  if (!sources.every(known)) return false;
  // MUTATION-ANCHOR: M-CUR-ACCEPT-PIN(缺键恒放行 / 带键不核 -> 真语料可以不经验收方打开 stated)
  if (pin === undefined || pin === null) return !sources.some((s) => s.currency === 'stated');
  return isHex(pin) && sourcesCurrencySha256(sources) === pin;
}
