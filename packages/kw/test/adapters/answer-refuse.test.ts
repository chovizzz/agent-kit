import { describe, expect, it } from 'vitest';
import { createApprovalGate } from '../../src/approval/gate.js';
import {
  createClaudeCliAdapter,
  CLI_ACCOUNT,
  CLI_ENDPOINT,
} from '../../src/adapters/claude-cli.js';
import { createHttpModelAdapter } from '../../src/adapters/http-adapter.js';
import { gatewayCodec } from '../../src/adapters/wire-gateway.js';
import { createVoucherIssuer } from '../../src/budget/voucher.js';
import type { ModelRequest } from '../../src/ports/model.js';
import type { HttpTransport } from '../../src/ports/http.js';
import type { ProcessRunner } from '../../src/ports/process.js';
import { approvalFor } from '../helpers/model-env.js';

/**
 * KW5 S5.3b-3b:claude-cli 与**没配答题模型**的 HTTP 适配器(build / 合成批的装配都是这种)对 `answer` 用途恒拒
 * `protocol_error answer_not_supported`:比较在读密钥、编码、起子进程、联网之前。即使审批与凭证都通过(分发检查放行),也走不到任何传输。
 * 配了答题模型的 HTTP 适配器按闸放行(CONTRACT §19.26-c6),见 `answer-http.test.ts`。
 */
const NOW = new Date('2026-06-01T08:00:00Z');
const models = { extract: 'm-x', verify: 'm-v', curate: 'm-c' };

function reqFor(
  adapterId: string,
  endpoint: string,
  account: string,
  purpose: ModelRequest['purpose'],
) {
  const dest = { adapter: adapterId, endpoint, account };
  const gate = createApprovalGate({
    approvals: [approvalFor(purpose, dest)],
  });
  const issuer = createVoucherIssuer(new Uint8Array(32), () => undefined);
  const a = gate.authorize(dest, ['docs'], purpose, NOW);
  if ('kind' in a) throw new Error('denied');
  const request: ModelRequest = {
    purpose,
    system: 'SYS',
    user: 'USER',
    max_output_tokens: 16,
    call_id: 'c0',
    auth: a,
    voucher: issuer.issue('b', 'c0', 0, 10 ** 12, 10 ** 12, 10 ** 12),
  };
  return { gate, issuer, request };
}
const live = new AbortController().signal;

describe('没有答题入口的真适配器恒拒 answer', () => {
  it('HTTP 没配答题模型:不读密钥、不联网,返回 protocol_error answer_not_supported', async () => {
    const e = reqFor('gateway', 'https://example.invalid/v1', 'acct', 'answer');
    let posts = 0;
    let encodes = 0;
    let secrets = 0;
    const transport: HttpTransport = {
      post: () => {
        posts++;
        return Promise.reject(new Error('must not be called'));
      },
    };
    const adapter = createHttpModelAdapter({
      id: 'gateway',
      // 编码哨兵:拒绝必须在编码之前(不只是在取密钥之前)
      codec: {
        ...gatewayCodec,
        encode: (...a) => {
          encodes++;
          return gatewayCodec.encode(...a);
        },
      },
      transport,
      secret: () => {
        secrets++;
        return 'synthetic-credential';
      },
      models,
      temperature: 0,
      verifier: e.gate,
      vouchers: e.issuer,
    });
    const r = await adapter.call(e.request, live);
    expect(r).toMatchObject({ kind: 'protocol_error', code: 'answer_not_supported' });
    expect(encodes).toBe(0);
    expect(posts).toBe(0);
    expect(secrets).toBe(0);
  });
  it('claude-cli:不起子进程 连版本探测都没有、不读密钥', async () => {
    const e = reqFor('claude-cli', CLI_ENDPOINT, CLI_ACCOUNT, 'answer');
    let runs = 0;
    let secrets = 0;
    const runner: ProcessRunner = {
      run: () => {
        runs++;
        return Promise.reject(new Error('must not be called'));
      },
    };
    const adapter = createClaudeCliAdapter({
      models,
      verifier: e.gate,
      vouchers: e.issuer,
      runner,
      executable: '/opt/claude-stub',
      workDir: '/sandbox/work',
      homeDir: '/sandbox/home',
      pathEnv: '/usr/bin',
      expectedVersion: '9.9.9',
      secret: () => {
        secrets++;
        return 'synthetic-credential';
      },
    });
    const r = await adapter.call(e.request, live);
    expect(r).toMatchObject({ kind: 'protocol_error', code: 'answer_not_supported' });
    expect(runs).toBe(0);
    expect(secrets).toBe(0);
  });
  it('对照:同一装配下 extract 用途不被这道闸拒 闸只针对 answer', async () => {
    const e = reqFor('gateway', 'https://example.invalid/v1', 'acct', 'extract');
    let posts = 0;
    const adapter = createHttpModelAdapter({
      id: 'gateway',
      codec: gatewayCodec,
      transport: {
        post: () => {
          posts++;
          return Promise.reject(new Error('stop'));
        },
      },
      secret: () => 'synthetic-credential',
      models,
      temperature: 0,
      verifier: e.gate,
      vouchers: e.issuer,
    });
    const r = await adapter.call(e.request, live);
    expect(posts).toBe(1);
    expect(r).not.toMatchObject({ code: 'answer_not_supported' });
  });
});
