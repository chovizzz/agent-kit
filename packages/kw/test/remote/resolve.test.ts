/**
 * KW6 6a2 纯判定:读头结构(§20.6 / §20.14 第 2 条)、基版绑定次序(§20.1)、提交不确定的重读判定(§20.7)。
 * 判定用的 oracle 在本文件里独立写出,不复用被测的 staleCheck / resolveUncertain。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Anchor, Pointer } from '../../src/ports/release.js';
import {
  assertHeadShape,
  baseCheck,
  checkInit,
  parseCurrentDoc,
  resolveUncertain,
} from '../../src/remote/resolve.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import { outcome } from '../helpers/outcome.js';
import { holds } from '../helpers/prop.js';

const sha = (n: number): string => n.toString(16).padStart(64, '0');
const anc = (g: number, r = 0): Anchor => ({
  release_id: `r-g${g}-v${r}`,
  generation: g,
  revision: r,
  release_sha256: sha(g * 100 + r + 1),
});
const ptrOf = (h: Anchor[]): Pointer | null => {
  const last = h[h.length - 1];
  return last === undefined ? null : { v: 1, ...last, commit_seq: h.length };
};
const view = (h: Anchor[]) => assertHeadShape({ pointer: ptrOf(h), history: h });

describe('读头结构校验(M-RS-HEAD-SHAPE)', () => {
  it('合法:空;一条;多条严格递增', () => {
    expect(view([]).pointer).toBeNull();
    expect(view([anc(1)]).history).toHaveLength(1);
    expect(view([anc(1), anc(1, 1), anc(3)]).pointer?.commit_seq).toBe(3);
  });
  it.each([
    ['缺 history(§20.14 第 2 条:base_bound 必填)', { pointer: ptrOf([anc(1)]) }],
    ['history 不是数组', { pointer: ptrOf([anc(1)]), history: 'x' }],
    [
      '长度 ≠ commit_seq',
      { pointer: { ...(ptrOf([anc(1)]) as Pointer), commit_seq: 2 }, history: [anc(1)] },
    ],
    ['末项与指针不符', { pointer: ptrOf([anc(2)]), history: [anc(1)] }],
    ['不严格递增', { pointer: ptrOf([anc(2), anc(1)]), history: [anc(2), anc(1)] }],
    ['同代际同修订重复', { pointer: ptrOf([anc(1), anc(1)]), history: [anc(1), anc(1)] }],
    [
      'release_id 重复',
      {
        pointer: ptrOf([anc(1), { ...anc(2), release_id: 'r-g1-v0' }]),
        history: [anc(1), { ...anc(2), release_id: 'r-g1-v0' }],
      },
    ],
    ['指针空而历史非空', { pointer: null, history: [anc(1)] }],
    ['指针多键', { pointer: { ...(ptrOf([anc(1)]) as Pointer), extra: 1 }, history: [anc(1)] }],
    ['指针 v 不是 1', { pointer: { ...(ptrOf([anc(1)]) as Pointer), v: 2 }, history: [anc(1)] }],
    [
      '摘要非法',
      {
        pointer: ptrOf([{ ...anc(1), release_sha256: 'x' }]),
        history: [{ ...anc(1), release_sha256: 'x' }],
      },
    ],
    [
      'id 非法',
      {
        pointer: ptrOf([{ ...anc(1), release_id: '../x' }]),
        history: [{ ...anc(1), release_id: '../x' }],
      },
    ],
  ])('%s -> E_STORE_CORRUPT{head_shape}', (_n, h) => {
    expect(() => assertHeadShape(h as never)).toThrow(
      expect.objectContaining({ code: 'E_STORE_CORRUPT', detail: { reason: 'head_shape' } }),
    );
  });
  it('M-RS-CURRENT-LOST:current 文档缺失而 initialized 在 -> E_STORE_CORRUPT{current_lost};都没有 -> 空', () => {
    expect(() => parseCurrentDoc(null, true)).toThrow(
      expect.objectContaining({ code: 'E_STORE_CORRUPT', detail: { reason: 'current_lost' } }),
    );
    expect(parseCurrentDoc(null, false).pointer).toBeNull();
    const doc = utf8(canonicalJson({ v: 1, pointer: ptrOf([anc(1)]), history: [anc(1)] }));
    expect(parseCurrentDoc(doc, true).pointer?.release_id).toBe('r-g1-v0');
    for (const bad of [
      '{',
      canonicalJson({ v: 2, pointer: null, history: [] }),
      canonicalJson({ v: 1, pointer: null }),
    ])
      expect(() => parseCurrentDoc(utf8(bad), true)).toThrow(
        expect.objectContaining({ code: 'E_STORE_CORRUPT' }),
      );
  });
});

describe('基版绑定(M-RS-BASE-BIND):base_moved 先于 stale_key', () => {
  const h = [anc(1), anc(3)];
  it.each([
    ['基版相符且更新', anc(3), 4, 'ok'],
    ['基版相符而不够新', anc(3), 2, 'stale_key'],
    ['基版相符而同序键', anc(3), 3, 'stale_key'],
    ['基版已移动(更旧的基版)且更新', anc(1), 4, 'base_moved'],
    ['基版已移动且不够新:一律 base_moved', anc(1), 2, 'base_moved'],
    ['首次(基版不存在)而远端已有', null, 9, 'base_moved'],
  ] as const)('%s -> %s', (_n, base, gen, want) => {
    expect(baseCheck(base, view(h), { generation: gen, revision: 0 })).toBe(want);
  });
  it('首次发布:远端空、基版不存在 -> ok', () => {
    expect(baseCheck(null, view([]), { generation: 1, revision: 0 })).toBe('ok');
  });
  it('元组任一字段不同即 base_moved(同 release_id 换摘要)', () => {
    expect(
      baseCheck({ ...anc(3), release_sha256: sha(999) }, view(h), { generation: 4, revision: 0 }),
    ).toBe('base_moved');
  });
});

describe('提交不确定的重读判定(M-RS-RESOLVE)', () => {
  const before = [anc(1)];
  const next = { v: 1 as const, ...anc(2), commit_seq: 2 };
  it.each([
    ['next 在历史里', [anc(1), anc(2)], 'applied'],
    ['next 在历史里但已不是末项', [anc(1), anc(2), anc(3)], 'applied'],
    ['不在历史里、原条件已不成立', [anc(1), anc(5)], 'not_applied'],
    ['不在历史里、原条件仍成立', [anc(1)], 'resend'],
  ] as const)('%s -> %s', (_n, h, want) => {
    expect(resolveUncertain(view([...h]), next, ptrOf(before))).toBe(want);
  });
  it('重读失败 -> unknown', () => {
    expect(resolveUncertain(null, next, ptrOf(before))).toBe('unknown');
  });
  it('同 id 不同摘要不算已提交', () => {
    expect(
      resolveUncertain(view([anc(1), { ...anc(2), release_sha256: sha(77) }]), next, ptrOf(before)),
    ).toBe('not_applied');
  });

  it('fast-check:与独立 oracle 一致,且同一输入重复判定结果不变(幂等)', async () => {
    const histArb = fc
      .uniqueArray(fc.integer({ min: 1, max: 12 }), { maxLength: 6 })
      .map((gs) => [...gs].sort((a, b) => a - b).map((g) => anc(g)));
    await holds(
      fc.property(histArb, fc.nat(6), fc.integer({ min: 1, max: 14 }), (h, cut, g) => {
        const exp = ptrOf(h.slice(0, Math.min(cut, h.length)));
        const nx = { v: 1 as const, ...anc(g), commit_seq: 99 };
        const v = view(h);
        const got = resolveUncertain(v, nx, exp);
        expect(resolveUncertain(v, nx, exp)).toBe(got);
        const inHist = h.some((a) => canonicalJson(a) === canonicalJson(anc(g)));
        const cur = ptrOf(h);
        const holdsNow = canonicalJson(cur) === canonicalJson(exp);
        expect(got).toBe(inHist ? 'applied' : holdsNow ? 'resend' : 'not_applied');
      }),
      { numRuns: 500, seed: 20261222 },
    );
  });
});

describe('命名空间核对次序(§20.17 第 3 条)', () => {
  // MUTATION-ANCHOR(测试侧): M-RC-REVOKED-AFTER-OWNER
  it('归属不符且有撤销记录 -> 归属错误(不是 E_REMOTE_REVOKED),不读撤销记录', async () => {
    let reads = 0;
    const init = {
      owner: utf8(canonicalJson({ v: 1, project: 'other', proto: 1, corpus_class: 'fixture' })),
      ready: true,
      nonEmpty: true,
      readRevoked: () => {
        reads++;
        return Promise.resolve(true);
      },
    };
    const want = {
      project: 'demo',
      corpusClass: 'fixture',
      backend: 'ssh',
      buckets: null,
    } as const;
    expect(await outcome(checkInit(init, want))).toEqual({
      ok: false,
      code: 'E_STORE_CORRUPT',
      reason: 'not_owned',
    });
    expect(reads).toBe(0);
  });
});
