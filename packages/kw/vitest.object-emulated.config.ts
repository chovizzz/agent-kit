import { defineConfig } from 'vitest/config';
import { OBJECT_EMULATED } from './vitest.config.js';

/** 只跑缺省配置排除掉的那一个文件;环境与 net project 相同。 */
export default defineConfig({
  test: {
    name: 'object-emulated',
    testTimeout: 20_000,
    hookTimeout: 20_000,
    allowOnly: false,
    include: [OBJECT_EMULATED],
    setupFiles: ['test/setup/loopback-net.ts', 'test/setup/fault-hooks.ts'],
  },
});
