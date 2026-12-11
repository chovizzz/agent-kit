import { describe, expect, it } from 'vitest';
import { gatewayCodec } from '../../src/adapters/wire-gateway.js';
import { gBody as body, gUsage as usage, gatewayVendor } from './vendors.js';
import { runWireSuite } from './wire-suite.js';

runWireSuite(gatewayVendor);

describe('gateway 专属', () => {
  const dec = (b: unknown) =>
    gatewayCodec.decode({
      status: 200,
      headers: {},
      body: new TextEncoder().encode(JSON.stringify(b)),
    });
  it('finish_reason=content_filter -> policy_refusal;message.refusal 非空 -> policy_refusal', () => {
    expect(dec(body(null, 'content_filter', usage(2, 0)))).toMatchObject({
      kind: 'policy_refusal',
    });
    expect(dec(body('x', 'stop', usage(2, 0), 'no'))).toMatchObject({ kind: 'policy_refusal' });
  });
  it('choices 不是恰好 1 个 / finish_reason 缺失 -> bad_response', () => {
    const two = {
      ...body('a', 'stop'),
      choices: [body('a', 'stop')['choices'], body('b', 'stop')['choices']].flat(),
    };
    expect(dec(two)).toMatchObject({ code: 'bad_response' });
    expect(dec(body('a', undefined, usage(1, 1)))).toMatchObject({ code: 'bad_response' });
    expect(dec(body('a', null, usage(1, 1)))).toMatchObject({ code: 'bad_response' });
  });
  it('固定 Authorization: Bearer(M-CRED-SPLIT 的另一半:值只由 authHeader 产生)', () => {
    expect(gatewayCodec.authHeader('abc')).toEqual({ name: 'authorization', value: 'Bearer abc' });
  });
});
