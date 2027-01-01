import { KwError } from '../ports/errors.js';
import type { Format, Manifest, SourceCurrency } from '../ports/types.js';
import {
  CONTRACT_VERSION,
  MANIFEST_VERSION_STATED,
  MANIFEST_VERSION_SUBJECT,
} from '../util/versions.js';
import type { ManifestVersion } from '../util/versions.js';

/**
 * 来源的现行口径(CONTRACT §24):配置取值、清单写法与清单核对。
 * `explicit`(缺省)= 须有明确生效语句;`stated` = 核对属实的陈述即现行。清单里只写 `stated`,缺键即 `explicit`。
 */
const CURRENCIES: readonly SourceCurrency[] = ['explicit', 'stated'];
/** `stated` 只许这两种格式:结构化记录的草案标记常在同一条记录的另一个字段里,只看引文会漏。 */
const STATED_FORMATS: readonly Format[] = ['markdown', 'text'];
const FORMATS: readonly Format[] = ['markdown', 'text', 'json', 'csv'];

export function isSourceCurrency(v: unknown): v is SourceCurrency {
  return typeof v === 'string' && (CURRENCIES as readonly string[]).includes(v);
}

export function currencyFitsFormat(currency: SourceCurrency, format: unknown): boolean {
  // MUTATION-ANCHOR: M-CUR-CONFIG-STRICT(放宽 -> 配置与清单里 stated 配 json / csv 都不再拒)
  return currency !== 'stated' || (STATED_FORMATS as readonly unknown[]).includes(format);
}

/** 封存写法:只有 `stated` 出键;其余(含没有该字段的旧配置对象)一律不出键,即按严格处理。 */
export function sealedCurrencyOf(currency: SourceCurrency | undefined): { currency?: 'stated' } {
  // MUTATION-ANCHOR: M-CUR-DEFAULT-EXPLICIT(缺省写成 stated -> 全 explicit 的清单不再与旧写法逐字节相同)
  return currency === 'stated' ? { currency: 'stated' } : {};
}

const carriesKey = (s: unknown): boolean =>
  typeof s === 'object' && s !== null && (s as { currency?: unknown }).currency !== undefined;

/** 清单该写的版本:任一来源声明了主体 -> 5(§29);否则任一来源为 `stated` -> 4;再否则仍是 3。 */
export function manifestVersionFor(sources: Manifest['sources']): ManifestVersion {
  // MUTATION-ANCHOR: M-SUBJ-MANIFEST-V5(含声明仍写 3 或 4 -> 旧工具忽略声明并照没有声明重建)
  if (sources.some((s) => s.subject !== undefined)) return MANIFEST_VERSION_SUBJECT;
  // MUTATION-ANCHOR: M-CUR-MANIFEST-V4(含 stated 仍写 3 -> 旧工具会忽略新键并照旧规则重建)
  return sources.some((s) => s.currency === 'stated') ? MANIFEST_VERSION_STATED : CONTRACT_VERSION;
}

/**
 * 键与版本的配对(**对所有可读版本**):版本 4 必带 `currency` 键;版本 1 到 3 不得带;版本 5(§29)可带可不带。返回违反时的原因,配对成立返回 null。
 * 版本 4 而没有任何来源带键 = `manifest_shape`(与「版本不可读」同一原因,既有用例钉住);旧版本带键 = `currency_shape`。
 */
export function currencyPairingError(
  version: unknown,
  sources: unknown,
): 'manifest_shape' | 'currency_shape' | null {
  const keyed = Array.isArray(sources) && sources.some(carriesKey);
  // MUTATION-ANCHOR: M-CUR-PAIR-V4-NEEDS-KEY(去掉 -> 版本 4 不带键的清单被当作可读)
  if (version === MANIFEST_VERSION_STATED && !keyed) return 'manifest_shape';
  // MUTATION-ANCHOR: M-CUR-PAIR-OLD-NO-KEY(去掉 -> 版本 1 到 3 带 stated 被读回并按宽松口径处理)
  if (version !== MANIFEST_VERSION_STATED && version !== MANIFEST_VERSION_SUBJECT && keyed)
    return 'currency_shape';
  return null;
}

/**
 * 清单的来源关联结构(与现行口径无关):每个来源是对象、id 不重复、`format` 是已知格式;
 * 每个文件的来源存在且 `format` 一致(否则 CSV 文件可以挂到 Markdown 来源下绕过格式限制);文件路径不重复。
 */
