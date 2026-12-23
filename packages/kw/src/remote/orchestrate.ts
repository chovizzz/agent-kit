/**
 * KW6 远端公共编排(6a2):ssh 与对象存储共用。只依赖端口(`ports/remote.ts`)与纯判定(`remote/resolve.ts`);
 * 具体后端在组合根注入。发布状态机仍是 `publish/orchestrate.ts` 那一份,这里只注入:
 *  - 准入(PRECHECK ⑥):开门表 → 真语料(配置 / 快照)→ 存放审批 → 凭证 → I8 版本大小 → 归属与类别 → I8 历史
 *    (§20.0 / §20.8 / §20.9 / I9 / I8);
 *  - 提交策略 `base_bound`(§20.1 I6)与提交不确定的粘性判定(§20.7)。
 * 构建侧的钩子(连接前的闸 + 镜像同步)也在这里组装,管线只看到两个方法。
 */
import type { Approval } from '../config/types.js';
import { checkStorageApproval } from '../approval/check.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import type { Pointer, VerifiedRelease } from '../ports/release.js';
import type { ConditionalPointer, RemoteBackend, RemoteHead } from '../ports/remote.js';
import type { Manifest } from '../ports/types.js';
import type { CommitResult, CommitStrategy } from '../publish/commit.js';
import { createTargetPublisher } from '../publish/orchestrate.js';
import type { TargetPublisher } from '../publish/orchestrate.js';
import type { PublishBudget, PublishRequest } from '../publish/types.js';
import { pullMirror } from './pull.js';
import type { PullDeps, PullResult } from './pull.js';
import {
  assertHeadShape,
  baseCheck,
  checkHistoryRoom,
  checkInit,
  checkReleaseSize,
  resolveUncertain,
} from './resolve.js';
import type { CorpusClass } from './resolve.js';
import { guardRealTarget } from './upload-scan.js';

/** 重发同一 expect / next / base 的上限(§20.7)。 */
export const MAX_RESENDS = 2;

export type RemoteGateCfg = {
  project: { name: string; corpus: CorpusClass };
  /** `egress.allow_categories`。 */
  allowCategories: readonly string[];
  approvals: readonly Approval[];
  /** 该后端配置里的 `approval_id`。 */
  approvalId: string;
};

export type RemoteDeps<D> = {
  backend: RemoteBackend<D>;
  /** 组合根注入的「已放行后端」常量表(生产 = `cli/backends.ts` 的 `OPEN_BACKENDS`;测试装配可开门)。 */
  openBackends: readonly string[];
  /**
   * 「已放行真语料的后端」表(§20.13 第 1 条;生产 = `cli/backends.ts` 的 `REAL_CORPUS_OPEN_BACKENDS`,初始为空)。
   * 缺省 = 空表:真语料一律 `real_corpus`。测试装配可开门。
   */
  realOpenBackends?: readonly string[];
  cfg: RemoteGateCfg;
  clock: Clock;
};

/** 连接前的闸与按时点复核的审批。全部是对配置与本机数据的判定,不连接远端。 */
export function remoteGates<D>(d: RemoteDeps<D>): {
  /** §20.8 次序:后端未放行 → 真语料(配置;给了快照清单再核它)→ 审批 → 凭证。 */
  beforeConnect(manifest?: Manifest): void;
  /** 只核审批(上传前、每次提交发送前、重发前)。 */
  approval(): void;
} {
  const kind = d.backend.kind;
  const approval = (): void => {
    const r = checkStorageApproval(
      d.cfg.approvals,
      d.cfg.approvalId,
      d.backend.destination,
      d.cfg.allowCategories,
      d.clock.now(),
    );
    if (!r.ok) throw new KwError(r.code, { purpose: 'storage' });
  };
  const realOpen = d.realOpenBackends ?? [];
  return {
    approval,
    beforeConnect(manifest) {
      // MUTATION-ANCHOR: M-RS-OPEN-TABLE
      if (!d.openBackends.includes(kind))
        throw new KwError('E_BACKEND_UNAVAILABLE', { backend: kind });
      // 真语料只在后端进了「已放行真语料」表时才可连(§20.13 第 1 条);合成语料不受此表影响
      // MUTATION-ANCHOR: M-RS-REAL-CONFIG
      if (d.cfg.project.corpus !== 'fixture' && !realOpen.includes(kind))
        throw new KwError('E_BACKEND_UNAVAILABLE', { backend: kind, reason: 'real_corpus' });
      // MUTATION-ANCHOR: M-RS-REAL-SNAPSHOT
      if (manifest !== undefined && manifest.corpus !== 'fixture' && !realOpen.includes(kind))
        throw new KwError('E_BACKEND_UNAVAILABLE', { backend: kind, reason: 'real_corpus' });
      // 快照类别 = 配置类别(§20.13 第 3 条;owner 类别在归属核对处另核)
      // MUTATION-ANCHOR: M-RC-CLASS-SNAPSHOT-CONFIG
      if (manifest !== undefined && manifest.corpus !== d.cfg.project.corpus)
        throw new KwError('E_BACKEND_UNAVAILABLE', { backend: kind, reason: 'corpus_class' });
      // MUTATION-ANCHOR: M-APPR-BEFORE-CONNECT
      approval();
      if (!d.backend.credentialsPresent())
        throw new KwError('E_BACKEND_CREDENTIAL', { backend: kind });
    },
  };
}

