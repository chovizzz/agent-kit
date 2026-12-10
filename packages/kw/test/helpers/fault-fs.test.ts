import { describe, expect, it } from 'vitest';
import {
  CrashError,
  FaultFs,
  FaultHookError,
  assertNoPendingHookErrors,
  drainHookErrors,
} from './fault-fs.js';
import { MemFs } from './mem-fs.js';

/**
 * KW1h #13:`before` 钩子是测试在特定点篡改现场的口子。钩子抛错必须按「崩溃」处理(该操作未执行、置 dead),
 * 并且错误不可被业务 catch / 清理吞掉——全局 afterEach 会让该用例变红。
 */
function setup(): { ff: FaultFs; mem: MemFs } {
  const mem = new MemFs();
  mem.mkdirp('/d');
  return { ff: new FaultFs(mem), mem };
}

describe('FaultFs before 钩子抛错', () => {
  it('包成 FaultHookError(保留 cause)、置 dead、该操作未执行;随后所有操作都是 CrashError', async () => {
    const { ff, mem } = setup();
    const boom = new Error('hook bug');
    ff.before = () => {
      throw boom;
    };
    const err = await ff.mkdir('/d/x', 0o700).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FaultHookError);
    expect((err as FaultHookError).cause).toBe(boom);
    expect(ff.dead).toBe(true);
    expect(ff.hookError).toBe(err);
    expect(mem.exists('/d/x')).toBe(false); // 未执行
    await expect(ff.mkdir('/d/y', 0o700)).rejects.toBeInstanceOf(CrashError);
    await expect(ff.lstat('/d')).rejects.toBeInstanceOf(CrashError);
    expect(drainHookErrors()).toHaveLength(1); // 清掉,免得全局 afterEach 把本用例判红
  });

  it('异步钩子 reject 同样处理', async () => {
    const { ff } = setup();
    ff.before = async () => {
      throw new Error('async hook bug');
    };
    await expect(ff.mkdir('/d/x', 0o700)).rejects.toBeInstanceOf(FaultHookError);
    expect(ff.dead).toBe(true);
    drainHookErrors();
  });

  it('业务代码吞掉第一次错误也没用:assertNoHookError / 全局检查仍然报红', async () => {
    const { ff } = setup();
    ff.before = () => {
      throw new Error('swallowed');
    };
    await ff.mkdir('/d/x', 0o700).catch(() => undefined); // 业务 catch 吞掉
    expect(() => assertNoPendingHookErrors()).toThrow(/hook/i); // 全局 afterEach 调的就是它(同时清空待查表)
    expect(() => assertNoPendingHookErrors()).not.toThrow();
    expect(() => ff.assertNoHookError()).toThrow(FaultHookError); // 实例上仍可查
  });

  it('对照:钩子正常返回 -> 操作照常执行,无残留错误', async () => {
    const { ff, mem } = setup();
    let seen = 0;
    ff.before = () => {
      seen++;
    };
    await ff.mkdir('/d/x', 0o700);
    expect(seen).toBe(1);
    expect(mem.exists('/d/x')).toBe(true);
    expect(ff.dead).toBe(false);
    expect(() => ff.assertNoHookError()).not.toThrow();
    expect(() => assertNoPendingHookErrors()).not.toThrow();
  });

  it('钩子只对变更类操作触发(读不触发,读间隙注入需另设)', async () => {
    const { ff } = setup();
    let seen = 0;
    ff.before = () => {
      seen++;
    };
    await ff.lstat('/d');
    expect(seen).toBe(0);
  });
});
