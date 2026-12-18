import type {
  AttemptEndLease,
  AttemptEndPort,
  AttemptEndProof,
  IdSource,
} from '../ports/attempt-end.js';
import type { CaptureSession, WorktreeWatchHandle } from '../ports/capture.js';
import { sha256Hex } from '../util/hash.js';
import { isCanonicalPath } from './entries.js';
import { assertLocalOnly } from './capture-map.js';
import { RUN_ID_RE } from './records.js';
import { CHANNELS, leakFail, type ChannelId } from './types.js';

/**
 * 真实 `AttemptEndPort`(CONTRACT §19.19;S5.5-c1):由编排器在 `CaptureSession` 结束后构造。
 *
 * - `hold(run_id)`:`run_id` 相符、会话已结束(进程组已消失)、工作树见证未触发、**重新独立枚举**的工作树与启动前基准相同,
 *   才签发;`proof.surfaces` = 全部适用频道(local 下 10 个,含 `tool_worktree`),`root_sha256` = sha256(根路径 UTF-8)。
 * - 租约:`stillHeld()` = 状态位仍在持有 ∧ 工作树见证未触发 ∧ 进程组仍不存在;`release()` 幂等且不抛。
 * - 单租约:同一对象至多签发一次;`hold` 并发 / 重复 / 释放之后再取 -> `attempt_not_ended`。
 * - 「release 之前不再启动任何子进程」:编排器启动子进程前调用 `assertNoLease()`(持有期间抛 `attempt_not_ended`)。
 *
 * **不声称自己能证明停写**:见证是尽力的(监视事件可能合并 / 延迟);租约说谎时的写入窗口是命名残余(§19.18 第 12 条)。
 */
export type AttemptEndDeps = {
  readonly run_location: 'local' | 'remote';
  readonly run_id: string;
  /** 全部适用频道的根(local:10 个,含 `tool_worktree`):键集合必须恰为适用集合,每个值是绝对规范路径。 */
  readonly roots: Readonly<Partial<Record<ChannelId, string>>>;
  readonly session: Pick<CaptureSession, 'groupAlive'>;
  readonly watch: Pick<WorktreeWatchHandle, 'triggered' | 'unchanged'>;
  /** 32 位小写十六进制(`attempt_id`)。 */
  readonly ids: IdSource;
};

export type AttemptEnd = {
  readonly port: AttemptEndPort;
  /** 持有期间调用即抛 `attempt_not_ended`:编排器在每次启动子进程之前调用。 */
  assertNoLease(): void;
};

const ATTEMPT_ID_RE = /^[0-9a-f]{32}$/;

export function createAttemptEnd(d: AttemptEndDeps): AttemptEnd {
  // 构造期一次性快照 + 校验(此后只用副本)
  const loc: unknown = d.run_location;
  assertLocalOnly(loc);
  const run_id = d.run_id;
  if (typeof run_id !== 'string' || !RUN_ID_RE.test(run_id)) throw leakFail('internal');
  const applicable = CHANNELS.filter((c) => c.local).map((c) => c.id);
  const given: Record<string, unknown> =
    typeof d.roots === 'object' && d.roots !== null ? { ...d.roots } : {};
  const keys = Object.keys(given);
  // MUTATION-ANCHOR: M-CAP-ATTEMPT-SURFACES(证明的频道集合必须恰为全部适用频道(含工作树):多 / 少一个都拒)
  if (keys.length !== applicable.length || !applicable.every((id) => typeof given[id] === 'string'))
    throw leakFail('coverage_mismatch');
  const surfaces = Object.freeze(
    applicable.map((id) => {
      const root = given[id];
      if (!isCanonicalPath(root)) throw leakFail('surface_missing');
      return Object.freeze({ channel_id: id, root_sha256: sha256Hex(root) });
    }),
  );
  const { session, watch, ids } = d;
  if (
    typeof session?.groupAlive !== 'function' ||
    typeof watch?.triggered !== 'function' ||
    typeof watch.unchanged !== 'function' ||
    typeof ids?.next !== 'function'
  )
    throw leakFail('internal');

  let state: 'idle' | 'holding' | 'held' | 'released' = 'idle';
  const deny = (): never => {
    throw leakFail('attempt_not_ended');
  };

  const port: AttemptEndPort = {
    async hold(id: string): Promise<AttemptEndLease> {
      // 状态位在首个 await 之前置位:并发的第二次 hold 直接拒
      if (state !== 'idle') return deny();
      state = 'holding';
      try {
        if (id !== run_id) return deny();
        // MUTATION-ANCHOR: M-CAP-HOLD-ENDED(会话未结束(进程组仍有成员)时不签发)
        if ((await session.groupAlive()) !== false) return deny();
        // MUTATION-ANCHOR: M-CAP-HOLD-WATCH(见证已触发 / 工作树与启动前基准不同 / 枚举期间又被触发,都不签发)
        if (watch.triggered() !== false) return deny();
        if ((await watch.unchanged()) !== true) return deny();
        if (watch.triggered() !== false) return deny();
        const attempt_id = ids.next();
        if (typeof attempt_id !== 'string' || !ATTEMPT_ID_RE.test(attempt_id)) return deny();
        const proof: AttemptEndProof = Object.freeze({
          run_id,
          attempt_id,
          ended: true as const,
          surfaces,
        });
        const lease: AttemptEndLease = {
          proof,
          stillHeld: async (): Promise<boolean> => {
            if (state !== 'held') return false;
            try {
              // MUTATION-ANCHOR: M-CAP-STILLHELD(状态位未释放 ∧ 见证未触发 ∧ 进程组仍不存在,三者缺一即 false)
              const alive = await session.groupAlive();
              return state === 'held' && watch.triggered() === false && alive === false;
            } catch {
              return false;
            }
          },
          release: async (): Promise<void> => {
            state = 'released';
          },
        };
        state = 'held';
        return Object.freeze(lease);
      } catch {
        // 端口 / 见证抛出的任何值都不传播:一律封闭 reason
        if (state === 'holding') state = 'idle';
        throw leakFail('attempt_not_ended');
      }
    },
  };

  return Object.freeze({
    port: Object.freeze(port),
    assertNoLease(): void {
      if (state === 'holding' || state === 'held') deny();
    },
  });
}
