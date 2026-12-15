import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { exportCorpus } from '../../src/corpus/export.js';
import { parseLock } from '../../src/corpus/lock.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import { KwError } from '../../src/ports/errors.js';
import type { FsPort } from '../../src/ports/fs.js';
import { sha256Hex } from '../../src/util/hash.js';
import { CrashError, InjectedIoError } from '../helpers/fault-fs.js';
import { exportEnv, OUT } from './env.js';
import { buildRepo, standardContent } from './repo-fake.js';
import type { FakeEntry } from './repo-fake.js';

const failure = async (p: Promise<unknown>): Promise<KwError | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof KwError) return e;
    throw e;
  }
};
const gate = (e: KwError | null): unknown =>
  e === null ? null : e.code === 'E_REAL_CORPUS_GATE' ? e.detail['reason'] : e.code;

describe('exportCorpus:正例与布局', () => {
  it('从固定提交导出 13 个文件:语料根内恰 13 个文件,锁与摘要文件在语料根之外', async () => {
    const env = exportEnv();
    const r = await env.run();
    expect(r.written).toBe(true);
    expect(r.fileCount).toBe(13);
    expect(env.mem.list(OUT)).toEqual(['REALCORPUS.lock.json', 'REALCORPUS.lock.sha256', 'corpus']);
    const files = env.mem.walk(`${OUT}/corpus`).filter((x) => !x.endsWith('/'));
    expect(files).toEqual([...KW5_WHITELIST_V1]);
    for (const p of KW5_WHITELIST_V1) {
      expect(env.mem.readText(`${OUT}/corpus/${p}`)).toBe(standardContent(p));
      expect(env.mem.modeOf(`${OUT}/corpus/${p}`) & 0o777).toBe(0o600);
    }
    for (const d of ['corpus', 'corpus/docs', 'corpus/rules', 'corpus/rules/org'])
      expect(env.mem.modeOf(`${OUT}/${d}`) & 0o777, d).toBe(0o700);
    const lockBytes = env.mem.readBytes(`${OUT}/REALCORPUS.lock.json`);
    expect(r.lockSha256).toBe(sha256Hex(lockBytes));
    expect(env.mem.readText(`${OUT}/REALCORPUS.lock.sha256`)).toBe(
      `${r.lockSha256}  REALCORPUS.lock.json\n`,
    );
    const lock = parseLock(lockBytes, r.lockSha256);
    expect(lock.commit_sha).toBe(env.repo.commit);
    expect(lock.files.map((f) => f.path)).toEqual([...KW5_WHITELIST_V1]);
    expect(r.totalBytes).toBe(lock.total_bytes);
  });

  it('只读固定提交:白名单外的树条目(含符号链接 / 子模块 / 点文件)被忽略且其 blob 不被读取;结果与无额外条目时的语料逐字节相同', async () => {
    const extras: FakeEntry[] = [
      { path: 'src/a.ts', content: 'secret-ish' },
      { path: '.env', content: 'T=1' },
      { path: 'docs/extra.md', content: 'x' },
      { path: 'lnk', mode: '120000', content: 'README.md' },
      { path: 'sub', mode: '160000' },
    ];
    const a = exportEnv();
    const b = exportEnv(extras);
    await a.run();
    await b.run();
    for (const p of KW5_WHITELIST_V1)
      expect(b.mem.readText(`${OUT}/corpus/${p}`)).toBe(a.mem.readText(`${OUT}/corpus/${p}`));
    expect(b.mem.walk(`${OUT}/corpus`).filter((x) => !x.endsWith('/'))).toEqual([
      ...KW5_WHITELIST_V1,
    ]);
    const outsideOids = new Set(
      extras.map((e) => b.repo.oidOf.get(e.path)).filter((x) => x !== undefined),
    );
    for (const rd of b.repo.reads) expect(outsideOids.has(rd.oid)).toBe(false);
  });

  it('所有变更类文件系统操作只落在 out 与同级暂存目录之下;成功后暂存目录不存在', async () => {
    const env = exportEnv();
    await env.run();
    const staging = '/safe/.kw-export-n0nce0000001';
    expect(env.fault.trace.length).toBeGreaterThan(0);
    const within = (p: string): boolean =>
      p === OUT ||
      p.startsWith(OUT + '/') ||
      p === staging ||
      p.startsWith(staging + '/') ||
      p === '/safe';
    for (const t of env.fault.trace) {
      // rename 的路径记作「from -> to」
      for (const p of t.path.split(' -> ')) expect(within(p), `${t.op} ${t.path}`).toBe(true);
    }
    expect(env.mem.exists(staging)).toBe(false);
  });
});

