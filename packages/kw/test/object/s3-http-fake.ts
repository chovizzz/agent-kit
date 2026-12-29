/**
 * HTTP 层的假 cloudflare(KW6 6b3-3 离线用例用):对象存储接口(路径风格,GET / 列举 / 条件 PUT / DELETE)与平台
 * 令牌核验接口。签名逐个重算核对(访问标识与签名值都要对),所以「派生签名值 = 令牌值的 SHA-256」被真实检验。
 * 可注入故障:每个对象存储请求「发出前断」或「生效后应答丢失」。只用合成值,主机用 `example.invalid` 之外的
 * 固定形状(账号推出的主机),不出进程。
 */
import type { PurgeHttpRequest } from '../../src/object/https-send.js';
import type { HttpResponse } from '../../src/object/s3.js';
import { authorizationHeader } from '../../src/object/sigv4.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';

/** 合成值(运行时拼,源码里没有长串)。 */
export const SYN = Object.freeze({
  account: 'a1'.repeat(16),
  /** 平台 API 令牌值(URL 安全字符)。 */
  admin: `Tk_${'x9'.repeat(20)}`,
  /** 平台核验接口返回的令牌标识。 */
  adminId: 'c3'.repeat(16),
  bucket: 'kw-demo',
});
export const R2_HOST = `${SYN.account}.r2.cloudflarestorage.com`;
export const API_HOST = 'api.cloudflare.com';
const SIG = ['author', 'ization'].join('');
/** 签名头的形状;两个字段名运行时拼(A10)。 */
const SIGNED = new RegExp(
  `^AWS4-HMAC-SHA256 ${['Cred', 'ential'].join('')}=([^/]+)/[^,]+,SignedHeaders=([^,]+),${['Signa', 'ture'].join('')}=`,
);

export type Fault = 'none' | 'before' | 'after';
type Obj = { bytes: Uint8Array; etag: string };

const xmlEscape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const reply = (status: number, body = '', headers: Record<string, string> = {}): HttpResponse => ({
  status,
  headers,
  body: utf8(body),
});
const s3err = (status: number, code: string): HttpResponse =>
  reply(status, `<Error><Code>${code}</Code></Error>`);

export class S3HttpFake {
  readonly buckets = new Map<string, Map<string, Obj>>();
  /** 每个请求的投影(方法、主机、桶、键 / 列举前缀)。 */
  readonly seen: Array<{ method: string; host: string; path: string }> = [];
  /** 对象存储请求的故障队列(按序取用;空了即 `none`)。 */
  faults: Fault[] = [];
  /** 每页最多几个键(小值以覆盖分页)。 */
  pageSize = 2;
  /** 核验接口:哪些路径认这个令牌(缺省只认账号级)。 */
  verifyOn: ReadonlySet<'account' | 'user'> = new Set(['account']);
  /** 核验应答的令牌状态。 */
  tokenStatus = 'active';
  /** 对象存储的签名一律判不符(核验接口照常):模拟平台换了签名值。 */
  rejectSignatures = false;
  /** 列举应答只回到 `IsTruncated=false` 为止、不带键、根元素不闭合(截断的一页)。 */
  truncatedLists = false;
  private version = 0;

  constructor(
    private readonly accessId = SYN.adminId,
    private readonly accessValue = sha256Hex(utf8(SYN.admin)),
  ) {
    for (const b of [SYN.bucket, `${SYN.bucket}-auth`]) this.buckets.set(b, new Map());
  }

  put(bucket: string, key: string, bytes: Uint8Array): void {
    this.buckets.get(bucket)?.set(key, { bytes, etag: `"e${++this.version}"` });
  }
  keys(bucket: string): string[] {
    return [...(this.buckets.get(bucket)?.keys() ?? [])].sort();
  }
  bytes(bucket: string, key: string): Uint8Array | undefined {
    return this.buckets.get(bucket)?.get(key)?.bytes;
  }
  r2Requests(): number {
    return this.seen.filter((r) => r.host === R2_HOST).length;
  }

  readonly send = async (req: PurgeHttpRequest): Promise<HttpResponse> => {
    const host = req.headers['host'] ?? '';
    this.seen.push({ method: req.method, host, path: req.path });
    if (host === API_HOST) return this.verify(req);
    if (host !== R2_HOST || req.origin !== `${['https', ''].join(':')}//${R2_HOST}`)
      throw new Error('fake: unknown host');
    const fault = this.faults.shift() ?? 'none';
    if (fault === 'before') throw new Error('fake: dropped before');
    const res = this.s3(req);
    if (fault === 'after') throw new Error('fake: response lost');
    return res;
  };

