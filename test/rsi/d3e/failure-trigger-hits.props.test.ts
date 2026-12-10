/**
 * D3e W0-42 性质测试(fast-check,固定种子):`failureTriggerHits` 的命中数
 *  (a) = Σ_会话 的单会话命中数,与信号到达顺序 / 分块 / 重复出现无关;
 *  (b) 加入无关工具(其它会话里的别的工具)的信号不降低命中数;
 *  (c) 窗口外会话(及其信号)任意增删不改结果。
 * 每条性质另有「非空转」断言:生成器确实产出过命中 > 0 的样本。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { LoadedSignal } from '../../../src/reflect/types.js';
import { makeGateContextReader } from '../../../src/rsi/personal/facts/gate-context-reader.js';
import type { ClusterSignature } from '../../../src/rsi/personal/gate-types.js';
import {
  countSignatureHitEvents,
  type ShadowObservation,
} from '../../../src/rsi/personal/shadow-count.js';
import { NOW, sessRef, sigId } from '../personal/w3-fixture.js';

/** 固定种子:变更须走评审,回归集靠它复现 */
const RUNS = { numRuns: 500, seed: 20261210 } as const;

type Op =
  | { k: 'call'; tool: 'Bash' | 'Edit' }
  | { k: 'fail'; cls?: 'timeout' | 'not_found' }
  | { k: 'user' };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.constantFrom<Op>({ k: 'call', tool: 'Bash' }, { k: 'call', tool: 'Edit' }),
  },
  {
    weight: 3,
    arbitrary: fc.constantFrom<Op>(
      { k: 'fail' },
      { k: 'fail', cls: 'timeout' },
      { k: 'fail', cls: 'not_found' },
    ),
  },
  { weight: 1, arbitrary: fc.constant<Op>({ k: 'user' }) },
);
/** 会话 1..3,每个会话 0..14 个按 event_index 递增的操作 */
const specArb = fc.array(fc.array(opArb, { maxLength: 14 }), { minLength: 1, maxLength: 3 });
const sigArb: fc.Arbitrary<ClusterSignature> = fc.constantFrom<ClusterSignature>(
  { kind: 'tool', tool_name: 'Bash' },
  { kind: 'tool', tool_name: 'Bash', tool_error_class: 'timeout' },
  { kind: 'tool', tool_name: 'Edit' },
);

let counter = 0;
function build(session: number, ops: readonly Op[], tool0?: string): LoadedSignal[] {
  return ops.map((op, i) => {
    counter++;
    const kind =
      op.k === 'call' ? 'tool_call' : op.k === 'fail' ? 'tool_result_failed' : 'user_message';
    return {
      sig_id: sigId(counter),
      agent: 'claude',
      agent_version: '2.1.0',
      agent_version_source: 'session_meta',
      session_ref: sessRef(session),
      project_key: 'p',
      ts: '2026-11-05T00:00:00Z',
      type: 'event',
      excerpt_redacted: '',
      external_content: false,
      confidence: 1,
      loaded_rule_ids: [],
      event_kind: kind,
      event_index: i,
      ...(op.k === 'call' ? { tool_name: tool0 ?? op.tool } : {}),
      ...(op.k === 'fail' && op.cls !== undefined ? { tool_error_class: op.cls } : {}),
    } as unknown as LoadedSignal;
  });
}
const obsOf = (signals: LoadedSignal[], n: number): ShadowObservation => ({
  sessions: Array.from({ length: n }, (_, i) => ({
    session_ref: sessRef(i + 1),
    ts: '2026-11-05T00:00:00Z',
  })),
  signals,
});
const hits = (sig: ClusterSignature, o: ShadowObservation): number =>
  countSignatureHitEvents(sig, o);

