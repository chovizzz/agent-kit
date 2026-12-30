import { describe, expect, it } from 'vitest';
import { createChunker } from '../../src/chunk/chunker.js';
import type { Chunk, Manifest, SourceSubject } from '../../src/ports/types.js';
import { currencyOf, manifestVersionFor } from '../../src/source/currency.js';
import { buildManifest, verifySnapshot } from '../../src/source/snapshot.js';
import {
  assertManifestSubjects,
  assertSubjectsCurrent,
  sealedSubjectOf,
  subjectOf,
} from '../../src/source/subject.js';
import { codeOf } from '../helpers/cfg-env.js';
import { resealWith } from '../helpers/contract-fixtures.js';
import { makeWorld } from '../helpers/world.js';
import type { World } from '../helpers/world.js';

/** KW5-X(CONTRACT §29):主体声明的封存、版本配对、读回核对与重建时的漂移核对。 */
const CRANE: SourceSubject = { type: 'task', key: 'Paper Crane' };

function worldWith(subject?: SourceSubject, currency: 'explicit' | 'stated' = 'explicit'): World {
  const w = makeWorld();
  w.addSource('s0', '/c/s0', { currency, ...(subject ? { subject } : {}) });
  w.mem.writeFile('/c/s0/a.md', '# Notes\n\nIt folds in nine steps.\n');
  w.addSource('s1', '/c/s1');
  w.mem.writeFile('/c/s1/b.md', '# Other\n\nA plain line.\n');
  return w;
}
let n = 0;
async function reread(
  w: World,
  snap: { dir: string; manifest: Manifest },
  contract: unknown,
  mut: (sources: Array<Record<string, unknown>>) => void = () => undefined,
): Promise<{ code: string; reason: unknown }> {
  const m = structuredClone(snap.manifest);
  mut(m.sources as unknown as Array<Record<string, unknown>>);
  const x = await resealWith(w, { dir: snap.dir, manifest: m }, contract, `/reseal/${++n}`);
  const r = await codeOf(verifySnapshot(x.dir, w.rec));
  return { code: r.code, reason: r.detail['reason'] };
}
const OK = { code: 'NO_ERROR', reason: undefined };
const bad = (reason: string) => ({ code: 'E_SNAPSHOT_MISMATCH', reason });

describe('写法', () => {
  it('没有声明:不出键,版本仍是 3', async () => {
    const w = worldWith();
    const snap = await w.freeze(1);
    expect(sealedSubjectOf(undefined)).toEqual({});
    expect(snap.manifest.kw_contract).toBe(3);
    expect(w.mem.readText(`${snap.dir}/MANIFEST.json`)).not.toContain('subject');
  });
  it('有声明:只有声明的来源出键,版本 5;读取点按来源返回', async () => {
    const m = (await worldWith(CRANE).freeze(1)).manifest;
    expect(m.kw_contract).toBe(5);
    expect(m.sources.map((s) => s.subject)).toEqual([CRANE, undefined]);
    expect(subjectOf(m, 's0')).toEqual(CRANE);
    expect(subjectOf(m, 's1')).toBeUndefined();
    expect(() => subjectOf(m, 'nope')).toThrow(/E_INTERNAL/);
  });
  it('声明与 stated 同在:仍是版本 5,两个开关都读得回来', async () => {
    const w = worldWith(CRANE, 'stated');
    const snap = await w.freeze(1);
    expect(snap.manifest.kw_contract).toBe(5);
    expect(currencyOf(snap.manifest, 's0')).toBe('stated');
    expect(await reread(w, snap, 5)).toEqual(OK);
    expect(manifestVersionFor(snap.manifest.sources.slice(1))).toBe(3);
    expect(manifestVersionFor(snap.manifest.sources)).toBe(5);
  });
});

