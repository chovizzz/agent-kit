/**
 * D3c:`NearFpSource`(`makeNearFpSource`)——端口契约套件(假件与真件同跑)+ 专属用例。
 * 覆盖:`near_fp_unreadable_defers_not_empty`(读不到 HEAD 原子文件 / key 不可读 → deferred,不是 `ready{[]}`)、能力快照每次 `forVeto` 恰取一次、
 * 能力非 ready 时不读 HEAD、producer 输出越界 → deferred、`DEFERRING_NEAR_SOURCE` 恒 deferred、`isValidNearFp` 边界。
 */
import { describe, expect, it } from 'vitest';
import { makeNearFpProducer } from '../../../src/rsi/personal/fp/near-algo.js';
import { makeNearFpCapabilitySource } from '../../../src/rsi/personal/fp/near-capability.js';
import { makeNearFpSource } from '../../../src/rsi/personal/fp/near-source.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import {
  copyNearFp,
  DEFERRING_NEAR_SOURCE,
  isLockLoss,
  isValidNearFp,
} from '../../../src/rsi/personal/near-port.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';
import {
  fakeNear,
  makeNearWorld,
  poisonGetter,
  poisonProxy,
  realNear,
  runNearSourceContract,
} from './near-fixture.js';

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

  it('能力非 ready(algo_unfrozen,显式未冻结 algo;生产常量已冻结)时不读 HEAD 原子文件;ready 时读一次(正向对照,含缺省生产常量)', async () => {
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
    // D3-nf(W0-50 占位):缺省 NEAR_ALGO.frozen = true;未冻结只经显式 algo 演练
    expect(
      await mk({ version: 'rsi-near-v1', frozen: false, threshold: 0.5 }).forVeto(nw.rec),
    ).toEqual({
      kind: 'deferred',
      why: 'capability_algo_unfrozen',
    });
    expect(reads).toBe(0);
    expect((await mk().forVeto(nw.rec)).kind).toBe('ready');
    expect(reads).toBe(1);
    expect(
      (await mk({ version: 'rsi-near-v1', frozen: true, threshold: 0.5 }).forVeto(nw.rec)).kind,
    ).toBe('ready');
    expect(reads).toBe(2);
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
  describe('producer 输出的读取 / 复制也在保护范围内(验收评审中 1)', () => {
    const withOutput = (out: () => readonly string[]) => {
      const nw = makeNearWorld();
      const good = makeNearFpProducer(TEST_KEY);
      const src = makeNearFpSource({
        capability: makeNearFpCapabilitySource({
          producer: good,
          fpKey: {
            read: async () => ({ kind: 'ok', key: Uint8Array.from(TEST_KEY) }),
            ensure: async () => 'exists',
          },
          algo: { version: 'rsi-near-v1', frozen: true, threshold: 0.5 },
        }),
        producer: { compute: out },
        headAtoms: { read: async () => nw.w.headText },
      });
      return { nw, src };
    };
    const throwingElement = (e: unknown): readonly string[] =>
      new Proxy(['00000001'], {
        get(t, k, r) {
          if (k === '0') throw e;
          return Reflect.get(t, k, r) as unknown;
        },
      });

    it('读元素抛普通错误 → deferred(producer_invalid),forVeto 不抛', async () => {
      const { nw, src } = withOutput(() => throwingElement(new Error('elem boom')));
      expect(await src.forVeto(nw.rec)).toEqual({ kind: 'deferred', why: 'producer_invalid' });
    });

    it('读元素抛丢锁 → 原样抛(不吞成 deferred)', async () => {
      const lock = new RsiLockError('lock_lost');
      const { nw, src } = withOutput(() => throwingElement(lock));
      await expect(src.forVeto(nw.rec)).rejects.toBe(lock);
    });

    it('自定义数组迭代器无效:交付的是按索引读到的副本(迭代器给空 / 别的内容也不影响),且是普通数组', async () => {
      const arr = ['00000001', '00000002'];
      Object.defineProperty(arr, Symbol.iterator, { value: () => [][Symbol.iterator]() });
      const { nw, src } = withOutput(() => arr);
      const v = await src.forVeto(nw.rec);
      expect(v).toEqual({ kind: 'ready', near: ['00000001', '00000002'] });
      if (v.kind === 'ready') expect(Object.getPrototypeOf(v.near)).toBe(Array.prototype);
    });

    it('copyNearFp:length 只读一次;超界(含伪造巨大 length)不按其循环;非数组 / 形状不对 = null', () => {
      let lenReads = 0;
      const arr = new Proxy(['00000001'], {
        get(t, k, r) {
          if (k === 'length') {
            lenReads++;
            return lenReads === 1 ? 1 : 0;
          }
          return Reflect.get(t, k, r) as unknown;
        },
      });
      expect(copyNearFp(arr)).toEqual(['00000001']);
      expect(lenReads).toBe(1);
      let elementReads = 0;
      const huge = new Proxy([] as string[], {
        get: (t, k, r) => {
          if (k === 'length') return 100_000;
          elementReads++;
          return Reflect.get(t, k, r) as unknown;
        },
      });
      expect(copyNearFp(huge)).toBeNull();
      expect(elementReads).toBe(0); // 超界即拒,不按对方给的长度去循环读
      expect(copyNearFp('00000001')).toBeNull();
      expect(copyNearFp(['00000002', '00000001'])).toBeNull();
    });
  });
});

