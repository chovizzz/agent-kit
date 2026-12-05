/**
 * D3a:purge 引擎的私有仓库改写步(`personalStep`)——用**假端口**走真引擎 + 真 journal 写盘(b5c 夹具):
 *  - 缺省 fs 探测(无仓库照旧通过;有仓库而无端口 → 暂态 `personal_unwired`,不抛;非 ENOENT fail-closed);
 *  - 先持久化后动作(每次 `advance` 起点 = 盘上已落盘的记录);引擎不信未落盘的 `next`;
 *  - stay 分类:暂态返回、需人处置抛 `PurgeStayError`;
 *  - 外层只有 `cleaned | absent` 才进入 `signals_rewritten`。
 * 真 git 的端到端在 `rewrite-git-*.test.ts`。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PersonalPurgeRecord } from '../../../src/contracts/rsi.js';
import {
  PURGE_HUMAN_STAY_CODES,
  PURGE_TRANSIENT_STAY_CODES,
  PurgeStayError,
  isTransientStay,
  resumePurgeUnderLock,
  runPurgeUnderLock,
  type PersonalAdvance,
  type PersonalPurgePort,
  type PurgeDeps,
  type PurgeResult,
} from '../../../src/rsi/services/purge-engine.js';
import {
  PurgeTransitionError,
  readPurgeJournal,
  writePurgeJournal,
} from '../../../src/rsi/services/purge-journal.js';
import { planPurgeTargets } from '../../../src/rsi/services/purge-plan.js';
import { recoverUnderLock } from '../../../src/rsi/services/commit.js';
import { resumeTaintWith } from '../../../src/rsi/services/taint.js';
import { KEY_A, withLock } from '../services-fixture.js';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { KEY_D, makeSc, type Sc } from '../b5c-fixture.js';
import { mkdirp, writeFile } from '../../../src/io/safe-fs.js';
import { cleaned, frozen, planned, reduced, rewritten, verified } from './fixture.js';

const KEYS = [KEY_A, KEY_D].sort();

async function runFull(sc: Sc, deps: PurgeDeps = {}): Promise<PurgeResult> {
  const { s } = sc;
  return withLock(s, async (lock) => {
    await recoverUnderLock(s.ctx, lock);
    await resumeTaintWith(s.ctx, lock);
    const targets = await planPurgeTargets(s.io, KEYS);
    return runPurgeUnderLock(s.ctx, lock, { keys: KEYS, targets }, deps);
  });
}
async function resume(sc: Sc, deps: PurgeDeps = {}): Promise<PurgeResult> {
  const { s } = sc;
  return withLock(s, async (lock) => {
    await recoverUnderLock(s.ctx, lock);
    await resumeTaintWith(s.ctx, lock);
    return resumePurgeUnderLock(s.ctx, lock, deps);
  });
}
const journalOf = async (sc: Sc) => {
  const r = await readPurgeJournal(sc.s.io);
  return r.state === 'present' && r.journal.mode === 'purge' ? r.journal : null;
};

/** 假端口:`pending → frozen → reduced → planned_rewrite → rewritten → verified → cleaned`,每步记录入参 */
function chainPort(
  log: { record: PersonalPurgeRecord | null; disk: PersonalPurgeRecord | null }[],
  sc: Sc,
): PersonalPurgePort {
  return {
    probe: async () => 'present',
    advance: async (a): Promise<PersonalAdvance> => {
      const j = await journalOf(sc);
      log.push({ record: a.record, disk: j?.personal ?? null });
      expect(await a.recheck()).toBe(true);
      const r = a.record;
      if (r === null) {
        return { kind: 'edge', next: { ...frozen(), op_id: a.opId } as PersonalPurgeRecord };
      }
      const keep = { op_id: a.opId };
      switch (r.state) {
        case 'frozen':
          return { kind: 'edge', next: { ...reduced(), ...keep } as PersonalPurgeRecord };
        case 'reduced':
          return { kind: 'edge', next: { ...planned(), ...keep } as PersonalPurgeRecord };
        case 'planned_rewrite':
          return { kind: 'edge', next: { ...rewritten(), ...keep } as PersonalPurgeRecord };
        case 'rewritten':
          return { kind: 'edge', next: { ...verified(), ...keep } as PersonalPurgeRecord };
        case 'verified':
          return { kind: 'edge', next: { ...cleaned(), ...keep } as PersonalPurgeRecord };
        default:
          throw new Error(`不应在终态再 advance:${r.state}`);
      }
    },
  };
}

