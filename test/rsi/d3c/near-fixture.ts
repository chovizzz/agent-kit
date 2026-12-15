/**
 * D3c 测试夹具:`NearFpSource` 的测试替身与端口契约套件(假件与真 `makeNearFpSource` 同跑,里氏替换)。
 * 契约(与 `near-port.ts` 头注同一份):`forVeto` **除丢锁外一律不抛**;失败 = `deferred`(绝不 `ready{[]}` 冒充);`ready` 的 `near` 必须过 `isValidNearFp`;丢锁原样抛。
 * 期望值由本文件手写(`nearSketch` 直接调算法函数,不经被测的来源),不调用被测的来源。
 */
import { describe, expect, it } from 'vitest';
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { parseHead } from '../../../src/rsi/personal/facts/facts-pure.js';
import { makeNearFpProducer, nearSketch } from '../../../src/rsi/personal/fp/near-algo.js';
import type { FpKeyPort, NearFpProducer } from '../../../src/rsi/personal/fp/fp-ports.js';
import { makeNearFpCapabilitySource } from '../../../src/rsi/personal/fp/near-capability.js';
import { makeNearFpSource } from '../../../src/rsi/personal/fp/near-source.js';
import {
  isValidNearFp,
  type NearFpSource,
  type NearVerdict,
} from '../../../src/rsi/personal/near-port.js';
import { TEST_KEY } from '../d1a/d1a-fixture.js';
import { makeWorld, type FactsWorld } from '../d1a/facts-world.js';

/** 测试替身:恒 `ready` 且 `near = []`(夹具里「能力就绪、被否决内容不足 3 个 token」的形状;**不是**生产来源) */
export const READY_EMPTY: NearFpSource = Object.freeze({
  forVeto: (): Promise<NearVerdict> => Promise.resolve({ kind: 'ready', near: [] }),
});

export const deferredSource = (why: 'capability_algo_unfrozen' | 'head_absent'): NearFpSource => ({
  forVeto: async () => ({ kind: 'deferred', why }),
});

export type NearFailure =
  | null
  | 'head_throws'
  | 'head_null'
  | 'head_other_content'
  | 'head_unparseable'
  | 'key_absent'
  | 'key_invalid'
  | 'key_throws'
  | 'unfrozen'
  | 'unwired'
  | 'producer_throws'
  | 'producer_bad_shape'
  | 'producer_too_many'
  | 'producer_unsorted'
  | 'lock_lost_head'
  | 'lock_lost_producer'
  | 'personal_lock_lost_head';

export const LOCK_FAILURES: readonly NearFailure[] = [
  'lock_lost_head',
  'lock_lost_producer',
  'personal_lock_lost_head',
];
export const DEFER_FAILURES: readonly NearFailure[] = [
  'head_throws',
  'head_null',
  'head_other_content',
  'head_unparseable',
  'key_absent',
  'key_invalid',
  'key_throws',
  'unfrozen',
  'unwired',
  'producer_throws',
  'producer_bad_shape',
  'producer_too_many',
  'producer_unsorted',
];

export interface NearWorld {
  w: FactsWorld;
  rec: PersonalLifecycleRecord;
  /** 手写期望:被否决内容(HEAD 原子文件正文)的 bottom-k 草图 */
  expectNear: readonly string[];
  /** 该世界里「能力快照读 key」的次数(真件才有;假件恒 0) */
  keyReads: { n: number };
}

export function makeNearWorld(): NearWorld {
  const w = makeWorld();
  const relPath = w.rec.target_paths[0] as string;
  const head = parseHead(w.headText as string, relPath);
  if (head === null) throw new Error('夹具错误:HEAD 原子文件应可解析');
  const expectNear = nearSketch(TEST_KEY, head.body);
  if (expectNear.length === 0) throw new Error('夹具错误:草图不应为空');
  return { w, rec: w.rec, expectNear, keyReads: { n: 0 } };
}

const lockLost = (): never => {
  throw new RsiLockError('lock_lost');
};
const personalLockLost = (): never => {
  throw Object.assign(new Error('personal lock lost'), { code: 'PERSONAL_LOCK_LOST' });
};

