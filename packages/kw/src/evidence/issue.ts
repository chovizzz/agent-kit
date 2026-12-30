import { KwError } from '../ports/errors.js';
import type {
  FieldName,
  IssuedRecord,
  JudgeRequest,
  JudgeResult,
  RecordAuthenticator,
  RejectedHint,
  SourceSubject,
  StatedBlock,
  StatedHold,
  SupportJudge,
  Verdict,
} from '../ports/types.js';
import { sha256Canonical } from '../util/hash.js';
import type { BoundEvidence } from './bind.js';
import { isHedgedText } from './hedge.js';
import { blocksOf, guardStated, markStated } from './stated.js';
import type { StatedContext } from './stated.js';

export type IssueDeps = {
  judge: SupportJudge;
  auth: Pick<RecordAuthenticator, 'sign'>;
  language: 'zh' | 'en';
  project: string;
  /** §24:来源在封存清单里是 `stated` 时才给。缺席 = `explicit`,走原路径,记录逐字节不变。 */
  stated?: StatedContext;
  /** §29:来源在封存清单里的主体声明。只写进判定请求,本函数的任何规则都不看它:没有免判,实体照样逐项核。 */
  subject?: SourceSubject;
};

/**
 * `holds`(§24):只在 `stated` 来源出现。没有签发、或记录落在另一个作用域时,用它让合并看得见这个值。
 * 合并(C3)必须收下全部 `holds`;漏收等于放宽。
 */
export type IssueOutcome =
  | {
      kind: 'issued';
      record: IssuedRecord;
      notes: { supersede_edge_rejected: boolean };
      holds?: readonly StatedHold[];
    }
  | {
      kind: 'gap';
      code: 'semantic_unsupported' | 'judge_refused' | 'value_negated';
      hint?: RejectedHint;
      holds?: readonly StatedHold[];
    }
  | {
      kind: 'judge_failed';
      cause: 'retryable' | 'protocol_error' | 'usage_unknown';
      holds?: readonly StatedHold[];
    };

export function factIdOf(
  project: string,
  entityType: string,
  entityKey: string,
  attribute: string,
  scope: string,
): string {
  return 'f-' + sha256Canonical([project, entityType, entityKey, attribute, scope]).slice(0, 24);
}

/** 判定请求:`fields` 恒含 entity 与 attribute,其余按候选实际携带的字段加入(§5.4)。 */
export function buildJudgeRequest(b: BoundEvidence, subject?: SourceSubject): JudgeRequest {
  const fields: Partial<Record<FieldName, string>> = {
    entity: `${b.entity_type}:${b.entity_key}`,
    attribute: b.attribute,
    statement: b.statement,
    value: b.value,
  };
  if (b.effective_claimed) fields.effective = b.statement;
  if (b.effective_date !== undefined) fields.effective_date = b.effective_date;
  if (b.scope_claimed) fields.scope = b.scope;
  if (b.supersedes) fields.supersedes_target = b.supersedes.target_value;
  return {
    chunk_text: b.chunk_text,
    quote: b.quote,
    fields,
    // MUTATION-ANCHOR: M-SUBJ-JUDGE-REQ(不带声明 -> 判定器看不到主体从哪来)
    ...(subject !== undefined ? { source_subject: subject } : {}),
  };
}

/** 判定器契约:ok 的 verdicts 必须覆盖 req.fields 的每个键,否则 E_JUDGE_INCOMPLETE(fake 与真判定器同样被拒)。 */
export function assertVerdictCoverage(
  req: JudgeRequest,
  res: Extract<JudgeResult, { kind: 'ok' }>,
): void {
  // MUTATION-ANCHOR: M-JUDGE-COVER
  for (const k of Object.keys(req.fields) as FieldName[]) {
    if (res.verdicts[k] === undefined) throw new KwError('E_JUDGE_INCOMPLETE', { field: k });
  }
}

const SUPPORTED: Verdict = 'supported';

function hintOf(b: BoundEvidence, project: string, reason: string): RejectedHint {
  return {
    fact_id: factIdOf(project, b.entity_type, b.entity_key, b.attribute, b.scope),
    authority: b.authority,
    ...(b.effective_date !== undefined ? { effective_date: b.effective_date } : {}),
    value_norm: b.value_norm,
    reason,
  };
}

/** 候选涉及的每个作用域各一条提示(自带作用域时是两个),去掉记录已经落在的那个。 */
function holdsOf(
  b: BoundEvidence,
  project: string,
  reason: StatedHold['reason'],
  blocks: readonly StatedBlock[],
  coveredScope?: string,
): StatedHold[] {
  // MUTATION-ANCHOR: M-CUR-NEGATION-UNDATED(带上候选自报的日期 -> 编造的旧日期可让提示失效)
  // MUTATION-ANCHOR: M-CUR-HOLD-SCOPES(只发一个作用域 -> 自拟作用域把竞争值藏到别的键上)
  return [...new Set([b.scope, b.source_scope])]
    .filter((s) => s !== coveredScope)
    .map((s) => ({
      fact_id: factIdOf(project, b.entity_type, b.entity_key, b.attribute, s),
      authority: b.authority,
      value_norm: b.value_norm,
      reason,
      blocks,
    }));
}

/**
 * 签发(§5.4 处理规则表,按序检查)。语义判定是签发的必要条件:
 * 条件不满足整条丢弃并产生 RejectedHint;日期 / 作用域 / 取代目标不支持只降级。
 */
