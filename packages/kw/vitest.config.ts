import { defineConfig } from 'vitest/config';

/**
 * 耗时用例(FM08 经 HTTP 跑 1000 个随机序列,数分钟):缺省 `vitest run` 不跑,
 * 由 `vitest.object-emulated.config.ts`(`test:object-emulated`)单独跑,CI 为它开独立 job `kw-object-emulated`。
 */
export const OBJECT_EMULATED = 'test/net/object-emulated.test.ts';

/**
 * 耗时用例(ssh-loopback 一致性套件,FM08 经真子进程跑 1000 个随机序列,二十分钟量级):缺省 `vitest run` 不跑,
 * 由 `vitest.ssh-conformance.config.ts`(`test:ssh-conformance`)单独跑,CI 为它开独立 job `kw-ssh-conformance`。
 */
export const SSH_CONFORMANCE = 'test/publish/conformance.ssh-loopback.test.ts';

/**
 * 两个 project(KW2 裁定 3):
 * - offline(默认):严格断网,现有全部用例;排除 test/net/** 与 test/sshd/**(重型,只由 test/sshd/run.sh 经 vitest.sshd.config.ts 跑)。
 * - net:只含 test/net/**,装 loopback-net(只放行回环 IP 字面量的连接 / 监听,dns / 子进程 / fetch 仍打桩)。
 * 二者的 setupFiles 互斥:net project 不装 offline.ts(桩由 loopback-net.ts 自己装)。
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    allowOnly: false,
    projects: [
      {
        extends: true,
        test: {
          name: 'offline',
          include: ['test/**/*.test.ts'],
          exclude: [
            'test/fixtures/**',
            'node_modules/**',
            'test/net/**',
            'test/sshd/**',
            SSH_CONFORMANCE,
          ],
          setupFiles: ['test/setup/offline.ts', 'test/setup/fault-hooks.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'net',
          include: ['test/net/**/*.test.ts'],
          exclude: ['test/fixtures/**', 'node_modules/**', OBJECT_EMULATED],
          setupFiles: ['test/setup/loopback-net.ts', 'test/setup/fault-hooks.ts'],
        },
      },
    ],
  },
});
