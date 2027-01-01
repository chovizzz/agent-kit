/**
 * W10a V1a 缺口:R21-2.3(会话授权缺省)、R21-11.1(rejected 连续冷却)、R21-11.6(purge 报告字样)、R21-13.2(周报行)。
 */
import * as path from 'node:path';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { RSI_HINT_DEDUP_MS } from '../../../src/contracts/rsi.js';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { EMPTY_EFFECTS_LEDGER, type RsiEffectsLedger } from '../../../src/contracts/rsi-store.js';
import { exists } from '../../../src/io/read-fs.js';
import { writeFile } from '../../../src/io/safe-fs.js';
import type { RsiConfigOn } from '../../../src/rsi/config.js';
import { buildRsiPolicy, loadRsiConfig, policyFingerprint } from '../../../src/rsi/config.js';
import {
  finalizeHint,
  isoWeekLabel,
  runHint,
  weeklyTemplate,
  type RunHintDeps,
} from '../../../src/rsi/hint.js';
import { legacyKeyedEffects } from '../../../src/rsi/personal/effects-adapter.js';
import { newLayerRecorder } from '../../../src/rsi/personal/effects-layers.js';
import { recoverTerminalEffects } from '../../../src/rsi/personal/effects-recover.js';
import { cooldownActiveOf } from '../../../src/rsi/personal/facts/facts-pure.js';
import type { KeyedEffectSink } from '../../../src/rsi/personal/rollback-ports.js';
import {
  rejectStreakBatches,
  streakEffectKey,
} from '../../../src/rsi/personal/terminal-effects.js';
import { isRefusal, transition } from '../../../src/rsi/personal/transition.js';
import { windowIndex } from '../../../src/rsi/services/breaker.js';
import { sessionSnippet } from '../../../src/rsi/session-print.js';
import { judgeSession } from '../../../src/rsi/session.js';
import { planLedgerBatch } from '../../../src/rsi/store/ledger-plan.js';
import type { ApplyOnceResult } from '../../../src/rsi/store/ports.js';
import { makeSc, purge } from '../b5c-fixture.js';
import { makeTickFx, type TickFx } from '../b5a-fixture.js';
import { rsiToml, treeOf, writeCfg } from '../rsi-fixture.js';
import {
  NOW,
  baseState,
  countsOf,
  indexOf,
  key,
  mkProject,
  seed,
  validConfirm,
} from '../ro-fixture.js';
import { adm, admitted, canaryDoc } from '../canary/w5-fixture.js';
import { E, FACTS, ctxFor, entry, rec } from './transition-fixture.js';
import { MemStore } from './w3-fixture.js';

/** 视图读取的观测与故障注入:只拦 `auto-view.json`,其余原样透传 */
const viewRead = vi.hoisted(() => ({ calls: 0, during: null as null | (() => void) }));
vi.mock('../../../src/rsi/services/attribution.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/rsi/services/attribution.js')>();
  const readRsiFixed: typeof real.readRsiFixed = async (io, name, maxBytes) => {
    if (name === 'auto-view.json') {
      viewRead.calls += 1;
      viewRead.during?.();
    }
    return real.readRsiFixed(io, name, maxBytes);
  };
  return { ...real, readRsiFixed };
});

/**
 * 相位注入:`judgeSession` 不开相位缝(M13-8 缝白名单),这里只在调用方没传相位时代入用例指定值;
 * `undefined` = 原样走生产缺省,显式传了相位的调用(hint)不受影响。
 */
const autoPhase = vi.hoisted(() => ({ value: undefined as number | undefined }));
vi.mock('../../../src/rsi/auto-config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/rsi/auto-config.js')>();
  const isAutoLoopEffective: typeof real.isAutoLoopEffective = (confirmed, auto, phase) =>
    real.isAutoLoopEffective(confirmed, auto, phase ?? autoPhase.value);
  return { ...real, isAutoLoopEffective };
});

// ---------------------------------------------------------------------------
// R21-2.3
// ---------------------------------------------------------------------------
const AGENTS = ['claude', 'codex', 'pi'] as const;
const TODAY = '2026-11-02';
const sessionCfg = (
  auto: Record<string, unknown> | undefined,
  session: Record<string, unknown> = {},
): RsiConfigOn =>
  ({
    status: 'on',
    agents: [...AGENTS],
    session: { enabled: true, agents: [...AGENTS], expires: '2026-12-02', ...session },
    ...(auto !== undefined ? { auto } : {}),
  }) as unknown as RsiConfigOn;

