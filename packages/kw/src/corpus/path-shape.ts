/**
 * 严格绝对路径形状(纯字符串,不碰文件系统):以 `/` 开头,其后每段非空且不是 `.` / `..`(因此无尾斜杠、无 `//`)。
 * 尾斜杠不是装饰:POSIX 的 `lstat("<符号链接>/")` 会解析到链接目标,使「lstat 不跟随链接」的检查对带尾斜杠的路径失效,
 * 所以 `--repo` / `--out` / 适配器的 `gitDir` 入口共用这一份判定(各自决定拒绝时的 reason)。
 */
export function isStrictAbsPath(p: string): boolean {
  return (
    p.startsWith('/') &&
    !p
      .split('/')
      .slice(1)
      .some((c) => c === '' || c === '.' || c === '..')
  );
}
