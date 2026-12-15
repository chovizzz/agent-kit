import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { gitOid } from '../../src/corpus/oid.js';
import { parseCommitTree, parseTree, resolveWhitelist } from '../../src/corpus/tree.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import { KwError } from '../../src/ports/errors.js';
import { buildRepo, sha1, standardContent, standardEntries } from './repo-fake.js';
import type { FakeEntry } from './repo-fake.js';

const detailOf = async (p: Promise<unknown>): Promise<Record<string, unknown> | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_REAL_CORPUS_GATE') return e.detail;
    throw e;
  }
};

describe('gitOid', () => {
  it('与 git 的已知值一致(空 blob / 一行 blob)', () => {
    expect(gitOid('blob', new Uint8Array())).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
    expect(gitOid('blob', new TextEncoder().encode('hello\n'))).toBe(
      'ce013625030ba8dba906f756967f9e9ca394464a',
    );
    expect(sha1('blob', new TextEncoder().encode('hello\n'))).toBe(
      'ce013625030ba8dba906f756967f9e9ca394464a',
    );
  });
});

describe('parseCommitTree / parseTree', () => {
  it('提交首行必须是 tree <40 位小写 hex>', () => {
    const t = 'a'.repeat(40);
    const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
    expect(parseCommitTree(enc(`tree ${t}\nauthor x\n\nm\n`))).toBe(t);
    for (const bad of [
      `parent ${t}\ntree ${t}\n`,
      `tree ${t.toUpperCase()}\n`,
      `tree ${t.slice(1)}\n`,
      `tree ${t}`,
      '',
    ])
      expect(() => parseCommitTree(enc(bad)), bad).toThrow(KwError);
  });
  it('树对象:往返解析;非 UTF-8 名 / 截断 / 重复名 / 非法模式拒', () => {
    const repo = buildRepo([
      { path: 'a.md', content: 'x' },
      { path: 'd/b.md', content: 'y' },
    ]);
    const commit = repo.objects.get(repo.commit)!;
    const rootOid = new TextDecoder().decode(commit.bytes).slice(5, 45);
    const entries = parseTree(repo.objects.get(rootOid)!.bytes);
    expect(entries.map((e) => `${e.mode} ${e.name}`).sort()).toEqual(['100644 a.md', '40000 d']);
    const raw = repo.objects.get(rootOid)!.bytes;
    expect(() => parseTree(raw.slice(0, raw.length - 3))).toThrow(KwError);
    expect(() =>
      parseTree(
        Uint8Array.from([
          0x31,
          0x30,
          0x30,
          0x36,
          0x34,
          0x34,
          0x20,
          0xff,
          0x00,
          ...new Array(20).fill(1),
        ]),
      ),
    ).toThrow(KwError);
    const dup = Buffer.concat([raw, raw.slice(0, raw.indexOf(0) + 21)]);
    expect(() => parseTree(dup)).toThrow(KwError);
  });
});

