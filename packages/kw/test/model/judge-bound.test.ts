import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_ATTRIBUTE_BYTES,
  MAX_ENTITY_TYPE_BYTES,
  MAX_KEY_BYTES,
  MAX_LONG_BYTES,
  MAX_QUOTE_BYTES,
  MAX_SCOPE_BYTES,
  MAX_VALUE_CHARS,
  MAX_QUOTE_CHARS,
} from '../../src/evidence/bind.js';
import type { BoundEvidence } from '../../src/evidence/bind.js';
import { buildJudgeRequest } from '../../src/evidence/issue.js';
import { CURATE_SYSTEM, curateUser } from '../../src/model/curate.js';
import { JUDGE_SYSTEM, judgeUser, worstCaseJudgeRequest } from '../../src/model/judge.js';
import { worstSummary } from '../../src/pipeline/estimate.js';
import type { FactSummary } from '../../src/render/types.js';
import { jsonBytes } from '../../src/util/hash.js';

/**
 * KW1h #9:估算上界必须覆盖「通过绑定的任何候选所构造的判定请求」的发送字节。
 * 字段上限按**序列化字节**设(bind.ts 的 MAX_*_BYTES;控制字符 6 字节 / 个),估算与之同源。
 */
const enc = new TextEncoder();
const bytes = (s: string): number => enc.encode(s).length;
const CTRL = '\u0001'; // 序列化为 \u0001:6 字节

/** 取 s 的最长 code point 前缀,使其序列化字节 <= cap(模拟「恰好通过上限」的最坏输入)。 */
function fit(s: string, cap: number): string {
  let out = '';
  let n = 0;
  for (const ch of Array.from(s)) {
    const b = jsonBytes(ch);
    if (n + b > cap) break;
    out += ch;
    n += b;
  }
  return out;
}

const boundOf = (
  o: Partial<BoundEvidence> & { quote: string; chunk_text: string },
): BoundEvidence =>
  ({
    evidence: {},
    entity_type: 't',
    entity_key: 'k:a',
    attribute: 'status',
    value: 'v',
    value_norm: 'v',
    statement: 's',
    statement_type: 'status',
    scope: '',
    scope_claimed: false,
    source_scope: '',
    authority: 1,
    effective_claimed: false,
    supersede_edge_rejected: false,
    ...o,
  }) as unknown as BoundEvidence;

/** 全字段恰在字节上限、全是控制字符(最大转义膨胀)的真实请求。 */
function maxedReal(chunk: string) {
  const long = fit(CTRL.repeat(MAX_VALUE_CHARS), MAX_LONG_BYTES);
  return buildJudgeRequest(
    boundOf({
      chunk_text: chunk,
      quote: fit(CTRL.repeat(MAX_QUOTE_CHARS), Math.min(MAX_QUOTE_BYTES, jsonBytes(chunk))),
      entity_type: fit(CTRL.repeat(99), MAX_ENTITY_TYPE_BYTES),
      entity_key: fit(CTRL.repeat(999), MAX_KEY_BYTES),
      attribute: fit(CTRL.repeat(99), MAX_ATTRIBUTE_BYTES),
      statement: long,
      value: long,
      effective_claimed: true,
      effective_date: '2026-01-01',
      scope: fit(CTRL.repeat(999), MAX_SCOPE_BYTES),
      scope_claimed: true,
      supersedes: { target_value: long } as BoundEvidence['supersedes'],
    }),
  );
}

const total = (req: ReturnType<typeof buildJudgeRequest>): number =>
  bytes(JUDGE_SYSTEM) + bytes(judgeUser(req));

