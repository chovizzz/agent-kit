import { describe, expect, it } from 'vitest';
import { claudeApiCodec } from '../../src/adapters/wire-claude-api.js';
import { cBody as body, cUsage as usage, claudeVendor } from './vendors.js';
import { runWireSuite } from './wire-suite.js';

const text = (t: unknown): unknown[] => [{ type: 'text', text: t }];

runWireSuite(claudeVendor);

describe('claude-api 专属', () => {
  it('固定 anthropic-version 头(文档要求必带)', () => {
    const w = claudeApiCodec.encode(
      { system: 's', user: 'u', max_output_tokens: 5, call_id: 'c' },
      { model: 'm', temperature: 0 },
    );
    expect(w.headers['anthropic-version']).toBe('2023-06-01');
  });
  it('多个文本块按序拼接;含非文本块 -> bad_response(不猜)', () => {
    const two = body(
      [
        { type: 'text', text: 'a' },
        { type: 'text', text: 'b' },
      ],
      'end_turn',
      usage(1, 1),
    );
    expect(
      claudeApiCodec.decode({
        status: 200,
        headers: {},
        body: new TextEncoder().encode(JSON.stringify(two)),
      }),
    ).toMatchObject({
      kind: 'ok',
      text: 'ab',
    });
    const mixed = body(
      [
        { type: 'text', text: 'a' },
        { type: 'thinking', thinking: 'z' },
      ],
      'end_turn',
      usage(1, 1),
    );
    expect(
      claudeApiCodec.decode({
        status: 200,
        headers: {},
        body: new TextEncoder().encode(JSON.stringify(mixed)),
      }),
    ).toMatchObject({
      kind: 'protocol_error',
      code: 'bad_response',
    });
  });
  it('model_context_window_exceeded 视同截断', () => {
    const b = body(text('x'), 'model_context_window_exceeded', usage(3, 4));
    expect(
      claudeApiCodec.decode({
        status: 200,
        headers: {},
        body: new TextEncoder().encode(JSON.stringify(b)),
      }),
    ).toMatchObject({
      code: 'truncated_output',
      usage: { kind: 'exact', input_tokens: 3, output_tokens: 4 },
    });
  });
});