describe('failureTriggerHits 性质:命中数与到达顺序 / 分块 / 重复无关', () => {
  it('(a) 命中数 = Σ 单会话命中数;打乱顺序、重复整批信号不改变', () => {
    let positive = 0;
    fc.assert(
      fc.property(
        specArb,
        sigArb,
        fc.array(fc.integer(), { minLength: 64, maxLength: 64 }),
        (spec, sig, keys) => {
          const per = spec.map((ops, i) => build(i + 1, ops));
          const all = per.flat();
          const total = hits(sig, obsOf(all, spec.length));
          const bySession = per.reduce(
            (acc, list, i) =>
              acc + hits(sig, { sessions: obsOf([], spec.length).sessions, signals: list }),
            0,
          );
          expect(total).toBe(bySession);
          const shuffled = all
            .map((s, i) => ({ s, k: keys[i % keys.length] ?? 0, i }))
            .sort((x, y) => x.k - y.k || x.i - y.i)
            .map((x) => x.s);
          expect(hits(sig, obsOf(shuffled, spec.length))).toBe(total);
          expect(hits(sig, obsOf([...all, ...shuffled], spec.length))).toBe(total);
          if (total > 0) positive++;
        },
      ),
      RUNS,
    );
    expect(positive, '生成器必须产出过命中 > 0 的样本').toBeGreaterThan(0);
  });

  it('(b) 加入无关工具信号不降低命中数', () => {
    let positive = 0;
    fc.assert(
      fc.property(specArb, sigArb, specArb, (spec, sig, extra) => {
        const all = spec.flatMap((ops, i) => build(i + 1, ops));
        const before = hits(sig, obsOf(all, spec.length + extra.length));
        // 无关会话:另起会话号,工具一律是 Zzz(不会是 Bash / Edit)
        const noise = extra.flatMap((ops, i) => build(spec.length + i + 1, ops, 'Zzz'));
        const after = hits(sig, obsOf([...all, ...noise], spec.length + extra.length));
        expect(after).toBeGreaterThanOrEqual(before);
        if (before > 0) positive++;
      }),
      RUNS,
    );
    expect(positive, '生成器必须产出过命中 > 0 的样本').toBeGreaterThan(0);
  });
});

describe('failureTriggerHits 性质:窗口外会话增删不改结果', () => {
  const base = {
    existing: async () => {
      throw new Error('unused');
    },
    budget: async () => {
      throw new Error('unused');
    },
    pass2: async () => ({ clean: true }),
    now: () => NOW,
  };
  // 窗口 = 近 30 个 UTC 日:起点 2026-10-12T00:00:00.000Z(含),上界 NOW(含)
  const START = Date.parse('2026-10-12T00:00:00.000Z');
  const outTs = fc.oneof(
    fc.integer({ min: 1, max: 4e10 }).map((d) => new Date(START - d).toISOString()),
    fc.integer({ min: 1, max: 4e10 }).map((d) => new Date(NOW.getTime() + d).toISOString()),
  );

  it('(c) 窗口外会话(含其信号)任意增删,读口结果不变', async () => {
    let positive = 0;
    await fc.assert(
      fc.asyncProperty(
        specArb,
        sigArb,
        specArb,
        fc.array(outTs, { minLength: 3, maxLength: 3 }),
        async (inSpec, sig, outSpec, outTimes) => {
          const inSignals = inSpec.flatMap((ops, i) => build(i + 1, ops));
          const inSessions = inSpec.map((_, i) => ({
            session_ref: sessRef(i + 1),
            ts: '2026-11-05T00:00:00Z',
          }));
          const outSignals = outSpec.flatMap((ops, i) => build(100 + i, ops));
          const outSessions = outSpec.map((_, i) => ({
            session_ref: sessRef(100 + i),
            ts: outTimes[i] ?? outTimes[0] ?? '',
          }));
          const read = (o: ShadowObservation) =>
            makeGateContextReader({
              ...base,
              observer: { observe: async () => o },
            }).failureTriggerHits(sig);
          const without = await read({ sessions: inSessions, signals: inSignals });
          const withOut = await read({
            sessions: [...inSessions, ...outSessions],
            signals: [...inSignals, ...outSignals],
          });
          expect(withOut).toBe(without);
          expect(without).toBe(hits(sig, { sessions: inSessions, signals: inSignals }));
          if (without > 0) positive++;
        },
      ),
      RUNS,
    );
    expect(positive, '生成器必须产出过命中 > 0 的样本').toBeGreaterThan(0);
  });
});
