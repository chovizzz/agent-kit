import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encodeHelperConfig, parseReport } from '../../src/adapters/capture-protocol.js';
import { captureReceipts, launchCapture } from '../../src/leakscan/capture-map.js';
import { scanSurfaces } from '../../src/leakscan/scan.js';
import { loadWordSources } from '../../src/leakscan/words.js';
import {
  CAPTURE_CHANNELS,
  CaptureFailedError,
  type CaptureChannelId,
  type CaptureSession,
} from '../../src/ports/capture.js';
import { sha256Hex } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { spawnNodeForCapture } from '../helpers/real-process.js';
import {
  CHILD_SCRIPT,
  dropCapWorld,
  fingerprint,
  makeCapWorld,
  mkPrivate,
  newTap,
  portOf,
  readText,
  reqOf,
  type CapWorld,
} from './cap-env.js';
import { ENDPOINT, PROBE, SAMPLE_A, synth } from './env.js';

/**
 * S5.5-c1 真实采集:真助手进程、真实文件系统(`NodeFs` / `PathGuard`)、真子进程(只启动 node)。
 * 路径与内容都在临时目录里,密钥是运行时拼装的合成值,不联网。
 */
let w: CapWorld;
beforeAll(() => {
  w = makeCapWorld();
});
afterAll(() => dropCapWorld(w));

let seq = 0;
const rid = (p: string): string => `${p}-${(++seq).toString(36)}`;
const PAYLOAD = `kwcap${synth('cap-payload', 16)}`;
const DIR_TABLE = [
  ['KW_CAPTURE_LOGS', 'logs'],
  ['KW_CAPTURE_ERROR_OUTPUT', 'error_output'],
  ['KW_CAPTURE_BATCH_ARTIFACTS', 'batch_artifacts'],
  ['KW_CAPTURE_PR_DRAFT', 'pr_draft'],
] as const;

async function ok(p: ReturnType<typeof portOf>, req: ReturnType<typeof reqOf>) {
  const r = await p.launch(req);
  expect(r.kind, JSON.stringify(r)).toBe('ok');
  if (r.kind !== 'ok') throw new Error('launch did not succeed');
  return r.session;
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code !== 'ESRCH';
  }
};
const modeOf = (p: string): number => statSync(p).mode & 0o777;

