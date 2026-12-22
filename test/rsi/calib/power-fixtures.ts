/**
 * V1.5 块 f 的测试夹具:全部合成数据,当场生成。不读 HOME、不读真实信号。
 */
import type { SimConfig } from '../../../src/rsi/calib/sim-decide.js';
import type { SimHistorySource } from '../../../src/rsi/calib/history-port.js';

/** 小置换次数 + 放宽的保护指标界限,只为让小样本的功效可测(模拟接缝) */
export const POWER_TEST_CONFIG: Partial<SimConfig> = {
  permutations: 79,
  lookEvery: 20,
  minSessionsPerArm: 10,
  minControlEvents: 5,
  minControlEventsC3: 0,
  maxWidth90: 5,
  bounds: { c1_rr: 15, c2_gmr: 15, c3_rr: 15, c6_pp: 100 },
};

const DAY_MS = 86_400_000;
export const HISTORY_START = Date.parse('2026-01-01T00:00:00Z');

export const sessionRef = (i: number): string => `s_${i.toString(16).padStart(16, '0')}`;

const sigBase = (n: number, session: number, ts: string, project: string) => ({
  sig_id: `sig_${n.toString(16).padStart(16, '0')}`,
  agent: 'claude',
  agent_version: '2.1.0',
  agent_version_source: 'session_meta',
  session_ref: sessionRef(session),
  project_key: project,
  ts,
  type: 'event',
  excerpt_redacted: '',
  external_content: false,
  confidence: 1,
  loaded_rule_ids: [],
});

export interface HistoryRows {
  stats: unknown[];
  signals: unknown[];
}

/**
 * `n` 个会话均匀铺在 `days` 个 UTC 日里,两个项目交替。第 i 个会话有 `pairs(i)` 个「Bash 失败后重试」对;每 3 个会话有一条显式教训。
 */
export function historyRows(
  n: number,
  days: number,
  pairs: (i: number) => number = (i) => [0, 1, 0, 1, 4, 1][i % 6] as number,
): HistoryRows {
  const stats: unknown[] = [];
  const signals: unknown[] = [];
  let sig = 0;
  for (let i = 0; i < n; i++) {
    const project = i % 2 === 0 ? 'p1' : 'p2';
    const day = Math.floor((i * days) / n);
    const ts = new Date(HISTORY_START + day * DAY_MS + (i % 1000) * 1000).toISOString();
    const k = pairs(i);
    stats.push({
      agent: 'claude',
      stat: {
        session_ref: sessionRef(i),
        project_key: project,
        ts,
        external_content: false,
        counts: {
          user_messages: 1,
          tool_calls: 4 + (i % 3),
          tool_failures: k,
          unknown_event_types: {},
        },
        retry_chain_max: k,
      },
    });
    for (let j = 0; j < k; j++) {
      const call = { event_kind: 'tool_call', tool_name: 'Bash' };
      signals.push(
        { ...sigBase(sig++, i, ts, project), ...call, event_index: 3 * j },
        {
          ...sigBase(sig++, i, ts, project),
          event_kind: 'tool_result_failed',
          tool_error_class: 'timeout',
          event_index: 3 * j + 1,
        },
        { ...sigBase(sig++, i, ts, project), ...call, event_index: 3 * j + 2 },
      );
    }
    if (i % 3 === 0)
      signals.push({
        ...sigBase(sig++, i, ts, project),
        event_kind: 'user_message',
        event_index: 100,
        excerpt_redacted: 'from now on always use pnpm for installs',
      });
  }
  return { stats, signals };
}

export function sourceOf(rows: HistoryRows, preset: unknown[] = []): SimHistorySource {
  return {
    stats: async () => rows.stats,
    signals: async () => rows.signals,
    presetSignatures: async () => preset,
  };
}

export const SINCE = '2026-01-01T00:00:00Z';
