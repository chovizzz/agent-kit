import { defineConfig } from 'vitest/config';
import { OBJECT_REAL } from './vitest.config.js';

/**
 * 只跑真 R2 套件(`test/object-real/**`)。**不装**离线桩:它要连真端点。出网面只有生产发送端
 * `object/https-send.ts` 外包的两桶闸(`test/object-real/env.ts`)与测试清理用的签名删除。
 * 未设 `KW_OBJ_REAL` 时整套跳过、零请求;CI 没有凭证,不跑它(真 R2 只在验证机上跑)。
 */
export default defineConfig({
  test: {
    name: 'object-real',
    testTimeout: 300_000,
    hookTimeout: 600_000,
    allowOnly: false,
    fileParallelism: false,
    include: [`${OBJECT_REAL}/*.test.ts`],
    setupFiles: [],
  },
});
