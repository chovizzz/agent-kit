/**
 * W10b M3 端到端(W0-53 第 4 条末):从生产装配入口 `assembleWorkerStage` + 真 `runWorker` 跑到 `canary-admission.json`。
 * 世界:假 HOME、没有私有仓库、没有暂存提案;agent 版本来自替身的版本命令出口(不起任何子进程)。
 * 会话文件里放的是真 hint 的输出;标记由同一轮的真 L0 识别并写进计数库,判定读的就是这份计数库与游标。
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PRODUCTION_WIRED_CAPS,
  RSI_V1B_CAPS,
} from '../../../src/contracts/rsi-phase-caps.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { exists } from '../../../src/io/read-fs.js';
import { PERSONAL_REPO_REL } from '../../../src/rsi/personal/home-state.js';
import { rawUtimes } from '../../helpers/raw-links.js';
import type { A4World } from '../a4-fixture.js';
import { adm } from '../canary/w5-fixture.js';
import { put } from '../services-fixture.js';
import { PI, PI_VERSION, piProbing } from './fixture.js';
import {
  HOUR,
  admissionText,
  hintText,
  hooksCmd,
  makeAutoWorld,
  markerIn,
  piSession,
  piSource,
  piState,
  putAdmission,
  putPi,
  retrievedMarkers,
  round,
} from './world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const exit = vi.hoisted(() => ({ calls: [] as string[], stdout: '1.5.0\n' }));
vi.mock('../../../src/io/agent-probe.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  runAgentVersionCommand: (agent: string) => {
    exit.calls.push(agent);
    return { status: 0, signal: null, stdout: exit.stdout, stderr: '', timedOut: false };
  },
}));
/** 增长步报告在 `personal-stage.ts` 里只有 `halted` 被用到,`denied` 没有别的出口:包一层生产工厂把它记下来,行为不变 */
const growth = vi.hoisted(() => ({ denied: [] as { op: string; code: string }[][] }));
vi.mock('../../../src/rsi/assemble-growth.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/assemble-growth.js')>();
  const makeGrowthStep: typeof real.makeGrowthStep = (d) => {
    const step = real.makeGrowthStep(d);
    return async (input) => {
      const rep = await step(input);
      growth.denied.push([...rep.denied]);
      return rep;
    };
  };
  return { ...real, makeGrowthStep };
});
beforeEach(() => {
  growth.denied.length = 0;
  exit.calls.length = 0;
  exit.stdout = `${PI_VERSION}\n`;
});
afterEach(() => vi.unstubAllEnvs());

const T = Date.parse('2026-11-10T12:00:00.000Z');
const INSTALL = ['--install', '--agent', 'pi', '--write'];
const UNINSTALL = ['--uninstall', '--agent', 'pi', '--write'];

const noRepo = async (w: A4World): Promise<boolean> =>
  !(await exists(`${w.s.f.home}/${PERSONAL_REPO_REL}`));

/**
 * 装好 canary 变体 → 一轮 worker 置 probing → 3 次真 hint 各消费一张票 → 3 个会话(前 `injected` 个带着 hint 的输出)
 * → 第二轮:判定仍是 probing,随后同一轮的真 L0 把会话扫进游标,并把取回的标记写进计数库。
 */
