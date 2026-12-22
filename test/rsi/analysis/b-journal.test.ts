/**
 * V1.5 块 b:评估日志(R21-25.1 – 25.3)。
 *  - 行构造:`unavailable` / `paused` / 无有效查看不写;harm / no_harm / no_decision 都写(含 harm);行恒过严格 schema,不含路径 / 项目键 / 时间戳;重放逐字节相同。
 *  - 同键幂等:同一产出重复记、并发记,文件里只一行。
 *  - 旁路不变量(属性):sink 抛错 / 慢 / 丢写 / 审计也抛错时,调用点的结果与无 sink 逐字段相同。
 *  - 调用点守卫:`assemble-personal.ts` 只有一处 `flushJournal(deps.journalSink, …)`,排在所有回滚 / 到限转移之后、`return out` 之前。
 * 变异锚点(表由主代理出):journal_skip_no_harm、journal_unavailable_written、journal_write_includes_project_key、journal_dedupe_off、
 * journal_sink_rethrows、journal_failure_blocks_rollback、journal_flush_before_rollback、journal_arms_raw_prefix。
 * 端口一律内存假件;假件与生产实现同契约(读不了 / 写不了 = 抛错,missing = `{kind:'missing'}`)。
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RsiEvalJournalLineSchema } from '../../../src/contracts/rsi.js';
import type { SegmentAnalysis } from '../../../src/rsi/analysis/analyze.js';
import {
  buildJournalLine,
  flushJournal,
  makeJournalSink,
  parseJournal,
  readJournal,
  type JournalAuditPort,
  type JournalFilePort,
  type JournalSink,
} from '../../../src/rsi/analysis/journal.js';
import type { AnalysisOutcome } from '../../../src/rsi/analysis/run.js';
import { readTextSync } from '../../../src/io/read-fs.js';
import { analyzeSegment, DEFAULT_ANALYSIS_CONFIG } from '../../../src/rsi/analysis/analyze.js';
import { MIN_ARM_PER_STRATUM } from '../../../src/rsi/analysis/types.js';
import { seededRandom } from '../../../src/rsi/analysis/rng.js';
import { canonicalJsonLine } from '../../../src/io/canonical-json.js';
import { alternating, assembled } from './w6-fixture.js';
import { loadTree } from '../calib/inert-fs.js';
import { REPO_ROOT } from '../../helpers/tmp.js';
import * as path from 'node:path';

const SEED = 20261221;
const NUM_RUNS = 150;
const METRIC_NAMES = ['c1', 'c2', 'c3', 'c6'] as const;

// ---------------------------------------------------------------- 构造器
interface LookSpec {
  valid: boolean;
  p: number;
  boundary: number;
  t: number;
}
function look(k: number, s: LookSpec, o: OutSpec): SegmentAnalysis['looks'][number] {
  return {
    k,
    observed: k * 20,
    control_observed: k * 10,
    t: s.t,
    valid: s.valid,
    // 该次查看前缀的计数:随 k 变化,且与整段计数(下面 +1000)不同
    arms: armsFor(o, k),
    metrics: METRIC_NAMES.map((metric) => ({
      metric,
      status: s.valid ? 'tested' : 'insufficient',
      p: s.valid ? s.p : null,
      boundary: s.boundary,
      crossed: false,
      estimate: null,
      strata: 1,
      pooled_sessions: 0,
      dropped_strata: 0,
      dropped_sessions: 0,
    })),
  } as SegmentAnalysis['looks'][number];
}
const armsFor = (o: OutSpec, k: number) => ({
  treat: { sessions: o.treat + k, events: o.te + k },
  control: { sessions: o.control + k, events: o.ce + k },
});
interface OutSpec {
  kind: 'harm' | 'no_harm' | 'no_decision' | 'unavailable' | 'paused';
  cid: number;
  segs: number;
  looks: LookSpec[];
  treat: number;
  control: number;
  te: number;
  ce: number;
}
const cidOf = (n: number): string => `ra_${n.toString(16).padStart(12, '0')}`;
function outcomeOf(s: OutSpec): AnalysisOutcome {
  if (s.kind === 'unavailable') return { kind: 'unavailable', reason: 'error:X' };
  if (s.kind === 'paused') return { kind: 'paused', reason: 'payload_drift' };
  const analysis = {
    kind: s.kind,
    plan_version: 1,
    positive: 'not_decidable',
    looks: s.looks.map((l, i) => look(i + 1, l, s)),
    sensitivity: Array.from({ length: s.segs }, (_x, i) => ({ run: i })),
    treat_observed: s.treat + 1000,
    control_observed: s.control + 1000,
    primary: {
      rr: null,
      treat_events: s.te + 1000,
      control_events: s.ce + 1000,
      insufficient: false,
    },
  } as unknown as SegmentAnalysis;
  return { kind: s.kind, analysis, audit: {} as never };
}
const lookArb: fc.Arbitrary<LookSpec> = fc.record({
  valid: fc.boolean(),
  p: fc.double({ min: 0, max: 1, noNaN: true }),
  boundary: fc.double({ min: 0, max: 1, noNaN: true }),
  t: fc.double({ min: 0, max: 1, noNaN: true }),
});
const specArb: fc.Arbitrary<OutSpec> = fc.record({
  kind: fc.constantFrom('harm', 'no_harm', 'no_decision', 'unavailable', 'paused'),
  cid: fc.integer({ min: 0, max: 3 }),
  segs: fc.integer({ min: 0, max: 2 }),
  looks: fc.array(lookArb, { minLength: 0, maxLength: 4 }),
  treat: fc.nat(500),
  control: fc.nat(500),
  te: fc.nat(500),
  ce: fc.nat(500),
});
const seqArb = fc.array(specArb, { minLength: 0, maxLength: 12 });

/** 期望的键与「是否写行」:独立于被测实现的手写口径(R21-25.3) */
function expectedKey(s: OutSpec): string | null {
  if (s.kind === 'unavailable' || s.kind === 'paused') return null;
  let k = 0;
  for (let i = 0; i < s.looks.length; i++) if ((s.looks[i] as LookSpec).valid) k = i + 1;
  return k === 0 ? null : `${cidOf(s.cid)}|${s.segs}|${k}`;
}

