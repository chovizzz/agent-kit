/**
 * W10b M4b:S1 写标志之后什么时候静音。上半部分只测编排(`updateFlags`,端口全假);下半部分经真装配 `makeRoundAssembly`
 * (真 `state.json` 在场判断、真静音阶梯;只有状态端口与静音动作是假的)。
 */
import * as path from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { remove, writeFile } from '../../../src/io/safe-fs.js';
import { makeRoundAssembly, type StepsAssemblyDeps } from '../../../src/rsi/assemble-personal.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import type { AutoPauseState } from '../../../src/rsi/personal/breaker.js';
import type { MuteResult } from '../../../src/rsi/personal/stage/ports.js';
import { createRoundBudget } from '../../../src/rsi/personal/stage/settle.js';
import type { PersonalCtx } from '../../../src/rsi/personal/stage/types.js';
import { updateFlags, type FlagUpdatePorts } from '../../../src/rsi/personal/steps/flag-update.js';
import { makeCanaryWorld } from '../canary/w5-fixture.js';
import { openBoth } from '../stage/c1-fixture.js';
import { caught } from '../w10b-m3/fixture.js';

const OFF: AutoPauseState = { reasons: [], diverged: false, owner_changed: false };
const CLEAR = { diverged: false, owner_changed: false };
const lost = async (): Promise<never> => {
  throw new RsiLockError('lock_lost');
};
const broken = async (): Promise<never> => {
  throw new Error('io');
};

/** 缺省 = 健康轮:文件在场、标志都为假;每条用例只改一项 */
function rig(over: Partial<FlagUpdatePorts> & { cur?: AutoPauseState; muted?: MuteResult } = {}) {
  const { cur = OFF, muted = 'muted', ...ports } = over;
  const log: string[] = [];
  const writes: AutoPauseState[] = [];
  const p: FlagUpdatePorts = {
    read: async () => cur,
    present: async () => true,
    ...ports,
    write: async (s) => {
      log.push('write');
      await ports.write?.(s);
      writes.push(s);
    },
    mute: async () => {
      log.push('mute');
      return muted;
    },
  };
  return { p, log, writes };
}

