/**
 * 私有个人层在 HOME 下的固定相对路径(叶子模块:只有常量,不 import 任何写出口)。
 * `home-state.ts` 再导出;purge 引擎的缺省 fs 探测(`lstat <repoDir>/.git`)只依赖本文件,所以 `worker.ts` / `tick.ts` 的闭包里没有 home-fs。
 */

/** 私有仓库(HOME 相对) */
export const PERSONAL_REPO_REL = '.local/share/agent-kit/personal';
/** HOME 侧个人层状态目录(HOME 相对) */
export const PERSONAL_STATE_REL = '.local/state/agent-kit/rsi-personal';
