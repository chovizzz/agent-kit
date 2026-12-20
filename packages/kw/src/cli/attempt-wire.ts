/**
 * attempt 登记 -> 发送路径的接线(CONTRACT §19.26-w4):把登记库签发的 `AttemptStarted` 能力变成管线的 `attemptGuard`。
 * 本文件是 `registry/attempt` 的**值导入者之一**(依赖闸白名单:cli/leak-scan.ts 与本文件);管线本身只认一个 `() => void` 回调,不知道登记库。
 */
import { assertAttemptCurrent } from '../registry/attempt.js';
import type { AttemptStarted } from '../registry/attempt.js';

/** 真装配的 attempt 绑定:能力 + 本次期望的 run_id(与能力自带的 run_id 独立传入,核对才有意义)。 */
export type RealWire = {
  readonly attempt: AttemptStarted;
  readonly run_id: string;
};

/**
 * 每笔发送最先调用:不是登记库签发的能力 / 跨 run -> 抛 `E_REGISTRY{attempt}`;管线把任何抛出(含异常代理)折成 `denied{attempt}`,不外泄。
 * 每次调用都重新核对(不缓存首次结果):能力被换 / 作废后的下一笔即拒。
 */
export function attemptGuardOf(w: RealWire): () => void {
  const { attempt, run_id } = w;
  return () => assertAttemptCurrent(attempt, run_id);
}
