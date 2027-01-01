/**
 * W10b M4c 步骤层:静音过的 `canary.json`(候选对应、`agents_inject` 为空)= 待授予;有任何一个会静音的原因在场时不重授,全部解除后重授。
 * 真静音阶梯(`runEnforceLadder` + `enforceMute`)、真标志步(`updateFlags`)、真授予子步、真汇点、真提交前复核、真否决读口(`readPauseDetail` / `externalVetoOf` 读真文件);
 * 假件只有准入来源、正文来源与权威记录库。整机路径见 `regrant-e2e.test.ts`。
 */
import * as path from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RSI_AUTO_PAUSE_REASONS, type RsiAutoPauseReason } from '../../../src/contracts/rsi.js';
import type { CanaryDoc } from '../../../src/contracts/rsi-personal.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import { remove, writeFile } from '../../../src/io/safe-fs.js';
import { externalVetoOf, readPauseDetail } from '../../../src/rsi/assemble-growth.js';
import { muteCanary, removeCanary } from '../../../src/rsi/canary/canary-mute.js';
import { CANARY_FILES } from '../../../src/rsi/canary/files.js';
import { makeBreakerMarkerPort, makeUserMarkerPort } from '../../../src/rsi/canary/pause-marker.js';
import { NO_PAUSE, enforceMute, type AutoPauseState } from '../../../src/rsi/personal/breaker.js';
import { canaryReadOf } from '../../../src/rsi/personal/growth/grant-step.js';
import { runEnforceLadder } from '../../../src/rsi/personal/stage/ladder.js';
import { markRoundUnsettled } from '../../../src/rsi/personal/stage/round.js';
import { updateFlags } from '../../../src/rsi/personal/steps/flag-update.js';
import { parseRsiStateDoc } from '../../../src/rsi/state.js';
import { REVOKE, T0, type CanaryWorld } from '../canary/w5-fixture.js';
import { baseState } from '../ro-fixture.js';
import { piFailed } from '../w10b-m3/fixture.js';
import {
  PAYLOAD_SHA,
  POLICY_FP,
  admDoc,
  makeGrantRig,
  type GrantRigOpts,
  type GrantWorld,
} from './fixture.js';

const now = (): Date => new Date(T0);
const held = { assertHeld: async (): Promise<void> => undefined };
const docOf = (t: string | null): CanaryDoc => JSON.parse(t as string) as CanaryDoc;
/** 整份文档去掉 `generation`(把它归一成 0) */
const sansGeneration = (t: string | null): CanaryDoc => ({ ...docOf(t), generation: 0 });

/** 盘上的停用事实;`state` = state.json 的状况 */
interface Facts {
  U: boolean;
  B: boolean;
  reasons: readonly RsiAutoPauseReason[];
  diverged: boolean;
  owner_changed: boolean;
  state: 'ok' | 'missing' | 'bad';
}
const CLEAR: Facts = {
  U: false,
  B: false,
  reasons: [],
  diverged: false,
  owner_changed: false,
  state: 'ok',
};
const anyCause = (f: Facts): boolean =>
  f.U || f.B || f.reasons.length > 0 || f.diverged || f.owner_changed || f.state !== 'ok';

async function putFacts(cw: CanaryWorld, f: Facts): Promise<void> {
  const at = (n: string): string => path.join(cw.rsi, n);
  const set = (n: string, text: string | null): Promise<void> =>
    text === null ? remove(cw.io, at(n)) : writeFile(cw.io, at(n), text, { mode: 0o600 });
  await set(CANARY_FILES.pause, f.U ? '' : null);
  await set(CANARY_FILES.pauseBreaker, f.B ? '' : null);
  const auto_pause = {
    reasons: f.reasons,
    diverged: f.diverged,
    owner_changed: f.owner_changed,
  };
  const text = { ok: JSON.stringify(baseState({ auto_pause })), bad: '{}', missing: null };
  await set('state.json', text[f.state]);
}

