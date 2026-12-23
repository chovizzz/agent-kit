/**
 * KW6 6r2 远端助手一侧的撤销(§20.13 第 8 条):撤销记录在时会话拒绝一切读写(握手、`init_read` 与清除除外);
 * 写入者在取得存储锁之后、写之前锁内再核一次(清除与写入者同一把锁,迟到的写不落地);`purge_revoke` 的体与项目自校验;
 * `purge_delete` 只在撤销记录写成之后。远端是进程内助手(真 `serveRemoteStore` + MemFs),不起真进程。
 */
import { describe, expect, it } from 'vitest';
import type { FsPort } from '../../src/ports/fs.js';
import { KwError } from '../../src/ports/errors.js';
import type { Pointer } from '../../src/ports/release.js';
import { layout } from '../../src/publish/layout.js';
import { REMOTE_FILES, revokedRecord } from '../../src/remote/server.js';
import { createSshPurgePort } from '../../src/remote/ssh-purge.js';
import {
  createSshBackend,
  createSshSetupClient,
  sshDestOf,
} from '../../src/remote/ssh-transport.js';
import type { SshDest } from '../../src/remote/ssh-transport.js';
import { utf8 } from '../../src/util/hash.js';
import type { MemFs } from '../helpers/mem-fs.js';
import { makePubEnv } from '../helpers/pub-env.js';
import {
  REMOTE_DIR,
  after,
  inprocSpawn,
  initMem,
  remoteDeps,
  remoteMachine,
} from '../helpers/ssh-inproc.js';

const DEST: SshDest = sshDestOf({
  host: 'store.example.invalid',
  port: 2222,
  user: 'kwpub',
  dir: REMOTE_DIR,
});
const AT = '2026-06-01T08:00:00.000Z';
const REVOKED = revokedRecord('demo', AT);
const at = (n: string): string => `${REMOTE_DIR}/${n}`;

const codeOf = async (p: Promise<unknown>): Promise<{ code: string; reason: unknown }> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return { code: e.code, reason: e.detail['reason'] };
    return { code: `not_kw:${String(e)}`, reason: undefined };
  }
  return { code: 'resolved', reason: undefined };
};

