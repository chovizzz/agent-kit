/**
 * W10b M4b P2:`state.json` 在场但内容不合规 → 写标志那一步仍静音。读口是 `assembleWorkerStage` 自己装的(不是假件),静音也是真的写 `canary.json`。
 * 整轮都用坏文件时 S0 先静音,分不清是谁做的;所以只在真 worker 走到 `setFlagAndMute` 的那一刻换成坏文件,调用返回后立刻换回。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { PI_VERSION } from '../w10b-m3/fixture.js';
import { round } from '../w10b-m3/world.js';
import {
  T3,
  T4,
  T5,
  canaryText,
  collectShadow,
  putState,
  shadowWorld,
  stateText,
  writeInRound,
} from './world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

type SetFlags = () => Promise<unknown>;
const seen = vi.hoisted(() => ({
  version: '',
  /** 包住真 `setFlagAndMute` 的一次调用 */
  around: null as ((call: () => Promise<unknown>) => Promise<unknown>) | null,
}));
vi.mock('../../../src/io/agent-probe.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  runAgentVersionCommand: () => ({
    status: 0,
    signal: null,
    stdout: seen.version,
    stderr: '',
    timedOut: false,
  }),
}));
vi.mock('../../../src/rsi/assemble-personal.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/assemble-personal.js')>();
  const makeRoundAssembly: typeof real.makeRoundAssembly = (...a) => {
    const ra = real.makeRoundAssembly(...a);
    const { recovery } = ra.ports;
    const setFlagAndMute: typeof recovery.setFlagAndMute = async (f) => {
      const call = () => recovery.setFlagAndMute(f);
      return (await (seen.around?.(call) ?? call())) as Awaited<ReturnType<typeof call>>;
    };
    return { ...ra, ports: { ...ra.ports, recovery: { ...recovery, setFlagAndMute } } };
  };
  return { ...real, makeRoundAssembly };
});
afterEach(() => vi.unstubAllEnvs());

describe('state.json 在场但不合规', () => {
  it('e2e_state_invalid_mutes:真读口抛 → 报 state_write 并静音;同一世界里内容合规时不静音', async () => {
    seen.version = `${PI_VERSION}\n`;
    const e = await shadowWorld('m4b-state-');
    await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } });
    await round(e.w, T3);
    const granted = await canaryText(e);
    expect(JSON.parse(granted as string), '前提:已授予').toMatchObject({ agents_inject: ['pi'] });

    const log: { outcome: unknown; before: string | null; after: string | null }[] = [];
    const observed = async (call: SetFlags): Promise<unknown> => {
      const before = await canaryText(e);
      const outcome = await call();
      log.push({ outcome, before, after: await canaryText(e) });
      return outcome;
    };
    // 对照:合规、两个标志都为假 → 同一次调用不动 canary.json
    seen.around = observed;
    await round(e.w, T4);
    expect(log).toEqual([{ outcome: { kind: 'done' }, before: granted, after: granted }]);

    log.length = 0;
    seen.around = async (call) => {
      const good = await stateText(e);
      await writeInRound(e, () => putState(e, '{}'));
      try {
        return await observed(call);
      } finally {
        await writeInRound(e, () => putState(e, good));
      }
    };
    await round(e.w, T5);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      outcome: { kind: 'failed', why: 'state_write' },
      before: granted,
    });
    expect(JSON.parse(log[0]?.after as string)).toMatchObject({
      agents_inject: [],
      p_by_agent: {},
      generation: 2,
    });
  });
});
