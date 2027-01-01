/**
 * W0-53 第 4.3 条:`makeAdmissionReadPorts` 的生产只读来源(真文件系统、假 HOME;版本命令出口是替身,不起子进程)。
 * 收集器对读失败的处理在 `admission-inputs.test.ts`;这里只证明每个来源把「读失败」如实报出来,而不是换成默认值。
 */
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RsiConfigOn } from '../../../src/rsi/config.js';
import { mkdirp, symlink, writeFile } from '../../../src/io/safe-fs.js';
import {
  makeAdmissionReadPorts,
  maxUsedGenerationIn,
  type AdmissionSourceDeps,
} from '../../../src/rsi/assemble-admission.js';
import { HOOKS_STATE_REL } from '../../../src/contracts/rsi-hooks.js';
import { sessionRefFor } from '../../../src/signals/ids.js';
import type { A4World } from '../a4-fixture.js';
import { SALT, put, rm } from '../services-fixture.js';
import { PI_VERSION, caught, cursorOf, hookTxn, hooksLedger, live } from './fixture.js';
import { PI_TARGET, hooksCmd, makeAutoWorld, piSession, piSource, putPi } from './world.js';

const exit = vi.hoisted(() => ({ calls: [] as { agent: string; pathEnv: string }[] }));
vi.mock('../../../src/io/agent-probe.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  runAgentVersionCommand: (agent: string, o: { pathEnv: string }) => {
    exit.calls.push({ agent, pathEnv: o.pathEnv });
    return { status: 0, signal: null, stdout: '1.5.0\n', stderr: '', timedOut: false };
  },
}));
beforeEach(() => void (exit.calls.length = 0));

const NOW = Date.parse('2026-11-10T12:00:00Z');
const lock = { assertHeld: async () => undefined };
function portsFor(w: A4World, over: Partial<AdmissionSourceDeps> = {}) {
  return makeAdmissionReadPorts({
    phase: 2,
    io: w.s.io,
    cfg: w.s.cfg as RsiConfigOn,
    home: w.s.f.home,
    rsiDir: w.s.rsi,
    locks: { rsi: lock, personal: lock },
    now: () => new Date(NOW),
    piDirSet: false,
    confirmed: async () => true,
    paused: async () => false,
    stats: async () => [],
    ...over,
  });
}

describe('maxUsedGeneration', () => {
  it('source_max_used_generation:目录不存在 = 0;取文件名里的最大代数,忽略别的名字', async () => {
    const w = await makeAutoWorld('m3-src-gen-');
    expect(await maxUsedGenerationIn(w.s.rsi, 'pi')).toBe(0);
    const dir = path.join(w.s.rsi, 'canary-probe', 'pi');
    await mkdirp(w.s.f.fx, path.join(w.s.rsi, 'canary-probe'), 0o700);
    expect(await maxUsedGenerationIn(w.s.rsi, 'pi')).toBe(0);
    for (const n of ['2-1.used', '11-3.used', '9-2.used', '99-1.tmp', 'x.used']) {
      await put(w.s, path.join(dir, n), '', 0o600);
    }
    expect(await maxUsedGenerationIn(w.s.rsi, 'pi')).toBe(11);
    expect(await maxUsedGenerationIn(w.s.rsi, 'claude')).toBe(0);
  });

  it('source_max_used_generation_unreadable:目录是符号链接 / 普通文件 → 抛错,不当作 0', async () => {
    const w = await makeAutoWorld('m3-src-genbad-');
    const root = path.join(w.s.rsi, 'canary-probe');
    await put(w.s, path.join(root, 'pi'), 'not a dir', 0o600);
    expect(await caught(maxUsedGenerationIn(w.s.rsi, 'pi'))).toBeInstanceOf(Error);
    const real = path.join(w.s.rsi, 'elsewhere');
    await put(w.s, path.join(real, '7-1.used'), '', 0o600);
    await symlink(w.s.f.fx, real, path.join(root, 'claude'));
    expect(await caught(maxUsedGenerationIn(w.s.rsi, 'claude'))).toBeInstanceOf(Error);
    const w2 = await makeAutoWorld('m3-src-genroot-');
    await put(w2.s, path.join(w2.s.rsi, 'canary-probe'), 'x', 0o600);
    expect(await caught(maxUsedGenerationIn(w2.s.rsi, 'pi'))).toBeInstanceOf(Error);
  });
});

