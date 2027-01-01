/**
 * W10b M4c:分析窗口从进入 canary 起算,但授予之前、暂停期间与静音还没恢复时的会话都不进对照组或实验组;重授时背景指纹变了就是新的一段。
 * 世界同 `grant-e2e.test.ts`;账行由真 hint 写,会话由真 L0 采进计数库。替身只记录 worker 调 `runAnalysis` 的请求与结论。
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import type { CanaryDoc } from '../../../src/contracts/rsi-personal.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { readText } from '../../../src/io/read-fs.js';
import type { AnalysisOutcome, AnalysisRequest } from '../../../src/rsi/analysis/run.js';
import { type Ed1World } from '../d3d/ed1-fixture.js';
import { PI_VERSION } from '../w10b-m3/fixture.js';
import { HOUR, hintText, piSession, round } from '../w10b-m3/world.js';
import {
  T3,
  T4,
  T5,
  T6,
  T7,
  canaryText,
  collectShadow,
  dropSyncLedger,
  pause,
  putSyncLedger,
  shadowWorld,
  theRecord,
  unpause,
} from './world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });
const seen = vi.hoisted(() => ({
  version: '',
  analyses: [] as { req: AnalysisRequest; out: AnalysisOutcome }[],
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
vi.mock('../../../src/rsi/analysis/run.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/analysis/run.js')>();
  const runAnalysis: typeof real.runAnalysis = async (source, req) => {
    const out = await real.runAnalysis(source, req);
    seen.analyses.push({ req, out });
    return out;
  };
  return { ...real, runAnalysis };
});
afterEach(() => vi.unstubAllEnvs());

const NEW_PAYLOAD = `fedcba9876543210${'6'.repeat(48)}`;

/** 分组账里的 assign 行:组别、原因、背景指纹 */
async function assigns(e: Ed1World): Promise<(readonly [string, string | null, string])[]> {
  const t = await readText(path.join(e.w.s.rsi, 'canary-ledger.jsonl'));
  return t
    .trimEnd()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, string | null>)
    .filter((l) => l['kind'] === 'assign')
    .map((l) => [l['arm'] as string, l['reason'] ?? null, l['background_fp'] as string] as const);
}

describe('分析窗口', () => {
  it('e2e_analysis_window:授予之前没有账行;暂停与静音残留记 excluded;只有授予期间的会话被随机;背景指纹变了从新的一段重计', async () => {
    seen.version = `${PI_VERSION}\n`;
    const e = await shadowWorld('m4c-window-');
    await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } });
    let n = 0;
    /** 一个新会话:真 hint 的输出原样进会话文件,由之后的 L0 采集 */
    const session = async (atMs: number): Promise<void> => {
      n += 1;
      const text = await hintText(e.w, atMs, 20 + n);
      await piSession(e.w, 20 + n, atMs + 60_000, text === '' ? null : text);
    };

    await dropSyncLedger(e);
    await round(e.w, T3);
    expect(theRecord(e), '前提:已进 canary').toMatchObject({ lifecycle: 'canary' });
    expect(await canaryText(e), '前提:还没有授予').toBeNull();
    await session(T3 + HOUR); // 授予之前
    await putSyncLedger(e);
    await round(e.w, T4);
    const doc = JSON.parse((await canaryText(e)) as string) as CanaryDoc;
    expect(doc.agents_inject, '前提:已授予').toEqual(['pi']);
    await session(T4 + HOUR); // 授予期间

    await pause(e);
    await session(T4 + 2 * HOUR); // 暂停标记在场
    await round(e.w, T5);
    await unpause(e);
    await session(T5 + HOUR); // 标记已撤,文件还静音着
    await putSyncLedger(
      e,
      canonicalJson({
        schema_version: 1,
        kit_version: '0.0.2',
        payload_sha256: NEW_PAYLOAD,
        entries: [],
      }),
    );
    await round(e.w, T6);
    const back = JSON.parse((await canaryText(e)) as string) as CanaryDoc;
    expect(back, '前提:已重授,背景指纹换成最近一次同步的').toMatchObject({
      agents_inject: ['pi'],
      background_fp: NEW_PAYLOAD.slice(0, 16),
    });
    await session(T6 + HOUR); // 重授之后
    const old = doc.background_fp;
    expect(await assigns(e)).toEqual([
      ['treat', null, old],
      ['excluded', 'paused', expect.any(String)],
      ['excluded', 'agent_not_injected', expect.any(String)],
      ['treat', null, back.background_fp],
    ]);

    await round(e.w, T7); // 这一轮的 L0 采进最后一个会话
    await round(e.w, T7 + 7 * HOUR);
    const last = seen.analyses.at(-1);
    expect(Date.parse(last?.req.windowStartIso as string), '窗口从进入 canary 起').toBe(T3);
    expect(last?.out).toMatchObject({
      audit: {
        ledger_assign_lines: 2,
        excluded_by_reason: { paused: 1, agent_not_injected: 1 },
      },
      analysis: {
        background_fp: back.background_fp,
        randomized: { treat: 1, control: 0 },
        sensitivity: [{ background_fp: old }],
      },
    });
  });
});
