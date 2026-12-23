/**
 * 聚合(只读;CONTRACT §19.23,S5.2b-3):枚举登记目录、逐份校验、核摘要链,再由纯函数 `deriveAggregate` 得出「最差一次」。
 * 不丢失:`<run_id>/start.json` 出现过就必然列出该 run(失联 / 未完成 / 完整);无法解析 / 链断 / 形状不符的条目 **整体抛 `E_REGISTRY`**,
 * 不是「忽略这条」。`superseded` 在聚合时按当前锁派生,不写盘。
 */
import { RUN_ID_RE } from '../leakscan/records.js';
import {
  computeRunVerdict,
  digestOf,
  parseResult,
  parseScan,
  parseStart,
  regErr,
  type AttemptKind,
  type ResultRecord,
  type ScanRecord,
  type StartRecord,
  type Verdict,
} from './records.js';
import { checkRoot, readRecordBytes, runDirOf, wrapIo, type RegistryDeps } from './store.js';

export type AttemptState = 'complete' | 'incomplete' | 'lost';
export type AttemptFacts = {
  readonly run_id: string;
  readonly state: AttemptState;
  readonly verdict: Verdict;
  readonly superseded: boolean;
};
export type Aggregate = {
  readonly attempts: ReadonlyArray<{
    readonly run_id: string;
    readonly state: AttemptState;
    readonly verdict: Verdict;
  }>;
  readonly worst: Verdict;
  readonly k_required: number;
  readonly k_complete: number;
  readonly superseded: readonly string[];
};
export type CorpusAggregateQuery = {
  readonly kind: 'build' | 'eval';
  readonly current: {
    readonly corpus_lock_sha256: string;
    readonly eval_lock_sha256: string | null;
  };
};
/** 合成批:当前冻结对集摘要;`pairs_sha256` 不同的 attempt 一律被取代(§19.26-wa2)。 */
export type SynthAggregateQuery = {
  readonly kind: 'judge_quality' | 'smoke';
  readonly current: { readonly pairs_sha256: string };
};
export type AggregateQuery = CorpusAggregateQuery | SynthAggregateQuery;

/**
 * 各 kind 要求的完整 attempt 数(**唯一落点**;`deriveAggregate` 之外没有第二份):build 一次、eval 三次(§19.5;owner 已定 k = 3,契约常量);
 * judge_quality 三次(S5.4 真跑批口径,owner 12-18 选「3 次」)、smoke 一次(单次冒烟);二者 owner 可改,改这里即可。
 */
// MUTATION-ANCHOR: M-WIRE-REG-K-TABLE(合成批两个 k 取值被改 / 常量表出现第二份 -> k 判定属性与 k_required 用例红)
export const K_REQUIRED: Readonly<Record<AttemptKind, number>> = Object.freeze({
  build: 1,
  eval: 3,
  judge_quality: 3,
  smoke: 1,
});
export const MAX_ATTEMPTS = 4096;

/**
 * 纯函数:`worst === 'pass'` 当且仅当 完整且未被取代的 attempt 数 ≥ k_required 且**全部**未被取代的 attempt(含失联 / 未完成)皆 pass。
 * 失联 / 未完成一律按 fail 计(不论传入的 verdict 写了什么);被取代的列在输出里,但不参与最差一次与 k 计数。
 */
export function deriveAggregate(kind: AttemptKind, facts: readonly AttemptFacts[]): Aggregate {
  const rows = [...facts]
    .sort((a, b) => (a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0))
    .map((f) => ({
      run_id: f.run_id,
      state: f.state,
      // MUTATION-ANCHOR: M-ATTEMPTREG-LOST-IS-FAIL(失联 / 未完成不计 fail -> 聚合 worst 断言红)
      verdict: (f.state === 'complete' ? f.verdict : 'fail') as Verdict,
      superseded: f.superseded,
    }));
  const live = rows.filter((r) => !r.superseded);
  const k_complete = live.filter((r) => r.state === 'complete').length;
  const k_required = K_REQUIRED[kind];
  // MUTATION-ANCHOR: M-ATTEMPTREG-K-REQUIRED(完整 attempt 不足 k_required 仍判 pass / build 按 3 计 / 不核全部未取代 attempt -> k 完整性与 build 用例红)
  const worst: Verdict =
    k_complete >= k_required && live.every((r) => r.verdict === 'pass') ? 'pass' : 'fail';
  return {
    attempts: rows.map((r) => ({ run_id: r.run_id, state: r.state, verdict: r.verdict })),
    worst,
    k_required,
    k_complete,
    superseded: rows.filter((r) => r.superseded).map((r) => r.run_id),
  };
}

