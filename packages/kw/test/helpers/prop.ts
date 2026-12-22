import fc from 'fast-check';
import { expect } from 'vitest';

/**
 * 属性断言的「断言形态」版本:与 `fc.assert` 同一判据(任一样本失败即整体失败),但失败时抛的是 vitest 的断言错误,
 * 不是 fast-check 自己的普通 Error——变异判定器靠错误类型区分「目标断言红了」与「用例自己出错」。
 * 失败信息只含反例(本仓库属性的输入都是合成数据)。
 */
export async function holds<T>(
  prop: fc.IAsyncProperty<T> | fc.IProperty<T>,
  params?: fc.Parameters<T>,
): Promise<void> {
  const r = await fc.check(prop as fc.IAsyncProperty<T>, params);
  if (r.failed) {
    const e = r.errorInstance as {
      code?: unknown;
      detail?: unknown;
      message?: unknown;
      stack?: unknown;
    };
    console.log(
      'ZZDIAG prop',
      JSON.stringify({
        code: e?.code,
        detail: e?.detail,
        message: String(e?.message).slice(0, 2000),
        stack: String(e?.stack).split('\n').slice(0, 12),
      }),
      fc.stringify(r.counterexample),
    );
  }
  expect(r.failed, r.failed ? `counterexample: ${fc.stringify(r.counterexample)}` : '').toBe(false);
}
