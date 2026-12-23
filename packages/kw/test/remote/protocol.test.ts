/**
 * KW6 6a3 §20.5 帧协议与远端助手:编解码、从操作表与次序表生成的非法输入 / 非法迁移(直接对助手发帧,不经本机预校验)、
 * 握手目录核验、重复提交、在途请求、违例后清暂存;fast-check 属性:编解码往返、随机操作序列与独立次序模型一致。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  FrameDecoder,
  MAX_BODY,
  MAX_HEADER,
  OPS,
  OP_NAMES,
  ORDER,
  PROTO,
  encodeFrame,
  isReleaseObjectPath,
} from '../../src/remote/protocol.js';
import type { Frame, OpName, SessionState } from '../../src/remote/protocol.js';
import { layout } from '../../src/publish/layout.js';
import { REMOTE_FILES, revokedRecord, serveRemoteStore } from '../../src/remote/server.js';
import type { ServeEnd } from '../../src/remote/server.js';
import { sha256Hex } from '../../src/util/hash.js';
import { MemFs } from '../helpers/mem-fs.js';
import { holds } from '../helpers/prop.js';
import { makePubEnv } from '../helpers/pub-env.js';
import {
  REMOTE_DIR,
  REMOTE_PARENT,
  REMOTE_TOOL,
  channel,
  initMem,
  remoteDeps,
  remoteMachine,
} from '../helpers/ssh-inproc.js';

/** 独立于实现的合法次序表(冻结;实现的 ORDER 改动须同时改这里)。 */
const LEGAL: Readonly<Record<SessionState, readonly OpName[]>> = {
  init: ['hello'],
  absent: ['setup_mkdir'],
  open: [
    'init_read',
    'head_read',
    'high_water',
    'get',
    'list',
    'alloc_read',
    'alloc_write',
    'repair',
    'setup_put',
    'stage_begin',
    // 6r2(proto 2):撤销清除只在 open 下合法
    'purge_records',
    'purge_revoke',
    'purge_delete',
    'purge_list',
  ],
  staging: ['stage_part'],
  staged: ['prefix_write'],
  written: ['verify'],
  verified: ['init_read', 'head_read', 'high_water', 'get', 'list', 'commit', 'stage_begin'],
};
const STATES = Object.keys(LEGAL) as SessionState[];

type Reply = { t: string; header: Record<string, unknown>; payload: Uint8Array };

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** 直接对助手发帧的会话(进程内,远端是一份 MemFs)。 */
function rawSession(fs: MemFs) {
  const input = channel();
  const frames: Frame[] = [];
  const dec = new FrameDecoder();
  let end: ServeEnd | null = null;
  const done = serveRemoteStore(
    { input: input.iter, write: async (b) => void frames.push(...dec.push(b)) },
    remoteDeps(fs),
  ).then((e) => (end = e));
  let id = 0;
  const waitFor = async (pred: () => boolean): Promise<void> => {
    for (let i = 0; i < 2000 && !pred(); i++) await tick();
  };
  const self = {
    frames,
    get end(): ServeEnd | null {
      return end;
    },
    done,
    raw(bytes: Uint8Array): void {
      input.push(bytes);
    },
    close(): void {
      input.close();
    },
    /** 发一个请求并收完整应答(fatal / 断开则返回 t:'fatal' / 'closed')。 */
    async req(
      op: string,
      fields: Record<string, unknown> = {},
      body?: Uint8Array,
      o: { id?: number } = {},
    ): Promise<Reply> {
      const myId = o.id ?? ++id;
      if (o.id !== undefined) id = Math.max(id, o.id);
      const start = frames.length;
      input.push(encodeFrame({ op, id: myId, ...fields }, body));
      await waitFor(() => frames.length > start || end !== null);
      const first = frames[start];
      if (first === undefined) return { t: 'closed', header: {}, payload: new Uint8Array(0) };
      const h = first.header;
      if (h['t'] !== 'ok') return { t: String(h['t']), header: h, payload: new Uint8Array(0) };
      const parts = h['parts'] as number;
      await waitFor(() => frames.length >= start + 1 + parts || end !== null);
      const chunks = frames.slice(start + 1, start + 1 + parts).map((f) => f.body);
      const size = chunks.reduce((n, c) => n + c.length, 0);
      const payload = new Uint8Array(size);
      let off = 0;
      for (const c of chunks) {
        payload.set(c, off);
        off += c.length;
      }
      return { t: 'ok', header: h, payload };
    },
    async ended(): Promise<ServeEnd> {
      await waitFor(() => end !== null);
      return end as unknown as ServeEnd;
    },
  };
  return self;
}

