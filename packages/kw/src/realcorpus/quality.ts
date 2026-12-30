/**
 * 判定质量前置(CONTRACT §19.5):真语料 build / eval 的硬前置。
 * 登记键 `egress.real_corpus.judge_quality_report` 的 {path, sha256, tool_version, prompt_version};报告缺失 / 摘要不符 / 形状或阈值不过 /
 * 工具与提示词版本不符 / **判定器身份(adapter、model、wire_version、endpoint_origin_sha256)不等于本次运行** -> `judge_quality_missing{part}`。
 * `verifyQualityReport` 的形状与阈值校验原样沿用,身份绑定是其**之外**新增的比较。
 */
import type { RealCorpusCfg } from '../config/real-corpus.js';
import { qualityIdentityMismatch, verifyQualityReport } from '../eval/judge-quality.js';
import type { JudgerIdentity } from '../eval/judge-quality.js';
import type { Freeze } from '../eval/judge-pairs.js';
import { KwError } from '../ports/errors.js';
import { decodeStrict, sha256Hex } from '../util/hash.js';
import type { ControlRead } from './locations.js';

export type QualityInputs = {
  /** §16.6 冻结对集与计数(调用方从受控的对集加载,不取报告自带)。 */
  freeze: Freeze;
  counts: { n_unsupported: number; n_supported: number };
  /** 本次运行的判定器身份;`wire_version` 取自 §19.11 的编解码选择器。 */
  identity: JudgerIdentity & { tool_version: string };
  /**
   * 判定器在「没有 / 有主体声明」(§29)时各用哪一版提示词(取自判定器定义,不取登记 / 冻结 / 报告自带)。
   * 两版都给,由闸按自己的配置快照选:装配不能替闸说本次是哪一种。
   */
  prompt_versions: { readonly plain: string; readonly subject: string };
};

export const REPORT_MAX = 256 * 1024;
const missing = (part: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', { reason: 'judge_quality_missing', part });

export function assertQualityPrerequisite(
  read: ControlRead,
  entry: RealCorpusCfg['judge_quality_report'],
  q: QualityInputs,
  /** 闸入口快照里的配置有没有主体声明。 */
  declaresSubject: boolean,
): void {
  // 对集在过闸之前按当时的配置选;闸用的是稍后的快照。冻结对集的版本必须是快照要求的那一版
  // MUTATION-ANCHOR: M-SUBJ-QUALITY-SNAPSHOT(恒取 plain -> 选完对集之后才补上声明的配置拿 v1 报告过闸)
  const current = declaresSubject ? q.prompt_versions.subject : q.prompt_versions.plain;
  // MUTATION-ANCHOR: M-QG-PROMPT-CURRENT(只比登记与冻结、不比当前判定器 -> 升级提示词后旧 PASS 仍放行)
  if (q.freeze.judge_prompt_version !== current) throw missing('prompt_version');
  if (!read.ok) throw missing(read.why === 'missing' ? 'file' : 'unreadable');
  const bytes = read.bytes;
  if (sha256Hex(bytes) !== entry.sha256) throw missing('digest');
  let report: unknown;
  try {
    report = JSON.parse(decodeStrict(bytes));
  } catch {
    throw missing('shape');
  }
  const v = verifyQualityReport(report, q.freeze, q.counts);
  if (!v.ok) throw missing('verdict');
  // MUTATION-ANCHOR: M-QG-IDENTITY-BOUND-GATE(身份比较被跳过 -> 只换协议 / 模型 / 端点的旧 PASS 放行)
  if (qualityIdentityMismatch(report, q.identity).length > 0) throw missing('identity');
  if (entry.tool_version !== q.identity.tool_version) throw missing('tool_version');
  if (entry.prompt_version !== current) throw missing('prompt_version');
}
