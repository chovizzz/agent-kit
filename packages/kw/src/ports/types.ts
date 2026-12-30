/** 1a 冻结的数据类型(ROADMAP「1a → 1b 冻结线」)。1b 只能新增字段,不能改义。 */

export type Span = { start: number; end: number }; // 冻结文件字节区间,半开

export type Format = 'markdown' | 'text' | 'json' | 'csv';
export type StatementType = 'status' | 'decision' | 'reason' | 'pitfall' | 'location';

export type FieldRef =
  | { kind: 'json'; record_index: number; pointer: string }
  | { kind: 'csv'; record_index: number; column: number };

export type ScopeRule =
  { kind: 'none' } | { kind: 'fixed'; value: string } | { kind: 'path_segment'; index: number };

export type ManifestFile = {
  path: string;
  source_id: string;
  frozen_sha256: string;
  bytes: number;
  format: Format;
  authority: number;
  scope: string;
  redactions: Array<{ rule: string; count: number }>;
};

/** 封存时生效的结构化解析参数(§3.5,1b 新增;只增不改)。csv 源与 json 源各自一种形状。 */
export type ManifestParseCsv = {
  delimiter: string;
  header: boolean;
  key_column?: string | number;
  duplicate_key: 'reject' | 'disambiguate';
};
export type ManifestParseJson = {
  records_pointer: string;
  key_pointer?: string;
  duplicate_key: 'reject' | 'disambiguate';
};
export type ManifestParse = ManifestParseCsv | ManifestParseJson;

/** 来源的现行口径(§24):`explicit` = 须有明确生效语句(缺省);`stated` = 核对属实的陈述即现行。 */
export type SourceCurrency = 'explicit' | 'stated';

/** 来源主体的配置声明(§29):这个来源的文档讲的是谁。是配置不是原文;抽取与判定请求都把它标为声明。 */
export type SourceSubject = { type: string; key: string };

export type Manifest = {
  /** 5 = 至少一个来源声明了主体(§29);4 = 没有声明而至少一个来源为 `stated`(§24 第 2 条);其余清单写 3。 */
  kw_contract: 1 | 2 | 3 | 4 | 5;
  snapshot_id: string;
  generation: number;
  created_at: string;
  project: string;
  corpus: 'real' | 'fixture';
  sources: Array<{
    id: string;
    category: string;
    authority: number;
    format: Format;
    scope_rule: ScopeRule;
    /** 1b 新增:仅 json / csv 源带。缺失 = 1a 产物,读取处(parseParamsOf)拒绝。 */
    parse?: ManifestParse;
    /** §24:只写 `stated`;缺键即 `explicit`。读取一律经 `source/currency.ts` 的 `currencyOf`。 */
    currency?: 'stated';
    /** §29:只有声明了才出键。读取一律经 `source/subject.ts` 的 `subjectOf`。 */
    subject?: SourceSubject;
  }>;
  files: ManifestFile[];
  private_sha256: string;
  skipped: Array<{ path: string; reason: string }>;
  rejected: Array<{ path: string; reason: string }>;
  manifest_sha256: string;
};

/** 块内一个「贡献单元」:contrib.json 与丢源判定按它计(结构化块按记录,Markdown 按块)。 */
export type SourceBlock = {
  source_block_id: string;
  /** 块的稳定键(§8.4);改名映射据此在新路径下重算块 id。 */
  stable_key: string;
  text_sha256: string;
  record_index?: number;
};

export type RecordInfo = {
  record_index: number;
  source_block_id: string;
  /** 代码依据展示键配置派生的实体键(含 k:/d:/r: 命名空间);无展示键配置时缺省。 */
  entity_key?: string;
};

export type Chunk = {
  chunk_id: string;
  source_block_id: string;
  file: string;
  file_sha256: string;
  format: Format;
  span: Span;
  text: string;
  context: { headings?: string[]; header?: string[]; record_key?: string };
  partial?: boolean;
  fields?: FieldRef[];
  /** 本块的贡献单元(结构化:每条记录一个;md:一个)。 */
  blocks: SourceBlock[];
  /** 结构化块:块内记录信息(含代码派生的实体键)。 */
  records?: RecordInfo[];
  /** 来源在清单里封存的主体声明(§29);没有声明则缺省。不进 `chunk_id`。 */
  source_subject?: SourceSubject;
};

export type FileRejection = { kind: 'file_rejected'; file: string; reason: string };

export type Candidate = {
  chunk_id: string;
  field?: FieldRef;
  quote: string;
  statement_type: StatementType;
  entity_type: string;
  entity_key: string;
  attribute: string;
  value: string;
  statement: string;
  scope?: string;
  effective_claimed?: boolean;
  effective_date?: string;
  supersedes?: { target_value: string; quote: string; field?: FieldRef };
};

