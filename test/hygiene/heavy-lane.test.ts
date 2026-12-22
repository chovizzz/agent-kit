/**
 * 重车道名单守护(vitest.config.ts 的 HEAVY_TEST_FILES;口径见 docs/test-load.md)。
 *  1. 名单里的文件都真实存在、不重复(改名 / 删除后 include 里的死路径会被 vitest 静默忽略,该文件就回到主车道)。
 *  2. 两个 project 恰好把全部测试文件分成两份:main 排除的与 heavy 包含的是同一份名单,heavy 排在 main 之后且 worker 数受限。
 *  3. 防漏:放宽了默认超时的测试文件必须二选一——进重车道,或登记在下面的存量清单里;清单里不再放宽超时的条目必须删掉。
 */
import { describe, expect, it } from 'vitest';
import { readDir, readTextSync } from '../../src/io/read-fs.js';
import config, { HEAVY_MAX_WORKERS, HEAVY_TEST_FILES } from '../../vitest.config.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import * as path from 'node:path';

/** 存量:放宽了超时但取样里离自身超时还远,留在主车道。只减不增;新文件超时放宽时优先进重车道。 */
const RAISED_BUT_PARALLEL: readonly string[] = [
  'test/accept/a10.test.ts',
  'test/accept/a12.test.ts',
  'test/build/bundle-artifact.test.ts',
  'test/build/release-tgz-gate.test.ts',
  'test/guards/calibration.test.ts',
  'test/io/home-fs-d3b-fd.test.ts',
  'test/ops/inventory-refresh.test.ts',
  'test/readers/claude/lines-jq.test.ts',
  'test/readers/kimi/reader.test.ts',
  'test/rsi/a4-slots.test.ts',
  'test/rsi/a6-dismiss.test.ts',
  'test/rsi/a6-doctor.test.ts',
  'test/rsi/a6-hint-status.test.ts',
  'test/rsi/a6-notice.test.ts',
  'test/rsi/a6-pending.test.ts',
  'test/rsi/asm/a-empty-write-root.test.ts',
  'test/rsi/asm/a-zero-write.test.ts',
  'test/rsi/asm/b-commands-real.test.ts',
  'test/rsi/asm/b-rewrite-head-order.test.ts',
  'test/rsi/auto/git-readonly.test.ts',
  'test/rsi/auto/zero-write.test.ts',
  'test/rsi/b5a-ack-rebuild.test.ts',
  'test/rsi/b5a-tick.test.ts',
  'test/rsi/b5b-confirm-proc.test.ts',
  'test/rsi/b5b-confirm.test.ts',
  'test/rsi/b5c-cmd.test.ts',
  'test/rsi/b5c-engine.test.ts',
  'test/rsi/calib/inert.chain.test.ts',
  'test/rsi/calib/inert.imports.test.ts',
  'test/rsi/capas/capas-wiring.test.ts',
  'test/rsi/capb/capb-wiring.test.ts',
  'test/rsi/capgs/seal-stamp-full-arch.test.ts',
  'test/rsi/capl/capl-worker-g4.test.ts',
  'test/rsi/d1a/inert.test.ts',
  'test/rsi/d1a/near-corpus.test.ts',
  'test/rsi/d1b1/open-modes.test.ts',
  'test/rsi/d1b2/commit-hook.test.ts',
  'test/rsi/d3b/git-dir-tight.test.ts',
  'test/rsi/d3b/gitpath-wired.test.ts',
  'test/rsi/d3c/veto-near-deferred.test.ts',
  'test/rsi/d3d/ed1-bootstrap-resume.test.ts',
  'test/rsi/d3d/ed1-e2e.test.ts',
  'test/rsi/d3d/ed1-judge-blocked.test.ts',
  'test/rsi/d3d/ed1-lint-rescan.test.ts',
  'test/rsi/d3d/ed1-lint-resume.test.ts',
  'test/rsi/d3d/ed1-lint.test.ts',
  'test/rsi/d3d/umask-purge-rewrite.test.ts',
  'test/rsi/d3nf/near-freeze-rule.test.ts',
  'test/rsi/hook-forward-dist.test.ts',
  'test/rsi/hooks/a5-crash.test.ts',
  'test/rsi/import-closure.test.ts',
  'test/rsi/l0-armed-listing.test.ts',
  'test/rsi/l0-collect-read.test.ts',
  'test/rsi/l0-crash-matrix.test.ts',
  'test/rsi/l0-full-scan-4001.test.ts',
  'test/rsi/l0-rebuild-plan.test.ts',
  'test/rsi/l0-write-faults.test.ts',
  'test/rsi/lock-procs.test.ts',
  'test/rsi/personal/crash-cas.test.ts',
  'test/rsi/personal/crash-matrix.test.ts',
  'test/rsi/personal/judge-matrix.test.ts',
  'test/rsi/personal/pure-read.test.ts',
  'test/rsi/personal/repo-bootstrap.test.ts',
  'test/rsi/personal/repo-closed-git.test.ts',
  'test/rsi/personal/repo-commit.test.ts',
  'test/rsi/personal/repo-gitfail.test.ts',
  'test/rsi/personal/repo-home-state.test.ts',
  'test/rsi/personal/repo-owner-fp-dev.test.ts',
  'test/rsi/personal/repo-personal-lock.test.ts',
  'test/rsi/personal/repo-situations.test.ts',
  'test/rsi/personal/repo-structure.test.ts',
  'test/rsi/personal/w3-repo.test.ts',
  'test/rsi/purge-personal/criteria-git.test.ts',
  'test/rsi/purge-personal/criteria-lineage.test.ts',
  'test/rsi/purge-personal/criteria-reflog-sides.test.ts',
  'test/rsi/purge-personal/engine-phase-writer.test.ts',
  'test/rsi/purge-personal/engine.test.ts',
  'test/rsi/purge-personal/finalize-assembly.test.ts',
  'test/rsi/purge-personal/lock-lost.test.ts',
  'test/rsi/purge-personal/retro-control.test.ts',
  'test/rsi/purge-personal/retro-criteria.test.ts',
  'test/rsi/purge-personal/retro-empty-subtree.test.ts',
  'test/rsi/purge-personal/retro-keep-pack.test.ts',
  'test/rsi/purge-personal/retro-live-alias.test.ts',
  'test/rsi/purge-personal/retro-missing-record.test.ts',
  'test/rsi/purge-personal/rewrite-commit.test.ts',
  'test/rsi/purge-personal/rewrite-git-cas.test.ts',
  'test/rsi/purge-personal/rewrite-git-e1.test.ts',
  'test/rsi/purge-personal/rewrite-git-e2.test.ts',
  'test/rsi/purge-personal/rewrite-git-fresh-tip.test.ts',
  'test/rsi/purge-personal/rewrite-git-main.test.ts',
  'test/rsi/purge-personal/rewrite-git-physical.test.ts',
  'test/rsi/purge-personal/rewrite-git-stay.test.ts',
  'test/rsi/purge-personal/rewritten-once.test.ts',
  'test/rsi/readonly-zero-write.test.ts',
  'test/rsi/rollback/w7-clear.test.ts',
  'test/rsi/safe-read.test.ts',
  'test/rsi/snapshot-stream.test.ts',
  'test/rsi/stage/c1-inert.test.ts',
  'test/rsi/stage/c1b-e7-dist.test.ts',
  'test/rsi/stage/c1b-proc.test.ts',
  'test/rsi/store/apply-once.test.ts',
  'test/rsi/store/arch.test.ts',
  'test/rsi/store/audit-sweep.props.test.ts',
  'test/rsi/store/audit.test.ts',
  'test/rsi/store/b1b-gate.test.ts',
  'test/rsi/store/backend.test.ts',
  'test/rsi/store/capgs-wiring.test.ts',
  'test/rsi/store/compactor-crash.test.ts',
  'test/rsi/store/compactor.test.ts',
  'test/rsi/store/inert.test.ts',
  'test/rsi/store/lock-control.test.ts',
  'test/rsi/store/recovery.test.ts',
  'test/rsi/store/review-fixes.test.ts',
  'test/rsi/taint.test.ts',
  'test/signals/collect-rsi-lock.test.ts',
  'test/update/install-real-pack.test.ts',
];

