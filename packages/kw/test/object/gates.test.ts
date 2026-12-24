/**
 * 依赖闸(§20.6):对象写请求只在 `object/s3.ts` 发出,只有两个条件写原语,没有删除。生产发送端
 * `object/https-send.ts`(6b3)只把签好的请求原样发出,不签名、不加条件头。
 * 6r2 的删除端口(`object/purge.ts` 用的 `ObjectPurgeStore`)只有端口与内存实现,S3 删除请求留到 6b3(闸见 `test/gates/purge-deps.test.ts`)。
 */
import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles } from '../helpers/deps.js';
import { MemObjects } from './mem-store.js';
import { createS3ObjectStore } from '../../src/object/s3.js';

const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, ' ');
const files = srcFiles().map((f) => ({ rel: f.rel, code: strip(f.text), text: f.text }));

describe('依赖闸:对象写接口', () => {
  it('扫描不是空转', () => {
    expect(files.filter((f) => f.rel.startsWith('object/')).map((f) => f.rel)).toEqual([
      'object/https-send.ts',
      'object/port.ts',
      'object/publish-target.ts',
      'object/purge.ts',
      'object/release-source.ts',
      'object/s3.ts',
      'object/sigv4.ts',
    ]);
  });
  it('PUT 请求、条件头与发送端口只出现在 object/s3.ts(publish-target 只转交发送端口)', () => {
    const hit = (re: RegExp) => files.filter((f) => re.test(f.code)).map((f) => f.rel);
    // https-send 只认方法名(GET / PUT 的白名单),不构造请求;见下一条
    expect(hit(/'PUT'/)).toEqual(['object/https-send.ts', 'object/s3.ts']);
    expect(hit(/'if-(none-)?match'/)).toEqual(['object/s3.ts']);
    expect(hit(/\bHttpSend\b/)).toEqual([
      'object/https-send.ts',
      'object/publish-target.ts',
      'object/s3.ts',
    ]);
    expect(hit(/authorizationHeader/)).toEqual(['object/s3.ts', 'object/sigv4.ts']);
  });
  it('生产发送端(object/https-send.ts)只转发:不签名、不加条件头、方法只有 GET / PUT', () => {
    const f = files.find((x) => x.rel === 'object/https-send.ts')!;
    expect(f.code).not.toMatch(/authorizationHeader|sigv4|if-(none-)?match|'DELETE'|'POST'/);
    expect(f.code).toMatch(/new Set\(\['GET', 'PUT'\]\)/);
    expect(importsOf(f.text).filter((s) => /^(node:)?[a-z_]+$/.test(s))).toEqual([
      'node:https',
      'node:util',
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
