/**
 * effects 账的**无锁只读快照**读口(命令路径用;D3f / W0-41 第 3 轮):`rsi auto resume` 对 `gate_internal` 的重查探针要重读账是否可读,
 * 与 S3 装配(`effects-ledger-reader.ts` 的 `makeEffectsLedgerReader`)读的是同一个入口 `backend.readLedger()`,口径逐字一致
 * (读失败 = 抛 `StoreError`,从不返回空账冒充成功;文件缺失 = 虚拟空账;不取锁)。
 *
 * 为什么单开一个文件而不复用 `makeEffectsLedgerReader`:后者是 D3c 登记的七个工厂之一(`test/rsi/d3c/d3c-arch.test.ts` ②b:只许 worker 入口链到达),
 * 命令路径(`src/commands/rsi.ts`)的闭包不得含它;`backend.ts` 只许本目录 import(`store/arch.test.ts`),所以命令路径的读口也放在 `store/` 里。
 * 本文件只依赖 `backend.ts` / `fs-port.ts` / 契约类型,不 import `effects-ledger-reader.ts`(含类型,`includeTypes` 两档都不带进)。
 * 与 `makeEffectsLedgerReader(...).read()` 的等价由 `test/rsi/d3f/ledger-snapshot.test.ts` 钉住。
 */
import type { RsiEffectsLedger } from '../../contracts/rsi-store.js';
import { createBackend } from './backend.js';
import type { StoreFs } from './fs-port.js';

export function readLedgerSnapshot(
  fs: StoreFs,
  clock: () => Date = (): Date => new Date(),
): Promise<RsiEffectsLedger> {
  return createBackend(fs, clock).readLedger();
}
