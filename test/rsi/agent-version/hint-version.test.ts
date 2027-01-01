/**
 * W0-53 第 2 条(W10b M1):`runHint` 生产缺省接线上的版本取值——真实配置 / 状态 / 准入文件 / 分组账,只把探测出口换成计数假件
 * (具名表放宽到三家,使「零子进程」只可能来自判定顺序,而不是表外)。**不起任何真实进程。**
 * 每条零子进程用例都不注入 `deps.agentVersion`,走的是缺省组装。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CanaryAdmission } from '../../../src/contracts/rsi-personal.js';
import { BUILT_PHASE } from '../../../src/contracts/rsi.js';
import { RSI_PRODUCTION_WIRED_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import { chmod, mkdirp, writeFile } from '../../../src/io/safe-fs.js';
import { buildRsiPolicy, loadRsiConfig, policyFingerprint } from '../../../src/rsi/config.js';
import { runHint, type RunHintDeps } from '../../../src/rsi/hint.js';
import { makeTickFx, type TickFx } from '../b5a-fixture.js';
import { treeOf } from '../rsi-fixture.js';
import {
  NOW,
  baseState,
  countsOf,
  indexOf,
  key,
  mkProject,
  seed,
  validConfirm,
} from '../ro-fixture.js';
import { adm, admitted, canaryDoc, probing } from '../canary/w5-fixture.js';

const exit = vi.hoisted(() => ({
  calls: [] as { agent: string; pathEnv: string; timeoutMs: number | undefined }[],
  stdout: '2.1.0\n',
  during: null as null | (() => void),
}));
vi.mock('../../../src/io/agent-probe.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  AGENT_VERSION_BINARIES: { pi: 'pi', claude: 'claude', codex: 'codex' },
  runAgentVersionCommand: (agent: string, o: { pathEnv: string; timeoutMs?: number }) => {
    exit.calls.push({ agent, pathEnv: o.pathEnv, timeoutMs: o.timeoutMs });
    exit.during?.();
    return { status: 0, signal: null, stdout: exit.stdout, stderr: '', timedOut: false };
  },
}));
/** 一次调用里额外多取 `extra` 次版本,证明 hint 交给判定层的取值函数是记忆化的 */
const part = vi.hoisted(() => ({ extra: 0, seen: [] as (string | null)[] }));
vi.mock('../../../src/rsi/canary/canary-hint.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/canary/canary-hint.js')>();
  const runCanaryPart: typeof real.runCanaryPart = async (env) => {
    for (let i = 0; i < part.extra; i++) part.seen.push(await env.agentVersion());
    return real.runCanaryPart(env);
  };
  return { ...real, runCanaryPart };
});
const mode = vi.hoisted(() => ({ value: 'spawn' as 'spawn' | 'cache' }));
vi.mock('../../../src/contracts/rsi-agent-version.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  get RSI_AGENT_VERSION_MODE() {
    return mode.value;
  },
}));

const NOW_MS = Date.parse(NOW);
const PLAIN = ['--agent', 'claude', '--format', 'claude-json'];
const ARGV = [...PLAIN, '--canary'];
const MARK = 'agent-kit RSI 关联标记:';
const PATH_ENV = '/fake/agent/bin';

function reset(): void {
  exit.calls.length = 0;
  exit.stdout = '2.1.0\n';
  exit.during = null;
  part.extra = 0;
  part.seen = [];
  mode.value = 'spawn';
}

async function world(
  prefix: string,
  o: { auto?: boolean; withCount?: boolean } = {},
): Promise<TickFx> {
  reset();
  const f = await makeTickFx(prefix, {
    noSeed: true,
    extra: o.auto === false ? '' : '\n[rsi.auto]\nenabled = true\n',
  });
  const p = await mkProject(f, 'one');
  await seed(f, {
    state: baseState({
      confirm: await validConfirm(f),
      projects_ack_generation: o.withCount === true ? 5 : 9,
    }),
    index: indexOf([{ key: key(1), path: p.path, dev: p.dev, ino: p.ino, firstGen: 9 }], 9),
    counts: countsOf({ [key(1)]: { total: 1 } }),
  });
  return f;
}
const put = (f: TickFx, name: string, text: string): Promise<void> =>
  writeFile(f.io, path.join(f.rsiDir, name), text, { mode: 0o600 });

async function seedFiles(
  f: TickFx,
  o: { admission?: CanaryAdmission | null; canary?: boolean } = {},
): Promise<void> {
  if (o.canary !== false) {
    const cfg = await loadRsiConfig({ home: f.home });
    if (cfg.status !== 'on') throw new Error('off');
    const policy_fp = policyFingerprint(await buildRsiPolicy(cfg));
    await put(f, 'canary.json', JSON.stringify(canaryDoc({ policy_fp })));
  }
  if (o.admission !== null) {
    await put(f, 'canary-admission.json', JSON.stringify(o.admission ?? adm(admitted())));
  }
}

