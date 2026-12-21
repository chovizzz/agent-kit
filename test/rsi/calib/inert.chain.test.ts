/**
 * V1.5 块 i:惰性闸之一——整链属性(R21-7.9 / R21-7.10 / R21-7.13)。
 * `RSI_DECIDE_BETTER_ENABLED = false` 下,对任意生成的(分组账 + 信号 + 查看序列):
 *  ① 分析 → 事件 → 转移引擎整链从不产出 `decide_better`、从不进入 `adopted`;产出的转移只落在
 *    {harm 回滚, canary_limit 到期, shadow → canary} 内;
 *  ② 分析结论的 kind 集合不含正向值(运行时观测 + 对 `analyze.ts` / `run.ts` 类型的静态抽取)。
 * 生成式整链用真实的 `runAnalysis`(2000 次置换)与真实的 `transition`,不 mock 判定;世界很小(≤ 50 会话,≤ 3 个查看点),重复次数固定、种子固定。
 * 覆盖范围(如实):生成器的分类 / 漂移 / 采集截止 / C4 字节数是固定值,信号只有 tool_call 与 tool_result_failed,所以生成式整链只走 C1 的 harm / no_harm / no_decision;
 * paused(载荷漂移)与 unavailable(采集截止未知)由下面两条显式构造样例各断言一次;C2 / C3 / C4 / C6 通道不在本生成器内(由各自的单元测试管)。
 * 变异锚点(表由主代理出):`analysis_kind_gains_better`、`transition_accepts_better_event`。
 */
import * as fc from 'fast-check';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import {
  RSI_AUTO_PHASE_ORDER,
  RSI_DECIDE_BETTER_ENABLED,
  capabilityAvailable,
  RSI_HARM_METRICS,
  RSI_ROLLBACK_PHASES,
} from '../../../src/contracts/rsi.js';
import type { RsiCanaryLedgerLine } from '../../../src/contracts/rsi-personal.js';
import type { Signal } from '../../../src/contracts/signal.js';
import { readText } from '../../../src/io/read-fs.js';
import { harmEvent } from '../../../src/rsi/analysis/events.js';
import { runAnalysis, type AnalysisSource } from '../../../src/rsi/analysis/run.js';
import type { StatItem } from '../../../src/rsi/canary/marker-view.js';
import {
  isRefusal,
  transition,
  type TransitionEntry,
} from '../../../src/rsi/personal/transition.js';
import type { TransitionEvent } from '../../../src/rsi/personal/transition-table.js';
import { CID, MIN, T_BASE, assign, iso, sessRef, stat } from '../analysis/w6-fixture.js';
import { CANARY_AT, E, NOW, ctxFor, rec } from '../personal/transition-fixture.js';
import { REPO_ROOT } from '../../helpers/tmp.js';
import { loadTree } from './inert-fs.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

const DAY = 86_400_000;
const PHASES = RSI_AUTO_PHASE_ORDER.length;
const SIGNATURE = { kind: 'tool', tool_name: 'Bash' } as const;
const REQ = { candidateId: CID, signature: SIGNATURE, windowStartIso: iso(T_BASE) } as const;
const SEED = 20261221;

// ---------------------------------------------------------------------------
// 合成世界:每个会话一个账行 + 一个计数行 + 若干信号;另有一个窗口之前的命中会话使资格成立
// ---------------------------------------------------------------------------
type Arm = 'treat' | 'control' | 'excluded';
interface Sess {
  arm: Arm;
  fails: number;
  calls: number;
  /** 背景指纹:1 / 2(换段) */
  fp: 1 | 2;
}
interface Scenario {
  sessions: Sess[];
  /** 查看点:被读到的会话前缀长度(升序、去重后使用) */
  cuts: number[];
  phase: number;
  /** 额外喂给引擎的 canary_limit:已到达的每组会话数 / 距进入 canary 的天数偏移 */
  limitArm: number;
  nowDays: number;
  /** 起点:canary,或 shadow(先喂一个推进事件,走 shadow → canary 之后才进查看序列) */
  start: 'canary' | 'shadow';
}

let sigN = 0;
function signal(session: number, kind: 'tool_result_failed' | 'tool_call', idx: number): Signal {
  sigN++;
  return {
    sig_id: `sig_${sigN.toString(16).padStart(16, '0')}`,
    agent: 'claude',
    agent_version: '2.1.0',
    agent_version_source: 'session_meta',
    session_ref: sessRef(session),
    project_key: 'p1',
    ts: iso(T_BASE),
    type: 'event',
    excerpt_redacted: '',
    external_content: false,
    confidence: 1,
    loaded_rule_ids: [],
    event_kind: kind,
    ...(kind === 'tool_call' ? { tool_name: 'Bash' } : {}),
    event_index: idx,
  } as unknown as Signal;
}

