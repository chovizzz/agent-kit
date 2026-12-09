import { mkdirs, readSmallFile, writeNewFile } from '../fs/util.js';
import { acquireOwnedLock } from '../lock/owned-lock.js';
import { KwError } from '../ports/errors.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import type { AllocatorDeps } from './generation.js';

export interface RevisionAllocator {
  allocate(generation: number): Promise<number>;
}

export type RevisionDeps = AllocatorDeps;

const corrupt = (): KwError => new KwError('E_STATE_CORRUPT', { file: 'revisions.json' });

/**
 * 修订号分配器(§11.2):`D/state/revisions.json = {"<gen>": last_rev}`;首次修订 = 0,之后 +1;同代际同快照重建用新修订。
 * 锁与写法同代际分配器;文件存在但无法解析 -> E_STATE_CORRUPT(不重置)。不读时钟。
 */
export function createRevisionAllocator(d: RevisionDeps): RevisionAllocator {
  const file = `${d.stateDir}/revisions.json`;
  return {
    async allocate(generation: number): Promise<number> {
      if (!Number.isSafeInteger(generation) || generation < 0)
        throw new KwError('E_INTERNAL', { reason: 'generation' });
      await mkdirs(d.fs, d.stateDir);
      const lock = await acquireOwnedLock({
        ...d.lock,
        fs: d.fs,
        path: `${d.stateDir}/.lock`,
        timeoutMs: d.lock.timeoutMs ?? 60_000,
      });
      try {
        let map: Record<string, number> = {};
        let bytes: Uint8Array | null;
        try {
          bytes = await readSmallFile(d.fs, file);
        } catch {
          throw corrupt();
        }
        if (bytes !== null) {
          let j: unknown;
          try {
            j = JSON.parse(new TextDecoder().decode(bytes));
          } catch {
            throw corrupt();
          }
          if (j === null || typeof j !== 'object' || Array.isArray(j)) throw corrupt();
          for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
            if (!/^\d+$/.test(k) || typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)
              throw corrupt();
          }
          map = j as Record<string, number>;
        }
        const key = String(generation);
        const prev = Object.hasOwn(map, key) ? (map[key] as number) : -1;
        if (!Number.isSafeInteger(prev + 1)) throw corrupt();
        const next = prev + 1;
        const tmp = `${file}.tmp-${d.newNonce()}`;
        await writeNewFile(d.fs, tmp, utf8(canonicalJson({ ...map, [key]: next })));
        await lock.assertHeld();
        await d.fs.rename(tmp, file);
        await d.fs.fsyncDir(d.stateDir);
        return next;
      } finally {
        await lock.release();
      }
    },
  };
}
