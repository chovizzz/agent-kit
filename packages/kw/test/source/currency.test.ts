import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Format, Manifest, SourceCurrency } from '../../src/ports/types.js';
import {
  currencyDrift,
  currencyOf,
  manifestVersionFor,
  sourceLinksOk,
  statedManifestOk,
} from '../../src/source/currency.js';
import {
  buildManifest,
  manifestDigest,
  snapshotIdOf,
  verifySnapshot,
} from '../../src/source/snapshot.js';
import { canonicalJson } from '../../src/util/hash.js';
import {
  CONTRACT_VERSION,
  MANIFEST_VERSION_STATED,
  MANIFEST_VERSION_SUBJECT,
  READ_CONTRACT_VERSIONS,
  READ_MANIFEST_VERSIONS,
  isReadableContractVersion,
  isReadableManifestVersion,
} from '../../src/util/versions.js';
import { codeOf } from '../helpers/cfg-env.js';
import { resealWith } from '../helpers/contract-fixtures.js';
import { holds } from '../helpers/prop.js';
import { statedManifestOkFrozen } from '../helpers/stated-manifest.frozen.js';
import { makeWorld } from '../helpers/world.js';
import type { World } from '../helpers/world.js';

/** KW5-CUR C1(CONTRACT §24 第 2、3、4 条):清单写法、键与版本的配对、版本 4 的加核、唯一读取点与漂移计数。 */

type Src = { format: Format; currency: SourceCurrency };
const FILES: Record<Format, [string, string]> = {
  markdown: ['a.md', '# A\nbody line of the synthetic file\n'],
  text: ['a.txt', 'plain synthetic body line\n'],
  json: ['a.json', '[{"name":"x","status":"open"}]\n'],
  csv: ['a.csv', 'name,status\nx,open\n'],
};
function worldOf(srcs: readonly Src[]): World {
  const w = makeWorld();
  srcs.forEach((s, i) => {
    const [name, text] = FILES[s.format];
    w.addSource(`s${i}`, `/c/s${i}`, {
      format: s.format,
      currency: s.currency,
      include: [`**/*.${name.split('.')[1] as string}`],
    });
    w.mem.writeFile(`/c/s${i}/${name}`, text);
  });
  return w;
}
type Body = Omit<Manifest, 'snapshot_id' | 'manifest_sha256' | 'kw_contract'>;
const bodyOf = (m: Manifest): Body => {
  const { kw_contract: _k, snapshot_id: _i, manifest_sha256: _m, ...body } = m;
  void [_k, _i, _m];
  return body;
};
/**
 * 按版本 3、不加键的写法重新序列化同一正文(对任意来源组合核「只有版本与键不同」)。
 * 它共用现行的摘要函数;「字节与本功能之前相同」由 `currency-bytes.test.ts` 的冻结摘要钉住。
 */
function legacyManifestText(body: Body): string {
  const base = { kw_contract: 3 as const, ...body };
  const sha = manifestDigest(base);
  return canonicalJson({
    ...base,
    snapshot_id: snapshotIdOf(body.generation, sha),
    manifest_sha256: sha,
  });
}
const MD: Src = { format: 'markdown', currency: 'explicit' };
const MD_STATED: Src = { format: 'markdown', currency: 'stated' };

let n = 0;
/** 把改过的清单正文自洽地重新封存(摘要与 id 复算),再读回;返回错误码与原因。 */
async function reread(
  w: World,
  snap: { dir: string; manifest: Manifest },
  contract: unknown,
  mut: (m: Record<string, unknown>) => void = () => undefined,
): Promise<{ code: string; reason: unknown }> {
  const m = structuredClone(snap.manifest) as unknown as Record<string, unknown>;
  mut(m);
  const x = await resealWith(
    w,
    { dir: snap.dir, manifest: m as unknown as Manifest },
    contract,
    `/reseal/${++n}`,
  );
  const r = await codeOf(verifySnapshot(x.dir, w.rec));
  return { code: r.code, reason: r.detail['reason'] };
}
const OK = { code: 'NO_ERROR', reason: undefined };
const bad = (reason: string) => ({ code: 'E_SNAPSHOT_MISMATCH', reason });
const srcsIn = (m: Record<string, unknown>) => m['sources'] as Array<Record<string, unknown>>;
const filesIn = (m: Record<string, unknown>) => m['files'] as Array<Record<string, unknown>>;

