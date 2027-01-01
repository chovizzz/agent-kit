/**
 * W10b M4b:`rsi auto resume` 对 `gate_internal` 的重查与闸用同一份常驻占用读口。真 worker 先授予一条(= 有已部署记录),
 * 再用坏 lint 造出熔断并修好它;之后走真写侧装配 + 真命令。两次 resume 之间只差「私有仓库 HEAD 读不读得出」。
 */
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { mkdirp, remove, writeFile } from '../../../src/io/safe-fs.js';
import { assembleWriteAdapters } from '../../../src/rsi/assemble-write.js';
import { productionGitSpawn } from '../../../src/rsi/auto/deps.js';
import { runAutoFamily } from '../../../src/rsi/auto/entry.js';
import { resolveWiredGitPath } from '../../../src/rsi/auto/git-path.js';
import { makeWriteHandlers } from '../../../src/rsi/auto/write/index.js';
import type { WritePorts } from '../../../src/rsi/auto/write/ports.js';
import { makeUserMarkerPort } from '../../../src/rsi/canary/pause-marker.js';
import { loadRsiConfig } from '../../../src/rsi/config.js';
import { rsiDir } from '../../../src/rsi/rsi-dir.js';
import { ctxOf } from '../a4-fixture.js';
import { withRealHome, type Ed1World } from '../d3d/ed1-fixture.js';
import { PI_VERSION } from '../w10b-m3/fixture.js';
import { round } from '../w10b-m3/world.js';
import {
  T3,
  T4,
  breakerReason,
  collectShadow,
  shadowWorld,
  stageSecond,
  theRecord,
} from './world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });
const version = vi.hoisted(() => ({ text: '' }));
vi.mock('../../../src/io/agent-probe.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  runAgentVersionCommand: () => ({
    status: 0,
    signal: null,
    stdout: version.text,
    stderr: '',
    timedOut: false,
  }),
}));
afterEach(() => vi.unstubAllEnvs());

async function resume(e: Ed1World, nowMs: number, headReadable: boolean) {
  const { io } = e.w.s;
  const now = (): Date => new Date(nowMs);
  const cfg = await loadRsiConfig({ home: e.home });
  if (cfg.status !== 'on') throw new Error(`rsi config off (${cfg.reason})`);
  const a = await assembleWriteAdapters({
    io,
    home: e.home,
    repoPath: cfg.repo,
    cfg,
    env: e.w.env,
    now,
    phase: 2,
    gitSpawn: productionGitSpawn,
    ...(headReadable ? { gitPath: () => resolveWiredGitPath() } : {}),
  });
  const ports: WritePorts = {
    ...a.ports,
    config: async () => ({ rsiOn: true }),
    userMarker: async () => makeUserMarkerPort(io, await rsiDir(io), now),
    outputForbidden: [],
  };
  const out = { o: '', e: '' };
  const ctx = { ...ctxOf(e.w, ['resume'], out), isTty: true };
  const code = await withRealHome(e.home, () =>
    runAutoFamily('auto', ctx, { phase: 2, write: makeWriteHandlers(async () => ports) }),
  );
  return { code, out: out.o, err: out.e };
}

describe('已有已部署记录时解除 gate_internal', () => {
  it('resume_resident:HEAD 读不出 → 保持锁存,probe=records_unreadable;读得出 → 放行', async () => {
    version.text = `${PI_VERSION}\n`;
    const e = await shadowWorld('m4b-resume-');
    await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } });
    await round(e.w, T3);
    expect(theRecord(e)).toMatchObject({ lifecycle: 'canary', deploy: { pi: 'injected' } });

    // 熔断的致因是坏 lint,与已部署记录无关;随后修好它
    await stageSecond(e);
    const stray = path.join(e.w.s.f.repo, 'rules', 'stray.md');
    await mkdirp(e.w.s.f.fx, path.dirname(stray), 0o755);
    await writeFile(e.w.s.f.fx, stray, 'x\n', { mode: 0o644 });
    await round(e.w, T4);
    expect(await breakerReason(e), '前提:已熔断').toBe('gate_internal');
    await remove(e.w.s.f.fx, stray);

    const blind = await resume(e, T4 + 60_000, false);
    expect(blind).toMatchObject({
      code: 1,
      err: 'RSI_AUTO_RESUME_BLOCKED reason=gate_internal probe=records_unreadable\n',
    });
    const ok = await resume(e, T4 + 120_000, true);
    expect(ok, `${ok.err}${ok.out}`).toMatchObject({ code: 0 });
    expect(ok.out).toContain('cleared=gate_internal');
  });
});
