/**
 * `ObjectStore` 的 S3 接口实现(R2 路径风格)。自写签名与请求,不引 SDK(D7)。HTTP 发送经注入的 `HttpSend`
 * (本文件不引网络模块)。**全仓唯一发起对象写请求的地方**:只会发带 `if-none-match` / `if-match` 的 PUT,
 * 没有删除(依赖闸 `test/object/gates.test.ts`)。
 */
import { KwError } from '../ports/errors.js';
import type { Clock } from '../ports/fs.js';
import { sha256Hex } from '../util/hash.js';
import { amzDateOf, authorizationHeader, canonicalQuery, uriEncode } from './sigv4.js';
import type { ObjectStore, ObjectWrite } from './port.js';

export type HttpRequest = {
  method: 'GET' | 'PUT';
  /** `scheme://host[:port]`。 */
  origin: string;
  /** 已编码的路径加查询串,发送端原样使用,不得再规范化。 */
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
};
export type HttpResponse = {
  status: number;
  /** 键一律小写(`etag`)。 */
  headers: Readonly<Record<string, string | undefined>>;
  body: Uint8Array;
};
/** 发送一次请求。超时抛 `HttpTimeout`,其余传输失败抛任意错误。不重试、不跟随重定向。 */
export type HttpSend = (req: HttpRequest) => Promise<HttpResponse>;

export class HttpTimeout extends Error {
  constructor() {
    super('HTTP_TIMEOUT');
    this.name = 'HttpTimeout';
  }
}

export type S3Config = {
  /** `https` origin,无路径。 */
  origin: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
};

const MAX_LIST_PAGES = 1000;
const SERVICE = 's3';
const SIGNATURE_HEADER = 'authorization';

const io = (reason: string): KwError => new KwError('E_BACKEND_IO', { reason });
const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
const errorCode = (body: Uint8Array): string => /<Code>([^<]*)<\/Code>/.exec(dec(body))?.[1] ?? '';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(Number.parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(Number(e.slice(1)));
    return ENTITIES[e] ?? m;
  });

/** 某元素的开标签(含自闭合、带属性)在应答里出现几次。 */
const openedIn = (xml: string, name: string): number =>
  [...xml.matchAll(new RegExp(`<${name}(?=[\\s/>])`, 'g'))].length;

/** 整份应答的外框:可有 XML 声明,恰一个根元素从头包到尾,前后只许空白;捕获根元素里面的内容。 */
const LIST_PAGE =
  /^\s*(?:<\?xml\s[^<>]*\?>\s*)?<ListBucketResult(?:\s(?:[^<>]*[^<>/])?)?>([\s\S]*)<\/ListBucketResult>\s*$/;

/**
 * 取一页列举应答里的全部键。条目认得一条算一条,认不出的一律拒,不当作不存在(否则清除复核会把
 * 读不懂的页当成空桶)。形状依据 AWS S3 API Reference「ListObjectsV2」的 Response Syntax 与
 * Response Elements:每个对象一个 `<Contents>`、内含一个 `<Key>`,`KeyCount` = 本页返回的键数;
 * R2 经它的 S3 兼容接口提供同名操作。请求不带 `delimiter`,所以应答里不该有 `CommonPrefixes`。
 */
function listedKeys(xml: string): string[] {
  const opened = (name: string): number => openedIn(xml, name);
  const entries = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)];
  // MUTATION-ANCHOR: M-OBJ-LIST-ENTRIES
  if (opened('Contents') !== entries.length || opened('CommonPrefixes') !== 0)
    throw io('list_shape');
  const keys = entries.map((entry) => {
    const found = [...(entry[1] as string).matchAll(/<Key>([^<]*)<\/Key>/g)];
    // MUTATION-ANCHOR: M-OBJ-LIST-ENTRY-KEY
    if (found.length !== 1) throw io('list_shape');
    return unescapeXml((found[0] as RegExpMatchArray)[1] as string);
  });
  // 条目之外不许再有键元素
  // MUTATION-ANCHOR: M-OBJ-LIST-STRAY-KEY
  if (opened('Key') !== keys.length) throw io('list_shape');
  const count = /<KeyCount>(\d+)<\/KeyCount>/.exec(xml)?.[1];
  // MUTATION-ANCHOR: M-OBJ-LIST-KEYCOUNT
  const counts = opened('KeyCount');
  if (counts > 1 || (counts === 1 && (count === undefined || Number(count) !== keys.length)))
    throw io('list_shape');
  return keys;
}

function assertKey(key: string): void {
  if (key === '' || key.split('/').some((s) => s === '' || s === '.' || s === '..'))
    throw new KwError('E_INTERNAL', { reason: 'object_key' });
}

