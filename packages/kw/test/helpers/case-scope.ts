/**
 * 用例超时后 vitest 只判它失败,异步用例体仍在跑。harness 的 `create` 会关掉「上一个 bench」,
 * 被放弃的用例体再建 bench 就会关掉后一条用例正在用的会话与目录。这里在用例的 signal 中止后拒绝建 bench。
 */
export function scopedCreate<T>(create: () => Promise<T>, signal: AbortSignal): () => Promise<T> {
  return async () => {
    // MUTATION-ANCHOR: M-CONF-ABANDONED
    signal.throwIfAborted();
    const made = await create();
    signal.throwIfAborted();
    return made;
  };
}
