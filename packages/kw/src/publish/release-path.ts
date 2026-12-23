/**
 * 发布产物路径文法(KW6 §20.1 I4):§17.1 页面文法(`checkPageId`)的 `.md`、`facts.json`、`contrib.json`、
 * `RELEASE.json`;首段折叠大小写后为 `private` 的路径一律不在文法内。快照、缓存、账本、日志、`private/`
 * 因此永不上传。远端上传(ssh 客户端与对象后端)、远端接收(ssh 远端助手)与 `pull` 落盘用这同一份规则。
 */
import { checkPageId } from '../mcp/ids.js';

const FIXED = new Set(['facts.json', 'contrib.json', 'RELEASE.json']);

export function isReleasePath(p: string): boolean {
  if (FIXED.has(p)) return true;
  // `private/` 永不是发布对象(折叠大小写后比较:大小写不敏感的文件系统上是同一目录)
  // MUTATION-ANCHOR: M-RS-PATH-PRIVATE
  if (p.split('/')[0]?.toLowerCase() === 'private') return false;
  return checkPageId(p).ok;
}

/** 整个文件集合:每个路径都在文法内,且折叠大小写后两两不同。 */
export function releasePathsOk(paths: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const p of paths) {
    const k = p.toLowerCase();
    if (!isReleasePath(p) || seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}
