/**
 * JV-1(docs/contracts.md W0-37,2026-12-06 owner 改定「宿主记录」):`reflector.host_recorded` 的证据口径。
 * 纯函数层:层级(`host_recorded`,强度低于 `proven`)、宿主模型与 agent 自报不符以宿主为准、无效记录 → none、同厂商 / unknown / 混合不放行、
 * CI(judgeChecks)与本地(checkC5)同口径、标签不把宿主记录说成「kit 复算证明」。每个负向用例旁有正向对照。
 */
import { describe, expect, it } from 'vitest';
import { ProposalSchema, type Proposal } from '../../src/contracts/proposal.js';
import {
  HOST_MODELS_MAX,
  HOST_RECORDED_LABEL_REFLECTOR,
  VENDOR_PROVEN_LABEL,
  judgeHopReflectorVendor,
  reflectorEvidence,
  vendorEvidence,
  vendorOfHostModels,
} from '../../src/contracts/vendor.js';
import { reflectorBindingSha256 } from '../../src/contracts/judge-binding.js';
import { C5_CI_CODES, judgeChecks } from '../../src/guards/criteria.js';
import { checkC5 } from '../../src/lifecycle/checks.js';
import { evidenceLabels, vendorEvidenceReport } from '../../src/lifecycle/vendor-report.js';
import {
  RULE_SHA,
  baseProposal,
  sessionDeclared,
  withReflectorConfirmed,
  withSpawnedJudge,
} from './n4-fixtures.js';
import { HOST_SID, HOST_SID_OTHER, withHostRecorded } from './jv1-fixtures.js';

const codes = (p: Proposal): string[] => vendorEvidence(p).issues.map((i) => `${i.side}:${i.code}`);
const atom = { path: 'rules/team/a-rule.md', id: 'a-rule', fm: {}, text: '', ruleSha: RULE_SHA };
/** 宿主记录 anthropic + kit 调用的 openai 裁判 */
const passing = (): Proposal =>
  withSpawnedJudge(withHostRecorded(sessionDeclared('claude')), { vendor: 'openai' });

