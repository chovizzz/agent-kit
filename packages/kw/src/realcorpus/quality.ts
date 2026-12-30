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
  /** 本次运行的判定器实际使用的提示词版本(取自判定器定义,不取登记 / 冻结 / 报告自带)。 */
  current_prompt_version: string;
  /** 选对集与提示词版本时,配置里至少一个来源声明了主体(§29)。闸用自己的配置快照再核一次,见 `gate.ts`。 */
  declares_subject?: true;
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
  // 质量输入在过闸之前按当时的配置选;闸用的是稍后的快照。两者对「有没有声明」的回答必须相同
  // MUTATION-ANCHOR: M-SUBJ-QUALITY-SNAPSHOT(去掉 -> 选完对集之后才补上声明的配置拿 v1 报告过闸)
  if ((q.declares_subject === true) !== declaresSubject) throw missing('prompt_version');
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
  // MUTATION-ANCHOR: M-QG-PROMPT-CURRENT(只比登记与冻结、不比当前判定器 -> 升级提示词后旧 PASS 仍放行)
  if (
    entry.prompt_version !== q.freeze.judge_prompt_version ||
    q.freeze.judge_prompt_version !== q.current_prompt_version
  )
    throw missing('prompt_version');
}
