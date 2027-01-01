/**
 * §21 个人层 schema(docs/contracts.md §21.3 / §21.4 / §21.6 / §21.9 / §21.10 / §21.12 与 §21.24 W0-1 … W0-12)。
 * W0 只落 schema 与示例(`test/contracts/registry.ts` 登记);**没有任何自动路径调用**——对应能力按 {@link RSI_CAPABILITY_PHASE} 到期前不存在。
 * 全部 `strictObject`:旧版读到未知键 → 校验失败(调用方按 `candidate_invalid` / `ledger_line_invalid` / `txn_invalid` 等 fail-closed 处理)。
 * 常量与枚举都在 `src/contracts/rsi.ts`(契约:不另起一份)。
 */
import { z } from 'zod';
import {
  IsoDateSchema,
  IsoTimestampSchema,
  RelPathSchema,
  RunIdSchema,
  SessionRefIdSchema,
  Sha256Schema,
} from './common.js';
import { JudgeSeenSchema } from './judge-signal.js';
import {
  RSI_AUDIT_KINDS,
  RSI_BOOTSTRAP_PHASES,
  RSI_CANDIDATE_CATEGORIES,
  RSI_CANARY_INJECT_MAX_BYTES,
  RSI_COMMIT_KINDS,
  RSI_COMMIT_PHASES,
  RSI_DEPLOY_STATES,
  RSI_GATE_REASONS,
  RSI_LEDGER_ARMS,
  RSI_LEDGER_EXCLUDED_REASONS,
  RSI_LIFECYCLE_STATES,
  RSI_REVOCATION_BY,
  RSI_REVOCATION_REASONS_BY,
  RSI_ROLLBACK_PHASES,
  RSI_SIGNATURE_MAX_TOKENS,
  RSI_TARGET_TERMINALS,
  RSI_TERMINAL_REASONS,
  RSI_TRANSITIONS_MAX,
  RSI_TRANSITION_REASONS_NORMAL,
  RSI_TRANSITION_REASONS_TERMINATING,
  RSI_WATCH_RESULTS,
  RSI_ADMISSION_FAIL_REASONS,
  RSI_ADMISSION_STATES,
  RSI_PROBE_SESSIONS,
  RsiAgentSchema,
  RsiCandidateIdSchema,
  RsiMarkerSchema,
  rsiG0Reasons,
  type RsiLifecycleState,
} from './rsi.js';

const NonNegInt = z.number().int().nonnegative();
const Hex = (n: number): z.ZodString => z.string().regex(new RegExp(`^[0-9a-f]{${n}}$`));
const GitSha = Hex(40);
const Prob = z.number().min(0).max(1);
const byteLen = (s: string): number => Buffer.byteLength(s, 'utf8');

/** 灰度只有 claude 与 pi 参与(R21-6.1) */
const GroupAgentSchema = z.enum(['claude', 'pi']);

// --- 枚举 schema ---
const LifecycleSchema = z.enum(RSI_LIFECYCLE_STATES);
const DeploySchema = z.enum(RSI_DEPLOY_STATES);
const TerminalReasonSchema = z.enum(RSI_TERMINAL_REASONS);
const TargetTerminalSchema = z.enum(RSI_TARGET_TERMINALS);

const TRANSITION_REASON_SET: ReadonlySet<string> = new Set<string>([
  ...RSI_TRANSITION_REASONS_NORMAL,
  ...RSI_TRANSITION_REASONS_TERMINATING,
  ...RSI_GATE_REASONS,
  ...rsiG0Reasons(),
]);
/** 转移原因码:封闭集合(R21-4.6 + R21-5.1 + N4-2) */
export const RsiTransitionReasonSchema = z
  .string()
  .refine((r) => TRANSITION_REASON_SET.has(r), '不是封闭枚举内的转移原因码');

// --- R21-3.7 PersonalLifecycleRecord ---
const DeployMapSchema = z.strictObject({
  claude: DeploySchema,
  pi: DeploySchema,
  codex: DeploySchema,
});
const WatchEntrySchema = z
  .strictObject({
    phase: z.enum(['pre', 'post']),
    started_at_session: NonNegInt,
    pre_sessions: NonNegInt,
    post_sessions: NonNegInt,
    result: z.enum(RSI_WATCH_RESULTS),
  })
  .nullable();
