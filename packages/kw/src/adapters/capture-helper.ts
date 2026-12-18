/**
 * 采集启动助手(独立入口;CONTRACT §19.19;S5.5-c1):用**相对名**在已核对身份的运行目录里创建采集文件与目录,
 * 再启动目标子进程(stdout / stderr 直接指向刚建好的两个文件),等子进程**和它的整个进程组**都消失后同步落盘并报告。
 *
 * Node 没有 openat,主进程也不能 chdir(全局副作用):所以由本进程 `chdir(run_dir)` 后,cwd 就是内核持有的目录引用,
 * 此后按相对名创建的对象落在**这个目录对象**里,不再按原路径解析(进入后即使原路径被改名 / 换成链接也一样)。
 * 进入前目录已被换 → 身份比对拒绝;进入后目录对象被移进工具仓库 → `realpath('.')` 复核挡下(仍有极小窗口,见契约)。
 *
 * 只由 `capture-spawn.ts` 以「完整给定的 env + 一个 JSON 参数」启动(无 shell)。子进程的环境就是本进程的环境(密钥不进 argv)。
 * 报告只有一行固定字段 JSON(不含路径、不含子进程输出);本进程的 stderr 被主进程丢弃。
 * stdin 是控制管道:EOF = 中止(`kill(-pgid, SIGKILL)` 并等进程组消失,报告 `aborted`)。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  constants as C,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  CREATED_NAMES,
  DIR_CHANNELS,
  FILE_CHANNELS,
  NAME_OF,
  encodeReport,
  parseHelperConfig,
  type CreatedIdent,
  type FailReason,
  type HelperConfig,
  type HelperReport,
} from './capture-protocol.js';

type Fail = { readonly reason: FailReason; readonly group_gone: boolean };
const refuse = (reason: FailReason, group_gone = true): Fail => ({ reason, group_gone });

const idOf = (st: { dev: bigint; ino: bigint }): { dev: string; ino: string } => ({
  dev: st.dev.toString(),
  ino: st.ino.toString(),
});

/** 路径分量级的包含(祖先 / 后代 / 相等)。 */
const comps = (p: string): string[] => p.split('/').filter((c) => c.length > 0);
function overlaps(a: string, b: string): boolean {
  const x = comps(a);
  const y = comps(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** 进程组是否仍有成员:`kill(-pgid, 0)` 成功 / EPERM = 仍在;ESRCH = 已无。其他错误按「仍在」。 */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return !(typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'ESRCH');
  }
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitGone(pgid: number, limitMs: number): Promise<boolean> {
  const until = Date.now() + limitMs;
  for (;;) {
    if (!groupAlive(pgid)) return true;
    if (Date.now() >= until) return false;
    await delay(5);
  }
}

type Created = {
  readonly fdOut: number;
  readonly fdErr: number;
};

/** 相对名创建:两个文件 O_CREAT|O_EXCL|O_NOFOLLOW(0600),四个目录 mkdir(0700);全部复核类型与权限位。 */
function createAll(): Created {
  const flags = C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW | C.O_WRONLY;
  // MUTATION-ANCHOR: M-CAP-RELATIVE-EXCL(采集文件必须以相对名 O_CREAT|O_EXCL|O_NOFOLLOW 建立:已存在 / 是链接即拒,不复用、不跟随)
  const fdOut = openSync(NAME_OF.proc_stdout, flags, 0o600);
  let fdErr = -1;
  try {
    fdErr = openSync(NAME_OF.proc_stderr, flags, 0o600);
    for (const fd of [fdOut, fdErr]) {
      const st = fstatSync(fd, { bigint: true });
      if (!st.isFile() || (Number(st.mode) & 0o7777) !== 0o600) throw new Error('mode');
    }
    for (const ch of DIR_CHANNELS) {
      const n = NAME_OF[ch];
      mkdirSync(n, { mode: 0o700 });
      const st = lstatSync(n, { bigint: true });
      if (!st.isDirectory() || st.isSymbolicLink() || (Number(st.mode) & 0o7777) !== 0o700)
        throw new Error('dir');
    }
  } catch (e) {
    // 创建中途失败:不留打开的 fd(助手随后退出,这里只求代码自洽)
    for (const fd of [fdOut, fdErr]) {
      try {
        if (fd >= 0) closeSync(fd);
      } catch {
        /* 已关闭 */
      }
    }
    throw e;
  }
  return { fdOut, fdErr };
}

function syncDir(name: string): void {
  const fd = openSync(name, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function collectIds(): Record<string, CreatedIdent> {
  const ids: Record<string, CreatedIdent> = {};
  for (const ch of FILE_CHANNELS) {
    const st = lstatSync(NAME_OF[ch], { bigint: true });
    if (!st.isFile()) throw new Error('kind');
    ids[NAME_OF[ch]] = { ...idOf(st), kind: 'file' };
  }
  for (const ch of DIR_CHANNELS) {
    const st = lstatSync(NAME_OF[ch], { bigint: true });
    if (!st.isDirectory()) throw new Error('kind');
    ids[NAME_OF[ch]] = { ...idOf(st), kind: 'dir' };
  }
  return ids;
}

export type HelperIo = {
  /** 控制管道:EOF / 关闭时调用 `cb`(只调用一次)。 */
  onControlEof(cb: () => void): void;
  /** 写出报告并结束(只调用一次)。 */
  finish(report: HelperReport): void;
};

/** 助手主流程(只在本文件作为入口时由 `main()` 调用;不导出给别的模块)。 */
async function run(cfg: HelperConfig, io: HelperIo): Promise<HelperReport> {
  let aborted = false;
  let pgid = 0;
  /** 已确认进程组消失:此后不再向 -pgid 发信号(pgid 可能已被系统复用给别的组)。 */
  let gone = false;
  const killGroup = (): void => {
    // 只有 pid 是 > 1 的安全整数才做 -pgid 探测与 SIGKILL(`kill(-1)` = 全部进程,`kill(0)` = 本组)
    if (!gone && Number.isSafeInteger(pgid) && pgid > 1) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        /* ESRCH:已无成员 */
      }
    }
  };
  io.onControlEof(() => {
    aborted = true;
    killGroup();
  });

  const fail = (f: Fail): HelperReport => ({
    v: 1,
    ok: false,
    reason: f.reason,
    group_gone: f.group_gone,
  });

  // ① 进入运行目录;② 身份 + realpath 复核
  let created: Created;
  try {
    process.chdir(cfg.run_dir);
    const here = statSync('.', { bigint: true });
    // MUTATION-ANCHOR: M-CAP-IDENTITY(进入后 stat('.') 的 dev:ino 必须等于主进程建目录后记录的身份:进入前被换即拒)
    if (
      !here.isDirectory() ||
      here.dev.toString() !== cfg.run_dev ||
      here.ino.toString() !== cfg.run_ino
    )
      return fail(refuse('launch_refused'));
    const real = realpathSync('.');
    // MUTATION-ANCHOR: M-CAP-REALPATH(进入后 realpath('.') 必须等于预期、且不与工具仓库互含:挡「目录对象被移进工具仓库」)
    if (real !== cfg.expect_real || overlaps(real, cfg.tool_repo_root))
      return fail(refuse('launch_refused'));
    // ④ 相对名创建
    created = createAll();
  } catch {
    return fail(refuse('launch_refused'));
  }
  const { fdOut, fdErr } = created;
  const closeFds = (): void => {
    for (const fd of [fdOut, fdErr]) {
      try {
        closeSync(fd);
      } catch {
        /* 已关闭 */
      }
    }
  };
  if (aborted) {
    closeFds();
    return fail(refuse('aborted'));
  }

  // ⑤ 启动子进程:stdout / stderr 直接指向刚建好的文件;detached = 独立进程组(pgid = pid)
  let child: ChildProcess;
  try {
    child = spawn(cfg.child_file, [...cfg.child_args], {
      cwd: cfg.child_cwd,
      env: process.env,
      stdio: ['ignore', fdOut, fdErr],
      detached: true,
      shell: false,
      windowsHide: true,
    });
  } catch {
    closeFds();
    return fail(refuse('launch_refused'));
  }
  const started = await new Promise<boolean>((resolve) => {
    child.once('spawn', () => resolve(true));
    child.once('error', () => resolve(false));
  });
  if (!started) {
    closeFds();
    return fail(refuse('launch_refused'));
  }
  child.on('error', () => undefined);
  const pid = child.pid;
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) {
    child.kill('SIGKILL');
    closeFds();
    return fail(refuse('capture_failed', false));
  }
  pgid = pid;
  if (aborted) killGroup();

  // ⑥ 等子进程退出,再等整个进程组消失
  const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let goneInTime: boolean;
  if (aborted) {
    killGroup();
    goneInTime = await waitGone(pgid, cfg.kill_wait_ms);
    gone = goneInTime;
  } else {
    // MUTATION-ANCHOR: M-CAP-GROUP-WAIT(子进程退出后必须等整个进程组消失:孙进程仍持有两个采集 fd,未消失就签发 = 停写证明说谎)
    goneInTime = await waitGone(pgid, cfg.group_wait_ms);
    gone = goneInTime;
    if (!goneInTime) {
      // MUTATION-ANCHOR: M-CAP-GROUP-KILL(超过上限仍未消失:SIGKILL 整组并记 capture_failed,不签发)
      killGroup();
      const killed = await waitGone(pgid, cfg.kill_wait_ms);
      gone = killed;
      closeFds();
      return fail(refuse('capture_failed', killed));
    }
  }
  if (aborted) {
    closeFds();
    return fail(refuse('aborted', goneInTime));
  }

  // ⑦ 落盘:两个 fd、运行目录本身与四个子目录
  try {
    fsyncSync(fdOut);
    fsyncSync(fdErr);
    closeFds();
    for (const ch of DIR_CHANNELS) syncDir(NAME_OF[ch]);
    syncDir('.');
    const ids = collectIds();
    const here = statSync('.', { bigint: true });
    return {
      v: 1,
      ok: true,
      exit_code: exit.code,
      signal: exit.signal,
      pgid,
      created: [...CREATED_NAMES],
      group_gone: true,
      run_dir: idOf(here),
      ids,
    };
  } catch {
    closeFds();
    return fail(refuse('capture_failed'));
  }
}

