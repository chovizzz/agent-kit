import { KwError } from '../ports/errors.js';
import type { FieldName, Verdict } from '../ports/types.js';
import { sha256Hex } from '../util/hash.js';
import { isIsoDate } from '../util/utc.js';

/**
 * 语义判定质量对集(CONTRACT §16.6):冻结的合成对集,先核摘要再解析,任何不符 fail-closed(`E_EVAL_JUDGE_PAIRS`)。
 * 本文件只做加载 / 校验 / 判定粒度的纯函数,不调模型。
 */
export const UNSUPPORTED_KINDS = [
  'wrong_entity',
  'wrong_attribute',
  'value_mismatch',
  'negation',
  'draft_proposed',
  'meeting_date_as_effective',
  'supersedes_target',
  'homonym',
] as const;
export const SUPPORTED_KINDS = ['paraphrase', 'explicit_effective', 'dated', 'scoped'] as const;
export type PairKind = (typeof UNSUPPORTED_KINDS)[number] | (typeof SUPPORTED_KINDS)[number];
export type PairLabel = 'supported' | 'unsupported';

export type JudgePair = {
  id: string;
  kind: PairKind;
  label: PairLabel;
  chunk_text: string;
  quote: string;
  fields: Partial<Record<FieldName, string>>;
  expected: Partial<Record<FieldName, Verdict>>;
};

export type Freeze = {
  pairs_sha256: string;
  dev_sha256: string;
  thresholds: { unsupported_recall_min: number; supported_false_reject_max: number };
  judge_prompt_version: string;
  frozen_at: string;
};

const FIELD_NAMES: readonly string[] = [
  'entity',
  'attribute',
  'statement',
  'value',
  'effective',
  'effective_date',
  'scope',
  'supersedes_target',
];
const VERDICTS: readonly string[] = ['supported', 'unsupported', 'partial'];
const KINDS: readonly string[] = [...UNSUPPORTED_KINDS, ...SUPPORTED_KINDS];
const HEX64 = /^[0-9a-f]{64}$/;

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const bad = (reason: string): never => {
  throw new KwError('E_EVAL_JUDGE_PAIRS', { reason });
};

/** 摘要文件(每行 `<hex>  <文件名>`)里取某文件名的摘要;缺失 / 格式不符抛错。 */
export function digestOf(digestFile: string, name: string): string {
  for (const line of digestFile.split('\n')) {
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (m !== null && m[2] === name) return m[1] as string;
  }
  return bad(`digest_missing:${name}`);
}

/** 一对被判「不支持」= 任一被要求字段非 `supported`(`partial` 视同不支持,§5.4);缺字段 = 不支持。 */
export function pairRejected(
  fields: Partial<Record<FieldName, string>>,
  verdicts: Partial<Record<FieldName, Verdict>>,
): boolean {
  return (Object.keys(fields) as FieldName[]).some((k) => verdicts[k] !== 'supported');
}

/**
 * 解析并校验一个对集(pairs.json / dev.json):摘要先行,不符不读;逐对严格形状;
 * label 必须与 expected 一致;引文必须是块文本的子串;id 唯一。
 */
export function parsePairs(bytes: Uint8Array, expectedSha256: string): JudgePair[] {
  if (!HEX64.test(expectedSha256) || sha256Hex(bytes) !== expectedSha256) bad('digest');
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return bad('not_json');
  }
  if (!Array.isArray(j)) return bad('shape');
  const ids = new Set<string>();
  return j.map((raw: unknown, i): JudgePair => {
    const at = `pair[${i}]`;
    if (!isObj(raw)) return bad(`${at}:shape`);
    const keys = Object.keys(raw).sort().join();
    if (keys !== 'chunk_text,expected,fields,id,kind,label,quote') return bad(`${at}:keys`);
    const { id, kind, label, chunk_text, quote, fields, expected } = raw;
    if (typeof id !== 'string' || id === '' || ids.has(id)) return bad(`${at}:id`);
    ids.add(id);
    if (typeof kind !== 'string' || !KINDS.includes(kind)) return bad(`${id}:kind`);
    if (label !== 'supported' && label !== 'unsupported') return bad(`${id}:label`);
    if (typeof chunk_text !== 'string' || typeof quote !== 'string' || quote === '')
      return bad(`${id}:text`);
    if (!chunk_text.includes(quote)) return bad(`${id}:quote_not_in_chunk`);
    if (!isObj(fields) || !isObj(expected)) return bad(`${id}:fields`);
    const fk = Object.keys(fields).sort();
    if (fk.length === 0 || fk.join() !== Object.keys(expected).sort().join())
      return bad(`${id}:fields_expected_keys`);
    for (const k of fk) {
      if (!FIELD_NAMES.includes(k) || typeof fields[k] !== 'string' || fields[k] === '')
        return bad(`${id}:field:${k}`);
      const v = expected[k];
      if (typeof v !== 'string' || !VERDICTS.includes(v)) return bad(`${id}:verdict:${k}`);
    }
    const anyBad = fk.some((k) => expected[k] !== 'supported');
    if ((label === 'unsupported') !== anyBad) return bad(`${id}:label_expected_mismatch`);
    if ((label === 'unsupported') !== (UNSUPPORTED_KINDS as readonly string[]).includes(kind))
      return bad(`${id}:kind_label`);
    return {
      id,
      kind: kind as PairKind,
      label,
      chunk_text,
      quote,
      fields: fields as JudgePair['fields'],
      expected: expected as JudgePair['expected'],
    };
  });
}