export function createS3ObjectStore(
  cfg: S3Config,
  deps: { send: HttpSend; clock: Clock },
): ObjectStore {
  const host = new URL(cfg.origin).host;

  async function request(
    method: 'GET' | 'PUT',
    key: string | null,
    query: ReadonlyArray<readonly [string, string]>,
    extra: Record<string, string>,
    body: Uint8Array,
  ): Promise<HttpResponse> {
    const { accessKeyId, secretAccessKey } = cfg;
    if (accessKeyId === '' || secretAccessKey === '')
      throw new KwError('E_BACKEND_CREDENTIAL', { backend: 'cloudflare' });
    const path = `/${cfg.bucket}${key === null ? '' : `/${uriEncode(key, true)}`}`;
    const amzDate = amzDateOf(deps.clock.now());
    const payloadHash = sha256Hex(body);
    const headers: Record<string, string> = {
      ...extra,
      host,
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
      region: cfg.region,
      service: SERVICE,
      accessKeyId,
      secretAccessKey,
    });
    const qs = canonicalQuery(query);
    return deps.send({
      method,
      origin: cfg.origin,
      path: qs === '' ? path : `${path}?${qs}`,
      headers: {
        ...headers,
        [SIGNATURE_HEADER]: signed,
        ...(method === 'PUT' ? { 'content-length': String(body.length) } : {}),
      },
      body,
    });
  }

  /** 读请求:传输失败一律 `E_BACKEND_IO`。 */
  async function read(
    key: string | null,
    query: ReadonlyArray<readonly [string, string]>,
  ): Promise<HttpResponse> {
    let r: HttpResponse;
    try {
      r = await request('GET', key, query, {}, new Uint8Array(0));
    } catch (e) {
      if (e instanceof KwError) throw e;
      throw io(e instanceof HttpTimeout ? 'timeout' : 'network');
    }
    if (r.status === 401 || r.status === 403) throw io('auth');
    // 错误码只从非 200 应答体里读:200 的应答体是对象内容,里面写着什么都不算
    // MUTATION-ANCHOR: M-OBJ-ERROR-BODY
    if (r.status === 429 || (r.status !== 200 && errorCode(r.body) === 'SlowDown'))
      throw io('throttled');
    return r;
  }

  async function write(
    key: string,
    bytes: Uint8Array,
    condition: Record<string, string>,
    replacing: boolean,
  ): Promise<ObjectWrite> {
    assertKey(key);
    let r: HttpResponse;
    try {
      r = await request('PUT', key, [], condition, bytes);
    } catch (e) {
      if (e instanceof KwError) throw e;
      // 请求可能已到达:超时与断连都是「不确定」
      return { fact: 'unknown' };
    }
    if (r.status === 200) return { fact: 'applied' };
    if (r.status === 412) return { fact: 'precondition_failed' };
    // 409 = 同键条件写冲突,服务端要求重试:按不确定处理,由上层重读判定
    if (r.status === 409) return { fact: 'unknown' };
    if (r.status === 404 && replacing && errorCode(r.body) === 'NoSuchKey')
      return { fact: 'precondition_failed' };
    if (r.status === 401 || r.status === 403) throw io('auth');
    if (r.status === 429 || errorCode(r.body) === 'SlowDown') throw io('throttled');
    if (r.status >= 500) return { fact: 'unknown' };
    throw io(r.status === 404 ? 'no_bucket' : 'http');
  }

  return {
    async get(key) {
      assertKey(key);
      const r = await read(key, []);
      if (r.status === 404 && errorCode(r.body) === 'NoSuchKey') return null;
      if (r.status !== 200) throw io(r.status === 404 ? 'no_bucket' : 'http');
      const etag = r.headers['etag'];
      if (etag === undefined || etag === '') throw io('no_etag');
      return { bytes: r.body, etag };
    },

    async list(prefix) {
      const keys: string[] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const query: Array<[string, string]> = [
          ['list-type', '2'],
          ['prefix', prefix],
        ];
        if (cursor !== null) query.push(['continuation-token', cursor]);
        const r: HttpResponse = await read(null, query);
        if (r.status !== 200) throw io(r.status === 404 ? 'no_bucket' : 'http');
        const xml = LIST_PAGE.exec(dec(r.body))?.[1];
        // 应答体须是完整的一页(根元素闭合):截断的页可能已含 `IsTruncated=false` 却少了键,清除复核会误报清净
        // MUTATION-ANCHOR: M-OBJ-LIST-CLOSED
        if (xml === undefined) throw io('list_shape');
        // 根元素里面不许再有根标签(拼接的页或残片),也不许有注释、CDATA、处理指令(其中的标签文本
        // 会被下面按元素数进去);分页标志恰一个
        // MUTATION-ANCHOR: M-OBJ-LIST-ONE-PAGE
        if (/<[!?]|<\/?ListBucketResult[\s/>]/.test(xml) || openedIn(xml, 'IsTruncated') !== 1)
          throw io('list_shape');
        for (const k of listedKeys(xml)) {
          if (!k.startsWith(prefix)) throw io('list_shape');
          keys.push(k);
        }
        const truncated = /<IsTruncated>(true|false)<\/IsTruncated>/.exec(xml)?.[1];
        if (truncated === 'false') return keys;
        const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1];
        if (truncated !== 'true' || next === undefined) throw io('list_shape');
        cursor = unescapeXml(next);
        if (seen.has(cursor)) throw io('list_shape');
        seen.add(cursor);
      }
      throw io('list_shape');
    },

    createIfAbsent(key, bytes) {
      // MUTATION-ANCHOR: M-OBJ-IF-NONE-MATCH
      return write(key, bytes, { 'if-none-match': '*' }, false);
    },

    replaceIfMatch(key, etag, bytes) {
      // MUTATION-ANCHOR: M-OBJ-IF-MATCH
      return write(key, bytes, { 'if-match': etag }, true);
    },
  };
}
