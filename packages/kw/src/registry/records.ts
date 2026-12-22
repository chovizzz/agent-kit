/**
 * attempt 登记的三类记录 `kw_attempt_registry:1`(CONTRACT §19.23,S5.2b-3):`start` / `result` / `scan` 的形状、编码、摘要与**唯一的**校验函数
 * (写前渲染后过一遍,读入后也过一遍;同一个函数)。记录是规范 JSON + 换行,键集严格相等,每份带 `self_sha256`(其余字段的规范 JSON 摘要):
 * 任一字节翻转 -> 非法 UTF-8 / 非法 JSON / 非规范编码 / 形状不符 / 自摘要不符,统一 `E_REGISTRY{record}`;链接用整份文件字节的 sha256。
 * 不存 URL / 凭据 / 语料引文。本模块是纯函数,零 IO、不取时间。
 */
import { KwError } from '../ports/errors.js';
import { publicExceptionFacts } from '../realcorpus/facts.js';
import { canonicalJson, decodeStrict, sha256Canonical, sha256Hex, utf8 } from '../util/hash.js';
import { RUN_ID_RE } from '../leakscan/records.js';

export const REGISTRY_VERSION = 1;
export const RECORD_MAX_BYTES = 64 * 1024;

export type RegistryReason =
  | 'root'
  | 'start_io'
  | 'io'
  | 'input'
  | 'run_id_reused'
  | 'write_once'
  | 'chain'
  | 'entry'
  | 'record'
  | 'attempt'
  | 'current'
  | 'flag_missing'
  | 'flag_duplicate'
  | 'flag_value'
  | 'run_id_mismatch'
  | 'root_mismatch';

export const regErr = (reason: RegistryReason): KwError => new KwError('E_REGISTRY', { reason });

/** 语料真跑(`start` 带语料锁摘要)。 */
export type CorpusKind = 'build' | 'eval';
/** 合成批真跑(`start` 带 `pairs_sha256`,没有语料键;CONTRACT §19.26-wa2)。 */
export type SynthKind = 'judge_quality' | 'smoke';
export type AttemptKind = CorpusKind | SynthKind;
export const CORPUS_KINDS: readonly CorpusKind[] = Object.freeze(['build', 'eval']);
export const SYNTH_KINDS: readonly SynthKind[] = Object.freeze(['judge_quality', 'smoke']);
export const ATTEMPT_KINDS: readonly AttemptKind[] = Object.freeze([
  ...CORPUS_KINDS,
  ...SYNTH_KINDS,
]);
export const isSynthKind = (k: unknown): k is SynthKind => k === 'judge_quality' || k === 'smoke';
export type RunLocation = 'local' | 'remote';
export type Terminal = 'completed' | 'aborted' | 'budget_exhausted' | 'failed';
export type IdentityProof = 'ok' | 'failed' | 'absent';
export type Verdict = 'pass' | 'fail';

export type BudgetRef = {
  readonly quota_id: string;
  readonly plan_sha256: string;
  readonly confirmation_sha256: string;
};

/** `start` 的调用方输入:固定常量(版本 / 行类型 / 公开例外 / 端点四项事实)不在其中,由本模块写入。 */
type StartCommon = {
  readonly run_id: string;
  readonly run_location: RunLocation;
  readonly model: string;
  readonly adapter: string;
  readonly protocol: string;
  readonly wire_version: string;
  readonly endpoint_origin_sha256: string;
  readonly prompt_versions: Readonly<Record<string, string>>;
  /** 调用方在组合根读一次时钟后传入;本模块任何地方都不取时间。 */
  readonly started_at: string;
  readonly budget_confirmation_ref: BudgetRef;
  readonly gates: Readonly<Record<string, 'passed'>>;
  readonly tool_version: string;
  readonly tool_commit_sha: string;
};
/** build / eval 的 `start`(键集与字节自 §19.23 起不变)。 */
export type StartInput = StartCommon & {
  readonly kind: CorpusKind;
  readonly corpus_commit_sha: string;
  readonly corpus_lock_sha256: string;
  /** build 恒为 null;eval 为题集锁摘要。 */
  readonly eval_lock_sha256: string | null;
  /**
   * 仅 eval、可选(CONTRACT §20.13 第 5 条 / §20.13a 第 5 条):评测的暂存版本摘要,取自已核验的读取端,不收调用方自报。
   * 不带此键的 eval attempt 照常计入「最差一次」,但不计入「本版本 ≥ 3 个」。build 不得带。
   */
  readonly release_sha256?: string;
};
/** judge_quality / smoke 的 `start`:没有语料键,增 `pairs_sha256`(冻结对集摘要;§19.26-wa2)。 */
export type SynthStartInput = StartCommon & {
  readonly kind: SynthKind;
  readonly pairs_sha256: string;
};

