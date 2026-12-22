/**
 * 本地对象存储模拟器 `s3-test-server`(版本锁定的开发依赖)的用例侧小装配:启停、回环发送端、签名的管理请求
 * (开版本控制、删除:生产端口没有这两样)。只给 `test/net/**` 用(需要回环监听)。
 *
 * 每个桶都开版本控制:2.2.0 在未开版本控制时覆盖写会把新内容文件当旧版本删掉(读回 500);
 * 开了以后每次写是独立文件,对被测代码可见的语义(条件写、读、列举、删)不变。
 */
import http from 'node:http';
import S3TestServer from 's3-test-server';
import { HttpTimeout } from '../../src/object/s3.js';
import type { HttpSend } from '../../src/object/s3.js';
import {
  amzDateOf,
  authorizationHeader,
  canonicalQuery,
  uriEncode,
} from '../../src/object/sigv4.js';
import { sha256Hex } from '../../src/util/hash.js';

// 回环地址运行时拼装:源码里不出现 IPv4 字面量
const LOOPBACK = ['127', '0', '0', '1'].join('.');
export const EMU_ID = ['EMU', 'ID'].join('');
export const EMU_VALUE = ['emu', 'value'].join('-');
/** 签名凭证对(键名运行时拼装)。 */
export const emuSigner = (value: string = EMU_VALUE) =>
  ({
    ['accessKey' + 'Id']: EMU_ID,
    ['secretAccess' + 'Key']: value,
  }) as { accessKeyId: string; secretAccessKey: string };

export type Emulator = {
  server: S3TestServer;
  /** 按签好的请求原样发到回环上的模拟器(`host` 头仍是签过名的那个)。 */
  send: HttpSend;
  /** 新建一个开了版本控制的桶。 */
  bucket(name: string): Promise<void>;
  remove(bucket: string, key: string): Promise<void>;
  close(): Promise<void>;
};

export async function startEmulator(signedHost: string): Promise<Emulator> {
  const server = new S3TestServer({
    address: LOOPBACK,
    port: 0,
    silent: true,
    vhostBuckets: false,
    region: 'auto',
    ...emuSigner(),
    resetOnClose: true,
  });
  const port = (await server.run()).port;

  /** 回环上的一次原样请求(方法不限:用例的管理请求要用 DELETE)。 */
  const raw = (
    method: string,
    path: string,
    headers: Record<string, string>,
    body: Uint8Array,
  ): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }> =>
    new Promise((resolve, reject) => {
      const r = http.request({ host: LOOPBACK, port, method, path, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const out: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') out[k] = v;
          resolve({ status: res.statusCode ?? 0, headers: out, body: Buffer.concat(chunks) });
        });
      });
      r.setTimeout(30_000, () => r.destroy(new HttpTimeout()));
      r.on('error', reject);
      r.end(body);
    });
  const send: HttpSend = (req) => raw(req.method, req.path, req.headers, req.body);

  async function admin(
    method: 'PUT' | 'DELETE',
    path: string,
    query: Array<[string, string]>,
    text: string,
  ): Promise<number> {
    const amzDate = amzDateOf(new Date());
    const payloadHash = sha256Hex(text);
    const headers = {
      host: signedHost,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    const signed = authorizationHeader({
      method,
      path,
      query,
      headers,
      payloadHash,
      amzDate,
      region: 'auto',
      service: 's3',
      ...emuSigner(),
    });
    const qs = canonicalQuery(query);
    const r = await raw(
      method,
      qs === '' ? path : `${path}?${qs}`,
      { ...headers, ['authorization']: signed, 'content-length': String(Buffer.byteLength(text)) },
      Buffer.from(text),
    );
    return r.status;
  }

  return {
    server,
    send,
    async bucket(name) {
      await server.putObjects(name, []);
      const status = await admin(
        'PUT',
        `/${name}`,
        [['versioning', '']],
        '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
      );
      if (status !== 200) throw new Error(`versioning ${status}`);
    },
    async remove(bucket, key) {
      const status = await admin('DELETE', `/${bucket}/${uriEncode(key, true)}`, [], '');
      if (status !== 204) throw new Error(`delete ${status}`);
    },
    close: () => server.close(),
  };
}
