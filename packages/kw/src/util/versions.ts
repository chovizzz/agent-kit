/**
 * 版本常量(单一来源)。缓存键引用它们;`kw_contract` 的写 / 读 / 配置三个口径都在这里:
 * - 新写一律 `CONTRACT_VERSION`(3;KW5 S5.2 自 2 升到 3,§19.10);
 * - 读侧(快照清单、RELEASE.json)接受 `READ_CONTRACT_VERSIONS`(1、2 与 3;已发布物不可改,必须可读);
 * - 配置文件只接受 `CONFIG_VERSION`(2),旧 1 拒绝并给迁移提示(配置 `version` 不随 `kw_contract` 变)。
 * 其余值(0 / 4 / 字符串 "3" / 2.5 / null / 缺失 / 数组 …)一律 fail-closed。
 */
import type { ContractVersion } from '../ports/release.js';

export type { ContractVersion };
export const CONTRACT_VERSION = 3 as const;
/** 读侧可接受的 kw_contract 集合(只增:将来加 4 要同时改读写口径与 CONTRACT)。 */
export const READ_CONTRACT_VERSIONS: readonly ContractVersion[] = [1, 2, 3];
/** 配置文件 `version` 唯一接受的值。 */
export const CONFIG_VERSION = 2 as const;
/** 严格判定:只认数字 1 / 2 / 3(不接受 "3"、2.5、[3]、null、NaN …)。 */
export function isReadableContractVersion(v: unknown): v is ContractVersion {
  // MUTATION-ANCHOR: M-CONTRACT-READ-SET
  return typeof v === 'number' && (READ_CONTRACT_VERSIONS as readonly number[]).includes(v);
}
/**
 * 工具版本(KW5 S5.3,§19.15):判定质量登记键 `tool_version` 与「本次运行的工具版本」的比较对象。
 * 单一来源在这里;与 `package.json` 的 `version` 相等由测试钉住(发版时两处一起改,漏改测试红)。
 */
export const TOOL_VERSION = '0.1.0-rc.0';
/** 切块算法版本:改动块边界 / 块文本的实现时必须递增(缓存键含它)。 */
export const CHUNKER_VERSION = 'kw-chunker-1';
