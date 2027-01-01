/**
 * W10b M4(W0-53 第 5 条)来源层:G11 准入事实、`GrantInput`、注入正文。
 * 每条负向用例只破坏一项;结论落在真授予子步 + 真汇点上:`canary.json` 不出现(或逐字节不变)、零提交。
 */
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import {
  admissionFactOf,
  makeBodySource,
  makeGrantPlan,
  type AdmittedSources,
} from '../../../src/rsi/personal/growth/grant-source.js';
import { makeGrowthReaders } from '../../../src/rsi/personal/growth/readers.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import { OTHER_CID, canaryDoc } from '../canary/w5-fixture.js';
import { caught, greenSources, piAdmitted, piFailed, piProbing } from '../w10b-m3/fixture.js';
import { openBoth } from '../stage/c1-fixture.js';
import {
  ATOM_TEXT,
  BODY_TEXT,
  PAYLOAD_SHA,
  POLICY_FP,
  admDoc,
  bothDoc,
  candidate,
  greenAdmitted,
  greenPlan,
  makeGrantRig,
  type GrantRigOpts,
} from './fixture.js';

const boom = async (): Promise<never> => {
  throw new Error('eio');
};
const ok = (doc: ReturnType<typeof admDoc>): Partial<AdmittedSources> => ({
  doc: async () => ({ kind: 'ok', value: doc }),
});

/** 准入来源的每一种坏法(G11 与授予输入共用同一份来源,所以同一张表两边各跑一遍) */
const ADMITTED_FAULTS: readonly (readonly [string, Partial<AdmittedSources>])[] = [
  ['准入文件不存在', { doc: async () => ({ kind: 'absent' }) }],
  ['准入文件不合规', { doc: async () => ({ kind: 'unreadable' }) }],
  ['准入文件读取抛错', { doc: boom }],
  ['没有任何条目', ok({ schema_version: 1, agents: {} })],
  ['只有 probing 条目', ok(admDoc(piProbing()))],
  ['只有 failed 条目', ok(admDoc(piFailed()))],
  ['形状版本不符', ok(admDoc(piAdmitted({ shape_version: 'pi-old' })))],
  ['agent 版本不符', ok(admDoc(piAdmitted({ agent_version: '1.4.9' })))],
  ['agent 版本取不到', { agentVersion: async () => null }],
  [
    'agent 版本取不到且条目里也是 null',
    { ...ok(admDoc(piAdmitted({ agent_version: null }))), agentVersion: async () => null },
  ],
  ['agent 版本读取抛错', { agentVersion: boom }],
  ['两个已准入、其中一个版本不符', ok(bothDoc({ agent_version: '2.0.9' }))],
];

describe('GrantInput 的生产来源', () => {
  it('plan_positive:每个字段取自各自的来源;只有已准入的 agent 进 agents_inject,概率 0.5', async () => {
    const rec = candidate();
    expect(await makeGrantPlan(greenPlan())(rec)).toEqual({
      candidate_id: rec.id,
      content_sha256: rec.content_sha256,
      p_by_agent: { pi: 0.5 },
      agents_inject: ['pi'],
      background_fp: '0123456789abcdef',
      background_fp_ex: '0123456789abcdef',
      policy_fp: POLICY_FP,
    });
    const both = greenPlan({ admitted: greenAdmitted(ok(bothDoc())) });
    expect(await makeGrantPlan(both)(rec)).toMatchObject({
      p_by_agent: { claude: 0.5, pi: 0.5 },
      agents_inject: ['claude', 'pi'],
    });
  });

  it('plan_record_identity_missing:记录的 id 为空 / 内容哈希不成形 → 没有授予输入', async () => {
    const plan = makeGrantPlan(greenPlan());
    expect(await plan(candidate({ id: '' }))).toBeNull();
    expect(await plan(candidate({ content_sha256: 'x' }))).toBeNull();
  });

  const faults: readonly (readonly [string, GrantRigOpts])[] = [
    ...ADMITTED_FAULTS.map(
      ([n, planAdmitted]) => [`agents_inject / p_by_agent:${n}`, { planAdmitted }] as const,
    ),
    ['background_fp:没有登记表', { plan: { payload: async () => ({ kind: 'absent' }) } }],
    ['background_fp:登记表不合规', { plan: { payload: async () => ({ kind: 'unreadable' }) } }],
    ['background_fp:登记表读取抛错', { plan: { payload: boom } }],
    [
      'background_fp:哈希不成形',
      { plan: { payload: async () => ({ kind: 'ok', sha256: PAYLOAD_SHA.slice(1) }) } },
    ],
    ['policy_fp:读取抛错', { plan: { policyFp: boom } }],
    ['policy_fp:空串', { plan: { policyFp: async () => '' } }],
  ];
  for (const [name, o] of faults) {
    it(`plan_refused ${name} → grant_plan_unavailable,零写入`, async () => {
      const w = await makeGrantRig(o);
      const r = await w.run();
      expect(r.denied).toEqual([{ op: 'grant', code: 'grant_plan_unavailable' }]);
      expect(r.granted).toEqual([]);
      expect(await w.text()).toBeNull();
      expect(w.commits()).toBe(0);
    });
  }

  it('plan_lock_lost:来源里的失锁原样上抛,不当作读失败', async () => {
    const lost = new PersonalLockLost();
    const w = await makeGrantRig({ plan: { payload: () => Promise.reject(lost) } });
    expect(await caught(w.run())).toBe(lost);
    expect(await w.text()).toBeNull();
  });
});

