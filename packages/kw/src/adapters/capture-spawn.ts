/**
 * 采集端口的真实实现(CONTRACT §19.19;S5.5-c1;`child_process` 的文件级例外之一,另一个是 `capture-helper.ts`)。
 *
 * 主进程**不**自己建采集文件、**不** chdir:它只做「核验捕获根 → 独占建运行目录 → 记录其身份 → 以参数数组 + 完整给定的 env
 * 启动助手」,助手在进入该目录后用相对名建文件并启动目标子进程。助手退出后,主进程**重新核对**6 个根再签发凭据。
 *
 * 失败一律是判别联合(`refused` / `failed` / `aborted`),不抛、不带路径 / 环境 / 子进程输出;`receipts()` 只抛无消息的
 * `CaptureFailedError`。助手的 stderr 被丢弃,报告行按字段严格解析后**重新构造**。
 * 适配器不引 `leakscan/`:捕获根核验规则由消费方作为 `CaptureRootVerifier` 注入。
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { identityOf, type FsPort } from '../ports/fs.js';
import {
  CAPTURE_CHANNELS,
  CaptureFailedError,
  type CaptureChannelId,
  type CapturePort,
  type CaptureReceiptData,
  type CaptureRootVerifier,
  type CaptureSession,
  type LaunchRequest,
  type LaunchResult,
} from '../ports/capture.js';
import { sha256Hex } from '../util/hash.js';
import {
  DIR_CHANNELS,
  DIR_ENV_OF,
  NAME_OF,
  REPORT_MAX_BYTES,
  RUN_ID_RE,
  encodeHelperConfig,
  isAbsCanonical,
  parseReport,
  type HelperConfig,
  type HelperReport,
} from './capture-protocol.js';

/** 注入缝:缺省真 `spawn`;测试给受控包装(真 spawn 在离线测试进程里被打桩)。 */
export type SpawnFn = typeof spawn;

export type CaptureLimits = {
  /** 子进程退出后等整个进程组消失的上限(到点 SIGKILL 整组并记 `capture_failed`)。 */
  readonly group_wait_ms: number;
  /** SIGKILL 之后等进程组消失的上限。 */
  readonly kill_wait_ms: number;
  /** 收到中止信号后等助手退出的上限(到点 SIGKILL 助手并报 `failed`)。 */
  readonly helper_abort_wait_ms: number;
};

export const DEFAULT_CAPTURE_LIMITS: Readonly<CaptureLimits> = Object.freeze({
  group_wait_ms: 10_000,
  kill_wait_ms: 10_000,
  helper_abort_wait_ms: 30_000,
});

export type CaptureSpawnDeps = {
  /** 只要这三个操作;`mkdir` 须已存在即抛(`FsExistsError`)并忽略 umask(`NodeFs` 满足)。 */
  readonly fs: Pick<FsPort, 'lstat' | 'realpath' | 'mkdir'>;
  /** 缺省真 `spawn`(组装处不必自己引 child_process)。 */
  readonly spawn?: SpawnFn;
  readonly uid: number;
  /** 助手入口(`capture-helper.js`)的绝对路径。 */
  readonly helperPath: string;
  /** 在任何写入之前调用;抛出 = 拒绝。 */
  readonly verifyRoot: CaptureRootVerifier;
  /** 32 位小写十六进制随机数(`capture_id` 的随机成分);缺省 `crypto.randomBytes`。 */
  readonly randomHex32?: () => string;
  readonly limits?: Partial<CaptureLimits>;
  /** 进程组是否仍有成员;缺省 `process.kill(-pgid, 0)`。 */
  readonly groupProbe?: (pgid: number) => boolean;
  /** 定时器缝;返回取消函数。缺省 `setTimeout`。 */
  readonly schedule?: (ms: number, fn: () => void) => () => void;
};

const HEX32 = /^[0-9a-f]{32}$/;
const ENV_MAX = 2048;

const defaultProbe = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return !(typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'ESRCH');
  }
};
const defaultSchedule = (ms: number, fn: () => void): (() => void) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

