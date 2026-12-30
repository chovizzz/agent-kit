import { normalizeEndpoint } from '../util/endpoint.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import { EXTRACT_PROMPT_VERSION } from '../model/extract.js';
import type { Chunk } from '../ports/types.js';
import { CHUNKER_VERSION, CONTRACT_VERSION } from '../util/versions.js';

/** 缓存键输入(CONTRACT §16.5):只含这些项;账号 / 凭据不在其中。 */
export type ExtractKeyInput = {
  chunk_text_sha256: string;
  chunker_version: string;
  prompt_version: string;
  contract_version: number;
  adapter: string;
  model: string;
  temperature: number;
  max_output_tokens: number;
  destination_sha256: string;
  /** 抽取系统提示词(按配置生成)的 sha256:换实体表 / 枚举 -> 旧缓存自然失效。 */
  system_sha256: string;
  /** CONTRACT §19.11:仅 responses 时进键;缺省不含该键(旧键逐字节不变)。 */
  protocol?: 'responses' | undefined;
  /** CONTRACT §29:来源主体声明的规范 JSON;没有声明时不含该键(旧键逐字节不变)。 */
  source_subject?: string | undefined;
};

/** 显式逐项取值:多传的字段(账号 / 凭据 / 原始端点)不会混进键。 */
export function extractCacheKey(i: ExtractKeyInput): string {
  return sha256Hex(
    canonicalJson({
      kind: 'extract',
      chunk_text_sha256: i.chunk_text_sha256,
      chunker_version: i.chunker_version,
      prompt_version: i.prompt_version,
      contract_version: i.contract_version,
      adapter: i.adapter,
      model: i.model,
      temperature: i.temperature,
      max_output_tokens: i.max_output_tokens,
      destination_sha256: i.destination_sha256,
      system_sha256: i.system_sha256,
      // MUTATION-ANCHOR: M-RESP-CACHE-KEY
      ...(i.protocol === 'responses' ? { protocol: 'responses' } : {}),
      // MUTATION-ANCHOR: M-SUBJ-CACHE-KEY(不进键 -> 换主体后命中旧主体的候选)
      ...(i.source_subject !== undefined ? { source_subject: i.source_subject } : {}),
    }),
  );
}

/** 一次构建里对所有块相同的部分;`endpoint` 是每次现取的目的地(origin + base_path)。 */
export type ExtractRun = {
  adapter: string;
  model: string;
  temperature: number;
  max_output_tokens: number;
  endpoint: string;
  /** 本次构建的抽取系统提示词全文(`extractSystemOf(配置)`)。 */
  system: string;
  /** 该提示词的版本(`extractPromptVersionOf(配置)`);缺省 = 没有主体声明的版本。 */
  prompt_version?: string;
  protocol?: 'responses' | undefined;
};

/**
 * 某块的键;目的地为空 / 不可规范化返回 null(调用方绕过缓存:不读不写,交给 inner 走审批拒绝)。
 */
export function buildExtractKey(
  chunk: Pick<Chunk, 'text' | 'source_subject'>,
  run: ExtractRun,
): string | null {
  const dest = normalizeEndpoint(run.endpoint);
  if (dest === null) return null;
  return extractCacheKey({
    // MUTATION-ANCHOR: M-CACHE-KEY-VERSIONS
    chunker_version: CHUNKER_VERSION,
    prompt_version: run.prompt_version ?? EXTRACT_PROMPT_VERSION,
    contract_version: CONTRACT_VERSION,
    // MUTATION-ANCHOR: M-CACHE-KEY-MODEL
    adapter: run.adapter,
    model: run.model,
    temperature: run.temperature,
    max_output_tokens: run.max_output_tokens,
    chunk_text_sha256: sha256Hex(chunk.text),
    destination_sha256: sha256Hex(dest),
    system_sha256: sha256Hex(run.system),
    ...(run.protocol === 'responses' ? { protocol: 'responses' as const } : {}),
    ...(chunk.source_subject !== undefined
      ? { source_subject: canonicalJson(chunk.source_subject) }
      : {}),
  });
}
