/**
 * FIX-4 必杀变异(owner_repo_fp / session_policy_fp / L0 游标文件条目不再比较磁盘设备号 `dev`;contracts W0-39)。
 * 执行方式同 D3b:验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**)→ 跑 `tests` → 失败集合非空、全部命中 `expectRed`、
 * `mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。**不用 git checkout / stash 还原**。
 * `expectRed` 是杀手测试名里的字面子串;结果由主代理执行变异后回填 `V1_FIX4_RESULTS`(实装块不执行变异,故留空)。锚点是 prettier 之后的文本。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1Fix4Mutation {
  id: string;
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1Fix4Result {
  id: string;
  failed: number;
  skipped: number;
  killedBy: readonly string[];
  restored: boolean;
}

const HS = 'src/rsi/personal/home-state.ts';
const RC = 'src/rsi/personal/repo-check.ts';
const CM = 'src/rsi/personal/commit.ts';
const SS = 'src/rsi/session.ts';
const CU = 'src/rsi/l0/cursor.ts';
const T_OWNER = 'rsi/personal/repo-owner-fp-dev.test.ts';
const T_SESSION = 'rsi/a4-session.test.ts';
const T_CURSOR = 'rsi/l0-cursor-budget-binding.test.ts';

export const V1_FIX4_MUTATIONS: readonly V1Fix4Mutation[] = [
  {
    id: 'owner_fp_current_has_dev',
    clause: 'W0-39 第 1 条:新指纹不含 `dev`(写入值恢复成旧算法 = 重启后误判 ④)',
    edits: [
      {
        file: HS,
        anchor: 'current: ownerRepoFpOf(real, st.ino),',
        replacement: 'current: legacyOwnerRepoFpOf(real, st.dev, st.ino),',
      },
    ],
    tests: [T_OWNER],
    expectRed: ['W0-39 指纹函数', '没有注入旧值时旧值记录不被接受'],
    mustKill: ['W0-39 指纹函数'],
  },
  {
    id: 'owner_legacy_rejected',
    clause: 'W0-39 第 2 条:存量旧值记录(当前 dev 未变)仍被接受',
    edits: [
      {
        file: RC,
        anchor: '(legacyOwnerFp === undefined || record.owner_repo_fp !== legacyOwnerFp)',
        replacement: 'true',
      },
    ],
    tests: [T_OWNER],
    expectRed: ['W0-39 旧值记录且当前 dev 未变'],
    mustKill: ['W0-39 旧值记录且当前 dev 未变'],
  },
  {
    id: 'owner_gate_open',
    clause: 'W0-39 第 3 条:属主门不放宽(真换目录 / 旧值已失配 / 无旧值时仍判 ④)',
    edits: [
      {
        file: RC,
        anchor: '    record.owner_repo_fp !== currentOwnerFp &&',
        replacement: '    false &&',
      },
    ],
    tests: [T_OWNER],
    expectRed: [
      'W0-39 旧值记录 + 记录之后 dev 已变',
      'W0-39 真换目录仍判 ④',
      'W0-39 没有注入旧值时旧值记录不被接受',
    ],
    mustKill: ['W0-39 真换目录仍判 ④'],
  },
  {
    id: 'owner_no_upgrade_write',
    clause: 'W0-39 第 2 条:旧值记录在 ① 路径的同一次写入里升级成新值',
    edits: [
      {
        file: CM,
        anchor: '            owner_repo_fp: deps.ownerRepoFp,',
        replacement: '            owner_repo_fp: hd.value.owner_repo_fp,',
      },
    ],
    tests: [T_OWNER],
    expectRed: ['W0-39 旧值记录且当前 dev 未变'],
    mustKill: ['W0-39 旧值记录且当前 dev 未变'],
  },
  {
    id: 'owner_denied_writes_head',
    clause: 'W0-39 第 3 条:判 ④ 时不写 `head.json`(返回值仍是 ④,但偷写了新值 = 换主)',
    edits: [
      {
        file: CM,
        anchor:
          "      return { kind: 'deferred', reason: 'personal_owner_changed', why: 'owner_repo_fp' };",
        replacement:
          "      await writeHead(deps.h, PersonalHeadSchema.parse({ schema_version: 1, head: hd.value.head, owner_repo_fp: deps.ownerRepoFp }));\n      return { kind: 'deferred', reason: 'personal_owner_changed', why: 'owner_repo_fp' };",
      },
    ],
    tests: [T_OWNER],
    expectRed: ['W0-39 真换目录仍判 ④', 'W0-39 旧值记录 + 记录之后 dev 已变'],
    mustKill: ['W0-39 真换目录仍判 ④'],
  },
  {
    id: 'rebase_baseline_keeps_legacy',
    clause: 'W0-39 第 2 条:`rebase-baseline`(baseline)改写不再把旧值原样带过去',
    edits: [
      {
        file: CM,
        anchor: '        ? deps.ownerRepoFp\n        : hd.value.owner_repo_fp,',
        replacement: '        ? hd.value.owner_repo_fp\n        : hd.value.owner_repo_fp,',
      },
    ],
    tests: [T_OWNER],
    expectRed: ['W0-39 rebase-baseline(baseline)改写'],
    mustKill: ['W0-39 rebase-baseline(baseline)改写'],
  },
  {
    id: 'rebase_baseline_migrates_any',
    clause:
      'W0-39 第 2 条:`baseline` 改写只迁移与当前旧值相等的记录(不得把任意值换成当前指纹 = 换主)',
    edits: [
      {
        file: CM,
        anchor:
          '(deps.ownerRepoFpLegacy !== undefined && hd.value.owner_repo_fp === deps.ownerRepoFpLegacy)',
        replacement: 'true',
      },
    ],
    tests: [T_OWNER],
    expectRed: ['W0-39 rebase-baseline(baseline)改写'],
    mustKill: ['W0-39 rebase-baseline(baseline)改写'],
  },
  {
    id: 'session_fp_has_dev',
    clause: 'W0-39 第 4 条:`session_policy_fp` 不含 `dev`',
    edits: [
      {
        file: SS,
        anchor: '    repo: { sha256: repo.sha256, ino: repo.ino },',
        replacement: '    repo,',
      },
    ],
    tests: [T_SESSION],
    expectRed: ['W0-39 session_policy_fp 只有 dev 变'],
    mustKill: ['W0-39 session_policy_fp 只有 dev 变'],
  },
  {
    id: 'session_fp_ino_dropped',
    clause: 'W0-39 第 4 条:`ino` 仍参与 `session_policy_fp`(真换目录仍变)',
    edits: [
      {
        file: SS,
        anchor: '    repo: { sha256: repo.sha256, ino: repo.ino },',
        replacement: '    repo: { sha256: repo.sha256 },',
      },
    ],
    tests: [T_SESSION],
    expectRed: ['W0-39 session_policy_fp 只有 dev 变', 'R20-16.4 session_policy_fp'],
    mustKill: ['W0-39 session_policy_fp 只有 dev 变'],
  },
  {
    id: 'session_fp_realpath_dropped',
    clause: 'W0-39 第 4 条(验收补):realpath 哈希参与 `session_policy_fp`(异路径同 ino 仍变)',
    edits: [
      {
        file: SS,
        anchor: '    repo: { sha256: repo.sha256, ino: repo.ino },',
        replacement: '    repo: { ino: repo.ino },',
      },
    ],
    tests: [T_SESSION],
    expectRed: ['W0-39 session_policy_fp 同 ino 而 realpath 不同'],
    mustKill: ['W0-39 session_policy_fp 同 ino 而 realpath 不同'],
  },
  {
    id: 'cursor_dev_compared',
    clause: 'W0-39 第 5 条:游标文件条目的「未改动」不比较 `dev`',
    edits: [
      {
        file: CU,
        anchor: '  e.ino === f.ino;',
        replacement: '  e.dev === f.dev && e.ino === f.ino;',
      },
    ],
    tests: [T_CURSOR],
    expectRed: ['W0-39 dev 不参与'],
    mustKill: ['W0-39 dev 不参与'],
  },
  {
    id: 'cursor_ino_ignored',
    clause: 'W0-39 第 5 条:`ino` 不同(文件被换)仍算改动',
    edits: [
      {
        file: CU,
        anchor: '  e.ino === f.ino;',
        replacement: '  true;',
      },
    ],
    tests: [T_CURSOR],
    expectRed: ['W0-39 dev 不参与'],
    mustKill: ['W0-39 dev 不参与'],
  },
];

export const V1_FIX4_RESULTS: readonly V1Fix4Result[] = [
  {
    id: 'owner_fp_current_has_dev',
    failed: 2,
    skipped: 0,
    killedBy: [
      'W0-39 owner_repo_fp 不含 dev W0-39 指纹函数:新值只依赖 realpath 与 ino,16 位十六进制,且与旧算法值不同',
      'W0-39 owner_repo_fp 不含 dev W0-39 没有注入旧值时旧值记录不被接受(旧值只在装配处按当前 dev 算出)',
    ],
    restored: true,
  },
  {
    id: 'owner_legacy_rejected',
    failed: 1,
    skipped: 0,
    killedBy: [
      'W0-39 owner_repo_fp 不含 dev W0-39 旧值记录且当前 dev 未变:接受,并在同一次写入里升级成新值',
    ],
    restored: true,
  },
  {
    id: 'owner_gate_open',
    failed: 3,
    skipped: 0,
    killedBy: [
      'W0-39 owner_repo_fp 不含 dev W0-39 旧值记录 + 记录之后 dev 已变(升级前已重启过):仍判 ④,记录原样不动(已知残余)',
      'W0-39 owner_repo_fp 不含 dev W0-39 真换目录仍判 ④:旧值记录 ino 不同 / realpath 不同 / dev 与 ino 同变 / 新值记录 ino 或 realpath 不同',
      'W0-39 owner_repo_fp 不含 dev W0-39 没有注入旧值时旧值记录不被接受(旧值只在装配处按当前 dev 算出)',
    ],
    restored: true,
  },
  {
    id: 'owner_no_upgrade_write',
    failed: 1,
    skipped: 0,
    killedBy: [
      'W0-39 owner_repo_fp 不含 dev W0-39 旧值记录且当前 dev 未变:接受,并在同一次写入里升级成新值',
    ],
    restored: true,
  },
  {
    id: 'owner_denied_writes_head',
    failed: 2,
    skipped: 0,
    killedBy: [
      'W0-39 owner_repo_fp 不含 dev W0-39 旧值记录 + 记录之后 dev 已变(升级前已重启过):仍判 ④,记录原样不动(已知残余)',
      'W0-39 owner_repo_fp 不含 dev W0-39 真换目录仍判 ④:旧值记录 ino 不同 / realpath 不同 / dev 与 ino 同变 / 新值记录 ino 或 realpath 不同',
    ],
    restored: true,
  },
  {
    id: 'rebase_baseline_keeps_legacy',
    failed: 1,
    skipped: 0,
    killedBy: [
      'W0-39 owner_repo_fp 不含 dev W0-39 rebase-baseline(baseline)改写:旧值且当前 dev 未变的记录顺手升级成新值;已对不上的旧值 / 别的属主不被换主',
    ],
    restored: true,
  },
  {
    id: 'rebase_baseline_migrates_any',
    failed: 1,
    skipped: 0,
    killedBy: [
      'W0-39 owner_repo_fp 不含 dev W0-39 rebase-baseline(baseline)改写:旧值且当前 dev 未变的记录顺手升级成新值;已对不上的旧值 / 别的属主不被换主',
    ],
    restored: true,
  },
  {
    id: 'session_fp_has_dev',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R20-16.4 session_policy_fp W0-39 session_policy_fp 只有 dev 变(重启换号)指纹不变;ino 变或 dev 与 ino 同变仍变',
    ],
    restored: true,
  },
  {
    id: 'session_fp_ino_dropped',
    failed: 2,
    skipped: 0,
    killedBy: [
      'R20-16.4 session_policy_fp 授权 / [rsi] agents / 排除项 / repo 身份 / auto 任一变化,指纹变;agents 顺序不影响',
      'R20-16.4 session_policy_fp W0-39 session_policy_fp 只有 dev 变(重启换号)指纹不变;ino 变或 dev 与 ino 同变仍变',
    ],
    restored: true,
  },
  {
    id: 'session_fp_realpath_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R20-16.4 session_policy_fp W0-39 session_policy_fp 同 ino 而 realpath 不同(切到另一卷上的异路径目录)指纹变',
    ],
    restored: true,
  },
  {
    id: 'cursor_dev_compared',
    failed: 1,
    skipped: 0,
    killedBy: [
      'isUnchanged / planFullScan size、mtime、ino、agent 与 epoch 任一不同都算改动;W0-39 dev 不参与',
    ],
    restored: true,
  },
  {
    id: 'cursor_ino_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      'isUnchanged / planFullScan size、mtime、ino、agent 与 epoch 任一不同都算改动;W0-39 dev 不参与',
    ],
    restored: true,
  },
];