describe('S5.5-c1 采集:内容落点与凭据', () => {
  it('③ 子进程写 stdout / stderr / 4 个目录:内容落在各自的根;6 个 capture_id 互异;权限位与根摘要正确', async () => {
    const id = rid('t3');
    const dirs = Object.fromEntries(DIR_TABLE.map(([k]) => [k, `D-${k}`]));
    const tap = newTap();
    const s = await ok(
      portOf(w, { tap }),
      reqOf(w, id, { stdout: 'OUT-1', stderr: 'ERR-1', dirs }),
    );
    expect(s.roots.proc_stdout).toBe(join(w.cap, id, 'stdout.cap'));
    expect(readText(s.roots.proc_stdout)).toBe('OUT-1');
    expect(readText(s.roots.proc_stderr)).toBe('ERR-1');
    for (const [k, ch] of DIR_TABLE) {
      expect(readText(join(s.roots[ch], 'note.txt')), ch).toBe(`D-${k}`);
      expect(modeOf(s.roots[ch]), ch).toBe(0o700);
    }
    expect(modeOf(s.roots.proc_stdout)).toBe(0o600);
    expect(modeOf(s.roots.proc_stderr)).toBe(0o600);
    expect(readdirSync(join(w.cap, id)).sort()).toEqual([
      'batch_artifacts',
      'error_output',
      'logs',
      'pr_draft',
      'stderr.cap',
      'stdout.cap',
    ]);
    const rc = await s.receipts();
    expect(Object.keys(rc).sort()).toEqual([...CAPTURE_CHANNELS].sort());
    expect(new Set(Object.values(rc).map((r) => r.capture_id)).size).toBe(6);
    for (const ch of CAPTURE_CHANNELS) {
      expect(rc[ch].channel_id).toBe(ch);
      expect(rc[ch].closed).toBe(true);
      expect(rc[ch].root_sha256).toBe(sha256Hex(s.roots[ch]));
      expect(rc[ch].capture_id).toMatch(/^[0-9a-f]{64}$/);
    }
    // 凭据稳定:同一会话再取一次相同
    expect(await s.receipts()).toEqual(rc);
    expect(s.outcome).toEqual({ exit_code: 0, signal: null });
    expect(await s.groupAlive()).toBe(false);
    // 助手报告行:固定字段、不含路径
    const line = tap.reports.join('');
    expect(parseReport(line)).not.toBeNull();
    expect(line).not.toContain(w.cap);
    expect(line).not.toContain('/');
  });

  it('子进程非零退出不是采集失败:退出码原样带出,产物仍可取凭据', async () => {
    const id = rid('t3x');
    const s = await ok(portOf(w), reqOf(w, id, { stderr: 'boom', exit: 7 }));
    expect(s.outcome).toEqual({ exit_code: 7, signal: null });
    expect(readText(s.roots.proc_stderr)).toBe('boom');
    await expect(s.receipts()).resolves.toBeDefined();
  });

  it('两次采集的 capture_id 互不相同;随机成分固定时 6 个频道仍互异(频道名进摘要)', async () => {
    const fixed = (): string => 'a'.repeat(32);
    const a = await ok(portOf(w, { random: fixed }), reqOf(w, rid('idf')));
    const b = await ok(portOf(w), reqOf(w, rid('idg')));
    const ra = Object.values(await a.receipts()).map((r) => r.capture_id);
    const rb = Object.values(await b.receipts()).map((r) => r.capture_id);
    expect(new Set(ra).size).toBe(6);
    expect(ra.filter((x) => rb.includes(x))).toEqual([]);
  });

  it('随机成分不是 32 位十六进制 -> failed(不签发)', async () => {
    const r = await portOf(w, { random: () => 'zz' }).launch(reqOf(w, rid('rnd')));
    expect(r).toEqual({ kind: 'failed' });
  });

  it('属性:任意内容 / 任意目录频道子集 -> 内容逐字节落在对应根,6 个 capture_id 恒互异', async () => {
    await holds(
      fc.asyncProperty(
        fc.string({ maxLength: 40 }),
        fc.string({ maxLength: 40 }),
        fc.subarray([...DIR_TABLE], { minLength: 0, maxLength: 4 }),
        async (out, err, picked) => {
          const dirs = Object.fromEntries(picked.map(([k]) => [k, `v:${out}`]));
          const s = await ok(portOf(w), reqOf(w, rid('pp'), { stdout: out, stderr: err, dirs }));
          expect(readText(s.roots.proc_stdout)).toBe(out);
          expect(readText(s.roots.proc_stderr)).toBe(err);
          for (const [k, ch] of DIR_TABLE)
            expect(existsSync(join(s.roots[ch], 'note.txt')), k).toBe(
              picked.some(([x]) => x === k),
            );
          const ids = Object.values(await s.receipts()).map((r) => r.capture_id);
          expect(new Set(ids).size).toBe(6);
        },
      ),
      { numRuns: 6, endOnFailure: true },
    );
  }, 90_000);
});