const HEX64 = /^[0-9a-f]{64}$/;
const ALLOWED = new Set(['start.json', 'result.json', 'scan.json']);

async function listDir(
  d: RegistryDeps,
  path: string,
): Promise<Array<{ name: string; kind: string }>> {
  const h = await d.fs.opendir(path);
  try {
    return await h.readdir();
  } finally {
    try {
      await h.close();
    } catch {
      // 忽略(在途错误优先)
    }
  }
}

/**
 * 查询形状按 kind 核:合成批(judge_quality / smoke)的 `current` 只许 `pairs_sha256` 一个键(混带任一键即拒);
 * 语料批只要求本 kind 需要的锁摘要在场且合形(build:语料锁;eval:语料锁与题集锁),多带的键这里不拒。
 */
function validQuery(q: AggregateQuery): boolean {
  const cur: unknown = (q as { current?: unknown } | null)?.current;
  if (typeof cur !== 'object' || cur === null) return false;
  const c = cur as Record<string, unknown>;
  const hex = (v: unknown): boolean => typeof v === 'string' && HEX64.test(v);
  if (q.kind === 'judge_quality' || q.kind === 'smoke')
    return Object.keys(c).length === 1 && hex(c['pairs_sha256']);
  if (q.kind === 'build') return hex(c['corpus_lock_sha256']);
  if (q.kind === 'eval') return hex(c['corpus_lock_sha256']) && hex(c['eval_lock_sha256']);
  return false;
}

type ReadFacts = AttemptFacts & { readonly release_sha256: string | null };

async function readAll(d: RegistryDeps, q: AggregateQuery): Promise<ReadFacts[]> {
  if (!validQuery(q)) throw regErr('current');
  await checkRoot(d);
  const top = await wrapIo('io', () => listDir(d, d.root));
  if (top.length > MAX_ATTEMPTS) throw regErr('entry');
  const facts: ReadFacts[] = [];
  for (const e of top) {
    // MUTATION-ANCHOR: M-ATTEMPTREG-NO-DROP(跳过非 run_id 形状 / 非目录 / 无法解析的条目 -> 不丢失属性与条目用例红)
    if (e.kind !== 'dir' || !RUN_ID_RE.test(e.name)) throw regErr('entry');
    const f = await wrapIo('io', () => readAttempt(d, e.name, q));
    if (f !== null) facts.push(f);
  }
  return facts;
}

export async function aggregateAttempts(d: RegistryDeps, q: AggregateQuery): Promise<Aggregate> {
  return deriveAggregate(q.kind, await readAll(d, q));
}

/**
 * 发布前置 `judged_missing` 的两项事实(CONTRACT §20.13 第 5 条),出自**同一次**读取:
 * `aggregate` = 现行聚合(规则一字不改,其他版本的失败照样计入);`release_passes` = 未被取代、完整且 pass、
 * `start.release_sha256` 等于给定值的 attempt 数(不带该键的 attempt 不计)。
 */
export async function aggregateEvalForRelease(
  d: RegistryDeps,
  q: CorpusAggregateQuery & { readonly kind: 'eval' },
  release_sha256: string,
): Promise<{ readonly aggregate: Aggregate; readonly release_passes: number }> {
  if (typeof release_sha256 !== 'string' || !HEX64.test(release_sha256)) throw regErr('current');
  const facts = await readAll(d, q);
  // MUTATION-ANCHOR: M-RC-JUDGED-BIND(只数本版本:同一冻结身份下 release_sha256 相等、完整、pass、未被取代)
  const release_passes = facts.filter(
    (f) =>
      !f.superseded &&
      f.state === 'complete' &&
      f.verdict === 'pass' &&
      f.release_sha256 === release_sha256,
  ).length;
  return { aggregate: deriveAggregate(q.kind, facts), release_passes };
}

/** 一个 run 的登记链(只读):三份记录逐份校验、摘要链与存盘 `run_verdict` 重算都核过;缺的记录为 null。坏链 -> `E_REGISTRY`。 */
export type AttemptChain = {
  readonly start: StartRecord | null;
  readonly result: ResultRecord | null;
  readonly scan: ScanRecord | null;
};