type Snap = {
  readonly run_id: string;
  readonly capture_root: string;
  readonly tool_repo_root: string;
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
};

const plain = (s: unknown): s is string =>
  typeof s === 'string' && s.length <= 8192 && !s.includes('\0');

/**
 * 入参一次性快照(首个 await 之前):形状不符 → null(= `refused`)。`child.env` 含 `KW_CAPTURE_*` 四个名字之一 → null
 * (不静默覆盖)。此后只用副本,不再读调用方的对象。
 */
function snapshot(req: LaunchRequest): Snap | null {
  try {
    const r = req as unknown as Record<string, unknown>;
    const run_id = r['run_id'];
    const capture_root = r['capture_root'];
    const tool_repo_root = r['tool_repo_root'];
    const signal = r['signal'];
    const child = r['child'];
    if (
      typeof run_id !== 'string' ||
      !RUN_ID_RE.test(run_id) ||
      !isAbsCanonical(capture_root) ||
      !isAbsCanonical(tool_repo_root) ||
      !(signal instanceof AbortSignal) ||
      typeof child !== 'object' ||
      child === null
    )
      return null;
    const c = child as Record<string, unknown>;
    const file = c['file'];
    const cwd = c['cwd'];
    const argsIn = c['args'];
    const envIn = c['env'];
    if (
      !plain(file) ||
      file.length === 0 ||
      !isAbsCanonical(cwd) ||
      !Array.isArray(argsIn) ||
      argsIn.length > 512 ||
      typeof envIn !== 'object' ||
      envIn === null ||
      Array.isArray(envIn)
    )
      return null;
    const args: string[] = [];
    for (const a of argsIn as unknown[]) {
      if (!plain(a)) return null;
      args.push(a);
    }
    const reserved = new Set<string>(Object.values(DIR_ENV_OF));
    const env: Record<string, string> = {};
    const keys = Object.keys(envIn);
    if (keys.length > ENV_MAX) return null;
    for (const k of keys) {
      const v = (envIn as Record<string, unknown>)[k];
      // MUTATION-ANCHOR: M-CAP-ENV-RESERVED(调用方 env 含 KW_CAPTURE_* 四个名字之一即拒,不静默覆盖)
      if (k.length === 0 || k.includes('=') || k.includes('\0') || reserved.has(k) || !plain(v))
        return null;
      env[k] = v;
    }
    return { run_id, capture_root, tool_repo_root, file, args, cwd, env, signal };
  } catch {
    return null;
  }
}

const REFUSED: LaunchResult = Object.freeze({ kind: 'refused' });
const FAILED: LaunchResult = Object.freeze({ kind: 'failed' });
const ABORTED: LaunchResult = Object.freeze({ kind: 'aborted' });

