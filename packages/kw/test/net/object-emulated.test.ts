/**
 * KW6 §20.2 `object-emulated`:对象后端真代码 + 真 `object/s3.ts`(含自写签名)经回环 HTTP 连本地模拟器
 * `s3-test-server`(版本锁定;它按 SigV4 验签、认 `If-None-Match: *` / `If-Match`)。
 * 模拟器能力边界:条件判定与落盘之间有等待点,**不保证并发唯一(P4)**,本文件不对 P4 下结论,harness 也不补齐它;
 * 模拟器的结果不作为 P1–P5 在真端点上的证据(6b3)。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KEYS } from '../../src/object/port.js';
import { cloudflareBinding, probeConditionalWrite } from '../../src/object/publish-target.js';
import { utf8 } from '../../src/util/hash.js';
import { ACCOUNT, ENDPOINT } from '../object/env.js';
import { describeObjectConformance } from '../object/harness.js';
import { outcome } from '../helpers/outcome.js';
import { EMU_VALUE, emuSigner, startEmulator } from '../helpers/s3-emu.js';
import type { Emulator } from '../helpers/s3-emu.js';

let emu: Emulator;
let buckets = 0;

beforeAll(async () => {
  emu = await startEmulator(new URL(ENDPOINT).host);
});
afterAll(async () => {
  await emu.close();
});

const clock = { now: () => new Date() };
const bindingOf = (bucket: string, value = EMU_VALUE) =>
  cloudflareBinding(
    { endpoint: ENDPOINT, bucket, accountId: ACCOUNT, ...emuSigner(value) },
    { send: (req) => emu.send(req), clock },
  );

/** 新桶(开版本控制,理由见 `helpers/s3-emu.ts`)。 */
async function newBucket(): Promise<string> {
  const bucket = `kw-emu-${++buckets}`;
  await emu.bucket(bucket);
  return bucket;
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
    expect(await emu.server.getObjects(bucket)).toEqual([]);
  });

  it('列举跨页(超过 1000 个对象)', async () => {
    const bucket = await newBucket();
    await emu.server.putObjects(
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
    await emu.server.reset();
    const bucket = await newBucket();
    return {
      bucket,
      binding: bindingOf(bucket),
      raw: {
        async get(k) {
          const all = await emu.server.getObjects(bucket, { prefix: k, bodies: true });
          return all.find((o) => o.key === k)?.body ?? null;
        },
        async put(k, b) {
          await emu.server.putObjects(bucket, [{ key: k, body: Buffer.from(b) }]);
        },
        del: (k) => emu.remove(bucket, k),
        async list(p) {
          return (await emu.server.getObjects(bucket, { prefix: p })).map((o) => o.key);
        },
      },
    };
  },
});
