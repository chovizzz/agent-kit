import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { STDIO_BOUNDARY_NOTE } from '../../src/mcp/boundary.js';
import { INSTRUCTIONS, PROTOCOL_VERSIONS, serializeLine } from '../../src/mcp/server.js';
import { TOOL_NAMES } from '../../src/mcp/tools.js';
import {
  ModelReader,
  callTool,
  errCode,
  handshake,
  mkFact,
  mkServer,
  rpc,
} from '../helpers/mcp-env.js';

const model = (): ModelReader => {
  const m = new ModelReader(() => ({ pageText: 'hello', fact: mkFact() }));
  m.publish('r-1');
  return m;
};
const fresh = (): ReturnType<typeof mkServer> => mkServer(model());
const init = (v: unknown): unknown => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: v, capabilities: {}, clientInfo: { name: 't', version: '0' } },
});

describe('KW3 协议层(JSON-RPC 2.0 over stdio,MCP 2025-06-18)', () => {
  it('initialize:受支持版本回同版本;不受支持回服务端最新(不报错);instructions 含 stdio 边界声明', async () => {
    for (const v of PROTOCOL_VERSIONS) {
      const r = await rpc(fresh(), init(v));
      expect((r?.['result'] as { protocolVersion: string }).protocolVersion).toBe(v);
    }
    const r = await rpc(fresh(), init('1999-01-01'));
    const res = r?.['result'] as {
      protocolVersion: string;
      capabilities: Record<string, unknown>;
      instructions: string;
      serverInfo: { name: string };
    };
    expect(res.protocolVersion).toBe(PROTOCOL_VERSIONS[0]);
    expect(res.capabilities).toEqual({ tools: { listChanged: false } });
    expect(res.serverInfo.name).toBe('kw');
    expect(res.instructions).toBe(INSTRUCTIONS);
    expect(res.instructions).toContain(STDIO_BOUNDARY_NOTE);
    expect(STDIO_BOUNDARY_NOTE).toMatch(/not a multi-tenant boundary/);
  });

  it('initialize 缺 protocolVersion / 类型不对 -> -32602', async () => {
    for (const v of [undefined, 1, null, {}]) {
      const r = await rpc(fresh(), init(v));
      expect((r?.['error'] as { code: number }).code).toBe(-32602);
    }
  });

  it('初始化前:tools/list 与 tools/call -> -32600 not_initialized;ping 例外', async () => {
    const s = fresh();
    for (const method of ['tools/list', 'tools/call']) {
      const r = await rpc(s, { jsonrpc: '2.0', id: 5, method, params: {} });
      expect(r?.['error']).toEqual({ code: -32600, message: 'not_initialized' });
    }
    expect((await rpc(s, { jsonrpc: '2.0', id: 6, method: 'ping' }))?.['result']).toEqual({});
    await handshake(s);
    const l = await rpc(s, { jsonrpc: '2.0', id: 7, method: 'tools/list' });
    expect(l?.['result']).toBeDefined();
  });

  it('tools/list:恰四个工具;schema 严格(additionalProperties:false);必填 / 可选与处理器一致', async () => {
    const s = fresh();
    await handshake(s);
    const r = await rpc(s, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (
      r?.['result'] as {
        tools: Array<{
          name: string;
          description: string;
          inputSchema: {
            type: string;
            properties: Record<string, unknown>;
            required: string[];
            additionalProperties: boolean;
          };
        }>;
      }
    ).tools;
    expect(tools.map((t) => t.name)).toEqual(['kw_index', 'kw_page', 'kw_search', 'kw_fact']);
    expect(TOOL_NAMES).toEqual(tools.map((t) => t.name));
    const need: Record<string, string[]> = {
      kw_index: [],
      kw_page: ['page_id'],
      kw_search: ['query'],
      kw_fact: ['fact_id'],
    };
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.inputSchema.additionalProperties).toBe(false);
      expect(t.inputSchema.required).toEqual(need[t.name]);
      for (const k of Object.keys(t.inputSchema.properties))
        expect(['release_id', 'page_id', 'fact_id', 'query', 'limit', 'cursor']).toContain(k);
      for (const bad of ['path', 'url', 'uri', 'key', 'object_key', 'file'])
        expect(t.inputSchema.properties).not.toHaveProperty(bad);
      expect(t.description.length).toBeGreaterThan(10);
    }
  });

  it('通知(无 id)一律无输出,含畸形通知;响应(无 method)也无输出', async () => {
    const s = fresh();
    for (const m of [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', method: 'unknown/x' },
      { jsonrpc: '2.0', method: 5 },
      { jsonrpc: '2.0', method: 'x', params: 5 },
      { method: 'x' },
      {},
    ])
      expect(await rpc(s, m), JSON.stringify(m)).toBeNull();
    expect(await rpc(s, { jsonrpc: '2.0', id: 3, result: {} })).toBeNull();
  });

  it('畸形请求:批量 / 非对象 / 非法 id / 缺 jsonrpc / method 非字符串 / params 非对象 / 未知方法 / 坏 JSON', async () => {
    const s = fresh();
    await handshake(s);
    const code = async (m: unknown): Promise<number> =>
      ((await rpc(s, m))?.['error'] as { code: number }).code;
    expect(await code([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).toBe(-32600);
    expect(await code('[]')).toBe(-32600);
    expect(await code('5')).toBe(-32600);
    expect(await code('null')).toBe(-32600);
    for (const id of [null, {}, [], true, 1.5, 'x'.repeat(257)])
      expect(await code({ jsonrpc: '2.0', id, method: 'ping' }), JSON.stringify(id)).toBe(-32600);
    expect(await code({ id: 1, method: 'ping' })).toBe(-32600);
    expect(await code({ jsonrpc: '1.0', id: 1, method: 'ping' })).toBe(-32600);
    expect(await code({ jsonrpc: '2.0', id: 1, method: 7 })).toBe(-32600);
    for (const params of [null, [], 'x', 5])
      expect(await code({ jsonrpc: '2.0', id: 1, method: 'ping', params })).toBe(-32602);
    expect(await code({ jsonrpc: '2.0', id: 1, method: 'resources/list' })).toBe(-32601);
    expect(await code({ jsonrpc: '2.0', id: 1, method: 'prompts/list' })).toBe(-32601);
    expect(await code('{not json')).toBe(-32700);
    expect(await code('')).toBe(-32700);
    // 非法 id 的错误应答 id 为 null
    expect((await rpc(s, { jsonrpc: '2.0', id: {}, method: 'ping' }))?.['id']).toBeNull();
  });

  it('超长行(> 1 MiB)-> -32600 line_too_long', async () => {
    const s = fresh();
    const r = await rpc(
      s,
      '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"' + 'a'.repeat(1_048_600) + '"}}',
    );
    expect(r?.['error']).toEqual({ code: -32600, message: 'line_too_long' });
  });

  it('tools/call:未知工具 / arguments 非对象 / 缺 params -> 结构化错误,服务继续可用', async () => {
    const s = fresh();
    await handshake(s);
    expect(errCode(await callTool(s, 'kw_nope', {}))).toBe('E_MCP_UNKNOWN_TOOL');
    expect(errCode(await callTool(s, '../kw_page', {}))).toBe('E_MCP_UNKNOWN_TOOL');
    for (const a of [null, [], 'x', 5])
      expect(errCode(await callTool(s, 'kw_index', a))).toBe('E_MCP_BAD_INPUT');
    const nameless = await rpc(s, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 5 },
    });
    expect(
      JSON.parse(
        (nameless?.['result'] as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
      ),
    ).toMatchObject({ error: { code: 'E_MCP_UNKNOWN_TOOL' } });
    const noParams = await rpc(s, { jsonrpc: '2.0', id: 1, method: 'tools/call' });
    expect((noParams?.['error'] as { code: number }).code).toBe(-32602);
    expect((await callTool(s, 'kw_index', {})).isError).toBe(false);
  });

  it('错误输出不回显输入(探针串不出现在任何错误响应里)', async () => {
    const s = fresh();
    await handshake(s);
    const probe = 'PROBEZZ' + ['..', 'x'].join('/');
    const outs = [
      await callTool(s, 'kw_page', { page_id: probe }),
      await callTool(s, 'kw_page', { page_id: 'index.md', [probe]: 1 }),
      await callTool(s, 'kw_fact', { fact_id: probe }),
      await callTool(s, 'kw_index', { release_id: probe }),
      await callTool(s, 'kw_search', { query: probe + '\u0000' }),
      await callTool(s, probe, {}),
    ];
    for (const o of outs) {
      expect(o.isError).toBe(true);
      expect(o.line).not.toContain('PROBEZZ');
    }
    const parse = await rpc(s, '{"PROBEZZ":');
    expect(JSON.stringify(parse)).not.toContain('PROBEZZ');
  });

  it('属性:任意文本行作输入 -> 永不抛;输出为 null 或恰一行合法 JSON-RPC;随后合法请求仍正常', async () => {
    const s = fresh();
    await handshake(s);
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.string({ unit: 'binary' }),
          fc.json(),
          fc.jsonValue().map((v) => JSON.stringify(v)),
        ),
        async (line) => {
          const out = await s.handleLine(line);
          if (out === null) return true;
          if (/[\n\r\u2028\u2029]/.test(out)) return false;
          const m = JSON.parse(out) as { jsonrpc?: string };
          return m.jsonrpc === '2.0';
        },
      ),
      { numRuns: 300 },
    );
    expect((await rpc(s, { jsonrpc: '2.0', id: 9, method: 'ping' }))?.['result']).toEqual({});
  });

  it('serializeLine:显式转义 U+2028 / U+2029,输出不含原始换行', () => {
    const line = serializeLine({ t: 'a\u2028b\u2029c\nd\re' });
    expect(line).not.toMatch(/[\n\r\u2028\u2029]/);
    expect(JSON.parse(line)).toEqual({ t: 'a\u2028b\u2029c\nd\re' });
  });
});
