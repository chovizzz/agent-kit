/**
 * KW6 §20.3 远端代际 / 修订号分配(订正 §11.2 Q3 的待定部分):存放端为权威,实现既有两个分配接口,组合根注入。
 * 远端记录 `{v:1, generation_last, revisions:{"<gen>": last}}`(规范 JSON),以条件写更新(冲突重读,最多 5 次)。
 *  - 代际 = max(远端记录, 本机记录, 远端指针与历史的代际) + 1;修订 = 该代际在三处(记录 / 历史 / 本机)的最大值 + 1,都没有则 0;
 *  - 记录缺失(`ready` 已由准入核过)、不可解析、小于历史高水位 -> `E_STATE_CORRUPT`,不重置;
 *  - 条件写响应丢失 -> 号码作废、构建失败(`E_BACKEND_IO{reason:'alloc_unconfirmed'}`),不复用;本机回写失败同样构建失败;
 *  - 不读时钟;到达安全整数上限即拒。调用方须持 `data_dir/state/build.lock`(本机记录不另加锁)。
 */
import { mkdirs, readSmallFile, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import type { HeadView, RemoteAllocStore } from '../ports/remote.js';
import { assertHeadShape } from '../remote/resolve.js';
import { canonicalJson, utf8 } from '../util/hash.js';
import type { GenerationAllocator } from './generation.js';
import type { RevisionAllocator } from './revision.js';

export const MAX_ALLOC_TRIES = 5;

type AllocRecord = { v: 1; generation_last: number; revisions: Record<string, number> };

const corrupt = (reason: string): KwError =>
  new KwError('E_STATE_CORRUPT', { file: 'remote_alloc', reason });
const isNat = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function parseRecord(b: Uint8Array | null): AllocRecord {
  // MUTATION-ANCHOR: M-RS-ALLOC-MISSING
  if (b === null) throw corrupt('missing');
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
  } catch {
    throw corrupt('unparsable');
  }
  const o = j as Record<string, unknown> | null;
  if (
    o === null ||
    typeof o !== 'object' ||
    Array.isArray(o) ||
    Object.keys(o).sort().join(',') !== 'generation_last,revisions,v' ||
    o['v'] !== 1 ||
    !isNat(o['generation_last'])
  )
    throw corrupt('shape');
  const r = o['revisions'];
  if (r === null || typeof r !== 'object' || Array.isArray(r)) throw corrupt('shape');
  for (const [k, v] of Object.entries(r as Record<string, unknown>))
    if (!/^(0|[1-9]\d*)$/.test(k) || !isNat(v)) throw corrupt('shape');
  return {
    v: 1,
    generation_last: o['generation_last'],
    revisions: { ...(r as Record<string, number>) },
  };
}

/** 记录不得小于历史高水位(被单独回滚到仍高于高水位的旧值不在防御范围,§20.3)。 */
function assertNotBehind(rec: AllocRecord, view: HeadView): void {
  for (const a of view.history) {
    // MUTATION-ANCHOR: M-RS-ALLOC-NORESET
    if (rec.generation_last < a.generation) throw corrupt('behind_history');
    const r = rec.revisions[String(a.generation)];
    if (r !== undefined && r < a.revision) throw corrupt('behind_history');
  }
}

const next = (n: number): number => {
  if (!Number.isSafeInteger(n + 1)) throw corrupt('overflow');
  return n + 1;
};

export type RemoteAllocDeps = {
  store: RemoteAllocStore;
  /** 远端读头(只读源);结构在这里再核一次。 */
  readHead(): Promise<HeadView>;
  fs: FsPort;
  /** `data_dir/state`:本机记录 `generation.json` / `revisions.json`(与 local 分配器同形)。 */
  stateDir: string;
  newNonce: () => string;
  /** 测试注入点 `during_alloc`(条件写之前);生产不传。 */
  hook?: () => Promise<void>;
};

async function readLocal(fs: FsPort, path: string): Promise<unknown | null> {
  let b: Uint8Array | null;
  try {
    b = await readSmallFile(fs, path);
  } catch {
    throw new KwError('E_STATE_CORRUPT', { file: path.slice(path.lastIndexOf('/') + 1) });
  }
  if (b === null) return null;
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
  } catch {
    throw new KwError('E_STATE_CORRUPT', { file: path.slice(path.lastIndexOf('/') + 1) });
  }
}

