/**
 * KW6 §20.5 ssh 远端助手(`kw remote-store --stdio` 的业务实现)。在远端文件系统上运行 §11 的 `local` 实现:
 * 条件更新、锁、journal、崩溃恢复都是既有代码,远端进程即提交串行点;本文件只做协议、会话状态与远端自校验。
 *
 * 不变量(失败时的行为):
 *  - 每个入参经 `protocol.ts: parseRequest` 运行时校验后只用那一份;违反操作表或次序表 → 回 `fatal` 帧、断开、清本会话暂存。
 *  - `dir` 只经握手帧传入,过 PathGuard 与权限检查(属主、`0700`、无符号链接、不在工具仓库或 git 树内)与祖先 `owner` 检查;
 *    不合 → 错误应答后断开,零写。
 *  - 条件令牌、证明只在本会话内有效(逻辑 id → 本进程对象);新会话无法复用旧证明(FM12)。
 *  - 应答只带封闭码与 reason 枚举、摘要与计数;不回显路径、主机、账号、内容。
 *  - 撤销记录(§20.13 第 8 条):目录里有 `revoked` 时,除握手、`init_read` 与撤销清除操作外一律 `E_REMOTE_REVOKED`;
 *    写入者在取得存储锁之后、写之前在锁内再核一次;清除持同一把锁写撤销记录、删除与列举,故锁内看不到迟到的写。
 *  - 清除的删除范围(§20.19):帧不带路径,只删握手固定的 `dir` 顶层现列举到的名字(`owner`、`revoked`、`.lock` 除外);
 *    写撤销记录与删除之前在锁内重过目录核验,删除之前另核撤销记录与 `owner` 同属一个项目;递归删除不跟随符号链接。
 */
import { readSmallFile, writeNewFile } from '../fs/util.js';
import { PathGuard } from '../paths/guard.js';
import { KwError, isKwError } from '../ports/errors.js';
import type { Clock, DirHandle, FsPort } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import type { Anchor, Pointer, RenderedRelease, ReleaseJson } from '../ports/release.js';
import type { Head, PublishTarget } from '../ports/remote.js';
import { checkRendered } from '../publish/checks.js';
import { parseJournal, pendingOf, parsePointer, tupleEq } from '../publish/journal.js';
import { layout } from '../publish/layout.js';
import { createLocalPublishTarget } from '../publish/local-target.js';
import { parseReleaseJson } from '../publish/release-json.js';
import { acquireStoreLock } from '../publish/store.js';
import { removeTree } from '../publish/tmp.js';
import type { RepairReport, VerifiedRelease } from '../publish/types.js';
import { PostLinearizationError } from '../publish/types.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';
import {
  FrameDecoder,
  IDLE_TIMEOUT_MS,
  OP_TIMEOUT_MS,
  PROTO,
  PURGE_CAP,
  ProtoViolation,
  WIRE_LIMITS,
  allowedIn,
  assertUploadPaths,
  encodeFrame,
  isRemoteDirShape,
  parseRequest,
  partHeaders,
  splitPayload,
  wireReason,
} from './protocol.js';
import type { Frame, OpName, Request, SessionState, SetupRecord } from './protocol.js';
import { anchorOf, checkReleaseSize } from './resolve.js';

/** 远端目录里归属、初始化与分配记录的文件名(I9)。 */
export const REMOTE_FILES = Object.freeze({
  owner: 'owner',
  ready: 'ready',
  alloc: 'alloc.json',
  /** 撤销记录(§20.13 第 8 条):只由撤销清除以「不存在」条件创建,永不删除。 */
  revoked: 'revoked',
});
/** `owner` 记录里的 `proto`:I9 记录形状的版本,恒为 1(与帧协议版本 `PROTO` 无关)。 */
const OWNER_PROTO = 1;
/** 撤销清除读取 `owner` / `revoked` 的上限(两者都只由本协议以 ≤ 4096 字节的体写入)。 */
const PURGE_RECORD_BYTES = 4096;
/** 清除后目录里允许留下的名字(另有清除自己持有的锁文件)。 */
const PURGE_KEEP: ReadonlySet<string> = new Set([REMOTE_FILES.owner, REMOTE_FILES.revoked]);
/** 撤销记录在时仍放行的操作:握手、归属读取与撤销清除本身。 */
const REVOKED_EXEMPT: ReadonlySet<string> = new Set([
  'hello',
  'init_read',
  'setup_mkdir',
  'purge_records',
  'purge_revoke',
  'purge_delete',
  'purge_list',
]);
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** `setup` 写入的固定内容:分配记录初值与 `ready`。 */
export const ALLOC_INITIAL = canonicalJson({ v: 1, generation_last: 0, revisions: {} });
export const READY_RECORD = canonicalJson({ v: 1 });

export type RemoteStoreIo = {
  /** 标准输入的字节流;结束 = 对端关闭。 */
  input: AsyncIterable<Uint8Array>;
  /** 写标准输出(按序)。 */
  write(b: Uint8Array): Promise<void>;
};

export type RemoteStoreDeps = {
  fs: FsPort;
  uid: number;
  /** 远端 `kw` 所在的工具仓库树根(`dir` 不得在其内)。 */
  toolRepoRoot: string;
  clock: Clock;
  host: string;
  pid: number;
  isPidAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  newNonce: () => string;
  /** 定时器缝(单操作超时与空闲上限);返回取消函数。 */
  after: (ms: number, fn: () => void) => () => void;
  /** 测试缝:单操作超时(缺省 60 秒)。 */
  opTimeoutMs?: number;
};

export type ServeEnd =
  | { kind: 'closed' }
  | { kind: 'violation'; reason: string }
  | { kind: 'timeout'; reason: 'op_timeout' | 'idle' };

const err = (code: ConstructorParameters<typeof KwError>[0], reason?: string): KwError =>
  new KwError(code, reason === undefined ? {} : { reason });

