import { describe, expect, it } from 'vitest';
import { createFsCandidateCache } from '../../src/cache/candidate-cache.js';
import { PathGuard } from '../../src/paths/guard.js';
import { KwError } from '../../src/ports/errors.js';
import type { Candidate } from '../../src/ports/types.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { CrashError, FaultFs } from '../helpers/fault-fs.js';
import { MemFs } from '../helpers/mem-fs.js';

const D = '/home/u/.kw/demo';
const DIR = `${D}/cache/extract`;
const KEY = 'ab' + '0'.repeat(62);
const OTHER = 'cd' + '1'.repeat(62);

const cand = (n: number, over: Partial<Candidate> = {}): Candidate => ({
  chunk_id: 'old-snapshot-chunk',
  quote: `引文${n}`,
  statement_type: 'status',
  entity_type: 'task',
  entity_key: `K${n}`,
  attribute: 'status',
  value: 'done',
  statement: `K${n} is done`,
  ...over,
});
const stripped = (c: Candidate): Omit<Candidate, 'chunk_id'> => {
  const rest: Record<string, unknown> = { ...c };
  delete rest['chunk_id'];
  return rest as Omit<Candidate, 'chunk_id'>;
};

function env(mem = new MemFs(), toolRepoRoot = '/repo') {
  mem.mkdirp(D, 0o700);
  const guard = new PathGuard({ fs: mem, uid: 1000, toolRepoRoot, allowInsideGit: false });
  let n = 0;
  const mk = (fs: MemFs | FaultFs = mem) =>
    createFsCandidateCache({ fs, dir: DIR, guard, newNonce: () => `n${n++}` });
  return { mem, guard, mk, cache: mk() };
}

const pathOf = (key: string): string => `${DIR}/${key.slice(0, 2)}/${key}.json`;
/** 独立于实现手算的条目摘要:sha256(canonicalJson({v,key,candidates}))。 */
function forge(key: string, candidates: unknown[], over: Record<string, unknown> = {}): string {
  const body = { v: 1, key, candidates };
  return JSON.stringify({ ...body, sha256: sha256Hex(canonicalJson(body)), ...over });
}

describe('C5.7 路径、权限、原子写', () => {
  it('put 后落在 D/cache/extract/<前两位>/<key>.json;文件 0600、目录 0700', async () => {
    const e = env();
    await e.cache.put(KEY, [cand(1)]);
    const st = await e.mem.lstat(pathOf(KEY));
    expect(st.kind).toBe('file');
    expect(st.mode & 0o7777).toBe(0o600);
    expect((await e.mem.lstat(`${DIR}/ab`)).mode & 0o7777).toBe(0o700);
  });
  it('条目顶层键白名单 = {v,key,candidates,sha256};候选里没有 chunk_id', async () => {
    const e = env();
    await e.cache.put(KEY, [cand(1), cand(2)]);
    const j = JSON.parse(e.mem.readText(pathOf(KEY))) as Record<string, unknown>;
    expect(Object.keys(j).sort()).toEqual(['candidates', 'key', 'sha256', 'v']);
    expect(e.mem.readText(pathOf(KEY))).not.toContain('old-snapshot-chunk');
  });
  it('写入 = 临时文件 + 重命名:目录里不残留 .tmp-*', async () => {
    const e = env();
    await e.cache.put(KEY, [cand(1)]);
    expect(e.mem.walk(DIR).filter((p) => p.includes('.tmp-'))).toEqual([]);
  });
  it('落工具仓库树 -> put 拒绝(E_PATH_IN_TOOL_REPO),不写任何文件', async () => {
    const e = env(new MemFs(), D);
    await expect(e.cache.put(KEY, [cand(1)])).rejects.toMatchObject({
      code: 'E_PATH_IN_TOOL_REPO',
    });
    expect(e.mem.exists(`${DIR}/ab`)).toBe(false);
  });
  it('目标叶子已存在但权限过宽 -> put 拒绝(E_PATH_LEAF),不覆盖', async () => {
    const e = env();
    await e.cache.put(KEY, [cand(1)]);
    e.mem.setMode(pathOf(KEY), 0o644);
    await expect(e.cache.put(KEY, [cand(2)])).rejects.toBeInstanceOf(KwError);
    expect(e.mem.readText(pathOf(KEY))).toContain('引文1');
  });
  it('写入中途崩溃(每个变更点):之后读到的只能是 miss 或完整的 hit,绝不是半截 / corrupt', async () => {
    for (let n = 0; n < 12; n++) {
      const mem = new MemFs();
      const ff = new FaultFs(mem);
      const e = env(mem);
      ff.crashAt(n);
      const w = e.mk(ff);
      let crashed = false;
      try {
        await w.put(KEY, [cand(1)]);
      } catch (err) {
        crashed = err instanceof CrashError;
        if (!crashed) throw err;
      }
      const r = await e.cache.get(KEY, 'c-new');
      expect(['miss', 'hit'], `n=${n} crashed=${crashed}`).toContain(r.kind);
      if (r.kind === 'hit') expect(r.candidates.map(stripped)).toEqual([stripped(cand(1))]);
      if (!crashed) expect(r.kind).toBe('hit');
    }
  });
});

