/**
 * 版本常量(单一来源)。KW2 S2.4 起缓存键引用它们;S2.8 把 `CONTRACT_VERSION` 切到 2 时,旧键自然失效。
 * 其余散落的 `kw_contract` 字面量在 S2.8 收拢到这里。
 */
export const CONTRACT_VERSION = 1;
/** 切块算法版本:改动块边界 / 块文本的实现时必须递增(缓存键含它)。 */
export const CHUNKER_VERSION = 'kw-chunker-1';