describe('读回核对(摘要自洽,只有形状或版本不对)', () => {
  it('对照:原样重新封存可读', async () => {
    const w = worldWith(CRANE);
    expect(await reread(w, await w.freeze(1), 5)).toEqual(OK);
  });
  it('旧版本带声明 -> subject_shape;版本 5 没有声明 -> manifest_shape', async () => {
    const w = worldWith(CRANE);
    const snap = await w.freeze(1);
    for (const v of [1, 2, 3, 4])
      expect(await reread(w, snap, v), `v${v}`).toEqual(bad('subject_shape'));
    const plain = worldWith();
    expect(await reread(plain, await plain.freeze(1), 5)).toEqual(bad('manifest_shape'));
    const stated = worldWith(undefined, 'stated');
    expect(await reread(stated, await stated.freeze(1), 5)).toEqual(bad('manifest_shape'));
  });
  it('声明的形状不合法 -> subject_shape', async () => {
    const w = worldWith(CRANE);
    const snap = await w.freeze(1);
    for (const v of [
      { type: 'task', key: 'a\nformat: json' },
      { type: 'task', key: 'crane', note: 'x' },
      { type: 'task' },
      'task:crane',
      null,
      { type: 'task', key: '' },
    ])
      expect(
        await reread(w, snap, 5, (s) => void ((s[0] as { subject: unknown }).subject = v)),
        JSON.stringify(v),
      ).toEqual(bad('subject_shape'));
  });
  it('声明挂在结构化来源上 -> 拒', () => {
    expect(() =>
      assertManifestSubjects({
        kw_contract: 5,
        sources: [{ format: 'json', subject: CRANE }],
        files: [],
      }),
    ).toThrow(/E_SNAPSHOT_MISMATCH/);
  });
  it('写出前就核:声明不合法的清单产不出来', async () => {
    const m = (await worldWith(CRANE).freeze(1)).manifest;
    const { snapshot_id: _i, manifest_sha256: _d, kw_contract: _k, ...body } = m;
    void [_i, _d, _k];
    expect(buildManifest(body)).toEqual(m);
    const sources = m.sources.map((s) => ({ ...s, subject: { type: 'task', key: 'a\nb' } }));
    expect(() => buildManifest({ ...body, sources })).toThrow(/E_SNAPSHOT_MISMATCH/);
  });
  it('文件改挂到另一个同格式来源、或 files 不是数组 -> subject_shape', async () => {
    const m = (await worldWith(CRANE).freeze(1)).manifest;
    const check = (files: unknown) => () =>
      assertManifestSubjects({ kw_contract: 5, sources: m.sources, files });
    expect(check(m.files)).not.toThrow();
    const swapped = m.files.map((f) => ({ ...f, source_id: f.source_id === 's0' ? 's1' : 's0' }));
    const bare = m.files.map((f) => ({ ...f, path: f.source_id }));
    for (const files of [swapped, [swapped[0], ...m.files.slice(1)], bare, [null], undefined])
      expect(check(files)).toThrow(/E_SNAPSHOT_MISMATCH/);
  });
  it('版本 5 同样执行现行口径的加核:非法取值、文件挂到不存在的来源 -> currency_shape', async () => {
    const w = worldWith(CRANE, 'stated');
    const snap = await w.freeze(1);
    expect(
      await reread(w, snap, 5, (s) => void ((s[0] as { currency: unknown }).currency = 'explicit')),
    ).toEqual(bad('currency_shape'));
    expect(
      await reread(w, snap, 5, (s) => void ((s[1] as { id: unknown }).id = 'renamed')),
    ).toEqual(bad('currency_shape'));
  });
});

