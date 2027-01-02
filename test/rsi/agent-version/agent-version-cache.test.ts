/**
 * W0-53 第 2 条(W10b M1)形态 B:worker 采样并写 `.state/rsi/agent-versions.json`,hint 只读核对、不起进程。
 * 选择常量在本文件里恒为 `cache`(模块替身),不随生产缺省跳过。子进程一律是计数假件;二进制是 KIT_TMP 里的普通文件,从不执行。
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { lstat, readText, realpath, stat } from '../../../src/io/read-fs.js';
import { chmod, mkdirp, remove, symlink, writeFile } from '../../../src/io/safe-fs.js';
import {
  makeAgentVersionSource,
  type AgentVersionRunner,
} from '../../../src/rsi/agent-version-source.js';
import { sampleAgentVersion } from '../../../src/rsi/agent-version-cache.js';
import { makeCanaryWorld, type CanaryWorld } from '../canary/w5-fixture.js';
import { treeOf } from '../rsi-fixture.js';
import { wideCtx } from '../../helpers/tmp.js';

vi.mock('../../../src/contracts/rsi-agent-version.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  RSI_AGENT_VERSION_MODE: 'cache',
}));

const T = Date.parse('2026-11-10T12:00:00.000Z');
const HOUR = 3_600_000;
const FILE = 'agent-versions.json';
const iso = (ms: number): string => new Date(ms).toISOString();
type Entry = Record<string, unknown>;
type Lock = { assertHeld(): Promise<void> };
const held: Lock = { assertHeld: async () => undefined };
const lost: Lock = {
  assertHeld: async () => {
    throw new Error('lock_lost');
  },
};

interface W extends CanaryWorld {
  bin: string;
  file: string;
  calls: { timeoutMs: number; pathEnv: string }[];
  stdout: string;
  run: AgentVersionRunner;
}
async function world(prefix: string): Promise<W> {
  const c = await makeCanaryWorld(prefix);
  const bin = path.join(c.dir, 'bin');
  await mkdirp(wideCtx(c.dir), bin, 0o755);
  const w: W = {
    ...c,
    bin,
    file: path.join(c.rsi, FILE),
    calls: [],
    stdout: '1.5.0\n',
    run: (_a, o) => {
      w.calls.push({ timeoutMs: o.timeoutMs, pathEnv: o.pathEnv });
      return { status: 0, signal: null, stdout: w.stdout, stderr: '', timedOut: false };
    },
  };
  await exe(w, path.join(bin, 'pi'));
  return w;
}
async function exe(w: W, file: string, text = '#!/bin/sh\nexit 9\n', mode = 0o755): Promise<void> {
  const ctx = wideCtx(w.dir);
  await mkdirp(ctx, path.dirname(file), 0o755);
  await writeFile(ctx, file, text, { mode });
  await chmod(ctx, file, mode);
}
const hint = (w: W, now = T, pathEnv = w.bin): Promise<string | null> =>
  makeAgentVersionSource({
    pathEnv,
    run: w.run,
    cache: { role: 'hint', rsiDir: w.rsi, now: () => new Date(now) },
  }).current('pi');
const worker = (
  w: W,
  o: { now?: number; locks?: { rsi: Lock; personal: Lock }; pathEnv?: string } = {},
): Promise<string | null> =>
  makeAgentVersionSource({
    pathEnv: o.pathEnv ?? w.bin,
    run: w.run,
    cache: {
      role: 'worker',
      io: w.io,
      rsiDir: w.rsi,
      locks: o.locks ?? { rsi: held, personal: held },
      now: () => new Date(o.now ?? T),
    },
  }).current('pi');
/** 手写一份与当前二进制一致的缓存条目(不经被测的写入方) */
async function entryOf(file: string, over: Entry = {}): Promise<Entry> {
  const real = await realpath(file);
  const st = await stat(real);
  return {
    version: '1.5.0',
    bin_sha256: createHash('sha256').update(real, 'utf8').digest('hex'),
    size: st.size,
    mtime_ms: st.mtimeMs,
    ctime_ms: st.ctimeMs,
    ino: st.ino,
    sampled_at: new Date(T).toISOString(),
    ...over,
  };
}
const putDoc = (w: W, doc: unknown, mode = 0o600): Promise<void> =>
  writeFile(w.io, w.file, typeof doc === 'string' ? doc : JSON.stringify(doc), { mode });