/** 一轮里的静音侧:S0 阶梯,再加 S1 的标志步(标志没有变化);用的都是生产函数 */
async function muteSide(cw: CanaryWorld): Promise<void> {
  const file = path.join(cw.rsi, 'state.json');
  const kind = async () => {
    if (!(await exists(file))) return 'missing' as const;
    return parseRsiStateDoc(Buffer.from(await readText(file))).kind === 'ok' ? 'valid' : 'schema';
  };
  const read = async (): Promise<AutoPauseState> => {
    const k = await kind();
    if (k === 'missing') return NO_PAUSE;
    if (k === 'schema') throw new Error('state_invalid');
    return (JSON.parse(await readText(file)) as { auto_pause: AutoPauseState }).auto_pause;
  };
  const state = {
    read,
    write: async (s: AutoPauseState) =>
      writeFile(cw.io, file, JSON.stringify(baseState({ auto_pause: s })), { mode: 0o600 }),
  };
  const mute = () => muteCanary({ io: cw.io, rsiDir: cw.rsi, locks: { rsi: held } });
  await runEnforceLadder({
    muteCanary: mute,
    removeCanary: async () => (
      await removeCanary({ io: cw.io, rsiDir: cw.rsi, locks: { rsi: held } }),
      true
    ),
    ensureBreakerMarker: async () => {
      throw new Error('前提:阶梯走不到第三级');
    },
    assertHeld: held.assertHeld,
    stateKind: kind,
    enforceFull: () =>
      enforceMute({
        state,
        canary: { mute },
        marker: {
          breaker: makeBreakerMarkerPort(cw.io, cw.rsi, now),
          user: makeUserMarkerPort(cw.io, cw.rsi, now),
        },
        phase: 2,
      }),
  });
  await updateFlags(
    {
      ...state,
      present: () => exists(file),
      mute: async () => ((await mute()) ? 'muted' : 'nothing'),
    },
    {},
  );
}

/** 增长闸的暂停事实与外部否决:与生产装配同一对读口 */
function pauseSources(cw: CanaryWorld): NonNullable<GrantRigOpts['sources']> {
  const ctx = { sctx: { io: cw.io } } as never;
  return {
    state: async () => {
      const p = await readPauseDetail(ctx);
      return { valid: p.valid, paused: p.marker || p.autoPause, flags: p.flags };
    },
    externalVeto: externalVetoOf(ctx),
  };
}

/** 已授予过一次的世界 */
async function granted() {
  const first = await makeGrantRig();
  await putFacts(first.world.cw, CLEAR);
  const r = await first.run();
  const text = await first.text();
  expect(r.denied, '前提:第一次授予成功').toEqual([]);
  expect(docOf(text)).toMatchObject({ agents_inject: ['pi'], generation: 1 });
  return { first, text, commits: first.commits(), on: first.world };
}
/** 同一世界的下一轮:静音侧先跑,再跑授予子步 */
async function nextRound(on: GrantWorld, o: GrantRigOpts = {}) {
  await muteSide(on.cw);
  const rig = await makeGrantRig({
    ...o,
    on,
    sources: { ...pauseSources(on.cw), ...o.sources },
  });
  return { ...(await rig.run()), text: await rig.text() };
}
const MUTED = { agents_inject: [], p_by_agent: {}, generation: 2 };
const NEW_POLICY = 'd'.repeat(64);

