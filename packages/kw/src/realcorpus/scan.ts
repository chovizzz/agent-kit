/**
 * G7 全量扫描(CONTRACT §19.2):扫描**强制 `block`**,先于任何装配;内置规则与熵检测不得关闭;
 * 对全部白名单文件(**含结构名与路径**)的全量扫描零命中,才允许继续。命中 -> `E_REAL_CORPUS_SCAN_HIT`(不是「拒收该文件继续」);
 * 扫描器抛错 -> `E_SCAN_FAILED`(绝不当作无命中)。命中报告只带规则名与路径摘要前 16 位,**不带命中内容**。
 * 扫的是调用方给的**同一份已读字节**(`verifyExportDir` 的返回),不重开文件。
 */
import type { ValidatedConfig } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import { createScanner, scanOrFail } from '../scan/scanner.js';
import type { Scanner } from '../scan/scanner.js';
import { decodeStrict, sha256Hex } from '../util/hash.js';

const gate = (reason: string): KwError => new KwError('E_REAL_CORPUS_GATE', { reason });

/** 扫描配置闸:`on_hit` 必须 `block`;内置规则与熵检测必须开启。 */
export function realScanner(scan: ValidatedConfig['egress']['scan']): Scanner {
  // MUTATION-ANCHOR: M-RC-SCAN-BLOCK(放过 redact / 允许关闭内置规则或熵检测 -> 带密钥形态的语料被「脱敏后继续」)
  if (scan.on_hit !== 'block') throw gate('scan_on_hit');
  if (!scan.builtin || !scan.entropy.enabled) throw gate('scan_config');
  return createScanner(scan);
}

const hit = (rule: string, label: string): KwError =>
  new KwError('E_REAL_CORPUS_SCAN_HIT', { rule, label_sha256_16: sha256Hex(label).slice(0, 16) });

/** 扫描一组文本;标签只用于生成路径摘要前缀(标签本身可能含命中串,不输出)。 */
export function scanLabeled(
  scanner: Scanner,
  items: ReadonlyArray<{ label: string; text: string }>,
): void {
  for (const it of items) {
    const hits = scanOrFail(scanner, it.text);
    const h = hits[0];
    if (h !== undefined) throw hit(h.rule, it.label);
  }
}

/**
 * 语料:每个文件的**路径各组件**(目录名与文件名,即「结构名」)与**内容**各扫一次。
 * 路径按组件逐个扫、不整串扫:默认熵检测的字符类含 `/`,整串会把 `rules/org/quality-gates-on-changed-code` 这类
 * 纯字母连字符的长路径连成一个 39 字符的词元(香农熵 4.05 ≥ 4.0)而误报,逐组件则各自 < 4.0(§19.14);
 * 密钥形态不会跨目录分隔符,所以逐组件不削弱覆盖。
 */
export function scanCorpus(
  scan: ValidatedConfig['egress']['scan'],
  files: ReadonlyMap<string, Uint8Array>,
): void {
  const scanner = realScanner(scan);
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
      { label: path, text },
    ]);
  }
}