describe('版本常量:清单读取集合单独扩到 5(5 见 §29),RELEASE.json 的集合与写版本不变', () => {
  it('写 3、读 {1,2,3};清单读 {1,2,3,4,5};旧读取集合不认 4 与 5', () => {
    expect(CONTRACT_VERSION).toBe(3);
    expect([...READ_CONTRACT_VERSIONS]).toEqual([1, 2, 3]);
    expect(MANIFEST_VERSION_STATED).toBe(4);
    expect(MANIFEST_VERSION_SUBJECT).toBe(5);
    expect([...READ_MANIFEST_VERSIONS]).toEqual([1, 2, 3, 4, 5]);
    expect(isReadableContractVersion(4)).toBe(false);
    expect(isReadableContractVersion(5)).toBe(false);
    for (const v of [0, 6, '4', 4.5, [4], null, undefined, NaN])
      expect(isReadableManifestVersion(v)).toBe(false);
  });
});

describe('写法:只有 stated 出键并写版本 4', () => {
  it('manifestVersionFor:没有 stated -> 3;任一来源为 stated -> 4', () => {
    const src = (currency?: 'stated') =>
      ({ id: 'a', format: 'markdown', ...(currency ? { currency } : {}) }) as never;
    expect(manifestVersionFor([src()])).toBe(3);
    expect(manifestVersionFor([src(), src('stated')])).toBe(4);
  });
  it('全 explicit:版本 3、没有 currency 键,MANIFEST.json 等于版本 3 的写法', async () => {
    const w = worldOf([MD, { format: 'csv', currency: 'explicit' }]);
    const snap = await w.freeze(3);
    const text = w.mem.readText(`${snap.dir}/MANIFEST.json`);
    expect(snap.manifest.kw_contract).toBe(3);
    expect(text).not.toContain('currency');
    expect(text).toBe(legacyManifestText(bodyOf(snap.manifest)));
  });
  it('没有该字段的来源对象按 explicit 封存(缺省严格)', async () => {
    const w = worldOf([MD]);
    delete (w.cfg.sources[0] as { currency?: unknown }).currency;
    const snap = await w.freeze(3);
    expect(snap.manifest.kw_contract).toBe(3);
    expect(currencyOf(snap.manifest, 's0')).toBe('explicit');
    expect(w.mem.readText(`${snap.dir}/MANIFEST.json`)).not.toContain('currency');
    expect(w.mem.readText(`${snap.dir}/MANIFEST.json`)).toBe(
      legacyManifestText(bodyOf(snap.manifest)),
    );
  });
  it('混合:版本 4,只有 stated 的来源带键;读取点按来源返回', async () => {
    const w = worldOf([MD, MD_STATED, { format: 'text', currency: 'stated' }]);
    const m = (await w.freeze(3)).manifest;
    expect(m.kw_contract).toBe(4);
    expect(m.sources.map((s) => ('currency' in s ? s.currency : 'absent'))).toEqual([
      'absent',
      'stated',
      'stated',
    ]);
    expect(m.sources.map((s) => currencyOf(m, s.id))).toEqual(['explicit', 'stated', 'stated']);
  });
  it('写出前自核:stated 配 csv、清单里写 explicit -> 不产出读端必拒的清单', async () => {
    const w = worldOf([{ format: 'csv', currency: 'stated' }]);
    expect(await codeOf(w.freeze(3))).toMatchObject({
      code: 'E_SNAPSHOT_MISMATCH',
      detail: { reason: 'currency_shape' },
    });
    const body = bodyOf((await worldOf([MD]).freeze(3)).manifest);
    const written = {
      ...body,
      sources: body.sources.map((s) => ({ ...s, currency: 'explicit' })),
    } as unknown as Body;
    expect(await codeOf((async () => buildManifest(written))())).toMatchObject({
      code: 'E_SNAPSHOT_MISMATCH',
      detail: { reason: 'currency_shape' },
    });
  });
});

