import { describe, expect, it } from 'vitest';
import { createFileLedger, createMemoryLedger } from '../../src/budget/ledger.js';
import { hashOfLine, replayText, ZERO_HASH, verifyLink } from '../../src/budget/ledger-core.js';
import type { LedgerEntry, LedgerPort } from '../../src/budget/types.js';
import { KwError } from '../../src/ports/errors.js';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { codeOf } from '../helpers/pipe.js';
import { DATA, ManualClock, lockOptsFor } from '../helpers/budget-env.js';
import { MemFs } from '../helpers/mem-fs.js';

const reserveEntry = (call: string): LedgerEntry => ({
  t: 'reserve',
  build_id: 'b-1',
  call_id: call,
  attempt: 1,
  purpose: 'extract',
  tokens: 100,
  input_upper: 90,
  output_cap: 10,
  day: '2026-06-01',
  deadline: '2026-06-01T08:02:00.000Z',
});

type Harness = { name: string; port: LedgerPort; text: () => string; setText: (t: string) => void };

function fileHarness(): Harness {
  const mem = new MemFs();
  mem.mkdirp(`${DATA}/ledger`, 0o700);
  const clock = new ManualClock();
  const port = createFileLedger({
    fs: mem,
    clock,
    dir: `${DATA}/ledger`,
    lock: lockOptsFor(clock, 1),
  });
  const f = `${DATA}/ledger/usage.jsonl`;
  return {
    name: 'FileLedger',
    port,
    text: () => (mem.exists(f) ? mem.readText(f) : ''),
    setText: (t) => {
      if (mem.exists(f)) mem.removeTree(f);
      mem.writeFile(f, t, 0o600);
    },
  };
}
function memHarness(): Harness {
  const m = createMemoryLedger(new ManualClock());
  return { name: 'MemoryLedger', port: m, text: () => m.text(), setText: (t) => m.setText(t) };
}

/** FileLedger 与 MemoryLedger 同一份契约(LSP,§14.1):哈希链、损坏拒绝、撕裂修复、互斥语义一致。 */
for (const [name, mk] of [
  ['FileLedger', fileHarness],
  ['MemoryLedger', memHarness],
] as const) {
  describe(`LedgerPort 契约套件:${name}`, () => {
    it('追加后首行 prev 为 64 个 0,seq 连续,下一行 prev = 上一行原始字节的 sha256', async () => {
      const h = mk();
      await h.port.withLock(async (tx) => {
        await tx.append(reserveEntry('c1'));
        await tx.append(reserveEntry('c2'));
      });
      const lines = h
        .text()
        .split('\n')
        .filter((l) => l !== '');
      const [a, b] = lines.map((l) => JSON.parse(l) as { seq: number; prev: string });
      expect(a).toMatchObject({ seq: 1, prev: ZERO_HASH });
      expect(b).toMatchObject({ seq: 2, prev: hashOfLine(lines[0] as string) });
      expect(h.text().endsWith('\n')).toBe(true);
    });

    it('重放得到相同状态;非规范 JSON / 改动一行 / 链断裂 -> E_LEDGER_CORRUPT', async () => {
      const h = mk();
      await h.port.withLock(async (tx) => {
        await tx.append(reserveEntry('c1'));
        await tx.append(reserveEntry('c2'));
        await tx.append(reserveEntry('c3'));
      });
      const orig = h.text();
      const lines = orig.split('\n');
      // 改中间行的内容(重新规范化后链断裂)
      const row = JSON.parse(lines[1] as string) as Record<string, unknown>;
      row['tokens'] = 1;
      const tampered = [
        lines[0],
        JSON.stringify(Object.fromEntries(Object.entries(row).sort())),
        lines[2],
        '',
      ].join('\n');
      h.setText(tampered);
      expect(await codeOf(h.port.withLock(async () => 0))).toBe('E_LEDGER_CORRUPT');
      // 删掉中间一行(seq 缺口)
      h.setText([lines[0], lines[2], ''].join('\n'));
      expect(await codeOf(h.port.withLock(async () => 0))).toBe('E_LEDGER_CORRUPT');
      // 非规范(键序被改)
      h.setText([lines[0], (lines[1] as string).replace('{', '{ '), lines[2], ''].join('\n'));
      expect(await codeOf(h.port.withLock(async () => 0))).toBe('E_LEDGER_CORRUPT');
      // 还原即恢复
      h.setText(orig);
      expect(await codeOf(h.port.withLock(async () => 0))).toBe('NO_ERROR');
    });

    it('撕裂末行:截去尾部、已确认行不丢、之后可继续追加并通过重放', async () => {
      const h = mk();
      await h.port.withLock(async (tx) => {
        await tx.append(reserveEntry('c1'));
        await tx.append(reserveEntry('c2'));
      });
      const good = h.text();
      h.setText(good + '{"seq":3,"prev":"abc","t":"res'); // 撕裂的第三行
      const seen = await h.port.withLock(async (tx) => tx.replay().rows.length);
      expect(seen).toBe(2);
      expect(h.text()).toBe(good);
      await h.port.withLock(async (tx) => {
        await tx.append(reserveEntry('c3'));
      });
      expect(replayText(h.text()).state.rows.map((r) => r.seq)).toEqual([1, 2, 3]);
    });

    it('幂等:重放不改变文件;只读事务不追加', async () => {
      const h = mk();
      await h.port.withLock(async (tx) => {
        await tx.append(reserveEntry('c1'));
      });
      const before = h.text();
      await h.port.withLock(async (tx) => tx.replay());
      expect(h.text()).toBe(before);
    });
  });
}