const stayPort = (a: PersonalAdvance): PersonalPurgePort => ({
  probe: async () => 'present',
  advance: async () => a,
});

async function makeRepoDir(sc: Sc): Promise<string> {
  const home = sc.s.io.hostEnv['HOME'] as string;
  const dotGit = path.join(home, '.local', 'share', 'agent-kit', 'personal', '.git');
  await mkdirp(sc.s.f.fx, dotGit, 0o700);
  return dotGit;
}

describe('缺省 fs 探测(未注入端口)', () => {
  it('purge_without_port_no_repo_passes:无私有仓库照旧通过,结果里没有 personal 键,journal 已删', async () => {
    const sc = await makeSc('pe-norepo-');
    const r = await runFull(sc);
    expect('personal' in r).toBe(false);
    expect(await journalOf(sc)).toBeNull();
  });

  it('tick_with_repo_present_returns_personal_unwired_no_throw_no_breaker:有仓库而无端口 → 暂态 stay,返回不抛,journal 原样,后续阶段未执行', async () => {
    const sc = await makeSc('pe-unwired-');
    await makeRepoDir(sc);
    const r = await runFull(sc);
    expect(r.personal).toMatchObject({ kind: 'stay', code: 'personal_unwired' });
    expect(r.signalsRemoved).toBe(0); // 外层未放行:信号删除也停住
    const j = await journalOf(sc);
    expect(j?.phase).toBe('tainted');
    expect(j?.personal).toBeUndefined();
    // 之后接入端口即可完成(补跑):续做走完全部阶段
    const log: Parameters<typeof chainPort>[0] = [];
    const r2 = await resume(sc, { personal: chainPort(log, sc) });
    expect('personal' in r2).toBe(false);
    expect(await journalOf(sc)).toBeNull();
    expect(r2.signalsRemoved).toBeGreaterThan(0);
  });

  it('无 personal 键的旧 journal 停在 signals_rewritten:有仓库时在 done 之前补跑(不因阶段下标跳过),而不是放行', async () => {
    const sc = await makeSc('pe-old-journal-');
    await makeRepoDir(sc);
    await runFull(sc, {
      beforeWrite: (st) => {
        if (st === 'signals_rewritten') throw new Error('crash');
      },
    }).catch(() => undefined);
    // 旧版(无 personal 概念)已把 journal 推进到 signals_rewritten
    await withLock(sc.s, async (lock) => {
      const j = await journalOf(sc);
      if (j === null) throw new Error('journal 应在');
      await writePurgeJournal(sc.s.ctx, lock, { ...j, phase: 'signals_rewritten' });
    });
    const r = await resume(sc);
    expect(r.personal).toMatchObject({ code: 'personal_unwired' });
    expect((await journalOf(sc))?.phase).toBe('signals_rewritten');
  });

  it('legacy_journal_resumes_personal_without_advancing_phase:旧 journal 停在 signals_rewritten / indexed 且有私有仓库 → 端口补跑到 cleaned,外层阶段不被改写,之后正常完成', async () => {
    for (const ph of ['signals_rewritten', 'indexed'] as const) {
      const sc = await makeSc(`pe-legacy-${ph}-`);
      await makeRepoDir(sc);
      await runFull(sc); // 有仓库而无端口:暂态 stay,journal 停在 tainted
      await withLock(sc.s, async (lock) => {
        const j = await journalOf(sc);
        if (j === null) throw new Error('journal 应在');
        await writePurgeJournal(sc.s.ctx, lock, { ...j, phase: ph });
      });
      const log: Parameters<typeof chainPort>[0] = [];
      const phases: (string | undefined)[] = [];
      const base = chainPort(log, sc);
      const port: PersonalPurgePort = {
        probe: base.probe,
        advance: async (a) => {
          phases.push((await journalOf(sc))?.phase);
          return base.advance(a);
        },
      };
      const r = await resume(sc, { personal: port });
      expect('personal' in r, ph).toBe(false);
      expect(new Set(phases), ph).toEqual(new Set([ph])); // 补跑期间外层阶段不变
      expect(log.length, ph).toBe(6);
      expect(await journalOf(sc), ph).toBeNull();
    }
  });

  it('purge_probe_non_enoent_fails_closed:lstat 报 ENOENT 之外的错误 → 需人处置类 personal_probe_failed(抛 purge_incomplete),不当 absent', async () => {
    const sc = await makeSc('pe-probe-');
    const home = sc.s.io.hostEnv['HOME'] as string;
    const share = path.join(home, '.local', 'share', 'agent-kit');
    await mkdirp(sc.s.f.fx, share, 0o700);
    await writeFile(sc.s.f.fx, path.join(share, 'personal'), 'x'); // `personal` 是文件:lstat(personal/.git) → ENOTDIR
    await expect(runFull(sc)).rejects.toMatchObject({
      reason: 'purge_incomplete',
      stay: { code: 'personal_probe_failed' },
    });
    expect((await journalOf(sc))?.phase).toBe('tainted');
  });
});

