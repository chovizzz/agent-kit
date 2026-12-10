/**
 * B2 / D3f:`HoldFacts`:没有数据源的码(apply_failed / budget_high_legacy)恒视为仍成立(拒绝解除);仓库检视读不出 = 仍成立;检视合法才不成立(正向对照);
 * `gate_internal` 只在探针明确 `{ok:true}` 时才不成立(W0-41),其余一律仍成立并带封闭探针码。
 */
import { describe, expect, it } from 'vitest';
import { HOLDS_WITHOUT_SOURCE, makeHoldFacts } from '../../../src/rsi/personal/hold-facts.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { PersonalLockLost } from '../../../src/rsi/personal/stage/errors.js';
import { isLockish, type ProbeResult } from '../../../src/rsi/personal/gate-probe.js';

const OK: () => Promise<ProbeResult> = async () => ({ ok: true });

describe('HoldFacts', () => {
  it('没有数据源的两个码恒在快照里;仓库合法且探针 ok 时 personal_repo_invalid / gate_internal 都不在', async () => {
    const s = await makeHoldFacts({ repoInvalid: async () => false, gateProbe: OK }).snapshot();
    expect([...s.holds].sort()).toEqual([...HOLDS_WITHOUT_SOURCE].sort());
    expect([...HOLDS_WITHOUT_SOURCE].sort()).toEqual(['apply_failed', 'budget_high_legacy']);
    expect(s.holds.has('personal_repo_invalid')).toBe(false);
    expect(s.holds.has('gate_internal')).toBe(false);
    expect(s.why.size).toBe(0);
  });
  it('仓库 invalid / 检视抛错 → personal_repo_invalid 仍成立', async () => {
    expect(
      (await makeHoldFacts({ repoInvalid: async () => true, gateProbe: OK }).snapshot()).holds.has(
        'personal_repo_invalid',
      ),
    ).toBe(true);
    const thrower = makeHoldFacts({
      repoInvalid: async () => {
        throw new Error('io');
      },
      gateProbe: OK,
    });
    expect((await thrower.snapshot()).holds.has('personal_repo_invalid')).toBe(true);
  });
  it('gate_internal:探针 {ok:false,code} → 仍成立且 why = 该码;未知码 / 畸形返回 / 抛错 → 仍成立,why = probe_error', async () => {
    const mk = (gateProbe: () => Promise<unknown>) =>
      makeHoldFacts({
        repoInvalid: async () => false,
        gateProbe: gateProbe as () => Promise<ProbeResult>,
      }).snapshot();
    const a = await mk(async () => ({ ok: false, code: 'kit_rows' }));
    expect(a.holds.has('gate_internal')).toBe(true);
    expect(a.why.get('gate_internal')).toBe('kit_rows');
    for (const bad of [
      async () => ({ ok: false, code: '/home/x/secret path' }),
      async () => undefined,
      async () => null,
      async () => 'ok',
      async () => ({ ok: 'yes' }),
      async () => ({}),
      async () => {
        throw new Error('boom /abs/path');
      },
      async () => {
        throw 'str';
      },
    ]) {
      const s = await mk(bad);
      expect(s.holds.has('gate_internal')).toBe(true);
      expect(s.why.get('gate_internal')).toBe('probe_error');
    }
  });
  it('失锁类错误原样上抛(不折成「仍成立」)', async () => {
    await expect(
      makeHoldFacts({
        repoInvalid: async () => false,
        gateProbe: async () => {
          throw new RsiLockError('lock_lost');
        },
      }).snapshot(),
    ).rejects.toBeInstanceOf(RsiLockError);
  });
});

const LOCKISH: readonly (readonly [string, () => unknown])[] = [
  ['RsiLockError(locked)', () => new RsiLockError('locked')],
  ['RsiLockError(locked_over_ttl)', () => new RsiLockError('locked_over_ttl')],
  ['RsiLockError(lock_lost)', () => new RsiLockError('lock_lost')],
  ['RsiLockError(state_dir_unsafe)', () => new RsiLockError('state_dir_unsafe')],
  ['RsiLockError(write_denied)', () => new RsiLockError('write_denied')],
  ['RsiLockError(internal)', () => new RsiLockError('internal')],
  ['PersonalLockLost', () => new PersonalLockLost()],
];
const NOT_LOCKISH: readonly (readonly [string, unknown])[] = [
  ['普通 Error', new Error('x')],
  ['带别的 code 的对象', { code: 'OTHER' }],
  ['null', null],
  ['字符串', 'PERSONAL_LOCK_LOST'],
];

describe('失锁类判定(isLockish)逐类:任一类被吞 = 把「锁丢了」误报成可解除 / 仍成立', () => {
  it.each(LOCKISH)('%s 是失锁类;repoInvalid 与 gateProbe 两处都原样上抛', async (_n, mk) => {
    expect(isLockish(mk())).toBe(true);
    const e = mk();
    await expect(
      makeHoldFacts({
        repoInvalid: async () => {
          throw e;
        },
        gateProbe: OK,
      }).snapshot(),
    ).rejects.toBe(e);
    const e2 = mk();
    await expect(
      makeHoldFacts({
        repoInvalid: async () => false,
        gateProbe: async () => {
          throw e2;
        },
      }).snapshot(),
    ).rejects.toBe(e2);
  });
  it.each(NOT_LOCKISH)(
    '%s 不是失锁类:repoInvalid 抛它 → 折成 personal_repo_invalid 仍成立(不上抛)',
    async (_n, v) => {
      expect(isLockish(v)).toBe(false);
      const s = await makeHoldFacts({
        repoInvalid: async () => {
          throw v;
        },
        gateProbe: OK,
      }).snapshot();
      expect(s.holds.has('personal_repo_invalid')).toBe(true);
    },
  );
});