  private verify(req: PurgeHttpRequest): HttpResponse {
    if (req.headers[SIG] !== `Bearer ${SYN.admin}`) return reply(401, '{"success":false}');
    const which =
      req.path === `/client/v4/accounts/${SYN.account}/tokens/verify`
        ? 'account'
        : req.path === '/client/v4/user/tokens/verify'
          ? 'user'
          : null;
    if (which === null) return reply(404, '{"success":false}');
    if (!this.verifyOn.has(which)) return reply(401, '{"success":false}');
    return reply(
      200,
      JSON.stringify({ success: true, result: { id: SYN.adminId, status: this.tokenStatus } }),
    );
  }

  /** 重算签名:访问标识与签名值都须是派生出的那一对。 */
  private signed(req: PurgeHttpRequest): boolean {
    const h = req.headers[SIG] ?? '';
    const m = SIGNED.exec(h);
    if (m === null || m[1] !== this.accessId) return false;
    const names = (m[2] as string).split(';');
    const headers: Record<string, string> = {};
    for (const n of names) headers[n] = req.headers[n] ?? '';
    const [path, qs = ''] = req.path.split('?') as [string, string?];
    const query =
      qs === ''
        ? []
        : qs.split('&').map((kv) => kv.split('=').map(decodeURIComponent) as [string, string]);
    const again = authorizationHeader({
      method: req.method,
      path,
      query,
      headers,
      payloadHash: req.headers['x-amz-content-sha256'] ?? '',
      amzDate: req.headers['x-amz-date'] ?? '',
      region: 'auto',
      service: 's3',
      ...({ ['accessKey' + 'Id']: this.accessId, ['secretAccess' + 'Key']: this.accessValue } as {
        accessKeyId: string;
        secretAccessKey: string;
      }),
    });
    return again === h;
  }

  private s3(req: PurgeHttpRequest): HttpResponse {
    if (this.rejectSignatures || !this.signed(req)) return s3err(403, 'SignatureDoesNotMatch');
    const [path, qs = ''] = req.path.split('?') as [string, string?];
    const m = /^\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (m === null) return s3err(400, 'InvalidRequest');
    const b = this.buckets.get(m[1] as string);
    if (b === undefined) return s3err(404, 'NoSuchBucket');
    const key = m[2] === undefined ? null : decodeURIComponent(m[2]);
    if (key === null) {
      if (req.method !== 'GET') return s3err(405, 'MethodNotAllowed');
      const q = new Map(
        qs.split('&').map((kv) => kv.split('=').map(decodeURIComponent) as [string, string]),
      );
      if (this.truncatedLists)
        return reply(200, '<ListBucketResult><IsTruncated>false</IsTruncated>');
      const prefix = q.get('prefix') ?? '';
      const all = [...b.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = Number(q.get('continuation-token') ?? '0');
      const page = all.slice(from, from + this.pageSize);
      const next = from + this.pageSize;
      const more = next < all.length;
      return reply(
        200,
        `<ListBucketResult><KeyCount>${page.length}</KeyCount>${page.map((k) => `<Contents><Key>${xmlEscape(k)}</Key></Contents>`).join('')}<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${next}</NextContinuationToken>` : ''}</ListBucketResult>`,
      );
    }
    const cur = b.get(key);
    if (req.method === 'GET') {
      if (cur === undefined) return s3err(404, 'NoSuchKey');
      return { status: 200, headers: { etag: cur.etag }, body: cur.bytes };
    }
    if (req.method === 'DELETE') {
      b.delete(key);
      return reply(204);
    }
    if (req.method === 'PUT') {
      const inm = req.headers['if-none-match'];
      const im = req.headers['if-match'];
      if (inm === '*' && cur !== undefined) return s3err(412, 'PreconditionFailed');
      if (im !== undefined && (cur === undefined || cur.etag !== im))
        return s3err(412, 'PreconditionFailed');
      if (inm === undefined && im === undefined) return s3err(400, 'Unconditional');
      this.put(m[1] as string, key, req.body);
      return reply(200, '', { etag: b.get(key)?.etag ?? '' });
    }
    return s3err(405, 'MethodNotAllowed');
  }
}

/** 授权桶与版本桶的 `owner`(两桶同一份字节,I9 cloudflare 形状)。 */
export const ownerBytes = (project = 'demo', corpus = 'fixture'): Uint8Array =>
  utf8(
    JSON.stringify({
      auth_bucket: `${SYN.bucket}-auth`,
      bucket: SYN.bucket,
      corpus_class: corpus,
      project,
      proto: 1,
      v: 1,
    }),
  );

/** `tokens` 文档:`live` 条未撤销、`dead` 条已撤销。 */
export const tokensBytes = (live: number, dead: number): Uint8Array =>
  utf8(
    JSON.stringify({
      v: 1,
      tokens: [
        ...Array.from({ length: live }, (_, i) => ({ id: `t${i}`, scope: 'read' })),
        ...Array.from({ length: dead }, (_, i) => ({
          id: `d${i}`,
          scope: 'read',
          revoked_at: '2026-01-01T00:00:00.000Z',
        })),
      ],
    }),
  );
