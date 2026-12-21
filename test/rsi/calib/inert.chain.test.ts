/**
 * V1.5 块 i:惰性闸之一——整链属性(R21-7.9 / R21-7.10 / R21-7.13)。
 * `RSI_DECIDE_BETTER_ENABLED = false` 下,对任意生成的(分组账 + 信号 + 查看序列):
 *  ① 分析 → 事件 → 转移引擎整链从不产出 `decide_better`、从不进入 `adopted`;产出的转移只落在
 *    {harm 回滚, canary_limit 到期, shadow → canary} 内;
 *  ② 分析结论的 kind 集合不含正向值(运行时观测 + 对 `analyze.ts` / `run.ts` 类型的静态抽取)。
 * 生成式整链用真实的 `runAnalysis`(2000 次置换)与真实的 `transition`,不 mock 判定;世界很小(≤ 50 会话,≤ 3 个查看点),重复次数固定、种子固定。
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
};

// ---------------------------------------------------------------------------
// 断言工具
// ---------------------------------------------------------------------------
/** 深度遍历,收集 [路径, 值];遇到函数值直接记录(断言实际值里不含函数) */
function walk(v: unknown, at: string, out: Array<[string, unknown]>, depth = 0): void {
  out.push([at, v]);
  if (depth > 12 || v === null || typeof v !== 'object') return;
  for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`, out, depth + 1);
}
const POSITIVE_KEY = /better|adopt|improv/i;
const POSITIVE_VALUE = /^(better|adopt|adopted|would_adopt|decide_better|improved)$/i;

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
    const seen = { harm: 0, nonHarm: 0, unavailable: 0, transitioned: 0, refused: 0, promoted: 0 };
    const out = await fc.check(
      fc.asyncProperty(scenarioArb, async (sc) => {
        const cuts = [...new Set(sc.cuts.map((c) => Math.min(c, sc.sessions.length)))].sort(
          (a, b) => a - b,
        );
        let r = rec('canary', { deploy: { claude: 'injected', pi: 'none', codex: 'none' } });
        for (const n of cuts) {
          const o = await runAnalysis(sourceOf(sc.sessions.slice(0, n)), REQ);
          // 先断言状态 / 存在性,再取字段
          expect(OUTCOME_KINDS).toContain(o.kind);
          const events: TransitionEvent[] = [];
          if (o.kind === 'unavailable' || o.kind === 'paused') {
            seen.unavailable++;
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
          for (const ev of events) {
            const pre = r;
            const now = new Date(Date.parse(NOW) + sc.nowDays * DAY)
              .toISOString()
              .replace(/\.\d{3}Z$/, 'Z');
            const res = transition(pre, ev, ctxFor(pre, { phase: sc.phase, now }));
            if (ev.kind === 'decide_better') {
              expect(isRefusal(res), 'decide_better 一律被拒').toBe(true);
              continue;
            }
            if (isRefusal(res)) {
              seen.refused++;
              continue;
            }
            if (res.outcome === 'transitioned') {
              seen.transitioned++;
              expect(res.next.lifecycle).not.toBe('adopted');
              for (const en of res.entries) expectAllowedEntry(en, ev.kind);
              if (ev.kind === 'canary_limit' && pre.lifecycle === 'canary') {
                // 独立重算到期条件:每组会话数 ≥ 120,或距进入 canary ≥ 90 个 UTC 日(NOW 比 CANARY_AT 晚 9 天)
                expect(Date.parse(NOW) - Date.parse(CANARY_AT)).toBe(9.5 * DAY);
                expect(sc.limitArm >= 120 || 9 + sc.nowDays >= 90).toBe(true);
              }
              r = res.next;
            } else {
              expect(res.entries).toEqual([]);
            }
          }
          expect(r.lifecycle).not.toBe('adopted');
        }
        return true;
      }),
      { seed: SEED, numRuns: 12, examples: [[HARM_EXAMPLE]] },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    // 非空集恒真:显式样例保证 harm 路径确实被走到,转移确实发生过
    expect(seen.harm).toBeGreaterThan(0);
    expect(seen.nonHarm + seen.unavailable).toBeGreaterThan(0);
    expect(seen.transitioned).toBeGreaterThan(0);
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
describe('② 分析结论的 kind 集合不含正向值', () => {
  const read = async (rel: string): Promise<ts.SourceFile> =>
    ts.createSourceFile(rel, await readText(`${REPO_ROOT}/${rel}`), ts.ScriptTarget.Latest, true);

  /** 取接口 / 类型字面量里名为 `prop` 的成员的类型里出现的全部字符串字面量 */
  function literalsOf(sf: ts.SourceFile, owner: string, prop: string): string[] {
    const out: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isInterfaceDeclaration(n) && n.name.text === owner) {
        for (const m of n.members) {
          if (ts.isPropertySignature(m) && m.name.getText(sf) === prop && m.type !== undefined) {
            const grab = (t: ts.Node): void => {
              if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal))
                out.push(t.literal.text);
              ts.forEachChild(t, grab);
            };
            grab(m.type);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out.sort();
  }

  it('SegmentAnalysis.kind 恰为 {harm, no_harm, no_decision},positive 恰为 not_decidable(静态抽取自类型声明)', async () => {
    const sf = await read('src/rsi/analysis/analyze.ts');
    expect(literalsOf(sf, 'SegmentAnalysis', 'kind')).toEqual(['harm', 'no_decision', 'no_harm']);
    expect(literalsOf(sf, 'SegmentAnalysis', 'positive')).toEqual(['not_decidable']);
  });

  it('AnalysisOutcome 的 kind:除 SegmentAnalysis 外只有 unavailable / paused', async () => {
    const sf = await read('src/rsi/analysis/run.ts');
    const lits: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isTypeAliasDeclaration(n) && n.name.text === 'AnalysisOutcome') {
        const grab = (t: ts.Node): void => {
          if (ts.isPropertySignature(t) && t.name.getText(sf) === 'kind' && t.type !== undefined) {
            if (ts.isLiteralTypeNode(t.type) && ts.isStringLiteral(t.type.literal)) {
              lits.push(t.type.literal.text);
            } else lits.push(`<${t.type.getText(sf)}>`);
          }
          ts.forEachChild(t, grab);
        };
        grab(n.type);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(lits.sort()).toEqual(["<SegmentAnalysis['kind']>", 'paused', 'unavailable']);
  });

  it('analysis/** 的源码里没有任何取值为正向词的字符串字面量', async () => {
    const tree = await loadTree(REPO_ROOT, 'src/rsi/analysis');
    expect(tree.size).toBeGreaterThan(8);
    const bad: string[] = [];
    for (const [rel, text] of tree) {
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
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
