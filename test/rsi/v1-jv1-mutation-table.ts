/**
 * JV-1 必杀变异(厂商只由 kit 实际调用的模型推出、人工键入厂商的写入路径停用;contracts W0-37、R20-18.17、R20-18.21)。
 * 执行方式同 D3b / W9b:验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**)→ 跑 `tests` → 失败集合非空、全部命中 `expectRed`、
 * `mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。**不用 git checkout / stash 还原**。
 * `expectRed` 是杀手测试名里的字面子串(本表只列短标题)。结果由主代理执行变异后回填 `V1_JV1_RESULTS`(JV-1 实装块不执行变异,故留空)。变异 id 用短的下划线词。锚点是 prettier 之后的文本。
 *
 * 不在本表的点(如实记录):①旧 N4 写入流(TTY 键入后写入)的单测经 `legacyTtyWrite: true` 保持有效,其变异由 `n4-mutation-table.ts` 负责,本表不重复;
 * ②`vendor_overrides` 追加家族不是证据一条沿用 N4 / R0 的既有变异,不重列。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1JV1Mutation {
  id: string;
  /** 契约条款 / 该不变量 */
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1JV1Result {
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

const JI = 'src/commands/judge-ingest.ts';
const JC = 'src/contracts/judge-ingest.ts';
const VN = 'src/contracts/vendor.ts';
const CLI = 'src/cli.ts';
const T_RET = 'judge/ingest/jv1-retired.test.ts';
const T_SRC = 'contracts/jv1-vendor-source.test.ts';
const OFF = 'if (false as boolean) {';

export const V1_JV1_MUTATIONS: readonly V1JV1Mutation[] = [
  // ---- 停用人工键入的写入路径(W0-37 第 2 条) ----
  {
    id: 'retired_gate_removed',
    clause: '去掉停用闸:--write 重新能打开终端并写入',
    edits: [
      swap(
        JI,
        'if (a.write && deps.legacyTtyWrite !== true) return usage(ctx, JUDGE_USAGE_RETIRED_REASON);',
        'void 0;',
      ),
    ],
    tests: [T_RET],
    expectRed: [
      '--ingest --write 恒拒',
      '--confirm-reflector --write 恒拒',
      '参数错误的优先级不变',
      '生产出口',
    ],
    mustKill: ['--ingest --write 恒拒', '--confirm-reflector --write 恒拒', '生产出口'],
  },
  {
    id: 'retired_default_open',
    clause: '停用闸的默认值反了(只有显式 legacyTtyWrite=false 才停用)',
    edits: [swap(JI, 'deps.legacyTtyWrite !== true', 'deps.legacyTtyWrite === false')],
    tests: [T_RET],
    expectRed: [
      '--ingest --write 恒拒',
      '--confirm-reflector --write 恒拒',
      '参数错误的优先级不变',
      '生产出口',
      'legacyTtyWrite 只在 judge-ingest.ts 里出现',
    ],
    mustKill: ['生产出口', '--ingest --write 恒拒'],
  },
  {
    id: 'retired_only_ingest',
    clause: '停用闸只管 --ingest,漏了 --confirm-reflector(反思器侧仍可键入)',
    edits: [
      swap(
        JI,
        'if (a.write && deps.legacyTtyWrite',
        "if (a.write && mode === 'ingest' && deps.legacyTtyWrite",
      ),
    ],
    tests: [T_RET],
    expectRed: ['--confirm-reflector --write 恒拒', '生产出口'],
    mustKill: ['--confirm-reflector --write 恒拒'],
  },
  {
    id: 'retired_code_not_stable',
    clause: '停用码被换成别的 usage 子码(调用方看不出是停用)',
    edits: [
      swap(
        JC,
        "export const JUDGE_USAGE_RETIRED_REASON = 'manual_vendor_retired' as const;",
        "export const JUDGE_USAGE_RETIRED_REASON = 'not_tty' as const;",
      ),
    ],
    tests: [T_RET],
    expectRed: [
      '--ingest --write 恒拒',
      '--confirm-reflector --write 恒拒',
      '参数错误的优先级不变',
      '生产出口',
    ],
    mustKill: ['--ingest --write 恒拒', '生产出口'],
  },
  {
    id: 'legacy_flag_leaks',
    clause: '生产代码里别处也设置 legacyTtyWrite(例如 cli 路由)',
    edits: [
      swap(
        CLI,
        '// N4(R20-18.25):`judge --ingest` / `--confirm-reflector` 是独立入口(不并入 judge.ts)',
        '// N4(R20-18.25):`judge --ingest` / `--confirm-reflector` 是独立入口(不并入 judge.ts) legacyTtyWrite',
      ),
    ],
    tests: [T_RET],
    expectRed: ['legacyTtyWrite 只在 judge-ingest.ts 里出现'],
    mustKill: ['legacyTtyWrite 只在 judge-ingest.ts 里出现'],
  },
  // ---- 厂商只由实际调用的模型推出(W0-37 第 1、3、4 条) ----
  {
    id: 'reflector_self_report_trusted',
    clause: '反思器侧信任记录里的自报 vendor(不再按实际模型复算)',
    edits: [
      swap(
        VN,
        'if (derived === UNKNOWN_VENDOR || derived !== normVendorId(p.reflector.vendor)) {',
        OFF,
      ),
    ],
    tests: [T_SRC],
    expectRed: ['反思器自报 vendor=anthropic 但调用的模型是 gpt', '评审模型 unknown'],
    mustKill: ['反思器自报 vendor=anthropic 但调用的模型是 gpt'],
  },
  {
    id: 'judge_self_report_trusted',
    clause: '评审侧信任记录里的自报 vendor(不再按最后一跳模型复算)',
    edits: [
      swap(VN, 'if (derived === UNKNOWN_VENDOR || derived !== normVendorId(j.vendor)) {', OFF),
    ],
    tests: [T_SRC],
    expectRed: [
      '裁判记录自报 vendor=openai 但最后一跳实际模型是 claude',
      '评审模型 unknown',
      'personal 层判官信号',
    ],
    mustKill: ['裁判记录自报 vendor=openai 但最后一跳实际模型是 claude', 'personal 层判官信号'],
  },
  {
    id: 'same_family_passes',
    clause: '配对检查被去掉:同族(同厂商)的实际模型放行',
    edits: [
      swap(
        VN,
        '!isCrossVendor(claimedReflectorVendor(p, r.side), claimedJudgeVendor(p, j.side)) &&',
        'false &&',
      ),
    ],
    tests: [T_SRC],
    expectRed: ['提案与评审的实际模型同族'],
    mustKill: ['提案与评审的实际模型同族'],
  },
  {
    id: 'session_hop_usable',
    clause: 'judge --run-llm 逐跳:无有效确认的 session_declared 被当作可用的反思器厂商',
    edits: [
      swap(
        VN,
        ': { vendor: p.reflector.vendor, usable: false };',
        ': { vendor: p.reflector.vendor, usable: true };',
      ),
    ],
    tests: [T_SRC],
    expectRed: ['session_declared 无确认'],
    mustKill: ['session_declared 无确认'],
  },
  {
    id: 'legacy_confirmed_unreadable',
    clause: '存量有效确认被一并读成 none(兼容口径被意外改动;JV-1 只读沿用)',
    edits: [
      swap(
        VN,
        "return { side: { tier: 'self_confirmed', vendor: c.vendor, model: c.model }, issues };",
        'return { side: NONE_SIDE, issues };',
      ),
    ],
    tests: [T_SRC],
    expectRed: ['存量记录兼容(只读)'],
    mustKill: ['存量记录兼容(只读)'],
  },
];

/** 变异整表执行后由主代理回填(本块不执行变异) */
export const V1_JV1_RESULTS: readonly V1JV1Result[] = [];