describe('静音之后重授', () => {
  it('regrant_after_clear:静音 → 解除 → 重授:除 generation 外整份文档与暂停前相同;记录已是 injected,不再提交;之后的健康轮不动文件', async () => {
    const g = await granted();
    await putFacts(g.on.cw, { ...CLEAR, U: true });
    for (let i = 0; i < 3; i++) {
      const r = await nextRound(g.on);
      expect(r.granted).toEqual([]);
      expect(docOf(r.text)).toMatchObject(MUTED);
    }
    await putFacts(g.on.cw, CLEAR);
    const back = await nextRound(g.on);
    expect(back.denied).toEqual([]);
    expect(back.granted).toEqual([g.first.record.id]);
    expect(back.deployed).toEqual([]);
    expect(sansGeneration(back.text)).toEqual(sansGeneration(g.text));
    expect(docOf(back.text).generation).toBe(3);
    expect(g.first.commits(), '没有第二次 deploy_inject 提交').toBe(g.commits);
    for (let i = 0; i < 3; i++) {
      const h = await nextRound(g.on);
      expect(h.granted).toEqual([]);
      expect(h.text).toBe(back.text);
    }
  });

  it('grant_refuses_empty_agents:授予输入里没有任何 agent → 汇点拒绝,文件不出现 / 逐字节不变', async () => {
    const fresh = await makeGrantRig();
    const empty = { agents_inject: [], p_by_agent: {} };
    const refused = { kind: 'refused', reason: 'doc_invalid:agents_empty' };
    expect(await fresh.sink(empty)).toEqual(refused);
    expect(await fresh.text()).toBeNull();
    expect(await fresh.sink({}), '对照:同一输入带上 agent 就写得下去').toEqual({
      kind: 'written',
    });
    const before = await fresh.text();
    expect(await (await makeGrantRig({ on: fresh.world })).sink(empty)).toEqual(refused);
    expect(await fresh.text()).toBe(before);
  });

  it('regrant_needs_admission:暂停期间失去准入 → 解除后拒 admission,文件保持静音', async () => {
    const g = await granted();
    await putFacts(g.on.cw, { ...CLEAR, U: true });
    await nextRound(g.on);
    await putFacts(g.on.cw, CLEAR);
    const lost = { doc: async () => ({ kind: 'ok' as const, value: admDoc(piFailed()) }) };
    const r = await nextRound(g.on, { g11: lost, planAdmitted: lost });
    expect(r.denied).toEqual([{ op: 'grant', code: 'admission' }]);
    expect(docOf(r.text)).toMatchObject(MUTED);
    // 两处准入来源各自都够拦:只有授予输入那一份失效时,拿不到授予计划
    const planOnly = await nextRound(g.on, { planAdmitted: lost });
    expect(planOnly.denied).toEqual([{ op: 'grant', code: 'grant_plan_unavailable' }]);
    expect(docOf(planOnly.text)).toMatchObject(MUTED);
  });

  it('regrant_revoked:暂停期间撤销凭据落盘 → 解除后不重授', async () => {
    const g = await granted();
    await putFacts(g.on.cw, { ...CLEAR, U: true });
    await nextRound(g.on);
    await putFacts(g.on.cw, CLEAR);
    const { id, content_sha256 } = g.first.record;
    const r = await nextRound(g.on, { revocations: () => [REVOKE(id, content_sha256)] });
    expect(r.denied).toEqual([{ op: 'grant', code: 'revoked' }]);
    expect(docOf(r.text)).toMatchObject(MUTED);
  });
});

/** 静音原因 → 否决项。这张表是盘上事实(S0 / S2R / 扫尾 / 兜底 / 标志步据此静音);期望的拒绝码手写 */
const ON_DISK: readonly (readonly [string, Partial<Facts>, string])[] = [
  ['用户暂停标记', { U: true }, 'paused'],
  ['熔断标记', { B: true }, 'paused'],
  ...RSI_AUTO_PAUSE_REASONS.map(
    (r) => [`熔断原因 ${r}`, { reasons: [r] }, 'paused'] as [string, Partial<Facts>, string],
  ),
  ['仓库分叉', { diverged: true }, 'flags'],
  ['属主变化', { owner_changed: true }, 'flags'],
  ['state.json 缺失', { state: 'missing' }, 'state_invalid'],
  ['state.json 不合规', { state: 'bad' }, 'state_invalid'],
];

describe('每个静音原因都否决授予', () => {
  for (const [name, over, code] of ON_DISK) {
    it(`mute_cause_vetoes:${name} → 静音;铸 pass 拒 ${code};只剩提交前复核时也拒;解除后重授`, async () => {
      const g = await granted();
      await putFacts(g.on.cw, { ...CLEAR, ...over });
      const a = await nextRound(g.on);
      expect(docOf(a.text), '前提:确实被静音').toMatchObject(MUTED);
      expect(a.denied).toEqual([{ op: 'grant', code }]);
      // 铸 pass 之前看到的全是「一切正常」,之后才读到真实情况:提交前复核单独也拦得住
      let minted = false;
      const veto = externalVetoOf({ sctx: { io: g.on.cw.io } } as never);
      const b = await nextRound(g.on, {
        sources: {
          state: async () => ({ valid: true, paused: false, flags: false }),
          externalVeto: async () => (minted ? veto() : { vetoed: false }),
        },
        plan: {
          payload: async () => ((minted = true), { kind: 'ok', sha256: PAYLOAD_SHA }),
        },
      });
      expect(b.denied).toEqual([{ op: 'grant', code: 'growth_denied:stale:vetoed' }]);
      expect(b.text).toBe(a.text);
      await putFacts(g.on.cw, CLEAR);
      const back = await nextRound(g.on);
      expect(back.denied).toEqual([]);
      expect(sansGeneration(back.text)).toEqual(sansGeneration(g.text));
    });
  }

  /** 不落在标记 / state.json 里的静音:来源查不实(S2P)、标志写失败(S1)、写结果不明(熔断写到一半) */
  const IN_ROUND: readonly (readonly [string, GrantRigOpts, string])[] = [
    [
      '来源查不实',
      { sources: { candidateTaint: async () => 'unknown' as const } },
      'source_unknown',
    ],
    [
      '恢复没有完成',
      { sources: { barrier: async () => ({ ok: false, code: 'recovery_incomplete' }) } },
      'recovery_incomplete',
    ],
    ['本轮 S0 有安全故障', { sources: { s0Clean: false } }, 'safety_fault'],
    [
      '熔断写到一半(写结果不明)',
      { prepare: (r) => markRoundUnsettled(r, 'write_outcome_unknown:trip') },
      'unsettled',
    ],
  ];
  for (const [name, o, code] of IN_ROUND) {
    it(`mute_cause_in_round:${name} → 拒 ${code};下一轮没有它了就重授`, async () => {
      const g = await granted();
      await muteCanary({ io: g.on.cw.io, rsiDir: g.on.cw.rsi, locks: { rsi: held } });
      const r = await nextRound(g.on, o);
      expect(r.denied).toEqual([{ op: 'grant', code }]);
      expect(docOf(r.text)).toMatchObject(MUTED);
      const back = await nextRound(g.on);
      expect(back.denied).toEqual([]);
      expect(sansGeneration(back.text)).toEqual(sansGeneration(g.text));
    });
  }
});