/** 一个真实可落盘的版本(用于把会话推进到 staged / written / verified)。 */
async function sampleRelease() {
  const e = makePubEnv();
  await e.snap(1);
  const r = await e.req(1, 0);
  return r.rendered;
}

const BODY = new TextEncoder().encode('# sample\n');
const NEXT = {
  v: 1,
  release_id: 'r-x',
  generation: 1,
  revision: 0,
  release_sha256: 'a'.repeat(64),
  commit_seq: 1,
};

/** 每个操作一份字段合法的样本(用于生成次序用例)。 */
function sample(op: OpName): { fields: Record<string, unknown>; body?: Uint8Array } {
  switch (op) {
    case 'hello':
      return { fields: { proto: PROTO, dir: REMOTE_DIR } };
    case 'alloc_write':
      return { fields: { cond: 'a1' }, body: new TextEncoder().encode('{}') };
    case 'get':
      return { fields: { release_id: 'r-x', path: 'index.md' } };
    case 'list':
      return { fields: { release_id: 'r-x' } };
    case 'stage_begin':
      return { fields: { release_id: 'r-x', files: 1, bytes: BODY.length } };
    case 'stage_part':
      return {
        fields: { path: 'index.md', seq: 0, last: true, sha256: sha256Hex(BODY) },
        body: BODY,
      };
    case 'verify':
      return { fields: { release_id: 'r-x', release_sha256: 'a'.repeat(64) } };
    case 'commit':
      return { fields: { cond: 'c1', proof: 'p1', next: NEXT } };
    case 'setup_put':
      return { fields: { name: 'ready' }, body: new TextEncoder().encode('{"v":1}') };
    case 'purge_revoke':
      return {
        fields: {},
        body: new TextEncoder().encode('{"at":"2026-06-01T08:00:00.000Z","project":"demo","v":1}'),
      };
    default:
      return { fields: {} };
  }
}

type Driven = { s: ReturnType<typeof rawSession>; fs: MemFs; releaseId: string | null };

/** 把一个新会话推进到给定状态(每步应答都必须是 ok)。 */
async function driveTo(state: SessionState): Promise<Driven> {
  const fs = remoteMachine();
  if (state !== 'absent') initMem(fs);
  const s = rawSession(fs);
  if (state === 'init') return { s, fs, releaseId: null };
  const dir = state === 'absent' ? `${REMOTE_PARENT}/fresh` : REMOTE_DIR;
  const ok = async (op: string, f: Record<string, unknown> = {}, b?: Uint8Array) => {
    const r = await s.req(op, f, b);
    expect({ op, t: r.t, code: r.header['code'] }).toMatchObject({ op, t: 'ok' });
    return r;
  };
  await ok('hello', { proto: PROTO, dir });
  if (state === 'absent' || state === 'open') return { s, fs, releaseId: null };
  const rel = await sampleRelease();
  const id = rel.release.release_id;
  const files = [...rel.files].sort((a, b) => (a.path < b.path ? -1 : 1));
  await ok('stage_begin', {
    release_id: id,
    files: files.length,
    bytes: files.reduce((n, f) => n + f.bytes.length, 0),
  });
  if (state === 'staging') return { s, fs, releaseId: id };
  for (const f of files)
    await ok(
      'stage_part',
      { path: f.path, seq: 0, last: true, sha256: sha256Hex(f.bytes) },
      f.bytes,
    );
  if (state === 'staged') return { s, fs, releaseId: id };
  await ok('prefix_write');
  if (state === 'written') return { s, fs, releaseId: id };
  await ok('verify', { release_id: id, release_sha256: rel.release.release_sha256 });
  return { s, fs, releaseId: id };
}

