/**
 * 共享的 tsc 构建期产物(`node_modules/.cache/agent-kit-tsc`,发布前门禁脚本从这里取安装器实现)。
 *
 * 多个测试文件并行跑,各自都要求它与源码一致。直接让 tsc 往共享目录里写,会先截断再写入,别的进程这时 import 到的是半个文件。
 * 所以先编到自己的目录,再只把内容不同的文件逐个 `rename` 进去:读的一方看到的总是完整的旧文件或完整的新文件,内容没变的文件不碰。
 */
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import type { IoContext } from '../../src/io/paths.js';
import { exists, readBytes, readDir } from '../../src/io/read-fs.js';
import * as safe from '../../src/io/safe-fs.js';
import { REPO_ROOT, wideCtx } from '../helpers/tmp.js';
import type { Sandbox } from './helpers.js';

const CACHE = path.join(REPO_ROOT, 'node_modules', '.cache');
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
export const TSC_OUT = path.join(CACHE, 'agent-kit-tsc');

/** 把 `from` 里内容与 `to` 不同(或 `to` 没有)的文件移过去,返回移动了的相对路径;两者须在同一文件系统。`to` 多出的文件不删(与 tsc 一致) */
export async function replaceChanged(ctx: IoContext, from: string, to: string): Promise<string[]> {
  const moved: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    await safe.mkdirp(ctx, path.join(to, rel));
    for (const e of await readDir(path.join(from, rel))) {
      const r = path.join(rel, e.name);
      if (e.isDirectory) {
        await walk(r);
        continue;
      }
      const dest = path.join(to, r);
      const same =
        (await exists(dest)) &&
        Buffer.from(await readBytes(dest)).equals(await readBytes(path.join(from, r)));
      if (same) continue;
      await safe.rename(ctx, path.join(from, r), dest);
      moved.push(r);
    }
  };
  await walk('');
  return moved.sort();
}

/** 让 {@link TSC_OUT} 与当前源码一致;编译失败就抛 */
export async function ensureTscOut(sb: Sandbox): Promise<void> {
  const ctx = wideCtx(CACHE); // 只许写构建缓存目录
  const stage = await safe.mkdtemp(ctx, CACHE, 'agent-kit-tsc-stage-');
  try {
    const t = spawnSync(
      process.execPath,
      [TSC_BIN, '-p', 'tsconfig.build.json', '--outDir', stage],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 180_000,
        maxBuffer: 64 * 1024 * 1024,
        env: { PATH: '/usr/bin:/bin', HOME: sb.home },
      },
    );
    if (t.status !== 0) throw new Error(`tsc 退 ${t.status}:${t.stdout}${t.stderr}`);
    await replaceChanged(ctx, stage, TSC_OUT);
  } finally {
    await safe.remove(ctx, stage);
  }
}
