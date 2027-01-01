/**
 * D2 S1-c ED2 / ED7 集成(W0-43 第 24 条):真 `runGrantStep` + 真 `makeGrantPassMint` + 真 `makeGrantSinkPort`(`grantCanary`)+ 真 `makeGrowthRecheck`
 * + 真 `evaluateGrowth` / `checkGrowthVeto` / `requireGrowth` + 真 `applyEvent`(`deployViaApply`);世界是临时目录(`canary.json`)+ `MemStore`(权威记录,遵守提交底座同一契约)。
 *
 * **夹具声明(不证明生产放行)**:
 *  - 读口 = 真 `makeGrowthReaders`(假事实源),仅把 `judge` 换成放行、`admission` 在「有效」档换成 `wired:true / effective / versionsMatch`;
 *    「生产形」档不覆盖 `admission`(`wired:false`),同一世界下授予必被拒。本夹具**不证明**生产里授予会放行——生产的授予输入与正文来源见 `growth/grant-source.ts`(W10b M4),从生产装配入口跑到授予的用例见 `w10b-m4/grant-e2e.test.ts`。
 *  - shadow → canary 的 promote 不在此真跑(由 `candidate-step` 既有用例覆盖);夹具直接把记录置为 canary。
 *  - 「hint 读到」断言的是消费侧读口 `readCanaryDoc` 见到 `canary.json`(候选与 `agents_inject`),hint 自身的现读排除另见 `canary/w5-hint-e2e`。
 * ED7:AUTO_PAUSE / diverged(flags)/ purge journal / 暂停标记 / 撤销凭据 各一,四个入口(grant、deploy_inject、shadow_to_canary 的 claim、admission)全拒。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exists, readTextSync } from '../../../src/io/read-fs.js';
import { RSI_ASSEMBLY_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { makeGrantSinkPort } from '../../../src/rsi/assemble-growth.js';
import { PreRenameDenied } from '../../../src/rsi/canary/atomic-write.js';
import type { CanaryWriterDeps, GrantInput } from '../../../src/rsi/canary/canary-writer.js';
import { makeGrowthRecheck } from '../../../src/rsi/canary/growth-recheck.js';
import { readCanaryDoc } from '../../../src/rsi/canary/permit-read.js';
import type { RevocationRead } from '../../../src/rsi/personal/candidate-ports.js';
import { D2B_GROWTH_STAGE, makeGrowthClaim } from '../../../src/rsi/personal/growth/claim.js';
import { makeGrantPassMint } from '../../../src/rsi/personal/growth/grant-mint.js';
import { deployViaApply, runGrantStep } from '../../../src/rsi/personal/growth/grant-step.js';
import { makeGrowthReaders } from '../../../src/rsi/personal/growth/readers.js';
import type { GrowthReaderSources } from '../../../src/rsi/personal/growth/readers.js';
import { newRoundFacts } from '../../../src/rsi/personal/growth/round-facts.js';
import {
  evaluateGrowth,
  isGrowthPass,
  type GrowthPass,
  type GrowthReaders,
  type VetoFact,
} from '../../../src/rsi/personal/stage/growth.js';
import { BODY, CID, POLICY, SHA, makeCanaryWorld } from '../canary/w5-fixture.js';
import { rec } from '../personal/transition-fixture.js';
import { world3 } from '../personal/w3-fixture.js';
import { STAGE_ALL, openBoth } from '../stage/c1-fixture.js';
import { ROOT } from '../closure-util.js';
import {
  BODY_TEXT,
  PAYLOAD_SHA,
  POLICY_FP,
  makeGrantRig,
  type GrantRigOpts,
} from '../w10b-m4/fixture.js';

const SRC = { run_id: 'run-20261105T000000Z-abc', proposal_id: '2026-11-05-001' } as const;
const GRANT: GrantInput = {
  candidate_id: CID,
  content_sha256: SHA,
  p_by_agent: { claude: 0.5 },
  agents_inject: ['claude'],
  background_fp: '1'.repeat(16),
  background_fp_ex: '2'.repeat(16),
  policy_fp: POLICY,
};
const SHADOW_ID = 'ra_aaaaaaaaaaaa';

interface Knobs {
  paused: boolean;
  flags: boolean;
  purge: boolean;
  veto: VetoFact;
  /** `effective` = 夹具覆盖;`production` = 不覆盖(`makeGrowthReaders` 的 `wired:false`) */
  admission: 'effective' | 'production';
  plan: boolean;
}