describe('策略指纹变化之后重授', () => {
  const policyFp = async (): Promise<string> => NEW_POLICY;
  const unconfirmed = {
    config: async () => ({ trusted: true, autoEnabled: true, confirmed: false }),
  };

  it('regrant_after_policy_change:策略变了且已确认 → 重授,只有 policy_fp 与 generation 变;记录已是 injected,不再提交;之后的健康轮不动文件', async () => {
    const g = await granted();
    const back = await nextRound(g.on, { policyFp });
    expect(back.denied).toEqual([]);
    expect(back.granted).toEqual([g.first.record.id]);
    expect(back.deployed).toEqual([]);
    expect(docOf(back.text)).toEqual({
      ...docOf(g.text),
      policy_fp: NEW_POLICY,
      generation: 2,
    });
    expect(g.first.commits(), '没有第二次 deploy_inject 提交').toBe(g.commits);
    for (let i = 0; i < 3; i++) {
      const h = await nextRound(g.on, { policyFp });
      expect(h).toMatchObject({ granted: [], deployed: [], denied: [] });
      expect(h.text).toBe(back.text);
    }
  });

  it('policy_unconfirmed:策略变了而没有确认 → 每轮都拒 config,文件逐字节不变;确认后重授', async () => {
    const g = await granted();
    for (let i = 0; i < 3; i++) {
      const r = await nextRound(g.on, { policyFp, sources: unconfirmed });
      expect(r.denied).toEqual([{ op: 'grant', code: 'config' }]);
      expect(r.text).toBe(g.text);
    }
    const back = await nextRound(g.on, { policyFp });
    expect(docOf(back.text)).toMatchObject({ policy_fp: NEW_POLICY, generation: 2 });
  });

  it.each<readonly [string, () => Promise<string>]>([
    ['空串', async () => ''],
    ['不成形', async () => 'not-a-fingerprint'],
    ['抛错', () => Promise.reject(new Error('eio'))],
  ])(
    'policy_fp_unknown:现算的指纹%s → 拒 canary_unreadable;已授予、已静音、还没有文件三种都不写',
    async (_, unknown) => {
      const refused = {
        granted: [],
        deployed: [],
        denied: [{ op: 'grant', code: 'canary_unreadable' }],
      };
      const g = await granted();
      // 授予输入那一份仍算得出:只有「是否已授予」的判断在拦
      const o: GrantRigOpts = { policyFp: unknown, plan: { policyFp: async () => POLICY_FP } };
      const r = await nextRound(g.on, o);
      expect(r).toMatchObject(refused);
      expect(r.text).toBe(g.text);
      await muteCanary({ io: g.on.cw.io, rsiDir: g.on.cw.rsi, locks: { rsi: held } });
      const m = await nextRound(g.on, o);
      expect(m).toMatchObject(refused);
      expect(docOf(m.text)).toMatchObject(MUTED);

      const fresh = await makeGrantRig(o);
      expect(await fresh.run()).toMatchObject(refused);
      expect(await fresh.text()).toBeNull();
    },
  );

  it('policy_fp_sources_disagree:写进文件的指纹与现算的不同 → 本轮不注入(不提交 deploy_inject)', async () => {
    const rig = await makeGrantRig({ policyFp, plan: { policyFp: async () => POLICY_FP } });
    const r = await rig.run();
    expect(r.deployed).toEqual([]);
    expect(r.denied).toEqual([{ op: 'deploy_inject', code: 'canary_not_matching_after_grant' }]);
    expect(rig.commits()).toBe(0);
  });
});

