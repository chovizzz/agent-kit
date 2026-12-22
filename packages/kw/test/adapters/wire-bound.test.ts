import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createHttpModelAdapter } from '../../src/adapters/http-adapter.js';
import { httpWireVersion } from '../../src/adapters/registry.js';
import { claudeApiCodec } from '../../src/adapters/wire-claude-api.js';
import { gatewayCodec } from '../../src/adapters/wire-gateway.js';
import { gatewayResponsesCodec } from '../../src/adapters/wire-gateway-responses.js';
import {
  PROVIDER_OVERHEAD_TOKENS,
  WIRE_OVERHEAD_BYTES,
  jsonBytes,
  roleModelNames,
  wireInputUpperBound,
} from '../../src/adapters/wire-bound.js';
import type { WireCodec } from '../../src/ports/wire.js';
import { KwError } from '../../src/ports/errors.js';
import { holds } from '../helpers/prop.js';

/**
 * S5.3b-1:不经适配器的纯 codec 上界。两块独立的证明:
 * (1) 与同一编解码的适配器 `inputUpperBound` 相等(同源);
 * (2) 不低于该编解码实际编码出的请求体字节数(独立基准:共用一处错误也会让 (1) 成立,所以 (2) 才是上界的证明),
 *     覆盖 real 下支持的每个 wire_version、转义膨胀与 Unicode 边界。
 */
const utf8 = new TextEncoder();
const CODECS: Array<[string, WireCodec, 'gateway' | 'claude-api']> = [
  ['gateway chat', gatewayCodec, 'gateway'],
  ['gateway responses', gatewayResponsesCodec, 'gateway'],
  ['claude-api', claudeApiCodec, 'claude-api'],
];
const MODELS = ['m-e', 'model-verify-long-name-0123456789', 'm-c'] as const;
const modelMap = { extract: MODELS[0], verify: MODELS[1], curate: MODELS[2] };

function adapterOf(codec: WireCodec, id: 'gateway' | 'claude-api') {
  return createHttpModelAdapter({
    id,
    codec,
    transport: { post: () => Promise.reject(new Error('unused')) },
    secret: () => 'unused',
    models: modelMap,
    temperature: 0,
    verifier: {} as never,
    vouchers: {} as never,
  });
}

describe.each(CODECS)('wireInputUpperBound:%s', (_n, codec, id) => {
  const adapter = adapterOf(codec, id);
  const arb = fc.record({
    system: fc.string({ unit: 'binary', maxLength: 300 }),
    user: fc.string({ unit: 'binary', maxLength: 300 }),
  });
  it('(1) 与同编解码适配器的 inputUpperBound 相等(任意字符串,含孤立代理项 / 控制字符)', async () => {
    await holds(
      fc.property(arb, (r) => {
        expect(wireInputUpperBound(codec.wire_version, MODELS, r)).toBe(adapter.inputUpperBound(r));
      }),
      { numRuns: 200 },
    );
  });
  it('(2) 不低于实际编码请求体的字节数(独立基准;最长模型名、温度与输出上限取极端值)', async () => {
    await holds(
      fc.property(arb, fc.integer({ min: 1, max: 2_000_000 }), (r, cap) => {
        const wire = codec.encode(
          { system: r.system, user: r.user, max_output_tokens: cap },
          { model: MODELS[1], temperature: 0.123456789 },
        );
        expect(wireInputUpperBound(codec.wire_version, MODELS, r)).toBeGreaterThanOrEqual(
          utf8.encode(wire.body).length,
        );
      }),
      { numRuns: 200 },
    );
  });
  it('(2) 转义膨胀边界:控制字符 / 引号 / 反斜杠 / 代理对每字符膨胀到 6 字节仍被覆盖', async () => {
    for (const s of [
      '\u0000'.repeat(500),
      '"\\'.repeat(250),
      '\ud800'.repeat(200),
      '😀'.repeat(200),
    ]) {
      const wire = codec.encode(
        { system: s, user: s, max_output_tokens: 512 },
        { model: MODELS[1], temperature: 1 },
      );
      expect(
        wireInputUpperBound(codec.wire_version, MODELS, { system: s, user: s }),
      ).toBeGreaterThanOrEqual(utf8.encode(wire.body).length);
    }
  });
  it('负:去掉固定信封开销就低于实际请求体(空请求即暴露)——信封常量真的被计入', async () => {
    const empty = { system: '', user: '' };
    const wire = codec.encode(
      { system: '', user: '', max_output_tokens: 512 },
      { model: MODELS[1], temperature: 0 },
    );
    const bound = wireInputUpperBound(codec.wire_version, MODELS, empty);
    expect(bound).toBe(
      jsonBytes('') * 2 + jsonBytes(MODELS[1]) + WIRE_OVERHEAD_BYTES + PROVIDER_OVERHEAD_TOKENS,
    );
    expect(bound - PROVIDER_OVERHEAD_TOKENS - WIRE_OVERHEAD_BYTES).toBeLessThan(
      utf8.encode(wire.body).length,
    );
  });
  it('M-WIRE-PROVIDER-OVERHEAD:内容很小时上界也不小于服务端余量 + 内容', () => {
    expect(PROVIDER_OVERHEAD_TOKENS).toBe(4096);
    // 合成的中英混排判定形状请求,system + user 约 1.1 KB(实跑中同量级请求计了 3813 个输入 token)
    const shaped = {
      system: 'Judge whether the quote supports each field. '.repeat(4),
      user: '合成证据 synthetic evidence line 01;'.repeat(22),
    };
    const size = utf8.encode(shaped.system).length + utf8.encode(shaped.user).length;
    expect(size).toBeGreaterThan(1000);
    expect(size).toBeLessThan(1200);
    for (const r of [{ system: '', user: '' }, { system: 's', user: '短' }, shaped]) {
      const content = utf8.encode(r.system).length + utf8.encode(r.user).length;
      expect(wireInputUpperBound(codec.wire_version, MODELS, r)).toBeGreaterThanOrEqual(
        PROVIDER_OVERHEAD_TOKENS + content,
      );
    }
    expect(wireInputUpperBound(codec.wire_version, MODELS, shaped)).toBeGreaterThanOrEqual(3813);
  });
});

