/**
 * `rsi digest` 的冷却端口生产装配(CAP-LC;契约 W0-49):把 effects 账的只读冷却读口(`store/cooldown-source.ts`)与「信号 → 稳定聚类 id」接成 `CooldownPort`,
 * 交给 `runDigest` 的 `deps.cooldownFor`(见 `digest-wired.ts`)。**只读**:不取锁、不写盘、不建目录;工厂创建不读盘,所有 I/O 发生在 `activeClusterIds` 被调用时。
 * 经 `assemble-write.ts` 再导出(与 `assemble-gate-probe.ts` 同一条到达存储核的入边:写侧入口只经已登记的组合根到达 `store/`)。
 *
 * `clusterId` = `clusterIdOf(deriveClusterSignature(信号))`(写账 / 读账两侧同一对函数,所以冷却账的 `cluster_id` 与这里重算的 id 同源);签名无法确定 → `null`。
 */
import type { IoContext } from '../io/paths.js';
import type { LoadedSignal } from '../reflect/types.js';
import type { CooldownPort } from './digest-cooldown.js';
import { RsiLockError } from './lock-error.js';
import { rsiDirReadonly } from './lock-read.js';
import { clusterIdOf, deriveClusterSignature } from './personal/candidate-source.js';
import { makeLedgerCooldownSource } from './store/cooldown-source.js';
import { safeStoreFs } from './store/fs-port.js';

export function assembleDigestCooldown(io: IoContext, clock?: () => Date): CooldownPort {
  return {
    source: makeLedgerCooldownSource({
      fs: async () => {
        const r = await rsiDirReadonly(io);
        if (r.kind === 'ok') return safeStoreFs(io, r.dir);
        if (r.kind === 'missing') return null;
        throw new RsiLockError('state_dir_unsafe');
      },
      ...(clock !== undefined ? { clock } : {}),
    }),
    clusterId: (signals: readonly LoadedSignal[]): string | null => {
      const sig = deriveClusterSignature(signals);
      return sig === null ? null : clusterIdOf(sig);
    },
  };
}
