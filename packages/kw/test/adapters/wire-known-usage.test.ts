import { describe, expect, it } from 'vitest';
import { claudeApiCodec } from '../../src/adapters/wire-claude-api.js';
import { gatewayCodec } from '../../src/adapters/wire-gateway.js';
import { settleCalc } from '../../src/budget/accounting.js';
import type { WireCodec } from '../../src/ports/wire.js';
import { cBody, cUsage, gBody, gUsage } from './vendors.js';

/** 验收第 2 轮 #1:文本被拒绝时,已严格校验的用量仍要带回,否则预算按预留全额结算而漏判超额。 */
const dec = (c: WireCodec, b: unknown) =>
  c.decode({ status: 200, headers: {}, body: new TextEncoder().encode(JSON.stringify(b)) });
const exact = (i: number, o: number) => ({ kind: 'exact', input_tokens: i, output_tokens: o });

describe('解码拒绝文本时保留已知用量', () => {
  const RESERVED = 10;
  const gu = gUsage(500, 500);
  const cu = cUsage(500, 500);
  const cases: Array<[string, WireCodec, unknown, string]> = [
    ['gateway unexpected_finish', gatewayCodec, gBody(null, 'tool_calls', gu), 'unexpected_finish'],
    ['gateway content 非字符串', gatewayCodec, gBody(null, 'stop', gu), 'bad_response'],
    [
      'gateway message 非对象',
      gatewayCodec,
      { choices: [{ message: 1, finish_reason: 'stop' }], usage: gu },
      'bad_response',
    ],
    ['gateway choices 数量不符', gatewayCodec, { choices: [], usage: gu }, 'bad_response'],
    ['claude unexpected_finish', claudeApiCodec, cBody([], 'tool_use', cu), 'unexpected_finish'],
    [
      'claude 含非文本块',
      claudeApiCodec,
      cBody([{ type: 'thinking', thinking: 'z' }], 'end_turn', cu),
      'bad_response',
    ],
    ['claude 无文本块', claudeApiCodec, cBody([], 'end_turn', cu), 'bad_response'],
    [
      'claude content 非数组',
      claudeApiCodec,
      { stop_reason: 'end_turn', content: 'x', usage: cu },
      'bad_response',
    ],
  ];
  for (const [name, codec, body, code] of cases) {
    it(`${name}:协议错误 + 精确用量 -> 结算 overrun(不是 unknown_full)`, () => {
      const r = dec(codec, body);
      expect(r).toMatchObject({ kind: 'protocol_error', code, usage: exact(500, 500) });
      expect(settleCalc(RESERVED, r as never)).toMatchObject({ reason: 'overrun', charged: 1000 });
    });
  }
  it('用量本身缺失 / 非法时仍为 unknown(不凭空信任)', () => {
    expect(dec(gatewayCodec, gBody(null, 'tool_calls'))).toMatchObject({
      usage: { kind: 'unknown' },
    });
    const bad = { input_tokens: -1, output_tokens: 1 };
    expect(dec(claudeApiCodec, cBody([], 'tool_use', bad))).toMatchObject({
      usage: { kind: 'unknown' },
    });
  });
});