type StartFixed = {
  readonly kw_attempt_registry: 1;
  readonly row: 'start';
  readonly public_exception_authorized: true;
  readonly endpoint_facts: ReturnType<typeof publicExceptionFacts>;
  readonly self_sha256: string;
};
export type StartRecord = (StartInput | SynthStartInput) & StartFixed;

export type BuildOutcome =
  | { readonly published: boolean; readonly failed_ratio_ok: boolean }
  /** 远端真语料的暂存形状(§20.13 第 2 条):不填 `published`;`result` 另带 `pending_sha256`。 */
  | { readonly staged: boolean; readonly failed_ratio_ok: boolean };
export type EvalOutcome = {
  readonly passed: boolean;
  readonly identity_proof: IdentityProof;
  readonly thresholds_passed: Readonly<Record<string, boolean>>;
};
export type JudgeQualityOutcome = { readonly passed: boolean; readonly accepted: boolean };
export type SmokeOutcome = { readonly round_trip_ok: boolean };
export type ResultInput = {
  readonly terminal: Terminal;
  readonly tokens_charged: number;
  readonly outcome: BuildOutcome | EvalOutcome | JudgeQualityOutcome | SmokeOutcome;
  readonly ended_at: string;
  /** 只随 build 的暂存形状出现(= sha256(pending.json 字节));其余形状不得带。 */
  readonly pending_sha256?: string;
};
export type ResultRecord = ResultInput & {
  readonly kw_attempt_registry: 1;
  readonly row: 'result';
  readonly run_id: string;
  readonly start_sha256: string;
  readonly self_sha256: string;
};

export type LeakVerdict = 'pass' | 'hit' | 'failed' | 'absent';
export type LeakScanSummary = {
  readonly verdict: LeakVerdict;
  readonly seal_id: string | null;
  readonly pass_sha256: string | null;
  readonly surfaces: readonly string[];
};
export type ScanRecord = {
  readonly kw_attempt_registry: 1;
  readonly row: 'scan';
  readonly run_id: string;
  readonly start_sha256: string;
  /** null = 封存时进程未留下终态(崩溃 / 被杀)。 */
  readonly result_sha256: string | null;
  readonly leak_scan: LeakScanSummary;
  readonly run_verdict: Verdict;
  readonly verdict_inputs_sha256: string;
  readonly at: string;
  readonly self_sha256: string;
};

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const SEAL_ID = /^[0-9a-f]{32}$/;
// 只校验形状与取值范围(不取时间、不解析成 Date:本模块零时钟依赖)
const ISO = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;
const NAME = /^[a-z0-9_]{1,40}$/;
/** 作对象键用的名字:另拒 `__proto__`(普通对象赋值会触发原型 setter 而静默丢键)。 */
const KEY_NAME = (k: string): boolean => NAME.test(k) && k !== '__proto__';
const TEXT_MAX = 128;
const MAP_MAX = 32;

