import { createApprovalGate } from '../../src/approval/gate.js';
import { FakeModelAdapter } from '../../src/adapters/fake.js';
import type { FakeStep } from '../../src/adapters/fake.js';
import { createVoucherIssuer } from '../../src/budget/voucher.js';
import type { ModelRequest } from '../../src/ports/model.js';
import { runAdapterContract } from '../adapters/contract-suite.js';
import type { Arrange, Harness, Session } from '../adapters/contract-suite.js';
import { FAKE_DEST, allApprovals } from '../helpers/model-env.js';
import { NOW, makeHttpEnv } from '../helpers/http-adapter-env.js';
import type { Variant as Kind } from '../helpers/http-adapter-env.js';

/** 放行线 1:同一份契约套件跑 fake、gateway@stub、claude-api@stub(真适配器对回环录放桩)。 */

const FAKE_STEP: Record<Arrange, FakeStep> = {
  ok: { ok: { text: 'T' } },
  policy_refusal: { policy_refusal: { code: 'x' } },
  rate_limit: { retryable: { cause: 'rate_limit' } },
  server_error: { retryable: { cause: 'server_error' } },
  network: { retryable: { cause: 'network' } },
  protocol_error: { protocol_error: { code: 'x' } },
  garbage: { usage_unknown: { text: 'T' } },
  hang: { hang: true },
};

const fakeHarness: Harness = {
  name: 'fake',
  emitsUsageUnknownKind: true,
  overhead: 0,
  preAbortZeroReach: false,
  async open(a): Promise<Session> {
    const gate = createApprovalGate({ approvals: allApprovals() });
    const issuer = createVoucherIssuer(new Uint8Array(32), () => undefined);
    const adapter = new FakeModelAdapter({
      script: { responses: [{ match: {}, steps: [FAKE_STEP[a]] }] },
      verifier: gate,
      vouchers: issuer,
    });
    let n = 0;
    return {
      adapter,
      reached: () => adapter.calls,
      request(over = {}): ModelRequest {
        const purpose = over.purpose ?? 'extract';
        const callId = over.call_id ?? `call-${n}`;
        const auth = gate.authorize(FAKE_DEST, ['docs'], purpose, NOW);
        if ('kind' in auth) throw new Error('denied');
        return {
          purpose,
          system: 'SYS',
          user: 'user text',
          max_output_tokens: 64,
          call_id: callId,
          auth,
          voucher: issuer.issue('b', callId, n++, 10 ** 9, 10 ** 9, 10 ** 6),
          ...over,
        };
      },
      close: async () => undefined,
    };
  },
};

function httpHarness(kind: Kind): Harness {
  return {
    name: `${kind}@stub`,
    emitsUsageUnknownKind: false,
    overhead: 1024,
    preAbortZeroReach: true,
    async open(a): Promise<Session> {
      const v = (await import('../helpers/http-adapter-env.js')).VENDORS[kind];
      const step: Record<Arrange, unknown> = {
        ok: { respond: { status: 200, body: JSON.stringify(v.ok('T', v.usage(1, 1))) } },
        policy_refusal: {
          respond: { status: 200, body: JSON.stringify(v.refusal(v.usage(5, 0))) },
        },
        rate_limit: { respond: { status: 429, headers: { 'retry-after': '1' }, body: '{}' } },
        server_error: { respond: { status: 503, body: '{}' } },
        network: { respond: { status: 200, reset: true } },
        protocol_error: { respond: { status: 401, body: '{}' } },
        garbage: { respond: { status: 200, body: '{"x":1}' } },
        hang: { respond: { status: 200, hang: true } },
      };
      const env = await makeHttpEnv(kind, { steps: [step[a]] });
      return {
        adapter: env.adapter,
        request: (over) => env.req(over),
        reached: () => env.server.connections,
        seenCallIds: () => env.server.requests.map((r) => r.captured['x-kw-call-id'] ?? ''),
        closedEarly: () => env.server.closedEarly,
        secretCalls: () => env.secretCalls(),
        close: () => env.close(),
      };
    },
  };
}

runAdapterContract(fakeHarness);
runAdapterContract(httpHarness('gateway'));
runAdapterContract(httpHarness('claude-api'));
runAdapterContract(httpHarness('gateway-responses'));
