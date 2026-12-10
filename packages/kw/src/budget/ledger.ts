import { acquireOwnedLock } from '../lock/owned-lock.js';
import type { OwnedLockOptions } from '../lock/owned-lock.js';
import { readSmallFile, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import { bytesEqual } from '../util/bytes.js';
import { utf8 } from '../util/hash.js';
import { absorb, replayBytes, replayText, stampRow } from './ledger-core.js';
import type { LedgerEntry, LedgerPort, LedgerState, LedgerTx } from './types.js';

export type FileLedgerDeps = {
  fs: FsPort;
  clock: Clock;
  /** `D/ledger` 目录(须已存在,权限由组合根 / PathGuard 保证)。 */
  dir: string;
  lock: Omit<OwnedLockOptions, 'fs' | 'clock' | 'path' | 'timeoutMs'> & { timeoutMs?: number };
  /** 打开写入 / 追加已有文件前的叶子检查(PathGuard.checkLeaf);不存在的叶子应通过。 */
  checkLeaf?: (path: string) => Promise<void>;
};

/**
 * 账本的文件实现(§7.4):`D/ledger/usage.jsonl` 追加式 + `ledger.lock`(OwnedLock,等待 10s 超时 -> E_LEDGER_BUSY)。
 * 持锁期间:replay -> 判定 -> 追加 -> fsync;每次追加前复核持有者(围栏)。
 * 撕裂末行按可重入协议修复:① 尾部复制到 `usage.jsonl.torn-<ts>` 并 fsync(同内容已存在则复用)② ftruncate 到最后完整行末并 fsync ③ 继续。
 */
export function createFileLedger(d: FileLedgerDeps): LedgerPort {
  const file = `${d.dir}/usage.jsonl`;

  const readBytes = async (): Promise<Uint8Array> =>
    (await readSmallFile(d.fs, file)) ?? new Uint8Array(0);

  async function repairTorn(tailBytes: Uint8Array, goodBytes: number): Promise<void> {
    // ① 复制撕裂尾部(已存在同内容的 torn 文件则复用)
    const dh = await d.fs.opendir(d.dir);
    let existing: string[];
    try {
      existing = (await dh.readdir())
        .filter((e) => e.name.startsWith('usage.jsonl.torn-'))
        .map((e) => e.name);
    } finally {
      await dh.close();
    }
    let have: string | null = null;
    for (const name of existing) {
      const b = await readSmallFile(d.fs, `${d.dir}/${name}`);
      if (b !== null && bytesEqual(b, tailBytes)) have = name;
    }
    if (have !== null) {
      // 复用上轮留下的备份:不假定它已落盘——先对备份文件与目录项 fsync,再截断原文件
      const bf = await d.fs.open(`${d.dir}/${have}`, 'append');
      try {
        await d.fs.fsync(bf);
      } finally {
        await d.fs.close(bf);
      }
      await d.fs.fsyncDir(d.dir);
    } else {
      const stamp = d.clock.now().toISOString().replace(/[-:.]/g, '');
      let n = 0;
      for (;;) {
        const name = `${d.dir}/usage.jsonl.torn-${stamp}${n === 0 ? '' : `-${n}`}`;
        try {
          await writeNewFile(d.fs, name, tailBytes);
          break;
        } catch (e) {
          if (!(e instanceof FsExistsError)) throw e;
          n++;
        }
      }
      await d.fs.fsyncDir(d.dir);
    }
    // ② 截断到最后一个完整行末
    if (d.checkLeaf) await d.checkLeaf(file);
    const fd = await d.fs.open(file, 'append');
    try {
      await d.fs.ftruncate(fd, goodBytes);
      await d.fs.fsync(fd);
    } finally {
      await d.fs.close(fd);
    }
  }

  return {
    // M-LEDGER-LOCK:变异后不取锁(两个进程交错追加,合计超额)
    async withLock<T>(fn: (tx: LedgerTx) => Promise<T>): Promise<T> {
      // MUTATION-ANCHOR: M-LEDGER-LOCK
      const lock = await acquireOwnedLock({
        ...d.lock,
        fs: d.fs,
        clock: d.clock,
        path: `${d.dir}/ledger.lock`,
        timeoutMs: d.lock.timeoutMs ?? 10_000,
      }).catch((e: unknown) => {
        if (e instanceof KwError && e.code === 'E_LOCK_TIMEOUT') throw new KwError('E_LEDGER_BUSY');
        throw e;
      });
      try {
        let r = replayBytes(await readBytes());
        if (r.tornBytes.length > 0) {
          await repairTorn(r.tornBytes, r.goodBytes);
          r = replayBytes(await readBytes());
          if (r.tornBytes.length > 0)
            throw new KwError('E_LEDGER_CORRUPT', { reason: 'torn_repair_failed' });
        }
        const state: LedgerState = r.state;
        let exists = (await readSmallFile(d.fs, file)) !== null;
        const tx: LedgerTx = {
          replay: () => state,
          async append(entry: LedgerEntry): Promise<void> {
            await lock.assertHeld(); // 围栏:外部可见写入前复核
            const { line, row } = stampRow(state, entry, d.clock.now().toISOString());
            if (d.checkLeaf) await d.checkLeaf(file);
            let fd: number;
            if (!exists) {
              fd = await d.fs.open(file, 'create_excl', 0o600);
            } else {
              try {
                fd = await d.fs.open(file, 'append');
              } catch (e) {
                if (e instanceof FsNotFoundError)
                  throw new KwError('E_LEDGER_CORRUPT', { reason: 'file_vanished' });
                throw e;
              }
            }
            try {
              await d.fs.write(fd, utf8(line));
              await d.fs.fsync(fd);
            } finally {
              await d.fs.close(fd);
            }
            if (!exists) {
              await d.fs.fsyncDir(d.dir);
              exists = true;
            }
            absorb(state, row, line);
          },
        };
        return await fn(tx);
      } finally {
        await lock.release();
      }
    },
  };
}

export type MemoryLedger = LedgerPort & {
  /** 当前全部原始文本(含可能的撕裂尾部)。 */
  text(): string;
  /** 测试:直接改写原始文本(模拟损坏 / 撕裂)。 */
  setText(t: string): void;
};

/**
 * 内存账本(测试用,§14.1):与文件账本**同一套**哈希链 / 重放 / 撕裂修复 / 互斥语义(LSP)。
 * 互斥 = 进程内 Promise 链;撕裂尾部在进入临界区时直接截去(没有「崩溃重入」问题)。
 */
export function createMemoryLedger(clock: Clock, initial = ''): MemoryLedger {
  let text = initial;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    text: () => text,
    setText(t: string) {
      text = t;
    },
    withLock<T>(fn: (tx: LedgerTx) => Promise<T>): Promise<T> {
      const run = async (): Promise<T> => {
        let r = replayText(text);
        if (r.tornTail !== '') {
          text = text.slice(0, text.length - r.tornTail.length);
          r = replayText(text);
        }
        const state = r.state;
        return fn({
          replay: () => state,
          async append(entry: LedgerEntry): Promise<void> {
            const { line, row } = stampRow(state, entry, clock.now().toISOString());
            text += line;
            absorb(state, row, line);
          },
        });
      };
      const p = tail.then(run, run);
      tail = p.catch(() => undefined);
      return p;
    },
  };
}
