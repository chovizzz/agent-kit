/**
 * KW7 7a 版本对应表(CONTRACT §21.6 第 2 条):代码表最后一行 = 当前常量;INSTALL 的表与代码表逐行相等;已有行只增不改。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROTO } from '../../src/remote/protocol.js';
import { COMPAT_TABLE } from '../../src/util/compat.js';
import type { CompatRow } from '../../src/util/compat.js';
import {
  CONFIG_VERSION,
  CONTRACT_VERSION,
  READ_CONTRACT_VERSIONS,
  TOOL_VERSION,
} from '../../src/util/versions.js';
import { PKG_ROOT } from '../helpers/deps.js';

/**
 * 已发布到本表的行(冻结副本):新行只能追加在其后,这里的行一个字段都不能改。
 * 发版加行时把新行同时追加到这里。
 */
const FROZEN_ROWS: readonly CompatRow[] = [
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

const current = (): CompatRow => ({
  version: TOOL_VERSION,
  proto: PROTO,
  kw_contract: CONTRACT_VERSION,
  kw_contract_read: [...READ_CONTRACT_VERSIONS],
  config_version: CONFIG_VERSION,
});

/** INSTALL.md「## 版本对应」一节里的表(表头与分隔行之后的数据行)。节或表缺失 -> 抛。 */
function installRows(md: string): CompatRow[] {
  const at = md.indexOf('\n## 版本对应\n');
  if (at < 0) throw new Error('INSTALL 缺「版本对应」一节');
  const rest = md
    .slice(at + 1)
    .split('\n')
    .slice(1);
  const end = rest.findIndex((l) => l.startsWith('## '));
  const lines = (end < 0 ? rest : rest.slice(0, end)).filter((l) => l.startsWith('|'));
  if (lines.length < 2) throw new Error('INSTALL 版本对应表缺失');
  const cells = (l: string): string[] =>
    l
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim());
  expect(cells(lines[0] as string)).toEqual([
    'kw',
    'proto',
    'kw_contract',
    '可读的 kw_contract',
    'config_version',
  ]);
  return lines.slice(2).map((l) => {
    const [version, proto, kc, read, cv] = cells(l);
    return {
      version: version as string,
      proto: Number(proto),
      kw_contract: Number(kc),
      kw_contract_read: (read as string).split(',').map((x) => Number(x.trim())),
      config_version: Number(cv),
    };
  });
}

const INSTALL = (): string => readFileSync(join(PKG_ROOT, 'docs', 'INSTALL.md'), 'utf8');

describe('M-DIST-COMPAT-TABLE:对应表与常量、INSTALL 同步,旧行不改', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-COMPAT-TABLE
  it('代码表最后一行逐字段等于当前常量', () => {
    expect(COMPAT_TABLE.at(-1)).toEqual(current());
  });
  it('已有行只增不改:代码表以冻结副本为前缀', () => {
    expect(COMPAT_TABLE.slice(0, FROZEN_ROWS.length)).toEqual(FROZEN_ROWS);
  });
  it('版本号在表内唯一且按出现顺序不重复', () => {
    const v = COMPAT_TABLE.map((r) => r.version);
    expect(new Set(v).size).toBe(v.length);
  });
  it('INSTALL「版本对应」的表与代码表逐行相等', () => {
    expect(installRows(INSTALL())).toEqual(COMPAT_TABLE.map((r) => ({ ...r })));
  });
  it('负例:只改常量不加行 / INSTALL 少一行 / 改动一条旧行,各判红', () => {
    const bumped = { ...current(), proto: PROTO + 1 };
    expect(COMPAT_TABLE.at(-1)).not.toEqual(bumped);
    const md = INSTALL();
    const lastRow = md.split('\n').filter((l) => l.startsWith('| 0.0.0 |'))[0] as string;
    expect(lastRow).toBeDefined();
    expect(installRows(md.replace(`${lastRow}\n`, ''))).not.toEqual(COMPAT_TABLE);
    const edited = [{ ...(FROZEN_ROWS[0] as CompatRow), proto: 1 }];
    expect(edited.slice(0, FROZEN_ROWS.length)).not.toEqual(FROZEN_ROWS);
  });
});