/**
 * 握手时的目录核验(§20.5 远端自校验 + §20.13 第 3 条嵌套目录):
 *  - 文法不合 → `E_CONFIG{dir_shape}`;
 *  - 在工具仓库或 git 树内 → `E_PATH_IN_TOOL_REPO` / `E_PATH_IN_GIT_TREE`;路径含符号链接 → `E_PATH_SYMLINK`;
 *  - 任一祖先目录带 `owner` → `E_BACKEND_UNAVAILABLE{nested_dir}`;
 *  - 目录在:须是目录、属主为本账号、权限恰 `0700`、祖先对组 / 其他不可写;目录缺:父目录须在(返回 `absent`,只许 setup 建)。
 */
export async function guardRemoteDir(
  d: Pick<RemoteStoreDeps, 'fs' | 'uid' | 'toolRepoRoot'>,
  dir: string,
): Promise<'present' | 'absent'> {
  // MUTATION-ANCHOR: M-SSH-ROOT-GUARD
  if (!isRemoteDirShape(dir)) throw err('E_CONFIG', 'dir_shape');
  const guard = new PathGuard({
    fs: d.fs,
    uid: d.uid,
    toolRepoRoot: d.toolRepoRoot,
    allowInsideGit: false,
  });
  const real = await guard.checkOutput(dir);
  if (real !== dir) throw err('E_PATH_SYMLINK', 'symlink');
  const parts = dir.split('/').filter((s) => s.length > 0);
  for (let n = parts.length - 1; n >= 0; n--) {
    const anc = n === 0 ? '' : `/${parts.slice(0, n).join('/')}`;
    try {
      await d.fs.lstat(`${anc}/${REMOTE_FILES.owner}`);
      // MUTATION-ANCHOR: M-RC-NESTED-DIR
      throw err('E_BACKEND_UNAVAILABLE', 'nested_dir');
    } catch (e) {
      if (!(e instanceof FsNotFoundError)) throw e;
    }
  }
  let st;
  try {
    st = await d.fs.lstat(dir);
  } catch (e) {
    if (!(e instanceof FsNotFoundError)) throw e;
    const parent = `/${parts.slice(0, -1).join('/')}`;
    const ps = await d.fs.lstat(parent).catch(() => null);
    if (ps === null || ps.kind !== 'dir') throw err('E_PATH_PERMS', 'parent_missing');
    await guard.checkDirPerms(dir);
    return 'absent';
  }
  if (st.kind !== 'dir') throw err('E_PATH_PERMS', 'not_dir');
  if (st.uid !== d.uid) throw err('E_PATH_PERMS', 'owner');
  if ((st.mode & 0o777) !== 0o700) throw err('E_PATH_PERMS', 'mode');
  await guard.checkDirPerms(dir);
  return 'present';
}

/** 版本前缀下的全部文件(相对路径,排序)。前缀不存在 → 空。 */
async function walkFiles(fs: FsPort, root: string, rel = ''): Promise<string[]> {
  let dh;
  try {
    dh = await fs.opendir(rel === '' ? root : `${root}/${rel}`);
  } catch (e) {
    if (e instanceof FsNotFoundError && rel === '') return [];
    throw e;
  }
  let ents;
  try {
    ents = await dh.readdir();
  } finally {
    await dh.close();
  }
  const out: string[] = [];
  for (const e of ents) {
    const p = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.kind === 'dir') out.push(...(await walkFiles(fs, root, p)));
    else out.push(p);
  }
  return out.sort();
}

async function exists(fs: FsPort, p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch (e) {
    if (e instanceof FsNotFoundError) return false;
    throw e;
  }
}

/** `createIfAbsent` 为 owner 写的临时文件名。 */
const isOwnerTmp = (n: string): boolean => n.startsWith(`.${REMOTE_FILES.owner}.tmp-`);

/** 以「不存在」条件创建(内容完整后才可见:先写临时文件再 link)。已存在 → false。 */
async function createIfAbsent(
  d: RemoteStoreDeps,
  dir: string,
  name: string,
  bytes: Uint8Array,
): Promise<boolean> {
  const tmp = `${dir}/.${name}.tmp-${d.newNonce()}`;
  await writeNewFile(d.fs, tmp, bytes);
  try {
    await d.fs.link(tmp, `${dir}/${name}`);
    await d.fs.fsyncDir(dir);
    return true;
  } catch (e) {
    if (e instanceof FsExistsError) return false;
    throw e;
  } finally {
    await d.fs.unlink(tmp).catch(() => undefined);
  }
}

/** `setup_put` 的内容形状(远端自校验):owner 封闭形状;alloc / ready 只接受初值。 */
function checkSetupBody(name: SetupRecord, body: Uint8Array): void {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(body);
  if (name === 'alloc') {
    if (text !== ALLOC_INITIAL) throw err('E_STATE_CORRUPT', 'alloc_initial');
    return;
  }
  if (name === 'ready') {
    if (text !== READY_RECORD) throw err('E_STATE_CORRUPT', 'ready_shape');
    return;
  }
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw err('E_STORE_CORRUPT', 'owner_shape');
  }
  if (
    typeof o !== 'object' ||
    o === null ||
    Array.isArray(o) ||
    Object.keys(o).sort().join(',') !== 'corpus_class,project,proto,v' ||
    o['v'] !== 1 ||
    o['proto'] !== OWNER_PROTO ||
    typeof o['project'] !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o['project']) ||
    (o['corpus_class'] !== 'fixture' && o['corpus_class'] !== 'real') ||
    canonicalJson(o) !== text
  )
    throw err('E_STORE_CORRUPT', 'owner_shape');
}

type Staging = {
  release_id: string;
  files: number;
  bytes: number;
  done: Map<string, Uint8Array>;
  cur: { path: string; seq: number; chunks: Uint8Array[]; size: number } | null;
  total: number;
};

/** 会话事实(与 `SessionState` 分开记,用于第二道准入闸)。 */
export type SessionFacts = {
  /** 握手已固定 `dir`。 */
  readonly handshaken: boolean;
  /** 目录已在、存放实现已打开。 */
  readonly target: boolean;
  /** 有进行中的暂存。 */
  readonly staging: boolean;
};