export function sourceLinksOk(m: { sources: unknown; files: unknown }): boolean {
  if (!Array.isArray(m.sources) || !Array.isArray(m.files)) return false;
  const formats = new Map<string, unknown>();
  for (const s of m.sources as unknown[]) {
    if (typeof s !== 'object' || s === null) return false;
    const o = s as { id?: unknown; format?: unknown };
    // MUTATION-ANCHOR: M-CUR-V4-UNIQUE-ID(去掉 -> 同 id 的两个来源取值不同,读取点取第一个)
    if (typeof o.id !== 'string' || formats.has(o.id)) return false;
    // MUTATION-ANCHOR: M-CUR-V4-FORMAT(去掉 -> 来源与文件同写一个不存在的格式、或同时缺格式,仍可读)
    if (!(FORMATS as readonly unknown[]).includes(o.format)) return false;
    formats.set(o.id, o.format);
  }
  const paths = new Set<string>();
  // MUTATION-ANCHOR: M-CUR-V4-FILE-SOURCE(去掉 -> 文件挂到不存在或格式不同的来源仍可读)
  return (m.files as unknown[]).every((f) => {
    if (typeof f !== 'object' || f === null) return false;
    const o = f as { path?: unknown; source_id?: unknown; format?: unknown };
    // MUTATION-ANCHOR: M-CUR-V4-UNIQUE-PATH(去掉 -> 同一封存文件可同时挂在两种口径的来源下)
    if (typeof o.path !== 'string' || paths.has(o.path)) return false;
    paths.add(o.path);
    return (
      typeof o.source_id === 'string' &&
      formats.has(o.source_id) &&
      formats.get(o.source_id) === o.format
    );
  });
}

/**
 * 版本 4 与版本 5 的加核:来源关联结构成立;来源上的现行口径取值只有 `stated` 一种合法写法,且与 `format` 的组合合法。
 */
export function statedManifestOk(m: { sources: unknown; files: unknown }): boolean {
  if (!sourceLinksOk(m)) return false;
  return (m.sources as Array<{ format?: unknown; currency?: unknown }>).every((o) => {
    if (o.currency === undefined) return true;
    // MUTATION-ANCHOR: M-CUR-V4-VALUE(去掉 -> `explicit` / `true` / `STATED` 写进清单仍可读)
    if (o.currency !== 'stated') return false;
    return currencyFitsFormat(o.currency, o.format);
  });
}

/** 一份清单(写出前或读回后)的现行口径核对:违反 -> `E_SNAPSHOT_MISMATCH`,不回退到任一取值。 */
export function assertManifestCurrency(m: {
  kw_contract: unknown;
  sources: unknown;
  files: unknown;
}): void {
  const pairing = currencyPairingError(m.kw_contract, m.sources);
  if (pairing !== null) throw new KwError('E_SNAPSHOT_MISMATCH', { reason: pairing });
  // MUTATION-ANCHOR: M-SUBJ-V5-CURRENCY-CHECKS(版本 5 不做加核 -> 带声明的清单里 stated 配 json、文件挂错来源都可读)
  if (
    (m.kw_contract === MANIFEST_VERSION_STATED || m.kw_contract === MANIFEST_VERSION_SUBJECT) &&
    !statedManifestOk(m)
  )
    throw new KwError('E_SNAPSHOT_MISMATCH', { reason: 'currency_shape' });
}

/**
 * 判定所用现行口径的唯一读取点(与 `parseParamsOf` 同一做法):只读清单里封存时的取值,**绝不读当前配置**。
 */
export function currencyOf(manifest: Manifest, sourceId: string): SourceCurrency {
  // MUTATION-ANCHOR: M-CUR-MANIFEST-ONLY(改成恒 explicit / 取配置 -> 封存为 stated 的读取用例红)
  const src = manifest.sources.find((s) => s.id === sourceId);
  if (!src) throw new KwError('E_INTERNAL', { reason: 'unknown_source', source: sourceId });
  return src.currency === 'stated' ? 'stated' : 'explicit';
}

/** 当前配置与清单取值不同的来源 id(`--rebuild` 只计数 `currency_drift`,仍按清单判定);配置里已没有的来源不计。 */
export function currencyDrift(
  manifest: Manifest,
  cfgSources: ReadonlyArray<{ id: string; currency?: SourceCurrency }>,
): string[] {
  // MUTATION-ANCHOR: M-CUR-DRIFT(恒空 / 改用配置取值 -> 漂移计数用例红)
  return manifest.sources
    .filter((s) => {
      const c = cfgSources.find((x) => x.id === s.id);
      return c !== undefined && (c.currency ?? 'explicit') !== currencyOf(manifest, s.id);
    })
    .map((s) => s.id)
    .sort();
}
