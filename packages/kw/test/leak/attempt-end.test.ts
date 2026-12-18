import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createAttemptEnd, type AttemptEndDeps } from '../../src/leakscan/attempt-end.js';
import { CHANNELS, type ChannelId } from '../../src/leakscan/types.js';
import { sha256Hex } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { settled } from '../helpers/settled.js';
import { LOCAL_ROOTS, REMOTE_ROOTS, synth } from './env.js';
import { idsOf, makeWorld, reasonOf, rootsOf, RUN, seal, passedOf, sealDirOf } from './seal-env.js';

/** 异常里带的独有标记:任何输出里都不得出现。 */
const MARK = `kwmark${synth('attempt-end', 12)}`;

class FakeSession {
  alive = false;
  calls = 0;
  throwOn = false;
  /** 第 n 次调用起返回 true(0 = 不启用)。 */
  aliveFromCall = 0;
  /** 每次调用在返回之前执行(模拟「检查进行中」发生的事)。 */
  hook: (() => Promise<void>) | null = null;
  groupAlive = async (): Promise<boolean> => {
    this.calls++;
    await this.hook?.();
    if (this.throwOn) throw new Error(MARK);
    return this.alive || (this.aliveFromCall > 0 && this.calls >= this.aliveFromCall);
  };
}
class FakeWatch {
  fired = false;
  same = true;
  /** `unchanged()` 执行期间触发(事件在枚举期间到达)。 */
  fireDuringUnchanged = false;
  unchangedCalls = 0;
  /** `triggered()` 的第 n 次调用起返回 true(0 = 不启用):模拟「封存过程中」才到达的事件。 */
  firedFromTriggeredCall = 0;
  triggeredCalls = 0;
  triggered = (): boolean => {
    this.triggeredCalls++;
    return (
      this.fired ||
      (this.firedFromTriggeredCall > 0 && this.triggeredCalls >= this.firedFromTriggeredCall)
    );
  };
  unchanged = async (): Promise<boolean> => {
    this.unchangedCalls++;
    if (this.fireDuringUnchanged) this.fired = true;
    return this.same;
  };
}

function kit(o: Partial<AttemptEndDeps> = {}) {
  const session = new FakeSession();
  const watch = new FakeWatch();
  const deps: AttemptEndDeps = {
    run_location: 'local',
    run_id: RUN,
    roots: { ...LOCAL_ROOTS },
    session,
    watch,
    ids: idsOf(77),
    ...o,
  };
  return { session, watch, deps, ae: createAttemptEnd(deps) };
}
const fails = async (p: Promise<unknown>): Promise<string | undefined> =>
  reasonOf(await settled(p));

