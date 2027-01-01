/**
 * W10b M4c:有候选已注入之后,`auto-view.json` 仍每轮刷新(此前记录一进入已部署就不再写,`rsi auto status` 显示旧值);占用读不出时保留旧视图、`as_of` 不前进。
 * 世界同 `grant-e2e.test.ts`,worker 带入口用的同一个视图写入方。
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { readText } from '../../../src/io/read-fs.js';
import { makeViewRefresher } from '../../../src/rsi/assemble-view.js';
import { quotaUsedPct } from '../../../src/rsi/personal/facts/budget-collector.js';
import { PI_VERSION } from '../w10b-m3/fixture.js';
import { HOUR, round } from '../w10b-m3/world.js';
import {
  T3,
  T4,
  T5,
  T6,
  autoStatus,
  collectShadow,
  headBody,
  pause,
  shadowWorld,
  theRecord,
} from './world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });
const seen = vi.hoisted(() => ({
  version: '',
  /** 视图读原子文件时换掉结果 */
  atom: null as ((real: string | null) => string | null) | null,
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
vi.mock('../../../src/rsi/personal/facts/head-atom-reader.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/personal/facts/head-atom-reader.js')>();
  const makeHeadAtomReader: typeof real.makeHeadAtomReader = (d) => {
    const r = real.makeHeadAtomReader(d);
    return {
      read: async (rec: PersonalLifecycleRecord) => {
        const t = await r.read(rec);
        return seen.atom === null ? t : seen.atom(t);
      },
    };
  };
  return { ...real, makeHeadAtomReader };
});
afterEach(() => vi.unstubAllEnvs());
const isoOf = (ms: number): string => new Date(ms).toISOString();

describe('已部署之后的状态视图', () => {
  it('e2e_view_keeps_refreshing:授予那一轮、之后的健康轮、暂停轮都刷新;占用是真算出来的;原子文件对不上 → 旧视图原样保留', async () => {
    seen.version = `${PI_VERSION}\n`;
    const view = makeViewRefresher();
    const e = await shadowWorld('m4c-view-');
    await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } });
    const file = path.join(e.w.s.rsi, 'auto-view.json');
    const check = async (at: number): Promise<number> => {
      const s = await autoStatus(e, at + HOUR);
      expect(s.doc.auto).toMatchObject({ view_state: 'fresh', as_of: isoOf(at) });
      expect(s.doc.pipeline?.states).toMatchObject({ canary: 1, shadow: 0 });
      expect(s.doc.canary).toMatchObject({ id: theRecord(e).id });
      return s.doc.budget?.used_pct as number;
    };

    await round(e.w, T3, { view });
    expect(theRecord(e), '前提:已部署').toMatchObject({
      lifecycle: 'canary',
      deploy: { pi: 'injected' },
    });
    const used = await check(T3);
    // claude 的自动配额(lite)= 200 行 × 1/4 × 1/2 = 25 行;占用 = 标题一行 + 正文三段各一行
    expect(
      headBody(e)
        .split('\n')
        .filter((l) => l !== ''),
      '前提:正文三行',
    ).toHaveLength(3);
    expect(used).toBe(16);
    await round(e.w, T4, { view });
    expect(await check(T4)).toBe(used);
    await pause(e);
    await round(e.w, T5, { view });
    expect(await check(T5)).toBe(used);
    expect((await autoStatus(e, T5)).doc.auto.paused).toBe(true);

    // 已注入的记录文件不在 / 内容对不上:不猜,不写;旧视图的字节与 as_of 都不动
    const kept = await readText(file);
    for (const [n, bad] of [() => null, (t: string | null) => `${t ?? ''}\nx`].entries()) {
      seen.atom = bad;
      await round(e.w, T6 + n * 7 * HOUR, { view });
      expect(await readText(file)).toBe(kept);
    }
    expect((await autoStatus(e, T5 + 49 * HOUR)).doc.auto).toMatchObject({
      view_state: 'stale',
      as_of: isoOf(T5),
    });
    seen.atom = null;
    await round(e.w, T6 + 14 * HOUR, { view });
    await check(T6 + 14 * HOUR);
  });

  it('quota_used_pct:取三个目标里最高的一个,一位小数,截到 100;没有常驻 = 0', () => {
    const r = (why: string) =>
      ({ category: 'rule', title: 't', do: 'd', why, verify: 'v' }) as const;
    expect(quotaUsedPct([], 'lite')).toBe(0);
    // claude:4 行 / 25 行(heavy = 50 行)
    expect(quotaUsedPct([r('w')], 'lite')).toBe(16);
    expect(quotaUsedPct([r('w')], 'heavy')).toBe(8);
    // pi:字节先超:3 段各 2 字节 + 一段 601 字节 = 607;607 / 2048 = 29.6%
    expect(quotaUsedPct([r('x'.repeat(600))], 'lite')).toBe(29.6);
    expect(
      quotaUsedPct(
        Array.from({ length: 7 }, () => r('w')),
        'lite',
      ),
    ).toBe(100);
  });
});
