import { mkdirs, readSmallFile, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import { acquireOwnedLock } from '../lock/owned-lock.js';
import type { OwnedLockOptions } from '../lock/owned-lock.js';

export interface GenerationAllocator {
  allocate(): Promise<number>;
}

export type AllocatorDeps = {
  fs: FsPort;
  stateDir: string; // D/state
  lock: Omit<OwnedLockOptions, 'fs' | 'path' | 'timeoutMs'> & { timeoutMs?: number };
  newNonce: () => string;
};

/**
 * 代际分配器(§11.2):`D/state/generation.json = {"last": n}`,在 `D/state/.lock` 下读 -> 写临时 -> fsync -> rename -> fsync 目录。
 * 不读任何时钟决定序号;文件存在但无法解析 -> E_STATE_CORRUPT,不重置为 0。分配后快照失败 -> 号码作废(允许空洞)。
 */
export function createGenerationAllocator(d: AllocatorDeps): GenerationAllocator {
  const file = `${d.stateDir}/generation.json`;
  return {
    async allocate(): Promise<number> {
      await mkdirs(d.fs, d.stateDir);
      const lock = await acquireOwnedLock({
        ...d.lock,
        fs: d.fs,
        path: `${d.stateDir}/.lock`,
        timeoutMs: d.lock.timeoutMs ?? 60_000,
      });
      try {
        let last = 0;
        let bytes: Uint8Array | null;
        try {
          bytes = await readSmallFile(d.fs, file);
        } catch {
          throw new KwError('E_STATE_CORRUPT', { file: 'generation.json' });
        }
        if (bytes !== null) {
          let j: unknown;
          try {
            j = JSON.parse(new TextDecoder().decode(bytes));
          } catch {
            throw new KwError('E_STATE_CORRUPT', { file: 'generation.json' });
          }
          const n = (j as { last?: unknown } | null)?.last;
          if (
            typeof n !== 'number' ||
            !Number.isSafeInteger(n) ||
            n < 0 ||
            !Number.isSafeInteger(n + 1)
          ) {
            throw new KwError('E_STATE_CORRUPT', { file: 'generation.json' });
          }
          last = n;
        }
        const next = last + 1;
        const tmp = `${file}.tmp-${d.newNonce()}`;
        await writeNewFile(d.fs, tmp, utf8(canonicalJson({ last: next })));
        await lock.assertHeld(); // 围栏:外部可见写入前复核
        await d.fs.rename(tmp, file);
        await d.fs.fsyncDir(d.stateDir);
        return next;
      } finally {
        await lock.release();
      }
    },
  };
}
