/**
 * ED1 lint 熔断的**人工出口**(D3f / W0-41):lint error → gate_internal 熔断(B 标记 + state 码)→ `rsi auto resume`:
 * lint 仍坏 → 退 1 `reason=gate_internal probe=kit_rows`,state / B 不动(保持锁存);修好 lint → 清码,B 留给 worker 删;下一轮候选过闸进 shadow。
 * 真 worker(同 ed1-fixture)+ 真写侧装配(`assembleWriteAdapters` 带 `[rsi]` 配置 = 探针接线)+ 真命令(`runAutoFamily`)。
 * 只改 lint 一个变量:对照世界 = 同一夹具、同样轮次,唯一差别是 stray 文件的有无。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import { mkdirp, remove, writeFile } from '../../../src/io/safe-fs.js';
import { assembleWriteAdapters } from '../../../src/rsi/assemble-write.js';
import { runAutoFamily } from '../../../src/rsi/auto/entry.js';
import { makeWriteHandlers } from '../../../src/rsi/auto/write/index.js';
import type { WritePorts } from '../../../src/rsi/auto/write/ports.js';
import { CANARY_FILES } from '../../../src/rsi/canary/files.js';
import { makeUserMarkerPort } from '../../../src/rsi/canary/pause-marker.js';
import { loadRsiConfig } from '../../../src/rsi/config.js';
import { rsiDir } from '../../../src/rsi/rsi-dir.js';
import type { RsiEarlyContext } from '../../../src/rsi/types.js';
import {
  T1,
  T2,
  lifecycleFiles,
  makeEd1World,
  recordOf,
  runRound,
  withRealHome,
  type Ed1World,
} from './ed1-fixture.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const lifeOf = (e: Ed1World): string[] =>
  (lifecycleFiles(e) ?? []).map((f) => (recordOf(e, f) as { lifecycle: string }).lifecycle);

/** 真写侧装配 + 真 `rsi auto resume`(TTY);`withCfg=false` = 不给 `[rsi]` 配置(探针未接线) */
async function resume(e: Ed1World, nowMs: number, withCfg = true) {
  const s = e.w.s;
  const now = (): Date => new Date(nowMs);
  // 与生产同口径:命令入口重新读 `[rsi]` 配置(夹具的 `s.cfg` 取自写入 `[rsi.auto]` 之前)
  const cfg = await loadRsiConfig({ home: e.home });
  if (cfg.status !== 'on') throw new Error(`rsi config off (${cfg.reason})`);
  const a = await assembleWriteAdapters({
    io: s.io,
    home: e.home,
    repoPath: cfg.repo,
    ...(withCfg ? { cfg } : {}),
    env: e.w.env,
    now,
    phase: 2,
  });
  const ports: WritePorts = {
    ...a.ports,
    config: async () => ({ rsiOn: true }),
    userMarker: async () => makeUserMarkerPort(s.io, await rsiDir(s.io), now),
    outputForbidden: [],
  };
  let out = '';
  let err = '';
  const ctx = {
    argv: ['resume'],
    overlayPath: undefined,
    explicitRoot: undefined,
    env: e.w.env,
    cwd: '/',
    stdout: (t: string) => void (out += t),
    stderr: (t: string) => void (err += t),
    isTty: true,
    readLine: async () => undefined,
  } as RsiEarlyContext;
  // 个人锁的 HOME 写闸读 `KIT_REAL_HOME_OVERRIDE`(与 worker 同样要在假 HOME 下跑)
  const code = await withRealHome(e.home, () =>
    runAutoFamily('auto', ctx, {
      phase: 2,
      write: makeWriteHandlers(async () => ports),
    }),
  );
  return { code, out, err };
}

const stateOf = async (e: Ed1World): Promise<string> =>
  readText(path.join(e.w.s.rsi, 'state.json'));

const reasonsOf = async (e: Ed1World): Promise<string[]> =>
  (JSON.parse(await stateOf(e)) as { auto_pause: { reasons: string[] } }).auto_pause.reasons;

describe('ED1 lint × rsi auto resume(真 git + 真装配)', () => {
  it('lint 仍坏 → resume 退 1 且 probe=kit_rows(锁存不变);修好 lint → resume 放行(清 gate_internal,B 留给 worker);下一轮 worker 删 B、候选进 shadow', async () => {
    const e = await makeEd1World('ed1-lint-resume-');
    await runRound(e, T1);
    const stray = path.join(e.w.s.f.repo, 'rules', 'stray.md');
    await mkdirp(e.w.s.f.fx, path.dirname(stray), 0o755);
    await writeFile(e.w.s.f.fx, stray, 'x\n', { mode: 0o644 });
    await runRound(e, T2);
    const breaker = path.join(e.w.s.rsi, CANARY_FILES.pauseBreaker);
    expect(await exists(breaker), '前提:熔断已锁存(B 标记在)').toBe(true);
    const locked = await stateOf(e);
    expect(await reasonsOf(e), '前提:state 里有 gate_internal').toContain('gate_internal');

    // 负向:lint 仍坏 → 保持锁存,输出 probe 码(kit_rows),state 字节不变、B 不动
    const bad = await resume(e, T2 + 60_000);
    expect(bad.code, `${bad.err}${bad.out}`).toBe(1);
    expect(bad.err).toContain('RSI_AUTO_RESUME_BLOCKED reason=gate_internal probe=kit_rows');
    expect(await stateOf(e), 'lint 仍坏:state 字节不变(锁存)').toBe(locked);
    expect(await exists(breaker), 'lint 仍坏:B 不动').toBe(true);

    // 对照:只修 lint 一个变量 → 放行
    await remove(e.w.s.f.fx, stray);
    const ok = await resume(e, T2 + 120_000);
    expect(ok.code, `${ok.err}${ok.out}`).toBe(0);
    expect(ok.out).toContain('cleared=gate_internal');
    expect(await reasonsOf(e)).not.toContain('gate_internal');
    expect(await exists(breaker), 'B 由 worker 下一轮删,resume 不碰').toBe(true);

    // 下一轮:worker 解除静音(删 B),停在 proposed 的候选过闸进入 shadow
    await runRound(e, T2 + 7 * 60 * 60 * 1000);
    expect(await exists(breaker), 'worker 已删 B').toBe(false);
    expect(lifeOf(e)).toEqual(['shadow']);
  });

  it('对照:装配不给 [rsi] 配置(探针未接线)→ 即使 lint 已修好,resume 仍 fail-closed(probe=unwired,不放行)', async () => {
    const e = await makeEd1World('ed1-lint-resume-unwired-');
    await runRound(e, T1);
    const stray = path.join(e.w.s.f.repo, 'rules', 'stray.md');
    await mkdirp(e.w.s.f.fx, path.dirname(stray), 0o755);
    await writeFile(e.w.s.f.fx, stray, 'x\n', { mode: 0o644 });
    await runRound(e, T2);
    await remove(e.w.s.f.fx, stray);
    const locked = await stateOf(e);
    const r = await resume(e, T2 + 60_000, false);
    expect(r.code, `${r.err}${r.out}`).toBe(1);
    expect(r.err).toContain('probe=unwired');
    expect(await stateOf(e)).toBe(locked);
  });
});
