/**
 * 相位提升的**能力门禁**(设计稿 v3 §D.5、第 2 版 §5;§21.24 W0-26 第 13、15 条):`RSI_PHASE_REQUIRES` = 相位 → 必备能力。
 * 提相位(`RSI_AUTO_PHASE` ≥ V1a)的 PR 必须在**真生产装配**里带齐这些能力。缺能力时的实际拦截点:worker 个人步不 eligible(`assemble-worker.ts` 的 `eligible()`)、读口 G1 拒绝、
 * 合并前 `b1b-gate` / `c1b-assemble` / `w10b-phase-caps` 三个测试文件变红;{@link assertPhaseCaps} 在 `src/` 内没有生产调用方,只在测试里调用。
 * 能力不是字符串常量自报:`RSI_PRODUCTION_WIRED_CAPS` 只许由「生产装配里确实注入了该端口实例」的块(B2 / C / D)各自追加,假件与未注入都不算。
 * B1b 合并时它是空集;V1a 的 18 项此后逐块置真(相位常量随之为 1)。**V1b 的九项({@link RSI_V1B_CAPS},W0-53 占位)登记时全为假**(M3 起 `admission_wired` 为真,M4 起另有三项为真;M4b 起 `shadow_counts_source` / `deployed_residents` 为真,M4c 起 `canary_grant_durable` 为真;`agent_version_source` / `pi_canary_variant` 仍为假):相位 1 的缺口为空,相位 2 及以上缺口非空。
 * 九项的键本身只影响相位 2 及以上;各块的**接线**改变了相位 1 的个人轮,逐条如下(同 W0-53 的 M4b 登记):
 *  - M3:每轮多跑准入子步,只读收集一次输入,随后以 `phase` 拒绝;
 *  - M4b:健康轮(两个标志都没变且都为假)不再调用静音;
 *  - M4b:shadow 候选按真实计数判定,观测满 20 个会话而命中不足 2 个的转为 `expired`(此前计数恒为 0,不会发生);
 *  - M4b:每轮对每条 shadow 候选多读会话库与信号库;工作副本重建时写入真实计数与达标日。
 * 纯常量与纯函数,无 I/O。
 * `near_fp`:`[]` 合法(schema ≤ 64 项,B 一律写 `[]`);依赖近似否决保护的相位提升曾由 `near_fp_producer` 阻断(D3-nf、W0-50 占位起该键为真,产生方 + 冻结算法 + 消费者验收已齐)。
 */
import { RSI_AUTO_PHASE_ORDER, type RsiAutoPhaseName } from './rsi.js';

export const RSI_ASSEMBLY_CAPS = Object.freeze([
  // B:存储与压缩
  'effects_ledger_write',
  'audit_appender',
  'audit_compaction',
  // C:worker 骨架(W0-29 ⑦:`worker_safety_skeleton` = P 点 + S0 阶梯 + 兜底 + 状态机,C1 已交付;`taint_scan` = S1 / S2P / 污染 / 压缩调度的真实现,C2 交付)
  'worker_safety_skeleton',
  'audit_sweep',
  'recovery_scan',
  'taint_scan',
  'growth_storage_guard',
  'seal_stamp_all_producers',
  // D:候选推进与授予
  'ledger_consume_ingest',
  'ledger_consume_g4',
  'near_fp_producer',
  // D3b(W0-34):私有仓库 `.git` 0700 的写侧收紧点已装配;只读 git 路径(`resolveGitPath`)接进生产缺省(只在前者为真时)
  'gitdir_tight',
  'gitpath_wired',
  // D3a(W0-33第 5 条):purge 改写私有仓库历史的端口(`PersonalPurgePort`)在 worker 续做点与 `rsi purge` 命令的生产装配里确实注入(`assemble-purge.ts`)
  'purge_personal_rewrite',
  // D3d(W0-40第 7 条):FactsProvider 的生产读适配器(账 / HEAD / 污染 / 分类 / 策略 / 闸上下文)全部经 `assemble-growth.ts` 注入 `StepDeps`;
  // `FpKeyPort.ensure` 在 S3 步首调用且 `fp.key` 经 `read()` 进入指纹;`CreationExtra` / `BootstrapAuth` 真实现在生产装配里注入(创建不再恒拒)。三者各在注入它的提交里置真。
  'facts_provider_complete',
  'fp_key',
  'creation_ready_real',
  // W10b M0(W0-53 占位):V1b 必备的六项,**不进 V1a**;登记时为假,置真条件见 W0-53(M1 / M2 / M3 各一项,M4 三项)
  'admission_wired',
  'agent_version_source',
  'pi_canary_variant',
  'grant_input_source',
  'growth_guard',
  'judge_source',
  // W10b M4 补登(W0-53 占位):相位 2 之前须修好的三个缺口,登记时均为假;M4b 起后两项为真
  'canary_grant_durable',
  'shadow_counts_source',
  'deployed_residents',
] as const);
export type RsiAssemblyCap = (typeof RSI_ASSEMBLY_CAPS)[number];

