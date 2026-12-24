/**
 * KW6 §20.2 / §20.6 `object-real`:对象原语 P1–P5 与权限矩阵拒绝项在真 R2 上(与 object-fake 同一份用例,
 * `test/object/primitives.ts`)。只在 `vitest.object-real.config.ts` 里跑(缺省配置的离线桩会挡住真网络)。
 *
 * 开关与凭证见 `env.ts`:未开启 -> 整套跳过、零请求;开启而变量缺一 -> 本文件加载即失败。
 * 只用两个测试桶,键全部在本次运行的命名空间下;结束时删掉本次写下的全部对象并复核为空;有结局不确定的写时再有界
 * 复查,仍不能证明删净的命名空间记一行 `PRIM-CLEANUP unconfirmed`,由后续运行清理 24 小时前的旧命名空间兜底
 * (只在 `itest/` 下)。只写合成内容。
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { describeObjectPrimitives, sanitizeUnexpected } from '../object/primitives.js';
import {
  absentIdLike,
  confirmCleanup,
  hookError,
  inflightTracker,
  ObjectRealCleanupError,
  prefixedStore,
  readObjectRealEnv,
  runNamespace,
  staleNamespaces,
  sweepPrefix,
} from './env.js';
import type { HttpAnswer, ObjectRealOn, SweepResult } from './env.js';
import type { ObjectStore } from '../../src/object/port.js';
import { realWorld } from './world.js';
import type { RealWorld } from './world.js';

const env = readObjectRealEnv(process.env);

const DAY_MS = 24 * 60 * 60 * 1000;
/** 有不确定写时的复查轮数与间隔。 */
const CLEANUP_RECHECKS = 3;
const CLEANUP_WAIT_MS = 10_000;
/** 钩子的框架时限与清理自己的整体期限(早于框架时限,到期停派并报未确认)。 */
const HOOK_TIMEOUT_MS = 600_000;
const CLEANUP_DEADLINE_MS = 540_000;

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

/**
 * 删掉两桶里运行命名空间 `prefix` 下的全部键(范围闸见 `sweepPrefix`);返回列到的键数与删后仍在(含删不掉)的键数
 * (授权桶上本不该有任何键,有就说明越权写已发生)。
 */
function sweep(
  w: RealWorld,
  cfg: ObjectRealOn,
  prefix: string,
  signal: AbortSignal,
): Promise<SweepResult> {
  return sweepPrefix(
    prefix,
    [cfg.bucket, cfg.authBucket].map((bucket) => ({
      // 授权桶用查询端凭证列举(发布者无权读它)
      list: (p: string) =>
        w.storeOf(bucket, bucket === cfg.bucket ? cfg.publish : cfg.read).list(p),
      // 依次换凭证删(发布者 -> 查询端 -> 只拉取成员):残留只可能来自越权写成功的那份凭证
      async remove(k: string) {
        for (const pair of [cfg.publish, cfg.read, cfg.pull]) {
          const status = await removeRetrying(w, bucket, pair, k);
          if (status === 204 || status === 404) return true;
        }
        return false;
      },
    })),
    { signal },
  );
}

/**
 * 钩子体:带整体期限(早于框架时限);清理没完成的错误原样上抛,期限到了报「未确认」,其余(被测实现、发送端的
 * 错误)脱敏后再交给测试框架。
 */
const hookSafe =
  (stage: 'stale' | 'run', f: (signal: AbortSignal) => Promise<void>) =>
  async (): Promise<void> => {
    const signal = AbortSignal.timeout(CLEANUP_DEADLINE_MS);
    try {
      await f(signal);
    } catch (e) {
      throw hookError(e, (x) => sanitizeUnexpected(x), { signal, stage });
    }
  };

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

  beforeAll(
    hookSafe('stale', async (signal) => {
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
      for (const p of old) failed += (await sweep(w, cfg, p, signal)).left;
      if (failed > 0) throw new ObjectRealCleanupError('stale', failed);
    }),
    HOOK_TIMEOUT_MS,
  );

  afterAll(
    hookSafe('run', async (signal) => {
      // 先封口(超时用例里迟到的调用零发送即拒),再等全部在途请求收敛(含已发出的写),然后清理
      inflight.close();
      await inflight.drain();
      for (const l of w.sendLines()) console.log(`PRIM-SEND ${l}`);
      // 本地收敛不等于服务端收敛:有结局不确定的写时有界复查,仍不能证明删净就记下命名空间
      const v = await confirmCleanup({
        sweep: () => sweep(w, cfg, ns, signal),
        uncertainWrites: () => w.uncertainWrites(),
        rechecks: CLEANUP_RECHECKS,
        waitMs: CLEANUP_WAIT_MS,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        signal,
      });
      console.log(
        `PRIM-CLEANUP ${v.status} ns=${ns} uncertain_writes=${w.uncertainWrites()} rechecks=${v.rechecks} late_found=${v.lateFound} left=${v.left}`,
      );
      if (v.left > 0) throw new ObjectRealCleanupError('run', v.left);
    }),
    HOOK_TIMEOUT_MS,
  );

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
