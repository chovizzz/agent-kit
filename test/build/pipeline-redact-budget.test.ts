/**
 * build 管线的 evidence 脱敏复扫时间预算不得让「同一份输入的构建结果随机器负载而异」
 * (D3d r5:验证机 seal 上 `node scripts/build-payload.mjs` 对 rules/org 前两个原子报 ATOM_EVIDENCE_REDACTION_RESIDUAL,同机别的作业却过)。
 * 根因:管线用脱敏器缺省 50ms 挂钟预算,冷启动 + 高负载超限 → pass2 按 fail-closed 判不干净。
 * 验证分两段,都**不依赖宿主真实时钟**(R5-4:旧版在真实 `performance.now()` 上加偏移,会被真实调度延迟污染,且停顿落点取决于第 5 次取时钟):
 *  ① 接线:管线创建脱敏器时**显式**传 `timeout_ms = BUILD_REDACT_TIMEOUT_MS`(不是缺省 50ms;经包装的 `createRedactor` 取实参);
 *  ② 行为:受控时钟(注入 `now`)——Deadline 建立(第 1 次取时钟 = 起点)之后的每次取时钟都读到「已过 stall 毫秒」,
 *     缺省 50ms 预算下 200ms 停顿 → 不干净(= 随负载变结果的回归形态);BUILD 预算下同一停顿 → 干净;停顿超过预算 → 仍不干净(fail-closed 对照)。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILD_REDACT_TIMEOUT_MS, runPipeline } from '../../src/build/pipeline.js';
import { loadKitConfig } from '../../src/build/config.js';
import { createRedactor } from '../../src/redact/index.js';
import { atomMd, fullFiles, makeSandbox, resetBuildDeps, writeRepo } from './helpers.js';

const seen = vi.hoisted(() => ({ cfgs: [] as { timeout_ms?: number }[] }));
vi.mock('../../src/redact/index.js', async (orig) => {
  const m = await orig<typeof import('../../src/redact/index.js')>();
  return {
    ...m,
    createRedactor: ((c: { timeout_ms?: number }, o: never) => {
      seen.cfgs.push({ ...c });
      return m.createRedactor(c as never, o);
    }) as typeof m.createRedactor,
  };
});

afterEach(() => {
  resetBuildDeps();
  seen.cfgs.length = 0;
});

/** 受控时钟:第 1 次取时钟(Deadline 起点)= 0,其后每次 = stallMs;与真实时间无关 */
function stalledClock(stallMs: number): () => number {
  let n = 0;
  return () => (n++ === 0 ? 0 : stallMs);
}
const TEXT = '一段普通的、不含任何密钥的证据摘录。';

describe('build 管线脱敏复扫预算', () => {
  it('pipeline_redact_budget_is_not_load_sensitive:管线显式给脱敏器 timeout_ms = BUILD_REDACT_TIMEOUT_MS(≥ 5s,不是缺省 50ms),构建通过', async () => {
    const sb = await makeSandbox('pipeline-redact-budget-');
    const root = await writeRepo(sb, 'repo', {
      ...(await fullFiles()),
      'rules/org/org-rule.md': atomMd('org-rule', 'org'),
    });
    const cfg = loadKitConfig(root).config;
    if (!cfg) throw new Error('cfg');
    const r = await runPipeline({ root, config: cfg, overlay: undefined });
    expect(r.kind).toBe('ok');
    expect(seen.cfgs.length, '管线确实创建了脱敏器').toBeGreaterThan(0);
    for (const c of seen.cfgs) expect(c.timeout_ms).toBe(BUILD_REDACT_TIMEOUT_MS);
  });

  it('预算常量:不小于 reflect / rsi 复扫的 5s(缺省 50ms 会随负载抖动)', () => {
    expect(BUILD_REDACT_TIMEOUT_MS).toBeGreaterThanOrEqual(5000);
  });

  it('受控时钟:200ms 停顿——缺省 50ms 预算 → 不干净(回归形态);BUILD 预算 → 干净;停顿超过 BUILD 预算 → 仍不干净(fail-closed,不放行)', () => {
    const at = (timeout_ms: number | undefined, stall: number) =>
      createRedactor(timeout_ms === undefined ? {} : { timeout_ms }, {
        now: stalledClock(stall),
      }).pass2(TEXT);
    expect(at(undefined, 200).clean, '缺省 50ms 预算').toBe(false);
    expect(at(BUILD_REDACT_TIMEOUT_MS, 200).clean, 'BUILD 预算').toBe(true);
    expect(at(BUILD_REDACT_TIMEOUT_MS, BUILD_REDACT_TIMEOUT_MS + 1000).clean, '真超时').toBe(false);
  });
});
