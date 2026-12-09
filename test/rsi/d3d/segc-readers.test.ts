/**
 * D3d Seg C:classifier / policy / gate-context(existing / budget / replay / pass2Clean / failureTriggerHits)生产读适配器。期望值手写;来源是假件,假件遵守同一契约(读失败 = 抛错,不返回放行默认值)。
 */
import { describe, expect, it } from 'vitest';
import type { RsiAutoConfig } from '../../../src/rsi/auto-config.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import {
  makeBudgetCollector,
  footprintOf,
} from '../../../src/rsi/personal/facts/budget-collector.js';
import { makeSignalClassifier } from '../../../src/rsi/personal/facts/classifier-reader.js';
import { makeExistingCollector } from '../../../src/rsi/personal/facts/existing-collector.js';
import {
  makeGateContextReader,
  replaySinceIso,
} from '../../../src/rsi/personal/facts/gate-context-reader.js';
import { makePolicyReader } from '../../../src/rsi/personal/facts/policy-reader.js';
import { countShadow } from '../../../src/rsi/personal/shadow-count.js';
import { PitfallUnwiredError } from '../../../src/rsi/personal/gate-types.js';
import { runGates, validatedQuotaTargets } from '../../../src/rsi/personal/gates.js';
import { NOW, draftOf, goodFacts, toolSignal } from '../personal/w3-fixture.js';

const sig = toolSignal(1, '2026-11-01', 1);

describe('classifier 读适配器', () => {
  const mk = (c: unknown) => makeSignalClassifier({ classifyKey: async () => c as 'P' });
  it('P / X / U 映射', async () => {
    expect(await mk('P').classify(sig)).toEqual({ excluded: false, attribution: 'collecting' });
    expect(await mk('X').classify(sig)).toEqual({ excluded: true, attribution: 'other' });
    expect(await mk('U').classify(sig)).toEqual({ excluded: false, attribution: 'unknown' });
  });
  it('classifier_unknown_class_throws:P/X/U 以外 → 抛,不当作任何一类', async () => {
    await expect(mk('Z').classify(sig)).rejects.toThrow('bad_class');
  });
  it('读失败与失锁原样抛(不包裹)', async () => {
    const lock = new RsiLockError('internal');
    const c = makeSignalClassifier({
      classifyKey: async () => {
        throw lock;
      },
    });
    await expect(c.classify(sig)).rejects.toBe(lock);
  });
  it('用 project_key 分类', async () => {
    const seen: string[] = [];
    await makeSignalClassifier({
      classifyKey: async (k) => {
        seen.push(k);
        return 'P';
      },
    }).classify(sig);
    expect(seen).toEqual(['proj']);
  });
});

