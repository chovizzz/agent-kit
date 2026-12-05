/**
 * 测试夹具专用:在给定 umask 下跑一段异步逻辑,结束(含抛错)一定还原。
 * 为什么需要:D3b 要验证 `git init` / 提交 / gc 在 umask 077 / 022 / 0277 下 `.git` 仍收紧到 0700;umask 是进程级属性,
 * 而 eslint 禁止测试直接碰 `process.umask`(环境类入口只经 src/io/paths.ts)。这里不放宽任何产品守卫;被测代码仍只走产品出口。
 * eslint 对本文件单独放开 process 的环境类成员(见 eslint.config.js,与 raw-links.ts 同一先例);测试里不得用它做别的事。
 * 注意:进程级、非并发安全——只用于同文件内串行用例(vitest 同文件用例默认串行)。
 */
export async function underUmask<T>(mask: number, fn: () => Promise<T>): Promise<T> {
  const prev = process.umask(mask);
  try {
    return await fn();
  } finally {
    process.umask(prev);
  }
}
