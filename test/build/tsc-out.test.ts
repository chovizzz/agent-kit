/** 共享 tsc 产物的更新方式:内容没变的文件不碰,变了的整体换掉(已打开旧文件的读者仍读到完整旧内容)。 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lstat, readDir, readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { makeSandbox, writeRepo } from './helpers.js';
import { replaceChanged } from './tsc-out.js';

describe('replaceChanged', () => {
  it('相同的不写、不同的换成新 inode、缺的补上、多的保留;再来一次零写入', async () => {
    const sb = await makeSandbox('tscout-');
    const files = { 'same.js': 'a', 'src/changed.js': 'new', 'src/deep/added.js': 'b' };
    const to = await writeRepo(sb, 'to', {
      'same.js': 'a',
      'src/changed.js': 'old-and-longer',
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