const levelOf = (cfg: RsiConfigOn, agent: (typeof AGENTS)[number], phase: number): string => {
  autoPhase.value = phase;
  try {
    const j = judgeSession(cfg, agent, TODAY);
    expect(j.kind).toBe('ok');
    return j.kind === 'ok' ? j.session.auto : '';
  } finally {
    autoPhase.value = undefined;
  }
};

describe('R21-2.3 会话授权缺省', () => {
  it('R21-2.3 自动循环有效时省略 auto:claude / pi 缺省 s2,codex 保持 s1', () => {
    const cfg = sessionCfg({ enabled: true });
    expect(AGENTS.map((a) => levelOf(cfg, a, 1))).toEqual(['s2', 's1', 's2']);
  });

  it('R21-2.3 负例:自动循环不生效(未开 / 表非法 / 无表 / 相位 0)时一律 s1', () => {
    const cases: [Record<string, unknown> | undefined, number][] = [
      [{ enabled: false }, 1],
      [{ enabled: 'true' }, 1],
      [undefined, 1],
      [{ enabled: true }, 0],
    ];
    for (const [auto, phase] of cases) {
      for (const a of AGENTS) expect(levelOf(sessionCfg(auto), a, phase), a).toBe('s1');
    }
  });

  it('R21-2.3 负例:显式写的 auto 不被缺省覆盖', () => {
    for (const a of AGENTS) {
      expect(levelOf(sessionCfg({ enabled: true }, { auto: 's1' }), a, 1)).toBe('s1');
      expect(levelOf(sessionCfg(undefined, { auto: 's2' }), a, 1)).toBe('s2');
    }
  });

  it('R21-2.3 session --print 不写死 auto(否则粘贴后缺省失效)', () => {
    const text = sessionSnippet(new Date('2026-11-02T09:30:00.000Z'));
    expect(text).toContain('[rsi.session]');
    expect(text.split('\n').filter((l) => /^\s*auto\s*=/.test(l))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// R21-11.1
// ---------------------------------------------------------------------------
type Kind = 'rejected' | 'expired' | 'adopted' | 'pending' | 'unwired';
const dayIso = (day: number): string => new Date(Date.UTC(2026, 9, 1 + day, 12)).toISOString();
const idOf = (n: number): string => `ra_${n.toString(16).padStart(12, '0')}`;

/** 第 n 条记录,事件落在 2026-10-01 + day */
function item(
  n: number,
  kind: Kind,
  day: number,
  over: Partial<PersonalLifecycleRecord> = {},
): PersonalLifecycleRecord {
  const at = dayIso(day);
  const base = { id: idOf(n), content_sha256: n.toString(16).padStart(64, '0') };
  if (kind === 'pending') return rec('shadow', { ...base, ...over });
  if (kind === 'adopted') {
    return rec('adopted', { ...base, transitions: [entry(n, 'adopted', at)], ...over });
  }
  const to = kind === 'expired' ? 'expired' : 'rejected';
  const e = entry(n, to, at);
  return rec(to, {
    ...base,
    transitions: [kind === 'unwired' ? { ...e, reason: 'pitfall_unwired' } : e],
    terminal_reason: kind === 'expired' ? 'auto_expired' : 'rejected_gate',
    ...over,
  });
}
const series = (kinds: readonly Kind[]): PersonalLifecycleRecord[] =>
  kinds.map((k, i) => item(i + 1, k, i));
const R = 'rejected' as const;
const hitIds = (records: PersonalLifecycleRecord[]): string[] =>
  rejectStreakBatches(records).map((b) => b.id);

/** 把各批按记录的终态时间并进真账 */
function ledgerOf(records: PersonalLifecycleRecord[], today: string): RsiEffectsLedger {
  let ledger: RsiEffectsLedger = EMPTY_EFFECTS_LEDGER;
  for (const b of rejectStreakBatches(records)) {
    const source = records.find((r) => r.id === b.id);
    expect(source).toBeDefined();
    const at = source?.transitions.at(-1)?.at;
    expect(at).toBeDefined();
    const plan = planLedgerBatch(
      ledger,
      b.key,
      b.effects,
      { event_at: at as string, fp_hmac: '0123456789abcdef', near_fp: [] },
      { today, registerSatisfiedKey: true },
    );
    if (plan.kind === 'commit') ledger = plan.next;
  }
  return ledger;
}

describe('R21-11.1 rejected 连续 5 次冷却 7 天', () => {
  it('R21-11.1 第 5 次起出 rejected_streak 批;4 次不出', () => {
    expect(hitIds(series([R, R, R, R]))).toEqual([]);
    const five = rejectStreakBatches(series([R, R, R, R, R]));
    expect(five).toHaveLength(1);
    expect(five[0]).toEqual({
      id: idOf(5),
      key: streakEffectKey(item(5, R, 4)),
      effects: [
        { type: 'start_cooldown', cluster_id: 'cluster-1', kind: 'rejected_streak', days: 7 },
      ],
    });
    expect(hitIds(series([R, R, R, R, R, R]))).toEqual([idOf(5), idOf(6)]);
  });

  it('R21-11.1 负例:非 rejected 事件归零;能力未接通与在途记录不计也不归零;聚类互不串', () => {
    expect(hitIds(series([R, R, R, R, 'expired', R]))).toEqual([]);
    expect(hitIds(series([R, R, R, R, 'adopted', R]))).toEqual([]);
    expect(hitIds(series([R, R, R, R, 'unwired']))).toEqual([]);
    expect(hitIds(series([R, R, R, R, 'unwired', 'pending', R]))).toEqual([idOf(7)]);
    const mixed = series([R, R, R, R, R]).map((r, i) =>
      i === 0 ? { ...r, cluster_id: 'cluster-2' } : r,
    );
    expect(hitIds(mixed)).toEqual([]);
  });

  it('R21-11.1 本记录已有更长冷却时不再叠 7 天(冷却取强)', () => {
    const rs = series([R, R, R, R, R]);
    rs[4] = item(5, R, 4, { terminal_reason: 'auto_rollback' });
    expect(hitIds(rs)).toEqual([]);
  });

  it('R21-11.1 排序按事件时间而非输入顺序', () => {
    const rs = series([R, R, R, R, R]);
    expect(hitIds([...rs].reverse())).toEqual([idOf(5)]);
  });

  it('R21-11.1 性质:冷却生效 ⇔ 近 7 日内有一次「连续第 5 次及以上」;非 rejected 后归零;冷却期内不推进新候选', () => {
    const kindArb = fc.constantFrom<Kind>(
      R,
      R,
      R,
      R,
      R,
      'expired',
      'adopted',
      'pending',
      'unwired',
    );
    // fc.check 而不是 fc.assert:反例要以 AssertionError 呈现(变异判定只认断言失败)
    const out = fc.check(
      fc.property(
        fc.array(kindArb, { minLength: 1, maxLength: 24 }),
        fc.nat(12),
        (kinds, later) => {
          const today = dayIso(kinds.length - 1 + later).slice(0, 10);
          let streak = 0;
          let active = false;
          const expected: string[] = [];
          kinds.forEach((k, i) => {
            if (k === 'expired' || k === 'adopted') streak = 0;
            if (k !== R) return;
            streak += 1;
            if (streak < 5) return;
            expected.push(idOf(i + 1));
            if (dayIso(i + 7).slice(0, 10) > today) active = true;
          });
          const records = series(kinds);
          expect(hitIds(records)).toEqual(expected);
          const ledger = ledgerOf(records, today);
          const cooling = cooldownActiveOf(ledger, 'cluster-1', new Date(`${today}T12:00:00Z`));
          expect(cooling).toBe(active);
          const shadow = rec('shadow');
          const step = transition(
            shadow,
            E.promote('p', FACTS({ cooldown_active: cooling })),
            ctxFor(shadow),
          );
          expect(isRefusal(step)).toBe(cooling);
        },
      ),
      { numRuns: 300 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('R21-11.1 recover 落地批次;deferred 并入结果,下一轮按同键重做', async () => {
    const records = series([R, R, R, R, R]);
    const calls: string[] = [];
    let answer: 'applied' | 'deferred' = 'deferred';
    const effects: KeyedEffectSink = {
      applyOnce: async (k) => {
        calls.push(k);
        return k.startsWith('streak:') ? answer : 'already';
      },
    };
    const store = {
      readAll: async () => ({ kind: 'ok' as const, head: 'a'.repeat(40), value: records }),
    };
    const first = await recoverTerminalEffects({ store, effects });
    expect(first.deferred).toEqual([idOf(5)]);
    answer = 'applied';
    const second = await recoverTerminalEffects({ store, effects });
    expect(second.deferred).toEqual([]);
    expect(calls.filter((k) => k.startsWith('streak:'))).toHaveLength(2);
    expect(new Set(calls.filter((k) => k.startsWith('streak:'))).size).toBe(1);
  });

  it('R21-11.1 生产适配器认 streak 键:event_at 取记录终态时间', async () => {
    const records = series([R, R, R, R, R]);
    const target = records[4];
    expect(target).toBeDefined();
    const store = new MemStore();
    store.put(target as PersonalLifecycleRecord);
    const metas: unknown[] = [];
    const ok: ApplyOnceResult = { ledger: 'committed', audit: 'not_applicable' };
    const sink = legacyKeyedEffects({
      sink: {
        applyOnce: async (_k: string, _e: unknown, meta?: unknown) => {
          metas.push(meta);
          return ok;
        },
      },
      store,
      recorder: newLayerRecorder(),
    });
    const batches = rejectStreakBatches(records);
    // 先断言批次落在库里这条记录上,否则下面读不到记录会抛 StoreError 而不是断言失败
    expect(batches.map((b) => b.id)).toEqual([idOf(5)]);
    const [batch] = batches;
    let result: unknown;
    let err: unknown;
    try {
      result = await sink.applyOnce(batch?.key ?? '', batch?.effects ?? []);
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(result).toBe('applied');
    expect(metas).toEqual([{ event_at: dayIso(4), fp_hmac: '0123456789abcdef', near_fp: [] }]);
  });
});

// ---------------------------------------------------------------------------
// R21-11.6
// ---------------------------------------------------------------------------
const BACKUPS = '备份与系统级快照不在 kit 管辖范围';

describe('R21-11.6 purge 报告', () => {
  it('R21-11.6 --write 报告带「备份与系统级快照不在 kit 管辖范围」;干跑不带', async () => {
    // minimal:本条只看报告行;索引里仍有两个排除项目(走完整阶段机),不造信号库 / 暂存目录(删数与 taint 归 b5c)
    const sc = await makeSc('w10a-purge-', { minimal: true });
    const dry = await purge(sc, ['--excluded']);
    expect(dry.code).toBe(0);
    expect(dry.out).not.toContain(BACKUPS);
    const done = await purge(sc, ['--excluded', '--write']);
    expect(done.code).toBe(0);
    // keys=2:确认走的是真正清除的那条分支,而不是「无事可做」分支
    expect(done.out.split('\n')).toEqual(expect.arrayContaining(['done=true', 'keys=2', BACKUPS]));
    const again = await purge(sc, ['--excluded', '--write']);
    expect(again.code).toBe(0);
    expect(again.out.split('\n')).toEqual(expect.arrayContaining(['keys=0', BACKUPS]));
  });
});

// ---------------------------------------------------------------------------
// R21-13.2
// ---------------------------------------------------------------------------
const NOW_MS = Date.parse(NOW);
const DAY = 86_400_000;
const viewDoc = (): Record<string, unknown> => ({
  schema_version: 1,
  as_of: NOW,
  record_oid: 'a'.repeat(40),
  pipeline: {
    states: { adopted: 2, stable: 1, canary: 1, shadow: 4 },
    last30d: { rejected: 9, rolled_back: 3, expired: 0, retired: 0 },
  },
  budget: { used_pct: 41.6 },
  cost: { injected_bytes_mean: 0, s2_count: 0 },
  canary: null,
  last_rollback: null,
  rolling_back: [],
  rolling_back_truncated: false,
  protection_marks: [],
  protection_marks_truncated: false,
});
const WEEKLY =
  'agent-kit RSI 周报: 生效 3、回滚 3、灰度中 1、待授权扩展 0、投稿草稿 0、配额 42%。仅在用户要求时使用技能 agent-kit-rsi。\n';

async function hintWorld(o: { auto?: boolean; view?: string | null } = {}): Promise<TickFx> {
  const f = await makeTickFx('w10a-week-', { noSeed: true });
  if (o.auto !== false) await writeCfg(f, rsiToml(f, '\n[rsi.auto]\nenabled = true\n'));
  const p = await mkProject(f, 'one');
  await seed(f, {
    state: baseState({ confirm: await validConfirm(f), projects_ack_generation: 5 }),
    index: indexOf([{ key: key(1), path: p.path, dev: p.dev, ino: p.ino, firstGen: 9 }], 9),
    counts: countsOf({ [key(1)]: { total: 1 } }),
  });
  const view = o.view === undefined ? JSON.stringify(viewDoc()) : o.view;
  if (view !== null) {
    await writeFile(f.io, path.join(f.rsiDir, 'auto-view.json'), view, { mode: 0o600 });
  }
  return f;
}

const hint = (f: TickFx, agent: string, nowMs: number, phase = 1): Promise<string> =>
  runHint(['--agent', agent], {
    env: f.env,
    writeAudit: (op, p) => void f.audit.push({ op, path: p }),
    now: () => new Date(nowMs),
    clockMs: () => 0,
    phase,
  });
const hintWith = (f: TickFx, over: Partial<RunHintDeps>): Promise<string> =>
  runHint(['--agent', 'claude'], {
    env: f.env,
    writeAudit: (op, p) => void f.audit.push({ op, path: p }),
    now: () => new Date(NOW_MS),
    clockMs: () => 0,
    phase: 1,
    ...over,
  });
const weekMarker = (f: TickFx, nowMs: number): Promise<boolean> =>
  exists(path.join(f.rsiDir, 'hint', `week-${isoWeekLabel(new Date(nowMs))}`));
const isCountLine = (s: string): boolean => s.startsWith('agent-kit RSI: 新信号 ');

describe('R21-13.2 周报行', () => {
  it('R21-13.2 每个 UTC 周第一次替换计数行;同周(任何 agent)照常计数行;下周再出', async () => {
    const f = await hintWorld();
    expect(await hint(f, 'claude', NOW_MS)).toBe(WEEKLY);
    expect(await weekMarker(f, NOW_MS)).toBe(true);
    expect(isCountLine(await hint(f, 'pi', NOW_MS))).toBe(true);
    expect(isCountLine(await hint(f, 'claude', NOW_MS + 3_600_000))).toBe(true);
    // 下周:worker 已重写视图(as_of 跟上),否则陈旧视图按负例不出周报
    const nextWeek = new Date(NOW_MS + 7 * DAY).toISOString();
    await writeFile(
      f.io,
      path.join(f.rsiDir, 'auto-view.json'),
      JSON.stringify({ ...viewDoc(), as_of: nextWeek }),
      { mode: 0o600 },
    );
    expect(await hint(f, 'claude', NOW_MS + 7 * DAY)).toBe(WEEKLY);
  });

  it('R21-13.2 30 分钟去重命中:空串、不读视图、零写入,本周名额留给下一个窗口', async () => {
    const f = await hintWorld({ view: null });
    expect(isCountLine(await hint(f, 'claude', NOW_MS))).toBe(true);
    await writeFile(f.io, path.join(f.rsiDir, 'auto-view.json'), JSON.stringify(viewDoc()), {
      mode: 0o600,
    });
    const before = await treeOf(f.io.stateDir);
    viewRead.calls = 0;
    expect(await hint(f, 'claude', NOW_MS)).toBe('');
    expect(viewRead.calls).toBe(0);
    expect(await treeOf(f.io.stateDir)).toEqual(before);
    expect(await hint(f, 'claude', NOW_MS + RSI_HINT_DEDUP_MS)).toBe(WEEKLY);
  });

  it('R21-13.2 本周标记已在时不再读视图', async () => {
    const f = await hintWorld();
    viewRead.calls = 0;
    expect(await hint(f, 'claude', NOW_MS)).toBe(WEEKLY);
    expect(viewRead.calls).toBe(1);
    expect(isCountLine(await hint(f, 'pi', NOW_MS))).toBe(true);
    expect(viewRead.calls).toBe(1);
  });

  it('R21-13.2 负例:视图读取超预算 → 照常计数行,不建周标记;下个窗口仍能出周报', async () => {
    const f = await hintWorld();
    let clock = 0;
    viewRead.during = () => {
      clock = 5000;
    };
    try {
      expect(isCountLine(await hintWith(f, { clockMs: () => clock }))).toBe(true);
    } finally {
      viewRead.during = null;
    }
    expect(clock).toBe(5000);
    expect(await weekMarker(f, NOW_MS)).toBe(false);
    expect(await hint(f, 'claude', NOW_MS + RSI_HINT_DEDUP_MS)).toBe(WEEKLY);
  });

  it('R21-13.2 负例:视图读取抛错 → 照常计数行,不建周标记', async () => {
    const f = await hintWorld();
    viewRead.during = () => {
      throw new Error('view_io');
    };
    try {
      expect(isCountLine(await hint(f, 'claude', NOW_MS))).toBe(true);
    } finally {
      viewRead.during = null;
    }
    expect(await weekMarker(f, NOW_MS)).toBe(false);
  });

  it('R21-13.2 负例:--canary 下视图读取超预算,计数行与 canary 部分都照出', async () => {
    const f = await hintWorld();
    const cfg = await loadRsiConfig({ home: f.home });
    if (cfg.status !== 'on') throw new Error('off');
    const policyFp = policyFingerprint(await buildRsiPolicy(cfg));
    for (const [name, doc] of [
      ['canary.json', canaryDoc({ policy_fp: policyFp })],
      ['canary-admission.json', adm(admitted())],
    ] as const) {
      await writeFile(f.io, path.join(f.rsiDir, name), JSON.stringify(doc), { mode: 0o600 });
    }
    let clock = 0;
    viewRead.calls = 0;
    viewRead.during = () => {
      clock = 5000;
    };
    let out = '';
    try {
      out = await runHint(['--agent', 'claude', '--format', 'claude-json', '--canary'], {
        env: f.env,
        writeAudit: (op, p) => void f.audit.push({ op, path: p }),
        now: () => new Date(NOW_MS),
        clockMs: () => clock,
        phase: 2,
        home: f.home,
        agentVersion: async () => '2.1.0',
        random: () => 0.9,
        randomBytes: (k) => new Uint8Array(k).fill(7),
      });
    } finally {
      viewRead.during = null;
    }
    expect(viewRead.calls).toBe(1);
    expect(out).toContain('agent-kit RSI: 新信号 ');
    expect(out).toContain('agent-kit RSI 关联标记:');
  });

  it('R21-13.2 视图新鲜度与周标记用同一次取时:取时之后跨周不撕裂', async () => {
    const sunday = Date.parse('2026-11-08T23:59:59.000Z');
    const monday = sunday + 2000;
    const f = await hintWorld({
      view: JSON.stringify({ ...viewDoc(), as_of: new Date(sunday).toISOString() }),
    });
    const dedup = path.join(f.rsiDir, 'hint', `claude-${windowIndex(sunday, RSI_HINT_DEDUP_MS)}`);
    // 去重标记一开始写,墙钟就翻到周一
    let wall = sunday;
    const out = await hintWith(f, {
      now: () => new Date(wall),
      writeAudit: (_op, p) => {
        if (p === dedup) wall = monday;
      },
    });
    expect(wall).toBe(monday);
    expect(out).toBe(WEEKLY);
    expect(await weekMarker(f, sunday)).toBe(true);
    expect(await weekMarker(f, monday)).toBe(false);
  });

  const negatives: [string, { auto?: boolean; view?: string | null }, number][] = [
    ['相位 0', {}, 0],
    ['未开自动循环', { auto: false }, 1],
    ['视图缺失', { view: null }, 1],
    ['视图损坏', { view: '{"schema_version":1}' }, 1],
    ['视图陈旧', { view: JSON.stringify({ ...viewDoc(), as_of: '2026-01-01T00:00:00.000Z' }) }, 1],
  ];
  for (const [name, world, phase] of negatives) {
    it(`R21-13.2 负例:${name} → 照常计数行,不建周标记`, async () => {
      const f = await hintWorld(world);
      expect(isCountLine(await hint(f, 'claude', NOW_MS, phase))).toBe(true);
      expect(await weekMarker(f, NOW_MS)).toBe(false);
    });
  }

  it('R21-13.2 最大取值仍 ≤ 200 字节;ISO 周按周一起、跨年按周四归属', () => {
    const max = weeklyTemplate({ a: 1e9, r: 1e9, c: 1e9, x: 1e9, d: 1e9, q: 100 });
    expect(finalizeHint(max)).toBe(`${max}\n`);
    const label = (d: string): string => isoWeekLabel(new Date(d));
    expect(label('2026-12-31T00:00:00Z')).toBe('2026-W53');
    expect(label('2027-01-03T23:59:59Z')).toBe('2026-W53');
    expect(label('2027-01-04T00:00:00Z')).toBe('2027-W01');
    expect(label('2026-11-08T23:59:59Z')).not.toBe(label('2026-11-09T00:00:00Z'));
  });
});
