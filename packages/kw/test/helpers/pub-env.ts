import type { BudgetVerdict, BuildOutcome } from '../../src/budget/types.js';
import { createInspector, createPublisher } from '../../src/publish/publisher.js';
import type { PublisherDeps } from '../../src/publish/publisher.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import type {
  Inspector,
  Publisher,
  PublishBudget,
  PublishOutcome,
  PublishRequest,
  ReleaseReader,
} from '../../src/publish/types.js';
import type { FsPort } from '../../src/ports/fs.js';
import type { Manifest } from '../../src/ports/types.js';
import type { RenderedRelease, ReleaseJson } from '../../src/render/types.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { MemFs } from './mem-fs.js';
import { makeWorld, worldOn } from './world.js';
import type { World } from './world.js';

export const STORE = '/home/u/.kw/demo/store';

/** 按 §10.2 的算法造一个自洽的 RenderedRelease(不经 Renderer,发布侧测试只关心字节与清单)。 */
export function buildRelease(o: {
  generation: number;
  revision: number;
  manifest: Manifest;
  id?: string;
  salt?: string;
  extra?: Record<string, string>;
  /** 清单的 kw_contract:缺省 2(新写);1 用于「已发布的 v1 仍可读」的夹具。 */
  contract?: 1 | 2;
}): RenderedRelease {
  const id = o.id ?? `r-g${o.generation}-v${o.revision}`;
  const pages: Record<string, string> = {
    'index.md': `# index ${id}\n${o.salt ?? ''}\n`,
    'SKILL.md': `# skill ${id}\n`,
    'entities/task/a-1111.md': `# task a\n<a id="f-1"></a>\nvalue ${o.salt ?? 'v'}\n`,
    'facts.json': canonicalJson({
      release_id: id,
      facts: {
        'f-1': {
          page: 'entities/task/a-1111.md',
          anchor: 'f-1',
          entity: { type: 'task', key: 'a' },
          attribute: 'status',
          scope: '',
          outcome: 'current',
          rows: [],
        },
      },
    }),
    'contrib.json': canonicalJson({ files: {} }),
    ...(o.extra ?? {}),
  };
  const bodies = new Map(Object.entries(pages).map(([k, v]) => [k, utf8(v)] as const));
  const files = [...bodies.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([path, b]) => ({ path, sha256: sha256Hex(b), bytes: b.length }));
  const body: Omit<ReleaseJson, 'release_sha256'> = {
    kw_contract: o.contract ?? 2,
    release_id: id,
    snapshot_id: o.manifest.snapshot_id,
    generation: o.generation,
    revision: o.revision,
    snapshot_created_at: o.manifest.created_at,
    merger_version: 'm-test',
    renderer_version: 'kw-render-1',
    files,
    counts: { facts: 1, current: 1, conflict: 0, unconfirmed: 0, superseded: 0 },
  };
  const release: ReleaseJson = { ...body, release_sha256: sha256Hex(canonicalJson(body)) };
  bodies.set('RELEASE.json', utf8(canonicalJson(release)));
  return {
    files: [...bodies.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([path, bytes]) => ({ path, bytes })),
    release,
    notes: { curator_unknown_id: 0, evidence_folded: 0 },
    factPages: new Map(),
  };
}

export class FakeBudget implements PublishBudget {
  closed: Array<{ id: string; outcome: BuildOutcome }> = [];
  verdicts: string[] = [];
  next: BudgetVerdict = { ok: true, violations: [] };
  failClose = false;
  async verdict(id: string): Promise<BudgetVerdict> {
    this.verdicts.push(id);
    return this.next;
  }
  async closeBuild(id: string, outcome: BuildOutcome): Promise<void> {
    if (this.failClose) throw new Error('build_close failed');
    this.closed.push({ id, outcome });
  }
}