const bad = (): KwError => regErr('record');
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: readonly string[]): void => {
  const got = Object.keys(o).sort();
  const want = [...keys].sort();
  if (got.length !== want.length || got.some((k, i) => k !== want[i])) throw bad();
};
const text = (v: unknown): string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > TEXT_MAX) throw bad();
  // 可打印 ASCII:模型 / 适配器 / 版本串等标识;含控制字符或非 ASCII 一律拒
  if (!/^[\x21-\x7e]+$/.test(v)) throw bad();
  return v;
};
const hex64 = (v: unknown): string => {
  if (typeof v !== 'string' || !HEX64.test(v)) throw bad();
  return v;
};
const hex40 = (v: unknown): string => {
  if (typeof v !== 'string' || !HEX40.test(v)) throw bad();
  return v;
};
const iso = (v: unknown): string => {
  if (typeof v !== 'string' || !ISO.test(v)) throw bad();
  return v;
};
const bool = (v: unknown): boolean => {
  if (typeof v !== 'boolean') throw bad();
  return v;
};
const oneOf = <T extends string>(v: unknown, set: readonly T[]): T => {
  if (typeof v !== 'string' || !set.includes(v as T)) throw bad();
  return v as T;
};
const runId = (v: unknown): string => {
  if (typeof v !== 'string' || !RUN_ID_RE.test(v)) throw bad();
  return v;
};
const stringMap = <T extends string>(v: unknown, val: (x: unknown) => T): Record<string, T> => {
  if (!isObj(v)) throw bad();
  const ks = Object.keys(v);
  if (ks.length < 1 || ks.length > MAP_MAX) throw bad();
  const out: Record<string, T> = {};
  for (const k of ks) {
    if (!KEY_NAME(k)) throw bad();
    out[k] = val(v[k]);
  }
  return out;
};

// MUTATION-ANCHOR: M-WIRE-REG-OLD-BYTES(build / eval 的 `start` 键集被改动 -> 字节 golden 用例红;只能新增 kind 的键集,不得改这一套)
const START_KEYS = [
  'kw_attempt_registry',
  'row',
  'run_id',
  'kind',
  'run_location',
  'model',
  'adapter',
  'protocol',
  'wire_version',
  'endpoint_origin_sha256',
  'corpus_commit_sha',
  'corpus_lock_sha256',
  'eval_lock_sha256',
  'prompt_versions',
  'started_at',
  'budget_confirmation_ref',
  'public_exception_authorized',
  'endpoint_facts',
  'gates',
  'tool_version',
  'tool_commit_sha',
  'self_sha256',
] as const;
/** 合成批 `start`:去掉三个语料键,增 `pairs_sha256`(其余与 `START_KEYS` 同序同名)。 */
const SYNTH_START_KEYS = [
  ...START_KEYS.filter(
    (k) => k !== 'corpus_commit_sha' && k !== 'corpus_lock_sha256' && k !== 'eval_lock_sha256',
  ),
  'pairs_sha256',
] as const;
const RESULT_KEYS = [
  'kw_attempt_registry',
  'row',
  'run_id',
  'start_sha256',
  'terminal',
  'tokens_charged',
  'outcome',
  'ended_at',
  'self_sha256',
] as const;
/** build 暂存形状的 `result`:`RESULT_KEYS` 加 `pending_sha256`(只增;已有形状的字节不变)。 */
const STAGED_RESULT_KEYS = [...RESULT_KEYS, 'pending_sha256'] as const;
/** eval `start` 的可选键(只增;不带时字节与 §19.23 起相同)。 */
const EVAL_START_KEYS = [...START_KEYS, 'release_sha256'] as const;
const SCAN_KEYS = [
  'kw_attempt_registry',
  'row',
  'run_id',
  'start_sha256',
  'result_sha256',
  'leak_scan',
  'run_verdict',
  'verdict_inputs_sha256',
  'at',
  'self_sha256',
] as const;