describe('JV-1 宿主记录的层级与放行', () => {
  it('session_declared + 有效 host_recorded(anthropic)+ spawned openai 裁判 → 放行;层级 host_recorded / proven,厂商取宿主记录', () => {
    const ev = vendorEvidence(passing());
    expect(ev.ok).toBe(true);
    expect(ev.reflector).toEqual({
      tier: 'host_recorded',
      vendor: 'anthropic',
      model: 'claude-opus-x',
    });
    expect(ev.judge.tier).toBe('proven');
    // judge --run-llm 的逐跳判定:有宿主记录 → usable,厂商 anthropic(同厂商的跳会被跳过)
    expect(judgeHopReflectorVendor(withHostRecorded(sessionDeclared('claude')))).toEqual({
      vendor: 'anthropic',
      usable: true,
    });
    // 正向对照:同一提案没有宿主记录 → none(旧提案按「无来源」)
    expect(vendorEvidence(withSpawnedJudge(sessionDeclared('claude'))).reflector.tier).toBe('none');
    expect(judgeHopReflectorVendor(sessionDeclared('claude')).usable).toBe(false);
  });

  it('宿主记录的模型与 agent 自报不符 → 以宿主为准(自报的 vendor / model / backend 一概不作依据)', () => {
    // agent 把自己的提案手改成「我是 openai / gpt」,宿主文件说是 claude
    const liar = ProposalSchema.parse({
      ...withHostRecorded(sessionDeclared('codex')),
      reflector: {
        ...withHostRecorded(sessionDeclared('codex')).reflector,
        vendor: 'openai',
        model: 'gpt-self-reported',
        provider: 'openai',
      },
    });
    // 绑定覆盖整个 reflector:自报字段被改过 → 记录无效 → none(不是「以自报为准」)
    expect(reflectorEvidence(liar).side.tier).toBe('none');
    // 自报与宿主一致地写在提案里(绑定重算过)也不影响:厂商恒取宿主记录
    const consistent = withHostRecorded(
      ProposalSchema.parse({
        ...sessionDeclared('codex'),
        reflector: {
          ...sessionDeclared('codex').reflector,
          vendor: 'openai',
          model: 'gpt-self-reported',
        },
      }),
    );
    const ev = reflectorEvidence(consistent).side;
    expect(ev).toMatchObject({ tier: 'host_recorded', vendor: 'anthropic' });
    // openai 裁判(与自报同厂商)照样通过——因为比较的是宿主厂商 anthropic;anthropic 裁判则不通过
    expect(vendorEvidence(withSpawnedJudge(consistent, { vendor: 'openai' })).ok).toBe(true);
    const sameAsHost = {
      ...withSpawnedJudge(consistent, { vendor: 'openai' }),
      judge: {
        ...withSpawnedJudge(consistent, { vendor: 'openai' }).judge,
        vendor: 'anthropic',
        hops: [{ hop: 'codex', vendor: 'anthropic', model: 'claude-judge-x', result: 'ok' }],
      },
    } as unknown as Proposal;
    expect(codes(sameAsHost)).toEqual(['pair:VENDOR_NOT_CROSS']);
  });

  it('同厂商不放行:宿主记录 anthropic 与 anthropic 评审(两侧都有层级)→ VENDOR_NOT_CROSS', () => {
    const judged = passing();
    const same = {
      ...judged,
      judge: {
        ...judged.judge,
        vendor: 'anthropic',
        hops: [{ hop: 'codex', vendor: 'anthropic', model: 'claude-judge-x', result: 'ok' }],
      },
    } as unknown as Proposal;
    const ev = vendorEvidence(same);
    expect(ev.ok).toBe(false);
    expect(ev.reflector.tier).toBe('host_recorded');
    expect(codes(same)).toEqual(['pair:VENDOR_NOT_CROSS']);
    expect(vendorEvidence(judged).ok).toBe(true);
  });

  it('评审端 unknown:裁判模型推不出 → 不放行(宿主记录不能替它兜底)', () => {
    const p = withSpawnedJudge(withHostRecorded(sessionDeclared('claude')), {
      vendor: 'openai',
      model: 'zzz-unknown',
    });
    expect(vendorEvidence(p).ok).toBe(false);
    expect(codes(p)).toContain('judge:JUDGE_VENDOR_UNPROVEN');
  });
});