describe('resolveWhitelist:提交 -> 根树 -> 逐级校验', () => {
  it('正例:恰 13 条、路径逐字节等于白名单、oid 等于 blob 的真实对象号;只读白名单内的 blob', async () => {
    const extras: FakeEntry[] = [
      { path: 'src/a.ts', content: 'export {}' },
      { path: 'docs/other.md', content: 'zzz' },
      { path: 'secrets/.env', content: 'T=1' },
      { path: 'link', mode: '120000', content: 'docs/deps.md' },
      { path: 'mod', mode: '160000' },
    ];
    const repo = buildRepo([...standardEntries(), ...extras]);
    const r = await resolveWhitelist(repo.git, repo.commit);
    expect(r.map((x) => x.path)).toEqual([...KW5_WHITELIST_V1]);
    for (const x of r)
      expect(x.oid).toBe(sha1('blob', new TextEncoder().encode(standardContent(x.path))));
    // 额外条目的 blob 从未被请求
    const outside = new Set(
      extras.map((e) => repo.oidOf.get(e.path)).filter((x) => x !== undefined),
    );
    expect(repo.reads.filter((x) => x.type === 'blob')).toEqual([]);
    for (const rd of repo.reads) expect(outside.has(rd.oid)).toBe(false);
  });

  it('白名单位置的条目种类:100755 / 120000 / 160000 / 目录 全拒(entry_kind),缺失拒(entry_missing)', async () => {
    for (const mode of ['100755', '120000', '160000', '40000', '100664', '100666']) {
      const entries = standardEntries().map((e) =>
        e.path === 'docs/deps.md'
          ? mode === '40000'
            ? { path: 'docs/deps.md/inner', content: 'x' }
            : { ...e, mode }
          : e,
      );
      const repo = buildRepo(entries);
      const d = await detailOf(resolveWhitelist(repo.git, repo.commit));
      expect(d, mode).toMatchObject({ reason: 'entry_kind' });
    }
    const repo = buildRepo(standardEntries().filter((e) => e.path !== 'README.md'));
    expect(await detailOf(resolveWhitelist(repo.git, repo.commit))).toMatchObject({
      reason: 'entry_missing',
    });
  });

  it('中间组件是符号链接 / 子模块 / 普通文件 -> entry_kind;根上的 docs 被换成链接同样拒', async () => {
    for (const mode of ['120000', '160000', '100644']) {
      const entries: FakeEntry[] = [
        ...standardEntries().filter((e) => !e.path.startsWith('docs/')),
        { path: 'docs', mode, content: 'rules/org' },
      ];
      const repo = buildRepo(entries);
      expect(await detailOf(resolveWhitelist(repo.git, repo.commit)), mode).toMatchObject({
        reason: 'entry_kind',
      });
    }
  });

  it('同一目录里出现重复条目名 -> entry_ambiguous', async () => {
    const repo = buildRepo([...standardEntries(), { path: 'README.md', content: 'other' }]);
    expect(await detailOf(resolveWhitelist(repo.git, repo.commit))).toMatchObject({
      reason: 'entry_ambiguous',
    });
  });

  it('大小写 / NFC 变体:叶子、目录名都拒(case_variant),即使白名单路径本身存在', async () => {
    for (const extra of [
      'readme.md',
      'Readme.MD',
      'docs/DEPS.md',
      'docs/Deps.md',
      'rules/org/Attack-The-Premise.md',
    ]) {
      const repo = buildRepo([...standardEntries(), { path: extra, content: 'v' }]);
      expect(await detailOf(resolveWhitelist(repo.git, repo.commit)), extra).toMatchObject({
        reason: 'case_variant',
      });
    }
    for (const dir of ['Docs', 'RULES', 'rules/ORG']) {
      const repo = buildRepo([...standardEntries(), { path: `${dir}/x.md`, content: 'v' }]);
      expect(await detailOf(resolveWhitelist(repo.git, repo.commit)), dir).toMatchObject({
        reason: 'case_variant',
      });
    }
  });

  it('属性:白名单外的任意额外条目(任意名字 / 模式)不影响结果,且其 blob 从不被读取', async () => {
    const name = fc.stringMatching(/^[a-z0-9][a-z0-9._-]{0,8}$/);
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            dir: fc.constantFrom('', 'x/', 'docs/sub/', 'rules/other/', 'deep/er/'),
            n: name,
            mode: fc.constantFrom('100644', '100755', '120000', '160000'),
          }),
          { maxLength: 8 },
        ),
        async (xs) => {
          const seen = new Set<string>();
          const extras: FakeEntry[] = [];
          for (const x of xs) {
            const p = `${x.dir}f-${x.n}`;
            if (seen.has(p)) continue;
            seen.add(p);
            extras.push({ path: p, mode: x.mode, content: `payload ${p}` });
          }
          const repo = buildRepo([...standardEntries(), ...extras]);
          const r = await resolveWhitelist(repo.git, repo.commit);
          expect(r.map((e) => e.path)).toEqual([...KW5_WHITELIST_V1]);
          const touched = new Set(repo.reads.map((e) => e.oid));
          for (const e of extras) {
            const oid = repo.oidOf.get(e.path);
            if (oid !== undefined) expect(touched.has(oid), e.path).toBe(false);
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it('属性:对任一白名单路径的任一组件做大小写翻转并作为同级条目加入 -> 一律 case_variant', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 0, max: 2 }),
        async (which, ci) => {
          const path = KW5_WHITELIST_V1[which] as string;
          const comps = path.split('/');
          const i = ci % comps.length;
          const flipped = (comps[i] as string)
            .split('')
            .map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()))
            .join('');
          if (flipped === comps[i]) return;
          const variant = [
            ...comps.slice(0, i),
            flipped,
            ...(i === comps.length - 1 ? [] : ['z.md']),
          ].join('/');
          const repo = buildRepo([...standardEntries(), { path: variant, content: 'v' }]);
          expect(await detailOf(resolveWhitelist(repo.git, repo.commit))).toMatchObject({
            reason: 'case_variant',
          });
        },
      ),
      { numRuns: 60 },
    );
  });

  it('不信任端口:任一对象返回哈希不符的字节 -> object;提交 / 根树 / 子树 / blob 各自覆盖', async () => {
    const base = buildRepo(standardEntries());
    const rootTree = new TextDecoder().decode(base.objects.get(base.commit)!.bytes).slice(5, 45);
    const targets: string[] = [base.commit, rootTree, base.oidOf.get('README.md')!];
    for (const [oid, o] of base.objects)
      if (o.type === 'tree' && oid !== rootTree) targets.push(oid);
    for (const oid of targets) {
      const repo = buildRepo(standardEntries());
      repo.lie(oid, new TextEncoder().encode('forged'));
      expect(await detailOf(resolveWhitelist(repo.git, repo.commit)), oid).toMatchObject({
        reason: 'object',
      });
    }
  });

  it('提交与路径归属:换掉某个 blob 为「另一个哈希正确的 blob」不可能被端口骗过(树里的 oid 是绑定)', async () => {
    const repo = buildRepo(standardEntries());
    const other = buildRepo([{ path: 'README.md', content: 'FORGED' }]);
    const otherOid = other.oidOf.get('README.md')!;
    // 端口对 README 的 oid 返回别的(哈希正确的)blob 的字节:哈希与请求的 oid 不符
    repo.lie(repo.oidOf.get('README.md')!, other.objects.get(otherOid)!.bytes);
    expect(await detailOf(resolveWhitelist(repo.git, repo.commit))).toMatchObject({
      reason: 'object',
    });
  });

  it('端口失败语义:对象缺失 -> object;超限 -> too_large;其它失败 -> object;提交形状错 -> commit_shape', async () => {
    const mk = (): ReturnType<typeof buildRepo> => buildRepo(standardEntries());
    let r = mk();
    r.fail(r.commit, 'missing');
    expect(await detailOf(resolveWhitelist(r.git, r.commit))).toMatchObject({ reason: 'object' });
    r = mk();
    r.fail(r.oidOf.get('docs/deps.md')!, 'too_large');
    expect(await detailOf(resolveWhitelist(r.git, r.commit))).toMatchObject({
      reason: 'too_large',
    });
    r = mk();
    r.fail(r.oidOf.get('docs/deps.md')!, 'failed');
    expect(await detailOf(resolveWhitelist(r.git, r.commit))).toMatchObject({ reason: 'object' });
    // 提交对象字节形状错但哈希自洽(假仓库里直接放一个不带 tree 行的「提交」)
    const bad = new TextEncoder().encode('author nobody\n\nm\n');
    const oid = sha1('commit', bad);
    const git = { readObject: async () => bad };
    expect(await detailOf(resolveWhitelist(git, oid))).toMatchObject({ reason: 'commit_shape' });
  });
});
