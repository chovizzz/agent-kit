import { authorizeSend } from '../approval/gate.js';
import type { BudgetGate } from '../budget/gate.js';
import type { Clock } from '../ports/fs.js';
import type { Scanner } from '../scan/scanner.js';
import { reservationOf } from './reservation.js';
import type {
  ApprovalGate,
  Destination,
  ModelAdapter,
  ModelPipeline,
  ModelResult,
  PipelineResult,
  Scheduler,
  UnauthorizedModelRequest,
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
  /**
   * 最终出站正文扫描(CONTRACT §19.15,G11 后半):给了 = **每次尝试(含重试)在审批预检与预留之前**扫即将发出的 `system` 与 `user`
   * (及二者拼接,防跨界命中);命中或扫描器抛错 -> `denied{outbound_scan}`,零预留、零账本行、零请求。
   * 真语料装配必给(`cli/real-build.ts`);fake / 夹具路径不给(行为与既有一致)。扫描之后本管线不再改写 `system` / `user`。
   */
  outbound?: Scanner;
  /**
   * 请求 `paths` 的扫描器(按组件熵 + 完整路径自定义词 / 正则,`componentPathScanner`)。缺省 = 对每个路径组件用 `outbound` 扫
   * (完整路径不整串扫:内置熵规则的字符类含 `/`,会把真白名单里的长路径连成高熵词元而误拒)。
   */
  outboundPath?: Scanner;
  /**
   * 内置规则 + 自定义词 / 正则、**不含熵**的扫描器(`noEntropyScanner`):请求声明了 `paths` 时,在**原文**(路径未替换)上再扫一遍,
   * 使依赖上下文的规则(如要求 `file:` 后接指定路径的自定义正则)不因路径被占位符替换而漏检;只有熵规则对路径区间豁免(改按组件扫)。
   */
  outboundNoEntropy?: Scanner;
};

const MAX_RETRY_AFTER_MS = 60_000;

/** 发往适配器的请求不带扫描专用的 `paths`。 */
function wireOf(r: UnauthorizedModelRequest): UnauthorizedModelRequest {
  const rest = { ...r };
  delete rest.paths;
  return rest;
}

function outboundHit(
  scanner: Scanner,
  pathScanner: Scanner | undefined,
  noEntropy: Scanner | undefined,
  system: string,
  user: string,
  paths: readonly string[],
): boolean {
  try {
    // MUTATION-ANCHOR: M-S53-OUTBOUND-PATH-COMPONENTS(路径随正文整串扫 -> 通过 G7 的长路径白名单文件的抽取请求被熵规则误拒)
    // 路径按组件口径单独扫;正文里的这些路径替换为占位符后再整串扫(其余正文不放松)
    // MUTATION-ANCHOR: M-S53-OUTBOUND-PATH-STILL-SCANNED(路径替换后不再单独扫 -> 路径里的真命中随占位符一起漏出)
    const pathHit = (p: string): boolean =>
      pathScanner !== undefined
        ? pathScanner.scan(p).length > 0
        : p.split('/').some((c) => scanner.scan(c).length > 0);
    if (paths.some((p) => pathHit(p))) return true;
    // 原文上的非熵规则:路径替换不得让上下文相关的内置 / 自定义规则漏检
    // MUTATION-ANCHOR: M-S53-OUTBOUND-ORIGINAL-RULES(去掉 -> 跨 `file:` 与路径的自定义正则在占位符替换后漏检)
    if (
      paths.length > 0 &&
      noEntropy !== undefined &&
      (noEntropy.scan(system).length > 0 ||
        noEntropy.scan(user).length > 0 ||
        noEntropy.scan(`${system}\n${user}`).length > 0)
    )
      return true;
    // 熵豁免只给抽取模板确定的位置:`user` 头部(第一个 `\n---\n` 之前)里恰好一行 `file: <声明路径>`;
    // system 与 user 正文里的同串一律不遮(仍按原口径整串扫)。声明路径与头不符 / 缺失 / 不唯一 -> 命中(fail-closed)
    // MUTATION-ANCHOR: M-S53-PATH-HEADER-ONLY(改回在 system / user 全文替换 -> 正文或 system 里的同串高熵词元被遮掉)
    const sys = system;
    let usr = user;
    if (paths.length > 0) {
      const end = user.indexOf('\n---\n');
      if (end < 0) return true;
      const lines = user.slice(0, end).split('\n');
      for (const p of new Set(paths)) {
        const at = lines.flatMap((l, i) => (p.length > 0 && l === `file: ${p}` ? [i] : []));
        if (at.length !== 1) return true;
        lines[at[0] as number] = 'file: <path>';
      }
      usr = lines.join('\n') + user.slice(end);
    }
    // MUTATION-ANCHOR: M-S53-OUTBOUND-SCAN-FAILCLOSED(扫描器抛错当作无命中 -> 扫描失效时正文照发)
    return (
      scanner.scan(sys).length > 0 ||
      scanner.scan(usr).length > 0 ||
      scanner.scan(`${sys}\n${usr}`).length > 0
    );
  } catch {
    return true;
  }
}

/**
 * ModelPipeline = BudgetGate ∘ ApprovalGate ∘ Adapter(§6.2 / §7.1):
 * 每次尝试(含每次重试)依次:发送前审批 -> 预留(三层 + 并发)-> 调用(带超时)-> 结算。
 * 调用方不自己处理重试 / 结算;适配器拿不到 BudgetGate 与审批的写端口。
 */
export function createModelPipeline(d: ModelPipelineDeps): ModelPipeline {
  return {
    async call(reqIn, ctx): Promise<PipelineResult> {
      // 入口一次性捕获请求(全是原始值):扫描、预算估算与发送用同一份快照,预留等待期间调用方改写原对象不影响待发正文
      // MUTATION-ANCHOR: M-S53-OUTBOUND-SNAPSHOT(改回用可变的入参 -> 扫描之后、预留等待期间改写正文,适配器收到未扫描的值)
      const req = { ...reqIn, ...(reqIn.paths !== undefined ? { paths: [...reqIn.paths] } : {}) };
      let last: ModelResult = {
        kind: 'protocol_error',
        code: 'no_attempt',
        usage: { kind: 'unknown' },
      };
      for (let attempt = 1; attempt <= d.maxAttempts; attempt++) {
        // 最终出站正文扫描:先于预检与预留(命中 = 该笔零请求、不占预算);扫描器抛错一律当命中(fail-closed)
        // MUTATION-ANCHOR: M-S53-OUTBOUND-SCAN-BEFORE-RESERVE(移到 reserve 之后 / 去掉 -> 命中的正文已占预算或已发出)
        if (
          d.outbound !== undefined &&
          outboundHit(
            d.outbound,
            d.outboundPath,
            d.outboundNoEntropy,
            req.system,
            req.user,
            req.paths ?? [],
          )
        )
          return { kind: 'denied', layer: 'outbound_scan' };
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
            d.adapter.call({ ...wireOf(req), auth, voucher: resv.voucher }, ac.signal),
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
