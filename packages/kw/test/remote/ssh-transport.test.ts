/**
 * KW6 6a3 §20.5 ssh 传输(本机侧):目的地字面量与参数数组、环境过滤、ssh 自身失败 / 远端无助手 / 版本不符 / 违例 /
 * 畸形应答的错误归类、提交请求发出后会话断开 = 不确定(§20.7)、证明与令牌绑定签发它们的会话(FM12)。
 * 远端是进程内助手(真 `serveRemoteStore` + MemFs)或逐帧脚本;不起真进程(子进程回环在一致性套件)。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import type { Pointer } from '../../src/ports/release.js';
import { FrameDecoder, PROTO, encodeFrame } from '../../src/remote/protocol.js';
import {
  REMOTE_COMMAND,
  SSH_FIXED_OPTIONS,
  createSshBackend,
  sshArgv,
  sshDestOf,
  sshEndpointOf,
  sshEnvOf,
} from '../../src/remote/ssh-transport.js';
import type { SpawnPort, Spawned, SshDest } from '../../src/remote/ssh-transport.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { outcome } from '../helpers/outcome.js';
import { holds } from '../helpers/prop.js';
import { makePubEnv } from '../helpers/pub-env.js';
import { settled } from '../helpers/settled.js';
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

const codeOf = async (p: Promise<unknown>): Promise<{ code: string; reason: unknown }> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return { code: e.code, reason: e.detail['reason'] };
    return { code: `not_kw:${String(e)}`, reason: undefined };
  }
  return { code: 'resolved', reason: undefined };
};

describe('目的地 = 配置字面量(§20.5)', () => {
  it('参数数组逐项固定:-F none、固定选项、端口、用户、-- 主机、固定远端命令;dir 不进命令行', () => {
    // MUTATION-ANCHOR(测试侧): M-SSH-DEST-LITERAL / M-SSH-HOSTKEY-STRICT / M-SSH-NO-ARGV-DATA
    expect(sshArgv(DEST)).toEqual([
      '-F',
      'none',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'PermitLocalCommand=no',
      '-o',
      'ProxyCommand=none',
      '-o',
      'ProxyJump=none',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'CanonicalizeHostname=no',
      '-p',
      '2222',
      '-l',
      'kwpub',
      '--',
      'store.example.invalid',
      'kw',
      'remote-store',
      '--stdio',
    ]);
    expect(SSH_FIXED_OPTIONS).toHaveLength(10);
    expect(REMOTE_COMMAND).toEqual(['kw', 'remote-store', '--stdio']);
  });

  it('任意合法目的地:目录永不出现在参数里;主机只出现在 -- 之后', async () => {
    const seg = fc.stringMatching(/^[A-Za-z0-9._-]{1,12}$/).filter((s) => s !== '.' && s !== '..');
    await holds(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,30}$/),
        fc.stringMatching(/^[a-z_][a-z0-9_-]{0,15}$/),
        fc.integer({ min: 1, max: 65535 }),
        fc.array(seg, { minLength: 1, maxLength: 4 }),
        (host, user, port, segs) => {
          const dir = `/${segs.join('/')}`;
          const argv = sshArgv(sshDestOf({ host, user, port, dir }));
          const dd = argv.indexOf('--');
          expect(argv.slice(dd)).toEqual(['--', host, ...REMOTE_COMMAND]);
          expect(argv.slice(0, dd)).not.toContain(host);
          expect(argv.some((a) => a.includes(dir))).toBe(false);
        },
      ),
      { numRuns: 300, seed: 20261222 },
    );
  });

  it.each([
    ['主机以 - 开头', { host: '-oProxyCommand=x' }, 'host'],
    ['主机含空格', { host: 'a b' }, 'host'],
    ['主机含 @', { host: 'u@h' }, 'host'],
    ['主机为空', { host: '' }, 'host'],
    ['主机超长', { host: 'a'.repeat(254) }, 'host'],
    ['用户以 - 开头', { user: '-l' }, 'user'],
    ['用户大写', { user: 'Root' }, 'user'],
    ['端口 0', { port: 0 }, 'port'],
    ['端口 65536', { port: 65536 }, 'port'],
    ['端口是字符串', { port: '22' }, 'port'],
    ['目录相对', { dir: 'srv/kw' }, 'dir'],
    ['目录含 ..', { dir: '/srv/../etc' }, 'dir'],
    ['目录含 shell 字符', { dir: '/srv/kw;rm' }, 'dir'],
  ])('目的地不合(%s)-> E_CONFIG', (_n, over, key) => {
    const raw = { host: 'store.example.invalid', user: 'kwpub', dir: REMOTE_DIR, ...over };
    let got: unknown = null;
    try {
      sshDestOf(raw);
    } catch (e) {
      got = e;
    }
    // MUTATION-ANCHOR(测试侧): M-SSH-DEST-SHAPE
    expect(got).toBeInstanceOf(KwError);
    expect((got as KwError).code).toBe('E_CONFIG');
    expect((got as KwError).detail['path']).toBe(`storage.ssh.${key}`);
  });

  it('user 缺失 -> E_CONFIG_HALF;端口缺省 22', () => {
    let half: unknown = null;
    try {
      sshDestOf({ host: 'h.example.invalid', dir: REMOTE_DIR });
    } catch (e) {
      half = e;
    }
    expect((half as KwError | null)?.code).toBe('E_CONFIG_HALF');
    expect(sshDestOf({ host: 'h.example.invalid', user: 'u', dir: REMOTE_DIR }).port).toBe(22);
  });

  it('审批端点形状:ssh 方案 + 主机:端口 + 目录', () => {
    expect(sshEndpointOf(DEST)).toBe(
      `${['ssh', '//'].join(':')}store.example.invalid:2222${REMOTE_DIR}`,
    );
  });

  it('环境只传连接所需变量', () => {
    expect(
      sshEnvOf({
        PATH: '/usr/bin',
        HOME: '/home/u',
        USER: 'u',
        LOGNAME: 'u',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
        LD_PRELOAD: 'x',
        KW_TOKEN: 'x',
        SSH_ASKPASS: 'x',
        EMPTY: '',
      }),
    ).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/u',
      USER: 'u',
      LOGNAME: 'u',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
    });
  });
});

/** 逐帧脚本的远端:`reply(header) -> 要写回的帧`;`exit` 立即以该码退出。 */
function scripted(
  reply: (h: Record<string, unknown>) => Uint8Array[] | 'exit',
  o: { exitAtStart?: number | null } = {},
): { spawn: SpawnPort; spawned: number } {
  const self = {
    spawned: 0,
    spawn: (() => {
      self.spawned++;
      const dec = new FrameDecoder();
      let dataCb: ((b: Uint8Array) => void) | null = null;
      const exitCbs: Array<(c: number | null) => void> = [];
      let done = false;
      const exit = (c: number | null): void => {
        if (done) return;
        done = true;
        for (const cb of exitCbs) cb(c);
      };
      const p: Spawned = {
        write: (b) => {
          for (const f of dec.push(b)) {
            const out = reply(f.header);
            queueMicrotask(() => {
              if (out === 'exit') exit(3);
              else for (const x of out) dataCb?.(x);
            });
          }
        },
        end: () => exit(0),
        kill: () => exit(null),
        onData: (cb) => (dataCb = cb),
        onExit: (cb) => exitCbs.push(cb),
      };
      if (o.exitAtStart !== undefined) queueMicrotask(() => exit(o.exitAtStart as number | null));
      return p;
    }) as SpawnPort,
  };
  return self;
}