/**
 * 请求准入:先过次序表(`order`),再核该操作所依赖的会话事实(`state`)。次序表正确时第二道闸不可达;
 * 它在次序表漂移时兜住「未握手就以空 `dir` 读写文件」「无暂存就收段 / 落前缀」这类后果(fail-closed)。
 * 返回违例 reason,或 `null` = 放行。
 */
export function admit(st: SessionState, op: OpName, f: SessionFacts): 'order' | 'state' | null {
  if (!allowedIn(st, op)) return 'order';
  // MUTATION-ANCHOR: M-SSH-STATE-PRECOND
  if (!factsAllow(op, f)) return 'state';
  return null;
}

function factsAllow(op: OpName, f: SessionFacts): boolean {
  // MUTATION-ANCHOR: M-SSH-STATE-HELLO-ONCE
  if (op === 'hello') return !f.handshaken;
  // MUTATION-ANCHOR: M-SSH-STATE-HANDSHAKEN
  if (!f.handshaken) return false;
  // MUTATION-ANCHOR: M-SSH-STATE-MKDIR-ONCE
  if (op === 'setup_mkdir') return !f.target;
  // MUTATION-ANCHOR: M-SSH-STATE-TARGET
  if (!f.target) return false;
  // MUTATION-ANCHOR: M-SSH-STATE-STAGING
  if (op === 'stage_part' || op === 'prefix_write') return f.staging;
  return true;
}

const concat = (chunks: readonly Uint8Array[], size: number): Uint8Array => {
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
};

/**
 * 跑一个会话(直到对端关闭、违例或超时)。远端进程在它返回后退出。
 * 每个请求恰一个应答;应答前收到下一帧 = 违例(一次只有一个在途请求)。
 */
