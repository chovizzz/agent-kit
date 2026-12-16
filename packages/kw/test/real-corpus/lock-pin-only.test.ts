import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { readLockPinOnly } from '../../src/realcorpus/pins.js';
import { strictEnv } from '../helpers/real-estimate-env.js';
import type { EnvLog } from '../helpers/real-estimate-env.js';

/**
 * S5.3b-1:`readLockPinOnly(env)` 只取 `KW_REAL_PIN_LOCK` 一个变量(估算入口不读另三个带外摘要)。
 * 严格 env 代理:只放行这一个名字的 get;其余名字的 get、has、描述符、枚举都记录并抛。
 */
const LOCK = 'a'.repeat(64);
const fresh = (
  base: Record<string, string | undefined>,
): {
  env: Readonly<Record<string, string | undefined>>;
  log: EnvLog;
} => {
  const log: EnvLog = { gets: [], violations: [] };
  return { env: strictEnv(base, ['KW_REAL_PIN_LOCK'], log), log };
};
const gateErr = (f: () => unknown): { code: string; detail: Record<string, unknown> } | null => {
  try {
    f();
  } catch (e) {
    if (e instanceof KwError) return { code: e.code, detail: e.detail };
    throw e;
  }
  return null;
};

describe('readLockPinOnly', () => {
  it('合法摘要:返回它;env 只被 get 了一次、且只取 KW_REAL_PIN_LOCK;零 has / 描述符 / 枚举', () => {
    const { env, log } = fresh({ KW_REAL_PIN_LOCK: LOCK });
    expect(readLockPinOnly(env)).toBe(LOCK);
    expect(log.gets).toEqual(['KW_REAL_PIN_LOCK']);
    expect(log.violations).toEqual([]);
  });
  it('另三个 pin 与其它变量即使存在也从不被探测(一触即抛的哨兵未触发);带前缀的未知名字也不枚举', () => {
    const { env, log } = fresh({
      KW_REAL_PIN_LOCK: LOCK,
      KW_REAL_PIN_OWNER_GRANT: 'b'.repeat(64),
      KW_REAL_PIN_ACCEPTANCE: 'c'.repeat(64),
      KW_REAL_PIN_BUDGET: 'd'.repeat(64),
      KW_REAL_PIN_TYPO: 'x',
    });
    expect(readLockPinOnly(env)).toBe(LOCK);
    expect(log.violations).toEqual([]);
  });
  it('负:缺失 / 空串 / 非 64 位小写 hex -> E_REAL_CORPUS_GATE{reason:pins, part:bad_lock};拒绝时同样只读了这一个名字', () => {
    for (const v of [
      undefined,
      '',
      'A'.repeat(64),
      'a'.repeat(63),
      'a'.repeat(65),
      'g'.repeat(64),
      [LOCK], // 越过类型边界:正则会把单元素数组隐式转成合法摘要
    ]) {
      const { env, log } = fresh({ KW_REAL_PIN_LOCK: v as string | undefined });
      expect(gateErr(() => readLockPinOnly(env))).toEqual({
        code: 'E_REAL_CORPUS_GATE',
        detail: { reason: 'pins', part: 'bad_lock' },
      });
      expect(log.gets).toEqual(['KW_REAL_PIN_LOCK']);
      expect(log.violations).toEqual([]);
    }
  });
  it('属性:任意字符串,当且仅当是 64 位小写 hex 才被接受', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (v) => {
        const { env } = fresh({ KW_REAL_PIN_LOCK: v });
        const ok = /^[0-9a-f]{64}$/.test(v);
        expect(gateErr(() => readLockPinOnly(env)) === null).toBe(ok);
      }),
      { numRuns: 200 },
    );
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9a-f]{64}$/), (v) => {
        const { env } = fresh({ KW_REAL_PIN_LOCK: v });
        expect(readLockPinOnly(env)).toBe(v);
      }),
      { numRuns: 50 },
    );
  });
});
