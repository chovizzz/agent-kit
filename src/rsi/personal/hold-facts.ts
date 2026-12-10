/**
 * `HoldFacts` 的真实现(装配块 B2;`write/ports.ts`):`rsi auto resume` 解除前**重查仍成立的码**(R21-10.2 重查列)。
 *
 * **数据源**——快照 = 「条件仍成立」的码集合 + 每个仍成立码的可诊断原因 `why`;**查不到数据源的一律按仍成立处理(不可用 → 拒绝解除,fail-closed)**:
 *  - `personal_repo_invalid`:私有仓库的只读检视(`inspectPersonalRepo`:结构校验 + HEAD 判定,不写盘);`invalid` 或检视抛错 → 仍成立;`absent` / `ok` → 不成立;
 *  - `gate_internal`(D3f / W0-41):`gateProbe` = 闸全局读口(`GateGlobalInputs`)的同口径重读;`{ok:true}` → 不成立;`{ok:false,code}` / 抛错 / 畸形值 → 仍成立,`why` = 封闭探针码;失锁类错误原样上抛;
 *  - `budget_high_legacy`:未查到数据源(全仓没有读取「自动配额占用百分比」的实现)→ 恒视为仍成立;
 *  - `apply_failed`:V2 的码,本期不发,也没有数据源 → 恒视为仍成立。
 * `gate_internal` 的 resume 重查列自 W0-41 起 = {`gate_internal`, `personal_repo_invalid`}(`breaker.ts` 的 `RSI_RESUME_RECHECK`);`rollback_storm` 仍重查原四项,所以仍被
 * `apply_failed` / `budget_high_legacy` 的恒真挡住(不放宽)。
 */
import type { RsiAutoPauseReason } from '../../contracts/rsi.js';
import type { HoldFacts } from '../auto/write/ports.js';
import { GATE_PROBE_CODES, isLockish, type ProbeResult } from './gate-probe.js';

export interface HoldFactsDeps {
  /** 私有仓库当前是否 `invalid`(只读检视);抛错由本函数按「仍成立」处理 */
  repoInvalid(): Promise<boolean>;
  /** `gate_internal` 的重查探针(闸全局读口的同口径重读);不是 `{ok:true}` 一律按仍成立 */
  gateProbe(): Promise<ProbeResult>;
}

/** 没有数据源、按「仍成立」处理的码(拒绝解除) */
export const HOLDS_WITHOUT_SOURCE: readonly RsiAutoPauseReason[] = Object.freeze([
  'apply_failed',
  'budget_high_legacy',
]);

export function makeHoldFacts(d: HoldFactsDeps): HoldFacts {
  return {
    async snapshot() {
      const holds = new Set<RsiAutoPauseReason>(HOLDS_WITHOUT_SOURCE);
      const why = new Map<RsiAutoPauseReason, string>();
      let invalid = true; // 读不出 = 仍成立
      try {
        invalid = await d.repoInvalid();
      } catch (e) {
        if (isLockish(e)) throw e;
        invalid = true;
      }
      if (invalid) holds.add('personal_repo_invalid');
      // 探针:只有明确的 `{ok:true}` 才算致因已消失;其余(含畸形返回 / 抛错)= 仍成立
      let probe: string = 'probe_error';
      try {
        const r = await d.gateProbe();
        if (r !== null && typeof r === 'object' && r.ok === true) probe = '';
        else if (r !== null && typeof r === 'object' && r.ok === false) {
          probe = (GATE_PROBE_CODES as readonly string[]).includes(r.code) ? r.code : 'probe_error';
        }
      } catch (e) {
        if (isLockish(e)) throw e;
      }
      if (probe !== '') {
        holds.add('gate_internal');
        why.set('gate_internal', probe);
      }
      return { holds, why };
    },
  };
}