const TransitionSchema = z.strictObject({
  dim: z.enum(['lifecycle', 'deploy', 'rollback']),
  agent: RsiAgentSchema.optional(),
  from: z.string().min(1).max(64),
  to: z.string().min(1).max(64),
  at: IsoTimestampSchema,
  reason: RsiTransitionReasonSchema,
  idem_key: Hex(16),
});
/** W0-2:候选签名(来源聚类的机械判据;与 `AtomFrontmatter.signature` 无关) */
export const RsiClusterSignatureSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('tool'),
    tool_name: z.string().min(1).max(128),
    tool_error_class: z.string().min(1).max(64).optional(),
  }),
  z.strictObject({
    kind: z.literal('lesson'),
    rep_tokens: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(RSI_SIGNATURE_MAX_TOKENS)
      .refine((a) => a.every((x, i) => i === 0 || (a[i - 1] as string) < x), '升序且不重复'),
  }),
]);

/** R21-4.3 合法组合矩阵:`lifecycle` × 三 agent 的 `deploy`;非法一律拒绝(`candidate_invalid`) */
export function deployMatrixViolation(
  lifecycle: RsiLifecycleState,
  deploy: Readonly<Record<'claude' | 'pi' | 'codex', string>>,
): string | null {
  const vals = [deploy.claude, deploy.pi, deploy.codex];
  switch (lifecycle) {
    case 'proposed':
    case 'shadow':
    case 'blocked':
    case 'rejected':
    case 'expired':
    case 'rolled_back':
    case 'retired':
      return vals.every((v) => v === 'none') ? null : `${lifecycle} 要求三个 agent 全为 none`;
    case 'canary':
    case 'adopted':
      if (deploy.codex !== 'none') return `${lifecycle} 下 codex 恒为 none`;
      return vals.every((v) => v === 'none' || v === 'injected')
        ? null
        : `${lifecycle} 只允许 none | injected`;
    case 'stable':
      return null; // 六个取值全部合法(DeploySchema 已限定集合)
    case 'rolling_back':
    case 'retiring':
      return vals.every((v) => v === 'none' || v === 'removal_pending')
        ? null
        : `${lifecycle} 只允许 none | removal_pending`;
  }
}

const TERMINAL_STATES: ReadonlySet<string> = new Set([
  'rejected',
  'expired',
  'rolled_back',
  'retired',
]);

