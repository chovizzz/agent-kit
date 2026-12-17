import { describe, expect, it } from 'vitest';
import { Automaton } from '../../src/leakscan/automaton.js';
import { EntryQuota } from '../../src/leakscan/entries.js';
import { enumerateIndependent } from '../../src/leakscan/enumerate.js';
import { LeakMatcher } from '../../src/leakscan/match.js';
import { createRuleSet, RuleSet } from '../../src/leakscan/rules.js';
import { scanSurfaces, type ScanSurfacesInput } from '../../src/leakscan/scan.js';
import {
  CHANNEL_IDS,
  CHANNELS,
  LEAK_REASONS,
  leakFail,
  mapIo,
  toLeakFail,
  type CaptureReceipt,
  type ChannelId,
  type RunLocation,
  type ScanResult,
} from '../../src/leakscan/types.js';
import {
  CompiledWords,
  compiledOf,
  DEFAULT_WORD_LIMITS,
  LeakVocabulary,
} from '../../src/leakscan/words.js';
import { FsNotFoundError, type StatLite } from '../../src/ports/fs.js';
import { DirTooLargeError } from '../../src/ports/leak-fs.js';
import { KwError } from '../../src/ports/errors.js';
import { sha256Hex } from '../../src/util/hash.js';
import { settled, type Settled } from '../helpers/settled.js';
import {
  baseFs,
  LOCAL_ROOTS,
  LeakMemFs,
  REMOTE_ROOTS,
  SAMPLE_A,
  SAMPLE_B,
  PROBE,
  loadVocab,
  synth,
  vocabOf,
} from './env.js';
import { plant, rndOf } from './gen.js';
import { caught, failOf, failShape } from './util.js';

type Roots = Partial<Record<ChannelId, string>>;
const RECEIPT_LOCAL: ChannelId[] = [
  'proc_stdout',
  'proc_stderr',
  'logs',
  'error_output',
  'batch_artifacts',
  'pr_draft',
];
const RECEIPT_REMOTE: ChannelId[] = [...RECEIPT_LOCAL, 'remote_steps', 'remote_job_log'];

const receiptFor = (id: ChannelId, root: string, n = id): CaptureReceipt => ({
  channel_id: id,
  root_sha256: sha256Hex(root),
  closed: true,
  capture_id: sha256Hex(`capture:${n}`),
});
function receiptsOf(roots: Roots, loc: RunLocation): Partial<Record<ChannelId, CaptureReceipt>> {
  const out: Partial<Record<ChannelId, CaptureReceipt>> = {};
  for (const id of loc === 'local' ? RECEIPT_LOCAL : RECEIPT_REMOTE) {
    const r = roots[id];
    if (r !== undefined) out[id] = receiptFor(id, r);
  }
  return out;
}

type Over = {
  loc?: RunLocation;
  roots?: Roots;
  receipts?: Partial<Record<ChannelId, CaptureReceipt>>;
  limits?: ScanSurfacesInput['limits'];
  vocab?: LeakVocabulary;
};
async function go(fs: LeakMemFs, o: Over = {}): Promise<Settled<ScanResult>> {
  const loc = o.loc ?? 'local';
  const roots: Roots =
    o.roots ?? (loc === 'local' ? LOCAL_ROOTS : { ...LOCAL_ROOTS, ...REMOTE_ROOTS });
  const vocab = o.vocab ?? (await loadVocab(fs));
  return settled(
    scanSurfaces({
      fs,
      vocab,
      runLocation: loc,
      surfaces: roots,
      receipts: o.receipts ?? receiptsOf(roots, loc),
      ...(o.limits === undefined ? {} : { limits: o.limits }),
    }),
  );
}
/** 去掉一个键(不产生未使用变量)。 */
const without = <T extends object>(o: T, k: keyof T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([x]) => x !== k)) as Partial<T>;
/** 取一个 Promise 的拒绝值(不拒绝则 undefined)。 */
async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return e;
  }
}
const NOPE: ScanResult = {
  verdict: 'hit',
  manifest: null,
  hits: [],
  hits_truncated: true,
  counters: {
    files: -1,
    dirs: -1,
    bytes: -1,
    hits: -1,
    variants_skipped: -1,
    uninspected_containers: -1,
  },
};
function val(r: Settled<ScanResult>): ScanResult {
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.ok ? r.value : NOPE;
}
const outcome = (r: Settled<ScanResult>): unknown =>
  r.ok
    ? { ok: true }
    : {
        code: r.code,
        keys: Object.keys((r.detail as object) ?? {}),
        reason: (r.detail as { reason?: string })?.reason,
        message: r.message,
      };
const failedWith = (reason: string): unknown => ({
  code: 'E_LEAK_SCAN_FAILED',
  keys: ['reason'],
  reason,
  message: 'E_LEAK_SCAN_FAILED',
});
const p16 = (rel: string): string => sha256Hex(Buffer.from(rel, 'utf8')).slice(0, 16);
const rulesAt = (v: ScanResult, rel: string): string[] =>
  v.hits.filter((h) => h.path_sha256_16 === p16(rel)).map((h) => `${h.rule_id}@${h.offset}`);

describe('逐频道矩阵(封闭表)与清单', () => {
  const MATRIX: Array<
    [ChannelId, 'writable' | 'readonly', 'words' | 'words+builtin', boolean, boolean]
  > = [
    ['data_dir', 'writable', 'words+builtin', true, true],
    ['storage_root', 'writable', 'words+builtin', true, true],
    ['external_out', 'writable', 'words+builtin', true, true],
    ['proc_stdout', 'writable', 'words+builtin', true, true],
    ['proc_stderr', 'writable', 'words+builtin', true, true],
    ['logs', 'writable', 'words+builtin', true, true],
    ['error_output', 'writable', 'words+builtin', true, true],
    ['batch_artifacts', 'writable', 'words+builtin', true, true],
    ['pr_draft', 'writable', 'words+builtin', true, true],
    ['remote_steps', 'writable', 'words+builtin', false, true],
    ['remote_job_log', 'writable', 'words+builtin', false, true],
    ['tool_worktree', 'readonly', 'words', true, true],
  ];
  it('代码里的 CHANNELS 与这份独立写的矩阵逐项一致,且表被冻结', () => {
    expect(CHANNELS.map((c) => [c.id, c.kind, c.rules, c.local, c.remote])).toEqual(MATRIX);
    expect(Object.isFrozen(CHANNELS)).toBe(true);
    expect(CHANNELS.every((c) => Object.isFrozen(c))).toBe(true);
    expect(CHANNEL_IDS).toEqual(MATRIX.map((m) => m[0]));
  });
  it('频道 id 名单改不了:加进一个额外频道名被拒,带着它的根表仍按未知频道失败(不会静默漏扫)', async () => {
    const thrown = caught(() => (CHANNEL_IDS as string[]).push('extra_surface'));
    expect(thrown).toBeInstanceOf(TypeError);
    const f = baseFs();
    f.mkdirp('/extra');
    f.writeFile('/extra/leak.txt', PROBE);
    const roots = { ...LOCAL_ROOTS, extra_surface: '/extra' };
    expect(outcome(await go(f, { roots }))).toEqual(failedWith('coverage_mismatch'));
  });

  it('local:清单含全部 12 个频道,远端两项 applicable:false 且不带摘要;结果没有 PASS 字段', async () => {
    const v = val(await go(baseFs()));
    expect(v.verdict).toBe('clean');
    expect(v.hits).toEqual([]);
    expect(v.hits_truncated).toBe(false);
    expect(Object.keys(v).sort()).toEqual([
      'counters',
      'hits',
      'hits_truncated',
      'manifest',
      'verdict',
    ]);
    const m = v.manifest ?? [];
    expect(m.map((e) => e.channel_id)).toEqual(MATRIX.map((r) => r[0]));
    for (const e of m) {
      const row = MATRIX.find((r) => r[0] === e.channel_id) as (typeof MATRIX)[number];
      expect([e.kind, e.rules, e.applicable]).toEqual([row[1], row[2], row[3]]);
      const root = ({ ...LOCAL_ROOTS } as Roots)[e.channel_id];
      if (e.applicable) {
        expect(e.root_sha256).toBe(sha256Hex(root as string));
        expect(e.tree_sha256).toMatch(/^[0-9a-f]{64}$/);
      } else {
        expect([e.root_sha256, e.tree_sha256, e.files, e.dirs, e.bytes]).toEqual([
          null,
          null,
          0,
          0,
          0,
        ]);
      }
    }
  });

  it('remote:远端两项必须有;local 下给了远端根 -> 失败;未知频道名 -> 失败', async () => {
    const ok = val(await go(baseFs(), { loc: 'remote' }));
    expect((ok.manifest ?? []).filter((e) => e.applicable).length).toBe(12);
    const fs = baseFs();
    const lacking = { ...LOCAL_ROOTS, remote_steps: REMOTE_ROOTS.remote_steps };
    expect(outcome(await go(fs, { loc: 'remote', roots: lacking }))).toEqual(
      failedWith('surface_missing'),
    );
    expect(
      outcome(await go(fs, { loc: 'local', roots: { ...LOCAL_ROOTS, ...REMOTE_ROOTS } })),
    ).toEqual(failedWith('coverage_mismatch'));
    expect(outcome(await go(fs, { roots: { ...LOCAL_ROOTS, bogus: '/w/data' } as Roots }))).toEqual(
      failedWith('coverage_mismatch'),
    );
    expect(
      outcome(await go(fs, { roots: without(LOCAL_ROOTS as Roots, 'tool_worktree') })),
    ).toEqual(failedWith('surface_missing'));
  });

  it('根问题:不存在 / 符号链接 / 目录频道给文件 / 非规范路径 / 根 /', async () => {
    const f = baseFs();
    expect(outcome(await go(f, { roots: { ...LOCAL_ROOTS, logs: '/w/nope' } }))).toEqual(
      failedWith('surface_missing'),
    );
    f.symlink('/w/lnk', '/w/data');
    expect(outcome(await go(f, { roots: { ...LOCAL_ROOTS, logs: '/w/lnk' } }))).toEqual(
      failedWith('unsupported_kind'),
    );
    expect(
      outcome(await go(f, { roots: { ...LOCAL_ROOTS, data_dir: LOCAL_ROOTS.proc_stdout } })),
    ).toEqual(failedWith('unsupported_kind'));
    for (const bad of ['w/data', '/w/data/', '/w//data', '/w/./data', '/w/../w/data', '/']) {
      expect(outcome(await go(f, { roots: { ...LOCAL_ROOTS, data_dir: bad } })), bad).toEqual(
        failedWith('surface_unreadable'),
      );
    }
  });
});

