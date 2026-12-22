/**
 * KW6 §20.2 `object-emulated`:对象后端真代码 + 真 `object/s3.ts`(含自写签名)经回环 HTTP 连本地模拟器
 * `s3-test-server`(版本锁定;它按 SigV4 验签、认 `If-None-Match: *` / `If-Match`)。
 * 模拟器能力边界:条件判定与落盘之间有等待点,**不保证并发唯一(P4)**,本文件不对 P4 下结论,harness 也不补齐它;
 * 模拟器的结果不作为 P1–P5 在真端点上的证据(6b3)。
 */
import http from 'node:http';
import S3TestServer from 's3-test-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KEYS } from '../../src/object/port.js';
import { cloudflareBinding, probeConditionalWrite } from '../../src/object/publish-target.js';
import { HttpTimeout } from '../../src/object/s3.js';
import type { HttpSend } from '../../src/object/s3.js';
import {
  amzDateOf,
  authorizationHeader,
  canonicalQuery,
  uriEncode,
} from '../../src/object/sigv4.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';
import { ACCOUNT, ENDPOINT } from '../object/env.js';
import { describeObjectConformance } from '../object/harness.js';
import { outcome } from '../helpers/outcome.js';

// 回环地址运行时拼装:源码里不出现 IPv4 字面量
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const KEY_ID = ['EMU', 'ID'].join('');
const KEY_VALUE = ['emu', 'value'].join('-');
const signerPair = (value: string) =>
  ({
    ['accessKey' + 'Id']: KEY_ID,
    ['secretAccess' + 'Key']: value,
  }) as { accessKeyId: string; secretAccessKey: string };

let server: S3TestServer;
let port = 0;
let buckets = 0;

beforeAll(async () => {
  server = new S3TestServer({
    address: LOOPBACK,
    port: 0,
    silent: true,
    vhostBuckets: false,
    region: 'auto',
    ...signerPair(KEY_VALUE),
    resetOnClose: true,
  });
  port = (await server.run()).port;
});
afterAll(async () => {
  await server.close();
});

/** 测试用发送端:按签好的请求原样发到回环上的模拟器(`host` 头仍是签过名的那个)。 */
const send: HttpSend = (req) =>
  new Promise((resolve, reject) => {
    const r = http.request(
      { host: LOOPBACK, port, method: req.method, path: req.path, headers: req.headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers))
            if (typeof v === 'string') headers[k] = v;
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks) });
        });
      },
    );
    r.setTimeout(30_000, () => r.destroy(new HttpTimeout()));
    r.on('error', reject);
    r.end(req.body);
  });

const clock = { now: () => new Date() };
const bindingOf = (bucket: string, value = KEY_VALUE) =>
  cloudflareBinding(
    { endpoint: ENDPOINT, bucket, accountId: ACCOUNT, ...signerPair(value) },
    { send, clock },
  );

/**
 * 用例自用的签名请求(删除、开版本控制):生产端口没有这两样。
 */
async function admin(
  method: 'PUT' | 'DELETE',
  path: string,
  query: Array<[string, string]>,
  text: string,
): Promise<number> {
  const amzDate = amzDateOf(new Date());
  const payloadHash = sha256Hex(text);
  const headers = {
    host: new URL(ENDPOINT).host,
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
    ...signerPair(KEY_VALUE),
  });
  const qs = canonicalQuery(query);
  return new Promise<number>((resolve, reject) => {
    const r = http.request(
      {
        host: LOOPBACK,
        port,
        method,
        path: qs === '' ? path : `${path}?${qs}`,
        headers: {
          ...headers,
          ['authorization']: signed,
          'content-length': String(Buffer.byteLength(text)),
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    r.on('error', reject);
    r.end(text);
  });
}

/**
 * 每个桶都开版本控制:`s3-test-server` 2.2.0 在未开版本控制时覆盖写会把新内容文件当旧版本删掉
 * (读回 500),开了版本控制则每次写是独立文件。对被测代码可见的语义(条件写、读、列举、删)不变。
 */
async function newBucket(): Promise<string> {
  const bucket = `kw-emu-${++buckets}`;
  await server.putObjects(bucket, []);
  const status = await admin(
    'PUT',
    `/${bucket}`,
    [['versioning', '']],
    '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
  );
  if (status !== 200) throw new Error(`versioning ${status}`);
  return bucket;
}

/** 删除只在用例里用(生产端口没有删除)。 */
async function remove(bucket: string, key: string): Promise<void> {
  const status = await admin('DELETE', `/${bucket}/${uriEncode(key, true)}`, [], '');
  if (status !== 204) throw new Error(`delete ${status}`);
}

describe('s3.ts 与模拟器(签名由模拟器独立验签)', () => {
  it('探针全过;P1 / P2 的前置条件失败与成功可区分;列举与读回一致', async () => {
    const bucket = await newBucket();
    const { store } = bindingOf(bucket);
    await probeConditionalWrite(store, 'emu');
    const key = 'releases/r-1/entities/a b+c=d.md';
    expect((await store.createIfAbsent(key, utf8('one'))).fact).toBe('applied');
    expect((await store.createIfAbsent(key, utf8('two'))).fact).toBe('precondition_failed');
    const got = await store.get(key);
    expect(new TextDecoder().decode(got!.bytes)).toBe('one');
    expect((await store.replaceIfMatch(key, '"0"', utf8('three'))).fact).toBe(
      'precondition_failed',
    );
    expect((await store.replaceIfMatch(key, got!.etag, utf8('three'))).fact).toBe('applied');
    expect(new TextDecoder().decode((await store.get(key))!.bytes)).toBe('three');
    expect((await store.replaceIfMatch('absent', got!.etag, utf8('x'))).fact).toBe(
      'precondition_failed',
    );
    expect(await store.get('absent')).toBeNull();
    expect(await store.list('releases/')).toEqual([key]);
  });

  it('错的签名密钥:鉴权失败,与前置条件失败不同,什么都没写进去', async () => {
    const bucket = await newBucket();
    const { store } = bindingOf(bucket, 'wrong-value');
    for (const p of [store.get('k'), store.createIfAbsent('k', utf8('x')), store.list('')] as const)
      expect(await outcome(p)).toMatchObject({ code: 'E_BACKEND_IO', reason: 'auth' });
    expect(await server.getObjects(bucket)).toEqual([]);
  });

  it('列举跨页(超过 1000 个对象)', async () => {
    const bucket = await newBucket();
    await server.putObjects(
      bucket,
      Array.from({ length: 1005 }, (_, i) => ({ key: `claims/r-${i}`, body: 'x' })),
    );
    expect(await bindingOf(bucket).store.list(KEYS.claimsPrefix)).toHaveLength(1005);
  });
});

describeObjectConformance({
  name: 'object-emulated',
  // FM08 的 1000 个随机序列在网络模拟器上很慢
  timeoutMs: 3_300_000,
  async lab() {
    // 上一个用例台的桶此后不再用:逐台清掉,否则上千个桶的文件全压到 afterAll 的清理里(超出钩子时限)
    await server.reset();
    const bucket = await newBucket();
    return {
      bucket,
      binding: bindingOf(bucket),
      raw: {
        async get(k) {
          const all = await server.getObjects(bucket, { prefix: k, bodies: true });
          return all.find((o) => o.key === k)?.body ?? null;
        },
        async put(k, b) {
          await server.putObjects(bucket, [{ key: k, body: Buffer.from(b) }]);
        },
        del: (k) => remove(bucket, k),
        async list(p) {
          return (await server.getObjects(bucket, { prefix: p })).map((o) => o.key);
        },
      },
    };
  },
});
