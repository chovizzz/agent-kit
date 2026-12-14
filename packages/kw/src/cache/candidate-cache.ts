import { mkdirs, readSmallFile, writeNewFile } from '../fs/util.js';
import { parseCandidates } from '../model/extract.js';
import type { ExtractStats } from '../model/extract.js';
import type { PathGuard } from '../paths/guard.js';
import type { CacheLookup, CandidateCache } from '../ports/cache.js';
import { FsNotFoundError } from '../ports/fs.js';
import type { FsPort } from '../ports/fs.js';
import type { Candidate } from '../ports/types.js';
import { canonicalJson, sha256Hex, utf8 } from '../util/hash.js';

/** 单个条目的字节上界(读写两侧同口径):超出一律不读不写,防止损坏 / 恶意大文件整块读入。 */
export const CACHE_ENTRY_MAX_BYTES = 1_048_576;
const KEY_RE = /^[0-9a-f]{64}$/;
const ENTRY_KEYS = ['candidates', 'key', 'sha256', 'v'];

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

export type FsCandidateCacheDeps = {
  fs: FsPort;
  /** `D/cache/extract`。 */
  dir: string;
  /** 窄口径:只要输出目标检查与叶子检查(PathGuard 的子集)。 */
  guard: Pick<PathGuard, 'checkOutput' | 'checkLeaf'>;
  newNonce: () => string;
};

const noChunkId = (c: Candidate): Omit<Candidate, 'chunk_id'> => {
  const rest: Record<string, unknown> = { ...c };
  delete rest['chunk_id'];
  return rest as Omit<Candidate, 'chunk_id'>;
};

/**
 * 抽取缓存的 FsPort 实现(CONTRACT §16.5)。
 * 条目 = `{v:1, key, candidates, sha256}`:候选不含块 id(命中时重盖),不含请求体 / 响应原文 / 块全文 / 凭据。
 * 读回是文件输入:任何不符 = corrupt,不抛、不信;写入 = 守卫 + 临时文件 + 重命名,文件 0600、目录 0700。
 */
export function createFsCandidateCache(d: FsCandidateCacheDeps): CandidateCache {
  const shardOf = (key: string): string => `${d.dir}/${key.slice(0, 2)}`;
  const fileOf = (key: string): string => `${shardOf(key)}/${key}.json`;
  const digest = (key: string, candidates: unknown): string =>
    sha256Hex(canonicalJson({ v: 1, key, candidates }));

  async function read(key: string, chunkId: string): Promise<CacheLookup> {
    const path = fileOf(key);
    let st;
    try {
      st = await d.fs.lstat(path);
    } catch (e) {
      if (e instanceof FsNotFoundError) return { kind: 'miss' };
      throw e;
    }
    if (st.kind !== 'file' || st.size > CACHE_ENTRY_MAX_BYTES) return { kind: 'corrupt' };
    await d.guard.checkLeaf(path); // 属主 / 0600 / 非链接:不符抛 -> 外层记 corrupt
    // 上限在读循环里硬执行:越界抛 too_large(外层记 corrupt),不先整块读入再比较
    const bytes = await readSmallFile(d.fs, path, CACHE_ENTRY_MAX_BYTES);
    if (bytes === null) return { kind: 'miss' };
    const j: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isObj(j)) return { kind: 'corrupt' };
    if (Object.keys(j).sort().join() !== ENTRY_KEYS.join()) return { kind: 'corrupt' };
    const cands = j['candidates'];
    if (j['v'] !== 1 || j['key'] !== key || !Array.isArray(cands)) return { kind: 'corrupt' };
    if (j['sha256'] !== digest(key, cands)) return { kind: 'corrupt' };
    // 重新过严格解析;被它丢弃 / 截断 / 改写的任何东西(多余字段、chunk_id、超上限)都使条目不可信
    const scratch: ExtractStats = {
      denied: [],
      model_declared_span_ignored: 0,
      candidates_truncated: 0,
    };
    // MUTATION-ANCHOR: M-CACHE-REBIND(命中必须经 parseCandidates 重盖块 id;跳过则旧块 id 混入新快照)
    const parsed = parseCandidates(JSON.stringify({ candidates: cands }), chunkId, scratch);
    if (parsed === null) return { kind: 'corrupt' };
    if (canonicalJson(parsed.map(noChunkId)) !== canonicalJson(cands)) return { kind: 'corrupt' };
    return { kind: 'hit', candidates: parsed };
  }

  return {
    async get(key, chunkId): Promise<CacheLookup> {
      if (!KEY_RE.test(key)) return { kind: 'corrupt' };
      try {
        // MUTATION-ANCHOR: M-CACHE-CORRUPT-MISS(损坏必须是 corrupt 而不是 hit / 抛出)
        return await read(key, chunkId);
      } catch {
        return { kind: 'corrupt' };
      }
    },
    async put(key, candidates): Promise<void> {
      if (!KEY_RE.test(key)) throw new Error('cache_bad_key');
      const shard = shardOf(key);
      await d.guard.checkOutput(shard); // 落工具仓库树 / git 树 / 符号链接逃逸 -> 抛
      const stripped = candidates.map(noChunkId);
      const text = canonicalJson({
        v: 1,
        key,
        candidates: stripped,
        sha256: digest(key, stripped),
      });
      const data = utf8(text);
      if (data.length > CACHE_ENTRY_MAX_BYTES) throw new Error('cache_entry_too_large');
      await mkdirs(d.fs, shard, 0o700);
      const leaf = fileOf(key);
      await d.guard.checkLeaf(leaf); // 已有叶子须是 0600 本人常规文件,否则不覆盖
      const tmp = `${leaf}.tmp-${d.newNonce()}`;
      await writeNewFile(d.fs, tmp, data);
      try {
        await d.fs.rename(tmp, leaf);
      } catch (e) {
        await d.fs.unlink(tmp).catch(() => undefined);
        throw e;
      }
      await d.fs.fsyncDir(shard);
    },
  };
}
