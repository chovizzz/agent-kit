/**
 * JV-1 必杀变异(厂商由 kit 实际调用的模型或宿主自己写进会话文件的模型推出、人工键入厂商的写入路径停用;contracts W0-37、R20-18.17、R20-18.21)。
 * 2026-12-06 改写:旧条目(停用闸、自报不可信、同族、逐跳)原样保留并重新核对锚点;新增 `host_*` / `reader_*` / `ingest_*` / `backfill_*` 条目覆盖宿主记录方案。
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
const NOOP = 'void 0;';
const HR = 'src/host/claude-session.ts';
const ING = 'src/rsi/ingest.ts';
const SVC = 'src/judge/host-record/service.ts';
const PG = 'src/guards/path-guard.ts';
const JB = 'src/contracts/judge-binding.ts';
const T_HR = 'contracts/jv1-host-recorded.test.ts';
const T_CS = 'host/claude-session.test.ts';
const T_IN = 'rsi/jv1-host-ingest.test.ts';
const T_RH = 'judge/ingest/jv1-record-host.test.ts';
const T_PG = 'guards/jv1-host-path-guard.test.ts';
const T_RD = 'host/jv1-session-redirect.test.ts';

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
      'legacyTtyWrite 只在 judge-ingest.ts 里出现',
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
  // ---- 宿主记录方案(JV-1 2026-12-06):纯函数侧 ----
  {
    id: 'host_vendor_not_rederived',
    clause: '宿主记录里的 vendor 不再按 models 复算(自称 openai 但模型是 claude 也通过)',
    edits: [
      swap(
        VN,
        "if (deriveVendor({ backend: 'pi', model: m }, overrides) !== h.vendor) return invalid;",
        NOOP,
      ),
    ],
    tests: [T_HR],
    expectRed: [
      '记录的厂商与模型不符',
      '模型推不出(unknown)或属于覆盖层追加的族',
      '有效 confirmed + 无效 host_recorded',
      // 同一不变量的另一处杀手:CI 与本地同口径的夹具声称 openai、模型是 claude
      '有效记录:本地与 CI 都放行',
    ],
    mustKill: ['记录的厂商与模型不符'],
  },
  {
    id: 'host_binding_unchecked',
    clause: '宿主记录的 binding_sha256 不再重算(记录被改 / 被搬到别的提案仍通过)',
    edits: [
      swap(VN, 'if (hostRecordedBindingSha256(p) !== h.binding_sha256) return invalid;', NOOP),
    ],
    tests: [T_HR],
    // 「模型与自报不符」用例靠旧 binding 对不上才得到 none:同一不变量的第二处杀手
    expectRed: ['binding 被改', '宿主记录的模型与 agent 自报不符'],
    mustKill: ['binding 被改'],
  },
  {
    id: 'host_session_pointer_unchecked',
    clause: 'host_recorded 与 host_session 不要求同一会话 id',
    edits: [
      swap(
        VN,
        'if (h === undefined || s === undefined || s.session_id !== h.session_id) return invalid;',
        'if (h === undefined || s === undefined) return invalid;',
      ),
    ],
    tests: [T_HR],
    expectRed: ['host_session 缺失 / 与 host_recorded 不是同一会话'],
    mustKill: ['host_session 缺失 / 与 host_recorded 不是同一会话'],
  },
  {
    id: 'host_invalid_accepted',
    clause: '无效的宿主记录被当作 host_recorded 放行(不是 none,也不是回退)',
    edits: [swap(VN, 'if (badHost !== undefined) {', OFF)],
    tests: [T_HR],
    expectRed: [
      'binding 被改',
      '记录的厂商与模型不符',
      '模型推不出(unknown)或属于覆盖层追加的族',
      'host_session 缺失 / 与 host_recorded 不是同一会话',
      '有效 confirmed + 无效 host_recorded',
      '宿主记录的模型与 agent 自报不符',
      '有效记录:本地与 CI 都放行',
    ],
    mustKill: ['binding 被改', '记录的厂商与模型不符'],
  },
  {
    id: 'host_mixed_vendor_passes',
    clause: '模型集合混合厂商仍推出厂商(取第一个)',
    edits: [swap(VN, 'return vendors.size === 1', 'return vendors.size >= 1')],
    tests: [T_HR, T_IN],
    expectRed: ['单模型 / 同厂商多模型', '混合厂商的模型集合', '读不出 / 推不出'],
    mustKill: ['单模型 / 同厂商多模型', '读不出 / 推不出'],
  },
  {
    id: 'host_unknown_vendor_passes',
    clause: '模型推不出厂商(unknown / 非内置)也记为宿主记录',
    edits: [swap(VN, 'if (v === UNKNOWN_VENDOR || !BUILTIN_VENDORS.includes(v)) {', OFF)],
    tests: [T_HR, T_IN],
    expectRed: ['单模型 / 同厂商多模型', '读不出 / 推不出'],
    mustKill: ['单模型 / 同厂商多模型', '读不出 / 推不出'],
  },
  {
    id: 'host_binding_covers_host_fields',
    clause: '存量 confirmed 的绑定哈希把 host_session 算进去(回填指针会让存量确认失效)',
    edits: [
      swap(
        JB,
        'const { confirmed, host_session: _hs, host_recorded: _hr, ...reflector } = proposal.reflector;',
        'const { confirmed, ...reflector } = proposal.reflector;',
      ),
    ],
    tests: [T_HR],
    // 第二个杀手同一不变量:「不回退到 confirmed」用例给已确认提案补 host_session 后再比层级,变异后 confirmed 绑定失效,证据不再是 host_recorded(第 3 轮实跑观察到)
    expectRed: ['存量确认不受影响', '不回退到 confirmed'],
    mustKill: ['存量确认不受影响'],
  },
  // ---- 读取器:只认宿主写的 assistant message.model ----
  {
    id: 'reader_non_assistant_counted',
    clause: '非 assistant 行(attachment)里的 model 字段被计入',
    edits: [
      swap(
        HR,
        "if (obj === undefined || obj['type'] !== 'assistant') return;",
        "if (obj === undefined || (obj['type'] !== 'assistant' && obj['type'] !== 'attachment')) return;",
      ),
    ],
    tests: [T_CS],
    // 只把 attachment 当 assistant:会话绑定加入后,所有正向夹具都带一行宿主写的 `user` 行(无 model),把 user 行也算进来会让几乎全部用例红(bad_line),
    // 所以 user 行带 model 的情形单列为下一个变异
    expectRed: ['agent 输出文本里的 "model"', 'attachment 行、api-request-blob 行'],
    mustKill: ['agent 输出文本里的 "model"'],
  },
  {
    id: 'reader_user_model_counted',
    clause: '带 model 字段的 user 行被当成模型证据',
    edits: [
      swap(
        HR,
        "if (obj === undefined || obj['type'] !== 'assistant') return;",
        "if (obj === undefined || (obj['type'] !== 'assistant' && !(obj['type'] === 'user' && isObj(obj['message']) && typeof obj['message']['model'] === 'string'))) return;",
      ),
    ],
    tests: [T_CS],
    expectRed: ['agent 输出文本里的 "model"'],
    mustKill: ['agent 输出文本里的 "model"'],
  },
  {
    id: 'reader_synthetic_counted',
    clause: '<synthetic> 占位被当成模型',
    edits: [swap(HR, 'if (model === ASSISTANT_PLACEHOLDER_MODEL) return;', NOOP)],
    tests: [T_CS],
    expectRed: ['<synthetic>'],
    mustKill: ['<synthetic>'],
  },
  {
    id: 'reader_window_ignored',
    clause: '时间窗被忽略(窗口外别的模型也计入)',
    edits: [swap(HR, 'if (ts < fromMs || ts > toMs) return;', NOOP)],
    tests: [T_CS],
    expectRed: ['窗口内单一模型', '窗口内没有 assistant 行', '窗口内行的 sessionId 与请求不符'],
    mustKill: ['窗口内单一模型'],
  },
  {
    id: 'reader_session_mismatch_ignored',
    clause: '窗口内行的 sessionId 与请求不符被忽略',
    edits: [swap(HR, "if (obj['sessionId'] !== uuid) throw new Fail('session_mismatch');", NOOP)],
    tests: [T_CS],
    expectRed: ['窗口内行的 sessionId 与请求不符'],
    mustKill: ['窗口内行的 sessionId 与请求不符'],
  },
  {
    id: 'reader_ambiguous_first_wins',
    clause: '同一会话 id 命中多个项目目录时取第一个',
    edits: [swap(HR, "if (hit !== undefined) throw new Fail('ambiguous_session');", NOOP)],
    tests: [T_CS],
    expectRed: ['同一会话 id 出现在两个项目目录'],
    mustKill: ['同一会话 id 出现在两个项目目录'],
  },
  {
    id: 'reader_empty_window_ok',
    clause: '窗口内零条 assistant 也算读到(空集通过)',
    edits: [swap(HR, "if (lines === 0) throw new Fail('no_assistant_in_window');", NOOP)],
    tests: [T_CS],
    expectRed: ['窗口内没有 assistant 行', '<synthetic>'],
    mustKill: ['窗口内没有 assistant 行'],
  },
  {
    id: 'reader_uuid_dir_link_followed',
    clause: '<uuid> 目录是符号链接时仍读它下面的 subagents',
    edits: [
      swap(
        HR,
        'if (uuidDir !== null && (uuidDir.isSymbolicLink() || !uuidDir.isDirectory())) {',
        OFF,
      ),
    ],
    tests: [T_CS],
    expectRed: ['符号链接:会话根 / 项目目录 / 会话文件 / subagents 目录都不跟随'],
    mustKill: ['符号链接:会话根 / 项目目录 / 会话文件 / subagents 目录都不跟随'],
  },
  {
    id: 'reader_terminated_bad_tail_ignored',
    clause: '已换行终止的坏尾行也被当作活文件的半行忽略',
    edits: [
      swap(
        HR,
        "if (badPending && (await endsWithNewlineOrFail(file))) throw new Fail('bad_line');",
        NOOP,
      ),
    ],
    tests: [T_CS],
    expectRed: ['活文件:最后一行是写了一半的'],
    mustKill: ['活文件:最后一行是写了一半的'],
  },
  {
    id: 'discover_prefix_run_id_matches',
    clause: '回填定位按子串匹配 run id(更长 id 的前缀也算命中)',
    edits: [swap(HR, 'run=${escapeRe(id)}${tail}', 'run=${escapeRe(id)}')],
    tests: [T_CS],
    expectRed: ['run id 按完整 token 比较'],
    mustKill: ['run id 按完整 token 比较'],
  },
  {
    id: 'discover_foreign_session_line_counts',
    clause: '回填定位不核对命中行自己的 sessionId',
    edits: [swap(HR, "if (obj['sessionId'] !== c.session) return;", NOOP)],
    tests: [T_CS],
    expectRed: ['命中行自己的 sessionId'],
    mustKill: ['命中行自己的 sessionId'],
  },
  {
    id: 'ci_host_cross_field_unchecked',
    clause: 'CI 不核对 host_recorded 与 host_session 的会话 id 一致 / 窗口顺序',
    edits: [
      swap(
        PG,
        'if (!hs.success || !hr.success || hr.data.session_id !== hs.data.session_id) return true;',
        NOOP,
      ),
    ],
    tests: [T_PG],
    expectRed: ['结构非法'],
    mustKill: ['结构非法'],
  },
  {
    id: 'backfill_no_readback',
    clause: '回填写后不回读(落盘内容与预期不一致也算成功)',
    edits: [
      swap(
        SVC,
        "if ((await readRegular(it.loaded.file, '提案文件')) !== serializeProposal(it.next)) {",
        OFF,
      ),
    ],
    tests: [T_RH],
    expectRed: ['写后回读'],
    mustKill: ['写后回读'],
  },
  // ---- ingest 落盘 / 回填 ----
  {
    id: 'ingest_agent_unchecked',
    clause: '--agent 不是 claude 也读 Claude 会话(环境里的残留会话 id 给别的 agent 背书)',
    edits: [
      swap(
        ING,
        "const hostSessionId = agent === 'claude' ? deps.host?.sessionId() : undefined;",
        'const hostSessionId = deps.host?.sessionId();',
      ),
    ],
    tests: [T_IN],
    expectRed: ['--agent 不是 claude'],
    mustKill: ['--agent 不是 claude'],
  },
  {
    id: 'ingest_window_open',
    clause: '读取窗口起点退化为 0(digest 之前的行也计入)',
    edits: [
      swap(
        ING,
        'const hostFromMs = Date.parse(record.created_at) - HOST_WINDOW_SLACK_MS;',
        'const hostFromMs = 0;',
      ),
    ],
    tests: [T_IN],
    expectRed: ['digest 之前的行', '窗口 = digest 前 1 分钟'],
    mustKill: ['digest 之前的行'],
  },
  {
    id: 'backfill_confirmed_overwritten',
    clause: '回填也处理已有人工确认的存量提案',
    edits: [
      swap(SVC, "if (p.reflector.confirmed !== undefined) return skip('has_confirmed');", NOOP),
    ],
    tests: [T_RH],
    expectRed: ['已有 reflector.confirmed'],
    mustKill: ['已有 reflector.confirmed'],
  },
  {
    id: 'backfill_lock_not_asserted',
    clause: '写入前不再确认仍持有 rsi 锁',
    edits: [swap(SVC, 'await s.assertHeld();', NOOP)],
    tests: [T_RH],
    expectRed: ['--write:取锁'],
    mustKill: ['--write:取锁'],
  },
  // ---- CI 结构校验 ----
  {
    id: 'ci_host_session_shape_unchecked',
    clause: 'CI 不校验 host_session 的结构',
    edits: [
      swap(
        PG,
        "if ('host_session' in r && !HostSessionSchema.safeParse(r['host_session']).success) return true;",
        NOOP,
      ),
    ],
    tests: [T_PG],
    expectRed: ['结构非法', '仅带 host_session 指针'],
    mustKill: ['仅带 host_session 指针'],
  },
  {
    id: 'ci_host_on_spawned_accepted',
    clause: 'CI 接受 spawned 提案上的 host_*',
    edits: [
      swap(
        PG,
        "'host_recorded' in r)) {\n    if (r['provenance'] !== 'session_declared') return true;",
        "'host_recorded' in r)) {\n    void 0;",
      ),
    ],
    tests: [T_PG],
    expectRed: ['出现在 spawned / 缺省 provenance'],
    mustKill: ['出现在 spawned / 缺省 provenance'],
  },
  // ---- 会话绑定(W0-37 第 3 条:环境变量只是线索,会话里须有宿主写的、含 digest id / run id 的工具结果) ----
  {
    id: 'anchor_check_removed',
    clause: '读取器不再要求绑定(指向任意会话都读模型)',
    edits: [swap(HR, "if (!anchored) throw new Fail('anchor_not_found');", NOOP)],
    tests: [T_CS, T_RD],
    expectRed: [
      '指向别的会话',
      '正向对照:窗口内有宿主写的',
      'assistant 自己写的文本',
      '非 tool_result 的文本块',
      '命中行在锚点窗口外',
      'digest id 按完整 token 比较',
      'run_id 锚点',
      '被指向窗口内全是 openai 模型的并发会话',
      'assistant 自己在文本 / tool_use 输入里写 digest id 不算',
      '窗口内没有含 digest id 的宿主行',
    ],
    mustKill: ['指向别的会话', '被指向窗口内全是 openai 模型的并发会话'],
  },
  {
    id: 'anchor_assistant_text_counted',
    clause: 'assistant 文本 / user 文本块里的 id 也算绑定(不限定 user 行、对整行结构做匹配)',
    edits: [
      swap(
        HR,
        "if (obj !== undefined && obj['type'] === 'user' && !anchored) {",
        'if (obj !== undefined && !anchored) {',
      ),
      swap(
        HR,
        'toolResultTexts(content).some(hasAnchor)',
        "hasAnchor(JSON.stringify(obj['message']))",
      ),
    ],
    tests: [T_CS, T_RD],
    expectRed: [
      'assistant 自己写的文本',
      '非 tool_result 的文本块',
      'assistant 自己在文本 / tool_use 输入里写 digest id 不算',
    ],
    mustKill: ['assistant 自己写的文本', 'assistant 自己在文本 / tool_use 输入里写 digest id 不算'],
  },
  {
    id: 'anchor_row_type_ignored',
    clause: '不限定 user 行:attachment / api-request-blob 等行里的 tool_result 也算绑定',
    edits: [
      swap(
        HR,
        "if (obj !== undefined && obj['type'] === 'user' && !anchored) {",
        'if (obj !== undefined && !anchored) {',
      ),
    ],
    tests: [T_CS],
    expectRed: ['attachment 行、api-request-blob 行'],
    mustKill: ['attachment 行、api-request-blob 行'],
  },
  {
    id: 'anchor_nontext_block_counted',
    clause: 'tool_result 内容数组里非 text 块的 text 字段也算',
    edits: [
      swap(
        HR,
        "if (isObj(x) && x['type'] === 'text' && typeof x['text'] === 'string')",
        "if (isObj(x) && typeof x['text'] === 'string')",
      ),
    ],
    tests: [T_CS],
    expectRed: ['非 text 块含 digest id'],
    mustKill: ['非 text 块含 digest id'],
  },
  {
    id: 'anchor_window_ignored',
    clause: '锚点窗口被忽略(窗口外很久以前的工具结果也算绑定)',
    edits: [swap(HR, 'ats >= aw.fromMs &&', 'true &&'), swap(HR, 'ats <= aw.toMs &&', 'true &&')],
    tests: [T_CS, T_RD],
    expectRed: [
      '命中行在锚点窗口外',
      '锚点窗口与模型窗口各自独立',
      '窗口内没有含 digest id 的宿主行',
    ],
    mustKill: ['命中行在锚点窗口外'],
  },
  {
    id: 'anchor_session_unchecked',
    clause: '命中行自己的 sessionId 不核对(拼进来的别会话的行也算绑定)',
    edits: [swap(HR, "obj['sessionId'] === uuid &&", 'true &&')],
    tests: [T_CS, T_RD],
    expectRed: ['命中行自己的 sessionId 不是被读会话', '窗口内没有含 digest id 的宿主行'],
    mustKill: ['命中行自己的 sessionId 不是被读会话'],
  },
  {
    id: 'anchor_prefix_matches',
    clause: 'digest id 按子串匹配(更长的 id 的前缀也算命中)',
    edits: [
      swap(
        HR,
        'new RegExp(`(?<![A-Za-z0-9._-])${escapeRe(id)}${tail}`)',
        'new RegExp(`${escapeRe(id)}`)',
      ),
    ],
    tests: [T_CS],
    expectRed: ['digest id 按完整 token 比较'],
    mustKill: ['digest id 按完整 token 比较'],
  },
  {
    id: 'anchor_id_shape_unchecked',
    clause: '锚点 id 形状不校验(空串 / 带空白的值进正则,空串匹配一切)',
    edits: [swap(HR, 'if (!ANCHOR_ID_RE.test(id)) return undefined;', NOOP)],
    tests: [T_CS],
    expectRed: ['id 形状不对'],
    mustKill: ['id 形状不对'],
  },
  {
    id: 'ingest_anchor_wrong_id',
    clause: 'ingest 的绑定锚点不是本次 digest id',
    edits: [swap(ING, 'id: record.digest_id,', "id: 'd_0000000000000000',")],
    tests: [T_IN],
    expectRed: ['host_recorded;厂商证据 host_recorded / anthropic'],
    mustKill: ['host_recorded;厂商证据 host_recorded / anthropic'],
  },
  {
    id: 'backfill_anchor_window_is_model_window',
    clause: '回填的锚点窗口用成取样窗口(ingest 的输出晚于取样窗口,绑定永远找不到或窗口不对)',
    edits: [
      swap(
        SVC,
        "anchor: { kind: 'run_id', id: p.reflector.run_id, window: anchorWindow },",
        "anchor: { kind: 'run_id', id: p.reflector.run_id, window },",
      ),
    ],
    tests: [T_RH],
    expectRed: ['干跑:定位 + 读模型', '提案自带 host_session 指针'],
    mustKill: ['提案自带 host_session 指针'],
  },
  {
    id: 'backfill_unparsable_run_still_read',
    clause: 'run_id 读不出时间戳(没有锚点窗口)也照读 / 照定位',
    edits: [swap(SVC, "if (t === undefined) return skip('run_id_unparsable');", NOOP)],
    tests: [T_RH],
    expectRed: ['指针路径 run_id 读不出时间戳', 'run_id 读不出时间戳(如 run-0001)'],
    mustKill: ['指针路径 run_id 读不出时间戳'],
  },
];

/** 变异整表执行后由主代理回填(本块不执行变异) */
export const V1_JV1_RESULTS: readonly V1JV1Result[] = [
  {
    id: 'retired_gate_removed',
    failed: 5,
    skipped: 0,
    killedBy: [
      'JV-1 人工键入厂商的写入停用 --ingest --write 恒拒:退出 2 manual_vendor_retired;不开终端、不读 stdin、暂存区字节不变;同一 payload 干跑仍通过',
      'JV-1 人工键入厂商的写入停用 --confirm-reflector --write 恒拒:不开终端,反思器侧不再有任何键入提示,提案字节不变',
      'JV-1 人工键入厂商的写入停用 参数错误的优先级不变(write_required / mode_conflict 先于停用码);--replace --write 同样停用',
      'JV-1 人工键入厂商的写入停用 生产出口:导出的 command 与 cli 路由都停用(无法经任何入口再写)',
      'JV-1 人工键入厂商的写入停用 legacyTtyWrite 只在 judge-ingest.ts 里出现,src/ 的其它文件(含 cli.ts)不得设置它',
    ],
    restored: true,
  },
  {
    id: 'retired_default_open',
    failed: 5,
    skipped: 0,
    killedBy: [
      'JV-1 人工键入厂商的写入停用 --ingest --write 恒拒:退出 2 manual_vendor_retired;不开终端、不读 stdin、暂存区字节不变;同一 payload 干跑仍通过',
      'JV-1 人工键入厂商的写入停用 --confirm-reflector --write 恒拒:不开终端,反思器侧不再有任何键入提示,提案字节不变',
      'JV-1 人工键入厂商的写入停用 参数错误的优先级不变(write_required / mode_conflict 先于停用码);--replace --write 同样停用',
      'JV-1 人工键入厂商的写入停用 生产出口:导出的 command 与 cli 路由都停用(无法经任何入口再写)',
      'JV-1 人工键入厂商的写入停用 legacyTtyWrite 只在 judge-ingest.ts 里出现,src/ 的其它文件(含 cli.ts)不得设置它',
    ],
    restored: true,
  },
  {
    id: 'retired_only_ingest',
    failed: 2,
    skipped: 0,
    killedBy: [
      'JV-1 人工键入厂商的写入停用 --confirm-reflector --write 恒拒:不开终端,反思器侧不再有任何键入提示,提案字节不变',
      'JV-1 人工键入厂商的写入停用 生产出口:导出的 command 与 cli 路由都停用(无法经任何入口再写)',
    ],
    restored: true,
  },
  {
    id: 'retired_code_not_stable',
    failed: 4,
    skipped: 0,
    killedBy: [
      'JV-1 人工键入厂商的写入停用 --ingest --write 恒拒:退出 2 manual_vendor_retired;不开终端、不读 stdin、暂存区字节不变;同一 payload 干跑仍通过',
      'JV-1 人工键入厂商的写入停用 --confirm-reflector --write 恒拒:不开终端,反思器侧不再有任何键入提示,提案字节不变',
      'JV-1 人工键入厂商的写入停用 参数错误的优先级不变(write_required / mode_conflict 先于停用码);--replace --write 同样停用',
      'JV-1 人工键入厂商的写入停用 生产出口:导出的 command 与 cli 路由都停用(无法经任何入口再写)',
    ],
    restored: true,
  },
  {
    id: 'legacy_flag_leaks',
    failed: 1,
    skipped: 0,
    killedBy: [
      'JV-1 人工键入厂商的写入停用 legacyTtyWrite 只在 judge-ingest.ts 里出现,src/ 的其它文件(含 cli.ts)不得设置它',
    ],
    restored: true,
  },
  {
    id: 'reflector_self_report_trusted',
    failed: 2,
    skipped: 0,
    killedBy: [
      'JV-1 会话自报厂商与实际模型不符 → 以实际模型为准 反思器自报 vendor=anthropic 但调用的模型是 gpt:不得当作可证明(REFLECTOR_VENDOR_MISMATCH),与 openai 裁判配对也不放行',
      'JV-1 同厂商与 unknown 不放行 评审模型 unknown(无法归族)→ 不放行;反思器模型 unknown 同理',
    ],
    restored: true,
  },
  {
    id: 'judge_self_report_trusted',
    failed: 3,
    skipped: 0,
    killedBy: [
      'JV-1 会话自报厂商与实际模型不符 → 以实际模型为准 裁判记录自报 vendor=openai 但最后一跳实际模型是 claude:JUDGE_VENDOR_UNPROVEN,tier none',
      'JV-1 同厂商与 unknown 不放行 评审模型 unknown(无法归族)→ 不放行;反思器模型 unknown 同理',
      'JV-1 同厂商与 unknown 不放行 personal 层判官信号:最后一跳模型 unknown 的 spawned 裁决 → not_verified(不作信号);相符的同一夹具给出信号',
    ],
    restored: true,
  },
  {
    id: 'same_family_passes',
    failed: 1,
    skipped: 0,
    killedBy: [
      'JV-1 同厂商与 unknown 不放行 提案与评审的实际模型同族(都是 claude)→ VENDOR_NOT_CROSS,不放行',
    ],
    restored: true,
  },
  {
    id: 'session_hop_usable',
    failed: 1,
    skipped: 0,
    killedBy: [
      'JV-1 会话自报的提案没有 kit 实际调用的模型 → 无来源即 none,不再有键入出口 session_declared 无确认:反思器侧 none + REFLECTOR_SESSION_DECLARED;judge --run-llm 的逐跳判定 usable=false(不论 backend 自报什么)',
    ],
    restored: true,
  },
  {
    id: 'legacy_confirmed_unreadable',
    failed: 1,
    skipped: 0,
    killedBy: [
      'JV-1 会话自报的提案没有 kit 实际调用的模型 → 无来源即 none,不再有键入出口 存量记录兼容(只读):R20-18 已写入的有效 reflector.confirmed 仍按原口径解析为 self_confirmed;JV-1 不新写、也不因此放宽任何新记录',
    ],
    restored: true,
  },
  {
    id: 'host_vendor_not_rederived',
    failed: 4,
    skipped: 0,
    killedBy: [
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID 记录的厂商与模型不符(自称 openai 但模型是 claude)→ 无效',
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID 模型推不出(unknown)或属于覆盖层追加的族 → 无效;混合厂商的模型集合 → 无效',
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID 有效 confirmed + 无效 host_recorded:不回退到 confirmed(记录被动过 = 整体 none);两者都有效时宿主记录优先',
      'JV-1 CI(judgeChecks)与本地(checkC5)同口径;标签诚实 有效记录:本地与 CI 都放行,CI 不发 REFLECTOR_UNVERIFIABLE(压制);无效记录:两边都红,CI 码有映射',
    ],
    restored: true,
  },
  {
    id: 'host_binding_unchecked',
    failed: 2,
    skipped: 0,
    killedBy: [
      'JV-1 宿主记录的层级与放行 宿主记录的模型与 agent 自报不符 → 以宿主为准(自报的 vendor / model / backend 一概不作依据)',
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID binding 被改 / 记录被搬到别的提案或 run 上 → 无效',
    ],
    restored: true,
  },
  {
    id: 'host_session_pointer_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID host_session 缺失 / 与 host_recorded 不是同一会话 → 无效(不过 schema 构造的手改记录)',
    ],
    restored: true,
  },
  {
    id: 'host_invalid_accepted',
    failed: 7,
    skipped: 0,
    killedBy: [
      'JV-1 宿主记录的层级与放行 宿主记录的模型与 agent 自报不符 → 以宿主为准(自报的 vendor / model / backend 一概不作依据)',
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID binding 被改 / 记录被搬到别的提案或 run 上 → 无效',
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID 记录的厂商与模型不符(自称 openai 但模型是 claude)→ 无效',
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID 模型推不出(unknown)或属于覆盖层追加的族 → 无效;混合厂商的模型集合 → 无效',
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID host_session 缺失 / 与 host_recorded 不是同一会话 → 无效(不过 schema 构造的手改记录)',
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID 有效 confirmed + 无效 host_recorded:不回退到 confirmed(记录被动过 = 整体 none);两者都有效时宿主记录优先',
      'JV-1 CI(judgeChecks)与本地(checkC5)同口径;标签诚实 有效记录:本地与 CI 都放行,CI 不发 REFLECTOR_UNVERIFIABLE(压制);无效记录:两边都红,CI 码有映射',
    ],
    restored: true,
  },
  {
    id: 'host_mixed_vendor_passes',
    failed: 2,
    skipped: 0,
    killedBy: [
      'vendorOfHostModels:宿主给的模型集合 → 厂商(只看模型族) 单模型 / 同厂商多模型 → 该厂商;混合 / unknown / 空 / 过多 / 不合规 → 不成立',
      'ingest 记录宿主会话 读不出 / 推不出 → 只留指针,ingest 仍成功,证据 none(读取失败、混合厂商、unknown 模型、抛错)',
    ],
    restored: true,
  },
  {
    id: 'host_unknown_vendor_passes',
    failed: 2,
    skipped: 0,
    killedBy: [
      'vendorOfHostModels:宿主给的模型集合 → 厂商(只看模型族) 单模型 / 同厂商多模型 → 该厂商;混合 / unknown / 空 / 过多 / 不合规 → 不成立',
      'ingest 记录宿主会话 读不出 / 推不出 → 只留指针,ingest 仍成功,证据 none(读取失败、混合厂商、unknown 模型、抛错)',
    ],
    restored: true,
  },
  {
    id: 'host_binding_covers_host_fields',
    failed: 2,
    skipped: 0,
    killedBy: [
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID 有效 confirmed + 无效 host_recorded:不回退到 confirmed(记录被动过 = 整体 none);两者都有效时宿主记录优先',
      'JV-1 无效的宿主记录 → none + REFLECTOR_HOST_RECORD_INVALID 存量确认不受影响:给已确认提案补写 host_session 指针后,confirmed 的绑定仍有效(host_* 不进它的哈希)',
    ],
    restored: true,
  },
  {
    id: 'reader_non_assistant_counted',
    failed: 2,
    skipped: 0,
    killedBy: [
      '读取:只认宿主写的 assistant message.model agent 输出文本里的 "model":"…" 不是证据;user 行里的 model 字段也不算',
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) user 行里非 tool_result 的文本块、attachment 行、api-request-blob 行、非 text 块含 digest id 都不算',
    ],
    restored: true,
  },
  {
    id: 'reader_user_model_counted',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:只认宿主写的 assistant message.model agent 输出文本里的 "model":"…" 不是证据;user 行里的 model 字段也不算',
    ],
    restored: true,
  },
  {
    id: 'reader_synthetic_counted',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:只认宿主写的 assistant message.model 宿主给 API 报错行写的 <synthetic> 不是模型输出:跳过;只剩它 → no_assistant_in_window',
    ],
    restored: true,
  },
  {
    id: 'reader_window_ignored',
    failed: 3,
    skipped: 0,
    killedBy: [
      '读取:只认宿主写的 assistant message.model 窗口内单一模型 → ok;窗口外的行(哪怕模型不同)不参与',
      '读取:只认宿主写的 assistant message.model 窗口内没有 assistant 行 → no_assistant_in_window(空集不是「单一模型」)',
      '读取:只认宿主写的 assistant message.model 窗口内行的 sessionId 与请求不符 → session_mismatch;窗口外的不符不管(分叉 / 续写的会话)',
    ],
    restored: true,
  },
  {
    id: 'reader_session_mismatch_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:只认宿主写的 assistant message.model 窗口内行的 sessionId 与请求不符 → session_mismatch;窗口外的不符不管(分叉 / 续写的会话)',
    ],
    restored: true,
  },
  {
    id: 'reader_ambiguous_first_wins',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:定位与边界(fail-closed) 同一会话 id 出现在两个项目目录 → ambiguous_session;一个 → ok',
    ],
    restored: true,
  },
  {
    id: 'reader_empty_window_ok',
    failed: 2,
    skipped: 0,
    killedBy: [
      '读取:只认宿主写的 assistant message.model 宿主给 API 报错行写的 <synthetic> 不是模型输出:跳过;只剩它 → no_assistant_in_window',
      '读取:只认宿主写的 assistant message.model 窗口内没有 assistant 行 → no_assistant_in_window(空集不是「单一模型」)',
    ],
    restored: true,
  },
  {
    id: 'reader_uuid_dir_link_followed',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:定位与边界(fail-closed) 符号链接:会话根 / 项目目录 / 会话文件 / subagents 目录都不跟随',
    ],
    restored: true,
  },
  {
    id: 'reader_terminated_bad_tail_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:只认宿主写的 assistant message.model 活文件:最后一行是写了一半的 → 忽略;坏行后面还有行 → bad_line;缺时间戳 → bad_line',
    ],
    restored: true,
  },
  {
    id: 'discover_prefix_run_id_matches',
    failed: 1,
    skipped: 0,
    killedBy: [
      '回填定位:按 run_id 找唯一会话(只是定位,不是厂商证据) run id 按完整 token 比较:只有更长 id 的前缀命中 → not_found;真命中 + 另一会话里的更长 id → 唯一',
    ],
    restored: true,
  },
  {
    id: 'discover_foreign_session_line_counts',
    failed: 1,
    skipped: 0,
    killedBy: [
      '回填定位:按 run_id 找唯一会话(只是定位,不是厂商证据) 命中行自己的 sessionId 与所在文件的会话不一致 → 不算命中',
    ],
    restored: true,
  },
  {
    id: 'ci_host_cross_field_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      'JV-1 宿主记录的 CI 结构校验 结构非法(多余键 / 会话 id 形状不对 / 坏 binding / 缺 models)→ CONFIRM_INVALID',
    ],
    restored: true,
  },
  {
    id: 'backfill_no_readback',
    failed: 1,
    skipped: 0,
    killedBy: [
      '写后回读 落盘内容与预期序列化不一致(存储层写歪了)→ 不算写成功:failure=state_invalid,written=0',
    ],
    restored: true,
  },
  {
    id: 'ingest_agent_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      'ingest 记录宿主会话 --agent 不是 claude(codex)→ 不读宿主文件,不写 host_*(环境里残留的 Claude 会话 id 不能给别的 agent 背书)',
    ],
    restored: true,
  },
  {
    id: 'ingest_window_open',
    failed: 2,
    skipped: 0,
    killedBy: [
      'ingest 记录宿主会话 claude + 合法会话 id + 读到单一模型 → host_session 指针 + host_recorded;厂商证据 host_recorded / anthropic;窗口 = digest 前 1 分钟 .. 现在',
      'ingest 记录宿主会话 digest 之前的行(别的模型)不进窗口:窗口起点 = digest 签发时间 − 1 分钟,不是 0',
    ],
    restored: true,
  },
  {
    id: 'backfill_confirmed_overwritten',
    failed: 1,
    skipped: 0,
    killedBy: [
      '回填:指针重读 / 跳过规则 已有 reflector.confirmed(存量人工确认)→ skipped,不碰;spawned 提案 → skipped;proposal 过滤只处理指定的',
    ],
    restored: true,
  },
  {
    id: 'backfill_lock_not_asserted',
    failed: 1,
    skipped: 0,
    killedBy: [
      '回填:无指针的存量提案按 run_id 定位唯一会话 --write:取锁、逐条原子写;只多出 reflector.host_session / host_recorded;证据层级变 host_recorded;已有 judge 等其余字段原样',
    ],
    restored: true,
  },
  {
    id: 'ci_host_session_shape_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      'JV-1 宿主记录的 CI 结构校验 仅带 host_session 指针(无 host_recorded)的 session_declared:合法放行;结构非法 / 窗口倒置 → CONFIRM_INVALID',
    ],
    restored: true,
  },
  {
    id: 'ci_host_on_spawned_accepted',
    failed: 1,
    skipped: 0,
    killedBy: [
      'JV-1 宿主记录的 CI 结构校验 host_session / host_recorded 出现在 spawned / 缺省 provenance 的提案上 → CONFIRM_INVALID',
    ],
    restored: true,
  },
  {
    id: 'anchor_check_removed',
    failed: 10,
    skipped: 0,
    killedBy: [
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) 正向对照:窗口内有宿主写的 tool_result 含 digest id → ok;同一会话去掉它 → anchor_not_found',
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) 指向别的会话(该会话里没有这个 digest id)→ anchor_not_found,哪怕它窗口内有 assistant 行',
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) assistant 自己写的文本 / tool_use 输入里的 digest id 不算(那是模型写的,不是宿主的工具结果)',
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) user 行里非 tool_result 的文本块、attachment 行、api-request-blob 行、非 text 块含 digest id 都不算',
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) 命中行在锚点窗口外 → 不算;命中行自己的 sessionId 不是被读会话 → 不算(拼接进来的别会话的行)',
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) digest id 按完整 token 比较:更长的 id 不是命中;子代理转录里的命中归到主会话',
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) run_id 锚点:run=<id> 或 "run_id":"<id>" 的工具结果;锚点窗口与模型窗口各自独立;id 形状不对 → anchor_not_found',
      'JV-1 会话指针被指向别的会话:实证 指针被指向窗口内全是 openai 模型的并发会话(它没见过这个 digest id)→ none:anthropic 裁判不会被算成跨厂商',
      'JV-1 会话指针被指向别的会话:实证 assistant 自己在文本 / tool_use 输入里写 digest id 不算:被指向的会话里只有 assistant 写的 → none',
      'JV-1 会话指针被指向别的会话:实证 窗口内没有含 digest id 的宿主行(行在窗口外 / 行自己的 sessionId 不是该会话)→ none',
    ],
    restored: true,
  },
  {
    id: 'anchor_assistant_text_counted',
    failed: 3,
    skipped: 0,
    killedBy: [
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) assistant 自己写的文本 / tool_use 输入里的 digest id 不算(那是模型写的,不是宿主的工具结果)',
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) user 行里非 tool_result 的文本块、attachment 行、api-request-blob 行、非 text 块含 digest id 都不算',
      'JV-1 会话指针被指向别的会话:实证 assistant 自己在文本 / tool_use 输入里写 digest id 不算:被指向的会话里只有 assistant 写的 → none',
    ],
    restored: true,
  },
  {
    id: 'anchor_row_type_ignored',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) user 行里非 tool_result 的文本块、attachment 行、api-request-blob 行、非 text 块含 digest id 都不算',
    ],
    restored: true,
  },
  {
    id: 'anchor_nontext_block_counted',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) user 行里非 tool_result 的文本块、attachment 行、api-request-blob 行、非 text 块含 digest id 都不算',
    ],
    restored: true,
  },
  {
    id: 'anchor_window_ignored',
    failed: 3,
    skipped: 0,
    killedBy: [
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) 命中行在锚点窗口外 → 不算;命中行自己的 sessionId 不是被读会话 → 不算(拼接进来的别会话的行)',
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) run_id 锚点:run=<id> 或 "run_id":"<id>" 的工具结果;锚点窗口与模型窗口各自独立;id 形状不对 → anchor_not_found',
      'JV-1 会话指针被指向别的会话:实证 窗口内没有含 digest id 的宿主行(行在窗口外 / 行自己的 sessionId 不是该会话)→ none',
    ],
    restored: true,
  },
  {
    id: 'anchor_session_unchecked',
    failed: 2,
    skipped: 0,
    killedBy: [
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) 命中行在锚点窗口外 → 不算;命中行自己的 sessionId 不是被读会话 → 不算(拼接进来的别会话的行)',
      'JV-1 会话指针被指向别的会话:实证 窗口内没有含 digest id 的宿主行(行在窗口外 / 行自己的 sessionId 不是该会话)→ none',
    ],
    restored: true,
  },
  {
    id: 'anchor_prefix_matches',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) digest id 按完整 token 比较:更长的 id 不是命中;子代理转录里的命中归到主会话',
    ],
    restored: true,
  },
  {
    id: 'anchor_id_shape_unchecked',
    failed: 1,
    skipped: 0,
    killedBy: [
      '读取:会话绑定(环境变量只是线索,会话里必须有宿主写的、含 digest id 的工具结果) run_id 锚点:run=<id> 或 "run_id":"<id>" 的工具结果;锚点窗口与模型窗口各自独立;id 形状不对 → anchor_not_found',
    ],
    restored: true,
  },
  {
    id: 'ingest_anchor_wrong_id',
    failed: 1,
    skipped: 0,
    killedBy: [
      'ingest 记录宿主会话 claude + 合法会话 id + 读到单一模型 → host_session 指针 + host_recorded;厂商证据 host_recorded / anthropic;窗口 = digest 前 1 分钟 .. 现在',
    ],
    restored: true,
  },
  {
    id: 'backfill_anchor_window_is_model_window',
    failed: 2,
    skipped: 0,
    killedBy: [
      '回填:无指针的存量提案按 run_id 定位唯一会话 干跑:定位 + 读模型 + 推厂商 → would_record;不取锁、不写文件;窗口 = run 时间戳之前 15 分钟(定位窗口 = 之后 10 分钟)',
      '回填:指针重读 / 跳过规则 提案自带 host_session 指针:按它的会话与窗口重读,不再定位',
    ],
    restored: true,
  },
  {
    id: 'backfill_unparsable_run_still_read',
    failed: 2,
    skipped: 0,
    killedBy: [
      '回填:无指针的存量提案按 run_id 定位唯一会话 run_id 读不出时间戳(如 run-0001)→ skipped,不去定位',
      '回填:指针重读 / 跳过规则 指针路径 run_id 读不出时间戳 → skipped(没有锚点窗口就不读)',
    ],
    restored: true,
  },
];
