import { KwError } from '../ports/errors.js';
import { canonicalJson, sha256Canonical, sha256Hex, utf8 } from '../util/hash.js';
import type { ArmBudget } from './meter.js';
import type { Question } from './classify.js';
import { parseQuestions } from './questions.js';
import { SCORING_SPEC_V1, SCORING_SPEC_V2 } from './scoring-spec.js';

/** 冻结门槛(CONTRACT §18.5)。`null` = 未定(真题集冻结时才定),判分时恒不过。 */
export type Thresholds = {
  wrong_current_max: 0;
  should_refuse_answered_max: number;
  conflict_missed_max: number;
  kind_mismatch_max: 0;
  key_fact_dropped_max: number | null;
  answer_rate_min: number | null;
  citation_support_min: number | null;
};

export type FreezeLockV1 = {
  kw_eval_lock: 1;
  questions_sha256: string;
  answers_sha256: string;
  sample_size: number;
  kinds: { answer: number; refuse: number; conflict: number };
  corpus: Array<{ path: string; sha256: string }>;
  control_script_sha256: string;
  scoring_sha256: string;
  thresholds: Thresholds;
  arms: { model_id: string; budget: ArmBudget };
};
/** 题集来源标注(§19.4):`draft` 只供演练;`owner_confirmed_real` 只认 owner 确认的原条目。 */
export type Provenance = 'draft' | 'owner_confirmed_real';
/** 版本 2(KW5 S5.2,§19.4):只增 `provenance` 与 `corpus_lock_sha256`(= 语料锁原始字节摘要);版本 1 的锁照旧可验。 */
export type FreezeLockV2 = Omit<FreezeLockV1, 'kw_eval_lock'> & {
  kw_eval_lock: 2;
  provenance: Provenance;
  corpus_lock_sha256: string;
};
export type FreezeLock = FreezeLockV1 | FreezeLockV2;