export const PersonalLifecycleRecordSchema = z
  .strictObject({
    schema_version: z.literal(1),
    id: RsiCandidateIdSchema,
    category: z.enum(RSI_CANDIDATE_CATEGORIES),
    lifecycle: LifecycleSchema,
    deploy: DeployMapSchema,
    watch: z.strictObject({
      claude: WatchEntrySchema,
      pi: WatchEntrySchema,
      codex: WatchEntrySchema,
    }),
    rollback: z
      .strictObject({
        phase: z.enum(RSI_ROLLBACK_PHASES),
        reason: RsiTransitionReasonSchema,
        target_terminal: TargetTerminalSchema,
      })
      .nullable(),
    target_paths: z.array(RelPathSchema.max(256)).min(1).max(4),
    content_sha256: Sha256Schema,
    fp_hmac: Hex(16),
    cluster_id: z.string().min(1).max(128),
    case_set_sha256: Sha256Schema.nullable(),
    blocked_from: LifecycleSchema.nullable(),
    transitions: z.array(TransitionSchema).max(RSI_TRANSITIONS_MAX),
    transitions_dropped: NonNegInt,
    terminal_reason: TerminalReasonSchema.nullable(),
    overlaps_preset: z.boolean(),
    /** N4-2(R20-18.33):候选 ↔ 暂存提案关联;缺失 = null = 不消费不展示;创建时写入、之后不可变 */
    source_proposal: z
      .strictObject({ run_id: RunIdSchema, proposal_id: z.string().min(1).max(128) })
      .nullable()
      .optional(),
    /** W0-2:创建时写入、之后不可变;缺失 = 旧版记录(不参与 G6 / shadow) */
    cluster_signature: RsiClusterSignatureSchema.optional(),
    /**
     * W0-43:候选证据摘要(`sha256(canonicalJson(按 (sig, excerpt) 升序的 {sig, excerpt} 列表))`);创建时写入、之后不可变;
     * 缺失 = 旧版记录 = 不参与增影响(与本字段出现之前的记录逐字节相同)。
     */
    evidence_sha256: Sha256Schema.optional(),
    /**
     * W0-32:创建审计的独立待办(创建那次源提交一起持久化,不受 256 条窗口影响;审计行落地后由结算删键)。
     * 缺失 = 没有待办(与本字段出现之前的记录逐字节相同;清除 = 删键,不写 null)。内容恰为创建条目的 `at` 与 `idem_key`(其余字段是常量,审计行由它确定性派生)。
     */
    creation_audit_pending: z
      .strictObject({ at: IsoTimestampSchema, idem_key: Hex(16) })
      .optional(),
  })
  .superRefine((r, ctx) => {
    // W0-32:待办与窗口头部的创建条目是同一个事实的两份,必须全等(不一致 = 记录非法,不静默二选一)。创建条目的形状与 `candidate-record.ts` 的 CREATION_FROM 一致(schema 在 contracts 层,不 import personal/)
    const head = r.transitions[0];
    const p = r.creation_audit_pending;
    if (
      p !== undefined &&
      head !== undefined &&
      head.dim === 'lifecycle' &&
      head.from === 'none' &&
      head.to === 'proposed' &&
      head.reason === 'ingested' &&
      (head.at !== p.at || head.idem_key !== p.idem_key)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['creation_audit_pending'],
        message: '待办与创建条目的 at / idem_key 不一致',
      });
    }
    // W0-32:待办的 idem_key 与窗口内某个**非创建**转移的审计键相同 → 对账会把创建行静默当成该转移,记录非法
    if (p !== undefined) {
      const clash = r.transitions.some(
        (t) =>
          t.idem_key === p.idem_key &&
          !(
            t.dim === 'lifecycle' &&
            t.from === 'none' &&
            t.to === 'proposed' &&
            t.reason === 'ingested'
          ),
      );
      if (clash) {
        ctx.addIssue({
          code: 'custom',
          path: ['creation_audit_pending'],
          message: '待办的 idem_key 与非创建转移的键相同',
        });
      }
    }
    const v = deployMatrixViolation(r.lifecycle, r.deploy);
    if (v !== null) ctx.addIssue({ code: 'custom', path: ['deploy'], message: v });
    if ((r.lifecycle === 'rolling_back' || r.lifecycle === 'retiring') && r.rollback === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['rollback'],
        message: `${r.lifecycle} 必须带 rollback 记录`,
      });
    }
    if ((r.blocked_from !== null) !== (r.lifecycle === 'blocked')) {
      ctx.addIssue({
        code: 'custom',
        path: ['blocked_from'],
        message: '仅 blocked 状态带 blocked_from',
      });
    }
    if (TERMINAL_STATES.has(r.lifecycle) && r.terminal_reason === null) {
      ctx.addIssue({ code: 'custom', path: ['terminal_reason'], message: '终态必须带终态理由' });
    }
    if (!TERMINAL_STATES.has(r.lifecycle) && r.terminal_reason !== null) {
      ctx.addIssue({ code: 'custom', path: ['terminal_reason'], message: '非终态不得带终态理由' });
    }
  });
export type PersonalLifecycleRecord = z.infer<typeof PersonalLifecycleRecordSchema>;

// --- R21-3.6a / W0-5 提交 journal ---
export const PersonalCommitJournalSchema = z
  .strictObject({
    schema_version: z.literal(1),
    txn_id: Hex(16),
    kind: z.enum(RSI_COMMIT_KINDS),
    candidate_ids: z.array(RsiCandidateIdSchema).max(64),
    ref: z.literal('refs/heads/rsi'),
    old_head: GitSha.nullable(),
    target_tree: GitSha,
    new_commit: GitSha.nullable(),
    phase: z.enum([...new Set([...RSI_COMMIT_PHASES, ...RSI_BOOTSTRAP_PHASES])] as [
      string,
      ...string[],
    ]),
    at: IsoTimestampSchema,
  })
  .superRefine((j, ctx) => {
    const boot = j.kind === 'bootstrap';
    const phases: readonly string[] = boot ? RSI_BOOTSTRAP_PHASES : RSI_COMMIT_PHASES;
    if (!phases.includes(j.phase)) {
      ctx.addIssue({
        code: 'custom',
        path: ['phase'],
        message: `${j.kind} 的 phase 不在其状态机内`,
      });
    }
    if (boot && j.old_head !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['old_head'],
        message: 'bootstrap 无旧引用(old_head 必须为 null)',
      });
    }
    if (!boot && j.old_head === null) {
      ctx.addIssue({ code: 'custom', path: ['old_head'], message: '非 bootstrap 必须带 old_head' });
    }
    // 提交对象在 `objects_written`(commit-tree)时已存在;bootstrap 在 `committed` 起已存在:此后的 journal 必须能指明它
    const needsCommit = boot
      ? j.phase === 'committed' || j.phase === 'recorded'
      : j.phase !== 'planned';
    if (needsCommit && j.new_commit === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['new_commit'],
        message: `${j.kind} 的 ${j.phase} 阶段必须带 new_commit`,
      });
    }
  });