describe('S5.5-c1 采集:启动前拒绝与相对创建', () => {
  it('运行目录已存在 -> refused(O_EXCL 式独占):原有内容不动,助手未启动', async () => {
    const id = rid('ex');
    const dir = join(w.cap, id);
    mkPrivate(dir);
    writeFileSync(join(dir, 'keep.txt'), 'KEEP');
    const tap = newTap();
    expect(await portOf(w, { tap }).launch(reqOf(w, id))).toEqual({ kind: 'refused' });
    expect(tap.calls).toHaveLength(0);
    expect(readdirSync(dir)).toEqual(['keep.txt']);
    expect(readText(join(dir, 'keep.txt'))).toBe('KEEP');
  });

  /** 直接起助手(绕过主进程核验):用来验证助手自己的相对创建与复核。 */
  async function runHelper(
    id: string,
    pre: (dir: string) => void,
    over: Partial<Parameters<typeof encodeHelperConfig>[0]> = {},
    flag?: string,
    preload?: string,
  ) {
    const dir = join(w.cap, id);
    mkPrivate(dir);
    pre(dir);
    const st = statSync(dir, { bigint: true });
    const cfg = {
      v: 1 as const,
      run_id: id,
      run_dir: dir,
      run_dev: st.dev.toString(),
      run_ino: st.ino.toString(),
      expect_real: dir,
      tool_repo_root: w.repo,
      child_file: process.execPath,
      child_args: [CHILD_SCRIPT, JSON.stringify({ flag, stdout: 'X' })],
      child_cwd: w.work,
      group_wait_ms: 3000,
      kill_wait_ms: 3000,
      ...over,
    };
    return await new Promise<{ line: string; names: string[] }>((resolve) => {
      const c = spawnNodeForCapture(
        process.execPath,
        [
          ...(preload === undefined ? [] : ['--require', preload]),
          w.helperPath,
          encodeHelperConfig(cfg),
        ],
        {
          cwd: '/',
          env: {},
          stdio: ['pipe', 'pipe', 'ignore'],
        },
      );
      let line = '';
      c.stdout?.on('data', (b: Buffer) => (line += b.toString('utf8')));
      c.on('close', () => resolve({ line, names: readdirSync(dir).sort() }));
    });
  }

  it('② 采集文件已存在(普通文件)-> 助手拒绝(O_EXCL),原内容不动,子进程未启动', async () => {
    const flag = join(w.work, 'flag-ex1');
    const r = await runHelper('hx1', (d) => writeFileSync(join(d, 'stdout.cap'), 'KEEP'), {}, flag);
    expect(parseReport(r.line)).toEqual({
      v: 1,
      ok: false,
      reason: 'launch_refused',
      group_gone: true,
    });
    expect(readText(join(w.cap, 'hx1', 'stdout.cap'))).toBe('KEEP');
    expect(existsSync(flag)).toBe(false);
  });

  it('② 预置的采集文件权限位恰为 0600(模式复核挡不住,只有 O_EXCL 能拒)-> 助手拒绝,原内容不动,子进程未启动', async () => {
    for (const [id, name] of [
      ['hx3', 'stdout.cap'],
      ['hx4', 'stderr.cap'],
    ] as const) {
      const flag = join(w.work, `flag-${id}`);
      const r = await runHelper(
        id,
        (d) => {
          const f = join(d, name);
          writeFileSync(f, 'KEEP', { mode: 0o600 });
          chmodSync(f, 0o600);
        },
        {},
        flag,
      );
      expect(parseReport(r.line), name).toEqual({
        v: 1,
        ok: false,
        reason: 'launch_refused',
        group_gone: true,
      });
      expect(readText(join(w.cap, id, name)), name).toBe('KEEP');
      expect(existsSync(flag), name).toBe(false);
    }
  });

  it('助手建好目录后复核类型与权限位:umask 使目录不是 0700 -> launch_refused,子进程未启动;对照:同一预加载下 umask 不影响时(0000)成功', async () => {
    const pre = (mask: string): string => {
      const f = join(w.tmp, `umask-${mask}.cjs`);
      writeFileSync(f, `process.umask(0o${mask});\n`);
      return f;
    };
    const flag = join(w.work, 'flag-um1');
    const r = await runHelper('hum1', () => undefined, {}, flag, pre('100'));
    expect(parseReport(r.line)).toEqual({
      v: 1,
      ok: false,
      reason: 'launch_refused',
      group_gone: true,
    });
    expect(existsSync(flag)).toBe(false);
    const good = await runHelper('hum2', () => undefined, {}, undefined, pre('000'));
    expect(parseReport(good.line)?.ok).toBe(true);
  });

  it('② 采集文件位置上是符号链接 -> 助手拒绝(O_NOFOLLOW|O_EXCL),被指向的文件不动', async () => {
    const outside = join(w.tmp, 'outside.txt');
    writeFileSync(outside, 'OUTSIDE');
    const flag = join(w.work, 'flag-ex2');
    const r = await runHelper('hx2', (d) => symlinkSync(outside, join(d, 'stderr.cap')), {}, flag);
    expect(parseReport(r.line)?.ok).toBe(false);
    expect(readText(outside)).toBe('OUTSIDE');
    expect(existsSync(flag)).toBe(false);
  });

  it('助手自检:身份不符 / realpath 不符 / 运行目录与工具仓库互含 -> 拒绝,且什么都没创建;对照:正常配置成功', async () => {
    const mk = (n: string, over: object) => runHelper(n, () => undefined, over);
    const refused = { v: 1, ok: false, reason: 'launch_refused', group_gone: true };
    const a = await mk('hc1', { run_ino: '1' });
    expect([parseReport(a.line), a.names]).toEqual([refused, []]);
    const b = await mk('hc2', { expect_real: join(w.cap, 'other') });
    expect([parseReport(b.line), b.names]).toEqual([refused, []]);
    const c = await mk('hc3', { tool_repo_root: w.cap });
    expect([parseReport(c.line), c.names]).toEqual([refused, []]);
    const d = await mk('hc4', { tool_repo_root: join(w.cap, 'hc4') });
    expect([parseReport(d.line), d.names]).toEqual([refused, []]);
    const e = await mk('hc6', { run_id: 'zzz' });
    expect([parseReport(e.line), e.names]).toEqual([refused, []]);
    const good = await mk('hc5', {});
    expect(parseReport(good.line)?.ok).toBe(true);
    expect(good.names).toHaveLength(6);
  });

  it('① 预检后把运行目录换成指向别处的符号链接 -> refused;子进程未启动;被指向的目录与原目录都没被写入;工具仓库零新增', async () => {
    const id = rid('sw');
    const run = join(w.cap, id);
    const decoy = mkPrivate(join(w.tmp, `decoy-${id}`));
    const flag = join(w.work, `flag-${id}`);
    const repoBefore = await fingerprint(w, w.repo);
    const tap = newTap();
    const port = portOf(w, {
      tap,
      before: () => {
        renameSync(run, `${run}.moved`);
        symlinkSync(decoy, run);
      },
    });
    expect(await port.launch(reqOf(w, id, { flag, stdout: 'X' }))).toEqual({ kind: 'refused' });
    expect(tap.calls).toHaveLength(1); // 助手起了,子进程没有
    expect(existsSync(flag)).toBe(false);
    expect(readdirSync(decoy)).toEqual([]);
    expect(readdirSync(`${run}.moved`)).toEqual([]);
    expect(await fingerprint(w, w.repo)).toBe(repoBefore);
  });

  it('① 预检后把祖先目录换成链接(同名目录里已备好诱饵)-> refused;诱饵与原目录都没被写入', async () => {
    const id = rid('an');
    const anc = mkPrivate(join(w.tmp, `anc-${id}`));
    const capB = mkPrivate(join(anc, 'cap'));
    const decoyAnc = join(w.tmp, `decoyanc-${id}`);
    mkPrivate(join(decoyAnc, 'cap', id));
    const flag = join(w.work, `flag-${id}`);
    const tap = newTap();
    const port = portOf(w, {
      tap,
      before: () => {
        renameSync(anc, `${anc}.aside`);
        symlinkSync(decoyAnc, anc);
      },
    });
    const r = await port.launch(reqOf(w, id, { flag }, { capture_root: capB }));
    expect(r).toEqual({ kind: 'refused' });
    expect(existsSync(flag)).toBe(false);
    expect(readdirSync(join(decoyAnc, 'cap', id))).toEqual([]);
    expect(readdirSync(join(`${anc}.aside`, 'cap', id))).toEqual([]);
  });

  it('① 预检后把运行目录对象移进工具仓库(原位置留链接)-> refused;移入的目录保持为空;子进程未启动', async () => {
    const id = rid('mv');
    const run = join(w.cap, id);
    const moved = join(w.repo, `moved-${id}`);
    const flag = join(w.work, `flag-${id}`);
    const repoBefore = await fingerprint(w, w.repo);
    const tap = newTap();
    const port = portOf(w, {
      tap,
      before: () => {
        renameSync(run, moved);
        symlinkSync(moved, run);
      },
    });
    try {
      expect(await port.launch(reqOf(w, id, { flag, stdout: 'X' }))).toEqual({ kind: 'refused' });
      expect(readdirSync(moved)).toEqual([]);
      expect(existsSync(flag)).toBe(false);
    } finally {
      rmSync(moved, { recursive: true, force: true });
      rmSync(run, { force: true });
    }
    expect(await fingerprint(w, w.repo)).toBe(repoBefore);
  });

  it('捕获根核验(在任何写入之前):工具仓库内 / git 树内 / 权限 0755 / 含面根 / 在数据面内 / 就是控制根 / 链接别名 / 不存在 -> refused,零写入,助手未启动', async () => {
    const wide = mkPrivate(join(w.tmp, 'wide'));
    chmodSync(wide, 0o755);
    const gt = mkPrivate(join(w.tmp, 'gt'));
    mkdirSync(join(gt, '.git'));
    const alias = join(w.tmp, 'alias');
    symlinkSync(w.cap, alias);
    const cases: Array<[string, string]> = [
      ['in_repo', mkPrivate(join(w.repo, 'capin'))],
      ['in_git', mkPrivate(join(gt, 'cap'))],
      ['wide', wide],
      ['contains_faces', w.tmp],
      ['in_data', mkPrivate(join(w.data, 'sub'))],
      ['is_control', w.control],
      ['alias', alias],
      ['missing', join(w.tmp, 'nope')],
    ];
    const repoBefore = await fingerprint(w, w.repo);
    const dataBefore = await fingerprint(w, w.data);
    try {
      for (const [name, root] of cases) {
        const id = rid('vr');
        const tap = newTap();
        const r = await portOf(w, { tap }).launch(reqOf(w, id, {}, { capture_root: root }));
        expect(r, name).toEqual({ kind: 'refused' });
        expect(tap.calls, name).toHaveLength(0);
        expect(existsSync(join(root, id)), name).toBe(false);
      }
      expect(await fingerprint(w, w.repo)).toBe(repoBefore);
      expect(await fingerprint(w, w.data)).toBe(dataBefore);
    } finally {
      rmSync(join(w.repo, 'capin'), { recursive: true, force: true });
      rmSync(join(w.data, 'sub'), { recursive: true, force: true });
    }
  });

  it('调用方 env 含 KW_CAPTURE_* 四个名字之一 -> refused(不静默覆盖),零写入', async () => {
    for (const [name] of DIR_TABLE) {
      const id = rid('ev');
      const tap = newTap();
      const r = await portOf(w, { tap }).launch(reqOf(w, id, {}, { env: { [name]: '/x' } }));
      expect(r, name).toEqual({ kind: 'refused' });
      expect(tap.calls).toHaveLength(0);
      expect(existsSync(join(w.cap, id))).toBe(false);
    }
    // 对照:同前缀的其它名字不是保留名
    const ok1 = await ok(portOf(w), reqOf(w, rid('ev'), {}, { env: { KW_CAPTURE_OTHER: '1' } }));
    expect(ok1.outcome.exit_code).toBe(0);
  });

  it('入参形状不符 -> refused,零写入:run_id / 相对路径 / 非字符串 env 与参数 / 缺信号', async () => {
    const before = readdirSync(w.cap).sort();
    const base = reqOf(w, 'shape-ok');
    const variants: Array<[string, unknown]> = [
      ['run_id upper', { ...base, run_id: 'Bad' }],
      ['run_id slash', { ...base, run_id: 'a/b' }],
      ['run_id dotdot', { ...base, run_id: '..' }],
      ['run_id long', { ...base, run_id: 'a'.repeat(65) }],
      ['capture_root rel', { ...base, capture_root: 'cap' }],
      ['tool_repo rel', { ...base, tool_repo_root: 'repo' }],
      ['cwd rel', { ...base, child: { ...base.child, cwd: 'w' } }],
      ['file empty', { ...base, child: { ...base.child, file: '' } }],
      ['arg non-string', { ...base, child: { ...base.child, args: ['a', 1] } }],
      ['env non-string', { ...base, child: { ...base.child, env: { A: 1 } } }],
      ['env nul', { ...base, child: { ...base.child, env: { A: 'x\0y' } } }],
      ['env eq key', { ...base, child: { ...base.child, env: { 'A=B': 'x' } } }],
      ['no signal', { ...base, signal: undefined }],
      ['null child', { ...base, child: null }],
    ];
    const tap = newTap();
    for (const [name, v] of variants) {
      const r = await portOf(w, { tap }).launch(v as ReturnType<typeof reqOf>);
      expect(r, name).toEqual({ kind: 'refused' });
    }
    expect(tap.calls).toHaveLength(0);
    expect(readdirSync(w.cap).sort()).toEqual(before);
  });
});

