/**
 * 把 promise 的结局收成纯数据(只含字符串 / 布尔),再用断言比较:
 * 该拒绝而兑现、或抛了别的错,都红在 AssertionError 上,而不是 rejects 包装错误或原始异常。
 */
export const outcome = (p: Promise<unknown>) =>
  p.then(
    () => ({ ok: true as const, code: undefined, reason: undefined }),
    (e: unknown) => {
      const x = e as { code?: string; detail?: { reason?: string } };
      return { ok: false as const, code: x.code, reason: x.detail?.reason };
    },
  );
