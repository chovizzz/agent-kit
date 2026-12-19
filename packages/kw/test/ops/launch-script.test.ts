import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PKG_ROOT } from '../helpers/deps.js';
import {
  LAUNCH_PS_CANDIDATES,
  LAUNCH_SHELL_CANDIDATES,
  spawnForLaunchTest,
  tmpRoot,
} from '../helpers/real-process.js';

/**
 * KW5 W8:远端启动脚本 `ops/kw-run-remote.sh`(CONTRACT §19.26-wa3)。
 * 只用运行时生成的假凭据与假样本;`--node` 指向本机 node,`--entry` 是桩(只落形状,不落凭据 / 样本原文)。
 * 断言:凭据不在桩的 argv / ps 全表 / 脚本 stdout stderr / 记录文件 / 退出后的临时目录;
 * 样本文件 0600 单链接、目录 0700;退出与信号下目录被删、子进程不成孤儿。
 */

const SCRIPT = join(PKG_ROOT, 'ops', 'kw-run-remote.sh');
const STUB = join(PKG_ROOT, 'test', 'ops', 'stub-kw.mjs');
const CRED_ENV = 'KWTEST_CRED';
const REST = ['--config', '/c.yaml', '--run-id', 'r1', '--', 'build', '--x'];
const sha = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');

type Shell = { name: string; file: string; flags: string[] };
const shells: Shell[] = (() => {
  const seen = new Set<string>();
  const r: Shell[] = [];
  for (const f of LAUNCH_SHELL_CANDIDATES) {
    if (!existsSync(f)) continue;
    const real = realpathSync(f);
    if (seen.has(real)) continue;
    seen.add(real);
    r.push({
      name: basename(f),
      file: f,
      flags: basename(real).startsWith('bash') ? ['--posix'] : [],
    });
  }
  return r;
})();
const SH: Shell = shells.find((s) => s.file === '/bin/sh') ?? (shells[0] as Shell);

type Fx = { root: string; out: string; tmpParent: string; cred: string; samples: string[] };
const roots: string[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const p of pids.splice(0)) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      /* 已退出 */
    }
  }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function mkFx(): Fx {
  const root = realpathSync(tmpRoot('kw-launch-test-'));
  roots.push(root);
  const out = join(root, 'out');
  const tmpParent = join(root, 'tmp');
  mkdirSync(out);
  mkdirSync(tmpParent, { mode: 0o700 });
  const hex = (): string => randomBytes(8).toString('hex');
  return {
    root,
    out,
    tmpParent,
    cred: `c${randomBytes(20).toString('hex')}`,
    samples: [`smp-${hex()}`, `词-${hex()}`, `smp-${hex()} ${hex()}`],
  };
}

type PayloadOver = Partial<{
  header: string;
  cred: string;
  count: string;
  lines: string[];
  tail: string;
}>;
function payload(fx: Fx, p: PayloadOver = {}): string {
  const lines = p.lines ?? fx.samples;
  return (
    [p.header ?? 'KWLAUNCH1', p.cred ?? fx.cred, p.count ?? String(lines.length), ...lines].join(
      '\n',
    ) +
    '\n' +
    (p.tail ?? '')
  );
}

function argsOf(
  fx: Fx,
  o: { node?: string; entry?: string; keyEnv?: string; tmpParent?: string; rest?: string[] } = {},
): string[] {
  return [
    '--node',
    o.node ?? process.execPath,
    '--entry',
    o.entry ?? STUB,
    '--key-env',
    o.keyEnv ?? CRED_ENV,
    '--tmp-parent',
    o.tmpParent ?? fx.tmpParent,
    '--',
    ...(o.rest ?? REST),
  ];
}

