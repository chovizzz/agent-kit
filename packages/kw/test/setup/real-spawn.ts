import childProcess from 'node:child_process';

/**
 * 原始 child_process.spawn,只经本模块的**导出**取用(KW1h #14:不再放进 globalThis 的共享槽)。
 * 必须先于 `installOfflineStubs()` 求值——test/setup/offline.ts 在安装桩之前 import 本模块。
 * 只有 test/helpers/real-process.ts(真子进程用例)与 test/setup/offline.ts 允许 import 它;
 * src/** 引用 test/** 会被隔离闸(test/helpers/deps.ts isolationViolationsOf)拒绝。
 * 注意:这是 lint 级依赖门,不是运行时沙箱。
 */
export const realSpawn: typeof childProcess.spawn = childProcess.spawn;
