/**
 * 真 R2 上「判无结论并限次重做」的判定(纯函数,无网络;离线用例 `test/object/real-redo.test.ts`)。
 *
 * 一次尝试结果不符(抛错或断言失败),且这次尝试期间真网络发送端记到至少一次非注入传输故障(网络错 / 超时 / 5xx)
 * -> 这次「无结论」,换全新现场重做,至多一次;重做仍无结论 -> INCONCLUSIVE(不算通过,也与失败区分)。没有故障的
 * 结果不符是失败,不重做;结果相符即通过,不看故障。框架时限已到(`signal` 中止)不重做。
 * 只有真平台接线给出故障计数;模拟器的注入在原语层,不给这个开关。
 */

export type Verdict = 'pass' | 'fail' | 'inconclusive';

export type Judged = {
  readonly verdict: Verdict;
  /** 实际尝试次数(1 或 2)。 */
  readonly attempts: number;
  /** 不符的各次尝试期间记到的非注入故障数之和。 */
  readonly faults: number;
  /** `verdict` 不是 `pass` 时最后一次尝试抛出的值。 */
  readonly error?: unknown;
};

export async function judgeAttempts(o: {
  /** 第 `n` 次尝试(1 起);须每次自建全新现场。 */
  attempt(n: number): Promise<void>;
  /** 累计的非注入传输故障数(只增)。 */
  faults(): number;
  signal?: AbortSignal;
}): Promise<Judged> {
  let faults = 0;
  for (let n = 1; ; n++) {
    const before = o.faults();
    try {
      await o.attempt(n);
      return { verdict: 'pass', attempts: n, faults };
    } catch (error) {
      const during = o.faults() - before;
      faults += during;
      const failed: Judged = { verdict: 'fail', attempts: n, faults, error };
      // MUTATION-ANCHOR: M-REDO-NEEDS-FAULT
      if (during <= 0) return failed;
      if (o.signal?.aborted === true) return failed;
      // MUTATION-ANCHOR: M-REDO-AT-MOST-ONCE
      if (n >= 2) return { verdict: 'inconclusive', attempts: n, faults, error };
    }
  }
}

/**
 * 按判定收尾一个用例:通过即返回(重做过的打一行 `CONF-REDO`);失败原样上抛最后一次的错误;无结论打
 * `CONF-INCONCLUSIVE` 并抛错(作业须非 0 退出)。`id` 只许固定的用例名。
 */
export function concludeCase(id: string, r: Judged, log: (line: string) => void): void {
  if (r.verdict === 'inconclusive') {
    log(`CONF-INCONCLUSIVE id=${id} faults=${r.faults}`);
    // MUTATION-ANCHOR: M-REDO-INCONCLUSIVE-FAILS
    throw new Error(`CONF-INCONCLUSIVE id=${id} faults=${r.faults}`);
  }
  if (r.attempts > 1)
    log(`CONF-REDO id=${id} first=inconclusive faults=${r.faults} result=${r.verdict}`);
  if (r.verdict === 'fail') throw r.error;
}

/** 适用 ID 里结论个数不是恰好一个的,以及适用集合之外却有结论的(都应为空)。 */
export function verdictOffenders(
  applicable: readonly string[],
  verdicts: ReadonlyMap<string, readonly Verdict[]>,
): string[] {
  // MUTATION-ANCHOR: M-REDO-ONE-VERDICT
  const out = applicable.filter((id) => verdicts.get(id)?.length !== 1);
  for (const id of verdicts.keys()) if (!applicable.includes(id)) out.push(id);
  return out;
}

/** 汇总行。没有结论的适用 ID(框架超时后用例体一直没返回)计入失败。 */
export function verdictLine(
  applicable: readonly string[],
  verdicts: ReadonlyMap<string, readonly Verdict[]>,
): string {
  const n: Record<Verdict, number> = { pass: 0, fail: 0, inconclusive: 0 };
  for (const id of applicable) n[verdicts.get(id)?.[0] ?? 'fail']++;
  return `CONF-VERDICT pass=${n.pass} fail=${n.fail} inconclusive=${n.inconclusive}`;
}

/**
 * 开跑前的旧命名空间清扫(钩子体):`redo` 时按同一口径至多重做一次,仍无结论打
 * `CONF-INCONCLUSIVE id=hook-stale`;清扫的错误原样上抛(钩子另行脱敏),钩子失败即作业非 0。
 * 不带 `redo`(primitives 入口)只跑一次。
 */
export async function sweepJudged(o: {
  redo: boolean;
  sweep(): Promise<void>;
  faults(): number;
  log(line: string): void;
  signal?: AbortSignal;
}): Promise<void> {
  // MUTATION-ANCHOR: M-REDO-HOOK-OPT-IN
  if (!o.redo) return o.sweep();
  const r = await judgeAttempts({
    attempt: () => o.sweep(),
    faults: () => o.faults(),
    ...(o.signal === undefined ? {} : { signal: o.signal }),
  });
  if (r.verdict === 'inconclusive') o.log(`CONF-INCONCLUSIVE id=hook-stale faults=${r.faults}`);
  else if (r.attempts > 1)
    o.log(`CONF-REDO id=hook-stale first=inconclusive faults=${r.faults} result=${r.verdict}`);
  if (r.verdict !== 'pass') throw r.error;
}