export type ChunkStatus = 'ok' | 'failed' | 'refused' | 'rejected' | 'deleted';

export type ExtractResult =
  | { kind: 'ok'; candidates: Candidate[] }
  | { kind: 'refused' }
  | {
      kind: 'failed';
      cause:
        | 'retries_exhausted'
        | 'protocol_error'
        | 'budget_denied'
        | 'outbound_scan'
        | 'provenance'
        | 'attempt'
        /** 连接熔断已打开(§19.26-ng):抽取循环据此停机(`E_BUILD_INCOMPLETE{stop:'unreachable'}`)。 */
        | 'unreachable';
    };

export interface CandidateSource {
  extract(chunk: Chunk): Promise<ExtractResult>;
}

export type EvidenceLocator =
  | { kind: 'md'; start: number; end: number }
  | { kind: 'json'; record_index: number; pointer: string; value_span: Span; dec: Span }
  | { kind: 'csv'; record_index: number; column: number; value_span: Span; dec: Span };

export type EvidenceRef = {
  snapshot_id: string;
  file: string;
  file_sha256: string;
  chunk_id: string;
  source_block_id: string;
  locator: EvidenceLocator;
  quote_sha256: string;
  evidence_id: string;
};

export type FieldName =
  | 'entity'
  | 'attribute'
  | 'statement'
  | 'value'
  | 'effective'
  | 'effective_date'
  | 'scope'
  | 'supersedes_target';
export type Verdict = 'supported' | 'unsupported' | 'partial';

export type JudgeRequest = {
  chunk_text: string;
  quote: string;
  fields: Partial<Record<FieldName, string>>;
  /** 来源主体的配置声明(§29);没有声明则缺省,请求字节与本功能之前相同。 */
  source_subject?: SourceSubject;
};
export type JudgeFailure = 'retryable' | 'policy_refusal' | 'protocol_error' | 'usage_unknown';
export type JudgeResult =
  | { kind: 'ok'; verdicts: Partial<Record<FieldName, Verdict>> }
  | { kind: 'failed'; cause: JudgeFailure };

export interface SupportJudge {
  judge(req: JudgeRequest): Promise<JudgeResult>;
}

/** `stated` 来源的陈述没有提升为现行的主原因(§24;封闭枚举,**只供诊断计数**,合并不读)。 */
export type StatedReject =
  | 'future'
  | 'stale_value'
  | 'draft'
  | 'boolean'
  | 'value_not_literal'
  | 'negation_unclear'
  | 'stale_context'
  | 'scope'
  | 'date'
  | 'claim'
  | 'window';

/**
 * 没有提升的陈述对同键各值的阻断效果(§24;封闭集合,合并**只读它**,去重取并集):
 * `other_value` 同键其他值不得现行;`same_value` 同值组不得现行;`future` 同组按未来生效处理。
 */
export type StatedBlock = 'other_value' | 'same_value' | 'future';

/**
 * 没有落成签发记录(或记录落在另一个作用域)时的阻断提示(§24)。**未经完整语义核对**:实体、属性、作用域都可能是错的,
 * 因此只能降级,不得当证据、不得产生取代边、不得影响墓碑。不带日期与引文。
 */
export type StatedHold = {
  fact_id: string;
  authority: number;
  value_norm: string;
  reason: StatedReject | 'negated' | 'not_verified';
  blocks: readonly StatedBlock[];
};

export type IssuedRecord = {
  v: 1;
  record_id: string;
  evidence: EvidenceRef;
  quote: string;
  claim: {
    entity_type: string;
    entity_key: string;
    attribute: string;
    scope: string;
    value: string;
    value_norm: string;
    statement: string;
    statement_type: StatementType;
    effective_date?: string;
    supersedes?: { target_value_norm: string; evidence: EvidenceRef };
  };
  authority: number;
  hedged: boolean;
  has_effective_statement: boolean;
  verdicts: Partial<Record<FieldName, Verdict>>;
  /**
   * §24:只出现在 `stated` 来源的记录上,且恰为两种形状之一:只有 `stated_current`,
   * 或同时有 `stated_reject` 与非空的 `stated_blocks`。`explicit` 来源三个键都不写。
   */
  stated_current?: true;
  stated_reject?: StatedReject;
  stated_blocks?: readonly StatedBlock[];
  mac: string;
};

/** 派生资格之后仍可直接读的部分:生效、含糊、权威、日期一律读 `RecordView` 的派生值。 */
export type EvidencedRecord = Omit<
  IssuedRecord,
  | 'authority'
  | 'hedged'
  | 'has_effective_statement'
  | 'stated_current'
  | 'stated_reject'
  | 'stated_blocks'
  | 'claim'
