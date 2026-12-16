import { createApprovalGate } from '../../src/approval/gate.js';
import type { Approval } from '../../src/config/types.js';
import { createModelPipeline } from '../../src/model/pipeline.js';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import type { FakeScript } from '../../src/adapters/fake.js';
import type { Destination, ModelPurpose, PipelineResult } from '../../src/ports/model.js';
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
    o?: { purpose?: ModelPurpose; id?: string; out?: number; build?: string },
  ): Promise<PipelineResult>;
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
  const pipeline = createModelPipeline({
    budget: env.gate,
    approvals,
    adapter,
    clock: env.clock,
    scheduler: env.sched,
    resolveDestination: () => dest.current,
    timeoutMs: o.timeoutMs ?? 120_000,
    maxAttempts: o.maxAttempts ?? 3,
    ...(o.outbound !== undefined ? { outbound: o.outbound } : {}),
  });
  let n = 0;
  return {
    ...env,
    adapter,
    dest,
    call(user, c = {}) {
      return pipeline.call(
        {
          purpose: c.purpose ?? 'extract',
          system: '',
          user,
          max_output_tokens: c.out ?? 100,
          call_id: c.id ?? `call-${n++}`,
        },
        { buildId: c.build ?? 'b-1', categories: ['docs'] },
      );
    },
  };
}