export async function serveRemoteStore(io: RemoteStoreIo, d: RemoteStoreDeps): Promise<ServeEnd> {
  const opTimeout = d.opTimeoutMs ?? OP_TIMEOUT_MS;
  const decoder = new FrameDecoder();
  const queue: Frame[] = [];
  let busy = false;
  let ended = false;
  let fatal: string | null = null;
  let wake: (() => void) | null = null;
  const poke = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  void (async () => {
    try {
      for await (const chunk of io.input) {
        let frames: Frame[];
        try {
          frames = decoder.push(chunk);
        } catch (e) {
          fatal = e instanceof ProtoViolation ? e.reason : 'frame';
          break;
        }
        if (frames.length > 0 && (busy || queue.length > 0 || frames.length > 1)) {
          fatal = 'in_flight';
          break;
        }
        queue.push(...frames);
        if (fatal !== null) break;
        poke();
      }
    } catch {
      /* 输入流出错 = 对端断开 */
    }
    ended = true;
    poke();
  })();

  // 会话状态
  let state: SessionState = 'init';
  let lastId = 0;
  let dir = '';
  /**
   * 握手(或本会话建目录)时核验过的存放目录的打开句柄,会话结束才关(§20.19 第 4 条)。清除的读、写、删、列举只对这一个
   * 目录对象做:每次核验拿路径的 `lstat` 身份与句柄的身份(打开时 `fstat` 所得)比。持有句柄期间原目录的 inode 不会被回收,
   * 原目录即使被删,文件系统也不能把同一个 `dev:ino` 分给路径上新建的目录,只存身份值做不到这一点。
   */
  let held: DirHandle | null = null;
  /** 会话已结束(句柄已关):之后才完成的绑定不再持有句柄。 */
  let over = false;
  /**
   * 本会话清除所针对的项目(§20.19 第 4 条):`purge_revoke` 在锁内核过 `owner` 之后绑定,一个会话只绑一个项目;
   * `purge_delete` 要求 `owner` 与撤销记录的项目都等于它,未绑定不删。
   */
  let purgeProject: string | null = null;
  let target: PublishTarget<RepairReport> | null = null;
  const conds = new Map<string, Head>();
  const allocConds = new Map<string, string | null>();
  let condSeq = 0;
  let allocSeq = 0;
  let proofSeq = 0;
  let proof: { id: string; value: VerifiedRelease; anchor: Anchor } | null = null;
  let commitSig: string | null = null;
  let staging: Staging | null = null;
  let staged: { release: ReleaseJson; rendered: RenderedRelease } | null = null;

  /** 撤销记录是否在(只看存在,不解析)。 */
  const revokedNow = (): Promise<boolean> => exists(d.fs, `${dir}/${REMOTE_FILES.revoked}`);
  /** 撤销清除用的存储环境:同一把锁,锁内不做撤销核对(清除正是在撤销之后执行)。 */
  const purgeEnv = {
    fs: d.fs,
    clock: d.clock,
    host: d.host,
    pid: d.pid,
    isPidAlive: d.isPidAlive,
    sleep: d.sleep,
    newNonce: d.newNonce,
  };
  /** 写入者的存储环境:取得存储锁之后、写之前先核撤销记录(§20.13 第 8 条第 3 步)。 */
  const storeEnv = {
    ...purgeEnv,
    lockedCheck: async (): Promise<void> => {
      // MUTATION-ANCHOR: M-RC-REVOKED-LOCKED
      if (await revokedNow()) throw err('E_REMOTE_REVOKED');
    },
  };
  const openTarget = (): PublishTarget<RepairReport> =>
    createLocalPublishTarget({ ...storeEnv, root: dir });
  /** 撤销清除读 `owner` / `revoked`:缺失 -> null;不是普通文件、超限或不是 UTF-8 -> `E_STORE_CORRUPT{record_shape}`。 */
  const purgeRecord = async (name: string): Promise<string | null> => {
    let b: Uint8Array | null;
    try {
      b = await readSmallFile(d.fs, `${dir}/${name}`, PURGE_RECORD_BYTES);
    } catch {
      throw err('E_STORE_CORRUPT', 'record_shape');
    }
    if (b === null) return null;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(b);
    } catch {
      throw err('E_STORE_CORRUPT', 'record_shape');
    }
  };
  /** 目录对象身份(`lstat` 不跟随符号链接);不存在或读不到 -> null。 */
  const idOf = async (p: string): Promise<string | null> => {
    try {
      const st = await d.fs.lstat(p);
      return `${st.dev}:${st.ino}`;
    } catch {
      return null;
    }
  };
  /**
   * 目录核验与身份是同一次观察(§20.19 第 4 条):`guardRemoteDir` 前后各取一次身份,两次相同才返回该身份;
   * 核验期间目录被换 -> `E_PATH_PERMS{dir_replaced}`。文法不合时不先读该路径,由 `guardRemoteDir` 报 `dir_shape`。
   */
  const guardBound = async (
    p: string,
  ): Promise<{ st: 'present' | 'absent'; id: string | null }> => {
    const before = isRemoteDirShape(p) ? await idOf(p) : null;
    const st = await guardRemoteDir(d, p);
    if (st === 'absent') return { st, id: null };
    const id = await idOf(p);
    // MUTATION-ANCHOR: M-RP-SSH-BIND-SAME
    if (id === null || before !== id) throw err('E_PATH_PERMS', 'dir_replaced');
    return { st, id };
  };
  /**
   * 绑定存放目录(握手、本会话建目录;§20.19 第 4 条):先以只读、不跟随方式打开目录句柄,再做 `guardBound`,句柄身份须等于
   * 核验得到的身份才持有它。句柄在核验之前就打开,核验期间原 inode 同样不会被复用。目录缺失 -> `absent`,不持有;
   * 打开与核验之间目录被换 -> `E_PATH_PERMS{dir_replaced}`。文法不合时不打开该路径,由 `guardRemoteDir` 报。
   */
  const bindDir = async (p: string): Promise<'present' | 'absent'> => {
    const h = isRemoteDirShape(p) ? await d.fs.opendir(p).catch(() => null) : null;
    let keep = false;
    try {
      const g = await guardBound(p);
      if (g.st === 'absent') return 'absent';
      // MUTATION-ANCHOR: M-RP-SSH-HOLD-SAME
      if (h === null || h.identity !== g.id) throw err('E_PATH_PERMS', 'dir_replaced');
      if (over) throw err('E_BACKEND_IO', 'closed');
      // 一个会话只绑定一次(握手见 absent 才有 setup_mkdir);防御:换绑时关掉旧句柄
      if (held !== null) await held.close().catch(() => undefined);
      held = h;
      // MUTATION-ANCHOR: M-RP-SSH-HOLD
      keep = true;
      return 'present';
    } finally {
      if (!keep && h !== null) await h.close().catch(() => undefined);
    }
  };
  /**
   * 清除前的目录核验(§20.19 第 4 条):重过握手时的 `guardRemoteDir`,且目录对象仍是握手时绑定的那一个。
   * 握手之后目录被换成符号链接 -> `E_PATH_SYMLINK`;被移走 -> `E_STORE_CORRUPT{not_initialized}`(父目录也没了 ->
   * `E_PATH_PERMS`);换成另一个合规目录 -> `E_PATH_PERMS{dir_replaced}`。只读,零写。
   */
  const guardPresent = async (): Promise<void> => {
    const g = await guardBound(dir);
    if (g.st !== 'present') throw err('E_STORE_CORRUPT', 'not_initialized');
    // MUTATION-ANCHOR: M-RP-SSH-DIR-IDENTITY
    if (held === null || g.id !== held.identity) throw err('E_PATH_PERMS', 'dir_replaced');
  };
  /**
   * 持存储锁(不做撤销核对)执行;清除的写、删、列举都经这里。取锁之前核目录(不在换掉的目录里取锁、回收陈旧锁),
   * 取锁之后在锁内再核一次(取锁与核验之间被换掉 -> 拒,不进入 `f`)。
   */
  const underPurgeLock = async <T>(f: () => Promise<T>): Promise<T> => {
    // MUTATION-ANCHOR: M-RP-SSH-GUARD-BEFORE-LOCK
    await guardPresent();
    const lock = await acquireStoreLock({ ...purgeEnv, root: dir });
    try {
      // MUTATION-ANCHOR: M-RP-SSH-GUARD-IN-LOCK
      await guardPresent();
      return await f();
    } finally {
      await lock.release();
    }
  };
  /**
   * 删除之前(锁内)读一次撤销记录与 `owner`,以这一次读取为准(§20.19 第 4 条):撤销记录缺失 -> `E_INTERNAL{purge_order}`
   * (§20.13 第 8 条固定次序,唯一判定处);`owner` 缺失 -> `not_initialized`;形状不合 -> `owner_shape` / `revoked_shape`;
   * 本会话没有经 `purge_revoke` 绑定项目 -> `E_INTERNAL{purge_order}`;`owner` 或撤销记录的项目不等于绑定的项目 ->
   * `not_owned`。不依赖本机先做过的归属核对(帧可以不经本机直接发来)。
   */
  const assertPurgeScope = async (): Promise<void> => {
    const revoked = await purgeRecord(REMOTE_FILES.revoked);
    // MUTATION-ANCHOR: M-RC-PURGE-ORDER-SSH
    if (revoked === null) throw err('E_INTERNAL', 'purge_order');
    const owner = await purgeRecord(REMOTE_FILES.owner);
    if (owner === null) throw err('E_STORE_CORRUPT', 'not_initialized');
    const revokedProject = recordProject(revoked, 'revoked_shape');
    const ownerProject = recordProject(owner, 'owner_shape');
    // MUTATION-ANCHOR: M-RP-SSH-DELETE-BOUND
    if (purgeProject === null) throw err('E_INTERNAL', 'purge_order');
    // MUTATION-ANCHOR: M-RP-SSH-DELETE-OWNER
    if (ownerProject !== purgeProject) throw err('E_STORE_CORRUPT', 'not_owned');
    // MUTATION-ANCHOR: M-RP-SSH-DELETE-REVOKED
    if (revokedProject !== purgeProject) throw err('E_STORE_CORRUPT', 'not_owned');
  };
  const topNames = async (): Promise<string[]> => {
    const dh = await d.fs.opendir(dir);
    try {
      return (await dh.readdir()).map((e) => e.name);
    } finally {
      await dh.close();
    }
  };
  /** 清除后允许留下的名字:owner、revoked 与清除此刻持有的锁文件。 */
  const kept = (n: string): boolean => PURGE_KEEP.has(n) || n === '.lock';
  const clearStage = (): void => {
    staging = null;
    staged = null;
  };

  /**
   * 写一个应答的全部帧。最后一帧写出之前清 `busy`:应答没写完之前到达的下一帧是违例(一次只有一个在途请求),
   * 最后一帧开始写之后到达的帧才合法。
   */
  const respond = async (frames: readonly Uint8Array[]): Promise<void> => {
    for (let i = 0; i < frames.length - 1; i++) await io.write(frames[i] as Uint8Array);
    busy = false;
    await io.write(frames[frames.length - 1] as Uint8Array);
  };
  const writeOk = async (
    id: number,
    fields: Record<string, unknown>,
    payload?: Uint8Array,
  ): Promise<void> => {
    const p = payload ?? new Uint8Array(0);
    const parts = splitPayload(p);
    const heads = partHeaders(id, p);
    await respond([
      encodeFrame({ t: 'ok', id, ...fields, parts: parts.length }),
      ...parts.map((b, i) => encodeFrame(heads[i] as Record<string, unknown>, b)),
    ]);
  };
  const writeErr = async (id: number, e: unknown): Promise<void> => {
    let code: string = 'E_INTERNAL';
    let reason: string | undefined = 'remote_internal';
    if (e instanceof KwError) {
      code = e.code;
      reason = wireReason(e.detail['reason']);
    }
    await respond([
      encodeFrame({ t: 'err', id, code, ...(reason === undefined ? {} : { reason }) }),
    ]);
  };

  /** 读头:指针、令牌、已提交历史;指针在读 journal 前后一致才采用(无锁、零写)。 */
  async function readHead(): Promise<{ head: Head; history: Anchor[] }> {
    const t = target as PublishTarget<RepairReport>;
    const l = layout(dir);
    for (let i = 0; i < 8; i++) {
      const head = await t.pointer.read();
      let jb: Uint8Array | null;
      try {
        jb = await readSmallFile(d.fs, l.journal);
      } catch {
        throw err('E_STORE_CORRUPT', 'journal_not_regular');
      }
      const journal = parseJournal(jb);
      let again: Pointer | null;
      try {
        const pb = await readSmallFile(d.fs, l.current);
        again = pb === null ? null : parsePointer(pb);
      } catch (e) {
        if (isKwError(e)) throw e;
        throw err('E_STORE_CORRUPT', 'pointer_not_regular');
      }
      const same =
        head.pointer === null ? again === null : again !== null && tupleEq(head.pointer, again);
      if (!same) continue;
      const history = journal.rows.filter((r) => r.t === 'done').map((r) => anchorOf(r));
      const pend = pendingOf(journal.rows);
      // C3:指针已线性化到未决 intent 而 done 未写 = 已提交
      if (pend !== null && head.pointer !== null && tupleEq(head.pointer, pend))
        history.push(anchorOf(pend));
      // CF09:指针缺失而有曾提交证据
      if (head.pointer === null && history.length > 0)
        throw err('E_STORE_CORRUPT', 'pointer_missing_with_history');
      return { head, history };
    }
    throw err('E_BACKEND_IO', 'head_unstable');
  }

  async function handle(r: Request): Promise<void> {
    const id = r.id;
    // 撤销记录在:除握手、归属读取与清除外一律拒(读也拒);暂存清空
    // MUTATION-ANCHOR: M-RC-REVOKED-HELPER
    if (!REVOKED_EXEMPT.has(r.op) && (await revokedNow())) {
      if (state === 'staging' || state === 'staged' || state === 'written') {
        clearStage();
        state = 'open';
      }
      throw err('E_REMOTE_REVOKED');
    }
    switch (r.op) {
      case 'hello': {
        // MUTATION-ANCHOR: M-SSH-PROTO
        if (r.proto !== PROTO) throw err('E_BACKEND_PROTO', 'proto');
        const st = await bindDir(r.dir);
        dir = r.dir;
        if (st === 'present') target = openTarget();
        state = st === 'present' ? 'open' : 'absent';
        // MUTATION-ANCHOR: M-RP-SSH-CAP-HELPER
        await writeOk(id, { proto: PROTO, dir_state: st, purge_cap: PURGE_CAP });
        return;
      }
      case 'setup_mkdir': {
        const guard = new PathGuard({
          fs: d.fs,
          uid: d.uid,
          toolRepoRoot: d.toolRepoRoot,
          allowInsideGit: false,
        });
        await guard.createPrivateDir(dir);
        await d.fs.chmod(dir, 0o700);
        if ((await bindDir(dir)) !== 'present') throw err('E_PATH_PERMS', 'mkdir');
        target = openTarget();
        state = 'open';
        await writeOk(id, {});
        return;
      }
      case 'init_read': {
        const owner = await readSmallFile(
          d.fs,
          `${dir}/${REMOTE_FILES.owner}`,
          WIRE_LIMITS.recordBytes,
        ).catch((e: unknown) => {
          if (isKwError(e)) throw e;
          throw err('E_STORE_CORRUPT', 'owner_not_regular');
        });
        const ready = await exists(d.fs, `${dir}/${REMOTE_FILES.ready}`);
        const alloc = await exists(d.fs, `${dir}/${REMOTE_FILES.alloc}`);
        const dh = await d.fs.opendir(dir);
        let names: string[];
        try {
          names = (await dh.readdir()).map((e) => e.name);
        } finally {
          await dh.close();
        }
        // 与 setup_put 同一口径:认领中途崩溃留下的 owner 临时文件不算「非空」(否则重跑永远冲突)
        const nonEmpty = names.some((n) => n !== REMOTE_FILES.owner && !isOwnerTmp(n));
        const revoked = names.includes(REMOTE_FILES.revoked);
        await writeOk(
          id,
          { owner: owner !== null, ready, alloc, non_empty: nonEmpty, revoked },
          owner ?? undefined,
        );
        return;
      }
      case 'head_read': {
        const { head, history } = await readHead();
        const cid = `c${++condSeq}`;
        conds.set(cid, head);
        await writeOk(id, { cond: cid }, utf8(canonicalJson({ pointer: head.pointer, history })));
        return;
      }
      case 'high_water': {
        const { history } = await readHead();
        const last = history[history.length - 1];
        await writeOk(id, {
          key: last === undefined ? null : { generation: last.generation, revision: last.revision },
        });
        return;
      }
      case 'alloc_read': {
        const b = await readSmallFile(
          d.fs,
          `${dir}/${REMOTE_FILES.alloc}`,
          WIRE_LIMITS.recordBytes,
        ).catch((e: unknown) => {
          if (isKwError(e)) throw e;
          throw err('E_STATE_CORRUPT', 'alloc_not_regular');
        });
        const aid = `a${++allocSeq}`;
        allocConds.set(aid, b === null ? null : sha256Hex(b));
        await writeOk(id, { cond: aid, record: b !== null }, b ?? undefined);
        return;
      }
      case 'alloc_write': {
        if (!allocConds.has(r.cond)) throw err('E_INTERNAL', 'cond_token');
        const want = allocConds.get(r.cond) ?? null;
        // 分配记录缺失不补建(I9):只有 setup 写初值
        if (want === null) throw err('E_STATE_CORRUPT', 'alloc_missing');
        let fact: 'applied' | 'not_applied';
        const lock = await acquireStoreLock({ ...storeEnv, root: dir });
        try {
          const path = `${dir}/${REMOTE_FILES.alloc}`;
          const cur = await readSmallFile(d.fs, path, WIRE_LIMITS.recordBytes);
          // MUTATION-ANCHOR: M-SSH-ALLOC-CAS
          if (cur === null || sha256Hex(cur) !== want) fact = 'not_applied';
          else {
            const tmp = `${dir}/.alloc.tmp-${d.newNonce()}`;
            await writeNewFile(d.fs, tmp, r.body);
            await lock.assertHeld();
            await d.fs.rename(tmp, path);
            await d.fs.fsyncDir(dir);
            fact = 'applied';
          }
        } finally {
          await lock.release();
        }
        await writeOk(id, { fact });
        return;
      }
      case 'get': {
        const b = await readSmallFile(
          d.fs,
          `${layout(dir).release(r.release_id)}/${r.path}`,
          WIRE_LIMITS.fileBytes,
        ).catch((e: unknown) => {
          if (e instanceof FsNotFoundError) return null;
          throw err('E_RELEASE_TAMPERED', 'not_regular');
        });
        if (b === null) throw err('E_RELEASE_GONE');
        await writeOk(id, {}, b);
        return;
      }
      case 'list': {
        const files = await walkFiles(d.fs, layout(dir).release(r.release_id));
        await writeOk(id, {}, utf8(canonicalJson(files)));
        return;
      }
      case 'repair': {
        const rep = await (target as PublishTarget<RepairReport>).repair();
        await writeOk(id, {}, utf8(canonicalJson(rep.diagnostics)));
        return;
      }
      case 'stage_begin': {
        clearStage();
        proof = null;
        commitSig = null;
        staging = {
          release_id: r.release_id,
          files: r.files,
          bytes: r.bytes,
          done: new Map(),
          cur: null,
          total: 0,
        };
        state = 'staging';
        await writeOk(id, {});
        return;
      }
      case 'stage_part': {
        const s = staging as Staging;
        if (s.cur === null) {
          if (r.seq !== 0) throw new ProtoViolation('part_order');
          if (s.done.size >= s.files) throw new ProtoViolation('stage_overflow');
          assertUploadPaths([...s.done.keys(), r.path]);
          s.cur = { path: r.path, seq: 0, chunks: [], size: 0 };
        } else if (r.path !== s.cur.path || r.seq !== s.cur.seq + 1)
          throw new ProtoViolation('part_order');
        s.cur.seq = r.seq;
        s.cur.chunks.push(r.body);
        s.cur.size += r.body.length;
        s.total += r.body.length;
        // I8:远端接收独立执行上限
        if (s.cur.size > WIRE_LIMITS.fileBytes || s.total > s.bytes)
          throw new ProtoViolation('stage_overflow');
        if (r.last) {
          const bytes = concat(s.cur.chunks, s.cur.size);
          if (sha256Hex(bytes) !== r.sha256) throw new ProtoViolation('part_digest');
          s.done.set(s.cur.path, bytes);
          s.cur = null;
          if (s.done.size > s.files) throw new ProtoViolation('stage_overflow');
          if (s.done.size === s.files) {
            if (s.total !== s.bytes) throw new ProtoViolation('stage_bytes');
            state = 'staged';
          }
        }
        await writeOk(id, {});
        return;
      }
      case 'prefix_write': {
        const s = staging as Staging;
        try {
          const relBytes = s.done.get('RELEASE.json');
          if (relBytes === undefined) throw err('E_RENDER_INCONSISTENT', 'no_release_json');
          let release: ReleaseJson;
          try {
            release = parseReleaseJson(relBytes);
          } catch {
            throw err('E_RENDER_INCONSISTENT', 'release_json');
          }
          if (release.release_id !== s.release_id) throw err('E_RENDER_INCONSISTENT', 'release_id');
          const files = [...s.done].map(([path, bytes]) => ({ path, bytes }));
          files.sort((a, b) => (a.path < b.path ? -1 : 1));
          checkReleaseSize(files);
          const rendered: RenderedRelease = {
            files,
            release,
            notes: { curator_unknown_id: 0, evidence_folded: 0 },
            factPages: new Map(),
          };
          checkRendered(rendered);
          await (target as PublishTarget<RepairReport>).writePrefix(rendered);
          staging = null;
          staged = { release, rendered };
        } catch (e) {
          clearStage();
          state = 'open';
          throw e;
        }
        state = 'written';
        await writeOk(id, {});
        return;
      }
      case 'verify': {
        const st = staged;
        let issued: { id: string; value: VerifiedRelease; anchor: Anchor };
        try {
          if (
            st === null ||
            st.release.release_id !== r.release_id ||
            st.release.release_sha256 !== r.release_sha256
          )
            throw err('E_INTERNAL', 'verify_without_write');
          const v = await (target as PublishTarget<RepairReport>).verify(r.release_id, st.release);
          issued = { id: `p${++proofSeq}`, value: v, anchor: anchorOf(st.release) };
        } catch (e) {
          clearStage();
          state = 'open';
          throw e;
        }
        proof = issued;
        staged = null;
        commitSig = null;
        state = 'verified';
        await writeOk(id, { proof: issued.id });
        return;
      }
      case 'commit': {
        const sig = canonicalJson({ cond: r.cond, proof: r.proof, next: r.next });
        // 同一 expect / next / proof 可原样重发(§20.7);内容不同的第二次提交 = 重复提交
        // MUTATION-ANCHOR: M-SSH-DUP-COMMIT
        if (commitSig !== null && commitSig !== sig) throw new ProtoViolation('dup_commit');
        commitSig = sig;
        const head = conds.get(r.cond);
        if (head === undefined) throw err('E_INTERNAL', 'cond_token');
        if (proof === null || proof.id !== r.proof) throw err('E_INTERNAL', 'proof');
        let fact: 'applied' | 'not_applied';
        let post = false;
        try {
          const res = await (target as PublishTarget<RepairReport>).pointer.commit(
            head,
            r.next,
            proof.value,
          );
          fact = res.fact === 'applied' ? 'applied' : 'not_applied';
        } catch (e) {
          if (e instanceof PostLinearizationError) {
            fact = 'applied';
            post = true;
          } else if (isKwError(e, 'E_STALE_REJECTED')) fact = 'not_applied';
          else throw e;
        }
        await writeOk(id, post ? { fact, post: true } : { fact });
        return;
      }
      case 'setup_put': {
        checkSetupBody(r.name, r.body);
        const ownerPath = `${dir}/${REMOTE_FILES.owner}`;
        if (r.name === 'owner') {
          const cur = await readSmallFile(d.fs, ownerPath, WIRE_LIMITS.recordBytes);
          if (cur === null) {
            const dh = await d.fs.opendir(dir);
            let names: string[];
            try {
              names = (await dh.readdir()).map((e) => e.name);
            } finally {
              await dh.close();
            }
            // I9:非空而无 owner → 拒(不认领别人留下的目录)
            if (names.some((n) => !isOwnerTmp(n))) throw err('E_STORE_CORRUPT', 'not_owned');
          }
        } else if (!(await exists(d.fs, ownerPath))) throw err('E_STORE_CORRUPT', 'not_owned');
        if (r.name === 'ready' && !(await exists(d.fs, `${dir}/${REMOTE_FILES.alloc}`)))
          throw err('E_STATE_CORRUPT', 'alloc_missing');
        const name = REMOTE_FILES[r.name];
        // 分配记录与 ready 在存储锁内写(锁内先核撤销记录);owner 只在目录无 owner 时才可能新建,清除要求 owner 在
        const created =
          r.name === 'owner'
            ? await createIfAbsent(d, dir, name, r.body)
            : await (async () => {
                const lock = await acquireStoreLock({ ...storeEnv, root: dir });
                try {
                  return await createIfAbsent(d, dir, name, r.body);
                } finally {
                  await lock.release();
                }
              })();
        let result: 'created' | 'same' | 'present' = 'created';
        if (!created) {
          const cur = await readSmallFile(d.fs, `${dir}/${name}`, WIRE_LIMITS.recordBytes);
          const same = cur !== null && sha256Hex(cur) === sha256Hex(r.body);
          // 分配记录可能已被发布推进:在即算完成;owner / ready 内容不同即冲突
          if (!same && r.name !== 'alloc') throw err('E_STORE_CORRUPT', `${r.name}_differs`);
          result = same ? 'same' : 'present';
        }
        await writeOk(id, { result });
        return;
      }
      case 'purge_records': {
        // MUTATION-ANCHOR: M-RP-SSH-GUARD-RECORDS
        await guardPresent();
        const owner = await purgeRecord(REMOTE_FILES.owner);
        const revoked = await purgeRecord(REMOTE_FILES.revoked);
        await writeOk(
          id,
          { owner: owner !== null, revoked: revoked !== null },
          utf8(canonicalJson({ owner, revoked })),
        );
        return;
      }
      case 'purge_revoke': {
        const project = parseRevokedBody(r.body);
        // 一个会话只清除一个项目:已绑定别的项目 -> 拒,零写
        // MUTATION-ANCHOR: M-RP-SSH-REBIND
        if (purgeProject !== null && purgeProject !== project)
          throw err('E_STORE_CORRUPT', 'not_owned');
        const created = await underPurgeLock(async () => {
          // 归属在锁内、目录核验之后读(§20.19 第 4 条):等锁期间 owner 被换成别的项目也看得到,零写
          const owner = await purgeRecord(REMOTE_FILES.owner);
          if (owner === null) throw err('E_STORE_CORRUPT', 'not_initialized');
          // 与删除前同一份解析规则(形状不合一律 owner_shape)
          // MUTATION-ANCHOR: M-RP-SSH-REVOKE-SHAPE
          const ownerProject = recordProject(owner, 'owner_shape');
          // MUTATION-ANCHOR: M-RP-SSH-REVOKE-OWNER
          if (ownerProject !== project) throw err('E_STORE_CORRUPT', 'not_owned');
          const made = await createIfAbsent(d, dir, REMOTE_FILES.revoked, r.body);
          // 归属核过、撤销记录在(新写或已在):本会话的删除只针对这个项目
          // MUTATION-ANCHOR: M-RP-SSH-BIND-PROJECT
          purgeProject = project;
          return made;
        });
        await writeOk(id, { result: created ? 'created' : 'present' });
        return;
      }
      case 'purge_delete': {
        const deleted = await underPurgeLock(async () => {
          // 删除只在撤销记录写成之后(§20.13 第 8 条固定次序),且 owner 与撤销记录都属本会话绑定的项目;锁内读一次,不符零删除
          await assertPurgeScope();
          let n = 0;
          for (const name of await topNames()) {
            if (kept(name)) continue;
            try {
              await removeTree(d.fs, `${dir}/${name}`);
              n++;
            } catch (e) {
              if (!(e instanceof FsNotFoundError)) throw e;
            }
          }
          await d.fs.fsyncDir(dir);
          return n;
        });
        await writeOk(id, { deleted });
        return;
      }
      case 'purge_list': {
        const residue = await underPurgeLock(
          async () => (await topNames()).filter((n) => !kept(n)).length,
        );
        await writeOk(id, { residue });
        return;
      }
    }
  }

  const finish = async (end: ServeEnd): Promise<ServeEnd> => {
    clearStage();
    conds.clear();
    allocConds.clear();
    proof = null;
    // 会话结束释放目录句柄(§20.19 第 4 条)
    over = true;
    const h = held;
    held = null;
    // MUTATION-ANCHOR: M-RP-SSH-HOLD-RELEASE
    if (h !== null) await h.close().catch(() => undefined);
    return end;
  };

  for (;;) {
    if (fatal === null && queue.length === 0 && !ended) {
      let idle = false;
      await new Promise<void>((resolve) => {
        const cancel = d.after(IDLE_TIMEOUT_MS, () => {
          idle = true;
          resolve();
        });
        wake = () => {
          cancel();
          resolve();
        };
      });
      wake = null;
      if (idle) return finish({ kind: 'timeout', reason: 'idle' });
    }
    if (fatal !== null) {
      await io.write(encodeFrame({ t: 'fatal', reason: fatal })).catch(() => undefined);
      return finish({ kind: 'violation', reason: fatal });
    }
    const f = queue.shift();
    if (f === undefined) {
      if (ended) return finish({ kind: 'closed' });
      continue;
    }
    busy = true;
    let req: Request;
    let reason: string | null = null;
    try {
      req = parseRequest(f);
      if (req.id <= lastId) throw new ProtoViolation('id_order');
      lastId = req.id;
      const refused = admit(state, req.op, {
        handshaken: dir !== '',
        target: target !== null,
        staging: staging !== null,
      });
      if (refused !== null) throw new ProtoViolation(refused);
    } catch (e) {
      reason = e instanceof ProtoViolation ? e.reason : 'frame';
      busy = false;
      await io.write(encodeFrame({ t: 'fatal', reason })).catch(() => undefined);
      return finish({ kind: 'violation', reason });
    }
    let timedOut = false;
    let cancel: () => void = () => undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      cancel = d.after(opTimeout, () => {
        timedOut = true;
        resolve('timeout');
      });
    });
    // 应答在 handle 内写(respond 在最后一帧之前清 busy)
    const run = (async (): Promise<'done' | 'violation' | 'refused'> => {
      try {
        await handle(req);
        return 'done';
      } catch (e) {
        if (e instanceof ProtoViolation) {
          reason = e.reason;
          return 'violation';
        }
        await writeErr(req.id, e);
        // 握手被拒(版本不符、目录不合):错误应答后断开,零写
        return req.op === 'hello' ? 'refused' : 'done';
      }
    })();
    const out = await Promise.race([run, timeout]);
    cancel();
    busy = false;
    if (out === 'timeout' || timedOut) {
      await io.write(encodeFrame({ t: 'fatal', reason: 'op_timeout' })).catch(() => undefined);
      return finish({ kind: 'timeout', reason: 'op_timeout' });
    }
    if (out === 'refused') return finish({ kind: 'violation', reason: 'hello_refused' });
    if (out === 'violation') {
      await io.write(encodeFrame({ t: 'fatal', reason: reason ?? 'frame' })).catch(() => undefined);
      return finish({ kind: 'violation', reason: reason ?? 'frame' });
    }
  }
}

