/**
 * 权威记录读口的「单次装配」快照(CAP-B r4;W0-46 第 2 条):包一层 {@link RecordsPort},`readAll` 在**这一个包装实例的生命周期内只真读一次**,之后的调用复用同一份结果。
 *
 * 用途与边界:
 *  - 只给 `assembleRsiStore({ reconcile })` 的 `resolve` 用(水位线之下的 replay 对账)。一次装配 = 一把锁内的一个命令 / 一个 worker 回合;每条待 replay 行都 `resolve` 一次,
 *    不收口就是「每行一次全仓读」(N 条记录 × R 条行 = Θ(N×R) 的持锁读);
 *  - 失效边界 = 包装实例本身(每次装配新建一个,**不跨回合、不跨命令缓存**);包装实例之外没有任何共享状态;
 *  - 读失败(抛错 / 非 `ok`)**连同失败一起固定**:本装配内后续调用拿到同一个失败,整体 `store_io`,不会第二次读到「恰好成功」的另一份记录(fail-closed,且不放大 I/O);
 *  - **派生物同寿命**(CAP-B2):快照另提供 {@link SnapshotRecordsPort.pinned},让 replay 的 `resolve` 把「校验 + 排序 + 派生出的键索引」也只建一次(惰性,首次需要时才建);
 *    建失败(含抛错)与读失败同样固定,生命周期同本包装实例,不跨装配;
 *  - 压缩器的对账源**不**用它:压缩要看压缩期间权威记录的变化(`reconcile-source.ts` 的「每次调用都重读」口径不变)。
 */
import type { RecordsPort } from './reconcile-source.js';

/** 带「派生物固定」的记录读口:`pinned` 在本实例生命周期内只执行一次 `build`,结果(或失败)固定;一个实例只有一个槽(只服务 replay 键索引) */
export interface SnapshotRecordsPort extends RecordsPort {
  pinned<T>(build: () => Promise<T>): Promise<T>;
}

export const isSnapshotRecordsPort = (p: RecordsPort): p is SnapshotRecordsPort =>
  typeof (p as Partial<SnapshotRecordsPort>).pinned === 'function';

export function snapshotRecordsPort(port: RecordsPort): SnapshotRecordsPort {
  let settled: ReturnType<RecordsPort['readAll']> | undefined;
  let built: Promise<unknown> | undefined;
  return {
    pinned<T>(build: () => Promise<T>): Promise<T> {
      built ??= Promise.resolve().then(build);
      return built as Promise<T>;
    },
    readAll() {
      settled ??= Promise.resolve().then(() => port.readAll());
      return settled;
    },
  };
}
