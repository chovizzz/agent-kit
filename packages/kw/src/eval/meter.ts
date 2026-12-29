import { KwError } from '../ports/errors.js';
import type { SnapshotBytes, WikiView } from './answerer.js';

/** 每题每臂的读入预算(CONTRACT §18.4):两项都必须是正整数,由冻结锁给出,臂不得自选。 */
export type ArmBudget = { max_read_chars: number; max_tool_calls: number };

/**
 * 读入计量的唯一计量点:工具边界上每次「交付给答题者」的读取都经 `read(n)`。
 * 超限(字数或次数)抛 `E_EVAL_BUDGET`,**该次读取不交付、不计字、不计次**(状态不变)。
 * 空读(0 字)也占一次工具调用。
 */
export class ReadMeter {
  #chars = 0;
  #calls = 0;
  #exhausted = false;
  /** 只存私有字段:臂拿着同一个实例,公开的可写属性会让它自己放宽上限。 */
  readonly #budget: Readonly<ArmBudget>;
  constructor(budget: ArmBudget) {
    this.#budget = Object.freeze({ ...budget });
  }
  get budget(): Readonly<ArmBudget> {
    return this.#budget;
  }
  read(units: number): void {
    if (!Number.isInteger(units) || units < 0)
      throw new KwError('E_EVAL_ARMS', { reason: 'meter_units' });
    // MUTATION-ANCHOR: M-METER-BUDGET-CAP
    // MUTATION-ANCHOR: M-METER-BUDGET-PRIVATE(改读公开的 budget -> 臂可在实例上遮蔽它来放宽上限)
    if (
      this.#calls + 1 > this.#budget.max_tool_calls ||
      this.#chars + units > this.#budget.max_read_chars
    ) {
      this.#exhausted = true;
      throw new KwError('E_EVAL_BUDGET');
    }
    this.#calls += 1;
    this.#chars += units;
  }
  /** 是否有过超限读取(臂把异常吞掉也留痕;口径 v2 据此判超预算)。 */
  exhausted(): boolean {
    return this.#exhausted;
  }
  chars(): number {
    return this.#chars;
  }
  calls(): number {
    return this.#calls;
  }
}

/** wiki 视图计量:索引(facts.json)、页面、事实记录都按交付的文本长度计。 */
export function meterView(inner: WikiView, meter: ReadMeter): WikiView {
  return {
    async readPage(id) {
      const r = await inner.readPage(id);
      // MUTATION-ANCHOR: M-METER-INDEX
      meter.read(r.text.length);
      return r;
    },
    async readFact(id) {
      const r = await inner.readFact(id);
      meter.read(JSON.stringify(r).length);
      return r;
    },
  };
}

/** 回源(读冻结快照字节)计量:按字节数计(UTF-16 码元数的上界);取不到(null)也占一次调用。 */
export function meterBytes(inner: SnapshotBytes, meter: ReadMeter): SnapshotBytes {
  return async (file) => {
    const b = await inner(file);
    // MUTATION-ANCHOR: M-METER-SOURCE
    meter.read(b === null ? 0 : b.length);
    return b;
  };
}