describe('读回:命中重盖 chunk_id', () => {
  it('同键换块 id -> 候选的 chunk_id 是当前块,其余字段逐项相同', async () => {
    const e = env();
    const cs = [
      cand(1, { scope: 's', effective_claimed: true, effective_date: '2026-01-02' }),
      cand(2),
    ];
    await e.cache.put(KEY, cs);
    const r = await e.cache.get(KEY, 'chunk-now');
    expect(r.kind).toBe('hit');
    if (r.kind !== 'hit') return;
    expect(r.candidates.every((c) => c.chunk_id === 'chunk-now')).toBe(true);
    expect(r.candidates.map(stripped)).toEqual(cs.map(stripped));
  });
  it('支持 field 引用(json / csv)与 supersedes 往返', async () => {
    const e = env();
    const cs = [
      cand(1, { field: { kind: 'json', record_index: 2, pointer: '/a' } }),
      cand(2, { field: { kind: 'csv', record_index: 1, column: 3 } }),
      cand(3, { supersedes: { target_value: 'old', quote: 'q' } }),
    ];
    await e.cache.put(KEY, cs);
    const r = await e.cache.get(KEY, 'c');
    expect(r.kind === 'hit' && r.candidates.map(stripped)).toEqual(cs.map(stripped));
  });
  it('空候选列表也可缓存(ok 且没有可抽事实)', async () => {
    const e = env();
    await e.cache.put(KEY, []);
    expect(await e.cache.get(KEY, 'c')).toEqual({ kind: 'hit', candidates: [] });
  });
  it('不存在 -> miss(不是 corrupt)', async () => {
    expect(await env().cache.get(KEY, 'c')).toEqual({ kind: 'miss' });
  });
});