/**
 * 准入(PRECHECK ⑥)。上传与提交另要求快照清单里的全部来源类别 ⊆ `egress.allow_categories`(§20.9);
 * 归属与类别(I9 / §20.13 第 3 条)在第一个版本内容写之前核,快照类别一并核。
 */
function admitOf<D>(d: RemoteDeps<D>) {
  const g = remoteGates(d);
  return async (req: PublishRequest, manifest: Manifest): Promise<void> => {
    if (req.backend !== d.backend.kind)
      throw new KwError('E_INTERNAL', { reason: 'backend_mismatch' });
    g.beforeConnect(manifest);
    // MUTATION-ANCHOR: M-APPR-CATEGORIES-SNAPSHOT
    if (!manifest.sources.every((s) => d.cfg.allowCategories.includes(s.category)))
      throw new KwError('E_APPROVAL_DESTINATION', { purpose: 'storage', reason: 'categories' });
    if (req.base === undefined) throw new KwError('E_INTERNAL', { reason: 'base' });
    // I8 版本大小:在任何远端调用与上传之前(纯判定,零连接);后端与假件都不替这里做
    // MUTATION-ANCHOR: M-RS-I8-BEFORE-UPLOAD
    checkReleaseSize(req.rendered.files);
    await checkInit(await d.backend.init.readInit(), {
      project: d.cfg.project.name,
      corpusClass: d.cfg.project.corpus,
      backend: d.backend.kind,
      buckets: d.backend.ownerBuckets,
    });
    // I8 历史:已满则在上传之前拒(提交处再核一次)
    // MUTATION-ANCHOR: M-RS-I8-HISTORY-ADMIT
    checkHistoryRoom(assertHeadShape(await d.backend.source.readHead()));
  };
}

/**
 * 提交策略 `base_bound`(§20.1 I6 + §20.7):
 *  1. 读头(历史必填,过结构校验);当前元组 ≠ base -> `base_moved`;相符而不够新 -> `stale_key`;
 *  2. 发送前核审批(审批边界 = 请求发出时);
 *  3. `applied` -> 成功;`not_applied` -> 重读后按 base_moved / stale_key 报,不换期望值重试;
 *  4. `unknown` -> 粘性判定:重读历史仲裁,至多重发 2 次同一请求;之后的任何错误都不覆盖 `unknown`。
 */
function baseBound<D>(d: RemoteDeps<D>): CommitStrategy<RemoteHead> {
  const g = remoteGates(d);
  const targetId = d.backend.target.targetId;
  return async (ptr, next, proof, req): Promise<CommitResult> => {
    const base = req.base;
    if (base === undefined) throw new KwError('E_INTERNAL', { reason: 'base' });
    const head = await ptr.read();
    const view = assertHeadShape(head);
    const pre = baseCheck(base, view, next);
    if (pre !== 'ok') return { kind: 'stale', reason: pre };
    // I8 历史:提交处再核(准入之后到提交之间别的机器可能已写满)
    // MUTATION-ANCHOR: M-RS-I8-HISTORY-COMMIT
    checkHistoryRoom(view);
    const pointer: Pointer = { ...next, commit_seq: view.history.length + 1 };
    // MUTATION-ANCHOR: M-APPR-BEFORE-COMMIT
    g.approval();
    const r = await ptr.commit(head, pointer, proof);
    if (r.fact === 'applied') return { kind: 'ok', pointer };
    if (r.fact === 'not_applied') {
      const again = baseCheck(base, assertHeadShape(await ptr.read()), next);
      return { kind: 'stale', reason: again === 'ok' ? 'base_moved' : again };
    }
    return settleUncertain(
      ptr,
      head,
      pointer,
      proof,
      () => {
        g.approval();
        if (d.backend.target.targetId !== targetId)
          throw new KwError('E_INTERNAL', { reason: 'target_changed' });
      },
      (view2) => {
        const w = baseCheck(base, view2, next);
        return { kind: 'stale', reason: w === 'ok' ? 'base_moved' : w };
      },
    );
  };
}