async function probed(prefix: string, injected: number) {
  const w = await makeAutoWorld(prefix);
  const inst = await hooksCmd(w, INSTALL, { nowMs: T - HOUR });
  expect(inst.code, inst.err).toBe(0);
  expect(inst.out).toContain('variant=canary');
  const r1 = await round(w, T);
  expect(r1.rounds).toHaveLength(1);
  expect(await piState(w)).toMatchObject({
    state: 'probing',
    generation: 1,
    shape_version: PI.shape_version,
    agent_version: PI_VERSION,
  });
  expect(exit.calls).toEqual(['pi']);
  const want: Record<string, string[]> = {};
  for (const n of [1, 2, 3]) {
    const text = await hintText(w, T + n * 600_000, n);
    const m = markerIn(text);
    expect(m, `第 ${n} 次 hint 应给出标记`).not.toBeNull();
    const s = await piSession(w, n, T + 40 * 60_000, n <= injected ? text : null);
    want[s] = n <= injected ? [m as string] : [];
  }
  expect(markerIn(await hintText(w, T + 2_400_000, 4)), '票已用完').toBeNull();
  await round(w, T + 7 * HOUR);
  expect(await piState(w)).toMatchObject({ state: 'probing', generation: 1 });
  expect(await retrievedMarkers(w), '真 L0 写进计数库的标记').toEqual(want);
  return w;
}

describe('探针准入:无仓库、无提案的世界里推进', () => {
  it('e2e_probe_advances_without_repo_or_proposals → admitted:3 个会话各取回一个标记且已静止', async () => {
    const w = await probed('m3-e2e-adm-', 3);
    const at = T + 14 * HOUR;
    await round(w, at);
    expect(await piState(w)).toMatchObject({
      state: 'admitted',
      generation: 1,
      reason: null,
      decided_at: new Date(at).toISOString(),
    });
    expect(await noRepo(w)).toBe(true);
    // claude 没有可证明的安装,从不 arm
    expect(JSON.parse((await admissionText(w)) ?? '{}')).not.toHaveProperty('agents.claude');
  });

  it('e2e_session_written_after_scan:扫描之后其中一个会话又被写过 → 本轮不 admitted,重新扫描并静止之后才 admitted', async () => {
    const w = await probed('m3-e2e-live-', 3);
    const at = T + 14 * HOUR;
    await rawUtimes(path.join(w.s.f.home, '.pi/agent/sessions/--proj--/s2.jsonl'), new Date(at));
    await round(w, at);
    expect(await piState(w)).toMatchObject({ state: 'probing' });
    await round(w, at + 7 * HOUR);
    expect(await piState(w)).toMatchObject({ state: 'admitted' });
  });

  it('e2e_insufficient_then_reinstall:只有 2 个会话取回 → 48 小时后 failed;卸载再安装 → probing 且 generation + 1;同一次安装只触发一次', async () => {
    const w = await probed('m3-e2e-fail-', 2);
    await round(w, T + 14 * HOUR);
    expect(await piState(w), '等待期内既不 admitted 也不 failed').toMatchObject({
      state: 'probing',
    });
    const failedAt = T + 49 * HOUR;
    await round(w, failedAt);
    expect(await piState(w)).toMatchObject({
      state: 'failed',
      generation: 1,
      reason: 'marker_not_retrieved',
    });

    // 已装且内容相同的再次安装 = unchanged,不产生事务,不触发
    const same = await hooksCmd(w, INSTALL, { nowMs: failedAt + HOUR });
    expect(same.code, same.err).toBe(0);
    expect(same.out).toContain('unchanged');
    await round(w, failedAt + 7 * HOUR);
    expect(await piState(w)).toMatchObject({ state: 'failed', generation: 1 });

    for (const [argv, h] of [
      [UNINSTALL, 8],
      [INSTALL, 9],
    ] as const) {
      const r = await hooksCmd(w, argv, { nowMs: failedAt + h * HOUR });
      expect(r.code, r.err).toBe(0);
    }
    const rearmedAt = failedAt + 14 * HOUR;
    await round(w, rearmedAt);
    expect(await piState(w)).toMatchObject({ state: 'probing', generation: 2, decided_at: null });

    // 新一代的票没有会话取回 → 再次 failed;决定时间晚于那次安装,不再重开
    expect(markerIn(await hintText(w, rearmedAt + HOUR, 9))).not.toBeNull();
    await round(w, rearmedAt + 50 * HOUR);
    expect(await piState(w)).toMatchObject({ state: 'failed', generation: 2 });
    await round(w, rearmedAt + 57 * HOUR);
    expect(await piState(w)).toMatchObject({ state: 'failed', generation: 2 });
  });
});

