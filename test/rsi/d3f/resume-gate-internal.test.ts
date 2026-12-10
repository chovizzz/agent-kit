/**
 * D3f / W0-41:`rsi auto resume` 对 `gate_internal` 的重查。
 * 用例走真 `runAutoFamily` + 假写端口(假件遵守同一份 `HoldFacts` 契约:单次快照 {holds, why});探针本身的行为在 gate-globals-probe / b-hold-facts。
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { RSI_AUTO_PAUSE_REASONS, type RsiAutoPauseReason } from '../../../src/contracts/rsi.js';
import {
  RSI_RESUME_RECHECK,
  resume as computeResume,
  type AutoPauseState,
} from '../../../src/rsi/personal/breaker.js';
import { B_MARKER, makeFx, runWrite } from '../auto/write-fixture.js';

const S = (reasons: RsiAutoPauseReason[]): AutoPauseState => ({
  reasons,
  diverged: false,
  owner_changed: false,
});

describe('resume × gate_internal', () => {
  it('探针 ok(gate_internal 不在快照):清码 + 写解除证据;B 在 → PENDING(B 留给 worker 删,resume 不碰)', async () => {
    const fx = makeFx();
    fx.pause.state = S(['gate_internal']);
    fx.breaker.marker = B_MARKER();
    const r = await runWrite('auto', ['resume'], fx);
    expect([r.code, r.err]).toEqual([
      0,
      'RSI_AUTO_RESUME_PENDING breaker_marker=pending paused=yes\n',
    ]);
    expect(r.out).toContain('cleared=gate_internal');
    expect(fx.pause.writes[0]).toMatchObject({ reasons: [], released_marker_id: 'b'.repeat(16) });
    expect(fx.breaker.marker).not.toBeNull();
  });
  it('探针失败(gate_internal 在快照,why=kit_rows):退 1,BLOCKED 行带 probe=,state 不写,B 不动;--json 顶层给 probe,remaining 仍是码数组', async () => {
    const fx = makeFx();
    fx.pause.state = S(['gate_internal']);
    fx.breaker.marker = B_MARKER();
    fx.holds.add('gate_internal');
    fx.holdWhy.set('gate_internal', 'kit_rows');
    const r = await runWrite('auto', ['resume'], fx);
    expect(r.code).toBe(1);
    expect(r.err).toBe('RSI_AUTO_RESUME_BLOCKED reason=gate_internal probe=kit_rows\n');
    expect(fx.pause.writes).toEqual([]);
    expect(fx.breaker.marker).not.toBeNull();
    const j = await runWrite('auto', ['resume', '--json'], fx);
    expect(j.code).toBe(1);
    const doc = JSON.parse(j.out) as { remaining: string[]; probe?: string };
    expect(doc.remaining).toEqual(['gate_internal']);
    expect(doc.probe).toBe('kit_rows');
  });
  it('只有 personal_repo_invalid 成立(探针 ok):gate_internal 仍被挡,但没有 probe= 键(原因不是探针)', async () => {
    const fx = makeFx();
    fx.pause.state = S(['gate_internal']);
    fx.holds.add('personal_repo_invalid');
    const r = await runWrite('auto', ['resume'], fx);
    expect(r.code).toBe(1);
    expect(r.err).toBe('RSI_AUTO_RESUME_BLOCKED reason=gate_internal\n');
  });
  it('apply_failed / budget_high_legacy 恒在快照里(V1 无数据源)不再挡 gate_internal;rollback_storm 仍被它们挡(不放宽)', async () => {
    const fx = makeFx();
    fx.pause.state = S(['gate_internal', 'rollback_storm']);
    fx.holds.add('apply_failed');
    fx.holds.add('budget_high_legacy');
    const r = await runWrite('auto', ['resume'], fx);
    expect(r.code).toBe(1);
    expect(r.err).toBe('RSI_AUTO_RESUME_BLOCKED reason=rollback_storm\n');
    expect(r.out).toContain('cleared=gate_internal');
    expect(fx.pause.writes[0]?.reasons).toEqual(['rollback_storm']);
  });
});

const FOUR: readonly RsiAutoPauseReason[] = [
  'gate_internal',
  'apply_failed',
  'personal_repo_invalid',
  'budget_high_legacy',
];

describe('resume 不变量(fast-check)', () => {
  it('任何探针失败路径(gate_internal 在快照里)resume 后 gate_internal 仍在 state,B 与 U 不被改,且不输出 RESUMED', async () => {
    const codes = fc.constantFrom(
      'kit_rows',
      'budget_profile',
      'budget_inputs',
      'index_unreadable',
      'presets_unreadable',
      'records_unreadable',
      'ledger_unreadable',
      'unwired',
      'probe_timeout',
      'probe_error',
    );
    const others = fc.subarray(
      RSI_AUTO_PAUSE_REASONS.filter((c) => c !== 'gate_internal' && c !== 'user_paused'),
    );
    const extraHolds = fc.subarray([...FOUR]);
    await fc.assert(
      fc.asyncProperty(codes, others, extraHolds, fc.boolean(), async (code, rest, eh, hasB) => {
        const fx = makeFx();
        fx.pause.state = S(['gate_internal', ...rest]);
        if (hasB) fx.breaker.marker = B_MARKER();
        for (const h of eh) fx.holds.add(h);
        fx.holds.add('gate_internal');
        fx.holdWhy.set('gate_internal', code);
        const bBefore = fx.breaker.marker;
        const r = await runWrite('auto', ['resume'], fx);
        const last = fx.pause.writes.at(-1);
        const stateNow = last?.reasons ?? fx.pause.state.reasons;
        return (
          stateNow.includes('gate_internal') &&
          r.code === 1 &&
          !r.err.includes('RSI_AUTO_RESUMED') &&
          r.err.includes(`reason=gate_internal probe=${code}`) &&
          fx.breaker.marker === bBefore
        );
      }),
      { numRuns: 80 },
    );
  });
  it('rollback_storm 与基线逐字相同:被清除 ⇔ 四项里没有任何一项在快照;gate_internal 被清除 ⇔ 自己与 personal_repo_invalid 都不在', () => {
    fc.assert(
      fc.property(fc.subarray([...RSI_AUTO_PAUSE_REASONS]), (held) => {
        const hs = new Set(held);
        const rs = computeResume(S(['rollback_storm']), (c) => hs.has(c));
        const baseline = FOUR.every((c) => !hs.has(c));
        const gi = computeResume(S(['gate_internal']), (c) => hs.has(c));
        const giExpected = !hs.has('gate_internal') && !hs.has('personal_repo_invalid');
        return (
          rs.cleared.includes('rollback_storm') === baseline &&
          gi.cleared.includes('gate_internal') === giExpected
        );
      }),
      { numRuns: 200 },
    );
    expect(RSI_RESUME_RECHECK.rollback_storm).toEqual(FOUR);
  });
});