type Exit = { code: number | null; signal: string | null };
type Launched = {
  pid: number;
  stdout: () => string;
  stderr: () => string;
  /** 进程退出(不等管道关闭;孤儿持有管道时也能返回)。 */
  exitedEarly: Promise<Exit>;
  /** 进程退出且 stdout / stderr 都已读完。 */
  exited: Promise<Exit>;
  isExited: () => boolean;
  kill: (s: NodeJS.Signals) => void;
};
type LaunchOpts = {
  shell?: Shell;
  shellFlags?: string[];
  args?: string[];
  payload?: string;
  mode?: 'hang' | 'exit' | 'ignore-term';
  stubExit?: number;
  env?: Record<string, string>;
};
function launch(fx: Fx, o: LaunchOpts = {}): Launched {
  const sh = o.shell ?? SH;
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin',
    STUB_OUT: fx.out,
    STUB_MODE: o.mode ?? 'hang',
    STUB_EXIT: String(o.stubExit ?? 0),
    STUB_CRED_ENV: CRED_ENV,
    STUB_EXPECT_CRED_SHA: sha(fx.cred),
    STUB_EXPECT_SAMPLES_SHA: sha(`${fx.samples.join('\n')}\n`),
    ...o.env,
  };
  const c = spawnForLaunchTest(
    sh.file,
    [...sh.flags, ...(o.shellFlags ?? []), SCRIPT, ...(o.args ?? argsOf(fx))],
    { env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  if (c.pid !== undefined) pids.push(c.pid);
  let out = '';
  let err = '';
  let done = false;
  c.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')));
  c.stderr?.on('data', (d: Buffer) => (err += d.toString('utf8')));
  c.stdin?.on('error', () => undefined);
  c.stdin?.end(o.payload ?? payload(fx));
  const exitedEarly = new Promise<Exit>((resolve) => {
    c.on('exit', (code, signal) => {
      done = true;
      resolve({ code, signal });
    });
  });
  const exited = new Promise<Exit>((resolve) => {
    c.on('close', (code, signal) => resolve({ code, signal }));
  });
  return {
    pid: c.pid as number,
    stdout: () => out,
    stderr: () => err,
    exitedEarly,
    exited,
    isExited: () => done,
    kill: (s) => void c.kill(s),
  };
}

/**
 * 等待期限:明显短于 vitest 用例超时(20s),且一条用例内即使连续几处都踩满也不会碰到它;
 * 超期一律以断言失败(AssertionError)报告,而不是撞上 Test timed out。
 * 轮询间隔取小常量,仅用于采样,不是为了凑时间。
 */
const BOUND_MS = 5_000;
const POLL_MS = 25;

/** 有界轮询:条件在期限内成立则返回,超期以断言失败(label 说明在等什么)。 */
async function until(f: () => boolean, label: string, ms = BOUND_MS): Promise<void> {
  const t0 = Date.now();
  let ok = f();
  while (!ok && Date.now() - t0 < ms) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    ok = f();
  }
  expect(ok, label).toBe(true);
}

/** 有界等待进程退出:期限内未退出以断言失败;残留进程由 afterEach 统一 kill -KILL。 */
async function exitWithin(p: Promise<Exit>, label: string, ms = BOUND_MS): Promise<Exit> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), ms);
  });
  const ex = await Promise.race([p, timedOut]);
  clearTimeout(timer);
  expect(ex !== null, label).toBe(true);
  return ex as Exit;
}

type Rec = {
  pid: number;
  ppid: number;
  argv: string[];
  env_names: string[];
  cred_matches: boolean;
  samples?: { mode: number; nlink: number; lines: number; sha_matches: boolean; dir_mode: number };
};
async function readRecord(fx: Fx): Promise<Rec> {
  const f = join(fx.out, 'record.json');
  await until(() => existsSync(f), 'record.json 在期限内出现');
  const rec = JSON.parse(readFileSync(f, 'utf8')) as Rec;
  pids.push(rec.pid); // 断言失败时 afterEach 也清掉 kw 子进程,不留孤儿
  return rec;
}
const events = (fx: Fx): string => {
  const f = join(fx.out, 'events.log');
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
};
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function listFilesDeep(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? [p, ...listFilesDeep(p)] : [p];
  });
}
function readAllUnder(dir: string): string {
  return listFilesDeep(dir)
    .filter((p) => statSync(p).isFile())
    .map((p) => readFileSync(p, 'latin1'))
    .join('\n');
}

