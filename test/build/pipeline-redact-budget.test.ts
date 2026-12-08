/**
 * build 管线的 evidence 脱敏复扫时间预算不得让「同一份输入的构建结果随机器负载而异」
 * (D3d r5:验证机 seal 上 `node scripts/build-payload.mjs` 对 rules/org 前两个原子报 ATOM_EVIDENCE_REDACTION_RESIDUAL,同机别的作业却过)。
 * 根因:管线用脱敏器缺省 50ms 挂钟预算,冷启动 + 高负载超限 → pass2 按 fail-closed 判不干净。
 * 这里用一次性的时钟停顿(模拟宿主卡了 200ms)复现:预算为缺省 50ms 时必红,5s 预算下必绿。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILD_REDACT_TIMEOUT_MS, runPipeline } from '../../src/build/pipeline.js';
import { loadKitConfig } from '../../src/build/config.js';
import { atomMd, fullFiles, makeSandbox, resetBuildDeps, writeRepo } from './helpers.js';

afterEach(() => {
  vi.restoreAllMocks();
  resetBuildDeps();
});

async function pipelineWithStall(stallMs: number): Promise<{ kind: string; codes: string[] }> {
  const sb = await makeSandbox('pipeline-redact-budget-');
  const root = await writeRepo(sb, 'repo', {
    ...(await fullFiles()),
    'rules/org/org-rule.md': atomMd('org-rule', 'org'),
  });
  const cfg = loadKitConfig(root).config;
  if (!cfg) throw new Error('cfg');
  const real = performance.now.bind(performance);
  let n = 0;
  // 第 5 次取时钟起整体往后拨 stallMs(单调、只发生一次):恰好落在第一个原子的 pass2 扫描中途
  vi.spyOn(performance, 'now').mockImplementation(() => real() + (++n >= 5 ? stallMs : 0));
  const r = await runPipeline({ root, config: cfg, overlay: undefined });
  vi.restoreAllMocks();
  return {
    kind: r.kind,
    codes: r.kind === 'check_failed' ? r.diagnostics.map((d) => d.code) : [],
  };
}

describe('build 管线脱敏复扫预算', () => {
  it('pipeline_redact_budget_is_not_load_sensitive:一次 200ms 的宿主停顿不改变构建结果', async () => {
    const r = await pipelineWithStall(200);
    expect(r.codes).not.toContain('ATOM_EVIDENCE_REDACTION_RESIDUAL');
    expect(r.kind).toBe('ok');
  });

  it('预算常量:不小于 reflect / rsi 复扫的 5s(缺省 50ms 会随负载抖动)', () => {
    expect(BUILD_REDACT_TIMEOUT_MS).toBeGreaterThanOrEqual(5000);
  });

  it('对照:停顿超过预算(真超时)仍然 fail-closed,不放行', async () => {
    const r = await pipelineWithStall(BUILD_REDACT_TIMEOUT_MS + 1000);
    expect(r.kind).toBe('check_failed');
    expect(r.codes).toContain('ATOM_EVIDENCE_REDACTION_RESIDUAL');
  });
});
