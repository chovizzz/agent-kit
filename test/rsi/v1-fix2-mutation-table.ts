/**
 * §21 V1 FIX-2 必杀变异(项目归属身份比较不再含磁盘设备号 `dev`;contracts W0-36,订正 R20-4.3)。
 * 执行方式同 D3b:验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**)→ 跑 `tests` → 失败集合非空、全部命中 `expectRed`、
 * `mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。**不用 git checkout / stash 还原**。
 * `expectRed` 是杀手测试名里的字面子串(专属用例名 + 必要的所在 describe / 既有用例前缀)。结果由主代理执行变异后回填 `V1_FIX2_RESULTS`(本块不执行变异,故留空)。
 * 锚点是 prettier 之后的文本。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1Fix2Mutation {
  id: string;
  /** 契约条款 / 该不变量 */
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1Fix2Result {
  id: string;
  failed: number;
  skipped: number;
  killedBy: readonly string[];
  restored: boolean;
}

const swap = (file: string, anchor: string, replacement: string): Edit => ({
  file,
  anchor,
  replacement,
});

const AT = 'src/rsi/attribution.ts';
const IU = 'src/rsi/l0/index-update.ts';
const T_ATTR = 'rsi/attribution.test.ts';
const T_IU = 'rsi/l0-index-update.test.ts';

export const V1_FIX2_MUTATIONS: readonly V1Fix2Mutation[] = [
  {
    id: 'attr_dev_compared',
    clause: 'W0-36 第 1 条:dev 不参与归属比较(重启后只有 dev 变 → P)',
    edits: [
      swap(
        AT,
        "di === null || di.ino !== latest.ino ? 'U' : 'P';",
        "di === null || di.dev !== latest.dev || di.ino !== latest.ino ? 'U' : 'P';",
      ),
    ],
    tests: [T_ATTR],
    expectRed: [
      'reboot_dev_changed_ino_same_is_P',
      'P / X / U 决策表',
      'W0-36:重启后设备号',
      'basename 取 canonical',
    ],
    mustKill: ['reboot_dev_changed_ino_same_is_P'],
  },
  {
    id: 'attr_ino_ignored',
    clause: 'W0-36 第 3 条:ino 不同(真换目录)仍判 U,不论 dev 是否变化',
    edits: [
      swap(
        AT,
        "real !== latest.path || di === null || di.ino !== latest.ino ? 'U' : 'P';",
        "real !== latest.path || di === null ? 'U' : 'P';",
      ),
    ],
    tests: [T_ATTR],
    expectRed: [
      'dev_changed_and_ino_changed_is_U',
      'P / X / U 决策表',
      'W0-36:重启后设备号',
      'basename 取 canonical',
    ],
    mustKill: ['dev_changed_and_ino_changed_is_U'],
  },
  {
    id: 'attr_realpath_dropped',
    clause: 'W0-36 第 3 条:realpath 与记录不逐字节相等仍判 U,不论 dev 是否变化',
    edits: [swap(AT, 'real !== latest.path || di === null', 'di === null')],
    tests: [T_ATTR],
    expectRed: [
      'dev_changed_realpath_differs_is_U',
      'P / X / U 决策表',
      'W0-36:重启后设备号',
      'basename 取 canonical',
    ],
    mustKill: ['dev_changed_realpath_differs_is_U'],
  },
  {
    id: 'attr_probe_null_passes',
    clause: 'W0-36 第 3 条:根探测不到(devIno = null)仍判 U(变异让 null 直接放行为 P)',
    edits: [
      swap(
        AT,
        'real !== latest.path || di === null || di.ino !== latest.ino',
        'real !== latest.path || (di !== null && di.ino !== latest.ino)',
      ),
    ],
    tests: [T_ATTR],
    expectRed: [
      'dev_changed_root_gone_is_U',
      'P / X / U 决策表',
      'W0-36:重启后设备号',
      'basename 取 canonical',
    ],
    mustKill: ['dev_changed_root_gone_is_U'],
  },
  {
    id: 'attr_all_roots_gone_guard_dropped',
    clause: 'R20-4.3(未改):所有根路径都已不存在 → U',
    edits: [swap(AT, "    if (!anyExists) return 'U';\n", '')],
    tests: [T_ATTR],
    expectRed: ['U 判据逐条', 'P / X / U 决策表', 'W0-36:重启后设备号', 'basename 取 canonical'],
    mustKill: ['U 判据逐条'],
  },
  {
    id: 'idx_dev_not_refreshed',
    clause: 'W0-36 第 2 条:ino 一致而 dev 不同时记录的 dev 跟随观测值',
    edits: [
      swap(
        IU,
        '        same.dev = o.dev; // W0-36:`dev` 重启后会变,`ino` 一致即同一目录,记录跟随现状\n',
        '',
      ),
    ],
    tests: [T_IU],
    expectRed: [
      'reboot_dev_only_refreshes_dev',
      'updateIndex:合并',
      'updateIndex:同 key 不同 path 的根收敛',
      'updateIndex:并列时的取舍',
    ],
    mustKill: ['reboot_dev_only_refreshes_dev'],
  },
  {
    id: 'idx_dev_gate_restored',
    clause: 'W0-36 第 2 条:更新门只看 ino(dev 变化不冻结该根)',
    edits: [
      swap(IU, 'if (same.ino === o.ino) {', 'if (same.dev === o.dev && same.ino === o.ino) {'),
    ],
    tests: [T_IU],
    expectRed: [
      'reboot_dev_only_refreshes_dev',
      'updateIndex:合并',
      'updateIndex:同 key 不同 path 的根收敛',
      'updateIndex:并列时的取舍',
    ],
    mustKill: ['reboot_dev_only_refreshes_dev'],
  },
  {
    id: 'idx_last_seen_not_refreshed',
    clause: 'W0-36 第 2 条:dev 刷新时 last_seen 同时刷新',
    edits: [swap(IU, '        same.last_seen = today;\n', '')],
    tests: [T_IU],
    expectRed: [
      'reboot_dev_only_refreshes_dev',
      '(dev, ino) 一致:last_seen 刷新',
      'updateIndex:合并',
      'updateIndex:同 key 不同 path 的根收敛',
      'updateIndex:并列时的取舍',
    ],
    mustKill: ['reboot_dev_only_refreshes_dev'],
  },
  {
    id: 'idx_ino_ignored',
    clause: 'W0-36 第 2、3 条:ino 不同(真换目录)的根不刷新、不改记录',
    edits: [swap(IU, 'if (same.ino === o.ino) {', 'if (true) {')],
    tests: [T_IU],
    expectRed: [
      'dev_and_ino_both_changed_frozen',
      '(dev, ino) 不一致(目录被换过)',
      'updateIndex:合并',
      'updateIndex:同 key 不同 path 的根收敛',
      'updateIndex:并列时的取舍',
    ],
    mustKill: ['dev_and_ino_both_changed_frozen'],
  },
];

/** 由主代理执行变异后回填 */
export const V1_FIX2_RESULTS: readonly V1Fix2Result[] = [];
