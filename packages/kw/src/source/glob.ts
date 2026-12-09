/**
 * 组件级 glob(CONTRACT §3.2):不做字符串级匹配。
 * - 组件内 `*` 匹配 0..n 个字符、`?` 匹配 1 个字符、`[...]` 字符类(`!`/`^` 取反);
 * - 独立组件 `**` 匹配 0..n 个整组件;
 * - 以 `.` 开头的组件只被显式以 `.` 开头的 glob 组件匹配(`*`、`**` 都不匹配点文件);
 * - glob 不得含 `..`、绝对路径、空组件、`\`。
 */

export function splitGlob(glob: string): string[] | null {
  if (glob.length === 0 || glob.startsWith('/') || glob.includes('\\')) return null;
  const parts = glob.split('/');
  if (parts.some((c) => c.length === 0 || c === '..' || c === '.')) return null;
  return parts;
}

export function isValidGlob(glob: string): boolean {
  return splitGlob(glob) !== null;
}

function matchClass(cls: string, ch: string): boolean {
  let neg = false;
  let i = 0;
  if (cls[0] === '!' || cls[0] === '^') {
    neg = true;
    i = 1;
  }
  let hit = false;
  while (i < cls.length) {
    const a = cls[i] as string;
    if (i + 2 < cls.length && cls[i + 1] === '-') {
      const b = cls[i + 2] as string;
      if (ch >= a && ch <= b) hit = true;
      i += 3;
    } else {
      if (ch === a) hit = true;
      i += 1;
    }
  }
  return neg ? !hit : hit;
}

/** 单个组件匹配(含点文件规则)。 */
export function matchComponent(pattern: string, name: string): boolean {
  // MUTATION-ANCHOR: M-WL-DOTFILE
  if (name.startsWith('.') && !pattern.startsWith('.')) return false;
  const p = Array.from(pattern);
  const n = Array.from(name);
  const memo = new Map<number, boolean>();
  const rec = (pi: number, ni: number): boolean => {
    const key = pi * (n.length + 1) + ni;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let r: boolean;
    if (pi === p.length) r = ni === n.length;
    else {
      const c = p[pi] as string;
      if (c === '*') r = rec(pi + 1, ni) || (ni < n.length && rec(pi, ni + 1));
      else if (c === '?') r = ni < n.length && rec(pi + 1, ni + 1);
      else if (c === '[') {
        const close = p.indexOf(']', pi + 2);
        if (close === -1) r = ni < n.length && n[ni] === '[' && rec(pi + 1, ni + 1);
        else {
          const cls = p.slice(pi + 1, close).join('');
          r = ni < n.length && matchClass(cls, n[ni] as string) && rec(close + 1, ni + 1);
        }
      } else r = ni < n.length && n[ni] === c && rec(pi + 1, ni + 1);
    }
    memo.set(key, r);
    return r;
  };
  return rec(0, 0);
}

/** 完整匹配:pattern 组件序列 vs 路径组件序列。 */
export function matchGlob(pattern: readonly string[], comps: readonly string[]): boolean {
  const memo = new Map<number, boolean>();
  const rec = (i: number, j: number): boolean => {
    const key = i * (comps.length + 1) + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let r: boolean;
    if (i === pattern.length) r = j === comps.length;
    else if (pattern[i] === '**') {
      r =
        rec(i + 1, j) ||
        (j < comps.length && !(comps[j] as string).startsWith('.') && rec(i, j + 1));
    } else
      r =
        j < comps.length &&
        matchComponent(pattern[i] as string, comps[j] as string) &&
        rec(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return rec(0, 0);
}

/** 目录前缀是否「可能」通向匹配(决定是否下钻;只读名字,不碰文件系统)。 */
export function prefixMayMatch(pattern: readonly string[], dirComps: readonly string[]): boolean {
  const memo = new Map<number, boolean>();
  const rec = (i: number, j: number): boolean => {
    const key = i * (dirComps.length + 1) + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let r: boolean;
    if (j === dirComps.length) r = i < pattern.length;
    else if (i === pattern.length) r = false;
    else if (pattern[i] === '**') {
      r = rec(i + 1, j) || (!(dirComps[j] as string).startsWith('.') && rec(i, j + 1));
    } else r = matchComponent(pattern[i] as string, dirComps[j] as string) && rec(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return rec(0, 0);
}
