import { describe, expect, it } from 'vitest';
import { createGatewayProbe } from '../../src/adapters/gateway-probe.js';
import type { HttpGetter } from '../../src/ports/http.js';

const MODEL = JSON.stringify({ type: 'model', id: 'resolved' });

const probe = (status: (path: string) => number, seen: string[] = [], body = MODEL) => {
  const getter: HttpGetter = {
    async get(_e, req, cred) {
      seen.push(`${req.path} ${cred.name} ${req.headers['anthropic-version'] ?? '-'}`);
      return { status: status(req.path), headers: {}, body: new TextEncoder().encode(body) };
    },
  };
  return createGatewayProbe({ getter: () => getter, after: () => () => undefined });
};

const base = {
  endpoint: ['https:', '', 'gateway.example.invalid'].join('/'),
  credential: 'synthetic',
  allowLoopbackHttp: false,
  timeoutMs: 1000,
};

describe('网关连通检查', () => {
  it('claude-api:逐个查模型;404 -> model_missing', async () => {
    const seen: string[] = [];
    const run = probe((p) => (p.endsWith('/m2') ? 404 : 200), seen);
    expect(await run({ ...base, adapter: 'claude-api', models: ['m1'] })).toBe('ok');
    expect(await run({ ...base, adapter: 'claude-api', models: ['m1', 'm2'] })).toBe(
      'model_missing',
    );
    expect(seen[0]).toBe('/v1/models/m1 x-api-key 2023-06-01');
  });
  it.each(['[]', '', '<html>', 'null', '{"type":"model"}', '{"id":"m1"}'])(
    'claude-api:200 但不是模型对象(%s)-> bad_response',
    async (body) => {
      const run = probe(() => 200, [], body);
      expect(await run({ ...base, adapter: 'claude-api', models: ['m1'] })).toBe('bad_response');
    },
  );
  it('claude-api:带路径分隔的模型名不进请求路径', async () => {
    const seen: string[] = [];
    const run = probe(() => 200, seen);
    expect(await run({ ...base, adapter: 'claude-api', models: ['a/b'] })).toBe('model_missing');
    expect(seen).toEqual([]);
  });
  it('gateway:清单形状不对 -> bad_response', async () => {
    const run = probe(() => 200, [], '[]');
    expect(await run({ ...base, adapter: 'gateway', models: ['m'] })).toBe('bad_response');
  });
});
