import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import type { StatLite } from '../../src/ports/fs.js';
import { categoryAllowed, checkDirLevel, matchAuthorized } from '../../src/source/whitelist.js';
import { matchComponent, matchGlob, prefixMayMatch, splitGlob } from '../../src/source/glob.js';
import { allDataText, makeWorld } from '../helpers/world.js';

const src = { root: '/c/docs', include: ['**/*.md'], exclude: [] as string[] };

describe('T1.0 matchAuthorized(组件级,不经枚举)', () => {
  it('前缀相似目录 / 点文件 / .. 一律不授权', () => {
    const all = { ...src, include: ['**/*'] };
    expect(matchAuthorized(all, '/c/docs-private/x.md').ok).toBe(false);
    expect(matchAuthorized(all, '/c/docs/../x').ok).toBe(false);
    expect(matchAuthorized(all, '/c/docs/.env').ok).toBe(false);
  });
  it('正向控制:根内普通文件被授权,rel 为组件序列', () => {
    expect(matchAuthorized(src, '/c/docs/a/b.md')).toEqual({ ok: true, rel: ['a', 'b.md'] });
  });
  it('空组件 / 相对路径 / 根自身 / exclude 优先于 include', () => {
    expect(matchAuthorized(src, '/c/docs//a.md').ok).toBe(false);
    expect(matchAuthorized(src, 'c/docs/a.md').ok).toBe(false);
    expect(matchAuthorized(src, '/c/docs').ok).toBe(false);
    expect(matchAuthorized({ ...src, exclude: ['a/**'] }, '/c/docs/a/x.md').ok).toBe(false);
  });
  it('categoryAllowed 是集合成员判断', () => {
    expect(categoryAllowed(['docs'], 'docs')).toBe(true);
    expect(categoryAllowed(['docs'], 'secret')).toBe(false);
  });
});

describe('glob(组件级)', () => {
  it('点文件只被显式点开头的 glob 组件匹配', () => {
    expect(matchComponent('*', '.env')).toBe(false);
    expect(matchComponent('.*', '.env')).toBe(true);
    expect(matchGlob(['**', '*.md'], ['a', '.h', 'x.md'])).toBe(false);
    expect(matchGlob(['**', '*.md'], ['a', 'b', 'x.md'])).toBe(true);
  });
  it('字符类与问号', () => {
    expect(matchComponent('a[0-9]?.md', 'a1x.md')).toBe(true);
    expect(matchComponent('a[!0-9]?.md', 'a1x.md')).toBe(false);
  });
  it('splitGlob 拒绝 .. / 绝对路径 / 空组件 / 反斜杠', () => {
    for (const g of ['../x', '/x', 'a//b', 'a\\b', '']) expect(splitGlob(g)).toBeNull();
  });
  it('prefixMayMatch:只在可能通向匹配时下钻', () => {
    expect(prefixMayMatch(['docs', '*.md'], ['docs'])).toBe(true);
    expect(prefixMayMatch(['docs', '*.md'], ['other'])).toBe(false);
    expect(prefixMayMatch(['**', '*.md'], ['a', 'b'])).toBe(true);
    expect(prefixMayMatch(['**', '*.md'], ['.git'])).toBe(false);
  });
});

describe('T1.1 前缀相似目录不被触及', () => {
  it('docs-private 下任何路径都没有 lstat/open/readdir,标记不出现在输出', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    w.mem.writeFile('/c/docs/ok.md', '# ok\nhello world line\n');
    w.mem.writeFile('/c/docs-private/secret.md', '# s\nSECRET-MARKER-XYZ\n');
    const snap = await w.freeze();
    expect(w.rec.touching('/c/docs-private')).toEqual([]);
    expect(snap.manifest.files.map((f) => f.path)).toEqual(['docs/ok.md']);
    expect(allDataText(w.mem)).not.toContain('SECRET-MARKER-XYZ');
  });
});

describe('T1.2 逐级 lstat 拒链接(枚举后换成符号链接)', () => {
  it('文件 E_SYMLINK,外部对象未被 open,快照仍可封存', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    w.mem.writeFile('/c/docs/a/x.md', '# a\ninside content line\n');
    w.mem.writeFile('/c/docs/keep.md', '# keep\nkeep content line\n');
    w.mem.writeFile('/outside/x.md', '# o\nOUTSIDE-MARKER\n');
    const outsideId = w.mem.identity('/outside/x.md');
    let swapped = false;
    w.rec.setHook(async (ev) => {
      if (!swapped && ev.phase === 'after' && ev.op === 'readdir' && ev.path === '/c/docs/a') {
        swapped = true;
        w.mem.removeTree('/c/docs/a');
        w.mem.symlink('/outside', '/c/docs/a');
      }
    });
    const snap = await w.freeze();
    expect(swapped).toBe(true);
    expect(snap.manifest.rejected).toEqual([{ path: 'docs/a/x.md', reason: 'E_SYMLINK' }]);
    expect(snap.manifest.files.map((f) => f.path)).toEqual(['docs/keep.md']);
    expect(w.rec.touching('/outside').filter((e) => e.op === 'open')).toEqual([]);
    expect(w.rec.identitiesOpened()).not.toContain(outsideId);
    expect(allDataText(w.mem)).not.toContain('OUTSIDE-MARKER');
  });
});

