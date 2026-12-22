/**
 * 只读源上的版本读者(§20.1 `ReleaseSource`):`pull` 的只读读者与(6b2)Worker 共用。单独成文件,
 * 让 Worker 的打包闭包只带纯校验模块,不带 `pull` 的镜像 / 锁 / 本机发布目标(`test/worker/deps.test.ts`)。
 */
import { KwError } from '../ports/errors.js';
import type { ReleaseFileEntry, ReleaseJson } from '../ports/release.js';
import type { ReleaseSource } from '../ports/remote.js';
import type { FactRecord } from '../render/types.js';
import {
  parseAnchoredRelease,
  parseFactsJson,
  verifyFactsBytes,
  verifyPageBytes,
} from '../publish/checks.js';
import type { ReleaseHandle, ReleaseReader } from '../publish/types.js';
import { parseFactRecord } from '../util/facts-shape.js';
import { anchorOf, assertHeadShape } from './resolve.js';

const tampered = (reason: string): KwError => new KwError('E_RELEASE_TAMPERED', { reason });

/**
 * 只读源上的版本读者(§20.1 `ReleaseSource`;6b2 Worker 同一口径):每次 `open` 读头一次并过结构校验,
 * 缺省取指针,显式 `release_id` 须在历史里,否则 `E_RELEASE_UNPUBLISHED`;之后只读这一版。无租约、无写。
 */
export function createSourceReader(source: ReleaseSource): ReleaseReader {
  return {
    async open(opts): Promise<ReleaseHandle> {
      const view = assertHeadShape(await source.readHead());
      const id = opts?.release_id ?? view.pointer?.release_id;
      if (id === undefined) throw new KwError('E_RELEASE_UNPUBLISHED', { reason: 'no_current' });
      const anchor = view.history.find((a) => a.release_id === id);
      // MUTATION-ANCHOR: M-RS-SOURCE-ELIGIBLE
      if (anchor === undefined)
        throw new KwError('E_RELEASE_UNPUBLISHED', { reason: 'not_in_history' });
      const rel: ReleaseJson = parseAnchoredRelease(await source.get(id, 'RELEASE.json'), anchor);
      const files = new Map<string, ReleaseFileEntry>(rel.files.map((f) => [f.path, f]));
      const bytesOf = async (logical: string, kind: 'page' | 'facts'): Promise<Uint8Array> => {
        const e = files.get(logical);
        if (e === undefined)
          throw new KwError(kind === 'page' ? 'E_PAGE_UNKNOWN' : 'E_FACT_UNKNOWN');
        // MUTATION-ANCHOR: M-WK-PIN-PER-REQUEST
        const b = await source.get(id, e.path);
        const verify = kind === 'page' ? verifyPageBytes : verifyFactsBytes;
        // MUTATION-ANCHOR: M-WK-READ-VERIFY
        verify(e, b);
        return b;
      };
      const loadFacts = async (): Promise<Record<string, unknown>> => {
        if (!files.has('facts.json')) throw tampered('no_facts_json');
        return parseFactsJson(await bytesOf('facts.json', 'facts'), id);
      };
      return {
        release_id: id,
        anchor: Object.freeze(anchorOf(anchor)),
        snapshot_created_at: rel.snapshot_created_at,
        async readPage(logical) {
          const b = await bytesOf(logical, 'page');
          try {
            return { text: new TextDecoder('utf-8', { fatal: true }).decode(b), release_id: id };
          } catch {
            throw tampered('page_utf8');
          }
        },
        async readFact(factId): Promise<FactRecord> {
          const facts = await loadFacts();
          if (!Object.hasOwn(facts, factId)) throw new KwError('E_FACT_UNKNOWN');
          return parseFactRecord(facts[factId]);
        },
        listFiles: () => rel.files.map((f) => ({ path: f.path, bytes: f.bytes })),
        async readAllFacts() {
          const facts = await loadFacts();
          const out: Record<string, FactRecord> = {};
          for (const k of Object.keys(facts)) out[k] = parseFactRecord(facts[k]);
          return out;
        },
        close: async () => undefined,
      };
    },
  };
}
