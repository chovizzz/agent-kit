import { defineConfig } from 'vitest/config';
import { SSH_CONFORMANCE } from './vitest.config.js';

/** 只跑缺省配置排除掉的那一个文件;环境与 offline project 相同(严格断网)。 */
export default defineConfig({
  test: {
    name: 'ssh-conformance',
    testTimeout: 20_000,
    hookTimeout: 20_000,
    allowOnly: false,
    include: [SSH_CONFORMANCE],
    setupFiles: ['test/setup/offline.ts', 'test/setup/fault-hooks.ts'],
  },
});
