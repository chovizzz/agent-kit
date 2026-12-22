/**
 * 生产入口 `worker-entry` 把视图写入方接到 worker 上(W0-52):只换掉 `runWorker`(截住注入物)与
 * `makeViewRefresher`(给一个可辨认的实例),入口里的组装走真实代码。
 */
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { runAssembledWorker } from '../../../src/rsi/worker-entry.js';
import type { RsiWorkerRunDeps } from '../../../src/rsi/worker.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

const probe = vi.hoisted(() => ({
  view: { refresh: async () => ({ kind: 'skipped' as const, why: 'probe' }) },
  seen: [] as unknown[],
}));

vi.mock('../../../src/rsi/assemble-view.js', () => ({ makeViewRefresher: () => probe.view }));
vi.mock('../../../src/rsi/worker.js', () => ({
  runWorker: async (d: unknown) => {
    probe.seen.push(d);
  },
}));

describe('生产入口接线', () => {
  it('w10a_view_wired_in_production_entry', async () => {
    await runAssembledWorker({});
    expect(probe.seen).toHaveLength(1);
    const deps = probe.seen[0] as RsiWorkerRunDeps;
    expect(deps.personal?.view).toBe(probe.view);
  });
});
