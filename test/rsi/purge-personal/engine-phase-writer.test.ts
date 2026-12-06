/**
 * D3a:purge 引擎的外层阶段推进经受检的 transition writer(验收 1 低):`setPhase` 不再直接 `writePurgeJournal`;
 * transition writer 拒绝向前跳级(唯一例外:无 `personal` 键的 journal 从 `tainted` 直接到 `signals_rewritten`)。
 * 另:journal 持久化写点之前丢锁 → `lock_lost` 原样上抛、端口不再被推进。
 */
import { describe, expect, it } from 'vitest';
import type { PersonalPurgeRecord } from '../../../src/contracts/rsi.js';
import { recoverUnderLock } from '../../../src/rsi/services/commit.js';
import {
  resumePurgeUnderLock,
  runPurgeUnderLock,
  type PersonalAdvance,
  type PersonalPurgePort,
  type PurgeDeps,
  type PurgeResult,
} from '../../../src/rsi/services/purge-engine.js';
import { planPurgeTargets } from '../../../src/rsi/services/purge-plan.js';
import {
  PurgeTransitionError,
  purgeTransitionProblem,
  readPurgeJournal,
  writePurgeJournal,
} from '../../../src/rsi/services/purge-journal.js';
import { resumeTaintWith } from '../../../src/rsi/services/taint.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import { mkdirp, remove } from '../../../src/io/safe-fs.js';
import * as path from 'node:path';
import { KEY_D, makeSc, type Sc } from '../b5c-fixture.js';
import { KEY_A, withLock } from '../services-fixture.js';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import {
  absent,
  cleaned,
  frozen,
  journal,
  planned,
  reduced,
  rewritten,
  verified,
} from './fixture.js';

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

/** 假端口:一路走到 cleaned;记下 advance 次数与引擎交来的 rsi 锁句柄 */
function walkPort(box: {
  advances: number;
  lock?: Parameters<typeof writePurgeJournal>[1];
}): PersonalPurgePort {
  return {
    probe: async () => 'present',
    advance: async (a): Promise<PersonalAdvance> => {
      box.advances += 1;
      box.lock = a.held.rsi;
      const keep = { op_id: a.opId };
      const next = (r: PersonalPurgeRecord | null): PersonalPurgeRecord => {
        switch (r?.state) {
          case undefined:
            return frozen();
          case 'frozen':
            return reduced();
          case 'reduced':
            return planned();
          case 'planned_rewrite':
            return rewritten();
          case 'rewritten':
            return verified();
          case 'verified':
            return cleaned();
          default:
            throw new Error('不应在终态再 advance');
        }
      };
      return { kind: 'edge', next: { ...next(a.record), ...keep } as PersonalPurgeRecord };
    },
  };
}

describe('外层阶段推进:transition writer 拒绝向前跳级', () => {
  it('phase_forward_skip_rejected:只能逐级前进;唯一例外是无 personal 键的 journal 从 tainted 直达 signals_rewritten', () => {
    // 逐级:合法
    expect(
      purgeTransitionProblem(journal(undefined, 'planned'), journal(undefined, 'tainted')),
    ).toBeNull();
    expect(
      purgeTransitionProblem(
        journal(cleaned(), 'tainted'),
        journal(cleaned(), 'personal_rewritten'),
      ),
    ).toBeNull();
    expect(
      purgeTransitionProblem(
        journal(cleaned(), 'personal_rewritten'),
        journal(cleaned(), 'signals_rewritten'),
      ),
    ).toBeNull();
    // 唯一例外(无私有仓库的 b5 既有路径)
    expect(
      purgeTransitionProblem(
        journal(undefined, 'tainted'),
        journal(undefined, 'signals_rewritten'),
      ),
    ).toBeNull();
    // 跳级:拒绝
    expect(
      purgeTransitionProblem(
        journal(undefined, 'planned'),
        journal(undefined, 'signals_rewritten'),
      ),
    ).toBe('phase_skip');
    expect(
      purgeTransitionProblem(journal(undefined, 'tainted'), journal(undefined, 'indexed')),
    ).toBe('phase_skip');
    expect(
      purgeTransitionProblem(journal(undefined, 'signals_rewritten'), journal(undefined, 'done')),
    ).toBe('phase_skip');
    // 有 personal 键:必须经过 personal_rewritten,不得直达 signals_rewritten
    expect(
      purgeTransitionProblem(
        journal(cleaned(), 'tainted'),
        journal(cleaned(), 'signals_rewritten'),
      ),
    ).toBe('phase_skip');
    expect(
      purgeTransitionProblem(journal(absent(), 'tainted'), journal(absent(), 'signals_rewritten')),
    ).toBe('phase_skip');
    expect(
      purgeTransitionProblem(
        journal(cleaned(), 'personal_rewritten'),
        journal(cleaned(), 'indexed'),
      ),
    ).toBe('phase_skip');
  });

  it('engine_set_phase_is_checked_writer:引擎推进外层阶段前盘上 journal 被换掉 → PurgeTransitionError(stale_prev),不覆盖别人的内容,阶段不前进', async () => {
    const sc = await makeSc('pw-stale-');
    const box: Parameters<typeof walkPort>[0] = { advances: 0 };
    let swapped = false;
    const swapAt = '2026-11-11T00:00:00.000Z';
    const err = await runFull(sc, {
      personal: walkPort(box),
      beforeWrite: async (st) => {
        if (st !== 'signals_rewritten' || swapped) return;
        swapped = true;
        const j = await journalOf(sc);
        if (j === null || box.lock === undefined) throw new Error('journal / 锁句柄应在');
        await writePurgeJournal(sc.s.ctx, box.lock, { ...j, created_at: swapAt });
      },
    }).catch((e: unknown) => e);
    expect(swapped).toBe(true);
    expect(err).toBeInstanceOf(PurgeTransitionError);
    expect(err).toMatchObject({ why: 'stale_prev' });
    const j = await journalOf(sc);
    expect(j?.created_at).toBe(swapAt); // 别人写的内容原样保留
    expect(j?.phase).toBe('personal_rewritten'); // 没有被推进到 signals_rewritten
  });
});

