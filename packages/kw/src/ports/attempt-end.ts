/**
 * 封存用的三个窄端口(CONTRACT §19.18;S5.5-b)。真实实现归 S5.5-c(启动器 / 自测),本块只有测试替身。
 *
 * 它们都是**端口声明,不是本模块的证明**:租约说谎时,最终活跃扫描之后、`link` 之前的写入窗口是命名残余。
 * 频道 id 在这里是普通字符串(端口层不依赖 `leakscan/`),由消费方按封闭表校验。
 */

/** 本次尝试已停写的证明:`surfaces` = 全部适用频道(含工作树)的根摘要(sha256(根路径 UTF-8) 的十六进制)。 */
export type AttemptEndProof = {
  readonly run_id: string;
  readonly attempt_id: string;
  readonly ended: true;
  readonly surfaces: ReadonlyArray<{ readonly channel_id: string; readonly root_sha256: string }>;
};

/** 租约:取得后,提供方保证到 `release` 前不重开任何写端(含工作树)。 */
export interface AttemptEndLease {
  readonly proof: AttemptEndProof;
  stillHeld(): Promise<boolean>;
  release(): Promise<void>;
}

export interface AttemptEndPort {
  hold(run_id: string): Promise<AttemptEndLease>;
}

/** 植入自测回执(S5.5-c 产出):适用可写频道逐个探测过,只读夹具命中,探针已清除。 */
export type SelfTestReceipt = {
  readonly run_id: string;
  readonly completed: true;
  readonly probed: readonly string[];
  readonly readonly_fixture_hit: true;
  readonly probes_removed: true;
};

/** 标识来源(封存目录的 `seal_id`、作废记录的临时名):调用方注入,便于测试与并发用例。 */
export interface IdSource {
  /** 32 位小写十六进制。 */
  next(): string;
}
