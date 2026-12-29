import { describe, expect, it } from 'vitest';
import {
  blockIdOf,
  buildContrib,
  computeLostSources,
  diffManifests,
  renamedBlockMap,
} from '../../src/merge/lost.js';
import type { BlockState, ContribIndex, LostInput } from '../../src/merge/lost.js';
import { createMerger, factIdFor, MERGER_RULES_VERSION } from '../../src/merge/merger.js';
import { FakeSupportJudge } from '../../src/evidence/judge.js';
import type {
  Fact,
  IssuedRecord,
  Manifest,
  RecordAuthenticator,
  RejectedHint,
  SourceBlock,
} from '../../src/ports/types.js';
import { sha256Hex } from '../../src/util/hash.js';
import { buildPipe, issuedRecord } from '../helpers/pipe.js';
import { PROJECT, SNAPSHOT_DATE, makeKit, rowOf } from '../helpers/records.js';

const kit = makeKit();

/** 块 id 按契约 = sha256(路径 NUL 稳定键)[0:32];让夹具记录的 source_block_id 与之相等。 */
const bid = (file: string, key: string): string => blockIdOf(file, key);
const blockSpec = (file: string, key: string): string => `${file}\0${key}`;

const FA = 'docs/a.md';
const FY = 'docs/y.md';
const hA = sha256Hex('A text v1');
const hY = sha256Hex('Y text');

function recs() {
  const a = kit.rec({ value: 'hi', authority: 90, block: blockSpec(FA, 's1'), n: 1 });
  const y = kit.rec({ value: 'lo', authority: 50, block: blockSpec(FY, 's1'), n: 2 });
  return { a, y };
}

function blocksOf(
  ...bs: Array<{ file: string; key: string; sha: string }>
): Map<string, SourceBlock & { file: string }> {
  return new Map(
    bs.map((b) => [
      bid(b.file, b.key),
      { source_block_id: bid(b.file, b.key), stable_key: b.key, text_sha256: b.sha, file: b.file },
    ]),
  );
}

function prevIndex(): { prev: ContribIndex; factId: string } {
  const { a, y } = recs();
  const prev = buildContrib(
    [a, y],
    blocksOf({ file: FA, key: 's1', sha: hA }, { file: FY, key: 's1', sha: hY }),
    new Map(),
    PROJECT,
  );
  return { prev, factId: factIdFor(PROJECT, a) };
}

type Over = Omit<Partial<LostInput>, 'cur'> & { cur?: Array<[string, BlockState]> | undefined };

function input(over: Over): LostInput {
  const { prev } = prevIndex();
  const { y } = recs();
  const { cur, ...rest } = over;
  return {
    prev,
    prevReleaseId: 'rel-1',
    cur: new Map(cur ?? [[bid(FY, 's1'), { status: 'ok', text_sha256: hY }]]),
    rejectedFiles: new Set(),
    renamed: new Map(),
    ack: [],
    issued: [y],
    curBlocks: new Map([
      [bid(FY, 's1'), { source_block_id: bid(FY, 's1'), stable_key: 's1', text_sha256: hY }],
    ]),
    snapshot_date: SNAPSHOT_DATE,
    sinceRelease: 'rel-2',
    project: PROJECT,
    ...rest,
  };
}

/** 把 lost 喂给 Merger,返回低权威旧值 `lo` 的行(T5.2 的断言对象)。 */
function loRow(i: LostInput) {
  const lost = computeLostSources(i);
  return { lost, row: rowOf(kit.fact(i.issued as never, { lost }), 'lo') };
}

