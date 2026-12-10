import type { ModelAdapter } from '../ports/model.js';

export type CallReservation = { input_upper: number; output_cap: number };

/**
 * 单次调用的预留量(单一事实源):ModelPipeline 的每次 reserve 与 `--estimate` 的单次值都由它产出。
 * 估算 = 把「构建时会发出的请求(或其保守上界请求)」交给同一个函数,因此同一请求两处数值必然一致。
 */
export function reservationOf(
  adapter: Pick<ModelAdapter, 'inputUpperBound'>,
  req: { system: string; user: string },
  outputCap: number,
): CallReservation {
  return {
    input_upper: adapter.inputUpperBound({ system: req.system, user: req.user }),
    output_cap: outputCap,
  };
}
