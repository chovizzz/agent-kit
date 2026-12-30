import type { Format, ScopeRule, SourceCurrency, SourceSubject } from '../ports/types.js';
import type { ScanConfig } from '../scan/scanner.js';
import type { RealCorpusCfg } from './real-corpus.js';
import type { SyntheticBatchCfg } from './synthetic-batch.js';

/** ValidatedConfig:配置校验器的输出。1a 冻结;1b 只能新增字段(CONTRACT §1,ROADMAP 冻结线)。 */

export type EntityTypeCfg = {
  label: string;
  key: { pattern: string; normalize: 'none' | 'trim_casefold' };
  attributes: string[];
};

export type ValidatedSource = {
  id: string;
  category: string;
  root: string; // realpath 后的绝对路径
  rootIdentity: string; // dev:ino
  include: string[];
  exclude: string[];
  format: Format;
  authority: number;
  /** 现行口径(§24);缺省 `explicit`。只用于封存,判定一律读清单。 */
  currency: SourceCurrency;
  /** 来源主体声明(§29);没写则没有这个键。只用于封存、验收核对与提示词版本的选择,请求里的声明一律读清单。 */
  subject?: SourceSubject;
  scope: ScopeRule;
  max_file_bytes: number;
  csv: { delimiter: string; header: boolean; key_column?: string | number };
  json: { records_pointer: string; key_pointer?: string };
  duplicate_key: 'reject' | 'disambiguate';
  /** category ∈ egress.allow_categories;否则该源不会被读取(T1.5)。 */
  allowed: boolean;
};

export type Approval = {
  id: string;
  purpose: 'extract' | 'verify' | 'curate' | 'storage' | 'export' | 'answer';
  adapter: string;
  endpoint: string;
  account: string;
  categories: string[];
  expires_at: string;
  approved_by: string;
  approved_on: string;
};

export type LostAck = {
  fact_id: string;
  block_id: string;
  release_id: string;
  by: string;
  on: string;
};

export type BudgetCfg = {
  call_max_tokens: number;
  build_max_tokens: number;
  daily_max_tokens: number;
  max_concurrency: number;
  timezone: string;
  unit: 'tokens';
  price_per_mtok?: { input: number; output: number };
};

export type ValidatedConfig = {
  kw_contract: 3;
  version: 2;
  project: {
    name: string;
    language: 'zh' | 'en';
    corpus: 'real' | 'fixture';
    entity_types: Record<string, EntityTypeCfg>;
  };
  paths: { data_dir: string; allow_inside_git: boolean };
  sources: ValidatedSource[];
  egress: {
    allow_categories: string[];
    statement_types: Array<'status' | 'decision' | 'reason' | 'pitfall' | 'location'>;
    scan: ScanConfig & { on_hit: 'redact' | 'block' };
    approvals: Approval[];
    /** KW5 S5.2:仅 `corpus: real` 且带块时出现(§19.2);只是**形状已校验**的路径登记,不代表闸已通过。 */
    real_corpus?: RealCorpusCfg;
    /** KW5 S5.2c-2:合成批(质量批 / 冒烟)的两条受控记录路径;与 `corpus` 取值无关,**只校验形状**(不 stat、不读,§19.25)。 */
    synthetic_batch?: SyntheticBatchCfg;
  };
  model: {
    adapter: 'gateway' | 'claude-api' | 'claude-cli' | 'fake';
    endpoint_env?: string;
    api_key_env?: string;
    /** KW2:审批 account 的唯一来源(非密标识);gateway / claude-api 必填。 */
    account?: string;
    /** KW5 S5.0:仅 gateway;缺省(不出现)= chat_completions。 */
    protocol?: 'chat_completions' | 'responses';
    models?: { extract: string; verify: string; curate: string };
    /**
     * KW5 S5.3b-3a:配置键 `model.models.answer`(可选,只增)。刻意**不放进** `models`:`models` 的三键形状被适配器 / 闸 / 判定器身份核对
     * 逐处按整表使用(`Object.values`、整表比较),往里加键会改变既有路径的取值;缺省不推断(不回退到 verify)。
     */
    answer_model?: string;
    /** KW2 S2.6:仅 claude-cli;可执行文件路径所在的环境变量名 + 固定版本(`claude --version` 首段必须等于它)。 */
    cli?: { executable_env: string; version: string };
    params: { temperature: number; max_output_tokens: number };
    timeout_ms: number;
    retry: { max_attempts: number };
    failure: { max_rate: number; policy_stop_streak: number };
    budget: BudgetCfg;
    fake?: { script: string; judge_script?: string };
  };
  storage: {
    backend: 'local' | 'ssh' | 'cloudflare';
    local: { root: string; keep_releases: number };
    ssh?: { host: string; dir: string; approval_id: string; port?: number; user?: string };
    cloudflare?: {
      account_id_env: string;
      bucket: string;
      worker_name: string;
      token_env: string;
      approval_id: string;
      /** KW6 6b3-3(§20.6):版本桶对象凭证(发布者)所在环境变量名;两键成对出现,缺一半在校验时 `E_CONFIG_HALF`。 */
      publish_id_env?: string;
      publish_secret_env?: string;
    };
  };
  serve: {
    skill: boolean;
    mcp: { stdio: boolean };
    remote?: { token_env: string; project_scope: string };
  };
  lost_ack: LostAck[];
  eval?: { questions: string; baseline: 'grep'; thresholds: Record<string, number> };
  /** 校验结果附带的提示(不是错误):T1.5 的 `source_not_allowed`。 */
  hints: { source_not_allowed: string[] };
};