describe('JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID', () => {
  // 手改 / 不自洽的记录过不了 ProposalSchema,所以评审记录直接贴上去(证据函数对手写文件同样要判无效)
  const judgeRec = withSpawnedJudge(baseProposal(), { vendor: 'openai' }).judge;
  const none = (p: Proposal): void => {
    expect(reflectorEvidence(p).side.tier).toBe('none');
    const judged = { ...p, judge: judgeRec } as unknown as Proposal;
    expect(codes(judged)).toContain('reflector:REFLECTOR_HOST_RECORD_INVALID');
    expect(vendorEvidence(judged).ok).toBe(false);
  };
  const sd = (): Proposal => sessionDeclared('claude');

  it('binding 被改 / 记录被搬到别的提案或 run 上 → 无效', () => {
    none(
      withHostRecorded(sd(), { tamper: (b) => `${b.slice(0, 63)}${b.endsWith('0') ? '1' : '0'}` }),
    );
    const ok = withHostRecorded(sd());
    expect(reflectorEvidence(ok).side.tier).toBe('host_recorded');
    const movedId = { ...ok, id: '2026-10-12-002' } as Proposal;
    none(movedId);
    const movedRun = { ...ok, reflector: { ...ok.reflector, run_id: 'run-0002' } } as Proposal;
    none(movedRun);
  });

  it('记录的厂商与模型不符(自称 openai 但模型是 claude)→ 无效', () => {
    none(withHostRecorded(sd(), { vendor: 'openai', models: ['claude-opus-x'] }));
  });

  it('模型推不出(unknown)或属于覆盖层追加的族 → 无效;混合厂商的模型集合 → 无效', () => {
    none(withHostRecorded(sd(), { vendor: 'anthropic', models: ['zzz-unknown'] }));
    none(withHostRecorded(sd(), { vendor: 'anthropic', models: ['claude-opus-x', 'gpt-example'] }));
    // 覆盖层追加的族不是证据
    const viaOverride = withHostRecorded(sd(), {
      vendor: 'newco',
      models: ['newco-model-1'],
      raw: true,
    });
    expect(reflectorEvidence(viaOverride, { newco: 'newco' }).side.tier).toBe('none');
  });

  it('host_session 缺失 / 与 host_recorded 不是同一会话 → 无效(不过 schema 构造的手改记录)', () => {
    none(withHostRecorded(sd(), { pointerSession: null, raw: true }));
    none(withHostRecorded(sd(), { recordedSession: HOST_SID_OTHER, raw: true }));
    expect(
      ProposalSchema.safeParse(
        withHostRecorded(sd(), { recordedSession: HOST_SID_OTHER, raw: true }),
      ).success,
    ).toBe(false);
  });

  it('有效 confirmed + 无效 host_recorded:不回退到 confirmed(记录被动过 = 整体 none);两者都有效时宿主记录优先', () => {
    const confirmed = withReflectorConfirmed(sd(), { vendor: 'openai', model: 'gpt-example' });
    expect(reflectorEvidence(confirmed).side.tier).toBe('self_confirmed');
    const both = withHostRecorded(confirmed);
    expect(reflectorEvidence(both).side).toMatchObject({
      tier: 'host_recorded',
      vendor: 'anthropic',
    });
    const bothBad = withHostRecorded(confirmed, { vendor: 'openai', models: ['claude-opus-x'] });
    none(bothBad);
  });

  it('存量确认不受影响:给已确认提案补写 host_session 指针后,confirmed 的绑定仍有效(host_* 不进它的哈希)', () => {
    const confirmed = withReflectorConfirmed(sd(), { vendor: 'openai', model: 'gpt-example' });
    const before = reflectorBindingSha256(confirmed);
    const pointed = ProposalSchema.parse({
      ...confirmed,
      reflector: {
        ...confirmed.reflector,
        host_session: {
          host: 'claude_code',
          session_id: HOST_SID,
          window_from: '2026-10-14T05:30:00Z',
          window_to: '2026-10-14T05:40:00Z',
        },
      },
    });
    expect(reflectorBindingSha256(pointed)).toBe(before);
    expect(reflectorEvidence(pointed).side.tier).toBe('self_confirmed');
  });
});

describe('JV-1 schema:host_* 只许出现在 session_declared 提案上,且自洽', () => {
  it('spawned / 缺省 provenance 的提案带 host_session 或 host_recorded → 拒;session_declared 合法', () => {
    const good = withHostRecorded(sessionDeclared('claude'));
    expect(ProposalSchema.safeParse(good).success).toBe(true);
    for (const prov of ['spawned', undefined]) {
      const doc = { ...good, reflector: { ...good.reflector, provenance: prov } };
      expect(ProposalSchema.safeParse(doc).success, String(prov)).toBe(false);
    }
    const pointerOnly = {
      ...baseProposal(),
      reflector: { ...baseProposal().reflector, host_session: good.reflector.host_session },
    };
    expect(ProposalSchema.safeParse(pointerOnly).success).toBe(false);
  });

  it('window_from 晚于 window_to / 多余键 / 会话 id 非 32 位小写十六进制 → 拒', () => {
    const good = withHostRecorded(sessionDeclared('claude'));
    const gs = good.reflector.host_session!;
    const bad = (host_session: unknown): boolean =>
      ProposalSchema.safeParse({ ...good, reflector: { ...good.reflector, host_session } }).success;
    expect(bad(gs)).toBe(true);
    expect(bad({ ...gs, window_from: '2026-10-14T06:00:00Z' })).toBe(false);
    expect(bad({ ...gs, extra: 1 })).toBe(false);
    expect(bad({ ...gs, session_id: '3F2A9C1E-5B7D-4E8A-9C0B-1D2E3F405162' })).toBe(false);
  });
});

