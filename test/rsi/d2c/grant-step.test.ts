/**
 * D2 S1-c(W0-43 第 20、21 条):授予子步 `runGrantStep` 的状态机 / 属性测试。端口是假件(模型世界),遵守与生产端口同一契约:读失败 = 抛错或 `unreadable`,
 * 写失败 = `refused` 或抛错,pass 一次性(世界记账,复用即 `pass_reused` 抛错)。集成(真 `grantCanary` / 真复核 / 真 `applyEvent`)见 `ed2-ed7.test.ts`。
 * 不变量:每轮新 guard(无跨轮缓存 pass)、崩溃点恢复收敛且不重复写、先 grant 后 deploy、无匹配 canary.json 零 deploy、失锁原样传播、halt 立即中止。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import {
  runGrantStep,
  type GrantStepPorts,
  type GrantStepReport,
} from '../../../src/rsi/personal/growth/grant-step.js';
import { PersonalLockLost, RoundInternalError } from '../../../src/rsi/personal/stage/errors.js';
import { isRefusal, transition } from '../../../src/rsi/personal/transition.js';
import { E, ID, SHA, ctxFor, rec } from '../personal/transition-fixture.js';

class Crash extends Error {}
type Pass = { readonly n: number };
type Plan = { readonly agents_inject: readonly string[] };
type Fault =
  | 'mint_veto'
  | 'grant_before_write'
  | 'grant_after_write'
  | 'deploy_before_commit'
  | 'deploy_after_commit'
  | null;

interface Model {
  canary: { agents: readonly string[] } | null;
  deploy: { claude: 'none' | 'injected'; pi: 'none' | 'injected' };
  log: string[];
  mints: number;
  grants: number;
  deploys: number;
  discards: number;
  usedPass: Set<number>;
  passSeq: number;
  /** 本轮注入的故障(每轮开始前由测试设置) */
  fault: Fault;
  vetoed: boolean;
  plan: Plan | null;
  agents: readonly string[];
  lifecycle: PersonalLifecycleRecord['lifecycle'];
  canaryRead: 'ok' | 'unreadable';
  calls: string[];
  deployResult: 'ok' | 'denied' | 'halt';
}

const newModel = (o: Partial<Model> = {}): Model => ({
  canary: null,
  deploy: { claude: 'none', pi: 'none' },
  log: [],
  mints: 0,
  grants: 0,
  deploys: 0,
  discards: 0,
  usedPass: new Set(),
  passSeq: 0,
  fault: null,
  vetoed: false,
  plan: { agents_inject: ['claude', 'pi'] },
  agents: ['claude', 'pi'],
  lifecycle: 'canary',
  canaryRead: 'ok',
  calls: [],
  deployResult: 'ok',
  ...o,
});

const recOf = (m: Model): PersonalLifecycleRecord =>
  rec(m.lifecycle, { deploy: { ...m.deploy, codex: 'none' } });

function portsOf(m: Model): GrantStepPorts<Pass, Plan> {
  return {
    async readAll() {
      m.calls.push('readAll');
      return { kind: 'ok', value: [recOf(m)] };
    },
    async readCanary() {
      m.calls.push('readCanary');
      if (m.canaryRead === 'unreadable') return { kind: 'unreadable' };
      return m.canary === null ? { kind: 'none' } : { kind: 'match', agents: m.canary.agents };
    },
    async mintGrant() {
      m.calls.push('mint');
      m.mints++;
      if (m.vetoed || m.fault === 'mint_veto') return { ok: false, code: 'veto' };
      const pass = { n: ++m.passSeq };
      return {
        ok: true,
        pass,
        discard: () => {
          m.discards++;
          m.usedPass.add(pass.n);
        },
      };
    },
    async plan() {
      m.calls.push('plan');
      return m.plan === null ? null : { agents_inject: m.agents };
    },
    async grant(_plan, pass) {
      m.calls.push('grant');
      if (m.usedPass.has(pass.n)) throw new Error('pass_reused');
      m.usedPass.add(pass.n);
      m.grants++;
      if (m.fault === 'grant_before_write') throw new Crash('grant_before_write');
      m.canary = { agents: m.agents };
      m.log.push('grant');
      if (m.fault === 'grant_after_write') throw new Crash('grant_after_write');
      return { kind: 'written' };
    },
    async deploy(r, agent) {
      m.calls.push(`deploy:${agent}`);
      m.deploys++;
      // 断言:交给 deploy 的记录是现读的(上一个 agent 的提交已体现),且 canary.json 此刻已匹配
      if (r.deploy[agent] !== 'none') throw new Error('deploy_on_non_none');
      // 现读:记录里其它 agent 的注入状态必须与模型当前一致(用本轮开头的旧快照 = stale)
      for (const other of ['claude', 'pi'] as const) {
        if (r.deploy[other] !== m.deploy[other]) throw new Error('deploy_on_stale_record');
      }
      if (m.canary === null) throw new Error('deploy_without_canary');
      if (m.deployResult === 'halt') return { kind: 'halt', halt: 'repo_invalid' };
      if (m.deployResult === 'denied') return { kind: 'denied', code: 'admission' };
      if (m.fault === 'deploy_before_commit') throw new Crash('deploy_before_commit');
      m.deploy[agent] = 'injected';
      m.log.push(`deploy:${agent}`);
      if (m.fault === 'deploy_after_commit') throw new Crash('deploy_after_commit');
      return { kind: 'injected' };
    },
  };
}