/** 契约 §16.6 冻结测试集的规模:unsupported 28、supported 20(质量门的分母不由输入文件决定)。 */
export const CONTRACT_TEST_SET_SCALE = { unsupported: 28, supported: 20 } as const;

/** 测试集必须恰为契约规模;自洽但缩水 / 倾斜的对集 -> E_EVAL_JUDGE_PAIRS(在构造适配器之前)。 */
export function assertContractScale(pairs: readonly JudgePair[]): void {
  const u = pairs.filter((p) => p.label === 'unsupported').length;
  const s = pairs.length - u;
  // MUTATION-ANCHOR: M-QG-PAIR-SCALE
  if (u !== CONTRACT_TEST_SET_SCALE.unsupported || s !== CONTRACT_TEST_SET_SCALE.supported)
    bad('pair_scale');
}

/** 契约 §16.6 的放行线(冻结):召回 >= 0.9、误拒 <= 0.2。运行时核对,不只信 FREEZE.json。 */
export const CONTRACT_THRESHOLDS = {
  unsupported_recall_min: 0.9,
  supported_false_reject_max: 0.2,
} as const;

/** 解析 FREEZE.json(文件输入:未知键 / 形状错误 / 阈值越界 -> 拒绝)。 */
export function parseFreeze(bytes: Uint8Array): Freeze {
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return bad('freeze_not_json');
  }
  if (!isObj(j)) return bad('freeze_shape');
  if (
    Object.keys(j).sort().join() !==
    'dev_sha256,frozen_at,judge_prompt_version,pairs_sha256,thresholds'
  )
    return bad('freeze_keys');
  const t = j['thresholds'];
  if (
    !isObj(t) ||
    Object.keys(t).sort().join() !== 'supported_false_reject_max,unsupported_recall_min'
  )
    return bad('freeze_thresholds');
  const r = t['unsupported_recall_min'];
  const f = t['supported_false_reject_max'];
  if (typeof r !== 'number' || typeof f !== 'number' || !(r > 0 && r <= 1) || !(f >= 0 && f < 1))
    return bad('freeze_threshold_range');
  // 放行线以契约 §16.6 为准,不信冻结文件自带的数值:只改阈值不改对集,摘要仍然匹配
  // MUTATION-ANCHOR: M-QG-FREEZE-CONTRACT-THRESHOLDS
  if (
    r !== CONTRACT_THRESHOLDS.unsupported_recall_min ||
    f !== CONTRACT_THRESHOLDS.supported_false_reject_max
  )
    return bad('freeze_threshold_contract');
  const p = j['pairs_sha256'];
  const d = j['dev_sha256'];
  if (typeof p !== 'string' || !HEX64.test(p) || typeof d !== 'string' || !HEX64.test(d))
    return bad('freeze_digest');
  const v = j['judge_prompt_version'];
  const at = j['frozen_at'];
  if (typeof v !== 'string' || v === '' || typeof at !== 'string' || !isIsoDate(at))
    return bad('freeze_meta');
  return {
    pairs_sha256: p,
    dev_sha256: d,
    thresholds: { unsupported_recall_min: r, supported_false_reject_max: f },
    judge_prompt_version: v,
    frozen_at: at,
  };
}