/** 解码 + 规范性 + 自摘要:返回已解析对象(调用方再按形状校验;校验通过后不再重读字节)。 */
function decodeRecord(
  bytes: Uint8Array,
  row: 'start' | 'result' | 'scan',
): Record<string, unknown> {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > RECORD_MAX_BYTES)
    throw bad();
  let src: string;
  let v: unknown;
  try {
    src = decodeStrict(bytes);
    v = JSON.parse(src);
  } catch {
    throw bad();
  }
  if (!isObj(v)) throw bad();
  // 规范编码:再渲染必须逐字节相等(多余空白 / 键序 / 转义差异都不放过)
  if (`${canonicalJson(v)}\n` !== src) throw bad();
  if (v['kw_attempt_registry'] !== REGISTRY_VERSION || v['row'] !== row) throw bad();
  const { self_sha256, ...rest } = v;
  // MUTATION-ANCHOR: M-ATTEMPTREG-SELF-DIGEST(不核自摘要 -> 值内字节翻转(仍是合法规范 JSON)聚合不抛)
  if (hex64(self_sha256) !== sha256Canonical(rest)) throw bad();
  return v;
}

/** 加上自摘要并编码;调用方给了不可序列化的值(非有限数 / bigint / 函数)-> `input`。 */
const withSelf = (body: Record<string, unknown>): Uint8Array => {
  try {
    return utf8(`${canonicalJson({ ...body, self_sha256: sha256Canonical(body) })}\n`);
  } catch {
    throw regErr('input');
  }
};

export const digestOf = (bytes: Uint8Array): string => sha256Hex(bytes);

// ---------------------------------------------------------------- start
export function parseStart(bytes: Uint8Array): StartRecord {
  const o = decodeRecord(bytes, 'start');
  const kind = oneOf(o['kind'], ATTEMPT_KINDS);
  // MUTATION-ANCHOR: M-WIRE-REG-KIND-KEYSET(键集不按 kind 分套 -> 合成批带语料键 / 语料批缺语料键 / 缺 pairs_sha256 仍被接受,键集错配用例红)
  exactKeys(
    o,
    isSynthKind(kind)
      ? SYNTH_START_KEYS
      : kind === 'eval' && 'release_sha256' in o
        ? EVAL_START_KEYS
        : START_KEYS,
  );
  const ref = o['budget_confirmation_ref'];
  if (!isObj(ref)) throw bad();
  exactKeys(ref, ['quota_id', 'plan_sha256', 'confirmation_sha256']);
  if (o['public_exception_authorized'] !== true) throw bad();
  // H5:端点四项事实恒为代码常量(四个 unconfirmed),不接受任何别的取值
  if (canonicalJson(o['endpoint_facts']) !== canonicalJson(publicExceptionFacts())) throw bad();
  const gates = stringMap(o['gates'], (x) => oneOf(x, ['passed'] as const));
  const common = {
    kw_attempt_registry: 1,
    row: 'start',
    run_id: runId(o['run_id']),
    run_location: oneOf(o['run_location'], ['local', 'remote'] as const),
    model: text(o['model']),
    adapter: text(o['adapter']),
    protocol: text(o['protocol']),
    wire_version: text(o['wire_version']),
    endpoint_origin_sha256: hex64(o['endpoint_origin_sha256']),
    prompt_versions: Object.freeze(stringMap(o['prompt_versions'], text)),
    started_at: iso(o['started_at']),
    budget_confirmation_ref: Object.freeze({
      quota_id: hex64(ref['quota_id']),
      plan_sha256: hex64(ref['plan_sha256']),
      confirmation_sha256: hex64(ref['confirmation_sha256']),
    }),
    public_exception_authorized: true,
    endpoint_facts: publicExceptionFacts(),
    gates: Object.freeze(gates),
    tool_version: text(o['tool_version']),
    tool_commit_sha: hex40(o['tool_commit_sha']),
    self_sha256: hex64(o['self_sha256']),
  } as const;
  if (isSynthKind(kind))
    return Object.freeze({ ...common, kind, pairs_sha256: hex64(o['pairs_sha256']) });
  const lock = o['eval_lock_sha256'];
  // build 没有题集锁;eval 必带
  const eval_lock_sha256 = kind === 'build' ? null : hex64(lock);
  if (kind === 'build' && lock !== null) throw bad();
  return Object.freeze({
    ...common,
    kind,
    corpus_commit_sha: hex40(o['corpus_commit_sha']),
    corpus_lock_sha256: hex64(o['corpus_lock_sha256']),
    eval_lock_sha256,
    ...('release_sha256' in o ? { release_sha256: hex64(o['release_sha256']) } : {}),
  });
}

