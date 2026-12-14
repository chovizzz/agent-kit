/**
 * `growth_storage_guard`:存储余量的读口与判定(契约 §21.24 W0-26 第 4 条「软线 = 90%,只挡增影响」;W0-48 占位号)。
 *
 * 维度(契约正文):账的三类计数(`blacklist` / `tombstones` / `cooldowns`)、账文件规范化 UTF-8 字节、审计行数;
 * `applied` 只作冲突检测、满则丢键不拒写,**不是容量压力,不计入**。
 * 判定:任一维度用量**达到**软线(硬线 × {@link RSI_STORE_SOFT_RATIO})即拒绝增影响,码 = 既有的 `store_full`(`GrowthDeny` / `BarrierDeny` 已含,C1a 冻结面不动)。
 * 达到即拒(`>=`)而不是严格超过:契约只说「软线」、没写比较方向,取 fail-closed 方向;字节维度的软线是实数(7549747.2),所以 7549748 起拒。
 * 纯判定不读 op、不读相位——「只挡增影响」由消费点保证:守卫只经 G5 barrier(`assemble-growth.ts`)进入 `evaluateGrowth`,
 * 减影响 / 保护写 / 压缩 / 终态效果都不读余量(`test/rsi/store/capgs-headroom.test.ts` 的静态闸钉住:`src/**` 里只有 `assemble-growth.ts` 引用本文件)。
 *
 * 读口放在 `store/`:`backend.ts` 只许本目录 import。读失败一律抛错,**不返回空用量冒充余量充足**;调用方把非失锁类错误映射为 `store_unreadable`。
 */
import {
  RSI_AUDIT_LIMIT_LINES,
  RSI_EFFECTS_LIMITS,
  RSI_STORE_SOFT_RATIO,
  type RsiEffectsLedger,
} from '../../contracts/rsi-store.js';
import { loadAuditState } from './audit-appender.js';
import { createBackend, encodeLedger } from './backend.js';
import type { StoreFs } from './fs-port.js';

export const STORAGE_DIMS = Object.freeze([
  'blacklist',
  'tombstones',
  'cooldowns',
  'effects_bytes',
  'audit_rows',
] as const);
export type StorageDim = (typeof STORAGE_DIMS)[number];
export type StorageUse = Readonly<Record<StorageDim, number>>;

const HARD_LINE: Readonly<Record<StorageDim, number>> = Object.freeze({
  blacklist: RSI_EFFECTS_LIMITS.blacklist,
  tombstones: RSI_EFFECTS_LIMITS.tombstones,
  cooldowns: RSI_EFFECTS_LIMITS.cooldowns,
  effects_bytes: RSI_EFFECTS_LIMITS.bytes,
  audit_rows: RSI_AUDIT_LIMIT_LINES,
});

/** 软线(实数;用量达到它即拒绝增影响) */
export const storageSoftLine = (dim: StorageDim): number => HARD_LINE[dim] * RSI_STORE_SOFT_RATIO;

export type StorageVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'store_full'; readonly dims: readonly StorageDim[] };

const invalid = (why: string): RangeError => new RangeError(`storage_use_invalid:${why}`);

/** 跨信任边界校验:恰好五个维度、每个都是非负安全整数;每个字段只读一次(校验与使用同一个值) */
function checked(use: unknown): StorageUse {
  if (typeof use !== 'object' || use === null || Array.isArray(use)) throw invalid('shape');
  const o = use as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== STORAGE_DIMS.length) throw invalid('keys');
  const out: Partial<Record<StorageDim, number>> = {};
  for (const d of STORAGE_DIMS) {
    // 只认自身属性(原型链上的同名属性不算);每个字段只读一次
    if (!Object.hasOwn(o, d)) throw invalid(d);
    const v = o[d];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw invalid(d);
    out[d] = v;
  }
  return out as StorageUse;
}

/** 判定:任一维度用量 >= 软线 → `store_full`(dims 按维度全集顺序列出全部超线维度);非法用量抛 `RangeError('storage_use_invalid:…')` */
export function storageGuardVerdict(use: unknown): StorageVerdict {
  const u = checked(use);
  const dims = STORAGE_DIMS.filter((d) => u[d] >= storageSoftLine(d));
  return dims.length === 0 ? { ok: true } : { ok: false, code: 'store_full', dims };
}

/** 用量 = 账三类计数 + 账规范化 UTF-8 字节(与 `commitLedger` 的硬线同口径) + 审计行数;`applied` 不计 */
export function measureStorage(ledger: RsiEffectsLedger, auditRows: number): StorageUse {
  return {
    blacklist: ledger.blacklist.length,
    tombstones: ledger.tombstones.length,
    cooldowns: ledger.cooldowns.length,
    effects_bytes: Buffer.byteLength(encodeLedger(ledger), 'utf8'),
    audit_rows: auditRows,
  };
}

export interface StorageHeadroomReader {
  read(): Promise<StorageUse>;
}
export interface StorageHeadroomDeps {
  fs: StoreFs;
  /** 只用于 `backend` 构造(只读不取时);缺省 `() => new Date()` */
  clock?: () => Date;
}

/** 无锁只读(写者都是「读 → 临时文件 → rename」/ 追加,读到的是完整的旧版本或新版本;真正的写前仍由持锁的存储核复核) */
export function makeStorageHeadroomReader(d: StorageHeadroomDeps): StorageHeadroomReader {
  const backend = createBackend(d.fs, d.clock ?? ((): Date => new Date()));
  return {
    read: async (): Promise<StorageUse> => {
      const ledger = await backend.readLedger();
      const audit = await loadAuditState(backend);
      return measureStorage(ledger, audit.cls.rows.length);
    },
  };
}