describe('单个读口', () => {
  it('canary_read_of:只有 id、sha、策略指纹都对应且 agents 非空才是已授予;文件或指纹读不出都不当成待授予', () => {
    const cand = { id: 'c1', content_sha256: 'a'.repeat(64) };
    const value = {
      candidate_id: cand.id,
      content_sha256: cand.content_sha256,
      policy_fp: POLICY_FP,
    };
    const agents: CanaryDoc['agents_inject'] = ['pi'];
    const ok = (over: Partial<typeof value>, agents_inject = agents, now = POLICY_FP) =>
      canaryReadOf({ kind: 'ok', value: { ...value, ...over, agents_inject } }, cand, now);
    expect(ok({})).toEqual({ kind: 'match', agents });
    expect(ok({ candidate_id: 'c2' }), 'id 不对应').toEqual({ kind: 'none' });
    expect(ok({ content_sha256: 'b'.repeat(64) }), 'sha 不对应').toEqual({ kind: 'none' });
    expect(ok({}, []), '已静音').toEqual({ kind: 'none' });
    expect(ok({ policy_fp: NEW_POLICY }), '策略变了').toEqual({ kind: 'none' });
    expect(canaryReadOf({ kind: 'absent' }, cand, POLICY_FP)).toEqual({ kind: 'none' });
    expect(canaryReadOf({ kind: 'unreadable' }, cand, POLICY_FP)).toEqual({ kind: 'unreadable' });
    for (const bad of ['', 'c'.repeat(63), 'C'.repeat(64), `${POLICY_FP}\n`]) {
      // 连文件里的值与它逐字相等时也不算已授予
      expect(ok({ policy_fp: bad }, agents, bad), JSON.stringify(bad)).toEqual({
        kind: 'unreadable',
      });
      expect(ok({}, [], bad), '已静音').toEqual({ kind: 'unreadable' });
      expect(canaryReadOf({ kind: 'absent' }, cand, bad)).toEqual({ kind: 'unreadable' });
    }
  });

  it('canary_unreadable_not_regranted:canary.json 读不出 → 拒 canary_unreadable,文件逐字节不变', async () => {
    const g = await granted();
    await writeFile(g.on.cw.io, path.join(g.on.cw.rsi, CANARY_FILES.canary), '{', { mode: 0o600 });
    const rig = await makeGrantRig({ on: g.on, sources: pauseSources(g.on.cw) });
    const r = await rig.run();
    expect(r.denied).toEqual([{ op: 'grant', code: 'canary_unreadable' }]);
    expect(r.granted).toEqual([]);
    expect(await rig.text()).toBe('{');
  });

  // 静音阶梯会顺手补上熔断标记,盖住「只有熔断码」这一种;这里不跑阶梯,逐个事实单独看读口
  it.each<readonly [string, Partial<Facts>, object]>([
    ['什么都没有', {}, {}],
    ['只有用户标记', { U: true }, { marker: true }],
    ['只有熔断标记', { B: true }, { marker: true }],
    ['只有熔断码', { reasons: ['user_vetoes'] }, { autoPause: true }],
    ['只有分叉', { diverged: true }, { flags: true }],
    ['只有属主变化', { owner_changed: true }, { flags: true }],
  ])('pause_detail:%s', async (_, over, want) => {
    const g = await granted();
    await putFacts(g.on.cw, { ...CLEAR, ...over });
    const ctx = { sctx: { io: g.on.cw.io } } as never;
    const none = { valid: true, marker: false, autoPause: false, flags: false };
    expect(await readPauseDetail(ctx)).toEqual({ ...none, ...want });
  });
});