describe('T5.2 丢源输入:第二次构建中贡献块所在文件 (a)被拒 (b)被删 (c)抽取失败 (d)策略拒绝', () => {
  it('正向控制:贡献块都在、低权威旧值被高权威压过时没有墓碑;而 A 不再产出且文本未变时 lo 才可能重新现行', () => {
    const { lost } = loRow(
      input({
        cur: [
          [bid(FA, 's1'), { status: 'ok', text_sha256: hA }],
          [bid(FY, 's1'), { status: 'ok', text_sha256: hY }],
        ],
        issued: [recs().a, recs().y],
      }),
    );
    expect(lost.size).toBe(0);
  });
  it.each([
    ['(a) 文件被拒(重复键等)', { rejectedFiles: new Set([FA]), cur: undefined }, 'rejected'],
    ['(b) 文件被删', { cur: undefined }, 'deleted'],
    [
      '(c) 抽取失败',
      {
        cur: [
          [bid(FA, 's1'), { status: 'failed', text_sha256: hA }],
          [bid(FY, 's1'), { status: 'ok', text_sha256: hY }],
        ] as Array<[string, BlockState]>,
      },
      'failed',
    ],
    [
      '(d) 策略拒绝',
      {
        cur: [
          [bid(FA, 's1'), { status: 'refused', text_sha256: hA }],
          [bid(FY, 's1'), { status: 'ok', text_sha256: hY }],
        ] as Array<[string, BlockState]>,
      },
      'refused',
    ],
  ])('%s -> 墓碑 %s -> 低权威旧值不是 current:unconfirmed(lost_source)', (_n, over, status) => {
    const { lost, row } = loRow(input(over as Over));
    const { factId } = prevIndex();
    expect(lost.get(factId)?.map((t) => [t.id, t.status, t.authority, t.since_release])).toEqual([
      [bid(FA, 's1'), status, 90, 'rel-2'],
    ]);
    expect(row).toEqual({ status: 'unconfirmed', reason: 'lost_source' });
  });
  it('M-LOST 见证:没有丢源输入时同一场景下低权威旧值会重新现行(因此丢源输入是必要的)', () => {
    const { y } = recs();
    expect(rowOf(kit.fact([y]), 'lo')?.status).toBe('current');
  });
  it('首次构建(无 prev)-> 空映射', () => {
    expect(computeLostSources(input({ prev: null })).size).toBe(0);
  });
});

describe('§8.4 规则 2–4', () => {
  const both = (a: BlockState): Array<[string, BlockState]> => [
    [bid(FA, 's1'), a],
    [bid(FY, 's1'), { status: 'ok', text_sha256: hY }],
  ];
  const withA = (a: BlockState, issued = [recs().y]) =>
    input({
      cur: both(a),
      issued,
      curBlocks: new Map([
        [bid(FY, 's1'), { source_block_id: bid(FY, 's1'), stable_key: 's1', text_sha256: hY }],
        [
          bid(FA, 's1'),
          { source_block_id: bid(FA, 's1'), stable_key: 's1', text_sha256: a.text_sha256 },
        ],
      ]),
    });
  it('2. ok 且文本未变、不再产出该键 -> 墓碑 extract_dropped(抽取不稳定)', () => {
    const { prev, factId } = prevIndex();
    void prev;
    const lost = computeLostSources(withA({ status: 'ok', text_sha256: hA }));
    expect(lost.get(factId)?.[0]?.status).toBe('extract_dropped');
  });
  it('3. ok 且文本已变、不再产出 -> 作者撤回,无损(无墓碑,低权威值可现行)', () => {
    const i = withA({ status: 'ok', text_sha256: sha256Hex('A text v2') });
    const lost = computeLostSources(i);
    expect(lost.size).toBe(0);
    expect(rowOf(kit.fact(i.issued as never, { lost }), 'lo')?.status).toBe('current');
  });
  it('4. ok 且本构建仍有该键的签发记录出自该块 -> 无损', () => {
    const { a, y } = recs();
    expect(computeLostSources(withA({ status: 'ok', text_sha256: hA }, [a, y])).size).toBe(0);
  });
});