describe('S5.5-c1 采集:进程组与中止', () => {
  it('④ 孙进程在组等待上限之后仍存活 -> failed(整组被 SIGKILL),不签发回执,孙进程已死', async () => {
    const id = rid('gk');
    const r = await portOf(w, { limits: { group_wait_ms: 300 } }).launch(
      reqOf(w, id, { grandchild: { ms: 60_000, text: 'LATE' } }),
    );
    expect(r).toEqual({ kind: 'failed' });
    const out = readText(join(w.cap, id, 'stdout.cap'));
    const pid = Number(/^GC:(\d+)\n/.exec(out)?.[1]);
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(out).not.toContain('LATE');
  });

  it('④ 孙进程在上限内退出 -> 正常签发(孙进程的晚到写入也在文件里)', async () => {
    const id = rid('gok');
    const s = await ok(portOf(w), reqOf(w, id, { grandchild: { ms: 150, text: 'LATE' } }));
    expect(readText(s.roots.proc_stdout)).toMatch(/^GC:\d+\nLATE$/);
    expect(await s.groupAlive()).toBe(false);
    await expect(s.receipts()).resolves.toBeDefined();
  });

  it('⑤ 合成密钥在子进程 env、子进程非零退出:主进程的结果 / 助手报告行 / 助手参数都不含密钥(对照:密钥确实进了子进程,出现在它自己的捕获文件里)', async () => {
    const id = rid('sx');
    const tap = newTap();
    const s = await ok(
      portOf(w, { tap }),
      reqOf(w, id, { echoEnv: 'KW_TEST_VAL', exit: 3 }, { env: { KW_TEST_VAL: PAYLOAD } }),
    );
    expect(readText(s.roots.proc_stdout)).toContain(PAYLOAD);
    const seen = JSON.stringify({ o: s.outcome, r: s.roots, c: await s.receipts() });
    expect(seen).not.toContain(PAYLOAD);
    expect(tap.reports.join('')).not.toContain(PAYLOAD);
    expect(JSON.stringify(tap.calls.map((c) => c.args))).not.toContain(PAYLOAD);
    expect(tap.calls[0]?.envKeys).toEqual(
      expect.arrayContaining(['KW_TEST_VAL', ...DIR_TABLE.map(([k]) => k)]),
    );
  });

  it('⑤ 子进程启动失败(可执行文件不存在):refused,结果与报告行不含密钥', async () => {
    const id = rid('sf');
    const tap = newTap();
    const q = reqOf(w, id, {}, { env: { KW_TEST_VAL: PAYLOAD } });
    const bad = { ...q, child: { ...q.child, file: join(w.tmp, 'no-such-binary') } };
    const r = await portOf(w, { tap }).launch(bad);
    expect(r).toEqual({ kind: 'refused' });
    expect(tap.reports.join('')).not.toContain(PAYLOAD);
    expect(JSON.stringify(r)).not.toContain(PAYLOAD);
  });

  async function hungPid(id: string): Promise<number> {
    const f = join(w.cap, id, 'stdout.cap');
    await vi.waitFor(() => expect(readText(f)).toContain('HUNG:'), { timeout: 15_000 });
    return Number(/HUNG:(\d+)/.exec(readText(f))?.[1]);
  }

  /** 受控中止:先确认子进程已启动再中止;适配器等助手退出的上限收紧到 3 秒(助手不响应中止时以断言失败收场,不拖到用例超时)。 */
  async function abortRun(id: string, reason?: unknown) {
    const ac = new AbortController();
    const p = portOf(w, { limits: { helper_abort_wait_ms: 3000 } }).launch(
      reqOf(w, id, { hang: true }, { signal: ac.signal, env: { KW_TEST_VAL: PAYLOAD } }),
    );
    const pid = await hungPid(id);
    try {
      ac.abort(reason);
      return { r: await p, pid };
    } finally {
      try {
        process.kill(-pid, 'SIGKILL'); // 正常路径上已死;助手不响应中止时由测试自己收拾
      } catch {
        /* 已退出 */
      }
    }
  }

  it('⑤ 中止信号(运行中):助手 SIGKILL 整组并确认消失 -> aborted;结果不含密钥;子进程已死', async () => {
    const { r, pid } = await abortRun(rid('ab'));
    expect(r).toEqual({ kind: 'aborted' });
    expect(JSON.stringify(r)).not.toContain(PAYLOAD);
    expect(alive(pid)).toBe(false);
  });

  it('⑤ 超时语义(以 TimeoutError 为原因的中止)同样 -> aborted,子进程已死', async () => {
    const id = rid('to');
    const { r, pid } = await abortRun(id, new DOMException('timed out', 'TimeoutError'));
    expect(r).toEqual({ kind: 'aborted' });
    expect(readText(join(w.cap, id, 'stdout.cap'))).toContain(`HUNG:${pid}`);
    expect(alive(pid)).toBe(false);
  });

  it('入口信号已中止 -> aborted:不建目录、不启助手', async () => {
    const id = rid('pre');
    const tap = newTap();
    const r = await portOf(w, { tap }).launch(reqOf(w, id, {}, { signal: AbortSignal.abort() }));
    expect(r).toEqual({ kind: 'aborted' });
    expect(tap.calls).toHaveLength(0);
    expect(existsSync(join(w.cap, id))).toBe(false);
  });

  it('中止后助手没有在上限内退出 -> 适配器 SIGKILL 助手并报 failed(不能证明组已消失,不可封存)', async () => {
    const id = rid('hk');
    const ac = new AbortController();
    const port = portOf(w, {
      // 中止后立刻视为「等待上限已到」
      schedule: (_ms, fn) => {
        fn();
        return () => undefined;
      },
    });
    const p = port.launch(reqOf(w, id, { hang: true }, { signal: ac.signal }));
    const pid = await hungPid(id);
    try {
      ac.abort();
      expect(await p).toEqual({ kind: 'failed' });
    } finally {
      // 助手被杀,它的子进程组还在:测试自己收拾
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* 已退出 */
      }
    }
  });
});

