import { describe, expect, it } from 'vitest';
import { STDIO_BOUNDARY_NOTE } from '../../src/mcp/boundary.js';
import type { StdioIo } from '../../src/mcp/stdio.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import type { CliEnv } from '../helpers/cli-env.js';

function ioOf(lines: string[]): { io: StdioIo; out: string[] } {
  const out: string[] = [];
  return {
    out,
    io: {
      input: (async function* () {
        for (const l of lines) {
          await Promise.resolve();
          yield l + '\n';
        }
      })(),
      write: (t) => void out.push(t),
    },
  };
}

const req = (id: number, method: string, params?: unknown): string =>
  JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const call = (id: number, name: string, args: unknown): string =>
  req(id, 'tools/call', { name, arguments: args });
const INIT = req(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });

async function built(): Promise<CliEnv> {
  const e = cliEnv();
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  const b = await e.run(['build', '--config', CONFIG]);
  expect(`${b.code}|${b.err}`).toBe('0|');
  return e;
}
const currentId = async (e: CliEnv): Promise<string> => {
  const cfg = await e.cfg();
  return (JSON.parse(e.mem.readText(`${cfg.storage.local.root}/current`)) as { release_id: string })
    .release_id;
};
type Resp = { id: number; result?: { isError: boolean; content: Array<{ text: string }> } };
const toolData = (r: Resp): Record<string, unknown> =>
  JSON.parse(r.result?.content[0]?.text ?? 'null') as Record<string, unknown>;

describe('KW3 kw mcp(组合根:stdio 装配)', () => {
  it('端到端:initialize -> tools/list -> kw_index / kw_page / kw_fact;协议只写 mcpIo,host.stdout 为空;关闭 stdin 退出码 0', async () => {
    const e = await built();
    const id = await currentId(e);
    const cfg = await e.cfg();
    const facts = JSON.parse(
      e.mem.readText(`${cfg.storage.local.root}/releases/${id}/facts.json`),
    ) as {
      facts: Record<string, unknown>;
    };
    const factId = Object.keys(facts.facts)[0] as string;
    const { io, out } = ioOf([
      INIT,
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      req(2, 'tools/list'),
      call(3, 'kw_index', { limit: 20 }),
      call(4, 'kw_page', { page_id: 'index.md' }),
      call(5, 'kw_fact', { fact_id: factId }),
      call(6, 'kw_page', { page_id: ['..', 'current'].join('/') }),
    ]);
    e.host.mcpIo = io;
    const r = await e.run(['mcp', '--config', CONFIG]);
    expect(`${r.code}|${r.out}|${r.err}`).toBe('0||');
    const resp = out
      .join('')
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l) as Resp);
    expect(resp.map((x) => x.id)).toEqual([1, 2, 3, 4, 5, 6]); // 通知无应答
    const idx = toolData(resp[2] as Resp);
    expect(idx['release_id']).toBe(id);
    expect((idx['pages'] as Array<{ page_id: string }>).map((p) => p.page_id)).toEqual(
      expect.arrayContaining(['SKILL.md', 'conflicts.md']),
    );
    expect(toolData(resp[3] as Resp)['text']).toBe(
      e.mem.readText(`${cfg.storage.local.root}/releases/${id}/index.md`),
    );
    expect(toolData(resp[4] as Resp)['fact_id']).toBe(factId);
    expect(resp[5]?.result?.isError).toBe(true);
    expect(toolData(resp[5] as Resp)).toEqual({
      error: { code: 'E_MCP_BAD_INPUT', field: 'page_id', reason: 'grammar' },
    });
  });

  it('--release 固定:当前版本放行;不存在 -> 退出码 7(E_RELEASE_UNPUBLISHED)且未进入循环;语法非法 -> 2', async () => {
    const e = await built();
    const id = await currentId(e);
    const ok = ioOf([INIT, call(2, 'kw_index', {})]);
    e.host.mcpIo = ok.io;
    expect((await e.run(['mcp', '--release', id, '--config', CONFIG])).code).toBe(0);
    const pinned = JSON.parse(ok.out.join('').trimEnd().split('\n')[1] as string) as Resp;
    expect(toolData(pinned)['release_id']).toBe(id);

    const none = ioOf([INIT]);
    e.host.mcpIo = none.io;
    const r = await e.run(['mcp', '--release', 'r-nonexistent', '--config', CONFIG]);
    expect(r.code).toBe(7);
    expect(r.err).toContain('E_RELEASE_UNPUBLISHED');
    expect(none.out).toEqual([]);

    for (const bad of ['../x', '.q', 'a/b']) {
      e.host.mcpIo = ioOf([INIT]).io;
      const b = await e.run(['mcp', '--release', bad, '--config', CONFIG]);
      expect(b.code, bad).toBe(2);
    }
    e.host.mcpIo = ioOf([INIT]).io;
    expect((await e.run(['mcp', '--release', '--config', CONFIG])).code).toBe(2);
  });

  it('serve.mcp.stdio=false 或宿主未提供 mcpIo -> 退出码 3(E_REFUSED),不读 stdin', async () => {
    const e = await built();
    const io = ioOf([INIT]);
    e.host.mcpIo = io.io;
    e.mem.overwrite(CONFIG, e.mem.readText(CONFIG) + '\nserve:\n  mcp:\n    stdio: false\n');
    const off = await e.run(['mcp', '--config', CONFIG]);
    expect(off.code).toBe(3);
    expect(off.err).toContain('E_REFUSED');
    expect(io.out).toEqual([]);

    const e2 = await built();
    delete e2.host.mcpIo;
    const none = await e2.run(['mcp', '--config', CONFIG]);
    expect(none.code).toBe(3);
    expect(none.err).toContain('E_REFUSED');
  });

  it('尚无已发布版本:无固定时服务可启动,kw_index 报 E_RELEASE_UNPUBLISHED(不崩)', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const { io, out } = ioOf([INIT, call(2, 'kw_index', {})]);
    e.host.mcpIo = io;
    expect((await e.run(['mcp', '--config', CONFIG])).code).toBe(0);
    const r = JSON.parse(out.join('').trimEnd().split('\n')[1] as string) as Resp;
    expect(r.result?.isError).toBe(true);
    expect(toolData(r)).toMatchObject({ error: { code: 'E_RELEASE_UNPUBLISHED' } });
  });
});

describe('KW3 L5 kw status 写明 stdio 非多租户边界', () => {
  it('构建前(退出码 9)与构建后(退出码 0)的 status 都带 mcp_boundary,且与 MCP initialize 的声明同源', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const before = await e.run(['status', '--config', CONFIG, '--json']);
    expect(before.code).toBe(9);
    expect(JSON.parse(before.out)).toMatchObject({ mcp_boundary: STDIO_BOUNDARY_NOTE });
    expect((await e.run(['build', '--config', CONFIG])).code).toBe(0);
    const after = await e.run(['status', '--config', CONFIG, '--json']);
    expect(after.code).toBe(0);
    expect(JSON.parse(after.out)).toMatchObject({ mcp_boundary: STDIO_BOUNDARY_NOTE });
    const human = await e.run(['status', '--config', CONFIG]);
    expect(human.out).toContain('mcp_boundary:');
    expect(STDIO_BOUNDARY_NOTE).toMatch(/not a multi-tenant boundary/);
  });
});
