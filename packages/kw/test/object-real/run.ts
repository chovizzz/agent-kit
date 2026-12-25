/**
 * object-real 每个入口文件的运行现场(primitives 与 conformance 共用):真网络装配、本次运行的命名空间与用例空间、
 * 在途登记、清理钩子——开始前清 24 小时前的旧命名空间(只在 `itest/` 下);结束时先封口、等在途收敛,再清扫本次
 * 命名空间,有结局不确定的写时有界复查(`confirmCleanup`)。钩子带整体期限(早于框架时限),到期零新请求、报未确认;
 * 被测实现与发送端的错误脱敏后才交给测试框架。
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll } from 'vitest';
import { sanitizeUnexpected } from '../object/primitives.js';
import { sweepJudged } from '../object/redo.js';
import {
  cleanupLogged,
  confirmCleanup,
  hookError,
  inflightTracker,
  listWithin,
  ObjectRealCleanupError,
  ownSpace,
  removeAsAnyRole,
  removeRetrying,
  runNamespace,
  spaceOf,
  staleNamespaces,
  sweepPrefix,
  sweepSpace,
} from './env.js';
import type { ObjectRealOn, SweepBucket, SweepResult } from './env.js';
import { realWorld } from './world.js';
import type { RealWorld } from './world.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** 有不确定写时的复查轮数与间隔。 */
const CLEANUP_RECHECKS = 3;
const CLEANUP_WAIT_MS = 10_000;
/** 钩子的框架时限与清理自己的整体期限(早于框架时限,到期停派并报未确认)。 */
const HOOK_TIMEOUT_MS = 600_000;
const CLEANUP_DEADLINE_MS = 540_000;

/**
 * 两桶的清扫接口(范围闸见 `sweepPrefix` / `sweepSpace`):授权桶用查询端凭证列举(发布者无权读它);删除依次换
 * 发布者 -> 查询端 -> 只拉取成员(残留只可能来自越权写成功的那份凭证)。期限到后零新请求。
 */
function sweepBuckets(w: RealWorld, cfg: ObjectRealOn, signal?: AbortSignal): SweepBucket[] {
  return [cfg.bucket, cfg.authBucket].map((bucket) => ({
    // 列举经期限发送端:翻页的每个请求都在期限内才发;期限到了报期限本身(不是被换成的网络错误)
    list: (p: string) =>
      listWithin(
        () =>
          w
            .storeOf(
              bucket,
              bucket === cfg.bucket ? cfg.publish : cfg.read,
              signal ? { signal } : {},
            )
            .list(p),
        signal,
      ),
    remove: (k: string) =>
      removeAsAnyRole(
        [cfg.publish, cfg.read, cfg.pull],
        (pair) => removeRetrying(() => w.remove(bucket, pair, k), signal),
        signal,
      ),
  }));
}

/** 钩子体:带整体期限;清理没完成的错误原样上抛,期限到了报「未确认」,其余脱敏后再交给测试框架。 */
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

export type RealRun = {
  w: RealWorld;
  /** 本次运行的命名空间 `itest/<UTC 时间>-<随机>/`。 */
  ns: string;
  inflight: ReturnType<typeof inflightTracker>;
  /** 下一个用例空间 `<ns><n>/`。 */
  nextSpace(): string;
  /** 清扫本次运行的一个用例空间(用完即清;整次运行结束仍全命名空间复核)。别的运行的空间零请求即拒。 */
  sweepSpace(space: string, signal?: AbortSignal): Promise<SweepResult>;
};

/**
 * 登记本文件的清理钩子并返回运行现场。`tag` 是日志行前缀(`<tag>-SEND` / `<tag>-CLEANUP`),只许固定字面量。
 */
export function startRealRun(cfg: ObjectRealOn, tag: 'PRIM' | 'CONF'): RealRun {
  const w = realWorld(cfg);
  const ns = runNamespace(new Date(), randomBytes(4).toString('hex'));
  let spaces = 0;
  const inflight = inflightTracker();

  beforeAll(
    hookSafe('stale', async (signal) => {
      const sweepStale = async (): Promise<void> => {
        // 两桶各用有列举权的角色找旧命名空间,取并集(授权桶上的残留只可能来自越权写)
        const old = staleNamespaces(
          [
            ...(await listWithin(
              () => w.storeOf(cfg.bucket, cfg.publish, { signal }).list('itest/'),
              signal,
            )),
            ...(await listWithin(
              () => w.storeOf(cfg.authBucket, cfg.read, { signal }).list('itest/'),
              signal,
            )),
          ],
          new Date(),
          DAY_MS,
        );
        let failed = 0;
        for (const p of old)
          failed += (await sweepPrefix(p, sweepBuckets(w, cfg, signal), { signal })).left;
        if (failed > 0) throw new ObjectRealCleanupError('stale', failed);
      };
      // 只有一致性入口按「无结论」口径重做;primitives 只跑一次
      await sweepJudged({
        redo: tag === 'CONF',
        sweep: sweepStale,
        faults: () => w.transportFaults(),
        log: (line) => console.log(line),
        signal,
      });
    }),
    HOOK_TIMEOUT_MS,
  );

  afterAll(
    hookSafe('run', async (signal) => {
      // 先封口(超时用例里迟到的调用零发送即拒),再等全部在途请求收敛(含已发出的写),然后清理
      inflight.close();
      // 等在途收敛之前先记下命名空间:收敛卡住到钩子超时时,日志里仍有可追查的 ns
      console.log(`${tag}-CLEANUP sealed ns=${ns}`);
      await inflight.drain();
      for (const l of w.sendLines()) console.log(`${tag}-SEND ${l}`);
      // 本地收敛不等于服务端收敛:有结局不确定的写时有界复查;开始前与异常时都记下命名空间
      const v = await cleanupLogged({
        tag,
        ns,
        log: (line) => console.log(line),
        confirm: () =>
          confirmCleanup({
            sweep: () => sweepPrefix(ns, sweepBuckets(w, cfg, signal), { signal }),
            uncertainWrites: () => w.uncertainWrites(),
            rechecks: CLEANUP_RECHECKS,
            waitMs: CLEANUP_WAIT_MS,
            sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
            signal,
          }),
        uncertainWrites: () => w.uncertainWrites(),
      });
      if (v.left > 0) throw new ObjectRealCleanupError('run', v.left);
    }),
    HOOK_TIMEOUT_MS,
  );

  return {
    w,
    ns,
    inflight,
    nextSpace: () => spaceOf(ns, ++spaces),
    sweepSpace: async (space, signal) =>
      sweepSpace(
        ownSpace(ns, space),
        sweepBuckets(w, cfg, signal),
        signal === undefined ? {} : { signal },
      ),
  };
}