export type PersonalCommitJournal = z.infer<typeof PersonalCommitJournalSchema>;

/** `rsi-personal/head.json`(R21-3.2) */
export const PersonalHeadSchema = z.strictObject({
  schema_version: z.literal(1),
  head: GitSha,
  owner_repo_fp: Hex(16),
});
export type PersonalHead = z.infer<typeof PersonalHeadSchema>;

/** `rsi-personal/txn/<id>.json`(R21-9.1;字段由 W0-7 补定) */
export const PersonalTxnSchema = z.strictObject({
  schema_version: z.literal(1),
  txn_id: Hex(16),
  candidate_id: RsiCandidateIdSchema,
  kind: z.enum(['rollback', 'clear', 'reconcile', 'identity_change']),
  reason: RsiTransitionReasonSchema,
  target_terminal: TargetTerminalSchema,
  phase: z.enum(RSI_ROLLBACK_PHASES),
  identity12: Hex(12).nullable(),
  at: IsoTimestampSchema,
  /**
   * W0-20:首次写 journal 时一起落盘的恢复事实(旧 journal 缺失时按 W7 的兜底还原;W7 起写入方必须带)。
   * - `content_sha256`:该候选被撤销的内容哈希(写撤销凭据要用,不依赖仓库可读)
   * - `by`:撤销来源(W0-17 来源保留)
   * - `terminal_event`:触发回滚的终止事件(含证据)。契约层只校验是 JSON 对象;续做时由转移引擎的事件 schema 校验,不合规 = txn 不合规(fail-closed)
   */
  content_sha256: Sha256Schema.optional(),
  by: z.enum(RSI_REVOCATION_BY).optional(),
  terminal_event: z.record(z.string(), z.unknown()).optional(),
});
export type PersonalTxn = z.infer<typeof PersonalTxnSchema>;

/** `rsi-personal/revocations.jsonl` 的一行(R21-9.5) */
export const RsiRevocationLineSchema = z
  .strictObject({
    at: IsoTimestampSchema,
    candidate_id: RsiCandidateIdSchema,
    content_sha256: Sha256Schema,
    identity12: Hex(12).nullable(),
    reason: RsiTransitionReasonSchema,
    by: z.enum(RSI_REVOCATION_BY),
  })
  // W0-17:reason 必须是该写入方允许的终止原因(正常转移码、G 码、identity_changed 一律拒绝)
  .refine((l) => RSI_REVOCATION_REASONS_BY[l.by].includes(l.reason), {
    message: 'revocation_reason_not_allowed_for_by',
    path: ['reason'],
  });
export type RsiRevocationLine = z.infer<typeof RsiRevocationLineSchema>;