const run = (m: Model): Promise<GrantStepReport> => runGrantStep(portsOf(m));
const FAULTS: readonly Fault[] = [
  'mint_veto',
  'grant_before_write',
  'grant_after_write',
  'deploy_before_commit',
  'deploy_after_commit',
];
const agentsArb = fc.constantFrom<readonly string[]>(['claude'], ['pi'], ['claude', 'pi']);
const CLEAN_LOG = (agents: readonly string[]): string[] => [
  'grant',
  ...(['claude', 'pi'] as const).filter((a) => agents.includes(a)).map((a) => `deploy:${a}`),
];

describe('授予子步:无故障主路径与幂等', () => {
  it('pending → mint → plan → grant → 逐 agent deploy;日志恰为 grant 先于各 deploy;收敛后再跑零 mint / grant / deploy', async () => {
    await fc.assert(
      fc.asyncProperty(agentsArb, async (agents) => {
        const m = newModel({ agents });
        const r = await run(m);
        expect(r.granted).toEqual([ID]);
        expect(m.log).toEqual(CLEAN_LOG(agents));
        expect(r.denied).toEqual([]);
        const before = { mints: m.mints, grants: m.grants, deploys: m.deploys };
        const r2 = await run(m);
        expect({ mints: m.mints, grants: m.grants, deploys: m.deploys }).toEqual(before);
        expect(r2.granted).toEqual([]);
        expect(r2.deployed).toEqual([]);
      }),
      { numRuns: 30 },
    );
  });

  it('只处理 lifecycle=canary 的记录;shadow / rolled_back 等零端口写调用', async () => {
    for (const lifecycle of ['shadow', 'proposed', 'rolled_back', 'rejected'] as const) {
      const m = newModel({ lifecycle });
      const r = await run(m);
      expect(m.calls).toEqual(['readAll']);
      expect(r).toMatchObject({ granted: [], deployed: [], denied: [], halted: null });
    }
  });
});

