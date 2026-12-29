/**
 * `kw build` 真路径的登记与终态(CONTRACT §19.26-w9):装配(`cli/main.ts` 的 `cmdBuild`)完成后,把「登记 -> 装配管线 -> 跑 -> 终态登记」串成一次 attempt。
 * 顺序固定:
 *   1 同 run_id 已有 `start` -> `E_REGISTRY{run_id_reused}`(**先于登记**;崩溃重启 = 新 run_id)
 *   2 `registerAttemptStart`(`start.json` 落盘后才有能力;I/O 失败 = 没有能力 = 没有管线 = 零请求)
 *   3 `wire(cap)`:交给调用方用能力装配管线;装配抛错 -> 终态 `failed` 后原样上抛
 *   4 `run()`;5 终态登记(**一定**执行;写失败不盖原错,只记固定码到 stderr;无原错时以 `E_REGISTRY{io}` 上抛)
 * 终态映射(与合成批同口径,`buildTerminalOf`):正常结束 `completed`;信号中止 `aborted`;出错且被预算层(build / daily / call)拒过 `budget_exhausted`;其余 `failed`。
 * `outcome = {published, failed_ratio_ok}`,二者都只在 `completed` 时为真(fail-closed:非正常结束一律不算发布、不算失败率合格)。
 * 本模块只经注入的端口工作(登记写入口 / 时钟 / 告警),不碰环境、进程与登记库实现。
 */
import { realBuildId } from '../budget/quota-id.js';
import { KwError } from '../ports/errors.js';
import type { DenyLayer } from '../ports/model.js';
import type {
  AttemptStarted,
  BuildRegistry,
  ResultInput,
  StartInput,
  Terminal,
} from './attempt-wire.js';

/**
 * 真路径的 `build_id`(额度归属键,§19.24a):`realBuildId(额度身份, run_id)`——run_id 同时是 nonce(同形,无第二个随机源);重启 = 新 run_id = 新 build_id。
 * `cmdBuild` 与登记的 `start.budget_confirmation_ref.quota_id` 取同一个 `quota_id`,所以账本行的额度前缀与登记的额度身份同源。
 */
// MUTATION-ANCHOR: M-WIRE-BUILD-ID-QUOTA(build_id 不经 realBuildId / 取别的额度身份 -> 额度层不归属本次预留,同源属性红)
export const buildIdOfRun = (quota_id: string, run_id: string): string =>
  realBuildId(quota_id, run_id);

/** 被预算层(整次构建 / 当日 / 单笔)拒绝的层名:与合成批同一张表。 */
export const BUDGET_LAYERS: readonly DenyLayer[] = ['build', 'daily', 'call'];

export type BuildTerminal = {
  readonly terminal: Terminal;
  readonly outcome: { readonly published: boolean; readonly failed_ratio_ok: boolean };
};

/**
 * 终态映射(纯函数)。`failed` = 运行中抛了错;`denied` = 本次构建各阶段被拒的层(并集);`aborted` = 信号已触发。
 * 优先级:无错且未中止 -> completed;中止 -> aborted;出错且 denied 含预算层 -> budget_exhausted;其余 failed。
 */
// MUTATION-ANCHOR: M-WIRE-BUILD-TERMINAL(映射改动:出错仍记 completed / 预算层不映射 budget_exhausted / 中止不优先 -> 终态各分支用例与属性红)
export function buildTerminalOf(i: {
  readonly failed: boolean;
  readonly aborted: boolean;
  readonly denied: readonly DenyLayer[];
}): BuildTerminal {
  const done = (terminal: Terminal): BuildTerminal => ({
    terminal,
    outcome: { published: terminal === 'completed', failed_ratio_ok: terminal === 'completed' },
  });
  if (i.aborted) return done('aborted');
  if (!i.failed) return done('completed');
  return done(i.denied.some((l) => BUDGET_LAYERS.includes(l)) ? 'budget_exhausted' : 'failed');
}

/** 按种类给的终态口径:运行结束后的映射,与任何非正常结束时写的 outcome(一律不算通过)。 */
export type AttemptPolicy<S> = {
  readonly settle: (i: {
    /** 运行正常返回的摘要;`null` = 运行抛了错(见 `error`)。 */
    readonly done: { readonly summary: S } | null;
    readonly error: unknown;
    readonly aborted: boolean;
    readonly denied: readonly DenyLayer[];
  }) => { readonly terminal: Terminal; readonly outcome: ResultInput['outcome'] };
  readonly failedOutcome: ResultInput['outcome'];
};