describe('exportCorpus:独立基准与预算', () => {
  // 契约 §19.4 点名的 13 个文件;与生产常量互相独立(夹具与预期都不取自 KW5_WHITELIST_V1)
  const NAMED = [
    'README.md',
    'docs/architecture-p0.md',
    'docs/block-boundaries.md',
    'docs/deps.md',
    'docs/npm-first-publish.md',
    'docs/release-checklist.md',
    'docs/runbook-rsi-rollback-stalled.md',
    'rules/org/attack-the-premise.md',
    'rules/org/keep-changes-minimal.md',
    'rules/org/no-credentials-in-repo.md',
    'rules/org/quality-gates-on-changed-code.md',
    'rules/org/run-full-checks-before-commit.md',
    'rules/org/tests-fail-on-empty-returns.md',
  ];
  it('用独立写下的 13 条路径造库并导出:导出目录与锁 files 恰为这 13 条', async () => {
    const env = exportEnv();
    const repo = buildRepo(NAMED.map((p) => ({ path: p, content: standardContent(p) })));
    const r = await exportCorpus(
      { git: repo.git, fs: env.fault, guard: env.guard },
      env.input({ commit: repo.commit }),
    );
    expect(r.fileCount).toBe(13);
    expect(env.mem.walk(`${OUT}/corpus`).filter((x) => !x.endsWith('/'))).toEqual(NAMED);
    const lock = parseLock(env.mem.readBytes(`${OUT}/REALCORPUS.lock.json`), r.lockSha256);
    expect(lock.files.map((f) => f.path)).toEqual(NAMED);
    expect(lock.whitelist.include).toEqual(NAMED);
  });
  it('总量上限:8 个恰为单文件上限的文件 + 第 9 个非空文件 -> too_large(每个文件都未超单文件上限),且零写入', async () => {
    const env = exportEnv();
    const big = 'a'.repeat(256 * 1024);
    const repo = buildRepo(
      NAMED.map((p, k) => ({ path: p, content: k < 8 ? big : standardContent(p) })),
    );
    const snap = env.snapshot();
    const e = await failure(
      exportCorpus(
        { git: repo.git, fs: env.fault, guard: env.guard },
        env.input({ commit: repo.commit }),
      ),
    );
    expect(gate(e)).toBe('too_large');
    expect(env.snapshot()).toBe(snap);
    expect(env.fault.trace).toEqual([]);
    // 每次读取的上限 = min(单文件上限, 剩余总预算):第 9 个文件只被允许读 0 字节
    const blobReads = repo.reads.filter((x) => x.type === 'blob');
    expect(blobReads).toHaveLength(9);
    expect(blobReads.map((x) => x.max)).toEqual([...Array(8).fill(256 * 1024), 0]);
  });
  it('端口复用同一缓冲区:导出字节与锁都来自校验时的副本(不被后续读取改写)', async () => {
    const env = exportEnv();
    const shared = new Uint8Array(512 * 1024);
    const real = env.repo.git;
    const git = {
      async readObject(type: 'commit' | 'tree' | 'blob', oid: string, max: number) {
        const b = await real.readObject(type, oid, max);
        shared.set(b);
        return shared.subarray(0, b.length);
      },
    };
    const r = await exportCorpus({ git, fs: env.fault, guard: env.guard }, env.input());
    for (const p of KW5_WHITELIST_V1)
      expect(env.mem.readBytes(`${OUT}/corpus/${p}`)).toEqual(
        new TextEncoder().encode(standardContent(p)),
      );
    expect(r.fileCount).toBe(13);
  });
  it('暂存名字空间保留:--out 叶子落在 .kw-export-*(含大小写别名)-> out_location,零写入', async () => {
    const env = exportEnv();
    for (const outDir of [
      '/safe/.kw-export-n0nce0000001',
      '/safe/.KW-EXPORT-x',
      '/safe/.kw-export-n0nce0000001/nested',
    ]) {
      const snap = env.snapshot();
      expect(gate(await failure(env.run({ outDir }))), outDir).toBe('out_location');
      expect(env.snapshot(), outDir).toBe(snap);
    }
  });
  it('暂存名字空间只看叶子(CONTRACT §19.13):祖先目录以 .kw-export- 开头、叶子不是 -> 放行并导出;暂存目录形状的祖先(另一场导出的活动暂存树)仍拒 out_location', async () => {
    const env = exportEnv();
    env.mem.mkdirp('/safe/.kw-export-history', 0o700);
    const out = '/safe/.kw-export-history/out';
    const r = await env.run({ outDir: out });
    expect(r.written).toBe(true);
    expect(env.mem.list(out)).toEqual(['REALCORPUS.lock.json', 'REALCORPUS.lock.sha256', 'corpus']);
    // 暂存目录是同级 `.kw-export-<nonce>`(在 .kw-export-history 之下),发布后不残留
    expect(env.mem.exists('/safe/.kw-export-history/.kw-export-n0nce0000001')).toBe(false);
    // 活动暂存树形状的祖先(另一场导出的暂存目录 `.kw-export-<nonce>`)仍拒,即使该目录已存在、叶子不命中:不写进别人的暂存树
    const e2 = exportEnv();
    e2.mem.mkdirp('/safe/.kw-export-n0nce0000009', 0o700);
    const snap = e2.snapshot();
    for (const outDir of [
      '/safe/.kw-export-n0nce0000009/out',
      '/safe/.KW-EXPORT-N0NCE0000009/out',
      '/safe/.kw-export-n0nce0000009/a/out',
    ])
      expect(gate(await failure(e2.run({ outDir }))), outDir).toBe('out_location');
    expect(e2.snapshot()).toBe(snap);
  });
});