describe('每轮新 guard(canary_pending_grant 不补发)', () => {
  it('pending_grant_requires_fresh_guard_each_round:随机逐轮否决序列——被否决轮零写入;首个未否决轮授予并 deploy;pass 全部唯一且只用一次', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 7 }), async (vetoes) => {
        const m = newModel();
        let converged = false;
        for (const v of vetoes) {
          m.vetoed = v;
          const logLen = m.log.length;
          const mintsBefore = m.mints;
          const grantedBefore = m.grants > 0;
          const rep = await run(m);
          expect(rep.denied.map((d) => d.code)).not.toContain('grant_threw');
          if (v) {
            expect(m.log.length, '被否决轮不得写').toBe(logLen);
            // 授予之前的否决轮:canary.json 仍不存在;授予之后它合法存在(否决只拦新写,不回滚已授予)
            if (!grantedBefore) expect(m.canary).toBeNull();
          }
          if (converged) expect(m.mints, '收敛后不再铸 pass').toBe(mintsBefore);
          if (m.canary !== null && m.deploy.claude === 'injected' && m.deploy.pi === 'injected')
            converged = true;
        }
        const firstOk = vetoes.findIndex((v) => !v);
        expect(m.grants).toBe(firstOk === -1 ? 0 : 1);
        expect(m.passSeq).toBe(firstOk === -1 ? 0 : 1);
        // 每个铸出的 pass 至多被用一次:由模型 grant 内的 pass_reused 抛错保证(抛错会被记 grant_threw,下面断言无此码)
      }),
      { numRuns: 40 },
    );
  });

  it('pending_grant_not_reissued_after_pause:暂停期间多轮零 grant;恢复后首轮新 pass 授予(无存盘 pass 可复活)', async () => {
    const m = newModel({ vetoed: true });
    for (let i = 0; i < 3; i++) await run(m);
    expect(m.grants).toBe(0);
    expect(m.passSeq).toBe(0);
    m.vetoed = false;
    await run(m);
    expect(m.grants).toBe(1);
    expect(m.passSeq).toBe(1);
  });

  it('mint 拒绝 → 记 denied(op grant)、零 plan / grant / deploy 调用', async () => {
    const m = newModel({ vetoed: true });
    const r = await run(m);
    expect(r.denied).toEqual([{ op: 'grant', code: 'veto' }]);
    expect(m.calls).toEqual(['readAll', 'readCanary', 'mint']);
  });

  it('plan 为 null(生产来源未接线):已铸 pass 当场作废(discard)、不调 grant、记 grant_plan_unavailable;负例对照:plan 有值则 grant 被调', async () => {
    const m = newModel({ plan: null });
    const r = await run(m);
    expect(r.denied).toEqual([{ op: 'grant', code: 'grant_plan_unavailable' }]);
    expect(m.discards).toBe(1);
    expect(m.grants).toBe(0);
    expect(m.calls).not.toContain('grant');
    const ok = newModel();
    await run(ok);
    expect(ok.grants).toBe(1);
    expect(ok.discards).toBe(0);
  });

  it('grant 声称 written 但读回 canary.json 仍不匹配(并发删除 / 说谎的汇点):不 deploy,记 canary_not_matching_after_grant', async () => {
    const m = newModel();
    const p = portsOf(m);
    const r = await runGrantStep({
      ...p,
      readCanary: async () => ({ kind: 'none' }),
    });
    expect(r.granted).toEqual([ID]);
    expect(r.denied).toEqual([{ op: 'deploy_inject', code: 'canary_not_matching_after_grant' }]);
    expect(m.deploys).toBe(0);
  });

  it('canary.json 读不出:拒绝,不 mint、不 grant(不把读失败当作 pending 去覆盖)', async () => {
    const m = newModel({ canaryRead: 'unreadable' });
    const r = await run(m);
    expect(r.denied).toEqual([{ op: 'grant', code: 'canary_unreadable' }]);
    expect(m.calls).toEqual(['readAll', 'readCanary']);
  });
});

describe('pending_grant_expires_90d_rolls_back(设计 R21-4.1 / R21-7.4:canary 限期 90 个 UTC 日;既有机制,子步不新造)', () => {
  it('pending(记录 canary、deploy 全 none、无 canary.json):进入 canary 第 89 日限期事件被拒、第 90 日放行 → rolling_back(target expired);回滚后子步对该记录零动作(不续授)', async () => {
    const pending = rec('canary'); // canary_at 2026-11-01;deploy 全 none = 从未授予
    expect(pending.deploy).toEqual({ claude: 'none', pi: 'none', codex: 'none' });
    const d89 = transition(
      pending,
      E.limit('l', 0),
      ctxFor(pending, { now: '2027-01-29T10:00:00Z' }),
    );
    expect(isRefusal(d89) && d89.guard).toBe('limit_not_reached');
    const d90 = transition(
      pending,
      E.limit('l', 0),
      ctxFor(pending, { now: '2027-01-30T00:00:00Z' }),
    );
    expect(isRefusal(d90)).toBe(false);
    if (isRefusal(d90)) return;
    expect(d90.next.lifecycle).toBe('rolling_back');
    expect(d90.next.rollback?.target_terminal).toBe('expired');
    // 回滚后:子步只处理 lifecycle=canary,对 rolling_back 记录零 mint / 零 grant
    const m = newModel({ lifecycle: 'rolling_back' });
    const r = await run(m);
    expect(m.calls).toEqual(['readAll']);
    expect(m.mints).toBe(0);
    expect(r.granted).toEqual([]);
  });
});

