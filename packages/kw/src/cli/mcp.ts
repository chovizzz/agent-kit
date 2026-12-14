import type { ValidatedConfig } from '../config/types.js';
import { checkReleaseId } from '../mcp/ids.js';
import { createMcpServer } from '../mcp/server.js';
import { serveStdio } from '../mcp/stdio.js';
import { KwError } from '../ports/errors.js';
import { createReleaseReader } from '../publish/reader.js';
import { storeEnv, timerOf } from './compose.js';
import type { CliHost } from './host.js';

/**
 * `kw mcp [--release <id>]`(CONTRACT §17.6):本机 stdio MCP 服务(只读工具)。
 * 协议只写 stdout(host.mcpIo.write);本函数不向 host.stdout 写任何东西。
 * 服务级固定:启动即核对该版本可打开,失败直接以 KwError 退出(不进入循环)。
 */
export async function cmdMcp(
  host: CliHost,
  cfg: ValidatedConfig,
  release: string | undefined,
): Promise<number> {
  if (!cfg.serve.mcp.stdio) throw new KwError('E_REFUSED', { reason: 'mcp_stdio_disabled' });
  if (host.mcpIo === undefined) throw new KwError('E_REFUSED', { reason: 'mcp_io_unavailable' });
  let pin: string | undefined;
  if (release !== undefined) {
    const c = checkReleaseId(release);
    if (!c.ok) throw new KwError('E_CONFIG', { path: 'argv', reason: 'release_id_grammar' });
    pin = c.value;
  }
  const env = storeEnv(host);
  const source = createReleaseReader({
    fs: host.fs,
    root: cfg.storage.local.root,
    clock: host.clock,
    host: env.host,
    pid: env.pid,
    newNonce: env.newNonce,
    timer: timerOf(host),
  });
  const server = createMcpServer({
    source,
    ...(pin !== undefined ? { pin } : {}),
    now: () => host.clock.now().getTime(),
  });
  await server.checkPin();
  await serveStdio(server, host.mcpIo);
  return 0;
}
