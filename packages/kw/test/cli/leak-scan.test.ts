import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { CliHost } from '../../src/cli/host.js';
import { runCli } from '../../src/cli/main.js';
import { createWorktreeWatch } from '../../src/leakscan/worktree-watch.js';
import { LEAK_REASONS } from '../../src/leakscan/types.js';
import { KwError } from '../../src/ports/errors.js';
import { aggregateAttempts } from '../../src/registry/aggregate.js';
import { recordScan, registerAttemptStart } from '../../src/registry/attempt.js';
import { parseScan } from '../../src/registry/records.js';
import type { RegistryDeps } from '../../src/registry/store.js';
import { holds } from '../helpers/prop.js';
import { ensure, QUERY, settled, startInput, synthStartInput } from '../registry/env.js';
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
  it.each(rows)('%s -> 封闭 reason,退出 3,stdout / stderr 都没有标记', async (_n, make, reason) => {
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

/**
 * KW5 真跑接线块 A2(§19.26-wa2 占位):`--registry-root` / `--run-id` 同源核对与 scan 行。
 * 登记模式 = 配置为真语料,或(目标子命令 eval-judge 且配置带 `egress.synthetic_batch`);其余(夹具)不得带这两个旗标。
 */
describe('登记模式:同源核对与 scan 行', () => {
  const REGROOT = '/reg';
  const USAGE = 'error: E_CONFIG {"path":"argv","reason":"leak_scan_usage"}\n';
  const realCfg = (extra: Record<string, unknown> = {}): void => {
    state.read = () => {
      const base = cfgOf() as { cfg: Record<string, unknown>; configPath: string };
      return { ...base, cfg: { ...base.cfg, project: { corpus: 'real' }, ...extra } };
    };
  };
  const withReg = (flags: string[] = FLAGS): string[] => [...flags, '--registry-root', REGROOT];
  const childReg = (sub = 'build', run: string = SC.run, root: string = REGROOT): string[] => [
    sub,
    '--run-id',
    run,
    '--registry-root',
    root,
  ];
  const regKit = (o: Parameters<typeof kitOf>[0] = {}): Kit => {
    const k = kitOf(o);
    k.fs.mkdirp(REGROOT, 0o700);
    k.fs.commit();
    realCfg();
    return k;
  };
  const depsOfKit = (k: Kit): RegistryDeps => ({
    fs: k.fs,
    uid: k.fs.uid,
    root: REGROOT,
    verifyRoot: async () => undefined,
    nonce: () => 'n1',
  });
  const scanOf = (k: Kit): ReturnType<typeof parseScan> => {
    // 先断言 scan 行存在,再取字段:没写 scan 行表现为断言失败,不是取空字段的异常
    expect(k.fs.exists(`${REGROOT}/${SC.run}/scan.json`), 'scan 行已写').toBe(true);
    return ensure(() =>
      parseScan(new Uint8Array(k.fs.bytes(`${REGROOT}/${SC.run}/scan.json`)), { run_id: SC.run }),
    );
  };

  it('真语料 + 同源旗标 + 已登记 start:通过后写 scan 行(pass,带封存与面),stdout 增 registry=recorded;聚合为失联(无终态)', async () => {
    const k = regKit();
    await registerAttemptStart(depsOfKit(k), startInput(SC.run, {}, 'build'));
    const r = await k.run(runArgv(childReg(), withReg()));
    expect(r.code, r.err).toBe(0);
    const j = one(r.out);
    expect(j['registry']).toBe('recorded');
    expect(j['outcome']).toBe('passed');
    expect(k.made.cap?.launches[0]?.child.args).toEqual([
      'kw.js',
      'build',
      '--config',
      CFG,
      '--run-id',
      SC.run,
      '--registry-root',
      REGROOT,
    ]);
    const scan = scanOf(k);
    expect(scan.leak_scan).toMatchObject({
      verdict: 'pass',
      seal_id: j['seal_id'],
      pass_sha256: j['pass_sha256'],
    });
    expect(scan.leak_scan.surfaces.length).toBeGreaterThan(0);
    expect(scan.result_sha256).toBeNull();
    expect(scan.run_verdict).toBe('fail');
    const agg = await aggregateAttempts(depsOfKit(k), QUERY.build);
    expect(agg.attempts).toEqual([{ run_id: SC.run, state: 'lost', verdict: 'fail' }]);
  });

  it('命中:写 hit 的 scan 行,退出 3 不变,stdout 带 registry=recorded', async () => {
    const k = regKit({
      setup: (c) => {
        c.prod = ({ fs, roots }) => writeTo(fs, roots, 'data_dir', `${SYNTH_VAL}\n`);
      },
    });
    await registerAttemptStart(depsOfKit(k), startInput(SC.run, {}, 'build'));
    const r = await k.run(runArgv(childReg(), withReg()));
    expect(r.code).toBe(3);
    expect(one(r.out)['registry']).toBe('recorded');
    expect(r.err).toBe('error: E_LEAK_SCAN_HIT {}\n');
    expect(scanOf(k).leak_scan).toEqual({
      verdict: 'hit',
      seal_id: null,
      pass_sha256: null,
      surfaces: [],
    });
  });

  it('扫描失败(缺 key):写 failed 的 scan 行;未登记 start 时 registry=no_attempt 且不写任何文件', async () => {
    const withStart = regKit({ env: { [EPVAR]: ENDPOINT } });
    await registerAttemptStart(depsOfKit(withStart), startInput(SC.run, {}, 'build'));
    const a = await withStart.run(runArgv(childReg(), withReg()));
    expect(a.code).toBe(3);
    expect(one(a.out)).toEqual({
      outcome: 'failed',
      reason: 'words_missing',
      registry: 'recorded',
    });
    expect(scanOf(withStart).leak_scan.verdict).toBe('failed');
    const none = regKit({ env: { [EPVAR]: ENDPOINT } });
    const b = await none.run(runArgv(childReg(), withReg()));
    expect(b.code).toBe(3);
    expect(one(b.out)).toEqual({
      outcome: 'failed',
      reason: 'words_missing',
      registry: 'no_attempt',
    });
    expect(none.fs.exists(`${REGROOT}/${SC.run}`)).toBe(false);
  });

  it('子进程没登记 start(通过但无 attempt):registry=no_attempt,退出码仍是扫描结果,不写 scan 行、不冒充 attempt', async () => {
    const k = regKit();
    const r = await k.run(runArgv(childReg(), withReg()));
    expect(r.code, r.err).toBe(0);
    expect(one(r.out)['registry']).toBe('no_attempt');
    expect(k.fs.exists(`${REGROOT}/${SC.run}`)).toBe(false);
    expect((await aggregateAttempts(depsOfKit(k), QUERY.build)).attempts).toEqual([]);
  });

  it('scan 行已存在且内容不同(write_once):registry=failed,通过的运行退出 6 并带 E_REGISTRY;已有字节不变', async () => {
    const k = regKit();
    const d = depsOfKit(k);
    await registerAttemptStart(d, startInput(SC.run, {}, 'build'));
    await recordScan(d, {
      run_id: SC.run,
      leak_scan: { verdict: 'failed', seal_id: null, pass_sha256: null, surfaces: [] },
      at: '2026-12-18T00:00:00.000Z',
    });
    const before = Buffer.from(k.fs.bytes(`${REGROOT}/${SC.run}/scan.json`));
    const r = await k.run(runArgv(childReg(), withReg()));
    expect(r.code).toBe(6);
    expect(one(r.out)['registry']).toBe('failed');
    expect(r.err).toBe('error: E_REGISTRY {"reason":"write_once"}\n');
    expect(k.fs.bytes(`${REGROOT}/${SC.run}/scan.json`).equals(before)).toBe(true);
  });

  /** 先写下一条与本次运行结论不同的 scan 行,使随后的写入撞 write_once;返回已有字节。 */
  const occupyScanRow = async (k: Kit, verdict: 'failed' | 'hit'): Promise<Buffer> => {
    const d = depsOfKit(k);
    await registerAttemptStart(d, startInput(SC.run, {}, 'build'));
    await recordScan(d, {
      run_id: SC.run,
      leak_scan: { verdict, seal_id: null, pass_sha256: null, surfaces: [] },
      at: '2026-12-18T00:00:00.000Z',
    });
    return Buffer.from(k.fs.bytes(`${REGROOT}/${SC.run}/scan.json`));
  };

  it('命中路径 scan 行写入失败:registry=failed,退出码与 stderr 仍是命中,不改成 E_REGISTRY;已有字节不变', async () => {
    const k = regKit({
      setup: (c) => {
        c.prod = ({ fs, roots }) => writeTo(fs, roots, 'data_dir', `${SYNTH_VAL}\n`);
      },
    });
    const before = await occupyScanRow(k, 'failed');
    const r = await k.run(runArgv(childReg(), withReg()));
    expect(r.code).toBe(3);
    expect(one(r.out)['registry']).toBe('failed');
    expect(r.err).toBe('error: E_LEAK_SCAN_HIT {}\n');
    expect(k.fs.bytes(`${REGROOT}/${SC.run}/scan.json`).equals(before)).toBe(true);
  });

  it('扫描失败路径 scan 行写入失败:registry=failed,退出码与 stderr 仍是扫描失败;已有字节不变', async () => {
    const k = regKit({ env: { [EPVAR]: ENDPOINT } });
    const before = await occupyScanRow(k, 'hit');
    const r = await k.run(runArgv(childReg(), withReg()));
    expect(r.code).toBe(3);
    expect(one(r.out)).toEqual({ outcome: 'failed', reason: 'words_missing', registry: 'failed' });
    expect(r.err).toBe('error: E_LEAK_SCAN_FAILED {"reason":"words_missing"}\n');
    expect(k.fs.bytes(`${REGROOT}/${SC.run}/scan.json`).equals(before)).toBe(true);
  });

  const mismatch: Array<[string, string[], string[]]> = [
    ['子命令行 run_id 不同', childReg('build', 'run-zz'), withReg()],
    ['子命令行登记根不同', childReg('build', SC.run, '/reg2'), withReg()],
    ['子命令行缺 --registry-root', ['build', '--run-id', SC.run], withReg()],
    ['子命令行缺 --run-id', ['build', '--registry-root', REGROOT], withReg()],
    ['子命令行重复 --run-id', [...childReg(), '--run-id', SC.run], withReg()],
    ['子命令行重复 --registry-root', [...childReg(), '--registry-root', REGROOT], withReg()],
    ['子命令行 = 形式', ['build', `--run-id=${SC.run}`, '--registry-root', REGROOT], withReg()],
    [
      '子命令行登记根 = 形式',
      ['build', '--run-id', SC.run, `--registry-root=${REGROOT}`],
      withReg(),
    ],
    ['子命令行旗标值缺失', ['build', '--run-id', '--registry-root', REGROOT], withReg()],
    ['子命令行无任何旗标', ['build'], withReg()],
    ['外壳缺 --registry-root', childReg(), FLAGS],
    ['外壳登记根相对路径', childReg(), [...FLAGS, '--registry-root', 'reg']],
    ['外壳登记根重复', childReg(), [...withReg(), '--registry-root', REGROOT]],
    [
      '外壳登记根非规范(末尾斜杠)',
      childReg('build', SC.run, '/reg/'),
      [...FLAGS, '--registry-root', '/reg/'],
    ],
  ];
  it.each(mismatch)(
    '%s -> 退出 2、固定 leak_scan_usage、零启动、登记根下零写入',
    async (_n, child, flags) => {
      const k = regKit();
      const before = k.fs.names(REGROOT);
      const r = await k.run(runArgv(child, flags));
      expect(r.code).toBe(2);
      expect(r.out).toBe('');
      expect(r.err).toBe(USAGE);
      expect(k.made.cap).toBeNull();
      expect(k.fs.names(REGROOT)).toEqual(before);
    },
  );

  it('夹具(非登记)模式不得带这两个旗标:外壳带 --registry-root / 子命令行带 --run-id 或 --registry-root -> 退出 2、零启动;不带则行为不变(无 registry 键)', async () => {
    for (const [child, flags] of [
      [['build'], withReg()],
      [['build', '--run-id', SC.run], FLAGS],
      [['build', '--registry-root', REGROOT], FLAGS],
      [['build', `--run-id=${SC.run}`], FLAGS],
    ] as Array<[string[], string[]]>) {
      const k = kitOf();
      k.fs.mkdirp(REGROOT, 0o700);
      k.fs.commit();
      const r = await k.run(runArgv(child, flags));
      expect([r.code, r.out, r.err], JSON.stringify(child)).toEqual([2, '', USAGE]);
      expect(k.made.cap).toBeNull();
    }
    const ok = kitOf();
    const r = await ok.run(runArgv(['build']));
    expect(r.code, r.err).toBe(0);
    expect('registry' in one(r.out)).toBe(false);
  });

  it('eval-judge:配置带 egress.synthetic_batch 才进登记模式;不带则是夹具模式', async () => {
    const synth = regKit();
    state.read = () => {
      const base = cfgOf() as { cfg: Record<string, unknown>; configPath: string };
      return {
        ...base,
        cfg: { ...base.cfg, egress: { synthetic_batch: { acceptance_record: { path: '/a' } } } },
      };
    };
    await settled(registerAttemptStart(depsOfKit(synth), synthStartInput(SC.run, {}, 'smoke')));
    const a = await synth.run(runArgv(childReg('eval-judge'), withReg()));
    expect(a.code, a.err).toBe(0);
    expect(one(a.out)['registry']).toBe('recorded');
    expect((await settled(aggregateAttempts(depsOfKit(synth), QUERY.smoke))).attempts).toEqual([
      { run_id: SC.run, state: 'lost', verdict: 'fail' },
    ]);
    // 同一配置但子命令是 build(非 eval-judge、非真语料):夹具模式,带旗标即用法错
    const b = regKit();
    state.read = () => {
      const base = cfgOf() as { cfg: Record<string, unknown>; configPath: string };
      return {
        ...base,
        cfg: { ...base.cfg, egress: { synthetic_batch: { acceptance_record: { path: '/a' } } } },
      };
    };
    const rb = await b.run(runArgv(childReg('build'), withReg()));
    expect([rb.code, rb.err]).toEqual([2, USAGE]);
    // eval-judge 但配置没有合成批块、也不是真语料:夹具模式
    const c = kitOf();
    const rc = await c.run(runArgv(['eval-judge']));
    expect(rc.code, rc.err).toBe(0);
    expect('registry' in one(rc.out)).toBe(false);
  });

  it('登记根核验:落在扫描面内 / 就是控制根或捕获根 -> E_REGISTRY{root} 退出 6,零启动', async () => {
    for (const root of [`${SC.data}/reg`, `${SC.out}/reg`, SC.ctrl, SC.cap, SC.repo]) {
      const k = regKit();
      k.fs.mkdirp(root, 0o700);
      k.fs.commit();
      const r = await k.run(
        runArgv(childReg('build', SC.run, root), [...FLAGS, '--registry-root', root]),
      );
      expect([r.code, r.out, r.err], root).toEqual([
        6,
        '',
        'error: E_REGISTRY {"reason":"root"}\n',
      ]);
      expect(k.made.cap, root).toBeNull();
    }
  });

  it('子进程环境:精确名白名单(三个合成批 / 提交变量与四个真语料 pin 放行;前缀相近的名字与其余一律不传)', async () => {
    const k = kitOf({
      env: {
        [KEYVAR]: SYNTH_VAL,
        [EPVAR]: ENDPOINT,
        PATH: '/usr/bin',
        KW_SYNTH_PIN_ACCEPTANCE: 'a',
        KW_SYNTH_PIN_BUDGET: 'b',
        KW_TOOL_COMMIT_SHA: 'c',
        KW_SYNTH_PIN_OTHER: 'x',
        KW_SYNTH_PIN_BUDGET2: 'x',
        KW_REAL_PIN_LOCK: 'l',
        KW_REAL_PIN_OWNER_GRANT: 'o',
        KW_REAL_PIN_ACCEPTANCE: 'a',
        KW_REAL_PIN_BUDGET: 'b',
        KW_REAL_PIN_OTHER: 'x',
        KW_REAL_PIN_BUDGET2: 'x',
        KW_REAL_PIN: 'x',
        KW_TOOL_COMMIT: 'x',
      },
    });
    const r = await k.run(runArgv(['build']));
    expect(r.code, r.err).toBe(0);
    expect(Object.keys(k.made.cap?.launches[0]?.child.env ?? {}).sort()).toEqual(
      [
        EPVAR,
        KEYVAR,
        'PATH',
        'KW_SYNTH_PIN_ACCEPTANCE',
        'KW_SYNTH_PIN_BUDGET',
        'KW_TOOL_COMMIT_SHA',
        'KW_REAL_PIN_LOCK',
        'KW_REAL_PIN_OWNER_GRANT',
        'KW_REAL_PIN_ACCEPTANCE',
        'KW_REAL_PIN_BUDGET',
      ].sort(),
    );
  });

  it('子进程环境:宿主对任何名字都有值时,传下去的名字集合恰为白名单 + 配置里的两个变量(整表相等)', async () => {
    const env = new Proxy({} as Record<string, string>, {
      get: (_t, name) =>
        name === KEYVAR
          ? SYNTH_VAL
          : name === EPVAR
            ? ENDPOINT
            : typeof name === 'string'
              ? `v-${name}`
              : undefined,
    });
    const k = kitOf({ env });
    const r = await k.run(runArgv(['build']));
    expect(r.code, r.err).toBe(0);
    expect(Object.keys(k.made.cap?.launches[0]?.child.env ?? {}).sort()).toEqual(
      [
        EPVAR,
        KEYVAR,
        'HOME',
        'LANG',
        'LC_ALL',
        'PATH',
        'TMPDIR',
        'KW_SYNTH_PIN_ACCEPTANCE',
        'KW_SYNTH_PIN_BUDGET',
        'KW_TOOL_COMMIT_SHA',
        'KW_REAL_PIN_LOCK',
        'KW_REAL_PIN_OWNER_GRANT',
        'KW_REAL_PIN_ACCEPTANCE',
        'KW_REAL_PIN_BUDGET',
      ].sort(),
    );
  });

  it('属性:对子命令行里 --run-id / --registry-root 的任意排列 / 重复 / 缺失 / = 形式 / 异值,仅当「各恰一次、两段式、与外壳同值」才启动', async () => {
    const groups: string[][] = [
      ['--run-id', SC.run],
      ['--registry-root', REGROOT],
      ['--run-id', 'run-zz'],
      ['--registry-root', '/reg2'],
      [`--run-id=${SC.run}`],
      [`--registry-root=${REGROOT}`],
      ['--run-id'],
      ['--registry-root'],
      ['--other', 'v'],
    ];
    // 独立的判定:不复用被测解析
    const oracle = (t: string[]): boolean => {
      if (t.some((x) => x.startsWith('--run-id=') || x.startsWith('--registry-root=')))
        return false;
      const at = (f: string): number[] => t.flatMap((x, i) => (x === f ? [i] : []));
      const r = at('--run-id');
      const g = at('--registry-root');
      return (
        r.length === 1 &&
        g.length === 1 &&
        t[(r[0] as number) + 1] === SC.run &&
        t[(g[0] as number) + 1] === REGROOT
      );
    };
    await holds(
      fc.asyncProperty(fc.array(fc.constantFrom(...groups), { maxLength: 5 }), async (gs) => {
        const toks = gs.flat();
        const k = regKit();
        const r = await k.run(runArgv(['build', ...toks], withReg()));
        if (oracle(toks)) {
          expect(r.code, r.err).toBe(0);
          expect(k.made.cap).not.toBeNull();
        } else {
          expect([r.code, r.err]).toEqual([2, USAGE]);
          expect(k.made.cap).toBeNull();
        }
      }),
      { numRuns: 60 },
    );
  });
});
