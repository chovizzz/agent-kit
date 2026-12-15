import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { verifyCorpusDir, verifyExportDir } from '../../src/corpus/verify.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import { KwError } from '../../src/ports/errors.js';
import type { FsPort } from '../../src/ports/fs.js';
import { exportEnv, OUT } from './env.js';
import { standardContent } from './repo-fake.js';

const reasonOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_REAL_CORPUS_GATE') return String(e.detail['reason']);
    throw e;
  }
};

async function exported(): Promise<{ env: ReturnType<typeof exportEnv>; pin: string }> {
  const env = exportEnv();
  const r = await env.run();
  return { env, pin: r.lockSha256 };
}
const check = (env: ReturnType<typeof exportEnv>, pin: string): Promise<unknown> =>
  verifyExportDir({ fs: env.mem, outDir: OUT, pin });

describe('verifyExportDir:导出目录与锁精确相等', () => {
  it('正例:返回 13 个文件的字节(读一次),字节等于提交里的内容', async () => {
    const { env, pin } = await exported();
    const v = await verifyExportDir({ fs: env.mem, outDir: OUT, pin });
    expect(v.lockSha256).toBe(pin);
    expect([...v.files.keys()].sort()).toEqual([...KW5_WHITELIST_V1]);
    for (const p of KW5_WHITELIST_V1)
      expect(new TextDecoder().decode(v.files.get(p))).toBe(standardContent(p));
    expect(env.mem.openHandleCount()).toBe(0);
  });
  it('意外的目录立即拒且不被进入(不 opendir);导出根多出文件 / 空目录 -> files_mismatch', async () => {
    const { env, pin } = await exported();
    env.mem.writeFile(`${OUT}/corpus/zzz/deep/x.md`, 'x');
    const opened: string[] = [];
    const fs: FsPort = new Proxy(env.mem, {
      get(t, k, r) {
        if (k === 'opendir')
          return (p: string) => {
            opened.push(p);
            return t.opendir(p);
          };
        const v = Reflect.get(t, k, r) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    expect(await reasonOf(verifyExportDir({ fs, outDir: OUT, pin }))).toBe('files_mismatch');
    expect(opened.some((p) => p.includes('/zzz'))).toBe(false);
    for (const extra of ['stray.txt', 'emptydir/']) {
      const x = await exported();
      if (extra.endsWith('/')) x.env.mem.mkdirp(`${OUT}/${extra.slice(0, -1)}`);
      else x.env.mem.writeFile(`${OUT}/${extra}`, 'x');
      expect(await reasonOf(check(x.env, x.pin)), extra).toBe('files_mismatch');
    }
  });
  it('files_mismatch 由集合核对本身给出(M-RC-FILES-EXACT):多一个文件 / 少一个文件 / 多一个空目录,语料文件一个都不被打开', async () => {
    const mutate: Array<[string, (e: ReturnType<typeof exportEnv>) => void]> = [
      ['extra-file', (e) => e.mem.writeFile(`${OUT}/corpus/docs/zz.md`, 'x', 0o600)],
      ['missing-file', (e) => e.mem.removeTree(`${OUT}/corpus/docs/deps.md`)],
      ['extra-empty-dir', (e) => e.mem.mkdirp(`${OUT}/corpus/docs/emptydir`)],
    ];
    for (const [name, m] of mutate) {
      const { env, pin } = await exported();
      m(env);
      const opened: string[] = [];
      const fs: FsPort = new Proxy(env.mem, {
        get(t, k, r) {
          if (k === 'open')
            return (p: string, ...rest: [never]) => {
              opened.push(p);
              return (t.open as (p: string, ...r: unknown[]) => Promise<number>)(p, ...rest);
            };
          const v = Reflect.get(t, k, r) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
      const lockBytes = env.mem.readBytes(`${OUT}/REALCORPUS.lock.json`);
      expect(
        await reasonOf(verifyCorpusDir({ fs, corpusRoot: `${OUT}/corpus`, lockBytes, pin })),
        name,
      ).toBe('files_mismatch');
      // 集合不等在读任何语料文件之前就拒(不靠逐文件哈希 / 读取失败顺带报同一个码)
      expect(
        opened.filter((p) => p.startsWith(`${OUT}/corpus/`)),
        name,
      ).toEqual([]);
    }
  });
  it('读取行为:成功时每个语料文件恰打开一次;坏 pin 时不打开任何语料文件;FIFO 路径绝不被打开', async () => {
    const mk = (mem: FsPort): { fs: FsPort; opened: string[] } => {
      const opened: string[] = [];
      const fs: FsPort = new Proxy(mem, {
        get(t, k, r) {
          if (k === 'open')
            return (p: string, ...rest: [never]) => {
              opened.push(p);
              return (t.open as (p: string, ...r: unknown[]) => Promise<number>)(p, ...rest);
            };
          const v = Reflect.get(t, k, r) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
      return { fs, opened };
    };
    {
      const { env, pin } = await exported();
      const { fs, opened } = mk(env.mem);
      await verifyExportDir({ fs, outDir: OUT, pin });
      const corpusOpens = opened.filter((p) => p.startsWith(`${OUT}/corpus/`));
      expect(corpusOpens.sort()).toEqual(KW5_WHITELIST_V1.map((p) => `${OUT}/corpus/${p}`));
    }
    {
      const { env } = await exported();
      const { fs, opened } = mk(env.mem);
      expect(await reasonOf(verifyExportDir({ fs, outDir: OUT, pin: 'f'.repeat(64) }))).toBe(
        'lock_pin',
      );
      expect(opened.filter((p) => p.startsWith(`${OUT}/corpus/`))).toEqual([]);
    }
    {
      const { env, pin } = await exported();
      env.mem.removeTree(`${OUT}/corpus/docs/deps.md`);
      env.mem.mkfifo(`${OUT}/corpus/docs/deps.md`);
      const { fs, opened } = mk(env.mem);
      expect(await reasonOf(verifyExportDir({ fs, outDir: OUT, pin }))).toBe('entry_kind');
      expect(opened).not.toContain(`${OUT}/corpus/docs/deps.md`);
    }
  });
  it('pin 不符 / 缺失 -> lock_pin(先于读取语料)', async () => {
    const { env } = await exported();
    expect(await reasonOf(check(env, 'f'.repeat(64)))).toBe('lock_pin');
    expect(await reasonOf(check(env, ''))).toBe('lock_pin');
  });
  it('改一字节 / 多一文件 / 少一文件 / 多一目录 / 内容等长替换 -> files_mismatch', async () => {
    const mutate: Array<[string, (e: ReturnType<typeof exportEnv>) => void]> = [
      ['flip', (e) => e.mem.flipByte(`${OUT}/corpus/docs/deps.md`, 2)],
      [
        'same-length',
        (e) =>
          e.mem.overwrite(
            `${OUT}/corpus/README.md`,
            standardContent('README.md').replace('#', '!'),
          ),
      ],
      ['extra', (e) => e.mem.writeFile(`${OUT}/corpus/zz.md`, 'x', 0o600)],
      ['extra-nested', (e) => e.mem.writeFile(`${OUT}/corpus/docs/zz/y.md`, 'x', 0o600)],
      ['missing', (e) => e.mem.removeTree(`${OUT}/corpus/rules/org/no-credentials-in-repo.md`)],
      ['empty-dir', (e) => e.mem.mkdirp(`${OUT}/corpus/empty`)],
      [
        'file-became-dir',
        (e) => {
          e.mem.removeTree(`${OUT}/corpus/docs/deps.md`);
          e.mem.mkdirp(`${OUT}/corpus/docs/deps.md`);
        },
      ],
      ['empty-nested-dir', (e) => e.mem.mkdirp(`${OUT}/corpus/docs/empty`)],
    ];
    for (const [name, m] of mutate) {
      const { env, pin } = await exported();
      m(env);
      expect(await reasonOf(check(env, pin)), name).toBe('files_mismatch');
      expect(env.mem.openHandleCount(), name).toBe(0);
    }
  });
  it('非普通文件:符号链接 / FIFO(绝不 open)/ 目录被换成指向树外的链接 -> entry_kind', async () => {
    const mutate: Array<[string, (e: ReturnType<typeof exportEnv>) => void]> = [
      [
        'symlink',
        (e) => {
          e.mem.writeFile('/elsewhere/secret.txt', 'secret', 0o600);
          e.mem.removeTree(`${OUT}/corpus/README.md`);
          e.mem.symlink('/elsewhere/secret.txt', `${OUT}/corpus/README.md`);
        },
      ],
      [
        'fifo',
        (e) => {
          e.mem.removeTree(`${OUT}/corpus/docs/deps.md`);
          e.mem.mkfifo(`${OUT}/corpus/docs/deps.md`);
        },
      ],
      [
        'dir-symlink',
        (e) => {
          e.mem.mkdirp('/elsewhere/d');
          e.mem.removeTree(`${OUT}/corpus/rules`);
          e.mem.symlink('/elsewhere/d', `${OUT}/corpus/rules`);
        },
      ],
    ];
    for (const [name, m] of mutate) {
      const { env, pin } = await exported();
      m(env);
      expect(await reasonOf(check(env, pin)), name).toBe('entry_kind');
    }
  });
  it('身份类错误统一映射 identity(带类型错误,不比对消息):语料文件与锁 / 摘要文件的 lstat 与 open 之间被持续换掉 -> identity', async () => {
    for (const target of [
      `${OUT}/corpus/README.md`,
      `${OUT}/REALCORPUS.lock.json`,
      `${OUT}/REALCORPUS.lock.sha256`,
    ]) {
      const { env, pin } = await exported();
      // 对该路径打开的句柄,fstat 总报另一个 inode:readSmallFile 重试耗尽后抛身份变化
      const fdPath = new Map<number, string>();
      const flipping = new Proxy(env.mem, {
        get: (t, k) => {
          if (k === 'open')
            return async (p: string, m: never, perm?: number) => {
              const fd = await t.open(p, m, perm);
              fdPath.set(fd, p);
              return fd;
            };
          if (k === 'fstat')
            return async (fd: number) => {
              const st = await t.fstat(fd);
              return fdPath.get(fd) === target ? { ...st, ino: st.ino + 1_000_003 } : st;
            };
          const v = (t as never as Record<string | symbol, unknown>)[k];
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      }) as unknown as FsPort;
      expect(await reasonOf(verifyExportDir({ fs: flipping, outDir: OUT, pin })), target).toBe(
        'identity',
      );
    }
  });
  it('锁 / 摘要文件自身必须是普通文件;摘要文件与锁不一致 -> 拒', async () => {
    {
      const { env, pin } = await exported();
      env.mem.removeTree(`${OUT}/REALCORPUS.lock.json`);
      env.mem.symlink(`${OUT}/REALCORPUS.lock.sha256`, `${OUT}/REALCORPUS.lock.json`);
      expect(await reasonOf(check(env, pin))).toBe('entry_kind');
    }
    {
      const { env, pin } = await exported();
      env.mem.overwrite(
        `${OUT}/REALCORPUS.lock.sha256`,
        `${'0'.repeat(64)}  REALCORPUS.lock.json\n`,
      );
      expect(await reasonOf(check(env, pin))).toBe('lock_pin');
    }
    {
      const { env, pin } = await exported();
      env.mem.removeTree(`${OUT}/REALCORPUS.lock.sha256`);
      expect(await reasonOf(check(env, pin))).toBe('files_mismatch');
    }
  });
  it('摘要副本逐字节比较:带 BOM / 多余换行 / 缺结尾换行 -> lock_pin', async () => {
    const good = (pin: string): string => `${pin}  REALCORPUS.lock.json\n`;
    for (const mut of [
      (t: string): string => '\ufeff' + t,
      (t: string): string => t + '\n',
      (t: string): string => t.trimEnd(),
      (t: string): string => t.replace('  ', ' '),
    ]) {
      const { env, pin } = await exported();
      env.mem.overwrite(`${OUT}/REALCORPUS.lock.sha256`, mut(good(pin)));
      expect(await reasonOf(check(env, pin))).toBe('lock_pin');
    }
  });
  it('属性:对 13 个文件中任一个的任一字节翻转 -> files_mismatch', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 12 }), fc.nat(10_000), async (which, at) => {
        const { env, pin } = await exported();
        const p = `${OUT}/corpus/${KW5_WHITELIST_V1[which] as string}`;
        env.mem.flipByte(p, at % env.mem.readBytes(p).length);
        expect(await reasonOf(check(env, pin))).toBe('files_mismatch');
      }),
      { numRuns: 25 },
    );
  });
  it('属性:语料根内任意白名单外路径的文件 -> files_mismatch', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z0-9]{1,6}$/), { minLength: 1, maxLength: 3 }),
        async (comps) => {
          const rel = comps.join('/');
          fc.pre(
            !KW5_WHITELIST_V1.some(
              (w) => w === rel || w.startsWith(rel + '/') || rel.startsWith(w + '/'),
            ),
          );
          const { env, pin } = await exported();
          env.mem.writeFile(`${OUT}/corpus/${rel}`, 'x', 0o600);
          expect(await reasonOf(check(env, pin))).toBe('files_mismatch');
        },
      ),
      { numRuns: 25 },
    );
  });
  it('verifyCorpusDir 只核语料根 + 给定锁字节:语料根被换成符号链接 / 不是目录 -> entry_kind', async () => {
    const { env, pin } = await exported();
    const lockBytes = env.mem.readBytes(`${OUT}/REALCORPUS.lock.json`);
    const ok = await verifyCorpusDir({ fs: env.mem, corpusRoot: `${OUT}/corpus`, lockBytes, pin });
    expect(ok.files.size).toBe(13);
    env.mem.mkdirp('/elsewhere/c');
    env.mem.removeTree(`${OUT}/corpus`);
    env.mem.symlink('/elsewhere/c', `${OUT}/corpus`);
    expect(
      await reasonOf(verifyCorpusDir({ fs: env.mem, corpusRoot: `${OUT}/corpus`, lockBytes, pin })),
    ).toBe('entry_kind');
  });
  it('verifyCorpusDir:语料根被换成普通文件(不是目录)-> entry_kind(独立于符号链接分支)', async () => {
    const { env, pin } = await exported();
    const lockBytes = env.mem.readBytes(`${OUT}/REALCORPUS.lock.json`);
    env.mem.removeTree(`${OUT}/corpus`);
    env.mem.writeFile(`${OUT}/corpus`, 'not a directory', 0o600);
    expect(
      await reasonOf(verifyCorpusDir({ fs: env.mem, corpusRoot: `${OUT}/corpus`, lockBytes, pin })),
    ).toBe('entry_kind');
  });
});