describe('canaryInstalled 与版本', () => {
  it('source_installed_by_bytes_not_ledger:账本登记了 canary 安装但目标已是 plain / 不存在 → 假', async () => {
    const w = await makeAutoWorld('m3-src-inst-');
    const r = await hooksCmd(w, ['--install', '--agent', 'pi', '--write'], { nowMs: NOW });
    expect(r.code, r.err).toBe(0);
    const p = portsFor(w);
    expect(await p.canaryInstalled('pi')).toBe(true);
    expect((await p.hooksLedger())?.applied_txns).toHaveLength(1);
    await putPi(w, piSource('plain'));
    expect(await p.canaryInstalled('pi')).toBe(false);
    await rm(w.s, path.join(w.s.f.home, PI_TARGET));
    expect(await p.canaryInstalled('pi')).toBe(false);
    expect((await p.hooksLedger())?.applied_txns).toHaveLength(1);
  });

  it('目录被环境变量改走 → pi 恒假,也不取版本;claude 恒假', async () => {
    const w = await makeAutoWorld('m3-src-dir-');
    await putPi(w, piSource('canary'));
    const p = portsFor(w, { piDirSet: true });
    expect(await p.canaryInstalled('pi')).toBe(false);
    expect(await p.agentVersions(true).current('pi')).toBeNull();
    await put(w.s, path.join(w.s.f.home, '.claude', 'settings.json'), '{}', 0o600);
    expect(await portsFor(w).canaryInstalled('claude')).toBe(false);
    expect(exit.calls).toEqual([]);
  });

  it('active 为假不起子进程;为真且装了 canary → 用 worker 自己的 PATH 取一次', async () => {
    const w = await makeAutoWorld('m3-src-ver-');
    await putPi(w, piSource('canary'));
    const p = portsFor(w);
    expect(await p.agentVersions(false).current('pi')).toBeNull();
    expect(exit.calls).toEqual([]);
    const v = p.agentVersions(true);
    expect([await v.current('pi'), await v.current('pi')]).toEqual([PI_VERSION, PI_VERSION]);
    expect(exit.calls).toEqual([{ agent: 'pi', pathEnv: '/usr/bin:/bin' }]);
  });
});

describe('账本、游标、会话枚举', () => {
  it('hooksLedger:不存在 / 不合规 → null;坏 JSON → 抛错', async () => {
    const w = await makeAutoWorld('m3-src-led-');
    const p = portsFor(w);
    expect(await p.hooksLedger()).toBeNull();
    const f = path.join(w.s.f.home, HOOKS_STATE_REL, 'ledger.json');
    await put(w.s, f, JSON.stringify(hooksLedger(hookTxn(1))), 0o600);
    expect((await p.hooksLedger())?.applied_txns).toHaveLength(1);
    await put(w.s, f, JSON.stringify({ ...hooksLedger(), extra: 1 }), 0o600);
    expect(await p.hooksLedger()).toBeNull();
    await put(w.s, f, '{', 0o600);
    expect(await caught(p.hooksLedger())).toBeInstanceOf(Error);
  });

  it('cursor:不存在 = absent;不合 schema = unreadable;坏 JSON → 抛错', async () => {
    const w = await makeAutoWorld('m3-src-cur-');
    const p = portsFor(w);
    expect(await p.cursor()).toEqual({ kind: 'absent' });
    const f = path.join(w.s.rsi, 'cursor.json');
    const ok = cursorOf([[1, live(1)]]);
    await put(w.s, f, JSON.stringify(ok), 0o600);
    expect(await p.cursor()).toEqual({ kind: 'ok', value: ok });
    await put(w.s, f, JSON.stringify({ ...ok, schema_version: 2 }), 0o600);
    expect(await p.cursor()).toEqual({ kind: 'unreadable' });
    await put(w.s, f, '{', 0o600);
    expect(await caught(p.cursor())).toBeInstanceOf(Error);
  });

  it('sessions:按盐算出 session_ref,给出现场 mtime;盐不存在 / 枚举不完整 → null,且不新建盐', async () => {
    const w = await makeAutoWorld('m3-src-sess-');
    const r = await piSession(w, 1, NOW - 3_600_000);
    const m = await portsFor(w).sessions();
    expect([...(m?.keys() ?? [])]).toEqual([r]);
    expect(m?.get(r)?.mtimeMs).toBe(NOW - 3_600_000);
    expect(r).toBe(
      sessionRefFor(SALT, path.join(w.s.f.home, '.pi/agent/sessions/--proj--/s1.jsonl')),
    );
    expect(await portsFor(w, { piDirSet: true }).sessions()).toBeNull();
    await rm(w.s, path.join(w.s.state, 'salt'));
    expect(await portsFor(w).sessions()).toBeNull();
    await writeFile(w.s.f.fx, path.join(w.s.state, 'salt'), 'bad', { mode: 0o600 });
    expect(await caught(portsFor(w).sessions())).toBeInstanceOf(Error);
  });
});