describe('采集凭据(CaptureReceipt):缺失 / 不符 -> receipt_missing', () => {
  it('对照:齐全时通过(见上);逐项破坏', async () => {
    const roots = LOCAL_ROOTS as Roots;
    const good = receiptsOf(roots, 'local');
    const mut = (
      id: ChannelId,
      f: (r: CaptureReceipt) => unknown,
    ): Partial<Record<ChannelId, CaptureReceipt>> => ({
      ...good,
      [id]: f(good[id] as CaptureReceipt),
    });
    const cases: Array<[string, Partial<Record<ChannelId, CaptureReceipt>>]> = [
      ['缺 stdout', without(good, 'proc_stdout')],
      ['缺 pr_draft', without(good, 'pr_draft')],
      ['空对象', {}],
      ['频道不符', mut('proc_stdout', (r) => ({ ...r, channel_id: 'proc_stderr' }))],
      ['未关闭', mut('logs', (r) => ({ ...r, closed: false }))],
      ['closed 为数字 1(非严格布尔)', mut('logs', (r) => ({ ...r, closed: 1 }))],
      ['closed 为字符串', mut('logs', (r) => ({ ...r, closed: 'true' }))],
      ['根摘要不符', mut('logs', (r) => ({ ...r, root_sha256: sha256Hex('/elsewhere') }))],
      ['capture_id 格式', mut('logs', (r) => ({ ...r, capture_id: 'abc' }))],
      ['不是对象', mut('logs', () => 'receipt')],
      [
        '两频道共用同一次采集',
        mut('proc_stderr', (r) => ({
          ...r,
          capture_id: (good.proc_stdout as CaptureReceipt).capture_id,
        })),
      ],
    ];
    for (const [name, receipts] of cases) {
      expect(outcome(await go(baseFs(), { receipts })), name).toEqual(
        failedWith('receipt_missing'),
      );
    }
    // 不需要凭据的频道(data_dir 等)即便给了额外凭据也不影响
    expect(
      val(
        await go(baseFs(), { receipts: { ...good, data_dir: receiptFor('data_dir', '/w/data') } }),
      ).verdict,
    ).toBe('clean');
  });
  it('remote 下远端两项同样需要凭据', async () => {
    const roots = { ...LOCAL_ROOTS, ...REMOTE_ROOTS } as Roots;
    const good = receiptsOf(roots, 'remote');
    const rest = without(good, 'remote_job_log');
    expect(outcome(await go(baseFs(), { loc: 'remote', receipts: rest }))).toEqual(
      failedWith('receipt_missing'),
    );
    expect(val(await go(baseFs(), { loc: 'remote', receipts: good })).verdict).toBe('clean');
  });
});

describe('面重叠 / 别名 -> surface_overlap', () => {
  const ov = async (fs: LeakMemFs, roots: Roots): Promise<unknown> =>
    outcome(await go(fs, { roots: { ...LOCAL_ROOTS, ...roots } }));
  it('字面:嵌套 / 相等 / 祖先', async () => {
    const f = baseFs();
    f.mkdirp('/w/data/inner');
    expect(await ov(f, { storage_root: '/w/data/inner' })).toEqual(failedWith('surface_overlap'));
    expect(await ov(f, { storage_root: '/w/data' })).toEqual(failedWith('surface_overlap'));
    expect(await ov(f, { tool_worktree: '/w' })).toEqual(failedWith('surface_overlap'));
    // 只共享前缀字符串但不是祖先关系:不算重叠(对照)
    f.mkdirp('/w/data2');
    expect((await ov(f, { storage_root: '/w/data2' })) as { ok?: boolean }).toEqual({ ok: true });
  });
  it('realpath:别名落进另一个面', async () => {
    const f = baseFs();
    f.aliases.set('/w/out', '/w/data/x');
    expect(await ov(f, {})).toEqual(failedWith('surface_overlap'));
  });
  it('dev:ino:两个根是同一个对象(硬链接)', async () => {
    const f = baseFs();
    f.hardlink(LOCAL_ROOTS.proc_stdout, '/w/cap/stderr-alias.txt');
    expect(await ov(f, { proc_stderr: '/w/cap/stderr-alias.txt' })).toEqual(
      failedWith('surface_overlap'),
    );
  });
  it('两个频道指向同一个现成空文件(伪覆盖)-> 拒', async () => {
    const f = baseFs();
    expect(await ov(f, { proc_stderr: LOCAL_ROOTS.proc_stdout })).toEqual(
      failedWith('surface_overlap'),
    );
  });
});

