/**
 * B2 ④:生产惰性逐入口(`inert_at_phase0_<entry>`;设计稿 v3 §D.8):相位 0 时每个写入口都是桩——退 64、stderr 只有 `RSI_NOT_IMPLEMENTED subcommand=<规范名>`,
 * 假 HOME 与临时根逐字节不变(无锁文件、无账、无审计)。
 * V1a 提相位 PR 起相位常量为 1:相位 0 的惰性改为「与 `commands.ts` 同一装配的生产写处理函数表 + 注入相位 0」逐入口证明(`commands.ts` 不接受相位注入);
 * **真**分发入口(`commands.ts` 导出的子命令,不注入 phase)在相位 1 下:V1b 的 `rollback --to` 仍是桩且世界逐字节不变,V1a 写入口越过能力闸(不再是桩)。
 */
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RSI_AUTO_PHASE } from '../../../src/contracts/rsi.js';
import { readDir, readText } from '../../../src/io/read-fs.js';
import { productionCalibrateDeps } from '../../../src/rsi/auto/calibrate-source.js';
import {
  autoSubcommand,
  rollbackSubcommand,
  vetoSubcommand,
} from '../../../src/rsi/auto/commands.js';
import {
  productionClearWritePorts,
  productionWritePorts,
} from '../../../src/rsi/auto/deps-write.js';
import { runAutoFamily } from '../../../src/rsi/auto/entry.js';
import type { AutoFamily } from '../../../src/rsi/auto/route.js';
import { makeCalibrateHandler } from '../../../src/rsi/auto/write/calibrate.js';
import { makeWriteHandlers } from '../../../src/rsi/auto/write/index.js';
import type { RsiEarlyContext } from '../../../src/rsi/types.js';
import { makeWorld } from '../personal/repo-helpers.js';

async function snapshot(
  dir: string,
  out: Record<string, string> = {},
  root = dir,
): Promise<Record<string, string>> {
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) {
      out[path.relative(root, p) + '/'] = 'd';
      await snapshot(p, out, root);
    } else
      out[path.relative(root, p)] = createHash('sha256')
        .update(await readText(p))
        .digest('hex');
  }
  return out;
}

const ENTRIES: [string, typeof autoSubcommand, string[], string][] = [
  ['pause', autoSubcommand, ['pause'], 'auto pause'],
  ['resume', autoSubcommand, ['resume'], 'auto resume'],
  ['clear_write', autoSubcommand, ['clear', '--write'], 'auto clear'],
  ['rebase_baseline', autoSubcommand, ['rebase-baseline'], 'auto rebase-baseline'],
  ['veto', vetoSubcommand, ['ra_0123456789ab'], 'veto'],
  ['veto_lift', vetoSubcommand, ['--lift', 'ra_0123456789ab'], 'veto'],
  ['rollback_to', rollbackSubcommand, ['--to', '2026-01-01', '--write'], 'rollback --to'],
];

/** 与 `commands.ts` 的 `productionWrite` 同一装配(生产端口);`commands.ts` 不接受相位注入,所以相位 0 的逐入口惰性经它 + `phase: 0` 证明 */
const productionWrite = {
  ...makeWriteHandlers(
    (ctx) => productionWritePorts(ctx),
    (ctx) => productionClearWritePorts(ctx),
  ),
  calibrate: makeCalibrateHandler((ctx) => productionCalibrateDeps(ctx)),
};

function ctxIn(w: { dir: string; home: string }, argv: string[]) {
  const io = { out: '', err: '' };
  const ctx = {
    argv,
    overlayPath: undefined,
    explicitRoot: undefined,
    env: {
      KIT_REAL_HOME_OVERRIDE: w.home,
      KIT_TMP: w.dir,
      KIT_STATE_DIR: path.join(w.dir, 'state'),
    },
    cwd: w.dir,
    stdout: (t: string) => void (io.out += t),
    stderr: (t: string) => void (io.err += t),
    isTty: true,
    readLine: async () => undefined,
  } as unknown as RsiEarlyContext;
  return { ctx, io };
}

describe('生产惰性(相位 0)', () => {
  it('测试用的生产写处理函数表与 commands.ts 同一装配(读真源码;commands.ts 不传 phase)', async () => {
    const src = await readText(path.join(import.meta.dirname, '../../../src/rsi/auto/commands.ts'));
    expect(src).toMatch(
      /makeWriteHandlers\(\s*\(ctx\) => productionWritePorts\(ctx\),\s*\(ctx\) => productionClearWritePorts\(ctx\),?\s*\)/,
    );
    expect(src).toContain('calibrate: makeCalibrateHandler((ctx) => productionCalibrateDeps(ctx))');
    expect(src).not.toMatch(/\bphase\s*:/);
  });

  it.each(ENTRIES)(
    'inert_at_phase0_%s:生产写处理函数表 + 注入相位 0 → 退 64 桩,世界逐字节不变',
    async (_n, sub, argv, canonical) => {
      const w = await makeWorld('b2-inert-');
      const before = await snapshot(w.dir);
      const { ctx, io } = ctxIn(w, argv);
      const code = await runAutoFamily(sub.name as AutoFamily, ctx, {
        write: productionWrite,
        phase: 0,
      });
      expect(code).toBe(64);
      expect(io.err).toBe(`RSI_NOT_IMPLEMENTED subcommand=${canonical}\n`);
      expect(io.out).toBe('');
      expect(await snapshot(w.dir)).toEqual(before);
    },
  );
});

describe('V1a 提相位后的真入口(相位 1,不注入 phase)', () => {
  it('相位常量为 1', () => {
    expect(RSI_AUTO_PHASE).toBe(1);
  });

  it.each(ENTRIES)(
    'phase1_real_entry_%s:V1b 的 rollback --to 仍是桩、世界逐字节不变;V1a 写入口越过能力闸(不再是桩)',
    async (_n, sub, argv, canonical) => {
      const w = await makeWorld('b2-v1a-');
      const before = await snapshot(w.dir);
      const { ctx, io } = ctxIn(w, argv);
      const code = await sub.run(ctx as never);
      if (canonical === 'rollback --to') {
        expect(code).toBe(64);
        expect(io.err).toBe(`RSI_NOT_IMPLEMENTED subcommand=${canonical}\n`);
        expect(io.out).toBe('');
        expect(await snapshot(w.dir)).toEqual(before);
      } else {
        expect(code).not.toBe(64);
        expect(io.err).not.toContain('RSI_NOT_IMPLEMENTED');
      }
    },
  );
});
