/**
 * 把一次构建的结局收成数据再断言:意外的成功 / 抛错都表现为断言失败(带实际结局),
 * 不是测试里未处理的异常。只取 `code` / `detail`,不吞掉非预期错误的消息。
 */
export type Settled<T> =
  | { ok: true; value: T }
  | { ok: false; code: string | undefined; detail: unknown; message: string };

export async function settled<T>(p: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    const x = e as { code?: string; detail?: unknown; message?: string };
    return { ok: false, code: x.code, detail: x.detail, message: String(x.message) };
  }
}

/**
 * 有界版 `settled`:在给定的事件循环轮数内(`setImmediate`,不读时钟、不睡)没有结局 → `{ pending: true }`。
 * 用于「必须立即拒绝、不得等待」的断言:挂住表现为断言失败,而不是跑满用例超时。
 */
export async function settledWithin<T>(
  p: Promise<T>,
  turns = 2000,
): Promise<Settled<T> | { pending: true }> {
  let out: Settled<T> | null = null;
  void settled(p).then((s) => (out = s));
  for (let i = 0; i < turns && out === null; i++) await new Promise<void>((r) => setImmediate(r));
  return out ?? { pending: true };
}
