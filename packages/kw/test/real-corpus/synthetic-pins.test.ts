import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { readSyntheticPins, SYNTH_PIN_ENV } from '../../src/realcorpus/synthetic-pins.js';

/** KW5 W6:合成批两个带外摘要(`KW_SYNTH_PIN_*`),严格:缺 / 空 / 形状错 / 带前缀的未知名 -> E_REAL_CORPUS_GATE{pins}。 */
const H = (c: string): string => c.repeat(64);
const part = (env: Record<string, string | undefined>): string => {
  try {
    readSyntheticPins(env);
    return 'OK';
  } catch (e) {
    if (!(e instanceof KwError)) throw e;
    return `${e.code}:${String(e.detail['reason'])}/${String(e.detail['part'])}`;
  }
};
const good = { [SYNTH_PIN_ENV.acceptance]: H('a'), [SYNTH_PIN_ENV.budget]: H('b') };

describe('readSyntheticPins', () => {
  it('两个合法值 -> 原样返回;不读 KW_REAL_PIN_*(真语料 pin 的存在与否无关)', () => {
    expect(readSyntheticPins(good)).toEqual({ acceptance: H('a'), budget: H('b') });
    expect(readSyntheticPins({ ...good, KW_REAL_PIN_LOCK: 'x' })).toEqual({
      acceptance: H('a'),
      budget: H('b'),
    });
  });
  it.each([
    ['缺验收摘要', { [SYNTH_PIN_ENV.budget]: H('b') }, 'bad_acceptance'],
    ['缺预算摘要', { [SYNTH_PIN_ENV.acceptance]: H('a') }, 'bad_budget'],
    ['空串', { ...good, [SYNTH_PIN_ENV.budget]: '' }, 'bad_budget'],
    ['大写 hex', { ...good, [SYNTH_PIN_ENV.acceptance]: H('A') }, 'bad_acceptance'],
    ['长度不对', { ...good, [SYNTH_PIN_ENV.acceptance]: 'a'.repeat(63) }, 'bad_acceptance'],
    ['带前缀的未知名(拼错)', { ...good, KW_SYNTH_PIN_BUDGETS: H('c') }, 'unknown_name'],
  ])('%s -> 拒', (_n, env, why) => {
    expect(part(env)).toBe(`E_REAL_CORPUS_GATE:pins/${why}`);
  });
  it('只读这两个名字:环境对象上的 get 只发生在两个已知名上(没有第三个变量)', () => {
    const seen: string[] = [];
    const env = new Proxy(good as Record<string, string | undefined>, {
      get(t, k, r) {
        if (typeof k === 'string') seen.push(k);
        return Reflect.get(t, k, r) as unknown;
      },
    });
    readSyntheticPins(env);
    expect(seen.sort()).toEqual([SYNTH_PIN_ENV.acceptance, SYNTH_PIN_ENV.budget].sort());
  });
});