async function build(o: Partial<Knobs> = {}) {
  const cw = await makeCanaryWorld('d2c-ed-');
  const w3 = world3({ phase: 2 });
  const { round } = await openBoth();
  const knobs: Knobs = {
    paused: false,
    flags: false,
    purge: false,
    veto: { vetoed: false },
    admission: 'effective',
    plan: true,
    ...o,
  };
  const rf = newRoundFacts();
  rf.recordRescanDone(round.id);
  rf.recordScan(round.id, 'ok');
  const src: GrowthReaderSources = {
    phase: 2,
    wired: new Set<string>(RSI_ASSEMBLY_CAPS),
    roundFacts: rf,
    l0Due: true,
    s0Clean: true,
    config: async () => ({ trusted: true, autoEnabled: true, confirmed: true }),
    state: async () => ({ valid: true, paused: knobs.paused, flags: knobs.flags }),
    repo: async () => ({ ok: true }),
    barrier: async () => ({ ok: true }),
    purgeJournalPresent: async () => knobs.purge,
    judge: { slot: null, readRecord: async () => null },
    extra: { check: async () => ({ ok: true }) },
    externalVeto: async () => knobs.veto,
    locks: async () => undefined,
    candidateTaint: async () => 'clean',
    candidateExtra: { check: async () => ({ ok: true }) },
  };
  const base = makeGrowthReaders(src);
  const readers: GrowthReaders = {
    ...base,
    judge: async () => ({ ok: true }),
    admission: (r, q) =>
      knobs.admission === 'effective'
        ? Promise.resolve({ wired: true, effective: true, versionsMatch: true })
        : base.admission(r, q),
  };
  const revs: { value: RevocationRead } = { value: { kind: 'ok', lines: [] } };
  const store = w3.store;
  store.put(rec('canary', { source_proposal: { ...SRC } }));
  const readRecord = async (id: string): Promise<PersonalLifecycleRecord | null> => {
    const a = await store.readAll();
    if (a.kind !== 'ok') throw new Error('repo_unreadable');
    return a.value.find((r) => r.id === id) ?? null;
  };
  const held = { assertHeld: async (): Promise<void> => undefined };
  const canaryDeps: CanaryWriterDeps = {
    io: cw.io,
    rsiDir: cw.rsi,
    locks: { rsi: held, personal: held },
    revocations: { read: async () => revs.value },
    store,
    bodyOf: async () => BODY,
    recheck: makeGrowthRecheck({
      round,
      readers,
      readRecord,
      revoked: async (id, sha) => {
        if (revs.value.kind !== 'ok') throw new Error('revocations_unreadable');
        return revs.value.lines.some((l) => l.candidate_id === id && l.content_sha256 === sha);
      },
    }),
  };
  const mint = makeGrantPassMint({ round, readers, stage: D2B_GROWTH_STAGE, readRecord });
  const sink = makeGrantSinkPort({ round, canary: canaryDeps });
  const claim = makeGrowthClaim({ round, readers, stage: D2B_GROWTH_STAGE, readRecord });
  const deploy = deployViaApply({ ...w3.d, growth: claim });
  const canaryFile = path.join(cw.rsi, 'canary.json');
  let discards = 0;
  const run = () =>
    runGrantStep<GrowthPass, GrantInput>({
      readAll: async () => {
        const r = await store.readAll();
        return r.kind === 'ok' ? { kind: 'ok', value: r.value } : { kind: 'unreadable' };
      },
      readCanary: async (c) => {
        const doc = await readCanaryDoc(cw.rsi);
        if (doc.kind === 'unreadable') return { kind: 'unreadable' };
        return doc.kind === 'ok' &&
          doc.value.candidate_id === c.id &&
          doc.value.content_sha256 === c.content_sha256
          ? { kind: 'match', agents: doc.value.agents_inject }
          : { kind: 'none' };
      },
      mintGrant: async (c) => {
        const m = await mint.mintGrant(c);
        if (!m.ok) return m;
        return {
          ok: true,
          pass: m.pass,
          discard: () => {
            discards++;
            m.discard();
          },
        };
      },
      plan: async () => (knobs.plan ? GRANT : null),
      grant: sink,
      deploy,
    });
  return {
    cw,
    w3,
    round,
    knobs,
    readers,
    revs,
    store,
    mint,
    sink,
    claim,
    deploy,
    run,
    canaryFile,
    discards: () => discards,
    readDoc: () => readCanaryDoc(cw.rsi),
    recheck: canaryDeps.recheck,
  };
}
type W = Awaited<ReturnType<typeof build>>;

const deployOf = (w: W): string | undefined => {
  const r = w.store.records.get(CID);
  return r === undefined ? undefined : (r.deploy as Record<string, string>)['claude'];
};

