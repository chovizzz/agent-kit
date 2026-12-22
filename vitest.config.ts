import { defineConfig } from 'vitest/config';

// 全仓唯一的 vitest 配置点:超时只在这里改(db/IO 类用例常驻 5s 默认值会偶发红)。
export const TEST_TIMEOUT_MS = 20_000;
// 每个用例要起十几次子进程的慢用例(如 test/ops/inventory-refresh):全量高负载下 120s 仍会偶发超时。
export const SLOW_TEST_TIMEOUT_MS = 300_000;

/**
 * 重车道:套件并发下超时或逼近超时的文件(取样方法与清单见 docs/test-load.md)。
 * 它们在其余文件全部跑完之后、以 HEAVY_MAX_WORKERS 个 worker 单独跑,避免与别的文件争 CPU。
 * 进出名单要改这里;test/hygiene/heavy-lane.test.ts 守护名单与分组。
 */
export const HEAVY_TEST_FILES: readonly string[] = [
  // 真 git / CLI 子进程:用例里反复起进程,机器超订时单次耗时成倍放大
  'test/accept/a14.test.ts',
  'test/accept/a3.test.ts',
  'test/accept/a5.test.ts',
  'test/accept/a6.test.ts',
  'test/accept/a8.test.ts',
  'test/build/phase-step.test.ts',
  'test/commands/attest-tile.test.ts',
  'test/commands/calibrate.test.ts',
  'test/commands/promote.test.ts',
  'test/commands/reflect-rsi-lock.test.ts',
  'test/guards/criteria.test.ts',
  'test/guards/frozen.test.ts',
  'test/judge/prompt-trace.test.ts',
  'test/ops/zero-write.test.ts',
  'test/rsi/b5c-salvage.test.ts',
  'test/rsi/d3nf/near-freeze-props.test.ts',
  'test/rsi/purge-personal/foreground.test.ts',
  'test/sync/recovery.test.ts',
  // 全仓静态扫描(AST / import 闭包 / eslint):单线程 CPU,随源码量增长
  'test/build/phase-seams.test.ts',
  'test/io/llm-exec-host-env.test.ts',
  'test/lint/personal-single-git-exit.test.ts',
  'test/lint/run-sync-relay.test.ts',
  'test/lint/violations.test.ts',
  'test/reflect/backend-identity.test.ts',
  'test/rsi/a4-ingest.test.ts',
  'test/rsi/b5-static.test.ts',
  'test/rsi/d1b1/arch.test.ts',
  'test/rsi/d1b2/creation-extra.test.ts',
  'test/rsi/d3c/d3c-arch.test.ts',
  'test/rsi/hooks/a5-gate.test.ts',
  'test/rsi/l0-commit.test.ts',
  'test/rsi/purge-personal/inject.test.ts',
  'test/rsi/stage/c1b-closure.test.ts',
  'test/rsi/store/capgs-headroom.test.ts',
  'test/update/installed-closure.test.ts',
  // CPU 密集统计(置换、枚举)
  'test/rsi/calib/interval-exact.test.ts',
  'test/rsi/calib/interval-mn.test.ts',
  'test/rsi/calib/interval-props.test.ts',
  'test/rsi/calib/interval.test.ts',
  'test/redact/seeds.test.ts',
  // 断言墙钟或内部时间预算(2s 退出、redact 超时等),对争用最敏感
  'test/build/phase-seams-dist.test.ts',
  'test/build/release-digest.test.ts',
  'test/commands/promote-rsi-gate.test.ts',
  'test/rsi/a3-dist.test.ts',
];

// 2 而不是 1:全串行会让 CI(4 核)与 A12 的全量运行逼近它们的总时限;2 已把同时在跑的重文件从核数级压到 2 个。
export const HEAVY_MAX_WORKERS = 2;

const EXCLUDE = ['test/fixtures/**', 'node_modules/**', 'dist/**'];

export default defineConfig({
  test: {
    testTimeout: TEST_TIMEOUT_MS,
    hookTimeout: TEST_TIMEOUT_MS,
    // beforeAll 挂掉在 vitest 里显示为 skipped;A12 要求 skipped=0,所以不允许 .skip/.todo 蔓延。
    allowOnly: false,
    // include / exclude 只写在各 project 里:`extends: true` 会把根层数组与 project 的数组拼接。
    projects: [
      {
        extends: true,
        test: {
          name: 'main',
          include: ['test/**/*.test.ts'],
          exclude: [...EXCLUDE, ...HEAVY_TEST_FILES],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: 'heavy',
          include: [...HEAVY_TEST_FILES],
          exclude: EXCLUDE,
          maxWorkers: HEAVY_MAX_WORKERS,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