describe('墓碑解除:仅 (a) 块恢复 (b) 同等或更强的新证据 (c) lost_ack;没有基于时间 / 次数的自动解除', () => {
  const rejected = (extra: Over = {}): LostInput =>
    input({ rejectedFiles: new Set([FA]), cur: undefined, ...extra });
  it('墓碑持续:输入不变连续三次构建,旧低权威值始终不 current(把上一次的 contrib 当 prev 再算)', () => {
    let prev = prevIndex().prev;
    const { y } = recs();
    for (let n = 0; n < 3; n++) {
      const lost = computeLostSources({
        ...rejected(),
        prev,
        sinceRelease: `rel-${n + 2}`,
        prevReleaseId: `rel-${n + 1}`,
      });
      expect(rowOf(kit.fact([y], { lost }), 'lo')?.reason).toBe('lost_source');
      prev = buildContrib([y], blocksOf({ file: FY, key: 's1', sha: hY }), lost, PROJECT);
      expect(Object.values(prev.keys)[0]?.tombstones).toHaveLength(1);
    }
  });
  it('(a) 块恢复:该块再次 ok 且产出该键 -> 墓碑清除', () => {
    const { prev } = prevIndex();
    const { y } = recs();
    const withTomb = buildContrib(
      [y],
      blocksOf({ file: FY, key: 's1', sha: hY }),
      computeLostSources({ ...rejected(), prev }),
      PROJECT,
    );
    const a = recs().a;
    const lost = computeLostSources(
      input({
        prev: withTomb,
        cur: [
          [bid(FA, 's1'), { status: 'ok', text_sha256: hA }],
          [bid(FY, 's1'), { status: 'ok', text_sha256: hY }],
        ],
        issued: [a, y],
      }),
    );
    expect(lost.size).toBe(0);
  });
  it('(b) 同等或更强的新证据清除;更弱 / 旧证据不清除', () => {
    const newBlock = (auth: number, date?: string, file = 'docs/new.md') => {
      const r = kit.rec({
        value: 'hi',
        authority: auth,
        block: blockSpec(file, 's1'),
        n: 5,
        ...(date ? { date } : {}),
      });
      return {
        r,
        cb: new Map([
          [
            bid(file, 's1'),
            { source_block_id: bid(file, 's1'), stable_key: 's1', text_sha256: sha256Hex(file) },
          ],
        ]),
      };
    };
    const run = (r: ReturnType<typeof newBlock>) =>
      computeLostSources(
        rejected({
          issued: [recs().y, r.r],
          curBlocks: new Map([
            ...r.cb,
            [bid(FY, 's1'), { source_block_id: bid(FY, 's1'), stable_key: 's1', text_sha256: hY }],
          ]),
        }),
      );
    expect(run(newBlock(90)).size).toBe(0); // 同等
    expect(run(newBlock(100)).size).toBe(0); // 更强
    expect(run(newBlock(50)).size).toBe(1); // 更弱:墓碑保留
    // 墓碑 latest_date 非空:新证据日期更早 / 缺失 -> 不清除
    const dated = buildContrib(
      [
        kit.rec({
          value: 'hi',
          authority: 90,
          date: '2026-05-01',
          block: blockSpec(FA, 's1'),
          n: 1,
        }),
        recs().y,
      ],
      blocksOf({ file: FA, key: 's1', sha: hA }, { file: FY, key: 's1', sha: hY }),
      new Map(),
      PROJECT,
    );
    const nb = (date?: string) => newBlock(90, date);
    const runDated = (r: ReturnType<typeof newBlock>) =>
      computeLostSources(
        rejected({
          prev: dated,
          issued: [recs().y, r.r],
          curBlocks: new Map([
            ...r.cb,
            [bid(FY, 's1'), { source_block_id: bid(FY, 's1'), stable_key: 's1', text_sha256: hY }],
          ]),
        }),
      );
    expect(runDated(nb('2026-05-02')).size).toBe(0);
    expect(runDated(nb('2026-04-01')).size).toBe(1);
    expect(runDated(nb()).size).toBe(1);
    // 新证据必须是 eff(未生效的同权威记录不算)
    const notEff = kit.rec({
      value: 'hi',
      authority: 90,
      eff: false,
      block: blockSpec('docs/new.md', 's1'),
      n: 6,
    });
    expect(computeLostSources(rejected({ issued: [recs().y, notEff] })).size).toBe(1);
  });
  it('(b) 新证据必须未 hedged:同权威但 hedged 的记录不清除墓碑', () => {
    const hedgedNew = kit.rec({
      value: 'hi',
      authority: 90,
      hedged: true,
      block: blockSpec('docs/new.md', 's1'),
      n: 7,
    });
    expect(computeLostSources(rejected({ issued: [recs().y, hedgedNew] })).size).toBe(1);
    // 正向控制:同一条记录不 hedged 时清除
    const plain = kit.rec({
      value: 'hi',
      authority: 90,
      block: blockSpec('docs/new.md', 's1'),
      n: 7,
    });
    expect(computeLostSources(rejected({ issued: [recs().y, plain] })).size).toBe(0);
  });
  it('M-LOST 墓碑延续:块状态变化时按本次状态更新(rejected -> failed / deleted),仍 ok 才沿用旧状态', () => {
    const { prev } = prevIndex();
    const { y } = recs();
    const withTomb = buildContrib(
      [y],
      blocksOf({ file: FY, key: 's1', sha: hY }),
      computeLostSources({ ...rejected(), prev }),
      PROJECT,
    );
    const statusAfter = (over: Over): string | undefined =>
      [...computeLostSources(input({ prev: withTomb, ...over })).values()][0]?.[0]?.status;
    expect(statusAfter({ rejectedFiles: new Set([FA]), cur: undefined })).toBe('rejected');
    expect(
      statusAfter({
        cur: [
          [bid(FA, 's1'), { status: 'failed', text_sha256: hA }],
          [bid(FY, 's1'), { status: 'ok', text_sha256: hY }],
        ],
      }),
    ).toBe('failed');
    expect(
      statusAfter({
        cur: [
          [bid(FA, 's1'), { status: 'refused', text_sha256: hA }],
          [bid(FY, 's1'), { status: 'ok', text_sha256: hY }],
        ],
      }),
    ).toBe('refused');
    // 文件既不在本次构建里、也不在拒收集合里:deleted
    expect(statusAfter({})).toBe('deleted');
    // 块本次是 ok 但没有产出该键:墓碑沿用上次的状态(rejected),不被改写成 ok
    expect(
      statusAfter({
        cur: [
          [bid(FA, 's1'), { status: 'ok', text_sha256: hA }],
          [bid(FY, 's1'), { status: 'ok', text_sha256: hY }],
        ],
      }),
    ).toBe('rejected');
  });
  it('(c) lost_ack:绑定 fact_id、块与上一版 release_id;任何一项不符都不清除', () => {
    const { factId } = prevIndex();
    const ack = (o: Partial<{ fact_id: string; block_id: string; release_id: string }> = {}) => [
      {
        fact_id: factId,
        block_id: bid(FA, 's1'),
        release_id: 'rel-1',
        by: 'owner',
        on: '2026-06-01',
        ...o,
      },
    ];
    expect(computeLostSources(rejected({ ack: ack() })).size).toBe(0);
    expect(computeLostSources(rejected({ ack: ack({ fact_id: 'f-other' }) })).size).toBe(1);
    expect(computeLostSources(rejected({ ack: ack({ block_id: 'other' }) })).size).toBe(1);
    expect(computeLostSources(rejected({ ack: ack({ release_id: 'rel-0' }) })).size).toBe(1); // 只对上一版之后的第一次构建有效
    expect(computeLostSources(rejected({ ack: ack(), prevReleaseId: null })).size).toBe(1);
  });
});

