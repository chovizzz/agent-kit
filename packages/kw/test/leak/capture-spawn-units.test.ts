import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createCapturePort, type SpawnFn } from '../../src/adapters/capture-spawn.js';
import { CREATED_NAMES, NAME_OF, encodeReport } from '../../src/adapters/capture-protocol.js';
import {
  CAPTURE_CHANNELS,
  CaptureFailedError,
  type CapturePort,
  type CaptureSession,
  type LaunchRequest,
} from '../../src/ports/capture.js';
import type { FsPort, StatLite } from '../../src/ports/fs.js';

/**
 * S5.5-c1 启动方(`capture-spawn.ts`)的单元用例:文件系统端口与助手进程都是替身,专测「签发前后的复核」与「助手报告的取舍」。
 * 替身满足与真实现同一份契约(`mkdir` 已存在即抛、`lstat` 不存在即抛);真子进程路径由 `capture-spawn.test.ts` 覆盖。
 */
const UID = 4242;
const CAP = '/cap';
const RUN = 'run-1';
const RUNDIR = `${CAP}/${RUN}`;
const DEV = '7';
const HELPER = '/h/capture-helper.js';
const isFile = (ch: string): boolean => ch === 'proc_stdout' || ch === 'proc_stderr';

const stat = (ino: number, kind: 'file' | 'dir', over: Partial<StatLite> = {}): StatLite => ({
  dev: DEV,
  ino: String(ino),
  kind,
  mode: kind === 'file' ? 0o600 : 0o700,
  uid: UID,
  size: 0,
  mtimeNs: 0n,
  ...over,
});

type Fx = {
  stats: Map<string, StatLite>;
  real: Map<string, string>;
  mkdirs: string[];
  spawns: number;
  verifies: number;
  report: () => string;
  port: (o?: { random?: () => string; probe?: (pgid: number) => boolean }) => CapturePort;
};

function fixture(reportOver: Record<string, unknown> = {}): Fx {
  const stats = new Map<string, StatLite>();
  stats.set(RUNDIR, stat(100, 'dir'));
  const ids: Record<string, { dev: string; ino: string; kind: 'file' | 'dir' }> = {};
  CAPTURE_CHANNELS.forEach((ch, i) => {
    const name = NAME_OF[ch];
    const kind = isFile(ch) ? 'file' : 'dir';
    stats.set(`${RUNDIR}/${name}`, stat(101 + i, kind));
    ids[name] = { dev: DEV, ino: String(101 + i), kind };
  });
  const fx: Fx = {
    stats,
    real: new Map(),
    mkdirs: [],
    spawns: 0,
    verifies: 0,
    report: () =>
      encodeReport({
        v: 1,
        ok: true,
        exit_code: 0,
        signal: null,
        pgid: 4321,
        created: [...CREATED_NAMES],
        group_gone: true,
        run_dir: { dev: DEV, ino: '100' },
        ids,
        ...reportOver,
      } as never),
    port: () => {
      throw new Error('replaced below');
    },
  };
  const fs = {
    lstat: async (p: string): Promise<StatLite> => {
      const s = fx.stats.get(p);
      if (s === undefined) throw new Error('ENOENT');
      return s;
    },
    realpath: async (p: string): Promise<string> => fx.real.get(p) ?? p,
    mkdir: async (p: string): Promise<void> => {
      fx.mkdirs.push(p);
    },
  } as unknown as Pick<FsPort, 'lstat' | 'realpath' | 'mkdir'>;
  const spawn = ((): unknown => {
    fx.spawns++;
    const h = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const out = new EventEmitter();
    h['stdout'] = out;
    h['stdin'] = Object.assign(new EventEmitter(), { end: (): void => undefined });
    h['kill'] = (): boolean => true;
    setImmediate(() => {
      h.emit('spawn');
      out.emit('data', Buffer.from(fx.report(), 'utf8'));
      h.emit('close', 0, null);
    });
    return h;
  }) as unknown as SpawnFn;
  fx.port = (o = {}) =>
    createCapturePort({
      fs,
      spawn,
      uid: UID,
      helperPath: HELPER,
      verifyRoot: async (): Promise<void> => {
        fx.verifies++;
      },
      ...(o.random === undefined ? {} : { randomHex32: o.random }),
      ...(o.probe === undefined ? {} : { groupProbe: o.probe }),
    });
  return fx;
}

