/**
 * 递归文件监视的真实实现(CONTRACT §19.19;S5.5-c1;`node:fs` 的文件级例外之一):`fs.watch(root, { recursive: true })`
 * (macOS FSEvents / Linux inotify 的遍历实现)。**尽力见证**:事件可能合并 / 延迟,不声称原子;
 * 平台不支持 recursive 或创建时出错 → 同步抛(消费方映射为 `launch_refused`);创建之后的错误经 `onError`。
 */
import { watch, type FSWatcher } from 'node:fs';
import type { FsWatchFactory, FsWatchHandle } from '../ports/capture.js';

/** 注入缝:缺省真 `fs.watch`;测试给替身。 */
export type WatchFn = typeof watch;

export function createFsWatchFactory(watchFn: WatchFn = watch): FsWatchFactory {
  return {
    open(root: string, onEvent: () => void, onError: () => void): FsWatchHandle {
      // MUTATION-ANCHOR: M-CAP-WATCH-RECURSIVE(必须以 recursive:true 监视:只监视顶层会漏掉子目录里的写入)
      const w: FSWatcher = watchFn(root, { recursive: true, persistent: false }, () => onEvent());
      w.on('error', () => onError());
      return {
        close(): void {
          try {
            w.close();
          } catch {
            /* 已关闭 */
          }
        },
      };
    },
  };
}