/** 远端文件系统代理:装好之后,下一次在存储锁路径上 `link`(取锁)之前先写进撤销记录(清除在两次核对之间到达)。 */
function revokeAtLock(fs: MemFs): { fs: FsPort; arm(): void; fired(): boolean } {
  let armed = false;
  let hit = false;
  const lock = layout(REMOTE_DIR).lock;
  const proxy = new Proxy(fs as unknown as FsPort, {
    get(t, k, r) {
      const v = Reflect.get(t, k, r) as unknown;
      if (k === 'link')
        return async (from: string, to: string): Promise<void> => {
          if (armed && to === lock) {
            armed = false;
            hit = true;
            fs.writeFile(at(REMOTE_FILES.revoked), REVOKED, 0o600);
          }
          return (v as (a: string, b: string) => Promise<void>).call(t, from, to);
        };
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { fs: proxy, arm: () => void (armed = true), fired: () => hit };
}

describe('撤销记录在:会话拒绝读写(§20.13 第 8 条第 3 步)', () => {
  it('init_read 照常且带 revoked;指针读、发布物读、分配记录读一律 E_REMOTE_REVOKED', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const b = createSshBackend({ dest: DEST, spawn: inner.spawn, env: {}, after });
    // 撤销之前同一会话可读
    expect((await b.source.readHead()).pointer).toBeNull();
    expect(await (await b.init.readInit()).readRevoked()).toBe(false);
    fs.writeFile(at(REMOTE_FILES.revoked), REVOKED, 0o600);
    expect(await (await b.init.readInit()).readRevoked()).toBe(true);
    // MUTATION-ANCHOR(测试侧): M-RC-REVOKED-HELPER
    expect(await codeOf(b.source.readHead())).toEqual({
      code: 'E_REMOTE_REVOKED',
      reason: undefined,
    });
    expect(await codeOf(b.target.pointer.read())).toEqual({
      code: 'E_REMOTE_REVOKED',
      reason: undefined,
    });
    expect(await codeOf(b.alloc.read())).toEqual({ code: 'E_REMOTE_REVOKED', reason: undefined });
    b.close();
  });

  it('setup 的分配记录写入被拒,目录不变', async () => {
    const fs = remoteMachine();
    initMem(fs);
    fs.removeTree(at(REMOTE_FILES.alloc));
    fs.removeTree(at(REMOTE_FILES.ready));
    fs.writeFile(at(REMOTE_FILES.revoked), REVOKED, 0o600);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const c = createSshSetupClient({ dest: DEST, spawn: inner.spawn, env: {}, after });
    const before = fs.list(REMOTE_DIR);
    expect(
      await codeOf(c.put('alloc', utf8('{"generation_last":0,"revisions":{},"v":1}'))),
    ).toEqual({ code: 'E_REMOTE_REVOKED', reason: undefined });
    expect(fs.list(REMOTE_DIR)).toEqual(before);
    c.close();
  });
});

describe('清除与写入者同一把锁:锁内再核撤销记录', () => {
  it('分配记录写入:门口核对之后、取锁之前到达的撤销 -> E_REMOTE_REVOKED,记录字节不变', async () => {
    const mem = remoteMachine();
    initMem(mem);
    const p = revokeAtLock(mem);
    const inner = inprocSpawn(() => remoteDeps(p.fs));
    const b = createSshBackend({ dest: DEST, spawn: inner.spawn, env: {}, after });
    const { cond, record } = await b.alloc.read();
    const before = mem.readText(at(REMOTE_FILES.alloc));
    expect(record).not.toBeNull();
    p.arm();
    // MUTATION-ANCHOR(测试侧): M-RC-REVOKED-LOCKED
    expect(
      await codeOf(b.alloc.write(cond, utf8('{"generation_last":1,"revisions":{},"v":1}'))),
    ).toEqual({ code: 'E_REMOTE_REVOKED', reason: undefined });
    expect(p.fired()).toBe(true);
    expect(mem.readText(at(REMOTE_FILES.alloc))).toBe(before);
    // 锁已释放(清除随后能取锁)
    expect(mem.exists(layout(REMOTE_DIR).lock)).toBe(false);
    b.close();
  });

  it('指针提交:暂存与核验之后到达的撤销 -> 提交被拒,指针仍为空', async () => {
    const mem = remoteMachine();
    initMem(mem);
    const p = revokeAtLock(mem);
    const inner = inprocSpawn(() => remoteDeps(p.fs));
    const e = makePubEnv();
    await e.snap(1);
    const rendered = (await e.req(1, 0)).rendered;
    const b = createSshBackend({
      dest: DEST,
      spawn: inner.spawn,
      env: {},
      after,
      opTimeoutMs: 5000,
    });
    const head = await b.target.pointer.read();
    await b.target.writePrefix(rendered);
    const proof = await b.target.verify(rendered.release.release_id, rendered.release);
    const r = rendered.release;
    const next: Pointer = {
      v: 1,
      release_id: r.release_id,
      generation: r.generation,
      revision: r.revision,
      release_sha256: r.release_sha256,
      commit_seq: 1,
    };
    p.arm();
    expect(await codeOf(b.target.pointer.commit(head, next, proof))).toEqual({
      code: 'E_REMOTE_REVOKED',
      reason: undefined,
    });
    expect(p.fired()).toBe(true);
    expect(mem.exists(layout(REMOTE_DIR).current)).toBe(false);
    b.close();
  });
});

describe('purge_revoke / purge_delete 的远端自校验', () => {
  it.each([
    ['非规范 JSON', utf8('{"v":1,"project":"demo","at":"2026-06-01T08:00:00.000Z"}')],
    ['多一个键', utf8('{"at":"2026-06-01T08:00:00.000Z","extra":1,"project":"demo","v":1}')],
    ['时间不是 toISOString 形态', utf8('{"at":"2026-06-01","project":"demo","v":1}')],
    ['版本不对', utf8('{"at":"2026-06-01T08:00:00.000Z","project":"demo","v":2}')],
  ])('体不合(%s)-> E_INTERNAL{revoked_shape},零写', async (_n, body) => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const port = createSshPurgePort({ dest: DEST, spawn: inner.spawn, env: {}, after });
    expect(await codeOf(port.createRevoked(body))).toEqual({
      code: 'E_INTERNAL',
      reason: 'revoked_shape',
    });
    expect(fs.exists(at(REMOTE_FILES.revoked))).toBe(false);
    port.close();
  });

  it('项目与 owner 不同 -> E_STORE_CORRUPT{not_owned},零写', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const port = createSshPurgePort({ dest: DEST, spawn: inner.spawn, env: {}, after });
    expect(await codeOf(port.createRevoked(revokedRecord('other', AT)))).toEqual({
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
    expect(fs.exists(at(REMOTE_FILES.revoked))).toBe(false);
    port.close();
  });

  it('已有撤销记录 -> present,字节不变(以「不存在」条件创建,不覆盖)', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const port = createSshPurgePort({ dest: DEST, spawn: inner.spawn, env: {}, after });
    expect(await port.createRevoked(REVOKED)).toBe('created');
    expect(await port.createRevoked(revokedRecord('demo', '2026-06-02T08:00:00.000Z'))).toBe(
      'present',
    );
    expect(fs.readText(at(REMOTE_FILES.revoked))).toBe(new TextDecoder().decode(REVOKED));
    port.close();
  });

  it('没有撤销记录就删除 -> E_INTERNAL{purge_order},一个名字也不删', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const port = createSshPurgePort({ dest: DEST, spawn: inner.spawn, env: {}, after });
    const before = fs.list(REMOTE_DIR);
    // MUTATION-ANCHOR(测试侧): M-RC-PURGE-ORDER-SSH
    expect(await codeOf(port.deleteResidue())).toEqual({
      code: 'E_INTERNAL',
      reason: 'purge_order',
    });
    expect(fs.list(REMOTE_DIR)).toEqual(before);
    // 有撤销记录之后删除只留 owner 与 revoked
    await port.createRevoked(REVOKED);
    expect(await port.deleteResidue()).toBe(2);
    expect(fs.list(REMOTE_DIR)).toEqual([REMOTE_FILES.owner, REMOTE_FILES.revoked].sort());
    expect(await port.countResidue()).toEqual({ residue: 0, liveTokens: 0 });
    port.close();
  });

  it('目录不存在(从未 setup)-> E_STORE_CORRUPT{not_initialized}', async () => {
    const fs = remoteMachine();
    const inner = inprocSpawn(() => remoteDeps(fs));
    const port = createSshPurgePort({ dest: DEST, spawn: inner.spawn, env: {}, after });
    expect(await codeOf(port.readRecords())).toEqual({
      code: 'E_STORE_CORRUPT',
      reason: 'not_initialized',
    });
  });
});