async function settleUncertain(
  ptr: ConditionalPointer<RemoteHead>,
  head: RemoteHead,
  pointer: Pointer,
  proof: VerifiedRelease,
  recheck: () => void,
  notApplied: (view: ReturnType<typeof assertHeadShape>) => CommitResult,
): Promise<CommitResult> {
  let resends = 0;
  for (;;) {
    let view: ReturnType<typeof assertHeadShape> | null;
    try {
      view = assertHeadShape(await ptr.read());
    } catch {
      view = null;
    }
    const u = resolveUncertain(view, pointer, head.pointer);
    if (u === 'applied') return { kind: 'ok', pointer };
    if (u === 'not_applied' && view !== null) return notApplied(view);
    if (u !== 'resend' || resends >= MAX_RESENDS) return { kind: 'unknown' };
    try {
      recheck();
    } catch {
      // 已进入不确定:审批 / 目标身份复核失败只能停止重发,不得把结果改报成失败
      // MUTATION-ANCHOR: M-RS-UNKNOWN-STICKY-CODE
      return { kind: 'unknown' };
    }
    resends++;
    let r;
    try {
      r = await ptr.commit(head, pointer, proof);
    } catch {
      continue;
    }
    if (r.fact === 'applied') return { kind: 'ok', pointer };
    // 重发得到「前置条件失败」或仍不确定:粘性,回到重读仲裁,不直接走 base_moved / stale_key
    // MUTATION-ANCHOR: M-RS-RESOLVE-STICKY
    continue;
  }
}

/** 远端发布者:同一份发布状态机,注入准入与 `base_bound`。 */
export function createRemotePublisher<D>(
  d: RemoteDeps<D> & { fs: FsPort; budget: PublishBudget },
): TargetPublisher<D> {
  // 真语料类别:目标的 writePrefix 只收上传扫描签发的版本对象,且逐对象核审批(§20.13 第 4 / 6 条)
  // MUTATION-ANCHOR: M-RC-SCAN-CAP-WIRE(真语料类别的目标不经守卫 -> 未经上传扫描的版本可写入)
  const target =
    d.cfg.project.corpus === 'fixture'
      ? d.backend.target
      : guardRealTarget(d.backend.target, remoteGates(d).approval);
  return createTargetPublisher<D, RemoteHead>({
    fs: d.fs,
    budget: d.budget,
    target,
    admit: admitOf(d),
    commit: baseBound(d),
  });
}

/** 管线看到的远端钩子(§20.4):分配之前的闸 + 镜像同步;发布成功后的再同步。 */
export type RemoteBuildHooks = {
  /**
   * 连接前的闸(开门表、真语料配置与给定快照清单、审批、凭证),之后在已持有的 build.lock 下同步镜像。
   * 任一失败即抛:构建失败且零模型调用、零分配。
   */
  prepare(manifest: Manifest | null): Promise<void>;
  /** 发布成功后再同步一次;失败不改变发布结果(`stale`)。 */
  afterPublish(): Promise<'fresh' | 'stale'>;
};

export type RemotePullDeps<D> = RemoteDeps<D> & {
  pull: Omit<PullDeps, 'beforeConnect' | 'source' | 'init' | 'want'>;
};

/** `kw pull` 与构建内同步共用的装配:闸由本模块给,源、归属读取口与类别取自后端与配置。 */
export function remotePull<D>(
  d: RemotePullDeps<D>,
  o: { lockHeld?: boolean } = {},
): Promise<PullResult> {
  const g = remoteGates(d);
  return pullMirror(
    {
      ...d.pull,
      source: d.backend.source,
      init: d.backend.init,
      beforeConnect: () => g.beforeConnect(),
      want: {
        project: d.cfg.project.name,
        corpusClass: d.cfg.project.corpus,
        backend: d.backend.kind,
        buckets: d.backend.ownerBuckets,
      },
    },
    o,
  );
}

export function createRemoteBuildHooks<D>(d: RemotePullDeps<D>): RemoteBuildHooks {
  const g = remoteGates(d);
  const pull = (): Promise<PullResult> => remotePull(d, { lockHeld: true });
  return {
    async prepare(manifest) {
      g.beforeConnect(manifest ?? undefined);
      // MUTATION-ANCHOR: M-RS-MIRROR-BEFORE-BUILD
      await pull();
      // I8 历史已满:在分配代际 / 修订号之前拒,零模型调用
      // MUTATION-ANCHOR: M-RS-I8-HISTORY-PREPARE
      checkHistoryRoom(assertHeadShape(await d.backend.source.readHead()));
    },
    async afterPublish() {
      try {
        await pull();
        return 'fresh';
      } catch {
        return 'stale';
      }
    },
  };
}