describe('帧编解码', () => {
  it('往返:任意切分的字节流解出同一组帧(fast-check)', async () => {
    const hdr = fc.dictionary(
      fc.string({ minLength: 1, maxLength: 8 }).filter((k) => k !== 'blen' && k !== '__proto__'),
      fc.oneof(fc.string({ maxLength: 20 }), fc.integer(), fc.boolean(), fc.constant(null)),
      { maxKeys: 6 },
    );
    const frame = fc.record({ h: hdr, b: fc.uint8Array({ maxLength: 300 }) });
    await holds(
      fc.property(
        fc.array(frame, { minLength: 1, maxLength: 6 }),
        fc.array(fc.nat(), { maxLength: 8 }),
        (fs, cuts) => {
          const bytes = fs.map((f) => encodeFrame(f.h, f.b));
          const all = new Uint8Array(bytes.reduce((n, b) => n + b.length, 0));
          let off = 0;
          for (const b of bytes) {
            all.set(b, off);
            off += b.length;
          }
          const points = [...new Set(cuts.map((c) => c % (all.length + 1)))].sort((a, b) => a - b);
          const dec = new FrameDecoder();
          const got: Frame[] = [];
          let prev = 0;
          for (const p of [...points, all.length]) {
            got.push(...dec.push(all.subarray(prev, p)));
            prev = p;
          }
          expect(got.length).toBe(fs.length);
          got.forEach((g, i) => {
            expect(g.header).toEqual({
              ...JSON.parse(JSON.stringify(fs[i]!.h)),
              blen: fs[i]!.b.length,
            });
            expect([...g.body]).toEqual([...fs[i]!.b]);
          });
          expect(dec.pending).toBe(0);
        },
      ),
      { numRuns: 300, seed: 20261222 },
    );
  });

  const u32 = (n: number): Uint8Array => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n, false);
    return b;
  };
  const withHeader = (text: string): Uint8Array => {
    const h = new TextEncoder().encode(text);
    const out = new Uint8Array(4 + h.length);
    out.set(u32(h.length), 0);
    out.set(h, 4);
    return out;
  };
  it.each([
    ['头长 0', u32(0), 'header_length'],
    ['头长超 64 KiB', u32(MAX_HEADER + 1), 'header_length'],
    ['头不是 JSON', withHeader('{not json'), 'header_json'],
    ['头是数组', withHeader('[1]'), 'header_shape'],
    ['缺 blen', withHeader('{"op":"hello"}'), 'body_length'],
    ['blen 为负', withHeader('{"blen":-1}'), 'body_length'],
    ['体超 1 MiB', withHeader(`{"blen":${MAX_BODY + 1}}`), 'body_length'],
  ])('畸形帧(%s)-> 解码违例', (_n, bytes, reason) => {
    let got: unknown = null;
    try {
      new FrameDecoder().push(bytes);
    } catch (e) {
      got = e;
    }
    expect((got as { reason?: string } | null)?.reason).toBe(reason);
  });

  it('畸形帧直接发给助手 -> fatal 后断开', async () => {
    const s = rawSession(remoteMachine());
    s.raw(u32(0));
    const end = await s.ended();
    expect(end).toEqual({ kind: 'violation', reason: 'header_length' });
    expect(s.frames.map((f) => f.header['t'])).toEqual(['fatal']);
  });
});

