/**
 * D3a 丢锁注入夹具:真实端口 + 真 git,但两把锁的 `assertHeld` 可按开关「丢失」(抛 `RsiLockError('lock_lost')`,与真实丢锁同一错误类型)。
 * 与 git-fixture 的 `FAKE_RSI`(恒成功)不同:用来证明丢锁**原样上抛**、该写点不执行、后续不推进(不被降级成 stay)。
 */
import type { PersonalPurgeRecord } from '../../../src/contracts/rsi.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import {
  acquirePersonalLock,
  type PersonalLockHandle,
} from '../../../src/rsi/personal/personal-lock.js';
import {
  createPersonalPurgePort,
  type PurgeCleanup,
  type PurgeInfo,
} from '../../../src/rsi/personal/purge-port.js';
import type { PersonalAdvance, PersonalPurgePort } from '../../../src/rsi/services/purge-engine.js';
import { repoDeps, type World } from '../personal/repo-helpers.js';
import { BAD_RUN, OP } from './git-fixture.js';

/** 丢锁开关:`personal` / `rsi` 任一为真 = 对应那把锁的下一次 `assertHeld` 抛 `lock_lost` */
export interface LockSwitch {
  personal: boolean;
  rsi: boolean;
  /** 两把锁的 `assertHeld` 被调用的累计次数(诊断) */
  calls: { personal: number; rsi: number };
}
export const newSwitch = (): LockSwitch => ({
  personal: false,
  rsi: false,
  calls: { personal: 0, rsi: 0 },
});

/** 包一层真实的 personal 锁句柄:放锁 / 路径 / nonce 原样,只有 `assertHeld` 受开关控制 */
function lossyPersonal(real: PersonalLockHandle, sw: LockSwitch): PersonalLockHandle {
  return {
    path: real.path,
    nonce: real.nonce,
    kind: 'personal',
    assertHeld: async () => {
      sw.calls.personal += 1;
      if (sw.personal) throw new RsiLockError('lock_lost');
      await real.assertHeld();
    },
    release: () => real.release(),
  };
}

/** 假 rsi 锁:`assertHeld` 受开关控制(`step` 里的 `FAKE_RSI` 是恒成功版) */
export const lossyRsi = (sw: LockSwitch): never =>
  ({
    assertHeld: async (): Promise<void> => {
      sw.calls.rsi += 1;
      if (sw.rsi) throw new RsiLockError('lock_lost');
    },
  }) as never;

export function lossyPort(
  w: World,
  sw: LockSwitch,
  o: { info?: (i: PurgeInfo) => void; cleanup?: PurgeCleanup } = {},
): PersonalPurgePort {
  return createPersonalPurgePort({
    h: w.h,
    repoDeps: async () => repoDeps(w),
    acquirePersonal: async () => lossyPersonal(await acquirePersonalLock(w.h), sw),
    cleanup: o.cleanup ?? { finalize: async () => 'done' },
    ...(o.info !== undefined ? { onInfo: o.info } : {}),
  });
}

/** 一次 `advance`:rsi 锁与 `recheck` 由调用方给(丢锁可以在 `recheck` 里触发) */
export async function stepLossy(
  port: PersonalPurgePort,
  record: PersonalPurgeRecord | null,
  sw: LockSwitch,
  over: { recheck?: () => Promise<boolean> } = {},
): Promise<PersonalAdvance> {
  return port.advance({
    held: { rsi: lossyRsi(sw) },
    record,
    taintRuns: [BAD_RUN],
    opId: OP,
    recheck: over.recheck ?? (async () => true),
  });
}
