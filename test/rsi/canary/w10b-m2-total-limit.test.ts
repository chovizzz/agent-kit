/**
 * W10b M2(W0-53 第 3 条):纯文本输出同样受合计上限。两部分各自已封顶,正常输入到不了上限,
 * 所以这里用测试侧替身顶大 canary 部分(不给生产代码加注入缝)。
 */
import { describe, expect, it, vi } from 'vitest';
import { RSI_HINT_CANARY_TOTAL_MAX_BYTES } from '../../../src/contracts/rsi.js';
import { runHint } from '../../../src/rsi/hint.js';
import { makeTickFx, type TickFx } from '../b5a-fixture.js';
import { NOW, baseState, seed, validConfirm } from '../ro-fixture.js';

const part = vi.hoisted(() => ({ text: '' }));
vi.mock('../../../src/rsi/canary/canary-hint.js', () => ({
  runCanaryPart: async () => part.text,
}));

async function world(): Promise<TickFx> {
  const f = await makeTickFx('w10b-m2-limit-', {
    noSeed: true,
    extra: '\n[rsi.auto]\nenabled = true\n',
  });
  await seed(f, { state: baseState({ confirm: await validConfirm(f) }) });
  return f;
}

describe('pi --canary 合计上限', () => {
  it('恰好上限照常输出;多一个字节 → 空串', async () => {
    const f = await world();
    const run = () =>
      runHint(['--agent', 'pi', '--canary'], {
        env: f.env,
        now: () => new Date(Date.parse(NOW)),
        clockMs: () => 0,
        phase: 2,
        home: f.home,
      });
    part.text = 'x'.repeat(RSI_HINT_CANARY_TOTAL_MAX_BYTES);
    expect(await run()).toBe(part.text);
    part.text = 'x'.repeat(RSI_HINT_CANARY_TOTAL_MAX_BYTES + 1);
    expect(await run()).toBe('');
  });
});
