/**
 * CAP-LC(契约 W0-49 占位):`ledger_consume_g4` 的 worker 路组合验收。
 * 真 `assembleWorkerStage`(ED1 世界,只有 phase / wired 两个测试缝)+ 真私有 git 仓库 + 真 `.state/rsi/effects.json`:
 *  - 账里有该候选聚类的**有效冷却** → 候选创建(`ingested`)后在 G4 闸被拒:`lifecycle=rejected`、`terminal_reason=rejected_gate`、末条转移 `g4_cooldown`;
 *  - 对照(同一世界、同一轮次、账里没有该冷却)→ 候选经闸进 `shadow`;
 *  - 账读调用计数:对 `makeEffectsLedgerReader` 的委托包装(不替换行为)在两个世界里都 ≥ 1(证明 G4 读的是账实例,不是旁路);
 *  - 冷却已过期(`at + days` 恰为 T2 的 UTC 日)→ 同样进 shadow(窗口外放行,与 `cooldownActive` 的边界一致)。
 * 墓碑臂不在此做:候选 id 含每世界随机的 `fp.key`,事前不可知;`tombstonedOf` 与冷却同一个 reader,单元层(`personal/w3-*`)已覆盖。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import type { Signal } from '../../../src/contracts/signal.js';
import { readText } from '../../../src/io/read-fs.js';
import { writeFile } from '../../../src/io/safe-fs.js';
import { clusterIdOf, deriveClusterSignature } from '../../../src/rsi/personal/candidate-source.js';
import {
  T1,
  T2,
  lifecycleFiles,
  makeEd1World,
  recordOf,
  runRound,
  type Ed1World,
} from '../d3d/ed1-fixture.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

const probe = vi.hoisted(() => ({ reads: 0 }));
vi.mock('../../../src/rsi/store/effects-ledger-reader.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/rsi/store/effects-ledger-reader.js')>();
  return {
    ...real,
    makeEffectsLedgerReader: (d: Parameters<typeof real.makeEffectsLedgerReader>[0]) => {
      const inner = real.makeEffectsLedgerReader(d);
      return {
        read: async () => {
          probe.reads++;
          return inner.read();
        },
      };
    },
  };
});

async function evidenceClusterId(e: Ed1World): Promise<string> {
  const text = await readText(path.join(e.w.s.state, 'signals', 'claude', '202611.jsonl'));
  const sigs = text
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Signal);
  const sig = deriveClusterSignature(sigs);
  if (sig === null) throw new Error('签名不可确定');
  return clusterIdOf(sig);
}

async function seedCooldown(e: Ed1World, days: number, at: string): Promise<void> {
  const doc = {
    schema_version: 1,
    gen: 1,
    blacklist: [],
    tombstones: [],
    cooldowns: [{ cluster_id: await evidenceClusterId(e), kind: 'rejected_streak', days, at }],
    applied: [],
  };
  await writeFile(e.w.s.f.fx, path.join(e.w.s.rsi, 'effects.json'), `${JSON.stringify(doc)}\n`, {
    mode: 0o600,
  });
}

/** 第 1 轮建仓,播种后第 2 轮创建 + 闸;返回候选记录(恰一个) */
async function createWith(prefix: string, cooldown: { days: number; at: string } | null) {
  const e = await makeEd1World(prefix);
  const r1 = await runRound(e, T1);
  expect(r1.rounds[0]?.faults).toEqual([]);
  if (cooldown !== null) await seedCooldown(e, cooldown.days, cooldown.at);
  probe.reads = 0;
  const r2 = await runRound(e, T2);
  expect(r2.outcome).toBe('ok');
  const files = lifecycleFiles(e) ?? [];
  expect(files, '第 2 轮应创建恰一个候选记录').toHaveLength(1);
  const rec = recordOf(e, files[0] as string) as {
    lifecycle: string;
    terminal_reason?: string;
    transitions: { reason: string }[];
  };
  return { rec, reads: probe.reads };
}

describe('I7 worker 路 G4 读账(ledger_consume_g4 组合验收)', () => {
  it('有效冷却 → 创建后 G4 红:rejected / rejected_gate / g4_cooldown;账读 ≥ 1', async () => {
    const { rec, reads } = await createWith('capl-g4-hit-', {
      days: 30,
      at: '2026-11-09T00:00:00.000Z',
    });
    expect(rec.lifecycle).toBe('rejected');
    expect(rec.terminal_reason).toBe('rejected_gate');
    expect(rec.transitions.at(-1)?.reason).toBe('g4_cooldown');
    expect(reads).toBeGreaterThanOrEqual(1);
  });

  it('对照:同一世界无冷却 → shadow;账读 ≥ 1(读的是账实例,不是旁路)', async () => {
    const { rec, reads } = await createWith('capl-g4-ctl-', null);
    expect(rec.lifecycle).toBe('shadow');
    expect(rec.transitions.some((t) => t.reason === 'g4_cooldown')).toBe(false);
    expect(reads).toBeGreaterThanOrEqual(1);
  });

  it('对照:冷却到期当天(at+days = T2 的 UTC 日 2026-11-10)→ 窗口外放行,shadow', async () => {
    const { rec } = await createWith('capl-g4-edge-', { days: 1, at: '2026-11-09T05:00:00.000Z' });
    expect(rec.lifecycle).toBe('shadow');
  });
});
