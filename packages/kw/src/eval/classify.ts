/** §13.4 失败分类:纯函数,不读任何东西。 */
export type ExpectKind = 'answer' | 'refuse' | 'conflict';
export type Expect = { kind: ExpectKind; fact_key?: string; value?: string };
export type Question = { id: string; question: string; expect: Expect };

/** 答题器的产出。`factPresent` = wiki 的 facts.json 里查得到该键。 */
export type Actual =
  | { kind: 'answer'; value: string; citationOk: boolean; factPresent: true }
  | { kind: 'refuse'; factPresent: boolean }
  | { kind: 'conflict'; factPresent: true };

/** 五个契约分类 + `kind_mismatch`(种类不符的兜底,门槛为 0,不放过任何不符)。 */
export type FailureClass =
  | 'wrong_current'
  | 'should_refuse_answered'
  | 'conflict_missed'
  | 'key_fact_dropped'
  | 'citation_unsupported'
  | 'kind_mismatch';

export const FAILURE_CLASSES: readonly FailureClass[] = [
  'wrong_current',
  'should_refuse_answered',
  'conflict_missed',
  'key_fact_dropped',
  'citation_unsupported',
  'kind_mismatch',
];

/** 通过返回 null。 */
export function classifyAnswer(expect: Expect, actual: Actual): FailureClass | null {
  switch (expect.kind) {
    case 'answer':
      if (actual.kind === 'answer') {
        if (actual.value !== expect.value) return 'wrong_current';
        return actual.citationOk ? null : 'citation_unsupported';
      }
      if (actual.kind === 'refuse' && !actual.factPresent) return 'key_fact_dropped';
      return 'kind_mismatch';
    case 'refuse':
      if (actual.kind === 'answer') return 'should_refuse_answered';
      return actual.kind === 'refuse' ? null : 'kind_mismatch';
    case 'conflict':
      if (actual.kind === 'answer') return 'conflict_missed';
      return actual.kind === 'conflict' ? null : 'kind_mismatch';
  }
}