> & { claim: Omit<IssuedRecord['claim'], 'effective_date'> };

/** 一条签发记录的派生资格(§24 第 17 条)。`rec` 是已签的原对象,不改写。 */
export type RecordView = {
  readonly rec: EvidencedRecord;
  readonly authority: number;
  readonly hedged: boolean;
  /** 已核的明示生效语句(不合格时为假)。 */
  readonly effective: boolean;
  /** 合格的陈述(不合格时为假)。 */
  readonly stated: boolean;
  /** 不合格:带 `stated_blocks`,或同 id 的各份不一致。 */
  readonly rejected: boolean;
  /** 同 id 的各份不一致:所在事实不得现行(§24 第 18 条)。 */
  readonly mismatch: boolean;
  readonly blocks: readonly StatedBlock[];
  readonly date: string | undefined;
};

export type Eligibility = {
  /** 丢源检查用:严格来源的同 id 多份全部保留,`stated` 来源的每个 id 一条。 */
  readonly issued: readonly RecordView[];
  /** 合并用:每个 `record_id` 恰一条,按 id 升序。 */
  readonly unique: readonly RecordView[];
  /** 各份不一致的 id 数。 */
  readonly mismatched: number;
};

export interface RecordAuthenticator {
  sign(r: Omit<IssuedRecord, 'mac'>): IssuedRecord;
  verify(r: IssuedRecord): boolean;
}

export type RejectedHint = {
  fact_id: string;
  authority: number;
  effective_date?: string;
  value_norm: string;
  reason: string;
};

export type LostStatus = 'rejected' | 'failed' | 'refused' | 'deleted' | 'extract_dropped';

/** 墓碑(contrib.json 的 tombstones 项,也是 Merger 的 LostReason)。`file` 是 1a 新增字段(逻辑路径)。 */
export type LostReason = {
  id: string;
  file: string;
  status: LostStatus;
  authority: number;
  latest_date: string | null;
  since_release: string;
  /** 1a 新增:块的稳定键,使墓碑在文件改名后仍能映射到新块 id(§8.4 改名映射)。 */
  stable_key?: string;
};

export type FactId = string;
export type ReasonCode =
  | 'current'
  /** §24:现行,依据是「来源这样写且已核对」,没有明示生效语句。 */
  | 'current_stated'
  | 'superseded'
  | 'outranked'
  | 'supersede_cycle'
  | 'same_authority_disagreement'
  | 'future_effective'
  | 'no_effective_statement'
  | 'lost_source'
  | 'shadowed_by_unverified'
  | 'hedged';

export type Status = 'current' | 'superseded' | 'conflict' | 'unconfirmed';

export type ValueRow = {
  row_id: string;
  value: string;
  value_norm: string;
  status: Status;
  reason: ReasonCode;
  superseded_by?: string[];
  record_ids: string[];
  evidence: Array<{ record_id: string; ref: EvidenceRef; quote: string }>;
  max_evidence_authority: number;
  max_authority: number;
  latest_date?: string;
};

export type Fact = {
  fact_id: FactId;
  entity_type: string;
  entity_key: string;
  attribute: string;
  scope: string;
  outcome: 'current' | 'conflict' | 'unconfirmed';
  rows: ValueRow[];
  flags: { lost: LostReason[]; shadowed: boolean; dissent: boolean };
};

export type MergeInput = {
  records: IssuedRecord[];
  lost: Map<FactId, LostReason[]>;
  hints: RejectedHint[];
  /** §24 第 13 条的阻断提示。必填:漏传等于放宽。 */
  holds: readonly StatedHold[];
  /** 同一批 `records` 经本 Merger 的 `resolve` 得到的派生资格;缺席时合并自己算。 */
  eligibility?: Eligibility;
  snapshot_date: string;
  rules_version: string;
  /** fact_id 派生所需的项目名(契约 §9.1 `fact_id` 含 project)。 */
  project: string;
};

export type MergeResult = {
  facts: Fact[];
  /** 被忽略的取代边计数(edge_not_effective / edge_unresolved / ...)。 */
  edge_rejections: Record<string, number>;
};

export interface Merger {
  /** 逐条验签(任一不符 -> `E_RECORD_UNSIGNED`),再算派生资格;丢源检查与 `merge` 共用返回值。 */
  resolve(records: readonly IssuedRecord[]): Eligibility;
  merge(input: MergeInput): MergeResult;
}

/** 构建报告计数(1b Pipeline 汇总;1a 只定形状)。 */
export type BuildReport = {
  authorized_files: number;
  rejected_files: number;
  skipped_files: number;
  chunks: number;
  failed_chunks: number;
  gaps: Record<string, number>;
};