describe('切块', () => {
  it('声明来源的块带声明,别的来源不带;chunk_id 之外的字段不变', async () => {
    const collect = async (w: World): Promise<Chunk[]> => {
      const out: Chunk[] = [];
      for await (const c of createChunker({ fs: w.rec }).chunk(await w.freeze(1)))
        if (!('kind' in c)) out.push(c);
      return out;
    };
    const on = await collect(worldWith(CRANE));
    const off = await collect(worldWith());
    expect(on.map((c) => c.source_subject)).toEqual(
      on.map((c) => (c.file.startsWith('s0/') ? CRANE : undefined)),
    );
    expect(on.some((c) => c.source_subject !== undefined)).toBe(true);
    const strip = ({ source_subject: _s, chunk_id: _c, ...rest }: Chunk) => (void [_s, _c], rest);
    expect(on.map(strip)).toEqual(off.map(strip));
    expect(off.every((c) => !Object.hasOwn(c, 'source_subject'))).toBe(true);
  });
  it('句柄里的文件归属被换掉而摘要字段没变:块仍按封存的归属带声明', async () => {
    const w = worldWith(CRANE);
    const snap = await w.freeze(1);
    const manifest = structuredClone(snap.manifest);
    for (const f of manifest.files) f.source_id = f.source_id === 's0' ? 's1' : 's0';
    const got: Array<[string, SourceSubject | undefined]> = [];
    for await (const c of createChunker({ fs: w.rec }).chunk({ ...snap, manifest }))
      if (!('kind' in c)) got.push([c.file, c.source_subject]);
    expect(got).toEqual([
      ['s0/a.md', CRANE],
      ['s1/b.md', undefined],
    ]);
  });
  it('句柄里的声明被换掉而摘要字段没变:块里仍是封存的那份', async () => {
    const w = worldWith(CRANE);
    const snap = await w.freeze(1);
    const manifest = structuredClone(snap.manifest);
    (manifest.sources[0] as { subject?: SourceSubject }).subject = { type: 'task', key: 'Other' };
    const got: Array<SourceSubject | undefined> = [];
    for await (const c of createChunker({ fs: w.rec }).chunk({ ...snap, manifest }))
      if (!('kind' in c) && c.file.startsWith('s0/')) got.push(c.source_subject);
    expect(got).toEqual([CRANE]);
  });
});

describe('重建时封存的声明必须等于当前配置', () => {
  const check = (sealed: SourceSubject | undefined, now: SourceSubject | undefined, id = 's0') =>
    codeOf(
      (async () => {
        const m = (await worldWith(sealed).freeze(1)).manifest;
        assertSubjectsCurrent(m, [{ id, ...(now ? { subject: now } : {}) }, { id: 's1' }]);
      })(),
    );
  const DRIFT = { code: 'E_CONFIG', detail: { path: 'rebuild', reason: 'subject_drift' } };
  it('相同则通过;换、删、加都拒', async () => {
    expect((await check(CRANE, { ...CRANE })).code).toBe('NO_ERROR');
    expect((await check(undefined, undefined)).code).toBe('NO_ERROR');
    expect(await check(CRANE, { ...CRANE, key: 'Paper Boat' })).toEqual(DRIFT);
    expect(await check(CRANE, undefined)).toEqual(DRIFT);
    expect(await check(undefined, CRANE)).toEqual(DRIFT);
  });
  it('配置里新增的来源带声明而旧快照没有它 -> 拒;新增的来源不带声明则不管', async () => {
    const m = (await worldWith().freeze(1)).manifest;
    const at = (extra: { id: string; allowed?: boolean; subject?: SourceSubject }) =>
      codeOf((async () => assertSubjectsCurrent(m, [{ id: 's0' }, { id: 's1' }, extra]))());
    expect(await at({ id: 'new', subject: CRANE })).toEqual(DRIFT);
    expect(await at({ id: 'new', allowed: true, subject: CRANE })).toEqual(DRIFT);
    expect((await at({ id: 'new' })).code).toBe('NO_ERROR');
    // 类别没获准的来源本来就不封存:配置没变也不在清单里
    expect((await at({ id: 'new', allowed: false, subject: CRANE })).code).toBe('NO_ERROR');
  });
  it('配置里已没有这个来源:封存有声明则拒,没有则不管', async () => {
    expect(await check(CRANE, undefined, 'gone')).toEqual(DRIFT);
    expect((await check(undefined, undefined, 'gone')).code).toBe('NO_ERROR');
  });
});
