/**
 * 权威记录读口的「单次装配」快照(CAP-B r4;W0-46 第 2 条):包一层 {@link RecordsPort},`readAll` 在**这一个包装实例的生命周期内只真读一次**,之后的调用复用同一份结果。
 *
 * 用途与边界:
 *  - 只给 `assembleRsiStore({ reconcile })` 的 `resolve` 用(水位线之下的 replay 对账)。一次装配 = 一把锁内的一个命令 / 一个 worker 回合;每条待 replay 行都 `resolve` 一次,
 *    不收口就是「每行一次全仓读」(N 条记录 × R 条行 = Θ(N×R) 的持锁读);
 *  - 失效边界 = 包装实例本身(每次装配新建一个,**不跨回合、不跨命令缓存**);包装实例之外没有任何共享状态;
 *  - 读失败(抛错 / 非 `ok`)**连同失败一起固定**:本装配内后续调用拿到同一个失败,整体 `store_io`,不会第二次读到「恰好成功」的另一份记录(fail-closed,且不放大 I/O);
 *  - 压缩器的对账源**不**用它:压缩要看压缩期间权威记录的变化(`reconcile-source.ts` 的「每次调用都重读」口径不变)。
 */
import type { RecordsPort } from './reconcile-source.js';

export function snapshotRecordsPort(port: RecordsPort): RecordsPort {
  let settled: ReturnType<RecordsPort['readAll']> | undefined;
  return {
    readAll() {
      settled ??= Promise.resolve().then(() => port.readAll());
      return settled;
    },
  };
}
