/**
 * KW7 7c 发布前置(CONTRACT §21.2 第 2–3 条、§21.1 第 4 条):`scripts/check-kw-publish.mjs` 的纯判定与命令外壳。
 * - M-DIST-TAG-SHAPE:tag 文法;
 * - M-DIST-TAG-ON-MAIN:tag 提交是 origin/main 的祖先(真 git 的负例在 freeze-independent.test.ts);
 * - M-DIST-TAG-VERSION-MATCH:tag 版本 = package.json = TOOL_VERSION;
 * - M-DIST-TGZ-DIGEST / M-DIST-PUBLISH-NAME:发布前复核摘要,包内 name 恰为 kw、version 等于 tag 版本。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../scripts/lib/pack-gate.mjs';
import { runCheckKwPublish } from '../../scripts/lib/publish-cli.mjs';
import {
  KW_TAG_RE,
  MAIN_REF,
  kwTagVersion,
  preflightProblems,
  tgzProblems,
  toolVersionOf,
} from '../../scripts/lib/publish-gate.mjs';
import { PKG_ROOT } from '../helpers/deps.js';
import { makeTgz } from '../helpers/tar-gz.js';
import { TAG_SAMPLES } from './tag-samples.js';

const PKG_TEXT = readFileSync(join(PKG_ROOT, 'package.json'), 'utf8');
const VERSIONS_TEXT = readFileSync(join(PKG_ROOT, 'src', 'util', 'versions.ts'), 'utf8');
const CUR = (JSON.parse(PKG_TEXT) as { version: string }).version;
const C1 = 'a'.repeat(40);
const C2 = 'b'.repeat(40);

describe('M-DIST-TAG-SHAPE:kw tag 文法', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-TAG-SHAPE
  it('文法与契约逐字相同', () => {
    expect(KW_TAG_RE.source).toBe(
      '^kw-v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-rc\\.(0|[1-9][0-9]*))?$',
    );
    expect(KW_TAG_RE.flags).toBe('');
  });
  it.each(TAG_SAMPLES.map(([t, , , ok]) => [t, ok] as const))('%s -> 合文法 %s', (tag, ok) => {
    expect(kwTagVersion(tag)).toBe(ok ? tag.slice(4) : null);
  });
  it.each([
    'kw-v0.1.0-rc.01',
    'kw-v0.1.0-rc',
    'kw-v0.1.0\n',
    'kw-v0.1.0 ',
    'KW-v0.1.0',
    'kw-v0.1.0+b1',
    '',
  ])('其他非法形状 %j -> null', (tag) => {
    expect(kwTagVersion(tag)).toBeNull();
  });
  it('非字符串 -> null', () => {
    expect(kwTagVersion(undefined)).toBeNull();
    expect(kwTagVersion(1)).toBeNull();
  });
});

describe('toolVersionOf:从源码取 TOOL_VERSION', () => {
  it('真实 versions.ts 取得的值等于 package.json 的 version', () => {
    expect(toolVersionOf(VERSIONS_TEXT)).toBe(CUR);
  });
  it('缺失或出现两处 -> null', () => {
    expect(toolVersionOf('export const X = 1;\n')).toBeNull();
    const line = "export const TOOL_VERSION = '0.1.0';";
    expect(toolVersionOf(`${line}\n${line}\n`)).toBeNull();
    expect(toolVersionOf(`  ${line}\n`)).toBeNull();
  });
});

const pre = (o: Partial<Parameters<typeof preflightProblems>[0]> = {}): string[] =>
  preflightProblems({
    tag: `kw-v${CUR}`,
    commit: C1,
    head: C1,
    onMain: true,
    packageJsonText: PKG_TEXT,
    versionsSource: VERSIONS_TEXT,
    ...o,
  });

describe('发布前置 preflightProblems', () => {
  it('正例:当前仓库的 package.json 与 versions.ts、tag = kw-v<version>', () => {
    expect(pre()).toEqual([]);
  });
  it('M-DIST-TAG-SHAPE:kw-v0.1 -> tag:shape', () => {
    expect(pre({ tag: 'kw-v0.1' })).toEqual(['tag:shape']);
  });
  // MUTATION-ANCHOR(测试侧): M-DIST-TAG-ON-MAIN
  it('M-DIST-TAG-ON-MAIN:不在 main 上 / 读不到 -> 拒', () => {
    expect(pre({ onMain: false })).toEqual(['tag:not_on_main']);
    expect(pre({ onMain: 'error' })).toEqual(['tag:ancestry_unreadable']);
  });
  it('提交号形状不对、不是检出的 HEAD、HEAD 读不到 -> 拒', () => {
    expect(pre({ commit: 'abc' })).toEqual(['commit:shape']);
    expect(pre({ head: C2 })).toEqual(['commit:not_head']);
    expect(pre({ head: 'error' })).toEqual(['commit:head_unreadable']);
  });
  // MUTATION-ANCHOR(测试侧): M-DIST-TAG-VERSION-MATCH
  it('M-DIST-TAG-VERSION-MATCH:tag 版本与 package.json 不符 -> 拒', () => {
    const bumped = PKG_TEXT.replace(`"version": "${CUR}"`, '"version": "9.9.9"');
    expect(bumped).not.toBe(PKG_TEXT);
    expect(pre({ packageJsonText: bumped })).toEqual(['version:package_json']);
    expect(pre({ tag: 'kw-v9.9.9' })).toEqual(['version:package_json', 'version:tool_version']);
  });
  it('M-DIST-TAG-VERSION-MATCH:TOOL_VERSION 漏改 -> 拒', () => {
    const bumped = PKG_TEXT.replace(`"version": "${CUR}"`, '"version": "9.9.9"');
    expect(pre({ tag: 'kw-v9.9.9', packageJsonText: bumped })).toEqual(['version:tool_version']);
  });
  it('输入读不到或不合形状 -> 拒,不当作相等', () => {
    expect(pre({ packageJsonText: null })).toEqual(['version:package_json_unreadable']);
    expect(pre({ packageJsonText: '{' })).toEqual(['version:package_json_unreadable']);
    expect(pre({ packageJsonText: '{"version":1}' })).toEqual(['version:package_json_unreadable']);
    expect(pre({ versionsSource: null })).toEqual(['version:tool_version_unreadable']);
    expect(pre({ versionsSource: '' })).toEqual(['version:tool_version_unreadable']);
  });
});

const manifest = (o: Record<string, unknown> = {}): string =>
  JSON.stringify({ name: '@chovizzz/kw', version: '0.1.0', ...o });
const tgzWith = (data: string): Buffer =>
  makeTgz([
    { path: 'package/package.json', data },
    { path: 'package/README.md', data: '# kw\n' },
  ]);

describe('待发 tgz 核对 tgzProblems', () => {
  const good = tgzWith(manifest());
  it('正例:摘要相符、name 为 kw、version 等于 tag 版本', () => {
    expect(tgzProblems({ tag: 'kw-v0.1.0', tgz: good, expectedSha256: sha256Hex(good) })).toEqual({
      problems: [],
      sha256: sha256Hex(good),
    });
  });
  // MUTATION-ANCHOR(测试侧): M-DIST-TGZ-DIGEST
  it('M-DIST-TGZ-DIGEST:门禁后替换 tgz -> digest:mismatch;摘要为空 / 未设置 -> digest:missing', () => {
    const other = tgzWith(manifest({ description: 'x' }));
    expect(
      tgzProblems({ tag: 'kw-v0.1.0', tgz: other, expectedSha256: sha256Hex(good) }).problems,
    ).toEqual(['digest:mismatch']);
    expect(tgzProblems({ tag: 'kw-v0.1.0', tgz: good, expectedSha256: '' }).problems).toEqual([
      'digest:missing',
    ]);
    expect(
      tgzProblems({ tag: 'kw-v0.1.0', tgz: good, expectedSha256: undefined }).problems,
    ).toEqual(['digest:missing']);
    expect(
      tgzProblems({ tag: 'kw-v0.1.0', tgz: good, expectedSha256: sha256Hex(good).toUpperCase() })
        .problems,
    ).toEqual(['digest:missing']);
  });
  // MUTATION-ANCHOR(测试侧): M-DIST-PUBLISH-NAME
  it('M-DIST-PUBLISH-NAME:tgz 名为主包 -> manifest:name;版本与 tag 不符 -> manifest:version', () => {
    const main = tgzWith(manifest({ name: '@chovizzz/agent-kit' }));
    expect(
      tgzProblems({ tag: 'kw-v0.1.0', tgz: main, expectedSha256: sha256Hex(main) }).problems,
    ).toEqual(['manifest:name']);
    expect(
      tgzProblems({ tag: 'kw-v0.1.1', tgz: good, expectedSha256: sha256Hex(good) }).problems,
    ).toEqual(['manifest:version']);
    expect(
      tgzProblems({ tag: 'kw-v0.1.0-rc.0', tgz: good, expectedSha256: sha256Hex(good) }).problems,
    ).toEqual(['manifest:version']);
  });
  it('tag 形状不对、包内没有 / 有两份 package.json、清单不是 JSON 对象、tgz 坏 -> 拒', () => {
    expect(
      tgzProblems({ tag: 'kw-v0.1', tgz: good, expectedSha256: sha256Hex(good) }).problems,
    ).toEqual(['tag:shape']);
    const none = makeTgz([{ path: 'package/README.md', data: '#' }]);
    expect(
      tgzProblems({ tag: 'kw-v0.1.0', tgz: none, expectedSha256: sha256Hex(none) }).problems,
    ).toEqual(['manifest:unreadable']);
    const two = makeTgz([
      { path: 'package/package.json', data: manifest() },
      { path: 'package/package.json', data: manifest() },
    ]);
    expect(
      tgzProblems({ tag: 'kw-v0.1.0', tgz: two, expectedSha256: sha256Hex(two) }).problems,
    ).toEqual(['manifest:unreadable']);
    for (const bad of ['[]', 'null', '{']) {
      const t = tgzWith(bad);
      expect(
        tgzProblems({ tag: 'kw-v0.1.0', tgz: t, expectedSha256: sha256Hex(t) }).problems,
      ).toEqual(['manifest:unreadable']);
    }
    const junk = Buffer.from('not a tgz');
    expect(
      tgzProblems({ tag: 'kw-v0.1.0', tgz: junk, expectedSha256: sha256Hex(junk) }).problems,
    ).toEqual(['tar:gunzip']);
  });
});

type Io = Parameters<typeof runCheckKwPublish>[1];
function cli(
  argv: string[],
  o: Partial<Io> & { files?: Record<string, Uint8Array | string> } = {},
): { code: number; out: string[]; err: string[]; ancestry: [string, string][] } {
  const out: string[] = [];
  const err: string[] = [];
  const ancestry: [string, string][] = [];
  const files: Record<string, Uint8Array | string> = {
    '/pkg/package.json': PKG_TEXT,
    '/pkg/src/util/versions.ts': VERSIONS_TEXT,
    ...o.files,
  };
  const code = runCheckKwPublish(argv, {
    pkgRoot: '/pkg',
    readFile: (p) => {
      const v = files[p];
      if (v === undefined) throw new Error(`ENOENT ${p}`);
      return typeof v === 'string' ? Buffer.from(v) : v;
    },
    gitHead: () => `${C1}\n`,
    isAncestor: (c, r) => {
      ancestry.push([c, r]);
      return true;
    },
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    ...o,
  });
  return { code, out, err, ancestry };
}

describe('命令外壳 runCheckKwPublish', () => {
  it('preflight 正例:一行 PASS,祖先核对的目标写死为 origin/main', () => {
    const r = cli(['preflight', '--tag', `kw-v${CUR}`, '--commit', C1]);
    expect(r.code).toBe(0);
    expect(r.err).toEqual([]);
    expect(r.out).toEqual([
      `check-kw-publish: preflight PASS tag=kw-v${CUR} version=${CUR} commit=${C1}`,
    ]);
    expect(MAIN_REF).toBe('origin/main');
    expect(r.ancestry).toEqual([[C1, 'origin/main']]);
  });
  it('preflight 负例:不在 main 上 / git 出错 / 文件读不到 -> 退出码 1,不打印 PASS', () => {
    const off = cli(['preflight', '--tag', `kw-v${CUR}`, '--commit', C1], {
      isAncestor: () => false,
    });
    expect([off.code, off.out, off.err]).toEqual([
      1,
      [],
      ['check-kw-publish: preflight FAIL', '  tag:not_on_main'],
    ]);
    const boom = cli(['preflight', '--tag', `kw-v${CUR}`, '--commit', C1], {
      isAncestor: () => {
        throw new Error('git');
      },
      gitHead: () => {
        throw new Error('git');
      },
    });
    expect(boom.code).toBe(1);
    expect(boom.err).toEqual([
      'check-kw-publish: preflight FAIL',
      '  commit:head_unreadable',
      '  tag:ancestry_unreadable',
    ]);
    const missing = cli(['preflight', '--tag', `kw-v${CUR}`, '--commit', C1], {
      readFile: () => {
        throw new Error('ENOENT');
      },
    });
    expect(missing.code).toBe(1);
    expect(missing.out).toEqual([]);
  });
  it('tgz 正例与负例', () => {
    const t = tgzWith(manifest());
    const files = { '/x.tgz': t };
    const ok = cli(['tgz', '--tgz', '/x.tgz', '--sha256', sha256Hex(t), '--tag', 'kw-v0.1.0'], {
      files,
    });
    expect(ok.code).toBe(0);
    expect(ok.out).toEqual([
      `check-kw-publish: tgz PASS name=@chovizzz/kw version=0.1.0 sha256=${sha256Hex(t)}`,
    ]);
    const empty = cli(['tgz', '--tgz', '/x.tgz', '--sha256', '', '--tag', 'kw-v0.1.0'], {
      files,
    });
    expect([empty.code, empty.out, empty.err[1]]).toEqual([1, [], '  digest:missing']);
    const gone = cli(['tgz', '--tgz', '/y.tgz', '--sha256', sha256Hex(t), '--tag', 'kw-v0.1.0']);
    expect([gone.code, gone.err[1]]).toEqual([1, '  tgz:unreadable']);
    const blank = cli(['tgz', '--tgz', '', '--sha256', sha256Hex(t), '--tag', 'kw-v0.1.0']);
    expect([blank.code, blank.err[1]]).toEqual([1, '  tgz:missing']);
  });
  it.each<[string[]]>([
    [[]],
    [['publish']],
    [['preflight', '--tag', 'kw-v0.1.0']],
    [['preflight', '--tag', 'kw-v0.1.0', '--commit', C1, '--tag', 'kw-v0.1.0']],
    [['preflight', '--tag', 'kw-v0.1.0', '--commit', C1, '--main', 'origin/dev']],
    [['tgz', '--tgz', '/x.tgz', '--sha256', 'a'.repeat(64)]],
    [['tgz', '--tgz', '/x.tgz', '--sha256']],
  ])('参数错 %j -> 退出码 2', (argv) => {
    const r = cli(argv);
    expect(r.code).toBe(2);
    expect(r.out).toEqual([]);
  });
});
