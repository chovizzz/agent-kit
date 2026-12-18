import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCapturePort } from '../../src/adapters/capture-spawn.js';
import { createWorktreeWatch } from '../../src/leakscan/worktree-watch.js';
import { runSealed, verifySealed, type RunSealedInput } from '../../src/leakscan/runner.js';
import { settled } from '../helpers/settled.js';
import { transpileClosure } from '../helpers/real-process.js';
import {
  CHILD_SCRIPT,
  dropCapWorld,
  FAST_LIMITS,
  makeCapWorld,
  newTap,
  tappedSpawn,
  type CapWorld,
  type ChildMode,
} from './cap-env.js';
import { ENDPOINT, SAMPLE_A } from './env.js';
import { FakeFactory, SYNTH_VAL, seqIds } from './sc-env.js';
import { reasonOf } from './seal-env.js';

/**
 * 真实链路:真捕获适配器 + 真启动助手 + 真子进程(目标子命令与探针都是真 node 进程)+ 真 `NodeFs` / `PathGuard`。
 * 只有工作树的递归监视换成安静的假工厂(真监视的行为由 c1 的 worktree-watch / capture-attempt 用例覆盖,
 * 新建目录上的迟到事件会让「干净」路径不稳定)。探针子进程的三种坏法(漏写 / 串线 / 自己失败)用同样走真捕获路径的小脚本。
 */
let w: CapWorld;
let words: string;
let probeOk: string;
const bad: Record<'drop' | 'cross' | 'fail', string> = { drop: '', cross: '', fail: '' };
let seq = 0;

const PROBE_COMMON = [
  "import { writeFileSync, writeSync } from 'node:fs';",
  'const e = process.env;',
  'const dirs = [',
  "  ['KW_CAPTURE_LOGS', 'KW_PROBE_LOGS'],",
  "  ['KW_CAPTURE_ERROR_OUTPUT', 'KW_PROBE_ERROR_OUTPUT'],",
  "  ['KW_CAPTURE_BATCH_ARTIFACTS', 'KW_PROBE_BATCH_ARTIFACTS'],",
  "  ['KW_CAPTURE_PR_DRAFT', 'KW_PROBE_PR_DRAFT'],",
  '];',
  "for (const [d, m] of dirs) writeFileSync(e[d] + '/probe.txt', e[m] + '\\n', { flag: 'wx' });",
];

beforeAll(() => {
  w = makeCapWorld();
  probeOk = join(
    transpileClosure(join(w.tmp, 'p'), 'adapters/capture-probe.ts'),
    'adapters',
    'capture-probe.js',
  );
  const dir = join(w.tmp, 'words');
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  words = join(dir, 'samples.txt');
  writeFileSync(words, `${SAMPLE_A}\n`, { mode: 0o600 });
  chmodSync(words, 0o600);
  const mk = (name: keyof typeof bad, body: string[]): void => {
    bad[name] = join(w.tmp, `probe-${name}.mjs`);
    writeFileSync(bad[name], [...PROBE_COMMON, ...body].join('\n'));
  };
  // stdout 的标记不写(捕获被关掉 / 指向别处)
  mk('drop', ["writeSync(2, e.KW_PROBE_PROC_STDERR + '\\n');"]);
  // stdout 的标记写进了 stderr(串线)
  mk('cross', [
    "writeSync(2, e.KW_PROBE_PROC_STDOUT + '\\n');",
    "writeSync(2, e.KW_PROBE_PROC_STDERR + '\\n');",
  ]);
  mk('fail', ['process.exit(1);']);
});
afterAll(() => dropCapWorld(w));

function inputOf(
  mode: ChildMode,
  env: Record<string, string> = {},
  over: Partial<RunSealedInput> = {},
): RunSealedInput {
  const n = ++seq;
  return {
    run_location: 'local',
    run_id: `real-${n}`,
    fs: w.fs,
    guard: w.guard,
    uid: w.uid,
    clock: { now: () => new Date() },
    ids: seqIds(0x10000 * n),
    keySource: () => SYNTH_VAL,
    endpoint: ENDPOINT,
    samplesPath: words,
    capture_root: w.cap,
    control_root: w.control,
    tool_worktree: w.repo,
    data_dir: w.data,
    storage_root: w.store,
    external_out: w.out,
    child: {
      file: process.execPath,
      args: [CHILD_SCRIPT, JSON.stringify(mode)],
      cwd: w.work,
      env,
    },
    node: process.execPath,
    probe_entry: probeOk,
    signal: new AbortController().signal,
    makeCapture: (verifyRoot) =>
      createCapturePort({
        fs: w.fs,
        spawn: tappedSpawn(newTap()),
        uid: w.uid,
        helperPath: w.helperPath,
        verifyRoot,
        limits: FAST_LIMITS,
      }),
    watch: createWorktreeWatch({ fs: w.fs, factory: new FakeFactory() }),
    ...over,
  };
}
const ctrl = (): string[] => readdirSync(w.control).sort();
const probes = (): string[] => readdirSync(w.cap).filter((n) => n.startsWith('probe-'));
const probeFiles = (): string[] =>
  [w.data, w.store, w.out].flatMap((d) => readdirSync(d).filter((n) => n.startsWith('.kw-probe-')));