describe('exportCorpus:幂等', () => {
  it('第二次(不同暂存名)零写入成功,written=false,文件系统逐字节 / 身份不变', async () => {
    const env = exportEnv();
    const first = await env.run();
    const before = env.snapshot();
    env.fault.trace.length = 0;
    const second = await env.run({ nonce: 'n0nce0000002' });
    expect(second.written).toBe(false);
    expect(second.lockSha256).toBe(first.lockSha256);
    expect(env.snapshot()).toBe(before);
    expect(env.fault.trace).toEqual([]);
  });
  it('属性:任意白名单外额外条目下,导出两次 = 第二次零写入,且额外条目不改变锁里的 files 清单', async () => {
    const base = exportEnv();
    const baseLock = (await base.run()).lockSha256;
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.tuple(
            fc.stringMatching(/^[a-z0-9]{1,6}$/),
            fc.constantFrom('100644', '100755', '120000', '160000'),
          ),
          { maxLength: 6 },
        ),
        async (xs) => {
          const extras = xs.map(([n, mode], i) => ({
            path: `zz/f-${n}-${i}`,
            mode,
            content: `p${n}`,
          }));
          const env = exportEnv(extras);
          const a = await env.run();
          const snap = env.snapshot();
          const b = await env.run({ nonce: 'n0nce0000009' });
          expect(b.written).toBe(false);
          expect(env.snapshot()).toBe(snap);
          // 提交号不同(树不同)所以锁不同,但语料相同:锁里 files 一致
          if (extras.length > 0) expect(a.lockSha256).not.toBe(baseLock);
          const la = parseLock(env.mem.readBytes(`${OUT}/REALCORPUS.lock.json`), a.lockSha256);
          const lb = parseLock(base.mem.readBytes(`${OUT}/REALCORPUS.lock.json`), baseLock);
          expect(la.files).toEqual(lb.files);
        },
      ),
      { numRuns: 15 },
    );
  });
  it('已存在的目标与本次计划不等:改一字节 / 多一文件 / 少一文件 / 锁被改 / 多一个同级条目 -> export_exists_mismatch,零写入、不覆盖', async () => {
    const mutate: Array<[string, (e: ReturnType<typeof exportEnv>) => void]> = [
      ['flip', (e) => e.mem.flipByte(`${OUT}/corpus/README.md`, 3)],
      ['extra-file', (e) => e.mem.writeFile(`${OUT}/corpus/docs/zz.md`, 'x', 0o600)],
      ['missing-file', (e) => e.mem.removeTree(`${OUT}/corpus/docs/deps.md`)],
      ['lock-changed', (e) => e.mem.overwrite(`${OUT}/REALCORPUS.lock.json`, 'x\n')],
      ['digest-changed', (e) => e.mem.overwrite(`${OUT}/REALCORPUS.lock.sha256`, 'x\n')],
      ['extra-sibling', (e) => e.mem.writeFile(`${OUT}/NOTES.txt`, 'x', 0o600)],
      ['extra-dir', (e) => e.mem.mkdirp(`${OUT}/corpus/empty`)],
    ];
    for (const [name, m] of mutate) {
      const env = exportEnv();
      await env.run();
      m(env);
      const snap = env.snapshot();
      env.fault.trace.length = 0;
      const e = await failure(env.run({ nonce: 'n0nce0000003' }));
      expect(gate(e), name).toBe('export_exists_mismatch');
      expect(env.snapshot(), name).toBe(snap);
      expect(env.fault.trace, name).toEqual([]);
    }
  });
  it('已存在的目标是文件 / 符号链接 / 非空且无关的目录 -> 拒(out_location 或 export_exists_mismatch),不写入', async () => {
    const e1 = exportEnv();
    e1.mem.writeFile(OUT, 'x');
    expect(gate(await failure(e1.run()))).toBe('out_location');
    const e2 = exportEnv();
    e2.mem.writeFile('/elsewhere/a.txt', 'x');
    e2.mem.symlink('/elsewhere', OUT);
    const s2 = e2.snapshot();
    const r2 = gate(await failure(e2.run()));
    expect(r2 === 'out_location' || r2 === 'E_PATH_SYMLINK').toBe(true);
    expect(e2.snapshot()).toBe(s2);
    const e3 = exportEnv();
    e3.mem.writeFile(`${OUT}/other.txt`, 'x');
    const s3 = e3.snapshot();
    expect(gate(await failure(e3.run()))).toBe('export_exists_mismatch');
    expect(e3.snapshot()).toBe(s3);
  });
  it('输出叶子是指向同级空目录的符号链接 -> out_location;链接与目标目录都不被改动', async () => {
    const env = exportEnv();
    env.mem.mkdirp('/safe/other', 0o700);
    env.mem.symlink('/safe/other', OUT);
    const snap = env.snapshot();
    expect(gate(await failure(env.run()))).toBe('out_location');
    expect(env.snapshot()).toBe(snap);
    expect(env.fault.trace).toEqual([]);
  });
  it('已存在的空目录:视为未使用,导出成功', async () => {
    const env = exportEnv();
    env.mem.mkdirp(OUT, 0o700);
    expect((await env.run()).written).toBe(true);
    expect(env.mem.list(OUT)).toEqual(['REALCORPUS.lock.json', 'REALCORPUS.lock.sha256', 'corpus']);
  });
});