export function createCapturePort(deps: CaptureSpawnDeps): CapturePort {
  const d = {
    fs: deps.fs,
    spawn: deps.spawn ?? spawn,
    uid: deps.uid,
    helperPath: deps.helperPath,
    verifyRoot: deps.verifyRoot,
    random: deps.randomHex32 ?? ((): string => randomBytes(16).toString('hex')),
    probe: deps.groupProbe ?? defaultProbe,
    schedule: deps.schedule ?? defaultSchedule,
    limits: { ...DEFAULT_CAPTURE_LIMITS, ...(deps.limits ?? {}) } as CaptureLimits,
  };
  if (
    !isAbsCanonical(d.helperPath) ||
    typeof d.uid !== 'number' ||
    typeof d.verifyRoot !== 'function' ||
    !Object.values(d.limits).every((n) => Number.isSafeInteger(n) && n >= 1)
  )
    throw new Error('capture-spawn: invalid dependencies');

  async function launch(req: LaunchRequest): Promise<LaunchResult> {
    const snap = snapshot(req);
    if (snap === null) return REFUSED;
    // 入口已中止:不建目录、不启助手
    if (snap.signal.aborted) return ABORTED;
    // MUTATION-ANCHOR: M-CAP-VERIFY-BEFORE-WRITE(捕获根核验必须先于任何写入:核验不过时零写入、助手未启动)
    try {
      await d.verifyRoot(snap.capture_root, snap.tool_repo_root);
    } catch {
      return REFUSED;
    }
    if (snap.signal.aborted) return ABORTED;
    const runDir = `${snap.capture_root}/${snap.run_id}`;
    let ident: { dev: string; ino: string };
    try {
      // 独占创建:已存在即拒(不复用、不续写)
      // MUTATION-ANCHOR: M-CAP-RUNDIR-EXCL(运行目录独占创建:已存在 → refused)
      await d.fs.mkdir(runDir, 0o700);
      const st = await d.fs.lstat(runDir);
      if (st.kind !== 'dir' || (st.mode & 0o7777) !== 0o700 || st.uid !== d.uid) return REFUSED;
      if ((await d.fs.realpath(runDir)) !== runDir) return REFUSED;
      ident = { dev: st.dev, ino: st.ino };
    } catch {
      return REFUSED;
    }
    if (snap.signal.aborted) return ABORTED;
    const cfg: HelperConfig = {
      v: 1,
      run_id: snap.run_id,
      run_dir: runDir,
      run_dev: ident.dev,
      run_ino: ident.ino,
      expect_real: runDir,
      tool_repo_root: snap.tool_repo_root,
      child_file: snap.file,
      child_args: snap.args,
      child_cwd: snap.cwd,
      group_wait_ms: d.limits.group_wait_ms,
      kill_wait_ms: d.limits.kill_wait_ms,
    };
    const dirEnv: Record<string, string> = {};
    for (const ch of DIR_CHANNELS) dirEnv[DIR_ENV_OF[ch]] = `${runDir}/${NAME_OF[ch]}`;
    const env = { ...snap.env, ...dirEnv };
    return runHelper(snap, cfg, env, ident);
  }

  function runHelper(
    snap: Snap,
    cfg: HelperConfig,
    env: Record<string, string>,
    ident: { dev: string; ino: string },
  ): Promise<LaunchResult> {
    return new Promise<LaunchResult>((resolve) => {
      let helper: ReturnType<SpawnFn>;
      try {
        helper = d.spawn(process.execPath, [d.helperPath, encodeHelperConfig(cfg)], {
          cwd: '/',
          env,
          shell: false,
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
        });
      } catch {
        resolve(REFUSED);
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let overflow = false;
      let spawned = false;
      let settled = false;
      let cancelKill: (() => void) | null = null;
      const onAbort = (): void => {
        try {
          helper.stdin?.end(); // EOF = 中止协议:助手 SIGKILL 整组、等其消失、落盘后报告 aborted
        } catch {
          /* 已关闭 */
        }
        if (cancelKill === null)
          cancelKill = d.schedule(d.limits.helper_abort_wait_ms, () => {
            helper.kill('SIGKILL');
          });
      };
      const done = (r: LaunchResult): void => {
        if (settled) return;
        settled = true;
        snap.signal.removeEventListener('abort', onAbort);
        if (cancelKill !== null) cancelKill();
        resolve(r);
      };
      helper.stdin?.on('error', () => undefined);
      helper.once('spawn', () => {
        spawned = true;
      });
      helper.once('error', () => done(spawned ? FAILED : REFUSED));
      helper.stdout?.on('data', (b: Buffer) => {
        if (settled) return;
        total += b.length;
        if (total > REPORT_MAX_BYTES) {
          overflow = true;
          chunks.length = 0;
          helper.kill('SIGKILL');
          return;
        }
        chunks.push(b);
      });
      helper.once('close', () => {
        if (settled) return;
        const rep = overflow ? null : parseReport(Buffer.concat(chunks).toString('utf8'));
        done(rep === null ? FAILED : outcomeOf(snap, rep, ident));
      });
      snap.signal.addEventListener('abort', onAbort, { once: true });
      if (snap.signal.aborted) onAbort();
    });
  }

  function outcomeOf(
    snap: Snap,
    rep: HelperReport,
    ident: { dev: string; ino: string },
  ): LaunchResult {
    if (!rep.ok) {
      if (rep.reason === 'launch_refused') return REFUSED;
      if (rep.reason === 'aborted' && rep.group_gone) return ABORTED;
      return FAILED;
    }
    // 助手进入的目录必须就是主进程建的那一个
    if (rep.run_dir.dev !== ident.dev || rep.run_dir.ino !== ident.ino) return FAILED;
    const rand: string[] = [];
    for (let i = 0; i < CAPTURE_CHANNELS.length; i++) {
      const r = d.random();
      if (typeof r !== 'string' || !HEX32.test(r)) return FAILED;
      rand.push(r);
    }
    return { kind: 'ok', session: makeSession(snap, rep, ident, rand) };
  }

  function makeSession(
    snap: Snap,
    rep: Extract<HelperReport, { ok: true }>,
    ident: { dev: string; ino: string },
    rand: readonly string[],
  ): CaptureSession {
    const runDir = `${snap.capture_root}/${snap.run_id}`;
    const roots = {} as Record<CaptureChannelId, string>;
    const captureIds = {} as Record<CaptureChannelId, string>;
    CAPTURE_CHANNELS.forEach((ch, i) => {
      const name = NAME_OF[ch];
      roots[ch] = `${runDir}/${name}`;
      const id = rep.ids[name];
      // MUTATION-ANCHOR: M-CAP-ID-DISTINCT(capture_id = sha256(域 ‖ run_id ‖ 频道 ‖ 根 dev:ino ‖ 32 位随机):6 个互不相同)
      captureIds[ch] = sha256Hex(
        ['kw-capture-v1', snap.run_id, ch, `${id?.dev}:${id?.ino}`, rand[i]].join('\0'),
      );
    });
    Object.freeze(roots);
    const outcome = Object.freeze({ exit_code: rep.exit_code, signal: rep.signal });
    const pgid = rep.pgid;
    return Object.freeze({
      roots,
      outcome,
      groupAlive: (): Promise<boolean> => {
        try {
          return Promise.resolve(d.probe(pgid));
        } catch {
          return Promise.resolve(true); // 探测失败按「仍存在」
        }
      },
      receipts: async (): Promise<Readonly<Record<CaptureChannelId, CaptureReceiptData>>> => {
        try {
          // MUTATION-ANCHOR: M-CAP-RECHECK(签发前主进程重新核对运行目录与 6 个根:类型 / 身份 / 权限位 / 属主 / realpath,任一不符即 capture_failed)
          const st = await d.fs.lstat(runDir);
          if (
            st.kind !== 'dir' ||
            identityOf(st) !== `${ident.dev}:${ident.ino}` ||
            (st.mode & 0o7777) !== 0o700 ||
            st.uid !== d.uid ||
            (await d.fs.realpath(runDir)) !== runDir
          )
            throw new CaptureFailedError();
          const out = {} as Record<CaptureChannelId, CaptureReceiptData>;
          for (const ch of CAPTURE_CHANNELS) {
            const name = NAME_OF[ch];
            const want = rep.ids[name];
            const s = await d.fs.lstat(roots[ch]);
            const isFile = ch === 'proc_stdout' || ch === 'proc_stderr';
            if (
              want === undefined ||
              s.kind !== (isFile ? 'file' : 'dir') ||
              want.kind !== s.kind ||
              identityOf(s) !== `${want.dev}:${want.ino}` ||
              (s.mode & 0o7777) !== (isFile ? 0o600 : 0o700) ||
              s.uid !== d.uid
            )
              throw new CaptureFailedError();
            out[ch] = Object.freeze({
              channel_id: ch,
              root_sha256: sha256Hex(roots[ch]),
              closed: true as const,
              capture_id: captureIds[ch],
            });
          }
          return Object.freeze(out);
        } catch {
          throw new CaptureFailedError();
        }
      },
    });
  }

  return Object.freeze({ launch });
}