// --- R21-6.4 分组账 ---
const AssignLineSchema = z
  .strictObject({
    kind: z.literal('assign'),
    at: IsoTimestampSchema,
    agent: GroupAgentSchema,
    marker: RsiMarkerSchema.nullable(),
    candidate_id: RsiCandidateIdSchema.nullable(),
    arm: z.enum(RSI_LEDGER_ARMS),
    reason: z.enum(RSI_LEDGER_EXCLUDED_REASONS).nullable(),
    p: Prob,
    background_fp: Hex(16),
    background_fp_ex: Hex(16),
    policy_fp: Sha256Schema,
    case_set_sha256: Sha256Schema.nullable(),
    overlaps_preset: z.boolean(),
    hint_version: NonNegInt,
    /** W0-18:探针行绑定本代代号与票号(其余行为 null);worker 只认与当前代、未重复票号对得上的探针行 */
    probe_generation: NonNegInt.nullable(),
    probe_ticket: z.number().int().min(1).max(RSI_PROBE_SESSIONS).nullable(),
  })
  .superRefine((l, ctx) => {
    const bad = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if (l.arm === 'excluded') {
      if (l.reason === null) return bad('reason', 'excluded 必须带原因码');
      if (l.p !== 0) bad('p', 'excluded 的 p 恒为 0');
      const probe = l.reason === 'admission_probe';
      // W0-18:探针行必须同时带代号与票号、overlaps_preset 恒 false;非探针 excluded 行两者都为 null
      if (probe) {
        if (l.probe_generation === null || l.probe_ticket === null)
          bad('probe_ticket', '探针行必须同时带 probe_generation 与 probe_ticket');
        if (l.overlaps_preset)
          bad('overlaps_preset', '探针行与候选无关,overlaps_preset 恒为 false');
      } else if (l.probe_generation !== null || l.probe_ticket !== null) {
        bad('probe_ticket', '非探针行的 probe_generation / probe_ticket 必须都为 null');
      }
      // W0-3:探针行是唯一「marker 非空且 candidate_id 为 null」的情形,反之亦然
      if (probe !== (l.marker !== null && l.candidate_id === null)) {
        bad('marker', 'admission_probe 行 ⇔ marker 非空且 candidate_id 为 null');
      }
      if (!probe && (l.marker !== null || l.candidate_id === null)) {
        bad('marker', '非探针的 excluded 行:marker 为 null、candidate_id 非空(未输出标记)');
      }
    } else {
      if (l.reason !== null) bad('reason', 'treat / control 的 reason 为 null');
      if (l.probe_generation !== null || l.probe_ticket !== null)
        bad('probe_ticket', 'treat / control 的 probe_generation / probe_ticket 为 null');
      if (l.marker === null || l.candidate_id === null)
        bad('marker', 'treat / control 必须带 marker 与 candidate_id');
      if (l.p <= 0) bad('p', 'treat / control 的 p > 0');
    }
  });
const StopLineSchema = z
  .strictObject({
    kind: z.literal('stop'),
    at: IsoTimestampSchema,
    candidate_id: RsiCandidateIdSchema,
    reason: RsiTransitionReasonSchema,
    revocation_ref: Hex(16).nullable(),
  })
  .superRefine((l, ctx) => {
    const reconciled = l.reason === 'revocation_reconciled';
    if (reconciled !== (l.revocation_ref !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['revocation_ref'],
        message: 'reason=revocation_reconciled ⇔ revocation_ref 必填(对账行),普通 stop 行为 null',
      });
    }
  });
export const RsiCanaryLedgerLineSchema = z.discriminatedUnion('kind', [
  AssignLineSchema,
  StopLineSchema,
]);
export type RsiCanaryLedgerLine = z.infer<typeof RsiCanaryLedgerLineSchema>;

/** `.state/rsi/canary.json`(R21-6.10;W0-18 起十二键,追加 `overlaps_preset`) */
export const CanaryDocSchema = z.strictObject({
  candidate_id: RsiCandidateIdSchema,
  content_sha256: Sha256Schema,
  body: z
    .string()
    .min(1)
    .refine((s) => byteLen(s) <= RSI_CANARY_INJECT_MAX_BYTES, '正文超过注入上限'),
  content_sha12: Hex(12),
  p_by_agent: z.strictObject({ claude: Prob.optional(), pi: Prob.optional() }),
  agents_inject: z.array(GroupAgentSchema).max(2),
  background_fp: Hex(16),
  background_fp_ex: Hex(16),
  policy_fp: Sha256Schema,
  revocation_gen: NonNegInt,
  generation: NonNegInt,
  /** W0-18:G4 算出的「与预置技能功能重叠」,hint 原样抄进 treat / control 账行 */
  overlaps_preset: z.boolean(),
});
export type CanaryDoc = z.infer<typeof CanaryDocSchema>;