describe('操作表:从表生成的非法字段(直接对助手发帧,不经本机预校验)', () => {
  const cases: Array<
    [
      string,
      OpName,
      (f: Record<string, unknown>) => Record<string, unknown>,
      Uint8Array | undefined,
      string,
    ]
  > = [];
  for (const op of OP_NAMES) {
    const smp = sample(op);
    cases.push([`${op} 多一个未知字段`, op, (f) => ({ ...f, zzz: 1 }), smp.body, 'unknown_field']);
    for (const k of Object.keys(OPS[op].required)) {
      cases.push([
        `${op} 缺 ${k}`,
        op,
        (f) => {
          const c = { ...f };
          delete c[k];
          return c;
        },
        smp.body,
        'bad_field',
      ]);
      cases.push([
        `${op} ${k} 类型不对`,
        op,
        (f) => ({ ...f, [k]: { x: [1] } }),
        smp.body,
        'bad_field',
      ]);
    }
    if (OPS[op].maxBody < MAX_BODY)
      cases.push([
        `${op} 体超上限`,
        op,
        (f) => f,
        new Uint8Array(OPS[op].maxBody + 1),
        'body_length',
      ]);
  }
  cases.push(['未知操作', 'hello', () => ({ op: 'rm_rf' }), undefined, 'unknown_op']);
  cases.push([
    '路径不在发布产物文法内',
    'get',
    (f) => ({ ...f, path: 'private/x.json' }),
    undefined,
    'bad_field',
  ]);
  cases.push(['路径逃逸', 'get', (f) => ({ ...f, path: '../current' }), undefined, 'bad_field']);
  cases.push([
    '末段不带摘要',
    'stage_part',
    (f) => {
      const c = { ...f };
      delete c['sha256'];
      return c;
    },
    BODY,
    'bad_field',
  ]);
  cases.push(['非末段带摘要', 'stage_part', (f) => ({ ...f, last: false }), BODY, 'bad_field']);

  it.each(cases)('%s -> fatal 断开', async (_n, op, mut, body, reason) => {
    const fs = remoteMachine();
    initMem(fs);
    const s = rawSession(fs);
    const fields = mut(sample(op).fields);
    const theOp = typeof fields['op'] === 'string' ? (fields['op'] as string) : op;
    delete fields['op'];
    const r = await s.req(theOp, fields, body);
    expect(r.t).toBe('fatal');
    expect(r.header['reason']).toBe(reason);
    expect(await s.ended()).toEqual({ kind: 'violation', reason });
  });
});

describe('次序表:从表生成的全部 (状态, 操作) 迁移', () => {
  it('实现的次序表与冻结表逐项相同', () => {
    for (const st of STATES) expect([...ORDER[st]].sort(), st).toEqual([...LEGAL[st]].sort());
  });
  const pairs = STATES.flatMap((st) => OP_NAMES.map((op) => [st, op] as const));
  it.each(pairs)('%s + %s', async (st, op) => {
    const { s, fs, releaseId } = await driveTo(st);
    const smp = sample(op);
    const r = await s.req(op, smp.fields, smp.body);
    if (LEGAL[st].includes(op)) {
      // 合法迁移:应答(成功或业务错误),会话继续
      expect(['ok', 'err']).toContain(r.t);
      s.close();
      expect((await s.ended()).kind).not.toBe('violation');
    } else {
      // MUTATION-ANCHOR(测试侧): 非法迁移一律 fatal,会话结束,暂存不落盘
      expect(r.t).toBe('fatal');
      expect(r.header['reason']).toBe('order');
      expect(await s.ended()).toEqual({ kind: 'violation', reason: 'order' });
      if ((st === 'staging' || st === 'staged') && releaseId !== null)
        expect(fs.exists(layout(REMOTE_DIR).release(releaseId))).toBe(false);
    }
  });
});

