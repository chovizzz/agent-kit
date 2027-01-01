/**
 * W10b M4b P1 步骤级:真 `runPersonalStep` + 真 `residents()`(闸事实读它,读不出就抛),存储与其余端口是内存假件。
 * 推迟只认「rolling_back 且有 agent 为 removal_pending」;已注入原子的文件缺失 / 哈希不符仍是 `gate_internal`。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { runPersonalStep } from '../../../src/rsi/personal/candidate-step.js';
import {
  makeGateGlobalInputs,
  type GateGlobalDeps,
} from '../../../src/rsi/personal/facts/gate-globals.js';
import { rec } from '../personal/transition-fixture.js';
import { draftOf, gateFactsNoBusy, staged, world3, type World3 } from '../personal/w3-fixture.js';
import { ATOM_TEXT, candidate } from './fixture.js';

const NONE = { claude: 'none', pi: 'none', codex: 'none' } as const;
const AGENTS = ['claude', 'pi', 'codex'] as const;
type Agent = (typeof AGENTS)[number];
const OTHER = 'ra_00000000000f';
const DEFERRED = 'queued:rollback_pending';

const injected = (over: Partial<PersonalLifecycleRecord> = {}): PersonalLifecycleRecord =>
  candidate({ deploy: { ...NONE, pi: 'injected' }, ...over });
const rollingBack = (over: Partial<PersonalLifecycleRecord> = {}): PersonalLifecycleRecord =>
  candidate({
    lifecycle: 'rolling_back',
    deploy: { ...NONE, pi: 'removal_pending' },
    rollback: {
      phase: 'static_removal_pending',
      reason: 'judge_reject',
      target_terminal: 'rolled_back',
    },
    ...over,
  });

const rolledBack = (r: PersonalLifecycleRecord): PersonalLifecycleRecord => ({
  ...r,
  lifecycle: 'rolled_back',
  deploy: NONE,
  rollback: null,
  terminal_reason: 'judge_rejected',
});

/** 一条新提案(本步建成 proposed)+ 给定的已有记录;`atoms` = HEAD 里各记录的原子全文,没给的 = 文件不在 */
function world(existing: PersonalLifecycleRecord[], atoms: Record<string, string> = {}) {
  const w = world3({ phase: 2 });
  w.stagedList = [staged()];
  for (const r of existing) w.store.put(r);
  let reads = 0;
  const sources: Pick<GateGlobalDeps, 'records' | 'atomText'> = {
    records: async () => [...w.store.records.values()],
    atomText: async (r) => atoms[r.id] ?? null,
  };
  const { residents } = makeGateGlobalInputs(sources as GateGlobalDeps);
  w.gateFacts.fn = async () => {
    reads += 1;
    await residents();
    return gateFactsNoBusy();
  };
  const id = draftOf().id;
  return {
    w,
    id,
    reads: () => reads,
    life: () => w.store.records.get(id)?.lifecycle,
    run: () => runPersonalStep(w.d),
  };
}

describe('回滚未清完部署 → 推迟过闸', () => {
  it.each(AGENTS)(
    'step_deferred:%s 为 removal_pending、原子已删 → 留在 proposed,不读闸事实、不熔断、无效果;回滚结束后过闸进 shadow',
    async (agent: Agent) => {
      const rb = rollingBack({ deploy: { ...NONE, [agent]: 'removal_pending' } });
      const s = world([rb]);
      const r = await s.run();
      expect(r).toMatchObject({ created: [s.id], breaker: null, halted: null, growthDenied: [] });
      expect(r.gated).toEqual([{ id: s.id, outcome: DEFERRED }]);
      expect(r.transitions).toEqual([]);
      expect(s.life()).toBe('proposed');
      expect(s.reads()).toBe(0);
      expect(s.w.effects).toEqual([]);

      s.w.store.put(rolledBack(rb));
      const next = await s.run();
      expect(next).toMatchObject({ breaker: null, gated: [{ id: s.id, outcome: 'green' }] });
      expect(s.life()).toBe('shadow');
    },
  );

  it('step_rolled_deploy_none:rolling_back 但部署已全部清完 → 不推迟,照常过闸', async () => {
    const s = world([rollingBack({ deploy: NONE })]);
    expect((await s.run()).gated).toEqual([{ id: s.id, outcome: 'green' }]);
    expect(s.life()).toBe('shadow');
  });
});