export type PubEnv = {
  /**
   * 在当前状态上分叉出一个独立的环境:文件系统深拷贝、预算桩与时钟各自一份,已冻结的快照共享(只读数据)。
   * 用于「相同前置步骤 + 不同注入点」的枚举:前置只做一次,各分叉互不影响。须在无打开句柄时调用。
   */
  fork(): PubEnv;
  mem: MemFs;
  world: World;
  budget: FakeBudget;
  /** 某代际的已封存快照(同代际复用,即「同快照重建」)。 */
  snap(gen: number): Promise<{ dir: string; manifest: Manifest }>;
  release(
    gen: number,
    rev: number,
    o?: { salt?: string; id?: string; extra?: Record<string, string>; contract?: 1 | 2 },
  ): Promise<{ rendered: RenderedRelease; dir: string }>;
  req(
    gen: number,
    rev: number,
    o?: {
      salt?: string;
      id?: string;
      buildId?: string;
      extra?: Record<string, string>;
      contract?: 1 | 2;
    },
  ): Promise<PublishRequest>;
  /** 一个「进程」:独立 pid / nonce 序列,共享同一个文件系统。 */
  proc(o?: {
    pid?: number;
    fs?: FsPort;
    alive?: (pid: number) => boolean;
    store?: PublisherDeps['store'];
  }): {
    pub: Publisher;
    inspector: Inspector;
    reader: (timer?: { every: (ms: number, fn: () => void) => () => void }) => ReleaseReader;
    deps: PublisherDeps;
  };
};

export function makePubEnv(): PubEnv {
  const w = makeWorld();
  w.addSource('docs', '/c/docs');
  w.mem.writeFile('/c/docs/a.md', '# A\nfirst file body line here\n');
  return assembleEnv(w, new Map(), Date.parse('2026-06-01T08:00:00Z'), new FakeBudget());
}

function assembleEnv(
  w: World,
  snaps: Map<number, { dir: string; manifest: Manifest }>,
  startMs: number,
  budget: FakeBudget,
): PubEnv {
  // 可推进的时钟:锁等待的 sleep 推进它,超时判定才会到达(固定时钟会让等锁死循环)。
  let nowMs = startMs;
  const clock = { now: () => new Date(nowMs) };
  const mem = w.mem;
  const env: PubEnv = {
    fork() {
      const forked = new FakeBudget();
      forked.closed = [...budget.closed];
      forked.verdicts = [...budget.verdicts];
      forked.next = budget.next;
      forked.failClose = budget.failClose;
      const w2 = worldOn(mem.clone(), { ...w.cfg, sources: [...w.cfg.sources] });
      return assembleEnv(w2, new Map(snaps), nowMs, forked);
    },
    mem,
    world: w,
    budget,
    async snap(gen) {
      const hit = snaps.get(gen);
      if (hit) return hit;
      const s = await w.freeze(gen);
      const v = { dir: s.dir, manifest: s.manifest };
      snaps.set(gen, v);
      return v;
    },
    async release(gen, rev, o) {
      const s = await env.snap(gen);
      return {
        rendered: buildRelease({ generation: gen, revision: rev, manifest: s.manifest, ...o }),
        dir: s.dir,
      };
    },
    async req(gen, rev, o) {
      const r = await env.release(gen, rev, o);
      return {
        rendered: r.rendered,
        snapshotDir: r.dir,
        buildId: o?.buildId ?? `b-${gen}-${rev}`,
        incomplete: false,
        backend: 'local',
      };
    },
    proc(o = {}) {
      const pid = o.pid ?? 100;
      let n = 0;
      const deps: PublisherDeps = {
        fs: o.fs ?? mem,
        root: STORE,
        clock,
        host: 'h',
        pid,
        isPidAlive: o.alive ?? (() => true),
        sleep: async (ms: number) => {
          nowMs += ms;
        },
        newNonce: () => `p${pid}n${n++}`,
        lockTimeoutMs: 50,
        budget: env.budget,
        ...(o.store ? { store: o.store } : {}),
      };
      return {
        deps,
        pub: createPublisher(deps),
        inspector: createInspector(deps),
        reader: (timer) =>
          createReleaseReader({
            fs: o.fs ?? mem,
            root: STORE,
            clock,
            host: 'h',
            pid,
            newNonce: deps.newNonce,
            timer: timer ?? { every: () => () => undefined },
          }),
      };
    },
  };
  return env;
}

export const kindOf = (o: PublishOutcome): string => o.kind;
export const currentText = (mem: MemFs): string | null =>
  mem.exists(`${STORE}/current`) ? mem.readText(`${STORE}/current`) : null;
export const journalRows = (
  mem: MemFs,
): Array<{ t: string; commit_seq: number; release_id: string }> =>
  mem.exists(`${STORE}/journal.jsonl`)
    ? mem
        .readText(`${STORE}/journal.jsonl`)
        .split('\n')
        .filter((x) => x !== '')
        .map((x) => JSON.parse(x) as { t: string; commit_seq: number; release_id: string })
    : [];