describe('会话规则', () => {
  it('请求 id 不递增 -> fatal id_order', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const s = rawSession(fs);
    expect((await s.req('hello', { proto: PROTO, dir: REMOTE_DIR })).t).toBe('ok');
    const r = await s.req('init_read', {}, undefined, { id: 1 });
    expect(r.header).toMatchObject({ t: 'fatal', reason: 'id_order' });
  });

  it('应答前又发一帧(两帧同时在途)-> fatal in_flight', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const s = rawSession(fs);
    const a = encodeFrame({ op: 'hello', id: 1, proto: PROTO, dir: REMOTE_DIR });
    const b = encodeFrame({ op: 'init_read', id: 2 });
    const both = new Uint8Array(a.length + b.length);
    both.set(a, 0);
    both.set(b, a.length);
    s.raw(both);
    expect(await s.ended()).toEqual({ kind: 'violation', reason: 'in_flight' });
  });

  it('暂存中途违例:会话结束,暂存清空,版本前缀不存在;新会话从头开始', async () => {
    const { s, fs, releaseId } = await driveTo('staged');
    const r = await s.req('head_read');
    expect(r.t).toBe('fatal');
    expect(fs.exists(layout(REMOTE_DIR).release(releaseId as string))).toBe(false);
    const s2 = rawSession(fs);
    expect((await s2.req('hello', { proto: PROTO, dir: REMOTE_DIR })).t).toBe('ok');
    expect((await s2.req('prefix_write')).header['reason']).toBe('order');
  });

  it('新会话不认旧会话的证明:open 状态下提交 -> fatal order(FM12 的协议面)', async () => {
    const { fs } = await driveTo('verified');
    const s2 = rawSession(fs);
    expect((await s2.req('hello', { proto: PROTO, dir: REMOTE_DIR })).t).toBe('ok');
    expect((await s2.req('head_read')).t).toBe('ok');
    const r = await s2.req('commit', { cond: 'c1', proof: 'p1', next: NEXT });
    expect(r.header).toMatchObject({ t: 'fatal', reason: 'order' });
  });

  it('同一提交原样重发合法(仍是应答、指针不变);内容不同的第二次提交 = 重复提交 -> fatal', async () => {
    const { s, fs } = await driveTo('verified');
    const rel = JSON.parse(
      new TextDecoder().decode(
        fs.readBytes(`${layout(REMOTE_DIR).release('r-g1-v0')}/RELEASE.json`),
      ),
    ) as { release_id: string; generation: number; revision: number; release_sha256: string };
    const head = await s.req('head_read');
    const cond = head.header['cond'] as string;
    const next = {
      v: 1,
      release_id: rel.release_id,
      generation: rel.generation,
      revision: rel.revision,
      release_sha256: rel.release_sha256,
      commit_seq: 1,
    };
    const first = await s.req('commit', { cond, proof: 'p1', next });
    expect(first.header).toMatchObject({ t: 'ok', fact: 'applied' });
    const ptr = fs.readText(layout(REMOTE_DIR).current);
    const again = await s.req('commit', { cond, proof: 'p1', next });
    expect(again.t).toBe('ok');
    expect(fs.readText(layout(REMOTE_DIR).current)).toBe(ptr);
    // MUTATION-ANCHOR(测试侧): M-SSH-DUP-COMMIT
    const other = await s.req('commit', { cond, proof: 'p1', next: { ...next, commit_seq: 2 } });
    expect(other.header).toMatchObject({ t: 'fatal', reason: 'dup_commit' });
  });

  it('提交前手造 / 他会话的条件令牌 -> 错误应答 cond_token,指针不变', async () => {
    const { s, fs } = await driveTo('verified');
    const r = await s.req('commit', { cond: 'c9', proof: 'p1', next: NEXT });
    expect(r.header).toMatchObject({ t: 'err', code: 'E_INTERNAL', reason: 'cond_token' });
    expect(fs.exists(layout(REMOTE_DIR).current)).toBe(false);
  });
});

