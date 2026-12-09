/**
 * 断网断言(ROADMAP 1a 放行线 5):测试进程里 net / http / https / dns / child_process(以及 fetch)被打桩为抛错,
 * 整套测试仍须全绿——证明库不依赖任何网络或子进程。打桩在每个测试 worker 启动时安装(实现见 offline-stub.mjs,
 * 真子进程用 `--import offline-preload.mjs` 加载同一份桩)。
 */
import childProcess from 'node:child_process';
import { installOfflineStubs, OFFLINE_MESSAGE } from './offline-stub.mjs';

export { OFFLINE_MESSAGE };

// 真子进程用例(T6.3 / T7.5)的唯一口子:桩装上之前留存原始 spawn,只经 test/helpers/real-process.ts 取用(src/** 够不到,见 offline.test.ts 负例)。
(globalThis as Record<symbol, unknown>)[Symbol.for('kw.test.realSpawn')] = childProcess.spawn;

installOfflineStubs();
