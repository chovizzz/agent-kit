import { describe, expect, it } from 'vitest';
import {
  createAnswerDailyReader,
  createAnswerQuotaChargedView,
  createFileAnswerLedgerDir,
} from '../../src/budget/answer-daily.js';
import type { AnswerLedgerDir } from '../../src/budget/answer-daily.js';
import { createAnswerGate } from '../../src/budget/answer-gate.js';
import { createMemoryLedger } from '../../src/budget/ledger.js';
import type { FsPort } from '../../src/ports/fs.js';
import { ANSWER_DIR, IDENT, QUOTA } from '../helpers/answer-env.js';
import { DATA, ManualClock, lockOptsFor } from '../helpers/budget-env.js';
import { MemFs } from '../helpers/mem-fs.js';
import { recordFs } from '../helpers/real-estimate-env.js';
import { settled } from '../helpers/settled.js';

/**
 * KW5 S5.2c-1b(CONTRACT §19.24b 第 3 条):答题账本目录的严格枚举(文件实现,内存文件系统)。
 * 异常条目 / 缺目录 / 父链变化一律 fail-closed:不跳过、不当 0、不返回部分列表。全部合成值。
 */
const QB = 'b'.repeat(64);
const PARENT = `${DATA}/eval`;
const DAY = '2026-06-01';

function fsWorld(opts: { makeDir?: boolean } = {}): {
  mem: MemFs;
  clock: ManualClock;
  dirOn(fs: FsPort): AnswerLedgerDir;
} {
  const mem = new MemFs();
  mem.mkdirp(PARENT, 0o700);
  if (opts.makeDir !== false) mem.mkdirp(ANSWER_DIR, 0o700);
  const clock = new ManualClock();
  return {
    mem,
    clock,
    dirOn: (fs) =>
      createFileAnswerLedgerDir({
        fs,
        clock,
        dir: ANSWER_DIR,
        lock: lockOptsFor(clock, 700),
        checkLeaf: () => Promise.resolve(),
      }),
  };
}
/** 经文件账本真实地写一笔答题预留(产生合法的账本文件)。 */
async function reserveInto(
  w: ReturnType<typeof fsWorld>,
  dir: AnswerLedgerDir,
  quotaId: string,
  n: number,
): Promise<void> {
  const gate = createAnswerGate({
    main: createMemoryLedger(w.clock),
    answer: dir.open(quotaId),
    clock: w.clock,
    budget: {
      call_max_tokens: 1000,
      build_max_tokens: 100_000,
      daily_max_tokens: 100_000,
      max_concurrency: 8,
      timezone: 'UTC',
      unit: 'tokens',
    },
    evalMaxTokens: 50_000,
    ident: IDENT,
    timeoutMs: 120_000,
  });
  const r = await gate.reserve({
    run_id: 'run-1',
    arm: 'wiki',
    call_id: 'c1',
    attempt: 1,
    input_upper: n - 10,
    output_cap: 10,
  });
  expect(r.kind).toBe('reserved');
}

describe('枚举:正常目录', () => {
  it('列出全部账本(按字节序);快照 = 各本之和;额度视图只看自己那一本;附属名(锁 / 撕裂备份)放行', async () => {
    const w = fsWorld();
    const dir = w.dirOn(w.mem);
    expect(await dir.list()).toEqual([]);
    await reserveInto(w, dir, QB, 200);
    await reserveInto(w, dir, QUOTA, 300);
    w.mem.writeFile(`${ANSWER_DIR}/${QUOTA}.lock.tmp-p1-n0`, '{}');
    w.mem.writeFile(`${ANSWER_DIR}/${QUOTA}.jsonl.torn-20260601T080000000Z`, 'x');
    w.mem.mkdirp(`${ANSWER_DIR}/${QUOTA}.lock.reclaim`, 0o700);
    const ids = await dir.list();
    expect(ids).toEqual([QUOTA, QB].sort());
    const snap = await createAnswerDailyReader(dir).snapshot();
    expect(snap.chargedOn(DAY)).toBe(500);
    expect(snap.lastDay).toBe(DAY);
    const view = createAnswerQuotaChargedView(dir);
    expect(await view.charged(QUOTA)).toBe(300);
    expect(await view.charged(QB)).toBe(200);
    expect(await view.charged('c'.repeat(64))).toBe(0);
    // 锁文件本身(别的进程正持锁时目录里就有它)也是合法附属名;只列目录,不去取这把锁
    w.mem.writeFile(`${ANSWER_DIR}/${QUOTA}.lock`, '{}');
    expect(await dir.list()).toEqual([QUOTA, QB].sort());
  });

  it('只读:枚举 / 快照 / 视图不追加任何行(账本字节不变)', async () => {
    const w = fsWorld();
    const dir = w.dirOn(w.mem);
    await reserveInto(w, dir, QUOTA, 300);
    const file = `${ANSWER_DIR}/${QUOTA}.jsonl`;
    const before = w.mem.readText(file);
    await createAnswerDailyReader(dir).snapshot();
    await createAnswerQuotaChargedView(dir).charged(QUOTA);
    expect(w.mem.readText(file)).toBe(before);
  });
});

