/**
 * V1.5 块 h:从分组账 / 计数行 / 信号取记录期、C6 账行与标签输入(docs/contracts.md R21-25.8)。合成数据。
 */
import { describe, expect, it } from 'vitest';
import type { Signal } from '../../../src/contracts/signal.js';
import { collectFromLedger, recordStart } from '../../../src/rsi/calib/collect.js';
import type { ClusterSignature } from '../../../src/rsi/personal/gate-types.js';
import { CID, T_BASE, assign, stat } from '../analysis/w6-fixture.js';

const DAY = 86_400_000;
const SIG: ClusterSignature = { kind: 'tool', tool_name: 'Bash' };
const base = () => {
  const ledger = [
    // 探针 / 排除行不算起点
    assign(9, 'excluded', { atMs: T_BASE - 10 * DAY }),
    assign(1, 'treat', { atMs: T_BASE }),
    assign(2, 'control', { atMs: T_BASE + DAY }),
    assign(3, 'control', { atMs: T_BASE + DAY + 1000 }),
  ];
  return {
    now: new Date(T_BASE + 31 * DAY),
    ledger,
    stats: [stat(1, { tsMs: T_BASE }), stat(2, { tsMs: T_BASE + DAY })],
    signals: [] as Signal[],
    collectedThroughIso: new Date(T_BASE + 2 * DAY).toISOString(),
    collecting: () => true,
    signatures: new Map([[CID, SIG]]),
    clusters: [],
  };
};

describe('collectFromLedger', () => {
  it('记录期:起点 = 首条 treat / control;日数、随机日、有观测会话', () => {
    const c = collectFromLedger(base());
    expect(c.record).toEqual({
      start_at: recordStart(base().ledger),
      utc_days: 31,
      observed_sessions: 2,
      random_days: 2,
      known: true,
    });
    expect(Date.parse(c.record.start_at as string)).toBe(T_BASE);
  });

  it('C6:没取回标记的账行记不完整;标签输入的目标 = 账里候选的聚类', () => {
    const i = base();
    // 资格:两个项目会话开始前没有命中时,已关联行不进分母;未关联行保留
    const c = collectFromLedger(i);
    expect(c.missingness?.map((l) => l.complete)).toEqual([false]);
    expect(c.c6Complete).toBe(0);
    expect(c.label?.targetClusters).toHaveLength(1);
    expect(c.label?.sessions.map((s) => s.arm).sort()).toEqual(['control', 'treat']);
  });

  it('候选签名读不到 → C6 与标签缺输入,记录期照算', () => {
    for (const signatures of [null, new Map<string, ClusterSignature>()]) {
      const c = collectFromLedger({ ...base(), signatures });
      expect(c.missingness).toBeNull();
      expect(c.c6Complete).toBeNull();
      expect(c.label).toBeNull();
      expect(c.record.observed_sessions).toBe(2);
    }
  });

  it('采集覆盖时刻不可得 / 账里没有被随机的会话 → 记录期不可信', () => {
    expect(collectFromLedger({ ...base(), collectedThroughIso: null }).record.known).toBe(false);
    const empty = collectFromLedger({ ...base(), ledger: [] });
    expect(empty.record).toMatchObject({ start_at: null, known: false, observed_sessions: 0 });
  });

  it('账里标记重复(账不合规)→ 不猜,记录期不可信', () => {
    const i = base();
    const c = collectFromLedger({ ...i, ledger: [...i.ledger, assign(1, 'treat')] });
    expect(c.record.known).toBe(false);
    expect(c.missingness).toBeNull();
  });
});
