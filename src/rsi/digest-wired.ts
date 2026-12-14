/**
 * `rsi digest` 的**生产入口**(CAP-LC;契约 W0-49):`digest.ts` 的 `runDigest` + 冷却端口的生产装配(`assemble-digest.ts`,读 effects 账)。
 * `commands/rsi.ts` 的子命令表登记本文件而不是裸 `digest.ts`(`test/rsi/capl/capl-digest-wired.test.ts` 的路由闸钉住);
 * `digest.ts` 自身不 import 装配根(`d4-closure` 钉住它的闭包不含候选源)。
 */
import { runDigest } from './digest.js';
import { assembleDigestCooldown } from './assemble-write.js';
import type { RsiSubcommand } from './types.js';

export const subcommand: RsiSubcommand = {
  name: 'digest',
  owner: 'A4',
  run: (ctx) => runDigest(ctx, { cooldownFor: (io) => assembleDigestCooldown(io) }),
};
