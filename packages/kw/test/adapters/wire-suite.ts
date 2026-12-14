import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { WireCodec } from '../../src/ports/wire.js';
import type { WireResponse } from '../../src/ports/http.js';
import type { ModelResult } from '../../src/ports/model.js';

/**
 * 两个供应商编解码共用的断言(S2.2;CONTRACT §16.3)。供应商专属的报文形状由 `Vendor` 提供——
 * 字段名与枚举取自官方文档(见各调用处注释),这里是**独立于实现**的期望,不从 src 里反推。
 */
export type Vendor = {
  name: string;
  codec: WireCodec;
  /** 期望的相对路径与鉴权头(来自供应商文档)。 */
  path: string;
  auth: (key: string) => { name: string; value: string };
  /** 请求体里「线上输出上限」的键名。 */
  maxTokensKey: string;
  inKey: string;
  outKey: string;
  usage: (i: number, o: number) => Record<string, unknown>;
  /** 合法 2xx 体;`usage` 为 `undefined` 表示整个 usage 键缺失。 */
  ok: (text: string, usage?: Record<string, unknown>) => Record<string, unknown>;
  refusal: (usage?: Record<string, unknown>) => Record<string, unknown>;
  truncated: (usage?: Record<string, unknown>) => Record<string, unknown>;
  /** 2xx 且形状合法,但停止原因不是「正常结束」(工具调用 / 暂停等)。 */
  foreignStop: () => Record<string, unknown>;
  /** 2xx 且形状合法,但没有任何文本。 */
  noText: () => Record<string, unknown>;
  /** 把请求体解成 {system?, user, model, temperature, stream}(供应商专属位置)。 */
  readReq: (body: unknown) => {
    system: string | undefined;
    user: string;
    model: unknown;
    temperature: unknown;
    stream: unknown;
  };
};

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): WireResponse => ({
  status,
  headers,
  body: enc(JSON.stringify(body)),
});
const raw = (status: number, body: string | Uint8Array, headers = {}): WireResponse => ({
  status,
  headers,
  body: typeof body === 'string' ? enc(body) : body,
});
const KEY = ['k', 'e', 'y', '-', 's', 'e', 'n', 't', 'i', 'n', 'e', 'l'].join('');
const REQ = { system: 'SYS "q"', user: 'user é中\n\ttext', max_output_tokens: 321, call_id: 'c-1' };
const CTX = { model: 'm-test', temperature: 0.25 };
const UNK = { kind: 'unknown' } as const;

