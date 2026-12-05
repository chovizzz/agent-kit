/**
 * D3c:`NearFpSource`(`makeNearFpSource`)——端口契约套件(假件与真件同跑)+ 专属用例。
 * 覆盖:`near_fp_unreadable_defers_not_empty`(读不到 HEAD 原子文件 / key 不可读 → deferred,不是 `ready{[]}`)、能力快照每次 `forVeto` 恰取一次、
 * 能力非 ready 时不读 HEAD、producer 输出越界 → deferred、`DEFERRING_NEAR_SOURCE` 恒 deferred、`isValidNearFp` 边界。
 */
import { describe, expect, it } from 'vitest';
import { makeNearFpProducer } from '../../../src/rsi/personal/fp/near-algo.js';
import { makeNearFpCapabilitySource } from '../../../src/rsi/personal/fp/near-capability.js';
import { makeNearFpSource } from '../../../src/rsi/personal/fp/near-source.js';
import { DEFERRING_NEAR_SOURCE, isValidNearFp } from '../../../src/rsi/personal/near-port.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';
import { fakeNear, makeNearWorld, realNear, runNearSourceContract } from './near-fixture.js';

runNearSourceContract('假件(手写契约)', fakeNear);
runNearSourceContract('真件(makeNearFpSource + 真能力判定)', realNear);

describe('NearFpSource 专属用例', () => {
  it('能力快照每次 forVeto 恰取一次(读 key 恰一次);连续两次各取一次', async () => {
    const nw = makeNearWorld();
    const src = realNear(nw, null);
    await src.forVeto(nw.rec);
    expect(nw.keyReads.n).toBe(1);
    await src.forVeto(nw.rec);
    expect(nw.keyReads.n).toBe(2);
  });

  it('能力非 ready(algo_unfrozen 缺省常量)时不读 HEAD 原子文件;ready 时读一次(正向对照)', async () => {
    const nw = makeNearWorld();
    let reads = 0;
    const mk = (algo?: { version: string; frozen: boolean; threshold: number }) => {
      const producer = makeNearFpProducer(TEST_KEY);
      return makeNearFpSource({
        capability: makeNearFpCapabilitySource({
          producer,
          fpKey: {
            read: async () => ({ kind: 'ok', key: Uint8Array.from(TEST_KEY) }),
            ensure: async () => 'exists',
          },
          ...(algo !== undefined ? { algo } : {}),
        }),
        producer,
        headAtoms: {
          read: async () => {
            reads++;
            return nw.w.headText;
          },
        },
      });
    };
    // 缺省 NEAR_ALGO.frozen = false
    expect(await mk().forVeto(nw.rec)).toEqual({
      kind: 'deferred',
      why: 'capability_algo_unfrozen',
    });
    expect(reads).toBe(0);
    expect(
      (await mk({ version: 'rsi-near-v1', frozen: true, threshold: 0.5 }).forVeto(nw.rec)).kind,
    ).toBe('ready');
    expect(reads).toBe(1);
  });

  it.each([
    ['unwired', 'capability_unwired'],
    ['key_absent', 'capability_key_unavailable'],
    ['key_invalid', 'capability_key_unavailable'],
    ['key_throws', 'capability_key_unavailable'],
    ['unfrozen', 'capability_algo_unfrozen'],
    ['head_throws', 'head_unreadable'],
    ['head_null', 'head_absent'],
    ['head_unparseable', 'head_unparseable'],
    ['head_other_content', 'head_content_mismatch'],
    ['producer_throws', 'producer_failed'],
    ['producer_bad_shape', 'producer_invalid'],
    ['producer_too_many', 'producer_invalid'],
    ['producer_unsorted', 'producer_invalid'],
  ] as const)('故障 %s 的延后原因 = %s', async (failure, why) => {
    const nw = makeNearWorld();
    expect(await realNear(nw, failure).forVeto(nw.rec)).toEqual({ kind: 'deferred', why });
  });

  it('DEFERRING_NEAR_SOURCE 恒 deferred(缺省来源 fail-closed;不是 ready{[]})', async () => {
    const nw = makeNearWorld();
    expect(await DEFERRING_NEAR_SOURCE.forVeto(nw.rec)).toEqual({
      kind: 'deferred',
      why: 'source_unwired',
    });
  });

  it('isValidNearFp:空 / 升序 / 64 项边界合法;越界 / 非法字符 / 大写 / 重复 / 乱序 / 非数组 = false', () => {
    const hex = (i: number): string => i.toString(16).padStart(8, '0');
    expect(isValidNearFp([])).toBe(true);
    expect(isValidNearFp(['00000001', '00000002'])).toBe(true);
    expect(isValidNearFp(Array.from({ length: 64 }, (_, i) => hex(i)))).toBe(true);
    expect(isValidNearFp(Array.from({ length: 65 }, (_, i) => hex(i)))).toBe(false);
    expect(isValidNearFp(['0000000G'])).toBe(false);
    expect(isValidNearFp(['0000000A'])).toBe(false);
    expect(isValidNearFp(['0000001'])).toBe(false);
    expect(isValidNearFp(['00000001', '00000001'])).toBe(false);
    expect(isValidNearFp(['00000002', '00000001'])).toBe(false);
    expect(isValidNearFp('00000001')).toBe(false);
    expect(isValidNearFp(null)).toBe(false);
    expect(isValidNearFp([1])).toBe(false);
  });
});