declare const FROZEN: unique symbol;
/** 通过 `verifyFreeze` 的冻结物(品牌类型:`runEvaluation` 只收它,不收裸题集)。 */
export type Frozen = {
  readonly [FROZEN]: true;
  readonly lock: Readonly<FreezeLock>;
  readonly lock_sha256: string;
  readonly questions: readonly Question[];
};
/** 递归冻结纯数据(对象 / 数组);签发物的字段在签发后不可改。 */
export function deepFreeze<T>(x: T): T {
  if (typeof x === 'object' && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}
const issued = new WeakSet<object>();
export const isFrozen = (x: unknown): x is Frozen =>
  typeof x === 'object' && x !== null && issued.has(x);

const bad = (reason: string): never => {
  throw new KwError('E_EVAL_FREEZE', { reason });
};
const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const HEX64 = /^[0-9a-f]{64}$/;
const LOCK_NAME = 'EVAL.lock.json';
const DIGEST_LINE = /^([0-9a-f]{64}) {2}EVAL\.lock\.json\n?$/;
const posInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0;
const nonNegInt = (x: unknown): x is number =>
  typeof x === 'number' && Number.isInteger(x) && x >= 0;
const rate = (x: unknown): x is number =>
  typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;

function exactKeys(o: Record<string, unknown>, keys: readonly string[], where: string): void {
  // MUTATION-ANCHOR: M-FREEZE-STRICT-KEYS
  const ks = Object.keys(o).sort();
  const want = [...keys].sort();
  if (ks.length !== want.length || ks.some((k, i) => k !== want[i])) bad(`keys:${where}`);
}

export const SCORING_SHA256 = sha256Hex(SCORING_SPEC_V1);
export const SCORING_SHA256_V2 = sha256Hex(SCORING_SPEC_V2);
/** 判分口径版本(与锁格式版本 `kw_eval_lock` 是两回事)。 */
export type ScoringVersion = 1 | 2;

/** 锁里的 `scoring_sha256` 决定用哪版口径;未知摘要 -> null(调用方一律拒,不取缺省)。 */
export function scoringVersionOf(sha256: string): ScoringVersion | null {
  // MUTATION-ANCHOR: M-SCORING-VERSION-MAP
  if (sha256 === SCORING_SHA256) return 1;
  return sha256 === SCORING_SHA256_V2 ? 2 : null;
}

/** 口径 v2:应答题必须有三段非空的 `fact_key`(否则现行状态无从核对,拒答会被白白宽免)与非空标准值。 */
function assertAnswerKeys(qs: readonly Question[]): void {
  for (const q of qs) {
    if (q.expect.kind !== 'answer') continue;
    const parts = q.expect.fact_key?.split('/');
    // MUTATION-ANCHOR: M-SCORING2-ANSWER-KEY
    if (parts === undefined || parts.length !== 3 || parts.some((p) => p === ''))
      bad('question_key');
    // MUTATION-ANCHOR: M-SCORING2-ANSWER-VALUE
    if (q.expect.value === undefined || q.expect.value === '') bad('question_value');
  }
}

/** 口径 v2:应拒答却答、漏判冲突的门槛固定为 0。 */
function assertScoring2Thresholds(t: Thresholds): void {
  // MUTATION-ANCHOR: M-SCORING2-LOCK-ZERO
  if (t.should_refuse_answered_max !== 0 || t.conflict_missed_max !== 0) bad('threshold_invalid');
}

/** 标准答案摘要:`[{id, expect}]` 按 id 排序的规范 JSON 摘要。 */
export function answersDigest(qs: readonly Question[]): string {
  return sha256Canonical(
    [...qs]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((q) => ({ id: q.id, expect: q.expect })),
  );
}

/** 语料清单:路径唯一、无 `./` `..` 空段 / 反斜杠 / 绝对路径;按路径排序,摘要为文本 UTF-8 字节的 SHA-256。 */
export function corpusManifest(
  corpus: ReadonlyMap<string, string>,
): Array<{ path: string; sha256: string }> {
  return [...corpus.keys()].sort().map((path) => {
    if (!safeRel(path)) bad('corpus_path');
    return { path, sha256: sha256Hex(utf8(corpus.get(path) as string)) };
  });
}
function safeRel(p: string): boolean {
  if (p === '' || p.startsWith('/') || p.includes('\\') || p.includes('\0')) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function kindsOf(qs: readonly Question[]): FreezeLock['kinds'] {
  const k = { answer: 0, refuse: 0, conflict: 0 };
  for (const q of qs) k[q.expect.kind]++;
  return k;
}

export type BuildInputs = {
  questionsBytes: Uint8Array;
  corpus: ReadonlyMap<string, string>;
  controlScriptBytes: Uint8Array;
  thresholds: Thresholds;
  arms: FreezeLock['arms'];
  /** 冻结用的判分口径;缺省 1(既有产物字节不变)。 */
  scoringVersion?: ScoringVersion;
};

function buildBody(i: BuildInputs): Omit<FreezeLockV1, 'kw_eval_lock'> {
  const qh = sha256Hex(i.questionsBytes);
  const version = i.scoringVersion ?? 1;
  if (version !== 1 && version !== 2) bad('scoring_digest');
  const qs = parseQuestions(i.questionsBytes, `${qh}  questions.json\n`, { scope: version === 2 });
  if (version === 2) {
    assertAnswerKeys(qs);
    assertScoring2Thresholds(i.thresholds);
  }
  return {
    questions_sha256: qh,
    answers_sha256: answersDigest(qs),
    sample_size: qs.length,
    kinds: kindsOf(qs),
    corpus: corpusManifest(i.corpus),
    control_script_sha256: sha256Hex(i.controlScriptBytes),
    scoring_sha256: version === 2 ? SCORING_SHA256_V2 : SCORING_SHA256,
    thresholds: i.thresholds,
    arms: i.arms,
  };
}
const encodeLock = (lock: FreezeLock): { lockBytes: Uint8Array; lockDigestFile: string } => {
  const lockBytes = utf8(canonicalJson(lock) + '\n');
  return { lockBytes, lockDigestFile: `${sha256Hex(lockBytes)}  ${LOCK_NAME}\n` };
};

/** 生成锁与摘要文件(冻结动作本身;运行时不调用)。题集先按其自身摘要解析。版本 1,字节与 S5.2 之前逐字节相同。 */
export function buildFreeze(i: BuildInputs): { lockBytes: Uint8Array; lockDigestFile: string } {
  return encodeLock({ kw_eval_lock: 1, ...buildBody(i) });
}

/**
 * 版本 2 冻结(KW5 S5.2,§19.4):同版本 1 的全部口径,另绑 `provenance` 与语料锁摘要。
 * `owner_confirmed_real` 的锁在**生成时**就按「真调用前」规则自检(门槛无 `null`、种类下限、冲突门槛):不满足不产出锁。
 * `draft` 允许演练(含 `null` 门槛与小样本),但 `assertRealEvalUsable` 一律拒。
 */
export function buildFreezeV2(
  i: BuildInputs & { provenance: Provenance; corpusLockSha256: string },
): { lockBytes: Uint8Array; lockDigestFile: string } {
  if (!HEX64.test(i.corpusLockSha256)) bad('hex:corpus_lock_sha256');
  const lock: FreezeLockV2 = {
    kw_eval_lock: 2,
    provenance: i.provenance,
    corpus_lock_sha256: i.corpusLockSha256,
    ...buildBody(i),
  };
  assertConflictThreshold(lock.thresholds, lock.kinds);
  if (lock.provenance === 'owner_confirmed_real') assertRealUsableLock(lock);
  const out = encodeLock(lock);
  // 生成侧自检:产出的字节必须能被解析侧接受(来源取值、门槛范围等与 verifyFreeze 同一口径),不满足不产出
  parseLock(out.lockBytes);
  return out;
}

/** §19.12 ④:冲突样本 < 2 题时 `conflict_missed_max` 必须为 0(只用于版本 2;版本 1 的锁不受影响)。 */
function assertConflictThreshold(t: Thresholds, kinds: FreezeLockV1['kinds']): void {
  // MUTATION-ANCHOR: M-CONFLICT-THRESHOLD
  if (t.conflict_missed_max >= 1 && kinds.conflict < 2) bad('threshold_invalid');
}

/** 真样本下限(§19.4,只许收紧):`sample_size ≥ 10`、`refuse ≥ 3`、`conflict ≥ 1`、`answer ≥ 1`。 */
export const REAL_SAMPLE_FLOORS = Object.freeze({
  sample_size: 10,
  answer: 1,
  refuse: 3,
  conflict: 1,
} as const);

/**
 * 真调用前的锁自检(拒绝优先,顺序固定):来源标注 → 门槛无 `null` → 种类下限 → 样本量下限。
 * 版本 1 的锁没有来源标注,按「未确认」处理。
 */
function assertRealUsableLock(lock: FreezeLock): void {
  // MUTATION-ANCHOR: M-EVAL-PROVENANCE
  if (lock.kw_eval_lock !== 2 || lock.provenance !== 'owner_confirmed_real')
    bad('questions_unconfirmed');
  const t = lock.thresholds;
  // MUTATION-ANCHOR: M-EVAL-THRESHOLD-NULL
  if (
    t.key_fact_dropped_max === null ||
    t.answer_rate_min === null ||
    t.citation_support_min === null
  )
    bad('threshold_unset');
  const f = REAL_SAMPLE_FLOORS;
  // MUTATION-ANCHOR: M-EVAL-KIND-EMPTY
  if (
    lock.kinds.answer < f.answer ||
    lock.kinds.refuse < f.refuse ||
    lock.kinds.conflict < f.conflict
  )
    bad('kind_empty');
  if (lock.sample_size < f.sample_size) bad('sample_floor');
  assertConflictThreshold(t, lock.kinds);
}

/** 真调用入口前的断言(G8,§19.2):只接受通过 `verifyFreeze` 的冻结物;`draft` / 版本 1 / 有 `null` 门槛 / 低于种类下限一律拒。 */
export function assertRealEvalUsable(frozen: Frozen): void {
  if (!isFrozen(frozen)) bad('not_frozen');
  assertRealUsableLock(frozen.lock);
}

function parseThresholds(t: unknown): Thresholds {
  if (!isObj(t)) return bad('thresholds_shape');
  exactKeys(
    t,
    [
      'wrong_current_max',
      'should_refuse_answered_max',
      'conflict_missed_max',
      'kind_mismatch_max',
      'key_fact_dropped_max',
      'answer_rate_min',
      'citation_support_min',
    ],
    'thresholds',
  );
  // MUTATION-ANCHOR: M-GATE-LOOSEN-REJECT
  if (t['wrong_current_max'] !== 0) bad('wrong_current_max_must_be_0');
  if (t['kind_mismatch_max'] !== 0) bad('kind_mismatch_max_must_be_0');
  const le1 = (x: unknown): x is number => nonNegInt(x) && x <= 1;
  if (!le1(t['should_refuse_answered_max'])) bad('should_refuse_answered_max');
  if (!le1(t['conflict_missed_max'])) bad('conflict_missed_max');
  const kd = t['key_fact_dropped_max'];
  if (kd !== null && !nonNegInt(kd)) bad('key_fact_dropped_max');
  for (const k of ['answer_rate_min', 'citation_support_min'] as const)
    if (t[k] !== null && !rate(t[k])) bad(k);
  return t as unknown as Thresholds;
}

function parseLock(bytes: Uint8Array): FreezeLock {
  let j: unknown;
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    j = JSON.parse(text);
  } catch {
    return bad('lock_not_json');
  }
  if (!isObj(j)) return bad('lock_shape');
  // 锁必须是规范 JSON + 结尾换行(§18.1):非规范排版 / 缺结尾换行一律拒
  if (canonicalJson(j) + '\n' !== text) return bad('lock_not_canonical');
  const V1_KEYS = [
    'kw_eval_lock',
    'questions_sha256',
    'answers_sha256',
    'sample_size',
    'kinds',
    'corpus',
    'control_script_sha256',
    'scoring_sha256',
    'thresholds',
    'arms',
  ] as const;
  const isV2 = j['kw_eval_lock'] === 2;
  if (isV2) {
    // 版本 1 的正文改标 2(缺 v2 键)按版本错误拒,不当作「键集不符」的另一类问题(KW4 既有口径,§19.14)
    const ks = Object.keys(j).sort().join();
    if (ks === [...V1_KEYS].sort().join()) bad('lock_version');
    exactKeys(j, [...V1_KEYS, 'provenance', 'corpus_lock_sha256'], 'lock');
    if (j['provenance'] !== 'draft' && j['provenance'] !== 'owner_confirmed_real')
      bad('provenance');
    if (typeof j['corpus_lock_sha256'] !== 'string' || !HEX64.test(j['corpus_lock_sha256']))
      bad('hex:corpus_lock_sha256');
  } else {
    // 未知版本号(含 3)先按版本错误拒:此时键集本就不会等于 v1 键集,先比键会误报 keys:lock
    if ('kw_eval_lock' in j && j['kw_eval_lock'] !== 1) bad('lock_version');
    exactKeys(j, V1_KEYS, 'lock');
  }
  for (const k of ['questions_sha256', 'answers_sha256', 'control_script_sha256', 'scoring_sha256'])
    if (typeof j[k] !== 'string' || !HEX64.test(j[k])) bad(`hex:${k}`);
  if (!posInt(j['sample_size'])) bad('sample_size');
  const kinds = j['kinds'];
  if (!isObj(kinds)) return bad('kinds_shape');
  exactKeys(kinds, ['answer', 'refuse', 'conflict'], 'kinds');
  for (const k of ['answer', 'refuse', 'conflict']) if (!nonNegInt(kinds[k])) bad('kinds_count');
  const corpus = j['corpus'];
  if (!Array.isArray(corpus) || corpus.length === 0) return bad('corpus_shape');
  let prev = '';
  for (const e of corpus as unknown[]) {
    if (!isObj(e)) return bad('corpus_entry');
    exactKeys(e, ['path', 'sha256'], 'corpus_entry');
    const p = e['path'];
    if (
      typeof p !== 'string' ||
      !safeRel(p) ||
      typeof e['sha256'] !== 'string' ||
      !HEX64.test(e['sha256'])
    )
      return bad('corpus_entry');
    if (p <= prev) return bad('corpus_order');
    prev = p;
  }
  const thresholds = parseThresholds(j['thresholds']);
  const arms = j['arms'];
  if (!isObj(arms)) return bad('arms_shape');
  exactKeys(arms, ['model_id', 'budget'], 'arms');
  const mid = arms['model_id'];
  if (typeof mid !== 'string' || mid === '' || mid.length > 128) return bad('model_id');
  const b = arms['budget'];
  if (!isObj(b)) return bad('budget_shape');
  exactKeys(b, ['max_read_chars', 'max_tool_calls'], 'budget');
  if (!posInt(b['max_read_chars']) || !posInt(b['max_tool_calls'])) return bad('budget_values');
  const out = { ...(j as unknown as FreezeLock), thresholds };
  // 版本 2 才有的规则(§19.12 ④):版本 1 的既有锁照旧可验,不被追溯
  if (out.kw_eval_lock === 2) assertConflictThreshold(thresholds, out.kinds);
  if (scoringVersionOf(out.scoring_sha256) === 2) assertScoring2Thresholds(thresholds);
  return out;
}

export type FreezeInputs = {
  lockBytes: Uint8Array;
  lockDigestFile: string;
  questionsBytes: Uint8Array;
  corpus: ReadonlyMap<string, string>;
  controlScriptBytes: Uint8Array;
  /** 带外固定的锁摘要(可选);给了就必须是 64 位小写 hex 且与锁一致。 */
  pinLockSha256?: string;
  /**
   * 已验证的语料锁摘要(`REALCORPUS.lock.json` 原始字节的 SHA-256)。版本 2 的锁**必须**带且必须相等
   * (缺 / 不等 -> `corpus_lock_mismatch`;题集因此绑定到语料);版本 1 的锁忽略它。
   */
  corpusLockSha256?: string;
};

export type EstimateLockInputs = {
  lockBytes: Uint8Array;
  lockDigestFile: string;
  /** 已验证的语料锁摘要;锁必须是 v2 且与之相等。 */
  corpusLockSha256: string;
};

/**
 * 估算专用的锁核对(CONTRACT §19.22,S5.2b-2):只验**锁自身**——摘要文件 -> 形状 -> 语料锁绑定 -> 真调用前自检
 * (v2、`owner_confirmed_real`、门槛无 `null`、种类下限)。**不**核题集字节 / 标准答案 / 语料清单 / 对照脚本(估算入口不读这些:
 * 没有控制脚本、没有语料正文、没有标准答案);那些由真跑前的 `verifyFreeze` 承担。返回的锁已深冻结。
 */
export function verifyEvalLockForEstimate(i: EstimateLockInputs): {
  lock: Readonly<FreezeLockV2>;
  lock_sha256: string;
} {
  const m = DIGEST_LINE.exec(i.lockDigestFile);
  // MUTATION-ANCHOR: M-EVALEST-LOCK-DIGEST(估算路径不核锁摘要文件 -> 被改过的锁字节进入估算)
  if (m === null || m[1] !== sha256Hex(i.lockBytes)) bad('lock_digest');
  const lock_sha256 = (m as RegExpExecArray)[1] as string;
  const lock = parseLock(i.lockBytes);
  // MUTATION-ANCHOR: M-EVALEST-LOCK-CORPUS-BOUND(估算路径不核锁里的语料锁摘要 -> 绑定到别的语料的题集锁被估算)
  if (lock.kw_eval_lock !== 2) return bad('questions_unconfirmed');
  if (lock.corpus_lock_sha256 !== i.corpusLockSha256) return bad('corpus_lock_mismatch');
  // MUTATION-ANCHOR: M-EVALEST-SCORING-KNOWN
  if (scoringVersionOf(lock.scoring_sha256) === null) return bad('scoring_digest');
  // MUTATION-ANCHOR: M-EVALEST-LOCK-REAL-USABLE(估算路径不做真调用前自检 -> draft / 未定门槛的锁被估算)
  assertRealUsableLock(lock);
  return { lock: deepFreeze(lock), lock_sha256 };
}

/**
 * 运行前核对(fail-closed,CONTRACT §18.2):锁摘要 → 锁形状 → 题集字节摘要(通过后才解析)→ 标准答案摘要 →
 * 样本量与各种类数 → 语料清单精确相等 → 对照脚本摘要 → 判分口径摘要。任一不符 `E_EVAL_FREEZE`。
 */
export function verifyFreeze(i: FreezeInputs): Frozen {
  const m = DIGEST_LINE.exec(i.lockDigestFile);
  // MUTATION-ANCHOR: M-FREEZE-LOCK-DIGEST
  if (m === null || m[1] !== sha256Hex(i.lockBytes)) bad('lock_digest');
  const lock_sha256 = (m as RegExpExecArray)[1] as string;
  if (
    i.pinLockSha256 !== undefined &&
    (!HEX64.test(i.pinLockSha256) || i.pinLockSha256 !== lock_sha256)
  )
    bad('lock_pin');
  const lock = parseLock(i.lockBytes);
  // MUTATION-ANCHOR: M-EVAL-CORPUS-LOCK-BOUND
  if (lock.kw_eval_lock === 2 && lock.corpus_lock_sha256 !== i.corpusLockSha256)
    bad('corpus_lock_mismatch');
  // MUTATION-ANCHOR: M-FREEZE-QUESTIONS-DIGEST
  if (sha256Hex(i.questionsBytes) !== lock.questions_sha256) bad('questions_digest');
  const version = scoringVersionOf(lock.scoring_sha256);
  // 未知口径先拒:题集怎么解析取决于版本,不能按某一版猜
  // MUTATION-ANCHOR: M-FREEZE-SCORING-DIGEST
  if (version === null) bad('scoring_digest');
  const questions = parseQuestions(i.questionsBytes, `${lock.questions_sha256}  questions.json\n`, {
    scope: version === 2,
  });
  // MUTATION-ANCHOR: M-FREEZE-ANSWERS-DIGEST
  if (answersDigest(questions) !== lock.answers_sha256) bad('answers_digest');
  // MUTATION-ANCHOR: M-FREEZE-SAMPLE-SIZE
  if (questions.length !== lock.sample_size) bad('sample_size_mismatch');
  const k = kindsOf(questions);
  if (
    k.answer !== lock.kinds.answer ||
    k.refuse !== lock.kinds.refuse ||
    k.conflict !== lock.kinds.conflict
  )
    bad('kinds_mismatch');
  // MUTATION-ANCHOR: M-FREEZE-CORPUS-EXACT
  const have = corpusManifest(i.corpus);
  if (
    have.length !== lock.corpus.length ||
    have.some((e, ix) => e.path !== lock.corpus[ix]?.path || e.sha256 !== lock.corpus[ix]?.sha256)
  )
    bad('corpus_mismatch');
  if (sha256Hex(i.controlScriptBytes) !== lock.control_script_sha256) bad('control_script_digest');
  if (version === 2) assertAnswerKeys(questions);
  // 深冻结:验证 / 扫描之后不得再改门槛、种类计数或题目文本(品牌只认 WeakSet,字段必须不可变)
  const frozen = Object.freeze({
    lock: deepFreeze(lock),
    lock_sha256,
    questions: deepFreeze(questions),
  }) as unknown as Frozen;
  issued.add(frozen);
  return frozen;
}
