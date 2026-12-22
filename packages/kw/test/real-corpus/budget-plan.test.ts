import { describe, expect, it } from 'vitest';
import { isFrozen } from '../../src/eval/freeze.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { KwError } from '../../src/ports/errors.js';
import { isBudgetApproval } from '../../src/realcorpus/budget.js';
import type { PlanRecomputer, RecomputedPlan } from '../../src/realcorpus/budget.js';
import { isRealCorpusPass } from '../../src/realcorpus/gate.js';
import { buildPlanOf, planDigest } from '../../src/realcorpus/run-plan.js';
import type { BuildPlan } from '../../src/realcorpus/run-plan.js';
import { settled } from '../helpers/settled.js';
import { BUILD_MAX, EVAL_MAX, scenario } from './env.js';
import type { Scenario } from './env.js';

/**
 * KW5 S5.2c-1b(CONTRACT §19.24b 第 6 条):闸在 G9 位置调用注入的 `PlanRecomputer`,把结果随请求交给额度端口;
 * `BudgetApproval.cap_tokens` 带出确认额度。不注入 = 现状(请求不带 `plan`)。全部合成值。
 */
const H = (c: string): string => c.repeat(64);
const PLAN: BuildPlan = buildPlanOf({
  corpus_lock_sha256: H('1'),
  adapter: 'gateway',
  protocol: null,
  wire_version: 'wire-v1',
  models: { extract: 'model-e', verify: 'model-v' },
  prompt_versions: { extract: 'pe-1', verify: 'pv-1' },
  templates_sha256: { extract: 'e'.repeat(64), verify: 'f'.repeat(64) },
  chunker_version: 'ch-1',
  output_caps: { extract: 512, verify: 128 },
  retry_max_attempts: 2,
  calls: { extract: 1, verify: 2 },
  tokens: { extract: 100, verify: 200 },
});
const GOT: RecomputedPlan = { digest: planDigest(PLAN), value: PLAN };

type Ctx = Parameters<PlanRecomputer>[0];
const recorder = (out: () => unknown = () => GOT): { planOf: PlanRecomputer; ctxs: Ctx[] } => {
  const ctxs: Ctx[] = [];
  return {
    ctxs,
    planOf: (ctx) => {
      ctxs.push(ctx);
      return Promise.resolve(out() as RecomputedPlan);
    },
  };
};
async function evalScenario(): Promise<Scenario> {
  const s = await scenario();
  s.sealEval();
  s.seal();
  return s;
}

