import { mkdirs, readSmallFile, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import type { FactRecord, ReleaseFileEntry, ReleaseJson } from '../render/types.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import { parseFactRecord } from '../util/facts-shape.js';
import {
  anchorFor,
  isEligible,
  parseAnchoredRelease,
  parseFactsJson,
  verifyFactsBytes,
  verifyPageBytes,
} from './checks.js';
import { isSafeId, layout } from './layout.js';
import type { Layout } from './layout.js';
import { assertConsistent, loadState } from './state.js';
import type { Anchor, Pointer, ReleaseHandle, ReleaseReader, StoreEnv, Timer } from './types.js';

const LEASE_TTL_MS = 10 * 60_000;
export const LEASE_RENEW_MS = 60_000;

export {
  anchorFor,
  isEligible,
  matchesAnchor,
  verifyFactsBytes,
  verifyPageBytes,
} from './checks.js';

const tampered = (reason: string): KwError => new KwError('E_RELEASE_TAMPERED', { reason });

export type ReaderDeps = Pick<StoreEnv, 'clock' | 'host' | 'pid' | 'newNonce'> & {
  fs: FsPort;
  root: string;
  /** 租约续期的定时器(注入;不在库里留真 setInterval)。 */
  timer: Timer;
};

/** 读者固定版本:每次读都用打开时固定的 release_id,永不重读 current。 */
export async function pinnedReleaseId(
  pinned: string,
  _readCurrent: () => Promise<Pointer | null>,
): Promise<string> {
  // MUTATION-ANCHOR: M-READER-PIN
  void _readCurrent;
  return pinned;
}

export function createReleaseReader(d: ReaderDeps): ReleaseReader {
  const l: Layout = layout(d.root);

  async function readCurrent(): Promise<Pointer | null> {
    const st = await loadState(d.fs, l, { checkRelease: false });
    return st.pointer;
  }

  async function readRegular(path: string): Promise<Uint8Array> {
    try {
      const b = await readSmallFile(d.fs, path);
      if (b === null) throw new KwError('E_RELEASE_GONE', { path: 'release_file' });
      return b;
    } catch (e) {
      if (e instanceof KwError) throw e;
      if (e instanceof FsNotFoundError) throw new KwError('E_RELEASE_GONE');
      throw tampered('not_regular');
    }
  }

  return {
    async open(opts): Promise<ReleaseHandle> {
      const st = await loadState(d.fs, l, { checkRelease: false });
      assertConsistent(st, { allowPending: true, checkRelease: false });
      let id: string;
      if (opts?.release_id === undefined) {
        if (st.pointer === null)
          throw new KwError('E_RELEASE_UNPUBLISHED', { reason: 'no_current' });
        id = st.pointer.release_id;
      } else {
        id = opts.release_id;
        if (!isSafeId(id) || !isEligible(id, st))
          throw new KwError('E_RELEASE_UNPUBLISHED', { release_id: id });
      }
      const anchor = anchorFor(id, st);
      if (anchor === null) throw tampered('no_anchor');

      // 先写租约,再读清单(§11.7)
      const leaseDir = `${l.leases}/${id}`;
      await mkdirs(d.fs, leaseDir);
      const leaseName = `${leaseDir}/${d.newNonce()}`;
      const lease = (): Uint8Array =>
        utf8(
          canonicalJson({
            pid: d.pid,
            host: d.host,
            expires_at: new Date(d.clock.now().getTime() + LEASE_TTL_MS).toISOString(),
          }),
        );
      await writeNewFile(d.fs, leaseName, lease());
      const dropLease = async (): Promise<void> => {
        try {
          await d.fs.unlink(leaseName);
        } catch {
          /* 租约已不存在 */
        }
      };

      let rel: ReleaseJson;
      try {
        const relBytes = await readRegular(`${l.release(id)}/RELEASE.json`);
        rel = parseAnchoredRelease(relBytes, anchor);
      } catch (e) {
        await dropLease();
        throw e;
      }
      const release: ReleaseJson = rel;
      const files = new Map<string, ReleaseFileEntry>(release.files.map((f) => [f.path, f]));
      const pinned = id;
      let n = 0;
      let closed = false;
      let renewing: Promise<void> | null = null;
      const stop = d.timer.every(LEASE_RENEW_MS, () => {
        // 串行化:上一次续期未完成不再起新的;close 之后不再续期(否则 rename 会把已删除的租约复活)
        if (closed || renewing !== null) return;
        const tmp = `${leaseName}.r${n++}`;
        renewing = (async (): Promise<void> => {
          try {
            await writeNewFile(d.fs, tmp, lease());
            await d.fs.rename(tmp, leaseName);
          } catch {
            /* 续期失败:租约自然过期,不影响读;清掉临时文件 */
            try {
              await d.fs.unlink(tmp);
            } catch {
              /* 临时文件已不存在 */
            }
          } finally {
            renewing = null;
          }
        })();
      });
      let closing: Promise<void> | null = null;

      const bytesOf = async (logical: string, kind: 'page' | 'facts'): Promise<Uint8Array> => {
        const entry = files.get(logical);
        if (entry === undefined)
          throw new KwError(kind === 'page' ? 'E_PAGE_UNKNOWN' : 'E_FACT_UNKNOWN');
        const dirId = await pinnedReleaseId(pinned, readCurrent);
        const b = await readRegular(`${l.release(dirId)}/${entry.path}`);
        if (kind === 'page') verifyPageBytes(entry, b);
        else verifyFactsBytes(entry, b);
        return b;
      };

      /** facts.json:先按清单摘要校验字节,再解析(不重读);readFact / readAllFacts 共用。 */
      const loadFacts = async (): Promise<Record<string, unknown>> => {
        if (!files.has('facts.json')) throw tampered('no_facts_json');
        const b = await bytesOf('facts.json', 'facts');
        return parseFactsJson(b, id);
      };

      const pinnedAnchor: Anchor = Object.freeze({ ...anchor });
      return {
        release_id: id,
        anchor: pinnedAnchor,
        snapshot_id: release.snapshot_id,
        snapshot_created_at: release.snapshot_created_at,
        async readPage(logical_id: string): Promise<{ text: string; release_id: string }> {
          const b = await bytesOf(logical_id, 'page');
          let text: string;
          try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(b);
          } catch {
            throw tampered('page_utf8');
          }
          return { text, release_id: id };
        },
        async readFact(fact_id: string): Promise<FactRecord> {
          const facts = await loadFacts();
          if (!Object.hasOwn(facts, fact_id)) throw new KwError('E_FACT_UNKNOWN');
          return parseFactRecord(facts[fact_id]);
        },
        listFiles(): ReadonlyArray<{ path: string; bytes: number }> {
          return release.files.map((f) => ({ path: f.path, bytes: f.bytes }));
        },
        async readAllFacts(): Promise<Record<string, FactRecord>> {
          const facts = await loadFacts();
          const out: Record<string, FactRecord> = {};
          for (const k of Object.keys(facts)) out[k] = parseFactRecord(facts[k]);
          return out;
        },
        close(): Promise<void> {
          // 并发 close 共用同一个 Promise;先停定时器,等在途续期落定,再删租约
          closing ??= (async (): Promise<void> => {
            closed = true;
            stop();
            if (renewing !== null) await renewing;
            await dropLease();
          })();
          return closing;
        },
      };
    },
  };
}
