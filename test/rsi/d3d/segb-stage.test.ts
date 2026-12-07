/**
 * D3d Seg B:`createPersonalStage` 的 S3(`steps.growth`)钩子——只在 `growthAccessOf = open` 且 S1 / S2 完整跑完时调用;
 * halted / 抛错的分类;S3 之后的 `settleSafety`(S3 内的脏写不能被静默放过)。端口全为假件;期望值手写。
 */
import { describe, expect, it } from 'vitest';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import type { PersonalLockHandle } from '../../../src/rsi/personal/personal-lock.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import type { S0Ports } from '../../../src/rsi/personal/stage/ladder.js';
import { createPersonalStage } from '../../../src/rsi/personal/stage/personal-stage.js';
import type {
  FallbackPorts,
  ReducePort,
  SafetyPort,
  StepOutcome,
} from '../../../src/rsi/personal/stage/ports.js';
import type { BothRound } from '../../../src/rsi/personal/stage/round.js';
import type { PersonalCtx } from '../../../src/rsi/personal/stage/types.js';
import type { BothPorts } from '../../../src/rsi/personal/steps/run-steps.js';
import type { GrowthStepFn } from '../../../src/rsi/personal/steps/steps-types.js';
import { UNAVAILABLE_JUDGE } from '../../../src/rsi/personal/judge-slot.js';
import { PERSONAL_NONCE, RSI_NONCE, asRaw, fakeLock } from '../stage/c1-fixture.js';

const DONE: StepOutcome = { kind: 'done' };
const s3Log = (log: readonly string[]): string[] => log.filter((x) => x.startsWith('s3'));
const REPORT = { halted: null, created: [], denied: [], effectsFailed: [] } as const;

const ctxOf = (updateBusy = false): PersonalCtx =>
  ({
    sctx: {} as PersonalCtx['sctx'],
    lock: fakeLock(RSI_NONCE),
    obs: {} as PersonalCtx['obs'],
    now: () => new Date(0),
    nowMs: () => 0,
    updateBusy,
  }) as PersonalCtx;

interface Sc {
  acquire?: () => Promise<PersonalLockHandle>;
  growth?: GrowthStepFn | null;
  /** S2 内先做一次会置脏的写(使 S2 末尾的扫尾真扫一次) */
  s2Dirty?: boolean;
  /** 扫尾核验结果 */
  verifyOk?: boolean;
  /** `recoverRepo` 抛个人失锁 */
  repoLost?: boolean;
}
function mk(sc: Sc = {}) {
  const log: string[] = [];
  const personal = fakeLock(PERSONAL_NONCE);
  let roundSeen: BothRound | null = null;
  const safetyOf = (round: { writeAdapter: BothRound['writeAdapter'] }): SafetyPort => {
    const enforce = round.writeAdapter('safety_mute', async () => {
      log.push('sweep:enforce');
      return { mute: 'nothing' as const, fault: null };
    });
    const reconcile = round.writeAdapter('safety_mute', async () => (log.push('caches'), DONE));
    return {
      enforceMute: () => enforce(),
      reconcileCaches: () => reconcile(),
      verifyMuted: async () => (
        log.push('verify'),
        sc.verifyOk === false ? { ok: false, why: 'unreadable' } : { ok: true }
      ),
      evaluateRsiTriggers: async () => [] as never,
      tripAndMute: async () => ({ tripped: false, mute: 'nothing' }),
      stopExistingInjection: async () => 'nothing',
    };
  };
  const stage = createPersonalStage({
    eligible: () => true,
    s0Ports: (): S0Ports => ({
      enforceFull: async () => false,
      stateKind: async () => 'valid',
      muteCanary: async () => true,
      removeCanary: async () => true,
      ensureBreakerMarker: async () => 'created',
      assertHeld: async () => undefined,
    }),
    fallbackPorts: (): FallbackPorts => {
      throw new Error('unused');
    },
    acquirePersonal: () => sc.acquire ?? (() => Promise.resolve(asRaw(personal))),
    l0DueNow: async () => true,
    steps: {
      both(_ctx, round): BothPorts {
        roundSeen = round;
        const dirty = round.writeAdapter('state_pause_flag', async () => DONE);
        const reduce: ReducePort = {
          applyTaint: async () => DONE,
          runAnalysis: async () => DONE,
          expireCandidates: async () => (sc.s2Dirty ? dirty() : DONE),
          reconcileRevocations: async () => DONE,
          evaluateTriggers: async () => [],
          tripAndMute: async () => ({ tripped: false, mute: 'nothing' }),
          applyAutoRelease: async () => DONE,
          startRollback: async () => DONE,
        };
        return {
          recovery: {
            recoverRepo: async () => {
              if (sc.repoLost) throw new PersonalLockLost();
              return { kind: 'absent' };
            },
            setFlagAndMute: async () => DONE,
            resumeRollbacks: async () => DONE,
            recoverTerminalEffects: async () => DONE,
            reconcileRevocations: async () => DONE,
          },
          s2: {
            reduce,
            safety: safetyOf(round),
            scanner: { scan: async () => ({ kind: 'ok', tainted: [], unknown: [] }) },
            candidates: { list: async () => ({ kind: 'ok', cands: [], canaryIds: [] }) },
            rescan: { rescan: async () => DONE },
            judge: UNAVAILABLE_JUDGE.reduce,
          },
        };
      },
      rsiOnly: (_ctx, round) => safetyOf(round),
      ...(sc.growth === null
        ? {}
        : { growth: sc.growth ?? (async () => (log.push('s3'), REPORT)) }),
    },
  });
  return { stage, log, personal, round: () => roundSeen };
}

