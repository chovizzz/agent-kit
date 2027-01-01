/** `object/s3.ts`:条件头、错误可区分(P5)、不确定结果、列举分页。发送端是假的,不出进程。 */
import { describe, expect, it } from 'vitest';
import { HttpTimeout, createS3ObjectStore } from '../../src/object/s3.js';
import type { HttpRequest, HttpResponse, HttpSend } from '../../src/object/s3.js';
import { utf8 } from '../../src/util/hash.js';
import { outcome } from '../helpers/outcome.js';

const clock = { now: () => new Date('2026-06-01T08:00:00Z') };
const cfg = {
  origin: 'https://store.example.invalid',
  bucket: 'kw-demo',
  region: 'auto',
  accessKeyId: 'ID1',
  secretAccessKey: 'value-1',
};
const reply = (status: number, body = '', headers: Record<string, string> = {}): HttpResponse => ({
  status,
  body: utf8(body),
  headers,
});
const err = (status: number, code: string): HttpResponse =>
  reply(status, `<Error><Code>${code}</Code></Error>`);

function env(answer: (r: HttpRequest) => HttpResponse | Promise<HttpResponse>, c = cfg) {
  const seen: HttpRequest[] = [];
  const send: HttpSend = async (r) => {
    seen.push(r);
    return answer(r);
  };
  return { seen, store: createS3ObjectStore(c, { send, clock }) };
}

describe('条件写请求', () => {
  it('M-OBJ-IF-NONE-MATCH:创建带 if-none-match: * 且在签名头里', async () => {
    const e = env(() => reply(200));
    expect(await e.store.createIfAbsent('a/b c', utf8('x'))).toEqual({ fact: 'applied' });
    const r = e.seen[0]!;
    expect(r.method).toBe('PUT');
    expect(r.path).toBe('/kw-demo/a/b%20c');
    expect(r.headers['if-none-match']).toBe('*');
    expect(r.headers['authorization']).toMatch(/SignedHeaders=[^,]*if-none-match/);
    expect(r.headers['host']).toBe('store.example.invalid');
  });
  it('M-OBJ-IF-MATCH:替换带读到的标签', async () => {
    const e = env(() => reply(200));
    await e.store.replaceIfMatch('current', '"t1"', utf8('x'));
    const r = e.seen[0]!;
    expect(r.headers['if-match']).toBe('"t1"');
    expect(r.headers['if-none-match']).toBeUndefined();
    expect(r.headers['authorization']).toMatch(/SignedHeaders=[^,]*if-match/);
  });
  it('非法键:零请求', async () => {
    const e = env(() => reply(200));
    for (const k of ['', 'a//b', 'a/../b', './a'])
      expect(await outcome(e.store.createIfAbsent(k, utf8('x')))).toMatchObject({
        code: 'E_INTERNAL',
      });
    expect(e.seen).toEqual([]);
  });
  it('凭证缺失:零请求', async () => {
    const e = env(() => reply(200), { ...cfg, secretAccessKey: '' });
    expect(await outcome(e.store.get('k'))).toMatchObject({ code: 'E_BACKEND_CREDENTIAL' });
    expect(await outcome(e.store.createIfAbsent('k', utf8('x')))).toMatchObject({
      code: 'E_BACKEND_CREDENTIAL',
    });
    expect(e.seen).toEqual([]);
  });
});

