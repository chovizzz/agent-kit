import { describe, expect, it } from 'vitest';
import { prepare, publish, writeNew } from '../../src/leakscan/atomic.js';
import { contentDigest, type ContentItem } from '../../src/leakscan/entries.js';
import { isFsExists } from '../../src/leakscan/errid.js';
import { readBounded } from '../../src/leakscan/fsio.js';
import {
  encodeFiles,
  isIsoUtc,
  okComponent,
  RUN_ID_RE,
  SEAL_ID_RE,
  type FilesRecord,
} from '../../src/leakscan/records.js';
import { scanSurfaces } from '../../src/leakscan/scan.js';
import { sealRun } from '../../src/leakscan/seal.js';
import { FsExistsError } from '../../src/ports/fs.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { settled } from '../helpers/settled.js';
import type { DurableFs } from './durable-fs.js';
import { LOCAL_ROOTS, REMOTE_ROOTS, SAMPLE_A } from './env.js';
import {
  failedWith,
  hexMap,
  hitOf,
  kitOf,
  liveFiles,
  loadOf,
  makeWorld,
  openAll,
  outcomeOf,
  passedOf,
  proofOf,
  receiptsOf,
  rootsOf,
  seal,
  sealDirOf,
  sealIdOf,
  selftestOf,
  sharedVocab,
} from './seal-env.js';
import { caught, failShape } from './util.js';

const SD = sealDirOf();
const item = (
  rel: string,
  kind: ContentItem['kind'],
  size: number,
  sha: string | null,
): ContentItem => ({
  rel: Buffer.from(rel),
  kind,
  size,
  sha,
});
const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);

describe('contentDigest:可移植内容摘要', () => {
  it('与顺序无关;目录的大小与摘要被忽略;类型 / 路径 / 大小 / 内容摘要任一变化都改变结果', () => {
    const base = [
      item('', 'dir', 4096, null),
      item('a.txt', 'file', 3, H1),
      item('d', 'dir', 0, null),
    ];
    const d0 = contentDigest(base);
    expect(d0).toMatch(/^[0-9a-f]{64}$/);
    expect(contentDigest([...base].reverse())).toBe(d0);
    expect(
      contentDigest([
        item('', 'dir', 0, H2),
        item('a.txt', 'file', 3, H1),
        item('d', 'dir', 99, null),
      ]),
    ).toBe(d0);
    const changed = [
      [item('', 'dir', 0, null), item('a.txt', 'file', 3, H2), item('d', 'dir', 0, null)], // 内容摘要
      [item('', 'dir', 0, null), item('a.txt', 'file', 4, H1), item('d', 'dir', 0, null)], // 大小
      [item('', 'dir', 0, null), item('b.txt', 'file', 3, H1), item('d', 'dir', 0, null)], // 路径
      [item('', 'dir', 0, null), item('a.txt', 'file', 3, H1), item('d', 'file', 0, H1)], // 类型
      [item('', 'dir', 0, null), item('a.txt', 'file', 3, H1)], // 少一项
      [...base, item('e', 'dir', 0, null)], // 多一项
    ];
    for (const c of changed) expect(contentDigest(c)).not.toBe(d0);
    // 目录项与同名文件项不混淆;符号链接是另一种类型
    expect(contentDigest([item('x', 'symlink', 3, H1)])).not.toBe(
      contentDigest([item('x', 'file', 3, H1)]),
    );
  });

  it('同样的内容在另一个 inode / mtime 上:content_sha256 相同、tree_sha256 不同;内容变化则 content_sha256 变', async () => {
    const roots = rootsOf('local');
    const scan = async (fs: DurableFs) =>
      scanSurfaces({
        fs,
        vocab: await sharedVocab(),
        runLocation: 'local',
        surfaces: roots,
        receipts: receiptsOf(roots),
      });
    const a = await scan(makeWorld());
    const w = makeWorld();
    for (const f of ['/w/data/a.txt', '/w/data/sub/b.txt', '/w/store/c.txt', '/repo/src/x.ts']) {
      w.replace(f, w.bytes(f)); // 同字节,新 inode,新 mtime
    }
    const b = await scan(w);
    const ea = (a.manifest ?? []).filter((e) => e.applicable);
    const eb = (b.manifest ?? []).filter((e) => e.applicable);
    expect(ea.length).toBe(10);
    for (const id of ['data_dir', 'storage_root', 'tool_worktree']) {
      const x = ea.find((e) => e.channel_id === id);
      const y = eb.find((e) => e.channel_id === id);
      expect(x?.content_sha256, id).toBe(y?.content_sha256);
      expect(x?.tree_sha256, id).not.toBe(y?.tree_sha256);
    }
    for (const e of a.manifest ?? [])
      expect(e.content_sha256 === null, e.channel_id).toBe(!e.applicable);
    const w2 = makeWorld();
    w2.overwrite('/w/data/a.txt', 'alpha dat4\n');
    const c = await scan(w2);
    const dd = (m: typeof a) =>
      m.manifest?.find((e) => e.channel_id === 'data_dir')?.content_sha256;
    expect(dd(c)).not.toBe(dd(a));
  });
});