// ---------------------------------------------------------------- 假件
type Fault = 'none' | 'read_throws' | 'append_throws' | 'drop' | 'slow_append';
class MemFile implements JournalFilePort {
  text: string | null = null;
  appends = 0;
  constructor(private fault: Fault = 'none') {}
  async read() {
    if (this.fault === 'read_throws') throw new Error('EIO');
    return this.text === null
      ? ({ kind: 'missing' } as const)
      : { kind: 'ok' as const, text: this.text };
  }
  async append(t: string) {
    if (this.fault === 'append_throws') throw new Error('ENOSPC');
    if (this.fault === 'slow_append') for (let i = 0; i < 20; i++) await Promise.resolve();
    this.appends++;
    if (this.fault === 'drop') return; // 报成功但没写
    this.text = (this.text ?? '') + t;
  }
}
class Audit implements JournalAuditPort {
  failed: Array<{ candidate_id: string | null; cause: string }> = [];
  constructor(private throws = false) {}
  journalWriteFailed(i: { candidate_id: string | null; cause: 'build' | 'read' | 'append' }) {
    this.failed.push(i);
    if (this.throws) throw new Error('audit down');
  }
}

// ---------------------------------------------------------------- 行构造
describe('buildJournalLine', () => {
  const base: OutSpec = {
    kind: 'no_harm',
    cid: 1,
    segs: 2,
    looks: [
      { valid: true, p: 0.3, boundary: 0.01, t: 0.2 },
      { valid: true, p: 0.6, boundary: 0.02, t: 0.5 },
      { valid: false, p: 0, boundary: 0.03, t: 0.7 },
    ],
    treat: 40,
    control: 38,
    te: 5,
    ce: 9,
  };
  it('取最后一次有效查看;段序号 = 更早段数;arms 为该次查看前缀口径', () => {
    let err: unknown;
    let line: ReturnType<typeof buildJournalLine> = null;
    try {
      line = buildJournalLine(cidOf(1), outcomeOf(base));
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(line).toEqual({
      schema_version: 1,
      candidate_id: cidOf(1),
      segment_seq: 2,
      look_k: 2,
      info_time: 0.5,
      plan_version: 1,
      metrics: Object.fromEntries(
        METRIC_NAMES.map((m) => [m, { status: 'tested', p: 0.6, boundary: 0.02 }]),
      ),
      arms: { treat: { sessions: 42, events: 7 }, control: { sessions: 40, events: 11 } },
    });
  });
  for (const kind of ['harm', 'no_harm', 'no_decision'] as const) {
    it(`${kind} 照写一行(旁路记录与判定结果无关)`, () => {
      let err: unknown;
      let line: ReturnType<typeof buildJournalLine> = null;
      try {
        line = buildJournalLine(cidOf(1), outcomeOf({ ...base, kind }));
      } catch (e) {
        err = e;
      }
      expect(err).toBeUndefined();
      expect(line).not.toBeNull();
    });
  }
  it('unavailable / paused / 无有效查看不写', () => {
    for (const kind of ['unavailable', 'paused'] as const) {
      let err: unknown;
      let line: ReturnType<typeof buildJournalLine> = null;
      try {
        line = buildJournalLine(cidOf(1), outcomeOf({ ...base, kind }));
      } catch (e) {
        err = e;
      }
      expect(err).toBeUndefined();
      expect(line).toBeNull();
    }
    const none = { ...base, looks: base.looks.map((l) => ({ ...l, valid: false })) };
    let noneErr: unknown;
    let noneLine: ReturnType<typeof buildJournalLine> = null;
    try {
      noneLine = buildJournalLine(cidOf(1), outcomeOf(none));
    } catch (e) {
      noneErr = e;
    }
    expect(noneErr).toBeUndefined();
    expect(noneLine).toBeNull();
    let emptyErr: unknown;
    let emptyLine: ReturnType<typeof buildJournalLine> = null;
    try {
      emptyLine = buildJournalLine(cidOf(1), outcomeOf({ ...base, looks: [] }));
    } catch (e) {
      emptyErr = e;
    }
    expect(emptyErr).toBeUndefined();
    expect(emptyLine).toBeNull();
  });
  it('候选 id 不合 schema → 抛错(由 sink 记 journal_write_failed),不产出坏行', () => {
    expect(() => buildJournalLine('bad id', outcomeOf(base))).toThrow();
  });
  it('行的键集合恰为契约集合:不含路径 / 项目键 / 时间戳 / 正文 / 正向字段', () => {
    let err: unknown;
    let line: ReturnType<typeof buildJournalLine> = null;
    try {
      line = buildJournalLine(cidOf(1), outcomeOf(base));
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(line).not.toBeNull();
    const keys = new Set<string>();
    const walk = (v: unknown): void => {
      if (typeof v !== 'object' || v === null) return;
      for (const [k, x] of Object.entries(v)) {
        keys.add(k);
        walk(x);
      }
    };
    walk(line);
    expect([...keys].sort()).toEqual(
      [
        'arms',
        'boundary',
        'c1',
        'c2',
        'c3',
        'c6',
        'candidate_id',
        'control',
        'events',
        'info_time',
        'look_k',
        'metrics',
        'p',
        'plan_version',
        'schema_version',
        'segment_seq',
        'sessions',
        'status',
        'treat',
      ].sort(),
    );
    expect(JSON.stringify(line)).not.toMatch(/\/|project|would_adopt|better/);
  });
});

// ---------------------------------------------------------------- 写入口
describe('makeJournalSink', () => {
  it('属性:行数 = 有有效查看且非 unavailable / paused 的不同键数;每行过 schema;重放逐字节相同', async () => {
    const out = await fc.check(
      fc.asyncProperty(seqArb, async (seq) => {
        const run = async (): Promise<string> => {
          const f = new MemFile();
          const sink = makeJournalSink(f, new Audit());
          for (const s of seq) await sink.record(cidOf(s.cid), outcomeOf(s));
          return f.text ?? '';
        };
        const a = await run();
        const b = await run();
        if (a !== b) return false;
        const want = new Set(seq.map(expectedKey).filter((k): k is string => k !== null));
        const got = parseJournal(a);
        if (got.bad !== 0 || got.lines.length !== want.size) return false;
        const lines = a.split('\n').filter((l) => l !== '');
        return (
          lines.length === want.size &&
          lines.every((l) => RsiEvalJournalLineSchema.safeParse(JSON.parse(l)).success) &&
          got.lines.every((l) => want.has(`${l.candidate_id}|${l.segment_seq}|${l.look_k}`))
        );
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('属性:同键幂等——重复记 / 并发记同一产出,文件里只有一行,且与记一次的字节相同', async () => {
    const out = await fc.check(
      fc.asyncProperty(specArb, fc.integer({ min: 2, max: 5 }), async (s, n) => {
        const once = new MemFile();
        await makeJournalSink(once, new Audit()).record(cidOf(s.cid), outcomeOf(s));
        const seqF = new MemFile();
        const seqSink = makeJournalSink(seqF, new Audit());
        for (let i = 0; i < n; i++) await seqSink.record(cidOf(s.cid), outcomeOf(s));
        const conF = new MemFile();
        const conSink = makeJournalSink(conF, new Audit());
        await Promise.all(
          Array.from({ length: n }, () => conSink.record(cidOf(s.cid), outcomeOf(s))),
        );
        return (once.text ?? '') === (seqF.text ?? '') && (once.text ?? '') === (conF.text ?? '');
      }),
      { seed: SEED, numRuns: NUM_RUNS },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('另起一个 sink(新一轮、同一文件)同键仍不重复;不同键追加', async () => {
    const f = new MemFile();
    const o = outcomeOf({
      kind: 'no_harm',
      cid: 1,
      segs: 0,
      looks: [{ valid: true, p: 0.5, boundary: 0.1, t: 0.1 }],
      treat: 1,
      control: 1,
      te: 0,
      ce: 0,
    });
    await makeJournalSink(f, new Audit()).record(cidOf(1), o);
    await makeJournalSink(f, new Audit()).record(cidOf(1), o);
    expect(parseJournal(f.text ?? '').lines).toHaveLength(1);
    await makeJournalSink(f, new Audit()).record(cidOf(2), o);
    expect(parseJournal(f.text ?? '').lines).toHaveLength(2);
  });

  it('属性:读 / 追加抛错、丢写时永不抛;失败只记 journal_write_failed(审计端口也抛时同样吞掉)', async () => {
    const out = await fc.check(
      fc.asyncProperty(
        seqArb,
        fc.constantFrom<Fault>('read_throws', 'append_throws', 'drop', 'slow_append'),
        fc.boolean(),
        async (seq, fault, auditThrows) => {
          const f = new MemFile(fault);
          const audit = new Audit(auditThrows);
          const sink = makeJournalSink(f, audit);
          for (const s of seq) {
            try {
              const r = await sink.record(cidOf(s.cid), outcomeOf(s)); // 不得 reject
              if (r !== undefined) return false;
            } catch {
              return false;
            }
          }
          if (fault === 'read_throws' || fault === 'append_throws') {
            // 每个应写的产出各记一次失败(同键不会因为失败而被「已写」跳过);没有行落盘
            const expectedFails = seq.filter((s) => expectedKey(s) !== null).length;
            return audit.failed.length === expectedFails && (f.text ?? '') === '';
          }
          return audit.failed.length === 0;
        },
      ),
      { seed: SEED, numRuns: NUM_RUNS },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('失败阶段:读失败记 read、追加失败记 append、行构造失败记 build', async () => {
    const o = outcomeOf({
      kind: 'no_harm',
      cid: 1,
      segs: 0,
      looks: [{ valid: true, p: 0.5, boundary: 0.1, t: 0.1 }],
      treat: 1,
      control: 1,
      te: 0,
      ce: 0,
    });
    for (const [fault, cid, cause] of [
      ['read_throws', cidOf(1), 'read'],
      ['append_throws', cidOf(1), 'append'],
      ['none', 'bad id', 'build'],
    ] as const) {
      const audit = new Audit();
      let err: unknown;
      try {
        await makeJournalSink(new MemFile(fault), audit).record(cid, o);
      } catch (e) {
        err = e;
      }
      expect(err, fault).toBeUndefined();
      // build 阶段且 id 不合 schema:不透传原始文本
      expect(audit.failed, fault).toEqual([
        { candidate_id: cause === 'build' ? null : cid, cause },
      ]);
    }
  });

  it('撕裂尾(上次写到一半):新行不接在残行后面;残行算 bad,不阻断其它行', async () => {
    const f = new MemFile();
    f.text = '{"schema_version":1,"candi';
    const o = outcomeOf({
      kind: 'harm',
      cid: 1,
      segs: 0,
      looks: [{ valid: true, p: 0.01, boundary: 0.02, t: 0.3 }],
      treat: 10,
      control: 10,
      te: 4,
      ce: 1,
    });
    await makeJournalSink(f, new Audit()).record(cidOf(1), o);
    const r = parseJournal(f.text);
    expect(r.lines).toHaveLength(1);
    expect(r.bad).toBe(1);
  });

  it('只读口:不存在 = 空;含坏行与重复行时坏行计数、重复只留第一行', async () => {
    expect(await readJournal(new MemFile())).toEqual({ lines: [], bad: 0 });
    const f = new MemFile();
    const o = outcomeOf({
      kind: 'no_harm',
      cid: 1,
      segs: 0,
      looks: [{ valid: true, p: 0.5, boundary: 0.1, t: 0.1 }],
      treat: 1,
      control: 1,
      te: 0,
      ce: 0,
    });
    await makeJournalSink(f, new Audit()).record(cidOf(1), o);
    expect(f.text).not.toBeNull();
    const one = f.text as string;
    expect(one.length).toBeGreaterThan(0);
    f.text = `${one}${one}not json\n{"schema_version":1,"would_adopt":true}\n`;
    const r = await readJournal(f);
    expect(r.lines).toHaveLength(1);
    expect(r.bad).toBe(2);
  });
});

// ---------------------------------------------------------------- 旁路不变量
/**
 * 调用点的形状:先做完所有转移(这里用一个确定性的假转移,记下顺序与结果),最后 `flushJournal`,返回转移结果。
 * 与 `assemble-personal.ts` 的 `runAnalysisStep` 同一顺序(下面的静态守卫钉住真实文件里的位置)。
 */
async function stepWith(
  sink: JournalSink | undefined,
  seq: readonly OutSpec[],
): Promise<{ out: unknown; transitions: string[] }> {
  const transitions: string[] = [];
  let out: unknown = { kind: 'done' };
  const entries: Array<{ id: string; o: AnalysisOutcome }> = [];
  for (const s of seq) {
    const o = outcomeOf(s);
    if (o.kind === 'unavailable' || o.kind === 'paused') continue;
    entries.push({ id: cidOf(s.cid), o });
    if (o.kind === 'harm') {
      transitions.push(`rollback:${cidOf(s.cid)}`);
      out = { kind: 'incomplete', why: `rolled:${cidOf(s.cid)}` };
    }
  }
  await flushJournal(sink, entries);
  return { out, transitions };
}

describe('旁路不变量:sink 抛错 / 慢 / 丢写时调用点结果与无 sink 逐字段相同', () => {
  const sinks: Record<string, () => JournalSink> = {
    sync_throw: () => ({
      record() {
        throw new Error('boom');
      },
    }),
    async_reject: () => ({ record: () => Promise.reject(new Error('boom')) }),
    slow: () => ({
      async record() {
        for (let i = 0; i < 50; i++) await Promise.resolve();
      },
    }),
    dropped: () => ({ record: () => Promise.resolve() }),
    real_failing_file: () => makeJournalSink(new MemFile('append_throws'), new Audit(true)),
    real_dropping_file: () => makeJournalSink(new MemFile('drop'), new Audit()),
    real_ok: () => makeJournalSink(new MemFile(), new Audit()),
  };
  for (const [name, mk] of Object.entries(sinks)) {
    it(`${name}`, async () => {
      const out = await fc.check(
        fc.asyncProperty(seqArb, async (seq) => {
          const bare = await stepWith(undefined, seq);
          try {
            const withSink = await stepWith(mk(), seq);
            return JSON.stringify(withSink) === JSON.stringify(bare);
          } catch {
            return false;
          }
        }),
        { seed: SEED, numRuns: NUM_RUNS },
      );
      expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
    });
  }
  it('一个条目的 sink 失败不让后面的条目被跳过', async () => {
    const seen: string[] = [];
    const sink: JournalSink = {
      async record(id) {
        seen.push(id);
        if (seen.length === 1) throw new Error('boom');
      },
    };
    const o = outcomeOf({
      kind: 'no_harm',
      cid: 1,
      segs: 0,
      looks: [{ valid: true, p: 0.5, boundary: 0.1, t: 0.1 }],
      treat: 1,
      control: 1,
      te: 0,
      ce: 0,
    });
    let err: unknown;
    try {
      await flushJournal(sink, [
        { id: cidOf(1), o },
        { id: cidOf(2), o },
        { id: cidOf(3), o },
      ]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(seen).toEqual([cidOf(1), cidOf(2), cidOf(3)]);
  });
});

// ---------------------------------------------------------------- 调用点守卫
describe('assemble-personal.ts 调用点:只有一处,排在所有转移之后', () => {
  const src = readTextSync(path.join(REPO_ROOT, 'src/rsi/assemble-personal.ts'));
  const start = src.indexOf('const runAnalysisStep = round.writeAdapter(');
  const end = src.indexOf('const limitRollback', start);
  const body = src.slice(start, end);
  it('步骤体内找得到,且 journalSink 只在声明与 flushJournal 参数两处被引用(含解构写法)', () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(src.match(/\bjournalSink\b/g)).toHaveLength(2);
    expect(src.match(/deps\.journalSink/g)).toHaveLength(1);
    expect(body).toContain('flushJournal(deps.journalSink, journaled)');
    expect(src.match(/flushJournal\(/g)).toHaveLength(1);
  });
  it('journalSink 引用计数守卫有负例:解构 / 多处引用被数出来', () => {
    const count = (t: string) => t.match(/\bjournalSink\b/g)?.length ?? 0;
    expect(count('journalSink?: S;\nflushJournal(deps.journalSink, j);')).toBe(2);
    expect(
      count('journalSink?: S;\nconst { journalSink } = deps;\nflushJournal(journalSink, j);'),
    ).toBe(3);
  });
  it('flush 在 onAnalysisOutcome / limitRollback 之后、return out 之前;journaled 只收有产出的(unavailable / paused 之后)', () => {
    const at = (needle: string, from: 'first' | 'last' = 'first', start = 0): number => {
      const i = from === 'first' ? body.indexOf(needle, start) : body.lastIndexOf(needle);
      expect(i, `找不到 ${needle}`).toBeGreaterThanOrEqual(0);
      return i;
    };
    const flush = at('flushJournal(');
    expect(flush).toBeGreaterThan(at('await onAnalysisOutcome(', 'last'));
    expect(flush).toBeGreaterThan(at('await limitRollback(', 'last'));
    expect(flush).toBeLessThan(at('return out;', 'first', flush));
    expect(at('journaled.push(')).toBeGreaterThan(at("o.kind === 'paused'"));
    // flush 不在 for 循环体里:缩进与 `let out` 同级(循环体里会更深),且在循环闭合之后
    const indentOf = (needle: string): number => {
      const i = at(needle);
      return i - (body.lastIndexOf('\n', i) + 1);
    };
    expect(indentOf('await flushJournal(')).toBe(indentOf('let out: StepOutcome'));
    expect(indentOf('for (const rec of canary)')).toBe(indentOf('let out: StepOutcome'));
  });
  it('sink 不进任何转移 / 回滚写适配器的参数', () => {
    expect(body).not.toMatch(/rollback\([^)]*journal/i);
    expect(body).not.toMatch(/onAnalysisOutcome\([^)]*journal/i);
  });
});

// ---------------------------------------------------------------- arms 取该次查看前缀(真实分析核心)
describe('arms = 最后有效查看前缀上、与主判据同一批分层数据的计数', () => {
  const analyze = (
    n: number,
    f: (i: number, arm: 'treat' | 'control') => number,
    permutations = 200,
  ) =>
    analyzeSegment({
      assembled: assembled(
        alternating(n, (i, arm) => {
          const v = f(i, arm);
          return { c1: v, primary: v };
        }),
      ),
      random: seededRandom('b-journal'),
      c4Bytes: 100,
      config: { ...DEFAULT_ANALYSIS_CONFIG, permutations },
    });
  const outcomeFrom = (a: ReturnType<typeof analyze>): AnalysisOutcome => ({
    kind: a.kind,
    analysis: a,
    audit: {} as never,
  });
  /** 独立口径:前 prefix 个会话(偶数序号 control、奇数 treat,同一项目一层) */
  const expectArms = (prefix: number, f: (i: number, arm: 'treat' | 'control') => number) => {
    const r = {
      treat: { sessions: 0, events: 0 },
      control: { sessions: 0, events: 0 },
    };
    for (let i = 0; i < prefix; i++) {
      const arm = i % 2 === 0 ? 'control' : 'treat';
      r[arm].sessions++;
      r[arm].events += f(i, arm);
    }
    return r;
  };
  const f = (i: number, arm: 'treat' | 'control') => (arm === 'treat' ? 3 : i % 4 === 0 ? 1 : 0);

  it('尾段会话:25 个会话、每 10 个一次查看 → 行是第 2 次查看(前缀 20),不计尾部 5 个', () => {
    const a = analyze(25, f);
    let err: unknown;
    let line: ReturnType<typeof buildJournalLine> = null;
    try {
      line = buildJournalLine(cidOf(1), outcomeFrom(a));
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(line).not.toBeNull();
    expect(line!.look_k).toBe(2);
    expect(line!.arms).toEqual(expectArms(20, f));
  });
  it('harm 早停:行的 look_k 是越界那次,会话数是该前缀而不是整段 120', () => {
    const a = analyze(120, f, DEFAULT_ANALYSIS_CONFIG.permutations);
    expect(a.kind).toBe('harm');
    let err: unknown;
    let line: ReturnType<typeof buildJournalLine> = null;
    try {
      line = buildJournalLine(cidOf(1), outcomeFrom(a));
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(line).not.toBeNull();
    expect(line!.look_k).toBe(a.harm?.k);
    expect(line!.arms).toEqual(expectArms(line!.look_k * 10, f));
    expect(line!.arms.treat.sessions + line!.arms.control.sessions).toBeLessThan(120);
  });
  it('末查看无效回退:行取更早的有效查看的计数(分析核心的查看序列单调,这里用该核心给的 looks 改末项为无效)', () => {
    const a = analyze(30, f);
    const looks = a.looks.map((l, i) => (i === a.looks.length - 1 ? { ...l, valid: false } : l));
    let err: unknown;
    let line: ReturnType<typeof buildJournalLine> = null;
    try {
      line = buildJournalLine(cidOf(1), outcomeFrom({ ...a, looks }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(line).not.toBeNull();
    expect(line!.look_k).toBe(a.looks.length - 1);
    expect(line!.arms).toEqual(expectArms((a.looks.length - 1) * 10, f));
  });
  it('资格与分层剔除:eligible:false 会话与单组不足的层不计入;arms 与手算一致且严格小于原始前缀', () => {
    // 30 个会话(偶数 control、奇数 treat):
    //  0..19 项目 pA(各 10)· 20..23 项目 pB(各 2,可用层)· 24..26 项目 pC(control 2 / treat 1,不可用且无处并入 → 剔除)
    //  27..29 项目 pA 但 eligible:false(不计入)
    const projectOf = (i: number) => (i < 20 ? 'pA' : i < 24 ? 'pB' : i < 27 ? 'pC' : 'pA');
    const sessions = alternating(30, (i) => ({
      project_key: projectOf(i),
      eligible: i < 27,
      primary: i % 3,
      c1: i % 3,
    }));
    const a = analyzeSegment({
      assembled: assembled(sessions),
      random: seededRandom('b-journal'),
      c4Bytes: 100,
      config: { ...DEFAULT_ANALYSIS_CONFIG, permutations: 200 },
    });
    let err: unknown;
    let line: ReturnType<typeof buildJournalLine> = null;
    try {
      line = buildJournalLine(cidOf(1), outcomeFrom(a));
    } catch (e) {
      err = e;
    }
    expect(err).toBeUndefined();
    expect(line).not.toBeNull();
    const prefix = (line as NonNullable<typeof line>).look_k * 10;
    expect(prefix).toBeGreaterThanOrEqual(30);
    // 独立手算:资格成立 → 按项目分组 → 两组都 ≥ MIN_ARM_PER_STRATUM 才留
    const groups = new Map<string, { t: number[]; c: number[] }>();
    for (const x of sessions.slice(0, prefix)) {
      if (!x.eligible) continue;
      const g = groups.get(x.project_key) ?? { t: [], c: [] };
      (x.arm === 'treat' ? g.t : g.c).push(x.primary);
      groups.set(x.project_key, g);
    }
    const want = {
      treat: { sessions: 0, events: 0 },
      control: { sessions: 0, events: 0 },
    };
    for (const g of groups.values()) {
      if (g.t.length < MIN_ARM_PER_STRATUM || g.c.length < MIN_ARM_PER_STRATUM) continue;
      want.treat.sessions += g.t.length;
      want.treat.events += g.t.reduce((x, y) => x + y, 0);
      want.control.sessions += g.c.length;
      want.control.events += g.c.reduce((x, y) => x + y, 0);
    }
    expect(want.treat.sessions).toBe(12);
    expect(want.control.sessions).toBe(12);
    expect(line!.arms).toEqual(want);
    const total = line!.arms.treat.sessions + line!.arms.control.sessions;
    expect(total).toBeLessThan(prefix);
    expect(total).toBeLessThan(sessions.slice(0, prefix).filter((x) => x.eligible).length);
  });
  it('属性:同键重放逐字节相同——同一查看之后再多的会话,行不变', async () => {
    const out = await fc.check(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 40, maxLength: 40 }),
        fc.integer({ min: 2, max: 3 }),
        fc.integer({ min: 0, max: 9 }),
        fc.integer({ min: 0, max: 9 }),
        (vals, d, r1, r2) => {
          const g = (i: number) => vals[i] as number;
          const lineAt = (n: number): string | null => {
            const a = analyze(n, (i) => g(i));
            const l = buildJournalLine(cidOf(1), outcomeFrom(a));
            // 夹具下 C6 恒可检:行必须存在,否则两侧都是 null 会空过
            if (l === null) return null;
            return canonicalJsonLine(l);
          };
          const x = lineAt(10 * d + r1);
          const y = lineAt(10 * d + r2);
          return x !== null && x.length > 0 && x === y;
        },
      ),
      { seed: SEED, numRuns: 40 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });
});

// ---------------------------------------------------------------- 决策路径 / 生产闭包不引用读口
const Q = `['"\`]`;
const MOD = String.raw`[^'"\`]*\/journal(?:-file)?(?:\.[jt]s)?`;
const JOURNAL_IMPORT = new RegExp(
  String.raw`import\s+(type\s+)?\{([^}]*)\}\s*from\s*${Q}(${MOD})${Q}`,
  'g',
);
const ALLOWED_IN_ASSEMBLE = new Set(['flushJournal', 'JournalSink']);
const SCOPE =
  /^src\/rsi\/(analysis\/|personal\/|canary\/|services\/|worker[^/]*\.ts$|hook-entry\.ts$|l0\/)/;
const OWN = /^src\/rsi\/analysis\/journal(?:-file)?\.ts$/;
/** 违规:范围内的文件(日志自己除外)任何 import 日志模块;assemble-personal 只许 flushJournal / JournalSink */
function journalImportOffenders(sources: ReadonlyMap<string, string>): string[] {
  const bad = new Set<string>();
  for (const [file, text] of sources) {
    if (OWN.test(file)) continue;
    const isAssemble = file === 'src/rsi/assemble-personal.ts';
    if (!isAssemble && !SCOPE.test(file)) continue;
    // 任何指向日志模块的说明符(命名 / 命名空间 / 默认 / 动态导入 / 再导出)
    if (!SPEC.test(text)) continue;
    if (!isAssemble) {
      bad.add(file);
      continue;
    }
    // assemble-personal:只许 `import { flushJournal, type JournalSink } from …`
    const named = [...text.matchAll(JOURNAL_IMPORT)];
    const specCount = [...text.matchAll(new RegExp(SPEC.source, 'g'))].length;
    const okNames = named.every((m) =>
      (m[2] as string)
        .split(',')
        .map((x) => x.trim().replace(/^type\s+/, ''))
        .filter((x) => x !== '')
        .every((n) => ALLOWED_IN_ASSEMBLE.has(n)),
    );
    if (named.length !== specCount || !okNames) bad.add(file);
  }
  return [...bad].sort();
}
const SPEC = new RegExp(
  String.raw`(?:from\s*|import\s*\(\s*|import\s*|require\(\s*)${Q}${MOD}${Q}`,
);
describe('日志读口不被决策路径 / worker / hook-entry 引用', () => {
  it('真实树:无违规;assemble-personal 只导入 flushJournal 与 JournalSink', async () => {
    const src = await loadTree(REPO_ROOT, 'src');
    expect([...src.keys()].some((k) => k === 'src/rsi/analysis/journal.ts')).toBe(true);
    expect(journalImportOffenders(src)).toEqual([]);
  });
  it('负例:内存源串里各类违规都被抓到', () => {
    const imp = (n: string, from = '../analysis/journal.js') =>
      `import { ${n} } from '${from}';\nexport const x = ${n.split(',')[0]?.trim()};\n`;
    const bad = journalImportOffenders(
      new Map([
        ['src/rsi/personal/a.ts', imp('readJournal')],
        ['src/rsi/canary/b.ts', imp('parseJournal')],
        ['src/rsi/worker-entry.ts', imp('makeJournalFilePort', './analysis/journal-file.js')],
        ['src/rsi/hook-entry.ts', imp('readJournal', './analysis/journal.js')],
        ['src/rsi/analysis/run.ts', imp('buildJournalLine', './journal.js')],
        ['src/rsi/assemble-personal.ts', imp('flushJournal, readJournal', './analysis/journal.js')],
        ['src/rsi/personal/ok.ts', 'export const y = 1;\n'],
      ]),
    );
    expect(bad).toEqual([
      'src/rsi/analysis/run.ts',
      'src/rsi/assemble-personal.ts',
      'src/rsi/canary/b.ts',
      'src/rsi/hook-entry.ts',
      'src/rsi/personal/a.ts',
      'src/rsi/worker-entry.ts',
    ]);
    // 引号 / 空白 / 副作用导入 / 后缀 / 反引号动态导入 / services 目录
    const variants = journalImportOffenders(
      new Map([
        ['src/rsi/assemble-personal.ts', 'import { readJournal } from "./analysis/journal.js";\n'],
        ['src/rsi/personal/dq.ts', 'import { parseJournal } from"../analysis/journal.js";\n'],
        ['src/rsi/personal/side.ts', "import '../analysis/journal.js';\n"],
        ['src/rsi/personal/ts.ts', "import { readJournal } from '../analysis/journal.ts';\n"],
        ['src/rsi/personal/bt.ts', 'const m = await import(`../analysis/journal-file.js`);\n'],
        ['src/rsi/services/s.ts', "import { readJournal } from '../analysis/journal.js';\n"],
        ['src/rsi/assemble-worker.ts', "import { readJournal } from './analysis/journal.js';\n"],
      ]),
    );
    expect(variants).toEqual([
      'src/rsi/assemble-personal.ts',
      'src/rsi/personal/bt.ts',
      'src/rsi/personal/dq.ts',
      'src/rsi/personal/side.ts',
      'src/rsi/personal/ts.ts',
      'src/rsi/services/s.ts',
    ]);
    const okAssemble = journalImportOffenders(
      new Map([
        [
          'src/rsi/assemble-personal.ts',
          "import { flushJournal, type JournalSink } from './analysis/journal.js';\n",
        ],
      ]),
    );
    expect(okAssemble).toEqual([]);
  });
});