describe('T5.3 改名映射(M-RENAME)', () => {
  const manifest = (...paths: string[]): Manifest =>
    ({ files: paths.map((path) => ({ path })) }) as unknown as Manifest;
  it('diffManifests:恰好一个同源摘要的新路径 -> 改名;其余按删除 / 新增', () => {
    const r = diffManifests(
      manifest('docs/a.md', 'docs/y.md'),
      manifest('docs/b.md', 'docs/y.md'),
      { 'docs/a.md': 'h1', 'docs/y.md': 'h2' },
      { 'docs/b.md': 'h1', 'docs/y.md': 'h2' },
    );
    expect([...r.renamed_paths]).toEqual([['docs/a.md', 'docs/b.md']]);
    expect(r.deleted).toEqual([]);
    expect(r.added).toEqual([]);
  });
  it('多个新路径同摘要(无法唯一判定)-> 不判改名;多个旧路径指向同一新路径 -> 不判改名', () => {
    const multi = diffManifests(
      manifest('docs/a.md'),
      manifest('docs/b.md', 'docs/c.md'),
      { 'docs/a.md': 'h1' },
      { 'docs/b.md': 'h1', 'docs/c.md': 'h1' },
    );
    expect(multi.renamed_paths.size).toBe(0);
    expect(multi.deleted).toEqual(['docs/a.md']);
    expect(multi.added).toEqual(['docs/b.md', 'docs/c.md']);
    const conv = diffManifests(
      manifest('docs/a.md', 'docs/x.md'),
      manifest('docs/b.md'),
      { 'docs/a.md': 'h1', 'docs/x.md': 'h1' },
      { 'docs/b.md': 'h1' },
    );
    expect(conv.renamed_paths.size).toBe(0);
  });
  it('内容也改了的改名(摘要不同)= 删除 + 新增;无摘要记录 = 不判改名;新路径在 prev 已存在不算改名目标', () => {
    expect(
      diffManifests(
        manifest('docs/a.md'),
        manifest('docs/b.md'),
        { 'docs/a.md': 'h1' },
        { 'docs/b.md': 'h2' },
      ).renamed_paths.size,
    ).toBe(0);
    expect(
      diffManifests(manifest('docs/a.md'), manifest('docs/b.md'), {}, { 'docs/b.md': 'h1' })
        .renamed_paths.size,
    ).toBe(0);
    expect(
      diffManifests(
        manifest('docs/a.md', 'docs/b.md'),
        manifest('docs/b.md'),
        { 'docs/a.md': 'h1', 'docs/b.md': 'h1' },
        { 'docs/b.md': 'h1' },
      ).renamed_paths.size,
    ).toBe(0);
  });
  it('renamedBlockMap:旧块 id -> 新路径下相同 stable_key 的块 id', () => {
    const { prev } = prevIndex();
    const m = renamedBlockMap(prev, new Map([[FA, 'docs/b.md']]));
    expect(m.get(bid(FA, 's1'))).toBe(bid('docs/b.md', 's1'));
    expect(m.size).toBe(1);
  });
  it('T5.3 内容相同的改名:不触发 lost,低权威旧值不被误抬(高权威值仍现行)', () => {
    const { a, y } = recs();
    const a2 = kit.rec({ value: 'hi', authority: 90, block: blockSpec('docs/b.md', 's1'), n: 1 });
    const renamed = new Map([[FA, 'docs/b.md']]);
    const i = input({
      renamed,
      cur: [
        [bid('docs/b.md', 's1'), { status: 'ok', text_sha256: hA }],
        [bid(FY, 's1'), { status: 'ok', text_sha256: hY }],
      ],
      issued: [a2, y],
      curBlocks: new Map([
        [
          bid('docs/b.md', 's1'),
          { source_block_id: bid('docs/b.md', 's1'), stable_key: 's1', text_sha256: hA },
        ],
      ]),
    });
    void a;
    const lost = computeLostSources(i);
    expect(lost.size).toBe(0);
    expect(rowOf(kit.fact([a2, y], { lost }), 'hi')?.status).toBe('current');
  });
  it('T5.3 同时改了内容(不判改名):旧块按删除 -> lost_source', () => {
    const { y } = recs();
    const i = input({ renamed: new Map(), cur: undefined, issued: [y] });
    const lost = computeLostSources(i);
    expect(rowOf(kit.fact([y], { lost }), 'lo')?.reason).toBe('lost_source');
  });
  it('M-RENAME 见证(computeLostSources 层):块被映射到新路径后按新块状态判定(extract_dropped);无映射则按旧块被删(deleted)', () => {
    const base = {
      cur: [
        [bid('docs/b.md', 's1'), { status: 'ok' as const, text_sha256: hA }],
        [bid(FY, 's1'), { status: 'ok' as const, text_sha256: hY }],
      ] as Array<[string, BlockState]>,
      issued: [recs().y],
      curBlocks: new Map([
        [
          bid('docs/b.md', 's1'),
          { source_block_id: bid('docs/b.md', 's1'), stable_key: 's1', text_sha256: hA },
        ],
      ]),
    };
    const { factId } = prevIndex();
    const withMap = computeLostSources(
      input({ ...base, renamed: new Map([[FA, 'docs/b.md']]) }),
    ).get(factId)?.[0];
    expect(withMap).toMatchObject({
      status: 'extract_dropped',
      file: 'docs/b.md',
      id: bid('docs/b.md', 's1'),
    });
    const without = computeLostSources(input({ ...base, renamed: new Map() })).get(factId)?.[0];
    expect(without).toMatchObject({ status: 'deleted', file: FA, id: bid(FA, 's1') });
  });
});

