import { KwError } from '../ports/errors.js';
import type { FactRecord } from '../render/types.js';

const tampered = (): KwError => new KwError('E_RELEASE_TAMPERED', { reason: 'fact_shape' });
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const OUTCOMES = new Set(['current', 'conflict', 'unconfirmed']);

/**
 * 单条事实记录的形状校验(KW1h R4#5):摘要正确 ≠ 类型正确——facts.json 自洽且已提交时,记录仍可能是 null / 缺字段。
 * Reader.readFact 与答题器共用这一份;不符 -> E_RELEASE_TAMPERED{fact_shape}。校验通过后只用返回的这一份。
 */
export function parseFactRecord(v: unknown): FactRecord {
  // MUTATION-ANCHOR: M-FACT-SHAPE
  if (!isObj(v)) throw tampered();
  const e = v['entity'];
  if (!isObj(e) || typeof e['type'] !== 'string' || typeof e['key'] !== 'string') throw tampered();
  if (['page', 'anchor', 'attribute', 'scope'].some((k) => typeof v[k] !== 'string'))
    throw tampered();
  if (typeof v['outcome'] !== 'string' || !OUTCOMES.has(v['outcome'])) throw tampered();
  const rows = v['rows'];
  if (!Array.isArray(rows)) throw tampered();
  for (const r of rows) {
    if (
      !isObj(r) ||
      ['row_id', 'status', 'reason', 'value'].some((k) => typeof r[k] !== 'string') ||
      !Array.isArray(r['evidence']) ||
      !r['evidence'].every(isObj)
    )
      throw tampered();
  }
  return v as unknown as FactRecord;
}

/** facts.json 的 `facts` 映射必须是非数组对象;返回它(各记录由 parseFactRecord 逐条校验)。 */
export function factsMapOf(facts: unknown): Record<string, unknown> {
  if (!isObj(facts)) throw tampered();
  return facts;
}