describe('policy 读适配器', () => {
  const ok = (enabled: boolean): RsiAutoConfig => ({
    status: 'ok',
    enabled,
    profile: 'medium',
    profile_effective: 'lite',
    exec: 'off',
  });
  it('ok ∧ enabled ∧ confirmed → 全真', async () => {
    const r = makePolicyReader({ autoConfig: () => ok(true), confirmed: async () => true });
    expect(await r.read()).toEqual({ config_valid: true, enabled: true, authorized: true });
  });
  it('invalid / absent → config_valid 假且 enabled 假', async () => {
    for (const status of ['invalid', 'absent'] as const) {
      const r = makePolicyReader({ autoConfig: () => ({ status }), confirmed: async () => true });
      expect(await r.read()).toEqual({ config_valid: false, enabled: false, authorized: true });
    }
  });
  it('enabled 假 / 未确认各自为假', async () => {
    const r = makePolicyReader({ autoConfig: () => ok(false), confirmed: async () => false });
    expect(await r.read()).toEqual({ config_valid: true, enabled: false, authorized: false });
  });
  it('policy_flags_independent(R8-4):enabled 与 confirmed 的四种交叉各自独立映射到 enabled / authorized(不是互相接错)', async () => {
    for (const [enabled, confirmed] of [
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      const r = makePolicyReader({
        autoConfig: () => ok(enabled),
        confirmed: async () => confirmed,
      });
      expect(await r.read(), `enabled=${enabled} confirmed=${confirmed}`).toEqual({
        config_valid: true,
        enabled,
        authorized: confirmed,
      });
    }
  });
  it('policy_confirmed_non_boolean_throws;读失败抛', async () => {
    await expect(
      makePolicyReader({
        autoConfig: () => ok(true),
        confirmed: async () => 'yes' as unknown as boolean,
      }).read(),
    ).rejects.toThrow();
    await expect(
      makePolicyReader({
        autoConfig: () => ok(true),
        confirmed: async () => {
          throw new Error('io');
        },
      }).read(),
    ).rejects.toThrow('io');
  });
});

describe('existing 收集器', () => {
  const row = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    title: id,
    layer: 'core',
    do: `do ${id}`,
    why: `why ${id}`,
    strength: 'should',
    org: false,
    ...over,
  });
  const src = (rows: unknown[], over: Record<string, unknown> = {}) => ({
    kitAtoms: async () => rows as never,
    frameworkSkillIds: async () => ['agent-kit-rsi', 'commit-checklist'],
    stableCandidates: async () => [],
    indexProjectNames: async () => ['zeta', 'alpha'],
    excludeNames: () => ['alpha', 'secret'],
    ...over,
  });
  it('枚举:安全类 = must;框架 id = 框架技能 ∪ 预置 ∪ org;项目名去重排序', async () => {
    const e = await makeExistingCollector(
      src([row('a', { strength: 'must' }), row('b', { org: true }), row('c')]),
    )();
    expect([...e.safetyAtomIds]).toEqual(['a']);
    expect([...e.frameworkIds].sort()).toEqual(['agent-kit-rsi', 'b', 'commit-checklist']);
    expect(e.atoms.map((a) => a.id)).toEqual(['a', 'b', 'c']);
    expect(e.projectNames).toEqual(['alpha', 'secret', 'zeta']);
    expect('presets' in e).toBe(false);
  });
  it('空库 = 算出来的空集合', async () => {
    const e = await makeExistingCollector(
      src([], { indexProjectNames: async () => [], excludeNames: () => [] }),
    )();
    expect(e.atoms).toEqual([]);
    expect(e.projectNames).toEqual([]);
  });
  it('existing_duplicate_id_throws;形状不对抛', async () => {
    await expect(makeExistingCollector(src([row('a'), row('a')]))()).rejects.toThrow(
      'duplicate_atom_id',
    );
    await expect(makeExistingCollector(src([row('a', { do: 1 })]))()).rejects.toThrow('atom_shape');
    await expect(
      makeExistingCollector(
        src([], { stableCandidates: async () => [{ id: '', do: '', why: '' }] }),
      )(),
    ).rejects.toThrow('stable_shape');
  });
  it('existing_duplicate_stable_id_throws(R3-3):稳定候选同 id 出现两次 → 抛;单条对照成功', async () => {
    const one = { id: 's1', do: 'd', why: 'w' };
    const ok = await makeExistingCollector(src([], { stableCandidates: async () => [one] }))();
    expect(ok.stableCandidates.map((t) => t.id)).toEqual(['s1']);
    await expect(
      makeExistingCollector(src([], { stableCandidates: async () => [one, { ...one }] }))(),
    ).rejects.toThrow('duplicate_stable_id');
  });
  it('来源读失败原样抛,不返回空集合', async () => {
    const lock = new RsiLockError('internal');
    await expect(
      makeExistingCollector(
        src([], {
          kitAtoms: async () => {
            throw lock;
          },
        }),
      )(),
    ).rejects.toBe(lock);
  });
});

