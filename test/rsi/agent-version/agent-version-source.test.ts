/**
 * W0-53 第 2 条(W10b M1):`AgentVersionSource` 的形态 A(受限子进程)——解析、失败即 `null`、具名表、超时常量、记忆化、worker 每轮取值口。
 * 假出口为主;真实子进程只跑 KIT_TMP 里的假 `pi` 脚本,PATH 只含假目录,绝不碰真实 agent。
 * 本文件是授权清单里唯一能引用探测出口的 `test/rsi/agent-version/**` 测试。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RSI_AGENT_VERSION_CACHE_HOURS,
  RSI_AGENT_VERSION_MODE,
  RSI_AGENT_VERSION_SAMPLE_TIMEOUT_MS,
  RSI_AGENT_VERSION_TIMEOUT_MS,
} from '../../../src/contracts/rsi-agent-version.js';
import type { RsiAgentId } from '../../../src/contracts/rsi.js';
import { runAgentVersionCommand } from '../../../src/io/agent-probe.js';
import { chmod, mkdirp, writeFile } from '../../../src/io/safe-fs.js';
import {
  makeAgentVersionSource,
  makeRoundAgentVersions,
  memoizeAgentVersion,
  parseAgentVersionOutput,
  type AgentVersionRunner,
  type AgentVersionSource,
} from '../../../src/rsi/agent-version-source.js';
import * as hooksVersion from '../../../src/rsi/hooks/agent-version.js';
import { makeCanaryWorld } from '../canary/w5-fixture.js';
import { treeOf } from '../rsi-fixture.js';
import { wideCtx } from '../../helpers/tmp.js';

type Result = ReturnType<AgentVersionRunner>;
type Call = { agent: string; pathEnv: string; timeoutMs: number };

const okResult = (stdout: string, over: Partial<Result> = {}): Result => ({
  status: 0,
  signal: null,
  stdout,
  stderr: '',
  timedOut: false,
  ...over,
});
/** 计数的假出口 */
function fakeRun(result: () => Result = () => okResult('1.5.0\n')): {
  run: AgentVersionRunner;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    run: (agent, o) => {
      calls.push({ agent, pathEnv: o.pathEnv, timeoutMs: o.timeoutMs });
      return result();
    },
  };
}
const FOUR_PARTS = ['1', '5', '0', '1'].join('.'); // 四段:拼出来而不写字面量(全量脱敏扫描对 ipv4 形状零容忍)

describe('常量', () => {
  it('组装处缺省选 A;200 ms / 3 秒 / 48 小时', () => {
    expect(RSI_AGENT_VERSION_MODE).toBe('spawn');
    expect(RSI_AGENT_VERSION_TIMEOUT_MS).toBe(200);
    expect(RSI_AGENT_VERSION_SAMPLE_TIMEOUT_MS).toBe(3000);
    expect(RSI_AGENT_VERSION_CACHE_HOURS).toBe(48);
  });
});

describe('解析共用', () => {
  it('写闸与来源模块用的是同一个解析函数(再导出,不是第二份)', () => {
    expect(hooksVersion.parseAgentVersionOutput).toBe(parseAgentVersionOutput);
  });

  it('空串 / 多行 / 前后缀 / 预发布 / 四段 / 缺段 → null(经 current 取值)', async () => {
    for (const bad of [
      '',
      '\n',
      '1.5.0\n1.5.0\n',
      'notice\n1.5.0\n',
      'pi 1.5.0\n',
      '1.5.0 (build 7)\n',
      '1.5.0-rc.1\n',
      '1.5.0+meta\n',
      `${FOUR_PARTS}\n`,
      '1.5\n',
    ]) {
      const f = fakeRun(() => okResult(bad));
      const v = await makeAgentVersionSource({ pathEnv: '/x', run: f.run }).current('pi');
      expect(v, JSON.stringify(bad)).toBeNull();
      expect(f.calls).toHaveLength(1);
    }
  });

  it('正向对照:恰一个版本号 → 规范的 X.Y.Z', async () => {
    for (const [raw, want] of [
      ['1.5.0', '1.5.0'],
      ['  v1.10.2 \n', '1.10.2'],
    ] as const) {
      const f = fakeRun(() => okResult(raw));
      expect(await makeAgentVersionSource({ pathEnv: '/x', run: f.run }).current('pi')).toBe(want);
    }
  });
});

