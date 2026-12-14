import childProcess from 'node:child_process';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { OFFLINE_MESSAGE } from '../setup/offline-stub.mjs';

/**
 * net project 的放行只对回环 IP 字面量(ROADMAP KW2 放行线 2 的前提):
 * 其余出网路径(非回环、localhost、监听全部接口、dns、子进程、fetch)仍抛 OFFLINE。
 * 负例走**真传输会走的路径**(http.request / https.request),不只测 net.connect:Agent 在加载时就捕获了连接函数。
 * 地址运行时拼装(A10);非回环取文档保留网段。
 */
const LOOP = ['127', '0', '0', '1'].join('.');
const DOC = ['192', '0', '2', '1'].join('.');
const ANY = ['0', '0', '0', '0'].join('.');

/** 同步抛或异步 error 事件两种失败形态都收成消息;成功(竟然连上了)返回 null。 */
function attempt(f: () => http.ClientRequest): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const r = f();
      r.on('error', (e: Error) => resolve(e.message));
      r.on('response', (res) => {
        res.resume();
        resolve(null);
      });
      r.end();
    } catch (e) {
      resolve(e instanceof Error ? e.message : String(e));
    }
  });
}

describe('net project:回环放行', () => {
  it('回环服务器 + http.request 往返成功(确有真连接)', async () => {
    const server = http.createServer((_q, s) => s.end('pong'));
    await new Promise<void>((r) => server.listen(0, LOOP, r));
    const port = (server.address() as AddressInfo).port;
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const rq = http.request({ host: LOOP, port, method: 'GET', agent: false }, (res) => {
          let t = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => (t += c));
          res.on('end', () => resolve(t));
        });
        rq.on('error', reject);
        rq.end();
      });
      expect(body).toBe('pong');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('net project:非回环一律抛 OFFLINE', () => {
  it('http.request / https.request 到非回环字面量:失败且消息是 OFFLINE(从未真连接)', async () => {
    expect(await attempt(() => http.request({ host: DOC, port: 81, agent: false }))).toContain(
      OFFLINE_MESSAGE,
    );
    expect(await attempt(() => https.request({ host: DOC, port: 444, agent: false }))).toContain(
      OFFLINE_MESSAGE,
    );
    expect(await attempt(() => http.request('http:' + `//${DOC}:81/`))).toContain(OFFLINE_MESSAGE);
  });
  it('localhost 按非回环处理(不做 DNS,直接拒)', async () => {
    expect(
      await attempt(() => http.request({ host: 'localhost', port: 81, agent: false })),
    ).toContain(OFFLINE_MESSAGE);
    expect(() => net.connect({ host: 'localhost', port: 1 })).toThrow(OFFLINE_MESSAGE);
  });
  it('net.connect / createConnection 的各种参数形态:非回环 / 缺 host / unix path 都抛', () => {
    expect(() => net.connect(1, DOC)).toThrow(OFFLINE_MESSAGE);
    expect(() => net.connect({ port: 1 })).toThrow(OFFLINE_MESSAGE);
    expect(() => net.createConnection({ host: DOC, port: 1 })).toThrow(OFFLINE_MESSAGE);
    expect(() => net.connect('/tmp/x.sock')).toThrow(OFFLINE_MESSAGE);
  });
  it('监听:不带 host / 全部接口 / 非回环地址都抛(桩只许绑定回环)', () => {
    expect(() => net.createServer().listen(0)).toThrow(OFFLINE_MESSAGE);
    expect(() => net.createServer().listen(0, ANY)).toThrow(OFFLINE_MESSAGE);
    expect(() => net.createServer().listen({ port: 0 })).toThrow(OFFLINE_MESSAGE);
    expect(() => http.createServer().listen(0, DOC)).toThrow(OFFLINE_MESSAGE);
    // 回环 host 通过检查也不够:带 fd / 句柄时 Node 不按 host 绑定
    expect(() => net.createServer().listen({ port: 0, host: LOOP, fd: 3 })).toThrow(
      OFFLINE_MESSAGE,
    );
    expect(() => net.createServer().listen({ port: 0, host: LOOP, handle: {} })).toThrow(
      OFFLINE_MESSAGE,
    );
  });
  it('dns.lookup:回环 IP 字面量短路放行(listen 依赖它,不触网);主机名 / 非回环字面量仍抛', async () => {
    const addr = await new Promise<string>((resolve, reject) =>
      dns.lookup(LOOP, (e, a) => (e ? reject(e) : resolve(a))),
    );
    expect(addr).toBe(LOOP);
    expect(() => dns.lookup('localhost', () => undefined)).toThrow(OFFLINE_MESSAGE);
    expect(() => dns.lookup('[::1]', () => undefined)).toThrow(OFFLINE_MESSAGE); // 带方括号不是 IP 字面量
    expect(() => dns.lookup(DOC, () => undefined)).toThrow(OFFLINE_MESSAGE);
  });
  it('dns / 子进程 / fetch 在 net project 里仍被打桩', () => {
    expect(() => dns.lookup('example.test', () => undefined)).toThrow(OFFLINE_MESSAGE);
    expect(() => childProcess.spawn('true')).toThrow(OFFLINE_MESSAGE);
    expect(() => childProcess.execFileSync('true')).toThrow(OFFLINE_MESSAGE);
    expect(() => fetch('http:' + `//${LOOP}:1/`)).toThrow(OFFLINE_MESSAGE);
  });
});