describe('FileLedger 围栏(M-LEDGER-LOCK):追加前锁已被别人换走 -> E_LOCK_LOST,账本文件字节不变', () => {
  it('持锁期间锁文件换主后再 append 被拒', async () => {
    const mem = new MemFs();
    mem.mkdirp(`${DATA}/ledger`, 0o700);
    const clock = new ManualClock();
    const port = createFileLedger({
      fs: mem,
      clock,
      dir: `${DATA}/ledger`,
      lock: lockOptsFor(clock, 1),
    });
    const f = `${DATA}/ledger/usage.jsonl`;
    await port.withLock(async (tx) => {
      await tx.append(reserveEntry('c1'));
    });
    const before = mem.readText(f);
    expect(
      await codeOf(
        port.withLock(async (tx) => {
          const lock = `${DATA}/ledger/ledger.lock`;
          mem.removeTree(lock);
          mem.writeFile(
            lock,
            JSON.stringify({ pid: 99, host: 'h', nonce: 'thief', ts: 'x' }),
            0o600,
          );
          await tx.append(reserveEntry('c2'));
        }),
      ),
    ).toBe('E_LOCK_LOST');
    expect(mem.readText(f)).toBe(before);
  });
});

describe('verifyLink(M-LEDGER-CHAIN 的函数级见证)', () => {
  it('seq 不连续 / prev 不符 -> E_LEDGER_CORRUPT;正确则通过', () => {
    expect(() => verifyLink({ seq: 1, prev: ZERO_HASH }, 1, ZERO_HASH)).not.toThrow();
    expect(() => verifyLink({ seq: 3, prev: ZERO_HASH }, 2, ZERO_HASH)).toThrow(KwError);
    expect(() => verifyLink({ seq: 2, prev: 'x' }, 2, ZERO_HASH)).toThrow(KwError);
  });
});