/** 渲染并**回读校验**:输入里任何多余键 / 非法值在这里就被拒(`input`)。 */
export function renderStart(i: StartInput | SynthStartInput): {
  bytes: Uint8Array;
  record: StartRecord;
} {
  if (!isObj(i)) throw regErr('input');
  const ks = Object.keys(i).sort();
  // 键集按 kind 选(未知 kind -> input;不落入语料键集)
  const keySet: readonly string[] = isSynthKind(i.kind)
    ? SYNTH_START_KEYS
    : i.kind === 'eval' && 'release_sha256' in i
      ? EVAL_START_KEYS
      : i.kind === 'build' || i.kind === 'eval'
        ? START_KEYS
        : [];
  if (keySet.length === 0) throw regErr('input');
  const want = keySet
    .filter(
      (k) =>
        ![
          'kw_attempt_registry',
          'row',
          'public_exception_authorized',
          'endpoint_facts',
          'self_sha256',
        ].includes(k),
    )
    .sort();
  if (ks.length !== want.length || ks.some((k, n) => k !== want[n])) throw regErr('input');
  const bytes = withSelf({
    ...i,
    kw_attempt_registry: 1,
    row: 'start',
    public_exception_authorized: true,
    endpoint_facts: publicExceptionFacts(),
  });
  try {
    return { bytes, record: parseStart(bytes) };
  } catch {
    throw regErr('input');
  }
}

// ---------------------------------------------------------------- result
const outcomeOf = (kind: AttemptKind, v: unknown): ResultInput['outcome'] => {
  if (!isObj(v)) throw bad();
  if (kind === 'build') {
    if ('staged' in v) {
      exactKeys(v, ['staged', 'failed_ratio_ok']);
      return Object.freeze({
        staged: bool(v['staged']),
        failed_ratio_ok: bool(v['failed_ratio_ok']),
      });
    }
    exactKeys(v, ['published', 'failed_ratio_ok']);
    return Object.freeze({
      published: bool(v['published']),
      failed_ratio_ok: bool(v['failed_ratio_ok']),
    });
  }
  if (kind === 'judge_quality') {
    exactKeys(v, ['passed', 'accepted']);
    return Object.freeze({ passed: bool(v['passed']), accepted: bool(v['accepted']) });
  }
  if (kind === 'smoke') {
    exactKeys(v, ['round_trip_ok']);
    return Object.freeze({ round_trip_ok: bool(v['round_trip_ok']) });
  }
  if (kind !== 'eval') throw bad();
  exactKeys(v, ['passed', 'identity_proof', 'thresholds_passed']);
  const t = v['thresholds_passed'];
  if (!isObj(t)) throw bad();
  const ks = Object.keys(t);
  if (ks.length < 1 || ks.length > MAP_MAX) throw bad();
  const th: Record<string, boolean> = {};
  for (const k of ks) {
    if (!KEY_NAME(k)) throw bad();
    th[k] = bool(t[k]);
  }
  return Object.freeze({
    passed: bool(v['passed']),
    identity_proof: oneOf(v['identity_proof'], ['ok', 'failed', 'absent'] as const),
    thresholds_passed: Object.freeze(th),
  });
};

export function parseResult(
  bytes: Uint8Array,
  ctx: { kind: AttemptKind; run_id: string },
): ResultRecord {
  const o = decodeRecord(bytes, 'result');
  // 暂存形状(build 的 outcome 带 staged)恰带 pending_sha256;其余形状不得带(两种形状混用即拒)
  // MUTATION-ANCHOR: M-RC-BUILD-STAGED-SHAPE(暂存结果必须带 pending_sha256、已发布形状不得带;混用被接受 -> 发布前置可绕过身份链)
  const staged =
    ctx.kind === 'build' &&
    isObj(o['outcome']) &&
    'staged' in (o['outcome'] as Record<string, unknown>);
  exactKeys(o, staged ? STAGED_RESULT_KEYS : RESULT_KEYS);
  const tokens = o['tokens_charged'];
  if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 0) throw bad();
  const id = runId(o['run_id']);
  if (id !== ctx.run_id) throw bad();
  const rec: ResultRecord = {
    kw_attempt_registry: 1,
    row: 'result',
    run_id: id,
    start_sha256: hex64(o['start_sha256']),
    terminal: oneOf(o['terminal'], ['completed', 'aborted', 'budget_exhausted', 'failed'] as const),
    tokens_charged: tokens,
    outcome: outcomeOf(ctx.kind, o['outcome']),
    ended_at: iso(o['ended_at']),
    ...(staged ? { pending_sha256: hex64(o['pending_sha256']) } : {}),
    self_sha256: hex64(o['self_sha256']),
  };
  return Object.freeze(rec);
}

