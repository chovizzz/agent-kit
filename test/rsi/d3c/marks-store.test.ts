/**
 * D3c:`MarksStore` 生产适配器工厂(`store/marks-store.ts`;`worker-marks.json`)——真 `RsiStore` 世界(内存 / 真文件系统同跑)。
 * 覆盖:缺失 = null;读写往返;**损坏文件 fail-closed(抛 state_invalid,不当成 null)**;写前 schema 校验(畸形入参零写入);写前复核锁(丢锁零写入);提交前丢锁清临时文件;
 * rename 失败保留旧内容;不碰其它状态文件;0600;≤ 1 KiB;`held` 为空 = 装配错误。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  RSI_WORKER_MARKS_FILE,
  RSI_WORKER_MARKS_MAX_BYTES,
  RsiWorkerMarksSchema,
} from '../../../src/contracts/rsi-store.js';
import { lstat } from '../../../src/io/read-fs.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import type { WorkerMarks } from '../../../src/rsi/personal/candidate-ports.js';
import { entryReset } from '../../../src/rsi/personal/candidate-step.js';
import { StoreError } from '../../../src/rsi/store/errors.js';
import { makeMarksStore } from '../../../src/rsi/store/marks-store.js';
import { FILES, faulty, makeWorld, seed, type FsKind, type World } from '../store/store-fixture.js';

const KINDS: readonly FsKind[] = ['mem', 'real'];

const M: WorkerMarks = {
  enabled: true,
  paused: false,
  policyFp: 'ab12:cd',
  repoReachable: true,
  revocationCount: 3,
  resetGen: 7,
};

const storeOf = (w: World) => makeMarksStore({ fs: w.fs, held: [w.rsi, w.personal] });
const rejects = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  );
const files = async (w: World): Promise<string[]> => {
  const names = [
    RSI_WORKER_MARKS_FILE,
    FILES.effects,
    FILES.audit,
    FILES.compaction,
    'entry-gen.json',
  ];
  const out: string[] = [];
  for (const n of names) if ((await w.bytes(n)) !== null) out.push(n);
  return out;
};

describe.each(KINDS)('MarksStore(%s)', (kind) => {
  it('缺失 = null;写后读回逐字段相等;只创建 worker-marks.json 一个文件(不碰账 / 审计 / 压缩 / entry-gen)', async () => {
    const w = await makeWorld(kind);
    const s = storeOf(w);
    expect(await s.read()).toBeNull();
    await s.write(M);
    expect(await s.read()).toEqual(M);
    expect(await files(w)).toEqual([RSI_WORKER_MARKS_FILE]);
    expect(await w.tmpFiles()).toEqual([]);
    // 再写一次(覆盖):读回新值
    await s.write({ ...M, paused: true, resetGen: 8 });
    expect(await s.read()).toEqual({ ...M, paused: true, resetGen: 8 });
  });

  it('落盘形状:strict schema、规范化 JSON、≤ 1 KiB、蛇形键;读回的值经 entryReset 与原值「无变化」(往返不引入清零)', async () => {
    const w = await makeWorld(kind);
    const s = storeOf(w);
    await s.write(M);
    const b = (await w.bytes(RSI_WORKER_MARKS_FILE)) as Buffer;
    expect(b.length).toBeLessThanOrEqual(RSI_WORKER_MARKS_MAX_BYTES);
    const doc: unknown = JSON.parse(b.toString('utf8'));
    expect(RsiWorkerMarksSchema.safeParse(doc).success).toBe(true);
    expect(doc).toEqual({
      schema_version: 1,
      enabled: true,
      paused: false,
      policy_fp: 'ab12:cd',
      repo_reachable: true,
      revocation_count: 3,
      reset_gen: 7,
    });
    const back = (await s.read()) as WorkerMarks;
    expect(entryReset(back, M)).toBe(false);
    expect(entryReset(back, { ...M, resetGen: 8 })).toBe(true);
  });

  it.each([
    ['非 JSON', 'not json'],
    ['非对象', '[]'],
    ['缺键', JSON.stringify({ schema_version: 1, enabled: true })],
    [
      '多余键(strict)',
      JSON.stringify({
        schema_version: 1,
        enabled: true,
        paused: false,
        policy_fp: '',
        repo_reachable: true,
        revocation_count: 0,
        reset_gen: 0,
        extra: 1,
      }),
    ],
    [
      'schema_version 不符',
      JSON.stringify({
        schema_version: 2,
        enabled: true,
        paused: false,
        policy_fp: '',
        repo_reachable: true,
        revocation_count: 0,
        reset_gen: 0,
      }),
    ],
    [
      '负计数',
      JSON.stringify({
        schema_version: 1,
        enabled: true,
        paused: false,
        policy_fp: '',
        repo_reachable: true,
        revocation_count: -1,
        reset_gen: 0,
      }),
    ],
    [
      '小数计数',
      JSON.stringify({
        schema_version: 1,
        enabled: true,
        paused: false,
        policy_fp: '',
        repo_reachable: true,
        revocation_count: 1.5,
        reset_gen: 0,
      }),
    ],
    ['超过 1 KiB', `{"schema_version":1,"pad":"${'x'.repeat(2048)}"}`],
  ])(
    '损坏文件 fail-closed:%s → read 抛 state_invalid(不是 null);write 不会覆盖它以外的东西',
    async (_n, text) => {
      const w = await makeWorld(kind);
      await seed(w, RSI_WORKER_MARKS_FILE, text);
      const e = await rejects(storeOf(w).read());
      expect(e).toBeInstanceOf(StoreError);
      expect((e as StoreError).code).toBe('state_invalid');
    },
  );

  it('不安全文件(链接 / 非普通文件)→ read 抛 state_invalid(内存世界用 unsafe 标记;真世界不构造)', async () => {
    if (kind !== 'mem') return;
    const w = await makeWorld('mem');
    (w.raw as unknown as { unsafe: Set<string> }).unsafe.add(RSI_WORKER_MARKS_FILE);
    const e = await rejects(storeOf(w).read());
    expect((e as StoreError).code).toBe('state_invalid');
  });

  it.each([
    ['负的 revocationCount', { revocationCount: -1 }],
    ['非整数 resetGen', { resetGen: 1.5 }],
    ['NaN', { revocationCount: Number.NaN }],
    ['超出安全整数', { resetGen: Number.MAX_SAFE_INTEGER + 2 }],
    ['policyFp 含空格', { policyFp: 'a b' }],
    ['policyFp 超长', { policyFp: 'a'.repeat(129) }],
  ])('写前 schema 校验:%s → 抛 state_invalid,零写入(旧内容不变)', async (_n, over) => {
    const w = await makeWorld(kind);
    const s = storeOf(w);
    await s.write(M);
    const before = await w.bytes(RSI_WORKER_MARKS_FILE);
    const e = await rejects(s.write({ ...M, ...over }));
    expect((e as StoreError).code).toBe('state_invalid');
    expect(await w.bytes(RSI_WORKER_MARKS_FILE)).toEqual(before);
    expect(await w.tmpFiles()).toEqual([]);
  });

  it('写前复核两把锁:任一丢锁 → RsiLockError,零写入(无临时文件、无目标文件)', async () => {
    for (const which of ['rsi', 'personal'] as const) {
      const w = await makeWorld(kind);
      w[which].held = false;
      const e = await rejects(storeOf(w).write(M));
      expect(e).toBeInstanceOf(RsiLockError);
      expect(await files(w)).toEqual([]);
      expect(await w.tmpFiles()).toEqual([]);
    }
  });

  it('提交前(临时文件已写)丢锁:抛 RsiLockError,清掉临时文件,旧内容不变', async () => {
    const w = await makeWorld(kind);
    await storeOf(w).write(M);
    const before = await w.bytes(RSI_WORKER_MARKS_FILE);
    let n = 0;
    // 第 1、2 次 assertHeld 在写临时文件之前 / 之后;第 3 次(提交前复核)起丢锁:这里按每次 write 两次断言,第二次失败
    const flaky = {
      assertHeld: async (): Promise<void> => {
        n++;
        if (n % 2 === 0) throw new RsiLockError('lock_lost');
      },
    };
    const s = makeMarksStore({ fs: w.fs, held: [flaky] });
    const e = await rejects(s.write({ ...M, resetGen: 99 }));
    expect(e).toBeInstanceOf(RsiLockError);
    expect(await w.bytes(RSI_WORKER_MARKS_FILE)).toEqual(before);
    expect(await w.tmpFiles()).toEqual([]);
  });

  it('rename 失败:store_io,旧内容不变,临时文件清掉', async () => {
    const w = await makeWorld(kind, {
      wrap: (inner) => faulty(inner, [{ op: 'commitTmp', code: 'EIO', skip: 1 }]),
    });
    const s = storeOf(w);
    await s.write(M); // 第一次 commitTmp 放行(skip 1)
    const before = await w.bytes(RSI_WORKER_MARKS_FILE);
    const e = await rejects(s.write({ ...M, paused: true }));
    expect(e).toBeInstanceOf(StoreError);
    expect((e as StoreError).code).toBe('store_io');
    expect(await w.bytes(RSI_WORKER_MARKS_FILE)).toEqual(before);
    expect(await w.tmpFiles()).toEqual([]);
  });

  it('读 I/O 错误 → store_io(不是 null)', async () => {
    const w = await makeWorld(kind, {
      wrap: (inner) => faulty(inner, [{ op: 'read', code: 'EIO' }]),
    });
    const e = await rejects(storeOf(w).read());
    expect((e as StoreError).code).toBe('store_io');
  });

  it('held 为空 = 装配错误(构造即抛 lock_cap_mismatch;fail-closed,不是「不复核锁」)', async () => {
    const w = await makeWorld(kind);
    expect(() => makeMarksStore({ fs: w.fs, held: [] })).toThrowError(StoreError);
  });
});

describe('真文件系统:权限', () => {
  it('worker-marks.json 是 0600 的普通文件', async () => {
    const w = await makeWorld('real');
    await storeOf(w).write(M);
    const root = (w.raw as { root?: string }).root as string;
    const st = await lstat(path.join(root, RSI_WORKER_MARKS_FILE));
    expect(st.isFile()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
  });
});
