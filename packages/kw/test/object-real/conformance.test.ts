/**
 * KW6 §20.2 `object-real`:发布一致性套件(单一来源 `test/publish/conformance.ts`,经 `test/object/harness.ts`)
 * 在真 R2 上。被测 = 公共编排 + 对象后端真代码 + 生产装配路径(`cloudflareBinding`)的原语;每个用例台一个带运行
 * 前缀的空间 `<ns><n>/`(原始读写也只在这个视图里),建下一个之前清扫上一个,整次运行结束时全命名空间复核。
 * 目的端身份(targetId / destination / 审批)用合成值:真账号与主机不进编排层。原语的错误在接线处投影成只含
 * 枚举的错误(`projectingStore`),套件直接交给测试框架的拒绝与断言差异里不带原错误。
 *
 * 拆两个作业(`conf-split.ts`):缺省跑适用集合除 FM08 外的全部;`KW_OBJ_REAL_CONF=fm08` 只跑 FM08。各自的
 * M-CONF-NO-SKIP 核自己的子集。开关与凭证见 `env.ts`;未开启 -> 整套跳过、零请求。
 * 日志:`CONF-PROGRESS`(每建一个用例台一行,长作业不静默)、`CONF-STAT`(每条用例的耗时与请求数)、
 * `CONF-SEND` / `CONF-CLEANUP`(同 primitives 的 PRIM-*)。
 * 结果不符且期间有非注入传输故障的用例判无结论、换新空间重做至多一次(`../object/redo.ts`):日志 `CONF-REDO` /
 * `CONF-INCONCLUSIVE`,末尾 `CONF-VERDICT`;无结论使作业非 0。
 */
import { afterEach, beforeEach, describe, it } from 'vitest';
import { BUCKET, TARGET_ID, destinationOf, ownerBucketsOf } from '../object/env.js';
import { describeObjectConformance } from '../object/harness.js';
import { CONF_REAL_IDS, CONF_REAL_TIMEOUT_MS } from './conf-split.js';
import {
  prefixedStore,
  projectingStore,
  rawObjects,
  readConfMode,
  readObjectRealEnv,
  spaceRotation,
} from './env.js';
import { startRealRun } from './run.js';

/** 一个用例空间的清扫期限(到期零新请求,剩下的由结束时的全命名空间复核清)。 */
const SPACE_SWEEP_DEADLINE_MS = 300_000;

const env = readObjectRealEnv(process.env);
const mode = readConfMode(process.env);

if (env.kind === 'off') {
  describe.skip('object-real 一致性(KW_OBJ_REAL 未开启:整套跳过,零请求)', () => {
    it('发布一致性套件', () => undefined);
  });
} else {
  const cfg = env;
  const run = startRealRun(cfg, 'CONF');
  const started = Date.now();
  const secs = (): number => Math.round((Date.now() - started) / 1000);
  let spaces = 0;
  let sweepErrors = 0;
  let caseStart = { at: Date.now(), requests: 0 };
  // 套件一次只用一个用例台:建下一个空间之前清扫上一个(经在途登记、带期限;失败只计数)
  const nextSpace = spaceRotation({
    next: () => run.nextSpace(),
    sweep: (space, signal) => run.sweepSpace(space, signal),
    track: (f) => run.inflight.track(f),
    deadlineMs: SPACE_SWEEP_DEADLINE_MS,
    onSweepError: () => void sweepErrors++,
  });

  beforeEach(() => {
    caseStart = { at: Date.now(), requests: run.w.requests() };
  });
  afterEach((ctx) => {
    const id = ctx.task.name.split(' ')[0] ?? '';
    console.log(
      `CONF-STAT case=${/^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : 'other'} elapsed_s=${Math.round((Date.now() - caseStart.at) / 1000)} requests=${run.w.requests() - caseStart.requests}`,
    );
  });

  describeObjectConformance({
    name: 'object-real',
    ids: CONF_REAL_IDS[mode],
    timeoutMs: CONF_REAL_TIMEOUT_MS[mode],
    redo: { faults: () => run.w.transportFaults(), log: (line) => console.log(line) },
    async lab() {
      const space = await nextSpace();
      console.log(
        `CONF-PROGRESS mode=${mode} space=${++spaces} elapsed_s=${secs()} requests=${run.w.requests()} sweep_errors=${sweepErrors}`,
      );
      // 被测原语的错误在接线处投影成只含枚举的错误:一致性套件把拒绝直接交给测试框架
      const store = run.inflight.wrap(
        projectingStore(prefixedStore(run.w.publisherVersions(), space)),
      );
      return {
        bucket: BUCKET,
        binding: {
          store,
          targetId: TARGET_ID,
          destination: destinationOf(BUCKET),
          ownerBuckets: ownerBucketsOf(BUCKET),
          credentialsPresent: () => true,
        },
        raw: rawObjects(store, (key) =>
          run.inflight.track(() => run.w.remove(cfg.bucket, cfg.publish, `${space}${key}`)),
        ),
      };
    },
  });
}
