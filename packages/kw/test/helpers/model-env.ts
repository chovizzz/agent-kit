import { createApprovalGate } from '../../src/approval/gate.js';
import type { Approval } from '../../src/config/types.js';
import { createModelPipeline } from '../../src/model/pipeline.js';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import type { FakeScript } from '../../src/adapters/fake.js';
import type {
  Destination,
  ModelPurpose,
  PipelineResult,
  UnauthorizedModelRequest,
} from '../../src/ports/model.js';
import type { ProvenanceGate, TaggedModelRequest } from '../../src/ports/provenance.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { makeBudgetEnv } from './budget-env.js';
import type { BudgetEnv } from './budget-env.js';

export const FAKE_DEST: Destination = { adapter: 'fake', endpoint: 'none:', account: 'acct' };

export function approvalFor(purpose: Approval['purpose'], over: Partial<Approval> = {}): Approval {
  return {
    id: `ap-${purpose}`,
    purpose,
    adapter: 'fake',
    endpoint: 'none:',
    account: 'acct',
    categories: ['docs'],
    expires_at: '2027-01-01T00:00:00Z',
    approved_by: 'tester',
    approved_on: '2026-05-01',
    ...over,
  };
}
export const allApprovals = (): Approval[] =>
  (['extract', 'verify', 'curate'] as const).map((p) => approvalFor(p));

export const OK_TEXT = '{"candidates":[]}';
export const scriptOf = (...steps: FakeScript['responses'][number]['steps']): FakeScript => ({
  responses: [{ match: {}, steps }],
});

export type ModelEnv = BudgetEnv & {
  adapter: FakeModelAdapter;
  dest: { current: Destination };
  call(
    user: string,
    o?: {
      purpose?: ModelPurpose;
      id?: string;
      out?: number;
      build?: string;
      system?: string;
      /** 正文里原样出现的逻辑路径(出站扫描按路径口径处理)。 */
      paths?: string[];
    },
  ): Promise<PipelineResult>;
  /** 带来源的请求(§19.16):没有 system / user / paths;原样交给管线。 */
  callTagged(req: TaggedModelRequest | Record<string, unknown>): Promise<PipelineResult>;
  /** 适配器实际收到的正文(按调用顺序)。 */
  sent: Array<{ system: string; user: string }>;
  /** 适配器收到的请求的其余关键字段(用途 / call_id / 输出上限 / 授权凭证里的用途)。 */
  reqs: Array<{
    purpose: string;
    call_id: string;
    max_output_tokens: number;
    auth_purpose: string | undefined;
  }>;
  /** 适配器收到的请求里是否带着扫描专用的 `paths`(必须恒为 false)。 */
  pathsSeen: boolean[];
  /** 预留被调用的次数,及每次收到的入参(用途 / call_id / 上界 / 输出上限)。 */
  reserves: {
    n: number;
    args: Array<{ purpose: string; call_id: string; input_upper: number; output_cap: number }>;
  };
  /** 发送前审批预检(`check`)被调用的次数。 */
  approvalChecks: { n: number };
};

