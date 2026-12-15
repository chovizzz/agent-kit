import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  parseAcceptanceRecord,
  parseBudgetConfirmation,
  parseOwnerGrant,
} from '../../src/realcorpus/records.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { sha } from './env.js';

/** §19.2「信任根」:三份受控记录——带外摘要、规范 JSON、严格键集、字段形状。 */

const j = (o: unknown): Uint8Array => utf8(canonicalJson(o) + '\n');
const grantObj = (): Record<string, unknown> => ({
  granted_by: 'owner-label',
  granted_on: '2026-12-15',
  repo_id: 'example-org/example-repo',
  commit_sha: '1'.repeat(40),
  files_manifest_sha256: sha('1'),
  whitelist_sha256: sha('2'),
  category: 'public-docs',
  reachability_evidence_sha256: sha('3'),
  content_reviewed: true,
});
const accObj = (): Record<string, unknown> => ({
  accepted_by: 'acceptor-label',
  accepted_on: '2026-12-15',
  grant_sha256: sha('4'),
  reachability_evidence_sha256: sha('3'),
  public_reachable: true,
});
const budObj = (kind: 'build' | 'eval'): Record<string, unknown> => ({
  by: 'owner-label',
  on: '2026-12-15',
  plan_sha256: sha('5'),
  grant_sha256: sha('4'),
  build_max_tokens: 1000,
  ...(kind === 'eval' ? { eval_max_tokens: 500 } : {}),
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
    name: 'grant',
    mk: grantObj,
    parse: (b: Uint8Array, pin: string) => parseOwnerGrant(b, pin),
    code: 'E_REAL_CORPUS_GATE',
    shapeKeys: Object.keys(grantObj()),
  },
  {
    name: 'acceptance',
    mk: accObj,
    parse: (b: Uint8Array, pin: string) => parseAcceptanceRecord(b, pin),
    code: 'E_REAL_CORPUS_GATE',
    shapeKeys: Object.keys(accObj()),
  },
  {
    name: 'budget',
    mk: () => budObj('build'),
    parse: (b: Uint8Array, pin: string) => parseBudgetConfirmation(b, pin, 'build'),
    code: 'E_REAL_BUDGET_UNCONFIRMED',
    shapeKeys: Object.keys(budObj('build')),
  },
] as const;

describe.each(CASES)('受控记录 $name:带外摘要 + 规范 JSON + 严格键集', (c) => {
  it('正:自洽的记录通过,返回摘要 = 原始字节摘要', () => {
    const b = j(c.mk());
    const r = c.parse(b, pinOf(b));
    expect(r.sha256).toBe(pinOf(b));
  });
  it('负:摘要不符 / 缺 / 非 64 位小写 hex -> {part}_pin(摘要不由记录自己决定)', () => {
    const b = j(c.mk());
    for (const pin of [sha('0'), '', 'A'.repeat(64), pinOf(b).slice(1), undefined as never]) {
      const r = part(() => c.parse(b, pin));
      expect(r.code).toBe(c.code);
      expect(r.part).toBe(`${c.name}_pin`);
    }
  });
  it('负:非规范排版(多余空白 / 缺结尾换行 / 键序 / 重复键 / CRLF)-> {part}_shape', () => {
    const o = c.mk();
    const pretty = utf8(JSON.stringify(o, null, 1) + '\n');
    const noNl = utf8(canonicalJson(o));
    const keys = Object.keys(o);
    const reordered = utf8(
      '{' +
        [...keys]
          .reverse()
          .map((k) => `${JSON.stringify(k)}:${JSON.stringify(o[k])}`)
          .join(',') +
        '}\n',
    );
    const dupKey = utf8(canonicalJson(o).replace('{', `{${JSON.stringify(keys[0])}:"x",`) + '\n');
    const crlf = utf8(canonicalJson(o) + '\r\n');
    for (const b of [pretty, noNl, reordered, dupKey, crlf]) {
      const r = part(() => c.parse(b, pinOf(b)));
      expect(r.part, canonicalJson(o).slice(0, 20)).toBe(`${c.name}_shape`);
    }
  });
  it('负:未知键 / 缺任一键 / 非对象 -> {part}_shape', () => {
    const extra = { ...c.mk(), zzz: 1 };
    const bx = j(extra);
    expect(part(() => c.parse(bx, pinOf(bx))).part).toBe(`${c.name}_shape`);
    for (const k of c.shapeKeys) {
      const o = c.mk();
      delete o[k];
      const b = j(o);
      expect(part(() => c.parse(b, pinOf(b))).part, k).toBe(`${c.name}_shape`);
    }
    for (const v of [[], null, 'x', 3]) {
      const b = j(v);
      expect(part(() => c.parse(b, pinOf(b))).part).toBe(`${c.name}_shape`);
    }
  });
  it('负:非法 UTF-8 -> {part}_shape', () => {
    const b = Uint8Array.from([0x7b, 0xff, 0x7d, 0x0a]);
    expect(part(() => c.parse(b, pinOf(b))).part).toBe(`${c.name}_shape`);
  });
  it('属性:任一字段换成同类型之外的值 -> 拒(不放宽任何字段)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...c.shapeKeys),
        // 对每个键都非法的值(正整数字段取 -7,标签 / 摘要 / 日期字段取 null、空串、超长、容器)
        fc.constantFrom<unknown>(null, -7, true, false, '', 'x'.repeat(300), [], {}),
        (k, v) => {
          const o = c.mk();
          if (o[k] === v) return;
          o[k] = v;
          const b = j(o);
          expect(part(() => c.parse(b, pinOf(b))).code).toBe(c.code);
        },
      ),
      { numRuns: 120 },
    );
  });
});

