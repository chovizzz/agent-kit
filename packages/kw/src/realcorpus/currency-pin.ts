/**
 * 来源现行口径绑定到验收记录(CONTRACT §24 第 5 条;写法照 `registry_root_sha256`,§20.13a 第 6 条)。纯函数,零 IO。
 * 主体声明(§29)是同一信任边界上的另一个来源开关,并入同一个摘要:声明了才在该来源的条目里多一个 `subject`,没有声明时摘要与本功能之前相同。
 * 摘要只盖每个来源的 `id`、`format`、现行口径(缺省的 `explicit` 显式写出)与主体声明;`authority`、`scope`、`category` 等其余字段不在内。
 */
import type { Format, SourceCurrency, SourceSubject } from '../ports/types.js';
import { sha256Canonical } from '../util/hash.js';
import { declaresSubject, isSourceSubject } from '../util/source-subject.js';
import { isHex } from './records.js';

/** 封存口径的最小视图:普通构建取通过物里的来源,`--rebuild` 取快照清单的 `sources[]`。 */
export type CurrencySource = {
  readonly id: string;
  readonly format: Format;
  readonly currency?: SourceCurrency;
  readonly subject?: SourceSubject;
};

/** 只认三种运行时取值(缺键、`explicit`、`stated`)与合法形状的主体声明;其余不当作 `explicit` / 没有声明。 */
const known = (s: CurrencySource): boolean =>
  (s.currency === undefined || s.currency === 'explicit' || s.currency === 'stated') &&
  (s.subject === undefined || isSourceSubject(s.subject));
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** 规范 JSON `{"kw_sources_currency":1,"sources":[{"currency","format","id"[,"subject":{"key","type"}]}…按 id 升序]}` 的 sha256。 */
export function sourcesCurrencySha256(sources: readonly CurrencySource[]): string {
  return sha256Canonical({
    kw_sources_currency: 1,
    sources: sources
      .map((s) => ({
        id: s.id,
        format: s.format,
        currency: s.currency === 'stated' ? 'stated' : 'explicit',
        // MUTATION-ANCHOR: M-SUBJ-PIN-DIGEST(不并入 -> 换一个主体后旧验收记录仍相符)
        ...(s.subject !== undefined
          ? { subject: { type: s.subject.type, key: s.subject.key } }
          : {}),
      }))
      .sort((a, b) => cmp(a.id, b.id)),
  });
}

/**
 * 记录缺键:只有全部来源都是 `explicit` 且都没有主体声明才算相符(行为与本键出现之前相同);
 * 记录带键:一律核摘要相等,含全 `explicit` 的情形。有来源的取值不认识 -> 两种情形都不算相符。
 */
export function sourcesCurrencyPinned(
  pin: string | null | undefined,
  sources: readonly CurrencySource[],
): boolean {
  // MUTATION-ANCHOR: M-CUR-PIN-KNOWN(去掉 -> 不认识的取值按 explicit 放行)
  if (!sources.every(known)) return false;
  // MUTATION-ANCHOR: M-CUR-ACCEPT-PIN(缺键恒放行 / 带键不核 -> 真语料可以不经验收方打开 stated)
  // MUTATION-ANCHOR: M-SUBJ-PIN-ABSENT(缺键时不看声明 -> 真语料可以不经验收方声明主体)
  if (pin === undefined || pin === null)
    return !sources.some((s) => s.currency === 'stated') && !declaresSubject(sources);
  return isHex(pin) && sourcesCurrencySha256(sources) === pin;
}
