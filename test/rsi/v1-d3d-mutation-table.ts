/**
 * §21 V1 D3d 必杀变异(S3 / claim / 读口 / 生产事实适配器 / 创建审计混批 / ED1 / 追加义务;W0-40)。
 * 执行方式同 D3c(`v1-d3c-mutation-table.ts`):验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**,prettier 之后的文本)→ 跑 `tests` →
 * 失败集合非空、全部命中 `expectRed`、`mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。`expectRed` 是测试名里的字面子串。
 * 结果由主代理执行变异后回填 `V1_D3D_RESULTS`(D3d 实装块不执行变异,故留空)。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1D3DMutation {
  id: string;
  /** 契约条款 / 该不变量 */
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1D3DResult {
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

const SEGC = 'rsi/d3d/segc-readers.test.ts';
const PIT = 'rsi/d3d/pitfall-unwired.test.ts';
const F = 'src/rsi/personal/facts';
const GROWTH = 'src/rsi/assemble-growth.ts';
const OBL_AST = 'rsi/d3d/obligations-ast.test.ts';
const STORE = 'rsi/d3d/obligations-store.test.ts';
const ARCH_READ = 'test/rsi/d3d/read-path-arch.test.ts';

export const V1_D3D_MUTATIONS: readonly V1D3DMutation[] = [
  {
    id: 'audit_batch_mixed_check_removed',
    clause: 'W0-40 第 13 条⑨ / W0-35 残余:创建审计批内行必须同一候选,否则 audit_batch_mixed',
    edits: [
      swap(
        'src/rsi/store/creation-audit-sink.ts',
        'if (lines.some((l) => l.id !== head.id))',
        'if (false as boolean)',
      ),
    ],
    tests: ['rsi/d3c/creation-audit-sink.test.ts'],
    expectRed: ['audit_mixed_batch_refused'],
    mustKill: ['audit_mixed_batch_refused'],
  },
  {
    id: 'classifier_x_not_excluded',
    clause: 'W0-40 第 13 条①:X(命中排除)→ excluded=true',
    edits: [
      swap(
        `${F}/classifier-reader.ts`,
        "return { excluded: true, attribution: 'other' };",
        "return { excluded: false, attribution: 'other' };",
      ),
    ],
    tests: [SEGC],
    expectRed: ['P / X / U 映射'],
    mustKill: ['P / X / U 映射'],
  },
  {
    id: 'classifier_unknown_class_collecting',
    clause: 'W0-40 第 13 条①:P/X/U 以外的值抛,不当作任何一类',
    edits: [
      swap(
        `${F}/classifier-reader.ts`,
        "throw new ClassifierReadError('bad_class');",
        "return { excluded: false, attribution: 'collecting' };",
      ),
    ],
    tests: [SEGC],
    expectRed: ['classifier_unknown_class_throws'],
    mustKill: ['classifier_unknown_class_throws'],
  },
  {
    id: 'policy_enabled_ignores_status',
    clause: 'W0-40 第 13 条②:非 ok 配置 enabled 恒假',
    edits: [
      swap(`${F}/policy-reader.ts`, "enabled: a.status === 'ok' && a.enabled,", 'enabled: true,'),
    ],
    tests: [SEGC],
    // 同一变异的第二个杀手:enabled 假 / 未确认各自为假(首轮 d3d1-m1 实测:两条都红,expectRed 漏列第二条)
    // 第 7 轮 R8-4 新增 policy_flags_independent(合法配置下 enabled=false 的交叉格)也会红:只加不改
    expectRed: ['invalid / absent', 'enabled 假 / 未确认各自为假', 'policy_flags_independent'],
    mustKill: ['invalid / absent'],
  },
  {
    id: 'policy_config_valid_always_true',
    clause: 'W0-40 第 13 条②:config_valid = auto 解析为 ok',
    edits: [
      swap(`${F}/policy-reader.ts`, "config_valid: a.status === 'ok',", 'config_valid: true,'),
    ],
    tests: [SEGC],
    expectRed: ['invalid / absent'],
    mustKill: ['invalid / absent'],
  },
  {
    id: 'existing_duplicate_id_allowed',
    clause: 'W0-40 第 13 条③:同 id 重复抛',
    edits: [
      swap(
        `${F}/existing-collector.ts`,
        "if (seen.has(r.id)) throw new ExistingCollectError('duplicate_atom_id');",
        "if (false as boolean) throw new ExistingCollectError('duplicate_atom_id');",
      ),
    ],
    tests: [SEGC],
    expectRed: ['existing_duplicate_id_throws'],
    mustKill: ['existing_duplicate_id_throws'],
  },
  {
    id: 'existing_safety_inverted',
    clause: 'W0-40 第 13 条③:安全类 = strength=must',
    edits: [
      swap(
        `${F}/existing-collector.ts`,
        "if (r.strength === 'must') safety.add(r.id);",
        "if (r.strength !== 'must') safety.add(r.id);",
      ),
    ],
    tests: [SEGC],
    expectRed: ['枚举:安全类 = must'],
    mustKill: ['枚举:安全类 = must'],
  },
  {
    id: 'budget_paired_retirement_true',
    clause: 'W0-40 第 13 条④:pairedRetirement 恒假(V1 无配对退役)',
    edits: [swap(`${F}/budget-collector.ts`, 'pairedRetirement: false', 'pairedRetirement: true')],
    tests: [SEGC],
    expectRed: ['空家目录:used 全 0', '常驻占用逼近配额'],
    mustKill: ['空家目录:used 全 0'],
  },
  {
    id: 'budget_used_ignored',
    clause: 'W0-40 第 13 条④:used = 常驻自动原子占用',
    edits: [
      swap(
        `${F}/budget-collector.ts`,
        "used[r.category] += fixed.unit === 'lines' ? f.lines : f.bytes;",
        'used[r.category] += 0 * f.lines;',
      ),
    ],
    tests: [SEGC],
    expectRed: ['常驻自动原子按分类', '常驻占用逼近配额'],
    mustKill: ['常驻自动原子按分类'],
  },
  {
    id: 'budget_near_counts_as_ok',
    clause: 'W0-40 第 13 条④:renderLevelOk 要求各目标 level=ok',
    edits: [
      swap(
        `${F}/budget-collector.ts`,
        "QUOTA_REQUIRED_TARGETS.every((t) => lv.get(t) === 'ok')",
        "QUOTA_REQUIRED_TARGETS.every((t) => lv.get(t) !== 'over')",
      ),
    ],
    tests: [SEGC],
    expectRed: ['level 非 ok'],
    mustKill: ['level 非 ok'],
  },
  {
    id: 'replay_window_off_by_one',
    clause: 'W0-40 第 13 条⑤:近 30 个 UTC 日 = 今天及前 29 天',
    edits: [swap(`${F}/gate-context-reader.ts`, '(VIEW_LAST_DAYS - 1)', 'VIEW_LAST_DAYS')],
    tests: [SEGC],
    expectRed: [
      'replay_window_is_30_utc_days_inclusive_today',
      'replay:窗口起点传给观测端口',
      'replay_window_both_bounds',
      // 第 7 轮 R8-2:起点前 1ms 的会话进窗 → 命中数变 2
      'replay_window_bounds_apply_to_hits_too',
    ],
    mustKill: ['replay_window_is_30_utc_days_inclusive_today'],
  },
  {
    id: 'failure_trigger_hits_returns_zero',
    clause: 'W0-40 第 13 条⑦:failureTriggerHits 未接通 = 抛(pitfall 处 fail-closed)',
    edits: [swap(`${F}/gate-context-reader.ts`, 'throw new PitfallUnwiredError();', 'return 0;')],
    tests: [SEGC],
    expectRed: ['failureTriggerHits 恒抛'],
    mustKill: ['failureTriggerHits 恒抛'],
  },
  {
    id: 'g3_unwired_check_removed',
    clause: 'W0-40 第 14 条:G3 对 unwired 踩坑候选给确定性红 pitfall_unwired',
    edits: [
      swap(
        'src/rsi/personal/gates.ts',
        "if (hits === 'unwired') return red('pitfall_unwired');",
        "if (hits === 'unwired') return null;",
      ),
    ],
    tests: [PIT],
    // 去掉 G3 的 unwired 红后踩坑候选不再被拒,依赖该拒绝的两条「无墓碑 / 无冷却」用例随之红(首轮 d3d1-m1 实测):同一因果链,不是无关失败
    expectRed: [
      'pitfall_unwired_rejected_no_breaker',
      '踩坑候选 + unwired',
      'pitfall_unwired_rejection_writes_no_tombstone_no_cooldown',
      '生产落地路径(recoverTerminalEffects,assemble-growth 与 S1 同调)',
    ],
    mustKill: ['踩坑候选 + unwired'],
  },
  {
    id: 'unwired_rejection_writes_tombstone',
    clause: 'W0-40 第 14 条:pitfall_unwired 终态不写墓碑、不起冷却(能力缺口不是内容被否)',
    edits: [
      swap(
        'src/rsi/personal/terminal-effects.ts',
        'if (rejectedForUnwiredCapability(rec)) return out;',
        'if (false as boolean) return out;',
      ),
    ],
    tests: [PIT],
    expectRed: [
      'pitfall_unwired_rejection_writes_no_tombstone_no_cooldown',
      'terminalEffectsOf(恢复路径同源)',
      // 落地路径用例同样断言「pitfall_unwired 终态 → 报告全空」(首轮 d3d1-m1 实测:一并红)
      '生产落地路径(recoverTerminalEffects,assemble-growth 与 S1 同调)',
    ],
    mustKill: ['pitfall_unwired_rejection_writes_no_tombstone_no_cooldown'],
  },
  {
    id: 'unwired_exemption_covers_all_gate_reds',
    clause: 'W0-40 第 14 条:豁免只限 pitfall_unwired,其它闸红仍写墓碑',
    edits: [
      swap(
        'src/rsi/personal/terminal-effects.ts',
        'return entry?.reason !== undefined && NOT_CONTENT_REJECTION_REASONS.includes(entry.reason);',
        'return entry?.reason !== undefined;',
      ),
    ],
    tests: [PIT],
    // 豁免扩到所有闸红后,落地路径用例的「pitfall 无墓碑」也红(首轮 d3d1-m1 实测)
    expectRed: [
      '负向对照:别的闸红(g3_sessions)仍写墓碑',
      '生产落地路径(recoverTerminalEffects,assemble-growth 与 S1 同调)',
    ],
    mustKill: ['负向对照:别的闸红(g3_sessions)仍写墓碑'],
  },
  {
    id: 'provider_unwired_catch_removed',
    clause: 'W0-40 第 14 条:未接通 = unwired,不是读失败(不进 gate_internal)',
    edits: [
      swap(
        `${F}/facts-provider.ts`,
        'if (e instanceof PitfallUnwiredError) return',
        'if (false as boolean) return',
      ),
    ],
    tests: [PIT],
    expectRed: ['facts-provider:读口抛 PitfallUnwiredError'],
    mustKill: ['facts-provider:读口抛 PitfallUnwiredError'],
  },
  {
    id: 'provider_swallows_every_trigger_error_as_unwired',
    clause: 'W0-40 第 14 条:只有 PitfallUnwiredError 才记 unwired,其它读失败仍 null → internal',
    edits: [
      swap(
        `${F}/facts-provider.ts`,
        'if (e instanceof PitfallUnwiredError) return',
        'if (e instanceof Error) return',
      ),
    ],
    tests: [PIT],
    expectRed: ['读口抛别的错误 → 整体 null'],
    mustKill: ['读口抛别的错误 → 整体 null'],
  },
  {
    id: 'render_levels_keeps_foreign_agents',
    clause: 'W0-40 第 13 条④:renderLevels 只取 claude / pi / codex 三行',
    edits: [
      swap(
        `${F}/render-levels.ts`,
        'if (!REQUIRED.has(t.agent)) continue;',
        'if (false as boolean) continue;',
      ),
    ],
    tests: ['rsi/d3d/render-levels.test.ts'],
    expectRed: ['其它 agent 的行(kimi)被滤掉'],
    mustKill: ['其它 agent 的行(kimi)被滤掉'],
  },
  {
    id: 'pass2_non_boolean_accepted',
    clause: 'W0-40 第 13 条⑥:pass2 clean 非布尔抛',
    edits: [
      swap(
        `${F}/gate-context-reader.ts`,
        "if (typeof r?.clean !== 'boolean') throw new Error('pass2: clean not boolean');",
        "if (false as boolean) throw new Error('pass2: clean not boolean');",
      ),
    ],
    tests: [SEGC],
    expectRed: ['pass2Clean_non_boolean_throws'],
    mustKill: ['pass2Clean_non_boolean_throws'],
  },
  {
    id: 'entry_gen_missing_throws',
    clause: 'W0-40 第 13 条⑧:entry-gen.json 缺失 = 0',
    edits: [
      swap(
        'src/rsi/personal/read/entry-gen-read.ts',
        "if (r.kind === 'missing') return 0;",
        "if (r.kind === 'missing') throw new RsiFailClosedError('state_invalid');",
      ),
    ],
    tests: ['rsi/d3d/segc-entry-gen.test.ts'],
    expectRed: ['缺失 = 0;合法 = gen'],
    mustKill: ['缺失 = 0;合法 = gen'],
  },
  {
    id: 'entry_gen_invalid_as_zero',
    clause: 'W0-40 第 13 条⑧:不合规 = 抛,不当 0',
    edits: [
      swap(
        'src/rsi/personal/read/entry-gen-read.ts',
        "if (!p.success) throw new RsiFailClosedError('state_invalid');",
        'if (!p.success) return 0;',
      ),
    ],
    tests: ['rsi/d3d/segc-entry-gen.test.ts'],
    expectRed: ['entry_gen_invalid_throws'],
    mustKill: ['entry_gen_invalid_throws'],
  },

  {
    id: 'near_dropped_at_write_assembly_point',
    clause:
      'W0-40 第 10 条 / D3c 追加义务:命令路径的 legacyKeyedEffects 传 near(makeNearSourceFor)',
    edits: [
      swap(
        'src/rsi/assemble-write.ts',
        'near: makeNearSourceFor({',
        'unusedNear: makeNearSourceFor({',
      ),
    ],
    tests: [OBL_AST],
    expectRed: ['near_wired_both_assembly_points'],
    mustKill: ['near_wired_both_assembly_points'],
  },
  {
    id: 'near_dropped_at_personal_assembly_point',
    clause:
      'W0-40 第 10 条 / D3c 追加义务:worker 路径(assemble-personal)的 legacyKeyedEffects 传 near',
    edits: [
      swap(
        'src/rsi/assemble-personal.ts',
        'near: makeNearSourceFor({',
        'unusedNear: makeNearSourceFor({',
      ),
    ],
    tests: [OBL_AST],
    expectRed: ['near_wired_both_assembly_points'],
    mustKill: ['near_wired_both_assembly_points'],
  },
  {
    id: 'near_production_passes_algo_seam',
    clause: 'W0-40 第 10 条:生产装配点不传 algo(没有生产测试缝)',
    edits: [
      swap(
        'src/rsi/assemble-personal.ts',
        "gitDir: path.join(h.repoDir, '.git'),",
        "gitDir: path.join(h.repoDir, '.git'),\n        algo: undefined,",
      ),
    ],
    tests: [OBL_AST],
    expectRed: ['near_wired_both_assembly_points'],
    mustKill: ['near_wired_both_assembly_points'],
  },
  {
    id: 'near_producer_returns_empty',
    clause: 'D3c 追加义务:冻结后否决批次落地带真 near_fp(不是 [])',
    edits: [
      swap(
        'src/rsi/assemble-near.ts',
        'return makeNearFpProducer(key).compute(text);',
        'return [];',
      ),
    ],
    tests: [STORE],
    expectRed: ['veto_defers_then_lands_after_freeze_seam'],
    mustKill: ['veto_defers_then_lands_after_freeze_seam'],
  },
  {
    id: 'marks_store_drops_personal_lock',
    clause: 'W0-35 残余 ④:MarksStore 装配传 [rsi 锁, 个人锁] 两把',
    edits: [swap(GROWTH, 'held: [ctx.lock, held]', 'held: [ctx.lock]')],
    tests: [OBL_AST],
    expectRed: ['marks_store_assembled_with_both_locks'],
    mustKill: ['marks_store_assembled_with_both_locks'],
  },
  {
    id: 'step_deps_judge_missing',
    clause: 'W9b:S3 的 StepDeps 必传 judge',
    edits: [
      swap(
        GROWTH,
        'judge: ra.ports.s2.judge as JudgeStepHook,',
        'judge: undefined as unknown as JudgeStepHook,',
      ),
    ],
    tests: [OBL_AST],
    expectRed: ['step_deps_literal_has_judge'],
    mustKill: ['step_deps_literal_has_judge'],
  },
  {
    id: 's3_whole_step_wrapped_in_write_adapter',
    clause: 'W9b / W0-40 第 4 条:整个 runPersonalStep 不包 writeAdapter(判官自带一层,不嵌套)',
    edits: [
      swap(
        GROWTH,
        'const out = await runPersonalStep(stepDeps);',
        "const out = await round.writeAdapter('candidate_record', () => runPersonalStep(stepDeps))();",
      ),
    ],
    tests: [OBL_AST],
    expectRed: ['s3_judge_run_not_nested_in_any_write_adapter'],
    mustKill: ['s3_judge_run_not_nested_in_any_write_adapter'],
  },
  {
    id: 'g8_reader_skips_check_judge_growth',
    clause: 'W9b:G8 读端经 checkJudgeGrowth(槽)',
    edits: [
      swap(
        'src/rsi/personal/growth/readers.ts',
        'return checkJudgeGrowth(src.judge.slot, rec);',
        'return (() => ({ ok: true }) as never)();',
      ),
    ],
    tests: [OBL_AST],
    expectRed: ['g8_reader_uses_checkJudgeGrowth'],
    mustKill: ['g8_reader_uses_checkJudgeGrowth'],
  },
  {
    id: 'store_commit_shell_alters_spec',
    clause:
      'W0-40 第 4 条 / growth-sinks 层④:S3 的 store.commit 透传壳原样转发整份 spec(含 beforeRefUpdate)',
    edits: [
      swap(
        GROWTH,
        '(spec) => k.auth.commit(spec)',
        '(spec) => k.auth.commit({ ...spec, beforeRefUpdate: undefined })',
      ),
    ],
    tests: ['rsi/d1b2/growth-sinks-arch.test.ts'],
    // 同名扫描也红是因果内的:壳里的 commit 调用被改成「构造新 spec」后,写出口反查认不出原登记形状(第 2 轮 m3 offTarget 核因后登记)
    expectRed: ['S3 透传壳的形状与钩子数据流', '同名扫描与写出口覆盖扫描'],
    mustKill: ['S3 透传壳的形状与钩子数据流'],
  },
  {
    id: 'arch_inert_growth_chain_imported_by_command_path',
    clause: 'D3d 迁移:命令路径入口闭包不得含增长链(fp/exact-fp 只许经 worker 入口到达)',
    edits: [
      swap(
        'src/rsi/assemble-write.ts',
        "import { makeNearSourceFor } from './assemble-near.js';",
        "import { makeNearSourceFor } from './assemble-near.js';\nimport { makeFingerprint as __probeFp } from './personal/fp/exact-fp.js';\nexport const __probe = __probeFp;",
      ),
    ],
    tests: ['rsi/d1a/inert.test.ts'],
    // 同一处越界 import 同时使 ①a(只切两个导入根,assemble-write 仍到达 fp/)、①b、②'(扫描器见到非根源文件)变红
    expectRed: ['①a', '①b 不切装配根', "②'"],
    mustKill: ['①b 不切装配根'],
  },
  {
    id: 'arch_closure_growth_symbol_in_personal_assembly',
    clause:
      'D3d 迁移:切开增长装配根后,装配入口闭包仍无增影响符号(runPersonalStep 只许在增长装配根)',
    edits: [
      swap(
        'src/rsi/assemble-personal.ts',
        "import { openPersonalRepo, type PersonalLocks, type PersonalRepoDeps } from './personal/commit.js';",
        "import { openPersonalRepo, type PersonalLocks, type PersonalRepoDeps } from './personal/commit.js';\nimport { runPersonalStep as __rps } from './personal/candidate-step.js';\nexport const __rpsProbe = __rps;",
      ),
    ],
    tests: ['rsi/stage/c1b-closure.test.ts'],
    // 「全闭包调用点收敛」同红是因果内的:同一个 runPersonalStep 符号出现在非登记文件(第 2 轮 m3 offTarget 核因后登记)
    expectRed: ['装配入口的运行时闭包:无增影响符号', '全闭包(含增长装配根)的调用点收敛'],
    mustKill: ['装配入口的运行时闭包:无增影响符号'],
  },

  {
    id: 'claim_skips_veto_check',
    clause: 'W0-40 第 1 条:claim 内 evaluateGrowth 之后必须 checkGrowthVeto(外部否决 → stale)',
    edits: [
      swap(
        'src/rsi/personal/growth/claim.ts',
        'await checkGrowthVeto(verdict, d.round, gop, d.readers);',
        'await Promise.resolve();',
      ),
    ],
    tests: ['rsi/d3d/segb-claim.test.ts'],
    // 不做 checkGrowthVeto 时 pass 没有 `vetoClearAtGen`,`requireGrowth` 拒绝消费:放行用例的钩子调用同样红(首轮 d3d1-m2 实测;growth.ts PassRecord.vetoClearAtGen)
    expectRed: [
      '外部否决 → claim 拒绝 stale:vetoed',
      'candidate_create 放行:返回钩子,钩子调用成功',
    ],
    mustKill: ['外部否决 → claim 拒绝 stale:vetoed'],
  },
  {
    id: 'claim_hook_skips_require_growth',
    clause: 'W0-40 第 1 条:返回的钩子在提交点 requireGrowth(pass 当场消费;期间有被包装的写 → 拒)',
    edits: [
      swap(
        'src/rsi/personal/growth/claim.ts',
        'requireGrowth(verdict, d.round, gop);',
        'void verdict;',
      ),
    ],
    tests: ['rsi/d3d/segb-claim.test.ts'],
    expectRed: [
      'claim 与钩子之间有被包装的写 → 钩子 StaleGrowth 转成 BeforeRefUpdateDenied',
      '钩子再调 = BeforeRefUpdateDenied',
    ],
    mustKill: ['claim 与钩子之间有被包装的写 → 钩子 StaleGrowth 转成 BeforeRefUpdateDenied'],
  },
  {
    id: 'claim_stage_ops_includes_shadow_to_canary',
    clause:
      'W0-40 第 1 条:GrowthStage.ops 恰为 {bootstrap, candidate_create}(其余 op → growth_unwired)',
    edits: [
      swap(
        'src/rsi/personal/growth/claim.ts',
        "new Set(['bootstrap', 'candidate_create'] as const)",
        "new Set(['bootstrap', 'candidate_create', 'shadow_to_canary'] as never)",
      ),
    ],
    tests: ['rsi/d3d/segb-claim.test.ts'],
    expectRed: ['stage.ops 恰为'],
    mustKill: ['stage.ops 恰为'],
  },
  {
    id: 'claim_accepts_shadow_to_canary',
    clause: 'W0-40 第 1 条:shadow_to_canary / deploy_inject → growth_unwired(零读口调用)',
    edits: [
      swap(
        'src/rsi/personal/growth/claim.ts',
        "if (op !== 'candidate_create') return { ok: false, code: 'growth_unwired' };",
        "if (false as boolean) return { ok: false, code: 'growth_unwired' };",
      ),
    ],
    tests: ['rsi/d3d/segb-claim.test.ts'],
    expectRed: ['shadow_to_canary / deploy_inject → growth_unwired'],
    mustKill: ['shadow_to_canary / deploy_inject → growth_unwired'],
  },
  {
    id: 's3_runs_under_update_busy',
    clause: 'W0-40 第 2 条:S3 只在 growthAccessOf = open 时运行(update_busy / 忙 / 故障不运行)',
    edits: [
      swap(
        'src/rsi/personal/stage/personal-stage.ts',
        "growthAccessOf(open, { updateBusy: ctx.updateBusy, lockLost }).kind === 'open'",
        'true',
      ),
    ],
    tests: ['rsi/d3d/segb-stage.test.ts'],
    expectRed: ['update_busy → S3 不调用'],
    mustKill: ['update_busy → S3 不调用'],
  },
  {
    id: 's3_settle_after_growth_dropped',
    clause: 'W0-40 第 2 条 / 计划 §7 #4:S3 之后再调一次 settleSafety(S3 内脏写 → 本轮 unsettled)',
    edits: [
      swap(
        'src/rsi/personal/stage/personal-stage.ts',
        'if (!lockLost) await settleSafety(s3Ref.round, s3Ref.safety, s3Ref.budget);',
        '',
      ),
    ],
    tests: ['rsi/d3d/segb-stage.test.ts'],
    // 去掉 S3 之后的 settleSafety:「S3 内脏写、此前没扫过 → 扫尾恰一次并收敛」也红(首轮 d3d1-m2 实测:同一语句的两面)
    expectRed: [
      's3_judge_dirty_write_marks_round_unsettled',
      'S3 内脏写、此前没扫过 → 扫尾恰一次并收敛',
    ],
    mustKill: ['s3_judge_dirty_write_marks_round_unsettled'],
  },
  {
    id: 'ed1_judge_blocked_ignored',
    clause:
      'W0-40 第 11 条 E1-d:判官未放行 → green 不转移,候选停在 proposed(G8 读端不可用 = 不增影响)',
    edits: [
      swap(
        'src/rsi/personal/candidate-step.ts',
        "if (outcome.kind === 'green' && judgeBlocked.has(rec.id)) {",
        'if (false as boolean) {',
      ),
    ],
    tests: ['rsi/d3d/ed1-judge-blocked.test.ts'],
    expectRed: ['judge_blocked_candidate_stays_proposed_e2e'],
    mustKill: ['judge_blocked_candidate_stays_proposed_e2e'],
  },
  {
    id: 'ed1_umask_no_tighten_after_init',
    clause:
      'W0-34 × D3a / W0-40 第 11 条 E1-f:`git init` 之后收紧 `.git`;改写之后 `.git` 仍 0700(umask 022 下去掉收紧点① → 红)',
    edits: [
      swap(
        'src/rsi/personal/commit-journal.ts',
        '      await tightenGitDir(c); // 收紧点①:`git init` 之后、写 initialized 之前\n',
        '',
      ),
    ],
    tests: ['rsi/d3d/umask-purge-rewrite.test.ts'],
    // 去掉收紧点①:终态不变(收紧点③的体检在 initialized 之后仍会收紧),所以只能在「写 initialized journal」的步骤点观察到 0755:
    // 第 5 轮订正(原 expectRed 指向终态断言,该断言对此变异恒绿);见 umask-purge-rewrite.test.ts git_dir_0700_at_initialized_journal
    expectRed: ['git_dir_0700_at_initialized_journal'],
    mustKill: ['git_dir_0700_at_initialized_journal'],
  },
  {
    id: 'prepare_strict_lint_dropped',
    clause:
      '验收评审高 1:RSI 读边界对 lintRepo 自身的 error fail-closed(strictLint → failure=lint)',
    edits: [
      swap(
        'src/budget/prepare.ts',
        'if (opts.strictLint === true && (',
        'if (false as boolean && (',
      ),
    ],
    tests: ['rsi/d3d/prepare-strict-lint.test.ts'],
    expectRed: ['prepare_strict_lint'],
    mustKill: ['prepare_strict_lint'],
  },
  {
    id: 'rsi_lint_error_ignored',
    clause: '验收评审高 1:RSI 路径(kitRows 与预算输入)对 lint error fail-closed;闸不放行',
    edits: [
      swap(
        'src/budget/prepare.ts',
        'if (opts.strictLint === true && (',
        'if (false as boolean && (',
      ),
      swap(
        'src/rsi/assemble-growth.ts',
        'if (hasErrors(lint.diagnostics) || lint.scanErrors > 0) {',
        'if (false as boolean) {',
      ),
    ],
    tests: ['rsi/d3d/ed1-lint.test.ts'],
    expectRed: ['lint_error_fail_closed'],
    mustKill: ['lint_error_fail_closed'],
  },
  {
    id: 'near_forveto_key_read_twice',
    clause: '验收评审中 3:near forVeto 对 fp.key 只读一次,能力快照与哈希 key 绑定同一次读',
    edits: [
      swap(
        'src/rsi/assemble-near.ts',
        "        read: async () => {\n          if (!read.ok) throw new Error('near key read failed');\n          return read.value;\n        },",
        '        read: () => fpKey.read(),',
      ),
    ],
    tests: ['rsi/d3d/near-key-bind.test.ts'],
    expectRed: ['near_forveto_key_single_read'],
    mustKill: ['near_forveto_key_single_read'],
  },
  {
    id: 'rescan_ignores_incomplete_scan',
    clause: '验收评审高 1(W0-40 第 12 条):重扫未完整(项目索引不可用)不得记 rescanDone',
    edits: [
      swap(
        'src/rsi/assemble-personal.ts',
        "if (r.scanComplete !== true) return { kind: 'incomplete', why: 'project_index_unavailable' };",
        'void r;',
      ),
    ],
    tests: ['rsi/d3d/review-fixes.test.ts'],
    expectRed: ['未完整扫描(项目索引不可用)', 'scanComplete 不是严格 true'],
    mustKill: ['未完整扫描(项目索引不可用)'],
  },
  {
    id: 'taint_index_bad_reported_complete',
    clause: '验收评审高 1:索引缺失 / 损坏时扫描报告必须 scanComplete=false',
    edits: [
      swap(
        'src/rsi/services/taint.ts',
        "if (index.kind !== 'ok') return { ids: [], complete: false };",
        "if (index.kind !== 'ok') return { ids: [], complete: true };",
      ),
    ],
    tests: ['rsi/taint.test.ts'],
    expectRed: ['scan_complete(D3d G6)'],
    mustKill: ['scan_complete(D3d G6)'],
  },
  {
    id: 'claim_personal_lock_lost_as_denial',
    clause: '验收评审高 2:claim 的个人失锁交回阶段运行器(抛 PersonalLockLost),不降成普通拒绝',
    edits: [
      swap(
        'src/rsi/personal/growth/claim.ts',
        "if (verdict.code === 'lock_lost') throw new PersonalLockLost();",
        'void PersonalLockLost;',
      ),
    ],
    tests: ['rsi/d3d/review-fixes.test.ts'],
    expectRed: ['makeGrowthClaim 个人失锁'],
    mustKill: ['makeGrowthClaim 个人失锁'],
  },
  {
    id: 's3_aftermath_writes_after_lock_lost',
    clause: '验收评审高 2:已知失锁后不再调度熔断 / 终态效果落地',
    edits: [swap(GROWTH, "if (out.halted === 'lock_lost') return;", 'void 0;')],
    tests: ['rsi/d3d/review-fixes.test.ts'],
    expectRed: ['已知失锁'],
    mustKill: ['已知失锁'],
  },
  {
    id: 's3_breaker_bypasses_round_budget',
    clause: '验收评审中 4:S3 的熔断与 S2 的 trip 共用每轮预算',
    edits: [
      swap(
        GROWTH,
        "if (a.budget.used('tripAndMute') >= a.budget.limit('tripAndMute')) {",
        'if (false as boolean) {',
      ),
    ],
    tests: ['rsi/d3d/review-fixes.test.ts'],
    expectRed: ['只改本轮已用预算'],
    mustKill: ['只改本轮已用预算'],
  },
  {
    id: 's3_breaker_ignores_unreliable_mute',
    clause: '验收评审中 4:trip 返回静音不可靠要记录',
    edits: [swap(GROWTH, "if (tr.mute === 'unreliable')", 'if (false as boolean)')],
    tests: ['rsi/d3d/review-fixes.test.ts'],
    expectRed: ['只改 trip 返回'],
    mustKill: ['只改 trip 返回'],
  },
  {
    id: 'g5_barrier_drops_audit_probe',
    clause: '验收评审中 3:G5 的 store 可读性含审计',
    edits: [
      swap(
        GROWTH,
        '    () => makeAuditReadabilityProbe({ fs: d.fs, clock: d.clock }).probe(),\n',
        '',
      ),
    ],
    tests: ['rsi/d3d/review-fixes.test.ts'],
    expectRed: ['G5 barrier 的装配'],
    mustKill: ['G5 barrier 的装配'],
  },
  {
    id: 'audit_probe_swallows_unreadable',
    clause: '验收评审中 3:审计探针不可读必抛,不当空',
    edits: [
      swap(
        'src/rsi/store/effects-ledger-reader.ts',
        '(await loadAuditState(backend)).cls.rows.length,',
        '(await loadAuditState(backend).catch(() => ({ cls: { rows: [] } }))).cls.rows.length,',
      ),
    ],
    tests: ['rsi/d3d/review-fixes.test.ts'],
    // R7-4 的装配真执行用例(审计坏行 → store_unreadable)依赖探针抛错,探针吞错时同红是因果内的(第 7 轮主代理裁定)
    expectRed: ['坏行 → 抛 StoreError', 'G5 barrier 的装配'],
    mustKill: ['坏行 → 抛 StoreError'],
  },
  // ---- 2cd4162 评审(owner 拍板「全部修完再验收」):纯读入口 / bootstrap 续做 / G6 缺项 / 渲染档位 / 不缓存 / replay 上界 ----
  {
    id: 'pure_read_writes_head_json',
    clause: 'W0-40 第 17 条①:纯读入口不写 head.json(情形①不推进记录)',
    edits: [
      swap(
        'src/rsi/personal/commit.ts',
        '    await assertLockHandles(locks);\n    const files: { path: string; content: string }[] = [];\n    for (const b of readBaseTree(git, sit.head)) {',
        '    await writeHead(deps.h, { schema_version: 1, head: sit.head, owner_repo_fp: deps.ownerRepoFp });\n    const files: { path: string; content: string }[] = [];\n    for (const b of readBaseTree(git, sit.head)) {',
      ),
    ],
    tests: ['rsi/personal/pure-read.test.ts', 'rsi/d3d/read-path-arch.test.ts'],
    expectRed: [
      '正常仓库 → ok',
      'HEAD 比 head.json 记录新',
      'readPersonalFilesPure_has_no_write_symbols',
    ],
    mustKill: ['HEAD 比 head.json 记录新', 'readPersonalFilesPure_has_no_write_symbols'],
  },
  {
    id: 'pure_read_creates_empty_dir',
    clause: 'W0-40 第 17 条①:纯读入口不建任何目录(封闭 git 的空目录只引用路径)',
    edits: [
      swap(
        'src/rsi/personal/commit.ts',
        '  await assertLockHandles(locks);\n  const bad = (why: string): ReadFilesResult => ({',
        '  await assertLockHandles(locks);\n  await ensureEmptyDir(deps.h);\n  const bad = (why: string): ReadFilesResult => ({',
      ),
    ],
    tests: ['rsi/personal/pure-read.test.ts', 'rsi/d3d/read-path-arch.test.ts'],
    expectRed: [
      '仓库从未建过',
      '合法 bootstrap journal(崩溃于',
      'readPersonalFilesPure_has_no_write_symbols',
    ],
    mustKill: ['仓库从未建过', 'readPersonalFilesPure_has_no_write_symbols'],
  },
  {
    id: 'pure_read_folds_bootstrap_pending',
    clause: 'W0-40 第 17 条②:合法 bootstrap journal 不折叠成 invalid(S3 才能续做)',
    edits: [
      swap(
        'src/rsi/personal/commit.ts',
        "      ? { status: 'bootstrap_pending', phase: jr.value.phase }",
        "      ? bad('bootstrap_pending')",
      ),
    ],
    tests: ['rsi/personal/pure-read.test.ts'],
    expectRed: ['合法 bootstrap journal(崩溃于'],
    mustKill: ['合法 bootstrap journal(崩溃于'],
  },
  {
    id: 's3_ignores_bootstrap_pending',
    clause: 'W0-40 第 17 条②:bootstrap journal 残留 → S3 续做到完成',
    edits: [
      swap(
        'src/rsi/assemble-growth.ts',
        "const resume = first.kind === 'bootstrap_pending';",
        'const resume = false;',
      ),
    ],
    tests: ['rsi/d3d/ed1-bootstrap-resume.test.ts'],
    // 「无暂存提案不续做」用例的后半段(恢复暂存提案后下一轮续做完成)依赖续做,变异体让续做不发生 → 同红是因果内的(第 5 轮 m14a / m14d offTarget 核因后登记)
    expectRed: [
      'bootstrap_resumed_by_s3_after_interrupt',
      'bootstrap_not_resumed_without_staged_proposals',
    ],
    mustKill: ['bootstrap_resumed_by_s3_after_interrupt'],
  },
  {
    id: 's3_first_read_via_writing_store',
    clause: 'W0-40 第 17 条①:S3 的建仓判定读只走纯读读口',
    edits: [
      swap(
        'src/rsi/assemble-growth.ts',
        'const first = await k.pure.readAll();',
        'const first = await k.auth.readAll();',
      ),
    ],
    tests: ['rsi/d3d/read-path-arch.test.ts'],
    expectRed: ['s3_assembly_reads_only_via_pure_reader'],
    mustKill: ['s3_assembly_reads_only_via_pure_reader'],
  },
  {
    id: 's3_g4_repo_reader_via_writing_store',
    clause: 'W0-40 第 17 条①:G4 读口(repo)只走纯读读口',
    edits: [
      swap(
        'src/rsi/assemble-growth.ts',
        "(await k.pure.readAll()).kind === 'ok' ? { ok: true }",
        "(await k.auth.readAll()).kind === 'ok' ? { ok: true }",
      ),
    ],
    tests: ['rsi/d3d/read-path-arch.test.ts'],
    expectRed: ['s3_assembly_reads_only_via_pure_reader'],
    mustKill: ['s3_assembly_reads_only_via_pure_reader'],
  },
  {
    id: 'taint_missing_sig_key_reported_complete',
    clause: 'W0-40 第 17 条③:证据 sig 查不到 project_key → scanComplete=false',
    edits: [
      swap(
        'src/rsi/services/taint.ts',
        '        complete = false;\n        continue;\n',
        '        continue;\n',
      ),
    ],
    tests: ['rsi/taint.test.ts'],
    // 第 7 轮 R9-2 scan_complete_order_independent 两种顺序都含缺项,去掉 complete=false 后同样红:只加不改
    expectRed: ['scan_complete_missing_sig_key', 'scan_complete_order_independent'],
    mustKill: ['scan_complete_missing_sig_key'],
  },
  {
    id: 'taint_second_index_read',
    clause: 'W0-40 第 17 条③:预检与分类器用同一份索引快照',
    edits: [
      swap(
        'src/rsi/services/taint.ts',
        'classifierFor(ctx.io, cfg, index)',
        'classifierFor(ctx.io, cfg)',
      ),
    ],
    tests: ['rsi/taint.test.ts'],
    expectRed: ['scan_single_index_snapshot'],
    mustKill: ['scan_single_index_snapshot'],
  },
  {
    id: 'render_levels_ignores_enabled',
    clause: 'W0-40 第 17 条④:渲染档位只算启用的 agent',
    edits: [
      swap(`${F}/render-levels.ts`, 'if (!enabledSet.has(t.agent)) continue;', 'void enabledSet;'),
    ],
    tests: ['rsi/d3d/render-levels.test.ts'],
    expectRed: ['必需目标有 [budget.<agent>] 但未启用'],
    mustKill: ['必需目标有 [budget.<agent>] 但未启用'],
  },
  {
    id: 'gate_classify_memoized',
    clause: 'W0-40 第 17 条⑤:闸的分类器不缓存',
    edits: [
      swap(
        'src/rsi/assemble-growth.ts',
        'const classifyKey = reads.classifyFresh;',
        'const classifyKey = reads.classify;',
      ),
    ],
    tests: ['rsi/d3d/read-path-arch.test.ts'],
    expectRed: ['gate_classification_is_unmemoized'],
    mustKill: ['gate_classification_is_unmemoized'],
  },
  {
    id: 'replay_observer_memoized',
    clause: 'W0-40 第 17 条⑤:replay 观测端口不缓存分类',
    edits: [
      swap(
        'src/rsi/assemble-read.ts',
        'const observer = observerOf(() => classifierFor(d.io, d.cfg));',
        'const observer = observerOf(async () => classify);',
      ),
    ],
    tests: ['rsi/d3d/read-path-arch.test.ts'],
    expectRed: ['gate_classification_is_unmemoized'],
    mustKill: ['gate_classification_is_unmemoized'],
  },
  {
    id: 'classify_fresh_is_memoized',
    clause: 'W0-40 第 17 条⑤:classifyFresh 每次现读(行为)',
    edits: [
      swap(
        'src/rsi/assemble-read.ts',
        '    (await classifierFor(d.io, d.cfg))(k);',
        '    (await (classifier ??= classifierFor(d.io, d.cfg)))(k);',
      ),
    ],
    tests: ['rsi/d3d/classify-fresh.test.ts'],
    expectRed: ['classify_fresh_rereads_index_each_call'],
    mustKill: ['classify_fresh_rereads_index_each_call'],
  },
  {
    id: 'replay_window_no_upper_bound',
    clause: 'W0-40 第 17 条⑥:replay 窗口有上界(晚于 now 的会话不计)',
    edits: [
      swap(
        `${F}/gate-context-reader.ts`,
        'return Number.isFinite(t) && t > w.sinceExclusiveMs && t <= w.untilMs;',
        'return Number.isFinite(t) && t > w.sinceExclusiveMs;',
      ),
    ],
    tests: [SEGC],
    // 第 7 轮 R8-2:晚于现在 1ms / 未来日期的会话带命中证据,去掉上界后命中数变 3
    expectRed: ['replay_window_both_bounds', 'replay_window_bounds_apply_to_hits_too'],
    mustKill: ['replay_window_both_bounds'],
  },
  {
    id: 'replay_window_strict_lower_bound',
    clause: 'W0-40 第 17 条⑥:replay 起点(含)00:00:00.000Z 的会话入窗',
    edits: [
      swap(
        `${F}/gate-context-reader.ts`,
        'const sinceExclusiveMs = Date.parse(replaySinceIso(now)) - 1;',
        'const sinceExclusiveMs = Date.parse(replaySinceIso(now));',
      ),
    ],
    tests: [SEGC],
    // 第 7 轮 R8-2:恰在起点的会话(含命中证据)被踢掉 → 命中数变 0
    expectRed: [
      'replay:窗口起点传给观测端口',
      'replay_window_both_bounds',
      'replay_window_bounds_apply_to_hits_too',
    ],
    mustKill: ['replay_window_both_bounds'],
  },
  {
    id: 'replay_window_trusts_observer_lower_bound',
    clause: 'W0-40 第 17 条⑥:replay 自己也剔除早于起点的会话(不信任观测端口的下界)',
    edits: [
      swap(
        `${F}/gate-context-reader.ts`,
        'return Number.isFinite(t) && t > w.sinceExclusiveMs && t <= w.untilMs;',
        'return Number.isFinite(t) && t <= w.untilMs;',
      ),
    ],
    tests: [SEGC],
    // 第 7 轮 R8-2:宽松端口给出的起点前会话不再被 replay 自己剔除 → 命中数变 2
    expectRed: ['replay_window_both_bounds', 'replay_window_bounds_apply_to_hits_too'],
    mustKill: ['replay_window_both_bounds'],
  },
  {
    id: 's2_reconcile_canary_halts_on_bootstrap_pending',
    clause:
      'W0-40 第 17 条②:S2 读到 invalid{bootstrap_pending} 只跳过,不 halt repo_invalid(否则本轮 unsettled 否决续做授权)',
    edits: [
      swap(
        'src/rsi/assemble-personal.ts',
        "if (all.kind === 'invalid') return repoInvalidOutcome(all.why);",
        "if (all.kind === 'invalid') return haltOutcome('repo_invalid');",
      ),
    ],
    tests: ['rsi/d3d/ed1-bootstrap-resume.test.ts'],
    // 同 s2_reconcile_reduce_halts_on_bootstrap_pending:「无暂存提案不续做」后半段依赖续做,同红是因果内的(第 6 轮主代理裁定)
    expectRed: [
      'bootstrap_resumed_by_s3_after_interrupt',
      'bootstrap_not_resumed_without_staged_proposals',
    ],
    mustKill: ['bootstrap_resumed_by_s3_after_interrupt'],
  },
  {
    id: 's2_reconcile_reduce_halts_on_bootstrap_pending',
    clause: 'W0-40 第 17 条②:同上(reconcileReduce 读口)',
    edits: [
      swap(
        'src/rsi/assemble-personal.ts',
        "          ? repoInvalidOutcome(all.why)\n          : { kind: 'skipped', why: `repo_${all.kind}` };",
        "          ? haltOutcome('repo_invalid')\n          : { kind: 'skipped', why: `repo_${all.kind}` };",
      ),
    ],
    tests: ['rsi/d3d/ed1-bootstrap-resume.test.ts'],
    // 「无暂存提案不续做」用例的后半段(恢复暂存提案后下一轮续做完成)依赖续做,变异体让续做不发生 → 同红是因果内的(第 5 轮 m14a / m14d offTarget 核因后登记)
    expectRed: [
      'bootstrap_resumed_by_s3_after_interrupt',
      'bootstrap_not_resumed_without_staged_proposals',
    ],
    mustKill: ['bootstrap_resumed_by_s3_after_interrupt'],
  },
  {
    id: 's3_resume_without_staged_proposals',
    clause: 'W0-40 第 17 条②:续做与首次建仓同口径,当轮无暂存提案不动',
    edits: [
      swap(
        'src/rsi/assemble-growth.ts',
        'if ((await reads.staged.list()).length === 0) return report;',
        'if (!resume && (await reads.staged.list()).length === 0) return report;',
      ),
    ],
    tests: ['rsi/d3d/ed1-bootstrap-resume.test.ts'],
    expectRed: ['bootstrap_not_resumed_without_staged_proposals'],
    mustKill: ['bootstrap_not_resumed_without_staged_proposals'],
  },
  {
    id: 'open_then_advance_cleanup_error_replaces_original',
    clause:
      'W0-40 第 18 条:建仓收尾 openThenAdvance——open 抛错时清理(advance)的错误不得顶替原始错误',
    edits: [swap(GROWTH, '} catch (cleanup) {', '} catch (cleanup) {\n      throw cleanup;')],
    tests: ['rsi/d3d/bootstrap-open-advance.test.ts'],
    expectRed: [
      'open 抛错且 advance 也抛',
      '原始错误是 RsiLockError',
      '原始抛出物是非对象',
      '原始错误对象被冻结',
    ],
    mustKill: ['open 抛错且 advance 也抛', '原始错误是 RsiLockError'],
  },
  {
    id: 'open_then_advance_no_advance_when_open_throws',
    clause:
      'W0-40 第 18 条:open 抛错路径也必须恰好推进一次 gen(旧 pass 失效),不得因抛错跳过 advance',
    edits: [swap(GROWTH, '  } catch (original) {', '  } catch (original) {\n    throw original;')],
    tests: ['rsi/d3d/bootstrap-open-advance.test.ts'],
    expectRed: ['open 抛错、advance 正常', 'open 抛错且 advance 也抛'],
    mustKill: ['open 抛错、advance 正常'],
  },
  {
    id: 'arch_rootuses_alias_branch_removed',
    clause: 'W0-40 第 18 条:读路径门按 AST 跟踪别名(const kk = k; kk.auth…)',
    edits: [swap(ARCH_READ, 'if (!aliases.has(par.name.text)) {', 'if (false as boolean) {')],
    tests: ['rsi/d3d/read-path-arch.test.ts'],
    // 别名绕过反例红;`reads.classify` 的绕过反例里含 `const r2 = reads` 别名,同红是因果内的
    expectRed: ['别名:const kk = k', '别名链 + 括号 / as', 'reads.classify 的绕过写法同样被门拦下'],
    mustKill: ['别名:const kk = k', '别名链 + 括号 / as'],
  },
  {
    id: 'arch_rootuses_destructure_branch_removed',
    clause: 'W0-40 第 18 条:读路径门按 AST 拦解构(含改名 / 计算键 / rest)',
    edits: [
      swap(
        ARCH_READ,
        'for (const el of par.name.elements) {',
        'for (const el of [] as ts.BindingElement[]) {',
      ),
    ],
    tests: ['rsi/d3d/read-path-arch.test.ts'],
    expectRed: [
      '解构:const',
      '解构改名',
      '解构计算字面量键',
      '解构计算键',
      'rest 解构',
      'reads.classify 的绕过写法同样被门拦下',
    ],
    mustKill: ['解构:const', '解构改名', 'rest 解构'],
  },
  {
    id: 'arch_write_adapter_callback_check_removed',
    clause:
      'W0-40 第 18 条:k.auth.commit 必须在 writeAdapter 的回调实参体内(经别的函数转包的回调不算)',
    // 注:`inFn` 条件在该检查里是冗余的(沿父链走到 writeAdapter 调用时,若 child 是函数实参,路径上必已经过该函数 → inFn 恒真),去掉它是等价变异、杀不掉,故改打真正承重的「实参本身是函数」条件
    edits: [
      swap(
        ARCH_READ,
        '(arg) => arg === child && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)),',
        '(arg) => arg === child,',
      ),
    ],
    tests: ['rsi/d3d/read-path-arch.test.ts'],
    expectRed: ['writeAdapter 门'],
    mustKill: ['writeAdapter 门'],
  },
  {
    id: 'judge_reduce_bootstrap_pending_not_skipped',
    clause:
      'W0-40 第 17 条②:judge-reduce 读到 invalid{bootstrap_pending} 只跳过,不 halt repo_invalid',
    edits: [
      swap(
        'src/rsi/personal/judge-reduce.ts',
        "if (all.kind === 'invalid' && all.why === 'bootstrap_pending') return finish();",
        "if ((false as boolean) && all.kind === 'invalid' && all.why === 'bootstrap_pending') return finish();",
      ),
    ],
    tests: ['rsi/personal/judge-reduce.test.ts', 'rsi/d3d/ed1-bootstrap-resume.test.ts'],
    expectRed: [
      'judge_store_bootstrap_pending_skips_not_halts',
      'bootstrap_resumed_by_s3_after_interrupt',
      'bootstrap_not_resumed_without_staged_proposals',
    ],
    mustKill: ['judge_store_bootstrap_pending_skips_not_halts'],
  },
  {
    id: 'arch_open_personal_repo_spread_gate_removed',
    clause: 'W0-40 第 18 条:S3 装配的 openPersonalRepo 选项对象含展开(可能覆盖 mode)→ 门红',
    edits: [
      swap(
        ARCH_READ,
        'else if (o.properties.some((p) => ts.isSpreadAssignment(p))) {',
        'else if (false as boolean) {',
      ),
    ],
    tests: ['rsi/d3d/read-path-arch.test.ts'],
    expectRed: ['openPersonalRepo 门'],
    mustKill: ['openPersonalRepo 门'],
  },
  {
    id: 'arch_open_personal_repo_second_call_gate_removed',
    clause: 'W0-40 第 18 条:S3 装配的 openPersonalRepo 调用点只许一处',
    edits: [swap(ARCH_READ, 'if (opens.length > 1)', 'if (opens.length > 99)')],
    tests: ['rsi/d3d/read-path-arch.test.ts'],
    expectRed: ['openPersonalRepo 门'],
    mustKill: ['openPersonalRepo 门'],
  },
  {
    id: 'arch_open_scan_only_await_calls',
    clause:
      'D1b-1 钉子:openPersonalRepo 调用点扫描认任何位置的调用(回调里的也算),不只认 await 直接调用',
    edits: [
      swap(
        'test/rsi/d1b1/arch.test.ts',
        'if (ts.isCallExpression(n)) {',
        'if (ts.isCallExpression(n) && ts.isAwaitExpression(n.parent)) {',
      ),
    ],
    tests: ['rsi/d1b1/arch.test.ts'],
    expectRed: ['openPersonalRepo 的生产调用方与模式', '回调里的调用', '去掉 mode'],
    mustKill: ['openPersonalRepo 的生产调用方与模式', '回调里的调用'],
  },
  {
    id: 'arch_open_scan_missing_mode_not_flagged',
    clause: 'D1b-1 钉子:缺 mode 的调用点必须被扫成 ?(不得默认成某个合法模式)',
    edits: [swap('test/rsi/d1b1/arch.test.ts', "let mode = '?';", "let mode = 'read';")],
    tests: ['rsi/d1b1/arch.test.ts'],
    expectRed: ['缺 mode 的调用点', '去掉 mode'],
    mustKill: ['去掉 mode'],
  },
  {
    id: 'build_redact_budget_back_to_default_50ms',
    clause: 'build 管线 evidence 脱敏复扫的预算不得是缺省 50ms 挂钟(随负载变结果;D3d r5 m14c 根因)',
    edits: [
      swap(
        'src/build/pipeline.ts',
        '{ sensitive_words: overlay?.sensitive_words ?? [], timeout_ms: BUILD_REDACT_TIMEOUT_MS },',
        '{ sensitive_words: overlay?.sensitive_words ?? [] },',
      ),
    ],
    tests: ['build/pipeline-redact-budget.test.ts'],
    expectRed: ['pipeline_redact_budget_is_not_load_sensitive'],
    mustKill: ['pipeline_redact_budget_is_not_load_sensitive'],
  },
  // ---- 第 7 轮(验收评审清单 R1-1 / R2-1 / R2-2 / R3-1 / R3-2 / R3-3 / R7-3):新代码点的变异(第 19 位出条目;只加不改既有条目) ----
  {
    id: 'taint_scan_breaks_after_first_hit',
    clause:
      'W0-40 第 19 条(R3-1):G6 重扫的 scanComplete 与证据遍历顺序无关——同一 run 内命中 X 之后排在后面的缺项仍记 incomplete',
    // 注:去掉 `!hit &&` 是等价变异(命中后重复分类只是把 hit 再置真,结果不变),故改回旧行为「命中即 break」——这才是承重的语义
    edits: [
      swap(
        'src/rsi/services/taint.ts',
        "if (!hit && (await classify(key)) === 'X') hit = true;",
        "if ((await classify(key)) === 'X') { hit = true; break; }",
      ),
    ],
    tests: ['rsi/taint.test.ts'],
    // hit_first 一轮得 scanComplete=true(缺项没被看到)→ 只有该用例红;其余 taint 用例在旧行为下本来就绿(旧代码即此形状)
    expectRed: ['scan_complete_order_independent'],
    mustKill: ['scan_complete_order_independent'],
  },
  {
    id: 'pause_detail_missing_state_json_valid',
    clause:
      'W0-40 第 19 条(R2-2):state.json 缺失 = 暂停状态不可知,readPauseDetail 返回 valid:false、外部否决 = vetoed(确认读之后文件被删必须拦住)',
    edits: [
      swap(
        GROWTH,
        "if (r.kind !== 'ok') return { valid: false, marker: true, autoPause: true, flags: true };",
        "if (r.kind !== 'ok') return { valid: true, marker: false, autoPause: false, flags: false };",
      ),
    ],
    tests: ['rsi/d3d/pause-detail.test.ts'],
    expectRed: ['external_veto_state_json_removed_after_confirm'],
    mustKill: ['external_veto_state_json_removed_after_confirm'],
  },
  {
    id: 'purge_handoff_without_real_cas',
    clause:
      'W0-40 第 8 / 19 条(R3-2):target_tip = old_head(F 为空)时不走交接——落到 CAS 前复核(recheck)与提交路径;杀手只证伪「误走交接」,不单独证明 update-ref 被执行(同值 CAS 不改 tip)',
    // 注:`!noopRewrite &&` 去掉与本条同效;改打 noopRewrite 的判定本身(恒假 = 回到第 6 轮「三值相等也走交接」)
    edits: [
      swap(
        'src/rsi/personal/purge-port.ts',
        'const noopRewrite = rec.target_tip === rec.old_head;',
        'const noopRewrite = false as boolean;',
      ),
    ],
    tests: ['rsi/purge-personal/rewritten-once.test.ts'],
    // 只有三值相等的那一个用例受影响(recheck 调用数 0 ≠ 1);其余用例都是 target_tip ≠ old_head 的真改写,noopRewrite 本来就是假
    expectRed: ['handoff_only_after_real_cas'],
    mustKill: ['handoff_only_after_real_cas'],
  },
  {
    id: 'shadow_observe_classifier_per_session',
    clause:
      'W0-40 第 17⑤ / 18②(R1-1):一次 observe()(= 一次 replay)只建一次分类器、读一次索引快照,全部会话共用',
    edits: [
      swap(
        'src/rsi/personal/shadow-observe.ts',
        'const classify = await d.classifier();',
        'const classify = async (k: string) => (await d.classifier())(k);',
      ),
    ],
    tests: ['rsi/d3d/shadow-observe-snapshot.test.ts'],
    // 逐会话现建:第一个用例得到 2 个会话 + 工厂调用数 ≠ 1(同一个 it 内红);「对照(逐会话旧口径)」用例本身就用逐会话工厂,变异不改它的结果,保持绿
    expectRed: ['replay_single_snapshot_per_observe'],
    mustKill: ['replay_single_snapshot_per_observe'],
  },
  {
    id: 'replay_observer_memoized_across_calls_behavior',
    clause:
      'W0-40 第 17 条⑤(R7-3,行为级):闸的 replay 观测端口跨 observe() 调用不记忆分类器(与 replay_observer_memoized 同一改动,换成行为杀手)',
    // 与既有条目 replay_observer_memoized 同一处替换(那条只有形状门作杀手);本条补行为级杀手,不改动既有条目
    edits: [
      swap(
        'src/rsi/assemble-read.ts',
        'const observer = observerOf(() => classifierFor(d.io, d.cfg));',
        'const observer = observerOf(async () => classify);',
      ),
    ],
    tests: ['rsi/d3d/classify-fresh.test.ts'],
    // 变异只动 observer;同文件另一个用例只用 classify / classifyFresh,不经 observer → 保持绿
    expectRed: ['replay_observer_unmemoized_across_calls'],
    mustKill: ['replay_observer_unmemoized_across_calls'],
  },
  {
    id: 'prepare_strict_lint_options_dropped',
    clause:
      'W0-40 第 19 条(R2-1):预算输入的 strictLint 路径传 redactor 复扫与 kit.toml 预算(丢掉 = 证据残留与 block 预算超限都被放过)',
    edits: [
      swap(
        'src/budget/prepare.ts',
        'opts.strictLint === true ? strictLintOptions(config, opts.redactor) : {}',
        '{}',
      ),
    ],
    tests: ['rsi/d3d/prepare-strict-lint.test.ts'],
    // 同文件另两个用例:干净仓库 / ATOM_PATH_LAYOUT 的 lint error 在无 redactor 的 lintRepo 下照样成立 → 保持绿。
    // 注意:ED1 的 ed1-lint-rescan 两条**不是**本条杀手——ED1 里 kitRows 路径(见下一条)独立复扫,单点丢掉任一路径另一路仍熔断(互为冗余)
    expectRed: ['strict_lint_rescans_evidence_and_enforces_budget'],
    mustKill: ['strict_lint_rescans_evidence_and_enforces_budget'],
  },
  {
    id: 'rsi_read_boundary_lint_unstrict_both_paths',
    clause:
      'W0-40 第 19 条(R2-1,ED1 层):RSI 读边界(kitRows 与预算输入)的 lint 复扫与 block 预算真执行;两条路径互为冗余,故联合变异才能在 ED1 层杀出',
    // 两处同时去严格:单去 prepare 或单去 kitRows,另一路径仍会令闸 gate_internal(两条路径都读同一个 lintRepo 严格选项),ED1 用例不会红 → 单点是等价于 ED1 的变异,不单列
    edits: [
      swap(
        'src/budget/prepare.ts',
        'opts.strictLint === true ? strictLintOptions(config, opts.redactor) : {}',
        '{}',
      ),
      swap(
        GROWTH,
        'const lint = await lintRepo(io.repoRoot, strictLintOptions(kitCfg.config, redactor));',
        'const lint = await lintRepo(io.repoRoot);',
      ),
    ],
    tests: ['rsi/d3d/ed1-lint-rescan.test.ts'],
    expectRed: ['rsi_lint_rescans_kit_evidence', 'rsi_lint_enforces_budget_block'],
    mustKill: ['rsi_lint_rescans_kit_evidence', 'rsi_lint_enforces_budget_block'],
  },
  {
    id: 'existing_duplicate_stable_id_not_thrown',
    clause: 'W0-40 第 13 条③ / 第 19 条(R3-3):稳定候选列表内同 id 重复即抛 duplicate_stable_id',
    edits: [
      swap(
        'src/rsi/personal/facts/existing-collector.ts',
        'if (stableIds.has(t.id))',
        'if (false as boolean)',
      ),
    ],
    tests: ['rsi/d3d/segc-readers.test.ts'],
    expectRed: ['existing_duplicate_stable_id_throws'],
    mustKill: ['existing_duplicate_stable_id_throws'],
  },
];

/** 主代理执行变异后回填;实装块留空 */
export const V1_D3D_RESULTS: readonly V1D3DResult[] = [];
