import { authorizeSend } from '../approval/gate.js';
import { isNotSent } from '../budget/accounting.js';
import type { BudgetGate } from '../budget/gate.js';
import type { SettleOutcome } from '../budget/types.js';
import type { Clock } from '../ports/fs.js';
import type { Scanner } from '../scan/scanner.js';
import type {
  ExemptRange,
  FinalPayload,
  ProvenanceGate,
  TaggedModelRequest,
} from '../ports/provenance.js';
import { createConnectBreaker } from './breaker.js';
import { reservationOf } from './reservation.js';
import type {
  ApprovalGate,
  Destination,
  DenyLayer,
  DispatchVoucher,
  ModelAdapter,
  ModelPipeline,
  ModelResult,
  PipelinePurpose,
  PipelineResult,
  Scheduler,
  UnauthorizedModelRequest,
} from '../ports/model.js';

/**
 * 答题调用的预算端口(S5.3b-3b):**与主账本的 `BudgetGate` 分开**——答题调用只走答题账本(桶 `eval_answer`),不进主账本的
 * `purposes` 封闭集合。`reserve` 成功返回「自带结算」的句柄(装配处把答题额度闸的预留封进去);拒绝只给层。
 * 管线对 `answer` 用途只用它、对其余用途只用 `budget`;缺它而收到答题请求 -> `denied{ledger}`(零预留、零请求)。
 */
export type AnswerBudgetPort = {
  reserve(r: {
    build_id: string;
    call_id: string;
    attempt: number;
    input_upper: number;
    output_cap: number;
  }): Promise<
    | { kind: 'reserved'; voucher: DispatchVoucher; settle(outcome: SettleOutcome): Promise<void> }
    | { kind: 'denied'; layer: DenyLayer }
  >;
};

export type ModelPipelineDeps = {
  /**
   * 真路径的 attempt 前置(§19.26-w4):**由装配处注入**。给了 = 每次 `call` 入口最先、且每次重试迭代开头各调一次(早于来源标签、扫描、预留、适配器);
   * 抛任何值(含异常代理)或返回非 `undefined` = `denied{attempt}`(拒而不抛,零预留、零账本行、零请求)。不给 = 夹具 / fake 路径,行为不变。
   */
  attemptGuard?: () => void;
  budget: Pick<BudgetGate, 'reserve' | 'settle'>;
  /** 答题调用的预算端口(只有评测装配给;缺省 = 答题请求一律 `denied{ledger}`)。 */
  answerBudget?: AnswerBudgetPort;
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
  /**
   * 来源标签闸(§19.16,G11 前半):**由装配处注入,不由请求方决定**。给了 = 真路径:每个请求必须是带来源的 `TaggedModelRequest`
   * (裸 `system` / `user` 一律 `denied{provenance}`),每次尝试在出站扫描、预检、预留之前先装配并校验同一份 `FinalPayload`;
   * 不给 = fake / 夹具路径(行为与既有一致;此时带来源的请求同样被拒——装配错位 fail-closed)。
   */
  provenance?: ProvenanceGate;
  /** 载荷快照里记录的协议 / 模型(装配处给;不给 = 空串)。只进 `FinalPayload`,不影响发送字节。 */
  wireFacts?: (purpose: PipelinePurpose) => { protocol: string; model: string };
};

const MAX_RETRY_AFTER_MS = 60_000;

const TAGGED_KEYS = ['call_id', 'max_output_tokens', 'purpose', 'send'];

/** 带来源请求入口快照:自有键恰为四个、全是**可枚举**数据属性(getter 不执行)、标量合法;任一不符 -> null(拒,不抛)。 */
function snapshotTagged(r: object): TaggedModelRequest | null {
  try {
    const keys = Reflect.ownKeys(r);
    if (keys.length !== TAGGED_KEYS.length) return null;
    const v: Record<string, unknown> = {};
    for (const k of TAGGED_KEYS) {
      const d = Object.getOwnPropertyDescriptor(r, k);
      // MUTATION-ANCHOR: M-S53B3-TAGGED-ENUMERABLE(必填键不要求可枚举 -> 不可枚举的必填键绕过「自有可枚举数据属性」入口口径)
      if (d === undefined || !('value' in d) || d.enumerable !== true) return null;
      v[k] = d.value;
    }
    if (keys.some((k) => typeof k !== 'string' || !TAGGED_KEYS.includes(k))) return null;
    if (v['purpose'] !== 'extract' && v['purpose'] !== 'verify' && v['purpose'] !== 'answer')
      return null;
    if (!Number.isSafeInteger(v['max_output_tokens']) || (v['max_output_tokens'] as number) <= 0)
      return null;
    if (typeof v['call_id'] !== 'string' || v['call_id'] === '') return null;
    if (typeof v['send'] !== 'object' || v['send'] === null) return null;
    return v as TaggedModelRequest;
  } catch {
    return null;
  }
}
const isTagged = (r: object): boolean => 'send' in r;