export function renderResult(
  ctx: { kind: AttemptKind; run_id: string; start_sha256: string },
  i: ResultInput,
): { bytes: Uint8Array; record: ResultRecord } {
  if (!isObj(i)) throw regErr('input');
  // 输入键集严格;固定字段(run_id / start_sha256)放在最后,调用方塞同名键也盖不掉
  try {
    exactKeys(
      i as Record<string, unknown>,
      'pending_sha256' in i
        ? ['terminal', 'tokens_charged', 'outcome', 'ended_at', 'pending_sha256']
        : ['terminal', 'tokens_charged', 'outcome', 'ended_at'],
    );
  } catch {
    throw regErr('input');
  }
  const bytes = withSelf({
    ...i,
    kw_attempt_registry: 1,
    row: 'result',
    run_id: ctx.run_id,
    start_sha256: ctx.start_sha256,
  });
  try {
    return { bytes, record: parseResult(bytes, ctx) };
  } catch {
    throw regErr('input');
  }
}

// ---------------------------------------------------------------- scan
function leakOf(v: unknown): LeakScanSummary {
  if (!isObj(v)) throw bad();
  exactKeys(v, ['verdict', 'seal_id', 'pass_sha256', 'surfaces']);
  const verdict = oneOf(v['verdict'], ['pass', 'hit', 'failed', 'absent'] as const);
  const sealRaw = v['seal_id'];
  const passRaw = v['pass_sha256'];
  if (sealRaw !== null && !(typeof sealRaw === 'string' && SEAL_ID.test(sealRaw))) throw bad();
  const seal_id = sealRaw as string | null;
  const pass_sha256 = passRaw === null ? null : hex64(passRaw);
  // 一致性:pass 必带封存与通过摘要;absent 两者皆无;其余不带通过摘要
  if (verdict === 'pass' && (seal_id === null || pass_sha256 === null)) throw bad();
  if (verdict === 'absent' && (seal_id !== null || pass_sha256 !== null)) throw bad();
  if (verdict !== 'pass' && pass_sha256 !== null) throw bad();
  const sf = v['surfaces'];
  if (!Array.isArray(sf) || sf.length > MAP_MAX) throw bad();
  const surfaces = sf.map((s) => {
    if (typeof s !== 'string' || !NAME.test(s)) throw bad();
    return s;
  });
  if (new Set(surfaces).size !== surfaces.length) throw bad();
  if (verdict === 'pass' && surfaces.length === 0) throw bad();
  return Object.freeze({ verdict, seal_id, pass_sha256, surfaces: Object.freeze(surfaces) });
}

export const verdictInputsDigest = (result_sha256: string | null, leak: LeakScanSummary): string =>
  sha256Canonical({ result_sha256, leak_scan: leak });

export function parseScan(bytes: Uint8Array, ctx: { run_id: string }): ScanRecord {
  const o = decodeRecord(bytes, 'scan');
  exactKeys(o, SCAN_KEYS);
  const id = runId(o['run_id']);
  if (id !== ctx.run_id) throw bad();
  const rs = o['result_sha256'];
  const leak = leakOf(o['leak_scan']);
  const result_sha256 = rs === null ? null : hex64(rs);
  const verdict_inputs_sha256 = hex64(o['verdict_inputs_sha256']);
  if (verdict_inputs_sha256 !== verdictInputsDigest(result_sha256, leak)) throw bad();
  const rec: ScanRecord = {
    kw_attempt_registry: 1,
    row: 'scan',
    run_id: id,
    start_sha256: hex64(o['start_sha256']),
    result_sha256,
    leak_scan: leak,
    run_verdict: oneOf(o['run_verdict'], ['pass', 'fail'] as const),
    verdict_inputs_sha256,
    at: iso(o['at']),
    self_sha256: hex64(o['self_sha256']),
  };
  return Object.freeze(rec);
}

