/**
 * D3a 真 git:各写点丢锁 → `RsiLockError(lock_lost)` 原样上抛,该写点不执行,后续不推进(验收 1:丢锁用例)。
 * 与 `recheck=false` / `lock_busy` / 崩溃注入是不同的失败场景:丢锁绝不能被降级成 stay(否则引擎会把「已无权写」当成可重试的暂态)。
 * 丢锁点:CAS(`beforeRefUpdate` 钩子里丢,CAS 前最后一次复核)/ R5(第 2 轮清理前)/ R7(finalize 收到两把真句柄、finalize 内丢锁)。
 * 不让锁从 `advance` 起点就丢:入口 `openPersonalRepo` 的断言会先拦住,证明不了写点自己的复核。
 */
import { describe, expect, it } from 'vitest';
import type { PersonalPurgeRecord } from '../../../src/contracts/rsi.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { git, makeWorld, slowTests, type World } from '../personal/repo-helpers.js';
import {
  BAD_RUN,
  drive,
  objectExists,
  realPort,
  refsOf,
  seedHistory,
  tipOf,
  userCommit,
  X,
} from './git-fixture.js';
import { lossyPort, newSwitch, stepLossy } from './lock-fixture.js';

slowTests();

const LOST = { code: 'RSI_LOCK', kind: 'lock_lost' } as const;

async function worldAt(
  prefix: string,
  until: PersonalPurgeRecord['state'],
): Promise<{ w: World; rec: PersonalPurgeRecord }> {
  const w = await makeWorld(prefix);
  await seedHistory(w);
  const d = await drive(realPort(w), null, [BAD_RUN], until);
  if (d.rec?.state !== until) throw new Error(`夹具:应停在 ${until}`);
  return { w, rec: d.rec };
}

type Which = 'rsi' | 'personal';

async function casLost(which: Which): Promise<void> {
  const { w, rec } = await worldAt(`ll-cas-${which}-`, 'planned_rewrite');
  const sw = newSwitch();
  const tip = tipOf(w);
  const refs = refsOf(w);
  await expect(
    stepLossy(lossyPort(w, sw), rec, sw, {
      recheck: async () => {
        sw[which] = true; // 钩子是 async 现读:它返回之后、update-ref 之前必须再复核
        return true;
      },
    }),
  ).rejects.toMatchObject(LOST);
  expect(tipOf(w)).toBe(tip);
  expect(refsOf(w)).toBe(refs);
}

async function r5Lost(which: Which): Promise<void> {
  const { w, rec } = await worldAt(`ll-r5-${which}-`, 'rewritten');
  const sw = newSwitch();
  let probe = '';
  const port = lossyPort(w, sw, {
    info: () => {
      if (probe !== '') return;
      const empty = git(w, ['hash-object', '-w', '-t', 'tree', '--stdin'], { input: '' });
      probe = git(w, ['commit-tree', empty, '-m', 'probe']);
      userCommit(w, 'rules/after.md', 'after\n', 'after'); // 后代提交:快照变化 → 第 2 轮
      sw[which] = true;
    },
  });
  await expect(stepLossy(port, rec, sw)).rejects.toMatchObject(LOST);
  expect(probe).not.toBe('');
  expect(objectExists(w, probe), '第 2 轮清理没有执行(悬空对象还在)').toBe(true);
  const entries = git(w, ['reflog', 'show', '--no-abbrev', 'refs/heads/rsi'])
    .split('\n')
    .filter((x) => x !== '');
  expect(entries.length, '后代提交的 reflog 条目还在').toBeGreaterThan(0);
}

describe('CAS 写点丢锁', () => {
  it('cas_lock_lost_rsi:CAS 前钩子执行期间丢 rsi 锁 → lock_lost 原样上抛(不是 stay),引用不动', () =>
    casLost('rsi'));
  it('cas_lock_lost_personal:CAS 前钩子执行期间丢 personal 锁 → lock_lost 原样上抛(不是 stay),引用不动', () =>
    casLost('personal'));
});

describe('R5 写点丢锁(重试轮)', () => {
  it('r5_lock_lost_rsi:第 1 轮之后丢 rsi 锁、快照变化进入第 2 轮 → 第 2 轮清理之前 lock_lost 上抛,不再 expire / prune', () =>
    r5Lost('rsi'));
  it('r5_lock_lost_personal:第 1 轮之后丢 personal 锁、快照变化进入第 2 轮 → 第 2 轮清理之前 lock_lost 上抛,不再 expire / prune', () =>
    r5Lost('personal'));
});

describe('R7 写点丢锁', () => {
  it('finalize_receives_both_real_handles:端口把两把真句柄交给 finalize(personal 句柄的 assertHeld 受同一把锁约束)', async () => {
    const { w, rec } = await worldAt('ll-r7-held-', 'verified');
    const sw = newSwitch();
    type H = { assertHeld(): Promise<void> };
    const box: { held?: { rsi: H; personal: H } } = {};
    const port = lossyPort(w, sw, {
      cleanup: {
        finalize: async (_ids, held) => {
          box.held = held;
          await held.personal.assertHeld();
          await held.rsi.assertHeld();
          return 'done';
        },
      },
    });
    const out = await stepLossy(port, rec, sw);
    expect(out.kind).toBe('edge');
    const held = box.held;
    if (held === undefined) throw new Error('finalize 应被调用');
    sw.personal = true;
    await expect(held.personal.assertHeld()).rejects.toMatchObject(LOST);
    sw.personal = false;
    sw.rsi = true;
    await expect(held.rsi.assertHeld()).rejects.toMatchObject(LOST);
  });

  it('finalize_lock_lost_propagates:finalize 内丢锁 → 原样上抛(不是 stay),不进 cleaned,历史不动', async () => {
    const { w, rec } = await worldAt('ll-r7-lost-', 'verified');
    const sw = newSwitch();
    const refs = refsOf(w);
    const port = lossyPort(w, sw, {
      cleanup: {
        finalize: async () => {
          throw new RsiLockError('lock_lost');
        },
      },
    });
    await expect(stepLossy(port, rec, sw)).rejects.toMatchObject(LOST);
    expect(refsOf(w)).toBe(refs);
    expect(git(w, ['ls-tree', '-r', '--name-only', 'refs/heads/rsi']).includes(X)).toBe(false);
  });
});