describe('ED2:授予 → canary.json → deploy_inject(夹具不证明生产放行)', () => {
  it('有效 admission:grant 写 canary.json(generation 1)→ 记录 deploy.claude=injected(一次提交)→ 消费侧读到该候选;再跑一轮零新写入', async () => {
    const w = await build();
    const r = await w.run();
    expect(r.denied).toEqual([]);
    expect(r.granted).toEqual([CID]);
    expect(r.deployed).toEqual([{ id: CID, agent: 'claude' }]);
    const doc = await w.readDoc();
    expect(doc.kind).toBe('ok');
    if (doc.kind !== 'ok') return;
    expect(doc.value.candidate_id).toBe(CID);
    expect(doc.value.generation).toBe(1);
    expect(doc.value.agents_inject).toEqual(['claude']);
    expect(deployOf(w)).toBe('injected');
    expect(w.store.commits).toHaveLength(1);
    expect(w.store.commits[0]?.upserts.map((u) => u.path)).toContain(`lifecycle/${CID}.json`);
    // 收敛:再跑零 grant、零提交,generation 不变
    const r2 = await w.run();
    expect(r2).toMatchObject({ granted: [], deployed: [], denied: [], halted: null });
    expect(w.store.commits).toHaveLength(1);
    const doc2 = await w.readDoc();
    expect(doc2.kind === 'ok' && doc2.value.generation).toBe(1);
  });

  it('deploy_inject 提交后审计落地失败:记录已 injected,结果带 effectsFailed 上报', async () => {
    const w = await build();
    const m = await w.mint.mintGrant({ id: CID, content_sha256: SHA });
    if (!m.ok) throw new Error('expected ok');
    expect(await w.sink(GRANT, m.pass)).toEqual({ kind: 'written' });
    const fail = async (): Promise<never> => {
      throw new Error('audit_eio');
    };
    const deploy = deployViaApply({
      ...w.w3.d,
      growth: w.claim,
      audit: { ...w.w3.d.audit, append: fail, appendKeyed: fail },
    });
    const rr = w.store.records.get(CID);
    if (rr === undefined) throw new Error('missing');
    expect(await deploy(rr, 'claude')).toEqual({ kind: 'injected', effectsFailed: 'audit_eio' });
    expect(deployOf(w)).toBe('injected');
  });

  it('同一世界换回生产形 admission(不覆盖,wired:false):mint 即拒 {code:admission};canary.json 不存在、零提交', async () => {
    const w = await build({ admission: 'production' });
    const r = await w.run();
    expect(r.granted).toEqual([]);
    expect(r.deployed).toEqual([]);
    expect(r.denied).toEqual([{ op: 'grant', code: 'admission' }]);
    expect((await w.readDoc()).kind).toBe('absent');
    expect(await exists(w.canaryFile)).toBe(false);
    expect(w.store.commits).toEqual([]);
    expect(deployOf(w)).toBe('none');
  });

  it('生产形 plan(恒空)即使 admission 有效也 fail-closed:grant_plan_unavailable,已铸 pass 作废(discard),canary.json 不存在', async () => {
    const w = await build({ plan: false });
    const r = await w.run();
    expect(r.denied).toEqual([{ op: 'grant', code: 'grant_plan_unavailable' }]);
    expect(w.discards()).toBe(1);
    expect(await exists(w.canaryFile)).toBe(false);
    expect(w.store.commits).toEqual([]);
  });

  it('授予后、deploy 前世界变坏(撤销凭据命中):下一轮只补 deploy 被拒,canary.json 保持(消费侧现读兜底,不回写)', async () => {
    const w = await build();
    // 先只授予(不 deploy):直接走 mint + sink
    const m = await w.mint.mintGrant({ id: CID, content_sha256: SHA });
    if (!m.ok) throw new Error('expected ok');
    expect(await w.sink(GRANT, m.pass)).toEqual({ kind: 'written' });
    expect((await w.readDoc()).kind).toBe('ok');
    w.knobs.veto = { vetoed: true, why: 'credential' };
    const r = await w.run();
    expect(r.deployed).toEqual([]);
    expect(r.granted).toEqual([]);
    expect(r.denied).toHaveLength(1);
    expect(r.denied[0]?.op).toBe('deploy_inject');
    expect(deployOf(w)).toBe('none');
    expect(w.store.commits).toEqual([]);
    expect((await w.readDoc()).kind).toBe('ok');
  });
});

