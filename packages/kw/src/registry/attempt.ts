/**
 * attempt 登记的写入侧与 `AttemptStarted` 能力(CONTRACT §19.23,S5.2b-3;只交付库,无生产调用点)。
 *
 * 能力:`registerAttemptStart` 只在 `start.json` 已持久化(含目录同步)后才返回 `AttemptStarted`;任何 I/O 失败 -> `E_REGISTRY{start_io}`,
 * **不返回能力**(没有能力 = 发送路径拿不到凭证 = 零请求)。品牌类型 + 模块私有 `WeakSet`(仿 `Provenance`):结构相同的字面量 / 序列化往返 / 伪造对象不被承认。
 * `started_at` 由调用方在组合根读一次时钟后放进 `input`;本模块不取时间,同进程重试装配传同一份 input,读回字节全等 -> 幂等重新签发。
 * 崩溃后不续写旧 attempt:重启 = 新 `run_id`;旧的留作 `lost`。
 */
import {
  digestOf,
  parseResult,
  parseStart,
  regErr,
  renderResult,
  renderScan,
  renderStart,
  type AttemptKind,
  type LeakScanSummary,
  type ResultInput,
  type ResultRecord,
  type StartInput,
  type SynthStartInput,
  type StartRecord,
} from './records.js';
import {
  checkRoot,
  checkRunId,
  ensureRunDir,
  publishRecord,
  readRecordBytes,
  wrapIo,
  type RegistryDeps,
} from './store.js';

declare const capBrand: unique symbol;
export type AttemptStarted = {
  readonly [capBrand]: true;
  readonly run_id: string;
  readonly kind: AttemptKind;
  readonly start_sha256: string;
};

const issued = new WeakSet<object>();

/**
 * 发送路径(S5.4 前的接线块)在**每笔**最先调用:不是本模块签发的 / 跨 run -> 抛 `E_REGISTRY{attempt}`
 * (管线侧映射为内部 `denied{layer:'attempt'}`,不落账)。
 */
export function assertAttemptCurrent(cap: unknown, run_id: string): asserts cap is AttemptStarted {
  assertIssued(cap);
  if (cap.run_id !== run_id) throw regErr('attempt');
}

function assertIssued(cap: unknown): asserts cap is AttemptStarted {
  // MUTATION-ANCHOR: M-ATTEMPTREG-CAP-BRAND(去掉私有登记核对 -> 结构相同的伪造能力被承认,伪造用例红)
  if (typeof cap !== 'object' || cap === null || !issued.has(cap)) throw regErr('attempt');
}

function issue(start: StartRecord, start_sha256: string): AttemptStarted {
  const cap = Object.freeze({
    run_id: start.run_id,
    kind: start.kind,
    start_sha256,
  }) as unknown as AttemptStarted;
  issued.add(cap);
  return cap;
}

export async function registerAttemptStart(
  d: RegistryDeps,
  input: StartInput | SynthStartInput,
): Promise<AttemptStarted> {
  const run_id = (input as { run_id?: unknown } | null)?.run_id;
  checkRunId(run_id);
  await checkRoot(d);
  const { bytes, record } = renderStart(input);
  // MUTATION-ANCHOR: M-ATTEMPTREG-START-BEFORE-SEND(start 落盘失败仍返回能力 / 先返回后落盘 -> 枚举 fs 失败点时出现了请求)
  await wrapIo('start_io', async () => {
    await ensureRunDir(d, run_id);
    // 同 run_id 已有逐字节相同的 start:幂等重新签发;不等 -> run_id_reused(不覆盖、不新建第二个 attempt)
    // 注:wrapIo 放行本模块自己的 E_REGISTRY,所以 run_id_reused 原样外抛,其余 I/O 失败一律 start_io
    await publishRecord(d, run_id, 'start.json', bytes, 'run_id_reused');
  });
  return issue(record, digestOf(bytes));
}

/**
 * 只读:该 run 是否已登记过 `start`(`leak-scan` 外壳据此区分「目标子命令从未登记」与「写扫描行失败」)。
 * 不核内容(内容在写扫描行时由 `loadStart` 逐份校验);`start.json` 是符号链接 / 非常规文件 -> `entry`。
 */
export async function hasAttemptStart(d: RegistryDeps, run_id: string): Promise<boolean> {
  checkRunId(run_id);
  await checkRoot(d);
  const bytes = await wrapIo('io', () => readRecordBytes(d, run_id, 'start.json'));
  return bytes !== null;
}

async function loadStart(
  d: RegistryDeps,
  run_id: string,
): Promise<{ record: StartRecord; sha: string }> {
  const bytes = await wrapIo('io', () => readRecordBytes(d, run_id, 'start.json'));
  if (bytes === null) throw regErr('chain');
  const record = parseStart(bytes);
  if (record.run_id !== run_id) throw regErr('chain');
  return { record, sha: digestOf(bytes) };
}

/** 进程自己写终态(只收 `AttemptStarted`:没登记过就没有终态可写)。已封存(scan 已存在)后不再写。 */
export async function recordResult(
  d: RegistryDeps,
  cap: AttemptStarted,
  input: ResultInput,
): Promise<{ result_sha256: string }> {
  assertIssued(cap);
  await checkRoot(d);
  const { record: start, sha } = await loadStart(d, cap.run_id);
  if (sha !== cap.start_sha256) throw regErr('chain');
  const sealed = await wrapIo('io', () => readRecordBytes(d, cap.run_id, 'scan.json'));
  if (sealed !== null) throw regErr('write_once');
  const { bytes } = renderResult(
    { kind: start.kind, run_id: cap.run_id, start_sha256: sha },
    input,
  );
  await wrapIo('io', () => publishRecord(d, cap.run_id, 'result.json', bytes, 'write_once'));
  return { result_sha256: digestOf(bytes) };
}

/** `leak-scan` 外壳在封存后写扫描行:读 start(取 kind / 摘要)与可能存在的 result;`run_verdict` 由 `computeRunVerdict` 派生。 */
export async function recordScan(
  d: RegistryDeps,
  input: { run_id: string; leak_scan: LeakScanSummary; at: string },
): Promise<{ scan_sha256: string; run_verdict: 'pass' | 'fail' }> {
  const run_id = (input as { run_id?: unknown } | null)?.run_id;
  checkRunId(run_id);
  await checkRoot(d);
  const { record: start, sha } = await loadStart(d, run_id);
  const rb = await wrapIo('io', () => readRecordBytes(d, run_id, 'result.json'));
  let result: ResultRecord | null = null;
  let result_sha256: string | null = null;
  if (rb !== null) {
    result = parseResult(rb, { kind: start.kind, run_id });
    if (result.start_sha256 !== sha) throw regErr('chain');
    result_sha256 = digestOf(rb);
  }
  const { bytes, record } = renderScan(
    { kind: start.kind, run_id, start_sha256: sha },
    result,
    result_sha256,
    input.leak_scan,
    input.at,
  );
  await wrapIo('io', () => publishRecord(d, run_id, 'scan.json', bytes, 'write_once'));
  return { scan_sha256: digestOf(bytes), run_verdict: record.run_verdict };
}