describe('T1.3 读前祖先身份复核(open 之前换父目录)', () => {
  it('E_RACE,读取字节数为 0,构建失败(退出码 6)', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    w.mem.writeFile('/c/docs/a/x.md', '# a\nbody line of text\n');
    w.mem.mkdirp('/outside');
    let swapped = false;
    w.rec.setHook(async (ev) => {
      if (!swapped && ev.phase === 'before' && ev.op === 'open' && ev.path === '/c/docs/a/x.md') {
        swapped = true;
        // 把同一个目录对象搬到树外,原位换成指向它的符号链接:文件 identity 不变,只有祖先复核能发现
        await w.mem.rename('/c/docs/a', '/outside/a');
        w.mem.symlink('/outside/a', '/c/docs/a');
      }
    });
    const err = await w.freeze().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KwError);
    expect((err as KwError).code).toBe('E_RACE');
    expect((err as KwError).exitCode).toBe(6);
    expect(w.rec.bytesRead).toBe(0);
  });
});

describe('T1.4 常规文件检查', () => {
  it('符号链接文件 E_SYMLINK;FIFO 与目录从不 open;清单不含', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    w.mem.writeFile('/c/docs/real.md', '# r\nreal file body line\n');
    w.mem.symlink('/c/docs/real.md', '/c/docs/link.md');
    w.mem.mkfifo('/c/docs/pipe.md');
    w.mem.mkdirp('/c/docs/dir.md');
    w.mem.writeFile('/c/docs/dir.md/in.md', '# in\ninner file body line\n');
    const snap = await w.freeze();
    const reasons = Object.fromEntries(snap.manifest.rejected.map((r) => [r.path, r.reason]));
    expect(reasons['docs/link.md']).toBe('E_SYMLINK');
    expect(reasons['docs/pipe.md']).toBe('E_NOT_REGULAR');
    const opened = w.rec.ops('open').map((e) => e.path);
    expect(opened).not.toContain('/c/docs/pipe.md');
    expect(opened).not.toContain('/c/docs/dir.md');
    expect(opened).not.toContain('/c/docs/link.md');
    expect(snap.manifest.files.map((f) => f.path).sort()).toEqual([
      'docs/dir.md/in.md',
      'docs/real.md',
    ]);
  });
});

describe('T1.5 类别交集', () => {
  it('类别不在 allow_categories 的源:任何路径都未被 readdir/open/lstat', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    w.addSource('priv', '/c/priv', { category: 'secret' });
    w.mem.writeFile('/c/docs/a.md', '# a\nbody of the doc line\n');
    w.mem.writeFile('/c/priv/b.md', '# b\nPRIVATE-MARKER\n');
    const snap = await w.freeze();
    expect(w.rec.touching('/c/priv')).toEqual([]);
    expect(snap.manifest.sources.map((s) => s.id)).toEqual(['docs']);
    expect(allDataText(w.mem)).not.toContain('PRIVATE-MARKER');
  });
});

describe('T1.6 点文件规则', () => {
  it('.env 在 include **/* 下不被匹配,且从未被 lstat/open', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs', { include: ['**/*'] });
    w.mem.writeFile('/c/docs/.env', 'TOKEN-IN-DOTFILE\n');
    w.mem.writeFile('/c/docs/.hidden/x.md', 'HIDDEN-MARKER\n');
    w.mem.writeFile('/c/docs/a.md', '# a\nvisible body line\n');
    const snap = await w.freeze();
    expect(snap.manifest.files.map((f) => f.path)).toEqual(['docs/a.md']);
    expect(w.rec.touching('/c/docs/.env')).toEqual([]);
    expect(w.rec.touching('/c/docs/.hidden')).toEqual([]);
  });
});

describe('补充负例:根自身 / 空白名单 / 逐级目录类型 / 点文件与通配', () => {
  it('根自身不授权:即使 include 是 `**`(可匹配零组件)', () => {
    const all = { root: '/c/docs', include: ['**'], exclude: [] as string[] };
    expect(matchAuthorized(all, '/c/docs')).toEqual({ ok: false });
    expect(matchAuthorized(all, '/c/docs/a')).toEqual({ ok: true, rel: ['a'] });
  });
  it('allow_categories 为空 = 没有任何类别被授权(fail closed)', () => {
    expect(categoryAllowed([], 'docs')).toBe(false);
    expect(categoryAllowed([], '')).toBe(false);
  });
  it('checkDirLevel:符号链接 E_SYMLINK;非目录(文件 / fifo / 其他)E_NOT_DIR;目录通过', () => {
    const st = (kind: StatLite['kind']): StatLite => ({
      dev: '1',
      ino: '2',
      kind,
      mode: 0o755,
      uid: 1000,
      size: 0,
      mtimeNs: 0n,
    });
    expect(checkDirLevel(st('symlink'))).toBe('E_SYMLINK');
    for (const k of ['file', 'fifo', 'socket', 'device', 'other'] as const) {
      expect(checkDirLevel(st(k)), k).toBe('E_NOT_DIR');
    }
    expect(checkDirLevel(st('dir'))).toBeNull();
  });
  it('点文件规则对任何以非点开头的 glob 组件成立(不只是单独的 `*`)', () => {
    for (const pat of ['*.md', '*', '?env', '[.]env', '*env']) {
      expect(matchComponent(pat, '.env'), pat).toBe(false);
    }
    expect(matchComponent('*.md', '.hidden.md')).toBe(false);
    expect(matchComponent('.*.md', '.hidden.md')).toBe(true);
    expect(matchComponent('*.md', 'shown.md')).toBe(true);
  });
});
