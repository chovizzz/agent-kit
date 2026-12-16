/**
 * W0-51:相位 < V1a 时不写 W4 的五个追加键。已发布的 0.3.4 用严格 schema 逐行校验信号 / 计数行,见到未知键就拒读整个库,
 * 用户装过新版便退不回去。键集合是 0.3.4 已发布形状的冻结副本:将来给落盘行加键而不加相位闸,这里会红。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUILT_PHASE,
  RSI_AUTO_PHASE_ORDER,
  phaseAtLeast,
  phaseIndex,
} from '../../src/contracts/rsi.js';
import { readDir, readText } from '../../src/io/read-fs.js';
import { createClaudeReader } from '../../src/readers/claude/index.js';
import { buildSessionStat, sessionStatsDir } from '../../src/signals/session-stats.js';
import { signalsDir } from '../../src/signals/state-store.js';
import { writeClaudeLines } from '../fixtures/sessions/gen-claude.js';
import { assistantLine, newWork, runClaudeCollect, userLine } from '../readers/claude/helpers.js';
import type { Work } from './helpers.js';
import { selftestOverlayToml, writeOverlay } from './helpers.js';
import { controlBlock, runFile } from './w4-helpers.js';

/** 0.3.4 的 `SignalSchema` / `SessionStatSchema` 键集合(冻结;不随源码变) */
const SIGNAL_KEYS_034 = [
  'sig_id',
  'agent',
  'agent_version',
  'agent_version_source',
  'session_ref',
  'project_key',
  'ts',
  'type',
  'excerpt_redacted',
  'external_content',
  'confidence',
  'loaded_rule_ids',
  'event_kind',
  'event_index',
  'tool_name',
  'event_key',
];
const STAT_KEYS_034 = ['session_ref', 'project_key', 'ts', 'external_content', 'counts'];
const NEW_SIGNAL_KEYS = ['retry_chain_len', 'tool_error_class'];
const NEW_STAT_KEYS = ['injection_excluded', 'retry_chain_max', 'rsi_markers'];

type Row = Record<string, unknown>;
const CTX = { cwd: '/work/proj-a', version: '2.1.294' };

/** 一个会话同时触发五个键:注入标记块 + 带失败文本、有工具名的失败结果 */
const session = (w: Work): Promise<string> =>
  writeClaudeLines(w.io, {
    root: w.sessions,
    cwd: '/work/proj-a',
    id: 'gate1',
    lines: [
      userLine(controlBlock(), { isMeta: true, ...CTX }),
      userLine('你好', CTX),
      assistantLine([{ type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'x' } }], CTX),
      userLine(
        [{ type: 'tool_result', tool_use_id: 'u1', is_error: true, content: 'timeout' }],
        CTX,
      ),
    ],
  });

const rowsIn = async (dir: string): Promise<Row[]> => {
  const out: Row[] = [];
  for (const e of await readDir(dir)) {
    for (const l of (await readText(path.join(dir, e.name))).split('\n').filter(Boolean)) {
      out.push(JSON.parse(l) as Row);
    }
  }
  return out;
};
const extra = (rows: readonly Row[], known: readonly string[]): string[] =>
  [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((k) => !known.includes(k)).sort();
const without = (r: Row, keys: readonly string[]): Row =>
  Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k)));

async function collectRows(w: Work, phase?: number): Promise<{ signals: Row[]; stats: Row[] }> {
  const overlay = await writeOverlay(w, selftestOverlayToml());
  const argv = ['--source', w.sessions, '--agent', 'claude', '--allow-project', 'proj-a'];
  const r = await runClaudeCollect(w, argv, overlay, phase);
  expect(r.code, r.err).toBe(0);
  return {
    signals: await rowsIn(signalsDir(w.io, 'claude')),
    stats: await rowsIn(sessionStatsDir(w.io, 'claude')),
  };
}

describe('W0-51:W4 追加键的相位闸', () => {
  it('生产缺省相位:落盘行的键与当前相位一致(相位 0 = 不超出 0.3.4 的键集合)', async () => {
    const w = await newWork('w4-gate-default-');
    await session(w);
    const { signals, stats } = await collectRows(w);
    expect(signals.some((s) => s['event_kind'] === 'tool_result_failed')).toBe(true);
    expect(stats).toHaveLength(1);
    const on = phaseAtLeast('V1a', BUILT_PHASE);
    expect(extra(signals, SIGNAL_KEYS_034)).toEqual(on ? NEW_SIGNAL_KEYS : []);
    expect(extra(stats, STAT_KEYS_034)).toEqual(on ? NEW_STAT_KEYS : []);
  });

  it.each([-1, ...RSI_AUTO_PHASE_ORDER.map((_, i) => i)])(
    '相位 %i:五个键同进同退,以 V1a 为界;其余字段不随相位变',
    async (phase) => {
      const w = await newWork('w4-gate-phase-');
      const file = await session(w);
      const on = phase >= phaseIndex('V1a');
      const r = await runFile(createClaudeReader(), file, { phase });
      const stat = buildSessionStat(r) as Row | undefined;
      expect(stat).toBeDefined();
      const signals = r.signals as unknown as Row[];
      expect(extra(signals, SIGNAL_KEYS_034)).toEqual(on ? NEW_SIGNAL_KEYS : []);
      expect(extra([stat as Row], STAT_KEYS_034)).toEqual(on ? NEW_STAT_KEYS : []);

      const ref = await runFile(createClaudeReader(), file, { phase: phaseIndex('V1a') });
      expect(signals.map((s) => without(s, NEW_SIGNAL_KEYS))).toEqual(
        (ref.signals as unknown as Row[]).map((s) => without(s, NEW_SIGNAL_KEYS)),
      );
      expect(without(stat as Row, NEW_STAT_KEYS)).toEqual(
        without(buildSessionStat(ref) as unknown as Row, NEW_STAT_KEYS),
      );
    },
  );

  it('已带新键的库在相位 0 重采:计数行去掉新键、ts 不变;信号行不改写', async () => {
    const w = await newWork('w4-gate-recollect-');
    await session(w);
    const before = await collectRows(w, phaseIndex('V1a'));
    expect(extra(before.signals, SIGNAL_KEYS_034)).toEqual(NEW_SIGNAL_KEYS);
    expect(extra(before.stats, STAT_KEYS_034)).toEqual(NEW_STAT_KEYS);
    const after = await collectRows(w, 0);
    expect(after.stats).toEqual(before.stats.map((s) => without(s, NEW_STAT_KEYS)));
    expect(after.signals).toEqual(before.signals);
  });
});