describe('budget 收集器', () => {
  const levels = (l: string = 'ok') => [
    { target: 'claude', level: l },
    { target: 'pi', level: 'ok' },
    { target: 'codex', level: 'ok' },
  ];
  const mk = (over: Record<string, unknown> = {}) =>
    makeBudgetCollector({
      profile: async () => 'medium',
      renderLevels: async () => levels() as never,
      residents: async () => [],
      ...over,
    });
  const draft = draftOf();
  it('空家目录:used 全 0(算出来的),add = footprint,单位 / 总量由固定表派生', async () => {
    const b = await mk()(draft);
    const f = footprintOf({
      title: draft.atom.fm.title,
      do: draft.atom.body.do,
      why: draft.atom.body.why,
      verify: draft.atom.body.verify,
    });
    expect(b.targets).toEqual([
      {
        target: 'claude',
        unit: 'lines',
        total: 200,
        used: { rule: 0, pitfall: 0, skill: 0 },
        add: f.lines,
      },
      {
        target: 'pi',
        unit: 'bytes',
        total: 16384,
        used: { rule: 0, pitfall: 0, skill: 0 },
        add: f.bytes,
      },
      {
        target: 'codex',
        unit: 'bytes',
        total: 16384,
        used: { rule: 0, pitfall: 0, skill: 0 },
        add: f.bytes,
      },
    ]);
    expect(b).toMatchObject({ renderLevelOk: true, profile: 'medium', pairedRetirement: false });
    expect(() => validatedQuotaTargets(b.targets)).not.toThrow();
  });
  it('footprint_hand_computed:独立手算的行数 / UTF-8 字节数(多行、非 ASCII、已带结尾换行、空段)', async () => {
    // 手算(规则:每段补一个结尾换行再计;已带 \n 的不重复补):
    //  title 'ab' → 1 行 / 2+1=3 字节;do 'x\ny' → 2 行 / 3+1=4;why '理由' → 1 行 / 6+1=7(每个汉字 3 字节);
    //  verify 'ok\n' → 1 行 / 3(已带换行,不补)。合计 5 行 / 17 字节。
    expect(footprintOf({ title: 'ab', do: 'x\ny', why: '理由', verify: 'ok\n' })).toEqual({
      lines: 5,
      bytes: 17,
    });
    // 空段:'' 补换行后算 1 行 / 1 字节(四段全空 = 4 行 / 4 字节)
    expect(footprintOf({ title: '', do: '', why: '', verify: '' })).toEqual({ lines: 4, bytes: 4 });
    // 经收集器:add 取手算常量(不经 footprintOf)
    const hand = {
      ...draft,
      atom: {
        ...draft.atom,
        fm: { ...draft.atom.fm, title: 'ab' },
        body: { ...draft.atom.body, do: 'x\ny', why: '理由', verify: 'ok\n' },
      },
    } as typeof draft;
    const b = await mk()(hand);
    expect(b.targets.map((t) => [t.target, t.add])).toEqual([
      ['claude', 5],
      ['pi', 17],
      ['codex', 17],
    ]);
  });
  it('常驻自动原子按分类、按目标单位累加(期望值手算:t / a\nb / w / v = 1+2+1+1 = 5 行,2+4+2+2 = 10 字节;两条 = 10 行 / 20 字节)', async () => {
    const r = { category: 'pitfall', title: 't', do: 'a\nb', why: 'w', verify: 'v' } as const;
    const b = await mk({ residents: async () => [r, r] })(draft);
    expect(b.targets[0]).toMatchObject({ used: { rule: 0, pitfall: 10, skill: 0 } });
    expect(b.targets[1]).toMatchObject({ used: { rule: 0, pitfall: 20, skill: 0 } });
  });
  it('level 非 ok → renderLevelOk 假;缺 / 多 / 重复目标 → 抛', async () => {
    expect(
      (await mk({ renderLevels: async () => levels('near') as never })(draft)).renderLevelOk,
    ).toBe(false);
    for (const bad of [
      [
        { target: 'claude', level: 'ok' },
        { target: 'pi', level: 'ok' },
      ],
      [...levels(), { target: 'x', level: 'ok' }],
      [...levels(), { target: 'pi', level: 'ok' }],
    ]) {
      await expect(mk({ renderLevels: async () => bad as never })(draft)).rejects.toThrow();
    }
  });
  it('budget_bad_profile_or_category_throws', async () => {
    await expect(mk({ profile: async () => 'x' as never })(draft)).rejects.toThrow('profile');
    await expect(
      mk({
        residents: async () => [{ category: 'x', title: '', do: '', why: '', verify: '' }] as never,
      })(draft),
    ).rejects.toThrow('resident_category');
  });
  it('常驻占用逼近配额 → 闸 g5_quota(pairedRetirement 恒假)', async () => {
    const big = {
      category: 'rule',
      title: 't',
      do: 'x'.repeat(1700),
      why: 'w',
      verify: 'v',
    } as const;
    const b = await mk({ residents: async () => [big, big] })(draft);
    expect(runGates({ ...goodFacts(draft), budget: b })).toMatchObject({ kind: 'red', gate: 'g5' });
  });
});

