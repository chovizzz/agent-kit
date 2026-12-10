/**
 * D3a(W0-33)测试夹具:purge journal 的 `personal` 记录构造器。**不调用被测的 transition writer**(期望由测试手写)。
 */
import type {
  PersonalPurgeRecord,
  PurgeFrozenSet,
  RsiPurgeJournal,
} from '../../../src/contracts/rsi.js';

export const OP = '0123456789abcdef';
export const SHA = 'a'.repeat(64);
export const SHA2 = 'b'.repeat(64);
export const OID_A = '1'.repeat(40);
export const OID_B = '2'.repeat(40);
export const OID_C = '3'.repeat(40);
export const OLD = '4'.repeat(40);
export const OLD2 = '5'.repeat(40);
export const TIP = '6'.repeat(40);
export const ID_A = 'ra_aaaaaaaaaaaa';
export const ID_B = 'ra_bbbbbbbbbbbb';
export const KEY = 'p_aaaaaaaaaaaaaaaa';

export const F1: PurgeFrozenSet = {
  ids: [ID_A],
  paths: [`lifecycle/${ID_A}.json`, `pitfalls/${ID_A}.md`, `rules/${ID_A}.md`],
  oids: [OID_A, OID_B],
  shas: [SHA],
};
/** F1 的真超集(新增一个成员) */
export const F2: PurgeFrozenSet = {
  ids: [ID_A, ID_B],
  paths: [...F1.paths, `lifecycle/${ID_B}.json`, `pitfalls/${ID_B}.md`, `rules/${ID_B}.md`].sort(),
  oids: [OID_A, OID_B, OID_C],
  shas: [SHA, SHA2],
};

type Active = Exclude<PersonalPurgeRecord, { state: 'absent' }>;
type Common = {
  plan_gen?: number;
  frozen?: PurgeFrozenSet;
  old_head?: string;
  /** W0-40第 8 条:已发生过 CAS(只有 frozen / reduced / planned_rewrite 可选带;rewritten / verified / cleaned 恒带) */
  rewritten_once?: true;
};
const common = (o: Common = {}) => ({
  op_id: OP,
  plan_gen: o.plan_gen ?? 1,
  taint_runs_sha256: SHA,
  frozen: o.frozen ?? F1,
  old_head: o.old_head ?? OLD,
  ...(o.rewritten_once === true ? { rewritten_once: true as const } : {}),
});

export const frozen = (o: Common = {}): Active => ({
  state: 'frozen',
  ...common(o),
  target_tip: null,
});
export const reduced = (o: Common = {}): Active => ({
  state: 'reduced',
  ...common(o),
  target_tip: null,
});
export const planned = (o: Common = {}): Active => ({
  state: 'planned_rewrite',
  ...common(o),
  target_tip: TIP,
});
export const rewritten = (o: Common = {}): Active => ({
  state: 'rewritten',
  ...common(o),
  rewritten_once: true as const,
  target_tip: TIP,
});
export const SNAP = { tip: TIP, refs_sha256: SHA, reflog_sha256: SHA, roots_sha256: SHA } as const;
export const verified = (o: Common = {}): Active => ({
  state: 'verified',
  ...common(o),
  rewritten_once: true as const,
  target_tip: TIP,
  verified: { ...SNAP },
});
export const cleaned = (o: Common = {}): Active => ({
  state: 'cleaned',
  ...common(o),
  rewritten_once: true as const,
  target_tip: TIP,
  verified: { ...SNAP },
});
export const absent = (): PersonalPurgeRecord => ({ state: 'absent', op_id: OP });

type PurgeJ = Extract<RsiPurgeJournal, { mode: 'purge' }>;
export function journal(
  personal: PersonalPurgeRecord | undefined,
  phase: PurgeJ['phase'] = 'tainted',
): PurgeJ {
  return {
    schema_version: 1,
    created_at: '2026-11-10T00:00:00.000Z',
    mode: 'purge',
    phase,
    keys: [KEY],
    taint_targets: { runs: [], promotes: [] },
    ...(personal !== undefined ? { personal } : {}),
  };
}