describe('S5.5-c1 采集:凭据签发前的复核', () => {
  const fresh = async (p: string): Promise<CaptureSession> =>
    ok(portOf(w), reqOf(w, rid(p), { stdout: 'o', stderr: 'e' }));
  const rejects = async (s: CaptureSession): Promise<void> => {
    const e = await s.receipts().then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(CaptureFailedError);
    expect((e as { cause?: unknown }).cause).toBeUndefined();
    expect((e as Error).message).toBe('capture_failed');
  };

  it('对照:未被改动的会话取得凭据', async () => {
    const s = await fresh('rk0');
    await expect(s.receipts()).resolves.toBeDefined();
  });

  it('某个目录频道被换成另一个同名目录 -> receipts() 抛 CaptureFailedError', async () => {
    const s = await fresh('rk1');
    renameSync(s.roots.logs, `${s.roots.logs}-old`);
    mkPrivate(s.roots.logs);
    await rejects(s);
  });

  it('捕获文件权限被放宽 / 被换成符号链接 -> 抛', async () => {
    const s = await fresh('rk2');
    chmodSync(s.roots.proc_stdout, 0o644);
    await rejects(s);
    const t = await fresh('rk3');
    renameSync(t.roots.proc_stderr, `${t.roots.proc_stderr}.o`);
    symlinkSync(`${t.roots.proc_stderr}.o`, t.roots.proc_stderr);
    await rejects(t);
  });

  it('运行目录本身被换成另一个同名目录 -> 抛', async () => {
    const s = await fresh('rk4');
    const run = join(s.roots.proc_stdout, '..');
    renameSync(run, `${run}.aside`);
    mkPrivate(run);
    await rejects(s);
  });

  it('进程组探测走注入的探针(缺省探测真实进程组):探针说仍有成员 -> groupAlive 为 true', async () => {
    const s = await ok(portOf(w, { probe: () => true }), reqOf(w, rid('pr')));
    expect(await s.groupAlive()).toBe(true);
  });
});