export function runWireSuite(v: Vendor): void {
  const dec = (r: WireResponse): ModelResult => v.codec.decode(r);
  describe(`${v.name} 编解码(纯函数)`, () => {
    it('wire_version 非空;鉴权头 = 供应商规定的名与值', () => {
      expect(v.codec.wire_version).toMatch(/\S/);
      expect(v.codec.authHeader(KEY)).toEqual(v.auth(KEY));
    });

    describe('encode', () => {
      const w = v.codec.encode(REQ, CTX);
      const body = JSON.parse(w.body) as unknown;
      it('路径与头:json;不含任何鉴权头(M-CRED-SPLIT:凭据只在发送瞬间加)', () => {
        expect(w.path).toBe(v.path);
        expect(w.headers['content-type']).toBe('application/json');
        const names = Object.keys(w.headers).map((h) => h.toLowerCase());
        expect(names).not.toContain(v.auth(KEY).name.toLowerCase());
        expect(JSON.stringify(w)).not.toContain(KEY);
      });
      it('线上输出上限恒等于 req.max_output_tokens(M-WIRE-MAXTOK);模型 / 温度 / 非流式', () => {
        expect((body as Record<string, unknown>)[v.maxTokensKey]).toBe(321);
        const r = v.readReq(body);
        expect(r.model).toBe('m-test');
        expect(r.temperature).toBe(0.25);
        expect(r.stream).toBe(false);
      });
      it('system / user 原样(转义 / 非 ASCII 往返);system 为空则不发空 system', () => {
        const r = v.readReq(body);
        expect(r.system).toBe(REQ.system);
        expect(r.user).toBe(REQ.user);
        const e = v.readReq(JSON.parse(v.codec.encode({ ...REQ, system: '' }, CTX).body));
        expect(e.system).toBeUndefined();
        expect(e.user).toBe(REQ.user);
      });
      it('请求体是纯 UTF-8 JSON 字符串;不含 call_id(call_id 由适配器放头)', () => {
        expect(w.body).not.toContain('c-1');
      });
    });

    describe('decode:2xx', () => {
      it('合法 -> ok{exact}', () => {
        expect(dec(json(200, v.ok('hello', v.usage(11, 7))))).toEqual({
          kind: 'ok',
          text: 'hello',
          usage: { kind: 'exact', input_tokens: 11, output_tokens: 7 },
        });
      });
      it('用量零 / 安全整数上界仍是 exact;越界一律 unknown', () => {
        const big = Number.MAX_SAFE_INTEGER;
        expect(dec(json(200, v.ok('t', v.usage(0, 0))))).toMatchObject({
          usage: { kind: 'exact', input_tokens: 0, output_tokens: 0 },
        });
        expect(dec(json(200, v.ok('t', v.usage(big, 0))))).toMatchObject({
          usage: { kind: 'exact', input_tokens: big },
        });
        expect(dec(json(200, v.ok('t', v.usage(2 ** 53, 0))))).toMatchObject({ usage: UNK });
      });
      const BAD: Array<[string, unknown]> = [
        ['负数', -1],
        ['小数', 1.5],
        ['字符串', '12'],
        ['null', null],
        ['超大', 1e300],
        ['对象', {}],
        ['布尔', true],
      ];
      for (const [label, val] of BAD)
        it(`M-WIRE-USAGE-STRICT:输入用量为 ${label} -> ok + usage unknown,文本照常交付`, () => {
          const r = dec(json(200, v.ok('keep-me', { ...v.usage(1, 2), [v.inKey]: val })));
          expect(r).toEqual({ kind: 'ok', text: 'keep-me', usage: UNK });
        });
      it('输出用量非法 / 任一键缺失 / usage 整体缺失 / usage 不是对象 -> unknown', () => {
        const u = v.usage(1, 2);
        const noOut = { ...u };
        delete noOut[v.outKey];
        for (const usage of [{ ...u, [v.outKey]: -3 }, noOut, undefined])
          expect(dec(json(200, v.ok('t', usage)))).toMatchObject({ kind: 'ok', usage: UNK });
        expect(dec(json(200, { ...v.ok('t'), usage: [1, 2] }))).toMatchObject({ usage: UNK });
        expect(dec(json(200, { ...v.ok('t'), usage: 'x' }))).toMatchObject({ usage: UNK });
      });
      it('结构化拒绝 -> policy_refusal(usage 同样严格);不是 ok、不重试', () => {
        const r = dec(json(200, v.refusal(v.usage(5, 0))));
        expect(r.kind).toBe('policy_refusal');
        expect((r as { usage: unknown }).usage).toEqual({
          kind: 'exact',
          input_tokens: 5,
          output_tokens: 0,
        });
        expect(dec(json(200, v.refusal({ ...v.usage(5, 0), [v.outKey]: -1 })))).toMatchObject({
          kind: 'policy_refusal',
          usage: UNK,
        });
      });
      it('M-WIRE-POLICY-STRUCT:只认结构化字段,正文里出现 policy / refusal / content_filter 字样不误判', () => {
        const r = dec(
          json(200, v.ok('this policy refusal content_filter is only text', v.usage(1, 1))),
        );
        expect(r.kind).toBe('ok');
        const e = dec(raw(400, '{"error":{"message":"violates policy","type":"policy_refusal"}}'));
        expect(e).toEqual({ kind: 'protocol_error', code: 'http_400', usage: UNK });
      });
      it('截断输出 -> protocol_error truncated_output;usage 合法记 exact,非法记 unknown(结算全额)', () => {
        expect(dec(json(200, v.truncated(v.usage(9, 321))))).toEqual({
          kind: 'protocol_error',
          code: 'truncated_output',
          usage: { kind: 'exact', input_tokens: 9, output_tokens: 321 },
        });
        expect(dec(json(200, v.truncated({ ...v.usage(9, 321), [v.inKey]: -9 })))).toEqual({
          kind: 'protocol_error',
          code: 'truncated_output',
          usage: UNK,
        });
        expect(dec(json(200, v.truncated(undefined)))).toMatchObject({
          code: 'truncated_output',
          usage: UNK,
        });
      });
      it('未列出的停止原因(工具调用 / 暂停)与无文本 -> protocol_error(fail-closed)', () => {
        const a = dec(json(200, v.foreignStop()));
        const b = dec(json(200, v.noText()));
        for (const r of [a, b]) {
          expect(r.kind).toBe('protocol_error');
          // 文本被拒绝,但夹具里严格合法的用量(1/1)必须带回,供预算按实际结算(验收第 2 轮 #1)
          expect((r as { usage: unknown }).usage).toEqual({
            kind: 'exact',
            input_tokens: 1,
            output_tokens: 1,
          });
        }
      });
    });

    describe('decode:状态码', () => {
      it('429 + Retry-After 非负整数秒 -> rate_limit{retry_after_ms}', () => {
        expect(dec(raw(429, '{}', { 'retry-after': '2' }))).toEqual({
          kind: 'retryable',
          cause: 'rate_limit',
          retry_after_ms: 2000,
          usage: UNK,
        });
        expect(dec(raw(429, '{}', { 'retry-after': '0' }))).toMatchObject({ retry_after_ms: 0 });
        expect(dec(raw(429, '{}', { 'retry-after': '86400' }))).toMatchObject({
          retry_after_ms: 86_400_000,
        });
      });
      it('M-HTTP-RETRYAFTER:负 / 小数 / 日期 / 超大 / 空白 / 十六进制 / 缺失 -> 无 retry_after_ms', () => {
        for (const h of [
          '-1',
          '1.5',
          'Wed, 21 Oct 2026 07:28:00 GMT',
          '99999999999',
          '86401',
          ' 2',
          '0x10',
          '1e3',
          '',
        ]) {
          const r = dec(raw(429, '{}', { 'retry-after': h }));
          expect(r, h).toEqual({ kind: 'retryable', cause: 'rate_limit', usage: UNK });
        }
        expect(dec(raw(429, '{}'))).toEqual({ kind: 'retryable', cause: 'rate_limit', usage: UNK });
      });
      it('Retry-After 只对 429 有意义:5xx 上忽略', () => {
        expect(dec(raw(503, '{}', { 'retry-after': '2' }))).toEqual({
          kind: 'retryable',
          cause: 'server_error',
          usage: UNK,
        });
      });
      it('M-HTTP-STATUS-MAP:500 / 502 / 503 / 529 / 599 -> server_error;429 -> rate_limit', () => {
        for (const s of [500, 502, 503, 529, 599])
          expect(dec(raw(s, 'x')), String(s)).toEqual({
            kind: 'retryable',
            cause: 'server_error',
            usage: UNK,
          });
        expect(dec(raw(429, 'x'))).toMatchObject({ cause: 'rate_limit' });
      });
      it('3xx -> redirect_blocked(体与 Location 都不读);其余非 2xx -> http_<n>(不重试)', () => {
        for (const s of [300, 301, 302, 303, 307, 308])
          expect(dec(raw(s, 'x', { location: 'http://elsewhere.invalid/' })), String(s)).toEqual({
            kind: 'protocol_error',
            code: 'redirect_blocked',
            usage: UNK,
          });
        for (const s of [100, 199, 400, 401, 403, 404, 422, 600])
          expect(dec(raw(s, '{}')), String(s)).toEqual({
            kind: 'protocol_error',
            code: `http_${s}`,
            usage: UNK,
          });
      });
    });

    describe('decode:响应体信任边界', () => {
      it('M-WIRE-UTF8:非 UTF-8 -> bad_encoding(不用替换字符悄悄吞)', () => {
        const bad = new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
        expect(dec(raw(200, bad))).toEqual({
          kind: 'protocol_error',
          code: 'bad_encoding',
          usage: UNK,
        });
      });
      it('非 JSON / 空体 / NaN 字面量 / 顶层非对象 / 形状不符 -> bad_response', () => {
        const nan = JSON.stringify(v.ok('t', v.usage(1, 2))).replace('"usage"', '"x":NaN,"usage"');
        for (const b of [
          '',
          'not json',
          nan,
          '[]',
          'null',
          '"s"',
          '123',
          '{}',
          '{"choices":[],"content":[]}',
        ])
          expect(dec(raw(200, b)), b).toEqual({
            kind: 'protocol_error',
            code: 'bad_response',
            usage: UNK,
          });
      });
      it('文本字段类型错误(数字 / 对象)-> bad_response', () => {
        const o = JSON.stringify(v.ok('SENTINEL', v.usage(1, 1)));
        for (const rep of ['123', '{}', 'null', '["a"]'])
          expect(dec(raw(200, o.replace('"SENTINEL"', rep))), rep).toMatchObject({
            kind: 'protocol_error',
            code: 'bad_response',
          });
      });
      it('M-ADAPTER-NOTHROW:任意畸形输入只返回联合,从不抛', () => {
        fc.assert(
          fc.property(
            fc.integer({ min: -5, max: 700 }),
            fc.oneof(
              fc.uint8Array({ maxLength: 200 }),
              fc.json().map((s) => enc(s)),
            ),
            fc.dictionary(fc.constantFrom('retry-after', 'location', 'content-type'), fc.string()),
            (status, body, headers) => {
              const r = dec({ status, headers, body });
              expect(['ok', 'policy_refusal', 'retryable', 'protocol_error']).toContain(r.kind);
              if (r.kind === 'ok') expect(typeof r.text).toBe('string');
            },
          ),
          { numRuns: 300 },
        );
      });
      it('只有 ok / policy_refusal / retryable / protocol_error:codec 不产出 usage_unknown 种类(16.3)', () => {
        const all = [200, 429, 500, 301, 400].map((s) => dec(json(s, v.ok('t'))));
        expect(all.some((r) => r.kind === 'usage_unknown')).toBe(false);
      });
    });
  });
}