describe('读回:键与版本配对(所有可读版本)', () => {
  it('版本 1、2、3 带 stated -> currency_shape;同一清单不带键 -> 可读(对照)', async () => {
    const w = worldOf([MD_STATED]);
    const snap = await w.freeze(3);
    for (const v of [1, 2, 3]) {
      expect(await reread(w, snap, v), String(v)).toEqual(bad('currency_shape'));
      expect(await reread(w, snap, v, (m) => delete srcsIn(m)[0]?.['currency'])).toEqual(OK);
    }
  });
  it('版本 4 不带键 -> manifest_shape;带键 -> 可读(对照)', async () => {
    const w = worldOf([MD_STATED]);
    const snap = await w.freeze(3);
    expect(await reread(w, snap, 4, (m) => delete srcsIn(m)[0]?.['currency'])).toEqual(
      bad('manifest_shape'),
    );
    expect(await reread(w, snap, 4)).toEqual(OK);
  });
  it('旧版本带 explicit / true / null 键同样拒', async () => {
    const w = worldOf([MD]);
    const snap = await w.freeze(3);
    for (const v of ['explicit', true, null])
      expect(
        await reread(w, snap, 3, (m) => Object.assign(srcsIn(m)[0] as object, { currency: v })),
        String(v),
      ).toEqual(bad('currency_shape'));
  });
});

describe('读回:版本 4 的加核(清单摘要均自洽)', () => {
  const two = [MD_STATED, { format: 'csv', currency: 'explicit' }] as const;
  const cases: Array<[string, (m: Record<string, unknown>) => void]> = [
    [
      '另一来源写出 explicit',
      (m) => Object.assign(srcsIn(m)[1] as object, { currency: 'explicit' }),
    ],
    ['取值 true', (m) => Object.assign(srcsIn(m)[0] as object, { currency: true })],
    ['取值 STATED', (m) => Object.assign(srcsIn(m)[0] as object, { currency: 'STATED' })],
    ['取值 null', (m) => Object.assign(srcsIn(m)[0] as object, { currency: null })],
    ['stated 配 csv', (m) => Object.assign(srcsIn(m)[1] as object, { currency: 'stated' })],
    [
      'CSV 文件挂到 Markdown 来源下',
      (m) =>
        Object.assign(filesIn(m).find((f) => f['source_id'] === 's1') as object, {
          source_id: 's0',
        }),
    ],
    [
      '同一路径挂在两个来源下',
      (m) => {
        const { currency: _c, ...plain } = srcsIn(m)[0] as Record<string, unknown>;
        void _c;
        srcsIn(m).push({ ...plain, id: 's9' });
        const f = filesIn(m).find((x) => x['source_id'] === 's0') as Record<string, unknown>;
        filesIn(m).push({ ...f, source_id: 's9' });
      },
    ],
    ['文件的来源不存在', (m) => Object.assign(filesIn(m)[0] as object, { source_id: 'nope' })],
    [
      '来源不存在且文件没有 format(两边都取不到值,不得当作相符)',
      (m) => {
        const f = filesIn(m)[0] as Record<string, unknown>;
        f['source_id'] = 'nope';
        delete f['format'];
      },
    ],
    ['文件的 format 与来源不同', (m) => Object.assign(filesIn(m)[0] as object, { format: 'text' })],
  ];
  it.each(cases)('%s -> currency_shape', async (_name, mut) => {
    const w = worldOf(two);
    const snap = await w.freeze(3);
    expect(await reread(w, snap, 4)).toEqual(OK);
    expect(await reread(w, snap, 4, mut)).toEqual(bad('currency_shape'));
  });
  it.each([
    ['来源 id 重复', { id: 's0' }],
    ['来源 id 不是字符串', { id: 7 }],
  ])('%s(没有文件挂在被改的来源下,只剩这一处违规)-> currency_shape', async (_name, patch) => {
    const w = worldOf([MD_STATED, MD]);
    const snap = await w.freeze(3);
    const dropFiles = (m: Record<string, unknown>): void => {
      m['files'] = filesIn(m).filter((f) => f['source_id'] !== 's1');
    };
    expect(await reread(w, snap, 4, dropFiles)).toEqual(OK); // 对照:只去掉文件仍可读
    expect(
      await reread(w, snap, 4, (m) => {
        dropFiles(m);
        Object.assign(srcsIn(m)[1] as object, patch);
      }),
    ).toEqual(bad('currency_shape'));
  });
  it.each([['bogus'], [undefined]])(
    '不带键的来源与它的文件同写 format = %s(两边相等)-> currency_shape',
    async (format) => {
      const w = worldOf([MD_STATED, MD]);
      const snap = await w.freeze(3);
      const patch = (m: Record<string, unknown>, f: string | undefined): void => {
        const mine = filesIn(m).filter((x) => x['source_id'] === 's1');
        expect(mine).toHaveLength(1);
        for (const o of [srcsIn(m)[1] as Record<string, unknown>, ...mine])
          if (f === undefined) delete o['format'];
          else o['format'] = f;
      };
      expect(await reread(w, snap, 4, (m) => patch(m, 'text'))).toEqual(OK); // 对照:换成另一个已知格式仍可读
      expect(await reread(w, snap, 4, (m) => patch(m, format))).toEqual(bad('currency_shape'));
    },
  );
  it('旧版本不做这些加核:版本 3 的清单里文件来源不存在时照旧可读(不改变既有可读性)', async () => {
    const w = worldOf([MD]);
    const snap = await w.freeze(3);
    expect(
      await reread(w, snap, 3, (m) =>
        Object.assign(filesIn(m)[0] as object, { source_id: 'nope' }),
      ),
    ).toEqual(OK);
  });
});