describe('P5:结果可区分', () => {
  const write = (a: () => HttpResponse | Promise<HttpResponse>) =>
    env(a).store.replaceIfMatch('k', '"t"', utf8('x'));
  it('412 与替换时的 NoSuchKey = 前置条件失败', async () => {
    expect(await write(() => err(412, 'PreconditionFailed'))).toEqual({
      fact: 'precondition_failed',
    });
    expect(await write(() => err(404, 'NoSuchKey'))).toEqual({ fact: 'precondition_failed' });
  });
  it('超时、断连、409、5xx = 不确定', async () => {
    for (const a of [
      () => Promise.reject(new HttpTimeout()),
      () => Promise.reject(new Error('reset')),
      () => err(409, 'ConditionalRequestConflict'),
      () => err(500, 'InternalError'),
    ])
      expect(await write(a)).toEqual({ fact: 'unknown' });
  });
  it('鉴权 / 限流 / 桶不存在:抛可区分的原因', async () => {
    for (const [a, reason] of [
      [() => err(403, 'AccessDenied'), 'auth'],
      [() => err(429, 'TooManyRequests'), 'throttled'],
      [() => err(503, 'SlowDown'), 'throttled'],
      [() => err(404, 'NoSuchBucket'), 'no_bucket'],
      [() => err(400, 'InvalidRequest'), 'http'],
    ] as const)
      expect(await outcome(write(a))).toMatchObject({ code: 'E_BACKEND_IO', reason });
  });
  it('读:超时与网络错误可区分;不存在为 null,缺桶不当成不存在', async () => {
    expect(
      await outcome(env(() => Promise.reject(new HttpTimeout())).store.get('k')),
    ).toMatchObject({ reason: 'timeout' });
    expect(await outcome(env(() => Promise.reject(new Error('x'))).store.get('k'))).toMatchObject({
      reason: 'network',
    });
    expect(await env(() => err(404, 'NoSuchKey')).store.get('k')).toBeNull();
    expect(await outcome(env(() => err(404, 'NoSuchBucket')).store.get('k'))).toMatchObject({
      reason: 'no_bucket',
    });
    expect(await outcome(env(() => reply(200, 'x')).store.get('k'))).toMatchObject({
      reason: 'no_etag',
    });
  });
});

describe('应答体是对象内容', () => {
  it('M-OBJ-ERROR-BODY:200 的对象正文里写着错误码,照样原样读回', async () => {
    const text = '<Error><Code>SlowDown</Code></Error>';
    const got = await env(() => reply(200, text, { etag: '"e"' }))
      .store.get('k')
      .then(
        (v) => new TextDecoder().decode(v!.bytes),
        (e: unknown) => String(e),
      );
    expect(got).toBe(text);
  });
});

