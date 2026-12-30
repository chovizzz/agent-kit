/**
 * 包版本与协议 / 契约 / 配置版本的对应表(CONTRACT §21.6 第 2 条)。
 * `docs/INSTALL.md` 的「版本对应」一节是同一张表的人读形态(测试逐行比对)。
 * 规则:最后一行逐字段等于当前常量;已有的行只增不改;`proto`、`kw_contract`、`config_version`
 * 任一变化时随发版加一行(升号规则见 §21.6 第 4 条)。
 */
export type CompatRow = {
  readonly version: string;
  readonly proto: number;
  readonly kw_contract: number;
  readonly kw_contract_read: readonly number[];
  readonly config_version: number;
};

export const COMPAT_TABLE: readonly CompatRow[] = [
  { version: '0.0.0', proto: 2, kw_contract: 3, kw_contract_read: [1, 2, 3], config_version: 2 },
  {
    version: '0.1.0-rc.0',
    proto: 2,
    kw_contract: 3,
    kw_contract_read: [1, 2, 3],
    config_version: 2,
  },
  {
    version: '0.1.0-rc.1',
    proto: 2,
    kw_contract: 3,
    kw_contract_read: [1, 2, 3],
    config_version: 2,
  },
  {
    version: '0.1.0-rc.2',
    proto: 2,
    kw_contract: 3,
    kw_contract_read: [1, 2, 3],
    config_version: 2,
  },
];