describe('C5.6 读回信任边界:任何不符 = corrupt(当未命中),不抛', () => {
  const put = (e: ReturnType<typeof env>, text: string, mode = 0o600): void => {
    e.mem.mkdirp(`${DIR}/ab`, 0o700);
    e.mem.writeFile(pathOf(KEY), text, mode);
  };
  const good = (): unknown[] => [stripped(cand(1))];
  const cases: Array<[string, () => string]> = [
    ['空文件', () => ''],
    ['非 JSON', () => 'not json'],
    ['被截断', () => forge(KEY, good()).slice(0, 40)],
    ['JSON 但不是对象', () => '[1,2]'],
    ['摘要不符', () => forge(KEY, good(), { sha256: '0'.repeat(64) })],
    ['多余顶层键', () => forge(KEY, good(), { extra: 1 })],
    ['缺顶层键', () => JSON.stringify({ v: 1, key: KEY, candidates: good() })],
    ['v 不是 1', () => forge(KEY, good(), { v: 2 })],
    ['条目里的 key 与文件名不符(拷贝他键文件)', () => forge(OTHER, good())],
    ['候选多余字段(摘要重算也不放行)', () => forge(KEY, [{ ...stripped(cand(1)), span: [0, 1] }])],
    ['候选字段类型错误', () => forge(KEY, [{ ...stripped(cand(1)), value: 5 }])],
    ['候选 statement_type 非法', () => forge(KEY, [{ ...stripped(cand(1)), statement_type: 'x' }])],
    ['候选带 chunk_id', () => forge(KEY, [cand(1)])],
    [
      '候选超过每块上限(8)',
      () =>
        forge(
          KEY,
          Array.from({ length: 9 }, (_, i) => stripped(cand(i))),
        ),
    ],
    ['candidates 不是数组', () => forge(KEY, {} as unknown as unknown[])],
  ];
  for (const [name, mk] of cases)
    it(`${name} -> corrupt`, async () => {
      const e = env();
      put(e, mk());
      expect(await e.cache.get(KEY, 'c')).toEqual({ kind: 'corrupt' });
    });
  it('权限异常(0644)-> corrupt', async () => {
    const e = env();
    put(e, forge(KEY, good()), 0o644);
    expect(await e.cache.get(KEY, 'c')).toEqual({ kind: 'corrupt' });
  });
  it('路径是目录 / 符号链接 -> corrupt(readSmallFile 的抛错被兜住)', async () => {
    const e = env();
    e.mem.mkdirp(pathOf(KEY), 0o700);
    expect(await e.cache.get(KEY, 'c')).toEqual({ kind: 'corrupt' });
  });
  it('超大文件 -> corrupt(不整块读入)', async () => {
    const e = env();
    put(e, forge(KEY, good(), { pad: 'x'.repeat(2_000_000) }));
    expect(await e.cache.get(KEY, 'c')).toEqual({ kind: 'corrupt' });
  });
  it('路径是指向「直接读取可命中的好条目」的符号链接 -> corrupt(不跟随)', async () => {
    const e = env();
    e.mem.mkdirp(`${DIR}/ab`, 0o700);
    e.mem.writeFile(`${DIR}/real.json`, forge(KEY, good()), 0o600);
    e.mem.symlink(`${DIR}/real.json`, pathOf(KEY));
    // 对照:目标本身作为条目放在正确路径就是 hit
    e.mem.mkdirp(`${DIR}/cd`, 0o700);
    e.mem.writeFile(pathOf(OTHER), forge(OTHER, good()), 0o600);
    expect((await e.cache.get(OTHER, 'c')).kind).toBe('hit');
    expect(await e.cache.get(KEY, 'c')).toEqual({ kind: 'corrupt' });
  });
  it('读取中越界:lstat 报小、实际文件超上限 -> corrupt,且读到上限即停(合法 JSON + 尾部空白,删掉上限就会 hit)', async () => {
    const MAX = 1_048_576;
    // 同一个 spy 工厂:lstat / fstat 都谎报 10 字节,并累计实际读到的字节
    const spied = (e: ReturnType<typeof env>, target: string) => {
      const spy = Object.create(e.mem) as MemFs;
      const seen = { bytes: 0 };
      spy.lstat = async (p: string) => {
        const st = await e.mem.lstat(p);
        return p === target ? { ...st, size: 10 } : st;
      };
      spy.fstat = async (fd: number) => ({ ...(await e.mem.fstat(fd)), size: 10 });
      spy.read = async (fd: number, len: number) => {
        const b = await e.mem.read(fd, len);
        seen.bytes += b.length;
        return b;
      };
      return { cache: e.mk(spy), seen };
    };
    // 对照:同一套 spy 下,合法小条目 -> hit,且 spy 确实数到了读取(证明下面的 corrupt 不是构造 / 前置拒绝造成的)
    const ok = env();
    put(ok, forge(KEY, good()));
    const okSpy = spied(ok, pathOf(KEY));
    expect((await okSpy.cache.get(KEY, 'c')).kind).toBe('hit');
    expect(okSpy.seen.bytes).toBe(new TextEncoder().encode(forge(KEY, good())).length);
    // 被测:同一份合法 JSON 后接 3MB 空白;唯一违规点是实际字节数越过上限
    const e = env();
    put(e, forge(KEY, good()) + ' '.repeat(3_000_000));
    const spy = spied(e, pathOf(KEY));
    expect(await spy.cache.get(KEY, 'c')).toEqual({ kind: 'corrupt' });
    expect(spy.seen.bytes).toBeGreaterThan(MAX); // 真的读过了上限
    expect(spy.seen.bytes).toBeLessThanOrEqual(MAX + 65_536); // 且至多多读一块
  });
  it('好条目对照:同样的构造法 + 正确摘要 -> hit(防止上面的红是构造错误)', async () => {
    const e = env();
    put(e, forge(KEY, good()));
    expect((await e.cache.get(KEY, 'c')).kind).toBe('hit');
  });
  it('非法 key(非 64 位十六进制 / 含路径分隔符)-> get 返回 corrupt、put 抛错,不碰文件系统', async () => {
    const e = env();
    for (const k of ['', 'a', '../x', 'ab/../../etc', 'AB' + '0'.repeat(62)]) {
      expect(await e.cache.get(k, 'c'), k).toEqual({ kind: 'corrupt' });
      await expect(e.cache.put(k, [])).rejects.toBeInstanceOf(Error);
    }
    expect(e.mem.exists(DIR)).toBe(false);
  });
});