describe('records:编码、上限与形状判定', () => {
  it('encodeFiles 与规范 JSON 逐字节相同(含顶层键序);恰好等于上限通过、少一个字节 -> limit', async () => {
    const fs = makeWorld();
    passedOf((await seal(fs)).r);
    const bytes = fs.bytes(`${SD}/files.json`);
    const rec = JSON.parse(bytes.toString('utf8')) as FilesRecord;
    const enc = encodeFiles(rec);
    expect(Buffer.concat(enc.chunks).equals(bytes)).toBe(true);
    expect(canonicalJson(rec)).toBe(bytes.toString('utf8'));
    expect([enc.length, enc.sha256]).toEqual([bytes.length, sha256Hex(bytes)]);
    expect(encodeFiles(rec, bytes.length).length).toBe(bytes.length);
    expect(failShape(caught(() => encodeFiles(rec, bytes.length - 1))).reason).toBe('limit');
  });
  it('isIsoUtc:只认带毫秒与 Z 的规范写法,且往返一致', () => {
    expect(isIsoUtc('2026-12-16T00:00:00.000Z')).toBe(true);
    for (const bad of [
      '2026-12-16T00:00:00Z',
      '2026-12-16T00:00:00.000+00:00',
      '2026-12-16T00:00:00.000z',
      '2026-02-30T00:00:00.000Z',
      '2026-12-16 00:00:00.000Z',
      ' 2026-12-16T00:00:00.000Z',
      '2026-12-16T00:00:00.0000Z',
      20261216,
      null,
    ])
      expect(isIsoUtc(bad), String(bad)).toBe(false);
  });
  it('okComponent:空 / . / .. / 分隔符 / NUL / U+FFFD / 孤立代理项 / 过长都拒', () => {
    for (const ok of ['a', 'a b', '中文', 'x.y', '.hidden', 'a'.repeat(255)])
      expect(okComponent(ok), ok).toBe(true);
    for (const bad of [
      '',
      '.',
      '..',
      'a/b',
      'a\0b',
      'a\uFFFDb',
      '\uD800',
      'a'.repeat(256),
      5,
      null,
    ])
      expect(okComponent(bad), String(bad)).toBe(false);
  });
  it('run_id / seal_id 形状', () => {
    for (const ok of ['a', 'run-1', '0a', 'a'.repeat(64)])
      expect(RUN_ID_RE.test(ok), ok).toBe(true);
    for (const bad of ['', 'A', '-a', 'a_b', 'a.b', 'a/b', 'a'.repeat(65), 'a b'])
      expect(RUN_ID_RE.test(bad), bad).toBe(false);
    expect(SEAL_ID_RE.test('0'.repeat(32))).toBe(true);
    for (const bad of ['0'.repeat(31), '0'.repeat(33), 'A'.repeat(32), 'g'.repeat(32), ''])
      expect(SEAL_ID_RE.test(bad), bad).toBe(false);
  });
});

