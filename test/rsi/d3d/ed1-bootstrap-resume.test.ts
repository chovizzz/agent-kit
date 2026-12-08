import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { exists, readBytes, readText } from '../../../src/io/read-fs.js';
import { remove, writeFile } from '../../../src/io/safe-fs.js';
import { openPersonalRepo } from '../../../src/rsi/personal/commit.js';
import {
  ownerRepoFingerprints,
  personalHome,
  statePath,
} from '../../../src/rsi/personal/home-state.js';
import { acquirePersonalLock } from '../../../src/rsi/personal/personal-lock.js';
import { countsDoc, SALT_FP } from '../services-fixture.js';
import {
  T1,
  T2,
  gitIn,
  lifecycleFiles,
  makeEd1World,
  recordOf,
  repoDirOf,
  runRound,
  withRealHome,
  type Ed1World,
} from './ed1-fixture.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

/**
 * 高 1(W0-40 第 17 条):合法 bootstrap journal(`planned` / `initialized`)残留 → 下一轮 S3 续做到完成(不折叠成 invalid)。
 * 夹具:同一世界里先用库入口造出「中断于该阶段」的真实状态(`openPersonalRepo({mode:'bootstrap'})` + 在 `journal:<phase>` 步骤点注入崩溃;授权端口放行,只为造状态),
 * 然后跑真 worker 一轮:S1 的 `complete_only` 不续做这两个阶段,续做只能来自 S3(经 auth 新 pass)。
 */
describe('ED1 bootstrap 续做(高 1)', () => {
  // 造状态直接走库入口,写出口要求 HOME 与「真实 HOME」一致(与 runRound 同样经 withRealHome),否则 acquirePersonalLock 报 write_denied(BAD_HOME)
  const interrupt = (e: Ed1World, phase: 'planned' | 'initialized'): Promise<string> =>
    withRealHome(e.home, () => interruptUnderHome(e, phase));
  const interruptUnderHome = async (
    e: Ed1World,
    phase: 'planned' | 'initialized',
  ): Promise<string> => {
    const h = personalHome(e.w.s.io, e.home);
    const fps = await ownerRepoFingerprints(e.w.s.f.repo);
    const lock = await acquirePersonalLock(h);
    try {
      await expect(
        openPersonalRepo(
          {
            h,
            ownerRepoFp: fps.current,
            ownerRepoFpLegacy: fps.legacy,
            now: () => new Date(T1),
            onStep: (step) => {
              if (step === `journal:${phase}`) throw new Error(`injected_crash_${phase}`);
            },
          },
          { personal: lock },
          { mode: 'bootstrap', auth: { authorize: async () => undefined } },
        ),
      ).rejects.toThrow(`injected_crash_${phase}`);
    } finally {
      await lock.release();
    }
    return statePath(h, 'commit-journal.json');
  };

  it.each(['planned', 'initialized'] as const)(
    'bootstrap_resumed_by_s3_after_interrupt(%s):journal 残留 → 第 1 轮 S3 续做:仓库建成、journal 清除、head.json 记录;第 2 轮照常创建进入 shadow',
    async (phase) => {
      const e = await makeEd1World(`ed1-boot-${phase}-`);
      const journal = await interrupt(e, phase);
      expect(await exists(journal), '前置:journal 残留').toBe(true);
      expect(
        (JSON.parse(await readText(journal)) as { kind: string; phase: string }).phase,
        '前置:journal 停在目标阶段',
      ).toBe(phase);
      const r1 = await runRound(e, T1);
      expect(r1.outcome).toBe('ok');
      expect(r1.rounds).toHaveLength(1);
      expect(
        await exists(journal),
        `S3 应已续做并清除 journal;第 1 轮故障:${JSON.stringify(r1.rounds[0]?.faults)}`,
      ).toBe(false);
      expect(await exists(path.join(repoDirOf(e), '.git')), '仓库已建成').toBe(true);
      expect(
        await exists(path.join(statePath(personalHome(e.w.s.io, e.home), 'head.json'))),
        'head.json 已记录',
      ).toBe(true);
      expect(gitIn(e, ['rev-parse', '--verify', 'HEAD^{commit}'])).toMatch(/^[0-9a-f]{40}$/);
      // 续做这一轮同样不创建(G6 taint_unavailable:S2P 重扫在建仓之后才可能完成);下一轮 L0 到期照常创建 → shadow
      expect(lifecycleFiles(e) ?? [], '续做轮不创建').toEqual([]);
      await runRound(e, T2);
      const files = lifecycleFiles(e) ?? [];
      expect(files, '第 2 轮应创建恰一个候选').toHaveLength(1);
      expect((recordOf(e, files[0] as string) as { lifecycle: string }).lifecycle).toBe('shadow');
    },
  );

  it.each(['planned', 'initialized'] as const)(
    'bootstrap_not_resumed_without_staged_proposals(%s):journal 残留但当轮没有暂存提案 → 不续做(journal 字节不变、head.json 不出现);同一世界恢复暂存提案后下一轮续做完成(只改暂存提案一个变量)',
    async (phase) => {
      const e = await makeEd1World(`ed1-boot-nostaged-${phase}-`);
      const journal = await interrupt(e, phase);
      const counts = path.join(e.w.s.rsi, 'counts.json');
      const original = await readBytes(counts);
      await remove(e.w.s.f.fx, counts);
      await writeFile(
        e.w.s.f.fx,
        counts,
        `${JSON.stringify(countsDoc(SALT_FP, { staged: [] }))}\n`,
        { mode: 0o600 },
      );
      const before = await readText(journal);
      const headJson = statePath(personalHome(e.w.s.io, e.home), 'head.json');
      await runRound(e, T1);
      expect(await exists(journal), '无暂存提案:journal 仍在').toBe(true);
      expect(await readText(journal), 'journal 字节不变').toBe(before);
      expect(await exists(headJson), 'head.json 不出现').toBe(false);
      // 恢复暂存提案(唯一变量)→ 下一轮续做完成
      await remove(e.w.s.f.fx, counts);
      await writeFile(e.w.s.f.fx, counts, original, { mode: 0o600 });
      await runRound(e, T2);
      expect(await exists(journal), '有暂存提案:续做完成,journal 清除').toBe(false);
      expect(await exists(headJson), 'head.json 已记录').toBe(true);
    },
  );
});
