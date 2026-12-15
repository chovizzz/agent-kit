import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assertExactWhitelist,
  denyReason,
  KW5_WHITELIST_V1,
  safeRelPath,
} from '../../src/corpus/whitelist.js';
import { KwError } from '../../src/ports/errors.js';

/** owner 点名的 13 个文件(§19.4);测试里独立再写一遍,代码常量被改动即红。 */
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

const reasonOf = (f: () => void): { reason?: unknown; part?: unknown } | null => {
  try {
    f();
    return null;
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_REAL_CORPUS_GATE') return e.detail;
    throw e;
  }
};

describe('KW5 白名单常量(§19.4)', () => {
  it('恰为 owner 点名的 13 个显式路径,已按 UTF-16 码元序排好、无重复、无通配', () => {
    expect([...KW5_WHITELIST_V1]).toEqual(NAMED);
    expect([...KW5_WHITELIST_V1]).toEqual([...NAMED].sort());
    expect(new Set(KW5_WHITELIST_V1).size).toBe(13);
    for (const p of KW5_WHITELIST_V1) expect(/[*?[\]{}]/.test(p), p).toBe(false);
    expect(Object.isFrozen(KW5_WHITELIST_V1)).toBe(true);
  });
  it('白名单自身通过路径形状与内置拒收检查', () => {
    for (const p of KW5_WHITELIST_V1) {
      expect(safeRelPath(p), p).toBe(true);
      expect(denyReason(p), p).toBeNull();
    }
  });
});

describe('assertExactWhitelist:include / exclude / files 三者与 13 条逐项全等', () => {
  const ok = (): { include: string[]; exclude: string[] } => ({
    include: [...NAMED],
    exclude: [],
  });
  it('正例', () => {
    expect(reasonOf(() => assertExactWhitelist(ok(), [...NAMED]))).toBeNull();
  });
  it('少一项 / 多一项 / 换一项:include 与 files 各自拒', () => {
    const missing = NAMED.slice(1);
    const extra = [...NAMED, 'zzz.md'];
    const swapped = [...NAMED.slice(0, 12), 'docs/other.md'];
    for (const bad of [missing, extra, swapped]) {
      expect(
        reasonOf(() => assertExactWhitelist({ include: bad, exclude: [] }, [...NAMED])),
      ).toMatchObject({
        reason: 'whitelist',
        part: 'include',
      });
      expect(reasonOf(() => assertExactWhitelist(ok(), bad))).toMatchObject({
        reason: 'whitelist',
        part: 'files',
      });
    }
  });
  it('files 的顺序也钉住:逆序的 files(成员相同)-> part files', () => {
    expect(
      reasonOf(() =>
        assertExactWhitelist({ include: [...NAMED], exclude: [] }, [...NAMED].reverse()),
      ),
    ).toMatchObject({ reason: 'whitelist', part: 'files' });
  });
  it('等价 glob、大小写变体、重排、重复、非空 exclude 都拒(不折叠、不展开)', () => {
    const variants: string[][] = [
      ['docs/*.md', ...NAMED.slice(1)],
      ['readme.md', ...NAMED.slice(1)],
      ['./README.md', ...NAMED.slice(1)],
      [...NAMED].reverse(),
      [...NAMED.slice(0, 12), NAMED[0] as string],
    ];
    for (const v of variants)
      expect(
        reasonOf(() => assertExactWhitelist({ include: v, exclude: [] }, [...NAMED])),
        v.join(),
      ).toMatchObject({
        reason: 'whitelist',
        part: 'include',
      });
    expect(
      reasonOf(() =>
        assertExactWhitelist({ include: [...NAMED], exclude: ['docs/deps.md'] }, [...NAMED]),
      ),
    ).toMatchObject({ reason: 'whitelist', part: 'exclude' });
  });
  it('属性:任意白名单外路径出现在 include / files 任一处都拒', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 24 }).filter((s) => !NAMED.includes(s)),
        fc.integer({ min: 0, max: 12 }),
        (p, at) => {
          const inc = [...NAMED];
          inc[at] = p;
          expect(
            reasonOf(() => assertExactWhitelist({ include: inc, exclude: [] }, [...NAMED])),
          ).not.toBeNull();
          expect(reasonOf(() => assertExactWhitelist(ok(), inc))).not.toBeNull();
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('denyReason(G5 内置拒收集合):对任意路径可驱动', () => {
  it('表驱动:命中各规则', () => {
    for (const p of [
      '.git/config',
      'docs/.hidden.md',
      '.env',
      'a/.env.local',
      'node_modules/x/index.md',
      'a/node_modules/b.md',
      'k.pem',
      'dir/server.KEY',
      'logs/a.jsonl',
      'db/x.sqlite',
      'db/x.sqlite3',
      'db/x.sqlite-wal',
      '.github/a.md',
    ])
      expect(denyReason(p), p).not.toBeNull();
  });
  it('表驱动:普通路径不命中(含易误报的名字)', () => {
    for (const p of [
      'README.md',
      'docs/keyboard.md',
      'docs/pem.md',
      'docs/monkey.md',
      'docs/sqlite-notes.md',
      'rules/org/env.md',
      'a/b/c.txt',
    ])
      expect(denyReason(p), p).toBeNull();
  });
  it('属性:任一组件以 . 开头的路径一定命中', () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z0-9]{1,6}$/), { maxLength: 3 }),
        fc.stringMatching(/^\.[a-z0-9._-]{0,6}$/),
        fc.array(fc.stringMatching(/^[a-z0-9]{1,6}$/), { maxLength: 3 }),
        (a, dot, b) => {
          expect(denyReason([...a, dot, ...b].join('/'))).not.toBeNull();
        },
      ),
      { numRuns: 200 },
    );
  });
  it('属性:以拒收后缀 / 名字结尾的路径一律命中,大小写不敏感', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{1,8}$/),
        fc.constantFrom('.pem', '.key', '.jsonl', '.sqlite', '.sqlite3', '.PEM', '.Key', '.JSONL'),
        (stem, ext) => {
          expect(denyReason(`docs/${stem}${ext}`)).not.toBeNull();
        },
      ),
      { numRuns: 100 },
    );
    expect(denyReason('NODE_MODULES/a.md')).not.toBeNull();
  });
});

describe('safeRelPath', () => {
  it('拒 空 / 绝对 / 反斜杠 / . .. 空段 / NUL 与控制字符', () => {
    for (const p of [
      '',
      '/a',
      'a\\b',
      './a',
      'a/./b',
      'a/../b',
      'a//b',
      'a/',
      'a\0b',
      'a\nb',
      'a\x7fb',
    ])
      expect(safeRelPath(p), JSON.stringify(p)).toBe(false);
    expect(safeRelPath('a/b/c.md')).toBe(true);
  });
});