/** 真件:真 `makeNearFpSource` + 真能力判定(`frozen = true` 的测试缝)+ 按故障改造的读端口 / producer */
export function realNear(nw: NearWorld, failure: NearFailure): NearFpSource {
  const goodProducer = makeNearFpProducer(TEST_KEY);
  const sketch = nw.expectNear;
  const bad = (compute: () => readonly string[]): NearFpProducer => ({ compute });
  const producer: NearFpProducer | undefined =
    failure === 'unwired'
      ? undefined
      : failure === 'producer_throws'
        ? bad(() => {
            throw new Error('boom');
          })
        : failure === 'producer_bad_shape'
          ? bad(() => ['ZZZZZZZZ'])
          : failure === 'producer_too_many'
            ? bad(() => Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(8, '0')))
            : failure === 'producer_unsorted'
              ? bad(() => [...sketch].reverse())
              : failure === 'lock_lost_producer'
                ? bad(lockLost)
                : goodProducer;
  const fpKey: FpKeyPort = {
    read: async () => {
      nw.keyReads.n++;
      if (failure === 'key_absent') return { kind: 'absent' };
      if (failure === 'key_invalid') return { kind: 'invalid' };
      if (failure === 'key_throws') throw new Error('key read boom');
      return { kind: 'ok', key: Uint8Array.from(TEST_KEY) };
    },
    ensure: async () => 'exists',
  };
  const algo =
    // D3-nf(W0-50 占位)起缺省 NEAR_ALGO 已冻结:未冻结只经显式 algo 演练(不能再靠回落缺省常量)
    failure === 'unfrozen'
      ? { version: 'rsi-near-v1', frozen: false, threshold: 0.5 }
      : { version: 'rsi-near-v1', frozen: true, threshold: 0.5 };
  const capability = makeNearFpCapabilitySource({
    producer,
    fpKey,
    ...(algo !== undefined ? { algo } : {}),
  });
  const text = nw.w.headText as string;
  return makeNearFpSource({
    capability,
    // 来源自己用的 producer(能力判定里的 producer 只用于「已装配」判定;`unwired` 时来源不会走到它)
    producer: producer ?? goodProducer,
    headAtoms: {
      read: async () => {
        if (failure === 'head_throws') throw new Error('head boom');
        if (failure === 'head_null') return null;
        if (failure === 'head_other_content') return text.replace('pnpm test', 'pnpm lint');
        if (failure === 'head_unparseable') return 'not an atom file';
        if (failure === 'lock_lost_head') return lockLost();
        if (failure === 'personal_lock_lost_head') return personalLockLost();
        return text;
      },
    },
  });
}

/** 假件:按同一份契约手写(故障 → `deferred` / 抛丢锁;成功 → `ready{期望草图}`) */
export function fakeNear(nw: NearWorld, failure: NearFailure): NearFpSource {
  return {
    async forVeto(): Promise<NearVerdict> {
      if (failure === 'personal_lock_lost_head') return personalLockLost();
      if (failure !== null && LOCK_FAILURES.includes(failure)) return lockLost();
      if (failure !== null) return { kind: 'deferred', why: 'head_unreadable' };
      return { kind: 'ready', near: [...nw.expectNear] };
    },
  };
}

export function runNearSourceContract(
  name: string,
  make: (nw: NearWorld, failure: NearFailure) => NearFpSource,
): void {
  describe(`NearFpSource 契约:${name}`, () => {
    it('默认世界:ready,near = 手写期望草图(过 isValidNearFp,非空)', async () => {
      const nw = makeNearWorld();
      const v = await make(nw, null).forVeto(nw.rec);
      expect(v).toEqual({ kind: 'ready', near: nw.expectNear });
      expect(isValidNearFp((v as { near: unknown }).near)).toBe(true);
    });

    it.each(DEFER_FAILURES.map((f) => [f] as const))(
      '故障 %s:返回 deferred(不抛、不是 ready;尤其不是 ready{[]})',
      async (failure) => {
        const nw = makeNearWorld();
        const v = await make(nw, failure).forVeto(nw.rec);
        expect(v.kind).toBe('deferred');
        expect(v).not.toHaveProperty('near');
      },
    );

    it.each(LOCK_FAILURES.map((f) => [f] as const))(
      '故障 %s:丢锁原样抛(不吞成 deferred)',
      async (failure) => {
        const nw = makeNearWorld();
        const e = await make(nw, failure)
          .forVeto(nw.rec)
          .then(
            () => undefined,
            (x: unknown) => x,
          );
        expect(e).toBeDefined();
        if (failure === 'personal_lock_lost_head') {
          expect((e as { code?: string }).code).toBe('PERSONAL_LOCK_LOST');
        } else {
          expect(e).toBeInstanceOf(RsiLockError);
        }
      },
    );

    it('每次调用返回独立的 near 数组(调用方改写不影响后续)', async () => {
      const nw = makeNearWorld();
      const src = make(nw, null);
      const a = await src.forVeto(nw.rec);
      if (a.kind !== 'ready') throw new Error('夹具错误:应为 ready');
      (a.near as string[]).push('ffffffff');
      const b = await src.forVeto(nw.rec);
      if (b.kind !== 'ready') throw new Error('夹具错误:应为 ready');
      expect(b.near).toEqual(nw.expectNear);
    });
  });
}

/**
 * 「有毒」的拒绝值(验收评审二轮中 1):分类它们(`instanceof` / 读 `.code`)本身会执行对方的代码并抛错。
 * getter 型:读 `.code` 抛;代理型:`getPrototypeOf`(instanceof)与 `get` 都抛。每次取新对象。
 */
export const poisonGetter = (): unknown => ({
  get code(): never {
    throw new Error('secondary: code getter');
  },
});
export const poisonProxy = (): unknown =>
  new Proxy(
    {},
    {
      getPrototypeOf(): never {
        throw new Error('secondary: getPrototypeOf trap');
      },
      get(): never {
        throw new Error('secondary: get trap');
      },
    },
  );