describe('命中:身份 = {channel_id, path_sha256_16, offset, rule_id}', () => {
  it('内容里的密钥:精确的四元组;结果 JSON 不含词 / 路径 / 根', async () => {
    const f = baseFs();
    f.mkdirp('/w/data/deep/er');
    f.writeFile('/w/data/deep/er/leak.txt', `pre ${PROBE} post`);
    const v = val(await go(f));
    expect(v.verdict).toBe('hit');
    const want = 4 + PROBE.length - 1;
    expect(v.hits).toContainEqual({
      channel_id: 'data_dir',
      path_sha256_16: p16('deep/er/leak.txt'),
      offset: want,
      rule_id: 'word:secret:raw',
    });
    expect(v.hits.every((h) => /^[0-9a-f]{16}$/.test(h.path_sha256_16))).toBe(true);
    const dump = JSON.stringify(v);
    for (const s of [PROBE, 'leak.txt', 'deep/er', '/w/data', SAMPLE_A])
      expect(dump).not.toContain(s);
    expect(v.counters.hits).toBe(v.hits.length);
  });

  it('路径名本身被扫:offset 0,rule_id 前缀 path:;其余命中不带该前缀', async () => {
    const f = baseFs();
    f.writeFile(`/w/logs/${SAMPLE_A}.txt`, 'clean');
    const v = val(await go(f));
    const rel = `${SAMPLE_A}.txt`;
    expect(rulesAt(v, rel)).toContain('path:word:sample:raw@0');
    expect(v.hits.filter((h) => h.rule_id.startsWith('path:')).every((h) => h.offset === 0)).toBe(
      true,
    );
    expect(v.hits.filter((h) => !h.rule_id.startsWith('path:'))).toEqual([]);
  });

  it('目录名与深层路径同样被扫;大小写不分(样本词)', async () => {
    const f = baseFs();
    f.mkdirp(`/w/store/${SAMPLE_B.toUpperCase()}/x`);
    f.writeFile(`/w/store/${SAMPLE_B.toUpperCase()}/x/f`, 'ok');
    const v = val(await go(f));
    expect(rulesAt(v, SAMPLE_B.toUpperCase())).toContain('path:word:sample:raw@0');
    expect(rulesAt(v, `${SAMPLE_B.toUpperCase()}/x/f`)).toContain('path:word:sample:raw@0');
  });

  it('符号链接:不跟随,链接目标串本身当内容扫(目标文件不被打开)', async () => {
    const f = baseFs();
    f.writeFile('/elsewhere-file', `clean ${PROBE}`);
    f.symlink('/w/data/pointer', '/elsewhere-file');
    let v = val(await go(f));
    expect(v.verdict).toBe('clean'); // 目标文件里的密钥不属于面
    expect(f.opened).not.toContain('/elsewhere-file');
    expect(f.opened).not.toContain('/w/data/pointer');
    expect(v.counters.files).toBeGreaterThan(0);
    // 目标串里有词 -> 命中,offset 在目标串内
    f.symlink('/w/data/bad-pointer', `/x/${PROBE}/y`);
    v = val(await go(f));
    expect(rulesAt(v, 'bad-pointer')).toContain(`word:secret:raw@${3 + PROBE.length - 1}`);
  });

  it('隐藏文件 / .git / 被忽略文件都扫;硬链接各扫一次', async () => {
    const f = baseFs();
    f.mkdirp('/repo/.git');
    f.writeFile('/repo/.git/config', `x ${SAMPLE_A}`);
    f.writeFile('/repo/.hidden', `x ${SAMPLE_B}`);
    f.writeFile('/repo/ignored.log', `x ${SAMPLE_A.toUpperCase()}`);
    f.writeFile('/w/data/one', PROBE);
    f.hardlink('/w/data/one', '/w/data/two');
    const v = val(await go(f));
    for (const rel of ['.git/config', '.hidden', 'ignored.log', 'one', 'two']) {
      expect(
        v.hits.some((h) => h.path_sha256_16 === p16(rel) && !h.rule_id.startsWith('path:')),
        rel,
      ).toBe(true);
    }
    expect(v.counters.files).toBe(9); // 4 个捕获文件 + 工作树 3 个 + 数据目录 2 个(硬链接两个名字各算一个)
  });

  it('只读面(工作树)只做词匹配,不跑通用规则;可写面跑(对照在同一输入上)', async () => {
    const C = (...c: number[]): string => String.fromCharCode(...c);
    const alnum = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const blob = `${C(103, 104, 112, 95)}${Array.from({ length: 36 }, (_, i) => alnum[(i * 5 + 1) % 62]).join('')}`; // 前缀 + 36 位
    const f = baseFs();
    f.mkdirp('/repo/node_modules/pkg');
    f.writeFile('/repo/node_modules/pkg/example.js', `// ${blob}\n`);
    f.writeFile('/w/data/same.js', `// ${blob}\n`);
    const v = val(await go(f));
    const wt = v.hits.filter((h) => h.channel_id === 'tool_worktree');
    const dd = v.hits.filter((h) => h.channel_id === 'data_dir');
    expect(dd.map((h) => h.rule_id)).toEqual(['rule:gh_token']);
    expect(wt).toEqual([]);
    expect((v.manifest ?? []).find((e) => e.channel_id === 'tool_worktree')?.files).toBe(1);
  });

  it('跨块命中恰报一次:词跨 64KiB 块边界,偏移 = 最后一个字节', async () => {
    const f = baseFs();
    const pad = 65536 - 5;
    f.writeFile(
      '/w/data/big',
      Buffer.concat([Buffer.alloc(pad, 0x2e), Buffer.from(PROBE), Buffer.from('.tail')]),
    );
    const v = val(await go(f));
    const raw = v.hits.filter((h) => h.rule_id === 'word:secret:raw');
    expect(raw).toEqual([
      {
        channel_id: 'data_dir',
        path_sha256_16: p16('big'),
        offset: pad + PROBE.length - 1,
        rule_id: 'word:secret:raw',
      },
    ]);
  });

  it('转义序列在实际读取边界内部被切开:JSON 的 \\uXXXX 与百分号的 %HH 仍报出,偏移 = 最后一个字节', async () => {
    const raw = Buffer.from(PROBE, 'utf8');
    const forms: Array<[string, Buffer, number]> = [
      [
        'json',
        Buffer.from(Array.from(raw, (b) => `\\u${b.toString(16).padStart(4, '0')}`).join('')),
        3, // 边界落在第一个转义内部(`\u0` 之后)
      ],
      [
        'pct',
        Buffer.from(Array.from(raw, (b) => `%${b.toString(16).padStart(2, '0')}`).join('')),
        4, // 边界落在第二个转义内部
      ],
    ];
    for (const [name, enc, cutAt] of forms) {
      const pad = 65536 - cutAt;
      const f = baseFs();
      f.writeFile('/w/data/big', Buffer.concat([Buffer.alloc(pad, 0x2e), enc, Buffer.from('.')]));
      const v = val(await go(f));
      const hits = v.hits.filter((h) => h.rule_id === `word:secret:${name}`);
      expect(hits, name).toEqual([
        {
          channel_id: 'data_dir',
          path_sha256_16: p16('big'),
          offset: pad + enc.length - 1,
          rule_id: `word:secret:${name}`,
        },
      ]);
      // 对照:同样内容放进短文件(不跨块)也报同一规则
      const g = baseFs();
      g.writeFile('/w/data/small', Buffer.concat([Buffer.from('..'), enc]));
      expect(
        val(await go(g)).hits.some((h) => h.rule_id === `word:secret:${name}`),
        name,
      ).toBe(true);
    }
  });

  it('链接目标串与普通文件同口径受单项上限约束', async () => {
    const f = baseFs();
    f.symlink('/w/data/ln', 'x'.repeat(100));
    expect(val(await go(f)).verdict).toBe('clean'); // 对照:默认上限下可扫
    expect(outcome(await go(f, { limits: { fileBytes: 50 } }))).toEqual(failedWith('limit'));
  });

  it('植入任一支持的变体于文件内容中,被报出(经完整的文件管线)', async () => {
    const variants = ['raw', 'json', 'pct', 'b64', 'b64url', 'hex'] as const;
    for (const [i, variant] of variants.entries()) {
      const f = baseFs();
      f.writeFile(
        '/w/out/x.bin',
        Buffer.concat([
          Buffer.from([0xff, 0x00]),
          plant(PROBE, variant, rndOf(i + 1), false),
          Buffer.from([0xfe]),
        ]),
      );
      const v = val(await go(f));
      expect(
        v.hits.some((h) => h.rule_id === `word:secret:${variant}`),
        variant,
      ).toBe(true);
    }
  });

  it('命中顺序与目录枚举顺序无关', async () => {
    const mk = (): LeakMemFs => {
      const f = baseFs();
      for (const n of ['a', 'b', 'c', 'd']) f.writeFile(`/w/data/${n}`, `${n} ${PROBE}`);
      return f;
    };
    const a = val(await go(mk()));
    const f2 = mk();
    f2.hooks.readdir = (_p, _c, names) => [...names].reverse();
    const b = val(await go(f2));
    expect(b.hits).toEqual(a.hits);
    expect(a.hits.length).toBeGreaterThan(3);
  });
});