describe('atomic:写全 + fsync + link 不覆盖 + fsyncDir', () => {
  const dir = '/d';
  const mk = (): DurableFs => {
    const fs = makeWorld();
    fs.mkdirp(dir, 0o700);
    fs.commit();
    return fs;
  };

  it('writeNew:独占创建 0600、数据已持久化;已存在 -> seal_io 且原内容不动', async () => {
    const fs = mk();
    await writeNew(fs, `${dir}/f`, [Buffer.from('ab'), Buffer.from('cd')]);
    expect(fs.text(`${dir}/f`)).toBe('abcd');
    expect(fs.modeOf(`${dir}/f`)).toBe(0o600);
    expect(fs.undurable().filter((x) => x.endsWith('/f#data'))).toEqual([]);
    expect(fs.undurable().length).toBeGreaterThan(0); // 目录项尚未同步:模型确实区分
    const again = await settled(writeNew(fs, `${dir}/f`, [Buffer.from('zz')]));
    expect(outcomeOf(again)).toEqual(failedWith('seal_io'));
    expect(fs.text(`${dir}/f`)).toBe('abcd');
  });
  it('publish:link 不覆盖 -> 同步给定目录 -> 删 tmp;目标已存在 -> 给定 reason,目标与 tmp 都不动', async () => {
    const fs = mk();
    const p = await prepare(fs, `${dir}/tmp-1`, `${dir}/pass`, Buffer.from('v1'));
    await publish(fs, p, 'seal_exists', [dir, '/']);
    expect(fs.text(`${dir}/pass`)).toBe('v1');
    expect(fs.exists(`${dir}/tmp-1`)).toBe(false);
    expect(fs.trace.filter((t) => t.op === 'fsyncDir').map((t) => t.path)).toEqual([dir, '/']);
    const p2 = await prepare(fs, `${dir}/tmp-2`, `${dir}/pass`, Buffer.from('v2'));
    for (const reason of ['seal_exists', 'reference_void'] as const) {
      const r = await settled(publish(fs, p2, reason, [dir]));
      expect(outcomeOf(r)).toEqual(failedWith(reason));
    }
    expect(fs.text(`${dir}/pass`)).toBe('v1');
    expect(fs.text(`${dir}/tmp-2`)).toBe('v2');
  });
  it('publish:link 之后的目录同步失败 -> seal_io(结果未知:目标已可见);删 tmp 失败被吞掉', async () => {
    const a = mk();
    const pa = await prepare(a, `${dir}/tmp-1`, `${dir}/pass`, Buffer.from('v1'));
    a.failAt = a.n + 2; // link 是 +1,fsyncDir 是 +2
    const ra = await settled(publish(a, pa, 'seal_exists', [dir]));
    expect(outcomeOf(ra)).toEqual(failedWith('seal_io'));
    expect(a.text(`${dir}/pass`)).toBe('v1');
    const b = mk();
    const pb = await prepare(b, `${dir}/tmp-1`, `${dir}/pass`, Buffer.from('v1'));
    b.failAt = b.n + 3; // unlink
    const rb = await settled(publish(b, pb, 'seal_exists', [dir]));
    expect(rb.ok).toBe(true);
    expect(b.exists(`${dir}/tmp-1`)).toBe(true);
  });
  it('publish:link 本身的其它失败(源不存在)-> seal_io,不是 existsReason', async () => {
    const fs = mk();
    const r = await settled(
      publish(fs, { tmp: `${dir}/missing`, target: `${dir}/pass` }, 'seal_exists', [dir]),
    );
    expect(outcomeOf(r)).toEqual(failedWith('seal_io'));
  });
  it('只有真正的 FsExistsError 被认作「已存在」:Proxy 包装的 / 同名的普通错误都不算,且不触发任何陷阱', async () => {
    let traps = 0;
    const proxied = new Proxy(new FsExistsError('/x'), {
      get: (t, k) => {
        traps++;
        return Reflect.get(t, k) as unknown;
      },
      getPrototypeOf: (t) => {
        traps++;
        return Reflect.getPrototypeOf(t);
      },
    });
    expect(isFsExists(new FsExistsError('/x'))).toBe(true);
    expect(isFsExists(proxied)).toBe(false);
    expect(isFsExists(Object.assign(new Error('EEXIST'), { name: 'FsExistsError' }))).toBe(false);
    const fs = mk();
    const p = await prepare(fs, `${dir}/tmp-1`, `${dir}/pass`, Buffer.from('v1'));
    fs.link = (): Promise<void> => Promise.reject(proxied);
    const r = await settled(publish(fs, p, 'seal_exists', [dir]));
    expect(outcomeOf(r)).toEqual(failedWith('seal_io'));
    expect(traps).toBe(0);
  });
});