describe('列举', () => {
  const page = (keys: string[], next?: string) =>
    reply(
      200,
      `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')}` +
        `<IsTruncated>${next !== undefined}</IsTruncated>` +
        `${next === undefined ? '' : `<NextContinuationToken>${next}</NextContinuationToken>`}</ListBucketResult>`,
    );
  it('跟随续页并反转义', async () => {
    const e = env((r) =>
      r.path.includes('continuation-token') ? page(['p/c']) : page(['p/a&amp;b'], 'n='),
    );
    expect(await e.store.list('p/')).toEqual(['p/a&b', 'p/c']);
    expect(e.seen[1]!.path).toContain('continuation-token=n%3D');
  });
  it('续页标记重复、前缀之外的键、形状不对:拒', async () => {
    for (const a of [
      () => page(['p/a'], 'same'),
      () => page(['other']),
      () => reply(200, '<html></html>'),
      // 截断的一页:已有 IsTruncated=false,根元素没闭合
      () =>
        reply(200, '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>p/a</Key>'),
    ])
      expect(await outcome(env(a).store.list('p/'))).toMatchObject({ reason: 'list_shape' });
  });

  const listing = (body: string) =>
    env(() =>
      reply(200, `<ListBucketResult>${body}<IsTruncated>false</IsTruncated></ListBucketResult>`),
    ).store.list('p/');
  const entry = '<Contents><Key>p/a</Key></Contents>';

  // MUTATION-ANCHOR(测试侧): M-OBJ-LIST-ENTRIES / M-OBJ-LIST-ENTRY-KEY / M-OBJ-LIST-STRAY-KEY
  it.each([
    ['自闭合条目', '<Contents/>'],
    ['带空格的自闭合条目', '<Contents />'],
    ['空条目', '<Contents></Contents>'],
    ['条目没有键', `${entry}<Contents><Size>1</Size></Contents>`],
    ['条目的键元素自闭合', '<Contents><Key/></Contents>'],
    ['一个条目两个键', '<Contents><Key>p/a</Key><Key>p/b</Key></Contents>'],
    ['条目带属性', '<Contents x="1"><Key>p/a</Key></Contents>'],
    ['条目没闭合', `${entry}<Contents><Key>p/b</Key>`],
    ['键在条目之外', '<Key>p/a</Key>'],
    ['键里有裸标记', '<Contents><Key>p/<b></Key></Contents>'],
    ['没请求分隔符却回了公共前缀', '<CommonPrefixes><Prefix>p/d/</Prefix></CommonPrefixes>'],
  ])('不可核验的对象条目(%s):拒,不当作空列表', async (_n, body) => {
    expect(await outcome(listing(body))).toMatchObject({ reason: 'list_shape' });
  });

  // MUTATION-ANCHOR(测试侧): M-OBJ-LIST-KEYCOUNT
  it.each([
    ['说有一条而没有', '<KeyCount>1</KeyCount>'],
    ['说没有而有一条', `<KeyCount>0</KeyCount>${entry}`],
    ['不是数字', `<KeyCount>x</KeyCount>${entry}`],
    ['自闭合', `<KeyCount/>${entry}`],
    ['两个计数互相矛盾', '<KeyCount>0</KeyCount><KeyCount>1</KeyCount>'],
    ['合法计数之后还有一个没闭合的', '<KeyCount>0</KeyCount><KeyCount>'],
  ])('KeyCount 与条目数对不上(%s):拒', async (_n, body) => {
    expect(await outcome(listing(body))).toMatchObject({ reason: 'list_shape' });
  });

  // MUTATION-ANCHOR(测试侧): M-OBJ-LIST-ONE-PAGE
  it.each([
    [
      '两页拼在一起',
      '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>' +
        '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>',
    ],
    [
      '两个分页标志',
      '<ListBucketResult><IsTruncated>false</IsTruncated><IsTruncated>true</IsTruncated></ListBucketResult>',
    ],
    [
      '拼接的第二页没有分页标志',
      '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>' +
        '<ListBucketResult></ListBucketResult>',
    ],
    ['没有分页标志', '<ListBucketResult></ListBucketResult>'],
    [
      '完整一页之后只剩一个根结束标签',
      '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult></ListBucketResult>',
    ],
    [
      '根元素之前有别的内容',
      'x<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>',
    ],
    [
      '根元素自闭合之后又出现结束标签',
      '<ListBucketResult/><IsTruncated>false</IsTruncated></ListBucketResult>',
    ],
    [
      '分页标志只在注释里',
      '<ListBucketResult><!-- <IsTruncated>false</IsTruncated> --></ListBucketResult>',
    ],
    [
      '分页标志只在 CDATA 里',
      '<ListBucketResult><![CDATA[<IsTruncated>false</IsTruncated>]]></ListBucketResult>',
    ],
  ])('根元素与分页标志须各恰一个(%s):拒', async (_n, xml) => {
    expect(await outcome(env(() => reply(200, xml)).store.list('p/'))).toMatchObject({
      reason: 'list_shape',
    });
  });

  it('对照:带 XML 声明与默认命名空间、键名里有转义的同名标签,照常通过', async () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<ListBucketResult xmlns="urn:example:s3"><KeyCount>1</KeyCount>' +
      '<Contents><Key>p/&lt;IsTruncated&gt;&lt;/ListBucketResult&gt;</Key></Contents>' +
      '<IsTruncated>false</IsTruncated></ListBucketResult>\n';
    expect(await env(() => reply(200, xml)).store.list('p/')).toEqual([
      'p/<IsTruncated></ListBucketResult>',
    ]);
  });

  it('`<?xml` 后须是空白:别的处理指令不当作 XML 声明', async () => {
    const root =
      '<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>';
    for (const head of ['<?xml-stylesheet href="a.xsl"?>', '<?xmlfoo?>']) {
      const e = env(() => reply(200, `${head}\n${root}`));
      expect(await outcome(e.store.list('p/')), head).toMatchObject({ reason: 'list_shape' });
    }
    const ok = env(() => reply(200, `<?xml\tversion="1.0"?>${root}`));
    expect(await ok.store.list('p/')).toEqual([]);
  });

  it('对照:合法的空桶与完整条目、转义键照常通过', async () => {
    const head = '<Name>kw-demo</Name><Prefix>p/</Prefix><MaxKeys>1000</MaxKeys>';
    expect(await listing(`${head}<KeyCount>0</KeyCount>`)).toEqual([]);
    expect(await listing(head)).toEqual([]);
    const full =
      '<Contents><Key>p/&lt;x&gt;&amp;</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified>' +
      '<ETag>&quot;e&quot;</ETag><Size>1</Size><StorageClass>STANDARD</StorageClass></Contents>';
    expect(await listing(`${head}<KeyCount>2</KeyCount>${entry}${full}`)).toEqual([
      'p/a',
      'p/<x>&',
    ]);
  });
});