const req = (signal: AbortSignal = new AbortController().signal): LaunchRequest => ({
  run_id: RUN,
  capture_root: CAP,
  tool_repo_root: '/repo',
  child: { file: '/bin/x', args: [], cwd: '/work', env: {} },
  signal,
});

async function session(fx: Fx, o?: Parameters<Fx['port']>[0]): Promise<CaptureSession> {
  const r = await fx.port(o).launch(req());
  expect(r.kind).toBe('ok');
  if (r.kind !== 'ok') throw new Error('launch did not succeed');
  return r.session;
}
async function rejects(s: CaptureSession): Promise<void> {
  const e = await s.receipts().then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(CaptureFailedError);
}

describe('启动方:运行目录建立后的复核(助手尚未启动)', () => {
  it('对照:一切正常 -> ok,目录由主进程独占创建一次,助手启动一次', async () => {
    const fx = fixture();
    await session(fx);
    expect(fx.mkdirs).toEqual([RUNDIR]);
    expect(fx.spawns).toBe(1);
  });

  const BAD: Array<[string, (fx: Fx) => void]> = [
    ['类型不是目录', (fx) => fx.stats.set(RUNDIR, stat(100, 'file'))],
    ['权限位不是 0700', (fx) => fx.stats.set(RUNDIR, stat(100, 'dir', { mode: 0o755 }))],
    ['属主不是当前用户', (fx) => fx.stats.set(RUNDIR, stat(100, 'dir', { uid: UID + 1 }))],
    ['realpath 不等于字面路径', (fx) => fx.real.set(RUNDIR, '/elsewhere/run-1')],
  ];
  for (const [name, mutate] of BAD)
    it(`${name} -> refused,助手未启动`, async () => {
      const fx = fixture();
      mutate(fx);
      expect(await fx.port().launch(req())).toEqual({ kind: 'refused' });
      expect(fx.spawns).toBe(0);
    });

  it('入口信号已中止 -> aborted:捕获根核验、建目录、助手启动全都没发生', async () => {
    const fx = fixture();
    expect(await fx.port().launch(req(AbortSignal.abort()))).toEqual({ kind: 'aborted' });
    expect([fx.verifies, fx.mkdirs.length, fx.spawns]).toEqual([0, 0, 0]);
  });
});

describe('启动方:助手报告的取舍', () => {
  it('助手报告的 run_dir 身份不是主进程建的那一个 -> failed(不建会话)', async () => {
    for (const run_dir of [
      { dev: DEV, ino: '999' },
      { dev: '8', ino: '100' },
    ]) {
      const fx = fixture({ run_dir });
      expect(await fx.port().launch(req()), JSON.stringify(run_dir)).toEqual({ kind: 'failed' });
    }
  });

  it('aborted:仅当助手确认进程组已消失才算 aborted;未确认 -> failed', async () => {
    const rep = (reason: string, group_gone: boolean): string =>
      encodeReport({ v: 1, ok: false, reason, group_gone } as never);
    const run = async (text: string) => {
      const fx = fixture();
      fx.report = () => text;
      return fx.port().launch(req());
    };
    expect(await run(rep('aborted', true))).toEqual({ kind: 'aborted' });
    expect(await run(rep('aborted', false))).toEqual({ kind: 'failed' });
    expect(await run(rep('capture_failed', true))).toEqual({ kind: 'failed' });
    expect(await run(rep('launch_refused', true))).toEqual({ kind: 'refused' });
  });

  it('6 个 capture_id 互异:随机成分固定时频道 / 根身份也进摘要', async () => {
    const fx = fixture();
    const s = await session(fx, { random: () => 'a'.repeat(32) });
    const ids = Object.values(await s.receipts()).map((r) => r.capture_id);
    expect(new Set(ids).size).toBe(6);
  });

  it('进程组探测:探针抛错按「仍存在」(true);探针返回什么就是什么', async () => {
    const thrown = await session(fixture(), {
      probe: () => {
        throw new Error('probe');
      },
    });
    expect(await thrown.groupAlive()).toBe(true);
    expect(await (await session(fixture(), { probe: () => false })).groupAlive()).toBe(false);
    expect(await (await session(fixture(), { probe: () => true })).groupAlive()).toBe(true);
  });
});

