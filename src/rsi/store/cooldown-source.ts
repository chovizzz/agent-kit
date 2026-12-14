/**
 * digest 冷却过滤的生产读口(CAP-LC;契约 W0-49;R21-11.1「冷却期间该聚类不进 digest」):effects 账的**无锁只读快照**里「今天仍生效」的冷却聚类 id 集合。
 * 与 `ledger-snapshot.ts` 同一个入口(`backend.readLedger()`),口径逐字一致:读失败 = 抛 `StoreError`(从不返回空账冒充成功),账文件缺失 = 虚拟空账(合法)。
 *
 * - 到期口径只有一份:契约的 `cooldownActive(item, today)`(`utcDay(at) + days > today`;`at + days == today` 即放行),本文件不复制判据;
 * - fail-closed:账读不出(不安全 / 超限 / schema 不合规 / I/O / 任何抛错)与 `today` 格式非法都回 `unavailable`(固定短码,不带路径 / 异常文本),调用方(`digest-cooldown.ts`)据此一个簇也不提;
 * - 状态目录不存在(`fs()` 回 `null`)= 没有账可读 = 合法空集(与「账文件缺失 = 空账」同口径;相位 0 的生产现状);
 * - 返回值是结构类型,与 `digest-cooldown.ts` 的 `CooldownSource` 兼容但**不 import 它**(store/ 不反向依赖 digest;兼容性由装配处的类型赋值保证)。
 * 放在 `store/` 里是因为 `backend.ts` 只许本目录 import(`test/rsi/store/arch.test.ts`)。
 */
import { cooldownActive } from '../../contracts/rsi-store.js';
import { parseUtcDate } from '../auto/select-rollback.js';
import type { StoreFs } from './fs-port.js';
import { readLedgerSnapshot } from './ledger-snapshot.js';

export type LedgerCooldownRead =
  { kind: 'ok'; active: ReadonlySet<string> } | { kind: 'unavailable'; why: string };

export interface LedgerCooldownSource {
  activeClusterIds(todayUtc: string): Promise<LedgerCooldownRead>;
}

export interface LedgerCooldownSourceDeps {
  /** `.state/rsi` 的存储读口;状态目录不存在 = `null`(没有账);不安全 / 其它失败 = 抛错(→ unavailable) */
  fs: () => Promise<StoreFs | null>;
  /** 只用于 `backend` 构造;缺省 `() => new Date()` */
  clock?: () => Date;
}

export function makeLedgerCooldownSource(d: LedgerCooldownSourceDeps): LedgerCooldownSource {
  return {
    async activeClusterIds(todayUtc: string): Promise<LedgerCooldownRead> {
      if (parseUtcDate(todayUtc) === null) return { kind: 'unavailable', why: 'invalid_date' };
      try {
        const fs = await d.fs();
        if (fs === null) return { kind: 'ok', active: new Set<string>() };
        const ledger = await readLedgerSnapshot(fs, d.clock);
        const active = new Set<string>();
        for (const c of ledger.cooldowns) if (cooldownActive(c, todayUtc)) active.add(c.cluster_id);
        return { kind: 'ok', active };
      } catch {
        return { kind: 'unavailable', why: 'ledger_unreadable' };
      }
    },
  };
}
