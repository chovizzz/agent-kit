/**
 * KW6 6a3 §20.5 帧协议:违例必须立即以明确的码拒绝并断开,绝不等待下一帧或超时。
 *  - 远端助手:输入保持打开时收到乱序请求 → 有界轮数内回一帧 fatal 并结束(不靠对端关闭输入才结束);
 *    准入的第二道闸(会话事实)从纯函数直接测。
 *  - 本机客户端:没有在途请求时到达的字节、应答之后多出的字节 → 立即 `E_BACKEND_PROTO` 并断开;
 *    应答收到一半流结束 → `E_BACKEND_IO{closed}`。
 * 有界 = `settledWithin` 的事件循环轮数(不睡、不读时钟);挂住表现为 `{ pending: true }` 断言失败。
 */
import { describe, expect, it } from 'vitest';
import { FrameDecoder, OP_NAMES, ORDER, PROTO, encodeFrame } from '../../src/remote/protocol.js';
import type { Frame, OpName, SessionState } from '../../src/remote/protocol.js';
import { admit, ownerRecord, serveRemoteStore } from '../../src/remote/server.js';
import type { ServeEnd, SessionFacts } from '../../src/remote/server.js';
import { Session } from '../../src/remote/ssh-transport.js';
import type { SpawnPort, Spawned } from '../../src/remote/ssh-transport.js';
import { sha256Hex } from '../../src/util/hash.js';
import { cliEnv } from '../helpers/cli-env.js';
import { settledWithin } from '../helpers/settled.js';
import {
  REMOTE_DIR,
  REMOTE_PARENT,
  after,
  channel,
  initMem,
  remoteDeps,
  remoteMachine,
} from '../helpers/ssh-inproc.js';

const TURNS = 2000;
const BODY = new TextEncoder().encode('# x\n');

// ---------------------------------------------------------------------------------------------
// 远端助手
// ---------------------------------------------------------------------------------------------

/** 进程内助手会话;输入只在 `close()` 时关闭。 */
function serverSession(dir = REMOTE_DIR, init = true) {
  const fs = remoteMachine();
  if (init) initMem(fs);
  const input = channel();
  const frames: Frame[] = [];
  const dec = new FrameDecoder();
  const done: Promise<ServeEnd> = serveRemoteStore(
    { input: input.iter, write: async (b) => void frames.push(...dec.push(b)) },
    remoteDeps(fs),
  );
  let id = 0;
  return {
    fs,
    frames,
    done,
    close: () => input.close(),
    /** 发一帧并等到有新应答帧(有界);返回该帧头。 */
    async send(op: string, fields: Record<string, unknown> = {}, body?: Uint8Array) {
      const start = frames.length;
      input.push(encodeFrame({ op, id: ++id, ...fields }, body));
      for (let i = 0; i < TURNS && frames.length === start; i++)
        await new Promise<void>((r) => setImmediate(r));
      return frames[start]?.header;
    },
    dir,
  };
}

type Case = {
  name: string;
  /** 把会话推进到目标状态的合法前缀。 */
  prefix: Array<[string, Record<string, unknown>, Uint8Array?]>;
  bad: [string, Record<string, unknown>, Uint8Array?];
  dir?: string;
  init?: boolean;
};

const HELLO: [string, Record<string, unknown>] = ['hello', { proto: PROTO, dir: REMOTE_DIR }];
const STAGE_BEGIN: [string, Record<string, unknown>] = [
  'stage_begin',
  { release_id: 'r-x', files: 2, bytes: 2 * BODY.length },
];
const PART: [string, Record<string, unknown>, Uint8Array] = [
  'stage_part',
  { path: 'index.md', seq: 0, last: true, sha256: sha256Hex(BODY) },
  BODY,
];

