/**
 * 发布产物路径文法(KW6 §20.1 I4):§17.1 页面文法的 `.md`、`facts.json`、`contrib.json`、`RELEASE.json`。
 * 快照、缓存、账本、日志、`private/` 因此永不上传。远端上传与 `pull` 落盘用同一份规则。
 */
const SEG = '[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?';
const PAGE_STEM = new RegExp(`^${SEG}(?:/${SEG}){0,3}$`);
const FIXED = new Set(['facts.json', 'contrib.json', 'RELEASE.json']);
const MAX_PAGE_ID = 256;

export function isReleasePath(p: string): boolean {
  if (FIXED.has(p)) return true;
  if (p.length > MAX_PAGE_ID || !p.endsWith('.md')) return false;
  const stem = p.slice(0, -3);
  return !stem.includes('..') && PAGE_STEM.test(stem);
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