describe('唯一读取点与漂移', () => {
  const m = {
    sources: [
      { id: 'b', format: 'markdown', currency: 'stated' },
      { id: 'a', format: 'markdown' },
      { id: 'gone', format: 'text', currency: 'stated' },
    ],
  } as unknown as Manifest;
  it('currencyOf:未知来源 -> E_INTERNAL', async () => {
    expect(await codeOf((async () => currencyOf(m, 'zz'))())).toMatchObject({ code: 'E_INTERNAL' });
  });
  it('currencyDrift:两个方向都计,配置缺字段按 explicit,配置里没有的来源不计,返回排序后的 id', () => {
    expect(
      currencyDrift(m, [
        { id: 'b', currency: 'explicit' },
        { id: 'a', currency: 'stated' },
      ]),
    ).toEqual(['a', 'b']);
    expect(currencyDrift(m, [{ id: 'b' }, { id: 'a' }])).toEqual(['b']);
    expect(
      currencyDrift(m, [
        { id: 'b', currency: 'stated' },
        { id: 'a', currency: 'explicit' },
      ]),
    ).toEqual([]);
  });
});

describe('属性(fast-check)', () => {
  const arbSrc: fc.Arbitrary<Src> = fc.oneof(
    fc.record({
      format: fc.constantFrom<Format>('markdown', 'text'),
      currency: fc.constantFrom<SourceCurrency>('explicit', 'stated'),
    }),
    fc.record({
      format: fc.constantFrom<Format>('json', 'csv'),
      currency: fc.constant<SourceCurrency>('explicit'),
    }),
  );
  const arb = fc.array(arbSrc, { minLength: 1, maxLength: 4 });

  it('任意合法来源组合:写出的清单都能读回,版本与键配对;没有 stated 时字节等于旧写法', async () => {
    const seen = { stated: 0, strict: 0 };
    await holds(
      fc.asyncProperty(arb, async (srcs) => {
        const w = worldOf(srcs);
        const snap = await w.freeze(1);
        const m = await verifySnapshot(snap.dir, w.rec);
        const has = srcs.some((s) => s.currency === 'stated');
        seen[has ? 'stated' : 'strict']++;
        expect(m.kw_contract).toBe(has ? 4 : 3);
        expect(m.sources.map((s) => currencyOf(m, s.id))).toEqual(srcs.map((s) => s.currency));
        expect(m.sources.map((s) => 'currency' in s)).toEqual(
          srcs.map((s) => s.currency === 'stated'),
        );
        if (!has)
          expect(w.mem.readText(`${snap.dir}/MANIFEST.json`)).toBe(legacyManifestText(bodyOf(m)));
      }),
      { numRuns: 80 },
    );
    expect(seen.stated).toBeGreaterThan(10);
    expect(seen.strict).toBeGreaterThan(5);
  });

  it('任意破坏配对的改动(换版本 / 删掉全部键 / 给旧版本加键)即拒,且恰是配对给出的原因', async () => {
    const seen = { v4: 0, old: 0 };
    await holds(
      fc.asyncProperty(
        arb,
        fc.constantFrom(1, 2, 3),
        fc.boolean(),
        fc.nat(3),
        async (srcs, old, byVersion, at) => {
          const w = worldOf(srcs);
          const snap = await w.freeze(1);
          if (snap.manifest.kw_contract === 4) {
            seen.v4++;
            const got = byVersion
              ? await reread(w, snap, old)
              : await reread(w, snap, 4, (m) => srcsIn(m).forEach((s) => delete s['currency']));
            expect(got).toEqual(bad(byVersion ? 'currency_shape' : 'manifest_shape'));
          } else {
            seen.old++;
            const got = byVersion
              ? await reread(w, snap, 4)
              : await reread(w, snap, old, (m) =>
                  Object.assign(srcsIn(m)[at % srcs.length] as object, { currency: 'stated' }),
                );
            expect(got).toEqual(bad(byVersion ? 'manifest_shape' : 'currency_shape'));
          }
        },
      ),
      { numRuns: 80 },
    );
    expect(seen.v4).toBeGreaterThan(10);
    expect(seen.old).toBeGreaterThan(5);
  });
});

