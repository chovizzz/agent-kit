/**
 * `makeGrowthStep` 的授予子步守卫(个人步 halted / breaker 时不进入)与授予子步上报的 `effectsFailed` 并入装配报告。
 * 真 `assembleWorkerStage`(ED1 夹具世界);只把 `runPersonalStep` / `runGrantStep` 两个调用点换成可控桩,并旁路记录装配步返回的报告。
 */
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import type { StepResult } from '../../../src/rsi/personal/candidate-step.js';
import type { GrowthStepReport } from '../../../src/rsi/personal/steps/steps-types.js';
import { T1, makeEd1World, runRound } from '../d3d/ed1-fixture.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const probe = vi.hoisted(() => ({
  step: { halted: null, breaker: null } as { halted: unknown; breaker: unknown },
  personalCalls: 0,
  grantCalls: 0,
  reports: [] as unknown[],
}));

vi.mock('../../../src/rsi/personal/candidate-step.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/rsi/personal/candidate-step.js')>()),
  runPersonalStep: async (): Promise<StepResult> => {
    probe.personalCalls++;
    return {
      unmappedRevocations: [],
      reconcileIncomplete: false,
      queueCleared: [],
      created: [],
      skipped: [],
      reconciled: [],
      gated: [],
      transitions: [],
      queueReset: false,
      breaker: probe.step.breaker as StepResult['breaker'],
      halted: probe.step.halted as StepResult['halted'],
      effectsFailed: ['personal:stub_failed'],
      growthDenied: [],
    };
  },
}));

vi.mock('../../../src/rsi/personal/growth/grant-step.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/rsi/personal/growth/grant-step.js')>()),
  runGrantStep: async () => {
    probe.grantCalls++;
    return {
      granted: [],
      deployed: [],
      denied: [],
      halted: null,
      effectsFailed: ['grant:stub_failed'],
    };
  },
}));

vi.mock('../../../src/rsi/assemble-growth.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/assemble-growth.js')>();
  return {
    ...real,
    makeGrowthStep: (d: Parameters<typeof real.makeGrowthStep>[0]) => {
      const step = real.makeGrowthStep(d);
      return async (input: Parameters<typeof step>[0]) => {
        const r = await step(input);
        probe.reports.push(r);
        return r;
      };
    },
  };
});

async function oneRound(halted: unknown, breaker: unknown): Promise<GrowthStepReport> {
  probe.step = { halted, breaker };
  probe.personalCalls = 0;
  probe.grantCalls = 0;
  probe.reports.length = 0;
  const e = await makeEd1World('d2c-guard-');
  await runRound(e, T1);
  expect(probe.personalCalls, '前置:本轮走到了个人步').toBe(1);
  expect(probe.reports).toHaveLength(1);
  return probe.reports[0] as GrowthStepReport;
}

describe('makeGrowthStep 授予子步守卫', () => {
  it('对照:个人步未中止、未熔断 → 进入授予子步一次,子步的 effectsFailed 并入报告', async () => {
    const r = await oneRound(null, null);
    expect(probe.grantCalls).toBe(1);
    expect(r.effectsFailed).toEqual(['personal:stub_failed', 'grant:stub_failed']);
  });

  it('个人步 halted → 不进入授予子步', async () => {
    const r = await oneRound('repo_invalid', null);
    expect(r.halted).toBe('repo_invalid');
    expect(probe.grantCalls).toBe(0);
  });

  it('个人步熔断(breaker)→ 不进入授予子步', async () => {
    await oneRound(null, 'gate_internal');
    expect(probe.grantCalls).toBe(0);
  });
});
