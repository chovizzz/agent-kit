/**
 * KW6 §20.2 / §20.6 `object-real`:对象原语 P1–P5 与权限矩阵拒绝项在真 R2 上(与 object-fake 同一份用例,
 * `test/object/primitives.ts`)。只在 `vitest.object-real.config.ts` 里跑(缺省配置的离线桩会挡住真网络)。
 *
 * 开关与凭证见 `env.ts`:未开启 -> 整套跳过、零请求;开启而变量缺一 -> 本文件加载即失败。
 * 只用两个测试桶,键全部在本次运行的命名空间下;结束时删掉本次写下的全部对象并复核为空,另清理 24 小时前崩溃留下的
 * 旧命名空间(只在 `itest/` 下)。只写合成内容。
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { describeObjectPrimitives } from '../object/primitives.js';
import { prefixedStore, readObjectRealEnv, runNamespace, staleNamespaces } from './env.js';
import type { ObjectRealOn } from './env.js';
import { realWorld } from './world.js';
import type { RealWorld } from './world.js';

const env = readObjectRealEnv(process.env);

const DAY_MS = 24 * 60 * 60 * 1000;

/** 有界并发。 */
async function pool(n: number, jobs: ReadonlyArray<() => Promise<void>>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) await (jobs[next++] as () => Promise<void>)();
    }),
  );
}

/** 删掉两桶里 `prefix` 下的全部键;返回删不掉的个数(授权桶上本不该有任何键,有就说明越权写已发生)。 */
async function sweep(w: RealWorld, cfg: ObjectRealOn, prefix: string): Promise<number> {
  let failed = 0;
  for (const bucket of [cfg.bucket, cfg.authBucket]) {
    // 授权桶用查询端凭证列举(发布者无权读它)
    const lister = w.storeOf(bucket, bucket === cfg.bucket ? cfg.publish : cfg.read);
    const keys = await lister.list(prefix);
    await pool(
      16,
      keys.map((k) => async () => {
        // 发布者删不掉(授权桶上本就无权)时再用查询端凭证试一次:残留只可能来自越权写成功的那份凭证
        let status = await w.remove(bucket, cfg.publish, k);
        if (status !== 204 && status !== 404) status = await w.remove(bucket, cfg.read, k);
        if (status !== 204 && status !== 404) failed++;
      }),
    );
    failed += (await lister.list(prefix)).length;
  }
  return failed;
}

if (env.kind === 'off') {
  describe.skip('object-real(KW_OBJ_REAL 未开启:整套跳过,零请求)', () => {
    it('对象原语 P1–P5 与权限矩阵', () => undefined);
  });
} else {
  const cfg = env;
  const w = realWorld(cfg);
  const ns = runNamespace(new Date(), randomBytes(4).toString('hex'));
  let spaces = 0;

  beforeAll(async () => {
    const old = staleNamespaces(
      await w.storeOf(cfg.bucket, cfg.publish).list('itest/'),
      new Date(),
      DAY_MS,
    );
    let failed = 0;
    for (const p of old) failed += await sweep(w, cfg, p);
    if (failed > 0) throw new Error(`object-real: stale cleanup left ${failed} keys`);
  }, 600_000);

  afterAll(async () => {
    const left = await sweep(w, cfg, ns);
    if (left > 0) throw new Error(`object-real: cleanup left ${left} keys`);
  }, 600_000);

  describeObjectPrimitives({
    name: 'object-real',
    timeoutMs: 300_000,
    async space() {
      const sp = `${ns}${++spaces}/`;
      const on = (bucket: string, pair: typeof cfg.publish, send?: typeof w.tightSend) =>
        prefixedStore(w.storeOf(bucket, pair, send), sp);
      return {
        store: prefixedStore(w.publisherVersions(), sp),
        real: {
          badValue: on(cfg.bucket, { id: cfg.publish.id, value: `${cfg.publish.value}x` }),
          badId: on(cfg.bucket, { id: `${cfg.publish.id}0`, value: cfg.publish.value }),
          tight: on(cfg.bucket, cfg.publish, w.tightSend),
          readerVersions: on(cfg.bucket, cfg.read),
          publisherAuth: on(cfg.authBucket, cfg.publish),
          readerAuth: on(cfg.authBucket, cfg.read),
          readerDelete: (key) => w.remove(cfg.bucket, cfg.read, `${sp}${key}`),
          secrets: cfg.secrets,
        },
      };
    },
  });
}
