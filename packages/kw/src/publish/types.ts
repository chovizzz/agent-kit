import type { BudgetVerdict, BuildOutcome } from '../budget/types.js';
import type { KwErrorCode, BackendIoReason } from '../ports/errors.js';
import type { Clock } from '../ports/fs.js';
import type { Anchor, Key, Pointer, VerifiedRelease } from '../ports/release.js';
import type { RenderedRelease, FactRecord } from '../render/types.js';

export type { Anchor, Key, Pointer, VerifiedRelease };

export type Expect = { absent: true } | { commit_seq: number };
export type CasResult = { ok: true } | { ok: false; actual: Pointer | null };

/** journal 行(§11.4):意图 / 完成 / 放弃,都携带完整元组。 */
export type JournalRow = {
  t: 'intent' | 'done' | 'abort';
  commit_seq: number;
  release_id: string;
  generation: number;
  revision: number;
  release_sha256: string;
};

/**
 * 端口补全(相对 §11.4 草案):compareAndSet 增第三参数 `proof`;锁内 REJECTED_STALE 以抛 `E_STALE_REJECTED` 表达;
 * 线性化点之后的失败抛 `PostLinearizationError`(由 Publisher 归为 committed_unconfirmed)。
 */
export interface PointerStore {
  read(): Promise<Pointer | null>;
  compareAndSet(expect: Expect, next: Pointer, proof: VerifiedRelease): Promise<CasResult>;
  highWaterMark(): Promise<Key | null>;
}

/** 线性化点(`link` / `rename` 使新 current 可见)之后的任何失败。 */
export class PostLinearizationError extends Error {
  constructor(override readonly cause: unknown) {
    super('POST_LINEARIZATION');
    this.name = 'PostLinearizationError';
  }
}

/** Publisher 只需要预算的两个窄动作(接口隔离)。 */
export interface PublishBudget {
  verdict(buildId: string): Promise<BudgetVerdict>;
  closeBuild(buildId: string, outcome: BuildOutcome): Promise<void>;
}

export type PublishRequest = {
  rendered: RenderedRelease;
  /** 已封存快照目录(`staged/<id>`);入口 verifySnapshot。 */
  snapshotDir: string;
  buildId: string;
  /** 构建报告的「不完整」标记(§8.3)。 */
  incomplete: boolean;
  /** local 由 Publisher 自己放行;其余后端只有注入了远端准入(`remote/orchestrate.ts`)才可能通过,否则 E_BACKEND_UNAVAILABLE。 */
  backend: 'local' | 'ssh' | 'cloudflare';
  /**
   * KW6 §20.1 基版(`base_bound` 才用):丢源比较实际读取的上一版元组,取自 `loadPrevious` 打开的同一个句柄;`null` = 首次(不存在)。
   * `reread_retry`(local)忽略此字段。远端缺省(undefined)-> E_INTERNAL。
   */
  base?: Anchor | null;
};

export type PublishOutcome =
  | { kind: 'committed'; release_id: string; pointer: Pointer }
  | { kind: 'committed_unconfirmed'; release_id: string }
  | {
      kind: 'rejected_stale';
      release_id: string;
      code: 'E_STALE_REJECTED';
      /** KW6 §20.1:`base_bound` 才带(封闭枚举);local 的回退拒绝不带。 */
      reason?: 'base_moved' | 'stale_key';
    }
  | {
      kind: 'aborted';
      release_id: string;
      code: KwErrorCode;
      /** 只在 `E_BACKEND_IO` 时带(封闭枚举);其他错误码没有这个键。 */
      reason?: BackendIoReason;
    };

export interface Publisher {
  publish(req: PublishRequest): Promise<PublishOutcome>;
  /** 持锁修复(§11.5);只有 Publisher 能调用,`status` 拿不到。 */
  repair(): Promise<RepairReport>;
}

export type RepairReport = {
  torn_journal_moved: boolean;
  intent_resolved: 'none' | 'done' | 'abort';
  current_tmp_removed: number;
  tmp_removed: string[];
};

export type TmpClass = 'dead' | 'live' | 'unclassified';
export type InspectReport = {
  status: 'ok' | 'corrupt';
  corrupt_reason?: string;
  current: Pointer | null;
  /** journal 未决项:无 / C2(intent 未生效)/ C3(current 已换而 done 未写)。 */
  pending: 'none' | 'c2' | 'c3';
  torn_journal: boolean;
  orphan_releases: string[];
  quarantined: string[];
  tmp: Array<{ name: string; cls: TmpClass }>;
  stale_lock: boolean;
  lock_unclassified: boolean;
};

export interface Inspector {
  /** 只读:不持锁、不改任何东西(§11.5)。 */
  inspect(): Promise<InspectReport>;
}

export interface ReleaseHandle {
  readonly release_id: string;
  /** KW6 §20.1:打开时核对过的信任锚元组(远端基版绑定取自这里,不另读);不提供的实现不可用于 `base_bound`。 */
  readonly anchor?: Anchor;
  /** 被读版本所基于的快照(CONTRACT §25,只增):取自已核对信任锚的 `RELEASE.json`;不提供的实现不可用于真评测。 */
  readonly snapshot_id?: string;
  readonly snapshot_created_at: string;
  readPage(logical_id: string): Promise<{ text: string; release_id: string }>;
  readFact(fact_id: string): Promise<FactRecord>;
  /** KW3 增量(CONTRACT §17.2):已验签 `RELEASE.json.files` 的 path / bytes(只读视图,不含摘要)。 */
  listFiles(): ReadonlyArray<{ path: string; bytes: number }>;
  /** KW3 增量(CONTRACT §17.2):校验 `facts.json` 摘要后解析并逐条 `parseFactRecord`;任一条不符 → E_RELEASE_TAMPERED。 */
  readAllFacts(): Promise<Record<string, FactRecord>>;
  close(): Promise<void>;
}
export interface ReleaseReader {
  open(opts?: { release_id?: string }): Promise<ReleaseHandle>;
}

export type Timer = { every(ms: number, fn: () => void): () => void };

/** 存储端共用的注入点(时钟 / 身份 / 随机数 / 休眠都由部署处装配,业务代码不直接取)。 */
export type StoreEnv = {
  clock: Clock;
  host: string;
  pid: number;
  isPidAlive: (pid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  newNonce: () => string;
  lockTimeoutMs?: number;
  /**
   * 取得存储锁之后、交还调用方之前在锁内执行的核对(ssh 远端助手用:§20.13 第 8 条「同一把锁内先核撤销记录、再写」)。
   * 抛错 -> 先释放锁再抛原错误,调用方一个字节都没写。`local` 不传(行为不变)。
   */
  lockedCheck?: () => Promise<void>;
};