describe('真实 AttemptEndPort:签发', () => {
  it('hold:证明含全部 10 个适用频道(含 tool_worktree),根摘要 = sha256(根路径),attempt_id 为 32 位十六进制,对象冻结', async () => {
    const { ae } = kit();
    const lease = await ae.port.hold(RUN);
    const p = lease.proof;
    expect(p.run_id).toBe(RUN);
    expect(p.ended).toBe(true);
    expect(p.attempt_id).toMatch(/^[0-9a-f]{32}$/);
    const local = CHANNELS.filter((c) => c.local).map((c) => c.id);
    expect(local).toHaveLength(10);
    expect(p.surfaces.map((s) => s.channel_id)).toEqual(local);
    for (const s of p.surfaces)
      expect(s.root_sha256, s.channel_id).toBe(
        sha256Hex(LOCAL_ROOTS[s.channel_id as keyof typeof LOCAL_ROOTS]),
      );
    expect(Object.isFrozen(p) && Object.isFrozen(p.surfaces)).toBe(true);
    expect(await lease.stillHeld()).toBe(true);
  });

  it('⑧ 会话未结束(进程组仍有成员)时 hold 抛 attempt_not_ended;结束后同一对象可再取(失败不留残余状态)', async () => {
    const { ae, session } = kit();
    session.alive = true;
    expect(await fails(ae.port.hold(RUN))).toBe('attempt_not_ended');
    session.alive = false;
    await expect(ae.port.hold(RUN)).resolves.toBeDefined();
  });

  it('⑧ 会话未结束时拒绝发生在见证检查之前:工作树见证没被问过(不是被后面的检查碰巧挡下)', async () => {
    const k = kit();
    k.session.alive = true;
    expect(await fails(k.ae.port.hold(RUN))).toBe('attempt_not_ended');
    expect([k.watch.triggeredCalls, k.watch.unchangedCalls]).toEqual([0, 0]);
  });

  it('run_id 不符 / 见证已触发 / 工作树与基准不同 / 枚举期间又被触发 -> attempt_not_ended', async () => {
    expect(await fails(kit().ae.port.hold('other-run'))).toBe('attempt_not_ended');
    const a = kit();
    a.watch.fired = true;
    expect(await fails(a.ae.port.hold(RUN))).toBe('attempt_not_ended');
    expect(a.watch.unchangedCalls).toBe(0);
    const b = kit();
    b.watch.same = false;
    expect(await fails(b.ae.port.hold(RUN))).toBe('attempt_not_ended');
    const c = kit();
    c.watch.fireDuringUnchanged = true;
    expect(await fails(c.ae.port.hold(RUN))).toBe('attempt_not_ended');
  });

  it('attempt_id 来源不是 32 位十六进制 -> 拒', async () => {
    for (const bad of ['', 'xyz', 'A'.repeat(32), 'a'.repeat(31), 7 as unknown as string]) {
      const { ae } = kit({ ids: { next: () => bad } });
      expect(await fails(ae.port.hold(RUN)), String(bad)).toBe('attempt_not_ended');
    }
  });

  it('端口 / 见证抛出的值不传播:只有封闭 reason,无标记、无 cause', async () => {
    const { ae, session } = kit();
    session.throwOn = true;
    const r = await settled(ae.port.hold(RUN));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('E_LEAK_SCAN_FAILED');
    expect(JSON.stringify({ d: r.detail, m: r.message })).not.toContain(MARK);
    const t = kit();
    const lease = await t.ae.port.hold(RUN);
    t.session.throwOn = true;
    expect(await lease.stillHeld()).toBe(false);
  });
});