/**
 * V1a(0→1)的必备能力:**显式列表**(W0-44 订正 W0-29 第 7 条「V1a 即全集」)。只增不改:往 {@link RSI_ASSEMBLY_CAPS} 追加的新能力(如 V1b 的)不会自动变成 V1a 必备,
 * 要纳入 V1a 必须在本列表里显式追加(并走契约订正)。18 项;全集另含 {@link RSI_V1B_CAPS}。
 */
export const RSI_V1A_CAPS = Object.freeze([
  'effects_ledger_write',
  'audit_appender',
  'audit_compaction',
  'worker_safety_skeleton',
  'audit_sweep',
  'recovery_scan',
  'taint_scan',
  'growth_storage_guard',
  'seal_stamp_all_producers',
  'ledger_consume_ingest',
  'ledger_consume_g4',
  'near_fp_producer',
  'gitdir_tight',
  'gitpath_wired',
  'purge_personal_rewrite',
  'facts_provider_complete',
  'fp_key',
  'creation_ready_real',
] as const satisfies readonly RsiAssemblyCap[]);

/**
 * V1b(1→2)**新增**的必备能力(W0-53 占位,W10b):
 *  - `admission_wired`(M3):worker 生产装配里真调用 `stepAdmission`,且授权 pass 由专用铸造点铸出;
 *  - `agent_version_source`(M1):hint 与 worker 的生产装配共用同一个 agent 版本来源;
 *  - `pi_canary_variant`(M2):pi 形状有 canary 变体,且 hint 接受它的 `--canary` 调用;
 *  - `grant_input_source`(M4):候选授予的输入 `GrantInput` 与注入正文 `bodyOf` 有生产来源(`personal/growth/grant-source.ts`,由 `assemble-growth.ts` 注入);
 *  - `growth_guard`(M4):授予汇点的提交前复核端口在生产装配里注入,且有从生产装配入口跑到效果的用例;
 *  - `judge_source`(M4):G8 读端(`judgeGrowth` 槽)用真判官来源,同样要有生产装配用例;
 *  - `canary_grant_durable`(M4 补登):授予能持续:健康轮不静音(M4b 已修),且真实暂停再恢复之后能重新注入(M4c 已修:静音后的文件算待授予,走完整的增长闸重授);
 *  - `shadow_counts_source`(M4 补登):观测会话数与命中数有生产来源(`assemble-growth.ts` 接 `withShadowCounts`;读不到 = 不推进);
 *  - `deployed_residents`(M4 补登):已有部署记录时,新候选过闸能算出驻留占用(`gate-globals.ts` 的 `residents()` 取自权威记录与 HEAD 原子文件;拿不准照旧抛)。
 * 缺任一项,{@link missingPhaseCaps} 在相位 ≥ V1b 返回非空(worker 个人步不 eligible、G1 拒)。
 */
export const RSI_V1B_CAPS = Object.freeze([
  'admission_wired',
  'agent_version_source',
  'pi_canary_variant',
  'grant_input_source',
  'growth_guard',
  'judge_source',
  'canary_grant_durable',
  'shadow_counts_source',
  'deployed_residents',
] as const satisfies readonly RsiAssemblyCap[]);

/** 相位 → 本相位**新增**的必备能力(累计:相位 p 的要求 = 下标 ≤ p 的各相位之并)。V0 无要求;V1a 起要求 {@link RSI_V1A_CAPS}(首次生产写入 = 提相位 PR) */
export const RSI_PHASE_REQUIRES: Readonly<Record<RsiAutoPhaseName, readonly RsiAssemblyCap[]>> =
  Object.freeze({
    V0: [],
    V1a: RSI_V1A_CAPS,
    V1b: RSI_V1B_CAPS,
    'V1.5': [],
    V2: [],
    V3: [],
    V4: [],
    V5: [],
    V6a: [],
    V6b: [],
  });

/**
 * 生产装配实际注入的能力(B1b = 空集;B2 / C / D 各自在真装配里追加)。C2 起 = `worker_safety_skeleton`、`taint_scan`,D3b 起加 `gitdir_tight`、`gitpath_wired`,D3a 起加 `purge_personal_rewrite`,
 * CAP-B(W0-46 占位)起加 `effects_ledger_write`、`audit_appender`、`audit_compaction`
 * (`assemble-worker.ts` 的 `PRODUCTION_CAPABILITY_TABLE` 与本集合逐项核对);CAP-AS(W0-47 占位)起加 `audit_sweep`、`recovery_scan`;D3-nf(W0-50 占位)起加 `near_fp_producer`,
 * 至此 V1a 的必备能力({@link RSI_V1A_CAPS})全部为真,相位 1 的缺口为空;V1b 的九项({@link RSI_V1B_CAPS},W0-53 占位)里 `admission_wired`(M3)、`grant_input_source` / `growth_guard` / `judge_source`(M4)、`shadow_counts_source` / `deployed_residents`(M4b)与 `canary_grant_durable`(M4c)在本集合里;其余两项不在(等真机实测),**相位 ≥ 2 仍被能力闸拦住**。
 */