function worldOf(sessions: readonly Sess[]): {
  ledger: RsiCanaryLedgerLine[];
  stats: StatItem[];
  signals: Signal[];
} {
  const ledger: RsiCanaryLedgerLine[] = [];
  const stats: StatItem[] = [];
  const signals: Signal[] = [];
  sessions.forEach((s, k) => {
    const i = k + 1;
    ledger.push(
      assign(i, s.arm, {
        background_fp: s.fp === 1 ? '1'.repeat(16) : '3'.repeat(16),
      }),
    );
    stats.push(s.arm === 'excluded' ? stat(i, { markers: [] }) : stat(i));
    let idx = 0;
    for (let c = 0; c < s.calls; c++) signals.push(signal(i, 'tool_call', idx++));
    for (let f = 0; f < s.fails; f++) signals.push(signal(i, 'tool_result_failed', idx++));
  });
  stats.push(stat(900, { markers: [], tsMs: T_BASE - 5 * DAY }));
  signals.push(
    signal(900, 'tool_call', 0),
    signal(900, 'tool_result_failed', 1),
    signal(900, 'tool_call', 2),
  );
  return { ledger, stats, signals };
}

function sourceOf(sessions: readonly Sess[]): AnalysisSource {
  const w = worldOf(sessions);
  return {
    ledger: async () => w.ledger,
    stats: async () => w.stats,
    signals: async () => w.signals,
    classify: async () => 'P',
    payloadDrift: async () => 'clean',
    collectedThrough: async () => iso(T_BASE + 100_000 * MIN),
    c4Bytes: async () => 100,
  };
}

const sessArb: fc.Arbitrary<Sess> = fc.record({
  arm: fc.constantFrom<Arm>('treat', 'control', 'treat', 'control', 'excluded'),
  fails: fc.integer({ min: 0, max: 4 }),
  calls: fc.integer({ min: 0, max: 2 }),
  fp: fc.constantFrom<1 | 2>(1, 1, 1, 2),
});
const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  sessions: fc.array(sessArb, { minLength: 0, maxLength: 50 }),
  cuts: fc.array(fc.integer({ min: 0, max: 50 }), { minLength: 1, maxLength: 3 }),
  phase: fc.integer({ min: 0, max: PHASES - 1 }),
  limitArm: fc.integer({ min: 0, max: 200 }),
  nowDays: fc.integer({ min: 0, max: 200 }),
  start: fc.constantFrom<'canary' | 'shadow'>('canary', 'shadow'),
});

/** 一个必然触发 C1 变差的 120 会话世界(处理组每会话 3 次失败,对照几乎为 0),作显式样例:保证属性里确有 harm 路径 */
const HARM_EXAMPLE: Scenario = {
  sessions: Array.from({ length: 120 }, (_, k) => {
    const treat = (k + 1) % 2 === 1;
    return {
      arm: treat ? ('treat' as const) : ('control' as const),
      fails: treat ? 3 : (k + 1) % 4 === 0 ? 1 : 0,
      calls: 0,
      fp: 1 as const,
    };
  }),
  cuts: [60, 120],
  phase: PHASES - 1,
  limitArm: 120,
  nowDays: 0,
  start: 'canary',
};

/** 同一个变差世界,但从 shadow 起步:整链必须先走 shadow → canary,再走 harm 回滚(相位取默认值,推进事件在其下被接受) */
const SHADOW_EXAMPLE: Scenario = { ...HARM_EXAMPLE, phase: 2, start: 'shadow' };

/** 无失败、两臂对称的 20 会话世界:保证 no_harm / no_decision 通道被走到 */
const CALM_EXAMPLE: Scenario = {
  sessions: Array.from({ length: 20 }, (_, k) => ({
    arm: k % 2 === 0 ? ('control' as const) : ('treat' as const),
    fails: 0,
    calls: 0,
    fp: 1 as const,
  })),
  cuts: [10, 20],
  phase: 2,
  limitArm: 0,
  nowDays: 0,
  start: 'canary',
};