/** 写入侧:`run_verdict` 由 `computeRunVerdict` 派生,不收调用方的值。 */
export function renderScan(
  ctx: { kind: AttemptKind; run_id: string; start_sha256: string },
  result: ResultRecord | null,
  result_sha256: string | null,
  leak: LeakScanSummary,
  at: string,
): { bytes: Uint8Array; record: ScanRecord } {
  const bytes = withSelf({
    kw_attempt_registry: 1,
    row: 'scan',
    run_id: ctx.run_id,
    start_sha256: ctx.start_sha256,
    result_sha256,
    leak_scan: leak,
    run_verdict: computeRunVerdict(ctx.kind, result, leak),
    verdict_inputs_sha256: verdictInputsDigest(result_sha256, leak),
    at,
  });
  try {
    return { bytes, record: parseScan(bytes, ctx) };
  } catch {
    throw regErr('input');
  }
}

// ---------------------------------------------------------------- verdict
const outcomePasses = (kind: AttemptKind, o: unknown): boolean => {
  if (!isObj(o)) return false;
  // 已发布形状与暂存形状(§20.13 第 2 条)各按两布尔全真判;形状在解析时已按键集严格区分
  if (kind === 'build')
    return (o['published'] === true || o['staged'] === true) && o['failed_ratio_ok'] === true;
  // MUTATION-ANCHOR: M-WIRE-REG-SYNTH-VERDICT(合成批 outcome 判定放宽 / 漏判 -> 笛卡尔恰一种组合通过的用例红)
  if (kind === 'judge_quality') return o['passed'] === true && o['accepted'] === true;
  if (kind === 'smoke') return o['round_trip_ok'] === true;
  // 未知 kind 一律不过(运行时兜底:不落入 eval 分支)
  if (kind !== 'eval') return false;
  const t = o['thresholds_passed'];
  if (!isObj(t)) return false;
  const vals = Object.values(t);
  return (
    o['passed'] === true &&
    o['identity_proof'] === 'ok' &&
    vals.length > 0 &&
    vals.every((x) => x === true)
  );
};

const leakPasses = (l: unknown): boolean =>
  isObj(l) &&
  l['verdict'] === 'pass' &&
  typeof l['seal_id'] === 'string' &&
  SEAL_ID.test(l['seal_id']) &&
  typeof l['pass_sha256'] === 'string' &&
  HEX64.test(l['pass_sha256']) &&
  Array.isArray(l['surfaces']) &&
  l['surfaces'].length > 0;

/**
 * 纯函数,唯一出口:`pass` 当且仅当 终态 = completed ∧ 按 kind 的 outcome 全真(eval 另 identity_proof = ok、逐门槛全真且非空)∧
 * 泄露扫描 pass 且带封存 / 通过摘要。任一缺(含无终态、未知取值、形状不符)-> `fail`;**不提供第二个「通过」出口**(§19.3 / §19.8)。
 */
export function computeRunVerdict(
  kind: AttemptKind,
  result: ResultRecord | null,
  leak: LeakScanSummary,
): Verdict {
  // MUTATION-ANCHOR: M-ATTEMPTREG-VERDICT-ALL(缺终态 / 终态非 completed / outcome 不全真 / 扫描非 pass 仍判 pass -> 笛卡尔属性红)
  if (result === null) return 'fail';
  if (result.terminal !== 'completed') return 'fail';
  if (!outcomePasses(kind, result.outcome)) return 'fail';
  return leakPasses(leak) ? 'pass' : 'fail';
}
