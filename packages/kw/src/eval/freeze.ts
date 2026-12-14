import { KwError } from '../ports/errors.js';
import { canonicalJson, sha256Canonical, sha256Hex, utf8 } from '../util/hash.js';
import type { ArmBudget } from './meter.js';
import type { Question } from './classify.js';
import { parseQuestions } from './questions.js';
import { SCORING_SPEC_V1 } from './scoring-spec.js';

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

export type FreezeLock = {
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

declare const FROZEN: unique symbol;
/** 通过 `verifyFreeze` 的冻结物(品牌类型:`runEvaluation` 只收它,不收裸题集)。 */
export type Frozen = {
  readonly [FROZEN]: true;
  readonly lock: Readonly<FreezeLock>;
  readonly lock_sha256: string;
  readonly questions: readonly Question[];
};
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
};

/** 生成锁与摘要文件(冻结动作本身;运行时不调用)。题集先按其自身摘要解析。 */
export function buildFreeze(i: BuildInputs): { lockBytes: Uint8Array; lockDigestFile: string } {
  const qh = sha256Hex(i.questionsBytes);
  const qs = parseQuestions(i.questionsBytes, `${qh}  questions.json\n`);
  const lock: FreezeLock = {
    kw_eval_lock: 1,
    questions_sha256: qh,
    answers_sha256: answersDigest(qs),
    sample_size: qs.length,
    kinds: kindsOf(qs),
    corpus: corpusManifest(i.corpus),
    control_script_sha256: sha256Hex(i.controlScriptBytes),
    scoring_sha256: SCORING_SHA256,
    thresholds: i.thresholds,
    arms: i.arms,
  };
  const lockBytes = utf8(canonicalJson(lock) + '\n');
  return { lockBytes, lockDigestFile: `${sha256Hex(lockBytes)}  ${LOCK_NAME}\n` };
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
  exactKeys(
    j,
    [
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
    ],
    'lock',
  );
  if (j['kw_eval_lock'] !== 1) bad('lock_version');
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
  return { ...(j as unknown as FreezeLock), thresholds };
}

export type FreezeInputs = {
  lockBytes: Uint8Array;
  lockDigestFile: string;
  questionsBytes: Uint8Array;
  corpus: ReadonlyMap<string, string>;
  controlScriptBytes: Uint8Array;
  /** 带外固定的锁摘要(可选);给了就必须是 64 位小写 hex 且与锁一致。 */
  pinLockSha256?: string;
};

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
  // MUTATION-ANCHOR: M-FREEZE-QUESTIONS-DIGEST
  if (sha256Hex(i.questionsBytes) !== lock.questions_sha256) bad('questions_digest');
  const questions = parseQuestions(i.questionsBytes, `${lock.questions_sha256}  questions.json\n`);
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
  // MUTATION-ANCHOR: M-FREEZE-SCORING-DIGEST
  if (lock.scoring_sha256 !== SCORING_SHA256) bad('scoring_digest');
  const frozen = Object.freeze({
    lock: Object.freeze(lock),
    lock_sha256,
    questions: Object.freeze(questions),
  }) as unknown as Frozen;
  issued.add(frozen);
  return frozen;
}
