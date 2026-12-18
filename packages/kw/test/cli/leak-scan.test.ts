import { describe, expect, it, vi } from 'vitest';
import type { CliHost } from '../../src/cli/host.js';
import { runCli } from '../../src/cli/main.js';
import { createWorktreeWatch } from '../../src/leakscan/worktree-watch.js';
import { LEAK_REASONS } from '../../src/leakscan/types.js';
import { KwError } from '../../src/ports/errors.js';
import { DurableFs } from '../leak/durable-fs.js';
import { ENDPOINT, synth } from '../leak/env.js';
import {
  FakeCapture,
  FakeFactory,
  SYNTH_VAL,
  makeScWorld,
  SC,
  seqIds,
  writeTo,
} from '../leak/sc-env.js';

/**
 * S5.5-c2 `kw leak-scan run|verify`(§7.4 / §7.5 ⑬⑭):CLI 只经注入的 `CliHost`;配置读取被替身取代(配置校验不是本块的被测对象)。
 */
const state = vi.hoisted(() => ({ read: null as null | (() => unknown) }));
vi.mock('../../src/cli/status.js', async (importOriginal) => {
  const m = (await importOriginal()) as typeof import('../../src/cli/status.js');
  return {
    ...m,
    readConfig: (...a: Parameters<typeof m.readConfig>) =>
      state.read === null ? m.readConfig(...a) : Promise.resolve().then(() => state.read?.()),
  };
});

const MARK = `kwexc${synth('cli-mark', 12)}`;
const CFG = '/home/u/kw.yaml';
const KEYVAR = 'KW_T_VAL';
const EPVAR = 'KW_T_EP';

const cfgOf = (): unknown => ({
  cfg: {
    paths: { data_dir: SC.data, allow_inside_git: false },
    storage: { local: { root: SC.store } },
    model: { endpoint_env: EPVAR, api_key_env: KEYVAR },
  },
  configPath: CFG,
});

type Kit = {
  fs: DurableFs;
  host: CliHost;
  out: string[];
  err: string[];
  made: { cap: FakeCapture | null };
  run(argv: string[]): Promise<{ code: number; out: string; err: string }>;
};

function kitOf(
  o: {
    env?: Record<string, string>;
    setup?: (c: FakeCapture) => void;
    leak?: boolean;
    watchThrows?: boolean;
  } = {},
): Kit {
  state.read = cfgOf;
  const fs = makeScWorld();
  const out: string[] = [];
  const err: string[] = [];
  const made: { cap: FakeCapture | null } = { cap: null };
  const factory = new FakeFactory();
  const host: CliHost = {
    fs,
    clock: { now: () => new Date(Date.UTC(2026, 11, 18)) },
    env: o.env ?? { [KEYVAR]: SYNTH_VAL, [EPVAR]: ENDPOINT, PATH: '/usr/bin' },
    cwd: '/home/u',
    homeDir: '/home/u',
    uid: fs.uid,
    toolRepoRoot: SC.repo,
    fixtureRoot: '/none',
    stdout: (t) => void out.push(t),
    stderr: (t) => void err.push(t),
    proc: {
      pid: 1,
      host: 'h',
      isPidAlive: () => true,
      sleep: () => Promise.resolve(),
      newNonce: () => 'n',
    },
    scheduler: { after: () => () => undefined, sleep: () => Promise.resolve() },
    ...(o.leak === false
      ? {}
      : {
          leakScan: {
            fs,
            ids: seqIds(),
            watch:
              o.watchThrows === true
                ? { start: () => Promise.reject(new Error(MARK)) }
                : createWorktreeWatch({ fs, factory }),
            makeCapture: (verify) => {
              made.cap = new FakeCapture(fs, verify);
              o.setup?.(made.cap);
              return made.cap;
            },
            node: SC.node,
            probeEntry: SC.probe,
            childArgsPrefix: ['kw.js'],
          },
        }),
  };
  return {
    fs,
    host,
    out,
    err,
    made,
    async run(argv) {
      out.length = 0;
      err.length = 0;
      const code = await runCli(argv, host);
      return { code, out: out.join(''), err: err.join('') };
    },
  };
}

const FLAGS = [
  '--config',
  CFG,
  '--samples',
  SC.samples,
  '--capture-root',
  SC.cap,
  '--control-root',
  SC.ctrl,
  '--tool-worktree',
  SC.repo,
  '--external-out',
  SC.out,
  '--run-id',
  SC.run,
];
const runArgv = (child: string[] = ['build'], flags: string[] = FLAGS): string[] => [
  'leak-scan',
  'run',
  ...flags,
  '--',
  ...child,
];
const without = (flag: string): string[] => {
  const i = FLAGS.indexOf(flag);
  return [...FLAGS.slice(0, i), ...FLAGS.slice(i + 2)];
};
const one = (out: string): Record<string, unknown> => {
  expect(out.endsWith('\n')).toBe(true);
  expect(out.trimEnd().split('\n')).toHaveLength(1);
  return JSON.parse(out) as Record<string, unknown>;
};

