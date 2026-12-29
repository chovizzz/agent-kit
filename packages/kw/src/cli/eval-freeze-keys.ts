/**
 * 题集键与仓外配置的属性枚举核对(CONTRACT §26 第 2 条、§19.4、§19.9 P9;纯函数)。
 * 应答题、冲突题的事实键(`<实体类型>/<键>/<属性>`)用到的实体类型与属性必须在 `project.entity_types` 里登记过:没登记的属性,
 * 抽取阶段一律拒收,那道题永远答不出来,却要等真跑完才发现。冻结在花额度之前,所以在这里拒并说明缺哪一项。
 * 错误里只出现题目序号(从 1 起)、实体类型名与属性名(都是配置侧的枚举名形状;不合形状就不回显),不出现题目、键与标准值。
 */
import type { ValidatedConfig } from '../config/types.js';
import type { Question } from '../eval/classify.js';
import { KwError } from '../ports/errors.js';
import { compileSafeRegex } from '../util/regex.js';

type EntityTypes = ValidatedConfig['project']['entity_types'];
const SLUG = /^[a-z][a-z0-9_]{0,47}$/;
const shown = (s: string): string => (SLUG.test(s) ? s : '<bad_name>');
const fail = (reason: string, question: number, extra: Record<string, string> = {}): KwError =>
  new KwError('E_EVAL_FREEZE', { reason, question, ...extra });

/** 实体类型与属性都已登记,否则拒并点名缺的那一项。 */
function assertRegistered(types: EntityTypes, type: string, attr: string, n: number): void {
  // 只认自有键:`constructor` 之类继承属性不是实体类型
  const et = Object.hasOwn(types, type) ? types[type] : undefined;
  if (et === undefined)
    throw fail('entity_type_missing', n, { path: 'project.entity_types', missing: shown(type) });
  // MUTATION-ANCHOR: M-EVALFREEZE-ATTRIBUTE(不核属性 -> 配置里没登记的属性进了题集锁,该题必错)
  if (!et.attributes.includes(attr))
    throw fail('attribute_missing', n, {
      path: `project.entity_types.${shown(type)}.attributes`,
      missing: shown(attr),
    });
}

function assertFactKey(types: EntityTypes, fact_key: string, n: number): string {
  const parts = fact_key.split('/');
  const [type, key, attr] = parts;
  if (parts.length !== 3 || !type || !key || !attr) throw fail('fact_key_shape', n);
  assertRegistered(types, type, attr, n);
  const pattern = types[type]?.key.pattern ?? '';
  const re = compileSafeRegex(pattern, `project.entity_types.${type}.key.pattern`, 'u');
  if (!re.test(key)) throw fail('entity_key', n, { path: `project.entity_types.${type}.key` });
  return `${type}/${attr}`;
}

/**
 * 逐题核对。冲突题必须说清它问的是哪个属性:题目自带事实键,或在冻结说明的 `conflict_attributes` 里按题 id 给出
 * `<实体类型>/<属性>`(两处都给则必须一致);都没有 = 拒(`conflict_attribute_undeclared`)。说明里点到不存在的题 / 非冲突题也拒。
 */
export function assertQuestionKeys(
  questions: readonly Question[],
  types: EntityTypes,
  conflictAttributes: ReadonlyMap<string, string>,
): void {
  const conflicts = new Set(questions.filter((q) => q.expect.kind === 'conflict').map((q) => q.id));
  if ([...conflictAttributes.keys()].some((id) => !conflicts.has(id)))
    throw new KwError('E_EVAL_FREEZE', { reason: 'conflict_attribute_unknown_question' });
  questions.forEach((q, i) => {
    const n = i + 1;
    const own =
      q.expect.fact_key === undefined ? undefined : assertFactKey(types, q.expect.fact_key, n);
    if (q.expect.kind === 'answer' && own === undefined) throw fail('fact_key_shape', n);
    if (q.expect.kind !== 'conflict') return;
    const declared = conflictAttributes.get(q.id);
    // MUTATION-ANCHOR: M-EVALFREEZE-CONFLICT-ATTRIBUTE(没说明也放行 -> 冲突题缺属性这件事拖到真跑才暴露)
    if (own === undefined && declared === undefined)
      throw fail('conflict_attribute_undeclared', n, { path: 'project.entity_types' });
    if (declared === undefined) return;
    const parts = declared.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw fail('conflict_attribute_shape', n);
    assertRegistered(types, parts[0], parts[1], n);
    if (own !== undefined && own !== declared) throw fail('conflict_attribute_mismatch', n);
  });
}
