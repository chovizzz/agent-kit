import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../../src/cli/args.js';
import type { Command } from '../../src/cli/args.js';
import { evalRealFlagsOf } from '../../src/cli/eval-real-flags.js';
import { runCli } from '../../src/cli/main.js';
import { cliEnv } from '../helpers/cli-env.js';

/**
 * KW5 C8(CONTRACT §26 第 3 条):`kw eval` 的 `--release` / `--run-id` / `--registry-root`。
 * 真语料必带且形状合法(随后仍走不可达的那条闸);夹具评测带任何一个即拒;`--estimate` 只许带 `--release`。
 */
const cfgOverride = vi.hoisted(() => ({ corpus: undefined as undefined | string }));
vi.mock('../../src/cli/status.js', async (orig) => {
  const actual = await orig<typeof import('../../src/cli/status.js')>();
  return {
    ...actual,
    readConfig: (...a: Parameters<typeof actual.readConfig>) =>
      cfgOverride.corpus !== undefined
        ? Promise.resolve({
            cfg: { project: { corpus: cfgOverride.corpus } },
            configPath: '/c/kw.yaml',
          } as unknown as Awaited<ReturnType<typeof actual.readConfig>>)
        : actual.readConfig(...a),
  };
});
afterEach(() => {
  cfgOverride.corpus = undefined;
});

type EvalCmd = Extract<Command, { cmd: 'eval' }>;
const parsed = (...a: string[]): EvalCmd => {
  const c = parseArgs(['eval', ...a]).command;
  if (c.cmd !== 'eval') throw new Error('not eval');
  return c;
};
const tell = (f: () => unknown): string => {
  try {
    return `ok ${JSON.stringify(f())}`;
  } catch (e) {
    const x = e as { code?: string; detail?: Record<string, unknown> };
    return `${String(x.code)} ${String(x.detail?.['reason'])} ${String(x.detail?.['flag'] ?? '')}`;
  }
};

const REL = 'g00000001-0a0a0a0a.r001';
const FULL = ['--release', REL, '--run-id', 'run-1', '--registry-root', '/reg'];
const drop = (flag: string): string[] => FULL.filter((x, i) => x !== flag && FULL[i - 1] !== flag);
const swap = (flag: string, v: string): string[] =>
  FULL.map((x, i) => (FULL[i - 1] === flag ? v : x));

describe('解析层:只收值', () => {
  it('没给 -> 命令对象里没有这三个键(老形态不变);给了 -> 原样带出', () => {
    const none = parsed();
    expect(['release', 'runId', 'registryRoot'].filter((k) => k in none)).toEqual([]);
    expect(parsed(...FULL)).toMatchObject({ release: REL, runId: 'run-1', registryRoot: '/reg' });
  });
  it('--estimate 带登记旗标 -> 参数错;只带 --release 可以', () => {
    for (const x of [
      ['--run-id', 'r'],
      ['--registry-root', '/reg'],
    ])
      expect(tell(() => parsed('--estimate', ...x))).toBe(
        'E_CONFIG estimate_excludes_registry_flags ',
      );
    expect(parsed('--estimate', '--release', REL)).toMatchObject({ estimate: true, release: REL });
  });
});

describe('evalRealFlagsOf', () => {
  it('真语料:三个都合法 -> 值;缺任何一个 -> eval_args_missing 并点名', () => {
    expect(evalRealFlagsOf(parsed(...FULL), 'real')).toEqual({
      release_id: REL,
      run_id: 'run-1',
      registry_root: '/reg',
    });
    for (const flag of ['--release', '--run-id', '--registry-root'])
      expect(tell(() => evalRealFlagsOf(parsed(...drop(flag)), 'real'))).toBe(
        `E_REFUSED eval_args_missing ${flag}`,
      );
  });
  it('真语料:形状不对 -> eval_args_invalid 并点名', () => {
    for (const [flag, v] of [
      ['--release', '../up'],
      ['--release', 'a/b'],
      ['--release', ''],
      ['--release', '.hidden'],
      ['--release', 'x'.repeat(129)],
      ['--run-id', 'Bad_ID'],
      ['--run-id', '../x'],
      ['--registry-root', 'rel/path'],
      ['--registry-root', '/a/../b'],
    ] as const)
      expect(
        tell(() => evalRealFlagsOf(parsed(...swap(flag, v)), 'real')),
        `${flag} ${v}`,
      ).toBe(`E_REFUSED eval_args_invalid ${flag}`);
  });
  it('非真语料:一个都没带 -> null;带任何一个(哪怕合法)-> registry_flags_gated_only', () => {
    expect(evalRealFlagsOf(parsed(), 'fixture')).toBe(null);
    for (const one of [FULL.slice(0, 2), FULL.slice(2, 4), FULL.slice(4, 6), FULL])
      expect(tell(() => evalRealFlagsOf(parsed(...one), 'fixture'))).toBe(
        'E_REFUSED registry_flags_gated_only ',
      );
  });
});

describe('经 CLI:在读任何环境变量之前判定,零写入', () => {
  const BASE = [
    'eval',
    ...['--config', '/c/kw.yaml', '--questions', '/q', '--eval-lock', '/l'],
    ...['--eval-lock-sha256', '/s', '--control-script', '/x', '--out', '/o', '--eval-max-tokens'],
    '5',
  ];
  it.each([
    ['real', drop('--release'), 'eval_args_missing'],
    ['real', drop('--run-id'), 'eval_args_missing'],
    ['real', drop('--registry-root'), 'eval_args_missing'],
    ['real', swap('--release', 'a/b'), 'eval_args_invalid'],
    ['fixture', FULL, 'registry_flags_gated_only'],
    ['fixture', FULL.slice(0, 2), 'registry_flags_gated_only'],
  ])('%s %j -> %s', async (corpus, extra, reason) => {
    const e = cliEnv();
    const reads: string[] = [];
    const err: string[] = [];
    const before = e.mem.walk('/').join('\n');
    cfgOverride.corpus = corpus;
    const host = {
      ...e.host,
      stderr: (t: string) => void err.push(t),
      env: new Proxy(
        {},
        {
          get: (_t, k) => {
            reads.push(String(k));
            return undefined;
          },
        },
      ),
    } as typeof e.host;
    const code = await runCli([...BASE, ...extra], host);
    expect(`${code}|${err.join('').includes(reason)}|${reads.join()}`).toBe('3|true|');
    expect(e.mem.walk('/').join('\n')).toBe(before);
  });
});