export const RSI_PRODUCTION_WIRED_CAPS: ReadonlySet<RsiAssemblyCap> = new Set<RsiAssemblyCap>([
  'worker_safety_skeleton',
  // CAP-LC(W0-49 占位):账的消费方在生产里真接线(digest 冷却端口 + 命令侧 `consumers`;worker G4 读账已注入)
  'ledger_consume_ingest',
  'ledger_consume_g4',
  // D3-nf(W0-50 占位):近似指纹算法冻结(阈值 / Unicode 口径入契约),`near_fp_producer` 翻真;至此 V1a 的能力缺口为空
  'near_fp_producer',
  'purge_personal_rewrite',
  'taint_scan',
  'gitdir_tight',
  'gitpath_wired',
  // D3d(W0-40第 7 条):`assemble-growth.ts` 注入 FactsProvider 生产读适配器 / `FpKeyPort` / 真 `CreationExtra`
  'facts_provider_complete',
  'fp_key',
  'creation_ready_real',
  // CAP-GS(W0-48 占位):G5 barrier 真读存储余量;条目事件日全产生者经封存区域取时(装配闸 + 组合验收)
  'growth_storage_guard',
  'seal_stamp_all_producers',
  // CAP-B(W0-46 占位):存储核三件套在两处生产装配里真接线(`reconcile` 已注入)
  'effects_ledger_write',
  'audit_appender',
  'audit_compaction',
  // CAP-AS(W0-47 占位):S1 审计派生扫描 + 恢复扫描(= 终态效果恢复 + 审计派生扫描)在 worker 生产装配里真接线
  'audit_sweep',
  'recovery_scan',
  // W10b M3(W0-53 占位):准入子步在 worker 生产装配里真调用 `stepAdmission`(授权由专用铸造口铸出)
  'admission_wired',
  // W10b M4(W0-53 占位):授予输入 / 注入正文 / G11 读口有生产来源,提交前复核与判官读端有从生产装配入口跑到授予的用例
  'grant_input_source',
  'growth_guard',
  'judge_source',
  // W10b M4c(W0-53 占位):暂停解除后重授,授予在健康轮之间保持;V1b 仍缺两项真机键
  'canary_grant_durable',
  // W10b M4b(W0-53 占位):shadow 计数取自会话库 / 信号库,常驻占用取自权威记录与原子文件
  'shadow_counts_source',
  'deployed_residents',
  // 仅一次性实测构建(verify/w10b-field):真机条件尚未满足,本行不得合入主干
  'agent_version_source',
  'pi_canary_variant',
]);

/** 相位 `phase`(整数下标)尚缺的能力(按 `RSI_ASSEMBLY_CAPS` 顺序;越界 / 非整数相位 = 要求全部,默认拒绝) */
export function missingPhaseCaps(
  phase: number,
  wired: ReadonlySet<string> = RSI_PRODUCTION_WIRED_CAPS,
): RsiAssemblyCap[] {
  if (!Number.isInteger(phase) || phase < 0 || phase >= RSI_AUTO_PHASE_ORDER.length) {
    return [...RSI_ASSEMBLY_CAPS].filter((c) => !wired.has(c));
  }
  const need = new Set<RsiAssemblyCap>();
  RSI_AUTO_PHASE_ORDER.forEach((name, i) => {
    if (i <= phase) for (const c of RSI_PHASE_REQUIRES[name]) need.add(c);
  });
  return RSI_ASSEMBLY_CAPS.filter((c) => need.has(c) && !wired.has(c));
}

export class PhaseCapsMissingError extends Error {
  readonly code = 'RSI_PHASE_CAPS_MISSING';
  constructor(readonly missing: readonly RsiAssemblyCap[]) {
    super(`rsi phase caps missing: ${missing.join(',')}`);
  }
}

/** 缺能力 = 抛 {@link PhaseCapsMissingError}。`src/` 内没有生产调用方(运行期与合并前的拦截点见文件头);若日后接入装配,须放在任何写之前 */
export function assertPhaseCaps(
  phase: number,
  wired: ReadonlySet<string> = RSI_PRODUCTION_WIRED_CAPS,
): void {
  const missing = missingPhaseCaps(phase, wired);
  if (missing.length > 0) throw new PhaseCapsMissingError(missing);
}