const CASES: Case[] = [
  { name: 'init + head_read', prefix: [], bad: ['head_read', {}] },
  {
    name: 'init + setup_put(未握手就写)',
    prefix: [],
    bad: ['setup_put', { name: 'owner' }, ownerRecord('demo', 'fixture')],
  },
  { name: 'init + stage_part', prefix: [], bad: PART },
  { name: 'open + 第二次 hello', prefix: [HELLO], bad: HELLO },
  { name: 'open + stage_part(无暂存)', prefix: [HELLO], bad: PART },
  { name: 'open + prefix_write(无暂存)', prefix: [HELLO], bad: ['prefix_write', {}] },
  {
    name: 'open + commit',
    prefix: [HELLO],
    bad: [
      'commit',
      {
        cond: 'c1',
        proof: 'p1',
        next: {
          v: 1,
          release_id: 'r-x',
          generation: 1,
          revision: 0,
          release_sha256: 'a'.repeat(64),
          commit_seq: 1,
        },
      },
    ],
  },
  { name: 'staging + head_read', prefix: [HELLO, STAGE_BEGIN], bad: ['head_read', {}] },
  { name: 'staging + stage_begin', prefix: [HELLO, STAGE_BEGIN], bad: STAGE_BEGIN },
  {
    name: 'absent + head_read',
    prefix: [['hello', { proto: PROTO, dir: `${REMOTE_PARENT}/fresh` }]],
    bad: ['head_read', {}],
    dir: `${REMOTE_PARENT}/fresh`,
    init: false,
  },
];

describe('远端助手:乱序请求在输入不关闭时立即 fatal 并结束', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const s = serverSession(c.dir, c.init ?? true);
    for (const [op, f, b] of c.prefix) expect((await s.send(op, f, b))?.['t']).toBe('ok');
    const before = s.frames.length;
    void s.send(...c.bad);
    // MUTATION-ANCHOR(测试侧): M-SSH-FRAME-ORDER(不关输入:挂住 = pending,断言失败而非超时)
    const end = await settledWithin(s.done, TURNS);
    const got = s.frames.slice(before).map((f) => f.header);
    s.close();
    expect(end).toEqual({ ok: true, value: { kind: 'violation', reason: 'order' } });
    expect(got).toEqual([{ t: 'fatal', reason: 'order', blen: 0 }]);
    // 未握手就到达的写请求零写(不落在空 dir 拼出的根路径下)
    expect(s.fs.exists('/owner')).toBe(false);
  });

  it('命令入口:输入不关闭时违例 -> 有界轮数内退出码 3,只写一帧 fatal', async () => {
    const input = channel();
    const written: Uint8Array[] = [];
    const e = cliEnv({
      host: {
        remoteStoreIo: { input: input.iter, write: async (b: Uint8Array) => void written.push(b) },
      },
    });
    input.push(encodeFrame({ op: 'head_read', id: 1 }));
    const r = await settledWithin(e.run(['remote-store', '--stdio']), TURNS);
    input.close();
    expect(r).toMatchObject({ ok: true, value: { code: 3, out: '', err: '' } });
    const frames = written.flatMap((x) => new FrameDecoder().push(x));
    expect(frames.map((f) => f.header)).toEqual([{ t: 'fatal', reason: 'order', blen: 0 }]);
  });
});

describe('准入第二道闸:会话事实(与次序表独立)', () => {
  /** 每个状态在真实会话里的事实(与 server.ts 的会话变量同一口径)。 */
  const FACTS: Record<SessionState, SessionFacts> = {
    init: { handshaken: false, target: false, staging: false },
    absent: { handshaken: true, target: false, staging: false },
    open: { handshaken: true, target: true, staging: false },
    staging: { handshaken: true, target: true, staging: true },
    staged: { handshaken: true, target: true, staging: true },
    written: { handshaken: true, target: true, staging: false },
    verified: { handshaken: true, target: true, staging: false },
  };

  it('事实与状态一致时:合法迁移放行,其余一律 order(第二道闸不改变任何合法迁移)', () => {
    for (const st of Object.keys(FACTS) as SessionState[])
      for (const op of OP_NAMES)
        expect(admit(st, op, FACTS[st]), `${st}+${op}`).toBe(
          ORDER[st].includes(op) ? null : 'order',
        );
  });

  const T = true;
  const F = false;
  it.each<[string, SessionState, OpName, SessionFacts]>([
    // M-SSH-STATE-HELLO-ONCE
    ['已握手再 hello', 'init', 'hello', { handshaken: T, target: F, staging: F }],
    // M-SSH-STATE-HANDSHAKEN(target 在而未握手:只有握手这一条能拦)
    ['未握手读', 'open', 'head_read', { handshaken: F, target: T, staging: F }],
    ['未握手建目录', 'absent', 'setup_mkdir', { handshaken: F, target: F, staging: F }],
    // M-SSH-STATE-MKDIR-ONCE
    ['目录已开再建目录', 'absent', 'setup_mkdir', { handshaken: T, target: T, staging: F }],
    // M-SSH-STATE-TARGET
    ['无存放实现读', 'open', 'head_read', { handshaken: T, target: F, staging: F }],
    ['无存放实现写分配', 'open', 'alloc_write', { handshaken: T, target: F, staging: F }],
    ['无存放实现提交', 'verified', 'commit', { handshaken: T, target: F, staging: F }],
    // M-SSH-STATE-STAGING
    ['无暂存收段', 'staging', 'stage_part', { handshaken: T, target: T, staging: F }],
    ['无暂存落前缀', 'staged', 'prefix_write', { handshaken: T, target: T, staging: F }],
  ])('%s -> state', (_n, st, op, f) => {
    // MUTATION-ANCHOR(测试侧): M-SSH-STATE-PRECOND
    expect(ORDER[st].includes(op)).toBe(true);
    expect(admit(st, op, f)).toBe('state');
  });
});

