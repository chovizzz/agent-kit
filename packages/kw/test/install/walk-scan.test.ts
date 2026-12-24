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
  claudeArgvProblems,
  countNeedles,
  newFileProblems,
  purgedLayoutProblems,
  remoteLayoutProblems,
  revokeProblems,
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

describe('注册 MCP 的命令形状', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-MCP-REGISTER
  const cfg = '/kwhome/.kw/demo/kw.yaml';
  const good = ['mcp', 'add', '--scope', 'user', 'kw-demo', '--', 'kw', 'mcp', '--config', cfg];
  it('恰好一次正确注册 -> 零违例', () => {
    expect(claudeArgvProblems(good, cfg)).toEqual([]);
  });
  it.each([
    ['子命令写错', good.map((a) => (a === 'add' ? 'add-json' : a))],
    ['服务名写错', good.map((a) => (a === 'kw-demo' ? 'kw' : a))],
    ['配置路径写错', good.map((a) => (a === cfg ? '/tmp/kw.yaml' : a))],
    ['少了分隔符', good.filter((a) => a !== '--')],
    ['记了两次', [...good, ...good]],
    ['没记到', []],
  ])('负例:%s -> 判红', (_n, argv) => {
    expect(claudeArgvProblems(argv, cfg).length).toBeGreaterThan(0);
  });
});

describe('撤销清除各步的判定', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-PURGE-STATE
  const at = '2027-01-02T03:04:05.006Z';
  const state = '{"purge":"not_revoked"}\n';
  const purge = `purge: purged\nrevoked_at: ${at}\ntokens_revoked: 0\ndeleted: 5\nresidue: 0\nlive_tokens: 0\nwriters: locked\n`;
  const after = `{"live_tokens":0,"purge":"purged","residue":0,"revoked_at":"${at}"}\n`;
  it('清除前 not_revoked、清除成功、复查 purged -> 零违例', () => {
    expect(revokeProblems('status-remote', 0, state, '')).toEqual([]);
    expect(revokeProblems('remote-purge', 0, purge, '', { deleted: 5 })).toEqual([]);
    expect(revokeProblems('status-purged', 0, after, '', { revokedAt: at })).toEqual([]);
  });
  it('负例:清除前状态不对、连不上', () => {
    expect(revokeProblems('status-remote', 0, after, '')).toEqual(['stdout']);
    expect(revokeProblems('status-remote', 7, '{"purge":"unreachable"}\n', '')).toEqual([
      'rc:7',
      'stdout',
    ]);
  });
  it('负例:清除被拒、未清净、删除数不对、时间形状不对、多一行', () => {
    const refused = 'error: E_BACKEND_UNAVAILABLE {"backend":"ssh","reason":"not_wired"}\n';
    expect(revokeProblems('remote-purge', 3, '', refused, { deleted: 5 })).toEqual([
      'rc:3',
      'stdout',
      'stderr',
    ]);
    for (const bad of [
      purge.replace('purge: purged', 'purge: purge_incomplete'),
      purge.replace('residue: 0', 'residue: 1'),
      purge.replace('deleted: 5', 'deleted: 0'),
      purge.replace('writers: locked', 'writers: declared'),
      purge.replace(at, 'yesterday'),
      `${purge}extra: 1\n`,
    ])
      expect(revokeProblems('remote-purge', 0, bad, '', { deleted: 5 })).toEqual(['stdout']);
    expect(revokeProblems('remote-purge', 0, purge, '', { deleted: 4 })).toEqual(['stdout']);
  });
  it('负例:复查仍是 not_revoked、有残留、时间不是清除步那一个', () => {
    for (const bad of [
      state,
      after.replace('"residue":0', '"residue":1'),
      after.replace('006Z', '007Z'),
    ])
      expect(revokeProblems('status-purged', 0, bad, '', { revokedAt: at })).toEqual(['stdout']);
  });
  it('负例:复查输出正确但退出码非 0 或带错误行 -> 各自报出', () => {
    expect(revokeProblems('status-purged', 7, after, '', { revokedAt: at })).toEqual(['rc:7']);
    expect(
      revokeProblems('status-purged', 0, after, 'error: E_STORE_CORRUPT {}\n', { revokedAt: at }),
    ).toEqual(['stderr']);
  });
  it('负例:动态值没给、未知步骤 -> 抛', () => {
    expect(() => revokeProblems('remote-purge', 0, purge, '')).toThrow(/deleted/);
    expect(() => revokeProblems('remote-purge', 0, purge, '', { deleted: 0 })).toThrow(/deleted/);
    expect(() => revokeProblems('status-purged', 0, after, '', { revokedAt: '' })).toThrow(
      /revoked-at/,
    );
    expect(() => revokeProblems('pull', 0, '', '')).toThrow(/revoke step/);
  });
  it('清除后的目录恰为 owner 与撤销记录;留下发布产物或缺记录 -> 判红', () => {
    expect(purgedLayoutProblems(['owner', 'revoked', ''])).toEqual([]);
    expect(purgedLayoutProblems(['owner', 'revoked', 'releases'])).toEqual(['left:releases']);
    expect(purgedLayoutProblems(['owner'])).toEqual(['missing:revoked']);
  });
});