const okHello = (h: Record<string, unknown>, over: Record<string, unknown> = {}): Uint8Array[] => [
  encodeFrame({ t: 'ok', id: h['id'], proto: PROTO, dir_state: 'present', parts: 0, ...over }),
];
const backendOf = (spawn: SpawnPort) =>
  createSshBackend({ dest: DEST, spawn, env: {}, after, opTimeoutMs: 2000 });

describe('传输失败的归类(§20.8)', () => {
  it('ssh 自身失败(255:连接、指纹、认证)-> E_BACKEND_IO{ssh},零业务帧', async () => {
    const seen: string[] = [];
    const s = scripted(
      (h) => {
        seen.push(String(h['op']));
        return [];
      },
      { exitAtStart: 255 },
    );
    expect(await codeOf(backendOf(s.spawn).source.readHead())).toEqual({
      code: 'E_BACKEND_IO',
      reason: 'ssh',
    });
    expect(seen.filter((op) => op !== 'hello')).toEqual([]);
  });

  it('启动失败(找不到 ssh,code null)-> E_BACKEND_IO', async () => {
    const s = scripted(() => [], { exitAtStart: null });
    expect((await codeOf(backendOf(s.spawn).source.readHead())).code).toBe('E_BACKEND_IO');
  });

  it('远端无 kw(127)-> E_BACKEND_PROTO{no_helper}', async () => {
    const s = scripted(() => [], { exitAtStart: 127 });
    expect(await codeOf(backendOf(s.spawn).source.readHead())).toEqual({
      code: 'E_BACKEND_PROTO',
      reason: 'no_helper',
    });
  });

  it('远端 Node 过旧(入口闸退出码 3,握手前断开)-> E_BACKEND_PROTO{no_helper}(CONTRACT §21.5 第 6 条钉住的取值,INSTALL 同写)', async () => {
    const s = scripted(() => [], { exitAtStart: 3 });
    expect(await codeOf(backendOf(s.spawn).source.readHead())).toEqual({
      code: 'E_BACKEND_PROTO',
      reason: 'no_helper',
    });
  });

  it('远端协议版本不符 -> E_BACKEND_PROTO{proto},零业务帧', async () => {
    const ops: string[] = [];
    const s = scripted((h) => {
      ops.push(String(h['op']));
      return okHello(h, { proto: PROTO + 1 });
    });
    // MUTATION-ANCHOR(测试侧): M-SSH-PROTO-CLIENT
    expect(await codeOf(backendOf(s.spawn).source.readHead())).toEqual({
      code: 'E_BACKEND_PROTO',
      reason: 'proto',
    });
    expect(ops).toEqual(['hello']);
  });

  it('远端拒绝握手(err 应答)-> 原码透传,只带 reason 枚举', async () => {
    const s = scripted((h) => [
      encodeFrame({ t: 'err', id: h['id'], code: 'E_BACKEND_UNAVAILABLE', reason: 'nested_dir' }),
    ]);
    expect(await codeOf(backendOf(s.spawn).source.readHead())).toEqual({
      code: 'E_BACKEND_UNAVAILABLE',
      reason: 'nested_dir',
    });
  });

  it('目录未初始化(握手 absent)-> E_STORE_CORRUPT{not_initialized},不建目录', async () => {
    const ops: string[] = [];
    const s = scripted((h) => {
      ops.push(String(h['op']));
      return okHello(h, { dir_state: 'absent' });
    });
    expect(await codeOf(backendOf(s.spawn).source.readHead())).toEqual({
      code: 'E_STORE_CORRUPT',
      reason: 'not_initialized',
    });
    expect(ops).toEqual(['hello']);
  });

  const afterHello = (bad: (h: Record<string, unknown>) => Uint8Array[]) =>
    scripted((h) => (h['op'] === 'hello' ? okHello(h) : bad(h)));
  it.each([
    ['远端 fatal', (): Uint8Array[] => [encodeFrame({ t: 'fatal', reason: 'order' })]],
    [
      '应答 id 不符',
      (h: Record<string, unknown>) => [
        encodeFrame({ t: 'ok', id: (h['id'] as number) + 1, parts: 0 }),
      ],
    ],
    ['未知应答类型', (h: Record<string, unknown>) => [encodeFrame({ t: 'maybe', id: h['id'] })]],
    [
      'err 码不在表内',
      (h: Record<string, unknown>) => [encodeFrame({ t: 'err', id: h['id'], code: 'E_NOPE' })],
    ],
    [
      'err 多带字段(回显内容)',
      (h: Record<string, unknown>) => [
        encodeFrame({ t: 'err', id: h['id'], code: 'E_IO', reason: 'x', path: '/secret' }),
      ],
    ],
    [
      '段摘要不符',
      (h: Record<string, unknown>) => [
        encodeFrame({ t: 'ok', id: h['id'], cond: 'c1', parts: 1 }),
        encodeFrame(
          { t: 'part', id: h['id'], seq: 0, last: true, sha256: sha256Hex('other') },
          new TextEncoder().encode('{}'),
        ),
      ],
    ],
    [
      '段序号跳号',
      (h: Record<string, unknown>) => [
        encodeFrame({ t: 'ok', id: h['id'], cond: 'c1', parts: 2 }),
        encodeFrame({ t: 'part', id: h['id'], seq: 1, last: false }, new Uint8Array(1)),
      ],
    ],
    [
      '段数超过该操作上限',
      (h: Record<string, unknown>) => [
        encodeFrame({ t: 'ok', id: h['id'], cond: 'c1', parts: 100000 }),
      ],
    ],
    ['畸形帧', (): Uint8Array[] => [new Uint8Array([0, 0, 0, 0])]],
  ])('%s -> E_BACKEND_PROTO,会话作废', async (_n, bad) => {
    const s = afterHello(bad);
    const b = backendOf(s.spawn);
    expect((await codeOf(b.source.readHead())).code).toBe('E_BACKEND_PROTO');
    // 作废的会话不复用:下一次调用重新握手
    await codeOf(b.source.readHead());
    expect(s.spawned).toBe(2);
  });

  it('单操作超时 -> E_BACKEND_IO{timeout},会话作废', async () => {
    const s = scripted((h) => (h['op'] === 'hello' ? okHello(h) : []));
    const b = createSshBackend({ dest: DEST, spawn: s.spawn, env: {}, after, opTimeoutMs: 30 });
    expect(await codeOf(b.source.readHead())).toEqual({ code: 'E_BACKEND_IO', reason: 'timeout' });
  });

  it('本机预校验:非法路径不发帧', async () => {
    const ops: string[] = [];
    const s = scripted((h) => {
      ops.push(String(h['op']));
      return okHello(h);
    });
    const b = backendOf(s.spawn);
    expect((await codeOf(b.source.get('r-1', 'snapshot/manifest.json'))).code).toBe(
      'E_RELEASE_TAMPERED',
    );
    expect((await codeOf(b.source.get('../x', 'index.md'))).code).toBe('E_RELEASE_TAMPERED');
    expect(ops).toEqual([]);
  });
});

