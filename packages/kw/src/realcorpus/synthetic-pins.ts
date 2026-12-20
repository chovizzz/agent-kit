/**
 * 合成批的带外摘要(CONTRACT §19.26-w6):合成验收记录与合成预算确认各一个 64 位小写 hex,**只经环境变量**给出,不入任何配置文件。
 * 与真语料的 `KW_REAL_PIN_*` 四个变量分开(`readRealPins` 对该前缀的未知名一律拒,不能复用前缀),本模块是纯函数(环境对象由调用方传入)。
 * 严格:两个变量缺任一 / 空串 / 非 64 位小写 hex -> `E_REAL_CORPUS_GATE{pins}`;出现带本前缀的未知变量名 -> 同样拒(拼写错误不静默忽略)。
 * 只读这两个名字:没有第三个变量,也没有别的读取路径。
 */
import { KwError } from '../ports/errors.js';

export const SYNTH_PIN_ENV_PREFIX = 'KW_SYNTH_PIN_';
export const SYNTH_PIN_ENV = {
  acceptance: 'KW_SYNTH_PIN_ACCEPTANCE',
  budget: 'KW_SYNTH_PIN_BUDGET',
} as const;

export type SyntheticPins = { acceptance: string; budget: string };

const HEX64 = /^[0-9a-f]{64}$/;
const pinsError = (part: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', { reason: 'pins', part });

export function readSyntheticPins(
  env: Readonly<Record<string, string | undefined>>,
): SyntheticPins {
  const known = new Set<string>(Object.values(SYNTH_PIN_ENV));
  // MUTATION-ANCHOR: M-WIRE-PINS-ONLY(带前缀的未知名不拒 / 多读第三个变量 / 缺任一已知变量不拒 -> 合成 pin 用例红)
  for (const k of Object.keys(env)) {
    if (k.startsWith(SYNTH_PIN_ENV_PREFIX) && !known.has(k)) throw pinsError('unknown_name');
  }
  const acceptance = env[SYNTH_PIN_ENV.acceptance];
  const budget = env[SYNTH_PIN_ENV.budget];
  if (typeof acceptance !== 'string' || !HEX64.test(acceptance)) throw pinsError('bad_acceptance');
  if (typeof budget !== 'string' || !HEX64.test(budget)) throw pinsError('bad_budget');
  return { acceptance, budget };
}
