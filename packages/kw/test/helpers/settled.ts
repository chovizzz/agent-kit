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
