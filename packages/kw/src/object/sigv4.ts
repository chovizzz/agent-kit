/**
 * AWS Signature Version 4(请求头签名、单块负载),按 S3 口径:路径只编码一次。纯函数,时间与凭证由调用方给。
 * 已知答案测试见 `test/object/sigv4.test.ts`(公开的 S3 签名示例向量)。
 */
import { createHmac } from 'node:crypto';
import { sha256Hex } from '../util/hash.js';

export type SignInput = {
  method: string;
  /** 已按 `uriEncode` 编好的绝对路径,与线上发送的逐字相同。 */
  path: string;
  /** 未编码的查询参数。 */
  query: ReadonlyArray<readonly [string, string]>;
  /** 参与签名的头(键小写);必须含 `host` 与 `x-amz-date`。 */
  headers: Readonly<Record<string, string>>;
  payloadHash: string;
  amzDate: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
};

const UNRESERVED = /^[A-Za-z0-9._~-]$/;

/** RFC 3986 百分号编码(大写十六进制);`keepSlash` 用于路径。 */
export function uriEncode(s: string, keepSlash: boolean): string {
  let out = '';
  for (const b of new TextEncoder().encode(s)) {
    const c = String.fromCharCode(b);
    if (UNRESERVED.test(c) || (keepSlash && c === '/')) out += c;
    else out += `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function canonicalQuery(query: ReadonlyArray<readonly [string, string]>): string {
  return query
    .map(([k, v]) => [uriEncode(k, false), uriEncode(v, false)] as const)
    .sort((a, b) => byCode(a[0], b[0]) || byCode(a[1], b[1]))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/** `YYYYMMDDTHHMMSSZ`(UTC)。 */
export function amzDateOf(d: Date): string {
  return d.toISOString().replace(/[-:]|\.\d{3}/g, '');
}

const hmac = (key: string | Uint8Array, data: string): Buffer =>
  createHmac('sha256', key).update(data, 'utf8').digest();

/** `Authorization` 头的值。 */
export function authorizationHeader(i: SignInput): string {
  const names = Object.keys(i.headers).sort(byCode);
  const signed = names.join(';');
  const canonical = [
    i.method,
    i.path,
    canonicalQuery(i.query),
    names.map((n) => `${n}:${(i.headers[n] as string).trim().replace(/ +/g, ' ')}\n`).join(''),
    signed,
    i.payloadHash,
  ].join('\n');
  const day = i.amzDate.slice(0, 8);
  const scope = `${day}/${i.region}/${i.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', i.amzDate, scope, sha256Hex(canonical)].join('\n');
  const key = hmac(
    hmac(hmac(hmac(`AWS4${i.secretAccessKey}`, day), i.region), i.service),
    'aws4_request',
  );
  const signature = hmac(key, toSign).toString('hex');
  const parts = [
    ['Credential', [i.accessKeyId, scope].join('/')],
    ['SignedHeaders', signed],
    ['Signature', signature],
  ];
  return `AWS4-HMAC-SHA256 ${parts.map((p) => p.join('=')).join(',')}`;
}
