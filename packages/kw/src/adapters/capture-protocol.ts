/**
 * 采集启动助手与 `capture-spawn` 之间的协议(CONTRACT §19.19):常量、配置、报告行的编码与**严格**解析。
 * 无 I/O、无子进程、无 `node:fs`。助手只写一行固定字段 JSON(不含路径、不含子进程输出、不含环境);
 * 主进程按字段逐项校验后**重新构造**对象,不传播解析出的原对象。
 */
import { CAPTURE_CHANNELS, type CaptureChannelId } from '../ports/capture.js';

export const PROTOCOL_VERSION = 1;

/** 与 `leakscan/seal.ts` 的 `RUN_ID_RE` 同一口径(适配器不得引 `leakscan/`,由用例钉住两者一致)。 */
export const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** 6 个采集频道在运行目录里的相对名(频道序)。 */
export const NAME_OF: Readonly<Record<CaptureChannelId, string>> = Object.freeze({
  proc_stdout: 'stdout.cap',
  proc_stderr: 'stderr.cap',
  logs: 'logs',
  error_output: 'error_output',
  batch_artifacts: 'batch_artifacts',
  pr_draft: 'pr_draft',
});
export const CREATED_NAMES: readonly string[] = Object.freeze(
  CAPTURE_CHANNELS.map((c) => NAME_OF[c]),
);
export const FILE_CHANNELS = ['proc_stdout', 'proc_stderr'] as const;
export const DIR_CHANNELS = ['logs', 'error_output', 'batch_artifacts', 'pr_draft'] as const;

/** 4 个目录频道的路径经子进程环境变量传入;名字固定,调用方的 env 含任一同名键即拒绝(不静默覆盖)。 */
export const DIR_ENV_OF: Readonly<Record<(typeof DIR_CHANNELS)[number], string>> = Object.freeze({
  logs: 'KW_CAPTURE_LOGS',
  error_output: 'KW_CAPTURE_ERROR_OUTPUT',
  batch_artifacts: 'KW_CAPTURE_BATCH_ARTIFACTS',
  pr_draft: 'KW_CAPTURE_PR_DRAFT',
});

/** 报告行的字节上限(超出即视为失败)。 */
export const REPORT_MAX_BYTES = 16384;

const DIGITS = /^[0-9]{1,24}$/;
const SIGNAL_RE = /^SIG[A-Z0-9]{1,12}$/;
const ARGS_MAX = 512;
const STR_MAX = 8192;

/** 绝对规范路径:`/` 开头、非根、无空 / `.` / `..` 分量、无 NUL。 */
export function isAbsCanonical(p: unknown): p is string {
  return (
    typeof p === 'string' &&
    p.length > 1 &&
    p.length <= STR_MAX &&
    p.startsWith('/') &&
    !p.includes('\0') &&
    p
      .split('/')
      .slice(1)
      .every((c) => c.length > 0 && c !== '.' && c !== '..')
  );
}

const isPlainStr = (s: unknown): s is string =>
  typeof s === 'string' && s.length <= STR_MAX && !s.includes('\0');
const isPosInt = (n: unknown, max: number): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= max;

export type HelperConfig = {
  readonly v: 1;
  /** 与适配器同一口径的 `run_id`;助手再核一遍,且 `run_dir` 必须以它结尾(目录名 = run_id)。 */
  readonly run_id: string;
  readonly run_dir: string;
  readonly run_dev: string;
  readonly run_ino: string;
  /** 主进程在建目录后取得的 realpath(= 字面路径)。 */
  readonly expect_real: string;
  readonly tool_repo_root: string;
  readonly child_file: string;
  readonly child_args: readonly string[];
  readonly child_cwd: string;
  /** 子进程退出后等整个进程组消失的上限;到点 SIGKILL 整组并记 `capture_failed`。 */
  readonly group_wait_ms: number;
  /** SIGKILL 之后等进程组消失的上限。 */
  readonly kill_wait_ms: number;
};

export function encodeHelperConfig(c: HelperConfig): string {
  return JSON.stringify({
    v: c.v,
    run_id: c.run_id,
    run_dir: c.run_dir,
    run_dev: c.run_dev,
    run_ino: c.run_ino,
    expect_real: c.expect_real,
    tool_repo_root: c.tool_repo_root,
    child_file: c.child_file,
    child_args: [...c.child_args],
    child_cwd: c.child_cwd,
    group_wait_ms: c.group_wait_ms,
    kill_wait_ms: c.kill_wait_ms,
  });
}

const CONFIG_KEYS = [
  'child_args',
  'child_cwd',
  'child_file',
  'expect_real',
  'group_wait_ms',
  'kill_wait_ms',
  'run_dev',
  'run_dir',
  'run_id',
  'run_ino',
  'tool_repo_root',
  'v',
];

