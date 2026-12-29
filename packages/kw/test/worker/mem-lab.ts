/**
 * 内存对象原语上的 Worker 用例台。交给 Worker 的是带写方法的完整原语:任何写调用都会记进读轨迹并抛,
 * 套件里对轨迹的逐项相等断言因此同时证明 Worker 零写。
 */
import type { ObjectStore } from '../../src/object/port.js';
import { assembleWorker } from '../../worker/index.js';
import { BUCKET, TARGET_ID } from '../object/env.js';
import { MemObjects } from '../object/mem-store.js';
import { rateDouble } from './rate-double.js';
import { PROJECT } from './world.js';
import type { ReadHook, Side, WorkerLab } from './world.js';

function traced(side: Side, inner: ObjectStore, hook: ReadHook): ObjectStore {
  const write = async (k: string): Promise<never> => {
    await hook(side, `WRITE ${k}`);
    throw new Error('worker must not write');
  };
  return {
    get: async (k) => (await hook(side, k), inner.get(k)),
    list: async (p) => (await hook(side, `list:${p}`), inner.list(p)),
    createIfAbsent: (k) => write(k),
    replaceIfMatch: (k) => write(k),
  };
}

export const memLab: WorkerLab = {
  name: 'mem',
  async fresh() {
    const objs: Record<Side, MemObjects> = { versions: new MemObjects(), auth: new MemObjects() };
    return {
      bucket: BUCKET,
      versions: objs.versions.store(),
      put: async (side, key, bytes) => objs[side].set(key, bytes),
      del: async (side, key) => {
        objs[side].objects.delete(key);
      },
      worker: (o) =>
        assembleWorker({
          versions: traced('versions', objs.versions.store(), o.hook),
          auth: traced('auth', objs.auth.store(), o.hook),
          scope: {
            project: PROJECT,
            corpusClass: o.corpusClass,
            bucket: BUCKET,
            authBucket: `${BUCKET}-auth`,
          },
          targetId: TARGET_ID,
          now: o.now,
          log: o.log,
          rate: o.rate ?? rateDouble(o.now),
        }),
    };
  },
};