describe('枚举、覆盖对账与身份', () => {
  const data = (f: LeakMemFs): void => {
    f.writeFile('/w/data/f.txt', 'same-size-1');
    f.writeFile('/w/data/hidden.txt', 'x');
  };
  it('对照:无干扰时通过', async () => {
    const f = baseFs();
    data(f);
    expect(val(await go(f)).verdict).toBe('clean');
  });
  it('扫描遍历少一个文件(独立枚举多出)-> coverage_mismatch;反过来也是', async () => {
    const a = baseFs();
    data(a);
    a.hooks.readdir = (p, _call, names) =>
      p === '/w/data' ? names.filter((n) => n !== 'hidden.txt') : names;
    expect(outcome(await go(a))).toEqual(failedWith('coverage_mismatch'));
    const b = baseFs();
    data(b);
    // 只让独立枚举的列目录漏一项(稳定地漏,每次都漏):扫描遍历照常看见它,对账必须发现
    b.hooks.listdir = (p, _call, names) =>
      p === '/w/data' ? names.filter((n) => n !== 'hidden.txt') : names;
    expect(outcome(await go(b))).toEqual(failedWith('coverage_mismatch'));
  });
  it('扫描后、枚举前:同长改写 / 替换对象 / 链接目标变化 -> surface_changed', async () => {
    const mk = (hook: (f: LeakMemFs) => void): LeakMemFs => {
      const f = baseFs();
      data(f);
      f.symlink('/w/data/lnk', '/target-aaaa');
      f.hooks.listdir = (p, call, names) => {
        if (p === '/w/data' && call === 0) hook(f);
        return names;
      };
      return f;
    };
    expect(outcome(await go(mk((f) => f.overwrite('/w/data/f.txt', 'same-size-2'))))).toEqual(
      failedWith('surface_changed'),
    );
    expect(outcome(await go(mk((f) => f.replace('/w/data/f.txt', 'same-size-1'))))).toEqual(
      failedWith('surface_changed'),
    );
    expect(outcome(await go(mk((f) => f.setTarget('/w/data/lnk', '/target-bbbb'))))).toEqual(
      failedWith('surface_changed'),
    );
    expect(outcome(await go(mk((f) => f.touch('/w/data/f.txt'))))).toEqual(
      failedWith('surface_changed'),
    );
  });
  it('读的过程中追加 / 同长改写 / 身份变化 -> surface_changed', async () => {
    const mk = (hook: (f: LeakMemFs) => void): LeakMemFs => {
      const f = baseFs();
      data(f);
      f.hooks.beforeRead = (p, call) => {
        if (p === '/w/data/f.txt' && call === 0) hook(f);
      };
      return f;
    };
    expect(outcome(await go(mk((f) => f.append('/w/data/f.txt', 'more'))))).toEqual(
      failedWith('surface_changed'),
    );
    expect(outcome(await go(mk((f) => f.overwrite('/w/data/f.txt', 'same-size-2'))))).toEqual(
      failedWith('surface_changed'),
    );
    const g = baseFs();
    data(g);
    g.hooks.fstat = (p, n, st) =>
      p === '/w/data/f.txt' && n === 1 ? { ...st, size: st.size + 1 } : st;
    expect(outcome(await go(g))).toEqual(failedWith('surface_changed'));
    // 只改读后 fstat 的 ino(大小、mtime、读到的字节数都不变):身份比较本身必须能拒
    const h = baseFs();
    data(h);
    h.hooks.fstat = (p, n, st) =>
      p === '/w/data/f.txt' && n === 1 ? { ...st, ino: '999999' } : st;
    expect(outcome(await go(h))).toEqual(failedWith('surface_changed'));
  });
  it('列出后文件消失 -> surface_changed', async () => {
    const f = baseFs();
    data(f);
    f.hooks.readdir = (p, call, names) => {
      if (p === '/w/data' && call === 0) {
        const out = [...names];
        f.remove('/w/data/hidden.txt'); // 名字已列出,随后消失
        return out;
      }
      return names;
    };
    expect(outcome(await go(f))).toEqual(failedWith('surface_changed'));
  });
  it('FIFO / socket / 设备 -> unsupported_kind(可写面与工作树都一样,不跳过)', async () => {
    for (const kind of ['fifo', 'socket', 'device'] as const) {
      for (const dir of ['/w/data', '/repo']) {
        const f = baseFs();
        f.special(`${dir}/odd`, kind);
        expect(outcome(await go(f)), `${kind} ${dir}`).toEqual(failedWith('unsupported_kind'));
      }
    }
  });
  it('名字不能无损往返(含非 UTF-8 文件名被替换成 U+FFFD)-> surface_unreadable,不跳过', async () => {
    const f = baseFs();
    f.writeFile('/w/data/bad�name', 'x');
    expect(outcome(await go(f))).toEqual(failedWith('surface_unreadable'));
    for (const weird of ['a/b', '..', '.', '', 'x\0y', 'lone\ud800']) {
      const g = baseFs();
      g.writeFile('/w/data/real', 'x');
      g.hooks.readdir = (p, _c, names) => (p === '/w/data' ? [...names, weird] : names);
      expect(outcome(await go(g)), JSON.stringify(weird)).toEqual(failedWith('surface_unreadable'));
    }
    // 对照:合法的非 ASCII 名字照常通过
    const ok = baseFs();
    ok.writeFile('/w/data/é中.txt', 'x');
    expect(val(await go(ok)).verdict).toBe('clean');
  });
  it('空目录合法但计入清单;摘要随内容 / 路径 / mtime 变化,同样的构造可复现', async () => {
    const mk = (): LeakMemFs => {
      const f = baseFs();
      f.mkdirp('/w/data/empty');
      f.writeFile('/w/data/f', 'abc');
      return f;
    };
    const a = val(await go(mk()));
    const b = val(await go(mk()));
    expect(b).toEqual(a);
    const dd = (v: ScanResult) => (v.manifest ?? []).find((e) => e.channel_id === 'data_dir');
    expect([dd(a)?.dirs, dd(a)?.files, dd(a)?.bytes]).toEqual([2, 1, 3]);
    const digest = async (hook: (f: LeakMemFs) => void): Promise<string | null | undefined> => {
      const f = mk();
      hook(f);
      return dd(val(await go(f)))?.tree_sha256;
    };
    const base = dd(a)?.tree_sha256;
    expect(await digest((f) => f.overwrite('/w/data/f', 'abd'))).not.toBe(base);
    expect(await digest((f) => f.touch('/w/data/f'))).not.toBe(base);
    // 内容变量单独隔离:两个同序构造的夹具,元数据逐项相同、仅内容不同(等长),摘要必须不同
    const twin = async (
      content: string,
    ): Promise<{
      digest: string | null | undefined;
      files: number | undefined;
      bytes: number | undefined;
    }> => {
      const f = baseFs();
      f.writeFile('/w/data/f', content);
      const e = dd(val(await go(f)));
      return { digest: e?.tree_sha256, files: e?.files, bytes: e?.bytes };
    };
    const t1 = await twin('abc');
    const t2 = await twin('abd');
    expect([t1.files, t1.bytes]).toEqual([t2.files, t2.bytes]);
    expect(t1.digest).not.toBe(t2.digest);
    expect(
      await digest((f) => {
        f.remove('/w/data/f');
        f.writeFile('/w/data/g', 'abc');
      }),
    ).not.toBe(base);
    expect(await digest((f) => f.mkdirp('/w/data/empty2'))).not.toBe(base);
    expect(await digest(() => undefined)).toBe(base);
  });
});

describe('容器魔数', () => {
  const MAGIC: Array<[string, number[]]> = [
    ['gzip', [0x1f, 0x8b, 0x08, 0x00, 0x00]],
    ['gzip 恰 3 字节', [0x1f, 0x8b, 0x08]],
    ['zip', [0x50, 0x4b, 0x03, 0x04, 0x00]],
    ['zip 空档', [0x50, 0x4b, 0x05, 0x06]],
    ['zstd', [0x28, 0xb5, 0x2f, 0xfd, 0x00]],
  ];
  it('可写面开头为魔数 -> container;只读面只计数', async () => {
    for (const [name, bytes] of MAGIC) {
      const f = baseFs();
      f.writeFile('/w/data/c.bin', Buffer.from(bytes));
      expect(outcome(await go(f)), name).toEqual(failedWith('container'));
      const g = baseFs();
      g.writeFile('/repo/c.bin', Buffer.from(bytes));
      const v = val(await go(g));
      expect(v.verdict, name).toBe('clean');
      expect(v.counters.uninspected_containers, name).toBe(1);
    }
  });
  it('对照:近似但不是魔数的字节 / 魔数不在开头 -> 不算容器', async () => {
    for (const bytes of [
      [0x1f, 0x8b, 0x09],
      [0x50, 0x4b, 0x03, 0x05],
      [0x00, 0x1f, 0x8b, 0x08],
      [0x28, 0xb5, 0x2f],
    ]) {
      const f = baseFs();
      f.writeFile('/w/data/c.bin', Buffer.from(bytes));
      const v = val(await go(f));
      expect(v.verdict).toBe('clean');
      expect(v.counters.uninspected_containers).toBe(0);
    }
  });
});