describe('vendorOfHostModels:宿主给的模型集合 → 厂商(只看模型族)', () => {
  it('单模型 / 同厂商多模型 → 该厂商;混合 / unknown / 空 / 过多 / 不合规 → 不成立', () => {
    expect(vendorOfHostModels(['claude-opus-x'])).toEqual({ ok: true, vendor: 'anthropic' });
    expect(vendorOfHostModels(['claude-opus-x', 'claude-sonnet-y'])).toEqual({
      ok: true,
      vendor: 'anthropic',
    });
    expect(vendorOfHostModels(['gpt-example'])).toEqual({ ok: true, vendor: 'openai' });
    expect(vendorOfHostModels(['claude-opus-x', 'gpt-example'])).toEqual({
      ok: false,
      why: 'mixed_vendor',
    });
    // 陷阱:claude 后端会把任何未识别的模型串都当 anthropic;宿主记录不借这个口径
    expect(vendorOfHostModels(['zzz-unknown'])).toEqual({ ok: false, why: 'unknown_vendor' });
    expect(vendorOfHostModels(['claude-opus-x', 'zzz-unknown'])).toEqual({
      ok: false,
      why: 'unknown_vendor',
    });
    expect(vendorOfHostModels([])).toEqual({ ok: false, why: 'empty' });
    expect(
      vendorOfHostModels(Array.from({ length: HOST_MODELS_MAX + 1 }, (_, i) => `claude-m${i}`)),
    ).toEqual({ ok: false, why: 'too_many' });
    expect(vendorOfHostModels(['Has Space'])).toEqual({ ok: false, why: 'bad_model' });
  });
});

describe('JV-1 CI(judgeChecks)与本地(checkC5)同口径;标签诚实', () => {
  it('有效记录:本地与 CI 都放行,CI 不发 REFLECTOR_UNVERIFIABLE(压制);无效记录:两边都红,CI 码有映射', () => {
    const ok = passing();
    expect(checkC5({ proposal: ok }).ok).toBe(true);
    expect(judgeChecks(atom, ok).map((d) => d.code)).toEqual([]);
    const bad = withSpawnedJudge(
      withHostRecorded(sessionDeclared('claude'), { vendor: 'openai', models: ['claude-opus-x'] }),
      // 裁判厂商须不同于记录里声称的反思器厂商(openai),否则 schema 构造夹具时就拒;这里要隔离的是记录自相矛盾
      { vendor: 'anthropic', model: 'claude-example' },
    );
    const local = checkC5({ proposal: bad });
    expect(local.ok).toBe(false);
    expect(local.reasons).toContain('REFLECTOR_HOST_RECORD_INVALID');
    expect(C5_CI_CODES['REFLECTOR_HOST_RECORD_INVALID']).toBe('REFLECTOR_HOST_RECORD_INVALID');
    expect(judgeChecks(atom, bad).map((d) => d.code)).toContain(
      'GUARD_G3_REFLECTOR_HOST_RECORD_INVALID',
    );
    expect(judgeChecks(atom, bad).every((d) => d.severity === 'error')).toBe(true);
  });

  it('标签:宿主记录的一侧给固定的宿主记录标签,不得说成「kit 复算证明」;两侧都 proven 时才是 VENDOR_PROVEN_LABEL', () => {
    const rep = vendorEvidenceReport(passing());
    expect(rep).toBeDefined();
    expect(rep?.reflector.tier).toBe('host_recorded');
    expect(evidenceLabels([rep!])).toEqual([HOST_RECORDED_LABEL_REFLECTOR]);
    expect(evidenceLabels([rep!])).not.toContain(VENDOR_PROVEN_LABEL);
    const proven = vendorEvidenceReport(withSpawnedJudge(baseProposal(), { vendor: 'openai' }));
    expect(evidenceLabels([proven!])).toEqual([VENDOR_PROVEN_LABEL]);
    // 多条入库:并集里只要有一条是宿主记录,就不得出现「kit 复算证明」单独一行
    expect(evidenceLabels([proven!, rep!])).toEqual([HOST_RECORDED_LABEL_REFLECTOR]);
  });
});