describe('墓碑携带 stable_key(丢失 -> 改名 -> 恢复)', () => {
  it('被拒绝产生的墓碑保存块的稳定键;下一版改名后墓碑 id 映射到新路径下的块', () => {
    const { factId } = prevIndex();
    const tomb = computeLostSources(input({ rejectedFiles: new Set([FA]), cur: undefined })).get(
      factId,
    )?.[0];
    expect(tomb?.stable_key).toBe('s1');
    const { y } = recs();
    const prev2 = buildContrib(
      [y],
      blocksOf({ file: FY, key: 's1', sha: hY }),
      new Map([[factId, [tomb as NonNullable<typeof tomb>]]]),
      PROJECT,
    );
    const m = renamedBlockMap(prev2, new Map([[FA, 'docs/b.md']]));
    expect(m.get(bid(FA, 's1'))).toBe(bid('docs/b.md', 's1'));
  });
});

describe('buildContrib(contrib.json)', () => {
  it('每键:贡献块来自签发记录(同块多记录取最大权威 / 最晚日期),墓碑来自 lost;merger_version 写入', () => {
    const { a, y } = recs();
    const a2 = kit.rec({
      value: 'hi',
      authority: 50,
      date: '2026-05-05',
      block: blockSpec(FA, 's1'),
      n: 7,
    });
    const lost = new Map([
      [
        factIdFor(PROJECT, a),
        [
          {
            id: 'x',
            file: 'f',
            status: 'deleted' as const,
            authority: 1,
            latest_date: null,
            since_release: 'r',
          },
        ],
      ],
    ]);
    const c = buildContrib(
      [a, a2, y],
      blocksOf({ file: FA, key: 's1', sha: hA }, { file: FY, key: 's1', sha: hY }),
      lost,
      PROJECT,
    );
    expect(c.merger_version).toBe(MERGER_RULES_VERSION);
    const e = c.keys[factIdFor(PROJECT, a)];
    expect(e?.blocks).toHaveLength(2);
    const blkA = e?.blocks.find((b) => b.id === bid(FA, 's1'));
    expect(blkA).toMatchObject({
      authority: 90,
      latest_date: '2026-05-05',
      file: FA,
      stable_key: 's1',
      text_sha256: hA,
    });
    expect(e?.tombstones).toHaveLength(1);
  });
});