describe('参数:全部显式、无任何跳过开关;错误只出固定 reason', () => {
  const cases: Array<[string, string[]]> = [
    ['无子命令', ['leak-scan']],
    ['未知子命令', ['leak-scan', 'bogus']],
    ['run 缺 `--`', ['leak-scan', 'run', ...FLAGS]],
    ['run 缺 --samples', runArgv(['build'], without('--samples'))],
    ['run 缺 --external-out', runArgv(['build'], without('--external-out'))],
    ['run 缺 --run-id', runArgv(['build'], without('--run-id'))],
    ['重复旗标', runArgv(['build'], [...FLAGS, '--run-id', 'run-x'])],
    ['--skip-selftest', runArgv(['build'], [...FLAGS, '--skip-selftest', 'x'])],
    ['--no-selftest', runArgv(['build'], [...FLAGS, '--no-selftest'])],
    ['--skip-scan', runArgv(['build'], [...FLAGS, '--skip-scan', '1'])],
    ['相对路径 --samples', runArgv(['build'], [...without('--samples'), '--samples', 'words.txt'])],
    ['旗标值缺失(下一个是旗标)', runArgv(['build'], ['--config', '--samples', ...FLAGS.slice(2)])],
    ['目标子命令不在白名单(status)', runArgv(['status'])],
    ['目标子命令不在白名单(mcp)', runArgv(['mcp'])],
    ['目标子命令不在白名单(init)', runArgv(['init'])],
    ['目标子命令为空', ['leak-scan', 'run', ...FLAGS, '--']],
    ['子命令参数再给 --config', runArgv(['build', '--config', '/x/kw.yaml'])],
    ['子命令参数再给 --config=', runArgv(['build', '--config=/x/kw.yaml'])],
    ['verify 缺 --seal-id', ['leak-scan', 'verify', '--control-root', SC.ctrl, '--run-id', SC.run]],
    [
      'verify 带多余参数',
      [
        'leak-scan',
        'verify',
        '--control-root',
        SC.ctrl,
        '--run-id',
        SC.run,
        '--seal-id',
        'a',
        '--',
        'x',
      ],
    ],
    ['未知旗标里带独有标记', runArgv(['build'], [...FLAGS, `--evil-${MARK}`, MARK])],
  ];
  it.each(cases)(
    '%s -> 退出码 2,stderr 固定 reason,stdout 为空,零 I/O、未取任何端口',
    async (_n, argv) => {
      const k = kitOf();
      const r = await k.run(argv);
      expect(r.code).toBe(2);
      expect(r.out).toBe('');
      expect(r.err).toBe('error: E_CONFIG {"path":"argv","reason":"leak_scan_usage"}\n');
      expect(k.fs.trace).toEqual([]);
      expect(k.made.cap).toBeNull();
    },
  );
});

describe('⑬ 全流程', () => {
  it('run:退出 0,stdout 一行固定字段 JSON;verify 通过且摘要一致;目标子命令 = [前缀, 子命令, --config <cfg>, 其余参数],环境只含白名单与 key / 端点变量', async () => {
    const k = kitOf({
      env: {
        [KEYVAR]: SYNTH_VAL,
        [EPVAR]: ENDPOINT,
        PATH: '/usr/bin',
        OTHER_VAR: '1',
        DATABASE_URL: 'x',
      },
    });
    const r = await k.run(runArgv(['build', '--estimate']));
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe('');
    const j = one(r.out);
    expect(Object.keys(j).sort()).toEqual([
      'child_exit_code',
      'outcome',
      'pass_sha256',
      'run_id',
      'seal_id',
    ]);
    expect(j['outcome']).toBe('passed');
    expect(j['run_id']).toBe(SC.run);
    expect(j['child_exit_code']).toBe(0);
    const first = k.made.cap?.launches[0];
    expect(first?.child.file).toBe(SC.node);
    expect(first?.child.args).toEqual(['kw.js', 'build', '--config', CFG, '--estimate']);
    expect(first?.child.cwd).toBe('/home/u');
    expect(Object.keys(first?.child.env ?? {}).sort()).toEqual([EPVAR, KEYVAR, 'PATH'].sort());
    expect(first?.capture_root).toBe(SC.cap);
    expect(first?.tool_repo_root).toBe(SC.repo);
    const v = await k.run([
      'leak-scan',
      'verify',
      '--control-root',
      SC.ctrl,
      '--run-id',
      SC.run,
      '--seal-id',
      j['seal_id'] as string,
    ]);
    expect(v.code, v.err).toBe(0);
    expect(one(v.out)).toEqual({
      outcome: 'verified',
      run_id: SC.run,
      seal_id: j['seal_id'],
      pass_sha256: j['pass_sha256'],
    });
  });

  it('全局 --json / --config 不被吞:`--` 之后的参数原样交给目标子命令(除 --config 被拒)', async () => {
    const k = kitOf();
    const r = await k.run(runArgv(['eval', '--json', '--out', '/x']));
    expect(r.code, r.err).toBe(0);
    expect(k.made.cap?.launches[0]?.child.args).toEqual([
      'kw.js',
      'eval',
      '--config',
      CFG,
      '--json',
      '--out',
      '/x',
    ]);
  });

  it.each([
    ['data_dir', 'data_dir'],
    ['storage_root', 'storage_root'],
    ['external_out', 'external_out'],
    ['proc_stderr', 'proc_stderr'],
  ] as const)(
    '子进程在 %s 写入合成密钥 -> HIT(%s),退出 3,stdout 一行,stderr E_LEAK_SCAN_HIT,密钥不外泄(data_dir / storage_root 取自配置,external_out 取自旗标)',
    async (ch, want) => {
      const k = kitOf({
        setup: (c) => {
          c.prod = ({ fs, roots }) => writeTo(fs, roots, ch, `${SYNTH_VAL}\n`);
        },
      });
      const r = await k.run(runArgv());
      expect(r.code).toBe(3);
      const j = one(r.out);
      expect(j['outcome']).toBe('hit');
      expect([
        ...new Set((j['hits'] as Array<{ channel_id: string }>).map((h) => h.channel_id)),
      ]).toEqual([want]);
      expect(j['hits_truncated']).toBe(false);
      expect(r.err).toBe('error: E_LEAK_SCAN_HIT {}\n');
      expect(r.out + r.err).not.toContain(SYNTH_VAL);
      expect(k.fs.names(SC.ctrl)).toEqual([]);
    },
  );
});

