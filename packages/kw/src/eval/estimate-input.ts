/**
 * 估算用的题集**投影**(CONTRACT §19.22,S5.2b-2):`kw eval --estimate` 只需要题数与最长问题的字符数。
 * 题集字节先按锁里的 `questions_sha256` 核对(不符不解析),再严格解析;解析边界之后**只保留两个标量**,
 * 其余字段(标准答案、`fact_key`、`value`、问题文本本身)即丢弃:返回类型里没有它们,调用方拿不到。
 * 纯函数,零 IO。
 */
import { KwError } from '../ports/errors.js';
import { jsonBytes, sha256Hex } from '../util/hash.js';
import { parseQuestions } from './questions.js';

export type QuestionProjection = {
  /** 题数(必须等于锁里的 `sample_size`)。 */
  readonly count: number;
  /** 最长问题文本的 UTF-16 码元数;逐字符膨胀超过估算口径的题按折算码元数计(见 `questionUnits`)。 */
  readonly question_max_chars: number;
};

const freezeErr = (reason: string): KwError => new KwError('E_EVAL_FREEZE', { reason });

export function projectQuestionsForEstimate(
  bytes: Uint8Array,
  lock: { readonly questions_sha256: string; readonly sample_size: number },
): QuestionProjection {
  // MUTATION-ANCHOR: M-EVALEST-QUESTIONS-DIGEST(估算路径不核题集字节摘要 -> 与锁不符的题集被量长度)
  if (sha256Hex(bytes) !== lock.questions_sha256) throw freezeErr('questions_digest');
  const qs = parseQuestions(bytes, `${lock.questions_sha256}  questions.json\n`);
  if (qs.length !== lock.sample_size) throw freezeErr('sample_size_mismatch');
  return projectionOf(qs);
}

/** 估算对用户部分的口径:每码元最多 6 字节。题面折算与 `eval/answer-estimate.ts` 的估算共用这一个值。 */
export const JSON_BYTES_PER_UNIT = 6;
/**
 * 一道题折算成估算口径的码元数。题面在载荷里先 `JSON.stringify` 一次、请求体编码再转义一次:控制字符与孤立代理项
 * 先变成 6 个字符的 `\uXXXX`,反斜杠再翻倍,一个码元占 7 字节,超出「每码元 6 字节」。所以取「码元数」与「两次编码后的字节数 / 6」的较大者
 * (减去的 4 字节是题面两侧引号,已在 `ANSWER_FIXED_USER_CHARS` 里)。普通题面(含引号 / 反斜杠 / 中文)两次编码后不超过 6 字节 / 码元,取值仍是码元数。
 */
// MUTATION-ANCHOR: M-C6-QUESTION-DOUBLE-ENCODE(只取码元数 -> 大量控制字符的题面估算低于运行期预留)
const questionUnits = (q: string): number =>
  Math.max(q.length, Math.ceil((jsonBytes(JSON.stringify(q)) - 4) / JSON_BYTES_PER_UNIT));

/**
 * 题集 -> 投影(只留题数与最长问题字符数)。`kw eval --estimate` 与完整闸 G9 位置的计划重算(S5.2c-1b,手里是已冻结的 `Frozen.questions`)共用,
 * 两处的 `sample_size` / `question_max_chars` 不可能各算各的。
 */
export function projectionOf(qs: readonly { readonly question: string }[]): QuestionProjection {
  let max = 0;
  // MUTATION-ANCHOR: M-EVALEST-PROJECTION(返回对象带出 expect / source_ref / 问题文本 -> 投影金丝雀与自有键断言红)
  for (const q of qs) max = Math.max(max, questionUnits(q.question));
  return Object.freeze({ count: qs.length, question_max_chars: max });
}
