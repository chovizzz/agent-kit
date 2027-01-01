/**
 * W0-53 第 4.1 条:`OP_PHASE.admission` = V1b。相位 1 加全能力时,admission 的 G1 必须拒;
 * 与 `RSI_CAPABILITY_PHASE.admission_probe` 同一个相位。真 `makeGrowthReaders` + 真 `evaluateGrowth`,只有事实源是假件。
 */
import { describe, expect, it } from 'vitest';
import { RSI_CAPABILITY_PHASE } from '../../../src/contracts/rsi.js';
import { makeGrowthReaders } from '../../../src/rsi/personal/growth/readers.js';
import { evaluateGrowth, isGrowthPass } from '../../../src/rsi/personal/stage/growth.js';
import { STAGE_ALL, openBoth } from '../stage/c1-fixture.js';
import { greenSources } from './fixture.js';

describe('admission 的最低相位是 V1b', () => {
  it('admission_phase1_all_caps_denied:相位 1 且全能力 → G1 拒 phase,不铸 pass', async () => {
    const w = await openBoth();
    const rd = makeGrowthReaders(greenSources({ phase: 1 }));
    expect(await rd.capability(w.round, { op: 'admission' })).toEqual({ ready: false });
    const v = await evaluateGrowth(w.round, { op: 'admission' }, rd, STAGE_ALL);
    expect(v).toEqual({ ok: false, code: 'phase' });
  });

  it('对照:相位 2 且全能力放行;bootstrap / candidate_create 在相位 1 仍放行', async () => {
    const w = await openBoth();
    const rd2 = makeGrowthReaders(greenSources());
    expect(isGrowthPass(await evaluateGrowth(w.round, { op: 'admission' }, rd2, STAGE_ALL))).toBe(
      true,
    );
    const rd1 = makeGrowthReaders(greenSources({ phase: 1 }));
    for (const op of ['bootstrap', 'candidate_create'] as const) {
      expect(await rd1.capability(w.round, { op }), op).toEqual({ ready: true });
    }
  });

  it('与能力表 admission_probe 的相位一致', () => {
    expect(RSI_CAPABILITY_PHASE.admission_probe).toBe('V1b');
  });
});