const keysIs = (o: object, expected: readonly string[]): boolean => {
  const k = Object.keys(o).sort();
  return k.length === expected.length && k.every((x, i) => x === expected[i]);
};

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** 助手侧:严格解析配置;任何不符 → null(助手按 `launch_refused` 报告)。 */
export function parseHelperConfig(text: unknown): HelperConfig | null {
  if (typeof text !== 'string' || text.length > 4 * STR_MAX * 8) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || !keysIs(raw, CONFIG_KEYS)) return null;
  const args = raw['child_args'];
  if (
    raw['v'] !== PROTOCOL_VERSION ||
    typeof raw['run_id'] !== 'string' ||
    !RUN_ID_RE.test(raw['run_id']) ||
    !isAbsCanonical(raw['run_dir']) ||
    !raw['run_dir'].endsWith(`/${raw['run_id']}`) ||
    typeof raw['run_dev'] !== 'string' ||
    !DIGITS.test(raw['run_dev']) ||
    typeof raw['run_ino'] !== 'string' ||
    !DIGITS.test(raw['run_ino']) ||
    !isAbsCanonical(raw['expect_real']) ||
    !isAbsCanonical(raw['tool_repo_root']) ||
    !isPlainStr(raw['child_file']) ||
    raw['child_file'].length === 0 ||
    !isAbsCanonical(raw['child_cwd']) ||
    !Array.isArray(args) ||
    args.length > ARGS_MAX ||
    !args.every(isPlainStr) ||
    !isPosInt(raw['group_wait_ms'], 3_600_000) ||
    !isPosInt(raw['kill_wait_ms'], 600_000)
  )
    return null;
  return {
    v: 1,
    run_id: raw['run_id'],
    run_dir: raw['run_dir'],
    run_dev: raw['run_dev'],
    run_ino: raw['run_ino'],
    expect_real: raw['expect_real'],
    tool_repo_root: raw['tool_repo_root'],
    child_file: raw['child_file'],
    child_args: [...(args as string[])],
    child_cwd: raw['child_cwd'],
    group_wait_ms: raw['group_wait_ms'],
    kill_wait_ms: raw['kill_wait_ms'],
  };
}

export type FsIdent = { readonly dev: string; readonly ino: string };
export type CreatedIdent = FsIdent & { readonly kind: 'file' | 'dir' };

export type FailReason = 'launch_refused' | 'aborted' | 'capture_failed';

export type HelperReport =
  | {
      readonly v: 1;
      readonly ok: true;
      readonly exit_code: number | null;
      readonly signal: string | null;
      /** 子进程所在进程组(`detached` 的首进程,pgid = pid)。 */
      readonly pgid: number;
      readonly created: readonly string[];
      readonly group_gone: true;
      readonly run_dir: FsIdent;
      readonly ids: Readonly<Record<string, CreatedIdent>>;
    }
  | {
      readonly v: 1;
      readonly ok: false;
      readonly reason: FailReason;
      readonly group_gone: boolean;
    };

export function encodeReport(r: HelperReport): string {
  return JSON.stringify(r) + '\n';
}

const OK_KEYS = [
  'created',
  'exit_code',
  'group_gone',
  'ids',
  'ok',
  'pgid',
  'run_dir',
  'signal',
  'v',
];
const FAIL_KEYS = ['group_gone', 'ok', 'reason', 'v'];
const IDENT_KEYS = ['dev', 'ino'];
const CIDENT_KEYS = ['dev', 'ino', 'kind'];

const identOf = (x: unknown): FsIdent | null => {
  if (!isRecord(x) || !keysIs(x, IDENT_KEYS)) return null;
  const dev = x['dev'];
  const ino = x['ino'];
  return typeof dev === 'string' && DIGITS.test(dev) && typeof ino === 'string' && DIGITS.test(ino)
    ? { dev, ino }
    : null;
};
const cidentOf = (x: unknown): CreatedIdent | null => {
  if (!isRecord(x) || !keysIs(x, CIDENT_KEYS)) return null;
  const id = identOf({ dev: x['dev'], ino: x['ino'] });
  const kind = x['kind'];
  return id !== null && (kind === 'file' || kind === 'dir') ? { ...id, kind } : null;
};

/**
 * 主进程侧:严格解析助手的报告(恰一行、以换行结尾、固定字段);任何不符 → null。
 * 返回值是**新构造**的对象(不含任何未知字段)。
 */
export function parseReport(text: string): HelperReport | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > REPORT_MAX_BYTES) return null;
  if (!text.endsWith('\n') || text.indexOf('\n') !== text.length - 1) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw['v'] !== PROTOCOL_VERSION) return null;
  if (raw['ok'] === false) {
    const reason = raw['reason'];
    if (
      !keysIs(raw, FAIL_KEYS) ||
      typeof raw['group_gone'] !== 'boolean' ||
      (reason !== 'launch_refused' && reason !== 'aborted' && reason !== 'capture_failed')
    )
      return null;
    return { v: 1, ok: false, reason, group_gone: raw['group_gone'] };
  }
  if (raw['ok'] !== true || !keysIs(raw, OK_KEYS) || raw['group_gone'] !== true) return null;
  const code = raw['exit_code'];
  const sig = raw['signal'];
  const pgid = raw['pgid'];
  if (
    !(code === null || (typeof code === 'number' && Number.isSafeInteger(code))) ||
    !(sig === null || (typeof sig === 'string' && SIGNAL_RE.test(sig))) ||
    typeof pgid !== 'number' ||
    !Number.isSafeInteger(pgid) ||
    pgid <= 1
  )
    return null;
  const created = raw['created'];
  if (
    !Array.isArray(created) ||
    created.length !== CREATED_NAMES.length ||
    !created.every((n, i) => n === CREATED_NAMES[i])
  )
    return null;
  const run = identOf(raw['run_dir']);
  const idsRaw = raw['ids'];
  if (run === null || !isRecord(idsRaw) || !keysIs(idsRaw, [...CREATED_NAMES].sort())) return null;
  const ids: Record<string, CreatedIdent> = {};
  for (const n of CREATED_NAMES) {
    const c = cidentOf(idsRaw[n]);
    if (c === null) return null;
    ids[n] = c;
  }
  return {
    v: 1,
    ok: true,
    exit_code: code,
    signal: sig,
    pgid,
    created: [...CREATED_NAMES],
    group_gone: true,
    run_dir: run,
    ids,
  };
}
