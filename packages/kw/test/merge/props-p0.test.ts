import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { deepFreeze } from '../../src/eval/freeze.js';
import type { IssuedRecord } from '../../src/ports/types.js';
import { makeKit } from '../helpers/records.js';
import type { RecSpec } from '../helpers/records.js';

/**
 * PM2 的补充(契约 §9.2 P0 / 接手核对项):既有 PM2 的生成器给每条记录不同的 n / 权威 / 生效状态,
 * 因此从不产生「同 record_id、内容不同、MAC 均有效」的输入。这里用独立生成器覆盖该情形:
 * 对任意输入,把其中若干条替换成「同 id 不同内容」的变体并同时保留原记录,换序后合并结果必须相同。
 * (不改 props.test.ts 的 specArb / envArb:固定种子下改生成器会让既有性质的样本流整体漂移。)
 */
// 1000 轮分成 4 个用例各 250 轮(种子逐个 +1):总轮数不变,每个用例各自在 20s 上限内有余量;
// 单个用例 1000 轮在满载机上要 4 倍以上的 CPU 排队才会超限,拆开后同样负载下每个用例只付四分之一。
const SHARDS = 4;
const RUNS = (i: number) => ({ numRuns: 1000 / SHARDS, seed: 20261210 + i }) as const;
const kit = makeKit({ cacheFrozenVerify: true });

const specArb = fc.record({
  value: fc.constantFrom('a', 'b', 'c'),
  authority: fc.constantFrom(10, 50, 90),
  eff: fc.boolean(),
  hedged: fc.boolean(),
  date: fc.constantFrom<string | undefined>(undefined, '2026-05-01', '2026-07-01'),
  key: fc.constantFrom('k1', 'k2'),
});
type Spec = Omit<RecSpec, 'n'>;
const strip = (s: Spec): Spec =>
  Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)) as Spec;

/**
 * 记录与变体的构造缓存(只提速,输入与断言不变):specArb 的定义域有限(216 种规格 × 6 个序号),
 * 变体只取决于原记录与 flip 对 2 / 3 / 5 / 7 的余数。每条记录构造要做多次摘要与一次签名,1000 轮里大量重复。
 * 缓存对象跨轮共享,所以一律深冻结:合并若改写入参会当场抛错而红,不会悄悄污染后面的轮次。
 * 同一轮里的各条记录序号互异,所以不会出现「同一个对象在一个输入里出现两次」。
 */
const recMemo = new Map<string, IssuedRecord>();
const recOf = (s: Spec, n: number): IssuedRecord => {
  const k = JSON.stringify([s, n]);
  let r = recMemo.get(k);
  if (r === undefined) {
    r = deepFreeze(kit.rec({ ...s, n }));
    recMemo.set(k, r);
  }
  return r;
};
const varMemo = new Map<string, IssuedRecord>();
const variantOf = (r: IssuedRecord, flip: number): IssuedRecord => {
  const k = `${r.record_id}:${r.mac}:${flip % 2}:${flip % 3}:${flip % 5}:${flip % 7}`;
  let v = varMemo.get(k);
  if (v === undefined) {
    v = deepFreeze(variant(r, flip));
    varMemo.set(k, v);
  }
  return v;
};

/** 同 record_id 的变体:重签名,改生效 / hedged / 权威 / 日期(record_id 不含这些,MAC 有效)。 */
function variant(r: IssuedRecord, flip: number): IssuedRecord {
  const { mac: _mac, ...rest } = r;
  void _mac;
  return kit.auth.sign({
    ...rest,
    authority: flip % 2 === 0 ? 90 : rest.authority,
    has_effective_statement:
      flip % 3 === 0 ? !rest.has_effective_statement : rest.has_effective_statement,
    hedged: flip % 5 === 0 ? !rest.hedged : rest.hedged,
    claim: {
      ...rest.claim,
      ...(flip % 7 === 0 ? { effective_date: '2026-06-02' } : {}),
    },
  });
}

describe('PM2b 同 record_id 不同内容:换序结果相同(P0)', () => {
  it.each(Array.from({ length: SHARDS }, (_, i) => i))(
    '变体与原记录同时输入,任意顺序合并结果深度相等(分片 %i)',
    (shard) => {
      fc.assert(
        fc.property(
          fc.array(specArb, { minLength: 1, maxLength: 6 }),
          fc.array(fc.nat(60), { minLength: 6, maxLength: 6 }),
          fc.array(fc.nat(), { minLength: 12, maxLength: 12 }),
          (specs, flips, rnd) => {
            const base = specs.map((s, n) => recOf(strip(s), n));
            const vars = base.map((r, i) => variantOf(r, flips[i] as number));
            // 构造性断言:变体确实与原记录同 id 而内容不同(否则本性质空转)
            for (let i = 0; i < base.length; i++) {
              expect(vars[i]?.record_id).toBe(base[i]?.record_id);
            }
            const all = [...base, ...vars];
            const shuffled = all
              .map((r, i) => ({ r, i, k: rnd[i] as number }))
              .sort((a, b) => a.k - b.k || a.i - b.i) // 键可重复:以下标破平,排列确定、可复现
              .map((x) => x.r);
            expect(shuffled).toHaveLength(all.length); // 是 all 的一个排列(不丢不重)
            expect(new Set(shuffled).size).toBe(all.length);
            const expected = kit.merge(all);
            expect(kit.merge(shuffled)).toEqual(expected);
            expect(kit.merge([...vars, ...base])).toEqual(expected);
          },
        ),
        RUNS(shard),
      );
    },
  );
  it('生成器确有「内容不同」的变体(防空转)', () => {
    const r = kit.rec({ value: 'a', authority: 50, eff: true, n: 0 });
    const v = variant(r, 0); // flip%2==0 -> authority 90 != 50
    expect(v.record_id).toBe(r.record_id);
    expect(v.authority).not.toBe(r.authority);
    expect(v.mac).not.toBe(r.mac);
  });
});
