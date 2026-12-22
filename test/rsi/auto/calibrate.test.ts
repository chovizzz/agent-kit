/**
 * V1.5 块 h:命令面 `rsi calibrate [--write]` 与 `rsi report --calibration`(docs/contracts.md R21-25.5、R21-12.1)。
 * 零写入用逐字节目录快照核对(假 HOME + 真实生产装配)。变异锚点:`report_cmd_writes_state`、`calibrate_dry_run_writes`、
 * `calib_read_skips_cross_check`。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RSI_CALIB_REPORT_FILE, phaseIndex } from '../../../src/contracts/rsi.js';
import { canonicalJson, canonicalJsonLine } from '../../../src/io/canonical-json.js';
import { readText } from '../../../src/io/read-fs.js';
import { mkdirp, remove, writeFile } from '../../../src/io/safe-fs.js';
import { productionCalibrateDeps } from '../../../src/rsi/auto/calibrate-source.js';
import { runAutoFamily } from '../../../src/rsi/auto/entry.js';
import { routeAuto } from '../../../src/rsi/auto/route.js';
import { makeCalibrateHandler } from '../../../src/rsi/auto/write/calibrate.js';
import type { RsiEarlyContext } from '../../../src/rsi/types.js';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { closureOf } from '../closure-util.js';
import { forgedOpen, passingDetails, reportOf } from '../calib/h-fixture.js';
import { makeRoFx, runMain, seed, type RoFx } from '../ro-fixture.js';
import { treeOf } from '../rsi-fixture.js';
import { makeSink } from './auto-fixture.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS });

const V15 = phaseIndex('V1.5');
const scale = { reps: 2, permutations: 39, lookEvery: 1000, shard: 1 };

function ctxOf(f: RoFx, argv: string[], sink = makeSink()): RsiEarlyContext {
  return {
    argv,
    overlayPath: undefined,
    explicitRoot: undefined,
    env: f.env,
    cwd: f.dir,
    stdout: sink.stdout,
    stderr: sink.stderr,
    isTty: false,
  } as RsiEarlyContext;
}

async function call(
  f: RoFx,
  family: 'calibrate' | 'report',
  argv: string[],
  phase: number = V15,
): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const ctx = ctxOf(f, argv, {
    ...makeSink(),
    stdout: (t: string) => void (out += t),
    stderr: (t: string) => void (err += t),
  });
  const code = await runAutoFamily(family, ctx, {
    phase,
    write: {
      calibrate: makeCalibrateHandler((c) => productionCalibrateDeps(c), {
        full: scale,
        preview: scale,
      }),
    },
  });
  return { code, out, err };
}

const reportFile = (f: RoFx): string =>
  path.join(f.io.stateDir, 'rsi', ...RSI_CALIB_REPORT_FILE.split('/'));

async function plant(f: RoFx, text: string): Promise<void> {
  await mkdirp(f.io, path.dirname(reportFile(f)), 0o700);
  await writeFile(f.io, reportFile(f), text, { mode: 0o600 });
}

describe('路由与相位闸', () => {
  it('calibrate 恒登记为写类', () => {
    for (const argv of [[], ['--write']])
      expect(routeAuto('calibrate', argv)).toMatchObject({ canonical: 'calibrate', write: true });
  });

  it('相位 < V1.5:两个入口都是桩(64),零写入', async () => {
    const f = await makeRoFx('calib-stub-');
    const before = await treeOf(f.dir);
    for (const phase of [0, V15 - 1]) {
      const c = await call(f, 'calibrate', ['--write'], phase);
      expect([c.code, c.err]).toEqual([64, 'RSI_NOT_IMPLEMENTED subcommand=calibrate\n']);
      const r = await call(f, 'report', ['--calibration'], phase);
      expect([r.code, r.err]).toEqual([64, 'RSI_NOT_IMPLEMENTED subcommand=report\n']);
    }
    expect(await treeOf(f.dir)).toEqual(before);
  });

  it('经 main():当前构建相位下 `rsi calibrate` 是桩、零写审计', async () => {
    const f = await makeRoFx('calib-main-');
    const r = await runMain(f, ['rsi', 'calibrate', '--write']);
    expect([r.code, r.err, r.out]).toEqual([64, 'RSI_NOT_IMPLEMENTED subcommand=calibrate\n', '']);
    expect(r.audit).toEqual([]);
  });

  it('坏参数 → 2 unknown_arg', async () => {
    const f = await makeRoFx('calib-usage-');
    for (const argv of [['--json'], ['--write', '--write'], ['--write=1']])
      expect((await call(f, 'calibrate', argv)).err).toBe('RSI_USAGE reason=unknown_arg\n');
    for (const argv of [
      ['--calibration', '--week'],
      ['--calibration', '--since', '2026-01-01'],
    ])
      expect((await call(f, 'report', argv)).err).toBe('RSI_USAGE reason=unknown_arg\n');
  });
});

describe('零写入与写入', () => {
  it('干跑与 report --calibration 逐字节零写入;--write 只多出报告文件;之后读取仍零写入', async () => {
    const f = await makeRoFx('calib-zero-');
    await seed(f, { side: { 'canary-ledger.jsonl': '' } });
    const before = await treeOf(f.dir);

    const dry = await call(f, 'calibrate', []);
    expect(dry.code, dry.err).toBe(0);
    expect(dry.out).toContain('dry_run=true');
    expect(dry.out).toContain('verdict=decide_stays_closed');
    expect(dry.out).toContain('status=incomplete');
    expect(await treeOf(f.dir)).toEqual(before);

    const none = await call(f, 'report', ['--calibration']);
    expect(none.code, none.err).toBe(0);
    expect(none.out).toContain('rsi calibrate');
    expect(await treeOf(f.dir)).toEqual(before);

    const wrote = await call(f, 'calibrate', ['--write']);
    expect(wrote.code, wrote.err).toBe(0);
    const after = await treeOf(f.dir);
    const added = after.filter((l) => !before.includes(l));
    expect(before.filter((l) => !after.includes(l))).toEqual([]);
    expect(added.map((l) => l.split(' ')[0])).toEqual([
      'repo/.state/rsi/calibration/',
      'repo/.state/rsi/calibration/report.json',
    ]);
    expect(await readText(reportFile(f))).toMatch(/"verdict":"decide_stays_closed"/);

    const shown = await call(f, 'report', ['--calibration', '--json']);
    expect(shown.code, shown.err).toBe(0);
    // 落盘是单行 canonical JSON,`--json` 输出与其它读命令同为缩进形:逐字节 = 同一份内容的缩进序列化
    expect(shown.out).toBe(canonicalJson(JSON.parse(await readText(reportFile(f)))));
    for (const text of [dry.out, wrote.out, shown.out]) {
      expect(text).not.toContain(f.dir);
    }
    expect(await treeOf(f.dir)).toEqual(after);
  });

  it('--write 中断后重跑从头算、不留半文件(计算中途中断;落盘时 rename 失败)', async () => {
    const f = await makeRoFx('calib-interrupt-');
    await seed(f, { side: { 'canary-ledger.jsonl': '' } });
    const handler = makeCalibrateHandler((c) => productionCalibrateDeps(c), {
      full: scale,
      preview: scale,
    });
    const attempt = async (breakAt?: string): Promise<{ code: number; progress: string[] }> => {
      const progress: string[] = [];
      let broken = false;
      const ctx = ctxOf(f, ['--write'], {
        ...makeSink(),
        stderr: (t: string) => {
          if (!t.startsWith('calibrate: ')) return;
          progress.push(t);
          if (!broken && t === breakAt) {
            broken = true;
            throw new Error('interrupted');
          }
        },
      });
      const code = await runAutoFamily('calibrate', ctx, {
        phase: V15,
        write: { calibrate: handler },
      });
      return { code, progress };
    };

    const before = await treeOf(f.dir);
    const cut = await attempt('calibrate: missingness\n');
    expect([cut.code, cut.progress.at(-1)]).toEqual([3, 'calibrate: missingness\n']);
    expect(await treeOf(f.dir)).toEqual(before);

    const again = await attempt();
    expect(again.code).toBe(0);
    expect(again.progress.slice(0, cut.progress.length)).toEqual(cut.progress);
    expect(again.progress.length).toBeGreaterThan(cut.progress.length);
    expect(await readText(reportFile(f))).toMatch(/"verdict":"decide_stays_closed"/);

    // 落盘阶段失败(目标位置是非空目录,rename 不成):临时文件被删掉
    await remove(f.io, reportFile(f));
    await mkdirp(f.io, reportFile(f), 0o700);
    await writeFile(f.io, path.join(reportFile(f), 'keep'), 'x', { mode: 0o600 });
    const planted = await treeOf(f.dir);
    expect((await attempt()).code).toBe(3);
    expect(await treeOf(f.dir)).toEqual(planted);
  });

  it('读取侧:硬写的「可考虑开启」、坏 JSON、多键 → 3 state_invalid,stdout 空,零写入', async () => {
    const f = await makeRoFx('calib-bad-');
    await seed(f, {});
    const unclean = passingDetails();
    unclean.record_period.breaker_clean = false;
    for (const text of [
      canonicalJsonLine(forgedOpen(unclean)),
      '{',
      canonicalJsonLine({ ...reportOf(passingDetails()), extra: 1 }),
    ]) {
      await plant(f, text);
      const before = await treeOf(f.dir);
      const r = await call(f, 'report', ['--calibration']);
      expect([r.code, r.out, r.err]).toEqual([3, '', 'RSI_FAIL_CLOSED reason=state_invalid\n']);
      expect(await treeOf(f.dir)).toEqual(before);
    }
  });

  it('读侧闭包不含写出口', () => {
    const c = closureOf(['src/rsi/auto/read/calibration.ts'], { includeTypes: true });
    for (const bad of ['src/io/safe-fs.ts', 'src/rsi/lock.ts', 'src/rsi/auto/calibrate-source.ts'])
      expect(c.files.has(bad)).toBe(false);
  });
});