/** 真实入口:读 argv[2] 的 JSON 配置,stdin 作控制管道,stdout 写一行报告。 */
async function main(): Promise<void> {
  const cfg = parseHelperConfig(process.argv[2]);
  let done = false;
  let eof: (() => void) | null = null;
  let eofSeen = false;
  const finish = (report: HelperReport): void => {
    if (done) return;
    done = true;
    // 结束后的 EOF 不再触发中止(进程组已确认消失,pgid 可能已被复用)
    eof = null;
    eofSeen = true;
    process.stdin.destroy();
    process.stdout.write(encodeReport(report));
  };
  if (cfg === null) {
    finish({ v: 1, ok: false, reason: 'launch_refused', group_gone: true });
    return;
  }
  const fire = (): void => {
    if (eofSeen) return;
    eofSeen = true;
    if (eof !== null) eof();
  };
  process.stdin.on('end', fire);
  process.stdin.on('close', fire);
  process.stdin.on('error', fire);
  process.stdin.resume();
  const io: HelperIo = {
    onControlEof(cb) {
      eof = cb;
      if (eofSeen) cb();
    },
    finish,
  };
  let report: HelperReport;
  try {
    report = await run(cfg, io);
  } catch {
    report = { v: 1, ok: false, reason: 'capture_failed', group_gone: false };
  }
  finish(report);
}

/** 仅当本文件就是进程入口时运行(被别的模块 import 时不产生副作用)。 */
function isEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}
if (isEntry()) void main();
