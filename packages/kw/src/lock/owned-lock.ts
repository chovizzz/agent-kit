import { readSmallFile, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import { FsExistsError } from '../ports/fs.js';
import { canonicalJson, utf8 } from '../util/hash.js';

/** 锁文件里的 nonce 文法:只许字母数字、下划线与连字符,1–64 个;回收时它会拼进同目录的文件名。 */
const NONCE_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type LockOwner = { pid: number; host: string; nonce: string; ts: string };

export type OwnedLockOptions = {
  fs: FsPort;
  clock: Clock;
  path: string;
  host: string;
  pid: number;
  /** 总等待超时(毫秒):账本 10s、发布 60s、构建锁 0。 */
  timeoutMs: number;
  isPidAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  newNonce: () => string;
  /** 测试屏障:回收者读到陈旧锁之后、取得回收互斥之前。 */
  onStaleRead?: (staleNonce: string) => Promise<void>;
};

export type LockHandle = {
  readonly nonce: string;
  /** 持有者复核(围栏):重读锁文件,nonce 必须仍是自己的,否则 E_LOCK_LOST(调用方不得继续写入)。 */
  assertHeld(): Promise<void>;
  release(): Promise<void>;
};

async function readOwner(fs: FsPort, path: string): Promise<LockOwner | null> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readSmallFile(fs, path);
  } catch {
    throw new KwError('E_LOCK_UNCLASSIFIED', { path });
  }
  if (bytes === null) return null;
  try {
    const j = JSON.parse(new TextDecoder().decode(bytes)) as Partial<LockOwner>;
    if (
      typeof j.pid === 'number' &&
      typeof j.host === 'string' &&
      typeof j.nonce === 'string' &&
      // MUTATION-ANCHOR: M-LOCK-NONCE-GRAMMAR(nonce 会拼进 .stale-<nonce> 路径;含 / 或 . 的不认,fail-closed)
      NONCE_RE.test(j.nonce) &&
      typeof j.ts === 'string'
    ) {
      return { pid: j.pid, host: j.host, nonce: j.nonce, ts: j.ts };
    }
  } catch {
    /* 落到下面的 fail-closed */
  }
  throw new KwError('E_LOCK_UNCLASSIFIED', { path });
}

/**
 * 锁原语 OwnedLock(CONTRACT §0):owner 内容随锁文件原子出现(先写同目录私有临时文件并 fsync,再 link);
 * 无法解析 owner -> E_LOCK_UNCLASSIFIED(不回收);回收只在同主机且 pid 已死时发生,绝不按锁龄偷锁;
 * 回收经 mkdir 互斥,持互斥后重读,nonce 仍是判定陈旧时读到的值才 rename 走。
 */
export async function acquireOwnedLock(o: OwnedLockOptions): Promise<LockHandle> {
  const deadline = o.clock.now().getTime() + o.timeoutMs;
  const reclaimDir = `${o.path}.reclaim`;
  for (;;) {
    const nonce = o.newNonce();
    const tmp = `${o.path}.tmp-${nonce}`;
    const owner: LockOwner = { pid: o.pid, host: o.host, nonce, ts: o.clock.now().toISOString() };
    try {
      await writeNewFile(o.fs, tmp, utf8(canonicalJson(owner)));
    } catch (e) {
      // 写锁临时文件失败(锁未取得):把本次建出的半截临时文件删掉再抛原错误,不在存放目录留下锁的残片。
      // 同名文件已存在(open 的 create_excl 失败)时那个文件不是本次建的,不删。
      // MUTATION-ANCHOR: M-LOCK-TMP-CLEANUP
      if (!(e instanceof FsExistsError)) await o.fs.unlink(tmp).catch(() => undefined);
      throw e;
    }
    let got = false;
    try {
      await o.fs.link(tmp, o.path);
      got = true;
    } catch (e) {
      if (!(e instanceof FsExistsError)) {
        await o.fs.unlink(tmp);
        throw e;
      }
    }
    await o.fs.unlink(tmp);
    if (got) return handleFor(o, nonce);

    const cur = await readOwner(o.fs, o.path);
    if (cur !== null && cur.host === o.host && !o.isPidAlive(cur.pid)) {
      if (await reclaim(o, reclaimDir, cur.nonce)) continue;
      // 回收目录被别的回收者占着:不空转,走下面的截止时间与退避
    }
    if (o.clock.now().getTime() >= deadline) throw new KwError('E_LOCK_TIMEOUT', { path: o.path });
    await o.sleep(25);
  }
}

/** 返回 false = 别的回收者正在回收(调用方须遵守超时与退避)。 */
async function reclaim(
  o: OwnedLockOptions,
  reclaimDir: string,
  staleNonce: string,
): Promise<boolean> {
  if (o.onStaleRead) await o.onStaleRead(staleNonce);
  try {
    await o.fs.mkdir(reclaimDir, 0o700);
  } catch (e) {
    if (e instanceof FsExistsError) return false; // 别的回收者在做
    throw e;
  }
  try {
    const again = await readOwner(o.fs, o.path);
    if (again !== null && again.nonce === staleNonce) {
      await o.fs.rename(o.path, `${o.path}.stale-${staleNonce}`);
      await o.fs.unlink(`${o.path}.stale-${staleNonce}`);
    }
    // nonce 不符:已有新持有者,放弃回收
  } finally {
    await o.fs.rmdir(reclaimDir);
  }
  return true;
}

function handleFor(o: OwnedLockOptions, nonce: string): LockHandle {
  return {
    nonce,
    async assertHeld(): Promise<void> {
      const cur = await readOwner(o.fs, o.path);
      if (cur === null || cur.nonce !== nonce) throw new KwError('E_LOCK_LOST', { path: o.path });
    },
    async release(): Promise<void> {
      const cur = await readOwner(o.fs, o.path);
      if (cur !== null && cur.nonce === nonce) await o.fs.unlink(o.path);
    },
  };
}
