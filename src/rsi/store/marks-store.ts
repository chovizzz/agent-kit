/**
 * `MarksStore` 的生产适配器**工厂**(D3c;W0-35〔占位号〕第 2 条;W0-30 第 9 条把它划给 D3):`.state/rsi/worker-marks.json`(0600、≤ 1 KiB、strict schema)。
 * **本块只交工厂**:不接线(装配进 `StepDeps` 归 D3d),所以生产惰性不变(`test/rsi/store/inert.test.ts`:本文件不在任何生产入口闭包里)。
 *
 * 语义:
 *  - `read()`:文件缺失 = `null`(首次;合法);**文件存在但不合规(不安全 / 超限 / 非 UTF-8 / JSON 坏 / schema 不符)= 抛 `StoreError('state_invalid')`**,绝不当成 `null`
 *    (`null` 会让 `entryReset` 清空全部 `queued_since`,把损坏悄悄变成「首次」);
 *  - `write(m)`:先过 schema(跨边界校验:畸形入参零写入),写前复核全部持有的锁、`tmp → 复核锁 → rename`;失败清临时文件并抛 `store_io`;锁丢失(`RsiLockError`)原样上抛;
 *  - 与 `entry-gen.json`(`EntryMarks.bump`)是两个文件(设计稿 v4 §2.2 B2-2「共文件」已核不成立):本文件的 `resetGen` 是 worker 上次观测到的入口代数。
 * 依赖方向:只依赖 `StoreFs` 端口(本目录内的文件 I/O 窄接口)与结构类型的锁能力;不 import `personal/` 的运行时。
 */
import {
  RSI_WORKER_MARKS_FILE,
  RSI_WORKER_MARKS_MAX_BYTES,
  RsiWorkerMarksSchema,
  type RsiWorkerMarks,
} from '../../contracts/rsi-store.js';
import { canonicalJson } from '../../io/canonical-json.js';
import type { MarksStore, WorkerMarks } from '../personal/candidate-ports.js';
import { ioError } from './backend.js';
import { StoreError } from './errors.js';
import type { StoreFs } from './fs-port.js';

export interface MarksStoreDeps {
  fs: StoreFs;
  /** 写入时必须持有的锁(装配给 `rsi` 与 `personal` 两把);**至少一把**,空数组 = 装配错误 */
  held: readonly { assertHeld(): Promise<void> }[];
}

const toDisk = (m: WorkerMarks): RsiWorkerMarks => ({
  schema_version: 1,
  enabled: m.enabled,
  paused: m.paused,
  policy_fp: m.policyFp,
  repo_reachable: m.repoReachable,
  revocation_count: m.revocationCount,
  reset_gen: m.resetGen,
});

const fromDisk = (d: RsiWorkerMarks): WorkerMarks => ({
  enabled: d.enabled,
  paused: d.paused,
  policyFp: d.policy_fp,
  repoReachable: d.repo_reachable,
  revocationCount: d.revocation_count,
  resetGen: d.reset_gen,
});

export function makeMarksStore(d: MarksStoreDeps): MarksStore {
  // 配置缺一半 = fail-closed:没有锁就没有「持锁写」的保证
  if (d.held.length === 0) throw new StoreError('lock_cap_mismatch', 'marks_no_locks');
  const assertAll = async (): Promise<void> => {
    for (const h of d.held) await h.assertHeld();
  };
  return {
    async read(): Promise<WorkerMarks | null> {
      // 恰好 1 KiB 合法,超出一字节即 `unsafe`(`readFileSafe` 的 `too_large`)→ 下面抛 `state_invalid`
      const r = await d.fs
        .read(RSI_WORKER_MARKS_FILE, RSI_WORKER_MARKS_MAX_BYTES)
        .catch((e: unknown) => {
          throw ioError(e);
        });
      if (r.kind === 'missing') return null;
      if (r.kind === 'unsafe') throw new StoreError('state_invalid', `marks_unsafe:${r.why}`);
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(r.bytes));
      } catch {
        throw new StoreError('state_invalid', 'marks_json');
      }
      const p = RsiWorkerMarksSchema.safeParse(raw);
      if (!p.success) throw new StoreError('state_invalid', 'marks_schema');
      return fromDisk(p.data);
    },
    async write(m: WorkerMarks): Promise<void> {
      const p = RsiWorkerMarksSchema.safeParse(toDisk(m));
      if (!p.success) throw new StoreError('state_invalid', 'marks_input');
      const text = canonicalJson(p.data);
      if (Buffer.byteLength(text, 'utf8') > RSI_WORKER_MARKS_MAX_BYTES) {
        throw new StoreError('state_invalid', 'marks_too_large');
      }
      await assertAll();
      try {
        await d.fs.writeTmp(RSI_WORKER_MARKS_FILE, text);
        await assertAll();
        await d.fs.commitTmp(RSI_WORKER_MARKS_FILE);
      } catch (e) {
        await d.fs.removeTmp(RSI_WORKER_MARKS_FILE).catch(() => undefined);
        throw ioError(e);
      }
    },
  };
}