export async function loadAttemptChain(d: RegistryDeps, run_id: string): Promise<AttemptChain> {
  if (typeof run_id !== 'string' || !RUN_ID_RE.test(run_id)) throw regErr('input');
  await checkRoot(d);
  return wrapIo('io', async () => {
    const startBytes = await readRecordBytes(d, run_id, 'start.json');
    const resultBytes = await readRecordBytes(d, run_id, 'result.json');
    const scanBytes = await readRecordBytes(d, run_id, 'scan.json');
    if (startBytes === null) {
      if (resultBytes !== null || scanBytes !== null) throw regErr('chain');
      return { start: null, result: null, scan: null };
    }
    const start = parseStart(startBytes);
    if (start.run_id !== run_id) throw regErr('chain');
    const startSha = digestOf(startBytes);
    let result: ResultRecord | null = null;
    let resultSha: string | null = null;
    if (resultBytes !== null) {
      result = parseResult(resultBytes, { kind: start.kind, run_id });
      if (result.start_sha256 !== startSha) throw regErr('chain');
      resultSha = digestOf(resultBytes);
    }
    let scan: ScanRecord | null = null;
    if (scanBytes !== null) {
      scan = parseScan(scanBytes, { run_id });
      if (scan.start_sha256 !== startSha || scan.result_sha256 !== resultSha) throw regErr('chain');
      if (scan.run_verdict !== computeRunVerdict(start.kind, result, scan.leak_scan))
        throw regErr('chain');
    }
    return { start, result, scan };
  });
}

/** 一个 run 目录:null = 目录里没有 start(从未进入发送路径,且无任何记录)或种类不同(只做了校验,不计入)。 */
async function readAttempt(
  d: RegistryDeps,
  run_id: string,
  q: AggregateQuery,
): Promise<ReadFacts | null> {
  const entries = await listDir(d, runDirOf(d, run_id));
  for (const e of entries) {
    if (ALLOWED.has(e.name)) {
      if (e.kind !== 'file') throw regErr('entry');
    } else if (!(e.name.startsWith('.tmp-') && e.kind === 'file')) throw regErr('entry');
  }
  const startBytes = await readRecordBytes(d, run_id, 'start.json');
  const resultBytes = await readRecordBytes(d, run_id, 'result.json');
  const scanBytes = await readRecordBytes(d, run_id, 'scan.json');
  if (startBytes === null) {
    // 只有崩溃留下的临时名 / 空目录:start 从未发布,首个请求必在 start 之后,故没有请求发出过
    if (resultBytes !== null || scanBytes !== null) throw regErr('chain');
    return null;
  }
  const start = parseStart(startBytes);
  if (start.run_id !== run_id) throw regErr('chain');
  const startSha = digestOf(startBytes);
  let result: ResultRecord | null = null;
  let resultSha: string | null = null;
  if (resultBytes !== null) {
    result = parseResult(resultBytes, { kind: start.kind, run_id });
    // MUTATION-ANCHOR: M-ATTEMPTREG-CHAIN(不核摘要链 -> 篡改 / 错接一份记录聚合不抛)
    if (result.start_sha256 !== startSha) throw regErr('chain');
    resultSha = digestOf(resultBytes);
  }
  let verdict: Verdict = 'fail';
  let state: AttemptState = result === null ? 'lost' : 'incomplete';
  if (scanBytes !== null) {
    const scan = parseScan(scanBytes, { run_id });
    if (scan.start_sha256 !== startSha || scan.result_sha256 !== resultSha) throw regErr('chain');
    // 存盘的 run_verdict 只是缓存:必须等于按 result + 扫描摘要重算的值
    if (scan.run_verdict !== computeRunVerdict(start.kind, result, scan.leak_scan))
      throw regErr('chain');
    if (result !== null) {
      state = 'complete';
      verdict = scan.run_verdict;
    }
  }
  if (start.kind !== q.kind) return null;
  // MUTATION-ANCHOR: M-WIRE-REG-SYNTH-SUPERSEDED(合成批不按 pairs_sha256 判被取代 -> 换了对集的旧 attempt 仍计入最差一次,取代用例红)
  let superseded: boolean;
  if (
    (start.kind === 'judge_quality' || start.kind === 'smoke') &&
    (q.kind === 'judge_quality' || q.kind === 'smoke')
  )
    superseded = start.pairs_sha256 !== q.current.pairs_sha256;
  else if (
    (start.kind === 'build' || start.kind === 'eval') &&
    (q.kind === 'build' || q.kind === 'eval')
  )
    superseded =
      start.corpus_lock_sha256 !== q.current.corpus_lock_sha256 ||
      (q.kind === 'eval' && start.eval_lock_sha256 !== q.current.eval_lock_sha256);
  else throw regErr('chain'); // 不可达(上面已核 start.kind === q.kind);不 fail-open
  const release_sha256 =
    start.kind === 'eval' && start.release_sha256 !== undefined ? start.release_sha256 : null;
  return { run_id, state, verdict, superseded, release_sha256 };
}
