/**
 * 惰性闸的读树与造树小工具:读走 `src/io/read-fs.ts`,写只落在 `makeTempDir` 给的临时目录(经 `safe-fs`)。
 * 目录不存在 = 空树(守卫要对「calib/ 还没建」也成立),其余 I/O 错误照常抛出。
 */
import * as path from 'node:path';
import { readDir, readText } from '../../../src/io/read-fs.js';
import * as safe from '../../../src/io/safe-fs.js';
import type { IoContext } from '../../../src/io/paths.js';

/** 读 `<root>/<sub>` 下全部 `.ts` 文件(只读普通文件,不跟符号链接);键 = 相对 root 的正斜杠路径 */
export async function loadTree(
  root: string,
  sub: string,
  keep: (name: string) => boolean = (n) => n.endsWith('.ts'),
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readDir(path.join(root, rel));
    } catch (e) {
      if ((e as { code?: string }).code === 'ENOENT') return;
      throw e;
    }
    for (const e of entries) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory) await walk(r);
      else if (e.isFile && keep(e.name)) out.set(r, await readText(path.join(root, r)));
    }
  };
  await walk(sub);
  return out;
}

/** 把「相对路径 → 文本」写进临时目录(造夹具树) */
export async function writeTree(
  ctx: IoContext,
  dir: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await safe.mkdirp(ctx, path.dirname(abs));
    await safe.writeFile(ctx, abs, text);
  }
}
