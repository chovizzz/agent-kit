import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  batchQuotaIdentity,
  parseSyntheticAcceptance,
  parseSyntheticBudget,
} from '../../src/realcorpus/synthetic-records.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { sha } from './env.js';
import { holds } from '../helpers/prop.js';

/** KW5 S5.2c-1a(CONTRACT §19.24a):合成验收记录与合成预算确认——带外摘要、规范 JSON、严格键集、字段形状;额度身份不含日期。 */

const j = (o: unknown): Uint8Array => utf8(canonicalJson(o) + '\n');
const accObj = (): Record<string, unknown> => ({
  accepted_by: 'acceptor-label',
  accepted_on: '2026-12-15',
  pairs_sha256: sha('1'),
  quality_plan_sha256: sha('2'),
  smoke_plan_sha256: sha('3'),
});
const budObj = (): Record<string, unknown> => ({
  by: 'owner-label',
  on: '2026-12-15',
  plan_sha256: sha('2'),
  acceptance_sha256: sha('4'),
  max_tokens: 1000,
});
const pinOf = (b: Uint8Array): string => sha256Hex(b);
const part = (f: () => unknown): { code: string; part: string } => {
  try {
    f();
  } catch (e) {
    const x = e as { code: string; detail: Record<string, unknown> };
    return { code: x.code, part: String(x.detail['part']) };
  }
  return { code: 'NO_ERROR', part: '' };
};

const CASES = [
  {
    name: 'synth_acceptance',
    mk: accObj,
    parse: (b: Uint8Array, pin: string) => parseSyntheticAcceptance(b, pin),
  },
  {
    name: 'synth_budget',
    mk: budObj,
    parse: (b: Uint8Array, pin: string) => parseSyntheticBudget(b, pin),
  },
] as const;

describe.each(CASES)('合成记录 $name:带外摘要 + 规范 JSON + 严格键集(fail-closed)', (c) => {
  it('正:自洽的记录通过,返回摘要 = 原始字节摘要', () => {
    const b = j(c.mk());
    expect(c.parse(b, pinOf(b)).sha256).toBe(pinOf(b));
  });
  it('负:摘要不符 / 缺 / 非 64 位小写 hex -> {part}_pin(摘要不由记录自己决定)', () => {
    const b = j(c.mk());
    for (const pin of [sha('0'), '', 'A'.repeat(64), pinOf(b).slice(1), undefined as never]) {
      const r = part(() => c.parse(b, pin));
      expect(r.code).toBe('E_REAL_BUDGET_UNCONFIRMED');
      expect(r.part).toBe(`${c.name}_pin`);
    }
  });
  it('负:非规范排版(多余空白 / 缺结尾换行 / 键序 / 重复键 / CRLF)-> {part}_shape', () => {
    const o = c.mk();
    const keys = Object.keys(o);
    const reordered = utf8(
      '{' +
        [...keys]
          .reverse()
          .map((k) => `${JSON.stringify(k)}:${JSON.stringify(o[k])}`)
          .join(',') +
        '}\n',
    );
    const bad = [
      utf8(JSON.stringify(o, null, 1) + '\n'),
      utf8(canonicalJson(o)),
      reordered,
      utf8(canonicalJson(o).replace('{', `{${JSON.stringify(keys[0])}:"x",`) + '\n'),
      utf8(canonicalJson(o) + '\r\n'),
    ];
    for (const b of bad) expect(part(() => c.parse(b, pinOf(b))).part).toBe(`${c.name}_shape`);
  });
  it('负:未知键 / 缺任一键 / 非对象 / 非法 UTF-8 -> {part}_shape', () => {
    const bx = j({ ...c.mk(), zzz: 1 });
    expect(part(() => c.parse(bx, pinOf(bx))).part).toBe(`${c.name}_shape`);
    for (const k of Object.keys(c.mk())) {
      const o = c.mk();
      delete o[k];
      const b = j(o);
      expect(part(() => c.parse(b, pinOf(b))).part, k).toBe(`${c.name}_shape`);
    }
    for (const v of [[], null, 'x', 3]) {
      const b = j(v);
      expect(part(() => c.parse(b, pinOf(b))).part).toBe(`${c.name}_shape`);
    }
    const raw = Uint8Array.from([0x7b, 0xff, 0x7d, 0x0a]);
    expect(part(() => c.parse(raw, pinOf(raw))).part).toBe(`${c.name}_shape`);
  });
  it('属性:任一字段换成非法值 -> 拒(不放宽任何字段;误绑到真语料记录的键集也拒)', async () => {
    await holds(
      fc.property(
        fc.constantFrom(...Object.keys(c.mk())),
        fc.constantFrom<unknown>(null, -7, 0, 1.5, true, '', 'x'.repeat(300), [], {}),
        (k, v) => {
          const o = c.mk();
          if (o[k] === v) return;
          o[k] = v;
          const b = j(o);
          expect(part(() => c.parse(b, pinOf(b))).code).toBe('E_REAL_BUDGET_UNCONFIRMED');
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe('合成预算确认:额度数值只来自记录', () => {
  it('max_tokens 必须是正安全整数(0 / 负 / 小数 / 字符串 / 超出安全整数 -> 拒)', () => {
    for (const v of [0, -1, 1.5, '1000', Number.MAX_SAFE_INTEGER + 1, null]) {
      const b = j({ ...budObj(), max_tokens: v });
      expect(part(() => parseSyntheticBudget(b, pinOf(b))).part, String(v)).toBe(
        'synth_budget_shape',
      );
    }
    const ok = j({ ...budObj(), max_tokens: Number.MAX_SAFE_INTEGER });
    expect(parseSyntheticBudget(ok, pinOf(ok)).value.max_tokens).toBe(Number.MAX_SAFE_INTEGER);
  });
  it('真语料的预算确认键集(含 grant_sha256 / build_max_tokens)不被当作合成预算确认', () => {
    const real = {
      by: 'owner-label',
      on: '2026-12-15',
      plan_sha256: sha('5'),
      grant_sha256: sha('4'),
      build_max_tokens: 1000,
    };
    const b = j(real);
    expect(part(() => parseSyntheticBudget(b, pinOf(b))).part).toBe('synth_budget_shape');
  });
});

describe('额度身份 = sha256(plan_sha256 + 换行 + acceptance_sha256)', () => {
  it('golden;不含 by / on / max_tokens(改日期 / 额度数值不得到新额度);改任一绑定即变', () => {
    const c = { plan_sha256: sha('2'), acceptance_sha256: sha('4') };
    const id = batchQuotaIdentity(c);
    expect(id).toBe(sha256Hex(`${c.plan_sha256}\n${c.acceptance_sha256}`));
    const noise = { ...c, by: 'someone-else', on: '2027-01-01', max_tokens: 5 };
    expect(batchQuotaIdentity(noise)).toBe(id);
    expect(batchQuotaIdentity({ ...c, plan_sha256: sha('9') })).not.toBe(id);
    expect(batchQuotaIdentity({ ...c, acceptance_sha256: sha('9') })).not.toBe(id);
  });
});