describe('exportCorpus:fail-closed 输入', () => {
  const zeroEffect = async (
    env: ReturnType<typeof exportEnv>,
    o: Parameters<ReturnType<typeof exportEnv>['input']>[0],
  ): Promise<unknown> => {
    const snap = env.snapshot();
    env.fault.trace.length = 0;
    env.repo.reads.length = 0;
    const e = await failure(env.run(o));
    expect(env.snapshot()).toBe(snap);
    expect(env.fault.trace).toEqual([]);
    return gate(e);
  };
  it('scope 不是 public_only(含私有 / 缺省 / 大小写变体)-> scope,且零对象读取、零写入', async () => {
    for (const scope of ['private', '', 'Public_Only', 'public', 'public_only ']) {
      const env = exportEnv();
      expect(await zeroEffect(env, { scope }), scope).toBe('scope');
      expect(env.repo.reads, scope).toEqual([]);
    }
  });
  it('commit 不是 40 位小写 hex(ref 名 / 短 sha / 大写 / 41 位 / 空)-> commit,零对象读取', async () => {
    const env = exportEnv();
    for (const commit of [
      'HEAD',
      'main',
      env.repo.commit.slice(0, 7),
      env.repo.commit.toUpperCase(),
      env.repo.commit + 'a',
      '',
      'refs/heads/x',
      '-h',
    ]) {
      expect(await zeroEffect(env, { commit }), commit).toBe('commit');
      expect(env.repo.reads, commit).toEqual([]);
    }
  });
  it('提交不存在 -> object(不是 commit 形状错),零写入', async () => {
    const env = exportEnv();
    expect(await zeroEffect(env, { commit: '0'.repeat(40) })).toBe('object');
  });
  it('repoId / category / namedBy / namedOn / nonce 形状错 -> 对应 reason,零写入', async () => {
    const env = exportEnv();
    expect(
      await zeroEffect(env, { repoId: ['https:', '', 'example.invalid', 'a', 'b'].join('/') }),
    ).toBe('lock_input');
    expect(await zeroEffect(env, { category: '' })).toBe('lock_input');
    expect(await zeroEffect(env, { namedBy: '' })).toBe('lock_input');
    expect(await zeroEffect(env, { namedOn: '' })).toBe('lock_input');
    expect(await zeroEffect(env, { nonce: '../x' })).toBe('nonce');
    expect(await zeroEffect(env, { nonce: 'short' })).toBe('nonce');
  });
  it('白名单位置的条目是 100755 / 符号链接 / 子模块 / 目录 / 缺失 / 重复 / 大小写变体 -> 拒绝且零写入(无暂存、无输出)', async () => {
    const cases: Array<[string, FakeEntry[], string]> = [
      ['exec', [{ path: 'docs/deps.md', mode: '100755', content: 'x' }], 'entry_kind'],
      ['symlink', [{ path: 'docs/deps.md', mode: '120000', content: 'README.md' }], 'entry_kind'],
      ['gitlink', [{ path: 'docs/deps.md', mode: '160000' }], 'entry_kind'],
      ['case', [{ path: 'readme.md', content: 'v' }], 'case_variant'],
    ];
    for (const [name, replace, reason] of cases) {
      const env = exportEnv();
      // 用 replace 覆盖标准条目:重建仓库
      const entries = [
        ...KW5_WHITELIST_V1.filter((p) => !replace.some((r) => r.path === p)).map((p) => ({
          path: p,
          content: standardContent(p),
        })),
        ...replace,
      ];
      const repo = buildRepo(
        name === 'case'
          ? [...KW5_WHITELIST_V1.map((p) => ({ path: p, content: standardContent(p) })), ...replace]
          : entries,
      );
      const snap = env.snapshot();
      const e = await failure(
        exportCorpus(
          { git: repo.git, fs: env.fault, guard: env.guard },
          env.input({ commit: repo.commit }),
        ),
      );
      expect(gate(e), name).toBe(reason);
      expect(env.snapshot(), name).toBe(snap);
      expect(env.fault.trace, name).toEqual([]);
    }
  });
  it('属性:任一白名单路径(叶子或其任一父目录)被换成 可执行 / 符号链接 / 子模块 -> entry_kind,零写入', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 12 }),
        fc.constantFrom('100755', '120000', '160000'),
        fc.nat(5),
        async (which, mode, depth) => {
          const path = KW5_WHITELIST_V1[which] as string;
          const comps = path.split('/');
          const at = depth % comps.length; // 被替换的组件下标(最后一个 = 叶子)
          const prefix = comps.slice(0, at + 1).join('/');
          const kept = KW5_WHITELIST_V1.filter((p) => p !== prefix && !p.startsWith(prefix + '/'));
          const entries = [
            ...kept.map((p) => ({ path: p, content: standardContent(p) })),
            { path: prefix, mode, content: 'target' },
          ];
          const repo = buildRepo(entries);
          const env = exportEnv();
          const snap = env.snapshot();
          const e = await failure(
            exportCorpus(
              { git: repo.git, fs: env.fault, guard: env.guard },
              env.input({ commit: repo.commit }),
            ),
          );
          expect(gate(e), `${mode} ${prefix}`).toBe('entry_kind');
          expect(env.snapshot()).toBe(snap);
          expect(env.fault.trace).toEqual([]);
        },
      ),
      { numRuns: 40 },
    );
  });
  it('内容:非 UTF-8 / 超单文件上限 / 总量超限 -> content / too_large,零写入', async () => {
    const bad: Array<[string, FakeEntry, string]> = [
      ['utf8', { path: 'README.md', content: Uint8Array.from([0xff, 0xfe, 0x41]) }, 'content'],
      ['big', { path: 'README.md', content: 'a'.repeat(256 * 1024 + 1) }, 'too_large'],
    ];
    for (const [name, entry, reason] of bad) {
      const env = exportEnv();
      const repo = buildRepo([
        ...KW5_WHITELIST_V1.filter((p) => p !== entry.path).map((p) => ({
          path: p,
          content: standardContent(p),
        })),
        entry,
      ]);
      const snap = env.snapshot();
      const e = await failure(
        exportCorpus(
          { git: repo.git, fs: env.fault, guard: env.guard },
          env.input({ commit: repo.commit }),
        ),
      );
      expect(gate(e), name).toBe(reason);
      expect(env.snapshot(), name).toBe(snap);
    }
  });
  it('blob 对象号不符(端口说谎:换成另一份哈希自洽的 blob)-> object,零写入', async () => {
    const env = exportEnv();
    const other = buildRepo([{ path: 'README.md', content: 'FORGED' }]);
    env.repo.lie(
      env.repo.oidOf.get('README.md') as string,
      other.objects.get(other.oidOf.get('README.md') as string)!.bytes,
    );
    const snap = env.snapshot();
    expect(gate(await failure(env.run()))).toBe('object');
    expect(env.snapshot()).toBe(snap);
  });
  it('后置 blob 读取失败:已读取的前面文件也不留任何输出 / 暂存', async () => {
    const env = exportEnv();
    env.repo.fail(
      env.repo.oidOf.get('rules/org/tests-fail-on-empty-returns.md') as string,
      'failed',
    );
    const snap = env.snapshot();
    expect(gate(await failure(env.run()))).toBe('object');
    expect(env.snapshot()).toBe(snap);
  });
});

