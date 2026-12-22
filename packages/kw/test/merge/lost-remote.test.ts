/**
 * KW6 §20.1 跨机丢源:远端后端存在上一版而其快照不可用时,停用「新证据」解除(b),只认块恢复(a)与 lost_ack(c)。
 * M-RS-LOST-NO-NEWS(必过反例)与 M-RS-LOST-SUPERSET(第二台机器的墓碑集合 ⊇ 同机墓碑集合)。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { blockIdOf, buildContrib, computeLostSources } from '../../src/merge/lost.js';
import type { BlockState, LostInput } from '../../src/merge/lost.js';
import { factIdFor } from '../../src/merge/merger.js';
import type { IssuedRecord, SourceBlock } from '../../src/ports/types.js';
import { sha256Hex } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { PROJECT, SNAPSHOT_DATE, makeKit, rowOf } from '../helpers/records.js';

const kit = makeKit();
const spec = (file: string, key: string): string => `${file}\0${key}`;
const blk = (file: string, key: string, sha: string): [string, SourceBlock & { file: string }] => [
  blockIdOf(file, key),
  { source_block_id: blockIdOf(file, key), stable_key: key, text_sha256: sha, file },
];

describe('M-RS-LOST-NO-NEWS:A 改名、B 删除,第二台机器上墓碑仍在', () => {
  const FA = 'docs/a.md';
  const FB = 'docs/b.md';
  const FA2 = 'docs/a2.md';
  const hA = sha256Hex('A body');
  const hB = sha256Hex('B body');
  const prevA = kit.rec({ value: 'hi', authority: 90, block: spec(FA, 'sa'), n: 1 });
  const prevB = kit.rec({ value: 'hi', authority: 90, block: spec(FB, 'sb'), n: 2 });
  const prev = buildContrib(
    [prevA, prevB],
    new Map([blk(FA, 'sa', hA), blk(FB, 'sb', hB)]),
    new Map(),
    PROJECT,
  );
  const factId = factIdFor(PROJECT, prevA);
  // 本次:A 改名为 a2(文本不变),B 删除;第二台机器没有上一版快照 -> renamed 为空
  const a2 = kit.rec({ value: 'hi', authority: 90, block: spec(FA2, 'sa'), n: 1 });
  const base = (disable: boolean): LostInput => ({
    prev,
    prevReleaseId: 'rel-1',
    cur: new Map<string, BlockState>([[blockIdOf(FA2, 'sa'), { status: 'ok', text_sha256: hA }]]),
    rejectedFiles: new Set(),
    renamed: new Map(),
    ack: [],
    issued: [a2],
    curBlocks: new Map([blk(FA2, 'sa', hA)]),
    snapshot_date: SNAPSHOT_DATE,
    sinceRelease: 'rel-2',
    project: PROJECT,
    disableNewEvidence: disable,
  });

  it('停用 (b):A、B 的墓碑都在,该键不出「现行」', () => {
    const lost = computeLostSources(base(true));
    expect(
      lost
        .get(factId)
        ?.map((t) => [t.id, t.status])
        .sort(),
    ).toEqual(
      [
        [blockIdOf(FA, 'sa'), 'deleted'],
        [blockIdOf(FB, 'sb'), 'deleted'],
      ].sort(),
    );
    expect(rowOf(kit.fact([a2], { lost }), 'hi')?.status).not.toBe('current');
  });

  it('对照:不停用时改名后的块被当作新证据,墓碑被清(正是跨机要防的情形)', () => {
    const lost = computeLostSources(base(false));
    expect(lost.size).toBe(0);
    expect(rowOf(kit.fact([a2], { lost }), 'hi')?.status).toBe('current');
  });

  it('停用 (b) 不影响 (a) 块恢复与 (c) lost_ack', () => {
    const i = base(true);
    const ack = (block_id: string) => ({
      fact_id: factId,
      block_id,
      release_id: 'rel-1',
      by: 'owner',
      on: '2026-06-01',
    });
    const acked = computeLostSources({
      ...i,
      ack: [ack(blockIdOf(FA, 'sa')), ack(blockIdOf(FB, 'sb'))],
    });
    expect(acked.size).toBe(0);
    // (a):B 的块回来了并再次产出该键
    const b2 = kit.rec({ value: 'hi', authority: 90, block: spec(FB, 'sb'), n: 2 });
    const back = computeLostSources({
      ...i,
      cur: new Map([...i.cur, [blockIdOf(FB, 'sb'), { status: 'ok', text_sha256: hB }]]),
      issued: [a2, b2],
      curBlocks: new Map([...i.curBlocks, blk(FB, 'sb', hB)]),
    });
    expect(back.get(factId)?.map((t) => t.id)).toEqual([blockIdOf(FA, 'sa')]);
  });
});

type Fate = 'same' | 'renamed' | 'deleted' | 'failed' | 'changed';

describe('M-RS-LOST-SUPERSET:同一组变化,第二台机器的墓碑 ⊇ 同机墓碑(按 fact_id 与块的 stable_key)', () => {
  it('fast-check:改名 / 删除 / 抽取失败 / 文本变化 / 是否仍产出 的任意组合', async () => {
    const fileArb = fc.record({
      authority: fc.integer({ min: 10, max: 100 }),
      value: fc.constantFrom('hi', 'lo'),
      fate: fc.constantFrom<Fate>('same', 'renamed', 'deleted', 'failed', 'changed'),
      emits: fc.boolean(),
      newAuthority: fc.integer({ min: 10, max: 100 }),
    });
    let runs = 0;
    await holds(
      fc.asyncProperty(fc.array(fileArb, { minLength: 1, maxLength: 4 }), async (files) => {
        runs++;
        const prevRecs: IssuedRecord[] = [];
        const prevBlocks = new Map<string, SourceBlock & { file: string }>();
        const cur = new Map<string, BlockState>();
        const curBlocks = new Map<string, SourceBlock & { file: string }>();
        const renamed = new Map<string, string>();
        const issued: IssuedRecord[] = [];
        files.forEach((f, i) => {
          const file = `docs/f${i}.md`;
          const key = `s${i}`;
          const sha = sha256Hex(`body ${i}`);
          prevRecs.push(
            kit.rec({ value: f.value, authority: f.authority, block: spec(file, key), n: i }),
          );
          prevBlocks.set(...blk(file, key, sha));
          if (f.fate === 'deleted') return;
          const path = f.fate === 'renamed' ? `docs/r${i}.md` : file;
          if (f.fate === 'renamed') renamed.set(file, path);
          const nowSha = f.fate === 'changed' ? sha256Hex(`body ${i} v2`) : sha;
          cur.set(blockIdOf(path, key), {
            status: f.fate === 'failed' ? 'failed' : 'ok',
            text_sha256: nowSha,
          });
          curBlocks.set(...blk(path, key, nowSha));
          if (f.fate !== 'failed' && f.emits)
            issued.push(
              kit.rec({ value: f.value, authority: f.newAuthority, block: spec(path, key), n: i }),
            );
        });
        const prev = buildContrib(prevRecs, prevBlocks, new Map(), PROJECT);
        const common = {
          prev,
          prevReleaseId: 'rel-1',
          cur,
          rejectedFiles: new Set<string>(),
          ack: [],
          issued,
          curBlocks,
          snapshot_date: SNAPSHOT_DATE,
          sinceRelease: 'rel-2',
          project: PROJECT,
        };
        const same = computeLostSources({ ...common, renamed });
        const other = computeLostSources({
          ...common,
          renamed: new Map(),
          disableNewEvidence: true,
        });
        const keysOf = (m: Map<string, Array<{ stable_key?: string }>>): Set<string> =>
          new Set([...m].flatMap(([fid, ts]) => ts.map((t) => `${fid}\0${t.stable_key ?? '?'}`)));
        const b = keysOf(other);
        for (const k of keysOf(same)) expect(b.has(k), k).toBe(true);
      }),
      { numRuns: 300, seed: 20261222 },
    );
    expect(runs).toBeGreaterThanOrEqual(300);
  });
});
