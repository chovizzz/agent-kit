/**
 * 类别名的唯一口径(§19.16 A 项):`^[a-z][a-z0-9_]{0,31}$`。
 * 配置 `sources[].category`、语料锁 / `OwnerGrant` 的 `category`、`kw corpus-export --category`
 * 共用同一个定义,不再各持一份正则(两处口径曾不一致:锁允许连字符与数字开头)。
 * 正则无 `m` / `g` / `y` 标志:`$` 只匹配串尾,末尾换行不通过。
 */
export const CATEGORY_RE = /^[a-z][a-z0-9_]{0,31}$/;

export const isCategory = (s: unknown): s is string => typeof s === 'string' && CATEGORY_RE.test(s);
