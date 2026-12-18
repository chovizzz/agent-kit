import type {
  FsWatchFactory,
  FsWatchHandle,
  WorktreeBaseline,
  WorktreeWatch,
  WorktreeWatchHandle,
} from '../ports/capture.js';
import type { LeakFsPort } from '../ports/leak-fs.js';
import { sha256Hex } from '../util/hash.js';
import { EntryQuota, isCanonicalPath, treeDigest } from './entries.js';
import { enumerateIndependent } from './enumerate.js';
import { DEFAULT_SCAN_LIMITS } from './scan.js';
import { leakFail, mapIo } from './types.js';

/**
 * 工作树写操作见证(CONTRACT §19.19;S5.5-c1;`WorktreeWatch` 端口的实现):
 * `start(root)` 在**子进程启动之前**由编排器调用:先 `enumerateIndependent` 取基准(只元数据,不读内容),再开递归监视。
 * 监视不支持 / 创建出错 -> `launch_refused`(子进程尚未启动)。此后任何事件或监视错误都使 `triggered()` 为真且不复位;
 * `unchanged()` 重新独立枚举并与基准逐项比较(枚举失败按「已变」)。
 *
 * 监视是**尽力见证**(事件可能合并 / 延迟):与前后比较、四扫叠加,不声称原子;同长改写并恢复 mtime 只有监视事件能看见。
 */
export type WorktreeWatchDeps = {
  readonly fs: LeakFsPort;
  readonly factory: FsWatchFactory;
};

async function measure(fs: LeakFsPort, root: string): Promise<WorktreeBaseline> {
  const quota = new EntryQuota(DEFAULT_SCAN_LIMITS.files);
  const entries = await enumerateIndependent(fs, root, '', quota, { ctime: true });
  const first = entries[0];
  // 工作树是目录树:根必须是真实目录(链接 / 文件根一律失败,不跟随)
  if (first === undefined || first.kind !== 'dir' || first.rel.length !== 0)
    throw leakFail('unsupported_kind');
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  for (const e of entries) {
    if (e.kind === 'dir') dirs++;
    else {
      files++;
      bytes += e.kind === 'symlink' ? (e.link?.length ?? 0) : e.size;
    }
  }
  // ctime 是用户态不能恢复的状态变更时间:端口不报 ctime 就无法给出这一路证据 -> 失败(不静默降级)
  const ctimes: string[] = [];
  for (const e of entries) {
    if (e.ctimeNs === undefined) throw leakFail('surface_unreadable');
    ctimes.push(e.ctimeNs.toString());
  }
  return {
    root_sha256: sha256Hex(root),
    files,
    dirs,
    bytes,
    // MUTATION-ANCHOR: M-CAP-WATCH-CTIME(元数据摘要必须含每项 ctime:就绪前窗口内「同长改写 + 恢复 mtime」只有 ctime 看得见)
    meta_sha256: sha256Hex(
      `${treeDigest(entries.map((e) => ({ ...e, sha: null })))}\0ctime\0${ctimes.join(',')}`,
    ),
  };
}

const same = (a: WorktreeBaseline, b: WorktreeBaseline): boolean =>
  a.root_sha256 === b.root_sha256 &&
  a.files === b.files &&
  a.dirs === b.dirs &&
  a.bytes === b.bytes &&
  a.meta_sha256 === b.meta_sha256;

export function createWorktreeWatch(deps: WorktreeWatchDeps): WorktreeWatch {
  const { fs, factory } = deps;
  return {
    async start(root: string): Promise<WorktreeWatchHandle> {
      if (!isCanonicalPath(root)) throw leakFail('launch_refused');
      let baseline: WorktreeBaseline;
      try {
        baseline = await measure(fs, root);
      } catch (e) {
        // 封闭 reason:本模块签发的失败原样重建,其余任何值(含端口自带的错误)一律 launch_refused,不外泄原文
        throw mapIo(e, 'launch_refused');
      }
      let fired = false;
      let watcher: FsWatchHandle;
      try {
        // MUTATION-ANCHOR: M-CAP-WATCH-REFUSE(监视不支持 / 创建出错必须在启动前拒绝:不能在没有见证的情况下放行子进程)
        watcher = factory.open(
          root,
          () => {
            fired = true;
          },
          () => {
            fired = true;
          },
        );
      } catch {
        throw leakFail('launch_refused');
      }
      let closed = false;
      const handle: WorktreeWatchHandle = {
        root,
        baseline: Object.freeze({ ...baseline }),
        // MUTATION-ANCHOR: M-CAP-WATCH-STICKY(事件一旦出现就不复位:触发后的任何「恢复原状」都不能让租约重新成立)
        triggered: (): boolean => fired,
        unchanged: async (): Promise<boolean> => {
          try {
            return same(baseline, await measure(fs, root));
          } catch {
            return false;
          }
        },
        close: (): void => {
          if (closed) return;
          closed = true;
          try {
            watcher.close();
          } catch {
            /* 已关闭 */
          }
        },
      };
      return Object.freeze(handle);
    },
  };
}
