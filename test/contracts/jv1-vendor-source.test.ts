/**
 * JV-1(docs/contracts.md W0-37,2026-12-05):厂商只由 kit 实际调用的模型 id 经 `deriveVendor` 推出;会话自报的字符串只作参考,不是放行依据。
 * 本文件钉住「新产生的证据里没有任何一侧靠自报 / 键入放行」:自报与实际模型不符以实际模型为准、同族不放行、unknown 不放行、会话提案无来源即 none。
 * 每个负向用例带正向对照(同一夹具改成相符 / 异族即通过),防止静默变空。
 */
import { describe, expect, it } from 'vitest';
import { ProposalSchema, type Proposal } from '../../src/contracts/proposal.js';
import {
  judgeEvidence,
  judgeHopReflectorVendor,
  reflectorEvidence,
  vendorEvidence,
} from '../../src/contracts/vendor.js';
import { evaluateJudgeSignal } from '../../src/rsi/personal/judge-signal.js';
import {
  LINK,
  RULE_SHA,
  env,
  fakeSource,
  okRead,
  personalProposal,
} from '../rsi/personal/judge-fixture.js';
import {
  baseProposal,
  sessionDeclared,
  withReflectorConfirmed,
  withSpawnedJudge,
} from './n4-fixtures.js';

const withReflector = (p: Proposal, over: Record<string, unknown>): Proposal =>
  ProposalSchema.parse({ ...p, reflector: { ...p.reflector, ...over } });

const codes = (p: Proposal): string[] => vendorEvidence(p).issues.map((i) => `${i.side}:${i.code}`);

describe('JV-1 会话自报厂商与实际模型不符 → 以实际模型为准', () => {
  it('反思器自报 vendor=anthropic 但调用的模型是 gpt:不得当作可证明(REFLECTOR_VENDOR_MISMATCH),与 openai 裁判配对也不放行', () => {
    const liar = withSpawnedJudge(
      withReflector(baseProposal(), {
        vendor: 'anthropic',
        model: 'gpt-example',
        backend: 'pi',
      }),
      { vendor: 'openai', model: 'gpt-example' },
    );
    const ev = vendorEvidence(liar);
    expect(ev.ok).toBe(false);
    expect(codes(liar)).toContain('reflector:REFLECTOR_VENDOR_MISMATCH');
    expect(reflectorEvidence(liar).side.tier).toBe('none');
    // 正向对照:自报与实际模型相符且与裁判异族 → 通过
    const honest = withSpawnedJudge(
      withReflector(baseProposal(), { vendor: 'anthropic', model: 'claude-example' }),
      { vendor: 'openai', model: 'gpt-example' },
    );
    expect(vendorEvidence(honest).ok).toBe(true);
  });

  it('裁判记录自报 vendor=openai 但最后一跳实际模型是 claude:JUDGE_VENDOR_UNPROVEN,tier none', () => {
    const liar = withSpawnedJudge(baseProposal(), { vendor: 'openai', model: 'claude-opus-x' });
    expect(codes(liar)).toContain('judge:JUDGE_VENDOR_UNPROVEN');
    expect(judgeEvidence(liar).side.tier).toBe('none');
    expect(vendorEvidence(liar).ok).toBe(false);
    // 正向对照
    const honest = withSpawnedJudge(baseProposal(), { vendor: 'openai', model: 'gpt-example' });
    expect(judgeEvidence(honest).side.tier).toBe('proven');
  });
});