async function writeLocal(d: RemoteAllocDeps, name: string, v: unknown): Promise<void> {
  await mkdirs(d.fs, d.stateDir);
  const file = `${d.stateDir}/${name}`;
  const tmp = `${file}.tmp-${d.newNonce()}`;
  await writeNewFile(d.fs, tmp, utf8(canonicalJson(v)));
  await d.fs.rename(tmp, file);
  await d.fs.fsyncDir(d.stateDir);
}

async function localGeneration(d: RemoteAllocDeps): Promise<number> {
  const j = await readLocal(d.fs, `${d.stateDir}/generation.json`);
  if (j === null) return 0;
  const n = (j as { last?: unknown }).last;
  if (!isNat(n)) throw new KwError('E_STATE_CORRUPT', { file: 'generation.json' });
  return n;
}

async function localRevisions(d: RemoteAllocDeps): Promise<Record<string, number>> {
  const j = await readLocal(d.fs, `${d.stateDir}/revisions.json`);
  if (j === null) return {};
  if (typeof j !== 'object' || Array.isArray(j))
    throw new KwError('E_STATE_CORRUPT', { file: 'revisions.json' });
  for (const [k, v] of Object.entries(j as Record<string, unknown>))
    if (!/^\d+$/.test(k) || !isNat(v))
      throw new KwError('E_STATE_CORRUPT', { file: 'revisions.json' });
  return j as Record<string, number>;
}

/**
 * 一次分配:读记录 → 读头 → 计算 → 条件写;冲突重读(最多 5 次,耗尽 `E_CAS_EXHAUSTED`)。
 * `pick` 由记录、历史与本机记录算出号码与新记录;成功后回写本机记录(失败即抛,号码作废)。
 */
async function allocateWith(
  d: RemoteAllocDeps,
  pick: (rec: AllocRecord, view: HeadView) => Promise<{ n: number; rec: AllocRecord }>,
  writeBack: (n: number) => Promise<void>,
): Promise<number> {
  for (let i = 0; i < MAX_ALLOC_TRIES; i++) {
    const { record, cond } = await d.store.read();
    const rec = parseRecord(record);
    const view = assertHeadShape(await d.readHead());
    assertNotBehind(rec, view);
    const { n, rec: nextRec } = await pick(rec, view);
    await d.hook?.();
    const r = await d.store.write(cond, utf8(canonicalJson(nextRec)));
    if (r.fact === 'unknown') throw new KwError('E_BACKEND_IO', { reason: 'alloc_unconfirmed' });
    // MUTATION-ANCHOR: M-RS-ALLOC-REMOTE
    if (r.fact !== 'applied') continue;
    await writeBack(n);
    return n;
  }
  throw new KwError('E_CAS_EXHAUSTED', { reason: 'alloc' });
}

export function createRemoteAllocators(d: RemoteAllocDeps): {
  generations: GenerationAllocator;
  revisions: RevisionAllocator;
} {
  return {
    generations: {
      allocate: () =>
        allocateWith(
          d,
          async (rec, view) => {
            const hw = view.history.reduce((m, a) => Math.max(m, a.generation), 0);
            const n = next(Math.max(rec.generation_last, await localGeneration(d), hw));
            return { n, rec: { ...rec, generation_last: n } };
          },
          (n) => writeLocal(d, 'generation.json', { last: n }),
        ),
    },
    revisions: {
      async allocate(generation) {
        if (!isNat(generation)) throw new KwError('E_INTERNAL', { reason: 'generation' });
        const key = String(generation);
        return allocateWith(
          d,
          async (rec, view) => {
            const fromHist = view.history
              .filter((a) => a.generation === generation)
              .reduce((m, a) => Math.max(m, a.revision), -1);
            const local = (await localRevisions(d))[key] ?? -1;
            const n = next(Math.max(rec.revisions[key] ?? -1, fromHist, local));
            return {
              n,
              rec: {
                ...rec,
                generation_last: Math.max(rec.generation_last, generation),
                revisions: { ...rec.revisions, [key]: n },
              },
            };
          },
          async (n) => writeLocal(d, 'revisions.json', { ...(await localRevisions(d)), [key]: n }),
        );
      },
    },
  };
}
