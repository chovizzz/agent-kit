/**
 * 版本常量(单一来源)。缓存键引用它们;`kw_contract` 的写 / 读 / 配置三个口径都在这里:
 * - 新写一律 `CONTRACT_VERSION`(2);
 * - 读侧(快照清单、RELEASE.json)接受 `READ_CONTRACT_VERSIONS`(1 与 2;已发布物不可改,必须可读);
 * - 配置文件只接受 `CONFIG_VERSION`(2),旧 1 拒绝并给迁移提示。
 * 其余值(0 / 3 / 字符串 "2" / 2.5 / null / 缺失 / 数组 …)一律 fail-closed。
 */
export const CONTRACT_VERSION = 2 as const;
export type ContractVersion = 1 | 2;
/** 读侧可接受的 kw_contract 集合(只增:将来加 3 要同时改读写口径与 CONTRACT)。 */
export const READ_CONTRACT_VERSIONS: readonly ContractVersion[] = [1, 2];
/** 配置文件 `version` 唯一接受的值。 */
export const CONFIG_VERSION = 2 as const;
/** 严格判定:只认数字 1 / 2(不接受 "2"、2.5、[2]、null、NaN …)。 */
export function isReadableContractVersion(v: unknown): v is ContractVersion {
  // MUTATION-ANCHOR: M-CONTRACT-READ-SET
  return typeof v === 'number' && (READ_CONTRACT_VERSIONS as readonly number[]).includes(v);
}
/** 切块算法版本:改动块边界 / 块文本的实现时必须递增(缓存键含它)。 */
export const CHUNKER_VERSION = 'kw-chunker-1';
