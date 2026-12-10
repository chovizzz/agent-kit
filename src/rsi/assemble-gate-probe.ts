/**
 * `rsi auto resume` 对 `gate_internal` 的重查探针的**命令路径装配**(W0-41;D3f):把写侧组合根能给的读口接成 `GateGlobalInputs`(与 S3 装配 `assemble-growth.ts`
 * 同一个工厂 `makeGateGlobalInputs`),再交给只读探针 `probeGateGlobals`。**只被 `assemble-write.ts` import**。
 *
 * - `cfg` 缺省(命令路径没拿到 `[rsi]` 开启配置)= 探针未接线 → `{ok:false, code:'unwired'}`(fail-closed,`gate_internal` 照旧不可解除);
 * - 脱敏器构造失败等抛错由调用方(`makeHoldFacts`)按「仍成立」处理;失锁类错误原样上抛;
 * - 工厂创建不读盘:所有读都在探针被调用时发生。
 */
import type { IoContext } from '../io/paths.js';
import { loadPayload, resolvePayloadRoot } from '../sync/payload-load.js';
import { resolveAutoConfig } from './auto-config.js';
import type { RsiConfigOn } from './config.js';
import { rsiRedactor } from './redactor.js';
import { readIndex } from './services/attribution.js';
import type { PersonalLifecycleRecord } from '../contracts/rsi-personal.js';
import { makeGateGlobalInputs } from './personal/facts/gate-globals.js';
import { probeGateGlobals, type ProbeResult } from './personal/gate-probe.js';
import { makePresetSource } from './personal/read/step-sources.js';
import { makeEffectsLedgerReader } from './store/effects-ledger-reader.js';
import { safeStoreFs } from './store/fs-port.js';
import { RsiFailClosedError } from './types.js';

export interface GateProbeForResumeDeps {
  readonly io: IoContext;
  readonly now: () => Date;
  readonly cfg?: RsiConfigOn;
  /** `.state/rsi` 目录;不存在 = `null` */
  readonly rsiDir: () => Promise<string | null>;
  /** 权威记录(持锁期内;从未建仓给 `[]`,读不出抛) */
  readonly records: () => Promise<readonly PersonalLifecycleRecord[]>;
}

export async function probeGateForResume(d: GateProbeForResumeDeps): Promise<ProbeResult> {
  const cfg = d.cfg;
  if (cfg === undefined) return { ok: false, code: 'unwired' };
  const redactor = await rsiRedactor(cfg);
  const gg = makeGateGlobalInputs({
    repoRoot: d.io.repoRoot,
    redactor,
    autoProfile: () => {
      const a = resolveAutoConfig(cfg);
      return a.status === 'ok' ? a.profile : null;
    },
    readIndex: () => readIndex(d.io),
    presetIds: async () =>
      (
        await makePresetSource({
          payload: async () => loadPayload(await resolvePayloadRoot(d.io.hostEnv, d.io.tmpDir)),
        }).presets()
      ).map((p) => p.id),
    records: d.records,
    ledger: async () => {
      const dir = await d.rsiDir();
      if (dir === null) throw new RsiFailClosedError('internal');
      return makeEffectsLedgerReader({ fs: safeStoreFs(d.io, dir), clock: d.now }).read();
    },
  });
  return probeGateGlobals(gg);
}