describe('isLockLoss 自身不抛(验收评审二轮中 1)', () => {
  it('isLockLoss_never_throws_getter:`.code` 的 getter 抛错 → false(不抛)', () => {
    expect(isLockLoss(poisonGetter())).toBe(false);
  });
  it('isLockLoss_never_throws_proxy:代理对象的 getPrototypeOf / get 陷阱抛错 → false(不抛)', () => {
    expect(isLockLoss(poisonProxy())).toBe(false);
  });
  it('isLockLoss_keeps_real_lock_errors:对照:真实锁错误仍识别为丢锁(RsiLockError、code = PERSONAL_LOCK_LOST);普通值 / null / 原始值 = false', () => {
    expect(isLockLoss(new RsiLockError('lock_lost'))).toBe(true);
    expect(isLockLoss(Object.assign(new Error('p'), { code: 'PERSONAL_LOCK_LOST' }))).toBe(true);
    for (const v of [new Error('x'), { code: 'OTHER' }, null, undefined, 'x', 1]) {
      expect(isLockLoss(v)).toBe(false);
    }
  });

  const build = (o: {
    snapshot?: () => Promise<never>;
    head?: () => Promise<string | null>;
    compute?: () => readonly string[];
  }) => {
    const nw = makeNearWorld();
    const producer = makeNearFpProducer(TEST_KEY);
    const real = makeNearFpCapabilitySource({
      producer,
      fpKey: {
        read: async () => ({ kind: 'ok', key: Uint8Array.from(TEST_KEY) }),
        ensure: async () => 'exists',
      },
      algo: { version: 'rsi-near-v1', frozen: true, threshold: 0.5 },
    });
    const src = makeNearFpSource({
      capability: o.snapshot ? { snapshot: o.snapshot } : real,
      producer: o.compute ? { compute: o.compute } : producer,
      headAtoms: { read: o.head ?? (async () => nw.w.headText) },
    });
    return { nw, src };
  };

  it('near_source_poisoned_rejection_defers:工厂四处异常分支(能力 / HEAD / producer / 输出复制)遇有毒拒绝值 → 按各自原因 deferred,forVeto 不抛', async () => {
    for (const poison of [poisonGetter, poisonProxy]) {
      const cases: [Parameters<typeof build>[0], string][] = [
        [{ snapshot: () => Promise.reject(poison()) }, 'capability_failed'],
        [{ head: () => Promise.reject(poison()) }, 'head_unreadable'],
        [
          {
            compute: () => {
              throw poison();
            },
          },
          'producer_failed',
        ],
        [
          {
            compute: () =>
              new Proxy(['00000001'], {
                get(t, k, r) {
                  if (k === '0') throw poison();
                  return Reflect.get(t, k, r) as unknown;
                },
              }),
          },
          'producer_invalid',
        ],
      ];
      for (const [o, why] of cases) {
        const { nw, src } = build(o);
        expect(await src.forVeto(nw.rec), why).toEqual({ kind: 'deferred', why });
      }
    }
  });

  it('near_source_lock_loss_rethrown:对照:工厂的能力 / HEAD / producer 三处异常分支遇个人锁丢失(code 对象)→ 原对象上抛', async () => {
    const lost = Object.assign(new Error('personal'), { code: 'PERSONAL_LOCK_LOST' });
    for (const o of [
      { snapshot: () => Promise.reject(lost) },
      { head: () => Promise.reject(lost) },
      {
        compute: (): readonly string[] => {
          throw lost;
        },
      },
    ]) {
      const { nw, src } = build(o);
      await expect(src.forVeto(nw.rec)).rejects.toBe(lost);
    }
  });
});