describe('提交:不确定与会话绑定(§20.7 / FM12)', () => {
  /** 进程内真助手,可在「提交请求发出」时切断会话(请求丢失)或在应答到达前切断(应答丢失)。 */
  function cutAtCommit(mode: 'request' | 'response') {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    let armed = false;
    const spawn: SpawnPort = (file, args, env) => {
      const p = inner.spawn(file, args, env);
      const dec = new FrameDecoder();
      let cut = false;
      return {
        ...p,
        write: (b) => {
          const isCommit = dec.push(b).some((f) => f.header['op'] === 'commit');
          if (armed && isCommit) {
            cut = true;
            if (mode === 'request') {
              p.kill();
              return;
            }
          }
          p.write(b);
        },
        onData: (cb) =>
          p.onData((b) => {
            if (cut && mode === 'response') {
              p.kill();
              return;
            }
            cb(b);
          }),
      };
    };
    return { fs, spawn, arm: () => (armed = true) };
  }

  async function prepared(spawn: SpawnPort) {
    const e = makePubEnv();
    await e.snap(1);
    const rendered = (await e.req(1, 0)).rendered;
    const b = createSshBackend({ dest: DEST, spawn, env: {}, after, opTimeoutMs: 5000 });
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
    return { b, head, proof, next, rendered };
  }

  it('请求发出后会话断开(请求丢失)-> unknown;重读指针未变', async () => {
    const c = cutAtCommit('request');
    const { b, head, proof, next } = await prepared(c.spawn);
    c.arm();
    // MUTATION-ANCHOR(测试侧): M-SSH-COMMIT-UNKNOWN
    expect(await settled(b.target.pointer.commit(head, next, proof))).toEqual({
      ok: true,
      value: { fact: 'unknown' },
    });
    expect((await b.source.readHead()).pointer).toBeNull();
  });

  it('应答丢失 -> unknown;重读指针已是新元组', async () => {
    const c = cutAtCommit('response');
    const { b, head, proof, next } = await prepared(c.spawn);
    c.arm();
    expect(await settled(b.target.pointer.commit(head, next, proof))).toEqual({
      ok: true,
      value: { fact: 'unknown' },
    });
    expect((await b.source.readHead()).pointer).toMatchObject({ commit_seq: 1 });
  });

  it('会话断开后用旧证明提交 -> E_INTERNAL{proof_session},零发送', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const { b, head, proof, next } = await prepared(inner.spawn);
    b.kill();
    // 新会话(新远端进程)
    const head2 = await b.target.pointer.read();
    // MUTATION-ANCHOR(测试侧): M-SSH-PROOF-SESSION
    expect(await codeOf(b.target.pointer.commit(head2, next, proof))).toEqual({
      code: 'E_INTERNAL',
      reason: 'proof_session',
    });
    expect(await codeOf(b.target.pointer.commit(head, next, proof))).toMatchObject({
      code: 'E_INTERNAL',
    });
    expect((await b.source.readHead()).pointer).toBeNull();
  });

  it('别的实例签发的证明 / 与 next 不符的证明 -> E_INTERNAL{proof}', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const one = await prepared(inner.spawn);
    const two = createSshBackend({ dest: DEST, spawn: inner.spawn, env: {}, after });
    const h2 = await two.target.pointer.read();
    // MUTATION-ANCHOR(测试侧): M-SSH-PROOF-BIND
    expect(await codeOf(two.target.pointer.commit(h2, one.next, one.proof))).toEqual({
      code: 'E_INTERNAL',
      reason: 'proof',
    });
    expect(
      await codeOf(one.b.target.pointer.commit(one.head, { ...one.next, revision: 9 }, one.proof)),
    ).toEqual({ code: 'E_INTERNAL', reason: 'proof' });
    expect((await one.b.target.pointer.commit(one.head, one.next, one.proof)).fact).toBe('applied');
  });

  it('next 与证明任一分量不符 -> E_INTERNAL{proof},不发 commit 帧', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const ops: string[] = [];
    const spawn: SpawnPort = (file, args, env) => {
      const p = inner.spawn(file, args, env);
      const dec = new FrameDecoder();
      return {
        ...p,
        write: (b) => {
          for (const f of dec.push(b)) ops.push(String(f.header['op']));
          p.write(b);
        },
      };
    };
    const { b, head, proof, next } = await prepared(spawn);
    const overs: Array<Partial<Pointer>> = [
      { release_id: `${next.release_id}x` },
      { release_sha256: sha256Hex('other') },
      { generation: next.generation + 1 },
      { revision: next.revision + 1 },
    ];
    // MUTATION-ANCHOR(测试侧): M-SSH-PROOF-BIND(逐分量)
    for (const over of overs)
      expect({
        over,
        got: await outcome(b.target.pointer.commit(head, { ...next, ...over }, proof)),
      }).toEqual({ over, got: { ok: false, code: 'E_INTERNAL', reason: 'proof' } });
    expect(ops.filter((op) => op === 'commit')).toEqual([]);
    // 正例:同一证明配原 next 可提交,且确实经过这条记录帧的通道
    expect((await b.target.pointer.commit(head, next, proof)).fact).toBe('applied');
    expect(ops.filter((op) => op === 'commit')).toEqual(['commit']);
  });

  it('分配记录比较交换:读后记录被别的会话改写 -> 旧令牌写 not_applied,记录保持对方的值', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const one = createSshBackend({ dest: DEST, spawn: inner.spawn, env: {}, after });
    const two = createSshBackend({ dest: DEST, spawn: inner.spawn, env: {}, after });
    const record = (n: number): Uint8Array =>
      utf8(canonicalJson({ v: 1, generation_last: n, revisions: {} }));
    const stale = await one.alloc.read();
    const fresh = await two.alloc.read();
    expect(await two.alloc.write(fresh.cond, record(7))).toEqual({ fact: 'applied' });
    // MUTATION-ANCHOR(测试侧): M-SSH-ALLOC-CAS
    expect(await one.alloc.write(stale.cond, record(3))).toEqual({ fact: 'not_applied' });
    const now = (await two.alloc.read()).record;
    expect(new TextDecoder().decode(now as Uint8Array)).toBe(new TextDecoder().decode(record(7)));
  });

  it('进程内全程:读 -> 暂存 -> 落前缀 -> 核验 -> 提交 -> 读回逐字节相同', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const inner = inprocSpawn(() => remoteDeps(fs));
    const { b, head, proof, next, rendered } = await prepared(inner.spawn);
    expect((await b.target.pointer.commit(head, next, proof)).fact).toBe('applied');
    const view = await b.source.readHead();
    expect(view.pointer).toMatchObject({ release_id: next.release_id, commit_seq: 1 });
    expect(view.history).toHaveLength(1);
    const listed = await b.source.list(next.release_id);
    expect([...listed].sort()).toEqual(rendered.files.map((f) => f.path).sort());
    for (const f of rendered.files)
      expect(sha256Hex(await b.source.get(next.release_id, f.path))).toBe(sha256Hex(f.bytes));
    b.close();
    // 每次连接的参数都是同一份固定数组
    for (const a of inner.argv) expect(a).toEqual(['ssh', ...sshArgv(DEST)]);
  });
});
