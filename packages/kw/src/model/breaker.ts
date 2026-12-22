/**
 * 连接熔断(CONTRACT §19.26-ng):同一 `ModelPipeline` 实例内,按尝试完成顺序连续 `NOT_SENT_STOP_STREAK` 次尝试结算为「未发出」
 * (`isNotSent`)即打开;打开后不再关闭(一次构建 / 一次批只有一个实例)。任何其它结算结果把连续计数清零。
 * 纯状态,无 IO;阈值是常量,不可配置、不可关闭。
 */

/** 连续未发出尝试的熔断阈值(契约常量)。 */
export const NOT_SENT_STOP_STREAK = 5;

export type ConnectBreaker = {
  /** 已打开:之后的尝试一律在预留之前拒绝。 */
  isOpen(): boolean;
  /** 记一次已结算尝试:`notSent` = 该尝试按 `not_sent` 结算。 */
  record(notSent: boolean): void;
};

export function createConnectBreaker(): ConnectBreaker {
  let streak = 0;
  let open = false;
  return {
    isOpen: () => open,
    record(notSent) {
      // MUTATION-ANCHOR: M-NETGUARD-BREAKER-RESET(其它结果不清零 -> 不连续的未发出也累计到熔断)
      streak = notSent ? streak + 1 : 0;
      // MUTATION-ANCHOR: M-NETGUARD-BREAKER-STREAK(阈值比较改动 -> 第 N 次不熔断 / 提前熔断)
      if (streak >= NOT_SENT_STOP_STREAK) open = true;
    },
  };
}