describe('注入正文的生产来源', () => {
  it('body_positive:等于原子文件正文段的原文,字节数与 G5 计数的那一段相同;CRLF 与 BOM 归一后仍是同一份', async () => {
    const rec = candidate();
    expect(await makeBodySource(async () => ATOM_TEXT)(rec)).toBe(BODY_TEXT);
    const crlf = `\uFEFF${ATOM_TEXT.replace(/\n/g, '\r\n')}`;
    expect(await makeBodySource(async () => crlf)(rec)).toBe(BODY_TEXT);
  });

  const faults: readonly (readonly [string, () => Promise<string | null>])[] = [
    ['HEAD 里没有该文件', async () => null],
    ['读取抛错', boom],
    ['解析不了', async () => 'not an atom\n'],
    ['内容哈希与记录不符', async () => ATOM_TEXT.replace('退出码', '输出')],
  ];
  for (const [name, head] of faults) {
    it(`body_refused ${name} → body_unavailable,零写入`, async () => {
      const w = await makeGrantRig({ head });
      const r = await w.run();
      expect(r.denied).toEqual([{ op: 'grant', code: 'body_unavailable' }]);
      expect(await w.text()).toBeNull();
      expect(w.commits()).toBe(0);
    });
  }

  it('body_refused 记录没有目标路径 → 不读文件、没有正文', async () => {
    let reads = 0;
    const body = makeBodySource(async () => (reads++, ATOM_TEXT));
    expect(await body(candidate({ target_paths: [] }))).toBeNull();
    expect(reads).toBe(0);
  });
});

describe('G11 读口的真实映射', () => {
  it('fact_table:文件读得出 = wired;有已准入的 = effective;已准入的全部相符 = versionsMatch', async () => {
    const facts: Record<string, unknown> = {};
    for (const [n, over] of ADMITTED_FAULTS) {
      facts[n] = await admissionFactOf(greenAdmitted(over)).catch((e: Error) => e.message);
    }
    const none = { wired: false, effective: false, versionsMatch: false };
    const idle = { wired: true, effective: false, versionsMatch: false };
    const stale = { wired: true, effective: true, versionsMatch: false };
    expect(facts).toEqual({
      准入文件不存在: none,
      准入文件不合规: none,
      准入文件读取抛错: 'eio',
      没有任何条目: idle,
      '只有 probing 条目': idle,
      '只有 failed 条目': idle,
      形状版本不符: stale,
      'agent 版本不符': stale,
      'agent 版本取不到': stale,
      'agent 版本取不到且条目里也是 null': stale,
      'agent 版本读取抛错': 'eio',
      '两个已准入、其中一个版本不符': stale,
    });
    expect(await admissionFactOf(greenAdmitted())).toEqual({
      wired: true,
      effective: true,
      versionsMatch: true,
    });
  });

  it('reader_passthrough:读口返回来源的结论;没有注入来源 = 未接线', async () => {
    const { round } = await openBoth();
    const req = { op: 'grant', cand: {} } as never;
    const idle = { wired: false, effective: false, versionsMatch: false };
    const bad = greenAdmitted({ doc: async () => ({ kind: 'unreadable' }) });
    const src = greenSources({ admission: () => admissionFactOf(bad) });
    expect(await makeGrowthReaders(src).admission(round, req)).toEqual(idle);
    expect(await makeGrowthReaders(greenSources()).admission(round, req)).toEqual(idle);
  });

  for (const [name, g11] of ADMITTED_FAULTS) {
    it(`g11_refuses_grant ${name} → admission,零写入`, async () => {
      const w = await makeGrantRig({ g11 });
      const r = await w.run();
      expect(r.denied).toEqual([{ op: 'grant', code: 'admission' }]);
      expect(await w.text()).toBeNull();
      expect(w.commits()).toBe(0);
    });
  }

  it('g11_refuses_promotion_when_unreadable:准入文件不存在 / 不合规 / 抛错 → shadow_to_canary 拒 admission;文件读得出即放行(冻结表只看 wired)', async () => {
    const shadow = (): PersonalLifecycleRecord => ({
      ...candidate(),
      lifecycle: 'shadow',
    });
    for (const [name, g11] of ADMITTED_FAULTS.slice(0, 3)) {
      const w = await makeGrantRig({ g11, record: shadow() });
      expect(await w.denial('shadow_to_canary'), name).toBe('admission');
    }
    const green = await makeGrantRig({ record: shadow() });
    expect(await green.denial('shadow_to_canary')).toBeNull();
  });

  it('g11_refuses_deploy:已准入条目的版本不符 → deploy_inject 拒 admission;相符则放行', async () => {
    const bad = await makeGrantRig({ g11: ok(admDoc(piAdmitted({ agent_version: '1.4.9' }))) });
    expect(await bad.denial('deploy_inject')).toBe('admission');
    expect(await (await makeGrantRig()).denial('deploy_inject')).toBeNull();
  });
});

