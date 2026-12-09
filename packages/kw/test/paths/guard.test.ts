import { describe, expect, it } from 'vitest';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { KwError } from '../../src/ports/errors.js';
import { PathGuard, assertNoOverlap, findToolRepoRoot, isInside } from '../../src/paths/guard.js';
import { MemFs } from '../helpers/mem-fs.js';

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

function setup(allowInsideGit = false): { mem: MemFs; rec: RecordingFs; guard: PathGuard } {
  const mem = new MemFs(1000);
  mem.mkdirp('/home/u', 0o755);
  mem.mkdirp('/repo/.git');
  const rec = new RecordingFs(mem);
  const guard = new PathGuard({ fs: rec, uid: 1000, toolRepoRoot: '/repo', allowInsideGit });
  return { mem, rec, guard };
}

describe('T0.1 叶子检查(M-PATH-LEAF)', () => {
  it('usage.jsonl 是符号链接 / 0644 / 非常规文件 -> E_PATH_LEAF,该路径未被打开', async () => {
    const { mem, rec, guard } = setup();
    mem.mkdirp('/home/u/.kw/p/ledger', 0o700);
    mem.writeFile('/elsewhere/real.jsonl', 'x', 0o600);
    mem.symlink('/elsewhere/real.jsonl', '/home/u/.kw/p/ledger/link.jsonl');
    mem.writeFile('/home/u/.kw/p/ledger/wide.jsonl', 'x', 0o644);
    mem.mkdirp('/home/u/.kw/p/ledger/dir.jsonl', 0o700);
    mem.writeFile('/home/u/.kw/p/ledger/foreign.jsonl', 'x', 0o600);
    mem.setUid('/home/u/.kw/p/ledger/foreign.jsonl', 0);
    for (const n of ['link', 'wide', 'dir', 'foreign']) {
      expect(await codeOf(guard.checkLeaf(`/home/u/.kw/p/ledger/${n}.jsonl`))).toBe('E_PATH_LEAF');
    }
    expect(rec.ops('open')).toEqual([]);
  });
  it('非常规文件(目录 / 符号链接 / fifo)即使属主与权限位合规也拒,reason 为对象类型', async () => {
    const { mem, rec, guard } = setup();
    mem.mkdirp('/home/u/l', 0o700);
    mem.mkdirp('/home/u/l/dir.jsonl', 0o600);
    mem.symlink('/home/u/l/target', '/home/u/l/link.jsonl');
    mem.setMode('/home/u/l/link.jsonl', 0o600);
    mem.mkfifo('/home/u/l/fifo.jsonl');
    mem.setMode('/home/u/l/fifo.jsonl', 0o600);
    for (const [n, kind] of [
      ['dir', 'dir'],
      ['link', 'symlink'],
      ['fifo', 'fifo'],
    ] as const) {
      const err = await guard.checkLeaf(`/home/u/l/${n}.jsonl`).catch((e: unknown) => e);
      expect(err, n).toBeInstanceOf(KwError);
      expect((err as KwError).code, n).toBe('E_PATH_LEAF');
      expect((err as KwError).detail['reason'], n).toBe(kind);
    }
    expect(rec.ops('open')).toEqual([]);
  });
  it('权限位逐位核对:属主执行位 / 组任何位 / 其他任何位都拒(mode 不宽于 0600)', async () => {
    const { mem, guard } = setup();
    mem.mkdirp('/home/u/m', 0o700);
    const modes: Array<[number, boolean]> = [
      [0o600, true],
      [0o400, true],
      [0o200, true],
      [0o700, false], // 仅属主执行位
      [0o610, false], // 组执行
      [0o660, false], // 组读写(其他无权限)
      [0o640, false], // 组只读
      [0o601, false], // 其他执行
      [0o606, false], // 其他读写
    ];
    for (const [mode, ok] of modes) {
      const p = `/home/u/m/f${mode.toString(8)}.jsonl`;
      mem.writeFile(p, 'x', mode);
      const err = await guard.checkLeaf(p).catch((e: unknown) => e);
      if (ok) expect(err, mode.toString(8)).toBeUndefined();
      else {
        expect(err, mode.toString(8)).toBeInstanceOf(KwError);
        expect((err as KwError).code).toBe('E_PATH_LEAF');
        expect((err as KwError).detail['reason']).toBe('mode');
      }
    }
  });
  it('正向控制:0600 本人常规文件与不存在的叶子通过', async () => {
    const { mem, guard } = setup();
    mem.writeFile('/home/u/ok.jsonl', 'x', 0o600);
    await expect(guard.checkLeaf('/home/u/ok.jsonl')).resolves.toBeUndefined();
    await expect(guard.checkLeaf('/home/u/absent.jsonl')).resolves.toBeUndefined();
  });
  it('storage.local.root 权限 0755 -> E_PATH_PERMS;祖先组可写 -> E_PATH_PERMS;sticky 祖先放行', async () => {
    const { mem, guard } = setup();
    mem.mkdirp('/home/u/store', 0o755);
    expect(await codeOf(guard.checkDirPerms('/home/u/store'))).toBe('E_PATH_PERMS');
    mem.mkdirp('/home/u/ok', 0o700);
    await expect(guard.checkDirPerms('/home/u/ok')).resolves.toBeUndefined();
    mem.mkdirp('/shared', 0o775);
    mem.mkdirp('/shared/store', 0o700);
    expect(await codeOf(guard.checkDirPerms('/shared/store'))).toBe('E_PATH_PERMS');
    mem.mkdirp('/tmpx', 0o1777);
    mem.mkdirp('/tmpx/store', 0o700);
    await expect(guard.checkDirPerms('/tmpx/store')).resolves.toBeUndefined();
  });
});

