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
import { describeObjectPrimitives, pool } from '../object/primitives.js';
import {
  absentIdLike,
  inflightTracker,
  prefixedStore,
  readObjectRealEnv,
  runNamespace,
  staleNamespaces,
} from './env.js';
import type { HttpAnswer, ObjectRealOn } from './env.js';
import type { ObjectStore } from '../../src/object/port.js';
import { realWorld } from './world.js';
import type { RealWorld } from './world.js';

const env = readObjectRealEnv(process.env);

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 清理用的删除(幂等:已删回 404 也算完成),传输失败或 5xx 再试,至多 3 次。实测(12-24)千次级删除里偶发一次传输
 * 失败;清理不是被测对象,重试不影响任何断言。
 */
async function removeRetrying(
  w: RealWorld,
  bucket: string,
  pair: ObjectRealOn['publish'],
  key: string,
): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { status } = await w.remove(bucket, pair, key);
      if (status < 500 || attempt >= 3) return status;
    } catch (e) {
      if (attempt >= 3) throw e;
    }
  }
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
        // 依次换凭证删(发布者 -> 查询端 -> 只拉取成员):残留只可能来自越权写成功的那份凭证
        let status = 0;
        for (const pair of [cfg.publish, cfg.read, cfg.pull]) {
          status = await removeRetrying(w, bucket, pair, k);
          if (status === 204 || status === 404) break;
        }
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
  const inflight = inflightTracker();

  beforeAll(async () => {
    // 两桶各用有列举权的角色找旧命名空间,取并集(授权桶上的残留只可能来自越权写)
    const old = staleNamespaces(
      [
        ...(await w.storeOf(cfg.bucket, cfg.publish).list('itest/')),
        ...(await w.storeOf(cfg.authBucket, cfg.read).list('itest/')),
      ],
      new Date(),
      DAY_MS,
    );
    let failed = 0;
    for (const p of old) failed += await sweep(w, cfg, p);
    if (failed > 0) throw new Error(`object-real: stale cleanup left ${failed} keys`);
  }, 600_000);

  afterAll(async () => {
    // 先封口(超时用例里迟到的调用零发送即拒),再等全部在途请求收敛(含已发出的写),然后清理
    inflight.close();
    await inflight.drain();
    for (const l of w.sendLines()) console.log(`PRIM-SEND ${l}`);
    const left = await sweep(w, cfg, ns);
    if (left > 0) throw new Error(`object-real: cleanup left ${left} keys`);
  }, 600_000);

  describeObjectPrimitives({
    name: 'object-real',
    timeoutMs: 300_000,
    async space() {
      const sp = `${ns}${++spaces}/`;
      // 每个视图最近一次收到的平台应答(状态码与白名单错误码),供拒绝原因断言取用
      const answers = new Map<ObjectStore, { take(): HttpAnswer | undefined }>();
      const on = (bucket: string, pair: typeof cfg.publish, tight = false) => {
        let last: HttpAnswer | undefined;
        const view = inflight.wrap(
          prefixedStore(w.storeOf(bucket, pair, { tight, onAnswer: (a) => void (last = a) }), sp),
        );
        answers.set(view, {
          take: () => {
            const a = last;
            last = undefined;
            return a;
          },
        });
        return view;
      };
      return {
        store: inflight.wrap(prefixedStore(w.publisherVersions(), sp)),
        real: {
          badValue: on(cfg.bucket, { id: cfg.publish.id, value: `${cfg.publish.value}x` }),
          badId: on(cfg.bucket, {
            id: absentIdLike(cfg.publish.id, [cfg.read.id, cfg.pull.id]),
            value: cfg.publish.value,
          }),
          tight: on(cfg.bucket, cfg.publish, true),
          readerVersions: on(cfg.bucket, cfg.read),
          publisherAuth: on(cfg.authBucket, cfg.publish),
          readerAuth: on(cfg.authBucket, cfg.read),
          readerDelete: (key) =>
            inflight.track(() => w.remove(cfg.bucket, cfg.read, `${sp}${key}`)),
          pullVersions: on(cfg.bucket, cfg.pull),
          pullAuth: on(cfg.authBucket, cfg.pull),
          pullDelete: (key) => inflight.track(() => w.remove(cfg.bucket, cfg.pull, `${sp}${key}`)),
          secrets: cfg.secrets,
          takeAnswer: (view) => answers.get(view)?.take(),
        },
      };
    },
  });
}