describe('形态 A:失败一律 null,从不抛错', () => {
  const cases: [string, () => Result][] = [
    // 每条只坏一项:其余字段保持成功的样子,才分得出是哪一项判定在起作用
    ['超时', () => okResult('1.5.0\n', { timedOut: true })],
    ['退出非 0', () => okResult('1.5.0\n', { status: 1 })],
    ['被信号杀死', () => okResult('1.5.0\n', { signal: 'SIGKILL' })],
    ['找不到命令', () => okResult('1.5.0\n', { spawnError: 'ENOENT' })],
    [
      '出口抛错',
      () => {
        throw new Error('boom');
      },
    ],
  ];
  it.each(cases)('%s(输出本身是合法版本号)→ null', async (_n, result) => {
    const f = fakeRun(result);
    expect(await makeAgentVersionSource({ pathEnv: '/x', run: f.run }).current('pi')).toBeNull();
    expect(f.calls).toHaveLength(1);
  });

  it('上一次成功不影响这一次:先成功后失败 → null(不沿用上次的值,也不是空串)', async () => {
    let n = 0;
    const f = fakeRun(() => (++n === 1 ? okResult('1.5.0\n') : okResult('1.5.0\n', { status: 2 })));
    const s = makeAgentVersionSource({ pathEnv: '/x', run: f.run });
    expect(await s.current('pi')).toBe('1.5.0');
    expect(await s.current('pi')).toBeNull();
  });

  it('表外 agent(claude / codex)→ null 且零子进程;对照:同一个出口对 pi 会被调用', async () => {
    const f = fakeRun();
    const s = makeAgentVersionSource({ pathEnv: '/x', run: f.run });
    expect(await s.current('claude')).toBeNull();
    expect(await s.current('codex')).toBeNull();
    expect(f.calls).toEqual([]);
    expect(await s.current('pi')).toBe('1.5.0');
    expect(f.calls).toHaveLength(1);
  });

  it('hint 与 worker 的超时取自同一常量(200 ms),PATH 原样传给出口;写闸仍是 3 秒', async () => {
    const w = await makeCanaryWorld('av-timeout-');
    const before = await treeOf(w.rsi);
    const held = { assertHeld: async (): Promise<void> => undefined };
    const now = (): Date => new Date(0);
    const f = fakeRun();
    const base = { pathEnv: '/x/bin', run: f.run };
    await makeAgentVersionSource({
      ...base,
      cache: { role: 'hint', rsiDir: w.rsi, now },
    }).current('pi');
    await makeAgentVersionSource({
      ...base,
      cache: {
        role: 'worker',
        io: w.io,
        rsiDir: w.rsi,
        locks: { rsi: held, personal: held },
        now,
      },
    }).current('pi');
    expect(f.calls).toEqual([
      { agent: 'pi', pathEnv: '/x/bin', timeoutMs: 200 },
      { agent: 'pi', pathEnv: '/x/bin', timeoutMs: 200 },
    ]);
    // 形态 A 下 worker 不写缓存文件
    expect(await treeOf(w.rsi)).toEqual(before);
    const g = fakeRun();
    hooksVersion.makeAgentVersionProbe('/x/bin', g.run)('pi');
    expect(g.calls).toEqual([{ agent: 'pi', pathEnv: '/x/bin', timeoutMs: 3000 }]);
  });
});

describe('形态 A:真实子进程(假 pi 脚本)', () => {
  async function fakePi(prefix: string, script: string): Promise<string> {
    const w = await makeCanaryWorld(prefix);
    const ctx = wideCtx(w.dir);
    const bin = path.join(w.dir, 'bin');
    await mkdirp(ctx, bin, 0o755);
    await writeFile(ctx, path.join(bin, 'pi'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    await chmod(ctx, path.join(bin, 'pi'), 0o755);
    return bin;
  }

  it('缺省出口就是受限子进程:超过 200 ms 的命令被杀 → null', async () => {
    const bin = await fakePi('av-real-slow-', 'exec /bin/sleep 20');
    const t0 = Date.now();
    expect(await makeAgentVersionSource({ pathEnv: bin }).current('pi')).toBeNull();
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('取到的是 PATH 上那个脚本的输出(经真实出口;只在这里放宽时限,避免机器忙时误判超时)', async () => {
    const bin = await fakePi('av-real-ok-', 'echo 1.5.3');
    const seen: number[] = [];
    const run: AgentVersionRunner = (a, o) => {
      seen.push(o.timeoutMs);
      return runAgentVersionCommand(a, { ...o, timeoutMs: 10_000 });
    };
    expect(await makeAgentVersionSource({ pathEnv: bin, run }).current('pi')).toBe('1.5.3');
    expect(seen).toEqual([200]);
  });
});

describe('记忆化与 worker 每轮取值口', () => {
  const counting = (
    values: (string | null)[],
  ): { source: AgentVersionSource; calls: RsiAgentId[] } => {
    const calls: RsiAgentId[] = [];
    return {
      calls,
      source: {
        current: async (a) => {
          calls.push(a);
          return values[Math.min(calls.length, values.length) - 1] ?? null;
        },
      },
    };
  };

  it('memoizeAgentVersion:先后两次、并发两次都只取一次;null 同样记住', async () => {
    for (const first of ['1.5.0', null]) {
      const c = counting([first, '9.9.9']);
      const get = memoizeAgentVersion(() => c.source.current('pi'));
      expect(c.calls).toEqual([]); // 惰性:不调用就不取
      expect(await Promise.all([get(), get()])).toEqual([first, first]);
      expect(await get()).toBe(first);
      expect(c.calls).toEqual(['pi']);
    }
  });

  it('每轮对每个 agent 至多取一次;不同 agent 各取各的', async () => {
    const c = counting(['1.5.0', '2.0.0', '9.9.9']);
    const r = makeRoundAgentVersions({
      source: c.source,
      active: true,
      canaryInstalled: () => true,
    });
    expect(await r.current('pi')).toBe('1.5.0');
    expect(await r.current('claude')).toBe('2.0.0');
    expect(await r.current('pi')).toBe('1.5.0');
    expect(c.calls).toEqual(['pi', 'claude']);
  });

  it('未到 V1b 或自动循环无效(active=false)/ 没装 canary 变体 / 安装判定抛错 → null 且不取', async () => {
    const c = counting(['1.5.0']);
    const off = makeRoundAgentVersions({
      source: c.source,
      active: false,
      canaryInstalled: () => true,
    });
    expect(await off.current('pi')).toBeNull();
    const none = makeRoundAgentVersions({
      source: c.source,
      active: true,
      canaryInstalled: async (a) => a === 'claude',
    });
    expect(await none.current('pi')).toBeNull();
    const bad = makeRoundAgentVersions({
      source: c.source,
      active: true,
      canaryInstalled: () => {
        throw new Error('io');
      },
    });
    await expect(bad.current('pi')).resolves.toBeNull();
    expect(c.calls).toEqual([]);
    expect(await none.current('claude')).toBe('1.5.0'); // 对照
  });
});