const DEFAULT_MS = 20_000;

/** 一个测试文件的源码是否把用例 / 钩子超时放宽到默认值以上(按仓库里实际使用的几种写法识别) */
export function raisesTimeout(source: string): boolean {
  if (/SLOW_TEST_TIMEOUT_MS|slowTests\(\)/.test(source)) return true;
  const forms = [
    /\}, (\d[\d_]*)\)/g,
    /(?:testTimeout|hookTimeout): (\d[\d_]*)/g,
    /\{ timeout: (\d[\d_]*) \}/g,
    // 多行调用里独占一行的末位实参(行首 = 文件开头或换行之后)
    /^[ \t]*(\d[\d_]*),?\n\s*\);/gm,
  ];
  return forms.some((re) =>
    [...source.matchAll(re)].some((m) => Number((m[1] as string).replaceAll('_', '')) > DEFAULT_MS),
  );
}

export function laneProblems(
  sources: ReadonlyMap<string, string>,
  heavy: readonly string[],
  parallel: readonly string[],
): string[] {
  const out: string[] = [];
  for (const [list, name] of [
    [heavy, 'heavy'],
    [parallel, 'parallel'],
  ] as const) {
    for (const f of list) if (!sources.has(f)) out.push(`${name}-missing ${f}`);
    if (new Set(list).size !== list.length) out.push(`${name}-duplicate`);
  }
  for (const f of parallel) {
    if (heavy.includes(f)) out.push(`both ${f}`);
    const s = sources.get(f);
    if (s !== undefined && !raisesTimeout(s)) out.push(`parallel-stale ${f}`);
  }
  for (const [f, s] of sources) {
    if (raisesTimeout(s) && !heavy.includes(f) && !parallel.includes(f)) out.push(`unlisted ${f}`);
  }
  return out.sort();
}

