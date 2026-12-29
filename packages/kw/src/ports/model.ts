/**
 * 模型调用相关端口与类型(CONTRACT §6 / §7 / §14.1)。1b 新增文件,不改 1a 冻结类型。
 * 本文件只含类型,零运行时依赖。
 */

import type { TaggedModelRequest } from './provenance.js';

export type Purpose = 'extract' | 'verify' | 'curate' | 'storage' | 'export' | 'answer';
export type Destination = { adapter: string; endpoint: string; account: string };
export type ModelPurpose = 'extract' | 'verify' | 'curate';
/**
 * 管线可见的用途 = 账本用途 + `answer`(S5.3b-3b)。`answer` **不是** `ModelPurpose`:主账本的 `purposes` 封闭集合与 `model.models` 三键都不变;
 * 答题请求只经带来源的发送规格进入管线、只走答题账本(`answerBudget`)。
 * HTTP 适配器只有显式配了答题模型才发它(§19.26-c6),否则与 claude-cli 一样回 `answer_not_supported`。
 */
export type PipelinePurpose = ModelPurpose | 'answer';

/**
 * `not_sent`(KW5 网络护栏,§19.26-ng;只增):传输层**可证明**请求体未写出(连接 / TLS 握手完成之前失败,或零连接的本地拒绝)。
 * 只在 `retryable{cause:'network'}` 与 `protocol_error{bad_request|insecure_origin}` 上有效;其它组合结算一律按 `unknown_full`。
 */
export type Usage =
  | { kind: 'exact'; input_tokens: number; output_tokens: number }
  | { kind: 'unknown' }
  | { kind: 'not_sent' };

/** 一次性派发凭证(§7.3):由 BudgetGate 在 reserve 成功时签出,适配器在 call 入口 consume()。 */
export type DispatchVoucher = {
  readonly id: string;
  /** 第一次 'ok',之后 'reused'(并由 Gate 记 violation(double_dispatch))。 */
  consume(): 'ok' | 'reused';
};

/** 认领一张 voucher 时适配器带上的「本次请求」要素:请求受预留约束(KW1h #1)。 */
export type VoucherClaimRequest = { call_id: string; input_upper: number; output_cap: number };
/**
 * 适配器侧的 voucher 认领端口(窄):由 BudgetGate 实现,按**对象身份**认领自己签发的 voucher,
 * 不读 voucher 自带的函数。`ok` 才可派发;`reused` = 已被消费;`forged` = 不是本 Gate 签发;`mismatch` = call_id / 额度与请求不符。
 */
export interface VoucherClaimer {
  claim(v: DispatchVoucher, x: VoucherClaimRequest): 'ok' | 'reused' | 'forged' | 'mismatch';
}

/** 发送授权凭证(§6.3,不可变):由 ApprovalGate.authorize 签出,随 ModelRequest.auth 传给适配器。 */
export type SendAuthorization = {
  readonly destination: Destination;
  readonly categories: readonly string[];
  readonly purpose: Purpose;
  readonly nonce: string;
  readonly mac: string;
};

export type ApprovalDenied = {
  kind: 'denied';
  layer: 'approval';
  code: 'E_APPROVAL_DESTINATION' | 'E_APPROVAL_MISSING';
};

export interface ApprovalSigner {
  verify(a: SendAuthorization): boolean;
}
/** 适配器传输层的构造参数类型:拿不到签出端与 gate_key(接口隔离)。 */
export type AuthVerifier = Pick<ApprovalSigner, 'verify'>;

export interface ApprovalGate extends ApprovalSigner {
  /** 纯判定(构建前核对,§6.3 边界 (a))。 */
  check(
    dest: Destination,
    categories: string[],
    purpose: Purpose,
    now: Date,
  ): { ok: true; approval_id: string } | { ok: false; code: ApprovalDenied['code'] };
  /** 发送前签出凭证(§6.3 边界 (b),每次发送含每次重试各调一次)。 */
  authorize(
    dest: Destination,
    categories: string[],
    purpose: Purpose,
    now: Date,
  ): SendAuthorization | ApprovalDenied;
}

