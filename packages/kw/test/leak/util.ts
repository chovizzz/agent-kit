import { KwError } from '../../src/ports/errors.js';

/** 取一次同步调用抛出的值(不抛则 undefined);测试断言它,而不是让被测函数在用例里直接抛。 */
export function caught(fn: () => unknown): unknown {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e;
  }
}

/** 失败的封闭形状:E_LEAK_SCAN_FAILED + 只有 reason 一个键。 */
export function failShape(e: unknown): {
  code: string;
  keys: string[];
  reason: unknown;
  message: string;
} {
  const x = e as KwError;
  return {
    code: String(x?.code),
    keys: Object.keys(x?.detail ?? {}),
    reason: x?.detail?.['reason'],
    message: String(x?.message),
  };
}
export const failOf = (reason: string) => ({
  code: 'E_LEAK_SCAN_FAILED',
  keys: ['reason'],
  reason,
  message: 'E_LEAK_SCAN_FAILED',
});
