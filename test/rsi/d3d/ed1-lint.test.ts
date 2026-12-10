/**
 * ED1 lint 用例(从 ed1-e2e.test.ts 原样迁出,为让对应变异只跑这一个小文件)。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { CANARY_FILES } from '../../../src/rsi/canary/files.js';
import { makeBreakerMarkerReader } from '../../../src/rsi/canary/pause-marker-read.js';
import { exists } from '../../../src/io/read-fs.js';
import { mkdirp, remove, writeFile } from '../../../src/io/safe-fs.js';
import { T1, T2, lifecycleFiles, makeEd1World, recordOf, runRound } from './ed1-fixture.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

describe('ED1 lint(真 git)', () => {
  it('lint_error_fail_closed:kit 仓库有 lint error(rules/ 下散落文件)→ 闸内部错误 = gate_internal 熔断(B 标记落盘),候选停在 proposed;撤 lint error 后熔断仍锁存(不自愈);对照世界(无 stray)进 shadow', async () => {
    const e = await makeEd1World('ed1-lint-');
    const r1 = await runRound(e, T1);
    expect(r1.rounds[0]?.faults).toEqual([]);
    const stray = path.join(e.w.s.f.repo, 'rules', 'stray.md');
    await mkdirp(e.w.s.f.fx, path.dirname(stray), 0o755);
    await writeFile(e.w.s.f.fx, stray, 'x\n', { mode: 0o644 });
    await runRound(e, T2);
    const lifeOf = (): string[] =>
      (lifecycleFiles(e) ?? []).map((f) => (recordOf(e, f) as { lifecycle: string }).lifecycle);
    expect(
      lifeOf().filter((l) => l !== 'proposed'),
      'lint error 下任何候选都不得越过 proposed(闸读口 fail-closed → gate_internal)',
    ).toEqual([]);
    // 第二轮确实创建了候选(`[]` 也满足上面的过滤,不能证明闸被执行过)
    expect(lifeOf(), '第二轮已创建一个停在 proposed 的候选').toEqual(['proposed']);
    // 闸内部错误 = 熔断:B 标记(gate_internal)落盘,且 `gate_internal` 在 resume 重查里恒仍成立(hold-facts),
    // 所以撤掉 lint error 之后同一世界**仍**停在 proposed(熔断只由人工 resume 解除,不自愈)——这是 fail-closed 的栓,不是闸的缓存
    const breaker = path.join(e.w.s.rsi, CANARY_FILES.pauseBreaker);
    expect(await exists(breaker), 'gate_internal 熔断应已创建 B 标记').toBe(true);
    expect(
      await makeBreakerMarkerReader(e.w.s.rsi).read(),
      'B 标记的熔断原因 = gate_internal(不是别的原因造成的熔断)',
    ).toMatchObject({ by: 'breaker', reason: 'gate_internal' });
    await remove(e.w.s.f.fx, stray);
    await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(lifeOf(), '撤 lint error 后熔断仍在:候选仍停在 proposed(不自愈)').toEqual(['proposed']);
    expect(await exists(breaker), '熔断标记不会因 lint 修复自动清除').toBe(true);

    // 对照(同一夹具、同样两轮,唯一差别 = 没有 stray 文件):候选进入 shadow,且没有 B 标记
    const c = await makeEd1World('ed1-lint-ctl-');
    await runRound(c, T1);
    await runRound(c, T2);
    expect(
      (lifecycleFiles(c) ?? []).map((f) => (recordOf(c, f) as { lifecycle: string }).lifecycle),
      '对照世界(无 stray)应放行进入 shadow',
    ).toEqual(['shadow']);
    expect(
      await exists(path.join(c.w.s.rsi, CANARY_FILES.pauseBreaker)),
      '对照世界无熔断标记',
    ).toBe(false);
  });
});
