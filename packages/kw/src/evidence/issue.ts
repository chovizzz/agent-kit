import { KwError } from '../ports/errors.js';
import type {
  FieldName,
  IssuedRecord,
  JudgeRequest,
  JudgeResult,
  RecordAuthenticator,
  RejectedHint,
  SupportJudge,
  Verdict,
} from '../ports/types.js';
import { sha256Canonical } from '../util/hash.js';
import type { BoundEvidence } from './bind.js';
import { isHedgedText } from './hedge.js';

export type IssueDeps = {
  judge: SupportJudge;
  auth: Pick<RecordAuthenticator, 'sign'>;
  language: 'zh' | 'en';
  project: string;
};

export type IssueOutcome =
  | { kind: 'issued'; record: IssuedRecord; notes: { supersede_edge_rejected: boolean } }
  | { kind: 'gap'; code: 'semantic_unsupported' | 'judge_refused'; hint?: RejectedHint }
  | { kind: 'judge_failed'; cause: 'retryable' | 'protocol_error' | 'usage_unknown' };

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
export function buildJudgeRequest(b: BoundEvidence): JudgeRequest {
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
  return { chunk_text: b.chunk_text, quote: b.quote, fields };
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

/**
 * 签发(§5.4 处理规则表,按序检查)。语义判定是签发的必要条件:
 * 条件不满足整条丢弃并产生 RejectedHint;日期 / 作用域 / 取代目标不支持只降级。
 */
export async function issue(b: BoundEvidence, deps: IssueDeps): Promise<IssueOutcome> {
  // MUTATION-ANCHOR: M-JUDGE-SKIP
  const req = buildJudgeRequest(b);
  const res = await deps.judge.judge(req);
  if (res.kind === 'failed') {
    if (res.cause === 'policy_refusal') return { kind: 'gap', code: 'judge_refused' };
    return { kind: 'judge_failed', cause: res.cause };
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
    };
  }
  // 2. 陈述与值
  if (v.statement !== SUPPORTED || v.value !== SUPPORTED) {
    return {
      kind: 'gap',
      code: 'semantic_unsupported',
      hint: hintOf(b, deps.project, 'statement_or_value'),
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
  const hedged = isHedgedText(b.quote, deps.language) || isHedgedText(b.statement, deps.language);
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
    has_effective_statement: hasEffective,
    verdicts: v,
  });
  return { kind: 'issued', record, notes: { supersede_edge_rejected: edgeRejected } };
}
