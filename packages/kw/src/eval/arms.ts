import { answerWithEvidence } from './answerer.js';
import type { SnapshotBytes, WikiView } from './answerer.js';
import { meterBytes, meterView } from './meter.js';
import type { ArmBudget, ReadMeter } from './meter.js';

/** 答题侧只看得到这三项(看不到期望种类与标准值;CONTRACT §18.4)。 */
export type AnswerQuery = {
  readonly id: string;
  readonly question: string;
  readonly fact_key?: string;
};

/** 臂交出的证据(判分侧据此独立重解析,不信臂的自报)。 */
export type Evidence =
  | { kind: 'wiki'; items: ReadonlyArray<Record<string, unknown>> }
  | { kind: 'raw'; path: string; quote: string };

/** 臂的作答:不含「引用是否成立」「事实是否在场」这类需要判分侧给出的结论。 */
export type ArmAnswer =
  { kind: 'answer'; value: string; evidence: Evidence } | { kind: 'refuse' } | { kind: 'conflict' };

/** 答题臂端口:`model_id` 与 `budget` 是臂声明的出厂配置,harness 与冻结锁逐项核对;读取一律经传入的 `meter`。 */
export interface Arm {
  readonly name: 'wiki' | 'control';
  readonly model_id: string;
  readonly budget: ArmBudget;
  run(q: AnswerQuery, meter: ReadMeter): Promise<ArmAnswer>;
}

/** wiki 臂:确定性答题器(不是模型);视图与回源读取都经 meter(索引 / 页面 / 事实 / 回源)。 */
export function createWikiArm(o: {
  model_id: string;
  budget: ArmBudget;
  view: WikiView;
  bytes: SnapshotBytes;
}): Arm {
  return {
    name: 'wiki',
    model_id: o.model_id,
    budget: o.budget,
    async run(q, meter) {
      const view = meterView(o.view, meter);
      const bytes = meterBytes(o.bytes, meter);
      const query = q.fact_key === undefined ? {} : { fact_key: q.fact_key };
      const r = await answerWithEvidence(
        view,
        { id: q.id, question: q.question, expect: { kind: 'answer', ...query } },
        bytes,
      );
      const a = r.actual;
      if (a.kind === 'answer')
        return { kind: 'answer', value: a.value, evidence: { kind: 'wiki', items: r.evidence } };
      return { kind: a.kind };
    },
  };
}