const putEntry = (w: W, e: Entry): Promise<void> =>
  putDoc(w, { schema_version: 1, agents: { pi: e } });

describe('worker 采样', () => {
  it('起一次进程(3 秒),写下条目:0600、字段齐全、不含二进制路径原文;返回同一个版本', async () => {
    const w = await world('av-b-write-');
    expect(await worker(w)).toBe('1.5.0');
    expect(w.calls).toEqual([{ timeoutMs: 3000, pathEnv: w.bin }]);
    expect((await lstat(w.file)).mode & 0o777).toBe(0o600);
    const text = await readText(w.file);
    expect(JSON.parse(text)).toEqual({
      schema_version: 1,
      agents: { pi: await entryOf(path.join(w.bin, 'pi')) },
    });
    expect(text).not.toContain(w.dir);
  });

  it('取不到版本 → null,不写、不改已有缓存', async () => {
    const w = await world('av-b-fail-');
    w.stdout = 'garbage\n';
    const empty = await treeOf(w.rsi);
    expect(await worker(w)).toBeNull();
    expect(await treeOf(w.rsi)).toEqual(empty);
    await putEntry(w, await entryOf(path.join(w.bin, 'pi')));
    const before = await treeOf(w.rsi);
    expect(await worker(w)).toBeNull();
    expect(await treeOf(w.rsi)).toEqual(before);
  });

  it('PATH 上没有二进制 → null,零子进程、零写入', async () => {
    const w = await world('av-b-nobin-');
    const before = await treeOf(w.rsi);
    expect(await worker(w, { pathEnv: path.join(w.dir, 'nowhere') })).toBeNull();
    expect(w.calls).toEqual([]);
    expect(await treeOf(w.rsi)).toEqual(before);
  });

  it('rsi 锁或 personal 锁任一丢失 → null(不抛),没有缓存文件', async () => {
    for (const locks of [
      { rsi: lost, personal: held },
      { rsi: held, personal: lost },
    ]) {
      const w = await world('av-b-lock-');
      // 结局先取成值再断言:拒绝时红在 AssertionError 上,而不是 `.resolves` 的运行故障
      const got = await worker(w, { locks }).then(
        (value) => ({ value }),
        (error: unknown) => ({ error: String(error) }),
      );
      expect(got).toEqual({ value: null });
      expect((await treeOf(w.rsi)).filter((l) => l.startsWith(FILE))).toEqual([]);
    }
  });

  it('已有缓存不合规 → 按没有缓存重写;别的 agent 的合规条目保留', async () => {
    const w = await world('av-b-merge-');
    await putDoc(w, '{bad');
    expect(await worker(w)).toBe('1.5.0');
    expect(await hint(w)).toBe('1.5.0');
    const other = await entryOf(path.join(w.bin, 'pi'), { version: '3.0.0' });
    await putDoc(w, { schema_version: 1, agents: { claude: other } });
    expect(await worker(w)).toBe('1.5.0');
    expect(Object.keys((JSON.parse(await readText(w.file)) as { agents: object }).agents)).toEqual([
      'claude',
      'pi',
    ]);
  });

  it('采样期间二进制被换掉 → null、不写(版本与身份对不上);对照:没换 → 写入', async () => {
    const w = await world('av-b-race-');
    const ctx = wideCtx(w.dir);
    const link = path.join(w.bin, 'pi');
    const first = path.join(w.dir, 'first', 'pi');
    const other = path.join(w.dir, 'other', 'pi');
    await exe(w, first);
    await exe(w, other);
    await remove(ctx, link);
    await symlink(ctx, first, link);
    const sample = (probe: () => Promise<string>): Promise<string | null> =>
      sampleAgentVersion({
        io: w.io,
        rsiDir: w.rsi,
        locks: { rsi: held, personal: held },
        agent: 'pi',
        binary: 'pi',
        pathEnv: w.bin,
        now: () => new Date(T),
        probe,
      });
    const swapped = await sample(async () => {
      await remove(ctx, link);
      await symlink(ctx, other, link);
      return '1.5.0';
    });
    expect(swapped).toBeNull();
    expect((await treeOf(w.rsi)).filter((l) => l.startsWith(FILE))).toEqual([]);
    expect(await sample(async () => '1.5.0')).toBe('1.5.0');
    expect(await hint(w)).toBe('1.5.0');
  });
});