function psAll(): Promise<string> {
  const ps = LAUNCH_PS_CANDIDATES.find((p) => existsSync(p)) as string;
  return new Promise((resolve, reject) => {
    const c = spawnForLaunchTest(ps, ['-axww', '-o', 'pid=,args='], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    c.stdout?.on('data', (d: Buffer) => (out += d.toString('latin1')));
    c.on('error', reject);
    c.on('close', () => resolve(out));
  });
}
function procCmdlines(): string[] {
  if (!existsSync('/proc/self/cmdline')) return [];
  const r: string[] = [];
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue;
    try {
      r.push(readFileSync(`/proc/${n}/cmdline`, 'latin1'));
    } catch {
      /* 无权限或已退出 */
    }
  }
  return r;
}

function expectNoLeak(fx: Fx, ...texts: string[]): void {
  for (const t of texts) {
    expect(t).not.toContain(fx.cred);
    for (const s of fx.samples) expect(t).not.toContain(s);
  }
}

describe('ops/kw-run-remote.sh:静态', () => {
  const text = readFileSync(SCRIPT, 'utf8');
  it.each(shells)('$name -n 语法检查通过(shellcheck 缺席时的回退)', async (sh) => {
    const c = spawnForLaunchTest(sh.file, [...sh.flags, '-n', SCRIPT], { stdio: 'ignore' });
    const code = await new Promise((r) => c.on('close', r));
    expect(code).toBe(0);
  });
  it('脚本卫生:无真实主机 / 本机路径 / 邮箱 / 回显 / 跟踪 / eval;exec 恰一处;诊断只有固定短码', () => {
    expect(text).not.toMatch(/\/Users\/|\/home\/|\/root\//);
    expect(text).not.toMatch(/[\w.-]+@[\w-]+\.[a-z]{2,}/i);
    expect(text).not.toMatch(/\becho\b|\beval\b/);
    expect(text).not.toMatch(/^\s*set\s+-\w*x/m);
    expect(text.match(/^\s*exec\s/gm)).toHaveLength(1);
    const codes = [...text.matchAll(/\bdie (\w+)/g)].map((m) => m[1]);
    expect(new Set(codes)).toEqual(
      new Set([
        'bad_arg',
        'bad_header',
        'bad_key',
        'bad_count',
        'bad_sample',
        'tmp_unsafe',
        'trailing_bytes',
      ]),
    );
  });
});

describe.each(shells)('ops/kw-run-remote.sh:正例与清理($name)', (sh) => {
  it('桩收到 --samples 紧跟 leak-scan run、透传参数原样;凭据只在环境;样本 0600 单链接 / 目录 0700;ps 与输出无泄露;子进程直属脚本', async () => {
    const fx = mkFx();
    const run = launch(fx, { shell: sh, env: { HISTFILE: join(fx.root, 'hist') } });
    const rec = await readRecord(fx);
    // MUTATION-ANCHOR: M-WIRE-SH-SAMPLES-FIRST(--samples 紧跟 leak-scan run,先于透传参数)
    const sp = rec.argv[3] as string;
    expect(rec.argv).toEqual(['leak-scan', 'run', '--samples', sp, ...REST]);
    expect(dirname(dirname(sp))).toBe(fx.tmpParent);
    expect(basename(dirname(sp))).toMatch(/^kw-launch\.[A-Za-z0-9]{6}$/);
    expect(basename(sp)).toBe('samples.txt');
    expect(rec.cred_matches).toBe(true);
    expect(rec.env_names).toContain(CRED_ENV);
    // M-WIRE-SH-HISTFILE:继承来的 HISTFILE 不得进 kw 的环境
    expect(rec.env_names).not.toContain('HISTFILE');
    expect(rec.samples).toEqual({
      mode: 0o600,
      nlink: 1,
      lines: fx.samples.length,
      sha_matches: true,
      dir_mode: 0o700,
    });
    // M-WIRE-SH-EXEC:桩就是脚本的直接子进程(子 shell 内 exec)
    expect(rec.ppid).toBe(run.pid);

    // 进程表快照(含正向对照:确实看得见桩与脚本)
    const ps = await psAll();
    expect(ps).toContain(STUB);
    expect(ps).toContain(SCRIPT);
    expectNoLeak(fx, ps, ...procCmdlines());
    if (existsSync('/proc/self/environ')) {
      // 只有 kw 进程的环境带凭据(正向对照),脚本进程自己的环境不带
      expect(readFileSync(`/proc/${rec.pid}/environ`, 'latin1')).toContain(fx.cred);
      expect(readFileSync(`/proc/${run.pid}/environ`, 'latin1')).not.toContain(fx.cred);
    }

    run.kill('SIGTERM');
    const ex = await exitWithin(run.exited, '脚本在期限内退出');
    expect(ex.code).toBe(143);
    await until(() => !alive(rec.pid), 'kw 在期限内退出');
    expectNoLeak(fx, run.stdout(), run.stderr(), readAllUnder(fx.out), readAllUnder(fx.tmpParent));
    expect(readdirSync(fx.tmpParent)).toEqual([]);
  });

  it.each([
    ['SIGTERM', 143],
    ['SIGINT', 130],
    ['SIGHUP', 129],
  ] as const)('%s 打到脚本:转发 TERM 给 kw、等其退出、目录删净、退出码 %i', async (sig, code) => {
    const fx = mkFx();
    const run = launch(fx, { shell: sh });
    const rec = await readRecord(fx);
    // MUTATION-ANCHOR: M-WIRE-SH-SIGNAL-FORWARD(信号必须转给 kw,否则 kw 成孤儿)
    run.kill(sig);
    const ex = await exitWithin(run.exited, '脚本在期限内退出');
    expect(ex.code).toBe(code);
    expect(events(fx)).toContain('got SIGTERM');
    await until(() => !alive(rec.pid), 'kw 在期限内退出');
    expect(readdirSync(fx.tmpParent)).toEqual([]);
    expectNoLeak(fx, run.stdout(), run.stderr());
  });

  it.each([0, 3, 7])('kw 退出码 %i 原样返回;stdout / stderr 透传;目录删净', async (n) => {
    const fx = mkFx();
    const run = launch(fx, { shell: sh, mode: 'exit', stubExit: n });
    const ex = await exitWithin(run.exited, '脚本在期限内退出');
    // MUTATION-ANCHOR: M-WIRE-SH-WAIT-RC(退出码 = kw 的退出码)
    expect(ex.code).toBe(n);
    expect(run.stdout()).toBe('stub-out\n');
    expect(run.stderr()).toBe('stub-err\n');
    expect(readdirSync(fx.tmpParent)).toEqual([]);
    expect(await readRecord(fx)).toMatchObject({ cred_matches: true });
    expectNoLeak(fx, readAllUnder(fx.out));
  });
});

describe('ops/kw-run-remote.sh:信号细节', () => {
  it('kw 忽略 TERM:第二次信号升级为 KILL,脚本仍清理并以 143 退出', async () => {
    const fx = mkFx();
    const run = launch(fx, { mode: 'ignore-term' });
    const rec = await readRecord(fx);
    run.kill('SIGTERM');
    await until(() => events(fx).includes('got SIGTERM'), 'kw 在期限内收到 TERM');
    await new Promise((r) => setTimeout(r, 300));
    expect(run.isExited()).toBe(false);
    expect(alive(rec.pid)).toBe(true);
    run.kill('SIGTERM');
    const ex = await exitWithin(run.exited, '脚本在期限内退出');
    expect(ex.code).toBe(143);
    await until(() => !alive(rec.pid), 'kw 在期限内退出');
    expect(readdirSync(fx.tmpParent)).toEqual([]);
  });

  it('命名残余:脚本被 KILL 时无法清理(目录 0700 / 样本 0600 留下),测试自己清掉', async () => {
    const fx = mkFx();
    const run = launch(fx);
    const rec = await readRecord(fx);
    run.kill('SIGKILL');
    await exitWithin(run.exitedEarly, '被 KILL 的脚本在期限内退出');
    const left = readdirSync(fx.tmpParent);
    expect(left).toHaveLength(1);
    const dir = join(fx.tmpParent, left[0] as string);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'samples.txt')).mode & 0o777).toBe(0o600);
    process.kill(rec.pid, 'SIGKILL');
    await until(() => !alive(rec.pid), 'kw 在期限内被 KILL');
  });
});

