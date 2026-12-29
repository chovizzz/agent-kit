/**
 * 冻结件:`kw-merge-1`(引入来源口径之前)的丢源函数,逐字拷贝(只改了 import 路径、去掉锚点注释)。
 * 用途只有一个:证明全 `explicit` 的输入下,新旧两版的结果逐字节相同(CONTRACT §24 第 19 条)。**不得随 src 一起修改。**
 */
import type {
  FactId,
  IssuedRecord,
  LostReason,
  Manifest,
  SourceBlock,
} from '../../src/ports/types.js';
import type { LostAck } from '../../src/config/types.js';
import { sha256Hex } from '../../src/util/hash.js';
import { factIdFor, MERGER_RULES_VERSION } from './merger-baseline.js';

/** contrib.json(§8.4):随发布;`file` / `stable_key` 是 1a 在契约示意字段之外新增的字段(1b 只增不改)。 */
export type ContribBlock = {
  id: string;
  file: string;
  stable_key: string;
  text_sha256: string;
  authority: number;
  latest_date: string | null;
};
export type ContribIndex = {
  merger_version: string;
  keys: Record<FactId, { blocks: ContribBlock[]; tombstones: LostReason[] }>;
};

export type BlockState = { status: 'ok' | 'failed' | 'refused'; text_sha256: string };