describe('hint 只读核对', () => {
  it('条目与当前二进制逐项相等且新鲜 → 该版本;零子进程、零写入', async () => {
    const w = await world('av-b-hit-');
    await putEntry(w, await entryOf(path.join(w.bin, 'pi')));
    const before = await treeOf(w.rsi);
    expect(await hint(w)).toBe('1.5.0');
    expect(w.calls).toEqual([]);
    expect(await treeOf(w.rsi)).toEqual(before);
  });

  const fields: [string, (e: Entry) => Entry][] = [
    ['version(不是规范的 X.Y.Z)', (e) => ({ ...e, version: '1.5.0-rc.1' })],
    ['version(空串)', (e) => ({ ...e, version: '' })],
    ['bin_sha256', (e) => ({ ...e, bin_sha256: 'f'.repeat(64) })],
    ['size', (e) => ({ ...e, size: (e['size'] as number) + 1 })],
    ['mtime_ms', (e) => ({ ...e, mtime_ms: (e['mtime_ms'] as number) + 1 })],
    ['ctime_ms', (e) => ({ ...e, ctime_ms: (e['ctime_ms'] as number) + 1 })],
    ['ino', (e) => ({ ...e, ino: (e['ino'] as number) + 1 })],
    ['sampled_at 过期(48 小时又 1 毫秒)', (e) => ({ ...e, sampled_at: iso(T - 48 * HOUR - 1) })],
    ['sampled_at 在未来(1 毫秒)', (e) => ({ ...e, sampled_at: iso(T + 1) })],
    ['sampled_at 不是时间', (e) => ({ ...e, sampled_at: 'yesterday' })],
    ['多一个键', (e) => ({ ...e, path: 'x' })],
  ];
  it.each(fields)('只改一处:%s → null,零子进程、零写入', async (_n, edit) => {
    const w = await world('av-b-field-');
    await putEntry(w, edit(await entryOf(path.join(w.bin, 'pi'))));
    const before = await treeOf(w.rsi);
    expect(await hint(w)).toBeNull();
    expect(w.calls).toEqual([]);
    expect(await treeOf(w.rsi)).toEqual(before);
  });

  it('缺任一字段 → null;恰 48 小时与恰现在仍有效(边界对照)', async () => {
    const w = await world('av-b-edge-');
    const good = await entryOf(path.join(w.bin, 'pi'));
    for (const k of Object.keys(good)) {
      const e = { ...good };
      delete e[k];
      await putEntry(w, e);
      expect(await hint(w), k).toBeNull();
    }
    await putEntry(w, good);
    expect(await hint(w, T)).toBe('1.5.0');
    expect(await hint(w, T + 48 * HOUR)).toBe('1.5.0');
    expect(await hint(w, T + 48 * HOUR + 1)).toBeNull();
  });

  it('文件不存在 / 坏 JSON / 版本号不对 / 多余键 / 没有该 agent / 权限过宽 / 是链接 / 超过 64 KiB → null', async () => {
    const w = await world('av-b-file-');
    const e = await entryOf(path.join(w.bin, 'pi'));
    const good = { schema_version: 1, agents: { pi: e } };
    expect(await hint(w)).toBeNull();
    for (const doc of [
      '{bad',
      '[]',
      { ...good, schema_version: 2 },
      { ...good, extra: 1 },
      { schema_version: 1, agents: { claude: e } },
      { schema_version: 1, agents: { pi: e, kimi: e } },
      `${JSON.stringify(good)}${' '.repeat(64 * 1024)}`,
    ]) {
      await putDoc(w, doc);
      expect(await hint(w), JSON.stringify(doc).slice(0, 60)).toBeNull();
    }
    await putDoc(w, good);
    expect(await hint(w)).toBe('1.5.0'); // 对照
    await chmod(w.io, w.file, 0o644);
    expect(await hint(w)).toBeNull();
    await remove(w.io, w.file);
    const real = path.join(w.rsi, 'elsewhere.json');
    await writeFile(w.io, real, JSON.stringify(good), { mode: 0o600 });
    await symlink(w.io, real, w.file);
    expect(await hint(w)).toBeNull();
    expect(w.calls).toEqual([]);
  });

  it('二进制升级(内容变了)/ 链接改指 / PATH 前面多出一个 / 删除 → null,直到 worker 重新采样', async () => {
    const w = await world('av-b-upgrade-');
    const ctx = wideCtx(w.dir);
    const pi = path.join(w.bin, 'pi');
    expect(await worker(w)).toBe('1.5.0');
    expect(await hint(w)).toBe('1.5.0');
    await writeFile(ctx, pi, '#!/bin/sh\nexit 8 # v2\n', { mode: 0o755 });
    expect(await hint(w)).toBeNull();
    w.stdout = '1.6.0\n';
    expect(await worker(w)).toBe('1.6.0');
    expect(await hint(w)).toBe('1.6.0');
    const shadow = path.join(w.dir, 'shadow');
    await exe(w, path.join(shadow, 'pi'));
    expect(await hint(w, T, `${shadow}:${w.bin}`)).toBeNull();
    await remove(ctx, pi);
    await symlink(ctx, path.join(shadow, 'pi'), pi);
    expect(await hint(w)).toBeNull();
    await remove(ctx, pi);
    expect(await hint(w)).toBeNull();
  });

  it('PATH 查找与执行口径一致:跳过不存在的目录、同名目录、不可执行的文件', async () => {
    const w = await world('av-b-path-');
    await putEntry(w, await entryOf(path.join(w.bin, 'pi')));
    const asDir = path.join(w.dir, 'as-dir');
    await mkdirp(wideCtx(w.dir), path.join(asDir, 'pi'), 0o755);
    const noExec = path.join(w.dir, 'no-exec');
    await exe(w, path.join(noExec, 'pi'), 'x', 0o644);
    const notDir = path.join(noExec, 'pi');
    const p = [path.join(w.dir, 'missing'), asDir, noExec, notDir, w.bin].join(':');
    expect(await hint(w, T, p)).toBe('1.5.0');
  });

  it('没有给缓存入口(组装漏传)/ 表外 agent → null,不退回子进程', async () => {
    const w = await world('av-b-nocache-');
    expect(await makeAgentVersionSource({ pathEnv: w.bin, run: w.run }).current('pi')).toBeNull();
    await putEntry(w, await entryOf(path.join(w.bin, 'pi')));
    const s = makeAgentVersionSource({
      pathEnv: w.bin,
      run: w.run,
      cache: { role: 'hint', rsiDir: w.rsi, now: () => new Date(T) },
    });
    expect(await s.current('claude')).toBeNull();
    expect(await s.current('pi')).toBe('1.5.0');
    expect(w.calls).toEqual([]);
  });
});

