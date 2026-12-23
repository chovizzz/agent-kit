#!/usr/bin/env node
// KW7 7b 走通用的 MCP 客户端假件:以 `sh -c <命令>` 起 INSTALL 里登记 MCP 的那条命令(stdio,一行一条 JSON-RPC),
// 发 initialize 与一次 tools/call kw_index,打印 `mcp-probe: release_id=<id> total=<n>`,然后结束子进程。
//   node mcp-probe.mjs '<命令>'
// 任一步出错、超时(60 秒)或应答是错误 = 退出 1。不发通知以外的任何其他请求。
import { spawn } from 'node:child_process';

const cmd = process.argv[2];
if (cmd === undefined || cmd === '') {
  process.stderr.write('mcp-probe: usage\n');
  process.exit(2);
}
const child = spawn('sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'inherit'] });
const fail = (/** @type {string} */ why) => {
  process.stderr.write(`mcp-probe: ${why}\n`);
  child.kill('SIGKILL');
  process.exit(1);
};
const timer = setTimeout(() => fail('timeout'), 60_000);
/** @type {Map<number, (msg: Record<string, unknown>) => void>} */
const waiting = new Map();
let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  buf += d;
  for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim() === '') continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return fail('non_json_line');
    }
    const cb = waiting.get(msg.id);
    if (cb !== undefined) {
      waiting.delete(msg.id);
      cb(msg);
    }
  }
});
child.on('exit', (code) => {
  if (waiting.size > 0) fail(`server_exit:${code}`);
});
const call = (
  /** @type {number} */ id,
  /** @type {string} */ method,
  /** @type {unknown} */ params,
) =>
  new Promise((ok) => {
    waiting.set(id, ok);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

const init = /** @type {Record<string, unknown>} */ (
  await call(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'kw-walk-probe', version: '1' },
  })
);
if (init['error'] !== undefined) fail('initialize_error');
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const r = /** @type {{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }} */ (
  await call(2, 'tools/call', { name: 'kw_index', arguments: {} })
);
const text = r.result?.content?.[0]?.text;
if (r.result?.isError !== false || typeof text !== 'string') fail('kw_index_error');
const body = JSON.parse(/** @type {string} */ (text));
if (typeof body.release_id !== 'string' || typeof body.total !== 'number') fail('kw_index_shape');
process.stdout.write(`mcp-probe: release_id=${body.release_id} total=${body.total}\n`);
clearTimeout(timer);
child.stdin.end();
child.kill('SIGTERM');
process.exit(0);