describe('S5.5-c1 采集:真实捕获的根可被扫描', () => {
  /** 先断言「回执取得成功」(状态),再取字段;失败是断言失败而不是泄漏扫描的异常。 */
  async function receiptsOf(s: CaptureSession) {
    const [settled] = await Promise.allSettled([captureReceipts(s)]);
    expect(settled?.status, 'captureReceipts 取得成功').toBe('fulfilled');
    if (settled?.status !== 'fulfilled') throw new Error('captureReceipts rejected');
    return settled.value;
  }

  async function scanOf(s: CaptureSession) {
    const samplesDir = mkPrivate(join(w.tmp, 'words'));
    const samples = join(samplesDir, 'samples.txt');
    writeFileSync(samples, `${SAMPLE_A}\n`, { mode: 0o600 });
    chmodSync(samples, 0o600);
    const vocab = await loadWordSources({
      fs: w.fs,
      samplesPath: samples,
      uid: w.uid,
      keySource: () => PROBE,
      endpoint: ENDPOINT,
    });
    return scanSurfaces({
      fs: w.fs,
      vocab,
      runLocation: 'local',
      surfaces: {
        ...s.roots,
        data_dir: w.data,
        storage_root: w.store,
        external_out: w.out,
        tool_worktree: w.repo,
      },
      receipts: await receiptsOf(s),
    });
  }

  it('干净的运行 -> clean;子进程把合成密钥写进 stdout -> 只有 proc_stdout 命中', async () => {
    const clean = await scanOf(await ok(portOf(w), reqOf(w, rid('sc'), { stdout: 'nothing' })));
    expect(clean.verdict).toBe('clean');
    const dirty = await scanOf(
      await ok(
        portOf(w),
        reqOf(w, rid('sd'), { echoEnv: 'KW_TEST_VAL' }, { env: { KW_TEST_VAL: PROBE } }),
      ),
    );
    expect(dirty.verdict).toBe('hit');
    expect([...new Set(dirty.hits.map((h) => h.channel_id))]).toEqual(['proc_stdout']);
  });

  it('launchCapture 把 ok 联合收成会话;captureReceipts 的凭据形状被扫描器接受(上一条已走通)', async () => {
    const r = await launchCapture(portOf(w), reqOf(w, rid('lc')));
    expect(Object.keys(r.roots).sort()).toEqual([...CAPTURE_CHANNELS].sort() as CaptureChannelId[]);
    const rc = await receiptsOf(r);
    expect(Object.keys(rc).sort()).toEqual([...CAPTURE_CHANNELS].sort());
    expect(new Set(Object.values(rc).map((x) => x.capture_id)).size).toBe(CAPTURE_CHANNELS.length);
  });
});