describe('真实 AttemptEndPort:租约', () => {
  it('stillHeld = 状态位未释放 ∧ 见证未触发 ∧ 进程组仍不存在:三者缺一即 false;release 后恒 false', async () => {
    const a = kit();
    const la = await a.ae.port.hold(RUN);
    expect(await la.stillHeld()).toBe(true);
    a.watch.fired = true;
    expect(await la.stillHeld()).toBe(false);

    const b = kit();
    const lb = await b.ae.port.hold(RUN);
    b.session.alive = true;
    expect(await lb.stillHeld()).toBe(false);

    const c = kit();
    const lc = await c.ae.port.hold(RUN);
    await lc.release();
    expect(await lc.stillHeld()).toBe(false);
    await lc.release(); // 幂等
  });

  it('stillHeld 检查进行中被 release:返回 false(状态位在检查之后还要再看一次)', async () => {
    const { ae, session } = kit();
    const lease = await ae.port.hold(RUN);
    session.hook = (): Promise<void> => lease.release();
    expect(await lease.stillHeld()).toBe(false);
  });

  it('单租约:并发的第二次 hold 被拒;释放之后不能再取', async () => {
    const { ae } = kit();
    const rs = await Promise.all([settled(ae.port.hold(RUN)), settled(ae.port.hold(RUN))]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    const lease = rs.find((r) => r.ok);
    if (lease === undefined || !lease.ok) throw new Error('no lease');
    await lease.value.release();
    expect(await fails(ae.port.hold(RUN))).toBe('attempt_not_ended');
  });

  it('assertNoLease:持有期间抛(release 之前不得再启动子进程);未取 / 取败 / 已释放时不抛', async () => {
    const { ae, session } = kit();
    expect(() => ae.assertNoLease()).not.toThrow();
    session.alive = true;
    await fails(ae.port.hold(RUN));
    expect(() => ae.assertNoLease()).not.toThrow();
    session.alive = false;
    const lease = await ae.port.hold(RUN);
    expect(() => ae.assertNoLease()).toThrow();
    await lease.release();
    expect(() => ae.assertNoLease()).not.toThrow();
  });

  it('构造期校验:remote -> unsupported_location;根集合多 / 少 / 非规范路径;run_id 形状', () => {
    const reasonSync = (f: () => unknown): string | undefined => {
      try {
        f();
        return undefined;
      } catch (e) {
        return (e as { detail?: { reason?: string } }).detail?.reason;
      }
    };
    expect(
      reasonSync(() => kit({ run_location: 'remote', roots: { ...LOCAL_ROOTS, ...REMOTE_ROOTS } })),
    ).toBe('unsupported_location');
    const { tool_worktree: _drop, ...fewer } = LOCAL_ROOTS;
    void _drop;
    expect(reasonSync(() => kit({ roots: fewer }))).toBe('coverage_mismatch');
    expect(reasonSync(() => kit({ roots: { ...LOCAL_ROOTS, ...REMOTE_ROOTS } }))).toBe(
      'coverage_mismatch',
    );
    expect(reasonSync(() => kit({ roots: { ...LOCAL_ROOTS, logs: 'relative/logs' } }))).toBe(
      'surface_missing',
    );
    expect(reasonSync(() => kit({ roots: { ...LOCAL_ROOTS, logs: '/a/../b' } }))).toBe(
      'surface_missing',
    );
    expect(reasonSync(() => kit({ run_id: 'Bad_Id' }))).toBe('internal');
    expect(reasonSync(() => kit())).toBeUndefined();
  });
});

describe('真实 AttemptEndPort 与 sealRun 联动', () => {
  const aeOf = (
    roots: Partial<Record<ChannelId, string>>,
    session: FakeSession,
    watch: FakeWatch,
  ) =>
    createAttemptEnd({ run_location: 'local', run_id: RUN, roots, session, watch, ids: idsOf(91) });

  it('干净且见证安静 -> 封存通过;租约已释放(assertNoLease 不抛)', async () => {
    const fs = makeWorld();
    const ae = aeOf(rootsOf('local'), new FakeSession(), new FakeWatch());
    const { r } = await seal(fs, { attemptEnd: ae.port });
    passedOf(r);
    expect(() => ae.assertNoLease()).not.toThrow();
  });

  it('⑥ 工作树见证在 hold 之前已触发 -> 封存不 PASS(attempt_not_ended),控制目录里没有任何记录', async () => {
    const fs = makeWorld();
    const w = new FakeWatch();
    w.fired = true;
    const { r } = await seal(fs, { attemptEnd: aeOf(rootsOf('local'), new FakeSession(), w).port });
    expect(reasonOf(r)).toBe('attempt_not_ended');
    expect(fs.names('/ctrl')).toEqual([]);
  });

  it('⑥ 工作树与启动前基准不同(前后比较)-> 封存不 PASS', async () => {
    const fs = makeWorld();
    const w = new FakeWatch();
    w.same = false;
    const { r } = await seal(fs, { attemptEnd: aeOf(rootsOf('local'), new FakeSession(), w).port });
    expect(reasonOf(r)).toBe('attempt_not_ended');
  });

  it('⑥ 工作树见证在封存过程中(hold 之后的租约检查)才触发 -> stillHeld 为 false -> 不 PASS,无 pass.json', async () => {
    const fs = makeWorld();
    const watch = new FakeWatch();
    watch.firedFromTriggeredCall = 3; // hold 内问两次(均安静);第 3 次 = 封存过程中的第一次租约检查
    const { r } = await seal(fs, {
      attemptEnd: aeOf(rootsOf('local'), new FakeSession(), watch).port,
    });
    expect(reasonOf(r)).toBe('attempt_not_ended');
    expect(watch.triggeredCalls).toBeGreaterThanOrEqual(3);
    expect(fs.names(sealDirOf(1))).not.toContain('pass.json');
  });

  it('⑧ 进程组在封存过程中(link 之前)又出现 -> stillHeld 为 false -> 不 PASS,无 pass.json', async () => {
    const fs = makeWorld();
    const session = new FakeSession();
    session.aliveFromCall = 2; // 第 1 次是 hold;之后任何一次租约检查都看到「进程组又出现了」
    const { r } = await seal(fs, {
      attemptEnd: aeOf(rootsOf('local'), session, new FakeWatch()).port,
    });
    expect(reasonOf(r)).toBe('attempt_not_ended');
    expect(fs.names(sealDirOf(1))).not.toContain('pass.json');
  });

  it('属性:hold 成功当且仅当 会话已结束 ∧ 见证安静 ∧ 工作树未变(其余任意组合都被拒)', async () => {
    await holds(
      fc.asyncProperty(fc.boolean(), fc.boolean(), fc.boolean(), async (alive, fired, same) => {
        const { ae, session, watch } = kit();
        session.alive = alive;
        watch.fired = fired;
        watch.same = same;
        const r = await settled(ae.port.hold(RUN));
        expect(r.ok).toBe(!alive && !fired && same);
      }),
    );
  });
});
