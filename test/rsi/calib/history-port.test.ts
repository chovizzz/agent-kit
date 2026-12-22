/**
 * V1.5 块 f:历史窄端口、生产适配器与按聚类的取样。合成数据;适配器读的是临时目录里的月文件。
 * 变异锚点:history_port_skips_bad_rows。
 */
import * as path from 'node:path';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as safe from '../../../src/io/safe-fs.js';
import { makeSimHistorySource } from '../../../src/rsi/calib/history-adapter.js';
import {
  eligibleSessions,
  historyClusters,
  sampleRows,
} from '../../../src/rsi/calib/history-clusters.js';
import { SimHistoryError, loadSimHistory } from '../../../src/rsi/calib/history-port.js';
import { makeCanaryWorld } from '../canary/w5-fixture.js';
import { SINCE, historyRows, sessionRef, sourceOf } from './power-fixtures.js';

const TOOL = { kind: 'tool', tool_name: 'Bash', tool_error_class: 'timeout' } as const;

async function failureOf(p: Promise<unknown>): Promise<unknown> {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  return err;
}

describe('SimHistorySource:逐行校验,任一行不合规整体失败', () => {
  const good = historyRows(12, 40);

  it('合规数据装得进;会话按时间排序,跨度按 UTC 日首末计', async () => {
    const h = await loadSimHistory(sourceOf(good), { sinceIso: SINCE });
    expect(h.sessions.length).toBe(12);
    expect(h.spanDays).toBe(37);
    expect(h.sessions.map((s) => s.tsMs)).toEqual([...h.sessions.map((s) => s.tsMs)].sort());
  });

  it('乱序输入按 (时间, session_ref) 排序;重复引用只取第一行', async () => {
    const rows = historyRows(6, 1);
    const first = rows.stats[0] as { agent: string; stat: Record<string, unknown> };
    const later = { ...first, stat: { ...first.stat, ts: '2026-01-02T00:00:00Z' } };
    const same = (rows.stats as { stat: Record<string, unknown> }[]).map((r) => ({
      ...r,
      stat: { ...r.stat, ts: '2026-01-01T00:00:00Z' },
    }));
    const h = await loadSimHistory(
      sourceOf({ stats: [later, ...[...same].reverse()], signals: rows.signals }),
      { sinceIso: SINCE },
    );
    expect(h.sessions.map((s) => s.tsMs)).toEqual(Array(6).fill(Date.parse(SINCE)));
    expect(h.sessions.map((s) => s.tool_calls)).toEqual([4, 5, 6, 4, 5, 6]);
  });

  it('信号读取下限取整到 UTC 日再回退 30 天(与资格口径一致)', async () => {
    const asked: string[] = [];
    await loadSimHistory(
      {
        ...sourceOf(good),
        signals: async (since) => {
          asked.push(since);
          return [];
        },
      },
      { sinceIso: '2026-01-31T12:00:00Z' },
    );
    expect(asked).toEqual(['2026-01-01T00:00:00.000Z']);
  });

  it('任意位置插一条坏行(会话行 / 信号行 / 预置签名)→ 整体失败,不少计', async () => {
    const out = await fc.check(
      fc.asyncProperty(
        fc.constantFrom('stats', 'signals', 'preset'),
        fc.nat(12),
        fc.constantFrom(null, 7, {}, { agent: 'claude' }, { sig_id: 'x' }),
        async (where, at, bad) => {
          const rows = { stats: [...good.stats], signals: [...good.signals] };
          const preset: unknown[] = [TOOL];
          const target = where === 'preset' ? preset : rows[where];
          target.splice(at % (target.length + 1), 0, bad);
          const err = await failureOf(loadSimHistory(sourceOf(rows, preset), { sinceIso: SINCE }));
          return err instanceof SimHistoryError;
        },
      ),
      { seed: 20261221, numRuns: 30 },
    );
    expect(out.failed, fc.defaultReportMessage(out) ?? '').toBe(false);
  });

  it('端口返回的不是数组、since 解析不了 → 失败', async () => {
    const notArray = { ...sourceOf(good), stats: async () => ({}) as unknown as unknown[] };
    expect(await failureOf(loadSimHistory(notArray, { sinceIso: SINCE }))).toBeInstanceOf(
      SimHistoryError,
    );
    for (const sinceIso of ['x', '2026-02-30T00:00:00Z', '2026-02-01T00:00:00'])
      expect(await failureOf(loadSimHistory(sourceOf(good), { sinceIso }))).toBeInstanceOf(
        SimHistoryError,
      );
  });
});

describe('按聚类取样', () => {
  it('认出工具与教训两类聚类;预置签名命中的标 overlaps_preset', async () => {
    const h = await loadSimHistory(sourceOf(historyRows(24, 40), [TOOL]), { sinceIso: SINCE });
    const clusters = historyClusters(h);
    expect(clusters.map((c) => c.signature.kind).sort()).toEqual(['lesson', 'tool']);
    for (const c of clusters) expect(c.cluster).toMatch(/^[0-9a-f]{12}$/);
    expect(clusters.map((c) => c.overlaps_preset)).toEqual(
      clusters.map((c) => c.signature.kind === 'tool'),
    );
    expect(clusters.find((c) => c.signature.kind === 'tool')?.signature).toEqual(TOOL);
  });

  it('资格:项目首次命中之前(含命中所在会话)不进分母;主判据 = 命中事件数', async () => {
    const rows = historyRows(20, 40, (i) => (i >= 10 ? 2 : 0));
    const h = await loadSimHistory(sourceOf(rows), { sinceIso: SINCE });
    const eligible = eligibleSessions(h, TOOL);
    expect(eligible.length).toBe(8);
    expect(sampleRows(eligible, TOOL).map((r) => [r.primary, r.c1, r.tool_calls > 0])).toEqual(
      eligible.map(() => [2, 2, true]),
    );
  });
});

describe('生产适配器:复用读取层的月文件扫描,只留采集中项目', () => {
  async function world(extraSession?: string) {
    const w = await makeCanaryWorld('v15-history-');
    const rows = historyRows(4, 2, () => 1);
    for (const [dir, list] of [
      ['sessions', rows.stats.map((r) => JSON.stringify((r as { stat: unknown }).stat))],
      ['signals', rows.signals.map((r) => JSON.stringify(r))],
    ] as const) {
      await safe.mkdirp(w.io, path.join(w.io.stateDir, dir, 'claude'), 0o700);
      const lines =
        dir === 'sessions' && extraSession !== undefined ? [...list, extraSession] : list;
      await safe.writeFile(
        w.io,
        path.join(w.io.stateDir, dir, 'claude', '202601.jsonl'),
        `${lines.join('\n')}\n`,
        { mode: 0o600 },
      );
    }
    return makeSimHistorySource({
      io: w.io,
      classify: async (k) => (k === 'p1' ? 'P' : 'X'),
      presetSignatures: async () => [],
    });
  }

  it('读出的行过端口校验;非采集中项目的会话与信号不出现', async () => {
    const h = await loadSimHistory(await world(), { sinceIso: SINCE });
    expect(h.sessions.map((s) => s.project)).toEqual(['p1', 'p1']);
    expect(h.sessions.map((s) => s.signals.length > 0)).toEqual([true, true]);
    expect([...new Set(h.signals.map((s) => s.session_ref))].sort()).toEqual([
      sessionRef(0),
      sessionRef(2),
    ]);
  });

  it('文件里有一行坏的 → 整体失败', async () => {
    const source = await world('{"session_ref":"x"}');
    expect(await failureOf(loadSimHistory(source, { sinceIso: SINCE }))).toBeInstanceOf(Error);
  });
});
