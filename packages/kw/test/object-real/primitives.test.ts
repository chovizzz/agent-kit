/**
 * KW6 §20.2 / §20.6 `object-real`:对象原语 P1–P5 与权限矩阵拒绝项在真 R2 上(与 object-fake 同一份用例,
 * `test/object/primitives.ts`)。只在 `vitest.object-real.config.ts` 里跑(缺省配置的离线桩会挡住真网络)。
 *
 * 开关与凭证见 `env.ts`:未开启 -> 整套跳过、零请求;开启而变量缺一 -> 本文件加载即失败。
 * 只用两个测试桶,键全部在本次运行的命名空间下;结束时删掉本次写下的全部对象并复核为空;有结局不确定的写时再有界
 * 复查,仍不能证明删净的命名空间记一行 `PRIM-CLEANUP unconfirmed`,由后续运行清理 24 小时前的旧命名空间兜底
 * (只在 `itest/` 下)。只写合成内容。
 */
import { describe, it } from 'vitest';
import { describeObjectPrimitives } from '../object/primitives.js';
import { absentIdLike, prefixedStore, readObjectRealEnv } from './env.js';
import type { HttpAnswer } from './env.js';
import type { ObjectStore } from '../../src/object/port.js';
import { startRealRun } from './run.js';

const env = readObjectRealEnv(process.env);

if (env.kind === 'off') {
  describe.skip('object-real(KW_OBJ_REAL 未开启:整套跳过,零请求)', () => {
    it('对象原语 P1–P5 与权限矩阵', () => undefined);
  });
} else {
  const cfg = env;
  // 清理钩子(旧命名空间、本次命名空间的清扫与复查)见 run.ts
  const { w, inflight, nextSpace } = startRealRun(cfg, 'PRIM');

  describeObjectPrimitives({
    name: 'object-real',
    timeoutMs: 300_000,
    async space() {
      const sp = nextSpace();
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
          pullAuthDelete: (key) =>
            inflight.track(() => w.remove(cfg.authBucket, cfg.pull, `${sp}${key}`)),
          pullDelete: (key) => inflight.track(() => w.remove(cfg.bucket, cfg.pull, `${sp}${key}`)),
          secrets: cfg.secrets,
          takeAnswer: (view) => answers.get(view)?.take(),
        },
      };
    },
  });
}
