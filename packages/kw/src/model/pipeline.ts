import { authorizeSend } from '../approval/gate.js';
import type { BudgetGate } from '../budget/gate.js';
import type { Clock } from '../ports/fs.js';
import { reservationOf } from './reservation.js';
import type {
  ApprovalGate,
  Destination,
  ModelAdapter,
  ModelPipeline,
  ModelResult,
  PipelineResult,
  Scheduler,
} from '../ports/model.js';

export type ModelPipelineDeps = {
  budget: Pick<BudgetGate, 'reserve' | 'settle'>;
  /** check:reserve 之前的纯预检(拒则零落账);authorize:reserve 之后、实际发送前签出(KW1h Q7)。 */
  approvals: Pick<ApprovalGate, 'check' | 'authorize'>;
  adapter: ModelAdapter;
  clock: Clock;
  scheduler: Scheduler;
  /** 实际将连接的目的地:每次发送前现取(不缓存构建前的值)。 */
  resolveDestination: () => Destination;
  /** model.timeout:AbortSignal 触发时间。 */
  timeoutMs: number;
  /** retry.max_attempts(含首次)。 */
  maxAttempts: number;
};

const MAX_RETRY_AFTER_MS = 60_000;

/**
 * ModelPipeline = BudgetGate ∘ ApprovalGate ∘ Adapter(§6.2 / §7.1):
 * 每次尝试(含每次重试)依次:发送前审批 -> 预留(三层 + 并发)-> 调用(带超时)-> 结算。
 * 调用方不自己处理重试 / 结算;适配器拿不到 BudgetGate 与审批的写端口。
 */
export function createModelPipeline(d: ModelPipelineDeps): ModelPipeline {
  return {
    async call(req, ctx): Promise<PipelineResult> {
      let last: ModelResult = {
        kind: 'protocol_error',
        code: 'no_attempt',
        usage: { kind: 'unknown' },
      };
      for (let attempt = 1; attempt <= d.maxAttempts; attempt++) {
        // 预检(纯判定,不签凭证):审批已不符就不必占预算,零落账、零外发
        // MUTATION-ANCHOR: M-APPROVAL-PRECHECK
        const pre = d.approvals.check(
          d.resolveDestination(),
          ctx.categories,
          req.purpose,
          d.clock.now(),
        );
        if (!pre.ok) return { kind: 'denied', layer: 'approval' };
        const resv = await d.budget.reserve({
          build_id: ctx.buildId,
          call_id: req.call_id,
          attempt,
          purpose: req.purpose,
          ...reservationOf(d.adapter, req, req.max_output_tokens),
        });
        if (resv.kind === 'denied') return { kind: 'denied', layer: resv.layer };
        // 授权在 reserve 之后、实际发送前签:reserve 可能排队很久,目的地 / 时钟都重新现取(KW1h Q7)
        const auth = authorizeSend(
          d.approvals,
          d.resolveDestination(),
          ctx.categories,
          req.purpose,
          d.clock.now(),
        );
        if ('kind' in auth) {
          // 晚拒:未发送;预留按全额保守结算,不进入重试
          await d.budget.settle(resv, {
            kind: 'usage_unknown',
            cause: 'approval_denied_after_reserve',
          });
          return { kind: 'denied', layer: 'approval' };
        }

        const ac = new AbortController();
        const cancel = d.scheduler.after(d.timeoutMs, () => ac.abort());
        const aborted = new Promise<'aborted'>((res) => {
          ac.signal.addEventListener('abort', () => res('aborted'), { once: true });
        });
        let got: ModelResult | 'aborted';
        try {
          got = await Promise.race([
            d.adapter.call({ ...req, auth, voucher: resv.voucher }, ac.signal),
            aborted,
          ]);
        } catch (e) {
          cancel();
          // 编程错误:调用可能已发生,保守按预留全额结算后再抛
          await d.budget.settle(resv, { kind: 'aborted' });
          throw e;
        }
        cancel();
        if (got === 'aborted' || ac.signal.aborted) {
          // 超时:不释放预留(charged = reserved);晚到的响应被丢弃
          await d.budget.settle(resv, { kind: 'aborted' });
          last = { kind: 'retryable', cause: 'timeout', usage: { kind: 'unknown' } };
        } else {
          await d.budget.settle(resv, got);
          last = got;
        }
        if (last.kind !== 'retryable' || attempt >= d.maxAttempts)
          return last.kind === 'ok' ? { ...last, sent_to: auth.destination } : last;
        const wait = Math.min(last.retry_after_ms ?? 0, MAX_RETRY_AFTER_MS);
        if (wait > 0) await d.scheduler.sleep(wait);
      }
      return last;
    },
  };
}