describe('端口循环:先持久化后动作', () => {
  it('全链路:每次 advance 的入参 = 盘上已落盘的记录;结束后 journal 删除;阶段顺序 personal_* → personal_rewritten → signals_rewritten', async () => {
    const sc = await makeSc('pe-chain-');
    const log: Parameters<typeof chainPort>[0] = [];
    const stages: string[] = [];
    const r = await runFull(sc, {
      personal: chainPort(log, sc),
      beforeWrite: (st) => void stages.push(st),
    });
    expect('personal' in r).toBe(false);
    expect(log.map((l) => l.record?.state ?? null)).toEqual([
      null,
      'frozen',
      'reduced',
      'planned_rewrite',
      'rewritten',
      'verified',
    ]);
    for (const l of log) expect(l.disk).toEqual(l.record); // 起点就是已落盘的那条
    expect(stages.filter((x) => x.startsWith('personal_'))).toEqual([
      'personal_frozen',
      'personal_reduced',
      'personal_planned_rewrite',
      'personal_rewritten',
      'personal_verified',
      'personal_cleaned',
      'personal_rewritten',
    ]);
    expect(stages.indexOf('signals_rewritten')).toBeGreaterThan(
      stages.lastIndexOf('personal_rewritten'),
    );
    expect(await journalOf(sc)).toBeNull();
  });

  it('engine_never_trusts_next_without_persist:端口越级返回 cleaned → transition writer 拒绝,不进 signals_rewritten,journal 原样', async () => {
    const sc = await makeSc('pe-trust-');
    const port: PersonalPurgePort = {
      probe: async () => 'present',
      advance: async (a) => ({
        kind: 'edge',
        next: { ...cleaned(), op_id: a.opId } as PersonalPurgeRecord,
      }),
    };
    await expect(runFull(sc, { personal: port })).rejects.toBeInstanceOf(PurgeTransitionError);
    const j = await journalOf(sc);
    expect(j?.phase).toBe('tainted');
    expect(j?.personal).toBeUndefined();
  });

  it('端口写盘失败(beforeWrite 崩溃)→ 该边未落盘;重入从同一 record 再 advance,得同一 next(advance_edge_not_persisted_reentry_same_next)', async () => {
    const sc = await makeSc('pe-reenter-');
    const log: Parameters<typeof chainPort>[0] = [];
    await expect(
      runFull(sc, {
        personal: chainPort(log, sc),
        beforeWrite: (st) => {
          if (st === 'personal_frozen') throw new Error('crash');
        },
      }),
    ).rejects.toThrow('crash');
    expect((await journalOf(sc))?.personal).toBeUndefined(); // 动作做完而 next 未落盘
    const r = await resume(sc, { personal: chainPort(log, sc) });
    expect('personal' in r).toBe(false);
    expect(log[0]?.record).toBeNull();
    expect(log[1]?.record).toBeNull(); // 重入:同一个 pending 起点
  });

  it('端口返回不合规记录 → personal_record_invalid(需人处置,抛),journal 原样', async () => {
    const sc = await makeSc('pe-invalid-');
    const port: PersonalPurgePort = {
      probe: async () => 'present',
      advance: async () => ({ kind: 'edge', next: { state: 'frozen' } as never }),
    };
    await expect(runFull(sc, { personal: port })).rejects.toMatchObject({
      stay: { code: 'personal_record_invalid' },
    });
    expect((await journalOf(sc))?.personal).toBeUndefined();
  });

  it('probe 为 absent 且尚无 personal → 不写任何 personal 键、不进 personal_rewritten(b5 既有路径零变化)', async () => {
    const sc = await makeSc('pe-absent-');
    const stages: string[] = [];
    const port: PersonalPurgePort = {
      probe: async () => 'absent',
      advance: async () => {
        throw new Error('不应调用');
      },
    };
    const r = await runFull(sc, { personal: port, beforeWrite: (st) => void stages.push(st) });
    expect('personal' in r).toBe(false);
    expect(stages.some((x) => x.startsWith('personal_'))).toBe(false);
  });

  it('端口从 CAS 之后的相位续做:record 带入(rewritten),引擎不重置', async () => {
    const sc = await makeSc('pe-resume-mid-');
    await runFull(sc, { personal: stayPort({ kind: 'stay', code: 'lock_busy', hint: 'x' }) }); // 先停在 pending
    await withLock(sc.s, async (lock) => {
      const j = await journalOf(sc);
      if (j === null) throw new Error('journal 应在');
      await writePurgeJournal(sc.s.ctx, lock, {
        ...j,
        personal: { ...rewritten(), op_id: '0'.repeat(16) },
      });
    });
    const seen: (string | null)[] = [];
    const port: PersonalPurgePort = {
      probe: async () => 'present',
      advance: async (a) => {
        seen.push(a.record?.state ?? null);
        const nxt = a.record?.state === 'rewritten' ? verified() : cleaned();
        return { kind: 'edge', next: { ...nxt, op_id: '0'.repeat(16) } as PersonalPurgeRecord };
      },
    };
    await resume(sc, { personal: port });
    expect(seen).toEqual(['rewritten', 'verified']);
  });
});