/** 预留额 = system 字节 + user 字节 + output_cap;`call('x'.repeat(700), {out:100})` 预留 800。 */
export function makeModelEnv(
  o: Parameters<typeof makeBudgetEnv>[0] & {
    script: FakeScript;
    approvals?: Approval[];
    maxAttempts?: number;
    judge?: ConstructorParameters<typeof FakeModelAdapter>[0]['judge'];
    /** 适配器 delay_ms 步骤的虚拟休眠(缺省立即返回);测试可给一个由自己放行的 Promise。 */
    hold?: Promise<void>;
    /** 最终出站正文扫描(KW5 S5.3);缺省不给 = 既有行为。 */
    outbound?: Scanner;
    /** 请求 `paths` 的扫描器(缺省 = 对每个路径组件用 `outbound` 扫)。 */
    outboundPath?: Scanner;
    /** 内置 + 自定义规则、不含熵的原文扫描器(声明了 `paths` 时在原文上再扫一遍)。 */
    outboundNoEntropy?: Scanner;
    /** 预算预留被调用时触发(拿到管线收到的入参对象,可在此改写它,模拟预留等待期间的并发改写)。 */
    onReserve?: (live: UnauthorizedModelRequest) => void;
    /** 来源标签闸(§19.16):给了 = 真路径强制来源标签;不给 = 既有行为。 */
    provenance?: ProvenanceGate;
    /** attempt 登记前置(§19.26-w4):给了 = 真路径;不给 = 既有行为。 */
    attemptGuard?: () => void;
  },
): ModelEnv {
  const env = makeBudgetEnv(o);
  const approvals = createApprovalGate({ approvals: o.approvals ?? allApprovals() });
  const adapter = new FakeModelAdapter({
    script: o.script,
    verifier: approvals,
    vouchers: { claim: (v, x) => env.gate.claimVoucher(v, x) },
    ...(o.judge ? { judge: o.judge } : {}),
    // KW1h:脚本含 delay_ms 而无 sleep 会被适配器构造拒绝;缺省给立即返回的虚拟休眠
    sleep: o.hold ? () => o.hold as Promise<void> : async () => undefined,
  });
  const dest = { current: FAKE_DEST };
  const sent: Array<{ system: string; user: string }> = [];
  const pathsSeen: boolean[] = [];
  const reqs: ModelEnv['reqs'] = [];
  const realCall = adapter.call.bind(adapter);
  (adapter as { call: typeof adapter.call }).call = (r, s) => {
    pathsSeen.push('paths' in r);
    sent.push({ system: r.system, user: r.user });
    reqs.push({
      purpose: r.purpose,
      call_id: r.call_id,
      max_output_tokens: r.max_output_tokens,
      // 裸适配器用例故意不带 auth(类型外的入参):记录不得先于适配器自己的 fail-closed 检查抛错
      auth_purpose: (r.auth as typeof r.auth | undefined)?.purpose,
    });
    return realCall(r, s);
  };
  const reserves: ModelEnv['reserves'] = { n: 0, args: [] };
  const approvalChecks = { n: 0 };
  let live: UnauthorizedModelRequest | null = null;
  const pipeline = createModelPipeline({
    budget: {
      reserve: (r) => {
        reserves.n++;
        reserves.args.push({
          purpose: r.purpose,
          call_id: r.call_id,
          input_upper: r.input_upper,
          output_cap: r.output_cap,
        });
        if (o.onReserve !== undefined && live !== null) o.onReserve(live);
        return env.gate.reserve(r);
      },
      settle: (a, b) => env.gate.settle(a, b),
    },
    approvals: {
      check: (...a) => {
        approvalChecks.n++;
        return approvals.check(...a);
      },
      authorize: (...a) => approvals.authorize(...a),
    },
    adapter,
    clock: env.clock,
    scheduler: env.sched,
    resolveDestination: () => dest.current,
    timeoutMs: o.timeoutMs ?? 120_000,
    maxAttempts: o.maxAttempts ?? 3,
    ...(o.outbound !== undefined ? { outbound: o.outbound } : {}),
    ...(o.outboundPath !== undefined ? { outboundPath: o.outboundPath } : {}),
    ...(o.outboundNoEntropy !== undefined ? { outboundNoEntropy: o.outboundNoEntropy } : {}),
    ...(o.provenance !== undefined ? { provenance: o.provenance } : {}),
    ...(o.attemptGuard !== undefined ? { attemptGuard: o.attemptGuard } : {}),
  });
  let n = 0;
  return {
    ...env,
    adapter,
    dest,
    sent,
    reqs,
    pathsSeen,
    reserves,
    approvalChecks,
    callTagged(req) {
      live = req as unknown as UnauthorizedModelRequest; // onReserve 可改写它,模拟预留等待期间的并发改写
      return pipeline.call(req as TaggedModelRequest, { buildId: 'b-1', categories: ['docs'] });
    },
    call(user, c = {}) {
      live = {
        purpose: c.purpose ?? 'extract',
        system: c.system ?? '',
        user,
        max_output_tokens: c.out ?? 100,
        call_id: c.id ?? `call-${n++}`,
        ...(c.paths !== undefined ? { paths: c.paths } : {}),
      };
      return pipeline.call(live, { buildId: c.build ?? 'b-1', categories: ['docs'] });
    },
  };
}