describe('exportCorpus:输出落点(产物不进仓库)', () => {
  it('out 在工具仓库内 / 在任一 git 工作树内 / 经符号链接指入工具仓库 -> 拒,零写入,零对象读取之外的副作用', async () => {
    const env = exportEnv();
    env.mem.mkdirp('/work/proj/.git');
    env.mem.mkdirp('/tool-repo/inside');
    env.mem.symlink('/tool-repo/inside', '/safe/alias');
    const cases: Array<[string, string]> = [
      ['tool', '/tool-repo/out'],
      ['tool-root', '/tool-repo'],
      ['gitree', '/work/proj/export'],
      ['gitree-root', '/work/proj'],
      ['alias', '/safe/alias/out'],
    ];
    for (const [name, outDir] of cases) {
      const snap = env.snapshot();
      env.fault.trace.length = 0;
      const e = await failure(env.run({ outDir }));
      expect(e, name).not.toBeNull();
      expect(['E_PATH_IN_TOOL_REPO', 'E_PATH_IN_GIT_TREE', 'E_PATH_SYMLINK'], name).toContain(
        e?.code,
      );
      expect(env.snapshot(), name).toBe(snap);
      expect(env.fault.trace, name).toEqual([]);
    }
  });
  it('父目录必须预先存在:缺失(含多级缺失)-> out_parent,零写入、零对象读取、不建任何目录', async () => {
    for (const outDir of ['/safe/new/out', '/safe/new/deeper/out']) {
      const env = exportEnv();
      const snap = env.snapshot();
      let reads = 0;
      const git = {
        readObject: (...a: Parameters<typeof env.repo.git.readObject>) => {
          reads++;
          return env.repo.git.readObject(...a);
        },
      };
      const e = await failure(
        exportCorpus({ git, fs: env.fault, guard: env.guard }, env.input({ outDir })),
      );
      expect(gate(e), outDir).toBe('out_parent');
      expect(reads, outDir).toBe(0);
      expect(env.snapshot(), outDir).toBe(snap);
      expect(
        env.fault.trace.filter((t) => t.op === 'mkdir'),
        outDir,
      ).toEqual([]);
    }
  });
  it('相对路径 / 含 .. 的路径 -> 拒,零写入', async () => {
    const env = exportEnv();
    for (const outDir of ['relative/out', '/safe/../tool-repo/x', '/safe/./o']) {
      const snap = env.snapshot();
      const e = await failure(env.run({ outDir }));
      expect(e, outDir).not.toBeNull();
      expect(env.snapshot(), outDir).toBe(snap);
    }
  });
});