describe('OwnerGrant 细则', () => {
  it('content_reviewed 只认 true(false / 缺 / 字符串都拒)', () => {
    for (const v of [false, 'true', 1]) {
      const b = j({ ...grantObj(), content_reviewed: v });
      expect(part(() => parseOwnerGrant(b, pinOf(b))).part).toBe('grant_shape');
    }
  });
  it('commit_sha 必须 40 位小写 hex;repo_id 不得是 URL', () => {
    for (const [k, v] of [
      ['commit_sha', 'A'.repeat(40)],
      ['commit_sha', 'a'.repeat(39)],
      ['repo_id', ['https:', '//example.test/x'].join('')],
      ['repo_id', 'a b'],
      ['granted_on', '2026-13-01x'],
    ] as const) {
      const b = j({ ...grantObj(), [k]: v });
      expect(part(() => parseOwnerGrant(b, pinOf(b))).part, `${k}=${v}`).toBe('grant_shape');
    }
  });
  it('eval 块可选:缺 -> 通过且无 eval;给了则键集严格、两项都是 64 位小写 hex', () => {
    const b0 = j(grantObj());
    expect(parseOwnerGrant(b0, pinOf(b0)).value.eval).toBeUndefined();
    const ok = j({
      ...grantObj(),
      eval: { questions_sha256: sha('6'), eval_lock_sha256: sha('7') },
    });
    expect(parseOwnerGrant(ok, pinOf(ok)).value.eval).toEqual({
      questions_sha256: sha('6'),
      eval_lock_sha256: sha('7'),
    });
    for (const e of [
      {},
      { questions_sha256: sha('6') },
      { questions_sha256: sha('6'), eval_lock_sha256: 'x' },
      { questions_sha256: sha('6'), eval_lock_sha256: sha('7'), more: 1 },
      null,
      [],
    ]) {
      const b = j({ ...grantObj(), eval: e });
      expect(part(() => parseOwnerGrant(b, pinOf(b))).part).toBe('grant_shape');
    }
  });
});

describe('预算确认:键集按 kind 严格', () => {
  it('build 不含 eval_max_tokens(多出即拒);eval 必含(缺即拒);数值必须是正整数', () => {
    const bBuild = j(budObj('build'));
    expect(
      parseBudgetConfirmation(bBuild, pinOf(bBuild), 'build').value.eval_max_tokens,
    ).toBeUndefined();
    expect(part(() => parseBudgetConfirmation(bBuild, pinOf(bBuild), 'eval')).part).toBe(
      'budget_shape',
    );
    const bEval = j(budObj('eval'));
    expect(parseBudgetConfirmation(bEval, pinOf(bEval), 'eval').value.eval_max_tokens).toBe(500);
    expect(part(() => parseBudgetConfirmation(bEval, pinOf(bEval), 'build')).part).toBe(
      'budget_shape',
    );
    for (const v of [0, -1, 1.5, '10', null, Number.MAX_SAFE_INTEGER + 2]) {
      const b = j({ ...budObj('eval'), eval_max_tokens: v });
      expect(part(() => parseBudgetConfirmation(b, pinOf(b), 'eval')).part).toBe('budget_shape');
      const b2 = j({ ...budObj('build'), build_max_tokens: v });
      expect(part(() => parseBudgetConfirmation(b2, pinOf(b2), 'build')).part).toBe('budget_shape');
    }
  });
});
