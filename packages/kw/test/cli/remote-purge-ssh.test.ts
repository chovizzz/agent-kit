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
import { REMOTE_FILES, ownerRecord, revokedRecord } from '../../src/remote/server.js';
import { createSshPurgePort, sshDestOf } from '../../src/remote/ssh-transport.js';
import { canonicalJson } from '../../src/util/hash.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import type { MemFs } from '../helpers/mem-fs.js';
import { outcome } from '../helpers/outcome.js';
import { holds } from '../helpers/prop.js';
import { settled } from '../helpers/settled.js';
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
    out.push(st.kind === 'symlink' ? `${rel} -> link` : `${rel} = ${fs.readText(p)}`);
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

/** 本机:`kw init --fixture` 之后改成 ssh 配置;ssh 子进程换成进程内远端(远端文件系统可逐会话替换)。 */
async function machineOf(remote: MemFs, o: { exitCode?: number } = {}) {
  let active: FsPort = remote;
  const inner = inprocSpawn(() => remoteDeps(active), { exitCode: () => o.exitCode ?? null });
  const e = cliEnv({ host: { sshPorts: () => ({ spawn: inner.spawn }) } });
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  const y = e.mem.readText(CONFIG);
  if (!y.includes('  approvals: []')) assert.fail('init 模板变了');
  e.mem.writeFile(CONFIG, y.replace('  approvals: []', approvals) + sshBlock, 0o600);
  return {
    e,
    inner,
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
  });

  it('ssh 自身失败(退出码 255)-> 非零退出、零输出,不报清净', async () => {
    const remote = seededRemote();
    const before = await treeOf(remote, REMOTE_PARENT);
    const m = await machineOf(remote, { exitCode: 255 });
    const r = await m.purge();
    expect(r.code).not.toBe(0);
    expect(r.out).toBe('');
    expect(await treeOf(remote, REMOTE_PARENT)).toEqual(before);
  });

  it('cloudflare 配置 -> 开门表处拒,零 ssh 子进程(删除装配随 6b3)', async () => {
    const m = await machineOf(seededRemote());
    const cfg = await m.e.cfg();
    let assembled = 0;
    const prod = purgeAssemblyOf(m.e.host);
    const r = await settled(
      cmdRemotePurge(
        { project: cfg.project, storage: { ...cfg.storage, backend: 'cloudflare' } },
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
    expect(r).toMatchObject({ ok: false, code: 'E_BACKEND_UNAVAILABLE' });
    expect(assembled).toBe(0);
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

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-GUARD-BEFORE-LOCK
  it('目录被换成带陈旧锁的另一个目录 -> 取锁之前就拒,对方的陈旧锁不被回收', async () => {
    const remote = seededRemote();
    addVictim(remote, { revoked: true, staleLock: true });
    const port = portOf(remote);
    expect(await port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
    const before = await treeOf(remote, VICTIM);
    expect(before).toContain(
      `.lock = ${canonicalJson({ host: 'remote', nonce: 'stale', pid: 1, ts: '2026-06-01T07:00:00.000Z' })}`,
    );
    const where = await swap(remote, 'link');
    expect((await outcome(port.deleteResidue())).ok).toBe(false);
    expect(await treeOf(remote, where)).toEqual(before);
    port.close();
  });

  // MUTATION-ANCHOR(测试侧): M-RP-SSH-GUARD-IN-LOCK
  it('取得存储锁的那一刻目录被换掉 -> 锁内复核拒,零删除', async () => {
    const remote = seededRemote();
    addVictim(remote, { revoked: true });
    let armed = false;
    let linked = false;
    let fired = false;
    // 远端文件系统代理:装好之后,取锁(link 到 .lock、再删掉锁的临时文件)一完成就把受害目录挪到原路径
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
              await swap(remote, 'dir');
            }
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
    expect(await port.createRevoked(revokedRecord('demo', AT0))).toBe('created');
    const before = await treeOf(remote, VICTIM);
    armed = true;
    expect(await outcome(port.deleteResidue())).toMatchObject({
      ok: false,
      code: 'E_PATH_PERMS',
      reason: 'dir_replaced',
    });
    expect(fired).toBe(true);
    expect(await treeOf(remote, REMOTE_DIR)).toEqual(before);
    port.close();
  });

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

const STEPS = [
  'readRecords',
  'revokeTokens',
  'createRevoked',
  'deleteResidue',
  'countResidue',
] as const;
type Step = (typeof STEPS)[number];

/**
 * 本机在某一步中断:`before` = 那一步发出之前退出;`after` = 那一步在远端做完、应答丢失(调用照常执行,结果作废)。
 * 之后的调用一律抛错(会话随命令结束关闭)。
 */
function crashing(p: PurgePort, at: Step, when: 'before' | 'after'): PurgePort {
  let dead = false;
  const gate = async <T>(name: Step, f: () => Promise<T>): Promise<T> => {
    if (dead) throw new Error('client_crash');
    if (name !== at) return f();
    dead = true;
    if (when === 'after') await f();
    throw new Error('client_crash');
  };
  return {
    writerStop: p.writerStop,
    readRecords: () => gate('readRecords', () => p.readRecords()),
    revokeTokens: (a) => gate('revokeTokens', () => p.revokeTokens(a)),
    createRevoked: (b) => gate('createRevoked', () => p.createRevoked(b)),
    deleteResidue: () => gate('deleteResidue', () => p.deleteResidue()),
    countResidue: () => gate('countResidue', () => p.countResidue()),
  };
}

/** 远端文件写操作(不含存储锁自己的文件):第 k 次(从 0 数)抛 I/O 错误,只抛一次;`fired()` 报是否真的抛过。 */
const FAULTABLE = new Set(['unlink', 'rmdir', 'chmod', 'link', 'rename', 'mkdir', 'fsyncDir']);
function faultyFs(fs: MemFs, k: number): { fs: FsPort; fired(): boolean } {
  let n = 0;
  let hit = false;
  const proxy = new Proxy(fs as unknown as FsPort, {
    get(t, key, r) {
      const v = Reflect.get(t, key, r) as unknown;
      if (typeof v !== 'function') return v;
      const f = (v as (...a: unknown[]) => unknown).bind(t);
      if (typeof key !== 'string' || !FAULTABLE.has(key)) return f;
      return (...a: unknown[]) => {
        const p = a[0];
        if (typeof p === 'string' && !p.includes('/.lock') && n++ === k) {
          hit = true;
          return Promise.reject(new Error('EIO'));
        }
        return f(...a);
      };
    },
  });
  return { fs: proxy, fired: () => hit };
}

type Attempt = { t: 'client'; at: Step; when: 'before' | 'after' } | { t: 'remote'; k: number };

/** 树里撤销记录那一行单独比(它的时间取决于第一次写成的时刻),其余逐行比。 */
const REVOKED_LINE = `demo/${REMOTE_FILES.revoked} = `;
const withoutRevoked = (t: string[]): string[] => t.filter((l) => !l.startsWith(REVOKED_LINE));

describe('属性(fast-check):任意步骤中断后重跑,最终状态与一次跑完相同', () => {
  it('本机在任一步前后中断、或远端任一次文件写失败,之后重跑清净;撤销时间取第一次写成的值;再跑零删除;目录外不变;status --remote 每步读回一致', async () => {
    // 参照:同一初始远端一次跑完
    const ref = seededRemote();
    const refM = await machineOf(ref);
    expect((await refM.purge()).code).toBe(0);
    const want = withoutRevoked(await treeOf(ref, REMOTE_PARENT));
    let faultsFired = 0;

    await holds(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc
              .tuple(
                fc.constantFrom(...STEPS),
                fc.constantFrom('before' as const, 'after' as const),
              )
              .map(([at, when]): Attempt => ({ t: 'client', at, when })),
            fc.integer({ min: 0, max: 24 }).map((k): Attempt => ({ t: 'remote', k })),
          ),
          { minLength: 1, maxLength: 4 },
        ),
        async (attempts) => {
          const remote = seededRemote();
          const outside = await treeOf(remote, OUTSIDE);
          const m = await machineOf(remote);
          const cfg = await m.e.cfg();
          const flags = remotePurgeFlagsOf({ confirm: 'demo', writersStopped: false });
          const prod = purgeAssemblyOf(m.e.host);
          const revokedPath = `${REMOTE_DIR}/${REMOTE_FILES.revoked}`;
          let first: string | null = null;
          for (const [i, a] of attempts.entries()) {
            const crash = a.t === 'client' ? a : null;
            const assemble: PurgeAssembly =
              crash === null
                ? prod
                : (c) => {
                    const x = prod(c);
                    return { ...x, port: crashing(x.port, crash.at, crash.when) };
                  };
            const faulty = a.t === 'remote' ? faultyFs(remote, a.k) : null;
            m.useFs(faulty?.fs ?? remote);
            // 每次尝试的时钟往后走一分钟:重跑若覆写撤销记录,时间就会变
            const now = new Date(Date.parse(m.at) + (i + 1) * 60_000);
            await settled(
              cmdRemotePurge(cfg, flags, {
                clock: { now: () => now },
                emit: () => undefined,
                assemble,
              }),
            );
            m.useFs(remote);
            if (faulty?.fired() === true) faultsFired++;
            if (first === null && remote.exists(revokedPath)) first = remote.readText(revokedPath);
            // 每次中断之后:撤销记录一经写成不再改;目录外不变;现列举读回与撤销记录在否一致
            if (first !== null) expect(remote.readText(revokedPath)).toBe(first);
            expect(await treeOf(remote, OUTSIDE)).toEqual(outside);
            const s = await m.status();
            const seen = JSON.parse(s.out) as { purge: string };
            if (first !== null) expect(['purged', 'purge_incomplete']).toContain(seen.purge);
            else expect(seen.purge).toBe('not_revoked');
            expect(s.code).toBe(seen.purge === 'purge_incomplete' ? 7 : 0);
          }
          const firstAt = first === null ? m.at : (JSON.parse(first) as { at: string }).at;
          const done = await m.purge();
          expect(`${done.code}|${done.err}`).toBe('0|');
          expect(JSON.parse(done.out)).toMatchObject({
            purge: 'purged',
            revoked_at: firstAt,
            residue: 0,
            writers: 'locked',
          });
          const final = await treeOf(remote, REMOTE_PARENT);
          expect(withoutRevoked(final)).toEqual(want);
          expect(final.filter((l) => l.startsWith(REVOKED_LINE))).toEqual([
            `${REVOKED_LINE}${new TextDecoder().decode(revokedRecord('demo', firstAt))}`,
          ]);
          const again = await m.purge();
          expect(JSON.parse(again.out)).toMatchObject({
            purge: 'purged',
            deleted: 0,
            revoked_at: firstAt,
          });
          expect(await treeOf(remote, REMOTE_PARENT)).toEqual(final);
        },
      ),
      { numRuns: 40, seed: 20261223 },
    );
    // 远端故障真的注入过(属性不是只在没出错的路径上成立)
    expect(faultsFired).toBeGreaterThanOrEqual(5);
  }, 240_000);
});