describe('S3 钩子的进入条件', () => {
  it('持两锁、S1 / S2 完整跑完 → 调用一次,入参带本回合 / l0DueNow / s0Clean;个人锁之后恰释放一次', async () => {
    let seen: { round: unknown; l0: boolean; clean: boolean } | null = null;
    const { stage, log, personal, round } = mk({
      growth: async (i) => {
        seen = { round: i.round, l0: i.l0DueNow, clean: i.s0Clean };
        log.push(`s3:released=${personal.releases}`);
        return REPORT;
      },
    });
    const r = await stage.run(ctxOf());
    expect(s3Log(log)).toEqual(['s3:released=0']);
    expect(seen).toEqual({ round: round(), l0: true, clean: true });
    expect(r.faults).toEqual([]);
    expect(personal.releases).toBe(1);
  });

  it('personal_busy(试锁忙)→ S3 不调用', async () => {
    const { stage, log } = mk({ acquire: () => Promise.reject(new RsiLockError('locked')) });
    const r = await stage.run(ctxOf());
    expect(s3Log(log)).toEqual([]);
    expect(r.growth).toEqual({ kind: 'denied', code: 'personal_busy' });
  });

  it('personal_fault → S3 不调用', async () => {
    const { stage, log } = mk({
      acquire: () => Promise.reject(new RsiLockError('state_dir_unsafe')),
    });
    await stage.run(ctxOf());
    expect(s3Log(log)).toEqual([]);
  });

  it('update_busy → S3 不调用', async () => {
    const { stage, log } = mk();
    const r = await stage.run(ctxOf(true));
    expect(s3Log(log)).toEqual([]);
    expect(r.growth).toEqual({ kind: 'denied', code: 'update_busy' });
  });

  it('不给 growth = 现行为(无 S3)', async () => {
    const { stage, log } = mk({ growth: null });
    const r = await stage.run(ctxOf());
    expect(s3Log(log)).toEqual([]);
    expect(r.faults).toEqual([]);
  });
});

describe('S1 / S2 结束个人轮时不进 S3', () => {
  it('S1 恢复仓库抛个人失锁(recoverRepo)→ S3 不调用', async () => {
    const { stage, log } = mk({ repoLost: true });
    await stage.run(ctxOf());
    expect(s3Log(log)).toEqual([]);
  });
});

describe('S3 的结果处置', () => {
  it('halted 完整性类 → faults step_halted:s3_halt:<h> 且本轮 unsettled(step_integrity)', async () => {
    const { stage } = mk({
      growth: async () => ({ ...REPORT, halted: 'repo_invalid' as const }),
    });
    const r = await stage.run(ctxOf());
    expect(r.faults.map((f) => f.code)).toContain('step_halted');
    expect(r.unsettled.some((u) => u.startsWith('step_integrity:'))).toBe(true);
  });

  it('抛普通错误 → 记故障 + safety_not_settled;个人锁仍释放;不崩', async () => {
    const { stage, personal } = mk({
      growth: async () => {
        throw new Error('boom');
      },
    });
    const r = await stage.run(ctxOf());
    expect(r.faults.length).toBeGreaterThan(0);
    expect(r.unsettled).toContain('safety_not_settled');
    expect(personal.releases).toBe(1);
  });

  it('抛 rsi 失锁 → 原样上抛(个人锁仍释放)', async () => {
    const { stage, personal } = mk({
      growth: async () => {
        throw new RsiLockError('lock_lost');
      },
    });
    await expect(stage.run(ctxOf())).rejects.toBeInstanceOf(RsiLockError);
    expect(personal.releases).toBe(1);
  });

  it('s3_judge_dirty_write_marks_round_unsettled:S2 已扫尾过,S3 内再有脏写 → 本轮 safety_not_settled,且不重扫', async () => {
    const { stage, log, round } = mk({
      s2Dirty: true,
      growth: async () => {
        await round()!.writeAdapter('rollback_transition', async () => DONE)();
        return REPORT;
      },
    });
    const r = await stage.run(ctxOf());
    expect(r.unsettled).toContain('safety_not_settled');
    expect(log.filter((x) => x === 'sweep:enforce')).toHaveLength(1);
  });

  it('S3 内脏写、此前没扫过 → 扫尾恰一次并收敛(settled,不 unsettled)', async () => {
    const { stage, log, round } = mk({
      growth: async () => {
        await round()!.writeAdapter('rollback_transition', async () => DONE)();
        return REPORT;
      },
    });
    const r = await stage.run(ctxOf());
    expect(r.unsettled).toEqual([]);
    expect(log.filter((x) => x === 'sweep:enforce')).toHaveLength(1);
  });

  it('bootstrap 空写只推进 gen、不置脏(WRITE_KINDS 的 bootstrap 不在 DIRTY_KINDS)', async () => {
    const { stage, log, round } = mk({
      growth: async () => {
        const g0 = round()!.gen();
        await round()!.writeAdapter('bootstrap', async () => undefined)();
        expect(round()!.gen()).toBe(g0 + 1);
        return REPORT;
      },
    });
    const r = await stage.run(ctxOf());
    expect(r.unsettled).toEqual([]);
    expect(log.filter((x) => x === 'sweep:enforce')).toHaveLength(0);
  });
});