describe('上限:超出即失败;命中数达到上限即停并以 HIT 结束', () => {
  it('文件数 / 单文件字节 / 总字节 -> limit', async () => {
    const f = baseFs();
    for (let i = 0; i < 5; i++) f.writeFile(`/w/data/f${i}`, 'x'.repeat(100));
    expect(val(await go(f)).verdict).toBe('clean'); // 对照:默认上限下通过
    expect(outcome(await go(f, { limits: { files: 8 } }))).toEqual(failedWith('limit'));
    expect(outcome(await go(f, { limits: { fileBytes: 99 } }))).toEqual(failedWith('limit'));
    expect(outcome(await go(f, { limits: { totalBytes: 300 } }))).toEqual(failedWith('limit'));
  });
  it('单文件分块读:目标文件被分多次读完,每次请求与返回都不超过 64KiB,尾部确实被扫描', async () => {
    const f = baseFs();
    f.writeFile('/w/data/big', Buffer.concat([Buffer.alloc(200_000, 0x61), Buffer.from(PROBE)]));
    const v = val(await go(f));
    const mine = f.readLog.filter((r) => r.path === '/w/data/big');
    expect(mine.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...mine.map((r) => r.len))).toBeLessThanOrEqual(65536);
    expect(Math.max(...mine.map((r) => r.got))).toBeLessThanOrEqual(65536);
    expect(mine.reduce((a, r) => a + r.got, 0)).toBe(200_000 + PROBE.length);
    // 尾部的合成标记被报出:偏移 = 文件最后一个字节
    expect(
      v.hits.some(
        (h) => h.rule_id === 'word:secret:raw' && h.offset === 200_000 + PROBE.length - 1,
      ),
    ).toBe(true);
    // 超过 fileBytes 的文件:lstat 的 size 已超就不打开
    const g = baseFs();
    g.writeFile('/w/data/big', Buffer.alloc(200_000, 0x61));
    expect(outcome(await go(g, { limits: { fileBytes: 100_000 } }))).toEqual(failedWith('limit'));
    expect(g.opened.filter((x) => x.startsWith('/w/data'))).toEqual([]);
  });
  it('命中数达上限:verdict hit + hits_truncated,manifest 为 null;不是 clean', async () => {
    const f = baseFs();
    for (let i = 0; i < 6; i++) f.writeFile(`/w/data/h${i}`, `${PROBE} ${SAMPLE_A}`);
    const full = val(await go(f));
    expect(full.hits.length).toBeGreaterThan(5);
    expect(full.hits_truncated).toBe(false);
    const cut = val(await go(f, { limits: { hits: 4 } }));
    expect(cut.verdict).toBe('hit');
    expect(cut.hits_truncated).toBe(true);
    expect(cut.hits.length).toBe(4);
    expect(cut.manifest).toBeNull();
    expect(cut.counters.hits).toBe(4);
  });
  it('重复词(样本里同一个词写两遍)与多个变体不让同一四元组重复出现', async () => {
    const f = baseFs();
    f.writeFile(
      '/home/u/words/samples.txt',
      `${SAMPLE_A}\n${SAMPLE_A}\n${SAMPLE_A.toUpperCase()}\n`,
      0o600,
    );
    f.writeFile('/w/data/f', SAMPLE_A);
    const v = val(await go(f));
    const keys = v.hits.map((h) => `${h.channel_id}|${h.path_sha256_16}|${h.offset}|${h.rule_id}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(v.hits.filter((h) => h.rule_id === 'word:sample:raw').length).toBe(1);
  });
});

describe('失败口径:封闭枚举,不传播底层异常 / 路径 / 词', () => {
  it('端口抛出带独有标记的异常:结果与错误里都没有该标记,reason 在封闭枚举内', async () => {
    const marker = `leak-marker-${synth('exc')}`;
    for (const op of [
      'lstat',
      'realpath',
      'opendir',
      'listdir',
      'open',
      'read',
      'fstat',
      'readlink',
    ]) {
      const f = baseFs();
      f.writeFile('/w/data/f', 'abc');
      f.symlink('/w/data/l', '/t');
      f.hooks.throwOn = (o, p) =>
        o === op && p.startsWith('/w/') ? new Error(`${marker} ${p}`) : undefined;
      const r = await go(f);
      expect(r.ok, op).toBe(false);
      const dump = JSON.stringify(r) + String((r as { message?: string }).message);
      expect(dump, op).not.toContain(marker);
      expect(dump, op).not.toContain('/w/');
      const reason = r.ok ? '' : (r.detail as { reason: string }).reason;
      expect((LEAK_REASONS as readonly string[]).includes(reason), `${op}:${reason}`).toBe(true);
    }
  });
  it('抛出的真实 KwError(带 cause 与额外 detail)也被重建:确实拒绝,封闭形状,无 cause', async () => {
    const f = baseFs();
    f.writeFile('/w/data/f', 'abc');
    const marker = `kw-${synth('kw')}`;
    f.hooks.throwOn = (o, p) =>
      o === 'open' && p === '/w/data/f'
        ? Object.assign(new KwError('E_LEAK_SCAN_FAILED', { reason: 'limit', extra: marker }), {
            cause: new Error(marker),
          })
        : undefined;
    const vocab = await loadVocab(f);
    const e = await rejection(
      scanSurfaces({
        fs: f,
        vocab,
        runLocation: 'local',
        surfaces: LOCAL_ROOTS,
        receipts: receiptsOf(LOCAL_ROOTS as Roots, 'local'),
      }),
    );
    expect(e).not.toBeUndefined();
    const x = e as {
      code?: string;
      detail?: Record<string, unknown>;
      message?: string;
      cause?: unknown;
    };
    expect([x.code, Object.keys(x.detail ?? {}), x.message, x.cause]).toEqual([
      'E_LEAK_SCAN_FAILED',
      ['reason'],
      'E_LEAK_SCAN_FAILED',
      undefined,
    ]);
    expect(x.detail?.['reason']).toBe('surface_unreadable'); // open 的 I/O 错误:不按外来错误自称的 reason('limit')采信
    expect(JSON.stringify(x.detail) + String(x.message)).not.toContain(marker);
  });
  it('词表已 dispose / 不是词表 / 运行地点非法 -> internal', async () => {
    const f = baseFs();
    const v = await loadVocab(f);
    v.dispose();
    expect(outcome(await go(f, { vocab: v }))).toEqual(failedWith('internal'));
    const fake = { matcher: () => ({}), counters: () => ({}) } as unknown as LeakVocabulary;
    expect(outcome(await go(f, { vocab: fake }))).toEqual(failedWith('words_missing'));
    expect(outcome(await go(f, { loc: 'both' as RunLocation }))).toEqual(failedWith('internal'));
  });
  it('failOf / failShape 自检:能区分不同 reason', () => {
    const e = caught(() => {
      throw Object.assign(new Error('E_LEAK_SCAN_FAILED'), {
        code: 'E_LEAK_SCAN_FAILED',
        detail: { reason: 'limit' },
      });
    });
    expect(failShape(e)).toEqual(failOf('limit'));
    expect(failShape(e)).not.toEqual(failOf('internal'));
  });
});

describe('自查评审后的收紧', () => {
  it('词表只认加载器签发的句柄:空词表 / 缺类词表 / 伪造构造都拿不到 clean', async () => {
    const f = baseFs();
    const empty = vocabOf([]);
    const partial = vocabOf([{ cls: 'sample', text: SAMPLE_A }]);
    for (const v of [empty, partial]) {
      expect(outcome(await go(f, { vocab: v as unknown as LeakVocabulary }))).toEqual(
        failedWith('words_missing'),
      );
    }
    expect(failShape(caught(() => new LeakVocabulary(Symbol('x') as never, empty)))).toEqual(
      failOf('words_missing'),
    );
    // 对照:同一个面,加载器签发的词表可以扫
    expect(val(await go(f)).verdict).toBe('clean');
  });

  it('适用性与根表只读一次快照:首次 I/O 期间改原对象不改变本次判定', async () => {
    const f = baseFs();
    const vocab = await loadVocab(f);
    const call = {
      fs: f,
      vocab,
      runLocation: 'remote' as RunLocation,
      surfaces: { ...LOCAL_ROOTS } as Roots,
      receipts: receiptsOf(LOCAL_ROOTS as Roots, 'remote'),
    };
    f.hooks.throwOn = (op, p) => {
      if (op === 'lstat' && p === LOCAL_ROOTS.data_dir)
        (call as { runLocation: RunLocation }).runLocation = 'local';
      return undefined;
    };
    // 远端两项没给根:remote 判定下必须 surface_missing(若读到被改后的 local,它们会被当作不适用而放过)
    expect(outcome(await settled(scanSurfaces(call)))).toEqual(failedWith('surface_missing'));
    expect(call.runLocation).toBe('local');
  });

  it('目录根自己的名字也被扫(命中身份取空路径);文件根按 basename;名字不能无损往返 -> surface_unreadable', async () => {
    const f = baseFs();
    f.mkdirp(`/w/${SAMPLE_A}`);
    f.writeFile(`/w/cap/${SAMPLE_B}.txt`, 'x');
    const v = val(
      await go(f, {
        roots: {
          ...LOCAL_ROOTS,
          storage_root: `/w/${SAMPLE_A}`,
          proc_stdout: `/w/cap/${SAMPLE_B}.txt`,
        },
      }),
    );
    expect(v.hits).toContainEqual({
      channel_id: 'storage_root',
      path_sha256_16: p16(''),
      offset: 0,
      rule_id: 'path:word:sample:raw',
    });
    expect(v.hits).toContainEqual({
      channel_id: 'proc_stdout',
      path_sha256_16: p16(`${SAMPLE_B}.txt`),
      offset: 0,
      rule_id: 'path:word:sample:raw',
    });
    f.mkdirp('/w/bad\uFFFDdir');
    f.writeFile('/w/cap/bad\uFFFD.txt', 'x');
    expect(
      outcome(await go(f, { roots: { ...LOCAL_ROOTS, storage_root: '/w/bad\uFFFDdir' } })),
    ).toEqual(failedWith('surface_unreadable'));
    expect(
      outcome(await go(f, { roots: { ...LOCAL_ROOTS, proc_stdout: '/w/cap/bad\uFFFD.txt' } })),
    ).toEqual(failedWith('surface_unreadable'));
  });

  it('独立枚举的列目录同样校验名字', async () => {
    for (const weird of ['a/b', '..', '', 'bad\uFFFD']) {
      const g = baseFs();
      g.writeFile('/w/data/real', 'x');
      g.hooks.listdir = (p, _c, names) => (p === '/w/data' ? [...names, weird] : names);
      expect(outcome(await go(g)), JSON.stringify(weird)).toEqual(failedWith('surface_unreadable'));
    }
  });

  it('编译状态上限是总量:两台自动机合计超限即失败(cap = 实际用量通过,少 1 失败)', () => {
    const words = [{ cls: 'sample' as const, text: 'abcdefghij' }];
    const used = new CompiledWords(words, DEFAULT_WORD_LIMITS).counters().states;
    expect(used).toBeGreaterThan(40);
    expect(
      caught(() => new CompiledWords(words, { ...DEFAULT_WORD_LIMITS, compiledStates: used })),
    ).toBeUndefined();
    expect(
      failShape(
        caught(
          () => new CompiledWords(words, { ...DEFAULT_WORD_LIMITS, compiledStates: used - 1 }),
        ),
      ),
    ).toEqual(failOf('limit'));
  });

  it('命中数达上限而截断时,保留下来的命中与目录读取顺序无关', async () => {
    const mk = (): LeakMemFs => {
      const f = baseFs();
      for (const n of ['a', 'b', 'c', 'd', 'e', 'f']) f.writeFile(`/w/data/${n}`, `${n} ${PROBE}`);
      return f;
    };
    const a = val(await go(mk(), { limits: { hits: 5 } }));
    const g = mk();
    g.hooks.readdir = (_p, _c, names) => [...names].reverse();
    const b = val(await go(g, { limits: { hits: 5 } }));
    expect(a.hits_truncated).toBe(true);
    expect(b.hits).toEqual(a.hits);
  });

  it('端口抛出带陷阱的 Proxy:最终映射不读取其属性,结果仍是封闭失败', async () => {
    const m1 = `trap-${synth('trap1')}`;
    const m2 = `trap-${synth('trap2')}`;
    for (const op of ['lstat', 'open', 'read', 'listdir']) {
      const f = baseFs();
      f.writeFile('/w/data/f', 'abc');
      f.hooks.throwOn = (o, p) =>
        o === op && p.startsWith('/w/')
          ? new Proxy(new Error(m1), {
              getPrototypeOf() {
                throw new Error(m2);
              },
              get() {
                throw new Error(m2);
              },
            })
          : undefined;
      const r = await go(f);
      expect(r.ok, op).toBe(false);
      const dump = JSON.stringify(r);
      expect(dump, op).not.toContain(m1);
      expect(dump, op).not.toContain(m2);
      expect(outcome(r), op).toMatchObject({
        code: 'E_LEAK_SCAN_FAILED',
        keys: ['reason'],
        message: 'E_LEAK_SCAN_FAILED',
      });
    }
  });
});

describe('自查评审第 2 轮的收紧', () => {
  const callOf = async (
    f: LeakMemFs,
    extra: Partial<ScanSurfacesInput> = {},
  ): Promise<ScanSurfacesInput> => ({
    fs: f,
    vocab: await loadVocab(f),
    runLocation: 'local',
    surfaces: { ...LOCAL_ROOTS },
    receipts: receiptsOf(LOCAL_ROOTS as Roots, 'local'),
    ...extra,
  });

  it('原型伪造的词表(自带 matcher / counters)拿不到 clean:按签发登记识别,不调用对象上的方法', async () => {
    const f = baseFs();
    f.writeFile('/w/data/leak', `x ${PROBE}`);
    // 原型已冻结:自有属性只能用 defineProperty 放上去(赋值会被继承的只读属性挡住)
    const forged = Object.create(LeakVocabulary.prototype, {
      matcher: { value: () => vocabOf([]).matcher() },
      counters: { value: () => ({ words: 1, variants: 1, variants_skipped: 0, states: 1 }) },
    }) as unknown;
    expect(outcome(await go(f, { vocab: forged as LeakVocabulary }))).toEqual(
      failedWith('words_missing'),
    );
    // 对照:真正签发的词表在同一个面上报出命中
    expect(val(await go(f)).verdict).toBe('hit');
  });

  it('端口引用与凭据在首个 await 前快照:首次 I/O 期间替换端口 / 改凭据 / 改根表都不影响本次扫描', async () => {
    const f = baseFs();
    const other = baseFs();
    other.writeFile('/w/data/leak', PROBE);
    const call = (await callOf(f)) as {
      fs: LeakMemFs;
      surfaces: Roots;
      receipts: Record<string, CaptureReceipt>;
    } & ScanSurfacesInput;
    f.hooks.throwOn = (op, p) => {
      if (op === 'lstat' && p === LOCAL_ROOTS.data_dir) {
        call.fs = other; // 换端口
        (call.receipts['proc_stdout'] as { closed: boolean }).closed = false; // 改凭据
        call.surfaces.tool_worktree = '/nonexistent'; // 改根表
      }
      return undefined;
    };
    const r = await settled(scanSurfaces(call));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.ok ? r.value.verdict : '').toBe('clean');
    expect(other.opened).toEqual([]);
    expect(call.fs).toBe(other); // 对照:替换确实发生了
  });

  it('命中数上限为 0 -> 拒绝(没有定义)', async () => {
    expect(outcome(await go(baseFs(), { limits: { hits: 0 } }))).toEqual(failedWith('internal'));
  });

  it('命中数恰等于上限就停:排序在后的文件不被打开', async () => {
    const f = baseFs();
    for (const n of ['a', 'b', 'c']) f.writeFile(`/w/data/${n}`, `x ${PROBE}`);
    const full = val(await go(f));
    const per = full.hits.filter((h) => h.path_sha256_16 === p16('a')).length;
    expect(per).toBeGreaterThan(0);
    const g = baseFs();
    for (const n of ['a', 'b', 'c']) g.writeFile(`/w/data/${n}`, `x ${PROBE}`);
    const cut = val(await go(g, { limits: { hits: per } }));
    expect(cut.hits_truncated).toBe(true);
    expect(cut.hits.length).toBe(per);
    expect(cut.manifest).toBeNull();
    expect(g.opened).toContain('/w/data/a');
    expect(g.opened).not.toContain('/w/data/b');
    expect(g.opened).not.toContain('/w/data/c');
  });

  it('目录项数超过剩余条目额度:在访问条目之前失败;独立枚举的列目录把剩余额度交给端口,端口在读到 max+1 个时就停', async () => {
    const f = baseFs();
    for (let i = 0; i < 6; i++) f.writeFile(`/w/data/f${i}`, 'x');
    expect(outcome(await go(f, { limits: { files: 3 } }))).toEqual(failedWith('limit'));
    expect(f.opened.filter((p) => p.startsWith('/w/data'))).toEqual([]);
    // 独立枚举直接调用:额度 4,根 1 个条目已计,列目录收到 3;6 个条目超限
    const g = baseFs();
    for (let i = 0; i < 6; i++) g.writeFile(`/w/data/f${i}`, 'x');
    const e = await rejection(enumerateIndependent(g, '/w/data', '', new EntryQuota(4)));
    expect(failShape(e)).toEqual(failOf('limit'));
    expect(g.listdirMax).toEqual([3]);
    // 对照:额度够时通过
    const ok = await rejection(enumerateIndependent(g, '/w/data', '', new EntryQuota(100)));
    expect(ok).toBeUndefined();
  });

  it('别名下的重叠:一个面的根对象(硬链接)出现在另一个面的条目里 -> surface_overlap', async () => {
    const f = baseFs();
    f.hardlink(LOCAL_ROOTS.proc_stderr, '/w/data/inside-alias');
    expect(outcome(await go(f))).toEqual(failedWith('surface_overlap'));
    // 对照:没有这个别名时通过
    expect(val(await go(baseFs())).verdict).toBe('clean');
  });

  it('各端口抛出带 cause 与额外 detail 的真实 KwError:直接取拒绝值,封闭形状、无 cause、不采信自称的 reason', async () => {
    const marker = `kw-${synth('kw2')}`;
    for (const op of [
      'lstat',
      'realpath',
      'opendir',
      'listdir',
      'open',
      'read',
      'fstat',
      'readlink',
    ]) {
      const f = baseFs();
      f.writeFile('/w/data/f', 'abc');
      f.symlink('/w/data/l', '/t');
      f.hooks.throwOn = (o, p) =>
        o === op && p.startsWith('/w/')
          ? Object.assign(
              new KwError('E_LEAK_SCAN_FAILED', { reason: 'container', extra: marker }),
              { cause: new Error(marker) },
            )
          : undefined;
      const e = await rejection(scanSurfaces(await callOf(f)));
      expect(e, op).not.toBeUndefined();
      const x = e as {
        code?: string;
        detail?: Record<string, unknown>;
        message?: string;
        cause?: unknown;
      };
      expect([x.code, Object.keys(x.detail ?? {}), x.message, x.cause], op).toEqual([
        'E_LEAK_SCAN_FAILED',
        ['reason'],
        'E_LEAK_SCAN_FAILED',
        undefined,
      ]);
      expect((LEAK_REASONS as readonly string[]).includes(x.detail?.['reason'] as string), op).toBe(
        true,
      );
      expect(x.detail?.['reason'], op).not.toBe('container');
      expect(JSON.stringify(x.detail) + String(x.message), op).not.toContain(marker);
    }
  });
});

describe('验收修复 B1 / B3:列目录前后全部元数据 + 发现时预占额度', () => {
  const data = (f: LeakMemFs): void => {
    f.writeFile('/w/data/f.txt', 'same-size-1');
    f.writeFile('/w/data/hidden.txt', 'x');
  };
  const dataOpened = (f: LeakMemFs): string[] => f.opened.filter((p) => p.startsWith('/w/data'));

  it('独立枚举:listdir 返回旧名单后立刻新增文件(目录 mtime / mode 变)-> surface_changed;对照:无干扰时通过', async () => {
    const control = baseFs();
    data(control);
    expect(val(await go(control)).verdict).toBe('clean');
    for (const change of [
      (f: LeakMemFs): void => {
        f.writeFile('/w/data/late', 'y');
        f.touch('/w/data');
      },
      (f: LeakMemFs): void => f.setMode('/w/data', 0o700),
    ]) {
      const f = baseFs();
      data(f);
      f.hooks.listdir = (p, call, names) => {
        if (p === '/w/data' && call === 0) change(f);
        return names; // 旧名单
      };
      expect(outcome(await go(f))).toEqual(failedWith('surface_changed'));
    }
  });

  it('独立枚举:列目录前后目录消失(后置 lstat 或 listdir 本身 FsNotFound)-> surface_changed,与扫描侧同一分类', async () => {
    const mk = (): LeakMemFs => {
      const f = baseFs();
      data(f);
      return f;
    };
    const gone = mk();
    gone.hooks.listdir = (p, call, names) => {
      if (p === '/w/data' && call === 0) gone.remove('/w/data'); // 返回旧名单,随后目录消失
      return names;
    };
    expect(outcome(await go(gone))).toEqual(failedWith('surface_changed'));
    const nf = mk();
    nf.hooks.throwOn = (op, p) =>
      op === 'listdir' && p === '/w/data' ? new FsNotFoundError(p) : undefined;
    expect(outcome(await go(nf))).toEqual(failedWith('surface_changed'));
  });

  it('扫描侧:opendir 列完后目录元数据变了 -> surface_changed,且在访问任何子项之前就停(零打开)', async () => {
    const control = baseFs();
    data(control);
    expect(val(await go(control)).verdict).toBe('clean');
    expect(dataOpened(control)).toContain('/w/data/f.txt'); // 对照路径里确实会打开子文件
    const f = baseFs();
    data(f);
    f.hooks.readdir = (p, call, names) => {
      if (p === '/w/data' && call === 0) {
        f.writeFile('/w/data/late', 'y');
        f.touch('/w/data');
      }
      return names;
    };
    expect(outcome(await go(f))).toEqual(failedWith('surface_changed'));
    expect(dataOpened(f)).toEqual([]);
  });

  it('多层宽目录:额度在发现时预占(待访问的也算),超额在列到那一层时就失败,之前不打开任何文件', async () => {
    const mk = (): LeakMemFs => {
      const f = baseFs();
      f.mkdirp('/w/data/a');
      f.mkdirp('/w/data/b');
      for (let i = 0; i < 8; i++) f.writeFile(`/w/data/a/a${i}`, 'x');
      f.writeFile('/w/data/b/b0', 'x');
      return f;
    };
    // 条目总数 = data_dir 树 12(根 + a + b + a 的 8 个 + b 的 1 个)+ 其余 9 个面的根 = 21
    const ok = mk();
    expect(val(await go(ok, { limits: { files: 21 } })).verdict).toBe('clean');
    expect(outcome(await go(mk(), { limits: { files: 20 } }))).toEqual(failedWith('limit'));
    // 额度 10:根 1 + [a, b] 2 = 3,列 a 时再预占 8 -> 11 > 10,此刻失败;a 下的文件一个都没打开
    const f = mk();
    expect(outcome(await go(f, { limits: { files: 10 } }))).toEqual(failedWith('limit'));
    expect(dataOpened(f)).toEqual([]);
    expect(dataOpened(ok).length).toBeGreaterThan(0); // 对照:放行时确实会打开
  });

  it('扫描侧的额度也跨面累计:差一个额度时,最后一个面里的文件在打开之前就被拒', async () => {
    const mk = (): LeakMemFs => {
      const f = baseFs();
      f.writeFile('/w/data/x', 'x');
      f.writeFile('/repo/last', 'x');
      return f;
    };
    const ok = mk();
    const c = val(await go(ok)).counters;
    expect(ok.opened).toContain('/repo/last'); // 对照:额度足够时会打开
    const total = c.files + c.dirs;
    expect(val(await go(mk(), { limits: { files: total } })).verdict).toBe('clean');
    const f = mk();
    expect(outcome(await go(f, { limits: { files: total - 1 } }))).toEqual(failedWith('limit'));
    expect(f.opened).toContain('/w/data/x');
    expect(f.opened).not.toContain('/repo/last');
  });

  it('独立枚举同样在发现时预占:列 a 时额度只剩 7,端口收到的上限是 7 而不是「总额 - 已访问」', async () => {
    const f = baseFs();
    f.mkdirp('/w/data/a');
    f.mkdirp('/w/data/b');
    for (let i = 0; i < 8; i++) f.writeFile(`/w/data/a/a${i}`, 'x');
    const e = await rejection(enumerateIndependent(f, '/w/data', '', new EntryQuota(10)));
    expect(failShape(e)).toEqual(failOf('limit'));
    expect(f.listdirMax).toEqual([9, 7]);
  });

  it('扫描入口:独立枚举的剩余额度跨面递减(端口收到的上限逐面减少,不是每个面重新满额)', async () => {
    const f = baseFs();
    for (const d of ['/w/data', '/w/store'])
      for (const n of ['x1', 'x2', 'x3']) f.writeFile(`${d}/${n}`, 'x');
    expect(val(await go(f, { limits: { files: 40 } })).verdict).toBe('clean');
    // 面序:data_dir(根 1 + 3 个名)、storage_root、external_out、proc_*(文件)、logs、error_output、batch_artifacts、pr_draft、tool_worktree
    expect(f.listdirMax).toEqual([39, 35, 31, 28, 26, 24]);
  });

  it('多个面共用一个额度:每个面单独都放得下,合计超额即 limit(独立枚举不会给每个面重新满额)', async () => {
    const f = baseFs();
    for (const d of ['/w/data', '/w/store']) {
      f.writeFile(`${d}/x1`, 'x');
      f.writeFile(`${d}/x2`, 'x');
    }
    const q = new EntryQuota(5);
    expect(await rejection(enumerateIndependent(f, '/w/data', '', q))).toBeUndefined();
    expect(q.remaining).toBe(2);
    expect(failShape(await rejection(enumerateIndependent(f, '/w/store', '', q)))).toEqual(
      failOf('limit'),
    );
    // 对照:额度够两个面时都通过
    const q2 = new EntryQuota(6);
    expect(await rejection(enumerateIndependent(f, '/w/data', '', q2))).toBeUndefined();
    expect(await rejection(enumerateIndependent(f, '/w/store', '', q2))).toBeUndefined();
  });
});

describe('验收修复 B4 / B5:封闭 reason 与不触发陷阱', () => {
  it('leakFail 运行时按冻结白名单校验 reason:非法值只映射为 internal,输出不含输入原文', () => {
    const text = `leak-${synth('reason')}`;
    for (const bad of [text, '', ' container', 42, null, { toString: () => text }, ['limit']]) {
      const e = leakFail(bad as never);
      expect(failShape(e), String(bad)).toEqual(failOf('internal'));
      expect(JSON.stringify({ c: e.code, d: e.detail, m: e.message })).not.toContain(text);
      expect(failShape(toLeakFail(e))).toEqual(failOf('internal'));
      expect(failShape(mapIo(new Error(text), bad as never))).toEqual(failOf('internal'));
    }
    // 合法值照常
    expect(failShape(leakFail('limit'))).toEqual(failOf('limit'));
    // 白名单不能经导出数组被改:冻结,且私有集合是副本
    expect(Object.isFrozen(LEAK_REASONS)).toBe(true);
    expect(caught(() => (LEAK_REASONS as unknown as string[]).push(text))).toBeInstanceOf(
      TypeError,
    );
    expect(failShape(leakFail(text as never))).toEqual(failOf('internal'));
  });

  /** 任何陷阱查找都计数的 Proxy(handler 自己也是 Proxy:引擎每对该对象做一次操作都要先到 handler 上取陷阱)。 */
  const counting = <T extends object>(target: T): { p: T; traps: () => number } => {
    let n = 0;
    const handler = new Proxy(
      {},
      {
        get(): undefined {
          n++;
          return undefined;
        },
      },
    ) as ProxyHandler<T>;
    return { p: new Proxy(target, handler), traps: () => n };
  };

  it('端口各步骤抛出 Proxy 包装的 FsNotFoundError:陷阱调用数为 0,按「不认识」兜底为 surface_unreadable;真实对象仍按缺失 / 变化分类', async () => {
    const mk = (): LeakMemFs => {
      const f = baseFs();
      f.writeFile('/w/data/f', 'abc');
      f.symlink('/w/data/l', '/t');
      return f;
    };
    for (const op of ['lstat', 'open', 'readlink', 'opendir', 'listdir']) {
      const c = counting(new FsNotFoundError('x'));
      const f = mk();
      f.hooks.throwOn = (o, p) => (o === op && p.startsWith('/w/') ? c.p : undefined);
      expect(outcome(await go(f)), op).toEqual(failedWith('surface_unreadable'));
      expect(c.traps(), op).toBe(0);
    }
    // 原型链上带 Proxy 的错误同样不触发陷阱
    const proto = counting(FsNotFoundError.prototype);
    const weird = Object.create(proto.p) as Error;
    const f = mk();
    f.hooks.throwOn = (o, p) => (o === 'lstat' && p.startsWith('/w/') ? weird : undefined);
    expect(outcome(await go(f))).toEqual(failedWith('surface_unreadable'));
    expect(proto.traps()).toBe(0);
    // DirTooLargeError:真实对象 -> limit;Proxy 包装 -> 不认识(兜底),陷阱数 0
    const big = mk();
    big.hooks.throwOn = (o, p) =>
      o === 'listdir' && p === '/w/data' ? new DirTooLargeError() : undefined;
    expect(outcome(await go(big))).toEqual(failedWith('limit'));
    const bigProxy = counting(new DirTooLargeError());
    const big2 = mk();
    big2.hooks.throwOn = (o, p) => (o === 'listdir' && p === '/w/data' ? bigProxy.p : undefined);
    expect(outcome(await go(big2))).toEqual(failedWith('surface_unreadable'));
    expect(bigProxy.traps()).toBe(0);
    // 对照:未包装的真实 FsNotFoundError 被认出来
    const g = mk();
    g.hooks.throwOn = (o, p) =>
      o === 'lstat' && p === LOCAL_ROOTS.data_dir ? new FsNotFoundError(p) : undefined;
    expect(outcome(await go(g))).toEqual(failedWith('surface_missing'));
    const h = mk();
    h.hooks.throwOn = (o, p) =>
      o === 'open' && p === '/w/data/f' ? new FsNotFoundError(p) : undefined;
    expect(outcome(await go(h))).toEqual(failedWith('surface_changed'));
  });
});

describe('验收修复 C1:合法句柄的匹配行为改写不得让扫描漏报', () => {
  it('改写实例 / 原型 / 编译产物 / 规则集的各种尝试都被拒(TypeError),扫描仍报出命中', async () => {
    const f = baseFs();
    f.writeFile('/w/data/leak', `x ${PROBE}`);
    const vocab = await loadVocab(f);
    const words = compiledOf(vocab) as CompiledWords;
    const m = words.matcher();
    const dead = (): { feed(): void; end(): void } => ({
      feed: () => undefined,
      end: () => undefined,
    });
    const rec = (o: unknown): Record<string, unknown> => o as Record<string, unknown>;
    const attempts: Record<string, () => unknown> = {
      'matcher.stream = ': () => (rec(m)['stream'] = dead),
      'defineProperty(matcher)': () => Object.defineProperty(m, 'stream', { value: dead }),
      'setPrototypeOf(matcher)': () => Object.setPrototypeOf(m, { stream: dead }),
      'LeakMatcher.prototype.stream = ': () => (rec(LeakMatcher.prototype)['stream'] = dead),
      'words.matcher = ': () => (rec(words)['matcher'] = () => ({ stream: dead })),
      'CompiledWords.prototype.matcher = ': () =>
        (rec(CompiledWords.prototype)['matcher'] = () => ({ stream: dead })),
      'vocab.counters = ': () => (rec(vocab)['counters'] = () => ({})),
      'LeakVocabulary.prototype.counters = ': () =>
        (rec(LeakVocabulary.prototype)['counters'] = () => ({})),
      'Automaton.prototype.step = ': () => (rec(Automaton.prototype)['step'] = () => undefined),
      'RuleSet.prototype.instantiate = ': () => (rec(RuleSet.prototype)['instantiate'] = dead),
    };
    for (const [name, attempt] of Object.entries(attempts))
      expect(caught(attempt), name).toBeInstanceOf(TypeError);
    // 规则集的实例同样冻结:自有属性覆盖(defineProperty)也被拒
    const rs = createRuleSet();
    expect(
      caught(() => Object.defineProperty(rs, 'instantiate', { value: dead })),
      'RuleSet instance',
    ).toBeInstanceOf(TypeError);
    for (const x of [vocab, words, m, rs, LeakMatcher.prototype, CompiledWords.prototype])
      expect(Object.isFrozen(x)).toBe(true);
    const v = val(await go(f, { vocab }));
    expect(v.verdict).toBe('hit');
    expect(v.hits.some((h) => h.rule_id === 'word:secret:raw')).toBe(true);
  });
});

describe('验收修复 D / E:只让一道检查能看出差异的用例', () => {
  const small = (f: LeakMemFs): void => {
    f.writeFile('/w/data/f.txt', 'same-size-1');
  };
  const readsOf = (f: LeakMemFs, path: string): number =>
    f.readLog.filter((r) => r.path === path).length;

  it('D1 提前 EOF:元数据全不变,只有读端提前结束 -> surface_changed', async () => {
    const control = baseFs();
    small(control);
    expect(val(await go(control)).verdict).toBe('clean');
    const f = baseFs();
    small(f);
    f.hooks.readOut = (p, call, out) =>
      p === '/w/data/f.txt' ? (call === 0 ? out.subarray(0, 4) : new Uint8Array(0)) : out;
    expect(outcome(await go(f))).toEqual(failedWith('surface_changed'));
  });

  it('D2 路径集合隔离:同一 inode 的两个硬链接名,两侧各见一个(条目数与其余元数据一致)-> coverage_mismatch', async () => {
    const mk = (): LeakMemFs => {
      const f = baseFs();
      f.writeFile('/w/data/a', 'same');
      f.hardlink('/w/data/a', '/w/data/b');
      return f;
    };
    expect(val(await go(mk())).verdict).toBe('clean'); // 对照:两个名字都看见
    const f = mk();
    f.hooks.readdir = (p, _c, names) => (p === '/w/data' ? names.filter((n) => n !== 'b') : names);
    f.hooks.listdir = (p, _c, names) => (p === '/w/data' ? names.filter((n) => n !== 'a') : names);
    expect(outcome(await go(f))).toEqual(failedWith('coverage_mismatch'));
  });

  it('D3 魔数:PK 07 08 也认;魔数被拆成多次读取(每次 1 字节)仍识别:可写面拒、只读面计数', async () => {
    const magics: Array<[string, number[]]> = [
      ['PK 07 08', [0x50, 0x4b, 0x07, 0x08, 0x00]],
      ['gzip', [0x1f, 0x8b, 0x08, 0x00]],
      ['zip', [0x50, 0x4b, 0x03, 0x04, 0x00]],
      ['zstd', [0x28, 0xb5, 0x2f, 0xfd, 0x00]],
    ];
    const oneByte = (f: LeakMemFs): void => {
      f.hooks.readOut = (_p, _c, out) => out.subarray(0, 1);
    };
    for (const [name, bytes] of magics) {
      const w = baseFs();
      w.writeFile('/w/data/c.bin', Buffer.from(bytes));
      oneByte(w);
      expect(outcome(await go(w)), name).toEqual(failedWith('container'));
      const r = baseFs();
      r.writeFile('/repo/c.bin', Buffer.from(bytes));
      oneByte(r);
      const v = val(await go(r));
      expect(v.counters.uninspected_containers, name).toBe(1);
    }
    // 对照:同样的拆读,非魔数字节不算容器
    const c = baseFs();
    c.writeFile('/w/data/c.bin', Buffer.from([0x50, 0x4b, 0x07, 0x09, 0x00]));
    oneByte(c);
    expect(val(await go(c)).counters.uninspected_containers).toBe(0);
  });

  it('E fd 属性:读后 fstat 的 mtime 不同(之后的 lstat 都正常)-> surface_changed;对照:不改时通过', async () => {
    const control = baseFs();
    small(control);
    control.hooks.fstat = (_p, _c, st) => st;
    expect(val(await go(control)).verdict).toBe('clean');
    const f = baseFs();
    small(f);
    f.hooks.fstat = (p, call, st) =>
      p === '/w/data/f.txt' && call === 1 ? { ...st, mtimeNs: st.mtimeNs + 1n } : st;
    expect(outcome(await go(f))).toEqual(failedWith('surface_changed'));
  });

  it('打开后的第一次 fstat 与列出时不符(换对象 / 换类型 / 换大小)-> surface_changed,且目标文件零次读取', async () => {
    const control = baseFs();
    small(control);
    val(await go(control));
    expect(readsOf(control, '/w/data/f.txt')).toBeGreaterThan(0); // 对照:正常时会读
    const changes: Array<(st: StatLite) => StatLite> = [
      (st) => ({ ...st, ino: `${st.ino}9` }),
      (st) => ({ ...st, kind: 'fifo' }),
      (st) => ({ ...st, size: st.size + 1 }),
    ];
    for (const change of changes) {
      const f = baseFs();
      small(f);
      f.hooks.fstat = (p, call, st) => (p === '/w/data/f.txt' && call === 0 ? change(st) : st);
      expect(outcome(await go(f))).toEqual(failedWith('surface_changed'));
      expect(f.opened).toContain('/w/data/f.txt');
      expect(readsOf(f, '/w/data/f.txt')).toBe(0);
    }
  });

  it('E 读到的字节超过声明大小立即停:超出后不再继续 read', async () => {
    const control = baseFs();
    small(control);
    val(await go(control));
    expect(readsOf(control, '/w/data/f.txt')).toBe(2); // 对照:数据块 + EOF 各一次
    const f = baseFs();
    small(f);
    f.hooks.readOut = (p, call, out) =>
      p === '/w/data/f.txt' && call === 0 ? Buffer.concat([out, Buffer.from('extra')]) : out;
    expect(outcome(await go(f))).toEqual(failedWith('surface_changed'));
    expect(readsOf(f, '/w/data/f.txt')).toBe(1);
  });

  it('E 根的 dev:ino 判据:两个根是同一个对象时在扫描开始前就拒(零打开)', async () => {
    const control = baseFs();
    val(await go(control));
    expect(control.opened.filter((p) => p.startsWith('/w/')).length).toBeGreaterThan(0);
    const f = baseFs();
    f.hardlink(LOCAL_ROOTS.proc_stdout, '/w/cap/stderr-alias.txt');
    expect(
      outcome(await go(f, { roots: { ...LOCAL_ROOTS, proc_stderr: '/w/cap/stderr-alias.txt' } })),
    ).toEqual(failedWith('surface_overlap'));
    expect(f.opened.filter((p) => p.startsWith('/w/'))).toEqual([]);
  });
});