describe('崩溃点恢复(grant_crash_* / crash_between_grant_and_deploy_inject_resumes_deploy_only)', () => {
  it('任一故障点 × agents:恢复轮收敛到与无故障相同的终态;grant 写与每个 deploy 提交各恰 1 次(恢复不重复写)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...FAULTS), agentsArb, async (fault, agents) => {
        const m = newModel({ agents, fault });
        await run(m); // 带故障的一轮(崩溃 = 本轮到此为止;模型里异常被子步记 denied)
        m.fault = null;
        for (let i = 0; i < 3; i++) await run(m);
        expect(m.canary).not.toBeNull();
        expect(m.log).toEqual(CLEAN_LOG(agents));
        expect(m.deploy.claude).toBe(agents.includes('claude') ? 'injected' : 'none');
        expect(m.deploy.pi).toBe(agents.includes('pi') ? 'injected' : 'none');
      }),
      { numRuns: 60 },
    );
  });

  it('grant_crash_before_rename_nothing_written:grant 在写之前崩溃 → canary 未写、零 deploy;下一轮重铸新 pass 授予', async () => {
    const m = newModel({ fault: 'grant_before_write' });
    const r = await run(m);
    expect(r.denied).toEqual([{ op: 'grant', code: 'grant_threw' }]);
    expect(m.canary).toBeNull();
    expect(m.deploys).toBe(0);
    m.fault = null;
    await run(m);
    expect(m.passSeq).toBe(2);
    expect(m.grants).toBe(2); // 第一次在写前崩溃(未写),第二次写入;canary 只落一次
    expect(m.log.filter((x) => x === 'grant')).toHaveLength(1);
  });

  it('grant_crash_after_rename_consumer_reads_fresh / crash_between_grant_and_deploy_inject_resumes_deploy_only:写成功后崩溃 → 本轮零 deploy;下一轮 grant 调用 0 次、只补 deploy', async () => {
    const m = newModel({ fault: 'grant_after_write' });
    await run(m);
    expect(m.canary).not.toBeNull(); // 消费侧现读即见 canary.json
    expect(m.deploys).toBe(0);
    const grantsBefore = m.grants;
    const mintsBefore = m.mints;
    m.fault = null;
    const r = await run(m);
    expect(m.grants).toBe(grantsBefore);
    expect(m.mints).toBe(mintsBefore);
    expect(r.deployed.map((d) => d.agent)).toEqual(['claude', 'pi']);
  });

  it('crash_after_pass_before_commit_no_commit:deploy 在提交前崩溃 → 记录未变;下一轮重新 deploy(新 claim),不复活旧授权', async () => {
    const m = newModel({ fault: 'deploy_before_commit' });
    const r = await run(m);
    expect(r.denied).toEqual([{ op: 'deploy_inject', code: 'deploy_threw' }]);
    expect(m.deploy).toEqual({ claude: 'none', pi: 'none' });
    m.fault = null;
    await run(m);
    expect(m.deploy).toEqual({ claude: 'injected', pi: 'injected' });
  });

  it('deploy 提交后崩溃:下一轮现读见 injected,不再对该 agent 调 deploy(幂等)', async () => {
    const m = newModel({ fault: 'deploy_after_commit' });
    await run(m);
    expect(m.deploy.claude).toBe('injected');
    m.fault = null;
    const dBefore = m.calls.filter((c) => c === 'deploy:claude').length;
    await run(m);
    expect(m.calls.filter((c) => c === 'deploy:claude').length).toBe(dBefore);
    expect(m.deploy.pi).toBe('injected');
  });
});