describe('⑭ 统一脱敏:任何注入的底层异常只出封闭 reason', () => {
  type Row = [string, () => Kit, string];
  const rows: Row[] = [
    [
      '配置读取抛 KwError(带标记)',
      () => {
        const k = kitOf();
        state.read = () => {
          throw new KwError('E_CONFIG', { path: MARK, reason: MARK });
        };
        return k;
      },
      'internal',
    ],
    [
      '配置读取抛 Error(带标记)',
      () => {
        const k = kitOf();
        state.read = () => {
          throw new Error(MARK);
        };
        return k;
      },
      'internal',
    ],
    [
      '配置读取抛字符串',
      () => {
        const k = kitOf();
        state.read = () => {
          throw MARK;
        };
        return k;
      },
      'internal',
    ],
    ['工作树见证抛带标记的异常', () => kitOf({ watchThrows: true }), 'internal'],
    ['宿主未提供 leakScan 端口', () => kitOf({ leak: false }), 'internal'],
    ['缺 key(环境里没有该变量)', () => kitOf({ env: { [EPVAR]: ENDPOINT } }), 'words_missing'],
    ['缺端点', () => kitOf({ env: { [KEYVAR]: SYNTH_VAL } }), 'words_missing'],
    [
      '采集端口抛带标记的异常',
      () =>
        kitOf({
          setup: (c) => {
            c.launch = () => Promise.reject(new Error(MARK));
          },
        }),
      'capture_failed',
    ],
    [
      '采集端口拒绝启动',
      () =>
        kitOf({
          setup: (c) => {
            c.forced = { kind: 'refused' };
          },
        }),
      'launch_refused',
    ],
    [
      '文件系统在控制目录写入时抛带标记的异常',
      () => {
        const k = kitOf();
        k.fs.hook = (e): void => {
          if (e.op === 'mkdir' && e.path.startsWith(`${SC.ctrl}/`)) throw new Error(MARK);
        };
        return k;
      },
      'seal_io',
    ],
  ];
  it.each(rows)('%s -> failed{%s},退出 3,stdout / stderr 都没有标记', async (_n, make, reason) => {
    const k = make();
    const r = await k.run(runArgv());
    expect(r.code).toBe(3);
    const j = one(r.out);
    expect(j).toEqual({ outcome: 'failed', reason });
    expect(LEAK_REASONS as readonly string[]).toContain(j['reason']);
    expect(r.err).toBe(`error: E_LEAK_SCAN_FAILED {"reason":"${reason}"}\n`);
    expect(r.out + r.err).not.toContain(MARK);
  });

  it('自测失败带封闭子枚举 detail;其余失败不带 detail', async () => {
    const k = kitOf({
      setup: (c) => {
        c.drop.add('logs');
      },
    });
    const r = await k.run(runArgv());
    expect(r.code).toBe(3);
    expect(one(r.out)).toEqual({ outcome: 'failed', reason: 'selftest_failed', detail: 'missed' });
    expect(r.err).toBe('error: E_LEAK_SCAN_FAILED {"reason":"selftest_failed"}\n');
  });

  it('verify:不存在的封存 -> pass_missing;非法 id -> control_unsafe;都退出 3 且只出封闭 reason', async () => {
    const k = kitOf();
    const base = [
      'leak-scan',
      'verify',
      '--control-root',
      SC.ctrl,
      '--run-id',
      SC.run,
      '--seal-id',
    ];
    const a = await k.run([...base, 'f'.repeat(32)]);
    expect([a.code, one(a.out)]).toEqual([3, { outcome: 'failed', reason: 'pass_missing' }]);
    const b = await k.run([...base, `zz-${MARK}`]);
    expect([b.code, one(b.out)]).toEqual([3, { outcome: 'failed', reason: 'control_unsafe' }]);
    expect(b.out + b.err).not.toContain(MARK);
  });
});