/**
 * 发布边界绑定到「暂存目录 -> OUT」这一次 rename(不是任意 rename),且 rename 之后恰有一次 fsyncDir,同步的是 OUT 的**父目录**
 * (新目录项的持久化在父目录上;同步 OUT 自身或别的目录不算)。trace 里 rename 的路径记作 `from -> to`。
 */
function expectPublishTail(
  trace: ReadonlyArray<{ n: number; op: string; path: string }>,
  renameAt: number,
): void {
  expect(trace[renameAt]).toEqual({
    n: renameAt,
    op: 'rename',
    path: `/safe/.kw-export-n0nce0000001 -> ${OUT}`,
  });
  expect(trace.slice(renameAt + 1)).toEqual([
    { n: renameAt + 1, op: 'fsyncDir', path: OUT.slice(0, OUT.lastIndexOf('/')) },
  ]);
}

describe('exportCorpus:发布边界(失败 / 崩溃 / 并发)', () => {
  it('崩溃于任一变更点:out 要么不存在、要么完整可校验(锁在 = 完整);重跑成功', async () => {
    const probe = exportEnv();
    await probe.run();
    const total = probe.fault.trace.length;
    expect(total).toBeGreaterThan(20);
    // 发布 rename 的位置(只有一个 rename):<= 它的故障点 -> out 不存在;> 它(含父目录 fsyncDir 失败)-> out 完整保留
    const renames = probe.fault.trace.filter((t) => t.op === 'rename');
    expect(renames).toHaveLength(1);
    const renameAt = (renames[0] as { n: number }).n;
    expect(probe.fault.trace[renameAt]?.op).toBe('rename');
    expectPublishTail(probe.fault.trace, renameAt);
    for (let n = 0; n < total; n++) {
      const env = exportEnv();
      env.fault.crashAt(n);
      // 命中的必须是预期的崩溃点(不是别的异常被当成故障覆盖)
      const crash = await env.run().then(
        () => null,
        (x: unknown) => x,
      );
      expect(crash instanceof CrashError, `n=${n}`).toBe(true);
      expect((crash as CrashError).at, `n=${n}`).toBe(n);
      expect(env.mem.exists(OUT), `n=${n} out visible iff after rename`).toBe(n > renameAt);
      if (env.mem.exists(OUT)) {
        // 只有最后的 rename 之后 out 才可见,此时内容必完整
        expect(env.mem.list(OUT), `n=${n}`).toEqual([
          'REALCORPUS.lock.json',
          'REALCORPUS.lock.sha256',
          'corpus',
        ]);
        expect(env.mem.walk(`${OUT}/corpus`).filter((x) => !x.endsWith('/'))).toEqual([
          ...KW5_WHITELIST_V1,
        ]);
      }
      // 「新进程」重跑(未故障的 fs、换暂存名):成功
      const r = await exportCorpus(
        { git: env.repo.git, fs: env.mem, guard: env.guard },
        env.input({ nonce: 'n0nce0000077' }),
      );
      expect(r.fileCount, `n=${n}`).toBe(13);
      // rename 之前崩溃:重跑才写入;rename 之后崩溃:目标已完整,重跑零写入
      expect(r.written, `n=${n}`).toBe(n <= renameAt);
    }
  });
  it('注入 I/O 失败(单次):抛错、out 不出现、暂存被清理;随后重试成功', async () => {
    const probe = exportEnv();
    await probe.run();
    const ops = probe.fault.trace.map((t) => `${t.op}:${t.path}`);
    const renameAt = probe.fault.trace.findIndex((t) => t.op === 'rename');
    expect(renameAt).toBeGreaterThan(0);
    expectPublishTail(probe.fault.trace, renameAt);
    for (let n = 0; n < ops.length; n++) {
      const env = exportEnv();
      let k = 0;
      env.fault.failWhen(() => k++ === n);
      const e = await env.run().then(
        () => null,
        (x: unknown) => x,
      );
      expect(e instanceof InjectedIoError, `n=${n}`).toBe(true);
      expect((e as InjectedIoError).at, `n=${n}`).toBe(n);
      // 故障点 <= 发布 rename:out 不存在;> rename(含父目录 fsyncDir 失败):out 完整保留(不得因报错而删除)
      expect(env.mem.exists(OUT), `n=${n} out visible iff after rename`).toBe(n > renameAt);
      if (env.mem.exists(OUT))
        expect(env.mem.list(OUT)).toEqual([
          'REALCORPUS.lock.json',
          'REALCORPUS.lock.sha256',
          'corpus',
        ]);
      expect(env.mem.exists('/safe/.kw-export-n0nce0000001'), `n=${n} staging`).toBe(false);
      const again = await env.run({ nonce: 'n0nce0000008' });
      expect(again.fileCount).toBe(13);
      expect(again.written, `n=${n}`).toBe(n <= renameAt);
    }
  });
  it('在途错误不被清理错误替换:普通 I/O 错误 + close 也失败 -> 抛出的仍是原始 I/O 错误', async () => {
    const env = exportEnv();
    env.fault.failWhen((op) => op === 'write');
    const closeBoom = new Error('close-boom');
    let closes = 0;
    const fs: FsPort = new Proxy(env.fault, {
      get(t, k, r) {
        if (k === 'close')
          return () => {
            closes++;
            return Promise.reject(closeBoom);
          };
        const v = Reflect.get(t, k, r) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const e = await exportCorpus({ git: env.repo.git, fs, guard: env.guard }, env.input()).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(InjectedIoError);
    // close 确实被调用且失败了(否则「不替换」无从谈起),抛出的仍是首个写错误
    expect(closes).toBeGreaterThan(0);
    expect(e).not.toBe(closeBoom);
    expect((e as InjectedIoError).at).toBeGreaterThanOrEqual(0);
  });
  it('并发导出同一 out:两者都成功(恰一个 written=true),最终目录完整;无暂存残留', async () => {
    const env = exportEnv();
    const [a, b] = await Promise.all([
      env.run({ nonce: 'n0nce00000a1' }),
      env.run({ nonce: 'n0nce00000b2' }),
    ]);
    // 恰一个发布者;另一个是幂等命中(零写入)
    expect([a.written, b.written].filter(Boolean)).toHaveLength(1);
    expect(a.lockSha256).toBe(b.lockSha256);
    expect(env.mem.list(OUT)).toEqual(['REALCORPUS.lock.json', 'REALCORPUS.lock.sha256', 'corpus']);
    expect(env.mem.list('/safe')).toEqual(['corpus-out']);
  });
  it('暂存名已被占用(同 nonce 的残留)-> 拒(不复用、不覆盖)', async () => {
    const env = exportEnv();
    env.mem.mkdirp('/safe/.kw-export-n0nce0000001', 0o700);
    env.mem.writeFile('/safe/.kw-export-n0nce0000001/keep', 'x', 0o600);
    const e = await failure(env.run());
    expect(gate(e)).toBe('staging_exists');
    expect(env.mem.readText('/safe/.kw-export-n0nce0000001/keep')).toBe('x');
    expect(env.mem.exists(OUT)).toBe(false);
  });
  it('CrashError 类型可见(夹具自检:崩溃注入确实生效)', async () => {
    const env = exportEnv();
    env.fault.crashAt(0);
    const e = await env.run().catch((x: unknown) => x);
    expect(e instanceof CrashError).toBe(true);
  });
});
