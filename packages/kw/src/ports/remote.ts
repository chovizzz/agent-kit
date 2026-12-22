/**
 * KW6 §20.1 发布端口。发布编排(`publish/orchestrate.ts`)只依赖本文件;具体后端在组装处注入。
 * 本块(6a1)只有 `local` 实现(`publish/local-target.ts`),语义与抽取前逐字节相同。
 * 代际 / 修订号分配沿用既有的两个接口,不在此重复;只读端口 `ReleaseSource` 随 `pull` 一起在后续子块定义。
 */
import type { Anchor, Key, Pointer, VerifiedRelease } from '../publish/types.js';
import type { RenderedRelease, ReleaseJson } from '../render/types.js';

declare const condToken: unique symbol;
/** 不透明条件令牌:只由 `read()` 产生、只交回给同一实例的 `commit()`;实现内不保留「上次读到的」状态。 */
export type CondToken = { readonly [condToken]: true };

export type Head = {
  readonly pointer: Pointer | null;
  readonly token: CondToken;
  /** 提交历史:`base_bound` 后端(远端)判定提交结果时必填;`local` 不提供(读它会改变现行读写序列)。 */
  readonly history?: readonly Anchor[];
};

/**
 * 提交结果第一层事实(§20.7)。收尾(回读、closeBuild)由编排层另做,收尾失败仍报 committed_unconfirmed。
 *  - `applied`:指针已指向 `next`;
 *  - `not_applied`:条件不成立,指针未因本次调用改变;
 *  - `unknown`:请求可能生效也可能没有(只有远端实现会返回)。
 */
export type CommitResponse = { readonly fact: 'applied' | 'not_applied' | 'unknown' };

export interface ConditionalPointer {
  /**
   * 读指针与本次条件令牌。无前置条件,无残留,可重试。指针损坏 -> E_STORE_CORRUPT。
   * 注入点:与 `commit` 之间即 `before_commit`。
   */
  read(): Promise<Head>;
  /** 已提交序键的高水位(回退拒绝用)。只读,可重试。 */
  highWater(): Promise<Key | null>;
  /**
   * 条件写指针(首次创建同样带条件,没有无条件写入路径)。
   * 前置:`head` 出自本实例的 `read()`;`proof` 出自本实例的 `verify()` 且对应 `next`。
   * 后置:`applied` 时指针 = `next`。
   * 抛出:`E_STALE_REJECTED`(锁内复核发现回退)及其他错误 = 指针未变;
   * `PostLinearizationError` = 指针已变而收尾失败。结果不确定时必须返回 `unknown`,不得抛普通错误。
   * 残留:未决的意图记录 / 临时文件,由 `repair()` 收拾。
   * 重试:`not_applied` 后须重新 `read()`;`unknown` 不由编排层重试。
   * 注入点:`before_commit`、`commit_request_lost`、`commit_response_lost`、`commit_delayed`、`after_commit`。
   */
  commit(head: Head, next: Pointer, proof: VerifiedRelease): Promise<CommitResponse>;
}

/** `D` = 后端诊断部分(对象存储不伪造本地文件状态)。 */
export interface PublishTarget<D = unknown> {
  /**
   * 收拾上一进程的残局。无前置条件;失败可能留下部分清理过的现场;可重入、可重试。
   */
  repair(): Promise<{ readonly diagnostics: D }>;
  /**
   * 把整个版本写到它独占的版本前缀下。
   * 前置:`release` 已过自洽与链接核对,`release_id` 是合法 id。
   * 后置:版本前缀存在且内容即 `release.files`;版本此时仍不可读(指针未指向它)。
   * 抛出:前缀已存在 -> `E_RELEASE_EXISTS`,已有对象不变。
   * 残留:尽力清掉暂存;前缀可能已落位(孤儿,永不覆盖)。重试须换新的 `release_id`。
   * 注入点:`before_upload`、`mid_upload(k)`、`after_upload`。
   */
  writePrefix(release: RenderedRelease): Promise<void>;
  /**
   * 从存放端重读字节并复算摘要,通过才签发绑定本实例的证明。
   * 前置:本实例的 `writePrefix` 刚为该版本成功返回,且尚未核验过;不满足 -> `E_INTERNAL`,存储不动。失败时版本被隔离(不可再被指向),抛出原错误;不可对同一前缀重试。
   * 注入点:`before_verify`。
   */
  verify(releaseId: string, expected: ReleaseJson): Promise<VerifiedRelease>;
  readonly pointer: ConditionalPointer;
}