describe('worstCaseJudgeRequest 覆盖实际发送字节', () => {
  it('全字段恰在字节上限的控制字符请求不超过保守上界(旧上界按字符数 x 填充,6 字节转义会超)', () => {
    const chunk = CTRL.repeat(1500) + ' tail';
    expect(total(worstCaseJudgeRequest(chunk))).toBeGreaterThanOrEqual(total(maxedReal(chunk)));
  });
  it('块文本含转义(换行 / 控制字符)时,引文取块的序列化字节而非原始字节', () => {
    const chunk = '\n'.repeat(900) + 'status of Alpha'; // 原始 915 字节,序列化 1815
    const w = worstCaseJudgeRequest(chunk);
    expect(w.quote.length).toBe(Math.min(jsonBytes(chunk), MAX_QUOTE_BYTES));
    expect(total(w)).toBeGreaterThanOrEqual(total(maxedReal(chunk)));
  });
  it('属性:随机字段(任意 UTF-16,含控制字符 / 孤立代理项 / 引号反斜杠)按字节上限截取后,请求不超过上界', () => {
    const str = fc.oneof(
      fc.string({ unit: 'binary', maxLength: 600 }),
      fc.string({ unit: 'grapheme', maxLength: 300 }),
      fc.constant(CTRL.repeat(600)),
      fc.constant('"\\\n'.repeat(300)),
    );
    fc.assert(
      fc.property(
        fc.string({ unit: 'binary', maxLength: 3000 }),
        fc.record({
          t: str,
          k: str,
          a: str,
          st: str,
          v: str,
          sc: str,
          tv: str,
          eff: fc.boolean(),
          start: fc.nat(2000),
          len: fc.nat(MAX_QUOTE_CHARS),
        }),
        (chunk, f) => {
          const cp = Array.from(chunk);
          const s = Math.min(f.start, cp.length);
          const quote = fit(cp.slice(s, s + f.len).join(''), MAX_QUOTE_BYTES);
          const r = buildJudgeRequest(
            boundOf({
              chunk_text: chunk,
              quote,
              entity_type: fit(f.t, MAX_ENTITY_TYPE_BYTES),
              entity_key: fit(f.k, MAX_KEY_BYTES),
              attribute: fit(f.a, MAX_ATTRIBUTE_BYTES),
              statement: fit(f.st, MAX_LONG_BYTES),
              value: fit(f.v, MAX_LONG_BYTES),
              effective_claimed: f.eff,
              scope: fit(f.sc, MAX_SCOPE_BYTES),
              scope_claimed: true,
              supersedes: {
                target_value: fit(f.tv, MAX_LONG_BYTES),
              } as BoundEvidence['supersedes'],
            }),
          );
          return total(r) <= total(worstCaseJudgeRequest(chunk));
        },
      ),
      { numRuns: 200, seed: 20261211 },
    );
  });
});

describe('整理器摘要上界(worstSummary)覆盖字段上限', () => {
  it('控制字符按字节上限填满各字段的摘要不超过 worstSummary 的序列化', () => {
    const real: FactSummary = {
      fact_id: ('f-' + 'a'.repeat(24)) as FactSummary['fact_id'],
      entity_type: fit(CTRL.repeat(99), MAX_ENTITY_TYPE_BYTES),
      entity_key: fit(CTRL.repeat(999), MAX_KEY_BYTES),
      attribute: fit(CTRL.repeat(99), MAX_ATTRIBUTE_BYTES),
      scope: fit(CTRL.repeat(999), MAX_SCOPE_BYTES),
      outcome: 'conflict',
    };
    expect(bytes(CURATE_SYSTEM) + bytes(curateUser([real]))).toBeLessThanOrEqual(
      bytes(CURATE_SYSTEM) + bytes(curateUser([worstSummary()])),
    );
  });
});

describe('worstSummary 逐字段不小于对应字节上限(M-SUMMARY-UPPER/3)', () => {
  it.each([
    ['entity_type', MAX_ENTITY_TYPE_BYTES],
    ['entity_key', MAX_KEY_BYTES],
    ['attribute', MAX_ATTRIBUTE_BYTES],
    ['scope', MAX_SCOPE_BYTES],
  ] as const)('%s 字段取满 MAX 字节', (field, max) => {
    expect(bytes(worstSummary()[field])).toBeGreaterThanOrEqual(max);
  });
  it('ASCII 填满各字段(无转义放大)的摘要不超过 worstSummary 的序列化(不靠 fact_id / outcome 余量)', () => {
    const real: FactSummary = {
      fact_id: ('f-' + 'a'.repeat(24)) as FactSummary['fact_id'],
      entity_type: 'x'.repeat(MAX_ENTITY_TYPE_BYTES),
      entity_key: 'x'.repeat(MAX_KEY_BYTES),
      attribute: 'x'.repeat(MAX_ATTRIBUTE_BYTES),
      scope: 'x'.repeat(MAX_SCOPE_BYTES),
      outcome: 'conflict',
    };
    expect(bytes(curateUser([real]))).toBeLessThanOrEqual(bytes(curateUser([worstSummary()])));
  });
});