describe('stay 分类', () => {
  it('码表:暂态与需人处置不相交;lock_busy / rollback_pending / personal_busy / personal_unwired 是暂态', () => {
    expect([...PURGE_TRANSIENT_STAY_CODES].sort()).toEqual([
      'lock_busy',
      'personal_busy',
      'personal_unwired',
      'rollback_pending',
    ]);
    for (const c of PURGE_HUMAN_STAY_CODES) expect(isTransientStay(c), c).toBe(false);
    expect(new Set([...PURGE_TRANSIENT_STAY_CODES, ...PURGE_HUMAN_STAY_CODES]).size).toBe(
      PURGE_TRANSIENT_STAY_CODES.length + PURGE_HUMAN_STAY_CODES.length,
    );
  });

  it('transient_stay_does_not_throw_or_trip_breaker:暂态 stay 返回结果,journal 原样,后续阶段未执行', async () => {
    for (const code of PURGE_TRANSIENT_STAY_CODES) {
      const sc2 = await makeSc(`pe-transient-${code}-`);
      const r = await runFull(sc2, { personal: stayPort({ kind: 'stay', code, hint: 'h' }) });
      expect(r.personal).toEqual({ kind: 'stay', code, hint: 'h' });
      expect(r.signalsRemoved).toBe(0);
      expect((await journalOf(sc2))?.phase).toBe('tainted');
    }
  });

  it(
    'human_needed_stay_background_throws_purge_incomplete_safety:需人处置 stay 抛 PurgeStayError(reason=purge_incomplete),journal 原样',
    async () => {
      for (const code of PURGE_HUMAN_STAY_CODES) {
        const sc = await makeSc(`pe-human-${code}-`);
        const err = await runFull(sc, {
          personal: stayPort({ kind: 'stay', code, hint: 'h' }),
        }).catch((e: unknown) => e);
        expect(err, code).toBeInstanceOf(PurgeStayError);
        expect((err as PurgeStayError).reason).toBe('purge_incomplete');
        expect((err as PurgeStayError).stay.code).toBe(code);
        expect((await journalOf(sc))?.phase).toBe('tainted');
      }
    },
    SLOW_TEST_TIMEOUT_MS,
  ); // 每个码一次建仓 + 全流程;变异机高负载下 14 轮会超 20s 默认值

  it('lock_busy_stays_without_journal_change:stay 之后盘上 journal 与进入前逐字一致', async () => {
    const sc = await makeSc('pe-lockbusy-');
    await runFull(sc, { personal: stayPort({ kind: 'stay', code: 'lock_busy', hint: 'h' }) });
    const before = await journalOf(sc);
    const r = await resume(sc, {
      personal: stayPort({ kind: 'stay', code: 'lock_busy', hint: 'h' }),
    });
    expect(r.personal?.code).toBe('lock_busy');
    expect(await journalOf(sc)).toEqual(before);
  });
});