async function testSources(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readDir(path.join(REPO_ROOT, dir))) {
      const rel = `${dir}/${e.name}`;
      if (rel === 'test/fixtures') continue;
      if (e.isDirectory) await walk(rel);
      else if (rel.endsWith('.test.ts')) out.set(rel, readTextSync(path.join(REPO_ROOT, rel)));
    }
  };
  await walk('test');
  return out;
}

describe('重车道名单守护', () => {
  it('真实仓库:名单无死路径、无重复、无漏登记', async () => {
    const sources = await testSources();
    expect(sources.size).toBeGreaterThan(500);
    // 本文件自身含超时写法的样例字符串,不参与扫描
    sources.set('test/hygiene/heavy-lane.test.ts', '');
    expect(laneProblems(sources, HEAVY_TEST_FILES, RAISED_BUT_PARALLEL)).toEqual([]);
  });

  it('两个 project:main 排除的 = heavy 包含的 = 名单;heavy 在后且 worker 数受限', () => {
    const projects = config.test?.projects as ReadonlyArray<{
      test: {
        name: string;
        include: string[];
        exclude: string[];
        maxWorkers?: number;
        sequence: { groupOrder: number };
      };
    }>;
    expect(projects.map((p) => p.test.name)).toEqual(['main', 'heavy']);
    const [main, heavy] = projects.map((p) => p.test) as [
      (typeof projects)[number]['test'],
      (typeof projects)[number]['test'],
    ];
    expect(main.include).toEqual(['test/**/*.test.ts']);
    expect(heavy.include).toEqual(HEAVY_TEST_FILES);
    expect(main.exclude).toEqual([...heavy.exclude, ...HEAVY_TEST_FILES]);
    expect(heavy.maxWorkers).toBe(HEAVY_MAX_WORKERS);
    expect(HEAVY_MAX_WORKERS).toBeLessThanOrEqual(2);
    expect(heavy.sequence.groupOrder).toBeGreaterThan(main.sequence.groupOrder);
    expect((config.test as { include?: unknown }).include).toBeUndefined();
  });

  it('负对照:死路径 / 重复 / 漏登记 / 过期存量 / 两边都登记 都会报出', () => {
    const slow = "it('x', () => {}, 60_000);\n";
    const sources = new Map([
      ['test/a.test.ts', slow],
      ['test/b.test.ts', 'vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });\n'],
      ['test/c.test.ts', "it('x', () => {});\n"],
    ]);
    expect(laneProblems(sources, ['test/a.test.ts'], [])).toEqual(['unlisted test/b.test.ts']);
    expect(
      laneProblems(sources, ['test/a.test.ts', 'test/a.test.ts', 'test/gone.test.ts'], []),
    ).toEqual(['heavy-duplicate', 'heavy-missing test/gone.test.ts', 'unlisted test/b.test.ts']);
    expect(
      laneProblems(
        sources,
        ['test/a.test.ts'],
        ['test/b.test.ts', 'test/c.test.ts', 'test/a.test.ts'],
      ),
    ).toEqual(['both test/a.test.ts', 'parallel-stale test/c.test.ts']);
  });

  it('超时写法识别:数字第三参 / setConfig / 选项对象 / 慢档符号;默认值以内与无关数字不算', () => {
    for (const s of [
      '  }, 120_000);',
      'vi.setConfig({ testTimeout: 60_000 });',
      "describe('x', { timeout: 240_000 }, () => {});",
      '    240_000,\n  );',
      'slowTests();',
    ]) {
      expect(raisesTimeout(s), s).toBe(true);
    }
    for (const s of ['  }, 20_000);', 'setTimeout(() => {}, 5);', 'const max = 200_000;']) {
      expect(raisesTimeout(s), s).toBe(false);
    }
  });
});