/** `.state/rsi/canary-admission.json`(W0-3;唯一写入方 worker) */
const AdmissionEntrySchema = z
  .strictObject({
    state: z.enum(RSI_ADMISSION_STATES),
    shape_version: z.string().min(1).max(64),
    agent_version: z.string().min(1).max(64).nullable(),
    /** 探针代数:worker 每次重新 armed 加 1;票号 `<generation>-<i>`(i = 1..tickets),旧代的票作废 */
    generation: NonNegInt,
    armed_at: IsoTimestampSchema,
    probe_expires_at: IsoTimestampSchema,
    tickets: z.literal(RSI_PROBE_SESSIONS),
    decided_at: IsoTimestampSchema.nullable(),
    reason: z.enum(RSI_ADMISSION_FAIL_REASONS).nullable(),
  })
  .superRefine((e, ctx) => {
    const bad = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    if ((e.state === 'probing') !== (e.decided_at === null))
      bad('decided_at', '仅 probing 的 decided_at 为 null');
    if ((e.state === 'failed') !== (e.reason !== null)) bad('reason', '仅 failed 带原因');
  });
export const CanaryAdmissionSchema = z.strictObject({
  schema_version: z.literal(1),
  agents: z.strictObject({
    claude: AdmissionEntrySchema.optional(),
    pi: AdmissionEntrySchema.optional(),
  }),
});
export type CanaryAdmission = z.infer<typeof CanaryAdmissionSchema>;

// --- R21-3.8 工作副本 ---
export const CandidateWorkingCopySchema = z.strictObject({
  schema_version: z.literal(1),
  id: RsiCandidateIdSchema,
  cluster_signature: RsiClusterSignatureSchema,
  source: z.strictObject({ run_id: RunIdSchema, proposal_id: z.string().min(1).max(128) }),
  shadow: z.strictObject({
    sessions: NonNegInt,
    hits: NonNegInt,
    /** 首次达标日:只用于展示与排队排序,不参与授权或到期(W0-13) */
    canary_ready_since: IsoDateSchema.nullable(),
    /** 因全局名额被占而排队的起算 UTC 日(`g7_queued`):只有它驱动 30 日到期;不累计,资格中断或 W0-13 列出的入口后清零 */
    queued_since: IsoDateSchema.nullable(),
  }),
  evidence: z.strictObject({
    sessions: z.array(SessionRefIdSchema).max(256),
    days: z.array(IsoDateSchema).max(256),
  }),
  stats: z.strictObject({
    sessions_observed: NonNegInt,
    sessions_treat: NonNegInt,
    sessions_control: NonNegInt,
    bytes_injected: NonNegInt,
  }),
  repo_removal_deferred: z.boolean(),
  /** W0-27(订正 R21-3.8):上一次已写审计的判官裁决评估结果;可选,缺失 = 从未评估;工作副本可重建,丢了只多一行基线;永不参与安全判定 */
  judge_seen: JudgeSeenSchema.optional(),
});
export type CandidateWorkingCopy = z.infer<typeof CandidateWorkingCopySchema>;

// --- R21-12.10 审计 ---
export const RsiAuditLineSchema = z.strictObject({
  at: IsoTimestampSchema,
  kind: z.enum(RSI_AUDIT_KINDS),
  id: z.string().min(1).max(128),
  /**
   * 事件身份(§21.24 W0-26:可选字段,无存量故不版本化):产生这一行的转移条目的 `idem_key`(与 `transitions[].idem_key` 同值)。
   * 「`kind=transition` 行与保护标记行必带」是**写侧**规则(审计追加器校验),不是 schema refine:读侧对无键行容忍。
   */
  idem_key: Hex(16).optional(),
  dim: z.enum(['lifecycle', 'deploy', 'rollback']).optional(),
  agent: RsiAgentSchema.optional(),
  from: z.string().min(1).max(64).optional(),
  to: z.string().min(1).max(64).optional(),
  reason: z.string().min(1).max(64).optional(),
  hashes: z.array(Hex(16)).max(16).optional(),
  counts: z.record(z.string().max(64), NonNegInt).optional(),
  seed: z
    .string()
    .regex(/^[0-9a-f]{8,64}$/)
    .optional(),
  exec: z
    .strictObject({
      started_at: IsoTimestampSchema,
      ended_at: IsoTimestampSchema,
      exit_code: z.number().int(),
      duration_ms: NonNegInt,
      cpu_ms: NonNegInt,
      max_rss_kib: NonNegInt,
      post_check: z.enum(['pass', 'undeclared_write', 'unchecked', 'error']),
    })
    .optional(),
});
export type RsiAuditLine = z.infer<typeof RsiAuditLineSchema>;