describe('多候选与生产装配的 fail-closed 钉', () => {
  it('两条 canary 记录:名额唯一(R21-6.8)——汇点对两者都拒 slot_occupied,canary.json 不存在、不震荡', async () => {
    const w = await build();
    w.store.put(rec('canary', { id: 'ra_bbbbbbbbbbbb', source_proposal: { ...SRC } }));
    const r = await w.run();
    expect(r.granted).toEqual([]);
    expect(r.denied).toEqual([
      { op: 'grant', code: 'slot_occupied' },
      { op: 'grant', code: 'slot_occupied' },
    ]);
    expect(await exists(w.canaryFile)).toBe(false);
    expect(w.store.commits).toEqual([]);
  });

  // W10b M4(W0-53 第 5 条):原来这里钉的是「plan 与 bodyOf 恒返回 null」;来源接上之后换成正向与逐项缺失(逐字段的全表见 `w10b-m4/grant-source.test.ts`)
  it('生产装配的授予输入 / 正文来源:assemble-growth.ts 里 plan 与 bodyOf 各恰一处,都来自 growth/grant-source.ts', () => {
    const src = readTextSync(path.join(ROOT, 'src/rsi/assemble-growth.ts'));
    expect(src.match(/\bplan: makeGrantPlan\(\{/g)).toHaveLength(1);
    expect(src.match(/\bbodyOf: makeBodySource\(/g)).toHaveLength(1);
    expect(src).not.toMatch(/\b(?:plan|bodyOf):\s*async\b/);
  });

  it('来源齐全 → 授予,canary.json 的正文与指纹取自来源', async () => {
    const w = await makeGrantRig();
    expect((await w.run()).denied).toEqual([]);
    expect(JSON.parse((await w.text()) as string)).toMatchObject({
      candidate_id: w.record.id,
      body: BODY_TEXT,
      background_fp: PAYLOAD_SHA.slice(0, 16),
      policy_fp: POLICY_FP,
      agents_inject: ['pi'],
    });
  });

  const MISSING: readonly (readonly [string, GrantRigOpts, string])[] = [
    [
      '准入条目',
      { planAdmitted: { doc: async () => ({ kind: 'absent' }) } },
      'grant_plan_unavailable',
    ],
    ['agent 版本', { planAdmitted: { agentVersion: async () => null } }, 'grant_plan_unavailable'],
    [
      'payload 指纹',
      { plan: { payload: async () => ({ kind: 'absent' }) } },
      'grant_plan_unavailable',
    ],
    ['策略指纹', { plan: { policyFp: async () => '' } }, 'grant_plan_unavailable'],
    ['注入正文', { head: async () => null }, 'body_unavailable'],
  ];
  for (const [name, o, code] of MISSING) {
    it(`缺${name} → ${code},canary.json 不存在、零提交`, async () => {
      const w = await makeGrantRig(o);
      const r = await w.run();
      expect(r.denied).toEqual([{ op: 'grant', code }]);
      expect(await w.text()).toBeNull();
      expect(w.commits()).toBe(0);
    });
  }
});

describe('makeGrantSinkPort(round.writeAdapter(grant) 包装)', () => {
  it('写成功后 gen 前进(旧 pass 全部失效);同 pass 再用 / 伪造 pass → refused 且 canary.json 字节不变', async () => {
    const w = await build();
    const m = await w.mint.mintGrant({ id: CID, content_sha256: SHA });
    const other = await w.mint.mintGrant({ id: CID, content_sha256: SHA });
    if (!m.ok || !other.ok) throw new Error('expected ok');
    const gen0 = w.round.gen();
    expect(await w.sink(GRANT, m.pass)).toEqual({ kind: 'written' });
    expect(w.round.gen()).toBeGreaterThan(gen0);
    const before = await w.readDoc();
    const again = await w.sink(GRANT, m.pass);
    expect(again.kind).toBe('refused');
    if (again.kind === 'refused') expect(again.reason).toMatch(/^growth_denied/);
    // 写之前铸的另一个 pass 在 gen 前进后也失效
    const stale = await w.sink(GRANT, other.pass);
    expect(stale.kind).toBe('refused');
    const forged = await w.sink(GRANT, { ...m.pass } as GrowthPass);
    expect(forged).toEqual({ kind: 'refused', reason: 'growth_denied' });
    expect(await w.readDoc()).toEqual(before);
  });

  it('拒绝不写:mint 之后出现外部否决 → refused,canary.json 不存在', async () => {
    const w = await build();
    const m = await w.mint.mintGrant({ id: CID, content_sha256: SHA });
    if (!m.ok) throw new Error('expected ok');
    w.knobs.veto = { vetoed: true, why: 'marker' };
    const r = await w.sink(GRANT, m.pass);
    expect(r.kind).toBe('refused');
    expect(await exists(w.canaryFile)).toBe(false);
  });
});

type Mutator = (w: W) => void;
/** 第三项 = 拒绝码(与 d2b/claim-ops 的读口拒绝表同码;外部否决类在 checkGrowthVeto 处报 stale:vetoed) */
const ED7: [string, Mutator, string][] = [
  [
    'AUTO_PAUSE',
    (w) => {
      w.knobs.paused = true;
    },
    'paused',
  ],
  [
    'diverged(flags)',
    (w) => {
      w.knobs.flags = true;
    },
    'flags',
  ],
  [
    'purge journal 在场',
    (w) => {
      w.knobs.purge = true;
    },
    'purge',
  ],
  [
    '暂停标记(B / U)',
    (w) => {
      w.knobs.veto = { vetoed: true, why: 'marker' };
    },
    'stale:vetoed',
  ],
  [
    '撤销凭据',
    (w) => {
      w.knobs.veto = { vetoed: true, why: 'credential' };
    },
    'stale:vetoed',
  ],
];

/** admission 入口:evaluate → 提交前复核(`recheck.admission`:purge / 外部否决 / requireGrowth);任一环节拒 = 被拒 */
async function admissionDenial(w: W): Promise<string | null> {
  const v = await evaluateGrowth(w.round, { op: 'admission' }, w.readers, STAGE_ALL);
  if (!isGrowthPass(v)) return v.code;
  try {
    await w.recheck.admission(v, {});
    return null;
  } catch (e) {
    if (e instanceof PreRenameDenied) return e.code;
    throw e;
  }
}

describe('ED7:四入口在 AUTO_PAUSE / diverged / purge / 暂停标记 / 撤销凭据 下全拒(对照:全绿世界四入口全放行)', () => {
  it('对照:全绿世界 grant 授予、shadow_to_canary claim 放行、admission 复核放行;deploy_inject 放行(先授予)', async () => {
    const g = await build();
    expect((await g.run()).granted).toEqual([CID]);
    const s = await build();
    s.store.put(rec('shadow', { id: SHADOW_ID, source_proposal: { ...SRC } }));
    expect(
      (await s.claim.claim('shadow_to_canary', { id: SHADOW_ID, content_sha256: SHA })).ok,
    ).toBe(true);
    expect(await admissionDenial(await build())).toBeNull();
    const d = await build();
    const m = await d.mint.mintGrant({ id: CID, content_sha256: SHA });
    if (!m.ok) throw new Error('expected ok');
    await d.sink(GRANT, m.pass);
    const rr = d.store.records.get(CID);
    if (rr === undefined) throw new Error('missing');
    expect((await d.deploy(rr, 'claude')).kind).toBe('injected');
  });

  for (const [name, mutate, code] of ED7) {
    it(`${name}:grant 入口拒(canary.json 不存在、零提交)`, async () => {
      const w = await build();
      mutate(w);
      const r = await w.run();
      expect(r.granted).toEqual([]);
      expect(r.denied).toHaveLength(1);
      expect(r.denied[0]).toEqual({ op: 'grant', code });
      expect(await exists(w.canaryFile)).toBe(false);
      expect(w.store.commits).toEqual([]);
    });

    it(`${name}:deploy_inject 入口拒(记录 deploy 仍 none、零提交)`, async () => {
      const w = await build();
      const m = await w.mint.mintGrant({ id: CID, content_sha256: SHA });
      if (!m.ok) throw new Error('expected ok');
      expect(await w.sink(GRANT, m.pass)).toEqual({ kind: 'written' });
      mutate(w);
      const rr = w.store.records.get(CID);
      if (rr === undefined) throw new Error('missing');
      const out = await w.deploy(rr, 'claude');
      expect(out).toEqual({ kind: 'denied', code });
      expect(deployOf(w)).toBe('none');
      expect(w.store.commits).toEqual([]);
    });

    it(`${name}:shadow_to_canary 入口拒(claim 不返回钩子)`, async () => {
      const w = await build();
      w.store.put(rec('shadow', { id: SHADOW_ID, source_proposal: { ...SRC } }));
      mutate(w);
      const c = await w.claim.claim('shadow_to_canary', { id: SHADOW_ID, content_sha256: SHA });
      expect(c).toEqual({ ok: false, code });
    });

    it(`${name}:admission 入口拒;且在 D2B 装配下 admission 恒 growth_unwired(不装配)`, async () => {
      const w = await build();
      mutate(w);
      expect(await admissionDenial(w)).toBe(code);
      const w2 = await build();
      expect(
        await evaluateGrowth(w2.round, { op: 'admission' }, w2.readers, D2B_GROWTH_STAGE),
      ).toEqual({ ok: false, code: 'growth_unwired' });
    });
  }
});