function deps(f: TickFx, over: Partial<RunHintDeps> = {}): RunHintDeps {
  return {
    env: { ...f.env, PATH: PATH_ENV },
    writeAudit: (op, p) => void f.audit.push({ op, path: p }),
    now: () => new Date(NOW_MS),
    clockMs: () => 0,
    phase: 2,
    home: f.home,
    random: () => 0.1,
    randomBytes: (k) => new Uint8Array(k).fill(7),
    ...over,
  };
}
const ledger = async (f: TickFx): Promise<Record<string, unknown>[]> => {
  const file = path.join(f.rsiDir, 'canary-ledger.jsonl');
  if (!(await exists(file))) return [];
  return (await readText(file))
    .slice(0, -1)
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
};
const ONE = [{ agent: 'claude', pathEnv: PATH_ENV, timeoutMs: 200 }];
const failed = probing({
  state: 'failed',
  decided_at: '2026-11-10T00:00:00Z',
  reason: 'probe_expired',
});

describe('形态 A:缺省接线真的取到版本(正向对照)', () => {
  it('probing → 恰起一个进程(200 ms、PATH 取自注入环境),消费一张票、落一行账', async () => {
    const f = await world('av-hint-probe-');
    await seedFiles(f, { admission: adm(probing()), canary: false });
    expect(await runHint(ARGV, deps(f))).toContain(MARK);
    expect(exit.calls).toEqual(ONE);
    expect(await ledger(f)).toMatchObject([{ reason: 'admission_probe', probe_ticket: 1 }]);
  });

  it('admitted → 恰起一个进程;版本不同 → not_admitted、无标记', async () => {
    const f = await world('av-hint-adm-');
    await seedFiles(f);
    expect(await runHint(ARGV, deps(f))).toContain(MARK);
    expect(exit.calls).toEqual(ONE);
    const g = await world('av-hint-adm2-');
    await seedFiles(g);
    exit.stdout = '2.2.0\n';
    expect(await runHint(ARGV, deps(g))).toBe('');
    expect(await ledger(g)).toMatchObject([{ arm: 'excluded', reason: 'not_admitted' }]);
  });

  it('env 里没有 PATH 时取固定缺省,不去读进程真实的 PATH', async () => {
    const f = await world('av-hint-nopath-');
    await seedFiles(f);
    const env: Record<string, string | undefined> = { ...f.env };
    delete env['PATH'];
    await runHint(ARGV, deps(f, { env }));
    expect(exit.calls.map((c) => c.pathEnv)).toEqual(['/usr/bin:/bin']);
  });
});

describe('形态 A:零子进程', () => {
  type Row = [
    name: string,
    o: { auto?: boolean; argv?: string[]; over?: Partial<RunHintDeps>; files?: string[] },
    admission: CanaryAdmission | null,
  ];
  const rows: Row[] = [
    ['普通 hint(probing)', { argv: PLAIN }, adm(probing())],
    ['普通 hint(admitted)', { argv: PLAIN }, adm(admitted())],
    ['相位 1 的 --canary', { over: { phase: 1 } }, adm(probing())],
    ['缺省相位的 --canary', { over: { phase: undefined } }, adm(probing())],
    ['codex', { argv: ['--agent', 'codex', '--format', 'codex-json', '--canary'] }, adm(probing())],
    ['自动循环关闭', { auto: false }, adm(probing())],
    ['AUTO_PAUSE 存在(probing)', { files: ['AUTO_PAUSE'] }, adm(probing())],
    ['AUTO_PAUSE 存在(admitted)', { files: ['AUTO_PAUSE'] }, adm(admitted())],
    ['AUTO_PAUSE_BREAKER 存在', { files: ['AUTO_PAUSE_BREAKER'] }, adm(probing())],
    ['准入文件不存在', {}, null],
    ['无该 agent 的准入条目', {}, adm(probing(), 'pi')],
    ['条目 failed', {}, adm(failed)],
    ['探针已过期', {}, adm(probing({ probe_expires_at: '2026-01-01T00:00:00Z' }))],
    ['形状版本不符(probing)', {}, adm(probing({ shape_version: 'claude-0' }))],
    ['形状版本不符(admitted)', {}, adm(admitted({ shape_version: 'claude-0' }))],
  ];
  it.each(rows)('%s → 探测出口一次都不调用,无标记', async (_n, o, admission) => {
    const f = await world('av-hint-zero-', { ...(o.auto === false ? { auto: false } : {}) });
    await seedFiles(f, { admission });
    for (const n of o.files ?? []) await put(f, n, '');
    const out = await runHint(o.argv ?? ARGV, deps(f, o.over));
    expect(exit.calls).toEqual([]);
    expect(out).not.toContain(MARK);
  });
});

describe('一次调用只取一次', () => {
  it('同一次调用里多处需要版本 → 只起一个进程,各处拿到同一个值', async () => {
    const f = await world('av-hint-memo-');
    await seedFiles(f);
    part.extra = 2;
    expect(await runHint(ARGV, deps(f))).toContain(MARK);
    expect(part.seen).toEqual(['2.1.0', '2.1.0']);
    expect(exit.calls).toEqual(ONE);
  });
});

