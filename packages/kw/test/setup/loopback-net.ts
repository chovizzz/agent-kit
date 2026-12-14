/**
 * net project 的断网桩(KW2 裁定 3):与 offline.ts 同一份桩,再把「真传输 + 回环录放桩」需要的几个口子放回来,
 * 并在**所有 TCP 出口的汇合点**加闸:
 *  - `net.Socket.prototype.connect`:net.connect / http(s).request / tls.connect 最终都经过它,只许回环 IP 字面量;
 *    缺 host(会解析成 localhost)、unix path、localhost 一律抛 OFFLINE。
 *  - `net.Server.prototype.listen`:只许显式绑定回环 IP 字面量(缺 host 会绑全部接口)。
 * dns / 子进程 / fetch 仍是桩。注意 http Agent 在加载时就捕获了 net.createConnection,所以闸不能只包 net.connect。
 * 本文件先于桩安装留存原函数(模块体在 import 求值之后、installOfflineStubs 之前执行)。
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { isLoopbackHost } from '../../src/util/endpoint.js';
import { installOfflineStubs, OFFLINE_MESSAGE } from './offline-stub.mjs';

const keep = {
  netConnect: net.connect,
  netCreateConnection: net.createConnection,
  netCreateServer: net.createServer,
  httpRequest: http.request,
  httpGet: http.get,
  httpCreateServer: http.createServer,
  httpsRequest: https.request,
  httpsGet: https.get,
  httpsCreateServer: https.createServer,
  dnsLookup: dns.lookup,
  socketConnect: net.Socket.prototype.connect,
  serverListen: net.Server.prototype.listen,
};

installOfflineStubs();

// 默认导入是 CommonJS 导出对象:经 Record 视图回填(类型层把它们声明为只读函数)
const netX = net as unknown as Record<string, unknown>;
const httpX = http as unknown as Record<string, unknown>;
const httpsX = https as unknown as Record<string, unknown>;
netX['connect'] = keep.netConnect;
netX['createConnection'] = keep.netCreateConnection;
netX['createServer'] = keep.netCreateServer;
httpX['request'] = keep.httpRequest;
httpX['get'] = keep.httpGet;
httpX['createServer'] = keep.httpCreateServer;
httpsX['request'] = keep.httpsRequest;
httpsX['get'] = keep.httpsGet;
httpsX['createServer'] = keep.httpsCreateServer;
syncBuiltinESMExports();

// net.Server.listen(port, host) 对 host 一律走 dns.lookup(IP 字面量由 dns.lookup 自己短路,不触网)。
// 只放行回环 IP 字面量;任何主机名(含 localhost)仍抛 OFFLINE——所以这不是 DNS。
const dnsX = dns as unknown as Record<string, unknown>;
dnsX['lookup'] = (hostname: unknown, ...rest: unknown[]) => {
  // 须同时是 Node 认得的 IP 字面量(isIP 才会被 dns.lookup 自己短路);带方括号的 `[::1]` 是 URL 写法,
  // isIP 判 0,会被送去真解析,所以一律拒
  if (typeof hostname !== 'string' || net.isIP(hostname) === 0 || !isLoopbackHost(hostname))
    deny('lookup');
  return (keep.dnsLookup as (...a: unknown[]) => unknown)(hostname, ...rest);
};
syncBuiltinESMExports();

const deny = (what: string): never => {
  throw new Error(`${OFFLINE_MESSAGE} (${what})`);
};
const absent = (x: unknown): boolean => x === undefined || x === null;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

function connectHost(args: unknown[]): unknown {
  // net 内部以归一化数组 [options, cb] 调用 Socket.connect;也可能是 (options) / (port, host) / (path)
  const a0 = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  // http 的 options 里 path 是 null(不是 undefined):null / undefined 都表示没有 unix path
  if (isObj(a0)) return absent(a0['path']) ? a0['host'] : undefined;
  if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) return args[1];
  return undefined; // 字符串 path(unix socket)等
}
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const host = connectHost(args);
  if (typeof host !== 'string' || !isLoopbackHost(host)) deny('connect: non-loopback');
  return (keep.socketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof net.Socket.prototype.connect;

net.Server.prototype.listen = function (this: net.Server, ...args: unknown[]) {
  const a0 = args[0];
  let host: unknown;
  // 只接受明确的 TCP 参数形状:带 fd / 已有句柄时 Node 会优先走它们而不是 port / host 绑定,一律拒
  if (isObj(a0))
    host =
      a0['port'] !== undefined &&
      absent(a0['path']) &&
      absent(a0['fd']) &&
      absent(a0['handle']) &&
      absent(a0['_handle'])
        ? a0['host']
        : undefined;
  else if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) host = args[1];
  if (typeof host !== 'string' || !isLoopbackHost(host)) deny('listen: non-loopback');
  return (keep.serverListen as (...a: unknown[]) => net.Server).apply(this, args);
} as typeof net.Server.prototype.listen;