export type ModelRequest = {
  purpose: PipelinePurpose;
  system: string;
  user: string;
  max_output_tokens: number;
  call_id: string;
  /**
   * 正文里原样出现的逻辑路径(如抽取请求头的 `file:`):最终出站扫描对它们按组件做熵、完整路径只跑自定义词 / 正则
   * (与 §19.14 G7 同口径);其余正文整串扫描。纯扫描输入,发送前剥离,适配器看不到。
   */
  paths?: readonly string[];
  auth: SendAuthorization;
  voucher: DispatchVoucher;
};

export type ModelResult =
  | { kind: 'ok'; text: string; usage: Usage }
  | { kind: 'policy_refusal'; code: string; usage: Usage }
  | {
      kind: 'retryable';
      cause: 'timeout' | 'rate_limit' | 'server_error' | 'network';
      retry_after_ms?: number;
      usage: Usage;
    }
  | { kind: 'protocol_error'; code: string; usage: Usage }
  | { kind: 'usage_unknown'; text?: string; cause: string };

export interface ModelAdapter {
  readonly id: string;
  readonly bound: 'enforced' | 'none';
  inputUpperBound(req: Pick<ModelRequest, 'system' | 'user'>): number;
  call(req: ModelRequest, signal: AbortSignal): Promise<ModelResult>;
}

/** 调用方只给「未授权请求」:auth 与 voucher 由 Pipeline 内部签出,类型上构造不出。 */
export type UnauthorizedModelRequest = Omit<ModelRequest, 'auth' | 'voucher' | 'purpose'> & {
  /** 裸请求(夹具 / fake 路径)只能是三个账本用途;`answer` 只能以带来源的发送规格进入管线。 */
  purpose: ModelPurpose;
};

export type DenyLayer =
  | 'approval'
  | 'call'
  | 'build'
  | 'daily'
  | 'concurrency'
  | 'ledger'
  | 'sealed'
  /** 最终出站正文扫描命中或扫描器失败(§19.15;发生在预留之前,不进账本,零请求)。 */
  | 'outbound_scan'
  /**
   * 来源标签校验未过(§19.16,G11 前半;**内部类型,不落账**——先例 = `outbound_scan`):发生在预留之前,零预留、零账本行、零请求;
   * 账本 deny 行的层枚举不变。对外经既有 `E_BUDGET_VETO{provenance_in_<阶段>}` / 抽取失败阈值映射,不新增外部错误形态。
   */
  | 'provenance'
  /**
   * 真路径的 attempt 登记前置未过(CONTRACT §19.26-w4;**内部类型,不落账**,先例同 `provenance`):`attemptGuard` 抛任何值或返回非空,
   * 发生在来源 / 扫描 / 预留 / 适配器之前,零预留、零账本行、零请求;对外经 `E_BUDGET_VETO{attempt_in_<阶段>}` / 抽取失败阈值映射,不新增外部错误形态。
   */
  | 'attempt'
  /**
   * 连接熔断已打开(§19.26-ng;**内部类型,不落账**,先例同 `provenance`):同一管线连续 `NOT_SENT_STOP_STREAK` 次尝试结算为 `not_sent`
   * 之后,任何尝试在来源 / 扫描 / 预检 / 预留之前被拒,零预留、零账本行、零请求。对外经 `E_BUILD_INCOMPLETE{stop:'unreachable'}` 映射。
   */
  | 'unreachable';
/**
 * `ok` 额外带 `sent_to`:最后一次(成功的)尝试**实际签发**的目的地(= 随请求发出的授权凭证里的目的地)。
 * 缓存写入端按它派生键,不在写时重新现取目的地(现取值在响应等待期间可能已被改投)。
 */
export type PipelineOk = Extract<ModelResult, { kind: 'ok' }> & { sent_to?: Destination };
export type PipelineResult =
  Exclude<ModelResult, { kind: 'ok' }> | PipelineOk | { kind: 'denied'; layer: DenyLayer };

export interface ModelPipeline {
  call(
    req: UnauthorizedModelRequest | TaggedModelRequest,
    ctx: { buildId: string; categories: string[] },
  ): Promise<PipelineResult>;
}

/** 可注入的定时器 / 休眠(测试用虚拟时间,不真等)。 */
export interface Scheduler {
  /** 到期调用 fn;返回取消函数。 */
  after(ms: number, fn: () => void): () => void;
  sleep(ms: number): Promise<void>;
}
