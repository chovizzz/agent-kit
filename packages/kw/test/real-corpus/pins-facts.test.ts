import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  PUBLIC_EXCEPTION_FACTS_DIGEST,
  PUBLIC_EXCEPTION_NOTE,
  publicExceptionFacts,
} from '../../src/realcorpus/facts.js';
import { REAL_SAMPLE_FLOORS } from '../../src/eval/freeze.js';
import { readRealPins, REAL_PIN_ENV } from '../../src/realcorpus/pins.js';
import { sha } from './env.js';

const good = (): Record<string, string> => ({
  [REAL_PIN_ENV.lock]: sha('1'),
  [REAL_PIN_ENV.owner_grant]: sha('2'),
  [REAL_PIN_ENV.acceptance_record]: sha('3'),
  [REAL_PIN_ENV.budget_confirmation]: sha('4'),
});
const partOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    const x = e as { code: string; detail: Record<string, unknown> };
    expect(x.code).toBe('E_REAL_CORPUS_GATE');
    expect(x.detail['reason']).toBe('pins');
    return String(x.detail['part']);
  }
  return 'NO_ERROR';
};

describe('带外摘要环境变量(信任根不入配置)', () => {
  it('正:四个变量齐全 -> 按字段名返回;无关变量被忽略', () => {
    expect(readRealPins({ ...good(), PATH: '/usr/bin', KW_CONFIG: 'x' })).toEqual({
      lock: sha('1'),
      owner_grant: sha('2'),
      acceptance_record: sha('3'),
      budget_confirmation: sha('4'),
    });
  });
  it.each(Object.keys(REAL_PIN_ENV) as Array<keyof typeof REAL_PIN_ENV>)(
    '负:缺 / 空 / 非 64 位小写 hex 的 %s -> pins{bad_<字段>}',
    (field) => {
      for (const v of [undefined, '', 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(63)}g`]) {
        const env = good();
        if (v === undefined) delete env[REAL_PIN_ENV[field]];
        else env[REAL_PIN_ENV[field]] = v;
        expect(partOf(() => readRealPins(env))).toBe(`bad_${field}`);
      }
    },
  );
  it('负:带前缀的未知变量名(拼写错误)-> 拒,即使四个正确变量齐全', () => {
    for (const k of ['KW_REAL_PIN_LOCKS', 'KW_REAL_PIN_', 'KW_REAL_PIN_budget']) {
      expect(partOf(() => readRealPins({ ...good(), [k]: sha('5') }))).toBe('unknown_name');
    }
  });
  it('属性:任一变量被任意字符串替换,当且仅当它是 64 位小写 hex 才放行', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...Object.values(REAL_PIN_ENV)),
        fc.string({ maxLength: 70 }),
        (name, v) => {
          const env = good();
          env[name] = v;
          const ok = /^[0-9a-f]{64}$/.test(v);
          expect(partOf(() => readRealPins(env)) === 'NO_ERROR').toBe(ok);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe('公开例外事实表:代码常量,恒为四个 unconfirmed', () => {
  it('摘要钉死(改动任一项 / 增删键即红):规范 JSON 的 SHA-256', () => {
    expect(PUBLIC_EXCEPTION_FACTS_DIGEST).toBe(
      'cc4732ca4aa0da91dac7fe1c517a655c984f2d84a67203bfe8f50042afb1e60b',
    );
  });
  it('逐项都是 unconfirmed;键集恰为四项;返回值冻结,改写抛错且值不变', () => {
    const f = publicExceptionFacts();
    expect(Object.keys(f).sort()).toEqual([
      'logs_include_body',
      'retention',
      'third_party_forwarding',
      'visibility_scope',
    ]);
    for (const v of Object.values(f)) expect(v).toBe('unconfirmed');
    expect(Object.isFrozen(f)).toBe(true);
    expect(() => {
      (f as Record<string, string>)['retention'] = 'confirmed_ok';
    }).toThrow();
    expect(publicExceptionFacts().retention).toBe('unconfirmed');
  });
  it('真样本下限常量冻结:运行时写入抛错', () => {
    expect(Object.isFrozen(REAL_SAMPLE_FLOORS)).toBe(true);
    expect(() => {
      (REAL_SAMPLE_FLOORS as { sample_size: number }).sample_size = 0;
    }).toThrow();
  });
  it('说明语句固定(公开语料专用,未确认项未满足)', () => {
    expect(PUBLIC_EXCEPTION_NOTE).toBe('公开语料专用,未确认项未满足');
  });
});