describe('PathGuard 规则', () => {
  it('规则 2:输出目标位于工具仓库树内 -> E_PATH_IN_TOOL_REPO(无豁免,即便 allowInsideGit)', async () => {
    const { guard } = setup(true);
    expect(await codeOf(guard.checkOutput('/repo/out/data'))).toBe('E_PATH_IN_TOOL_REPO');
  });
  it('规则 3:任何含 .git 的祖先 -> E_PATH_IN_GIT_TREE;allowInsideGit 放行', async () => {
    const a = setup();
    a.mem.mkdirp('/work/proj/.git');
    expect(await codeOf(a.guard.checkOutput('/work/proj/data'))).toBe('E_PATH_IN_GIT_TREE');
    const b = setup(true);
    b.mem.mkdirp('/work/proj/.git');
    await expect(b.guard.checkOutput('/work/proj/data')).resolves.toBe('/work/proj/data');
  });
  it('规则 1:符号链接祖先指向树外 -> E_PATH_SYMLINK;指向树内放行', async () => {
    const { mem, guard } = setup();
    mem.mkdirp('/outside/real');
    mem.symlink('/outside/real', '/home/u/.kw');
    expect(await codeOf(guard.checkOutput('/home/u/.kw/p'))).toBe('E_PATH_SYMLINK');
    mem.mkdirp('/home/u/inner');
    mem.symlink('/home/u/inner', '/home/u/alias');
    await expect(guard.checkOutput('/home/u/alias/p')).resolves.toBe('/home/u/inner/p');
  });
  it('B6 悬空符号链接(目标不存在)-> E_PATH_SYMLINK,而不是泄漏 ENOENT 类错误', async () => {
    const { mem, guard } = setup();
    mem.symlink('/nowhere/at/all', '/home/u/dangle');
    expect(await codeOf(guard.checkOutput('/home/u/dangle'))).toBe('E_PATH_SYMLINK');
    expect(await codeOf(guard.checkOutput('/home/u/dangle/p'))).toBe('E_PATH_SYMLINK');
  });
  it('规则 4:data_dir 与 sources root 互相包含 -> E_PATH_OVERLAP', () => {
    expect(overlapCode(() => assertNoOverlap('/a/b', ['/a'], 'data_dir'))).toBe('E_PATH_OVERLAP');
    expect(overlapCode(() => assertNoOverlap('/a', ['/a/b'], 'data_dir'))).toBe('E_PATH_OVERLAP');
    expect(overlapCode(() => assertNoOverlap('/a', ['/a'], 'data_dir'))).toBe('E_PATH_OVERLAP');
    expect(() => assertNoOverlap('/ab', ['/a'], 'data_dir')).not.toThrow();
  });
  it('findToolRepoRoot:向上找第一个含 .git 的目录;找不到则为起点', async () => {
    const { mem, rec } = setup();
    mem.mkdirp('/repo/packages/kw/src');
    expect(await findToolRepoRoot(rec, '/repo/packages/kw/src')).toBe('/repo');
    expect(await findToolRepoRoot(rec, '/home/u')).toBe('/home/u');
  });
  it('createPrivateDir:逐级 0700 创建并复核权限', async () => {
    const { mem, guard } = setup();
    await guard.createPrivateDir('/home/u/.kw/p/staged');
    expect(mem.modeOf('/home/u/.kw/p/staged')).toBe(0o700);
    // 中间新建的父目录同样 0700
    expect(mem.modeOf('/home/u/.kw')).toBe(0o700);
    expect(mem.modeOf('/home/u/.kw/p')).toBe(0o700);
    expect(isInside('/home/u/.kw/p', '/home/u')).toBe(true);
  });
  it('A2 createPrivateDir 用 checkOutput 的 real 建目录:符号链接祖先指向 0777 无 sticky 目录 -> E_PATH_PERMS', async () => {
    const { mem, guard } = setup();
    mem.mkdirp('/home/u/inner', 0o777);
    mem.symlink('/home/u/inner', '/home/u/alias');
    expect(await codeOf(guard.createPrivateDir('/home/u/alias/p'))).toBe('E_PATH_PERMS');
  });
  it('A2 createPrivateDir 经树内符号链接:目录建在真实路径下', async () => {
    const { mem, guard } = setup();
    mem.mkdirp('/home/u/inner', 0o700);
    mem.symlink('/home/u/inner', '/home/u/alias');
    await guard.createPrivateDir('/home/u/alias/p');
    expect(mem.modeOf('/home/u/inner/p')).toBe(0o700);
  });
  it('A2 checkDirPerms:符号链接祖先先 resolve 再按真实目录检查(0777 -> E_PATH_PERMS;0700 放行)', async () => {
    const { mem, guard } = setup();
    mem.mkdirp('/home/u/wide', 0o777);
    mem.mkdirp('/home/u/wide/store', 0o700);
    mem.symlink('/home/u/wide', '/home/u/link-wide');
    expect(await codeOf(guard.checkDirPerms('/home/u/link-wide/store'))).toBe('E_PATH_PERMS');
    mem.mkdirp('/home/u/tight', 0o700);
    mem.mkdirp('/home/u/tight/store', 0o700);
    mem.symlink('/home/u/tight', '/home/u/link-tight');
    await expect(guard.checkDirPerms('/home/u/link-tight/store')).resolves.toBeUndefined();
  });
  it('A2 checkDirPerms:悬空符号链接祖先 fail closed(E_PATH_SYMLINK)', async () => {
    const { mem, guard } = setup();
    mem.symlink('/nowhere', '/home/u/dangle');
    expect(await codeOf(guard.checkDirPerms('/home/u/dangle/store'))).toBe('E_PATH_SYMLINK');
  });
});

describe('非规范路径一律拒绝(fail closed)', () => {
  it('相对路径 / . / .. 段 -> E_CONFIG,不做字符串级包含判定', async () => {
    const { guard } = setup();
    for (const p of ['foo/bar', '/a/../repo/out', '/a/./b', '/repo/x/../../repo/y', '']) {
      expect(await codeOf(guard.checkOutput(p)), p).toBe('E_CONFIG');
      expect(await codeOf(guard.checkLeaf(p)), p).toBe('E_CONFIG');
      expect(await codeOf(guard.checkDirPerms(p)), p).toBe('E_CONFIG');
    }
  });
  it('经不存在的中间段绕回工具仓库树的 `..` 写法被拒,而不是放行', async () => {
    const { mem, guard } = setup();
    mem.mkdirp('/a');
    expect(await codeOf(guard.checkOutput('/a/missing/../../repo/out'))).toBe('E_CONFIG');
  });
});

function overlapCode(f: () => void): string {
  try {
    f();
  } catch (e) {
    return e instanceof KwError ? e.code : 'OTHER';
  }
  return 'NO_ERROR';
}