// ---------------------------------------------------------------------------------------------
// 本机客户端
// ---------------------------------------------------------------------------------------------

/** 可控的假远端:按请求回帧,另可随时 `emit` 任意字节或 `exit`;记录是否被杀。 */
function fakeRemote(reply: (h: Record<string, unknown>) => Uint8Array[]) {
  const dec = new FrameDecoder();
  let dataCb: ((b: Uint8Array) => void) | null = null;
  const exitCbs: Array<(c: number | null) => void> = [];
  const st = { killed: false, exited: false, ops: [] as string[] };
  const exit = (c: number | null): void => {
    if (st.exited) return;
    st.exited = true;
    for (const cb of exitCbs) cb(c);
  };
  const spawn: SpawnPort = () => {
    const p: Spawned = {
      write: (b) => {
        for (const f of dec.push(b)) {
          st.ops.push(String(f.header['op']));
          const out = reply(f.header);
          queueMicrotask(() => {
            for (const x of out) dataCb?.(x);
          });
        }
      },
      end: () => exit(0),
      kill: () => {
        st.killed = true;
        exit(null);
      },
      onData: (cb) => (dataCb = cb),
      onExit: (cb) => exitCbs.push(cb),
    };
    return p;
  };
  return {
    st,
    emit: (b: Uint8Array) => dataCb?.(b),
    exit,
    session: () =>
      new Session({ spawn, file: 'ssh', args: [], env: {}, after, opTimeoutMs: 600_000 }),
  };
}

const okHello = (h: Record<string, unknown>): Uint8Array[] => [
  encodeFrame({ t: 'ok', id: h['id'], proto: PROTO, dir_state: 'present', parts: 0 }),
];

/** 有界轮数内的结局:会话层错误(带 `kw`)或远端 err(KwError)→ {code, reason};挂住 → 'pending'。 */
async function rejection(p: Promise<unknown>): Promise<unknown> {
  const s = await settledWithin(
    p.catch((e: unknown) => {
      throw (e as { kw?: unknown }).kw ?? e;
    }),
    TURNS,
  );
  if ('pending' in s) return 'pending';
  if (s.ok) return 'resolved';
  return { code: s.code, reason: (s.detail as Record<string, unknown> | undefined)?.['reason'] };
}

const cat = (...xs: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let off = 0;
  for (const x of xs) {
    out.set(x, off);
    off += x.length;
  }
  return out;
};

describe('客户端:没有在途请求时远端说话 -> 立即 E_BACKEND_PROTO{unsolicited} 并断开', () => {
  it.each<[string, (nextId: number) => Uint8Array]>([
    // 「在等 A 时收到 B」的提前版:下一个请求的应答先到,不得被当作它的应答
    ['提前送来下一请求的 ok', (n) => encodeFrame({ t: 'ok', id: n, fact: 'applied', parts: 0 })],
    ['空闲时 fatal', () => encodeFrame({ t: 'fatal', reason: 'order' })],
    ['空闲时未知类型', (n) => encodeFrame({ t: 'maybe', id: n })],
    ['空闲时半帧', () => encodeFrame({ t: 'ok', id: 2, parts: 0 }).subarray(0, 6)],
  ])('%s', async (_n, frame) => {
    const r = fakeRemote((h) => (h['op'] === 'hello' ? okHello(h) : []));
    const s = r.session();
    expect(await s.hello(REMOTE_DIR)).toBe('present');
    expect(s.alive).toBe(true);
    r.emit(frame(2));
    // MUTATION-ANCHOR(测试侧): M-SSH-CLIENT-UNSOLICITED(同步断开,不等下一个请求)
    expect({ alive: s.alive, killed: r.st.killed }).toEqual({ alive: false, killed: true });
    expect(await rejection(s.request('high_water', {}))).toEqual({
      code: 'E_BACKEND_PROTO',
      reason: 'unsolicited',
    });
    // 断开后零业务帧发出
    expect(r.st.ops).toEqual(['hello']);
  });
});

