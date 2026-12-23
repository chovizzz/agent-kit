/**
 * KW6 6r2 RC12(§20.13 第 8 条撤销清除)的单一来源用例。后端只提供 kit:远端端口、清除端口、原始存放端的列举与直写。
 * 发布、拉取、镜像读者、清除次序与核验全部是被测真代码(`remote/orchestrate.ts`、`remote/pull.ts`、`remote/purge.ts`);
 * 期望结果在本文件里推出,kit 不得模拟结果。停写方式按端口自报的 `writerStop` 分两种期望(ssh `locked`、对象存储 `declared`)。
 */
import { describe, expect, it } from 'vitest';
import type { Approval } from '../../src/config/types.js';
import type { Anchor } from '../../src/ports/release.js';
import type { RemoteBackend } from '../../src/ports/remote.js';
import { createReleaseReader } from '../../src/publish/reader.js';
import type { PublishOutcome } from '../../src/publish/types.js';
import { createRemotePublisher, remotePull } from '../../src/remote/orchestrate.js';
import type { RemoteGateCfg } from '../../src/remote/orchestrate.js';
import { PURGE_DELETE_MS, inspectPurge, runPurge } from '../../src/remote/purge.js';
import type { PurgePort } from '../../src/remote/purge.js';
import { createMirrorReader, readOrigin } from '../../src/remote/pull.js';
import { anchorOf } from '../../src/remote/resolve.js';
import type { InitWant } from '../../src/remote/resolve.js';
import { MemFs } from '../helpers/mem-fs.js';
import { outcome } from '../helpers/outcome.js';
import { makePubEnv } from '../helpers/pub-env.js';
import { MemCrash, storageApproval } from '../helpers/remote-mem.js';
import { settled } from '../helpers/settled.js';

/** 一个后端在一次用例里给出的全部东西。 */
export type PurgeKit = {
  kind: 'ssh' | 'cloudflare';
  /** 新的远端端口实例(ssh = 新会话)。 */
  backend(): RemoteBackend;
  /** 新的清除端口实例。 */
  port(): PurgePort & { close?(): void };
  /** 连不上 / 无权列举的清除端口。 */
  unreachablePort(): PurgePort;
  /** 版本端的全部名字(ssh = 存放目录顶层名;对象存储 = 版本桶全部键;内存 = 逻辑项)。原始读,不经被测代码。 */
  names(): Promise<string[]>;
  /** 授权桶的键与未撤销令牌数;没有授权桶 -> null。 */
  authState(): Promise<{ keys: string[]; live: number } | null>;
  /** 夹具里登记的未撤销令牌数。 */
  liveTokensSeeded: number;
  /** 绕过被测代码在版本端留一个对象(他人直写 / 平台残留)。 */
  stray(): Promise<void>;
  /** 清除之后版本端只许留下的名字(排序)。 */
  keep: readonly string[];
  close(): Promise<void>;
};

export type PurgeHarness = {
  name: string;
  timeoutMs?: number;
  create(): Promise<PurgeKit>;
};

const STEPS = [
  'readRecords',
  'revokeTokens',
  'createRevoked',
  'deleteResidue',
  'countResidue',
] as const;
type Step = (typeof STEPS)[number];

/** 在某一步之前「杀进程」:那一步及之后本实例的调用一律抛 MemCrash(通用包装,不依赖 kit)。 */
function crashing(p: PurgePort, at: Step): PurgePort {
  let dead = false;
  const gate = <T>(name: Step, f: () => Promise<T>): Promise<T> => {
    if (dead || name === at) {
      dead = true;
      return Promise.reject(new MemCrash());
    }
    return f();
  };
  return {
    writerStop: p.writerStop,
    readRecords: () => gate('readRecords', () => p.readRecords()),
    revokeTokens: (a) => gate('revokeTokens', () => p.revokeTokens(a)),
    createRevoked: (b) => gate('createRevoked', () => p.createRevoked(b)),
    deleteResidue: () => gate('deleteResidue', () => p.deleteResidue()),
    countResidue: () => gate('countResidue', () => p.countResidue()),
  };
}