describe('握手:远端自己核目录(§20.5 / §20.13 第 3 条)', () => {
  const hello = async (fs: MemFs, dir: string, proto = PROTO) => {
    const s = rawSession(fs);
    const r = await s.req('hello', { proto, dir });
    const end = await s.ended();
    return { r, end, s };
  };
  it('协议版本不符 -> E_BACKEND_PROTO{proto},断开', async () => {
    const fs = remoteMachine();
    initMem(fs);
    const { r, end } = await hello(fs, REMOTE_DIR, PROTO + 1);
    // MUTATION-ANCHOR(测试侧): M-SSH-PROTO
    expect(r.header).toMatchObject({ t: 'err', code: 'E_BACKEND_PROTO', reason: 'proto' });
    expect(end).toEqual({ kind: 'violation', reason: 'hello_refused' });
  });
  it.each([
    ['相对路径', 'srv/kw/demo', 'E_CONFIG', 'dir_shape'],
    ['含 ..', '/srv/kw/../kw/demo', 'E_CONFIG', 'dir_shape'],
    ['根目录', '/', 'E_CONFIG', 'dir_shape'],
    ['尾斜杠', `${REMOTE_DIR}/`, 'E_CONFIG', 'dir_shape'],
    ['非法字符', '/srv/kw/de mo', 'E_CONFIG', 'dir_shape'],
  ])('目录文法(%s)-> 拒', async (_n, dir, code, reason) => {
    const fs = remoteMachine();
    initMem(fs);
    const { r } = await hello(fs, dir);
    // MUTATION-ANCHOR(测试侧): M-SSH-ROOT-GUARD
    expect(r.header).toMatchObject({ t: 'err', code, reason });
  });
  it('目录权限过宽 / 属主不对 / 不是目录 -> E_PATH_PERMS', async () => {
    for (const [setup, reason] of [
      [(fs: MemFs) => fs.setMode(REMOTE_DIR, 0o755), 'mode'],
      [(fs: MemFs) => fs.setUid(REMOTE_DIR, 4242), 'owner'],
    ] as const) {
      const fs = remoteMachine();
      initMem(fs);
      setup(fs);
      const { r } = await hello(fs, REMOTE_DIR);
      expect(r.header).toMatchObject({ t: 'err', code: 'E_PATH_PERMS', reason });
    }
    const fs = remoteMachine();
    fs.writeFile(REMOTE_DIR, 'x', 0o600);
    expect((await hello(fs, REMOTE_DIR)).r.header).toMatchObject({ code: 'E_PATH_PERMS' });
  });
  it('祖先目录带 owner(嵌套命名空间)-> E_BACKEND_UNAVAILABLE{nested_dir},每次握手都拒', async () => {
    const fs = remoteMachine();
    initMem(fs, REMOTE_PARENT);
    fs.mkdirp(`${REMOTE_PARENT}/child`, 0o700);
    for (let i = 0; i < 2; i++) {
      const { r } = await hello(fs, `${REMOTE_PARENT}/child`);
      // MUTATION-ANCHOR(测试侧): M-RC-NESTED-DIR
      expect(r.header).toMatchObject({
        t: 'err',
        code: 'E_BACKEND_UNAVAILABLE',
        reason: 'nested_dir',
      });
    }
  });
  it('符号链接 / git 树内 / 工具仓库内 -> 拒,零写', async () => {
    const a = remoteMachine();
    initMem(a, '/srv/real');
    a.symlink('/srv/real', `${REMOTE_PARENT}/link`);
    expect((await hello(a, `${REMOTE_PARENT}/link`)).r.header['code']).toMatch(/^E_PATH_/);
    const b = remoteMachine();
    initMem(b);
    b.mkdirp(`${REMOTE_PARENT}/.git`, 0o700);
    expect((await hello(b, REMOTE_DIR)).r.header).toMatchObject({ code: 'E_PATH_IN_GIT_TREE' });
    const c = remoteMachine();
    initMem(c, `${REMOTE_TOOL}/store`);
    expect((await hello(c, `${REMOTE_TOOL}/store`)).r.header).toMatchObject({
      code: 'E_PATH_IN_TOOL_REPO',
    });
  });
  it('目录缺失:只许建目录;建后状态 present', async () => {
    const fs = remoteMachine();
    const s = rawSession(fs);
    const r = await s.req('hello', { proto: PROTO, dir: `${REMOTE_PARENT}/fresh` });
    expect(r.header).toMatchObject({ t: 'ok', dir_state: 'absent' });
    expect((await s.req('setup_mkdir')).t).toBe('ok');
    expect(fs.modeOf(`${REMOTE_PARENT}/fresh`) & 0o777).toBe(0o700);
    expect((await s.req('init_read')).header).toMatchObject({ owner: false, non_empty: false });
  });
});

