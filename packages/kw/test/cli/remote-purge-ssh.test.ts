/**
 * KW6 6r4 `kw remote-purge` 的 ssh 生产装配(CONTRACT §20.19):命令入口注入 `purgeAssemblyOf`,经帧协议的 `purge_*`
 * 操作驱动进程内远端助手(真 `serveRemoteStore` + 远端 MemFs)。协议、会话、远端自校验、清除次序与核验都是真代码,
 * 只把「经 ssh 到达远端」换成同进程字节通道,零真实网络。
 *
 * 覆盖:命令入口端到端(清除、重跑幂等、`status --remote` 读回)、`--confirm` 不符与归属不符零连接 / 零写、
 * 删除范围(符号链接不跟随、握手后目录被换成符号链接、`owner` 与撤销记录项目不符)、以及 fast-check 属性:
 * 任意步骤中断(本机在某一步之前退出,或远端某一次文件写操作失败)之后重跑,最终状态与一次跑完相同。
 */
import fc from 'fast-check';
import { assert, describe, expect, it } from 'vitest';
import { cmdRemotePurge, purgeAssemblyOf, remotePurgeFlagsOf } from '../../src/cli/remote-purge.js';
import type { PurgeAssembly } from '../../src/cli/remote-purge.js';
import type { FsPort } from '../../src/ports/fs.js';
import type { PurgePort } from '../../src/remote/purge.js';
import { FrameDecoder, encodeFrame } from '../../src/remote/protocol.js';
import { REMOTE_FILES, ownerRecord, revokedRecord } from '../../src/remote/server.js';
import type { RemoteStoreDeps, ServeEnd } from '../../src/remote/server.js';
import { createSshPurgePort } from '../../src/remote/ssh-purge.js';
import { Session, sshDestOf } from '../../src/remote/ssh-transport.js';
import type { SpawnPort, Spawned } from '../../src/remote/ssh-transport.js';
import { canonicalJson } from '../../src/util/hash.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import type { MemFs } from '../helpers/mem-fs.js';
import { outcome } from '../helpers/outcome.js';
import { holds } from '../helpers/prop.js';
import { settled, settledWithin } from '../helpers/settled.js';
import {
  REMOTE_DIR,
  REMOTE_PARENT,
  after,
  initMem,
  inprocSpawn,
  remoteDeps,
  remoteMachine,
} from '../helpers/ssh-inproc.js';

const SSH_DEST = `${['ssh', '//'].join(':')}store.example.invalid:2222${REMOTE_DIR}`;
const sshBlock = [
  'storage:',
  '  backend: ssh',
  '  ssh:',
  '    host: store.example.invalid',
  '    port: 2222',
  '    user: kwpub',
  `    dir: ${REMOTE_DIR}`,
  '    approval_id: st-1',
  '',
].join('\n');
const approvals = [
  '  approvals:',
  '    - id: st-1',
  '      purpose: storage',
  '      adapter: ssh',
  `      endpoint: "${SSH_DEST}"`,
  '      account: kwpub',
  '      categories: [docs]',
  '      expires_at: "2026-07-01T00:00:00Z"',
  '      approved_by: owner',
  '      approved_on: "2026-05-01"',
].join('\n');

/** 存放目录之外、与它同级的目录:删除范围之外的内容,清除前后须逐字节不变。 */
const OUTSIDE = `${REMOTE_PARENT}/other`;

/** 一棵树的可比较形态(按 lstat 判类型,不跟随符号链接):目录 `/`、链接 `-> 目标`、文件 `= 内容`。 */
async function treeOf(fs: MemFs, root: string): Promise<string[]> {
  if (!fs.exists(root)) return ['<absent>'];
  const out: string[] = [];
  for (const rel of fs.walk(root)) {
    if (rel.endsWith('/')) {
      out.push(rel);
      continue;
    }
    const p = `${root}/${rel}`;
    const st = await fs.lstat(p);
    out.push(
      st.kind === 'symlink' ? `${rel} -> ${fs.linkTarget(p)}` : `${rel} = ${fs.readText(p)}`,
    );
  }
  return out;
}

/**
 * 远端:已 setup 的存放目录,里面有版本内容、子目录、指向目录外的两个符号链接;目录外另有一棵树。
 * `owner` 默认属 demo / fixture。
 */
function seededRemote(o: { project?: string; corpus?: 'fixture' | 'real' } = {}): MemFs {
  const r = remoteMachine();
  initMem(r, REMOTE_DIR, o.project ?? 'demo', o.corpus ?? 'fixture');
  r.writeFile(`${REMOTE_DIR}/current`, '{"release_id":"r1"}', 0o600);
  r.writeFile(`${REMOTE_DIR}/releases/r1/index.md`, '# r1\n', 0o600);
  r.writeFile(`${REMOTE_DIR}/releases/r1/sub/a.md`, '# a\n', 0o600);
  r.writeFile(`${REMOTE_DIR}/claims/c1`, 'c1', 0o600);
  r.writeFile(`${OUTSIDE}/keep.md`, '# keep\n', 0o600);
  r.writeFile(`${OUTSIDE}/deep/k.md`, '# deep\n', 0o600);
  r.symlink(OUTSIDE, `${REMOTE_DIR}/escape`);
  r.symlink(`${OUTSIDE}/keep.md`, `${REMOTE_DIR}/releases/r1/link.md`);
  return r;
}

/** 握手应答里没有 `purge_cap` 字段(6r4 之前的 2 版远端助手)。 */
const MISSING = Symbol('missing');

/**
 * 改写握手应答的 `purge_cap`(§20.19 第 1 条):`MISSING` = 去掉这个字段(6r4 之前的 2 版助手),其余 = 换成给定值
 * (不认识的版本、错误类型)。用真助手的应答逐帧解开、只改握手应答(带 `dir_state` 的那一帧)这一个字段再编回去,
 * 其余字节语义不变。
 */
function withPurgeCap(cap: unknown): (spawn: SpawnPort) => SpawnPort {
  return (spawn) => (file, args, env) => {
    const p = spawn(file, args, env);
    const dec = new FrameDecoder();
    return {
      ...p,
      onData: (cb) =>
        p.onData((b) => {
          for (const f of dec.push(b)) {
            const h: Record<string, unknown> = { ...f.header };
            if ('dir_state' in h) {
              if (cap === MISSING) delete h['purge_cap'];
              else h['purge_cap'] = cap;
            }
            cb(encodeFrame(h, f.body));
          }
        }),
    };
  };
}
const withoutPurgeCap = withPurgeCap(MISSING);

/** 本机:`kw init --fixture` 之后改成 ssh 配置;ssh 子进程换成进程内远端(远端文件系统可逐会话替换)。 */
async function machineOf(remote: MemFs, o: { exitCode?: number; oldHelper?: boolean } = {}) {
  let active: FsPort = remote;
  const inner = inprocSpawn(() => remoteDeps(active), { exitCode: () => o.exitCode ?? null });
  const base = o.oldHelper === true ? withoutPurgeCap(inner.spawn) : inner.spawn;
  /** 起过的 ssh 子进程(按起的次序;测试可以杀掉某一个来模拟会话中途断开)。 */
  const procs: Spawned[] = [];
  /** 每个子进程的退出(退出码;被杀为 null)。 */
  const exits: Array<Promise<number | null>> = [];
  const spawn: SpawnPort = (file, args, env) => {
    const p = base(file, args, env);
    procs.push(p);
    exits.push(new Promise((r) => p.onExit(r)));
    return p;
  };
  const e = cliEnv({ host: { sshPorts: () => ({ spawn }) } });
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  const y = e.mem.readText(CONFIG);
  if (!y.includes('  approvals: []')) assert.fail('init 模板变了');
  e.mem.writeFile(CONFIG, y.replace('  approvals: []', approvals) + sshBlock, 0o600);
  return {
    e,
    inner,
    procs,
    /**
     * 到此为止起过的 ssh 子进程是否都已退出(有界等待,不读时钟):`{ok:true, value: 退出码列表}`;有子进程没退出 ->
     * `{pending:true}`(会话没关就挂住,表现为断言失败而不是用例超时)。
     */
    exited: () => settledWithin(Promise.all(exits)),
    at: e.host.clock.now().toISOString(),
    /** 之后新起的会话用这份远端文件系统(故障注入用)。 */
    useFs: (fs: FsPort) => void (active = fs),
    purge: (argv: string[] = ['--confirm', 'demo']) =>
      e.run(['--json', 'remote-purge', ...argv, '--config', CONFIG]),
    status: () => e.run(['--json', 'status', '--remote', '--config', CONFIG]),
  };
}