describe('G9 位置的计划重算', () => {
  it('不注入 planOf = 现状:请求不带 plan 键;通过物带 cap_tokens(build = 配置 / 确认的构建额度)', async () => {
    const s = await scenario();
    const pass = await s.run('build');
    expect(isRealCorpusPass(pass)).toBe(true);
    expect(s.calls.budget).toHaveLength(1);
    expect('plan' in (s.calls.budget[0] as object)).toBe(false);
    expect(isBudgetApproval(pass.budget)).toBe(true);
    expect(pass.budget.cap_tokens).toBe(BUILD_MAX);
  });

  it('eval 的 cap_tokens = 确认的评测额度', async () => {
    const s = await evalScenario();
    const pass = await s.run('eval');
    expect(pass.budget.cap_tokens).toBe(EVAL_MAX);
  });

  it('注入 planOf:恰调用一次;入参是闸已验证的物(build 无冻结物,eval 带品牌冻结物);请求带深冻结的 plan 副本', async () => {
    const b = await scenario();
    const rb = recorder();
    await b.run('build', { planOf: rb.planOf });
    expect(rb.ctxs).toHaveLength(1);
    const cb = rb.ctxs[0] as Ctx;
    expect(cb.kind).toBe('build');
    expect(cb.frozen).toBeUndefined();
    expect(cb.corpus.lockSha256).toBe(b.lockSha);
    expect(Object.isFrozen(cb.cfg)).toBe(true);
    expect(b.calls.budget).toHaveLength(1);
    const reqPlan = (b.calls.budget[0] as { plan?: RecomputedPlan }).plan as RecomputedPlan;
    expect(reqPlan.digest).toBe(GOT.digest);
    expect(Object.isFrozen(reqPlan)).toBe(true);
    expect(Object.isFrozen(reqPlan.value)).toBe(true);
    expect(reqPlan.value).toEqual(PLAN);
    expect(reqPlan.value).not.toBe(PLAN); // 副本,不是调用方持有的对象

    const e = await evalScenario();
    const re = recorder();
    await e.run('eval', { planOf: re.planOf });
    expect(re.ctxs).toHaveLength(1);
    expect(re.ctxs).toHaveLength(1);
    const ce = re.ctxs[0] as Ctx;
    expect(ce.kind).toBe('eval');
    expect(isFrozen(ce.frozen)).toBe(true);
  });

  it('重算发生在本地核对之后、端口之前:确认与 grant / 配置预算不符时 planOf 不被调用', async () => {
    const s = await scenario();
    s.over.budget = { grant_sha256: H('8') }; // grant_binding 不符
    s.seal();
    const r = recorder();
    const got = await settled(s.run('build', { planOf: r.planOf }));
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.detail).toMatchObject({ part: 'grant_binding' });
    expect(r.ctxs).toHaveLength(0);
    expect(s.calls.budget).toHaveLength(0);
  });

  it('重算结果形状非法 -> plan_recompute,端口与凭据检查都不被调用', async () => {
    for (const bad of [
      null,
      undefined,
      'x',
      { digest: 'abc', value: PLAN },
      { digest: H('A'), value: PLAN },
      { digest: GOT.digest, value: null },
      { digest: GOT.digest, value: 'x' },
      { value: PLAN },
    ]) {
      const s = await scenario();
      const got = await settled(s.run('build', { planOf: recorder(() => bad).planOf }));
      expect(got.ok, JSON.stringify(bad)).toBe(false);
      if (!got.ok) expect(got.detail).toMatchObject({ part: 'plan_recompute' });
      expect(s.calls.budget).toHaveLength(0);
      expect(s.calls.credential).toBe(0);
    }
  });

  it('重算自己抛错 -> 原样上抛;端口与凭据检查都不被调用', async () => {
    const s = await scenario();
    const got = await settled(
      s.run('build', {
        planOf: () => Promise.reject(new KwError('E_CONFIG', { path: 'x', reason: 'y' })),
      }),
    );
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.code).toBe('E_CONFIG');
    expect(s.calls.budget).toHaveLength(0);
    expect(s.calls.credential).toBe(0);
  });

  it('端口拿到的是副本:重算返回后再改原对象,不影响请求;请求里的确认记录仍深冻结', async () => {
    const s = await scenario();
    const mine = { digest: GOT.digest, value: structuredClone(PLAN) as BuildPlan };
    await s.run('build', { planOf: () => Promise.resolve(mine) });
    (mine.value as { adapter: string }).adapter = 'changed';
    expect(s.calls.budget).toHaveLength(1);
    const req = s.calls.budget[0] as { plan: RecomputedPlan; confirmation: object };
    expect((req.plan.value as BuildPlan).adapter).toBe('gateway');
    expect(Object.isFrozen(req.confirmation)).toBe(true);
  });

  it('入口快照:配置在等待期间被改,planOf 看到的仍是入口快照', async () => {
    const s = await scenario();
    const r = recorder();
    const cfg = s.cfg as ValidatedConfig;
    const before = cfg.model.retry.max_attempts;
    const p = s.run('build', { planOf: r.planOf });
    (cfg.model.retry as { max_attempts: number }).max_attempts = before + 5;
    await p;
    (cfg.model.retry as { max_attempts: number }).max_attempts = before;
    expect(r.ctxs).toHaveLength(1);
    expect((r.ctxs[0] as Ctx).cfg.model.retry.max_attempts).toBe(before);
  });
});
