import { defineConfig } from 'vitest/config';

/**
 * KW6 6a3 `ssh-sshd`(重型):只含 test/sshd/**,只由 test/sshd/run.sh 调用(它先起一次性 sshd 容器并给出连接参数)。
 * 与缺省离线 project 同一组 setupFiles:测试进程本身断网,真 ssh 只经 test/helpers/real-process.ts 的固定入口启动。
 */
export default defineConfig({
  test: {
    name: 'sshd',
    include: ['test/sshd/**/*.test.ts'],
    exclude: ['test/fixtures/**', 'node_modules/**'],
    setupFiles: ['test/setup/offline.ts', 'test/setup/fault-hooks.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    allowOnly: false,
    fileParallelism: false,
  },
});
