/**
 * `EffectsLedgerReader`(`personal/facts/facts-ports.ts`)的生产适配器工厂(D3c;W0-35第 1 条):effects 账的**无锁**只读快照。
 * 账的写者都是「读 → 临时文件 → rename」(`backend.ts`),所以无锁读到的要么是旧版本、要么是新版本的完整文件,不会读到撕裂内容;
 * 与 `FactsProvider` 的用途一致(事实只在 G 闸 / 推进前读一次,真正的写前仍由持锁的存储核复核)。
 * 读失败(不安全 / 超限 / schema 或不变量不合规 / I/O)= 抛错(`StoreError`),**从不返回空账冒充成功**;`RsiLockError` 原样传播(本读不取锁,不会自己产生)。
 * 文件缺失 = 虚拟空账(合法,`gen: 0`,与 `backend.readLedger` 同口径)。
 * 放在 `store/` 里是因为 `backend.ts` 只许本目录 import(`test/rsi/store/arch.test.ts`);**生产未接线**(装配归 D3d),不在任何入口闭包里。
 */
import type { RsiEffectsLedger } from '../../contracts/rsi-store.js';
import { loadAuditState } from './audit-appender.js';
import { createBackend } from './backend.js';
import type { StoreFs } from './fs-port.js';

/**
 * 与 `personal/facts/facts-ports.ts` 的 `EffectsLedgerReader` 结构同形(本文件不 import `facts/`:D1a 惰性闸禁止 fp/ facts/ 之外的源文件 import 它们;
 * 与端口的兼容性由 `test/rsi/d3c/ledger-reader.test.ts` 的类型赋值保证)。
 */
export interface LedgerSnapshotReader {
  read(): Promise<RsiEffectsLedger>;
}

export interface EffectsLedgerReaderDeps {
  fs: StoreFs;
  /** 只用于 `backend` 构造(读账不取时);缺省 `() => new Date()` */
  clock?: () => Date;
}

export function makeEffectsLedgerReader(d: EffectsLedgerReaderDeps): LedgerSnapshotReader {
  const backend = createBackend(d.fs, d.clock ?? ((): Date => new Date()));
  return {
    read: (): Promise<RsiEffectsLedger> => backend.readLedger(),
  };
}

/**
 * 审计文件的**无锁只读可读性探针**(D3d;G5 的 store 可读性不止账:创建提交后才发现审计不可读已来不及撤回权威记录):
 * 与写路径同一个读入口(`loadAuditState` = `readAudit` + 严格逐行分类 + 压缩水位线解码),只读;坏行 / 重复键 / 压缩不受支持 / 不安全 / I/O 失败 = 抛错
 * (`StoreError`),**从不把不可读当成空**;文件缺失 = 合法;撕裂尾不抛(下一次带锁追加修复)。返回审计行数(只供测试核对「真的读了」)。
 */
export interface AuditReadabilityProbe {
  probe(): Promise<number>;
}

export function makeAuditReadabilityProbe(d: EffectsLedgerReaderDeps): AuditReadabilityProbe {
  const backend = createBackend(d.fs, d.clock ?? ((): Date => new Date()));
  return {
    probe: async (): Promise<number> => (await loadAuditState(backend)).cls.rows.length,
  };
}