describe('FileLedger 撕裂修复协议的崩溃重入(§7.4)', () => {
  async function setup() {
    const mem = new MemFs();
    mem.mkdirp(`${DATA}/ledger`, 0o700);
    const clock = new ManualClock();
    const rec = new RecordingFs(mem);
    const port = createFileLedger({
      fs: rec,
      clock,
      dir: `${DATA}/ledger`,
      lock: lockOptsFor(clock, 1),
    });
    await port.withLock(async (tx) => {
      await tx.append(reserveEntry('c1'));
      await tx.append(reserveEntry('c2'));
    });
    const f = `${DATA}/ledger/usage.jsonl`;
    const good = mem.readText(f);
    mem.overwrite(f, good + '{"seq":3,"torn');
    return { mem, rec, port, f, good, clock };
  }
  it('① 与 ② 之间崩溃:重入后已确认行不丢,torn 文件复用,最终可重放', async () => {
    const { mem, rec, port, f, good, clock } = await setup();
    // 真崩溃:注入点之后该「进程」的一切文件系统调用都失败(finally 里的锁释放也不会发生)
    let dead = false;
    rec.setHook(async (ev) => {
      if (dead) throw new Error('crash (dead)');
      if (ev.phase === 'before' && ev.op === 'ftruncate') {
        dead = true;
        throw new Error('crash between 1 and 2');
      }
    });
    await expect(port.withLock(async () => 0)).rejects.toThrow(); // 崩溃后 finally 里的锁释放也失败(真崩溃现场)
    rec.setHook(undefined);
    // 崩溃现场:torn 副本已落盘,文件仍带撕裂尾部
    const torn = mem.list(`${DATA}/ledger`).filter((n) => n.startsWith('usage.jsonl.torn-'));
    expect(torn).toHaveLength(1);
    expect(mem.readText(f)).toBe(good + '{"seq":3,"torn');
    // 崩溃留下的锁:同 pid 活着不回收;换一个「已死」的持有者视角(isPidAlive=false)恢复
    const port2 = createFileLedger({
      fs: rec,
      clock,
      dir: `${DATA}/ledger`,
      lock: { ...lockOptsFor(clock, 2), isPidAlive: () => false },
    });
    const n = await port2.withLock(async (tx) => tx.replay().rows.length);
    expect(n).toBe(2);
    expect(mem.readText(f)).toBe(good);
    expect(
      mem.list(`${DATA}/ledger`).filter((x) => x.startsWith('usage.jsonl.torn-')),
    ).toHaveLength(1);
  });
  it('崩溃重入复用 torn 备份:先 fsync 备份文件、再 fsyncDir,之后才截断 usage.jsonl(G-LEDGER-TORN-REUSE-FSYNC)', async () => {
    const { mem, rec, port, clock } = await setup();
    let dead = false;
    rec.setHook(async (ev) => {
      if (dead) throw new Error('crash (dead)');
      if (ev.phase === 'before' && ev.op === 'ftruncate') {
        dead = true;
        throw new Error('crash between 1 and 2');
      }
    });
    await expect(port.withLock(async () => 0)).rejects.toThrow();
    rec.setHook(undefined);
    expect(
      mem.list(`${DATA}/ledger`).filter((n) => n.startsWith('usage.jsonl.torn-')),
    ).toHaveLength(1);
    const port2 = createFileLedger({
      fs: rec,
      clock,
      dir: `${DATA}/ledger`,
      lock: { ...lockOptsFor(clock, 2), isPidAlive: () => false },
    });
    rec.clear();
    await port2.withLock(async () => 0);
    const ev = rec.events;
    const iTrunc = ev.findIndex((x) => x.op === 'ftruncate');
    expect(iTrunc).toBeGreaterThan(0);
    const iSync = ev.findIndex((x) => x.op === 'fsync' && /usage\.jsonl\.torn-/.test(x.path));
    const iDir = ev.findIndex(
      (x, i) => i > iSync && x.op === 'fsyncDir' && x.path === `${DATA}/ledger`,
    );
    expect(iSync).toBeGreaterThanOrEqual(0);
    expect(iSync).toBeLessThan(iDir);
    expect(iDir).toBeLessThan(iTrunc);
  });
  it('② 之后崩溃:尾部已不在,重入无事', async () => {
    const { mem, rec, port, f, good, clock } = await setup();
    let dead = false;
    rec.setHook(async (ev) => {
      if (dead) throw new Error('crash (dead)');
      if (ev.phase === 'after' && ev.op === 'ftruncate') {
        dead = true;
        throw new Error('crash after 2');
      }
    });
    await expect(port.withLock(async () => 0)).rejects.toThrow(); // 崩溃后 finally 里的锁释放也失败(真崩溃现场)
    rec.setHook(undefined);
    expect(mem.readText(f)).toBe(good);
    const port2 = createFileLedger({
      fs: rec,
      clock,
      dir: `${DATA}/ledger`,
      lock: { ...lockOptsFor(clock, 2), isPidAlive: () => false },
    });
    expect(await port2.withLock(async (tx) => tx.replay().rows.length)).toBe(2);
  });
});