describe('命令入口(生产装配,进程内 ssh 远端)', () => {
  // MUTATION-ANCHOR(测试侧): M-RP-WIRE
  it('ssh 配置 -> 清除到只剩 owner 与 revoked,退出码 0;目录外不变;status --remote 读回 purged', async () => {
    const remote = seededRemote();
    const owner = remote.readText(`${REMOTE_DIR}/${REMOTE_FILES.owner}`);
    const outside = await treeOf(remote, OUTSIDE);
    const m = await machineOf(remote);
    const r = await m.purge();
    expect(`${r.code}|${r.err}`).toBe('0|');
    expect(JSON.parse(r.out)).toEqual({
      purge: 'purged',
      revoked_at: m.at,
      tokens_revoked: 0,
      deleted: 6,
      residue: 0,
      live_tokens: 0,
      writers: 'locked',
    });
    expect(remote.list(REMOTE_DIR)).toEqual([REMOTE_FILES.owner, REMOTE_FILES.revoked]);
    expect(remote.readText(`${REMOTE_DIR}/${REMOTE_FILES.owner}`)).toBe(owner);
    expect(remote.readText(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`)).toBe(
      new TextDecoder().decode(revokedRecord('demo', m.at)),
    );
    expect(await treeOf(remote, OUTSIDE)).toEqual(outside);
    expect(m.inner.argv.length).toBeGreaterThan(0);
    // 恰一个 ssh 会话,命令结束时已关闭(子进程以 0 退出)
    // MUTATION-ANCHOR(测试侧): M-RP-SSH-CLOSE
    expect(m.procs).toHaveLength(1);
    expect(await m.exited()).toEqual({ ok: true, value: [0] });

    const s = await m.status();
    expect(`${s.code}|${s.err}`).toBe('0|');
    expect(JSON.parse(s.out)).toEqual({
      purge: 'purged',
      revoked_at: m.at,
      residue: 0,
      live_tokens: 0,
    });
  });

  it('一小时后重跑是空操作:零删除、撤销记录字节与时间不变、目录不变', async () => {
    const remote = seededRemote();
    const m = await machineOf(remote);
    expect((await m.purge()).code).toBe(0);
    const before = await treeOf(remote, REMOTE_PARENT);
    const out: Array<Record<string, unknown>> = [];
    const later = new Date(Date.parse(m.at) + 3_600_000);
    const code = await cmdRemotePurge(
      await m.e.cfg(),
      remotePurgeFlagsOf({ confirm: 'demo', writersStopped: false }),
      {
        clock: { now: () => later },
        emit: (f) => void out.push(f),
        assemble: purgeAssemblyOf(m.e.host),
      },
    );
    expect(code).toBe(0);
    expect(out).toEqual([
      {
        purge: 'purged',
        revoked_at: m.at,
        tokens_revoked: 0,
        deleted: 0,
        residue: 0,
        live_tokens: 0,
        writers: 'locked',
      },
    ]);
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
  });

  it('未清除时 status --remote 读回 not_revoked;清除后读回 purged', async () => {
    const remote = seededRemote();
    const m = await machineOf(remote);
    const s0 = await m.status();
    expect(`${s0.code}|${s0.out}`).toBe('0|{"purge":"not_revoked"}\n');
    expect((await m.purge()).code).toBe(0);
    expect(JSON.parse((await m.status()).out)).toMatchObject({ purge: 'purged' });
  });

  // MUTATION-ANCHOR(测试侧): M-RC-PURGE-CONFIRM
  it('--confirm 与项目名不同 -> E_CONFIG{purge_confirm},退出码 2,零 ssh 子进程,远端不变', async () => {
    const remote = seededRemote();
    const before = await treeOf(remote, REMOTE_PARENT);
    const m = await machineOf(remote);
    const r = await m.purge(['--confirm', 'other']);
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
    expect(r.err).toContain('purge_confirm');
    expect(m.inner.argv).toEqual([]);
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
  });

  it.each([
    ['owner 属别的项目', { project: 'other' }, 'E_STORE_CORRUPT', 'not_owned'],
    ['owner 属别的语料类别', { corpus: 'real' as const }, 'E_BACKEND_UNAVAILABLE', 'corpus_class'],
  ])('%s -> %s{%s},零写(无撤销记录、目录不变)', async (_n, o, code, reason) => {
    const remote = seededRemote(o);
    const before = await treeOf(remote, REMOTE_PARENT);
    const m = await machineOf(remote);
    const r = await m.purge();
    expect(r.code).not.toBe(0);
    expect(r.out).toBe('');
    expect(r.err).toContain(code);
    expect(r.err).toContain(reason);
    expect(remote.exists(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`)).toBe(false);
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    // 归属拒绝之后会话同样关闭
    expect(m.procs).toHaveLength(1);
    expect(await m.exited()).toEqual({ ok: true, value: [0] });
  });

  it('清除途中远端报错(写撤销记录时远端 I/O 失败)-> 非零退出、零输出,ssh 子进程已关闭', async () => {
    const remote = seededRemote();
    const m = await machineOf(remote);
    const faulty = faultyFs(remote, 0);
    m.useFs(faulty.fs);
    const r = await m.purge();
    expect(faulty.fired()).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.out).toBe('');
    expect(r.err).toContain('E_INTERNAL');
    expect(remote.exists(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`)).toBe(false);
    expect(m.procs).toHaveLength(1);
    expect(await m.exited()).toEqual({ ok: true, value: [0] });
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-CAP
  it('远端是没有 purge_cap 的旧版助手 -> 写撤销记录之前拒 E_BACKEND_PROTO{purge_capability},退出码 3,远端零写;status --remote 照常', async () => {
    const remote = seededRemote();
    const before = await treeOf(remote, REMOTE_PARENT);
    const m = await machineOf(remote, { oldHelper: true });
    // 远端每一次文件写操作都计数(锁文件除外;只读的 purge_records 不取锁)
    const counter = faultyFs(remote, -1);
    m.useFs(counter.fs);
    const r = await m.purge();
    expect(r.code).toBe(3);
    expect(r.out).toBe('');
    expect(r.err).toContain('E_BACKEND_PROTO');
    expect(r.err).toContain('purge_capability');
    expect(counter.count()).toBe(0);
    expect(remote.exists(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`)).toBe(false);
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    expect(m.procs).toHaveLength(1);
    expect(await m.exited()).toEqual({ ok: true, value: [0] });
    // 只读的现列举不核这项能力
    m.useFs(remote);
    const s = await m.status();
    expect(`${s.code}|${s.out}`).toBe('0|{"purge":"not_revoked"}\n');
  });

  it('ssh 自身失败(退出码 255)-> 非零退出、零输出,不报清净', async () => {
    const remote = seededRemote();
    const before = await treeOf(remote, REMOTE_PARENT);
    const m = await machineOf(remote, { exitCode: 255 });
    const r = await m.purge();
    expect(r.code).toBe(7);
    expect(r.err).toContain('E_BACKEND_IO');
    expect(r.out).toBe('');
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-ONE-SESSION
  it('读回撤销记录之后会话断开、原路径换成另一个已撤销目录 -> 不重连,E_BACKEND_IO,只起过一个 ssh 子进程,另一个目录零删除', async () => {
    const remote = seededRemote();
    // 另一个合规、已撤销的目录(别的项目):断线之后被挪到原路径
    const victim = `${REMOTE_PARENT}/victim`;
    initMem(remote, victim, 'other');
    remote.writeFile(`${victim}/current`, '{"release_id":"v1"}', 0o600);
    remote.writeFile(
      `${victim}/${REMOTE_FILES.revoked}`,
      revokedRecord('other', '2026-06-01T07:00:00.000Z'),
      0o600,
    );
    const m = await machineOf(remote);
    const before = await treeOf(remote, victim);
    const prod = purgeAssemblyOf(m.e.host);
    let reads = 0;
    // 生产装配原样,只在第二次 readRecords(写撤销记录之后的读回)返回之后杀掉会话并换目录
    const assemble: PurgeAssembly = (c) => {
      const x = prod(c);
      return {
        ...x,
        port: {
          ...x.port,
          readRecords: async () => {
            const r = await x.port.readRecords();
            if (++reads === 2) {
              (m.procs[0] as Spawned).kill();
              await remote.rename(REMOTE_DIR, `${REMOTE_PARENT}/moved`);
              await remote.rename(victim, REMOTE_DIR);
            }
            return r;
          },
        },
      };
    };
    const r = await settled(
      cmdRemotePurge(
        await m.e.cfg(),
        remotePurgeFlagsOf({ confirm: 'demo', writersStopped: false }),
        {
          clock: m.e.host.clock,
          emit: () => undefined,
          assemble,
        },
      ),
    );
    expect(reads).toBe(2);
    expect(r).toMatchObject({ ok: false, code: 'E_BACKEND_IO' });
    expect(m.procs).toHaveLength(1);
    expect(await treeOf(remote, REMOTE_DIR)).toEqual(before);
  });

  // 6b3 开门:cloudflare 已进生产开门表。原断言「cloudflare 在开门表处拒、不装配」改到表外的假后端名上;cloudflare 配置
  // 走 cloudflare 装配(缺 storage.cloudflare 段 -> E_CONFIG_HALF),两种都零 ssh 子进程(不退回 ssh 装配)
  it('表外后端(假名)-> 开门表处拒、不装配;cloudflare 配置走 cloudflare 装配;都零 ssh 子进程', async () => {
    const m = await machineOf(seededRemote());
    const cfg = await m.e.cfg();
    let assembled = 0;
    const prod = purgeAssemblyOf(m.e.host);
    const run = (backend: string) =>
      settled(
        cmdRemotePurge(
          { project: cfg.project, storage: { ...cfg.storage, backend: backend as never } },
          remotePurgeFlagsOf({ confirm: 'demo', writersStopped: false }),
          {
            clock: m.e.host.clock,
            emit: () => undefined,
            assemble: (c) => {
              assembled++;
              return prod(c);
            },
          },
        ),
      );
    expect(await run('nas')).toMatchObject({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
      detail: { backend: 'nas' },
    });
    expect(assembled).toBe(0);
    expect(await run('cloudflare')).toMatchObject({ ok: false, code: 'E_CONFIG_HALF' });
    expect(assembled).toBe(1);
    expect(m.inner.argv).toEqual([]);
  });
});

const AT0 = '2026-06-01T08:00:00.000Z';
const DEST = sshDestOf({
  host: 'store.example.invalid',
  port: 2222,
  user: 'kwpub',
  dir: REMOTE_DIR,
});
const portOf = (remote: MemFs) =>
  createSshPurgePort({
    dest: DEST,
    spawn: inprocSpawn(() => remoteDeps(remote)).spawn,
    env: {},
    after,
  });

/**
 * 清除端口连同它起的进程内会话:`sent` = 本机发出的每个请求帧的 op(按发出次序,从字节解出);`ended()` = 有界等待
 * (不读时钟)到此为止起过的会话都已结束,返回会话结局(`ServeEnd`,远端助手自己报的);没结束 -> `pending`。
 * `wrap` 可以改写远端应答(模拟旧版助手),`over` 改远端助手的依赖(进程号、进程存活判定)。
 */
function sessionPort(
  fs: FsPort,
  o: { over?: Partial<RemoteStoreDeps>; wrap?: (s: SpawnPort) => SpawnPort } = {},
) {
  const inner = inprocSpawn(() => remoteDeps(fs, o.over));
  const base = o.wrap === undefined ? inner.spawn : o.wrap(inner.spawn);
  const sent: string[] = [];
  const spawn: SpawnPort = (file, args, env) => {
    const p = base(file, args, env);
    const dec = new FrameDecoder();
    return {
      ...p,
      write: (b) => {
        for (const f of dec.push(b)) sent.push(String(f.header['op']));
        p.write(b);
      },
    };
  };
  const port = createSshPurgePort({ dest: DEST, spawn, env: {}, after });
  return {
    port,
    sent,
    sessions: () => inner.sessions,
    ended: async (): Promise<ServeEnd[] | 'pending'> => {
      for (let i = 0; i < 2000 && inner.ends.length < inner.sessions; i++)
        await new Promise<void>((r) => setImmediate(r));
      return inner.ends.length < inner.sessions ? 'pending' : [...inner.ends];
    },
  };
}

describe('远端助手的删除范围(§20.19 第 4 条)', () => {
  // MUTATION-ANCHOR(测试侧): M-RP-NOFOLLOW
  it('符号链接只删链接本身:目录外的目标逐字节不变', async () => {
    const remote = seededRemote();
    const outside = await treeOf(remote, OUTSIDE);
    const port = portOf(remote);
    expect(await port.createRevoked(revokedRecord('demo', '2026-06-01T08:00:00.000Z'))).toBe(
      'created',
    );
    expect(await port.deleteResidue()).toBe(6);
    expect(remote.list(REMOTE_DIR)).toEqual([REMOTE_FILES.owner, REMOTE_FILES.revoked]);
    expect(await treeOf(remote, OUTSIDE)).toEqual(outside);
    expect(await port.countResidue()).toEqual({ residue: 0, liveTokens: 0 });
    port.close();
  });

  const VICTIM = `${REMOTE_PARENT}/victim`;
  const MOVED = `${REMOTE_PARENT}/moved`;

  /** 另一个合规的已初始化目录(受害目录):项目、类别与本目录相同,只有目录对象不同。 */
  function addVictim(remote: MemFs, o: { revoked: boolean; staleLock?: boolean }): void {
    initMem(remote, VICTIM, 'demo');
    remote.writeFile(`${VICTIM}/current`, '{"release_id":"v1"}', 0o600);
    remote.writeFile(`${VICTIM}/releases/v1/index.md`, '# v1\n', 0o600);
    if (o.revoked)
      remote.writeFile(
        `${VICTIM}/${REMOTE_FILES.revoked}`,
        revokedRecord('demo', '2026-06-01T07:00:00.000Z'),
        0o600,
      );
    // 同主机、进程已死的陈旧锁:在这个目录里取锁会把它回收掉
    if (o.staleLock === true)
      remote.writeFile(
        `${VICTIM}/.lock`,
        canonicalJson({ host: 'remote', nonce: 'stale', pid: 1, ts: '2026-06-01T07:00:00.000Z' }),
        0o600,
      );
  }

  /**
   * 握手之后把存放目录挪走,原路径换成受害目录:`link` = 指向它的符号链接,`dir` = 把受害目录本身挪到原路径
   * (路径、属主、权限都合规,只有目录对象换了)。返回受害目录现在的路径。
   */
  async function swap(remote: MemFs, how: 'link' | 'dir'): Promise<string> {
    await remote.rename(REMOTE_DIR, MOVED);
    if (how === 'link') {
      remote.symlink(VICTIM, REMOTE_DIR);
      return VICTIM;
    }
    await remote.rename(VICTIM, REMOTE_DIR);
    return REMOTE_DIR;
  }

  const refusal = { link: /^E_PATH_SYMLINK$/, dir: /^E_PATH_PERMS$/ } as const;

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-DIR-IDENTITY
  it.each(['link', 'dir'] as const)(
    '握手之后目录被换掉(%s)-> 写撤销记录被拒,受害目录零写',
    async (how) => {
      const remote = seededRemote();
      addVictim(remote, { revoked: false });
      const port = portOf(remote);
      expect((await port.readRecords()).revoked).toBeNull();
      const before = await treeOf(remote, VICTIM);
      const where = await swap(remote, how);
      const r = await outcome(port.createRevoked(revokedRecord('demo', AT0)));
      expect(r.ok).toBe(false);
      expect(r.code).toMatch(refusal[how]);
      if (how === 'dir') expect(r.reason).toBe('dir_replaced');
      expect(await treeOf(remote, where)).toEqual(before);
      port.close();
    },
  );

  it.each(['link', 'dir'] as const)(
    '撤销记录写成之后目录被换掉(%s)-> 删除被拒,受害目录(同样已撤销)零删除',
    async (how) => {
      const remote = seededRemote();
      addVictim(remote, { revoked: true });
      const port = portOf(remote);
      expect(await port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
      const before = await treeOf(remote, VICTIM);
      const where = await swap(remote, how);
      const r = await outcome(port.deleteResidue());
      expect(r.ok).toBe(false);
      expect(r.code).toMatch(refusal[how]);
      expect(await treeOf(remote, where)).toEqual(before);
      port.close();
    },
  );

  const refusalReason = { link: 'symlink', dir: 'dir_replaced' } as const;

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-GUARD-BEFORE-LOCK
  it.each(['link', 'dir'] as const)(
    '目录被换成带陈旧锁的另一个目录(%s)-> 取锁之前就拒,对方的陈旧锁字节不变、不被回收',
    async (how) => {
      const remote = seededRemote();
      addVictim(remote, { revoked: true, staleLock: true });
      const port = portOf(remote);
      expect(await port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
      const staleLock = canonicalJson({
        host: 'remote',
        nonce: 'stale',
        pid: 1,
        ts: '2026-06-01T07:00:00.000Z',
      });
      const before = await treeOf(remote, VICTIM);
      expect(before).toContain(`.lock = ${staleLock}`);
      const where = await swap(remote, how);
      const r = await outcome(port.deleteResidue());
      expect(r.ok).toBe(false);
      expect(r.code).toMatch(refusal[how]);
      expect(r.reason).toBe(refusalReason[how]);
      expect(remote.exists(`${where}/.lock`)).toBe(true);
      expect(remote.readText(`${where}/.lock`)).toBe(staleLock);
      expect(await treeOf(remote, where)).toEqual(before);
      port.close();
    },
  );

  /**
   * 远端文件系统代理:`arm()` 之后,下一次取存储锁(link 到 `.lock`、再删掉锁的临时文件)一完成就执行 `onTaken`
   * (此时已持锁、锁内核验尚未开始)。
   */
  function lockHook(
    remote: MemFs,
    onTaken: () => Promise<void>,
    over: Partial<RemoteStoreDeps> = {},
  ) {
    let armed = false;
    let linked = false;
    let fired = false;
    const fs = new Proxy(remote as unknown as FsPort, {
      get(t, key, r) {
        const v = Reflect.get(t, key, r) as unknown;
        if (typeof v !== 'function') return v;
        const f = (v as (...a: unknown[]) => Promise<unknown>).bind(t);
        if (key === 'link')
          return async (from: string, to: string) => {
            await f(from, to);
            if (armed && to === `${REMOTE_DIR}/.lock`) linked = true;
          };
        if (key === 'unlink')
          return async (p: string) => {
            await f(p);
            if (armed && linked && p.startsWith(`${REMOTE_DIR}/.lock.tmp-`)) {
              armed = false;
              fired = true;
              await onTaken();
            }
          };
        return f;
      },
    });
    const s = sessionPort(fs, { over });
    return {
      port: s.port,
      ended: s.ended,
      arm: () => void ((armed = true), (linked = false)),
      fired: () => fired,
    };
  }

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-GUARD-IN-LOCK
  it('取得存储锁的那一刻目录被换掉 -> 锁内复核拒,零删除;原会话退出之后新会话重跑清净', async () => {
    const remote = seededRemote();
    addVictim(remote, { revoked: true });
    // 远端进程存活表:第一个会话(进程 900)在,直到它退出;重跑的会话是另一个进程(901)
    const alive = new Set([900]);
    const isPidAlive = (pid: number): boolean => alive.has(pid);
    const h = lockHook(remote, async () => void (await swap(remote, 'dir')), {
      pid: 900,
      isPidAlive,
    });
    expect(await h.port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
    const before = await treeOf(remote, VICTIM);
    h.arm();
    expect(await outcome(h.port.deleteResidue())).toMatchObject({
      ok: false,
      code: 'E_PATH_PERMS',
      reason: 'dir_replaced',
    });
    expect(h.fired()).toBe(true);
    // 受害目录(现在在原路径)逐字节不变:没有留下锁
    expect(await treeOf(remote, REMOTE_DIR)).toEqual(before);
    expect(remote.exists(`${REMOTE_DIR}/.lock`)).toBe(false);
    // 本次持有的锁随原目录一起被挪走,按路径释放时找不到它,留在被挪走的目录里(远端助手是同主机的死进程,可回收)
    expect(remote.exists(`${MOVED}/.lock`)).toBe(true);
    expect(JSON.parse(remote.readText(`${MOVED}/.lock`))).toMatchObject({
      host: 'remote',
      pid: 900,
    });
    expect(remote.exists(`${MOVED}/current`)).toBe(true);
    // 原会话关闭并确认已退出(远端助手自己报 closed),它的进程从存活表里去掉
    h.port.close();
    expect(await h.ended()).toEqual([{ kind: 'closed' }]);
    alive.delete(900);
    // 原目录挪回原路径之后,新起的会话(另一个进程)从头重跑:写撤销记录(已在)、回收那把遗留锁、删到只剩 owner 与 revoked
    await remote.rename(REMOTE_DIR, VICTIM);
    await remote.rename(MOVED, REMOTE_DIR);
    const again = sessionPort(remote, { over: { pid: 901, isPidAlive } });
    alive.add(901);
    expect(await again.port.createRevoked(revokedRecord('demo', AT0))).toBe('present');
    expect(await again.port.deleteResidue()).toBe(6);
    expect(remote.list(REMOTE_DIR)).toEqual([REMOTE_FILES.owner, REMOTE_FILES.revoked]);
    expect(await again.port.countResidue()).toEqual({ residue: 0, liveTokens: 0 });
    expect(await treeOf(remote, VICTIM)).toEqual(before);
    again.port.close();
    expect(await again.ended()).toEqual([{ kind: 'closed' }]);
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-REVOKE-OWNER
  it('等锁期间 owner 被换成别的项目(目录不变)-> 锁内读归属拒 E_STORE_CORRUPT{not_owned},不写撤销记录', async () => {
    const remote = seededRemote();
    const h = lockHook(remote, async () =>
      remote.overwrite(`${REMOTE_DIR}/${REMOTE_FILES.owner}`, ownerRecord('other', 'fixture')),
    );
    expect((await h.port.readRecords()).revoked).toBeNull();
    h.arm();
    expect(await outcome(h.port.createRevoked(revokedRecord('demo', AT0)))).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
    expect(h.fired()).toBe(true);
    expect(remote.exists(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`)).toBe(false);
    h.port.close();
  });

  // M-RP-SSH-BIND-SAME 与 M-RP-SSH-HOLD-SAME 同时去掉才红(单独去掉一条由另一条拦住;各自的用例见下两条)
  it('握手核验期间目录被换掉 -> 握手拒 E_PATH_PERMS{dir_replaced},不绑定换进来的目录', async () => {
    const remote = seededRemote();
    addVictim(remote, { revoked: true });
    let armed = true;
    // 握手里对存放目录本身的第一次 lstat(取身份)一返回,就把受害目录挪到原路径
    const fs = new Proxy(remote as unknown as FsPort, {
      get(t, key, r) {
        const v = Reflect.get(t, key, r) as unknown;
        if (typeof v !== 'function') return v;
        const f = (v as (...a: unknown[]) => Promise<unknown>).bind(t);
        if (key === 'lstat')
          return async (p: string) => {
            const st = await f(p);
            if (armed && p === REMOTE_DIR) {
              armed = false;
              await swap(remote, 'dir');
            }
            return st;
          };
        return f;
      },
    });
    const port = createSshPurgePort({
      dest: DEST,
      spawn: inprocSpawn(() => remoteDeps(fs)).spawn,
      env: {},
      after,
    });
    expect(await outcome(port.readRecords())).toEqual({
      ok: false,
      code: 'E_PATH_PERMS',
      reason: 'dir_replaced',
    });
    expect(armed).toBe(false);
    port.close();
  });

  /** 只把对存放目录本身的 `lstat` / `opendir` 交给钩子(`n` = 这是对它的第几次 lstat,从 1 数),其余原样转发。 */
  function dirHooks(
    remote: MemFs,
    h: { lstat?: (n: number) => Promise<void>; opendir?: () => Promise<void> },
  ): FsPort {
    let n = 0;
    return new Proxy(remote as unknown as FsPort, {
      get(t, key, r) {
        const v = Reflect.get(t, key, r) as unknown;
        if (typeof v !== 'function') return v;
        const f = (v as (...a: unknown[]) => Promise<unknown>).bind(t);
        if (key === 'lstat' && h.lstat !== undefined)
          return async (p: string) => {
            if (p === REMOTE_DIR) await h.lstat?.(++n);
            return f(p);
          };
        if (key === 'opendir' && h.opendir !== undefined)
          return async (p: string) => {
            const out = await f(p);
            if (p === REMOTE_DIR) await h.opendir?.();
            return out;
          };
        return f;
      },
    });
  }

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-HOLD-SAME
  it('握手打开目录句柄之后、核验之前目录被换掉 -> 握手即拒 E_PATH_PERMS{dir_replaced}(会话以 hello_refused 结束,不发后续帧)', async () => {
    const remote = seededRemote();
    addVictim(remote, { revoked: true });
    let armed = true;
    const fs = dirHooks(remote, {
      opendir: async () => {
        if (!armed) return;
        armed = false;
        await swap(remote, 'dir');
      },
    });
    const s = sessionPort(fs);
    expect(await outcome(s.port.readRecords())).toEqual({
      ok: false,
      code: 'E_PATH_PERMS',
      reason: 'dir_replaced',
    });
    expect(armed).toBe(false);
    s.port.close();
    expect(await s.ended()).toEqual([{ kind: 'violation', reason: 'hello_refused' }]);
    expect(s.sent).toEqual(['hello']);
    // MUTATION-ANCHOR(测试侧): M-RP-SSH-BIND-RELEASE(拒绝路径也关掉已打开的目录句柄)
    expect(remote.openHandleCount()).toBe(0);
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-BIND-SAME
  it('握手核验期间目录被换走、核验完又换回(核验的是另一个目录)-> 握手拒 E_PATH_PERMS{dir_replaced},不绑定未经核验的原目录', async () => {
    // 先数一次正常握手里对存放目录本身的 lstat 次数 N:第 1 次 = 核验前取身份,第 N 次 = 核验后取身份
    let total = 0;
    const probe = new Session({
      spawn: inprocSpawn(() =>
        remoteDeps(dirHooks(seededRemote(), { lstat: async () => void total++ })),
      ).spawn,
      file: 'ssh',
      args: [],
      env: {},
      after,
    });
    expect(await probe.hello(REMOTE_DIR)).toBe('present');
    probe.close();
    expect(total).toBeGreaterThan(2);
    // 原目录权限不合(0755):核验它必拒。打开句柄之后换成合规的受害目录,第 N 次 lstat 之前换回原目录
    const remote = seededRemote();
    remote.setMode(REMOTE_DIR, 0o755);
    addVictim(remote, { revoked: true });
    let swapped = false;
    let back = false;
    const fs = dirHooks(remote, {
      opendir: async () => {
        if (swapped) return;
        swapped = true;
        await swap(remote, 'dir');
      },
      lstat: async (n) => {
        if (!swapped || back || n !== total) return;
        await remote.rename(REMOTE_DIR, VICTIM);
        await remote.rename(MOVED, REMOTE_DIR);
        back = true;
      },
    });
    const s = sessionPort(fs);
    expect(await outcome(s.port.readRecords())).toEqual({
      ok: false,
      code: 'E_PATH_PERMS',
      reason: 'dir_replaced',
    });
    expect(back).toBe(true);
    s.port.close();
    expect(await s.ended()).toEqual([{ kind: 'violation', reason: 'hello_refused' }]);
    expect(s.sent).toEqual(['hello']);
    // MUTATION-ANCHOR(测试侧): M-RP-SSH-BIND-RELEASE(拒绝路径也关掉已打开的目录句柄)
    expect(remote.openHandleCount()).toBe(0);
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-HOLD
  // MUTATION-ANCHOR(测试侧): M-RP-SSH-HOLD-RELEASE
  it.each(['revoke', 'delete'] as const)(
    '原目录被删、文件系统把同一 dev:ino 分配给新建的合规替代目录(%s 之前)-> 拒 E_PATH_PERMS{dir_replaced},替代目录不变;会话结束释放句柄',
    async (when) => {
      const remote = seededRemote();
      const id = remote.identity(REMOTE_DIR);
      const s = sessionPort(remote);
      if (when === 'revoke') expect((await s.port.readRecords()).revoked).toBeNull();
      else expect(await s.port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
      // 删掉原目录,请文件系统把原 inode 编号分给下一个新建的对象,再在原路径建一个同项目、同属主、同权限的目录
      remote.removeTree(REMOTE_DIR);
      remote.reuseIdentity(id);
      initMem(remote, REMOTE_DIR, 'demo');
      remote.writeFile(`${REMOTE_DIR}/current`, '{"release_id":"x1"}', 0o600);
      remote.writeFile(`${REMOTE_DIR}/releases/x1/index.md`, '# x1\n', 0o600);
      if (when === 'delete')
        remote.writeFile(
          `${REMOTE_DIR}/${REMOTE_FILES.revoked}`,
          revokedRecord('demo', AT0),
          0o600,
        );
      const before = await treeOf(remote, REMOTE_PARENT);
      const r = await outcome(
        when === 'revoke'
          ? s.port.createRevoked(revokedRecord('demo', AT0))
          : s.port.deleteResidue(),
      );
      expect(r).toEqual({ ok: false, code: 'E_PATH_PERMS', reason: 'dir_replaced' });
      expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
      // 会话持有原目录的句柄:原 inode 没被回收,替代目录拿不到同一身份
      expect(remote.identity(REMOTE_DIR)).not.toBe(id);
      s.port.close();
      expect(await s.ended()).toEqual([{ kind: 'closed' }]);
      expect(remote.openHandleCount()).toBe(0);
      // 句柄释放之后这个编号才可再分配(对照:证明上面的「拿不到」来自持有句柄)
      remote.removeTree(REMOTE_DIR);
      remote.reuseIdentity(id);
      remote.mkdirp(REMOTE_DIR, 0o700);
      expect(remote.identity(REMOTE_DIR)).toBe(id);
    },
  );

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-BIND-PROJECT(绑定只在归属核过、撤销记录写成之后)
  it.each(['归属不符', '写撤销记录时远端 I/O 失败'] as const)(
    'purge_revoke 失败(%s)之后,同一会话直接删除 -> E_INTERNAL{purge_order},残留不变(即使合法撤销记录已另行备好)',
    async (how) => {
      const remote = seededRemote();
      const ownerPath = `${REMOTE_DIR}/${REMOTE_FILES.owner}`;
      const ownerBytes = remote.readText(ownerPath);
      if (how === '归属不符') remote.overwrite(ownerPath, ownerRecord('other', 'fixture'));
      const faulty = faultyFs(remote, how === '归属不符' ? -1 : 0);
      const s = sessionPort(faulty.fs);
      const r = await outcome(s.port.createRevoked(revokedRecord('demo', AT0)));
      if (how === '归属不符')
        expect(r).toEqual({ ok: false, code: 'E_STORE_CORRUPT', reason: 'not_owned' });
      else {
        expect(faulty.fired()).toBe(true);
        expect(r).toMatchObject({ ok: false, code: 'E_INTERNAL' });
      }
      expect(remote.exists(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`)).toBe(false);
      // 另行备好合法、项目相符的 owner 与撤销记录(只差本会话没有成功的 purge_revoke)
      remote.overwrite(ownerPath, ownerBytes);
      remote.writeFile(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`, revokedRecord('demo', AT0), 0o600);
      const before = await treeOf(remote, REMOTE_PARENT);
      expect(await outcome(s.port.deleteResidue())).toEqual({
        ok: false,
        code: 'E_INTERNAL',
        reason: 'purge_order',
      });
      expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
      expect(residueOf(remote)).toBe(6);
      expect(s.sent).toEqual(['hello', 'purge_revoke', 'purge_delete']);
      s.port.close();
    },
  );

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-GUARD-RECORDS
  it('读记录之前目录被换掉 -> 拒,不交出另一个目录的记录', async () => {
    const remote = seededRemote();
    addVictim(remote, { revoked: true });
    const port = portOf(remote);
    expect((await port.readRecords()).revoked).toBeNull();
    await swap(remote, 'dir');
    expect(await outcome(port.readRecords())).toEqual({
      ok: false,
      code: 'E_PATH_PERMS',
      reason: 'dir_replaced',
    });
    port.close();
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-DELETE-OWNER
  it('撤销记录写成之后 owner 被换成别的项目 -> 删除被拒 E_STORE_CORRUPT{not_owned},零删除', async () => {
    const remote = seededRemote();
    const port = portOf(remote);
    expect(await port.createRevoked(revokedRecord('demo', '2026-06-01T08:00:00.000Z'))).toBe(
      'created',
    );
    remote.overwrite(`${REMOTE_DIR}/${REMOTE_FILES.owner}`, ownerRecord('other', 'fixture'));
    const before = await treeOf(remote, REMOTE_PARENT);
    expect(await outcome(port.deleteResidue())).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    port.close();
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-DELETE-REVOKED
  it('撤销记录写成之后被改成别的项目(owner 不变)-> 删除被拒 E_STORE_CORRUPT{not_owned},零删除', async () => {
    const remote = seededRemote();
    const port = portOf(remote);
    expect(await port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
    remote.overwrite(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`, revokedRecord('other', AT0));
    const before = await treeOf(remote, REMOTE_PARENT);
    expect(await outcome(port.deleteResidue())).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    port.close();
  });

  it('写撤销记录并读回之后,owner 与撤销记录同时改成另一项目(目录对象不变)-> 删除被拒 E_STORE_CORRUPT{not_owned},零删除', async () => {
    const remote = seededRemote();
    const port = portOf(remote);
    const id = remote.identity(REMOTE_DIR);
    expect(await port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
    expect((await port.readRecords()).revoked).not.toBeNull();
    remote.overwrite(`${REMOTE_DIR}/${REMOTE_FILES.owner}`, ownerRecord('other', 'fixture'));
    remote.overwrite(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`, revokedRecord('other', AT0));
    const before = await treeOf(remote, REMOTE_PARENT);
    expect(await outcome(port.deleteResidue())).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
    expect(remote.identity(REMOTE_DIR)).toBe(id);
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    port.close();
  });

  // MUTATION-ANCHOR(测试侧): M-RC-PURGE-ORDER-SSH(已绑定会话不等于仍已撤销)
  it('本会话写过并读回撤销记录(已绑定)之后记录消失 -> 删除被拒 E_INTERNAL{purge_order},零删除', async () => {
    const remote = seededRemote();
    const port = portOf(remote);
    expect(await port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
    expect((await port.readRecords()).revoked).not.toBeNull();
    await remote.unlink(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`);
    const before = await treeOf(remote, REMOTE_PARENT);
    expect(await outcome(port.deleteResidue())).toEqual({
      ok: false,
      code: 'E_INTERNAL',
      reason: 'purge_order',
    });
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    expect(residueOf(remote)).toBe(6);
    port.close();
  });

  it('树快照比较链接目标:同名链接被换指向时快照不相等', async () => {
    const remote = seededRemote();
    const before = await treeOf(remote, REMOTE_PARENT);
    await remote.unlink(`${REMOTE_DIR}/escape`);
    remote.symlink(`${OUTSIDE}/deep`, `${REMOTE_DIR}/escape`);
    expect(await treeOf(remote, REMOTE_PARENT)).not.toEqual(before);
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-DELETE-BOUND
  it('本会话没有写过撤销记录就删除(撤销记录早已在)-> E_INTERNAL{purge_order},零删除;本会话 purge_revoke 之后才删', async () => {
    const remote = seededRemote();
    remote.writeFile(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`, revokedRecord('demo', AT0), 0o600);
    const port = portOf(remote);
    const before = await treeOf(remote, REMOTE_PARENT);
    expect(await outcome(port.deleteResidue())).toEqual({
      ok: false,
      code: 'E_INTERNAL',
      reason: 'purge_order',
    });
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    // MUTATION-ANCHOR(测试侧): M-RP-SSH-BIND-PROJECT
    expect(await port.createRevoked(revokedRecord('demo', '2026-06-02T08:00:00.000Z'))).toBe(
      'present',
    );
    expect(await port.deleteResidue()).toBe(6);
    expect(remote.list(REMOTE_DIR)).toEqual([REMOTE_FILES.owner, REMOTE_FILES.revoked]);
    expect(remote.readText(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`)).toBe(
      new TextDecoder().decode(revokedRecord('demo', AT0)),
    );
    port.close();
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-REBIND
  it('会话已绑定 demo,owner 被换成 other 后再以 other 写撤销记录 -> 拒 E_STORE_CORRUPT{not_owned},不改绑定,删除仍被拒', async () => {
    const remote = seededRemote();
    const port = portOf(remote);
    expect(await port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
    remote.overwrite(`${REMOTE_DIR}/${REMOTE_FILES.owner}`, ownerRecord('other', 'fixture'));
    remote.overwrite(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`, revokedRecord('other', AT0));
    const before = await treeOf(remote, REMOTE_PARENT);
    expect(await outcome(port.createRevoked(revokedRecord('other', AT0)))).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
    expect(await outcome(port.deleteResidue())).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    port.close();
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-REVOKE-SHAPE
  it.each([
    ['不是 JSON', 'not json'],
    ['是数组', '[]'],
    ['缺 project', '{"v":1}'],
    ['project 不是字符串', '{"project":42,"v":1}'],
    ['是 null', 'null'],
  ])('owner %s -> 写撤销记录被拒 E_STORE_CORRUPT{owner_shape},零写', async (_n, text) => {
    const remote = seededRemote();
    remote.overwrite(`${REMOTE_DIR}/${REMOTE_FILES.owner}`, text);
    const port = portOf(remote);
    const before = await treeOf(remote, REMOTE_PARENT);
    expect(await outcome(port.createRevoked(revokedRecord('demo', AT0)))).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'owner_shape',
    });
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    port.close();
  });

  it('撤销记录不是 JSON 对象 -> 删除被拒 E_STORE_CORRUPT{revoked_shape},零删除', async () => {
    const remote = seededRemote();
    remote.writeFile(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`, '[1]', 0o600);
    const port = portOf(remote);
    const before = await treeOf(remote, REMOTE_PARENT);
    expect(await outcome(port.deleteResidue())).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'revoked_shape',
    });
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
    port.close();
  });
});

describe('安全清除能力协商(§20.19 第 1 条):两个变更操作各自独立核对,只读操作不核', () => {
  const CAPS: Array<[string, unknown]> = [
    ['缺失(旧版助手)', MISSING],
    ['未知版本 2', 2],
    ['字符串 "1"', '1'],
    ['布尔 true', true],
    ['null', null],
  ];

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-CAP
  it.each(CAPS)(
    '握手应答 purge_cap %s -> createRevoked 直接拒 E_BACKEND_PROTO{purge_capability},purge_revoke 帧未发出,远端零写',
    async (_n, cap) => {
      const remote = seededRemote();
      const before = await treeOf(remote, REMOTE_PARENT);
      const s = sessionPort(remote, { wrap: withPurgeCap(cap) });
      expect(await outcome(s.port.createRevoked(revokedRecord('demo', AT0)))).toEqual({
        ok: false,
        code: 'E_BACKEND_PROTO',
        reason: 'purge_capability',
      });
      expect(s.sent).toEqual(['hello']);
      expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
      s.port.close();
    },
  );

  it.each(CAPS)(
    '握手应答 purge_cap %s -> deleteResidue 直接拒 E_BACKEND_PROTO{purge_capability},purge_delete 帧未发出,远端零删除(撤销记录早已在)',
    async (_n, cap) => {
      const remote = seededRemote();
      remote.writeFile(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`, revokedRecord('demo', AT0), 0o600);
      const before = await treeOf(remote, REMOTE_PARENT);
      const s = sessionPort(remote, { wrap: withPurgeCap(cap) });
      expect(await outcome(s.port.deleteResidue())).toEqual({
        ok: false,
        code: 'E_BACKEND_PROTO',
        reason: 'purge_capability',
      });
      expect(s.sent).toEqual(['hello']);
      expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
      s.port.close();
    },
  );

  it.each(CAPS)(
    '握手应答 purge_cap %s -> 两个只读操作照常(purge_records、purge_list 帧照发)',
    async (_n, cap) => {
      const remote = seededRemote();
      remote.writeFile(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`, revokedRecord('demo', AT0), 0o600);
      const s = sessionPort(remote, { wrap: withPurgeCap(cap) });
      expect((await s.port.readRecords()).revoked).not.toBeNull();
      expect(await s.port.countResidue()).toEqual({ residue: 6, liveTokens: 0 });
      expect(s.sent).toEqual(['hello', 'purge_records', 'purge_list']);
      s.port.close();
    },
  );

  it('对照:握手应答 purge_cap 恰为 1 -> 两种变更帧照发', async () => {
    const remote = seededRemote();
    const s = sessionPort(remote);
    expect(await s.port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
    expect(await s.port.deleteResidue()).toBe(6);
    expect(s.sent).toEqual(['hello', 'purge_revoke', 'purge_delete']);
    s.port.close();
  });

  it('旧版助手、远端已有撤销记录与残留 -> status --remote 照常列举:purge_incomplete,残留 6,退出码 7,远端零删除', async () => {
    const remote = seededRemote();
    const m = await machineOf(remote, { oldHelper: true });
    remote.writeFile(`${REMOTE_DIR}/${REMOTE_FILES.revoked}`, revokedRecord('demo', m.at), 0o600);
    const before = await treeOf(remote, REMOTE_PARENT);
    const s = await m.status();
    expect(s.code).toBe(7);
    expect(JSON.parse(s.out)).toEqual({
      purge: 'purge_incomplete',
      revoked_at: m.at,
      residue: 6,
      live_tokens: 0,
    });
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
  });
});

/** 一次完整清除在本机发出的调用序列(`runPurge` 的固定次序;第二次 `readRecords` 是写撤销记录之后的读回)。 */
const CALLS = 6;

/**
 * 本机在第 `at` 次调用(从 0 数)处中断:`before` = 发出之前退出;`after` = 远端做完、应答丢失(调用照常执行,结果作废)。
 * 之后的调用一律抛错(会话随命令结束关闭)。
 */
function crashing(
  p: PurgePort,
  at: number,
  when: 'before' | 'after',
  onFire: () => void,
): PurgePort {
  let n = 0;
  let dead = false;
  const gate = async <T>(f: () => Promise<T>): Promise<T> => {
    if (dead) throw new Error('client_crash');
    if (n++ !== at) return f();
    dead = true;
    onFire();
    if (when === 'after') await f();
    throw new Error('client_crash');
  };
  return {
    writerStop: p.writerStop,
    readRecords: () => gate(() => p.readRecords()),
    revokeTokens: (a) => gate(() => p.revokeTokens(a)),
    createRevoked: (b) => gate(() => p.createRevoked(b)),
    deleteResidue: () => gate(() => p.deleteResidue()),
    countResidue: () => gate(() => p.countResidue()),
  };
}

/**
 * 远端文件写操作的故障注入:第 k 次(从 0 数)抛 I/O 错误,只抛一次;`k < 0` 只计数不注入。计入的操作:按路径的
 * unlink / rmdir / chmod / link / rename / mkdir / fsyncDir,以写方式 open,以及这些 open 得到的句柄上的 write / fsync。
 * 存储锁自己的文件(`.lock*`)不计入:锁原语的中断恢复由 test/lock 覆盖,远端时钟在本文件里是固定的,锁回收目录残留会让
 * 取锁空转到用例超时,而不是给出断言失败。
 */
const BY_PATH = new Set(['unlink', 'rmdir', 'chmod', 'link', 'rename', 'mkdir', 'fsyncDir']);
const BY_FD = new Set(['write', 'fsync']);
function faultyFs(fs: MemFs, k: number): { fs: FsPort; fired(): boolean; count(): number } {
  let n = 0;
  let hit = false;
  const fds = new Set<number>();
  const counted = (p: unknown): boolean => typeof p === 'string' && !p.includes('/.lock');
  const tick = (): boolean => {
    const fire = n++ === k;
    if (fire) hit = true;
    return fire;
  };
  const eio = (): Promise<never> => Promise.reject(new Error('EIO'));
  const proxy = new Proxy(fs as unknown as FsPort, {
    get(t, key, r) {
      const v = Reflect.get(t, key, r) as unknown;
      if (typeof v !== 'function' || typeof key !== 'string') return v;
      const f = (v as (...a: unknown[]) => Promise<unknown>).bind(t);
      if (key === 'open')
        return async (...a: unknown[]) => {
          if (a[1] === 'read' || !counted(a[0])) return f(...a);
          if (tick()) return eio();
          const fd = (await f(...a)) as number;
          fds.add(fd);
          return fd;
        };
      if (BY_FD.has(key))
        return (...a: unknown[]) => (fds.has(a[0] as number) && tick() ? eio() : f(...a));
      if (key === 'close')
        return (...a: unknown[]) => {
          fds.delete(a[0] as number);
          return f(...a);
        };
      if (BY_PATH.has(key)) return (...a: unknown[]) => (counted(a[0]) && tick() ? eio() : f(...a));
      return f;
    },
  });
  return { fs: proxy, fired: () => hit, count: () => n };
}

type Attempt = { t: 'client'; at: number; when: 'before' | 'after' } | { t: 'remote'; k: number };

/** 树里撤销记录那一行单独比(它的时间取决于第一次写成的时刻),其余逐行比。 */
const REVOKED_LINE = `demo/${REMOTE_FILES.revoked} = `;
const withoutRevoked = (t: string[]): string[] => t.filter((l) => !l.startsWith(REVOKED_LINE));
const REVOKED_PATH = `${REMOTE_DIR}/${REMOTE_FILES.revoked}`;

/** 存放目录里除保留名字之外的顶层名字数(原始列举,不经被测代码)。 */
const residueOf = (remote: MemFs): number =>
  remote.list(REMOTE_DIR).filter((n) => !['owner', 'revoked', '.lock'].includes(n)).length;

/**
 * 一个世界:种好的远端 + 本机;`attempt` 跑一次可能中断的清除(时钟每次往后走一分钟,重跑若覆写撤销记录时间就会变),
 * 之后核:撤销记录一经写成字节不再变;目录外不变;`status --remote` 的读回与远端实际状态精确一致。
 */
async function worldOf() {
  const remote = seededRemote();
  const outside = await treeOf(remote, OUTSIDE);
  const m = await machineOf(remote);
  const cfg = await m.e.cfg();
  const flags = remotePurgeFlagsOf({ confirm: 'demo', writersStopped: false });
  const prod = purgeAssemblyOf(m.e.host);
  let first: string | null = null;
  let tick = 0;
  return {
    remote,
    m,
    /** `fired` = 故障确已注入;`ok` = 这次命令是否正常结束。 */
    async attempt(a: Attempt): Promise<{ fired: boolean; ok: boolean }> {
      let clientFired = false;
      const assemble: PurgeAssembly =
        a.t === 'remote'
          ? prod
          : (c) => {
              const x = prod(c);
              return {
                ...x,
                port: crashing(x.port, a.at, a.when, () => void (clientFired = true)),
              };
            };
      const faulty = a.t === 'remote' ? faultyFs(remote, a.k) : null;
      m.useFs(faulty?.fs ?? remote);
      const now = new Date(Date.parse(m.at) + ++tick * 60_000);
      const res = await settled(
        cmdRemotePurge(cfg, flags, { clock: { now: () => now }, emit: () => undefined, assemble }),
      );
      m.useFs(remote);
      if (first === null && remote.exists(REVOKED_PATH)) first = remote.readText(REVOKED_PATH);
      if (first !== null) expect(remote.readText(REVOKED_PATH)).toBe(first);
      expect(await treeOf(remote, OUTSIDE)).toEqual(outside);
      const s = await m.status();
      const seen = JSON.parse(s.out) as Record<string, unknown>;
      if (first === null) expect(seen).toEqual({ purge: 'not_revoked' });
      else {
        const residue = residueOf(remote);
        expect(seen).toEqual({
          purge: residue === 0 ? 'purged' : 'purge_incomplete',
          revoked_at: (JSON.parse(first) as { at: string }).at,
          residue,
          live_tokens: 0,
        });
      }
      expect(s.code).toBe(seen['purge'] === 'purge_incomplete' ? 7 : 0);
      return { fired: faulty === null ? clientFired : faulty.fired(), ok: res.ok };
    },
    /** 收尾:重跑到清净,除撤销记录外与参照逐行相同,撤销记录是第一次写成的字节;再跑零删除、树不变。 */
    async finish(want: string[]): Promise<void> {
      const at = first === null ? m.at : (JSON.parse(first) as { at: string }).at;
      const done = await m.purge();
      expect(`${done.code}|${done.err}`).toBe('0|');
      expect(JSON.parse(done.out)).toMatchObject({
        purge: 'purged',
        revoked_at: at,
        residue: 0,
        writers: 'locked',
      });
      const final = await treeOf(remote, REMOTE_PARENT);
      expect(withoutRevoked(final)).toEqual(want);
      expect(final.filter((l) => l.startsWith(REVOKED_LINE))).toEqual([
        `${REVOKED_LINE}${new TextDecoder().decode(revokedRecord('demo', at))}`,
      ]);
      const again = await m.purge();
      expect(JSON.parse(again.out)).toMatchObject({ purge: 'purged', deleted: 0, revoked_at: at });
      expect(await treeOf(remote, REMOTE_PARENT)).toEqual(final);
    },
  };
}

/** 参照:同一初始远端一次跑完(撤销记录行另比)。 */
async function referenceTree(): Promise<string[]> {
  const ref = seededRemote();
  const m = await machineOf(ref);
  expect((await m.purge()).code).toBe(0);
  return withoutRevoked(await treeOf(ref, REMOTE_PARENT));
}

describe('中断后重跑(逐个故障点):最终状态与一次跑完相同', () => {
  it('本机在 6 次调用的每一次之前退出、或该次应答丢失,之后重跑清净', async () => {
    const want = await referenceTree();
    for (let at = 0; at < CALLS; at++)
      for (const when of ['before', 'after'] as const) {
        const w = await worldOf();
        // 每个调用点都真的到达并中断了这次命令
        expect(await w.attempt({ t: 'client', at, when }), `${at}/${when}`).toEqual({
          fired: true,
          ok: false,
        });
        await w.finish(want);
      }
  }, 120_000);

  it('远端每一次文件写操作分别失败一次(逐个确认真的注入了),之后重跑清净', async () => {
    const want = await referenceTree();
    // 先数一次完整清除里计入的写操作有多少个
    const probe = await worldOf();
    const counter = faultyFs(probe.remote, -1);
    probe.m.useFs(counter.fs);
    expect((await probe.m.purge()).code).toBe(0);
    const total = counter.count();
    expect(total).toBeGreaterThan(10);
    for (let k = 0; k < total; k++) {
      const w = await worldOf();
      expect((await w.attempt({ t: 'remote', k })).fired, `k=${k}`).toBe(true);
      await w.finish(want);
    }
  }, 180_000);
});

describe('属性(fast-check):任意中断序列后重跑,最终状态与一次跑完相同', () => {
  it('本机在任一次调用前后中断、或远端任一次文件写失败,任意组合 1–4 次之后重跑清净;撤销时间取第一次写成的值;再跑零删除;目录外不变;status --remote 每步读回与远端状态一致', async () => {
    const want = await referenceTree();
    await holds(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc
              .tuple(
                fc.integer({ min: 0, max: CALLS - 1 }),
                fc.constantFrom('before' as const, 'after' as const),
              )
              .map(([at, when]): Attempt => ({ t: 'client', at, when })),
            fc.integer({ min: 0, max: 30 }).map((k): Attempt => ({ t: 'remote', k })),
          ),
          { minLength: 1, maxLength: 4 },
        ),
        async (attempts) => {
          const w = await worldOf();
          for (const a of attempts) await w.attempt(a);
          await w.finish(want);
        },
      ),
      { numRuns: 40, seed: 20261223 },
    );
  }, 240_000);
});
