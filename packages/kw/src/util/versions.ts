/**
 * 版本常量(单一来源)。缓存键引用它们;`kw_contract` 的写 / 读 / 配置三个口径都在这里:
 * - 新写一律 `CONTRACT_VERSION`(3;KW5 S5.2 自 2 升到 3,§19.10);
 * - 读侧(快照清单、RELEASE.json)接受 `READ_CONTRACT_VERSIONS`(1、2 与 3;已发布物不可改,必须可读);
 * - 快照清单另有自己的读取集合 `READ_MANIFEST_VERSIONS`(再加 4 与 5):含主体声明的清单写 `MANIFEST_VERSION_SUBJECT`(5,§29),
 *   没有声明而含 `stated` 来源的写 `MANIFEST_VERSION_STATED`(4,§24),其余清单仍写 `CONTRACT_VERSION`;`RELEASE.json` 的读写口径不变;
 * - 配置文件只接受 `CONFIG_VERSION`(2),旧 1 拒绝并给迁移提示(配置 `version` 不随 `kw_contract` 变)。
 * 各集合之外的值(0 / 6 / 字符串 "3" / 2.5 / null / 缺失 / 数组 …)一律 fail-closed;4 与 5 只在快照清单里可读,在 `RELEASE.json` 与配置里照拒。
 */
import type { ContractVersion } from '../ports/release.js';

export type { ContractVersion };
export const CONTRACT_VERSION = 3 as const;
/** 读侧可接受的 kw_contract 集合(只增:将来加 4 要同时改读写口径与 CONTRACT)。 */
export const READ_CONTRACT_VERSIONS: readonly ContractVersion[] = [1, 2, 3];
/** 含 `stated` 来源的快照清单所写的版本(§24 第 2 条);不进抽取缓存键与 `RELEASE.json`。 */
export const MANIFEST_VERSION_STATED = 4 as const;
/** 含来源主体声明的快照清单所写的版本(§29);同一份清单里也可以有 `stated` 来源。不进抽取缓存键与 `RELEASE.json`。 */
export const MANIFEST_VERSION_SUBJECT = 5 as const;
export type ManifestVersion =
  ContractVersion | typeof MANIFEST_VERSION_STATED | typeof MANIFEST_VERSION_SUBJECT;
/** 快照清单读侧可接受的 `kw_contract` 集合(与 `RELEASE.json` 的集合分开)。 */
export const READ_MANIFEST_VERSIONS: readonly ManifestVersion[] = [
  ...READ_CONTRACT_VERSIONS,
  MANIFEST_VERSION_STATED,
  MANIFEST_VERSION_SUBJECT,
];
/** 清单版本的严格判定:只认数字 1 到 5;版本与 `currency` / `subject` 键的配对另由 `source/currency.ts`、`source/subject.ts` 核。 */
export function isReadableManifestVersion(v: unknown): v is ManifestVersion {
  return typeof v === 'number' && (READ_MANIFEST_VERSIONS as readonly number[]).includes(v);
}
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
export const TOOL_VERSION = '0.1.0-rc.1';
/** 切块算法版本:改动块边界 / 块文本的实现时必须递增(缓存键含它)。 */
export const CHUNKER_VERSION = 'kw-chunker-1';