describe('属性:缓存只在全部字段相等且新鲜时给出版本', () => {
  it('任意字段子集被改、任意采样时间:非 null ⇔ 一处未改且 0 ≤ 年龄 ≤ 48 小时', async () => {
    const w = await world('av-b-prop-');
    const good = await entryOf(path.join(w.bin, 'pi'));
    const keys = ['bin_sha256', 'size', 'mtime_ms', 'ctime_ms', 'ino'] as const;
    await fc.assert(
      fc.asyncProperty(
        fc.subarray([...keys]),
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.oneof(
          fc.constantFrom(-1, 0, 48 * HOUR, 48 * HOUR + 1),
          fc.integer({ min: -72 * HOUR, max: 96 * HOUR }),
        ),
        async (changed, delta, age) => {
          const e: Entry = { ...good, sampled_at: iso(T - age) };
          for (const k of changed) {
            e[k] =
              k === 'bin_sha256'
                ? createHash('sha256').update(String(delta)).digest('hex')
                : (good[k] as number) + delta;
          }
          await putEntry(w, e);
          const want = changed.length === 0 && age >= 0 && age <= 48 * HOUR ? '1.5.0' : null;
          const got = await hint(w);
          if (got !== want) {
            throw new Error(`${String(got)} ≠ ${String(want)}:${JSON.stringify({ changed, age })}`);
          }
        },
      ),
      { numRuns: 200 },
    );
    expect(w.calls).toEqual([]);
  });
});
