/**
 * G7 全量扫描(CONTRACT §19.2):扫描**强制 `block`**,先于任何装配;内置规则与熵检测不得关闭;
 * 对全部白名单文件(**含结构名与路径**)的全量扫描零命中,才允许继续。命中 -> `E_REAL_CORPUS_SCAN_HIT`(不是「拒收该文件继续」);
 * 扫描器抛错 -> `E_SCAN_FAILED`(绝不当作无命中)。命中报告只带规则名与路径摘要前 16 位,**不带命中内容**。
 * 扫的是调用方给的**同一份已读字节**(`verifyExportDir` 的返回),不重开文件。
 */
import type { ValidatedConfig } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import { createScanner, DEFAULT_SCAN, scanOrFail } from '../scan/scanner.js';
import type { Scanner } from '../scan/scanner.js';
import { decodeStrict, sha256Hex } from '../util/hash.js';

const gate = (reason: string): KwError => new KwError('E_REAL_CORPUS_GATE', { reason });

/**
 * 扫描配置闸:`on_hit` 必须 `block`;内置规则与熵检测必须开启;熵参数**不得弱于默认值**:
 * `min_len` 不得高于默认(更长的最小长度 = 更少词元被检)、`bits_per_char` 不得高于默认(更高的阈值 = 更少命中;
 * 超过字符表上限约 6.07 即恒不命中)。更严格(更小)的取值允许。
 */
export function realScanner(scan: ValidatedConfig['egress']['scan']): Scanner {
  // MUTATION-ANCHOR: M-RC-SCAN-BLOCK(放过 redact / 允许关闭内置规则或熵检测 -> 带密钥形态的语料被「脱敏后继续」)
  if (scan.on_hit !== 'block') throw gate('scan_on_hit');
  if (!scan.builtin || !scan.entropy.enabled) throw gate('scan_config');
  // MUTATION-ANCHOR: M-RC-SCAN-ENTROPY-NOT-WEAKER(去掉比较 -> bits_per_char: 8 之类名义开启、实际恒不命中的熵配置放行)
  // 运行时形状:正整数长度、有限非负阈值(非法数值会让量词 / 比较失效,等于关闭熵规则)
  if (
    !Number.isInteger(scan.entropy.min_len) ||
    scan.entropy.min_len < 1 ||
    !Number.isFinite(scan.entropy.bits_per_char) ||
    scan.entropy.bits_per_char < 0
  )
    throw gate('scan_config');
  if (
    !(scan.entropy.min_len <= DEFAULT_SCAN.entropy.min_len) ||
    !(scan.entropy.bits_per_char <= DEFAULT_SCAN.entropy.bits_per_char)
  )
    throw gate('scan_config');
  return createScanner(scan);
}

const hit = (rule: string, label: string): KwError =>
  new KwError('E_REAL_CORPUS_SCAN_HIT', { rule, label_sha256_16: sha256Hex(label).slice(0, 16) });

/** 扫描一组文本;标签只用于生成路径摘要前缀(标签本身可能含命中串,不输出)。 */
export function scanLabeled(
  scanner: Scanner,
  items: ReadonlyArray<{ label: string; text: string; scanner?: Scanner }>,
): void {
  for (const it of items) {
    const hits = scanOrFail(it.scanner ?? scanner, it.text);
    const h = hits[0];
    if (h !== undefined) throw hit(h.rule, it.label);
  }
}

/**
 * 语料:每个文件的**路径各组件**(目录名与文件名,即「结构名」)与**内容**各扫一次;自定义词与正则另对**完整相对路径**再扫一次(跨 `/` 的规则才不被组件切开漏掉)。
 * 路径按组件逐个扫、不整串扫:默认熵检测的字符类含 `/`,整串会把 `rules/org/quality-gates-on-changed-code` 这类
 * 纯字母连字符的长路径连成一个 39 字符的词元(香农熵 4.05 ≥ 4.0)而误报,逐组件则各自 < 4.0(§19.14);
 * 密钥形态不会跨目录分隔符,所以逐组件不削弱覆盖。
 */
export function scanCorpus(
  scan: ValidatedConfig['egress']['scan'],
  files: ReadonlyMap<string, Uint8Array>,
): void {
  const scanner = realScanner(scan);
  // 整串路径只跑自定义词与正则:内置规则与熵检测仍按组件(整串会让熵误报,密钥形态不跨 `/`)
  const pathScanner = createScanner({
    ...scan,
    builtin: false,
    entropy: { ...scan.entropy, enabled: false },
  });
  for (const path of [...files.keys()].sort()) {
    let text: string;
    try {
      text = decodeStrict(files.get(path) as Uint8Array);
    } catch {
      throw gate('content');
    }
    // MUTATION-ANCHOR: M-RC-SCAN-PATH-COMPONENTS(路径不扫 / 只扫内容 -> 路径里的密钥形态外发;整串扫 -> 真白名单被熵误报)
    scanLabeled(scanner, [
      ...path.split('/').map((c) => ({ label: path, text: c })),
      // MUTATION-ANCHOR: M-RC-SCAN-FULLPATH-CUSTOM(完整路径不跑自定义规则 -> 跨 `/` 的自定义词 / 正则被组件切开而漏检)
      { label: path, text: path, scanner: pathScanner },
      { label: path, text },
    ]);
  }
}

/**
 * 逻辑路径(`<源 id>/<相对路径>`)的扫描器(给 `createSourceReader` 的 `pathScanner`):与 `scanCorpus` 对路径的口径一致——
 * 内置规则与熵检测逐**组件**扫,自定义词与正则另对**完整路径**再扫一次;任一命中即返回命中(合并后的区间只作计数,不带内容)。
 * 这样通过 G7 的白名单文件不会在 build 的路径扫描里被「整串熵」误拒(§19.15 第 3 条)。
 */
export function componentPathScanner(scan: ValidatedConfig['egress']['scan']): Scanner {
  const scanner = realScanner(scan);
  const full = createScanner({
    ...scan,
    builtin: false,
    entropy: { ...scan.entropy, enabled: false },
  });
  return {
    scan(path: string) {
      // MUTATION-ANCHOR: M-S53-PATH-SCAN-COMPONENTS(整串扫路径 -> 真白名单里的长路径被熵规则误拒,build 静默少文件)
      const parts = path.split('/').flatMap((c) => scanner.scan(c));
      return [...parts, ...full.scan(path)];
    },
  };
}