/** 用 kit 装起一个世界:发布者、一个镜像 data_dir、清除。 */
async function worldOf(kit: PurgeKit) {
  const e = makePubEnv();
  let nowMs = Date.parse('2026-06-01T08:00:00Z');
  const clock = { now: () => new Date(nowMs) };
  const probe = kit.backend();
  const approvals: Approval[] = [
    storageApproval({
      adapter: probe.destination.adapter,
      endpoint: probe.destination.endpoint,
      account: probe.destination.account,
    }) as Approval,
  ];
  const cfg: RemoteGateCfg = {
    project: { name: 'demo', corpus: 'fixture' },
    allowCategories: ['docs'],
    approvals,
    approvalId: 'st-1',
  };
  const want: InitWant = {
    project: 'demo',
    corpusClass: 'fixture',
    backend: kit.kind,
    buckets: probe.ownerBuckets,
  };
  const gate = { openBackends: ['local', kit.kind] as const, cfg, clock };
  const mfs = new MemFs();
  const root = '/m/store';
  const stateDir = '/m/data/state';
  let n = 0;
  const lockEnv = {
    clock,
    host: 'h',
    pid: 700,
    isPidAlive: () => true,
    sleep: async () => undefined,
    newNonce: () => `m${n++}`,
    lockTimeoutMs: 50,
  };
  const mirror = { ...lockEnv, fs: mfs, root };
  const ports: Array<{ close?(): void }> = [];
  const port = (): PurgePort => {
    const p = kit.port();
    ports.push(p);
    return p;
  };
  const w = {
    want,
    clock,
    advance: (ms: number) => void (nowMs += ms),
    dropApprovals: () => void approvals.splice(0),
    port,
    async publish(gen: number, rev: number): Promise<PublishOutcome> {
      const b = kit.backend();
      let base: Anchor | null = null;
      try {
        const v = await b.source.readHead();
        base = v.pointer === null ? null : anchorOf(v.pointer);
      } catch {
        base = null;
      }
      const pub = createRemotePublisher({ ...gate, backend: b, fs: e.mem, budget: e.budget });
      return pub.publish({ ...(await e.req(gen, rev)), backend: kit.kind, base });
    },
    pull: () =>
      remotePull({ ...gate, backend: kit.backend(), pull: { mirror, stateDir, lock: lockEnv } }),
    async readMirror(): Promise<void> {
      const r = createMirrorReader({
        inner: createReleaseReader({
          ...lockEnv,
          fs: mfs,
          root,
          timer: { every: () => () => undefined },
        }),
        fs: mfs,
        stateDir,
        mirror,
        targetId: probe.target.targetId,
      });
      const h = await r.open();
      await h.close();
    },
    originRevoked: async (): Promise<boolean> =>
      (await readOrigin(mfs, stateDir))?.revoked === true,
    purge: (o: { writersStopped?: boolean; port?: PurgePort; want?: InitWant } = {}) =>
      runPurge({
        port: o.port ?? port(),
        want: o.want ?? want,
        clock,
        writersStopped: o.writersStopped ?? true,
      }),
    inspect: (p: PurgePort = port()) => inspectPurge(p, want, clock),
    close: () => {
      for (const p of ports) p.close?.();
    },
  };
  return w;
}

const sorted = (xs: readonly string[]): string[] => [...xs].sort();

