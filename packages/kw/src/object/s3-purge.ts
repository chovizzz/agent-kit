/**
 * 撤销清除(CONTRACT §20.13 第 8 条、§20.17 第 11 条)的 S3 实现:版本桶的 `ObjectPurgeStore` 与授权桶的
 * `ObjectAuthPurgeStore`(KW6 6b3-3)。只许 `cli/remote-purge.ts` 引用(依赖闸 `test/gates/purge-deps.test.ts`);
 * 发布、`pull`、Worker 拿不到删除。
 *
 * - 读、列举、P1 / P2 复用 `object/s3.ts`(同一份签名与应答分类);本文件只多一个签名 DELETE。
 * - 凭证由调用方以惰性函数给(管理凭证派生,`object/cf-credentials.ts`):构造零请求,第一次操作时才取。
 *
 * 不变量(失败时的行为):
 *  - 删除结局:204 / 200、404 `NoSuchKey` = 完成(幂等);401 / 403 -> `E_BACKEND_IO{auth}`;429 或 `SlowDown` ->
 *    `throttled`;其余 404 -> `no_bucket`;超时 / 断连 -> `timeout` / `network`;其余状态 -> `http`。删除可重发,
 *    是否删净只以随后的现列举为准(§20.13 第 8 条第 5 步)。
 *  - 不安全的键(空、空段、`.` / `..` 段)零请求拒,`E_STORE_CORRUPT{key_shape}`:路径规范化可能把它变成另一个键
 *    (如 `x/../owner` 变成 `owner`)。这样的残留须持管理凭证者手工删除,重跑照常报出(不报清净)。
 *  - 保留键(版本桶 `owner` / `revoked`,授权桶 `owner` / `tokens`)的删除零请求拒,`E_INTERNAL{purge_keep}`。
 *  - 错误只带枚举,不带主机、账号、键名与平台原文。
 */
import { KwError } from '../ports/errors.js';
import type { Clock } from '../ports/fs.js';
import { sha256Hex } from '../util/hash.js';
import type { S3Pair } from './cf-credentials.js';
import type { PurgeHttpSend } from './https-send.js';
import { AUTH_KEYS, KEYS } from './port.js';
import type { ObjectAuthPurgeStore, ObjectPurgeStore, ObjectStore } from './port.js';
import { HttpTimeout, createS3ObjectStore } from './s3.js';
import type { HttpResponse } from './s3.js';
import { amzDateOf, authorizationHeader, uriEncode } from './sigv4.js';

export type S3PurgeConfig = {
  /** 账号的 S3 接口 `https` origin(无路径)。 */
  readonly origin: string;
  /** 版本桶名;授权桶 = 版本桶名加 `-auth`(§20.6)。 */
  readonly bucket: string;
  /** 惰性取凭证(第一次操作才调;失败按其错误码上抛)。 */
  readonly credential: () => Promise<S3Pair>;
};

const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const SIGNATURE_HEADER = ['author', 'ization'].join('');
const EMPTY = new Uint8Array(0);
const EMPTY_HASH = sha256Hex(EMPTY);

const RESERVED_VERSIONS: ReadonlySet<string> = new Set([KEYS.owner, KEYS.revoked]);
const RESERVED_AUTH: ReadonlySet<string> = new Set([AUTH_KEYS.owner, AUTH_KEYS.tokens]);

const io = (reason: string): KwError => new KwError('E_BACKEND_IO', { reason });
const errorCode = (body: Uint8Array): string =>
  /<Code>([^<]*)<\/Code>/.exec(new TextDecoder().decode(body))?.[1] ?? '';

/** 能原样删除的键:非空,没有空段与 `.` / `..` 段。 */
export function deletableKey(key: string): boolean {
  return key !== '' && !key.split('/').some((s) => s === '' || s === '.' || s === '..');
}

export function createS3PurgeStores(
  cfg: S3PurgeConfig,
  deps: { send: PurgeHttpSend; clock: Clock },
): { versions: ObjectPurgeStore; auth: ObjectAuthPurgeStore } {
  const authBucket = `${cfg.bucket}-auth`;
  if (!BUCKET.test(cfg.bucket) || !BUCKET.test(authBucket))
    throw new KwError('E_CONFIG', { key: 'storage.cloudflare.bucket', reason: 'bucket_shape' });
  const host = new URL(cfg.origin).host;

  /** 某桶的读与条件写原语(`object/s3.ts`),第一次用时以取到的凭证构造。 */
  const lazyStore = (bucket: string): (() => Promise<ObjectStore>) => {
    let once: Promise<ObjectStore> | undefined;
    return () =>
      (once ??= cfg
        .credential()
        .then((pair) =>
          createS3ObjectStore(
            { origin: cfg.origin, bucket, region: 'auto', ...pair },
            { send: deps.send, clock: deps.clock },
          ),
        ));
  };

  const removeIn =
    (bucket: string, reserved: ReadonlySet<string>) =>
    async (key: string): Promise<void> => {
      // MUTATION-ANCHOR: M-OBJ-PURGE-KEEP
      if (reserved.has(key)) throw new KwError('E_INTERNAL', { reason: 'purge_keep' });
      // MUTATION-ANCHOR: M-OBJ-PURGE-KEY
      if (!deletableKey(key)) throw new KwError('E_STORE_CORRUPT', { reason: 'key_shape' });
      const pair = await cfg.credential();
      const path = `/${bucket}/${uriEncode(key, true)}`;
      const amzDate = amzDateOf(deps.clock.now());
      const headers = { host, 'x-amz-content-sha256': EMPTY_HASH, 'x-amz-date': amzDate };
      const signed = authorizationHeader({
        method: 'DELETE',
        path,
        query: [],
        headers,
        payloadHash: EMPTY_HASH,
        amzDate,
        region: 'auto',
        service: 's3',
        ...pair,
      });
      let r: HttpResponse;
      try {
        r = await deps.send({
          method: 'DELETE',
          origin: cfg.origin,
          path,
          headers: { ...headers, [SIGNATURE_HEADER]: signed },
          body: EMPTY,
        });
      } catch (e) {
        // 发送端自己的拒绝(连接前,只带枚举)原样;其余传输失败换成固定枚举
        if (e instanceof KwError) throw e;
        throw io(e instanceof HttpTimeout ? 'timeout' : 'network');
      }
      // MUTATION-ANCHOR: M-OBJ-PURGE-DELETE-OK
      if (r.status === 204 || r.status === 200) return;
      const code = errorCode(r.body);
      if (r.status === 404 && code === 'NoSuchKey') return;
      if (r.status === 401 || r.status === 403) throw io('auth');
      if (r.status === 429 || code === 'SlowDown') throw io('throttled');
      throw io(r.status === 404 ? 'no_bucket' : 'http');
    };

  const ver = lazyStore(cfg.bucket);
  const au = lazyStore(authBucket);
  const versions: ObjectPurgeStore = {
    get: async (k) => (await ver()).get(k),
    list: async (p) => (await ver()).list(p),
    createIfAbsent: async (k, b) => (await ver()).createIfAbsent(k, b),
    remove: removeIn(cfg.bucket, RESERVED_VERSIONS),
  };
  const auth: ObjectAuthPurgeStore = {
    get: async (k) => (await au()).get(k),
    list: async (p) => (await au()).list(p),
    replaceIfMatch: async (k, e, b) => (await au()).replaceIfMatch(k, e, b),
    remove: removeIn(authBucket, RESERVED_AUTH),
  };
  return { versions, auth };
}