/** 载荷深冻结(字符串不可变;数组与元素对象冻结)。 */
const freezePayload = (p: FinalPayload): FinalPayload =>
  Object.freeze({
    ...p,
    destination: Object.freeze({ ...p.destination }),
    tags: Object.freeze(p.tags.map((t) => Object.freeze({ ...t }))),
    exempt: Object.freeze(p.exempt.map((e) => Object.freeze({ ...e }))),
  });

function outboundHit(
  scanner: Scanner,
  pathScanner: Scanner | undefined,
  noEntropy: Scanner | undefined,
  system: string,
  user: string,
  paths: readonly string[],
  /** 真路径:拼装器记录的豁免区间(只作用于这些最终字节区间);给了就不再按头部行文本查找。 */
  exempt?: readonly ExemptRange[],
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
    if (exempt !== undefined && exempt.length > 0) {
      // MUTATION-ANCHOR: M-S53B-EXEMPT-RANGE-ONLY(豁免改回按字符串全局忽略 -> 区间外的同串命中被遮掉)
      let at = 0;
      let out = '';
      for (const r of [...exempt].sort((x, y) => x.start - y.start)) {
        if (r.start < at || r.end < r.start || r.end > user.length) return true;
        out += user.slice(at, r.start) + 'file: <path>';
        at = r.end;
      }
      usr = out + user.slice(at);
    } else if (paths.length > 0) {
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
  // 连接熔断(§19.26-ng):每个管线实例一份,内部创建、不经依赖注入(装配处无法漏给或关掉)
  const breaker = createConnectBreaker();
  type Held = {
    kind: 'reserved';
    voucher: DispatchVoucher;
    settle(o: SettleOutcome): Promise<void>;
  };
  const reserveFor = async (
    purpose: PipelinePurpose,
    r: {
      build_id: string;
      call_id: string;
      attempt: number;
      input_upper: number;
      output_cap: number;
    },
  ): Promise<Held | { kind: 'denied'; layer: DenyLayer }> => {
    // MUTATION-ANCHOR: M-S53B3B-ANSWER-BUDGET-SEPARATE(答题用途改走主账本闸 -> 答题调用写进主账本 / 越过答题额度)
    if (purpose === 'answer') {
      if (d.answerBudget === undefined) return { kind: 'denied', layer: 'ledger' };
      return d.answerBudget.reserve(r);
    }
    const res = await d.budget.reserve({ ...r, purpose });
    if (res.kind === 'denied') return res;
    return { kind: 'reserved', voucher: res.voucher, settle: (o) => d.budget.settle(res, o) };
  };
  // 登记前置:抛 / 返回非空 / 返回 thenable 一律当拒绝,且不外泄被抛的值(只给层)
  const attemptDenied = (): boolean => {
    if (d.attemptGuard === undefined) return false;
    // MUTATION-ANCHOR: M-WIRE-ATTEMPT-NO-THROW(去掉 try / catch -> 守卫抛出的值(含异常代理)从 call 外泄,拒而不抛失效)
    try {
      return d.attemptGuard() !== undefined;
    } catch {
      return true;
    }
  };
  return {
    async call(reqIn, ctx): Promise<PipelineResult> {
      // MUTATION-ANCHOR: M-WIRE-ATTEMPT-FIRST(挪到来源标签 / 扫描 / 预留之后或去掉入口检查 -> 未登记的 attempt 先触碰来源或扫描器 / 账本)
      if (attemptDenied()) return { kind: 'denied', layer: 'attempt' };
      // 入口一次性捕获请求(全是原始值):来源校验、扫描、预算估算与发送用同一份快照,预留等待期间调用方改写原对象不影响待发正文
      // MUTATION-ANCHOR: M-S53-OUTBOUND-SNAPSHOT(改回用可变的入参 -> 扫描之后、预留等待期间改写正文,适配器收到未扫描的值)
      let tagged: boolean;
      try {
        tagged = typeof reqIn === 'object' && reqIn !== null && isTagged(reqIn);
      } catch {
        return { kind: 'denied', layer: 'provenance' }; // 异常代理 / 抛错的属性访问:拒而不抛
      }
      // 是否强制来源标签由装配处是否注入 `provenance` 决定,不由请求方的形状 / 缺省 / 参数决定:
      // 真路径收到裸 system / user、或夹具路径收到带来源的请求,一律拒(预留之前,零账本行、零请求)
      // MUTATION-ANCHOR: M-S53B-TAG-REAL-REQUIRED(真路径放行不带标签的裸请求 -> 调用方靠「不带标签」降级)
      if (tagged !== (d.provenance !== undefined)) return { kind: 'denied', layer: 'provenance' };
      // 带来源请求的入口只收精确四个自有数据属性(不看原型 / getter / symbol / 不可枚举键),且值通过标量校验
      const snap = tagged ? snapshotTagged(reqIn) : null;
      if (tagged && snap === null) return { kind: 'denied', layer: 'provenance' };
      const req = tagged
        ? (snap as TaggedModelRequest)
        : (() => {
            const r = reqIn as UnauthorizedModelRequest;
            return { ...r, ...(r.paths !== undefined ? { paths: [...r.paths] } : {}) };
          })();
      // 裸请求(无来源标签)不得是 `answer` 用途:类型层之外的运行时闸(预留与扫描之前;夹具 / 无 provenance 的装配也不例外)。
      // 看的是**快照**的用途(后面预留与发送用的同一份),不再读原对象:两次读取给不同值的 getter 绕不过
      // MUTATION-ANCHOR: M-S53B3B-BARE-ANSWER-DENY(去掉 -> 类型断言绕过后,裸 answer 请求可预留并到达适配器)
      if (!tagged && (req as { purpose?: unknown }).purpose === 'answer')
        return { kind: 'denied', layer: 'provenance' };
      // 发送规格及其数据在入口固定一次(深冻结副本):预留等待 / 重试期间改写原对象不影响后续各次装配
      const send =
        tagged && d.provenance !== undefined
          ? d.provenance.capture((req as TaggedModelRequest).send)
          : undefined;
      if (tagged && send === null) return { kind: 'denied', layer: 'provenance' };
      // 适配器入参 = 载荷字段 + 既有请求里的其余原样字段(夹具路径行为不变);扫描专用的 `paths` 发送前剥离
      const extras: Record<string, unknown> = tagged
        ? {}
        : { ...(req as UnauthorizedModelRequest) };
      delete extras['paths'];
      let last: ModelResult = {
        kind: 'protocol_error',
        code: 'no_attempt',
        usage: { kind: 'unknown' },
      };
      for (let attempt = 1; attempt <= d.maxAttempts; attempt++) {
        // 每次迭代(含重试)开头再核一次:能力在两次尝试之间被换 / 作废,第 2 次零请求
        // MUTATION-ANCHOR: M-WIRE-ATTEMPT-EACH-TRY(只在入口检查 -> 重试迭代里被换掉的能力仍能发出第 2 次请求)
        if (attemptDenied()) return { kind: 'denied', layer: 'attempt' };
        // 熔断已打开:来源 / 扫描 / 预检 / 预留之前拒绝(零预留、零账本行、零请求)
        // MUTATION-ANCHOR: M-NETGUARD-BREAKER-BEFORE-RESERVE(去掉 / 挪到预留之后 -> 熔断后仍有新预留或新请求)
        if (breaker.isOpen()) return { kind: 'denied', layer: 'unreachable' };
        // 每次尝试**一次**生成冻结的最终有效载荷:来源校验、扫描、估算、授权、适配器入参都从它取(重试重新生成并重新校验)
        // MUTATION-ANCHOR: M-S53B-PAYLOAD-SINGLE(校验 / 扫描 / 发送改用不同的对象 -> 预留等待期间改写原请求,适配器收到未校验未扫描的字节)
        const dest = d.resolveDestination();
        // 本次尝试独立持有的令牌(每次尝试新建):标签绑它,校验时核对;同号的另一次装配的标签混不进来
        const attemptNonce = Object.freeze({});
        let system: string;
        let user: string;
        let tags: FinalPayload['tags'] = [];
        let exempt: FinalPayload['exempt'] = [];
        let scanPaths: readonly string[];
        if (d.provenance !== undefined && send !== undefined && send !== null) {
          const tr = req as TaggedModelRequest;
          const asm = d.provenance.assemble(send, {
            purpose: tr.purpose,
            call_id: tr.call_id,
            attempt,
            nonce: attemptNonce,
          });
          if (!asm.ok) return { kind: 'denied', layer: 'provenance' };
          ({ system, user, tags, exempt } = asm);
          scanPaths = exempt.map((r) => asm.user.slice(r.start + 'file: '.length, r.end));
        } else {
          const rr = req as UnauthorizedModelRequest;
          system = rr.system;
          user = rr.user;
          scanPaths = rr.paths ?? [];
        }
        const wf = d.wireFacts?.(req.purpose) ?? { protocol: '', model: '' };
        const payload = freezePayload({
          purpose: req.purpose,
          system,
          user,
          max_output_tokens: req.max_output_tokens,
          call_id: req.call_id,
          attempt,
          attempt_nonce: attemptNonce,
          destination: dest,
          adapter: d.adapter.id,
          protocol: wf.protocol,
          model: wf.model,
          tags,
          exempt,
        });
        // 来源校验先于出站扫描(扫描零命中不是放行理由);任一不过 = 该笔零请求、不占预算、不落账
        // MUTATION-ANCHOR: M-S53B-TAG-BEFORE-SCAN(校验移到扫描 / 预留之后 -> 来源不符的正文已被扫描放行或已占预算)
        if (d.provenance !== undefined && !d.provenance.verify(payload).ok)
          return { kind: 'denied', layer: 'provenance' };
        // 最终出站正文扫描:先于预检与预留(命中 = 该笔零请求、不占预算);扫描器抛错一律当命中(fail-closed)
        // MUTATION-ANCHOR: M-S53-OUTBOUND-SCAN-BEFORE-RESERVE(移到 reserve 之后 / 去掉 -> 命中的正文已占预算或已发出)
        if (
          d.outbound !== undefined &&
          outboundHit(
            d.outbound,
            d.outboundPath,
            d.outboundNoEntropy,
            payload.system,
            payload.user,
            scanPaths,
            payload.exempt,
          )
        )
          return { kind: 'denied', layer: 'outbound_scan' };
        // 预检(纯判定,不签凭证):审批已不符就不必占预算,零落账、零外发
        // MUTATION-ANCHOR: M-APPROVAL-PRECHECK
        const pre = d.approvals.check(
          payload.destination,
          ctx.categories,
          payload.purpose,
          d.clock.now(),
        );
        if (!pre.ok) return { kind: 'denied', layer: 'approval' };
        // 预留:答题用途只走答题预算端口(答题账本),其余用途走主账本闸;统一成「凭证 + 自带结算」的句柄
        const cap = reservationOf(d.adapter, payload, payload.max_output_tokens);
        const resv = await reserveFor(payload.purpose, {
          build_id: ctx.buildId,
          call_id: payload.call_id,
          attempt,
          ...cap,
        });
        if (resv.kind === 'denied') return { kind: 'denied', layer: resv.layer };
        // 授权在 reserve 之后、实际发送前签:reserve 可能排队很久,目的地 / 时钟都重新现取(KW1h Q7)
        const auth = authorizeSend(
          d.approvals,
          d.resolveDestination(),
          ctx.categories,
          payload.purpose,
          d.clock.now(),
        );
        if ('kind' in auth) {
          // 晚拒:未发送;预留按全额保守结算,不进入重试
          await resv.settle({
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
            d.adapter.call(
              {
                ...extras,
                purpose: payload.purpose,
                system: payload.system,
                user: payload.user,
                max_output_tokens: payload.max_output_tokens,
                call_id: payload.call_id,
                auth,
                voucher: resv.voucher,
              },
              ac.signal,
            ),
            aborted,
          ]);
        } catch (e) {
          cancel();
          // 编程错误:调用可能已发生,保守按预留全额结算后再抛
          await resv.settle({ kind: 'aborted' });
          throw e;
        }
        cancel();
        if (got === 'aborted' || ac.signal.aborted) {
          // 超时:不释放预留(charged = reserved);晚到的响应被丢弃
          await resv.settle({ kind: 'aborted' });
          last = { kind: 'retryable', cause: 'timeout', usage: { kind: 'unknown' } };
          breaker.record(false);
        } else {
          await resv.settle(got);
          last = got;
          // 与结算同一判据:本次按 not_sent 结算才计入连续未发出
          // MUTATION-ANCHOR: M-NETGUARD-BREAKER-SAME-PREDICATE(改用别的判据 -> 熔断计数与账面 not_sent 不一致)
          breaker.record(isNotSent(got));
        }
        // 本次尝试使熔断打开:不再重试,直接停(该尝试已结算)
        if (breaker.isOpen()) return { kind: 'denied', layer: 'unreachable' };
        if (last.kind !== 'retryable' || attempt >= d.maxAttempts)
          return last.kind === 'ok' ? { ...last, sent_to: auth.destination } : last;
        const wait = Math.min(last.retry_after_ms ?? 0, MAX_RETRY_AFTER_MS);
        if (wait > 0) await d.scheduler.sleep(wait);
      }
      return last;
    },
  };
}