describe('顺序与拒绝传播', () => {
  it('grant_before_deploy_order(属性):随机故障序列下,日志里任何 deploy 之前必有 grant;canary 缺失时 deploy 端口零调用', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom<Fault>(...FAULTS, null), { minLength: 1, maxLength: 6 }),
        async (faults) => {
          const m = newModel();
          for (const f of faults) {
            m.fault = f;
            await run(m);
            const g = m.log.indexOf('grant');
            for (const [i, e] of m.log.entries())
              if (e.startsWith('deploy:')) expect(g !== -1 && g < i).toBe(true);
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it('deploy 被拒(denied):记 denied,不再试同候选其余 agent;不回滚 canary.json(减影响由消费侧现读 / 既有回滚负责)', async () => {
    const m = newModel({ deployResult: 'denied' });
    const r = await run(m);
    expect(r.denied).toEqual([{ op: 'deploy_inject', code: 'admission' }]);
    expect(m.calls.filter((c) => c.startsWith('deploy:'))).toEqual(['deploy:claude']);
    expect(m.canary).not.toBeNull();
  });

  it('deploy 返回 halt:立即中止整个子步并上报 halted,不再处理后续 agent', async () => {
    const m = newModel({ deployResult: 'halt' });
    const r = await run(m);
    expect(r.halted).toBe('repo_invalid');
    expect(m.calls.filter((c) => c.startsWith('deploy:'))).toEqual(['deploy:claude']);
  });

  it('deploy 已提交但落地失败(effectsFailed):照常记 deployed,同时上报 effectsFailed;无失败时为空', async () => {
    const clean = await run(newModel());
    expect(clean.effectsFailed).toEqual([]);
    const m = newModel();
    const p = portsOf(m);
    const r = await runGrantStep({
      ...p,
      deploy: async (rec_, agent) => {
        const out = await p.deploy(rec_, agent);
        return agent === 'claude' && out.kind === 'injected'
          ? { kind: 'injected', effectsFailed: 'audit_eio' }
          : out;
      },
    });
    expect(r.deployed.map((d) => d.agent)).toEqual(['claude', 'pi']);
    expect(r.effectsFailed).toEqual([`${ID}:claude:audit_eio`]);
  });

  it('records 读不出:拒绝且零后续端口调用', async () => {
    const m = newModel();
    const p = portsOf(m);
    const r = await runGrantStep({ ...p, readAll: async () => ({ kind: 'unreadable' }) });
    expect(r.denied).toEqual([{ op: 'grant', code: 'records_unreadable' }]);
    expect(m.calls).toEqual([]);
  });

  it('端口抛非失锁错误:不穿出子步,记 denied(readAll → records_unreadable;readCanary → canary_unreadable;mintGrant → grant_mint_threw),之后零写调用', async () => {
    const want = {
      readAll: 'records_unreadable',
      readCanary: 'canary_unreadable',
      mintGrant: 'grant_mint_threw',
    } as const;
    for (const at of ['readAll', 'readCanary', 'mintGrant'] as const) {
      const m = newModel();
      const wrapped = {
        ...portsOf(m),
        [at]: async () => {
          throw new Error('eio');
        },
      } as GrantStepPorts<Pass, Plan>;
      const r = await runGrantStep(wrapped);
      expect(r.denied, at).toEqual([{ op: 'grant', code: want[at] }]);
      expect(m.grants + m.deploys, at).toBe(0);
    }
  });

  it('授予后复读 canary.json 读不出 → canary_unreadable(不混入 canary_not_matching_after_grant),不 deploy', async () => {
    const m = newModel();
    const p = portsOf(m);
    let n = 0;
    const r = await runGrantStep({
      ...p,
      readCanary: async (c) => {
        n++;
        return n === 1 ? p.readCanary(c) : { kind: 'unreadable' };
      },
    });
    expect(r.granted).toEqual([ID]);
    expect(r.denied).toEqual([{ op: 'deploy_inject', code: 'canary_unreadable' }]);
    expect(m.deploys).toBe(0);
  });

  it.each([
    ['失锁', (): Error => new PersonalLockLost()],
    [
      '回合契约违约 RoundInternalError(同 claim.ts,不折成拒绝)',
      (): Error => new RoundInternalError('mint_while_write_in_flight'),
    ],
  ] as const)('%s 原样传播,之后零端口调用(逐端口注入)', async (_name, mk) => {
    for (const at of ['readAll', 'readCanary', 'mintGrant', 'plan', 'grant', 'deploy'] as const) {
      const m = newModel();
      const p = portsOf(m);
      const lost = mk();
      const wrapped = {
        ...p,
        [at]: async () => {
          m.calls.push(`LOST:${at}`);
          throw lost;
        },
      } as GrantStepPorts<Pass, Plan>;
      await expect(runGrantStep(wrapped), at).rejects.toBe(lost);
      expect(m.calls[m.calls.length - 1], at).toBe(`LOST:${at}`);
    }
  });

  it('SHA 夹具自检:记录 content_sha256 与 canary 对应用的候选一致(防夹具漂移)', () => {
    expect(recOf(newModel()).content_sha256).toBe(SHA);
  });
});
