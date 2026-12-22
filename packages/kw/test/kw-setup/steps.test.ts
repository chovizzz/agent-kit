import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { runSetup, StepError } from '../../src/setup/steps.js';
import type { CheckState, SetupStep } from '../../src/setup/steps.js';

type World = {
  /** 已建出的资源。 */
  made: Set<string>;
  applies: string[];
  /** 第几次 apply(从 1 起)中断;0 = 不中断。 */
  breakAt: number;
  /** 中断发生在资源建出之后还是之前。 */
  after: boolean;
};

const world = (over: Partial<World> = {}): World => ({
  made: new Set(),
  applies: [],
  breakAt: 0,
  after: false,
  ...over,
});

function step(w: World, id: string, over: Partial<SetupStep> = {}): SetupStep {
  return {
    id,
    anchor: `doc#${id}`,
    manual: (r) => [`manual ${id} ${r}`],
    check: async () => ({ state: w.made.has(id) ? 'done' : 'missing' }),
    apply: async () => {
      w.applies.push(id);
      const hit = w.applies.length === w.breakAt;
      if (!hit || w.after) w.made.add(id);
      if (hit) throw new StepError('interrupted');
    },
    ...over,
  };
}

const stateStep = (w: World, id: string, state: CheckState, reason?: string): SetupStep =>
  step(w, id, { check: async () => ({ state, ...(reason !== undefined ? { reason } : {}) }) });

describe('setup 步骤框架(§20.11)', () => {
  it('从零全部 applied;第二次全部 skipped、零 apply', async () => {
    const w = world();
    const steps = ['a', 'b', 'c'].map((id) => step(w, id));
    const one = await runSetup(steps, { checkOnly: false });
    expect(one.failure).toBeNull();
    expect(one.steps.map((s) => s.outcome)).toEqual(['applied', 'applied', 'applied']);
    w.applies.length = 0;
    const two = await runSetup(steps, { checkOnly: false });
    expect(two.failure).toBeNull();
    expect(two.steps.map((s) => s.outcome)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(w.applies).toEqual([]);
  });

  it('任一步冲突:零 apply,报告冲突步与手动步骤', async () => {
    const w = world();
    const r = await runSetup([step(w, 'a'), stateStep(w, 'b', 'conflict', 'taken')], {
      checkOnly: false,
    });
    expect(w.applies).toEqual([]);
    expect(r.failure).toEqual({
      step: 'b',
      reason: 'taken',
      anchor: 'doc#b',
      manual: ['manual b taken'],
    });
  });

  it('checkOnly:零 apply;缺失报失败,unverified 不算失败', async () => {
    const w = world();
    const r = await runSetup([stateStep(w, 'a', 'unverified'), step(w, 'b')], { checkOnly: true });
    expect(w.applies).toEqual([]);
    expect(r.failure?.step).toBe('b');
    const ok = await runSetup([stateStep(w, 'a', 'unverified')], { checkOnly: true });
    expect(ok.failure).toBeNull();
    expect(ok.steps).toEqual([{ id: 'a', outcome: 'unverified' }]);
  });

  it('apply 之后 check 仍非 done -> 失败,后续步骤不动', async () => {
    const w = world();
    const r = await runSetup([step(w, 'a', { apply: async () => undefined }), step(w, 'b')], {
      checkOnly: false,
    });
    expect(r.failure).toMatchObject({ step: 'a', reason: 'recheck_not_done' });
    expect(w.applies).toEqual([]);
  });

  it('前一步 apply 之后,后续步骤动手前重新 check', async () => {
    const w = world();
    const r = await runSetup(
      [
        step(w, 'a', {
          apply: async () => {
            w.made.add('a');
            w.made.add('b');
          },
        }),
        step(w, 'b'),
      ],
      { checkOnly: false },
    );
    expect(r.steps.map((s) => s.outcome)).toEqual(['applied', 'skipped']);
    expect(w.applies).toEqual([]);
  });

  it('异常与 reason 只带固定形状:外部错误文本不进报告', async () => {
    const w = world();
    const leaked = 'synthetic-external-output /x';
    const boom = async (): Promise<never> => {
      throw new Error(leaked);
    };
    const a = await runSetup([step(w, 'a', { apply: boom })], { checkOnly: false });
    expect(a.failure?.reason).toBe('apply_failed');
    const b = await runSetup([step(w, 'b', { check: boom })], { checkOnly: false });
    expect(b.failure?.reason).toBe('check_failed');
    const c = await runSetup([stateStep(w, 'c', 'conflict', leaked)], { checkOnly: false });
    expect(c.failure?.reason).toBe('conflict');
    expect(JSON.stringify([a, b, c])).not.toContain('synthetic-external');
    expect(w.applies).toEqual([]);
  });

  it('属性:任意一次 apply 中断(资源建出前或后),重跑终态与不中断一致,且不重复建', async () => {
    const out = await fc.check(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 6 }),
        fc.boolean(),
        async (n, breakAt, after) => {
          const ids = Array.from({ length: n }, (_, i) => `s${i}`);
          const w = world({ breakAt, after });
          const steps = ids.map((id) => step(w, id));
          const first = await runSetup(steps, { checkOnly: false });
          expect(first.failure === null).toBe(breakAt > n);
          w.breakAt = 0;
          const second = await runSetup(steps, { checkOnly: false });
          expect(second.failure).toBeNull();
          expect([...w.made].sort()).toEqual(ids);
          // 只有「建出前中断」的那一步会被 apply 两次
          expect(w.applies.length).toBe(n + (breakAt <= n && !after ? 1 : 0));
        },
      ),
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});