describe('任意序列', () => {
  const facts: fc.Arbitrary<Facts> = fc.oneof(
    fc.constant(CLEAR),
    fc.record({
      U: fc.boolean(),
      B: fc.boolean(),
      reasons: fc.uniqueArray(fc.constantFrom(...RSI_AUTO_PAUSE_REASONS), { maxLength: 2 }),
      diverged: fc.boolean(),
      owner_changed: fc.boolean(),
      state: fc.constantFrom('ok', 'ok', 'ok', 'missing', 'bad'),
    }),
  );
  const step = fc.record({ facts, admitted: fc.boolean() });

  it('property: 有任一否决原因在场时 agents_inject 不会由空变非空;全部解除且准入有效时恢复成暂停前的内容', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 6 }), async (steps) => {
        const g = await granted();
        let prev = g.text;
        const lost = { doc: async () => ({ kind: 'ok' as const, value: admDoc(piFailed()) }) };
        for (const s of steps) {
          await putFacts(g.on.cw, s.facts);
          const r = await nextRound(g.on, s.admitted ? {} : { g11: lost, planAdmitted: lost });
          const was = docOf(prev);
          const is = docOf(r.text);
          expect(is.generation).toBeGreaterThanOrEqual(was.generation);
          if (anyCause(s.facts)) {
            expect(is.agents_inject).toEqual([]);
            expect(r.granted).toEqual([]);
            expect(is.generation).toBe(was.generation + (was.agents_inject.length > 0 ? 1 : 0));
          } else if (!s.admitted) {
            expect(r.text, '失去准入:不重授,也不由授予子步撤掉已有的注入').toBe(prev);
          } else if (was.agents_inject.length > 0) {
            expect(r.text, '健康轮不动文件').toBe(prev);
          } else {
            expect(is.generation).toBe(was.generation + 1);
          }
          prev = r.text;
        }
        await putFacts(g.on.cw, CLEAR);
        const back = await nextRound(g.on);
        expect(back.denied).toEqual([]);
        expect(sansGeneration(back.text)).toEqual(sansGeneration(g.text));
      }),
      { numRuns: 30 },
    );
  });

  type PolicyOp =
    | { readonly op: 'policy'; readonly to: number }
    | { readonly op: 'confirm' }
    | { readonly op: 'pause'; readonly facts: Facts }
    | { readonly op: 'resume' };
  const FPS = [POLICY_FP, NEW_POLICY, 'e'.repeat(64)] as const;
  const policyOp: fc.Arbitrary<PolicyOp> = fc.oneof(
    fc.record({ op: fc.constant('policy' as const), to: fc.nat(FPS.length - 1) }),
    fc.record({ op: fc.constant('confirm' as const) }),
    fc.record({ op: fc.constant('pause' as const), facts }),
    fc.record({ op: fc.constant('resume' as const) }),
  );

  it('property: 任意「改策略 / 确认 / 暂停 / 解除」序列:未确认或有停用原因时 agents_inject 不会由空变非空,policy_fp 只在已确认且没有停用原因时变', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(policyOp, { minLength: 1, maxLength: 8 }), async (ops) => {
        const g = await granted();
        let prev = g.text;
        let policy = 0;
        let confirmedFor = 0;
        let now = CLEAR;
        const round = () =>
          nextRound(g.on, {
            policyFp: async () => FPS[policy] as string,
            sources: {
              config: async () => ({
                trusted: true,
                autoEnabled: true,
                confirmed: confirmedFor === policy,
              }),
            },
          });
        for (const o of ops) {
          if (o.op === 'policy') policy = o.to;
          else if (o.op === 'confirm') confirmedFor = policy;
          else now = o.op === 'pause' ? o.facts : CLEAR;
          await putFacts(g.on.cw, now);
          const r = await round();
          const was = docOf(prev);
          const is = docOf(r.text);
          const injecting = was.agents_inject.length > 0;
          if (anyCause(now)) {
            expect(is).toEqual(
              injecting
                ? { ...was, agents_inject: [], p_by_agent: {}, generation: was.generation + 1 }
                : was,
            );
          } else if (confirmedFor !== policy) {
            expect(r.text, '未确认:一个字节都不动').toBe(prev);
          } else if (injecting && was.policy_fp === FPS[policy]) {
            expect(r.text, '健康轮不动文件').toBe(prev);
          } else {
            expect(is).toEqual({
              ...docOf(g.text),
              policy_fp: FPS[policy],
              generation: was.generation + 1,
            });
          }
          prev = r.text;
        }
        expect(g.first.commits(), '整个序列没有第二次 deploy_inject 提交').toBe(g.commits);
      }),
      { numRuns: 40 },
    );
  });
});