describe('枚举:异常条目一律拒(不跳过、不当 0、不返回部分列表)', () => {
  const STRAY = [
    'notes.txt',
    `${'a'.repeat(63)}.jsonl`,
    `${'A'.repeat(64)}.jsonl`,
    `${QUOTA}.json`,
    `${QUOTA}.jsonl.bak`,
    `${QUOTA}.lockx`,
  ];
  it.each(STRAY)(
    '陌生名字 %s -> E_LEDGER_CORRUPT{answer_dir_entry};即使旁边有合法账本',
    async (name) => {
      const w = fsWorld();
      const dir = w.dirOn(w.mem);
      await reserveInto(w, dir, QUOTA, 300);
      w.mem.writeFile(`${ANSWER_DIR}/${name}`, 'x');
      const got = await settled(dir.list());
      expect(got.ok).toBe(false);
      if (!got.ok) {
        expect(got.code).toBe('E_LEDGER_CORRUPT');
        expect(got.detail).toMatchObject({ reason: 'answer_dir_entry' });
      }
      // 快照与额度视图同样失败,而不是少算
      expect((await settled(createAnswerDailyReader(dir).snapshot())).ok).toBe(false);
      expect((await settled(createAnswerQuotaChargedView(dir).charged(QUOTA))).ok).toBe(false);
    },
  );

  it('账本名是符号链接 / 目录 / FIFO -> answer_dir_entry;附属名是符号链接同样拒', async () => {
    for (const make of [
      (w: ReturnType<typeof fsWorld>) =>
        w.mem.symlink('/elsewhere', `${ANSWER_DIR}/${QUOTA}.jsonl`),
      (w: ReturnType<typeof fsWorld>) => w.mem.mkdirp(`${ANSWER_DIR}/${QUOTA}.jsonl`, 0o700),
      (w: ReturnType<typeof fsWorld>) => w.mem.mkfifo(`${ANSWER_DIR}/${QUOTA}.jsonl`),
      (w: ReturnType<typeof fsWorld>) => w.mem.symlink('/elsewhere', `${ANSWER_DIR}/${QUOTA}.lock`),
    ]) {
      const w = fsWorld();
      make(w);
      const got = await settled(w.dirOn(w.mem).list());
      expect(got.ok).toBe(false);
      if (!got.ok) expect(got.detail).toMatchObject({ reason: 'answer_dir_entry' });
    }
  });
});

describe('枚举:缺目录 / 目录自身异常 / 父链变化', () => {
  it('父目录存在、答题目录不存在 -> 空(账本尚不存在);快照零、视图零', async () => {
    const w = fsWorld({ makeDir: false });
    const dir = w.dirOn(w.mem);
    expect(await dir.list()).toEqual([]);
    const snap = await createAnswerDailyReader(dir).snapshot();
    expect(snap.chargedOn(DAY)).toBe(0);
    expect(snap.lastDay).toBeNull();
    expect(await createAnswerQuotaChargedView(dir).charged(QUOTA)).toBe(0);
  });

  it('父目录不存在 / 答题目录是符号链接或常规文件 -> 拒(不当 0)', async () => {
    const noParent = new MemFs();
    const clock = new ManualClock();
    const d0 = createFileAnswerLedgerDir({
      fs: noParent,
      clock,
      dir: ANSWER_DIR,
      lock: lockOptsFor(clock, 1),
      checkLeaf: () => Promise.resolve(),
    });
    const a = await settled(d0.list());
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.detail).toMatchObject({ reason: 'answer_dir_unreadable' });

    const link = fsWorld({ makeDir: false });
    link.mem.mkdirp(`${PARENT}/real`, 0o700);
    link.mem.symlink(`${PARENT}/real`, ANSWER_DIR);
    const b = await settled(link.dirOn(link.mem).list());
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.detail).toMatchObject({ reason: 'answer_dir_unreadable' });

    const file = fsWorld({ makeDir: false });
    file.mem.writeFile(ANSWER_DIR, 'x');
    const c = await settled(file.dirOn(file.mem).list());
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.detail).toMatchObject({ reason: 'answer_dir_unreadable' });
  });

  it('缺目录时读取期间父链被换走 -> answer_dir_changed(不当 0)', async () => {
    const w = fsWorld({ makeDir: false });
    // 把父目录做成符号链接,读取期间(查答题目录时)改指别处
    w.mem.removeTree(PARENT);
    w.mem.mkdirp(`${DATA}/evalA`, 0o700);
    w.mem.mkdirp(`${DATA}/evalB`, 0o700);
    w.mem.symlink(`${DATA}/evalA`, PARENT);
    let swapped = false;
    const fs = recordFs(w.mem, [], (op, path) => {
      if (op === 'lstat' && path === ANSWER_DIR && !swapped) {
        swapped = true;
        w.mem.removeTree(PARENT);
        w.mem.symlink(`${DATA}/evalB`, PARENT);
      }
    });
    const got = await settled(w.dirOn(fs).list());
    expect(swapped).toBe(true);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.detail).toMatchObject({ reason: 'answer_dir_changed' });
  });

  it('存在的目录枚举后父链被换走 -> answer_dir_changed(列表作废)', async () => {
    const w = fsWorld({ makeDir: false });
    w.mem.removeTree(PARENT);
    w.mem.mkdirp(`${DATA}/evalA/answer-ledger`, 0o700);
    w.mem.mkdirp(`${DATA}/evalB/answer-ledger`, 0o700);
    w.mem.symlink(`${DATA}/evalA`, PARENT);
    let swapped = false;
    let parentLookups = 0;
    const fs = recordFs(w.mem, [], (op, path) => {
      // 第二次解析父目录发生在枚举完成之后:在它之前换走父链
      if (op === 'realpath' && path === PARENT && ++parentLookups === 2) {
        swapped = true;
        w.mem.removeTree(PARENT);
        w.mem.symlink(`${DATA}/evalB`, PARENT);
      }
    });
    const got = await settled(w.dirOn(fs).list());
    expect(swapped).toBe(true);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.detail).toMatchObject({ reason: 'answer_dir_changed' });
  });
});