export function describePurge(h: PurgeHarness): void {
  const t = h.timeoutMs ?? 60_000;
  const withKit =
    (body: (kit: PurgeKit, w: Awaited<ReturnType<typeof worldOf>>) => Promise<void>) =>
    async () => {
      const kit = await h.create();
      const w = await worldOf(kit);
      try {
        await body(kit, w);
      } finally {
        w.close();
        await kit.close();
      }
    };

  describe(`RC12 撤销清除(${h.name})`, () => {
    it(
      '清除后版本端只剩 owner 与 revoked、令牌全撤;发布、pull、镜像读者一律 E_REMOTE_REVOKED(M-RC-REVOKED-GATE / M-RC-REVOKED-PULL / M-RC-REVOKED-MIRROR)',
      withKit(async (kit, w) => {
        expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
        expect(await w.pull()).toMatchObject({ kind: 'installed' });
        await w.readMirror();

        const r = await w.purge();
        expect(r).toMatchObject({
          state: 'purged',
          revoked_at: '2026-06-01T08:00:00.000Z',
          tokens_revoked: kit.liveTokensSeeded,
          residue: 0,
          live_tokens: 0,
        });
        expect(r.deleted).toBeGreaterThan(0);
        expect(sorted(await kit.names())).toEqual(sorted(kit.keep));
        const auth = await kit.authState();
        if (auth !== null) {
          expect(sorted(auth.keys)).toEqual(['owner', 'tokens']);
          expect(auth.live).toBe(0);
        }

        // 发布:命名空间核对处拒,版本端零新增
        expect(await w.publish(2, 0)).toMatchObject({ kind: 'aborted', code: 'E_REMOTE_REVOKED' });
        expect(sorted(await kit.names())).toEqual(sorted(kit.keep));
        // pull:拒,并把本机镜像来源记录标为已撤销;此后镜像读者拒读
        expect(await w.originRevoked()).toBe(false);
        expect(await outcome(w.pull())).toMatchObject({ ok: false, code: 'E_REMOTE_REVOKED' });
        expect(await w.originRevoked()).toBe(true);
        expect(await outcome(w.readMirror())).toMatchObject({
          ok: false,
          code: 'E_REMOTE_REVOKED',
        });
        // 重跑清除是空操作:撤销时间不变,零删除
        w.advance(60_000);
        expect(await w.purge()).toMatchObject({
          state: 'purged',
          revoked_at: '2026-06-01T08:00:00.000Z',
          deleted: 0,
          tokens_revoked: 0,
        });
      }),
      t,
    );

    it(
      '清除不要求 storage 审批:审批记录清空后发布被拒,清除照常完成',
      withKit(async (kit, w) => {
        expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
        w.dropApprovals();
        expect(await w.publish(2, 0)).toMatchObject({
          kind: 'aborted',
          code: 'E_APPROVAL_MISSING',
        });
        expect(await w.purge()).toMatchObject({ state: 'purged' });
        expect(sorted(await kit.names())).toEqual(sorted(kit.keep));
      }),
      t,
    );

    it.each(STEPS)(
      '在 %s 之前中断,重跑续做到清净;撤销时间取第一次写成的值(M-RC-PURGE-ORDER)',
      async (step) =>
        withKit(async (kit, w) => {
          expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
          const first = await outcome(w.purge({ port: crashing(w.port(), step) }));
          expect(first).toMatchObject({ ok: false });
          w.advance(3_600_000);
          const again = await w.purge();
          const wroteBefore = STEPS.indexOf(step) > STEPS.indexOf('createRevoked');
          expect(again).toMatchObject({
            state: 'purged',
            revoked_at: wroteBefore ? '2026-06-01T08:00:00.000Z' : '2026-06-01T09:00:00.000Z',
          });
          expect(sorted(await kit.names())).toEqual(sorted(kit.keep));
          expect(await w.publish(2, 0)).toMatchObject({ code: 'E_REMOTE_REVOKED' });
        })(),
      t,
    );

    it(
      '停写:ssh 不需声明;对象存储未声明 -> purge_pending、零删除、非零,声明后重跑清净(M-RC-PURGE-PENDING)',
      withKit(async (kit, w) => {
        expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
        const before = sorted(await kit.names());
        const r = await w.purge({ writersStopped: false });
        if (w.port().writerStop === 'locked') {
          expect(r).toMatchObject({ state: 'purged', writers: 'locked' });
          return;
        }
        expect(r).toMatchObject({ state: 'purge_pending', writers: 'undeclared', deleted: 0 });
        expect(r.residue).toBeGreaterThan(0);
        // 撤销记录已写:服务已停,发布已拒;但版本内容一个都没删
        expect(sorted(await kit.names())).toEqual(sorted([...before, 'revoked']));
        expect(await w.publish(2, 0)).toMatchObject({ code: 'E_REMOTE_REVOKED' });
        expect(await w.purge({ writersStopped: true })).toMatchObject({
          state: 'purged',
          writers: 'declared',
        });
        expect(sorted(await kit.names())).toEqual(sorted(kit.keep));
      }),
      t,
    );

    it(
      '清除前已连接的写入者在清除后再写:ssh 在锁内被拒、零残留;对象存储落地,现列举报 purge_incomplete,重跑清净',
      withKit(async (kit, w) => {
        expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
        // 写入者在清除之前已建立连接、读过归属与头
        const late = kit.backend();
        await late.init.readInit();
        await late.source.readHead();
        const rel = (await makePubEnv().release(7, 0, { id: 'r-late' })).rendered;

        expect(await w.purge()).toMatchObject({ state: 'purged' });
        const wrote = await outcome(late.target.writePrefix(rel));
        if (w.port().writerStop === 'locked') {
          expect(wrote).toMatchObject({ ok: false, code: 'E_REMOTE_REVOKED' });
          expect(await w.inspect()).toMatchObject({ state: 'purged', residue: 0 });
          expect(sorted(await kit.names())).toEqual(sorted(kit.keep));
          return;
        }
        expect(wrote).toMatchObject({ ok: true });
        const seen = await w.inspect();
        expect(seen.state).toBe('purge_incomplete');
        expect(await w.purge()).toMatchObject({ state: 'purged' });
        expect(sorted(await kit.names())).toEqual(sorted(kit.keep));
      }),
      t,
    );

    it(
      '残留在撤销记录写成 24 小时内报 purge_incomplete,超过报 purge_overdue;重跑清除后现列举为清净(M-RC-PURGE-OVERDUE / M-RC-PURGE-VERIFY)',
      withKit(async (kit, w) => {
        expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
        expect(await w.purge()).toMatchObject({ state: 'purged' });
        await kit.stray();
        expect(await w.inspect()).toMatchObject({ state: 'purge_incomplete', residue: 1 });
        w.advance(PURGE_DELETE_MS);
        expect((await w.inspect()).state).toBe('purge_incomplete');
        w.advance(1);
        expect(await w.inspect()).toMatchObject({ state: 'purge_overdue', residue: 1 });
        expect(await w.purge()).toMatchObject({ state: 'purged', deleted: 1 });
        expect(await w.inspect()).toMatchObject({ state: 'purged', residue: 0 });
      }),
      t,
    );

    it(
      '连不上或无权列举:现列举报 unreachable(不报无残留),清除抛错不出报告(M-RC-PURGE-UNREACHABLE)',
      withKit(async (kit, w) => {
        expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
        expect(await w.purge()).toMatchObject({ state: 'purged' });
        await kit.stray();
        // MUTATION-ANCHOR(测试侧): M-RC-PURGE-UNREACHABLE
        expect(await settled(w.inspect(kit.unreachablePort()))).toEqual({
          ok: true,
          value: { state: 'unreachable' },
        });
        expect(await outcome(w.purge({ port: kit.unreachablePort() }))).toMatchObject({
          ok: false,
        });
        expect((await w.inspect()).state).toBe('purge_incomplete');
      }),
      t,
    );

    it(
      '未撤销的命名空间:现列举报 not_revoked,零写',
      withKit(async (kit, w) => {
        expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
        const before = sorted(await kit.names());
        expect(await w.inspect()).toEqual({ state: 'not_revoked' });
        expect(sorted(await kit.names())).toEqual(before);
      }),
      t,
    );

    it(
      '目标核对:owner 属别的项目 / 别的类别 -> 拒,零写(无撤销记录、版本端不变)(M-RC-PURGE-OWNER)',
      withKit(async (kit, w) => {
        expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
        const before = sorted(await kit.names());
        expect(await outcome(w.purge({ want: { ...w.want, project: 'other' } }))).toEqual({
          ok: false,
          code: 'E_STORE_CORRUPT',
          reason: 'not_owned',
        });
        expect(await outcome(w.purge({ want: { ...w.want, corpusClass: 'real' } }))).toEqual({
          ok: false,
          code: 'E_BACKEND_UNAVAILABLE',
          reason: 'corpus_class',
        });
        expect(sorted(await kit.names())).toEqual(before);
        expect(await w.publish(2, 0)).toMatchObject({ kind: 'committed' });
      }),
      t,
    );

    it(
      '撤销记录读回不到时不删除(端口谎报已写)-> E_INTERNAL{purge_order},版本内容不变(M-RC-PURGE-ORDER)',
      withKit(async (kit, w) => {
        expect(await w.publish(1, 0)).toMatchObject({ kind: 'committed' });
        const before = sorted(await kit.names());
        const real = w.port();
        const liar: PurgePort = {
          writerStop: real.writerStop,
          readRecords: () => real.readRecords(),
          revokeTokens: (a) => real.revokeTokens(a),
          createRevoked: async () => 'created',
          deleteResidue: () => real.deleteResidue(),
          countResidue: () => real.countResidue(),
        };
        expect(await outcome(w.purge({ port: liar }))).toEqual({
          ok: false,
          code: 'E_INTERNAL',
          reason: 'purge_order',
        });
        expect(sorted(await kit.names())).toEqual(before);
        // 端口本身同样拒绝在撤销记录之前删除
        expect(await outcome(real.deleteResidue())).toMatchObject({
          ok: false,
          code: 'E_INTERNAL',
          reason: 'purge_order',
        });
        expect(sorted(await kit.names())).toEqual(before);
      }),
      t,
    );
  });
}