describe('gate-context 组合', () => {
  const base = {
    existing: async () => ({
      atoms: [],
      stableCandidates: [],
      frameworkIds: new Set<string>(),
      safetyAtomIds: new Set<string>(),
      projectNames: [],
    }),
    budget: async () => {
      throw new Error('unused');
    },
    observer: {
      observe: async () => ({ sessions: [], signals: [] }),
    },
    pass2: async () => ({ clean: true }),
    now: () => NOW,
  };
  it('failureTriggerHits 恒抛 PitfallUnwiredError(闸对 pitfall 给确定性红 pitfall_unwired;W0-40 第 14 条,见 pitfall-unwired.test.ts)', async () => {
    await expect(makeGateContextReader(base).failureTriggerHits('x')).rejects.toBeInstanceOf(
      PitfallUnwiredError,
    );
  });
  it('replay_window_is_30_utc_days_inclusive_today', () => {
    expect(replaySinceIso(NOW)).toBe('2026-10-12T00:00:00.000Z');
  });
  it('replay:窗口起点传给观测端口,命中 / 总会话数取 countShadow', async () => {
    const asked: string[] = [];
    const sessions = [1, 2, 3, 4].map((n) => ({
      session_ref: `s_${n.toString(16).padStart(16, '0')}`,
      ts: '2026-11-01T00:00:00Z',
    }));
    const signals = [1, 2].map((n) => ({
      ...toolSignal(n, '2026-11-01', n),
      tool_name: 'Bash',
      tool_error_class: 'not_found',
    }));
    const r = makeGateContextReader({
      ...base,
      observer: {
        observe: async (since: string) => {
          asked.push(since);
          return { sessions, signals: signals as never };
        },
      },
    });
    const out = await r.replay({ kind: 'tool', tool_name: 'Bash' } as never);
    // 观测端口的下界是严格大于:传起点前 1 毫秒,恰为起点 00:00:00.000Z 的会话才入窗(手写常量)
    expect(asked).toEqual(['2026-10-11T23:59:59.999Z']);
    expect(out.totalSessions).toBe(4);
    const expected = countShadow({ kind: 'tool', tool_name: 'Bash' } as never, {
      sessions,
      signals: signals as never,
    });
    expect(out).toEqual({ hitSessions: expected.hits, totalSessions: expected.sessions });
  });
  it('replay_window_both_bounds:起点(含)与现在(含)之内计入;起点前 1 毫秒、晚于现在 1 毫秒、未来日期的会话不计(分母与命中都不含);对照:同一观测去掉越界会话结果不变', async () => {
    const t = (iso: string, n: number) => ({
      session_ref: `s_${n.toString(16).padStart(16, '0')}`,
      ts: iso,
    });
    const nowMs = NOW.getTime();
    const inside = [t('2026-10-12T00:00:00.000Z', 1), t(NOW.toISOString(), 2)];
    const outside = [
      t('2026-10-11T23:59:59.999Z', 3),
      t(new Date(nowMs + 1).toISOString(), 4),
      t('2027-01-01T00:00:00.000Z', 5),
    ];
    // 假观测端口遵守真端口的契约:只给严格晚于 `since` 的会话
    const observerOf = (all: typeof inside) => ({
      observe: async (since: string) => ({
        sessions: all.filter((x) => Date.parse(x.ts) > Date.parse(since)),
        signals: [] as never,
      }),
    });
    const sig = { kind: 'tool', tool_name: 'Bash' } as never;
    const withOutside = await makeGateContextReader({
      ...base,
      observer: observerOf([...inside, ...outside]),
    }).replay(sig);
    const without = await makeGateContextReader({
      ...base,
      observer: observerOf(inside),
    }).replay(sig);
    expect(withOutside).toEqual({ hitSessions: 0, totalSessions: 2 });
    expect(without).toEqual(withOutside);
    // 防御:观测端口若不遵守「严格晚于 since」(返回了起点之前的会话),replay 自己也剔除
    const lax = await makeGateContextReader({
      ...base,
      observer: {
        observe: async () => ({
          sessions: [...inside, ...outside],
          signals: [] as never,
        }),
      },
    }).replay(sig);
    expect(lax, '不信任观测端口的下界').toEqual({ hitSessions: 0, totalSessions: 2 });
  });
  it('replay_window_bounds_apply_to_hits_too(R8-2):越界会话各自带「完整重试」命中证据——窗内的 1 个会话命中,窗外的 3 个(起点前 / 晚于现在 / 未来日期)虽有命中证据也不计入命中数;手算 hitSessions=1 / totalSessions=2', async () => {
    const t = (iso: string, n: number) => ({
      session_ref: `s_${n.toString(16).padStart(16, '0')}`,
      ts: iso,
    });
    const nowMs = NOW.getTime();
    const sessions = [
      t('2026-10-12T00:00:00.000Z', 1), // 窗内(含起点):有命中证据
      t(NOW.toISOString(), 2), // 窗内(含现在):无信号 = 不命中
      t('2026-10-11T23:59:59.999Z', 3), // 起点前 1ms:有命中证据
      t(new Date(nowMs + 1).toISOString(), 4), // 晚于现在 1ms:有命中证据
      t('2027-01-01T00:00:00.000Z', 5), // 未来日期:有命中证据
    ];
    let k = 0;
    const retry = (session: number) =>
      [
        { event_kind: 'tool_call', tool_name: 'Bash', tool_error_class: undefined },
        { event_kind: 'tool_result_failed', tool_name: undefined },
        { event_kind: 'tool_call', tool_name: 'Bash', tool_error_class: undefined },
      ].map((over, idx) => ({
        ...toolSignal(++k, '2026-11-01', session),
        event_index: idx,
        ...over,
      }));
    const signals = [1, 3, 4, 5].flatMap(retry) as never;
    const sig = { kind: 'tool', tool_name: 'Bash' } as never;
    // 宽松端口(不守下界,也给出窗外会话)覆盖下界与上界两侧
    const lax = await makeGateContextReader({
      ...base,
      observer: { observe: async () => ({ sessions, signals }) },
    }).replay(sig);
    expect(lax).toEqual({ hitSessions: 1, totalSessions: 2 });
    // 严格端口(只给严格晚于 since 的会话):下界之外的会话已被端口剔除,上界仍由 replay 自己守
    const strict = await makeGateContextReader({
      ...base,
      observer: {
        observe: async (since: string) => ({
          sessions: sessions.filter((x) => Date.parse(x.ts) > Date.parse(since)),
          signals,
        }),
      },
    }).replay(sig);
    expect(strict).toEqual({ hitSessions: 1, totalSessions: 2 });
  });
  it('replay_hit_positive_hand_counted:一个完整重试会话命中、一个只失败不重试的会话不命中、一个无信号会话 → 手算 hitSessions=1 / totalSessions=3(不经 countShadow)', async () => {
    const mkSig = (n: number, session: number, idx: number, over: Record<string, unknown>) =>
      ({
        ...toolSignal(n, '2026-11-01', session),
        event_index: idx,
        ...over,
      }) as never;
    const sessions = [1, 2, 3].map((n) => ({
      session_ref: `s_${n.toString(16).padStart(16, '0')}`,
      ts: '2026-11-01T00:00:00Z',
    }));
    const signals = [
      // 会话 1:Bash 调用 → 失败(not_found)→ 同名 Bash 重试 = 命中
      mkSig(1, 1, 0, { event_kind: 'tool_call', tool_name: 'Bash', tool_error_class: undefined }),
      mkSig(2, 1, 1, { event_kind: 'tool_result_failed', tool_name: undefined }),
      mkSig(3, 1, 2, { event_kind: 'tool_call', tool_name: 'Bash', tool_error_class: undefined }),
      // 会话 2:只有调用与失败、没有重试 = 不命中
      mkSig(4, 2, 0, { event_kind: 'tool_call', tool_name: 'Bash', tool_error_class: undefined }),
      mkSig(5, 2, 1, { event_kind: 'tool_result_failed', tool_name: undefined }),
    ];
    const r = makeGateContextReader({
      ...base,
      observer: { observe: async () => ({ sessions, signals }) },
    });
    expect(await r.replay({ kind: 'tool', tool_name: 'Bash' } as never)).toEqual({
      hitSessions: 1,
      totalSessions: 3,
    });
    // 对照:签名换成别的工具 → 同一世界零命中(命中确由签名决定)
    expect(await r.replay({ kind: 'tool', tool_name: 'Edit' } as never)).toEqual({
      hitSessions: 0,
      totalSessions: 3,
    });
  });
  it('replay 读失败抛(不返回 0 / 0)', async () => {
    const r = makeGateContextReader({
      ...base,
      observer: {
        observe: async () => {
          throw new Error('io');
        },
      },
    });
    await expect(r.replay({ kind: 'tool', tool_name: 'Bash' } as never)).rejects.toThrow('io');
  });
  it('pass2Clean_non_boolean_throws', async () => {
    const r = makeGateContextReader({ ...base, pass2: async () => ({ clean: 1 as never }) });
    await expect(r.pass2Clean('x')).rejects.toThrow();
    expect(await makeGateContextReader(base).pass2Clean('x')).toBe(true);
    // R8-4:假值独立验证(类型校验后恒返 true 的实现会被杀)
    expect(
      await makeGateContextReader({ ...base, pass2: async () => ({ clean: false }) }).pass2Clean(
        'x',
      ),
    ).toBe(false);
  });
});