describe('wireInputUpperBound:拒绝不认识的输入', () => {
  it('real 支持的每个 wire_version(经选择器取得)都认识', async () => {
    for (const v of [
      httpWireVersion('gateway'),
      httpWireVersion('gateway', 'responses'),
      httpWireVersion('claude-api'),
    ])
      expect(() => wireInputUpperBound(v, MODELS, { system: 's', user: 'u' })).not.toThrow();
  });
  it('未知 wire_version -> E_CONFIG(不退化成缺省上界);空模型名表 -> E_CONFIG_HALF', async () => {
    for (const v of ['', 'x@1', 'openai-responses@2026-13', gatewayCodec.wire_version + ' ']) {
      let e: unknown;
      try {
        wireInputUpperBound(v, MODELS, { system: 's', user: 'u' });
      } catch (x) {
        e = x;
      }
      expect(e).toBeInstanceOf(KwError);
      expect((e as KwError).code).toBe('E_CONFIG');
    }
    let h: unknown;
    try {
      wireInputUpperBound(gatewayCodec.wire_version, [], { system: 's', user: 'u' });
    } catch (x) {
      h = x;
    }
    expect((h as KwError).code).toBe('E_CONFIG_HALF');
  });
});

/** CONTRACT §19.26-wa1:模型名表由 `roleModelNames` 一处产出;适配器 / build / 合成批 / eval 同源。 */
describe('roleModelNames:运行期模型名表(同源)', () => {
  const name = fc.string({ minLength: 1, maxLength: 80 });
  const models = fc.record({ extract: name, verify: name, curate: name });
  const req = fc.record({
    system: fc.string({ maxLength: 120 }),
    user: fc.string({ maxLength: 120 }),
  });
  it('P-W1a:估算(roleModelNames 表)恒等于真适配器的 inputUpperBound(三个编解码)', async () => {
    for (const [, codec, id] of CODECS)
      await holds(
        fc.property(models, req, (m, r) => {
          expect(wireInputUpperBound(codec.wire_version, roleModelNames(m), r)).toBe(
            createHttpModelAdapter({
              id,
              codec,
              transport: { post: () => Promise.reject(new Error('unused')) },
              secret: () => 'unused',
              models: m,
              temperature: 0,
              verifier: {} as never,
              vouchers: {} as never,
            }).inputUpperBound(r),
          );
        }),
        { numRuns: 60 },
      );
  });
  it('P-W1b:eval 表(角色名 + 答题模型名)的上界不低于适配器的', async () => {
    await holds(
      fc.property(models, name, req, (m, a, r) => {
        const v = gatewayCodec.wire_version;
        expect(wireInputUpperBound(v, [...roleModelNames(m), a], r)).toBeGreaterThanOrEqual(
          wireInputUpperBound(v, roleModelNames(m), r),
        );
      }),
      { numRuns: 100 },
    );
  });
  it('P-W1c:把任一角色名换成更长串,上界不降;只含三个已知键(多余键不改表)', async () => {
    await holds(
      fc.property(models, fc.constantFrom('extract', 'verify', 'curate'), req, (m, k, r) => {
        const v = gatewayCodec.wire_version;
        const longer = { ...m, [k]: m[k as 'extract'] + 'zz' };
        expect(wireInputUpperBound(v, roleModelNames(longer), r)).toBeGreaterThanOrEqual(
          wireInputUpperBound(v, roleModelNames(m), r),
        );
      }),
      { numRuns: 100 },
    );
    expect(
      roleModelNames({ extract: 'a', verify: 'b', curate: 'c', answer: 'zzzzzz' } as never),
    ).toEqual(['a', 'b', 'c']);
  });
});