describe('fsio.readBounded', () => {
  const put = (fs: DurableFs, data: string): void => fs.writeFile('/f', data);
  const rb = (fs: DurableFs, max: number) =>
    settled(readBounded(fs, '/f', max, 'pass_invalid', 'seal_io'));

  it('不存在 -> null;恰好等于上限通过,少一个字节 -> bad;目录 / 链接 -> bad', async () => {
    const fs = makeWorld();
    const none = await rb(fs, 10);
    expect(none.ok && none.value === null).toBe(true);
    put(fs, 'hello');
    const ok = await rb(fs, 5);
    expect(ok.ok ? ok.value?.toString() : ok).toBe('hello');
    expect(outcomeOf(await rb(fs, 4))).toEqual(failedWith('pass_invalid'));
    const d = makeWorld();
    d.mkdirp('/f');
    expect(outcomeOf(await rb(d, 10))).toEqual(failedWith('pass_invalid'));
    const l = makeWorld();
    l.symlink('/f', '/elsewhere');
    expect(outcomeOf(await rb(l, 10))).toEqual(failedWith('pass_invalid'));
  });
  it('空文件(上限 0)可读', async () => {
    const fs = makeWorld();
    put(fs, '');
    const r = await rb(fs, 0);
    expect(r.ok ? r.value?.length : r).toBe(0);
  });
  it('端口复用同一个读缓冲区:结果仍是各块的副本', async () => {
    const fs = makeWorld();
    put(fs, 'abcdefgh');
    const shared = new Uint8Array(3);
    const inner = fs.read.bind(fs);
    fs.read = async (fd: number): Promise<Uint8Array> => {
      const got = await inner(fd, 3);
      shared.set(got);
      return shared.subarray(0, got.length);
    };
    const r = await rb(fs, 8);
    expect(r.ok ? r.value?.toString() : r).toBe('abcdefgh');
  });
  it('读取期间文件变长 / mtime 变化 -> bad;I/O 错误 -> io reason', async () => {
    const grow = makeWorld();
    put(grow, 'abcd');
    let done = false;
    grow.hook = (e): void => {
      if (!done && e.op === 'read') {
        done = true;
        grow.append('/f', 'x');
      }
    };
    expect(outcomeOf(await rb(grow, 100))).toEqual(failedWith('pass_invalid'));
    const touched = makeWorld();
    put(touched, 'abcd');
    let t = false;
    touched.hook = (e): void => {
      if (!t && e.op === 'read' && e.phase === 'after') {
        t = true;
        touched.setMtime('/f', touched.mtimeOf('/f') + 1n);
      }
    };
    expect(outcomeOf(await rb(touched, 100))).toEqual(failedWith('pass_invalid'));
    const io = makeWorld();
    put(io, 'abcd');
    io.hook = (e): void => {
      if (e.op === 'open:read') throw new Error('EIO');
    };
    expect(outcomeOf(await rb(io, 100))).toEqual(failedWith('seal_io'));
  });
});

