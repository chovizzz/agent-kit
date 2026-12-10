/**
 * ED1 E1-d(从 ed1-e2e.test.ts 原样迁出,为让对应变异只跑这一个小文件):判官读不出来源提案 → 候选停在 proposed。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { RSI_AUDIT_FILE } from '../../../src/contracts/rsi-store.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import {
  T1,
  T2,
  lifecycleFiles,
  makeEd1World,
  recordOf,
  repoDirOf,
  runRound,
  type Ed1World,
} from './ed1-fixture.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

async function auditRows(e: Ed1World): Promise<Record<string, unknown>[]> {
  const file = path.join(e.w.s.rsi, RSI_AUDIT_FILE);
  if (!(await exists(file))) return [];
  return (await readText(file))
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('ED1 E1-d(真 git)', () => {
  it('E1-d judge_blocked_candidate_stays_proposed_e2e:判官读不出来源提案 → 候选创建后停在 proposed,不进 shadow(之后各轮同样)', async () => {
    const e = await makeEd1World('ed1-d-', { oversizedProposal: true });
    const r1 = await runRound(e, T1);
    expect(r1.rounds[0]?.faults, `第 1 轮故障:${JSON.stringify(r1.rounds[0]?.faults)}`).toEqual([]);
    expect(await exists(path.join(repoDirOf(e), '.git')), '前置:第 1 轮已建仓').toBe(true);
    const r2 = await runRound(e, T2);
    expect(r2.rounds[0]?.faults, `第 2 轮故障:${JSON.stringify(r2.rounds[0]?.faults)}`).toEqual([]);
    const files = lifecycleFiles(e);
    expect(files, '候选照常创建(创建不受 G8 约束):应恰一个记录').toHaveLength(1);
    const file = (files as string[])[0] as string;
    const rec = recordOf(e, file) as {
      id: string;
      lifecycle: string;
      transitions: { reason: string; to: string }[];
    };
    expect(
      rec.lifecycle,
      `判官未放行 → 停在 proposed;转移:${JSON.stringify(rec.transitions)}`,
    ).toBe('proposed');
    expect(rec.transitions.map((t) => t.reason)).toEqual(['ingested']);
    expect(
      (await auditRows(e)).filter((r) => r['id'] === rec.id && r['reason'] === 'ingested'),
      '创建审计恰一条',
    ).toHaveLength(1);
    // 再过一轮:仍读不出 → 仍停在 proposed(被拦的候选每步重新评估,不因时间流逝而放行)
    const r3 = await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(r3.outcome).toBe('ok');
    expect((recordOf(e, file) as { lifecycle: string }).lifecycle).toBe('proposed');
  });
});
