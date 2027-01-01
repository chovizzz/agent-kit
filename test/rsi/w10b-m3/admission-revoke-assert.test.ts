/**
 * `revokeAdmission` 写前断言「全部变更的 `to === 'failed'`」(W0-53 第 4.2 条)。正常判定在 `autoLoopEffective: false` 下产生不出别的方向,
 * 所以这条断言只有把判定换成违约的替身才测得到:模块替身返回 `probing` / `admitted`(含与 `failed` 混在一起)→ 抛内部错误、零写入。
 */
import { describe, expect, it, vi } from 'vitest';
import type { AdmissionPlanInput } from '../../../src/rsi/canary/admission-plan.js';
import { revokeAdmission, type AdmissionInputs } from '../../../src/rsi/canary/admission-write.js';
import { RsiFailClosedError } from '../../../src/rsi/types.js';
import { makeRig, piAdmitted, piFailed, piProbing } from './fixture.js';

const plan = vi.hoisted(() => ({ fn: null as null | ((i: unknown) => unknown) }));
vi.mock('../../../src/rsi/canary/admission-plan.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/canary/admission-plan.js')>();
  return {
    ...real,
    planAdmission: (i: AdmissionPlanInput) =>
      plan.fn === null ? real.planAdmission(i) : plan.fn(i),
  };
});

const change = (to: string) => ({ agent: 'pi', from: 'admitted', to, reason: 'x' });

describe('revoke_asserts_failed_direction', () => {
  it.each([
    ['probing', [change('probing')], piProbing({ generation: 2 })],
    ['admitted', [change('admitted')], piAdmitted({ generation: 2 })],
    ['failed 与 probing 混在一起', [change('failed'), change('probing')], piFailed()],
  ])('判定违约给出 %s → 抛内部错误,准入文件逐字节不变', async (_n, changes, next) => {
    const r = await makeRig({ entry: piAdmitted() });
    const before = await r.text();
    const seen: unknown[] = [];
    plan.fn = (i) => {
      seen.push((i as AdmissionPlanInput).autoLoopEffective);
      return { changed: true, changes, next: { schema_version: 1, agents: { pi: next } } };
    };
    try {
      const inputs = { autoLoopEffective: true } as AdmissionInputs;
      const err = await revokeAdmission(
        {
          io: r.w.io,
          rsiDir: r.w.rsi,
          locks: { rsi: r.both.rsi, personal: r.both.personal },
        },
        inputs,
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RsiFailClosedError);
      expect((err as RsiFailClosedError).reason).toBe('internal');
      expect(seen, '传给判定的自动循环恒为不有效').toEqual([false]);
      expect(await r.text()).toBe(before);
    } finally {
      plan.fn = null;
    }
  });
});
