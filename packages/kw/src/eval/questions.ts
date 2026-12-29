import { sha256Hex } from '../util/hash.js';
import { KwError } from '../ports/errors.js';
import type { Expect, Question } from './classify.js';

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** 冻结题集:`<hex>  questions.json` 的摘要必须等于题集字节的 sha256(先核对,再解析;不符不读题)。 */
export function parseQuestions(
  bytes: Uint8Array,
  digestFile: string,
  opts: { scope?: boolean } = {},
): Question[] {
  const m = /^([0-9a-f]{64}) {2}questions\.json\n?$/.exec(digestFile);
  if (m === null || m[1] !== sha256Hex(bytes)) throw new KwError('E_EVAL_QUESTIONS_DIGEST');
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new KwError('E_EVAL_QUESTIONS_DIGEST', { reason: 'not_json' });
  }
  const qs = isObj(j) ? j['questions'] : undefined;
  if (!Array.isArray(qs)) throw new KwError('E_EVAL_QUESTIONS_DIGEST', { reason: 'shape' });
  const ids = new Set<string>();
  return qs.map((q: unknown): Question => {
    const bad = (): never => {
      throw new KwError('E_EVAL_QUESTIONS_DIGEST', { reason: 'shape' });
    };
    if (!isObj(q) || typeof q['id'] !== 'string' || typeof q['question'] !== 'string') return bad();
    const e = q['expect'];
    if (!isObj(e) || !['answer', 'refuse', 'conflict'].includes(e['kind'] as string)) return bad();
    if (ids.has(q['id'])) return bad();
    ids.add(q['id']);
    const expect: Expect = { kind: e['kind'] as Expect['kind'] };
    if (typeof e['fact_key'] === 'string') expect.fact_key = e['fact_key'];
    if (typeof e['value'] === 'string') expect.value = e['value'];
    // 口径 v2 才读 scope;类型不对不当作「没写」(那会悄悄换成「任一作用域」)
    if (opts.scope === true && e['scope'] !== undefined) {
      if (typeof e['scope'] !== 'string') return bad();
      expect.scope = e['scope'];
    }
    return { id: q['id'], question: q['question'], expect };
  });
}
