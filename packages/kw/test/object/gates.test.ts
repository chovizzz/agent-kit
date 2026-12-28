/**
 * 依赖闸(§20.6):对象写请求只在 `object/s3.ts` 发出,只有两个条件写原语,没有删除。生产发送端
 * `object/https-send.ts`(6b3)只把签好的请求原样发出,不签名、不加条件头。
 * 6r2 的删除端口(`object/purge.ts` 用的 `ObjectPurgeStore`)的 S3 实现随 6b3-3 落在 `object/s3-purge.ts`:读与条件写
 * 复用 `object/s3.ts`,只多一个签名 DELETE;它只许清除命令引用(闸见 `test/gates/purge-deps.test.ts`)。
 */
import { describe, expect, it } from 'vitest';
import { codeOf, importsOf, srcFiles } from '../helpers/deps.js';
import { MemObjects } from './mem-store.js';
import { createS3ObjectStore } from '../../src/object/s3.js';

const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, ' ');
const files = srcFiles().map((f) => ({ rel: f.rel, code: strip(f.text), text: f.text }));

describe('依赖闸:对象写接口', () => {
  it('扫描不是空转', () => {
    expect(files.filter((f) => f.rel.startsWith('object/')).map((f) => f.rel)).toEqual([
      'object/cf-credentials.ts',
      'object/https-send.ts',
      'object/port.ts',
      'object/publish-target.ts',
      'object/purge.ts',
      'object/release-source.ts',
      'object/s3-purge.ts',
      'object/s3.ts',
      'object/sigv4.ts',
    ]);
  });
  it('PUT 请求、条件头与发送端口各在白名单内(对象写只在 object/s3.ts)', () => {
    const hit = (re: RegExp) => files.filter((f) => re.test(f.code)).map((f) => f.rel);
    // https-send 只认方法名(GET / PUT 的白名单),不构造请求;见下一条
    // 6b3-4:平台管理接口端口(setup/cf-api.ts)上传 Worker 用 PUT;它发往平台 API 主机,不是对象写(无条件头,见下一行)
    expect(hit(/'PUT'/)).toEqual(['object/https-send.ts', 'object/s3.ts', 'setup/cf-api.ts']);
    expect(hit(/'if-(none-)?match'/)).toEqual(['object/s3.ts']);
    // 6b3-3:cloudflare 的装配(remote-wiring / remote-purge)与管理凭证核验(cf-credentials)只转交或发一个 GET
    expect(hit(/\bHttpSend\b/)).toEqual([
      'cli/remote-purge.ts',
      'cli/remote-wiring.ts',
      'object/cf-credentials.ts',
      'object/https-send.ts',
      'object/publish-target.ts',
      'object/s3.ts',
      // 6b3-4:setup cloudflare 把对象存储发送端转交给 object/s3.ts 的原语
      'setup/cloudflare.ts',
    ]);
    // 签名只在 S3 原语与 S3 清除实现(DELETE)
    expect(hit(/authorizationHeader/)).toEqual([
      'object/s3-purge.ts',
      'object/s3.ts',
      'object/sigv4.ts',
    ]);
  });
  it('生产发送端(object/https-send.ts)只转发:不签名、不加条件头;发布方法集只有 GET / PUT,清除方法集另加 DELETE,管理接口方法集另加 POST', () => {
    const f = files.find((x) => x.rel === 'object/https-send.ts')!;
    expect(f.code).not.toMatch(/authorizationHeader|sigv4|if-(none-)?match/);
    expect(f.code).toMatch(/const METHODS: ReadonlySet<string> = new Set\(\['GET', 'PUT'\]\);/);
    expect(f.code).toMatch(
      /const PURGE_METHODS: ReadonlySet<string> = new Set\(\['GET', 'PUT', 'DELETE'\]\);/,
    );
    // 6b3-4:管理接口方法集没有 DELETE;`'POST'` 只出现在它与管理请求的类型里
    expect(f.code).toMatch(
      /const ADMIN_METHODS: ReadonlySet<string> = new Set\(\['GET', 'PUT', 'POST'\]\);/,
    );
    expect([...f.code.matchAll(/'POST'/g)]).toHaveLength(2);
    // 方法集只有这三个,`'DELETE'` 只出现在清除方法集与类型里(两处)
    expect([...f.code.matchAll(/'DELETE'/g)]).toHaveLength(2);
    expect([...f.code.matchAll(/new Set\(\[/g)]).toHaveLength(3);
    expect(importsOf(f.text).filter((s) => /^(node:)?[a-z_]+$/.test(s))).toEqual([
      'node:https',
      'node:util',
    ]);
  });
  it('管理接口发送端与 POST 字面量全仓只在白名单内', () => {
    const hit = (re: RegExp) => files.filter((f) => re.test(codeOf(f.text))).map((f) => f.rel);
    expect(hit(/\b(AdminHttpSend|AdminHttpRequest|createHttpsAdminSend)\b/)).toEqual([
      'cli/setup.ts',
      'object/https-send.ts',
      'setup/cf-api.ts',
      'setup/cloudflare.ts',
    ]);
    expect(hit(/['"`]POST['"`]/)).toEqual([
      'adapters/http-transport.ts',
      'object/https-send.ts',
      'setup/cf-api.ts',
    ]);
  });
  it('原语恰为四个:没有无条件写与删除', () => {
    const store = createS3ObjectStore(
      {
        origin: 'https://a.example.invalid',
        bucket: 'b',
        region: 'auto',
        accessKeyId: '',
        secretAccessKey: '',
      },
      { send: async () => Promise.reject(new Error('no')), clock: { now: () => new Date(0) } },
    );
    const four = ['createIfAbsent', 'get', 'list', 'replaceIfMatch'];
    expect(Object.keys(store).sort()).toEqual(four);
    expect(Object.keys(new MemObjects().store()).sort()).toEqual(four);
  });
  it('只读面(release-source)不引用写原语与写实现', () => {
    const f = files.find((x) => x.rel === 'object/release-source.ts')!;
    expect(f.code).not.toMatch(/createIfAbsent|replaceIfMatch|ObjectStore/);
    expect(importsOf(f.text).filter((s) => /s3\.js|publish-target/.test(s))).toEqual([]);
  });
  it('object/ 不依赖组合根、流水线、预算、审批与模型', () => {
    for (const f of files.filter((x) => x.rel.startsWith('object/')))
      for (const s of importsOf(f.text))
        expect(
          /(^|\/)(cli|pipeline|budget|approval|adapters|model)(\/|$)/.test(s),
          `${f.rel} ${s}`,
        ).toBe(false);
  });
});