describe('客户端:应答之后多出字节 -> 立即 E_BACKEND_PROTO{trailing} 并断开', () => {
  const okEmpty = (h: Record<string, unknown>) =>
    encodeFrame({ t: 'ok', id: h['id'], key: null, parts: 0 });
  const withPayload = (h: Record<string, unknown>): Uint8Array[] => {
    const payload = new TextEncoder().encode('[]');
    return [
      encodeFrame({ t: 'ok', id: h['id'], parts: 1 }),
      encodeFrame(
        { t: 'part', id: h['id'], seq: 0, last: true, sha256: sha256Hex(payload) },
        payload,
      ),
    ];
  };
  it.each<[string, OpName, Record<string, unknown>, (h: Record<string, unknown>) => Uint8Array[]]>([
    [
      '无段应答后跟一帧 ok(同一块字节)',
      'high_water',
      {},
      (h) => [cat(okEmpty(h), okEmpty({ id: (h['id'] as number) + 1 }))],
    ],
    [
      '无段应答后跟一帧 ok(分两次送达,应答未交还调用方前)',
      'high_water',
      {},
      (h) => [okEmpty(h), okEmpty({ id: (h['id'] as number) + 1 })],
    ],
    [
      '带段应答后跟一个多余的段',
      'list',
      { release_id: 'r-x' },
      (h) => [
        ...withPayload(h),
        encodeFrame({ t: 'part', id: h['id'], seq: 1, last: true }, new Uint8Array(1)),
      ],
    ],
    [
      'err 应答后跟半帧',
      'high_water',
      {},
      (h) => [
        cat(
          encodeFrame({ t: 'err', id: h['id'], code: 'E_BACKEND_IO', reason: 'x' }),
          encodeFrame({ t: 'ok', id: 9, parts: 0 }).subarray(0, 5),
        ),
      ],
    ],
  ])('%s', async (_n, op, fields, bad) => {
    const r = fakeRemote((h) => (h['op'] === 'hello' ? okHello(h) : bad(h)));
    const s = r.session();
    expect(await s.hello(REMOTE_DIR)).toBe('present');
    // MUTATION-ANCHOR(测试侧): M-SSH-CLIENT-TRAILING
    expect(await rejection(s.request(op, fields))).toEqual({
      code: 'E_BACKEND_PROTO',
      reason: 'trailing',
    });
    expect({ alive: s.alive, killed: r.st.killed }).toEqual({ alive: false, killed: true });
  });
});

describe('客户端:应答收到一半流结束 -> 立即 E_BACKEND_IO{closed}', () => {
  it.each<[string, (h: Record<string, unknown>) => Uint8Array[]]>([
    ['段未收齐', (h) => [encodeFrame({ t: 'ok', id: h['id'], parts: 2 })]],
    ['首帧只到一半', (h) => [encodeFrame({ t: 'ok', id: h['id'], parts: 0 }).subarray(0, 7)]],
    ['一个字节都没回', () => []],
  ])('%s', async (_n, partial) => {
    const r = fakeRemote((h) => (h['op'] === 'hello' ? okHello(h) : partial(h)));
    const s = r.session();
    expect(await s.hello(REMOTE_DIR)).toBe('present');
    const p = s.request('list', { release_id: 'r-x' });
    // 让部分应答先到,再结束流
    for (let i = 0; i < 4; i++) await new Promise<void>((res) => setImmediate(res));
    r.exit(0);
    expect(await rejection(p)).toEqual({ code: 'E_BACKEND_IO', reason: 'closed' });
  });
});