export async function issue(b: BoundEvidence, deps: IssueDeps): Promise<IssueOutcome> {
  // MUTATION-ANCHOR: M-CUR-EXPLICIT-BYTES(缺 stated 也走护栏 -> explicit 来源的签发结果与旧函数不同)
  const guard = deps.stated === undefined ? undefined : guardStated(b, deps.stated);
  if (guard?.negated === true) {
    // 先于判定器:判定器认出否定时会以 semantic_unsupported 返回,「原文否定了这个值」就丢了
    // 被否定的值与旧值同样处理,再加上原文里已经看出来的其他阻断
    const blocks = blocksOf(new Set([...guard.hits, 'stale_value' as const]));
    const holds = holdsOf(b, deps.project, 'negated', blocks);
    return { kind: 'gap', code: 'value_negated', holds };
  }
  // MUTATION-ANCHOR: M-CUR-HOLD-UNVERIFIED(去掉 -> 没判成的竞争值不留痕,同键的另一个值可以上位)
  const unverified =
    guard === undefined
      ? {}
      : // MUTATION-ANCHOR: M-CUR-HOLD-BLOCKS(只给 other_value -> 判定器越是认出旧值、未来值,同值阻断反而丢失)
        { holds: holdsOf(b, deps.project, 'not_verified', blocksOf(guard.hits)) };
  // MUTATION-ANCHOR: M-JUDGE-SKIP
  const req = buildJudgeRequest(b, deps.subject);
  const res = await deps.judge.judge(req);
  if (res.kind === 'failed') {
    if (res.cause === 'policy_refusal')
      return { kind: 'gap', code: 'judge_refused', ...unverified };
    return { kind: 'judge_failed', cause: res.cause, ...unverified };
  }
  assertVerdictCoverage(req, res);
  const v = res.verdicts;
  // 1. 归属:实体与属性任一非 supported -> 整条丢弃(防止「真引文挂错实体 / 属性」)
  // MUTATION-ANCHOR: M-JUDGE-ENTITY
  if (v.entity !== SUPPORTED || v.attribute !== SUPPORTED) {
    return {
      kind: 'gap',
      code: 'semantic_unsupported',
      hint: hintOf(b, deps.project, 'entity_or_attribute'),
      ...unverified,
    };
  }
  // 2. 陈述与值
  if (v.statement !== SUPPORTED || v.value !== SUPPORTED) {
    return {
      kind: 'gap',
      code: 'semantic_unsupported',
      hint: hintOf(b, deps.project, 'statement_or_value'),
      ...unverified,
    };
  }
  // 3. 生效:仅当候选声明了生效语义且判定器核实
  // MUTATION-ANCHOR: M-JUDGE-EFFECTIVE
  const hasEffective = b.effective_claimed && v.effective === SUPPORTED;
  // 4. 日期:缺失或非 supported -> 只去掉日期,不影响 has_effective_statement
  // MUTATION-ANCHOR: M-JUDGE-DATE
  const date =
    b.effective_date !== undefined && v.effective_date === SUPPORTED ? b.effective_date : undefined;
  // 5. 作用域:非 supported 回退源的 scope 规则值(此处 b.scope 已含回退,故需区分候选自带的值)
  // 6. 取代目标
  // MUTATION-ANCHOR: M-JUDGE-SUPTARGET
  const keepEdge = b.supersedes !== undefined && v.supersedes_target === SUPPORTED;
  const edgeRejected = b.supersede_edge_rejected || (b.supersedes !== undefined && !keepEdge);
  // `explicit` 沿用词表 v1(含检查 statement);`stated` 只看护栏窗口里的草案词(§24)
  // MUTATION-ANCHOR: M-CUR-NO-STATEMENT(stated 也查 statement -> 结论随模型措辞变)
  const hedged =
    guard === undefined
      ? isHedgedText(b.quote, deps.language) || isHedgedText(b.statement, deps.language)
      : guard.draft;
  // 到这里四项必要判定都已 supported,才允许产生带拒绝标记的签发记录
  const mark = guard === undefined ? undefined : markStated(b, guard, v);
  const rejected = mark !== undefined && 'stated_reject' in mark ? mark : undefined;
  const scope = b.scope_claimed && v.scope !== SUPPORTED ? b.source_scope : b.scope;

  const claim: IssuedRecord['claim'] = {
    entity_type: b.entity_type,
    entity_key: b.entity_key,
    attribute: b.attribute,
    scope,
    value: b.value,
    value_norm: b.value_norm,
    statement: b.statement,
    statement_type: b.statement_type,
    ...(date !== undefined ? { effective_date: date } : {}),
    ...(keepEdge && b.supersedes
      ? {
          supersedes: {
            target_value_norm: b.supersedes.target_value_norm,
            evidence: b.supersedes.evidence,
          },
        }
      : {}),
  };
  const record_id = sha256Canonical({
    evidence_id: b.evidence.evidence_id,
    entity_type: b.entity_type,
    entity_key_norm: b.entity_key,
    attribute: b.attribute,
    value_norm: b.value_norm,
    scope,
  }).slice(0, 32);
  const record = deps.auth.sign({
    v: 1,
    record_id,
    evidence: b.evidence,
    quote: b.quote,
    claim,
    authority: b.authority,
    hedged,
    // MUTATION-ANCHOR: M-CUR-BOTH-GATES(只关新入口 -> 被护栏拒绝的陈述仍可凭自报生效现行并产生取代边)
    has_effective_statement: hasEffective && rejected === undefined,
    verdicts: v,
    ...mark,
  });
  const holds =
    rejected === undefined
      ? []
      : holdsOf(b, deps.project, rejected.stated_reject, rejected.stated_blocks, scope);
  return {
    kind: 'issued',
    record,
    notes: { supersede_edge_rejected: edgeRejected },
    ...(holds.length > 0 ? { holds } : {}),
  };
}
