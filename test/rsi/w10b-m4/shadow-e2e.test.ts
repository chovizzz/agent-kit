/**
 * W10b M4b 端到端:shadow 计数的生产来源。会话文件 → 真 L0 → 计数库与信号库 → 生产装配的 `promoteFacts`,计数没有替身。
 * 唯一的替身(除版本命令出口)是观测读口的一次抛错,用来造「读不到」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import type { Ed1World } from '../d3d/ed1-fixture.js';
import { PI_VERSION } from '../w10b-m3/fixture.js';
import { round } from '../w10b-m3/world.js';
import {
  T3,
  T4,
  T5,
  canaryText,
  collectShadow,
  dropWorkingCopy,
  observe,
  shadowOf,
  shadowWorld,
  theRecord,
} from './world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const seen = vi.hoisted(() => ({ version: '', failing: false, failed: 0 }));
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
vi.mock('../../../src/rsi/personal/shadow-observe.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/personal/shadow-observe.js')>();
  const makeShadowObserver: typeof real.makeShadowObserver = (d) => {
    const o = real.makeShadowObserver(d);
    return {
      observe: async (since) => {
        if (!seen.failing) return o.observe(since);
        seen.failed++;
        throw new Error('sessions unreadable');
      },
    };
  };
  return { ...real, makeShadowObserver };
});

beforeEach(() => {
  seen.version = `${PI_VERSION}\n`;
  seen.failing = false;
  seen.failed = 0;
});
afterEach(() => vi.unstubAllEnvs());

const state = async (e: Ed1World) => ({
  lifecycle: theRecord(e).lifecycle,
  pi: theRecord(e).deploy['pi'],
  canary: (await canaryText(e)) !== null,
});
const WAITING = { lifecycle: 'shadow', pi: 'none', canary: false };
const GRANTED = { lifecycle: 'canary', pi: 'injected', canary: true };

describe('shadow 计数来自真实会话与信号', () => {
  it('e2e_counts_threshold:19 个会话(2 个命中)→ 停在 shadow;补到 20 个 → 进 canary 并授予', async () => {
    const e = await shadowWorld('m4b-count-');
    await collectShadow(e, { sessions: 19, hits: { Bash: 2 } });
    await round(e.w, T3);
    expect(await state(e)).toEqual(WAITING);
    await observe(e, { first: 300, fromMs: T3, sessions: 1, hits: {} });
    // T4 的 L0 采到第 20 个,T5 的个人步才数得到
    await round(e.w, T4);
    expect(await state(e)).toEqual(WAITING);
    await round(e.w, T5);
    expect(await state(e)).toEqual(GRANTED);
  });

  it.each([1, 2])(
    'e2e_counts_no_hit:相位 %i,20 个会话只有 1 个命中 → 候选到期,不授予',
    async (phase) => {
      const e = await shadowWorld('m4b-nohit-', { phase });
      await collectShadow(e, { sessions: 20, hits: { Bash: 1 } }, { phase });
      await round(e.w, T3, { phase });
      expect(await state(e)).toEqual({ ...WAITING, lifecycle: 'expired' });
    },
  );

  it('e2e_counts_unreadable:观测读口抛错 → 不推进也不到期;读得出之后推进', async () => {
    const e = await shadowWorld('m4b-io-');
    await collectShadow(e, { sessions: 20, hits: { Bash: 2 } });
    seen.failing = true;
    await round(e.w, T3);
    expect(seen.failed, '读口确实被调用过').toBeGreaterThan(0);
    expect(await state(e)).toEqual(WAITING);
    seen.failing = false;
    await round(e.w, T4);
    expect(await state(e)).toEqual(GRANTED);
  });

  it('e2e_counts_rebuild:工作副本丢失 → 重建时计数与首次达标日都从会话与信号重算,达标日不是重建当日', async () => {
    const e = await shadowWorld('m4b-rebuild-', { phase: 1 });
    await collectShadow(e, { sessions: 20, hits: { Bash: 2 } }, { phase: 1 });
    await round(e.w, T3, { phase: 1 });
    const { id } = theRecord(e);
    await dropWorkingCopy(e, id);
    await round(e.w, T4, { phase: 1 });
    expect(await shadowOf(e, id)).toEqual({
      sessions: 20,
      hits: 2,
      canary_ready_since: '2026-11-10',
      queued_since: null,
    });
  });
});
