import { describe, expect, it } from 'vitest';
import { replayText } from '../../src/budget/ledger-core.js';
import { makeBudgetEnv } from '../helpers/budget-env.js';

/**
 * KW1h(r3 未采纳小项「closeBuild 一致性」的核查结论,钉住现语义):
 * 封口(verdict 的 sealed)与终态(published / failed / vetoed / stopped)是两类 build_close 行;
 * 封口后追加终态行合法,不改变「封口后 reserve 一律 Denied(sealed)」;重复 verdict 不重复封口。
 */
const rows = (e: ReturnType<typeof makeBudgetEnv>) =>
  replayText(e.mem.readText(e.ledgerPath)).state.rows;
const closes = (e: ReturnType<typeof makeBudgetEnv>) =>
  rows(e).flatMap((r) => (r.t === 'build_close' ? [r.outcome] : []));
const req = {
  build_id: 'b-1',
  call_id: 'c1',
  attempt: 1,
  purpose: 'extract' as const,
  input_upper: 100,
  output_cap: 50,
};

describe('closeBuild 与封口', () => {
  it('verdict 封口之后 closeBuild(published) 追加终态行:两行 build_close,账本仍可重放,reserve 仍 Denied(sealed)', async () => {
    const e = makeBudgetEnv();
    await e.gate.verdict('b-1');
    await e.gate.closeBuild('b-1', 'published');
    expect(closes(e)).toEqual(['sealed', 'published']);
    expect(await e.gate.reserve(req)).toEqual({ kind: 'denied', layer: 'sealed' });
    expect(closes(e)).toEqual(['sealed', 'published']); // reserve 被拒不再追加 close
  });
  it('closeBuild 先于 verdict(stopped):之后 reserve 即 Denied(sealed);verdict 不重复写封口行', async () => {
    const e = makeBudgetEnv();
    await e.gate.closeBuild('b-1', 'stopped');
    expect(await e.gate.reserve(req)).toEqual({ kind: 'denied', layer: 'sealed' });
    await e.gate.verdict('b-1');
    expect(closes(e)).toEqual(['stopped']);
  });
  it('closeBuild 重复调用同一终态:追加不报错(终态行只用于审计,门由 closed 集合承担)', async () => {
    const e = makeBudgetEnv();
    await e.gate.closeBuild('b-1', 'failed');
    await e.gate.closeBuild('b-1', 'failed');
    expect(closes(e)).toEqual(['failed', 'failed']);
  });
});
