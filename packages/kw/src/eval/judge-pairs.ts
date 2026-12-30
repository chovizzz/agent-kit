import { KwError } from '../ports/errors.js';
import type { FieldName, JudgeRequest, SourceSubject, Verdict } from '../ports/types.js';
import { sha256Hex } from '../util/hash.js';
import { isSourceSubject } from '../util/source-subject.js';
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
/**
 * 只在主体对集(CONTRACT §29)里出现的种类,与上面两份分开:原对集的种类与条数要求不变。
 * 不支持的三种都是「真引文挂到声明的主体上」:事实属于文中另一个具名实体(含具名的依赖与部件)、属于没有名字的部件 / 依赖 / 供应方、或来自示例。
 */
export const SUBJECT_UNSUPPORTED_KINDS = [
  'subject_other_entity',
  'subject_component',
  'subject_example',
] as const;
/** 文中没有别的实体、事实讲的就是声明的主体;文中具名的另一个实体(实体字段就是它),声明不影响结论。 */
export const SUBJECT_SUPPORTED_KINDS = ['subject_unnamed', 'subject_named_other'] as const;
export type PairKind =
  | (typeof UNSUPPORTED_KINDS)[number]
  | (typeof SUPPORTED_KINDS)[number]
  | (typeof SUBJECT_UNSUPPORTED_KINDS)[number]
  | (typeof SUBJECT_SUPPORTED_KINDS)[number];
export type PairLabel = 'supported' | 'unsupported';

export type JudgePair = {
  id: string;
  kind: PairKind;
  label: PairLabel;
  chunk_text: string;
  quote: string;
  fields: Partial<Record<FieldName, string>>;
  expected: Partial<Record<FieldName, Verdict>>;
  /** 只有主体对集带:专项种类必带;沿用的原种类可以不带(同一构建里没有声明的来源发的就是这种请求)。 */
  source_subject?: SourceSubject;
};

/** 一对的判定请求:估算、预扫描、发送、评分都从这里取,声明不会在某一处漏掉。 */
export function pairRequestOf(p: JudgePair): JudgeRequest {
  return {
    chunk_text: p.chunk_text,
    quote: p.quote,
    fields: p.fields,
    // MUTATION-ANCHOR: M-SUBJ-PAIR-REQUEST(不带 -> 主体对集按没有声明的请求评分,报告证明不了主体判定)
    ...(p.source_subject !== undefined ? { source_subject: p.source_subject } : {}),
  };
}

/** 对集是不是主体对集(加载时已核:原对集不得带声明,主体对集的专项种类必带)。 */
export function pairsDeclareSubject(pairs: readonly JudgePair[]): boolean {
  return pairs.some((p) => p.source_subject !== undefined);
}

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
const SUBJECT_KINDS: readonly string[] = [
  ...KINDS,
  ...SUBJECT_UNSUPPORTED_KINDS,
  ...SUBJECT_SUPPORTED_KINDS,
];
const REJECT_KINDS: readonly string[] = [...UNSUPPORTED_KINDS, ...SUBJECT_UNSUPPORTED_KINDS];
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

/** 期望实体不受支持(`partial` 视同不支持,与 {@link pairRejected} 同口径)。评分与构成核对共用,两处认的是同一批对。 */
const entityWrong = (p: JudgePair): boolean =>
  p.expected.entity !== undefined && p.expected.entity !== 'supported';

/**
 * 一对算不算判对了「不支持」。原对集只看整对有没有被拒;主体对集里期望实体不支持的对,还要求**实体字段本身**没有被判支持:
 * 靠误拒别的字段得来的拒绝,证明不了判定器核过归属。
 */
export function pairCaught(p: JudgePair, verdicts: Partial<Record<FieldName, Verdict>>): boolean {
  const entityPair = p.source_subject !== undefined && entityWrong(p);
  // MUTATION-ANCHOR: M-SUBJ-PAIR-ENTITY-SCORED(去掉 -> 接受了错实体、只误拒陈述的判定器照样得满分)
  if (entityPair && verdicts.entity === 'supported') return false;
  return pairRejected(p.fields, verdicts);
}

