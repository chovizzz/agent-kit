import fc from 'fast-check';
import { expect } from 'vitest';

/** 失败样本抛出的错误摘成一行(名字 + 消息,截到 2000 字符),只为日志定位;不参与判定。 */
function errorLine(e: unknown): string {
  if (e === null || e === undefined) return '';
  const s = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return s.length > 2000 ? `${s.slice(0, 2000)}…` : s;
}

/**
 * 属性断言的「断言形态」版本:与 `fc.assert` 同一判据(任一样本失败即整体失败),但失败时抛的是 vitest 的断言错误,
 * 不是 fast-check 自己的普通 Error——变异判定器靠错误类型区分「目标断言红了」与「用例自己出错」。
 * 失败信息含反例与该反例抛出的错误摘要(本仓库属性的输入都是合成数据)。
 */
export async function holds<T>(
  prop: fc.IAsyncProperty<T> | fc.IProperty<T>,
  params?: fc.Parameters<T>,
): Promise<void> {
  const r = await fc.check(prop as fc.IAsyncProperty<T>, params);
  expect(
    r.failed,
    r.failed
      ? `counterexample: ${fc.stringify(r.counterexample)}; error: ${errorLine(r.errorInstance)}`
      : '',
  ).toBe(false);
}
