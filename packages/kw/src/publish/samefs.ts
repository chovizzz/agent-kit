import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';

/**
 * 同文件系统要求(§11.4):`S`、`S/releases`、暂存目录的 `st_dev` 必须一致,否则 E_STORE_FS
 * (拒绝,不退化为拷贝;跨挂载点的 rename 不是原子的)。
 */
export async function assertSameFs(fs: FsPort, paths: string[]): Promise<void> {
  // MUTATION-ANCHOR: M-SAMEFS
  let dev: string | null = null;
  for (const p of paths) {
    const st = await fs.lstat(p);
    if (dev === null) dev = st.dev;
    else if (st.dev !== dev) throw new KwError('E_STORE_FS', { path: p });
  }
}