describe('启动方:签发前的重新核对(任一项不符 -> CaptureFailedError)', () => {
  it('对照:没动过 -> 取得 6 个凭据', async () => {
    const s = await session(fixture());
    expect(Object.keys(await s.receipts())).toHaveLength(6);
  });

  const RUN_BAD: Array<[string, (fx: Fx) => void]> = [
    ['运行目录身份被换(同类型 / 权限 / 属主)', (fx) => fx.stats.set(RUNDIR, stat(555, 'dir'))],
    ['运行目录类型被换', (fx) => fx.stats.set(RUNDIR, stat(100, 'file'))],
    ['运行目录权限位被放宽', (fx) => fx.stats.set(RUNDIR, stat(100, 'dir', { mode: 0o755 }))],
    ['运行目录属主被换', (fx) => fx.stats.set(RUNDIR, stat(100, 'dir', { uid: UID + 1 }))],
    ['运行目录 realpath 变了', (fx) => fx.real.set(RUNDIR, '/elsewhere/run-1')],
  ];
  for (const [name, mutate] of RUN_BAD)
    it(`${name}`, async () => {
      const fx = fixture();
      const s = await session(fx);
      mutate(fx);
      await rejects(s);
    });

  it('每个子根:身份 / 类型 / 权限位 / 属主任一不符;报告里的类型与该频道应有类型不符(两边一致也不行)', async () => {
    for (const ch of CAPTURE_CHANNELS) {
      const p = `${RUNDIR}/${NAME_OF[ch]}`;
      const kind = isFile(ch) ? 'file' : 'dir';
      const other = kind === 'file' ? 'dir' : 'file';
      const variants: Array<[string, StatLite]> = [
        ['ident', stat(777, kind)],
        ['kind', stat(101 + CAPTURE_CHANNELS.indexOf(ch), other)],
        ['mode', stat(101 + CAPTURE_CHANNELS.indexOf(ch), kind, { mode: 0o666 })],
        ['uid', stat(101 + CAPTURE_CHANNELS.indexOf(ch), kind, { uid: UID + 1 })],
      ];
      for (const [, st] of variants) {
        const fx = fixture();
        const s = await session(fx);
        fx.stats.set(p, st);
        await rejects(s);
      }
    }
  });

  it('助手报告把某个文件频道报成目录、lstat 也看到目录(两边一致)-> 仍拒:类型以频道为准', async () => {
    const fx = fixture();
    const ino = 101;
    fx.report = () =>
      encodeReport({
        v: 1,
        ok: true,
        exit_code: 0,
        signal: null,
        pgid: 4321,
        created: [...CREATED_NAMES],
        group_gone: true,
        run_dir: { dev: DEV, ino: '100' },
        ids: Object.fromEntries(
          CAPTURE_CHANNELS.map((ch, i) => [
            NAME_OF[ch],
            { dev: DEV, ino: String(101 + i), kind: i === 0 ? 'dir' : isFile(ch) ? 'file' : 'dir' },
          ]),
        ),
      } as never);
    const s = await session(fx);
    // 第一个频道(proc_stdout)在 lstat 里也是目录:报告与现状一致,但频道应是文件
    // 权限位也设成文件应有的 0600:只有「类型以频道为准」这一项能挡下
    fx.stats.set(`${RUNDIR}/${NAME_OF['proc_stdout']}`, stat(ino, 'dir', { mode: 0o600 }));
    await rejects(s);
  });
});
