/**
 * `GateContextReader` 的生产组合(D3d Seg C;W0-40 第 9 条):五法各由一个窄来源给值,本文件只做组合与 fail-closed 收敛,不含默认值。
 *  - `existing` / `budget`:见 `existing-collector.ts` / `budget-collector.ts`;
 *  - `pass2Clean(text)` = 当前脱敏器第二遍 `clean`(来源注入;非布尔 → 抛);
 *  - `replay(sig)` = 观测端口(`ShadowObserver`,与 shadow 计数同一份「有观测会话」口径)读近 30 个 UTC 日(今天及前 29 天,`VIEW_LAST_DAYS` 同口径)的会话与信号,
 *    再用 `countShadow` 的同一个命中判定:`hitSessions = hits`,`totalSessions = sessions`;
 *  - `failureTriggerHits(sig)`(W0-42):与 `replay` 同一个观测窗口(`observeWindow`)与同一份命中判定(`signatureHitSignals`),取**命中信号数**(同一 `sig_id` 只计一次;不是会话数);
 *    自由文本 trigger 不参与匹配(信任边界,W0-2);读失败原样抛(无默认值);非计数值由 G3 的整数守卫拒(`gates.ts`);
 * `RsiLockError` 原样传播(本文件不 catch)。
 */
import type { GateExisting } from '../gate-types.js';
import type { GateBudget, CandidateDraft, ClusterSignature } from '../gate-types.js';
import {
  countShadow,
  countSignatureHitEvents,
  type ShadowObservation,
  type ShadowObserver,
} from '../shadow-count.js';
import { VIEW_LAST_DAYS } from '../view-build.js';
import type { GateContextReader } from './facts-ports.js';

export interface GateContextSources {
  existing(): Promise<Omit<GateExisting, 'presets'>>;
  budget(draft: CandidateDraft): Promise<GateBudget>;
  observer: ShadowObserver;
  pass2(text: string): Promise<{ clean: boolean }>;
  now(): Date;
}

/** 近 30 个 UTC 日窗口的起点(今天及前 29 天的 00:00Z) */
export function replaySinceIso(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - (VIEW_LAST_DAYS - 1));
  return d.toISOString();
}

/**
 * replay 窗口 = [起日 00:00Z(含), now(含)]:观测端口的下界是严格大于,所以传「起点前 1 毫秒」让恰为 00:00Z 的会话入窗;
 * 上界 = 现在:ts 晚于 now(未来日期 / 时钟漂移的会话)一律剔除,不进命中数也不进分母(D3d 低 6;shadow 的计数口径不变,只在 replay 落实日历窗口)。
 */
export function replayWindow(now: Date): {
  sinceExclusiveIso: string;
  sinceExclusiveMs: number;
  untilMs: number;
} {
  const sinceExclusiveMs = Date.parse(replaySinceIso(now)) - 1;
  return {
    sinceExclusiveIso: new Date(sinceExclusiveMs).toISOString(),
    sinceExclusiveMs,
    untilMs: now.getTime(),
  };
}

async function observeWindow(s: GateContextSources): Promise<ShadowObservation> {
  const w = replayWindow(s.now());
  const raw = await s.observer.observe(w.sinceExclusiveIso);
  return {
    ...raw,
    sessions: raw.sessions.filter((x) => {
      const t = Date.parse(x.ts);
      return Number.isFinite(t) && t > w.sinceExclusiveMs && t <= w.untilMs;
    }),
  };
}

export function makeGateContextReader(s: GateContextSources): GateContextReader {
  return {
    async failureTriggerHits(sig: ClusterSignature) {
      return countSignatureHitEvents(sig, await observeWindow(s));
    },
    existing: () => s.existing(),
    budget: (draft) => s.budget(draft),
    async replay(sig: ClusterSignature) {
      const c = countShadow(sig, await observeWindow(s));
      return { hitSessions: c.hits, totalSessions: c.sessions };
    },
    async pass2Clean(text) {
      const r = await s.pass2(text);
      if (typeof r?.clean !== 'boolean') throw new Error('pass2: clean not boolean');
      return r.clean;
    },
  };
}
