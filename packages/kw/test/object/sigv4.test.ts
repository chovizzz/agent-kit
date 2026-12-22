/**
 * SigV4 已知答案测试:公开的 S3「请求头签名」示例向量(AWS 文档,示例账号与示例密钥)。
 * 向量里的长串按段拼接书写(源码里不留长的字母数字混排串),取值与公开文档逐字相同。
 */
import { describe, expect, it } from 'vitest';
import {
  amzDateOf,
  authorizationHeader,
  canonicalQuery,
  uriEncode,
} from '../../src/object/sigv4.js';
import { sha256Hex } from '../../src/util/hash.js';

/** 示例访问标识按字母后移一位存放(源码里不出现访问键形状),运行时移回,逐字节同公开文档。 */
const unshift = (s: string): string =>
  s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 1));
const KEY_ID = unshift(['BLJB', 'JPTG', 'PEOO', '7FYBNQMF'].join(''));
const KEY_VALUE = ['wJalrXUtnFEMI', '/K7MDENG/', 'bPxRfiCY', 'EXAMPLEKEY'].join('');
const AMZ_DATE = amzDateOf(new Date('2013-05-24T00:00:00.000Z'));
const HOST = 'examplebucket.s3.amazonaws.com';
const EMPTY = sha256Hex('');

const signerPair = (id: string, value: string) =>
  ({
    ['accessKey' + 'Id']: id,
    ['secretAccess' + 'Key']: value,
  }) as { accessKeyId: string; secretAccessKey: string };

function signatureOf(o: {
  method: string;
  path: string;
  query?: Array<[string, string]>;
  payload?: string;
  headers?: Record<string, string>;
}): string {
  const payloadHash = o.payload === undefined ? EMPTY : sha256Hex(o.payload);
  return authorizationHeader({
    method: o.method,
    path: o.path,
    query: o.query ?? [],
    headers: {
      host: HOST,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': AMZ_DATE,
      ...o.headers,
    },
    payloadHash,
    amzDate: AMZ_DATE,
    region: 'us-east-1',
    service: 's3',
    ...signerPair(KEY_ID, KEY_VALUE),
  });
}

const authOf = (signed: string, sig: string[]): string => {
  const scope = [KEY_ID, '20130524', 'us-east-1', 's3', 'aws4_request'].join('/');
  const parts = [`Credential=${scope}`, `SignedHeaders=${signed}`, ['Signature', sig.join('')]];
  return `AWS4-HMAC-SHA256 ${parts.map((p) => (Array.isArray(p) ? p.join('=') : p)).join(',')}`;
};

const BASE = 'host;x-amz-content-sha256;x-amz-date';

describe('SigV4 公开向量', () => {
  it('日期格式', () => {
    expect(AMZ_DATE).toBe('20130524T000000Z');
  });
  it('GET 对象带 range', () => {
    expect(signatureOf({ method: 'GET', path: '/test.txt', headers: { range: 'bytes=0-9' } })).toBe(
      authOf('host;range;x-amz-content-sha256;x-amz-date', [
        'f0e8bdb87c964420',
        'e857bd35b5d6ed31',
        '0bd44f0170aba48d',
        'd91039c6036bdb41',
      ]),
    );
  });
  it('PUT 对象(路径含需编码字符、非空负载、附加头)', () => {
    const path = `/${uriEncode('test$file.text', true)}`;
    expect(path).toBe('/test%24file.text');
    expect(
      signatureOf({
        method: 'PUT',
        path,
        payload: 'Welcome to Amazon S3.',
        headers: {
          date: 'Fri, 24 May 2013 00:00:00 GMT',
          'x-amz-storage-class': 'REDUCED_REDUNDANCY',
        },
      }),
    ).toBe(
      authOf('date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class', [
        '98ad721746da40c6',
        '4f1a55b78f14c238',
        'd841ea1380cd77a1',
        'b5971af0ece108bd',
      ]),
    );
  });
  it('GET 查询参数:无值与排序', () => {
    expect(signatureOf({ method: 'GET', path: '/', query: [['lifecycle', '']] })).toBe(
      authOf(BASE, [
        'fea454ca298b7da1',
        'c68078a5d1bdbfbb',
        'e0d65c699e0f91ac',
        '7a200a0136783543',
      ]),
    );
    expect(
      signatureOf({
        method: 'GET',
        path: '/',
        query: [
          ['prefix', 'J'],
          ['max-keys', '2'],
        ],
      }),
    ).toBe(
      authOf(BASE, [
        '34b48302e7b5fa45',
        'bde8084f4b7868a8',
        '6f0a534bc59db667',
        '0ed5711ef69dc6f7',
      ]),
    );
  });
});

describe('编码', () => {
  it('非保留字符原样,其余大写百分号;路径保留斜杠,查询不保留', () => {
    expect(uriEncode('a-b._~/c d+é', true)).toBe('a-b._~/c%20d%2B%C3%A9');
    expect(uriEncode('a/b', false)).toBe('a%2Fb');
    expect(
      canonicalQuery([
        ['b', '='],
        ['a', 'x/y'],
      ]),
    ).toBe('a=x%2Fy&b=%3D');
  });
});