describe('ops/kw-run-remote.sh:负例(任一校验失败:退出 64、固定短码、桩零启动、无残余、不回显输入)', () => {
  type Case = {
    name: string;
    code: string;
    over?: PayloadOver;
    raw?: string;
    args?: (fx: Fx) => string[];
    prep?: (fx: Fx) => void;
    flags?: string[];
  };
  const longLine = 'x'.repeat(4097);
  const cases: Case[] = [
    { name: '空 payload', code: 'bad_header', raw: '' },
    { name: '错头', code: 'bad_header', over: { header: 'KWLAUNCH2' } },
    { name: '只有头', code: 'bad_key', raw: 'KWLAUNCH1\n' },
    { name: '空凭据', code: 'bad_key', over: { cred: '' } },
    { name: '凭据含空格', code: 'bad_key', over: { cred: 'abcd efgh1234' } },
    { name: '凭据含制表符', code: 'bad_key', over: { cred: 'abcd\tefgh1234' } },
    { name: '凭据含控制字符', code: 'bad_key', over: { cred: 'abcdefgh\u00011234' } },
    { name: '凭据含非 ASCII', code: 'bad_key', over: { cred: 'abcdefgh\u00e91234' } },
    { name: '凭据过短(7)', code: 'bad_key', over: { cred: 'abcdefg' } },
    { name: '凭据过长(4097)', code: 'bad_key', over: { cred: longLine } },
    { name: '行数非数字', code: 'bad_count', over: { count: 'x' } },
    { name: '行数 0', code: 'bad_count', over: { count: '0' } },
    { name: '行数前导零', code: 'bad_count', over: { count: '01' } },
    { name: '行数负', code: 'bad_count', over: { count: '-1' } },
    { name: '行数空', code: 'bad_count', over: { count: '' } },
    { name: '行数超限', code: 'bad_count', over: { count: '10001' } },
    { name: '行数多于实际行', code: 'bad_count', over: { count: '4' } },
    { name: '多余尾行', code: 'trailing_bytes', over: { tail: 'extra\n' } },
    { name: '尾部无换行的残字节', code: 'trailing_bytes', over: { tail: 'x' } },
    { name: '尾部空行', code: 'trailing_bytes', over: { tail: '\n' } },
    { name: '样本空行', code: 'bad_sample', over: { lines: ['aaaa-bbbb', '', 'cccc-dddd'] } },
    { name: '样本全空白', code: 'bad_sample', over: { lines: ['aaaa-bbbb', '   '] } },
    { name: '样本含控制字符', code: 'bad_sample', over: { lines: ['aaaa\u0007bbbb'] } },
    { name: '样本过长', code: 'bad_sample', over: { lines: [longLine] } },
    ...[
      'lower',
      'A',
      '1ABC',
      'PATH',
      'HOME',
      'LC_ALL',
      'IFS',
      'KW_X',
      'NODE_OPTIONS',
      'LD_PRELOAD',
    ].map((k): Case => ({
      name: `--key-env ${k}`,
      code: 'bad_arg',
      args: (fx) => argsOf(fx, { keyEnv: k }),
    })),
    {
      name: '--key-env 过长(65)',
      code: 'bad_arg',
      args: (fx) => argsOf(fx, { keyEnv: `A${'B'.repeat(64)}` }),
    },
    {
      name: '-- 之前混入 --samples',
      code: 'bad_arg',
      args: (fx) => argsOf(fx, { rest: ['--samples', '/x.txt', ...REST] }),
    },
    {
      name: '-- 之前混入 --samples=',
      code: 'bad_arg',
      args: (fx) => argsOf(fx, { rest: ['--samples=/x.txt', ...REST] }),
    },
    { name: '缺 --', code: 'bad_arg', args: (fx) => argsOf(fx).slice(0, 8) },
    {
      name: '--tmp-parent 相对路径',
      code: 'bad_arg',
      args: (fx) => argsOf(fx, { tmpParent: 'rel/dir' }),
    },
    {
      name: '--tmp-parent 不存在',
      code: 'bad_arg',
      args: (fx) => argsOf(fx, { tmpParent: join(fx.root, 'nope') }),
    },
    {
      name: '--tmp-parent 含 ..',
      code: 'bad_arg',
      args: (fx) => argsOf(fx, { tmpParent: `${fx.tmpParent}/../tmp` }),
    },
    { name: '--node 相对路径', code: 'bad_arg', args: (fx) => argsOf(fx, { node: 'node' }) },
    {
      name: '--entry 不存在',
      code: 'bad_arg',
      args: (fx) => argsOf(fx, { entry: join(fx.root, 'none.mjs') }),
    },
    { name: '缺 --node', code: 'bad_arg', args: (fx) => argsOf(fx).slice(2) },
    {
      name: '重复 --node',
      code: 'bad_arg',
      args: (fx) => ['--node', process.execPath, ...argsOf(fx)],
    },
    { name: '未知选项', code: 'bad_arg', args: (fx) => ['--bogus', 'x', ...argsOf(fx)] },
    { name: '继承 xtrace(sh -x)', code: 'bad_arg', flags: ['-x'] },
    {
      name: '--tmp-parent 在 git 树内',
      code: 'tmp_unsafe',
      prep: (fx) => {
        mkdirSync(join(fx.root, 'repo', '.git'), { recursive: true });
        mkdirSync(join(fx.root, 'repo', 'sub'));
      },
      args: (fx) => argsOf(fx, { tmpParent: join(fx.root, 'repo', 'sub') }),
    },
  ];

  it.each(cases)('$name -> $code', async (c) => {
    const fx = mkFx();
    c.prep?.(fx);
    const run = launch(fx, {
      mode: 'exit',
      ...(c.flags === undefined ? {} : { shellFlags: c.flags }),
      ...(c.args === undefined ? {} : { args: c.args(fx) }),
      payload: c.raw ?? payload(fx, c.over),
    });
    const ex = await exitWithin(run.exited, '脚本在期限内退出');
    // MUTATION-ANCHOR: M-WIRE-SH-ECHO-INPUT(诊断只有固定短码,不回显任何输入)
    expect(ex.code).toBe(64);
    if (c.flags === undefined) expect(run.stderr()).toBe(`kw-run-remote: ${c.code}\n`);
    else expect(run.stderr()).toContain(`kw-run-remote: ${c.code}`);
    expect(run.stdout()).toBe('');
    expect(existsSync(join(fx.out, 'record.json'))).toBe(false);
    expectNoLeak(fx, run.stderr(), run.stdout());
    for (const d of [fx.tmpParent, join(fx.root, 'repo', 'sub')])
      if (existsSync(d)) expect(readdirSync(d)).toEqual([]);
  });
});
