import { createApprovalGate } from '../../src/approval/gate.js';
import { createHttpTransport } from '../../src/adapters/http-transport.js';
import { httpAdapterFactories } from '../../src/adapters/registry.js';
import { createVoucherIssuer } from '../../src/budget/voucher.js';
import type { HttpTransport } from '../../src/ports/http.js';
import type { ModelAdapter, ModelRequest } from '../../src/ports/model.js';
import { approvalFor } from './model-env.js';
import { parseCassette, startReplayServer } from './replay-server.js';
import type { ReplayServer } from './replay-server.js';
import { claudeVendor, gatewayVendor, responsesVendor } from '../adapters/vendors.js';
import type { Vendor } from '../adapters/wire-suite.js';

/** 凭据哨兵:运行时拼装,不整串出现在源码里(A10)。 */
export const KEY = ['sk', 'test', 'sentinel', 'only'].join('-');
export const NOW = new Date('2026-06-01T08:00:00Z');
export type Kind = 'gateway' | 'claude-api';
/** 适配器 + 协议的组合:`gateway-responses` = adapter gateway + `model.protocol: responses`。 */
export type Variant = Kind | 'gateway-responses';
export const adapterOf = (v: Variant): Kind => (v === 'gateway-responses' ? 'gateway' : v);
export const VENDORS: Record<Variant, Vendor> = {
  gateway: gatewayVendor,
  'claude-api': claudeVendor,
  'gateway-responses': responsesVendor,
};

export type HttpEnv = {
  kind: Kind;
  vendor: Vendor;
  server: ReplayServer;
  adapter: ModelAdapter;
  /** 授权与 voucher 都随本次请求签出(绑定语义同 KW1h)。 */
  req(over?: Partial<ModelRequest>): ModelRequest;
  secretCalls(): number;
  gate: ReturnType<typeof createApprovalGate>;
  close(): Promise<void>;
};

export async function makeHttpEnv(
  variant: Variant,
  cassette: unknown,
  o: {
    basePath?: string;
    transport?: HttpTransport;
    secret?: () => string;
    allowMismatch?: boolean;
    temperature?: number;
    models?: { extract: string; verify: string; curate: string };
  } = {},
): Promise<HttpEnv> {
  const kind = adapterOf(variant);
  const vendor = VENDORS[variant];
  const server = await startReplayServer(parseCassette(cassette), {
    expectCred: vendor.auth(KEY),
    captureHeaders: ['x-kw-call-id'],
  });
  const endpoint = server.origin + (o.basePath ?? '');
  const gate = createApprovalGate({
    approvals: (['extract', 'verify', 'curate'] as const).map((p) =>
      approvalFor(p, { adapter: kind, endpoint, account: 'acct' }),
    ),
  });
  const issuer = createVoucherIssuer(new Uint8Array(32), () => undefined);
  let secretCalls = 0;
  const pick = o.secret ?? ((): string => KEY);
  const adapter = httpAdapterFactories[kind]({
    ...(variant === 'gateway-responses' ? { protocol: 'responses' as const } : {}),
    models: o.models ?? { extract: 'm-extract', verify: 'm-verify', curate: 'm-curate' },
    temperature: o.temperature ?? 0,
    verifier: gate,
    vouchers: issuer,
    transport: o.transport ?? createHttpTransport({ allowLoopbackHttp: true }),
    secret: () => {
      secretCalls++;
      return pick();
    },
  });
  let n = 0;
  return {
    kind,
    vendor,
    server,
    adapter,
    gate,
    secretCalls: () => secretCalls,
    req(over = {}) {
      const purpose = over.purpose ?? 'extract';
      const callId = over.call_id ?? `call-${n}`;
      const a = gate.authorize(
        { adapter: kind, endpoint, account: 'acct' },
        ['docs'],
        purpose,
        NOW,
      );
      if ('kind' in a) throw new Error('denied');
      return {
        purpose,
        system: 'SYS',
        user: 'user text',
        max_output_tokens: 64,
        call_id: callId,
        auth: a,
        voucher: issuer.issue('b', callId, n++, 10 ** 12, 10 ** 12, 10 ** 12),
        ...over,
      };
    },
    close: () => server.close({ allowMismatch: o.allowMismatch ?? false }),
  };
}
