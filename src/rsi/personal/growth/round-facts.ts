/**
 * D3d(W0-40第 5 条):**每次 `run` 现建**的回合事实记录——S2P 的重扫 / 污染扫描证据由**装配记录**,读口(`readers.ts` 的 `taint`)只读、不断言。
 *  - 记录带 `roundId`;读侧只在 `roundId === round.id` 时采信,缺 / 不等 = 未做(不跨轮残留:实例随 `run` 创建,也由 id 兜底);
 *  - `recordScan` 同一轮只记**最严**的结论(`unavailable` > `pending` > `ok`:重复记录只会更严,不会被后来的 `ok` 冲淡)。
 * 纯内存,无 I/O,不 import stage 模块。
 */
export type ScanVerdict = 'ok' | 'pending' | 'unavailable';
const SEVERITY: Readonly<Record<ScanVerdict, number>> = Object.freeze({
  ok: 0,
  pending: 1,
  unavailable: 2,
});

export interface RoundFacts {
  /** S2P 的 `rescan.rescan()` 返回 `done` 之后调用 */
  recordRescanDone(roundId: string): void;
  /** S2P 的 `scanner.scan` 结论:`unavailable`、或有被判污染者(`pending`)、或 `ok` */
  recordScan(roundId: string, v: ScanVerdict): void;
  /** S1 恢复步未完成 / 失败 / 抛错之后调用(G5 屏障读它:本轮恢复未完成 = 不增影响) */
  recordRecoveryIncomplete(roundId: string): void;
  /** 本轮重扫证据(`roundId` 为 `null` = 没做) */
  rescan(): { readonly roundId: string | null };
  scan(): { readonly roundId: string | null; readonly verdict: ScanVerdict | null };
  /** 本轮恢复是否有未完成项(`roundId` 为 `null` = 没有记录) */
  recoveryIncomplete(): { readonly roundId: string | null };
}

const need = (roundId: unknown): string => {
  if (typeof roundId !== 'string' || roundId === '') throw new Error('round_facts_bad_round');
  return roundId;
};

export function newRoundFacts(): RoundFacts {
  let rescanRound: string | null = null;
  let scanRound: string | null = null;
  let verdict: ScanVerdict | null = null;
  let recoveryRound: string | null = null;
  return {
    recordRecoveryIncomplete(roundId: string): void {
      recoveryRound = need(roundId);
    },
    recoveryIncomplete: () => ({ roundId: recoveryRound }),
    recordRescanDone(roundId: string): void {
      rescanRound = need(roundId);
    },
    recordScan(roundId: string, v: ScanVerdict): void {
      const id = need(roundId);
      if (!Object.hasOwn(SEVERITY, v)) throw new Error('round_facts_bad_verdict');
      if (scanRound !== id || verdict === null) {
        scanRound = id;
        verdict = v;
        return;
      }
      if (SEVERITY[v] > SEVERITY[verdict]) verdict = v;
    },
    rescan: () => ({ roundId: rescanRound }),
    scan: () => ({ roundId: scanRound, verdict }),
  };
}