describe('不放宽:已注入原子的完整性问题', () => {
  it('step_injected_ok(对照):文件完好 → 过闸进 shadow', async () => {
    const r = injected();
    const s = world([r], { [r.id]: ATOM_TEXT });
    expect((await s.run()).gated).toEqual([{ id: s.id, outcome: 'green' }]);
    expect(s.life()).toBe('shadow');
  });

  it.each<[string, Record<string, string>]>([
    ['文件缺失', {}],
    ['哈希不符', { [injected().id]: `${ATOM_TEXT}多出一行\n` }],
  ])('step_injected_bad:injected 记录的原子%s → gate_internal', async (_n, atoms) => {
    const s = world([injected()], atoms);
    const r = await s.run();
    expect(r.breaker).toBe('gate_internal');
    expect(r.gated).toEqual([{ id: s.id, outcome: 'internal:g0' }]);
    expect(s.life()).toBe('proposed');
  });

  it('step_both:回滚未清完时另一条 injected 记录的原子也缺失 → 本轮推迟;回滚结束后仍是 gate_internal', async () => {
    const rb = rollingBack();
    const s = world([rb, injected({ id: OTHER })]);
    expect(await s.run()).toMatchObject({
      breaker: null,
      gated: [{ id: s.id, outcome: DEFERRED }],
    });
    s.w.store.put(rolledBack(rb));
    expect((await s.run()).breaker).toBe('gate_internal');
    expect(s.life()).toBe('proposed');
  });
});

describe('不变量', () => {
  const FACTS: Record<string, World3['gateFacts']['fn']> = {
    green: async () => gateFactsNoBusy(),
    red: async () => gateFactsNoBusy(draftOf(), { tombstoned: true }),
    internal: async () => gateFactsNoBusy(draftOf(), { replay: null }),
    unavailable: async () => null,
    throws: async () => {
      throw new Error('io');
    },
  };
  const hex = (n: number): string => `ra_${n.toString(16).padStart(12, '0')}`;
  // 权威记录的 schema 只许 rolling_back 的 deploy 取这两个值
  const state = fc.constantFrom('none', 'removal_pending');

  it('property:存在 removal_pending 的回滚记录时,任何 proposed 候选都不被推进、拒绝,也不触发熔断', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          proposed: fc.uniqueArray(fc.integer({ min: 1, max: 0xffff }), {
            minLength: 1,
            maxLength: 5,
          }),
          pending: fc.constantFrom(...AGENTS),
          deploy: fc.record({ claude: state, pi: state, codex: state }),
          alsoInjected: fc.boolean(),
          facts: fc.constantFrom(...Object.keys(FACTS)),
          judge: fc.constantFrom('clear', 'blocked', 'missing'),
        }),
        async (c) => {
          const w = world3({ phase: 2 });
          const ids = c.proposed.map(hex).sort();
          for (const id of ids) {
            const source_proposal = { run_id: 'run-20261105T000000Z-abc', proposal_id: id };
            w.store.put(rec('proposed', { id, cluster_id: `cluster-${id}`, source_proposal }));
          }
          w.store.put(rollingBack({ deploy: { ...c.deploy, [c.pending]: 'removal_pending' } }));
          if (c.alsoInjected) w.store.put(injected({ id: 'ra_ffffffffffff' }));
          const before = structuredClone(ids.map((id) => w.store.records.get(id)));
          let reads = 0;
          const facts = FACTS[c.facts] as World3['gateFacts']['fn'];
          w.gateFacts.fn = (r) => {
            reads += 1;
            return facts(r);
          };
          if (c.judge === 'missing') delete w.d.judge;
          if (c.judge === 'blocked') {
            const blocked = ids.map((id) => ({ id, code: 'judge_indeterminate' }));
            w.judge.report = { ...(w.judge.report as object), blocked };
          }

          const r = await runPersonalStep(w.d);
          expect(r).toMatchObject({ breaker: null, halted: null, transitions: [] });
          expect(r.gated).toEqual(ids.map((id) => ({ id, outcome: DEFERRED })));
          expect(ids.map((id) => w.store.records.get(id))).toEqual(before);
          expect(reads).toBe(0);
          expect(w.effects).toEqual([]);
          expect(w.store.commits).toEqual([]);
        },
      ),
      { numRuns: 150 },
    );
  });
});