describe('journal 持久化写点之前丢锁', () => {
  const isJournalPoint = (n: string): boolean =>
    n.startsWith('before:') && n.includes('purge-journal');

  it(
    'journal_write_lock_lost_stops_progress:purge journal 的每一种持久化写点(tmp-remove / tmp-write / rename / 删除,各取首次与末次)之前丢 rsi 锁 → lock_lost 原样上抛;丢锁时刻之后端口不再被推进、盘上 journal 与丢锁瞬间逐字相同(失败写点没有先提交);重新拿锁续做到完成',
    async () => {
      const rec = await makeSc('pw-lk-rec-');
      const names: string[] = [];
      await runFull(rec, {
        personal: walkPort({ advances: 0 }),
        hooks: { point: (n) => void (isJournalPoint(n) && names.push(n)) },
      });
      expect(names.length, '正向前提:journal 写点足够多').toBeGreaterThan(20);
      // 预期的写点种类显式登记(不是当次运行自报了什么就测什么)
      expect([...new Set(names)].sort()).toEqual(
        [
          'before:tmp-remove:purge-journal',
          'before:tmp-write:purge-journal',
          'before:rename:purge-journal',
          'before:remove:purge-journal',
          'before:remove:purge-journal-tmp',
        ].sort(),
      );
      const picks = new Set<number>();
      for (const nm of new Set(names)) {
        picks.add(names.indexOf(nm) + 1);
        picks.add(names.lastIndexOf(nm) + 1);
      }
      expect(picks.size, '至少覆盖 5 种写点的首次与末次').toBeGreaterThanOrEqual(8);
      for (const k of [...picks].sort((a, b) => a - b)) {
        const sc = await makeSc(`pw-lk-${k}-`);
        const box: Parameters<typeof walkPort>[0] = { advances: 0 };
        let n = 0;
        let atLoss = -1;
        let atLossRaw = '';
        const jfile = path.join(sc.s.rsi, 'purge-journal.json');
        /** 正式 journal 的原始字节 + 临时文件是否存在 / 其原始字节(失败的写点既不能先提交,也不能先留下临时文件) */
        const rawState = async (): Promise<string> =>
          JSON.stringify([
            (await exists(jfile)) ? await readText(jfile) : null,
            (await exists(`${jfile}.tmp`)) ? await readText(`${jfile}.tmp`) : null,
          ]);
        const err = await runFull(sc, {
          personal: walkPort(box),
          hooks: {
            point: async (name) => {
              if (!isJournalPoint(name) || ++n !== k) return;
              atLoss = box.advances;
              atLossRaw = await rawState();
              await remove(sc.s.f.fx, path.join(sc.s.rsi, 'lock')); // 失锁:该写点的 assertHeld 抛错
            },
          },
        }).catch((e: unknown) => e);
        expect(err, `k=${k} ${names[k - 1]}`).toMatchObject({ kind: 'lock_lost' });
        expect(atLoss, `k=${k}`).toBeGreaterThanOrEqual(0);
        expect(box.advances, `k=${k}:丢锁之后端口不再被推进`).toBe(atLoss);
        // 在重新拿锁之前断言:失败的写点没有先提交,也没有先写出临时文件
        expect(await rawState(), `k=${k}`).toBe(atLossRaw);
        // 重新拿锁:从落盘的记录续做到完成(journal 删除)
        const box2: Parameters<typeof walkPort>[0] = { advances: 0 };
        await mkdirp(sc.s.f.fx, sc.s.rsi, 0o700);
        if ((await journalOf(sc)) === null) await runFull(sc, { personal: walkPort(box2) });
        else await resume(sc, { personal: walkPort(box2) });
        expect(await journalOf(sc), `k=${k}`).toBeNull();
      }
    },
    SLOW_TEST_TIMEOUT_MS * 4,
  );
});