describe('组合:真授予子步', () => {
  it('rig_positive:全绿 → canary.json 写下来源给的每个字段,记录 deploy.pi = injected', async () => {
    const w = await makeGrantRig();
    const r = await w.run();
    expect(r.denied).toEqual([]);
    expect(await w.text()).toBe(
      canonicalJson({
        candidate_id: w.record.id,
        content_sha256: w.record.content_sha256,
        body: BODY_TEXT,
        content_sha12: w.record.content_sha256.slice(0, 12),
        p_by_agent: { pi: 0.5 },
        agents_inject: ['pi'],
        background_fp: '0123456789abcdef',
        background_fp_ex: '0123456789abcdef',
        policy_fp: POLICY_FP,
        revocation_gen: 0,
        generation: 1,
        overlaps_preset: false,
      }),
    );
    expect(w.deployed()).toMatchObject({ claude: 'none', pi: 'injected' });
  });

  it('property_any_source_failure_never_grants:任意非空的来源失败组合、任意失败方式、canary.json 在或不在 → 不授予、零提交、canary.json 逐字节不变;没有失败才授予', async () => {
    const SOURCES = ['doc', 'version', 'payload', 'policy', 'head'] as const;
    const modes = fc.record(
      Object.fromEntries(
        SOURCES.map((s) => [s, fc.constantFrom('ok', 'ok', 'absent', 'throws')]),
      ) as Record<(typeof SOURCES)[number], fc.Arbitrary<string>>,
    );
    const prior = canonicalJson(canaryDoc({ candidate_id: OTHER_CID }));
    await fc.assert(
      fc.asyncProperty(modes, fc.boolean(), async (m, had) => {
        const fail =
          <T>(mode: string, good: T, absent: T) =>
          async (): Promise<T> => {
            if (mode === 'throws') throw new Error('eio');
            return mode === 'ok' ? good : absent;
          };
        const w = await makeGrantRig({
          ...(had ? { canary: prior } : {}),
          planAdmitted: {
            doc: fail(m.doc, { kind: 'ok', value: admDoc() }, { kind: 'absent' }),
            agentVersion: fail<string | null>(m.version, '1.5.0', null),
          },
          plan: {
            payload: fail(m.payload, { kind: 'ok', sha256: PAYLOAD_SHA }, { kind: 'absent' }),
            policyFp: fail(m.policy, POLICY_FP, ''),
          },
          head: fail<string | null>(m.head, ATOM_TEXT, null),
        });
        const r = await w.run();
        if (Object.values(m).every((x) => x === 'ok')) {
          expect(r.granted).toEqual([w.record.id]);
          return;
        }
        expect(r.granted).toEqual([]);
        expect(r.deployed).toEqual([]);
        expect(w.commits()).toBe(0);
        expect(await w.text()).toBe(had ? prior : null);
      }),
      { numRuns: 40 },
    );
  });
});
