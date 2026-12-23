/**
 * KW6 §20.1 发布端口。发布编排(`publish/orchestrate.ts`)只依赖本文件;具体后端在组装处注入。
 * `local` 实现在 `publish/local-target.ts`;远端公共编排(`remote/orchestrate.ts`)用下半部分的远端端口。
 * 代际 / 修订号分配沿用既有的两个接口(`alloc/`),远端实现在组合根注入。
 */
import type {
  Anchor,
  Key,
  Pointer,
  RenderedRelease,
  ReleaseJson,
  VerifiedRelease,
} from './release.js';

declare const condToken: unique symbol;
/**
 * 不透明条件令牌(§20.14 第 1 条):只由 `read()` 产生、冻结、不带可读字段;只有签发它的那个实例的 `commit()` 认
 * (实例私有登记,按对象身份查),手造 / 复制 / 他实例签发 -> `E_INTERNAL{reason:'cond_token'}`。
 */
export type CondToken = { readonly [condToken]: true };

/**
 * `reread_retry`(local)的读头结果:不含历史(§20.14 第 2 条:local 提交没有 unknown,读 journal 会改变冻结的读写序列)。
 */
export type Head = {
  readonly pointer: Pointer | null;
  readonly cond: CondToken;
};

/** `base_bound`(远端)的读头结果:`history` 必填,编排层在任何条件写之前做 §20.6 结构校验。 */
export type RemoteHead = Head & { readonly history: readonly Anchor[] };

/**
 * 提交结果第一层事实(§20.7)。收尾(回读、closeBuild)由编排层另做,收尾失败仍报 committed_unconfirmed。
 *  - `applied`:指针已指向 `next`;
 *  - `not_applied`:条件不成立,指针未因本次调用改变;
 *  - `unknown`:请求可能生效也可能没有(只有远端实现会返回)。
 */
export type CommitResponse = { readonly fact: 'applied' | 'not_applied' | 'unknown' };

export interface ConditionalPointer<H extends Head = Head> {
  /**
   * 读指针与本次条件令牌。无前置条件,无残留,可重试。指针损坏 -> E_STORE_CORRUPT。
   * 注入点:与 `commit` 之间即 `before_commit`。
   */
  read(): Promise<H>;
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
  commit(head: H, next: Pointer, proof: VerifiedRelease): Promise<CommitResponse>;
}

/** `D` = 后端诊断部分(对象存储不伪造本地文件状态)。 */
export interface PublishTarget<D = unknown, H extends Head = Head> {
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
  readonly pointer: ConditionalPointer<H>;
}

// ---------------------------------------------------------------------------------------------
// 远端端口(§20.1 / §20.3 / §20.4 / §20.6 / I9)。实现:ssh(6a3)、对象存储(6b1);6a2 只有测试里的内存假件。
// ---------------------------------------------------------------------------------------------

/** 远端存放的读头视图(不带条件令牌):`pull`、只读读者、分配器用。 */
export type HeadView = { readonly pointer: Pointer | null; readonly history: readonly Anchor[] };

/** 远端发布目标:条件指针返回 `RemoteHead`;`targetId` 是稳定的目标身份(证明、镜像来源记录都绑它)。 */
export interface RemotePublishTarget<D = unknown> extends PublishTarget<D, RemoteHead> {
  readonly targetId: string;
}

/**
 * 只读源(§20.1):无任何写方法;`pull` 与(6b2)Worker 只依赖它。
 *  - `readHead()`:读一次 `{指针, 历史}`;结构由调用方用公共校验核对。指针缺失而存放端有「曾提交」证据 -> `E_STORE_CORRUPT`。
 *  - `get(id, path)`:版本前缀下一个对象的字节;不存在 -> `E_RELEASE_GONE`。
 *  - `list(id)`:版本前缀下全部相对路径(诊断与核验用)。
 * 均无残留、可重试;传输失败 -> `E_BACKEND_IO`。注入点 `during_pull`。
 */
export interface ReleaseSource {
  readonly targetId: string;
  readHead(): Promise<HeadView>;
  get(releaseId: string, path: string): Promise<Uint8Array>;
  list(releaseId: string): Promise<readonly string[]>;
}

/**
 * 版本端的归属与初始化记录(I9)。发布者与 `pull` 只读版本端的这几项(不需要授权桶权限)。
 * `owner` 为原始字节(形状由公共编排核对);`nonEmpty` = 存放端有 `owner` 之外的任何对象;
 * `readRevoked` = 版本端有没有撤销记录(§20.13 第 8 条,6r2):按需读,`checkInit` 在归属核对通过之后才调,
 * 归属不符的存放端不再读别的对象(§20.13b 第 3 条)。ssh 随 `init_read` 同一次应答带回(不另加往返),对象存储现读
 * `revoked` 键。只读,可重试。
 */
export type RemoteInitView = {
  readonly owner: Uint8Array | null;
  readonly ready: boolean;
  readonly nonEmpty: boolean;
  readRevoked(): Promise<boolean>;
};

export interface RemoteInitReader {
  readInit(): Promise<RemoteInitView>;
}

/**
 * 远端分配记录(§20.3)的条件读写:`{v:1, generation_last, revisions:{"<gen>": last}}` 规范 JSON。
 *  - `read()`:记录字节(缺失为 null)与本实例签发的条件令牌;
 *  - `write(cond, bytes)`:条件写;`applied` / `not_applied` / `unknown`(响应丢失,号码作废)。没有无条件写。
 * 注入点 `during_alloc`。
 */
export interface RemoteAllocStore {
  read(): Promise<{ readonly record: Uint8Array | null; readonly cond: CondToken }>;
  write(cond: CondToken, bytes: Uint8Array): Promise<CommitResponse>;
}

/** 一个远端后端在组合根给出的全部端口。`credentialsPresent` 只看凭证变量是否就绪,不连接。 */
export type RemoteBackend<D = unknown> = {
  readonly kind: 'ssh' | 'cloudflare';
  readonly target: RemotePublishTarget<D>;
  readonly source: ReleaseSource;
  readonly init: RemoteInitReader;
  readonly alloc: RemoteAllocStore;
  /** 审批目的地(§20.9):`adapter` = 后端名,`endpoint` = ssh://… 或 https origin + /<桶>,`account`。 */
  readonly destination: {
    readonly adapter: string;
    readonly endpoint: string;
    readonly account: string;
  };
  /**
   * `owner` 记录里桶名应有的取值(I9 cloudflare 形状的 `bucket` / `auth_bucket`,6b2 起核取值):cloudflare 必给,ssh 为 null。
   */
  readonly ownerBuckets: OwnerBuckets | null;
  credentialsPresent(): boolean;
};

/** 部署配置里的两个桶名(授权桶 = 版本桶名加 `-auth`,§20.6)。 */
export type OwnerBuckets = { readonly bucket: string; readonly authBucket: string };