export type DiffManifestsResult = {
  /** 旧逻辑路径 -> 新逻辑路径(恰好一个同源摘要的新路径,且反向也唯一)。 */
  renamed_paths: Map<string, string>;
  deleted: string[];
  added: string[];
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 清单差分(§8.4):按逻辑路径比较;`prev` 有 `cur` 无的路径,若 private 源摘要中恰好一个 `cur` 的新路径有相同源摘要
 * 且该路径在 `prev` 无 -> 改名。多个新路径同摘要 / 多个旧路径指向同一新路径(无法唯一判定)= 不判改名,按删除处理。
 */
export function diffManifests(
  prev: Manifest,
  cur: Manifest,
  prevSourceHashes: Record<string, string>,
  curSourceHashes: Record<string, string>,
): DiffManifestsResult {
  const prevPaths = new Set(prev.files.map((f) => f.path));
  const curPaths = new Set(cur.files.map((f) => f.path));
  const deleted = [...prevPaths].filter((p) => !curPaths.has(p)).sort(cmp);
  const added = [...curPaths].filter((p) => !prevPaths.has(p)).sort(cmp);
  const candidates = new Map<string, string[]>();
  for (const d of deleted) {
    const h = prevSourceHashes[d];
    candidates.set(d, h === undefined ? [] : added.filter((a) => curSourceHashes[a] === h));
  }
  const targetCount = new Map<string, number>();
  for (const l of candidates.values())
    if (l.length === 1) targetCount.set(l[0] as string, (targetCount.get(l[0] as string) ?? 0) + 1);
  const renamed_paths = new Map<string, string>();
  for (const [d, l] of candidates) {
    if (l.length === 1 && targetCount.get(l[0] as string) === 1)
      renamed_paths.set(d, l[0] as string);
  }
  return {
    renamed_paths,
    deleted: deleted.filter((d) => !renamed_paths.has(d)),
    added: added.filter((a) => ![...renamed_paths.values()].includes(a)),
  };
}

export function blockIdOf(file: string, stableKey: string): string {
  return sha256Hex(`${file}\0${stableKey}`).slice(0, 32);
}

/** 旧块 id -> 新路径下相同 stable_key 的新块 id(只含被识别为改名的文件的块)。 */
export function renamedBlockMap(
  prev: ContribIndex,
  renamedPaths: Map<string, string>,
): Map<string, string> {
  const m = new Map<string, string>();
  for (const k of Object.values(prev.keys)) {
    for (const b of [...k.blocks, ...k.tombstones]) {
      const to = renamedPaths.get(b.file);
      if (to === undefined) continue;
      const sk = 'stable_key' in b ? (b as ContribBlock).stable_key : undefined;
      if (sk !== undefined) m.set(b.id, blockIdOf(to, sk));
    }
  }
  return m;
}

export type LostInput = {
  prev: ContribIndex | null;
  /** 上一版的 release_id(`lost_ack.release_id` 必须等于它才对本次构建有效)。 */
  prevReleaseId: string | null;
  /** 本次构建对每个贡献单元的处理状态(ok / failed / refused)与块文本摘要。 */
  cur: Map<string, BlockState>;
  /** 本次清单里被拒收 / 跳过的文件(逻辑路径)。 */
  rejectedFiles: ReadonlySet<string>;
  /** diffManifests 得到的改名路径映射(旧逻辑路径 -> 新逻辑路径)。 */
  renamed: Map<string, string>;
  ack: readonly LostAck[];
  /** 本次构建最终签发的记录(判断「块恢复」与「新证据」)。 */
  issued: readonly IssuedRecord[];
  /** 当前块 id -> 文本摘要(含全部 ok 块,供「新证据」判断)。 */
  curBlocks: ReadonlyMap<string, SourceBlock>;
  snapshot_date: string;
  /** 本次构建将产出的 release 标识,写入新墓碑的 since_release。 */
  sinceRelease: string;
  project: string;
  /**
   * KW6 §20.1 跨机丢源:远端后端存在上一版发布而其快照不可用时为 true,本次停用解除条件 (b)「新证据」,
   * 只认 (a) 块恢复与 (c) `lost_ack`(改名判不出,改名后的块会被当作新证据)。缺省 false = 现行行为。
   */
  disableNewEvidence?: boolean;
};

/**
 * `computeLostSources`(§8.4,纯函数):对每个键的每个 prev 块(改名先映射)与每条 prev 墓碑,
 * 按规则 1–5 产生 / 保留 / 清除墓碑,再应用解除条件 (a)(b)(c)。没有基于时间或次数的自动解除。
 */
export function computeLostSources(input: LostInput): Map<FactId, LostReason[]> {
  const out = new Map<FactId, LostReason[]>();
  const prev = input.prev;
  if (prev === null) return out; // 5. 首次构建
  const blockMap = renamedBlockMap(prev, input.renamed);
  const mapId = (id: string): string => blockMap.get(id) ?? id;
  const mapFile = (f: string): string => input.renamed.get(f) ?? f;

  // 本次构建「某键由某块签发」与「新证据」
  const issuedByKeyBlock = new Set<string>();
  const effByKey = new Map<string, IssuedRecord[]>();
  for (const r of input.issued) {
    const k = factIdFor(input.project, r);
    issuedByKeyBlock.add(`${k}\0${r.evidence.source_block_id}`);
    const eff =
      r.has_effective_statement &&
      !r.hedged &&
      (r.claim.effective_date === undefined || r.claim.effective_date <= input.snapshot_date);
    if (eff) {
      const l = effByKey.get(k) ?? [];
      l.push(r);
      effByKey.set(k, l);
    }
  }

  const statusOf = (
    blockId: string,
    file: string,
  ): { status: 'ok' | 'failed' | 'refused' | 'rejected' | 'deleted'; sha?: string } => {
    const st = input.cur.get(blockId);
    if (st) return { status: st.status, sha: st.text_sha256 };
    if (input.rejectedFiles.has(file)) return { status: 'rejected' };
    return { status: 'deleted' };
  };

  for (const [factId, entry] of Object.entries(prev.keys)) {
    const keep = new Map<string, LostReason>();
    const prevBlockKeys = new Set(entry.blocks.map((b) => `${mapId(b.id)}\0${b.text_sha256}`));
    const prevTombIds = new Set(entry.tombstones.map((t) => mapId(t.id)));

    for (const b of entry.blocks) {
      const id = mapId(b.id);
      const file = mapFile(b.file);
      const st = statusOf(id, file);
      if (st.status !== 'ok') {
        keep.set(id, {
          id,
          file,
          status: st.status,
          authority: b.authority,
          latest_date: b.latest_date,
          since_release: input.sinceRelease,
          stable_key: b.stable_key,
        });
        continue;
      }
      if (issuedByKeyBlock.has(`${factId}\0${id}`)) continue; // 4. 块恢复 / 仍产出该键
      if (st.sha !== b.text_sha256) continue; // 3. 作者撤回(文本已变),无损
      keep.set(id, {
        id,
        file,
        status: 'extract_dropped',
        authority: b.authority,
        latest_date: b.latest_date,
        since_release: input.sinceRelease,
        stable_key: b.stable_key,
      }); // 2. 文本未变却不再产出
    }
    for (const t of entry.tombstones) {
      const id = mapId(t.id);
      const file = mapFile(t.file);
      if (issuedByKeyBlock.has(`${factId}\0${id}`)) continue; // (a) 块恢复
      const st = statusOf(id, file);
      const status = st.status === 'ok' ? t.status : st.status;
      if (!keep.has(id)) keep.set(id, { ...t, id, file, status: status as LostReason['status'] });
    }

    // 解除条件 (b) 同等或更强的新证据 / (c) lost_ack
    const news = (effByKey.get(factId) ?? []).filter((r) => {
      const bid = r.evidence.source_block_id;
      const sha = input.curBlocks.get(bid)?.text_sha256;
      return !(prevBlockKeys.has(`${bid}\0${sha}`) || prevTombIds.has(bid));
    });
    for (const [id, t] of [...keep]) {
      const byEvidence =
        input.disableNewEvidence !== true &&
        news.some(
          (r) =>
            r.authority >= t.authority &&
            (t.latest_date === null ||
              (r.claim.effective_date !== undefined && r.claim.effective_date >= t.latest_date)),
        );
      const byAck = input.ack.some(
        (a) =>
          a.fact_id === factId &&
          a.block_id === id &&
          input.prevReleaseId !== null &&
          a.release_id === input.prevReleaseId,
      );
      if (byEvidence || byAck) keep.delete(id);
    }
    if (keep.size > 0)
      out.set(
        factId,
        [...keep.values()].sort((a, b) => cmp(a.id, b.id)),
      );
  }
  return out;
}

/** 本次构建的 contrib.json:每键的贡献块(来自签发记录)与墓碑(来自 computeLostSources)。 */
export function buildContrib(
  records: readonly IssuedRecord[],
  blocks: ReadonlyMap<string, SourceBlock & { file: string }>,
  lost: Map<FactId, LostReason[]>,
  project: string,
): ContribIndex {
  const keys: ContribIndex['keys'] = {};
  const get = (k: string): ContribIndex['keys'][string] =>
    (keys[k] ??= { blocks: [], tombstones: [] });
  const acc = new Map<string, ContribBlock>();
  for (const r of records) {
    const k = factIdFor(project, r);
    const bid = r.evidence.source_block_id;
    const b = blocks.get(bid);
    if (!b) continue;
    const id = `${k}\0${bid}`;
    const date = r.claim.effective_date ?? null;
    const prevB = acc.get(id);
    acc.set(id, {
      id: bid,
      file: b.file,
      stable_key: b.stable_key,
      text_sha256: b.text_sha256,
      authority: Math.max(prevB?.authority ?? 0, r.authority),
      latest_date: [prevB?.latest_date ?? null, date].reduce<string | null>(
        (a, c) => (a === null ? c : c === null ? a : a >= c ? a : c),
        null,
      ),
    });
    get(k);
  }
  for (const [id, b] of [...acc.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    get(id.split('\0')[0] as string).blocks.push(b);
  }
  for (const [k, ts] of lost) get(k).tombstones = ts;
  return { merger_version: MERGER_RULES_VERSION, keys };
}