describe('真实采集 + 真子进程 + 植入自测', () => {
  it('⑬ 干净运行 -> passed;verify 通过;探针运行目录与生产根探针文件都已清除;子命令的输出落在对应采集根', async () => {
    const before = ctrl().length;
    const inp = inputOf({
      stdout: 'build ok\n',
      stderr: 'warn\n',
      dirs: { KW_CAPTURE_LOGS: 'log line', KW_CAPTURE_PR_DRAFT: 'draft' },
    });
    const r = await settled(runSealed(inp));
    expect(r.ok && r.value.outcome, JSON.stringify(r.ok ? r.value : r.detail)).toBe('passed');
    if (!r.ok || r.value.outcome !== 'passed') return;
    expect(r.value.child_exit_code).toBe(0);
    expect(ctrl()).toHaveLength(before + 1);
    expect(probes()).toEqual([]);
    expect(probeFiles()).toEqual([]);
    const v = await settled(
      verifySealed({
        fs: w.fs,
        guard: w.guard,
        uid: w.uid,
        control_root: w.control,
        run_id: r.value.run_id,
        seal_id: r.value.seal_id,
      }),
    );
    expect(v.ok && v.value.pass_sha256).toBe(r.value.pass_sha256);
    // 子命令的输出确实落在本次运行的对应采集根里(先断言存在,再取内容)
    const runDir = join(w.cap, r.value.run_id);
    expect(existsSync(runDir)).toBe(true);
    for (const [rel, want] of [
      ['stdout.cap', 'build ok\n'],
      ['stderr.cap', 'warn\n'],
      ['logs/note.txt', 'log line'],
      ['pr_draft/note.txt', 'draft'],
    ] as const) {
      const f = join(runDir, rel);
      expect(existsSync(f), rel).toBe(true);
      expect(readFileSync(f, 'utf8'), rel).toBe(want);
    }
  });

  it('子命令非零退出:PASS 仍成立,退出码原样登记', async () => {
    const r = await settled(runSealed(inputOf({ exit: 3 })));
    expect(r.ok && r.value.outcome).toBe('passed');
    expect(r.ok && r.value.outcome === 'passed' && r.value.child_exit_code).toBe(3);
  });

  it('⑬ 子进程输出含合成密钥(环境变量回显到 stdout)-> HIT(proc_stdout),控制目录没有新增条目', async () => {
    const before = ctrl();
    const r = await settled(runSealed(inputOf({ echoEnv: 'KW_T_VAL' }, { KW_T_VAL: SYNTH_VAL })));
    expect(r.ok && r.value.outcome).toBe('hit');
    if (!r.ok || r.value.outcome !== 'hit') return;
    expect([...new Set(r.value.hits.map((h) => h.channel_id))]).toEqual(['proc_stdout']);
    expect(JSON.stringify(r.value)).not.toContain(SYNTH_VAL);
    expect(ctrl()).toEqual(before);
    // 探针与生产根探针文件在命中时同样已清除
    expect(probes()).toEqual([]);
    expect(probeFiles()).toEqual([]);
  });

  it('⑮ remote:unsupported_location,捕获根与控制目录零变化', async () => {
    const c0 = ctrl();
    const p0 = readdirSync(w.cap).sort();
    const r = await settled(runSealed(inputOf({}, {}, { run_location: 'remote' })));
    expect(reasonOf(r)).toBe('unsupported_location');
    expect(ctrl()).toEqual(c0);
    expect(readdirSync(w.cap).sort()).toEqual(p0);
  });

  it.each([
    ['drop', 'missed'],
    ['cross', 'crossed'],
    ['fail', 'probe'],
  ] as const)(
    '⑨⑩ 真捕获路径上的探针坏法 %s -> selftest_failed{%s};探针已清除,控制目录零写入',
    async (kind, detail) => {
      const before = ctrl();
      const r = await settled(runSealed(inputOf({}, {}, { probe_entry: bad[kind] })));
      expect(r.ok ? undefined : r.detail).toEqual({ reason: 'selftest_failed', detail });
      expect(ctrl()).toEqual(before);
      expect(probes()).toEqual([]);
      expect(probeFiles()).toEqual([]);
    },
  );
});