describe('T5.1 最新权威证据不可见(M-HINT)', () => {
  it('高权威(90)源的最新「生效」声明引文被改写 -> quote_not_found + RejectedHint;低权威(50)旧值 explicit 时不是 current:unconfirmed(shadowed_by_unverified)', async () => {
    const p = await buildPipe((w) => {
      w.addSource('hi', '/c/hi', { authority: 90 });
      w.addSource('lo', '/c/lo', { authority: 50 });
      w.mem.writeFile('/c/hi/a.md', '# Alpha\nNow the status is Gold, effective today.\n');
      w.mem.writeFile('/c/lo/a.md', '# Alpha\nThe status is Silver.\n');
    });
    const rejected = await p.verify(p.chunkOf('hi/a.md'), {
      quote: 'status is GOLD (reworded)',
      value: 'Gold',
      effective_claimed: true,
    });
    expect(rejected.kind).toBe('rejected');
    if (rejected.kind !== 'rejected') return;
    expect(rejected.code).toBe('quote_not_found');
    expect(rejected.hint).toMatchObject({
      authority: 90,
      value_norm: 'gold',
      reason: 'quote_not_found',
    });
    const lo = issuedRecord(
      await p.verify(p.chunkOf('lo/a.md'), {
        quote: 'status is Silver',
        value: 'Silver',
        effective_claimed: true,
      }),
    );
    const f = createMergeFact(p.auth, lo, rejected.hint ? [rejected.hint] : []);
    expect(f.rows[0]).toMatchObject({ status: 'unconfirmed', reason: 'shadowed_by_unverified' });
    expect(f.flags.shadowed).toBe(true);
    // M-HINT 见证:没有 hint 时同一记录是 current
    expect(createMergeFact(p.auth, lo, []).rows[0]?.status).toBe('current');
  });
  it('键无法确定(实体类型未知)时不产生 hint;键可确定时产生', async () => {
    const p = await buildPipe((w) => {
      w.addSource('hi', '/c/hi', { authority: 90 });
      w.mem.writeFile('/c/hi/a.md', '# Alpha\nbody text here\n');
    });
    const c = p.chunkOf('hi/a.md');
    const ghost = await p.verify(c, { quote: 'not there at all', entity_type: 'ghost' });
    expect(ghost).toMatchObject({ kind: 'rejected', code: 'quote_not_found' });
    expect((ghost as { hint?: unknown }).hint).toBeUndefined();
    const known = await p.verify(c, { quote: 'not there at all' });
    expect((known as { hint?: unknown }).hint).toBeDefined();
  });
  it('语义判定丢弃同样产生 hint(T4.7 / T4.1)', async () => {
    const p = await buildPipe(
      (w) => {
        w.addSource('hi', '/c/hi', { authority: 90 });
        w.mem.writeFile('/c/hi/a.md', '# Alpha\nbody text here\n');
      },
      {
        judge: new FakeSupportJudge({
          rules: [{ match: () => true, verdicts: { statement: 'unsupported' } }],
        }),
      },
    );
    const o = await p.verify(p.chunkOf('hi/a.md'), { quote: 'body text here' });
    expect(o).toMatchObject({ kind: 'gap', code: 'semantic_unsupported', hint: { authority: 90 } });
  });
});

function createMergeFact(auth: RecordAuthenticator, r: IssuedRecord, hints: RejectedHint[]): Fact {
  return createMerger(auth).merge({
    records: [r],
    lost: new Map(),
    hints,
    holds: [],
    snapshot_date: SNAPSHOT_DATE,
    rules_version: MERGER_RULES_VERSION,
    project: PROJECT,
  }).facts[0] as Fact;
}