describe('JV-1 同厂商与 unknown 不放行', () => {
  it('提案与评审的实际模型同族(都是 claude)→ VENDOR_NOT_CROSS,不放行', () => {
    // ProposalSchema 本身拒绝「裁判厂商 = 反思器厂商」的记录,所以这里不经 schema 构造:证据函数对手写 / 旧文件同样要不放行
    const base = baseProposal();
    const judged = withSpawnedJudge(base, { vendor: 'openai', model: 'gpt-example' });
    const hop = { hop: 'codex', vendor: 'anthropic', model: 'claude-judge-x', result: 'ok' };
    const same = {
      ...judged,
      judge: { ...judged.judge, vendor: 'anthropic', hops: [hop] },
    } as unknown as Proposal;
    const ev = vendorEvidence(same);
    expect(ev.ok).toBe(false);
    expect(codes(same)).toEqual(['pair:VENDOR_NOT_CROSS']);
    // 两侧都是 proven 也不放行:同族不是跨厂商
    expect(ev.reflector.tier).toBe('proven');
    expect(ev.judge.tier).toBe('proven');
    // 正向对照:换成异族裁判 → 通过
    expect(vendorEvidence(judged).ok).toBe(true);
  });

  it('评审模型 unknown(无法归族)→ 不放行;反思器模型 unknown 同理', () => {
    const judgeUnknown = withSpawnedJudge(baseProposal(), {
      vendor: 'openai',
      model: 'zzz-unknown',
    });
    expect(vendorEvidence(judgeUnknown).ok).toBe(false);
    expect(codes(judgeUnknown)).toContain('judge:JUDGE_VENDOR_UNPROVEN');
    const reflectorUnknown = withSpawnedJudge(
      withReflector(baseProposal(), { vendor: 'unknown', model: 'zzz-unknown', backend: 'pi' }),
      { vendor: 'openai', model: 'gpt-example' },
    );
    expect(vendorEvidence(reflectorUnknown).ok).toBe(false);
    expect(codes(reflectorUnknown)).toContain('reflector:REFLECTOR_VENDOR_MISMATCH');
  });

  it('personal 层判官信号:最后一跳模型 unknown 的 spawned 裁决 → not_verified(不作信号);相符的同一夹具给出信号', async () => {
    const judged = (model: string): Proposal => {
      const p = withSpawnedJudge(personalProposal(), {
        vendor: 'openai',
        model,
        verdict: 'reject',
      });
      return ProposalSchema.parse({ ...p, judge: { ...p.judge, rule_sha256: RULE_SHA } });
    };
    const bad = await evaluateJudgeSignal(
      LINK,
      fakeSource(() => okRead(judged('zzz-unknown'))),
      env,
    );
    expect(bad).toMatchObject({ kind: 'none', reason: 'not_verified', why: 'validation_failed' });
    const good = await evaluateJudgeSignal(
      LINK,
      fakeSource(() => okRead(judged('gpt-example'))),
      env,
    );
    expect(good.kind).toBe('signal');
  });
});

describe('JV-1 会话自报的提案没有 kit 实际调用的模型 → 无来源即 none,不再有键入出口', () => {
  it('session_declared 无确认:反思器侧 none + REFLECTOR_SESSION_DECLARED;judge --run-llm 的逐跳判定 usable=false(不论 backend 自报什么)', () => {
    for (const backend of ['claude', 'codex', 'pi'] as const) {
      const p = withSpawnedJudge(sessionDeclared(backend), { vendor: 'openai' });
      const ev = vendorEvidence(p);
      expect(ev.ok, backend).toBe(false);
      expect(ev.reflector.tier, backend).toBe('none');
      expect(codes(p), backend).toContain('reflector:REFLECTOR_SESSION_DECLARED');
      expect(judgeHopReflectorVendor(sessionDeclared(backend)).usable, backend).toBe(false);
    }
    // 正向对照:spawned(kit 实际调用)的提案 usable
    expect(judgeHopReflectorVendor(baseProposal()).usable).toBe(true);
  });

  it('存量记录兼容(只读):R20-18 已写入的有效 reflector.confirmed 仍按原口径解析为 self_confirmed;JV-1 不新写、也不因此放宽任何新记录', () => {
    const legacy = withReflectorConfirmed(sessionDeclared('codex'), {
      vendor: 'openai',
      model: 'gpt-example',
    });
    expect(reflectorEvidence(legacy).side.tier).toBe('self_confirmed');
    // 无确认的同一提案不会因为存量规则而通过
    expect(reflectorEvidence(sessionDeclared('codex')).side.tier).toBe('none');
  });
});