describe('发布产物路径文法(I4)', () => {
  it.each([
    ['RELEASE.json', true],
    ['facts.json', true],
    ['contrib.json', true],
    ['index.md', true],
    ['entities/a/b.md', true],
    ['snapshot/manifest.json', false],
    ['private/x.md', false],
    ['Private/x.md', false],
    ['privateer/x.md', true],
    ['ledger.jsonl', false],
    ['../x.md', false],
    ['a//b.md', false],
    ['x.json', false],
  ])('%s -> %s', (p, ok) => {
    // MUTATION-ANCHOR(测试侧): M-RS-PATH-GRAMMAR
    expect(isReleaseObjectPath(p)).toBe(ok);
  });
});

describe('属性:随机操作序列与独立次序模型一致(fast-check)', () => {
  it('违例当且仅当模型判非法;违例后不再有应答;未落前缀就不存在版本目录', async () => {
    const opArb = fc.constantFrom(...OP_NAMES.filter((o) => o !== 'hello'));
    await holds(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), async (ops) => {
        const fs = remoteMachine();
        initMem(fs);
        const s = rawSession(fs);
        expect((await s.req('hello', { proto: PROTO, dir: REMOTE_DIR })).t).toBe('ok');
        let st: SessionState = 'open';
        for (const op of ops) {
          const smp = sample(op);
          const r = await s.req(op, smp.fields, smp.body);
          if (!LEGAL[st].includes(op)) {
            expect(r.t).toBe('fatal');
            expect((await s.ended()).kind).toBe('violation');
            break;
          }
          expect(['ok', 'err']).toContain(r.t);
          // 独立模型的迁移(样本:单文件、无 RELEASE.json -> 落前缀必失败)
          if (op === 'stage_begin' && r.t === 'ok') st = 'staging';
          else if (op === 'stage_part' && r.t === 'ok') st = 'staged';
          else if (op === 'prefix_write') st = 'open';
        }
        expect(fs.exists(layout(REMOTE_DIR).release('r-x'))).toBe(false);
        s.close();
      }),
      { numRuns: 150, seed: 20261222 },
    );
  });
});

describe('会话中途出现撤销记录:清暂存并回到 open', () => {
  // MUTATION-ANCHOR(测试侧): M-RC-REVOKED-HELPER
  it.each([
    ['staging', 'stage_part'],
    ['staged', 'prefix_write'],
    ['written', 'verify'],
  ] as const)('%s:%s 得 E_REMOTE_REVOKED,同一操作再发即次序违例', async (state, op) => {
    const { s, fs } = await driveTo(state);
    fs.writeFile(
      `${REMOTE_DIR}/${REMOTE_FILES.revoked}`,
      revokedRecord('demo', '2026-06-01T08:00:00.000Z'),
      0o600,
    );
    const { fields, body } = sample(op);
    const first = await s.req(op, fields, body);
    expect({ t: first.t, code: first.header['code'] }).toEqual({
      t: 'err',
      code: 'E_REMOTE_REVOKED',
    });
    const second = await s.req(op, fields, body);
    expect({ t: second.t, reason: second.header['reason'] }).toEqual({
      t: 'fatal',
      reason: 'order',
    });
    s.close();
    await s.done;
  });
});