describe('生产装配里的拒绝', () => {
  const ready = async (prefix: string): Promise<A4World> => {
    const w = await makeAutoWorld(prefix);
    await putPi(w, piSource('canary'));
    return w;
  };

  it('e2e_phase1_zero_subprocess:相位 1 且全能力 → 零子进程、不建准入文件,报告恰多一条 admission / phase;对照相位 2 会取版本并 arm', async () => {
    const w = await ready('m3-e2e-p1-');
    const r = await round(w, T, { phase: 1 });
    expect(r.rounds).toHaveLength(1);
    expect(exit.calls).toEqual([]);
    expect(await admissionText(w)).toBeNull();
    expect(growth.denied).toEqual([[{ op: 'admission', code: 'phase' }]]);
    await round(w, T + 7 * HOUR);
    expect(exit.calls).toEqual(['pi']);
    expect(growth.denied[1]).toEqual([]);
    expect(await piState(w)).toMatchObject({ state: 'probing' });
  });

  it('e2e_v1b_cap_stripped:V1b 能力缺一项 → 个人步不运行,准入文件逐字节不变', async () => {
    const w = await ready('m3-e2e-cap-');
    const before = canonicalJson(adm(piProbing(), 'pi'));
    await putAdmission(w, before);
    for (const [i, k] of RSI_V1B_CAPS.entries()) {
      const wired = new Set<string>(RSI_ASSEMBLY_CAPS);
      wired.delete(k);
      const r = await round(w, T + i * 7 * HOUR, { wired });
      expect(r.rounds, k).toEqual([]);
      expect(await admissionText(w), k).toBe(before);
    }
    expect(exit.calls).toEqual([]);
    // 正向对照:同一世界能力齐全时个人步会运行,也会改这个文件(探针窗口已过)
    const full = await round(w, T + 8 * 24 * HOUR);
    expect(full.rounds).toHaveLength(1);
    expect(await piState(w)).toMatchObject({ state: 'failed', reason: 'probe_expired' });
  });

  it('e2e_production_set_reaches_admission:生产能力集合只补上尚未置真的五项 → 相位 2 下真的写出准入文件;只用生产集合 → 仍不运行', async () => {
    const w = await ready('m3-e2e-prod-');
    const closed = await round(w, T, { wired: RSI_PRODUCTION_WIRED_CAPS });
    expect(closed.rounds).toEqual([]);
    expect(await admissionText(w)).toBeNull();
    const wired = new Set<string>([
      ...RSI_PRODUCTION_WIRED_CAPS,
      'agent_version_source',
      'pi_canary_variant',
      'canary_grant_durable',
      'shadow_counts_source',
      'deployed_residents',
    ]);
    await round(w, T + 7 * HOUR, { wired });
    expect(await piState(w)).toMatchObject({ state: 'probing', generation: 1 });
  });

  it('e2e_paused:暂停标记在场 → 不 arm', async () => {
    const w = await ready('m3-e2e-pause-');
    const mark = `${w.s.rsi}/AUTO_PAUSE`;
    await put(w.s, mark, '', 0o600);
    await round(w, T);
    expect(await admissionText(w)).toBeNull();
  });

  it('e2e_version_unknown_or_plain:版本命令输出不可解析 / 装的是 plain 变体 → 不 arm', async () => {
    const w = await ready('m3-e2e-ver-');
    exit.stdout = 'pi version 1.5.0 (build)\n';
    await round(w, T);
    expect(exit.calls).toEqual(['pi']);
    expect(await admissionText(w)).toBeNull();
    exit.stdout = `${PI_VERSION}\n`;
    await putPi(w, piSource('plain'));
    await round(w, T + 7 * HOUR);
    expect(exit.calls, '没装 canary 变体就不取版本').toEqual(['pi']);
    expect(await admissionText(w)).toBeNull();
  });
});