/** 远端目录初始化的文件内容(测试夹具与 setup 共用同一份字节)。 */
export function ownerRecord(project: string, corpusClass: 'fixture' | 'real'): Uint8Array {
  return utf8(canonicalJson({ v: 1, project, proto: OWNER_PROTO, corpus_class: corpusClass }));
}

/** 撤销记录的字节(§20.13 第 8 条 `{v:1, project, at}`,规范 JSON;清除端与测试夹具共用)。 */
export function revokedRecord(project: string, at: string): Uint8Array {
  return utf8(canonicalJson({ v: 1, project, at }));
}

/**
 * 清除的锁内范围核对用(`purge_revoke` 与 `purge_delete` 同一份):记录文本里的 `project`。不是 JSON、不是对象(含数组)、
 * 缺 `project` 或它不是字符串 -> `E_STORE_CORRUPT{reason}`。
 */
function recordProject(text: string, reason: 'owner_shape' | 'revoked_shape'): string {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    throw err('E_STORE_CORRUPT', reason);
  }
  const p =
    typeof o === 'object' && o !== null && !Array.isArray(o)
      ? (o as Record<string, unknown>)['project']
      : undefined;
  if (typeof p !== 'string') throw err('E_STORE_CORRUPT', reason);
  return p;
}

/**
 * `purge_revoke` 的体(远端自校验):规范 JSON `{at, project, v:1}`,`at` 是 `toISOString` 形态,`project` 同 owner 文法。
 * 不合 -> `E_INTERNAL{reason:'revoked_shape'}`(零写)。返回项目名。
 */
function parseRevokedBody(body: Uint8Array): string {
  const bad = (): KwError => err('E_INTERNAL', 'revoked_shape');
  let text: string;
  let o: Record<string, unknown>;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    o = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw bad();
  }
  if (
    typeof o !== 'object' ||
    o === null ||
    Array.isArray(o) ||
    Object.keys(o).sort().join(',') !== 'at,project,v' ||
    o['v'] !== 1 ||
    typeof o['project'] !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o['project']) ||
    typeof o['at'] !== 'string' ||
    !ISO_MS.test(o['at']) ||
    new Date(o['at']).toISOString() !== o['at'] ||
    canonicalJson(o) !== text
  )
    throw bad();
  return o['project'];
}