// --- §21 W0-22 第 7 条:`rsi auto status` 的物化视图 `.state/rsi/auto-view.json`(0600;写入方 worker 归部署组装块,本期只读) ---
/** `AutoView.protection_marks[].mark`(W0-22 第 9 / 14 条的两个审计标记值) */
export const RSI_PROTECTION_MARKS = Object.freeze([
  'protection_unknown',
  'protection_unclassified',
] as const);
/**
 * 物化视图,**不是实时权威**(缺失 / 陈旧 / 损坏的语义见 `src/rsi/auto/read/view-read.ts`)。只含计数、枚举、id、哈希、时间。
 * `pipeline` / `budget` / `cost` / `canary` / `last_rollback` 的口径等同 R21-13.1 原文(W0-24 钉住具体键)。
 */
export const AutoViewSchema = z.strictObject({
  schema_version: z.literal(1),
  as_of: IsoTimestampSchema,
  record_oid: GitSha,
  pipeline: z.strictObject({
    /** 各 `lifecycle` 状态的候选计数(键 = 状态名) */
    states: z.record(z.string().max(32), NonNegInt),
    /** 近 30 个 UTC 日进入四个终态的计数 */
    last30d: z.strictObject({
      rejected: NonNegInt,
      rolled_back: NonNegInt,
      expired: NonNegInt,
      retired: NonNegInt,
    }),
  }),
  budget: z.strictObject({ used_pct: z.number().min(0).max(100) }),
  cost: z.strictObject({ injected_bytes_mean: NonNegInt, s2_count: NonNegInt }),
  canary: z
    .strictObject({ id: RsiCandidateIdSchema, treat: NonNegInt, control: NonNegInt })
    .nullable(),
  last_rollback: z
    .strictObject({
      id: RsiCandidateIdSchema,
      at: IsoTimestampSchema,
      reason: z.string().min(1).max(64),
    })
    .nullable(),
  rolling_back: z
    .array(
      z.strictObject({
        id: RsiCandidateIdSchema,
        content_sha256: Sha256Schema,
        origin_reason: z.string().min(1).max(64),
        target_terminal: z.enum(RSI_TARGET_TERMINALS),
        entered_at: IsoTimestampSchema,
      }),
    )
    .max(64),
  rolling_back_truncated: z.boolean(),
  protection_marks: z
    .array(
      z.strictObject({
        id: RsiCandidateIdSchema,
        mark: z.enum(RSI_PROTECTION_MARKS),
        at: IsoTimestampSchema,
      }),
    )
    .max(64),
  protection_marks_truncated: z.boolean(),
  /**
   * W0-53 M4c(add-only,可选):推迟到下一轮过闸的 `proposed` 候选条数,键 = 原因。**只在有推迟时写这个键**(不写 = 0 条),
   * 所以平时写出的视图与旧版逐键相同。
   */
  gate_deferred: z
    .strictObject({
      /** 有回滚还没清完部署(个人步 ⑤ 的 `queued:rollback_pending`) */
      rollback_pending: z.number().int().positive(),
    })
    .optional(),
});
export type AutoView = z.infer<typeof AutoViewSchema>;

// --- R21-11.3 / R21-11.4 ---
export const RsiVetoDocSchema = z.strictObject({
  schema_version: z.literal(1),
  entries: z
    .array(
      z.strictObject({
        candidate_id: RsiCandidateIdSchema,
        fp_hmac: Hex(16),
        near_fp: z.array(Hex(8)).max(64),
        at: IsoTimestampSchema,
      }),
    )
    .max(1000),
});
export type RsiVetoDoc = z.infer<typeof RsiVetoDocSchema>;

export const RsiTombstonesSchema = z.strictObject({
  schema_version: z.literal(1),
  entries: z
    .array(
      z.strictObject({
        id: RsiCandidateIdSchema,
        terminal: z.enum(['rejected', 'expired', 'rolled_back', 'retired']),
        reason: TerminalReasonSchema,
        at: IsoTimestampSchema,
      }),
    )
    .max(5000)
    .refine((a) => new Set(a.map((e) => e.id)).size === a.length, 'id 不得重复'),
});
export type RsiTombstones = z.infer<typeof RsiTombstonesSchema>;