/** 装配好的一次运行:`run` 跑完(成功返回摘要 / 失败抛错);`denied` 取各阶段被拒的层并集;`charged` 取本次已计 token。 */
export type WiredAttempt<S> = {
  readonly run: () => Promise<S>;
  readonly denied: () => readonly DenyLayer[];
  readonly charged: () => Promise<number>;
};

export type WiredBuild<S> = WiredAttempt<S>;

export type AttemptInput<S> = {
  readonly registry: BuildRegistry;
  readonly start: StartInput;
  readonly now: () => Date;
  /** 记结果写失败的固定码(不带细节)。 */
  readonly warn: (line: string) => void;
  readonly signal?: AbortSignal;
  /** 用登记库签发的能力装配管线(同步;抛错 -> 终态 failed 后上抛)。 */
  readonly wire: (cap: AttemptStarted) => WiredAttempt<S>;
};
export type BuildAttemptInput<S> = AttemptInput<S>;

const RESULT_IO = 'error: E_REGISTRY {"reason":"result_io"}\n';

/** build 的口径:`buildTerminalOf`(不看摘要)。 */
export function runBuildAttempt<S>(i: BuildAttemptInput<S>): Promise<S> {
  return runAttempt(i, {
    settle: ({ done, aborted, denied }) =>
      buildTerminalOf({ failed: done === null, aborted, denied }),
    failedOutcome: { published: false, failed_ratio_ok: false },
  });
}

/** 一次 attempt 的固定顺序(文件头第 1 到 5 步);build 与 eval 共用,差别只在 `policy`。 */
export async function runAttempt<S>(i: AttemptInput<S>, policy: AttemptPolicy<S>): Promise<S> {
  const registry = i.registry;
  const runId = i.start.run_id;
  const signal = i.signal;
  // 同 run_id 重放一律拒:不靠「start 字节恰好不同」——时钟同毫秒时字节全等会被登记库当作幂等重新签发
  // MUTATION-ANCHOR: M-WIRE-BUILD-RUNID-FRESH(去掉 -> 同 run_id 二次装配在 start 字节全等时被幂等重签发并再次发送)
  if (await registry.has(runId)) throw new KwError('E_REGISTRY', { reason: 'run_id_reused' });
  // MUTATION-ANCHOR: M-WIRE-BUILD-ATTEMPT-BEFORE-RUN(登记提到闸 / 预检之前或挪到 run 之后 -> 预检失败留下失联 attempt / 发送先于登记,零请求用例红)
  const cap = await registry.register(i.start);
  const writeResult = async (input: ResultInput): Promise<boolean> => {
    try {
      await registry.result(cap, input);
      return true;
    } catch {
      i.warn(RESULT_IO);
      return false;
    }
  };
  let wired: WiredAttempt<S>;
  try {
    wired = i.wire(cap);
  } catch (e) {
    await writeResult({
      terminal: 'failed',
      tokens_charged: 0,
      outcome: policy.failedOutcome,
      ended_at: i.now().toISOString(),
    });
    throw e;
  }
  let done: { summary: S } | null = null;
  let primary: { e: unknown } | null = null;
  try {
    done = { summary: await wired.run() };
  } catch (e) {
    primary = { e };
  }
  let denied: readonly DenyLayer[] = [];
  try {
    denied = wired.denied();
  } catch {
    /* 取不到被拒层:按空集映射(出错时落 failed,不冒充预算耗尽) */
  }
  let { terminal, outcome } = policy.settle({
    done,
    error: primary?.e,
    aborted: signal?.aborted === true,
    denied,
  });
  let charged = 0;
  try {
    charged = await wired.charged();
  } catch {
    // 用量读不到:正常结束也不能记 completed(fail-closed;与合成批同口径)
    if (terminal === 'completed') {
      terminal = 'failed';
      outcome = policy.failedOutcome;
    }
  }
  // MUTATION-ANCHOR: M-WIRE-BUILD-RESULT-ALWAYS(不在收尾路径写终态 / 失败路径跳过 -> 失败 / 中止 / 预算耗尽用例里登记缺 result.json,聚合按失联)
  const written = await writeResult({
    terminal,
    tokens_charged: charged,
    outcome,
    ended_at: i.now().toISOString(),
  });
  if (done === null) throw primary?.e;
  if (!written) throw new KwError('E_REGISTRY', { reason: 'io' });
  return done.summary;
}
