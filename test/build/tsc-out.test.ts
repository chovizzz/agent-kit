/** 共享 tsc 产物的更新方式:内容没变的文件不碰,变了的整体换掉(已打开旧文件的读者仍读到完整旧内容)。 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exists, lstat, readDir, readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { makeSandbox, writeRepo } from './helpers.js';
import { compileInto, ensureTscOut, replaceChanged, TSC_OUT } from './tsc-out.js';

describe('replaceChanged', () => {
  it('相同的不写、不同的(长度相同也算)换成新 inode、缺的补上、多的保留;再来一次零写入', async () => {
    const sb = await makeSandbox('tscout-');
    const files = { 'same.js': 'a', 'src/changed.js': 'new', 'src/deep/added.js': 'b' };
    const to = await writeRepo(sb, 'to', {
      'same.js': 'a',
      'src/changed.js': 'old',
      'extra.js': 'x',
    });
    const ino = async (rel: string): Promise<number> => (await lstat(path.join(to, rel))).ino;
    const same = await ino('same.js');
    const changed = await ino('src/changed.js');

    const from = await writeRepo(sb, 'from', files);
    expect(await replaceChanged(sb.wctx, from, to)).toEqual([
      'src/changed.js',
      'src/deep/added.js',
    ]);
    expect(await ino('same.js')).toBe(same);
    expect(await ino('src/changed.js')).not.toBe(changed);
    for (const [rel, text] of Object.entries({ ...files, 'extra.js': 'x' }))
      expect(await readText(path.join(to, rel)), rel).toBe(text);

    const again = await writeRepo(sb, 'again', files);
    expect(await replaceChanged(sb.wctx, again, to)).toEqual([]);
  });

  it('没有别的测试直接往共享目录编译(`-p tsconfig.build.json` 后面必须跟 --outDir)', async () => {
    const bad: string[] = [];
    let seen = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readDir(dir)) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory) await walk(abs);
        else if (/\.m?ts$/.test(e.name))
          for (const m of (await readText(abs)).matchAll(
            /'-p',\s*'tsconfig\.build\.json'(,?\s*)(\S*)/g,
          )) {
            seen += 1;
            if (!(m[2] ?? '').startsWith("'--outDir'")) bad.push(abs);
          }
      }
    };
    await walk(path.join(REPO_ROOT, 'test'));
    expect(bad).toEqual([]);
    expect(seen).toBe(1);
  });
});

describe('ensureTscOut', () => {
  it.each([false, true])('编译到共享目录旁边的暂存目录,用完清掉(编译失败 = %s)', async (fail) => {
    const sb = await makeSandbox('tscstage-');
    const seen: string[] = [];
    const run = ensureTscOut(sb, (outDir) => {
      seen.push(outDir);
      if (fail) throw new Error('boom');
    });
    const outcome = await run.then(
      () => 'ok',
      (e: unknown) => (e as Error).message,
    );
    expect(outcome).toBe(fail ? 'boom' : 'ok');
    expect(seen).toHaveLength(1);
    const stage = seen[0] as string;
    expect(stage).not.toBe(TSC_OUT);
    expect(path.dirname(stage), '同一文件系统才能整体替换').toBe(path.dirname(TSC_OUT));
    expect(await exists(stage)).toBe(false);
  });

  it('tsc 非零退出就抛', async () => {
    const sb = await makeSandbox('tscfail-');
    let message = '';
    try {
      compileInto(path.join(sb.dir, 'never'), sb.home, ['--no-such-flag']);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^tsc 退 [1-9]/);
  });
});
