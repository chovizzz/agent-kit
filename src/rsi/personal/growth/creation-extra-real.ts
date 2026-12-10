/**
 * D3d(W0-40第 4 条):`CreationExtra` 的**真实现**(订正 W0-30 第 8 条「真实现归 D3」);也是 `bootstrap` 的 `extra` 位。
 * 顺序(首个失败即返回):
 *  1. purge journal:在场(无论 `personal.state`)→ `purge`;`invalid` / `unreadable` / 抛错 → `creation_unready`(读不出 = 不放行);
 *  2. `fp.key` 经 `FpKeyPort.read()`:非 `ok`(`absent` / `invalid`)→ `fp_key_unavailable`;读抛错 → `creation_unready`。
 * 不读 near 能力:创建不依赖近似指纹冻结(W0-40 状态段);拒绝码是 `CreationExtraDeny` 的三值子集。
 * 密钥材料不出本函数(只看 `kind`)。运行时只依赖 `stage/errors.ts`(失锁错误的类型判定)。
 */
import type { CreationExtra, CreationExtraDeny } from '../creation-extra.js';
import type { FpKeyPort } from '../fp/fp-ports.js';
import { PersonalLockLost, isRsiLockLost } from '../stage/errors.js';
import type { CheckResult } from '../stage/growth.js';

export interface CreationExtraDeps {
  purgeJournal(): Promise<'absent' | 'present' | 'invalid' | 'unreadable'>;
  fpKey: Pick<FpKeyPort, 'read'>;
}

export function makeCreationExtra(d: CreationExtraDeps): CreationExtra {
  const refuse = (code: CreationExtraDeny): CheckResult<CreationExtraDeny> => ({ ok: false, code });
  return {
    async check(): Promise<CheckResult<CreationExtraDeny>> {
      let j: Awaited<ReturnType<CreationExtraDeps['purgeJournal']>>;
      try {
        j = await d.purgeJournal();
      } catch (e) {
        if (isLockish(e)) throw e;
        return refuse('creation_unready');
      }
      if (j === 'present') return refuse('purge');
      if (j !== 'absent') return refuse('creation_unready');
      try {
        const k = await d.fpKey.read();
        return k.kind === 'ok' ? { ok: true } : refuse('fp_key_unavailable');
      } catch (e) {
        if (isLockish(e)) throw e;
        return refuse('creation_unready');
      }
    },
  };
}

/** 失锁类错误原样上抛(rsi 的 `lock_lost` 与个人锁的 `PersonalLockLost`);其余读失败按拒绝处理 */
const isLockish = (e: unknown): boolean => isRsiLockLost(e) || e instanceof PersonalLockLost;
