import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/util/hash.js';
import { SAMPLE_A } from './env.js';
import {
  CTRL,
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
  RUN,
  rootsOf,
  seal,
  sealDirOf,
  sealIdOf,
} from './seal-env.js';
import { sealRun } from '../../src/leakscan/seal.js';
import { settled } from '../helpers/settled.js';
import type { DurableFs } from './durable-fs.js';

const parse = (b: Buffer): Record<string, unknown> =>
  JSON.parse(b.toString('utf8')) as Record<string, unknown>;

describe('sealRun:通过路径与记录', () => {
  it('干净的 run 封存通过:返回只有固定字段,记录齐全,重启装载后字节与活跃面一致', async () => {
    const fs = makeWorld();
    const before = hexMap(liveFiles(fs, rootsOf('local')));
    expect(Object.keys(before).length).toBe(9); // 数据面 2 + store 1 + logs 1 + batch 1 + 四个文件根 + pr 1 = 9 个文件
    const { kit, r } = await seal(fs);
    const p = passedOf(r);
    expect(Object.keys(p).sort()).toEqual(['outcome', 'pass_sha256', 'run_id', 'seal_id']);
    expect([p.run_id, p.seal_id]).toEqual([RUN, sealIdOf(1)]);
    expect([kit.lease.holds, kit.lease.releases]).toEqual([1, 1]);
    const dir = sealDirOf();
    // 临时文件已删;只剩三份记录与快照
    expect(fs.names(dir)).toEqual(['files.json', 'pass.json', 'seal.json', 'snapshot']);
    expect(sha256Hex(fs.bytes(`${dir}/pass.json`))).toBe(p.pass_sha256);
    const sealRec = parse(fs.bytes(`${dir}/seal.json`));
    expect(Object.keys(sealRec).sort()).toEqual([
      'scanner_version',
      'sealed_at',
      'surface_manifest_sha256',
      'verdict',
      'word_sources_present',
    ]);
    expect([
      sealRec['verdict'],
      sealRec['word_sources_present'],
      sealRec['scanner_version'],
    ]).toEqual(['clean', true, 1]);
    const passRec = parse(fs.bytes(`${dir}/pass.json`));
    expect(Object.keys(passRec).sort()).toEqual([
      'attempt_end_sha256',
      'files_sha256',
      'passed_at',
      'run_id',
      'schema',
      'seal_id',
      'seal_sha256',
      'selftest_sha256',
    ]);
    expect(passRec['seal_sha256']).toBe(sha256Hex(fs.bytes(`${dir}/seal.json`)));
    expect(passRec['files_sha256']).toBe(sha256Hex(fs.bytes(`${dir}/files.json`)));
    // 重启装载:全部文件(含嵌套文件与文件根)都能打开,字节与封存前的活跃面相同
    const loaded = await loadOf(fs.crash());
    expect(outcomeOf(loaded)).toEqual({ ok: true });
    const all = loaded.ok ? await openAll(loaded.value) : loaded;
    expect(all.ok).toBe(true);
    expect(all.ok ? hexMap(all.value) : {}).toEqual(before);
  });

  it('快照的 mode:文件 0400、目录 0700、封存目录 0700;活跃面原样未动', async () => {
    const fs = makeWorld();
    const live = fs.walk('/w/data');
    const liveBytes = hexMap(liveFiles(fs, rootsOf('local')));
    const worktree = fs.bytes('/repo/src/x.ts').toString('hex');
    const mtimes = ['/w/data/a.txt', '/w/logs/l.txt', '/repo/src/x.ts'].map((x) => fs.mtimeOf(x));
    const { r } = await seal(fs);
    passedOf(r);
    const dir = sealDirOf();
    expect(fs.modeOf(dir)).toBe(0o700);
    expect(fs.modeOf(`${dir}/snapshot/data_dir/data/a.txt`)).toBe(0o400);
    expect(fs.modeOf(`${dir}/snapshot/data_dir/data/sub`)).toBe(0o700);
    expect(fs.modeOf(`${dir}/snapshot/proc_stdout/stdout.txt`)).toBe(0o400);
    expect(fs.walk('/w/data')).toEqual(live);
    // 内容也原样:全部活跃文件的字节、工作树文件的字节与 mtime 都没有变
    expect(hexMap(liveFiles(fs, rootsOf('local')))).toEqual(liveBytes);
    expect(Object.keys(liveBytes).length).toBe(9); // 对照:确实比对了全部活跃文件
    expect(fs.bytes('/repo/src/x.ts').toString('hex')).toBe(worktree);
    expect(['/w/data/a.txt', '/w/logs/l.txt', '/repo/src/x.ts'].map((x) => fs.mtimeOf(x))).toEqual(
      mtimes,
    );
  });

  it('link 之前一切都已持久化;对照:更早的时刻确有未持久化的东西', async () => {
    const fs = makeWorld();
    let atLink: string[] | null = null;
    let early: string[] | null = null;
    fs.hook = (e) => {
      if (e.phase !== 'before') return;
      if (e.op === 'open:create_excl' && e.path.endsWith('/files.json')) early = fs.undurable();
      if (e.op === 'link') atLink = fs.undurable();
    };
    const { r } = await seal(fs);
    passedOf(r);
    expect(early).not.toBeNull();
    expect((early as unknown as string[]).length).toBeGreaterThan(0);
    expect(atLink).toEqual([]);
  });

  it('stillHeld 为真之后的下一个文件系统操作就是 link(中间没有任何 I/O)', async () => {
    const fs = makeWorld();
    const tl: string[] = [];
    fs.hook = (e) => {
      if (e.phase === 'before') tl.push(`${e.op}:${e.path}`);
    };
    const kit = await kitOf(fs);
    kit.lease.onStillHeld = () => tl.push('STILL_HELD');
    passedOf(await settled(sealRun(kit.input)));
    const i = tl.indexOf('STILL_HELD');
    expect(i).toBeGreaterThan(0);
    expect(tl[i + 1]).toBe(`link:${sealDirOf()}/pass.json`);
    // 对照:之前确有读类操作(最后一次活跃扫描),并且只有一次 link 到 pass.json
    expect(tl.slice(0, i).some((x) => x.startsWith('read:'))).toBe(true);
    expect(tl.filter((x) => x.startsWith('link:')).length).toBe(1);
  });
});

