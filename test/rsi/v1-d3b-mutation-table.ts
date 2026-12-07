/**
 * §21 V1 D3b 必杀变异(私有仓库建仓与 `.git` 0700 三处写侧收紧、`git_dir_mode`、读侧零写入、gitPath 接线与能力键;contracts W0-34、W0-22 第 6 条、W0-24 第 7 条、D v4 §6)。
 * 执行方式同 W5 / W6 / W7 / W8 / W9a / W9b:验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**)→ 跑 `tests` → 失败集合非空、全部命中 `expectRed`、
 * `mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。**不用 git checkout / stash 还原**。
 * `expectRed` 是杀手测试名里的字面子串:先列本变异的专属用例名,再列所在测试文件的 describe 前缀(同一源文件的改动会连带变红同文件里的其它用例,前缀让「失败集合 ⊆ expectRed」
 * 只约束到文件级;精度由 `mustKill`(专属用例必须变红)保证)。结果由主代理执行变异后回填 `V1_D3B_RESULTS`(D3b 实装块不执行变异,故留空)。变异 id 用短的下划线词。锚点是 prettier 之后的文本。
 *
 * 不在本表的点(如实记录):①`openPersonalRepo` 体检点与 `continueBootstrap` 里的收紧点③在「宽 `.git` + 既有仓库」时功能重叠(任一处存在都能让写侧收紧),所以各自的变异靠不同入口杀:
 * `no_tighten_in_open` 由 read / commit 入口的用例杀,`no_tighten_in_continue` 由 `complete_only` 续做用例杀;②`.git` 符号链接不被跟随的保证来自 `home-fs.inspect` 与 `O_NOFOLLOW`,既有
 * `home-fs-state-dir.test.ts` 已钉(同一实现 `tightenDirAt`),本表不重复;③极端 umask(0277)下 git 本身可能不工作,用例只钉「不留宽 `.git`」的 fail-closed 性质。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1D3BMutation {
  id: string;
  /** 契约条款 / 该不变量 */
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1D3BResult {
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

const CJ = 'src/rsi/personal/commit-journal.ts';
const CM = 'src/rsi/personal/commit.ts';
const RC = 'src/rsi/personal/repo-check.ts';
const HF = 'src/io/home-fs.ts';
const GP = 'src/rsi/auto/git-path.ts';
const DP = 'src/rsi/auto/deps.ts';
const DW = 'src/rsi/auto/deps-write.ts';
const AW = 'src/rsi/assemble-worker.ts';
const AWR = 'src/rsi/assemble-write.ts';
const CAPS = 'src/contracts/rsi-phase-caps.ts';
const T_TIGHT = 'rsi/d3b/git-dir-tight.test.ts';
const T_FD = 'io/home-fs-d3b-fd.test.ts';
const T_WIRED = 'rsi/d3b/gitpath-wired.test.ts';
const T_CAPS = 'rsi/stage/c1b-assemble.test.ts';
const T_GATE = 'rsi/store/b1b-gate.test.ts';

export const V1_D3B_MUTATIONS: readonly V1D3BMutation[] = [
  // ---- 三处收紧点 ----
  {
    id: 'no_tighten_after_init',
    clause: 'W0-34 第 1 条 ①:`git init` 之后、写 initialized 之前收紧',
    edits: [
      swap(
        CJ,
        '      await tightenGitDir(c); // 收紧点①:`git init` 之后、写 initialized 之前\n',
        '',
      ),
    ],
    tests: [T_TIGHT],
    expectRed: ['bootstrap_after_git_init_tightens_before_initialized', '收紧点①'],
    mustKill: ['bootstrap_after_git_init_tightens_before_initialized'],
  },
  {
    id: 'no_tighten_planned_nonempty',
    clause: 'W0-34 第 1 条 ②:planned + 非空目录分支先收紧(否则 git_dir_mode 卡死该窗口)',
    edits: [
      swap(
        CJ,
        '      await tightenGitDir(c);\n      const s = await checkRepoStructure(c.h, c.git);',
        '      const s = await checkRepoStructure(c.h, c.git);',
      ),
    ],
    tests: [T_TIGHT],
    expectRed: ['bootstrap_planned_nonempty_git_loose_tightens_then_resumes', '收紧点②'],
    mustKill: ['bootstrap_planned_nonempty_git_loose_tightens_then_resumes'],
  },
  {
    id: 'tighten_after_structure_planned',
    clause: 'W0-34 第 1 条:收紧一律先于结构校验(②分支把收紧放到校验之后 = 窗口仍被卡死)',
    edits: [
      swap(
        CJ,
        "      await tightenGitDir(c);\n      const s = await checkRepoStructure(c.h, c.git);\n      if (!s.ok) return { status: 'invalid', why: s.why };",
        "      const s = await checkRepoStructure(c.h, c.git);\n      if (!s.ok) return { status: 'invalid', why: s.why };\n      await tightenGitDir(c);",
      ),
    ],
    tests: [T_TIGHT],
    expectRed: ['bootstrap_planned_nonempty_git_loose_tightens_then_resumes', '收紧点②'],
    mustKill: ['bootstrap_planned_nonempty_git_loose_tightens_then_resumes'],
  },
  {
    id: 'no_tighten_in_continue',
    clause: 'W0-34 第 1 条 ③:续做各阶段(complete_only / bootstrap)先收紧再校验',
    edits: [
      swap(CJ, '  await tightenGitDir(c); // 收紧点③(体检):任何阶段的续做都先收紧再校验\n', ''),
    ],
    tests: [T_TIGHT],
    expectRed: ['complete_only_resume_tightens_wide_git_dir', '锁与续做'],
    mustKill: ['complete_only_resume_tightens_wide_git_dir'],
  },
  {
    id: 'no_tighten_in_open',
    clause: 'W0-34 第 1 条 ③:`openPersonalRepo` 体检(写侧入口)先收紧再校验',
    edits: [
      swap(
        CM,
        '  await tightenGitDir(c);\n  const s = await checkRepoStructure(',
        '  const s = await checkRepoStructure(',
      ),
    ],
    tests: [T_TIGHT],
    expectRed: ['open_tightens_wide_git_dir_then_ready', 'commit_tightens_wide_git_dir', '收紧点③'],
    mustKill: ['open_tightens_wide_git_dir_then_ready', 'commit_tightens_wide_git_dir'],
  },
  {
    id: 'tighten_without_lock_check',
    clause: 'W0-34 第 1 条:收紧是写,先 assertLocks',
    edits: [swap(CJ, '  await assertLocks(c); // 写之前复核锁\n', '')],
    tests: [T_TIGHT],
    expectRed: ['lock_lost_before_tighten_does_not_chmod', '锁与续做'],
    mustKill: ['lock_lost_before_tighten_does_not_chmod'],
  },
  // ---- git_dir_mode 与读侧 ----
  {
    id: 'git_dir_mode_dropped',
    clause: 'W0-34 第 2 条:结构校验对宽 .git 报 git_dir_mode',
    edits: [
      swap(
        RC,
        "  if ((dotGit.mode & 0o077) !== 0) return fail('git_dir_mode', (dotGit.mode & 0o777).toString(8));\n",
        '',
      ),
    ],
    tests: [T_TIGHT],
    expectRed: [
      'git_dir_mode_structure_check_fails_for_wide_git',
      'read_side_loose_git_dir_reports_unreadable_zero_write',
      'foreign_owned_git_dir_not_touched',
      'git_dir_mode 与读侧只读',
    ],
    mustKill: [
      'git_dir_mode_structure_check_fails_for_wide_git',
      'read_side_loose_git_dir_reports_unreadable_zero_write',
    ],
  },
  {
    id: 'git_dir_mode_group_write_only',
    clause: 'W0-34 第 2 条:组 / 其他位**任一**权限都算宽(不只写位)',
    edits: [swap(RC, '(dotGit.mode & 0o077) !== 0', '(dotGit.mode & 0o022) !== 0')],
    tests: [T_TIGHT],
    expectRed: ['git_dir_mode_structure_check_fails_for_wide_git', 'git_dir_mode 与读侧只读'],
    mustKill: ['git_dir_mode_structure_check_fails_for_wide_git'],
  },
  {
    id: 'read_side_chmods',
    clause: 'W0-34 第 2 条:读侧(inspect)不得 chmod,零写入',
    edits: [
      swap(
        CM,
        '  const s = await checkRepoStructure(deps.h, git, deps.uid === undefined ? {} : { uid: deps.uid });',
        '  await tightenGitDir(await makeCtx(deps, { personal: { assertHeld: async () => undefined } }));\n  const s = await checkRepoStructure(deps.h, git, deps.uid === undefined ? {} : { uid: deps.uid });',
      ),
    ],
    tests: [T_TIGHT],
    expectRed: ['read_side_loose_git_dir_reports_unreadable_zero_write', 'git_dir_mode 与读侧只读'],
    mustKill: ['read_side_loose_git_dir_reports_unreadable_zero_write'],
  },
  {
    id: 'chmod_foreign_owner',
    clause: 'W0-34 第 1 条:属主不是当前 uid 的 `.git` 不 chmod',
    edits: [
      swap(
        HF,
        "  if (uid === undefined || st.uid !== uid) return { result: 'skipped_foreign_owner' };\n",
        '',
      ),
      swap(HF, "    if (fst.uid !== uid) return { result: 'skipped_foreign_owner' };\n", ''),
    ],
    tests: [T_TIGHT, T_FD],
    expectRed: ['foreign_owned_git_dir_not_touched', 'git_dir_mode 与读侧只读', 'fd 复核时序分支'],
    mustKill: ['foreign_owned_git_dir_not_touched'],
  },
  {
    id: 'tighten_audits_every_call',
    clause: 'W0-34 第 1 条:已是 0700 时体检零写入、零审计(审计只记真正 chmod 的一次)',
    edits: [
      swap(
        HF,
        "    'tightenPersonalGitDir',\n    false,\n",
        "    'tightenPersonalGitDir',\n    true,\n",
      ),
    ],
    tests: [T_TIGHT, T_FD],
    expectRed: [
      'already_tight_git_dir_is_not_written',
      'wide_git_dir_chmod_is_audited_once',
      '收紧点③',
      'fd 复核时序分支',
    ],
    mustKill: ['already_tight_git_dir_is_not_written'],
  },
  {
    id: 'audit_before_fd_checks',
    clause:
      'W0-34 第 1 条:`.git` 写审计只记 fd 校验全部通过、确实要 chmod 的那一次(打开失败等零审计)',
    edits: [
      swap(
        HF,
        '    if (!auditFirst) audit(ctx, op, rel);\n    await fh.chmod(0o700);',
        '    await fh.chmod(0o700);',
      ),
      swap(
        HF,
        "  if (!apply) return { result: 'tightened', applied: false, from: mode };\n",
        "  if (!apply) return { result: 'tightened', applied: false, from: mode };\n  if (!auditFirst) audit(ctx, op, rel);\n",
      ),
    ],
    tests: [T_TIGHT, T_FD],
    expectRed: ['unopenable_wide_git_dir_is_not_audited', '收紧点③', 'fd 复核时序分支'],
    mustKill: ['unopenable_wide_git_dir_is_not_audited'],
  },
  // ---- fd 复核三个拒绝分支 + 审计位置(测试缝 onOpened,真实目录 / fstat 注入) ----
  {
    id: 'fd_identity_check_dropped',
    clause: 'W0-34 第 1 条:fd 的 dev:ino 与路径 lstat 不符 → 不改(skipped_unsafe)、零审计',
    edits: [
      swap(
        HF,
        "    if (fst.ino !== st.ino || fst.dev !== st.dev) return { result: 'skipped_unsafe' };\n",
        '',
      ),
    ],
    tests: [T_FD],
    expectRed: ['fd_identity_mismatch_rejects', 'fd_dev_mismatch_rejects', 'fd 复核时序分支'],
    mustKill: ['fd_identity_mismatch_rejects', 'fd_dev_mismatch_rejects'],
  },
  {
    id: 'fd_ino_compare_dropped',
    clause: 'W0-34 第 1 条:fd 身份比较含 ino(只删 ino 一半)',
    edits: [swap(HF, 'fst.ino !== st.ino || ', '')],
    tests: [T_FD],
    expectRed: ['fd_identity_mismatch_rejects', 'fd 复核时序分支'],
    mustKill: ['fd_identity_mismatch_rejects'],
  },
  {
    id: 'fd_dev_compare_dropped',
    clause: 'W0-34 第 1 条:fd 身份比较含 dev(只删 dev 一半)',
    edits: [swap(HF, ' || fst.dev !== st.dev', '')],
    tests: [T_FD],
    expectRed: ['fd_dev_mismatch_rejects', 'fd 复核时序分支'],
    mustKill: ['fd_dev_mismatch_rejects'],
  },
  {
    id: 'fd_owner_check_dropped',
    clause: 'W0-34 第 1 条:fd 属主不是当前 uid(路径检查已通过)→ 不改、零审计;只删 fd 这一道',
    edits: [swap(HF, "    if (fst.uid !== uid) return { result: 'skipped_foreign_owner' };\n", '')],
    tests: [T_FD],
    expectRed: ['fd_owner_mismatch_rejects', 'fd 复核时序分支'],
    mustKill: ['fd_owner_mismatch_rejects'],
  },
  {
    id: 'fd_recheck_mode_dropped',
    clause: 'W0-34 第 1 条:两次取样之间已被收窄 → 以 fd 为准不再 chmod、零审计',
    edits: [swap(HF, "    if ((now & 0o077) === 0) return { result: 'ok' };\n", '')],
    tests: [T_FD],
    expectRed: ['fd_recheck_already_narrow_is_ok_untouched', 'fd 复核时序分支'],
    mustKill: ['fd_recheck_already_narrow_is_ok_untouched'],
  },
  {
    id: 'audit_between_open_and_fstat',
    clause:
      'W0-34 第 1 条:`.git` 写审计不得挪到 open 成功之后、fstat 校验之前(fd 身份 / 属主 / 已窄的拒绝分支也须零审计)',
    edits: [
      swap(
        HF,
        '    if (!auditFirst) audit(ctx, op, rel);\n    await fh.chmod(0o700);',
        '    await fh.chmod(0o700);',
      ),
      swap(
        HF,
        '    if (testSeam?.onOpened !== undefined) await testSeam.onOpened(fh);\n',
        '    if (testSeam?.onOpened !== undefined) await testSeam.onOpened(fh);\n    if (!auditFirst) audit(ctx, op, rel);\n',
      ),
    ],
    tests: [T_FD],
    expectRed: [
      'fd_identity_mismatch_rejects',
      'fd_dev_mismatch_rejects',
      'fd_owner_mismatch_rejects',
      'fd_recheck_already_narrow_is_ok_untouched',
      'fd 复核时序分支',
    ],
    mustKill: [
      'fd_identity_mismatch_rejects',
      'fd_dev_mismatch_rejects',
      'fd_owner_mismatch_rejects',
      'fd_recheck_already_narrow_is_ok_untouched',
    ],
  },
  // ---- gitPath 接线与能力键 ----
  {
    id: 'resolve_ignores_gitdir_tight',
    clause: 'W0-34 第 3 条:`gitdir_tight` 缺席时不解析 git 路径',
    edits: [swap(GP, "  if (!wired.has('gitdir_tight')) return null;\n", '')],
    tests: [T_WIRED],
    expectRed: ['gitdir_tight_absent_does_not_resolve', 'resolveWiredGitPath'],
    mustKill: ['gitdir_tight_absent_does_not_resolve'],
  },
  {
    id: 'read_default_unwired',
    clause: 'W0-34 第 3 条:读组装的 gitPath 缺省 = resolveWiredGitPath()',
    edits: [
      swap(
        DP,
        'const gitPath = opts.gitPath ?? (await resolveWiredGitPath());',
        'const gitPath = opts.gitPath ?? null;',
      ),
    ],
    tests: [T_WIRED],
    expectRed: ['recorded_read_wired_after_tight', '生产读组装的 recorded 缺省接线'],
    mustKill: ['recorded_read_wired_after_tight'],
  },
  {
    id: 'write_default_unwired',
    clause:
      'W0-34 第 3 条:写组装把 resolveWiredGitPath 与 productionGitSpawn 传给 assembleWriteAdapters',
    edits: [
      swap(
        DW,
        '      gitPath: () => resolveWiredGitPath(),\n      gitSpawn: productionGitSpawn,\n',
        '',
      ),
    ],
    tests: [T_WIRED],
    expectRed: [
      'deps_write_passes_resolveWiredGitPath_and_production_spawn',
      '生产写组装接线',
      'write_pre_read_wired_after_tight',
      '生产写组装 productionWritePorts 的锁外预读',
    ],
    mustKill: ['deps_write_passes_resolveWiredGitPath_and_production_spawn'],
  },
  {
    id: 'write_assemble_ignores_gitpath',
    clause: 'W0-34 第 3 条:写组装的锁外预读真正使用传入的 gitPath 回调(忽略回调 = 恒未装配)',
    edits: [
      swap(
        AWR,
        '        const g = d.gitPath === undefined ? null : await d.gitPath();\n',
        '        const g: string | null = null;\n',
      ),
    ],
    tests: [T_WIRED],
    expectRed: ['write_pre_read_wired_after_tight', '生产写组装 productionWritePorts 的锁外预读'],
    mustKill: ['write_pre_read_wired_after_tight'],
  },
  {
    id: 'table_gitdir_tight_false',
    clause: 'W0-34 第 4 条:能力表 gitdir_tight 与生产集合一致且为真',
    edits: [swap(AW, '    gitdir_tight: true,\n', '    gitdir_tight: false,\n')],
    tests: [T_CAPS, T_WIRED],
    expectRed: [
      'production_capability_table_matches_delivered',
      'capability_keys_gitdir_tight_and_gitpath_wired_true_in_table_and_set',
    ],
    mustKill: [
      'production_capability_table_matches_delivered',
      'capability_keys_gitdir_tight_and_gitpath_wired_true_in_table_and_set',
    ],
  },
  {
    id: 'wired_set_drops_gitpath',
    clause: 'W0-34 第 4 条:生产集合含 gitpath_wired(与表逐项一致)',
    edits: [
      swap(
        CAPS,
        "  'gitpath_wired',\n  // D3d(W0-40第 7 条):`assemble-growth.ts` 注入",
        '  // D3d(W0-40第 7 条):`assemble-growth.ts` 注入',
      ),
    ],
    tests: [T_CAPS, T_WIRED, T_GATE],
    expectRed: [
      'production_capability_table_matches_delivered',
      'capability_keys_gitdir_tight_and_gitpath_wired_true_in_table_and_set',
      '生产惰性',
    ],
    mustKill: [
      'production_capability_table_matches_delivered',
      'capability_keys_gitdir_tight_and_gitpath_wired_true_in_table_and_set',
    ],
  },
];

/** 变异整表执行后由主代理回填(本块不执行变异;表有改动后已清空,待重回填) */
export const V1_D3B_RESULTS: readonly V1D3BResult[] = [
  {
    id: 'no_tighten_after_init',
    failed: 1,
    skipped: 0,
    killedBy: [
      '收紧点①:git init 之后、写 initialized 之前 bootstrap_after_git_init_tightens_before_initialized — init 刚完成时 .git 是宽的(0755 / 对照),写 initialized 时已是 0700',
    ],
    restored: true,
  },
  {
    id: 'no_tighten_planned_nonempty',
    failed: 1,
    skipped: 0,
    killedBy: [
      '收紧点②:planned + 非空目录(git init 已完成、journal 仍是 planned) bootstrap_planned_nonempty_git_loose_tightens_then_resumes — init 之后被杀,.git 仍宽;重启后收紧并完成(不被 git_dir_mode 卡死)',
    ],
    restored: true,
  },
  {
    id: 'tighten_after_structure_planned',
    failed: 1,
    skipped: 0,
    killedBy: [
      '收紧点②:planned + 非空目录(git init 已完成、journal 仍是 planned) bootstrap_planned_nonempty_git_loose_tightens_then_resumes — init 之后被杀,.git 仍宽;重启后收紧并完成(不被 git_dir_mode 卡死)',
    ],
    restored: true,
  },
  {
    id: 'no_tighten_in_continue',
    failed: 1,
    skipped: 0,
    killedBy: [
      '锁与续做 complete_only_resume_tightens_wide_git_dir — committed 阶段被杀且 .git 被放宽:complete_only 续做先收紧再校验,完成并 0700',
    ],
    restored: true,
  },
  {
    id: 'no_tighten_in_open',
    failed: 3,
    skipped: 0,
    killedBy: [
      '收紧点③:体检(openPersonalRepo / commitPersonal,写侧) open_tightens_wide_git_dir_then_ready — 宽 .git 的既有仓库:写侧打开先收紧再校验',
      '收紧点③:体检(openPersonalRepo / commitPersonal,写侧) commit_tightens_wide_git_dir — commitPersonal 同样先收紧(并且提交成功)',
      '收紧点③:体检(openPersonalRepo / commitPersonal,写侧) wide_git_dir_chmod_is_audited_once — 对照:确实收紧时写审计恰记一次',
    ],
    restored: true,
  },
  {
    id: 'tighten_without_lock_check',
    failed: 1,
    skipped: 0,
    killedBy: [
      '锁与续做 lock_lost_before_tighten_does_not_chmod — 收紧前复核锁:丢锁 → 抛 lock_lost,.git 保持原样(不在无锁时写)',
    ],
    restored: true,
  },
  {
    id: 'git_dir_mode_dropped',
    failed: 3,
    skipped: 0,
    killedBy: [
      'git_dir_mode 与读侧只读 git_dir_mode_structure_check_fails_for_wide_git — 结构校验对宽 .git 失败(不改盘);0700 通过(正向对照)',
      'git_dir_mode 与读侧只读 read_side_loose_git_dir_reports_unreadable_zero_write — inspect / readRecorded 对宽 .git 只报告 git_dir_mode,不 chmod',
      'git_dir_mode 与读侧只读 foreign_owned_git_dir_not_touched — 属主不是当前 uid:不 chmod(返回 skipped_foreign_owner);结构校验仍报 git_dir_mode',
    ],
    restored: true,
  },
  {
    id: 'git_dir_mode_group_write_only',
    failed: 3,
    skipped: 0,
    killedBy: [
      'git_dir_mode 与读侧只读 git_dir_mode_structure_check_fails_for_wide_git — 结构校验对宽 .git 失败(不改盘);0700 通过(正向对照)',
      'git_dir_mode 与读侧只读 read_side_loose_git_dir_reports_unreadable_zero_write — inspect / readRecorded 对宽 .git 只报告 git_dir_mode,不 chmod',
      'git_dir_mode 与读侧只读 foreign_owned_git_dir_not_touched — 属主不是当前 uid:不 chmod(返回 skipped_foreign_owner);结构校验仍报 git_dir_mode',
    ],
    restored: true,
  },
  {
    id: 'read_side_chmods',
    failed: 1,
    skipped: 0,
    killedBy: [
      'git_dir_mode 与读侧只读 read_side_loose_git_dir_reports_unreadable_zero_write — inspect / readRecorded 对宽 .git 只报告 git_dir_mode,不 chmod',
    ],
    restored: true,
  },
  {
    id: 'chmod_foreign_owner',
    failed: 2,
    skipped: 0,
    killedBy: [
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_owner_mismatch_rejects — 路径 lstat 属主通过,fstat 属主不是当前 uid:skipped_foreign_owner,不 chmod、零审计',
      'git_dir_mode 与读侧只读 foreign_owned_git_dir_not_touched — 属主不是当前 uid:不 chmod(返回 skipped_foreign_owner);结构校验仍报 git_dir_mode',
    ],
    restored: true,
  },
  {
    id: 'tighten_audits_every_call',
    failed: 6,
    skipped: 0,
    killedBy: [
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_identity_mismatch_rejects — fstat 的 dev:ino 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_dev_mismatch_rejects — 同一 inode、fstat 的 dev 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_owner_mismatch_rejects — 路径 lstat 属主通过,fstat 属主不是当前 uid:skipped_foreign_owner,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_recheck_already_narrow_is_ok_untouched — 两次取样之间已被收窄(真实 chmod 0500):返回 ok,不再 chmod 成 0700、零审计',
      '收紧点③:体检(openPersonalRepo / commitPersonal,写侧) already_tight_git_dir_is_not_written — 已是 0700:体检零写入(不 chmod、不进写审计)',
      '收紧点③:体检(openPersonalRepo / commitPersonal,写侧) unopenable_wide_git_dir_is_not_audited — 属主本人、模式 0311(lstat 宽、O_RDONLY 打开失败):不 chmod、零审计(审计只记确实要 chmod 的那一次)',
    ],
    restored: true,
  },
  {
    id: 'audit_before_fd_checks',
    failed: 5,
    skipped: 0,
    killedBy: [
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_identity_mismatch_rejects — fstat 的 dev:ino 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_dev_mismatch_rejects — 同一 inode、fstat 的 dev 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_owner_mismatch_rejects — 路径 lstat 属主通过,fstat 属主不是当前 uid:skipped_foreign_owner,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_recheck_already_narrow_is_ok_untouched — 两次取样之间已被收窄(真实 chmod 0500):返回 ok,不再 chmod 成 0700、零审计',
      '收紧点③:体检(openPersonalRepo / commitPersonal,写侧) unopenable_wide_git_dir_is_not_audited — 属主本人、模式 0311(lstat 宽、O_RDONLY 打开失败):不 chmod、零审计(审计只记确实要 chmod 的那一次)',
    ],
    restored: true,
  },
  {
    id: 'fd_identity_check_dropped',
    failed: 2,
    skipped: 0,
    killedBy: [
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_identity_mismatch_rejects — fstat 的 dev:ino 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_dev_mismatch_rejects — 同一 inode、fstat 的 dev 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
    ],
    restored: true,
  },
  {
    id: 'fd_ino_compare_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_identity_mismatch_rejects — fstat 的 dev:ino 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
    ],
    restored: true,
  },
  {
    id: 'fd_dev_compare_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_dev_mismatch_rejects — 同一 inode、fstat 的 dev 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
    ],
    restored: true,
  },
  {
    id: 'fd_owner_check_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_owner_mismatch_rejects — 路径 lstat 属主通过,fstat 属主不是当前 uid:skipped_foreign_owner,不 chmod、零审计',
    ],
    restored: true,
  },
  {
    id: 'fd_recheck_mode_dropped',
    failed: 1,
    skipped: 0,
    killedBy: [
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_recheck_already_narrow_is_ok_untouched — 两次取样之间已被收窄(真实 chmod 0500):返回 ok,不再 chmod 成 0700、零审计',
    ],
    restored: true,
  },
  {
    id: 'audit_between_open_and_fstat',
    failed: 4,
    skipped: 0,
    killedBy: [
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_identity_mismatch_rejects — fstat 的 dev:ino 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_dev_mismatch_rejects — 同一 inode、fstat 的 dev 与路径 lstat 不符:skipped_unsafe,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_owner_mismatch_rejects — 路径 lstat 属主通过,fstat 属主不是当前 uid:skipped_foreign_owner,不 chmod、零审计',
      'fd 复核时序分支(测试缝 onOpened:open 之后、fstat 之前) fd_recheck_already_narrow_is_ok_untouched — 两次取样之间已被收窄(真实 chmod 0500):返回 ok,不再 chmod 成 0700、零审计',
    ],
    restored: true,
  },
  {
    id: 'resolve_ignores_gitdir_tight',
    failed: 1,
    skipped: 0,
    killedBy: [
      'resolveWiredGitPath gitdir_tight_absent_does_not_resolve — 能力集合缺 gitdir_tight → null,解析函数一次都不调(负向)',
    ],
    restored: true,
  },
  {
    id: 'read_default_unwired',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产读组装的 recorded 缺省接线 recorded_read_wired_after_tight — 收紧后的私有仓库:缺省组装读到真值;.git 被放宽 → 适配器拒绝(读侧不修,不 chmod)',
    ],
    restored: true,
  },
  {
    id: 'write_default_unwired',
    failed: 2,
    skipped: 0,
    killedBy: [
      '生产写组装 productionWritePorts 的锁外预读(行为级) write_pre_read_wired_after_tight — 收紧后:peekRecord 读到记录;.git 被放宽 → 拒绝且不改盘(零收紧审计);复原后又读到(正向对照)',
      '生产写组装接线(源码锚点) deps_write_passes_resolveWiredGitPath_and_production_spawn',
    ],
    restored: true,
  },
  {
    id: 'write_assemble_ignores_gitpath',
    failed: 1,
    skipped: 0,
    killedBy: [
      '生产写组装 productionWritePorts 的锁外预读(行为级) write_pre_read_wired_after_tight — 收紧后:peekRecord 读到记录;.git 被放宽 → 拒绝且不改盘(零收紧审计);复原后又读到(正向对照)',
    ],
    restored: true,
  },
  {
    id: 'table_gitdir_tight_false',
    failed: 3,
    skipped: 0,
    killedBy: [
      '能力键 capability_keys_gitdir_tight_and_gitpath_wired_true_in_table_and_set — 新键在全集里;表与生产集合逐项一致且为真',
      'production_capability_table_matches_delivered 契约能力表:键 = RSI_ASSEMBLY_CAPS 全集;只有已交付的 worker_safety_skeleton / taint_scan(C2)与 gitdir_tight / gitpath_wired(D3b,W0-34)为真,推出的 wired 集合与契约导出的生产集合一致',
      'production_capability_table_matches_delivered wiredFromTable 的变异对照:把某个键置真就会出现在集合里(表是读出能力的唯一来源)',
    ],
    restored: true,
  },
  {
    id: 'wired_set_drops_gitpath',
    failed: 3,
    skipped: 0,
    killedBy: [
      '能力键 capability_keys_gitdir_tight_and_gitpath_wired_true_in_table_and_set — 新键在全集里;表与生产集合逐项一致且为真',
      'production_capability_table_matches_delivered 契约能力表:键 = RSI_ASSEMBLY_CAPS 全集;只有已交付的 worker_safety_skeleton / taint_scan(C2)与 gitdir_tight / gitpath_wired(D3b,W0-34)为真,推出的 wired 集合与契约导出的生产集合一致',
      'RSI_PHASE_REQUIRES(相位 → 必备能力) 生产惰性:相位常量 0、生产装配只注入已交付的 worker_safety_skeleton / taint_scan / gitdir_tight / gitpath_wired(D3b);当前相位无缺口(提相位前恒成立)',
    ],
    restored: true,
  },
];
