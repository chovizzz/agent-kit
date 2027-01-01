/**
 * S1 第 2 步的复合操作 `setFlagAndMute` 的编排(W0-25;W0-53 M4b):写 `diverged` / `owner_changed`,再决定要不要静音。无 I/O,端口由 `assemble-personal.ts` 注入。
 *
 * **不静音只有一种情形**:state 读得出且文件在场、两个标志都没有变化、且都为假——盘上没有任何由标志引起的停用理由,静音会无故停掉已授予的注入,再由同一轮的授予子步重写一次。
 * 其余一律静音:标志有变化(含由真变假)、任一标志仍为真、state 读或写失败、文件缺失(缺失时读口给的是全假缺省值,不是「标志为假」的证据)。
 * 暂停标记与熔断原因不在这里判:它们由 S0 / S2R 的 `enforceMute` 每轮处理。
 */
import type { AutoPauseState } from '../breaker.js';
import { isRsiLockLost } from '../stage/errors.js';
import type { FlagUpdate, MuteResult, StepOutcome } from '../stage/ports.js';

export interface FlagUpdatePorts {
  read(): Promise<AutoPauseState>;
  write(next: AutoPauseState): Promise<void>;
  /** `state.json` 在场(读失败 = 抛) */
  present(): Promise<boolean>;
  mute(): Promise<MuteResult>;
}

export async function updateFlags(p: FlagUpdatePorts, f: FlagUpdate): Promise<StepOutcome> {
  let failed = false;
  let quiet = false;
  try {
    const cur = await p.read();
    const next: AutoPauseState = {
      ...cur,
      diverged: f.diverged ?? cur.diverged,
      owner_changed: f.owner_changed ?? cur.owner_changed,
    };
    const changed = next.diverged !== cur.diverged || next.owner_changed !== cur.owner_changed;
    if (changed) await p.write(next);
    quiet =
      !changed && next.diverged === false && next.owner_changed === false && (await p.present());
  } catch (e) {
    if (isRsiLockLost(e)) throw e;
    failed = true;
  }
  if (quiet) return { kind: 'done' };
  // 写标志之后立即静音(state 读写失败也静音;宁可多停);静音失败不挡后续
  const mute = await p.mute();
  if (failed) return { kind: 'failed', why: 'state_write' };
  return mute === 'unreliable' ? { kind: 'failed', why: 'mute_unreliable' } : { kind: 'done' };
}