describe('取值后复查预算', () => {
  const rows: [string, CanaryAdmission, boolean, string][] = [
    ['探针行', adm(probing()), false, '2.1.0\n'],
    ['随机行', adm(admitted()), true, '2.1.0\n'],
    ['排除行(取不到版本)', adm(admitted()), true, 'garbage\n'],
  ];
  it.each(rows)(
    '%s:取版本耗尽预算 → 不写票、不写账、不输出,状态目录逐字节不变',
    async (_n, admission, canary, stdout) => {
      const f = await world('av-hint-budget-');
      await seedFiles(f, { admission, canary });
      const before = await treeOf(f.io.stateDir);
      let clock = 0;
      exit.stdout = stdout;
      exit.during = () => {
        clock = 1001;
      };
      expect(await runHint(ARGV, deps(f, { clockMs: () => clock }))).toBe('');
      expect(exit.calls).toEqual(ONE); // 确实取了(不是更早就返回)
      expect(f.audit).toEqual([]);
      expect(await treeOf(f.io.stateDir)).toEqual(before);
      // 对照:恰好用满预算(不超过)→ 照常写账
      clock = 0;
      exit.during = () => {
        clock = 1000;
      };
      await runHint(ARGV, deps(f, { clockMs: () => clock }));
      expect(await ledger(f)).toHaveLength(1);
    },
  );
});

describe('相位 1 行为不变', () => {
  it('缺省相位仍是 1,agent_version_source 仍未置真', () => {
    expect(BUILT_PHASE).toBe(1);
    expect(RSI_PRODUCTION_WIRED_CAPS.has('agent_version_source')).toBe(false);
  });

  it('准入 / 候选文件齐全时,--canary 的输出与普通 hint 逐字节相同;只写计数行的去重标记;不起进程', async () => {
    const f = await world('av-hint-p1-', { withCount: true });
    const g = await world('av-hint-p1b-', { withCount: true });
    for (const x of [f, g]) await seedFiles(x, { admission: adm(probing()) });
    const before = new Set(await treeOf(f.rsiDir));
    const a = await runHint(ARGV, deps(f, { phase: undefined }));
    const b = await runHint(PLAIN, deps(g, { phase: undefined }));
    expect(a).not.toBe('');
    expect(a).toBe(b);
    expect(exit.calls).toEqual([]);
    const added = (await treeOf(f.rsiDir)).filter((l) => !before.has(l));
    expect(added.map((l) => l.split(' ')[0]?.replace(/-\d+$/, '-N'))).toEqual([
      'hint/',
      'hint/claude-N',
    ]);
    const names = (x: TickFx): string[] => x.audit.map((c) => c.op);
    expect(names(f)).toEqual(names(g));
  });
});

describe('形态 B:hint 只读缓存', () => {
  async function bWorld(prefix: string): Promise<{ f: TickFx; bin: string; file: string }> {
    const f = await world(prefix);
    mode.value = 'cache';
    const bin = path.join(f.dir, 'agent-bin');
    await mkdirp(f.fx, bin, 0o755);
    await writeFile(f.fx, path.join(bin, 'claude'), '#!/bin/sh\nexit 9\n', { mode: 0o755 });
    await chmod(f.fx, path.join(bin, 'claude'), 0o755);
    return { f, bin, file: path.join(f.rsiDir, 'agent-versions.json') };
  }
  const env = (f: TickFx, bin: string): Record<string, string> => ({ ...f.env, PATH: bin });

  it('没有缓存 → 按不符处理:零子进程、不消费票、状态目录逐字节不变', async () => {
    const { f, bin } = await bWorld('av-hint-b-none-');
    await seedFiles(f, { admission: adm(probing()), canary: false });
    const before = await treeOf(f.io.stateDir);
    expect(await runHint(ARGV, deps(f, { env: env(f, bin) }))).toBe('');
    expect(exit.calls).toEqual([]);
    expect(f.audit).toEqual([]);
    expect(await treeOf(f.io.stateDir)).toEqual(before);
  });

  it('worker 采样写下的缓存被 hint 采用:零子进程,消费票,缓存文件不变', async () => {
    const { f, bin, file } = await bWorld('av-hint-b-hit-');
    await seedFiles(f, { admission: adm(probing()), canary: false });
    const { makeAgentVersionSource } = await import('../../../src/rsi/agent-version-source.js');
    const held = { assertHeld: async (): Promise<void> => undefined };
    const sampled = await makeAgentVersionSource({
      pathEnv: bin,
      cache: {
        role: 'worker',
        io: f.io,
        rsiDir: f.rsiDir,
        locks: { rsi: held, personal: held },
        now: () => new Date(NOW_MS),
      },
    }).current('claude');
    expect(sampled).toBe('2.1.0');
    expect(exit.calls).toEqual([{ agent: 'claude', pathEnv: bin, timeoutMs: 3000 }]);
    exit.calls.length = 0;
    const text = await readText(file);
    expect(await runHint(ARGV, deps(f, { env: env(f, bin) }))).toContain(MARK);
    expect(exit.calls).toEqual([]);
    expect(await readText(file)).toBe(text);
    expect(await ledger(f)).toMatchObject([{ reason: 'admission_probe' }]);
  });
});