describe('sealRun:S2 在 L2 之前（PASS 临时记录落盘之后）', () => {
  /** 在「PASS 临时记录已复读」之后、S2 首次读快照时,一次性改一个活跃源。 */
  function armAtFirstS2Read(fs: DurableFs, act: () => void): () => boolean {
    let tmpReread = false;
    let fired = false;
    fs.hook = (e): void => {
      if (fired || e.phase !== 'before' || e.op !== 'open:read') return;
      if (e.path === `${sealDirOf()}/tmp-${sealIdOf(1)}`) tmpReread = true;
      else if (tmpReread && e.path.includes('/snapshot/')) {
        fired = true;
        act();
      }
    };
    return () => fired;
  }
  it('S2 首次读快照时活跃源被改 -> 失败,从未 link,没有 pass.json（L2 在 S2 之后才会发现）', async () => {
    const fs = makeWorld();
    const fired = armAtFirstS2Read(fs, () => fs.append('/w/logs/l.txt', ' clean more'));
    const { r } = await seal(fs);
    expect(fired()).toBe(true); // 注入确实触发
    expect(outcomeOf(r)).toEqual(failedWith('stale'));
    expect(fs.trace.some((t) => t.op === 'link')).toBe(false);
    expect(fs.exists(`${sealDirOf()}/pass.json`)).toBe(false);
  });
  it('对照:同一个点上的空动作通过,也确实到达该点并 link', async () => {
    const fs = makeWorld();
    const fired = armAtFirstS2Read(fs, () => undefined);
    passedOf((await seal(fs)).r);
    expect(fired()).toBe(true);
    expect(fs.trace.filter((t) => t.op === 'link').length).toBe(1);
  });
});

describe('sealRun:命中不复制、不写任何文件', () => {
  it('可写面命中:outcome hit,零写入,封存目录不存在;对照:干净时确有写入', async () => {
    const clean = makeWorld();
    passedOf((await seal(clean)).r);
    expect(clean.trace.length).toBeGreaterThan(0);

    const fs = makeWorld();
    fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    const { kit, r } = await seal(fs);
    const h = hitOf(r);
    expect(h.hits.length).toBeGreaterThan(0);
    expect([...new Set(h.hits.map((x) => x.channel_id))]).toEqual(['logs']);
    expect(Object.keys(h.hits[0] ?? {}).sort()).toEqual([
      'channel_id',
      'offset',
      'path_sha256_16',
      'rule_id',
    ]);
    expect(fs.trace).toEqual([]);
    expect(fs.names(CTRL)).toEqual([]);
    expect([kit.lease.holds, kit.lease.releases]).toEqual([1, 1]);
  });

  it('工作树(只读面)命中同样是 hit 且零写入', async () => {
    const fs = makeWorld();
    fs.append('/repo/src/x.ts', ` ${SAMPLE_A}`);
    const { r } = await seal(fs);
    expect([...new Set(hitOf(r).hits.map((x) => x.channel_id))]).toEqual(['tool_worktree']);
    expect(fs.trace).toEqual([]);
    expect(fs.names(CTRL)).toEqual([]);
  });

  it('同一 seal_id 再封存 -> seal_exists,已提交的 PASS 字节不变', async () => {
    const fs = makeWorld();
    passedOf((await seal(fs)).r);
    const pass = fs.bytes(`${sealDirOf()}/pass.json`);
    const again = await seal(fs);
    expect(outcomeOf(again.r)).toEqual(failedWith('seal_exists'));
    expect(fs.bytes(`${sealDirOf()}/pass.json`).equals(pass)).toBe(true);
    expect(fs.names(CTRL)).toEqual([`${RUN}.${sealIdOf(1)}`]);
  });
});