describe('recheck:计划被替换后端口能发现', () => {
  it('盘上 personal 被换成别的计划后,recheck 为假', async () => {
    const sc = await makeSc('pe-recheck-');
    let flipped: boolean | null = null;
    const port: PersonalPurgePort = {
      probe: async () => 'present',
      advance: async (a) => {
        if (a.record === null)
          return { kind: 'edge', next: { ...frozen(), op_id: a.opId } as PersonalPurgeRecord };
        // 直接改盘(模拟计划被别处替换):下一次 recheck 必假
        const j = await journalOf(sc);
        if (j === null) throw new Error('journal 应在');
        await writePurgeJournal(sc.s.ctx, a.held.rsi, {
          ...j,
          personal: { ...reduced({ plan_gen: 2 }), op_id: a.opId } as PersonalPurgeRecord,
        });
        flipped = await a.recheck();
        return { kind: 'stay', code: 'lock_busy', hint: 'h' };
      },
    };
    await runFull(sc, { personal: port }).catch(() => undefined);
    expect(flipped).toBe(false);
  });
});

describe('recheck 比较整份 journal', () => {
  it('recheck_compares_whole_journal:personal 完全不变、只有外层 created_at 被换 → recheck 为假(只比 personal 的实现区分不出)', async () => {
    const sc = await makeSc('pe-recheck-whole-');
    let flipped: boolean | null = null;
    let before: boolean | null = null;
    const port: PersonalPurgePort = {
      probe: async () => 'present',
      advance: async (a) => {
        if (a.record === null)
          return { kind: 'edge', next: { ...frozen(), op_id: a.opId } as PersonalPurgeRecord };
        before = await a.recheck();
        const j = await journalOf(sc);
        if (j === null) throw new Error('journal 应在');
        await writePurgeJournal(sc.s.ctx, a.held.rsi, {
          ...j,
          created_at: '2026-11-11T00:00:00.000Z',
        });
        flipped = await a.recheck();
        return { kind: 'stay', code: 'lock_busy', hint: 'h' };
      },
    };
    await runFull(sc, { personal: port }).catch(() => undefined);
    expect(before).toBe(true);
    expect(flipped).toBe(false);
  });
});
