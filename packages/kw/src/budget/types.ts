import type { DenyLayer, DispatchVoucher, ModelPurpose, ModelResult } from '../ports/model.js';

/** 账本行(CONTRACT §7.4)。`seq` / `prev` / `ts` 由账本在追加时盖章,不由调用方给。 */
export type LedgerEntry =
  | { t: 'build_open'; build_id: string }
  | {
      t: 'reserve';
      build_id: string;
      call_id: string;
      attempt: number;
      purpose: ModelPurpose;
      tokens: number;
      input_upper: number;
      output_cap: number;
      day: string;
      deadline: string;
    }
  | {
      t: 'settle';
      build_id: string;
      call_id: string;
      attempt: number;
      charged: number;
      reason: SettleReason;
      actual?: { in: number; out: number };
    }
  | { t: 'deny'; build_id: string; layer: DenyLayer; purpose?: ModelPurpose }
  /** outcome:published / vetoed / stopped / failed;`sealed` 是 verdict 的封口行(§7.6,1b 新增取值)。 */
  | { t: 'build_close'; build_id: string; outcome: BuildOutcome }
  | { t: 'violation'; build_id: string; code: ViolationCode; count: number };

/** `not_sent`(§19.26-ng,只增):可证明未发出的尝试,`charged = 0`、无 `actual`。 */
export type SettleReason = 'exact' | 'unknown_full' | 'overrun' | 'timeout_full' | 'not_sent';
export type BuildOutcome = 'published' | 'vetoed' | 'stopped' | 'failed' | 'sealed';
export type ViolationCode =
  | 'overrun'
  | 'over_cap_component'
  | 'unsettled'
  | 'double_dispatch'
  | 'denied_phase'
  | 'over_cap_post_hoc'
  | 'ledger_error'
  | 'concurrency_exceeded';

export type LedgerRow = LedgerEntry & { seq: number; prev: string; ts: string };
export type ReserveRow = Extract<LedgerRow, { t: 'reserve' }>;
export type SettleRow = Extract<LedgerRow, { t: 'settle' }>;
export type ResRec = { reserve: ReserveRow; settle?: SettleRow };

export type LedgerState = {
  lastSeq: number;
  lastHash: string;
  rows: LedgerRow[];
  /** key = attemptKey(build_id, call_id, attempt) */
  res: Map<string, ResRec>;
  /** 出现过 build_close 行(含 sealed 封口行)的构建:封口后任何 reserve 一律 Denied(sealed)。 */
  closed: Set<string>;
  lastDay: string | null;
};

export interface LedgerTx {
  replay(): LedgerState;
  /** 追加一行(含 fsync);持有者复核(围栏)在内部做。 */
  append(entry: LedgerEntry): Promise<void>;
}
export interface LedgerPort {
  /** 锁超时抛 E_LEDGER_BUSY;持锁期间不调用模型、不做网络。 */
  withLock<T>(fn: (tx: LedgerTx) => Promise<T>): Promise<T>;
}

export type Reservation = {
  kind: 'reserved';
  build_id: string;
  call_id: string;
  attempt: number;
  purpose: ModelPurpose;
  tokens: number;
  input_upper: number;
  output_cap: number;
  day: string;
  deadline: string;
  voucher: DispatchVoucher;
};
export type Denied = { kind: 'denied'; layer: DenyLayer };
export type ReserveRequest = {
  build_id: string;
  call_id: string;
  attempt: number;
  purpose: ModelPurpose;
  input_upper: number;
  output_cap: number;
};
export type Violation = { code: ViolationCode; count: number };
export type BudgetVerdict = { ok: boolean; violations: Violation[] };
export type SettleOutcome = ModelResult | { kind: 'aborted' };

export type CallPlan = { purpose: ModelPurpose; input_upper: number; output_cap: number };
export type Estimate = {
  extract_tokens: number;
  verify_tokens: number;
  curate_tokens: number;
  total: number;
  over: { call: boolean; build: boolean; daily: boolean };
};