describe('updateFlags:什么时候静音', () => {
  it('no_change_all_false:标志没有变化且都为假 → 不写、不静音', async () => {
    const r = rig();
    expect(await updateFlags(r.p, CLEAR)).toEqual({ kind: 'done' });
    expect(r.log).toEqual([]);
  });

  it.each(['diverged', 'owner_changed'] as const)(
    'flag_turns_true:%s 由假变真 → 写,然后静音',
    async (k) => {
      const r = rig();
      expect(await updateFlags(r.p, { ...CLEAR, [k]: true })).toEqual({ kind: 'done' });
      expect(r.log).toEqual(['write', 'mute']);
      expect(r.writes).toEqual([{ ...OFF, [k]: true }]);
    },
  );

  it.each(['diverged', 'owner_changed'] as const)(
    'flag_stays_true:%s 一直为真(没有变化)→ 不写,仍静音',
    async (k) => {
      const r = rig({ cur: { ...OFF, [k]: true } });
      expect(await updateFlags(r.p, { ...CLEAR, [k]: true })).toEqual({ kind: 'done' });
      expect(r.log).toEqual(['mute']);
      // 更新里没提到的标志保持盘上原值
      const partial = rig({ cur: { ...OFF, [k]: true } });
      await updateFlags(partial.p, {});
      expect(partial.log).toEqual(['mute']);
    },
  );

  it.each(['diverged', 'owner_changed'] as const)(
    'flag_turns_false:%s 由真变假 → 写,仍静音(这一轮有变化)',
    async (k) => {
      const r = rig({ cur: { ...OFF, [k]: true } });
      expect(await updateFlags(r.p, CLEAR)).toEqual({ kind: 'done' });
      expect(r.log).toEqual(['write', 'mute']);
      expect(r.writes).toEqual([OFF]);
    },
  );

  it('read_fails:state 读失败 → 仍静音,报 state_write', async () => {
    const r = rig({ read: broken });
    expect(await updateFlags(r.p, CLEAR)).toEqual({ kind: 'failed', why: 'state_write' });
    expect(r.log).toEqual(['mute']);
  });

  it('write_fails:state 写失败 → 仍静音,报 state_write', async () => {
    const r = rig({ write: broken });
    expect(await updateFlags(r.p, { ...CLEAR, diverged: true })).toEqual({
      kind: 'failed',
      why: 'state_write',
    });
    expect(r.log).toEqual(['write', 'mute']);
  });

  it('state_missing / presence_unreadable:文件不在、在不在都读不出 → 仍静音', async () => {
    const gone = rig({ present: async () => false });
    expect(await updateFlags(gone.p, CLEAR)).toEqual({ kind: 'done' });
    expect(gone.log).toEqual(['mute']);
    const unknown = rig({ present: broken });
    expect(await updateFlags(unknown.p, CLEAR)).toEqual({ kind: 'failed', why: 'state_write' });
    expect(unknown.log).toEqual(['mute']);
  });

  it('mute_unreliable:静音不可靠 → 报失败', async () => {
    const r = rig({ muted: 'unreliable' });
    expect(await updateFlags(r.p, { ...CLEAR, diverged: true })).toEqual({
      kind: 'failed',
      why: 'mute_unreliable',
    });
  });

  it('lock_lost:任一读写口报失锁 → 原样上抛,不再静音', async () => {
    for (const over of [{ read: lost }, { write: lost }, { present: lost }]) {
      const r = rig(over);
      const f = 'write' in over ? { ...CLEAR, diverged: true } : CLEAR;
      expect(await caught(updateFlags(r.p, f))).toMatchObject({ kind: 'lock_lost' });
      expect(r.log).not.toContain('mute');
    }
  });

  it('property:除了「读写成功、在场、没有变化、都为假」,其余组合一律静音', async () => {
    const flag = fc.option(fc.boolean(), { nil: undefined });
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          cur: fc.record({ diverged: fc.boolean(), owner_changed: fc.boolean() }),
          diverged: flag,
          owner: flag,
          present: fc.boolean(),
          fails: fc.constantFrom('none', 'read', 'write', 'present'),
        }),
        async (c) => {
          const r = rig({
            cur: { ...OFF, ...c.cur },
            present: c.fails === 'present' ? broken : async () => c.present,
            ...(c.fails === 'read' ? { read: broken } : {}),
            ...(c.fails === 'write' ? { write: broken } : {}),
          });
          await updateFlags(r.p, {
            ...(c.diverged === undefined ? {} : { diverged: c.diverged }),
            ...(c.owner === undefined ? {} : { owner_changed: c.owner }),
          });
          const anyTrue =
            c.cur.diverged || c.cur.owner_changed || c.diverged === true || c.owner === true;
          const readable = c.fails === 'none' || c.fails === 'write';
          const mayStayQuiet = !anyTrue && c.present && readable;
          expect(r.log.includes('mute')).toBe(!mayStayQuiet);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('装配:setFlagAndMute', () => {
  async function wired(cur: AutoPauseState = OFF) {
    const w = await makeCanaryWorld('w10b-m4b-');
    const file = path.join(w.rsi, 'state.json');
    await writeFile(w.io, file, '{}', { mode: 0o600 });
    const { round, rsi } = await openBoth();
    let mutes = 0;
    const deps = {
      phase: 2,
      rawPersonal: () => null,
      toolkit: {
        breakerDeps: () => ({ state: { read: async () => cur, write: async () => undefined } }),
        ladderPorts: () => ({
          assertHeld: async () => undefined,
          muteCanary: async () => (mutes++, true),
        }),
      },
    } as unknown as StepsAssemblyDeps;
    const ctx = { sctx: { io: w.io }, lock: rsi, now: () => new Date(0) } as unknown as PersonalCtx;
    const budget = createRoundBudget(round, { startRollbackLimit: 1 });
    const { recovery } = makeRoundAssembly(ctx, round, budget, deps).ports;
    return {
      dropState: () => remove(w.io, file),
      set: () => recovery.setFlagAndMute(CLEAR),
      mutes: () => mutes,
    };
  }

  it('wired_quiet:健康轮不静音', async () => {
    const a = await wired();
    expect(await a.set()).toEqual({ kind: 'done' });
    expect(a.mutes()).toBe(0);
  });
  it('wired_missing:只删掉 state.json(读口此时给全假缺省值)→ 静音', async () => {
    const a = await wired();
    await a.dropState();
    expect(await a.set()).toEqual({ kind: 'done' });
    expect(a.mutes()).toBe(1);
  });
  it('wired_flag:盘上标志为真 → 静音', async () => {
    const a = await wired({ ...OFF, diverged: true });
    expect(await a.set()).toEqual({ kind: 'done' });
    expect(a.mutes()).toBe(1);
  });
});