/**
 * 解析并校验一个对集(pairs.json / dev.json):摘要先行,不符不读;逐对严格形状;
 * label 必须与 expected 一致;引文必须是块文本的子串;id 唯一。`subject` = 主体对集:专项种类必须带合法的声明,原种类可以不带;否则任何一对都不得带。
 */
export function parsePairs(
  bytes: Uint8Array,
  expectedSha256: string,
  subject = false,
): JudgePair[] {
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
    const carries = subject && Object.hasOwn(raw, 'source_subject');
    if (
      keys !== `chunk_text,expected,fields,id,kind,label,quote${carries ? ',source_subject' : ''}`
    )
      return bad(`${at}:keys`);
    const { id, kind, label, chunk_text, quote, fields, expected } = raw;
    if (typeof id !== 'string' || id === '' || ids.has(id)) return bad(`${at}:id`);
    ids.add(id);
    if (typeof kind !== 'string' || !(subject ? SUBJECT_KINDS : KINDS).includes(kind))
      return bad(`${id}:kind`);
    const declared = raw['source_subject'];
    // MUTATION-ANCHOR: M-SUBJ-PAIR-KEYS(专项种类的声明改成可有可无 -> 主体对集里混进没有声明的专项对)
    if ((carries || !KINDS.includes(kind)) && !isSourceSubject(declared))
      return bad(`${id}:source_subject`);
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
    if ((label === 'unsupported') !== REJECT_KINDS.includes(kind)) return bad(`${id}:kind_label`);
    return {
      id,
      kind: kind as PairKind,
      label,
      chunk_text,
      quote,
      fields: fields as JudgePair['fields'],
      expected: expected as JudgePair['expected'],
      ...(isSourceSubject(declared) ? { source_subject: declared } : {}),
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

/**
 * 主体对集的构成(CONTRACT §29 第 10 条):每个专项种类、以及不带声明的那一组,都要多到「整类判错就过不了放行线」。评分按整对计,所以不支持的只数
 * **只有实体错**的对:陈述也错的对,判定器不核实体也能判对,证明不了它核了归属。实体还必须就是声明的主体,否则测的不是「声明能不能替事实作证」。
 * 支持的种类按误拒线算,只数请求里带实体、且期望支持的对:不问实体的对,拒掉所有实体的判定器也能判对。
 */
export function assertSubjectCoverage(pairs: readonly JudgePair[]): void {
  const { unsupported, supported } = CONTRACT_TEST_SET_SCALE;
  const entityOnly = (p: JudgePair): boolean =>
    entityWrong(p) &&
    (Object.keys(p.expected) as FieldName[]).every(
      (k) => (p.expected[k] === 'supported') === (k !== 'entity'),
    );
  // 绑定给键加一层 `k:`;大小写照原样比
  const isDeclared = ({ fields, source_subject: s }: JudgePair): boolean =>
    s !== undefined && [`${s.type}:k:${s.key}`, `${s.type}:${s.key}`].includes(fields.entity ?? '');
  const bare = (label: PairLabel) => (p: JudgePair) =>
    p.source_subject === undefined && p.label === label;
  const needU = (name: string, f: (p: JudgePair) => boolean): void => {
    const left = (unsupported - pairs.filter(f).length) / unsupported;
    if (left >= CONTRACT_THRESHOLDS.unsupported_recall_min) bad(`subject_coverage:${name}`);
  };
  const needS = (name: string, f: (p: JudgePair) => boolean): void => {
    const lost = pairs.filter(f).length / supported;
    if (lost <= CONTRACT_THRESHOLDS.supported_false_reject_max) bad(`subject_coverage:${name}`);
  };
  // MUTATION-ANCHOR: M-SUBJ-PAIR-COVERAGE(去掉 -> 不核实体归属的判定器也能拿到合格报告)
  for (const k of SUBJECT_UNSUPPORTED_KINDS)
    needU(k, (p) => p.kind === k && entityOnly(p) && isDeclared(p));
  for (const k of SUBJECT_SUPPORTED_KINDS)
    needS(k, (p) => p.kind === k && p.expected.entity === 'supported');
  needU('undeclared', bare('unsupported'));
  needS('undeclared', bare('supported'));
}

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