describe('sealRun:入参快照、远端、输出口径', () => {
  it('入参在首个 await 之前一次读出:调用后改原对象不影响本次封存', async () => {
    const fs = makeWorld();
    const kit = await kitOf(fs);
    const surfaces = { ...kit.input.surfaces } as Record<string, string | undefined>;
    const receipts = JSON.parse(JSON.stringify(kit.input.receipts)) as Record<
      string,
      { root_sha256: string }
    >;
    const selftest = {
      ...selftestOf(rootsOf('local')),
      probed: [...selftestOf(rootsOf('local')).probed],
    };
    const p = sealRun({
      ...kit.input,
      surfaces,
      receipts: receipts as never,
      selftest: selftest as never,
    });
    surfaces['tool_worktree'] = undefined;
    surfaces['data_dir'] = '/w/other';
    (receipts['logs'] as { root_sha256: string }).root_sha256 = 'bad';
    selftest.probed.pop();
    passedOf(await settled(p));
  });
  it('远端运行:十二个频道都适用,封存与重启装载通过;本地运行给了远端根 -> coverage_mismatch 且零写入', async () => {
    const fs = makeWorld({ remote: true });
    const roots = rootsOf('remote');
    const before = hexMap(liveFiles(fs, roots));
    expect(Object.keys(before).length).toBe(11);
    passedOf((await seal(fs, {}, 'remote')).r);
    const l = await loadOf(fs.crash());
    const all = l.ok ? await openAll(l.value) : l;
    expect(all.ok ? hexMap(all.value) : {}).toEqual(before);
    expect(JSON.parse(fs.text(`${SD}/files.json`))['run_location']).toBe('remote');

    const w = makeWorld({ remote: true });
    const { r } = await seal(w, { surfaces: { ...LOCAL_ROOTS, ...REMOTE_ROOTS } }, 'local');
    expect(outcomeOf(r)).toEqual(failedWith('coverage_mismatch'));
    expect(w.trace).toEqual([]);
  });
  it('pass.json 里的证明 / 自测摘要 = 规范编码的摘要,与频道顺序无关;换一个 attempt 则不同', async () => {
    const roots = rootsOf('local');
    const expectAttempt = (attempt: string) =>
      sha256Hex(
        canonicalJson({
          run_id: 'run-a1',
          attempt_id: attempt,
          ended: true,
          surfaces: proofOf(roots).surfaces,
        }),
      );
    const a = makeWorld();
    passedOf((await seal(a)).r);
    const pa = JSON.parse(a.text(`${SD}/pass.json`)) as Record<string, string>;
    expect(pa['attempt_end_sha256']).toBe(expectAttempt('attempt-1'));
    expect(pa['selftest_sha256']).toBe(
      sha256Hex(
        canonicalJson({
          run_id: 'run-a1',
          completed: true,
          probed: selftestOf(roots).probed,
          readonly_fixture_hit: true,
          probes_removed: true,
        }),
      ),
    );
    // 频道顺序颠倒、attempt 不同
    const b = makeWorld();
    const kit = await kitOf(b);
    kit.lease.mutateProof = (p) => ({
      ...p,
      attempt_id: 'attempt-2',
      surfaces: [...p.surfaces].reverse(),
    });
    const sb = { ...selftestOf(roots), probed: [...selftestOf(roots).probed].reverse() };
    passedOf(await settled(sealRun({ ...kit.input, selftest: sb })));
    const pb = JSON.parse(b.text(`${SD}/pass.json`)) as Record<string, string>;
    expect(pb['attempt_end_sha256']).toBe(expectAttempt('attempt-2'));
    expect(pb['selftest_sha256']).toBe(pa['selftest_sha256']);
    expect(JSON.parse(b.text(`${SD}/files.json`))['attempt_id']).toBe('attempt-2');
  });
  it('命中数达上限:hit 结局带 hits_truncated,零写入', async () => {
    const fs = makeWorld();
    fs.append('/w/logs/l.txt', ` ${SAMPLE_A} ${SAMPLE_A.toLowerCase()}`);
    fs.append('/w/batch/m.txt', ` ${SAMPLE_A}`);
    const { r } = await seal(fs, { limits: { hits: 1 } });
    const h = hitOf(r);
    expect([h.hits.length, h.hits_truncated]).toEqual([1, true]);
    expect(fs.trace).toEqual([]);
  });
  it('run_id / seal_id 非法 -> 在取租约之前拒绝,零写入', async () => {
    const a = makeWorld();
    const ka = await kitOf(a, { run_id: 'Run A' });
    expect(outcomeOf(await settled(sealRun(ka.input)))).toEqual(failedWith('control_unsafe'));
    expect([ka.lease.holds, a.trace.length]).toEqual([0, 0]);
    const b = makeWorld();
    const kb = await kitOf(b, { ids: { next: () => 'not-hex' } });
    expect(outcomeOf(await settled(sealRun(kb.input)))).toEqual(failedWith('internal'));
    expect([kb.lease.holds, b.trace.length]).toEqual([0, 0]);
    expect(sealIdOf(1)).toHaveLength(32);
  });
  it('底层异常携带独有标记:结果与错误都不传播它(写侧与读侧各一)', async () => {
    const MARK = `MARK-${sha256Hex('seal-leak').slice(0, 12)}`;
    for (const op of ['open:create_excl', 'open:read'] as const) {
      const fs = makeWorld();
      fs.hook = (e): void => {
        if (e.op === op && e.phase === 'before')
          throw Object.assign(new Error(MARK), { code: MARK });
      };
      const { r } = await seal(fs);
      expect(r.ok, op).toBe(false);
      const o = outcomeOf(r) as { keys: string[]; reason: string };
      expect(o.keys, op).toEqual(['reason']);
      expect(JSON.stringify(r), op).not.toContain(MARK);
    }
  });
});