// ---------------------------------------------------------------------------
// 断言工具
// ---------------------------------------------------------------------------
/** 深度遍历,收集 [路径, 值];遇到函数值直接记录(断言实际值里不含函数) */
function walk(v: unknown, at: string, out: Array<[string, unknown]>, depth = 0): void {
  out.push([at, v]);
  if (v === null || typeof v !== 'object') return;
  // fail-closed:看不见的容器 / 过深的嵌套直接让断言失败,不静默跳过
  if (v instanceof Map || v instanceof Set) throw new Error(`${at}: walk 不遍历 Map / Set`);
  if (depth > 32) throw new Error(`${at}: 嵌套超过 32 层`);
  for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`, out, depth + 1);
}
const POSITIVE_KEY = /better|adopt|improv/i;
/**
 * 正向取值:按词元判。`better` 词元(decided_better / is_better / verdict_better / better 本身)算正向,
 * 但前一个词元是否定词(not / no / non / never)时不算(not_better / no_better 是否定结论);
 * adopt* / improv* 词元一律算正向。
 */
export function isPositiveValue(v: string): boolean {
  const toks = v
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t !== '');
  return toks.some((t, i) => {
    if (/^(?:adopt|adopts|adopted|improve|improves|improved|improvement)$/.test(t)) return true;
    if (t !== 'better') return false;
    return !/^(?:not|no|non|never)$/.test(toks[i - 1] ?? '');
  });
}
const POSITIVE_VALUE = { test: isPositiveValue };

function expectNoPositive(v: unknown): void {
  const all: Array<[string, unknown]> = [];
  walk(v, '$', all);
  for (const [at, x] of all) {
    expect(typeof x, `${at} 不得是函数`).not.toBe('function');
    const key = at.slice(at.lastIndexOf('.') + 1);
    expect(POSITIVE_KEY.test(key), `${at} 键名含正向字样`).toBe(false);
    if (typeof x === 'string') expect(POSITIVE_VALUE.test(x), `${at} 取值是正向值`).toBe(false);
  }
}

const OUTCOME_KINDS = ['unavailable', 'paused', 'harm', 'no_harm', 'no_decision'];
const SEGMENT_KINDS = ['harm', 'no_harm', 'no_decision'];
const HARM_REASON = /^harm_(?:c1|c2|c3|c4|c6)$/;

/** 允许的转移条目:harm 回滚、canary_limit 到期、shadow → canary(及 enter_rollback 同次的 deploy 撤注入) */
function expectAllowedEntry(e: TransitionEntry, ctxLabel: string): void {
  const why = `${ctxLabel}: ${e.dim} ${e.from}→${e.to} (${e.reason})`;
  expect(e.to, why).not.toBe('adopted');
  expect(e.reason, why).not.toBe('decided_better');
  if (e.dim === 'lifecycle') {
    const rollbackEnter =
      (e.from === 'canary' || e.from === 'rolling_back') &&
      e.to === 'rolling_back' &&
      (HARM_REASON.test(e.reason) || e.reason === 'limit_reached');
    const promote = e.from === 'shadow' && e.to === 'canary' && e.reason === 'shadow_hits_met';
    expect(rollbackEnter || promote, why).toBe(true);
  } else if (e.dim === 'deploy') {
    expect(e.from === 'injected' && e.to === 'removal_pending', why).toBe(true);
    expect(HARM_REASON.test(e.reason) || e.reason === 'limit_reached', why).toBe(true);
  } else {
    throw new Error(`不应出现 rollback 维度的条目:${why}`);
  }
}

// ---------------------------------------------------------------------------
describe('① 整链:分析 → 事件 → 转移引擎(开关为假)', () => {
  it('判定开关恒为假(本组属性的前提,不是被测对象)', () => {
    expect(RSI_DECIDE_BETTER_ENABLED).toBe(false);
  });

  it('任意(分组账 + 信号 + 查看序列):不产生 decide_better、不进 adopted;转移只在 {harm 回滚, canary_limit 到期, shadow → canary} 内(含同一世界里的 shadow 推进)', async () => {
    const seen = { harm: 0, nonHarm: 0, transitioned: 0, refused: 0, promoted: 0 };
    const out = await fc.check(
      fc.asyncProperty(scenarioArb, async (sc) => {
        const cuts = [...new Set(sc.cuts.map((c) => Math.min(c, sc.sessions.length)))].sort(
          (a, b) => a - b,
        );
        let r =
          sc.start === 'shadow'
            ? rec('shadow')
            : rec('canary', { deploy: { claude: 'injected', pi: 'none', codex: 'none' } });
        // 从 shadow 起步时,进 canary 的日子就是 now(而不是夹具的 CANARY_AT),到期日期的独立重算不适用
        let viaShadow = false;
        const now = new Date(Date.parse(NOW) + sc.nowDays * DAY)
          .toISOString()
          .replace(/\.\d{3}Z$/, 'Z');
        const feed = (ev: TransitionEvent): void => {
          const pre = r;
          const res = transition(pre, ev, ctxFor(pre, { phase: sc.phase, now }));
          if (ev.kind === 'decide_better') {
            expect(isRefusal(res), 'decide_better 一律被拒').toBe(true);
            return;
          }
          if (isRefusal(res)) {
            seen.refused++;
            return;
          }
          if (res.outcome === 'transitioned') {
            seen.transitioned++;
            expect(res.next.lifecycle).not.toBe('adopted');
            for (const en of res.entries) expectAllowedEntry(en, ev.kind);
            if (pre.lifecycle === 'shadow' && res.next.lifecycle === 'canary') {
              seen.promoted++;
              viaShadow = true;
            }
            if (ev.kind === 'canary_limit' && pre.lifecycle === 'canary') {
              // 独立重算到期条件:每组会话数 ≥ 120,或距进入 canary ≥ 90 个 UTC 日(NOW 比 CANARY_AT 晚 9 天)
              expect(Date.parse(NOW) - Date.parse(CANARY_AT)).toBe(9.5 * DAY);
              expect(sc.limitArm >= 120 || (!viaShadow && 9 + sc.nowDays >= 90)).toBe(true);
            }
            r = res.next;
          } else {
            expect(res.entries).toEqual([]);
          }
        };
        if (sc.start === 'shadow') feed(E.promote('pro'));
        for (const n of cuts) {
          const o = await runAnalysis(sourceOf(sc.sessions.slice(0, n)), REQ);
          // 先断言状态 / 存在性,再取字段
          expect(OUTCOME_KINDS).toContain(o.kind);
          const events: TransitionEvent[] = [];
          if (o.kind === 'unavailable' || o.kind === 'paused') {
            expect(harmEvent(o)).toBeNull();
          } else {
            expect(o.analysis).toBeDefined();
            expect(SEGMENT_KINDS).toContain(o.analysis.kind);
            expect(o.analysis.kind).toBe(o.kind);
            expect(o.analysis.positive).toBe('not_decidable');
            expectNoPositive(o.analysis);
            const he = harmEvent(o);
            if (o.kind === 'harm') {
              seen.harm++;
              expect(he).not.toBeNull();
              expect(he).toMatchObject({ kind: 'harm', worse: true });
              if (he !== null) events.push(he);
            } else {
              seen.nonHarm++;
              expect(he).toBeNull();
            }
          }
          // 同一查看点后再喂:到期事件(每组会话数 / 日数由生成器给)与一个对抗的 decide_better
          events.push(E.limit('lim', sc.limitArm));
          events.push(E.decide('dec'));
          for (const ev of events) feed(ev);
          expect(r.lifecycle).not.toBe('adopted');
        }
        return true;
      }),
      { seed: SEED, numRuns: 12, examples: [[HARM_EXAMPLE], [SHADOW_EXAMPLE], [CALM_EXAMPLE]] },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    // 非空集恒真:显式样例保证 harm 路径确实被走到,转移确实发生过
    expect(seen.harm).toBeGreaterThan(0);
    expect(seen.nonHarm).toBeGreaterThan(0);
    expect(seen.transitioned).toBeGreaterThan(0);
    // 显式 shadow 样例保证 shadow → canary 确实发生过
    expect(seen.promoted).toBeGreaterThan(0);
  });

  it('paused(载荷漂移)与 unavailable(采集截止未知)的显式构造样例:不产生 harm 事件、没有分析结论', async () => {
    const base = sourceOf(HARM_EXAMPLE.sessions);
    const paused = await runAnalysis({ ...base, payloadDrift: async () => 'drifted' }, REQ);
    expect(paused.kind).toBe('paused');
    expect(harmEvent(paused)).toBeNull();
    const na = await runAnalysis({ ...base, collectedThrough: async () => null }, REQ);
    expect(na.kind).toBe('unavailable');
    expect(harmEvent(na)).toBeNull();
  });

  // 任意事件序列(含对抗事件)× 任意相位 × 任意起点:从不进 adopted,从不出现 decided_better 条目
  const STARTS = [
    'proposed',
    'shadow',
    'canary',
    'rolling_back',
    'rejected',
    'expired',
    'rolled_back',
    'retired',
    'blocked',
  ] as const;
  const KINDS = [
    'gatesPassed',
    'gateRed',
    'noHit',
    'queueExpired',
    'promote',
    'veto',
    'taint',
    'clear',
    'judge',
    'harm',
    'limit',
    'decide',
    'inject',
    'advance',
    'removal',
    'done',
    'revocation',
  ] as const;
  const evArb: fc.Arbitrary<TransitionEvent> = fc
    .record({
      kind: fc.constantFrom(...KINDS),
      evidence: fc.string({ minLength: 1, maxLength: 12 }),
      metric: fc.constantFrom(...RSI_HARM_METRICS),
      worse: fc.boolean(),
      agent: fc.constantFrom('claude', 'pi', 'codex'),
      to: fc.constantFrom(...RSI_ROLLBACK_PHASES),
      flag: fc.boolean(),
      n: fc.integer({ min: 0, max: 200 }),
    })
    .map((g): TransitionEvent => {
      switch (g.kind) {
        case 'gatesPassed':
          return E.gatesPassed(g.evidence, { gates_green: g.flag });
        case 'gateRed':
          return E.gateRed('g1_phrase', g.evidence);
        case 'noHit':
          return E.noHit(g.evidence, { sessions: g.n, hits: g.n % 5 });
        case 'queueExpired':
          return E.queueExpired('2026-10-11', g.evidence);
        case 'promote':
          return E.promote(g.evidence, { sessions: g.n, hits: g.n % 7, slot_occupied: g.flag });
        case 'veto':
          return E.veto(g.evidence);
        case 'taint':
          return E.taint(g.evidence);
        case 'clear':
          return E.clear(g.evidence);
        case 'judge':
          return E.judge(g.evidence, { validated: g.flag });
        case 'harm':
          return E.harm(g.evidence, { metric: g.metric, worse: g.worse });
        case 'limit':
          return E.limit(g.evidence, g.n);
        case 'decide':
          return E.decide(g.evidence);
        case 'inject':
          return E.inject(g.agent, g.evidence, g.flag);
        case 'advance':
          return E.advance(g.to, g.evidence, g.flag);
        case 'removal':
          return E.removal(g.agent, g.evidence, g.flag);
        case 'done':
          return E.done(g.evidence, g.flag);
        case 'revocation':
          return {
            kind: 'revocation_reconcile',
            evidence: g.evidence,
            basis: g.flag ? 'veto' : 'clear',
          };
      }
    });

  it('对抗事件序列 × 任意相位 × 任意起点:从不进入 adopted;decide_better 恒不转移;harm 只在 worse = true 时转移', () => {
    let applied = 0;
    let decideSeen = 0;
    const out = fc.check(
      fc.property(
        fc.constantFrom(...STARTS),
        fc.integer({ min: 0, max: PHASES - 1 }),
        fc.array(evArb, { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        (start, phase, events, paused) => {
          let r = rec(
            start,
            start === 'canary' ? { deploy: { claude: 'injected', pi: 'none', codex: 'none' } } : {},
          );
          for (const ev of events) {
            if (ev.kind === 'decide_better') decideSeen++;
            const res = transition(r, ev, ctxFor(r, { phase, auto_paused: paused }));
            if (isRefusal(res)) {
              expect(res.refused.length).toBeGreaterThan(0);
              continue;
            }
            if (ev.kind === 'decide_better') {
              expect(res.outcome, 'decide_better 不得转移').not.toBe('transitioned');
              expect(res.entries).toEqual([]);
            }
            if (res.outcome === 'transitioned') {
              applied++;
              if (ev.kind === 'harm') expect(ev.worse).toBe(true);
              for (const en of res.entries) {
                expect(en.to).not.toBe('adopted');
                expect(en.reason).not.toBe('decided_better');
              }
            }
            expect(res.next.lifecycle).not.toBe('adopted');
            r = res.next;
          }
          return true;
        },
      ),
      { seed: SEED, numRuns: 400 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    // 非空集恒真:序列里确有转移发生,也确有 decide_better 被喂进引擎
    expect(applied).toBeGreaterThan(10);
    expect(decideSeen).toBeGreaterThan(10);
  });

  it('decide_better 在每个相位、从 canary 出发都被拒:能力未到期 = phase_not_available,到期后 = decide_better_disabled', () => {
    let early = 0;
    let late = 0;
    for (let phase = 0; phase < PHASES; phase++) {
      const r = rec('canary', { deploy: { claude: 'injected', pi: 'none', codex: 'none' } });
      const res = transition(r, E.decide(), ctxFor(r, { phase }));
      expect(isRefusal(res), `phase ${phase}`).toBe(true);
      if (!isRefusal(res)) continue;
      const capsReady =
        capabilityAvailable('transition_canary_to_adopted', phase) &&
        capabilityAvailable('decide_better', phase);
      if (capsReady) {
        late++;
        expect(res, `phase ${phase}`).toMatchObject({
          refused: 'guard_false',
          guard: 'decide_better_disabled',
        });
      } else {
        early++;
        expect(res.refused, `phase ${phase}`).toBe('phase_not_available');
      }
    }
    // 两种拒因都真的走到过
    expect(early).toBeGreaterThan(0);
    expect(late).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
/**
 * 从类型声明(`interface X { prop: ... }` 或 `type X = { prop: ... } | ...`)抽取属性 `prop` 的联合成员。
 * 字符串字面量进 `lits`;白名单(`allowRefs`,按源码原文)内的引用以 `<原文>` 进 `lits`;其余一切(类型引用、索引访问、
 * 非内联对象、非字面量类型、找不到声明 / 属性)进 `other`,调用方须断言 `other` 为空(fail-closed)。
 */
export function unionMembers(
  text: string,
  owner: string,
  prop: string,
  allowRefs: readonly string[],
): { lits: string[]; other: string[] } {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
  const lits: string[] = [];
  const other: string[] = [];
  const classify = (t: ts.TypeNode): void => {
    if (ts.isParenthesizedTypeNode(t) && !allowRefs.includes(t.getText(sf))) {
      other.push(t.getText(sf));
    } else if (ts.isUnionTypeNode(t)) {
      for (const m of t.types) classify(m);
    } else if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) {
      lits.push(t.literal.text);
    } else if (allowRefs.includes(t.getText(sf))) {
      lits.push(`<${t.getText(sf)}>`);
    } else other.push(t.getText(sf));
  };
  let found = false;
  /** 属性名(裸标识符、带引号、`['x']` 计算名都按名字取) */
  const nameOf = (n: ts.PropertyName): string =>
    ts.isComputedPropertyName(n) && ts.isStringLiteral(n.expression)
      ? n.expression.text
      : ts.isIdentifier(n) || ts.isStringLiteral(n)
        ? n.text
        : n.getText(sf);
  /** 返回本组成员里命中 `prop` 的个数 */
  const fromMembers = (members: ts.NodeArray<ts.TypeElement>): number => {
    let n = 0;
    for (const m of members) {
      if (ts.isPropertySignature(m) && nameOf(m.name) === prop && m.type !== undefined) {
        found = true;
        n++;
        classify(m.type);
      }
    }
    return n;
  };
  const fromAlias = (t: ts.TypeNode): void => {
    if (ts.isUnionTypeNode(t)) for (const m of t.types) fromAlias(m);
    else if (ts.isTypeLiteralNode(t)) {
      // 每个内联对象分支都必须恰好有一个 prop 属性,否则「没有 kind 的分支」会静默放过
      if (fromMembers(t.members) !== 1) other.push(`<分支没有恰好一个 ${prop}: ${t.getText(sf)}>`);
    } else other.push(t.getText(sf));
  };
  let decl = false;
  const visit = (n: ts.Node): void => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === owner) {
      decl = true;
      if (fromMembers(n.members) !== 1) other.push(`<${owner} 里 ${prop} 不是恰好一个>`);
    } else if (ts.isTypeAliasDeclaration(n) && n.name.text === owner) {
      decl = true;
      fromAlias(n.type);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (!decl) other.push(`<找不到声明 ${owner}>`);
  else if (!found) other.push(`<${owner} 里没有属性 ${prop}>`);
  return { lits: lits.sort(), other: other.sort() };
}

/** 文件里恰有一个名为 SegmentAnalysis 的导入,且是 `./analyze.js` 的具名导入(无别名),且没有同名本地声明 */
export function segmentAnalysisFromAnalyze(text: string): boolean {
  const sf = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true);
  let named = 0;
  let good = 0;
  let declared = 0;
  for (const st of sf.statements) {
    if (
      ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st) ||
      ts.isClassDeclaration(st)
    ) {
      if (st.name?.text === 'SegmentAnalysis') declared++;
    }
    if (!ts.isImportDeclaration(st) || st.importClause === undefined) continue;
    const c = st.importClause;
    const from = ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : '';
    if (c.name?.text === 'SegmentAnalysis') named++;
    const nb = c.namedBindings;
    if (nb !== undefined && ts.isNamespaceImport(nb) && nb.name.text === 'SegmentAnalysis') named++;
    if (nb !== undefined && ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        if (el.name.text !== 'SegmentAnalysis') continue;
        named++;
        if (from === './analyze.js' && el.propertyName === undefined) good++;
      }
    }
  }
  return named === 1 && good === 1 && declared === 0;
}

describe('② 分析结论的 kind 集合不含正向值', () => {
  it('SegmentAnalysis.kind 恰为 {harm, no_harm, no_decision},positive 恰为 not_decidable(静态抽取自类型声明)', async () => {
    const text = await readText(`${REPO_ROOT}/src/rsi/analysis/analyze.ts`);
    const kind = unionMembers(text, 'SegmentAnalysis', 'kind', []);
    expect(kind.other, '出现无法静态确定的联合成员').toEqual([]);
    expect(kind.lits).toEqual(['harm', 'no_decision', 'no_harm']);
    const positive = unionMembers(text, 'SegmentAnalysis', 'positive', []);
    expect(positive.other).toEqual([]);
    expect(positive.lits).toEqual(['not_decidable']);
  });

  it('AnalysisOutcome 的 kind:除 SegmentAnalysis 外只有 unavailable / paused', async () => {
    const text = await readText(`${REPO_ROOT}/src/rsi/analysis/run.ts`);
    // 白名单里的 SegmentAnalysis 必须真的来自 analyze.ts(而不是在本文件里本地重定义)
    expect(segmentAnalysisFromAnalyze(text)).toBe(true);
    expect(unionMembers(text, 'SegmentAnalysis', 'kind', []).other).toEqual([
      '<找不到声明 SegmentAnalysis>',
    ]);
    const got = unionMembers(text, 'AnalysisOutcome', 'kind', ["SegmentAnalysis['kind']"]);
    expect(got.other, '出现无法静态确定的联合成员').toEqual([]);
    expect(got.lits).toEqual(["<SegmentAnalysis['kind']>", 'paused', 'unavailable']);
  });

  // 抽取函数的负例:喂内存里的 TS 源串,证明追加联合成员时断言会红(守卫不是恒真)
  describe('抽取函数自检(内存源串)', () => {
    const KIND = (u: string): string =>
      `type BetterKind = 'better';\ninterface SegmentAnalysis { kind: ${u}; positive: 'not_decidable' }\n`;
    const base = "'harm' | 'no_harm' | 'no_decision'";
    it('基线:接口形式的三个字面量,无未知成员', () => {
      const g = unionMembers(KIND(base), 'SegmentAnalysis', 'kind', []);
      expect(g).toEqual({ lits: ['harm', 'no_decision', 'no_harm'], other: [] });
    });
    it('追加类型引用 | BetterKind → other 非空(真实检查里即失败)', () => {
      const g = unionMembers(KIND(`${base} | BetterKind`), 'SegmentAnalysis', 'kind', []);
      expect(g.other).toEqual(['BetterKind']);
    });
    it('追加索引访问 / 括号包裹的引用 / 非字面量类型 → other 非空', () => {
      for (const extra of ["Foo['kind']", '(BetterKind)', 'string', 'typeof x']) {
        const g = unionMembers(KIND(`${base} | ${extra}`), 'SegmentAnalysis', 'kind', []);
        expect(g.other.length, extra).toBeGreaterThan(0);
      }
    });
    it('追加字符串字面量 → lits 多出一个(精确等值断言会红)', () => {
      const g = unionMembers(KIND(`${base} | 'better'`), 'SegmentAnalysis', 'kind', []);
      expect(g.lits).toContain('better');
      expect(g.lits).not.toEqual(['harm', 'no_decision', 'no_harm']);
    });
    it('白名单里的引用被接受,白名单外的不被接受', () => {
      const src = `type Out = | { kind: 'a' } | { kind: Seg['kind'] };`;
      expect(unionMembers(src, 'Out', 'kind', ["Seg['kind']"])).toEqual({
        lits: ["<Seg['kind']>", 'a'],
        other: [],
      });
      expect(unionMembers(src, 'Out', 'kind', []).other).toEqual(["Seg['kind']"]);
    });
    it('类型别名形式 type X = { kind: ... } 同样被抽取', () => {
      const g = unionMembers(
        `type SegmentAnalysis = { kind: ${base} | BetterKind };`,
        'SegmentAnalysis',
        'kind',
        [],
      );
      expect(g.lits).toEqual(['harm', 'no_decision', 'no_harm']);
      expect(g.other).toEqual(['BetterKind']);
    });
    it('别名的并集里追加非内联对象成员(| BetterOutcome)→ other 非空', () => {
      const src = `type Out = | { kind: 'a' } | BetterOutcome;`;
      expect(unionMembers(src, 'Out', 'kind', []).other).toEqual(['BetterOutcome']);
    });
    it('带引号 / 计算名的 kind 键同样被抽取;没有 kind 的对象分支 → other 非空', () => {
      const q = unionMembers(
        `type Out = | { kind: 'a' } | { 'kind': 'better' } | { ['kind']: 'x' };`,
        'Out',
        'kind',
        [],
      );
      expect(q).toEqual({ lits: ['a', 'better', 'x'], other: [] });
      const miss = unionMembers(
        `type Out = | { kind: 'a' } | { other: 'better' };`,
        'Out',
        'kind',
        [],
      );
      expect(miss.other.length).toBeGreaterThan(0);
    });
    it('找不到声明或没有该属性 → other 非空(不静默通过)', () => {
      expect(
        unionMembers('interface Other { kind: "x" }', 'SegmentAnalysis', 'kind', []).other.length,
      ).toBeGreaterThan(0);
      expect(
        unionMembers('interface SegmentAnalysis { z: "x" }', 'SegmentAnalysis', 'kind', []).other
          .length,
      ).toBeGreaterThan(0);
    });
  });

  it('SegmentAnalysis 导入核对(AST):别名导入、注释伪造、错误来源、重复同名、本地重定义都不通过', () => {
    const ok = "import { analyzeSegment, type SegmentAnalysis } from './analyze.js';\n";
    expect(segmentAnalysisFromAnalyze(ok)).toBe(true);
    for (const bad of [
      "import { Other as SegmentAnalysis } from './analyze.js';\n",
      "// import { SegmentAnalysis } from './analyze.js';\nimport { x } from './analyze.js';\n",
      "import { SegmentAnalysis } from './other.js';\n",
      `${ok}import type { SegmentAnalysis } from './other.js';\n`,
      `${ok}type SegmentAnalysis = { kind: 'better' };\n`,
      "import SegmentAnalysis from './analyze.js';\n",
      "import * as SegmentAnalysis from './analyze.js';\n",
      '',
    ]) {
      expect(segmentAnalysisFromAnalyze(bad), bad).toBe(false);
    }
  });

  it('walk 自检:Map / Set / 过深嵌套抛错,普通对象正常', () => {
    const out: Array<[string, unknown]> = [];
    expect(() => walk({ a: new Map([[1, 2]]) }, '$', out)).toThrow();
    expect(() => walk({ a: new Set([1]) }, '$', out)).toThrow();
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) deep = { x: deep };
    expect(() => walk(deep, '$', out)).toThrow();
    expect(() => walk({ a: [1, { b: 'c' }] }, '$', [])).not.toThrow();
  });

  it('正向取值判定自检:decided_better / is_better / verdict_better 等命中,not_better / no_better 等不命中', () => {
    for (const v of [
      'better',
      'decide_better',
      'decided_better',
      'is_better',
      'verdict_better',
      'better_than_control',
      'adopt',
      'adopted',
      'would_adopt',
      'improved',
      'improvement',
      'Decided-Better',
      'decideBetter',
      'wouldAdopt',
      'isBetter',
      'verdictBetter',
    ]) {
      expect(isPositiveValue(v), v).toBe(true);
    }
    for (const v of [
      'not_better',
      'no_better',
      'non_better',
      'never_better',
      'notBetter',
      'noBetter',
      'harm',
      'no_harm',
      'no_decision',
      'not_decidable',
      'bettering',
      'letter',
    ]) {
      expect(isPositiveValue(v), v).toBe(false);
    }
  });

  it('analysis/** 的源码里没有任何取值为正向词的字符串字面量', async () => {
    const tree = await loadTree(REPO_ROOT, 'src/rsi/analysis');
    expect(tree.size).toBeGreaterThan(8);
    const bad: string[] = [];
    for (const [rel, text] of tree) {
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        if (
          ts.isStringLiteral(n) ||
          ts.isNoSubstitutionTemplateLiteral(n) ||
          ts.isTemplateHead(n) ||
          ts.isTemplateMiddle(n) ||
          ts.isTemplateTail(n)
        ) {
          if (POSITIVE_VALUE.test(n.text)) bad.push(`${rel}: ${n.text}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(bad).toEqual([]);
  });

  it('harmEvent 只产出 kind = harm 且 worse = true 的事件;非 harm 结论一律 null(含 no_harm / no_decision 的构造样本)', async () => {
    const src = sourceOf(HARM_EXAMPLE.sessions);
    const o = await runAnalysis(src, REQ);
    expect(o.kind).toBe('harm');
    const he = harmEvent(o);
    expect(he).toMatchObject({ kind: 'harm', worse: true });
    const calm = await runAnalysis(
      sourceOf(
        Array.from({ length: 20 }, (_, k) => ({
          arm: k % 2 === 0 ? ('control' as const) : ('treat' as const),
          fails: 0,
          calls: 0,
          fp: 1 as const,
        })),
      ),
      REQ,
    );
    expect(['no_harm', 'no_decision']).toContain(calm.kind);
    expect(harmEvent(calm)).toBeNull();
    // 不足一个查看节奏(< 10 个有观测会话)→ 没有有效查看 → no_decision
    const tiny = await runAnalysis(
      sourceOf(
        Array.from({ length: 4 }, (_, k) => ({
          arm: k % 2 === 0 ? ('control' as const) : ('treat' as const),
          fails: 1,
          calls: 0,
          fp: 1 as const,
        })),
      ),
      REQ,
    );
    expect(tiny.kind).toBe('no_decision');
    expect(harmEvent(tiny)).toBeNull();
  });
});
