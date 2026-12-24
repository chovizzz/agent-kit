/**
 * KW7 7b 走通的扫描判定(CONTRACT §21.9):
 * - M-DIST-WALK-NO-SECRET:合成凭据值在输出与目录里零命中;植入同值即判红;
 * - M-DIST-WALK-HOME-DIFF:起点标记之后新增的文件只落在许可目录下(逐段匹配前缀);
 * - 存放目录第一层只有发布产物与 setup 的记录。
 */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  changedSince,
  countNeedles,
  newFileProblems,
  remoteLayoutProblems,
} from './walk/walk-scan.mjs';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const KEY = ['kwwalk', 'synthetic', 'value', 'one'].join('-');
const LINE = ['synthetic', 'login', 'key', 'line'].join('/');

describe('M-DIST-WALK-NO-SECRET:合成凭据零命中', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-NO-SECRET
  it('干净输出零命中', () => {
    expect(countNeedles(enc('release_id: r1\nsteps: []\n'), [KEY, LINE])).toBe(0);
  });
  it('植入同值 -> 命中(任一个值、多次出现都计)', () => {
    expect(countNeedles(enc(`log ${KEY} end`), [KEY, LINE])).toBe(1);
    expect(countNeedles(enc(`${LINE}\n${LINE}\n${KEY}`), [KEY, LINE])).toBe(3);
  });
  it('太短或为空的值 = 拒(装配错误不当作零命中)', () => {
    expect(() => countNeedles(enc('x'), [''])).toThrow();
    expect(() => countNeedles(enc('x'), ['short'])).toThrow();
  });
});

describe('M-DIST-WALK-HOME-DIFF:新增文件只落在许可目录', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-HOME-DIFF
  const allow = ['/kwhome/.kw', '/kwhome/.npm-global', '/kwhome/.npm'];
  it('许可目录内 -> 零违例', () => {
    expect(
      newFileProblems(
        ['/kwhome/.kw/demo/kw.yaml', '/kwhome/.npm-global/bin/kw', '/kwhome/.npm/_logs/a.log', ''],
        allow,
      ),
    ).toEqual([]);
  });
  it('写到 HOME 别处、/tmp、相邻同前缀目录 -> 判红', () => {
    expect(
      newFileProblems(['/kwhome/notes.txt', '/tmp/x', '/kwhome/.kwx/y', '/kwhome/.npmrc'], allow),
    ).toEqual([
      'outside:/kwhome/notes.txt',
      'outside:/tmp/x',
      'outside:/kwhome/.kwx/y',
      'outside:/kwhome/.npmrc',
    ]);
  });
  it('许可集合为空(C3)时任何新增文件都判红;忽略项只忽略逐字相等的路径', () => {
    expect(newFileProblems(['/tmp/.kw-walk-mark'], [], ['/tmp/.kw-walk-mark'])).toEqual([]);
    expect(newFileProblems(['/kwhome/.kw/demo/kw.yaml'], [], ['/kwhome/.kw'])).toEqual([
      'outside:/kwhome/.kw/demo/kw.yaml',
    ]);
  });
  it('许可目录不是绝对路径或为根 = 拒', () => {
    expect(() => newFileProblems([], ['/'])).toThrow();
    expect(() => newFileProblems([], ['kwhome'])).toThrow();
  });
});

describe('新增文件清单按 ctime 列', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-SINCE
  it('mtime 早于标记的文件照样列出;链接列出、目录不列;排除目录整棵跳过', () => {
    const root = mkdtempSync(join(tmpdir(), 'kw-since-'));
    try {
      mkdirSync(join(root, 'sub'));
      mkdirSync(join(root, 'skip'));
      const old = join(root, 'sub', 'unpacked');
      writeFileSync(old, 'x');
      utimesSync(old, 0, 0);
      symlinkSync('unpacked', join(root, 'sub', 'link'));
      writeFileSync(join(root, 'skip', 'y'), 'y');
      const ctime = lstatSync(old, { bigint: true }).ctimeNs;
      const mark = ctime - 1_000_000_000n;
      expect(changedSince(root, mark, [join(root, 'skip')]).sort()).toEqual([
        join(root, 'sub', 'link'),
        old,
      ]);
      expect(changedSince(root, ctime + 60_000_000_000n)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('根读不到 = 抛(不当作没有新文件)', () => {
    expect(() => changedSince(join(tmpdir(), 'kw-since-absent', 'x'), 0n)).toThrow();
  });
});

describe('存放目录第一层只有发布产物', () => {
  it('setup 记录 + 发布存储布局 -> 零违例', () => {
    expect(
      remoteLayoutProblems([
        'owner',
        'ready',
        'alloc.json',
        'current',
        'journal.jsonl',
        'releases',
      ]),
    ).toEqual([]);
  });
  it('多出语料文件或配置 -> 判红;缺 current / releases -> 判红', () => {
    expect(remoteLayoutProblems(['owner', 'ready', 'current', 'releases', 'alpha.md'])).toEqual([
      'foreign:alpha.md',
    ]);
    expect(remoteLayoutProblems(['owner', 'ready'])).toEqual([
      'missing:current',
      'missing:releases',
    ]);
  });
});