describe('来源关联结构校验提取前后同判', () => {
  const pick = <T>(...xs: T[]) => fc.constantFrom(...xs);
  const row = (o: Record<string, fc.Arbitrary<unknown>>) =>
    fc.oneof(
      { weight: 10, arbitrary: fc.record(o) },
      { weight: 2, arbitrary: fc.record(o, { requiredKeys: [] }) },
      { weight: 1, arbitrary: pick<unknown>(null, 'x', 1) },
    );
  // 偏向合法取值,让「整体成立且带文件」的样本够多
  const often = (main: unknown[], rare: unknown[]) =>
    fc.oneof({ weight: 8, arbitrary: pick(...main) }, { weight: 1, arbitrary: pick(...rare) });
  const id = often(['a', 'b'], [1]);
  const format = often(['markdown'], ['text', 'json', 'csv', 'pdf']);
  const currency = often([undefined, 'stated'], ['explicit', true]);
  const sources = fc.array(row({ id, format, currency }), { maxLength: 3 });
  const files = fc.array(row({ path: pick<unknown>('p', 'q', 2), source_id: id, format }), {
    maxLength: 3,
  });

  it('任意来源 / 文件组合:与冻结副本逐例同判;结构不成立时整体必不成立', async () => {
    let yes = 0;
    await holds(
      fc.property(
        fc.oneof({ weight: 9, arbitrary: sources }, { weight: 1, arbitrary: pick(null, {}) }),
        fc.oneof({ weight: 9, arbitrary: files }, { weight: 1, arbitrary: pick(null, {}) }),
        (s, f) => {
          const m = { sources: s, files: f };
          const got = statedManifestOk(m);
          if (got && Array.isArray(f) && f.length > 0) yes++;
          expect(got).toBe(statedManifestOkFrozen(m));
          if (!sourceLinksOk(m)) expect(got).toBe(false);
        },
      ),
      { numRuns: 3000 },
    );
    expect(yes).toBeGreaterThan(20);
  });
});
