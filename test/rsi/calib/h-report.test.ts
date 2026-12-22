/**
 * V1.5 块 h:汇总与文本(docs/contracts.md R21-25.4、R21-25.10)。合成历史与合成账,小规模模拟接缝。
 * 变异锚点:`report_includes_cluster_text`。
 */
import { describe, expect, it, vi } from 'vitest';
import { RSI_CALIB_CRITERIA, RsiCalibReportSchema } from '../../../src/contracts/rsi.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { loadSimHistory } from '../../../src/rsi/calib/history-port.js';
import { renderCalibText } from '../../../src/rsi/calib/render.js';
import {
  buildCalibReport,
  type CalibInputs,
  type CalibScale,
} from '../../../src/rsi/calib/report.js';
import { crossCheck } from '../../../src/rsi/calib/verdict.js';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { SINCE, historyRows, sourceOf } from './power-fixtures.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

const TINY: CalibScale = { reps: 2, permutations: 39, lookEvery: 1000, shard: 1 };
const NOW = new Date('2026-12-01T00:00:00.000Z');
/** 敏感串当场拼出(公开仓库里不落字面量) */
const SECRET = ['zz', 'sensitive', 'marker'].join('-');
const PROJECT = `${SECRET}-project`;
const TOOL = `${SECRET}-tool`;
const PHRASE = `${SECRET} lesson phrase`;

async function inputs(): Promise<CalibInputs> {
  const rows = historyRows(300, 60);
  const planted = JSON.parse(
    JSON.stringify(rows)
      .replaceAll('"p1"', `"${PROJECT}"`)
      .replaceAll('"Bash"', `"${TOOL}"`)
      .replaceAll('always use pnpm for installs', `always use ${PHRASE} for installs`),
  ) as typeof rows;
  const history = await loadSimHistory(sourceOf(planted), { sinceIso: SINCE });
  const sessions = Array.from({ length: 160 }, (_, i) => ({
    agent: 'claude',
    project: PROJECT,
    arm: i % 2 === 0 ? ('treat' as const) : ('control' as const),
    counts: { [TOOL]: i % 3, [PHRASE]: i % 5 },
  }));
  return {
    record: {
      start_at: '2026-10-01T00:00:00Z',
      utc_days: 61,
      observed_sessions: 160,
      random_days: 20,
      breaker_clean: true,
      known: true,
    },
    history,
    c4Bytes: 800,
    c6Complete: 0.95,
    label: { sessions, targetClusters: [TOOL], negativeClusters: [PHRASE] },
    missingness: Array.from({ length: 200 }, (_, i) => ({
      agent: 'claude',
      project: PROJECT,
      arm: i % 2 === 0 ? ('treat' as const) : ('control' as const),
      day: 20_000 + (i % 20),
      complete: i % 11 !== 0,
    })),
  };
}

/** 抛错收成错误名再断言:产出不过 schema 时红在 AssertionError 上,而不是原始 ZodError */
function built(...args: Parameters<typeof buildCalibReport>) {
  let report: ReturnType<typeof buildCalibReport> | undefined;
  let thrown: string | null = null;
  try {
    report = buildCalibReport(...args);
  } catch (e) {
    thrown = (e as Error).name;
  }
  expect(thrown).toBeNull();
  return report!;
}

describe('buildCalibReport', () => {
  it('过 schema;模拟段都算出;同输入同输出;规模不足不得开启;进度只含固定词与计数', async () => {
    const i = await inputs();
    const progress: string[] = [];
    const a = built(i, {
      now: NOW,
      scale: TINY,
      appendixComplete: true,
      progress: (l) => progress.push(l),
    });
    const b = built(i, { now: NOW, scale: TINY, appendixComplete: true });
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(RsiCalibReportSchema.safeParse(a).success).toBe(true);
    expect(crossCheck(a, { appendixComplete: true })).toEqual([]);
    expect(a.false_adopt?.reps).toBe(2);
    expect(a.false_adopt?.hidden_harm.map((h) => h.rr)).toEqual([1.1, 1.2, 1.3]);
    expect(a.power.length).toBeGreaterThan(0);
    expect(a.noninferiority).not.toBeNull();
    expect(a.status).toBe('incomplete');
    expect(a.verdict).toBe('decide_stays_closed');
    expect(a.criteria.map((c) => c.id)).toEqual([...RSI_CALIB_CRITERIA]);
    expect(a.would_adopt).toBeNull();
    expect(progress.length).toBeGreaterThan(4);

    const everything = [canonicalJson(a), ...renderCalibText(a), ...progress].join('\n');
    expect(everything).not.toContain(SECRET);
  });

  it('c4 字节取不到 / 没有历史:模拟段整段缺(不以「恒不生效」冒充零误生效)', async () => {
    const i = await inputs();
    for (const lacking of [
      { ...i, c4Bytes: null },
      { ...i, history: null },
      { ...i, c6Complete: null },
    ]) {
      const r = built(lacking, { now: NOW, scale: TINY });
      expect(r.false_adopt).toBeNull();
      expect(r.noninferiority).toBeNull();
      expect(r.power).toEqual([]);
      expect(r.status).toBe('incomplete');
      expect(r.verdict).toBe('decide_stays_closed');
    }
  });

  it('标签输入不合法(阴性聚类与目标重叠)→ 该段缺,不抛', async () => {
    const i = await inputs();
    const r = built(
      {
        ...i,
        history: null,
        label: { ...i.label!, negativeClusters: i.label!.targetClusters },
      },
      { now: NOW, scale: TINY },
    );
    expect(r.label.conclusion).toBeNull();
    expect(r.status).toBe('incomplete');
  });
});
