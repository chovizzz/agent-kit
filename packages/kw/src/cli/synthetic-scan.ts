/**
 * 合成批的出站扫描装配(CONTRACT §19.26-w5,G11 末句「走同一套发送前扫描」):
 * - `syntheticOutboundScanner(cfg.egress.scan)`:合成批发送前扫描器 = `realScanner(cfg.egress.scan)`(强制 block、内置规则与熵不得关闭 / 不得弱于默认);
 *   W6 把它交给管线的 `outbound`——**预扫描与发送前扫描共用同一个函数与同一份配置**,不另起一套;
 * - `prescanSyntheticPairs`:对冻结对集的**每一对**按真发送的装配结果(经合成实例的 `gate.assemble`,不自拼字节)离线预扫描,
 *   口径与管线最终出站扫描一致(`system`、`user`、`system\nuser` 各扫一次,无路径豁免)。命中 -> `E_REAL_CORPUS_SCAN_HIT`(标签只带对 id 的摘要前缀,不带命中内容),
 *   扫描器抛错 -> `E_SCAN_FAILED`;都发生在登记与任何发送之前(调用顺序由 W6 的装配保证)。
 * 只依赖扫描器与合成来源实例;不读环境、不写盘、不碰网络。
 */
import type { ValidatedConfig } from '../config/types.js';
import type { SyntheticProvenance, SyntheticPairFacts } from '../model/synthetic-provenance.js';
import { KwError } from '../ports/errors.js';
import { realScanner, scanLabeled } from '../realcorpus/scan.js';
import type { Scanner } from '../scan/scanner.js';
import { sha256Hex } from '../util/hash.js';

export type SyntheticScanCfg = ValidatedConfig['egress']['scan'];

/** 合成批的发送前扫描器:与真语料同一道配置闸(`realScanner`)。 */
export function syntheticOutboundScanner(scan: SyntheticScanCfg): Scanner {
  // MUTATION-ANCHOR: M-WIRE-SYNTH-SCAN-CFG(改成直接 createScanner / 放宽配置闸 -> redact、关内置、弱熵的配置也能放行合成批)
  return realScanner(scan);
}

/** 对集预扫描:用与发送前相同的扫描器(同一函数、同一配置)扫每一对的最终发送字节。 */
export function prescanSyntheticPairs(i: {
  scan: SyntheticScanCfg;
  provenance: SyntheticProvenance;
  pairs: readonly SyntheticPairFacts[];
}): void {
  const scanner = syntheticOutboundScanner(i.scan);
  // MUTATION-ANCHOR: M-WIRE-SYNTH-PRESCAN(去掉循环体里的扫描 / 只扫一部分对 -> 带命中内容的对到真发送才被拦)
  for (const p of i.pairs) {
    const spec = i.provenance.verifySend({
      chunk_text: p.chunk_text,
      quote: p.quote,
      fields: p.fields as Record<string, string>,
      ...(p.source_subject !== undefined ? { source_subject: p.source_subject } : {}),
    });
    if (spec === null)
      throw new KwError('E_REAL_CORPUS_GATE', { reason: 'synth_prescan_not_member' });
    const asm = i.provenance.gate.assemble(spec, {
      purpose: 'verify',
      call_id: 'prescan',
      attempt: 1,
      nonce: Object.freeze({}),
    });
    if (!asm.ok) throw new KwError('E_REAL_CORPUS_GATE', { reason: 'synth_prescan_assemble' });
    const label = `synthetic-pair:${sha256Hex(p.id).slice(0, 16)}`;
    scanLabeled(scanner, [
      { label, text: asm.system },
      { label, text: asm.user },
      { label, text: `${asm.system}\n${asm.user}` },
    ]);
  }
}
