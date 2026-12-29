import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  approvedReleaseOf,
  assertApprovedReleaseId,
  assertApprovedReleaseSha,
  quotaIdentity,
  verifyBudget,
} from '../../src/realcorpus/budget.js';
import type { BudgetApproval } from '../../src/realcorpus/budget.js';
import { isReleaseIdShape, parseBudgetConfirmation } from '../../src/realcorpus/records.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import { sha, TESTED } from './env.js';

/**
 * KW5 C8(CONTRACT §26 第 1 条):评测预算确认 2 版绑定被测发布版;1 版不能用于真评测;build 用途不变。
 * 每条都走真的解析、`verifyBudget` 签发与装配用的那两个比较函数;改动后的记录一律重算带外摘要(拦下它的不能是摘要不符)。
 */
const V1 = {
  by: 'owner-label',
  on: '2026-12-15',
  plan_sha256: sha('5'),
  grant_sha256: sha('4'),
  build_max_tokens: 1000,
  eval_max_tokens: 500,
};
const V2 = { ...V1, kw_budget_confirmation: 2, ...TESTED };
const BUILD: Record<string, unknown> = { ...V1 };
delete BUILD['eval_max_tokens'];

const bytesOf = (o: object): Uint8Array => utf8(canonicalJson(o) + '\n');
const without = (o: object, k: string): object =>
  Object.fromEntries(Object.entries(o).filter(([n]) => n !== k));

type Got = { result: string; approval?: BudgetApproval; asked: number; recomputed: number };
/** 解析 -> 签发;`result` = `ok` 或 `错误码:part`,`asked` = 额度端口被调用次数。 */
async function approve(o: object, kind: 'build' | 'eval' = 'eval', grant = sha('4')): Promise<Got> {
  const bytes = bytesOf(o);
  let asked = 0;
  let recomputed = 0;
  try {
    const approval = await verifyBudget({
      read: { ok: true, bytes },
      pin: sha256Hex(bytes),
      kind,
      grantSha256: grant,
      configBuildMaxTokens: 1000,
      configEvalMaxTokens: 500,
      port: {
        approve: () => {
          asked++;
          return Promise.resolve();
        },
      },
      recompute: () => {
        recomputed++;
        return Promise.resolve({ digest: sha('5'), value: {} as never });
      },
    });
    return { result: 'ok', approval, asked, recomputed };
  } catch (e) {
    return { result: codeOf(e), asked, recomputed };
  }
}
const codeOf = (e: unknown): string => {
  const x = e as { code?: string; detail?: Record<string, unknown> };
  return `${String(x.code)}:${String(x.detail?.['part'])}`;
};
const outcome = (f: () => void): string => {
  try {
    f();
    return 'ok';
  } catch (e) {
    return codeOf(e);
  }
};
const U = (part: string): string => `E_REAL_BUDGET_UNCONFIRMED:${part}`;

/** 装配里的两次比较(顺序与 `cmdEvalReal` 相同)。 */
const bind = (a: BudgetApproval, id: string, digest: string): string =>
  outcome(() => {
    const t = approvedReleaseOf(a);
    assertApprovedReleaseId(t, id);
    assertApprovedReleaseSha(t, digest);
  });

describe('确认记录的版本', () => {
  it('2 版:解析带出两个绑定字段;签发的批准带同一对值,且冻结', async () => {
    const b = bytesOf(V2);
    expect(parseBudgetConfirmation(b, sha256Hex(b), 'eval').value).toEqual({ ...V1, ...TESTED });
    const r = await approve(V2);
    expect(`${r.result}|${r.asked}`).toBe('ok|1');
    expect(r.approval?.tested_release).toEqual(TESTED);
    expect(Object.isFrozen(r.approval?.tested_release)).toBe(true);
  });

  it('1 版用于评测:专门的 release_unbound,先于 grant 绑定、计划重算与额度端口', async () => {
    const got = [await approve(V1), await approve(V1, 'eval', sha('9'))];
    expect(got.map((r) => `${r.result}|${r.asked}|${r.recomputed}`)).toEqual([
      `${U('release_unbound')}|0|0`,
      `${U('release_unbound')}|0|0`,
    ]);
  });

  it('2 版的键只给一部分 / 版本号不是数字 2 / 取值形状不对 / 多一个键 -> budget_shape', async () => {
    const bad: Array<[string, object]> = [
      ['缺版本键', without(V2, 'kw_budget_confirmation')],
      ['缺 id', without(V2, 'release_id')],
      ['缺摘要', without(V2, 'release_sha256')],
      ['只有版本键', { ...V1, kw_budget_confirmation: 2 }],
      ['版本 1', { ...V2, kw_budget_confirmation: 1 }],
      ['版本 3', { ...V2, kw_budget_confirmation: 3 }],
      ['版本是字符串', { ...V2, kw_budget_confirmation: '2' }],
      ['id 空', { ...V2, release_id: '' }],
      ['id 含路径', { ...V2, release_id: 'a/b' }],
      ['id 含上级段', { ...V2, release_id: 'a..b' }],
      ['id 是 null', { ...V2, release_id: null }],
      ['摘要大写', { ...V2, release_sha256: 'A'.repeat(64) }],
      ['摘要短一位', { ...V2, release_sha256: 'a'.repeat(63) }],
      ['多一个键', { ...V2, extra: 1 }],
    ];
    const seen: string[] = [];
    for (const [n, o] of bad) {
      const r = await approve(o);
      seen.push(`${n}|${r.result}|${r.asked}`);
    }
    expect(seen).toEqual(bad.map(([n]) => `${n}|${U('budget_shape')}|0`));
  });

  it('build 不变:原键集通过且批准不带发布版;给 build 用 2 版的键 -> budget_shape', async () => {
    const ok = await approve(BUILD, 'build');
    expect(ok.result).toBe('ok');
    expect('tested_release' in (ok.approval as object)).toBe(false);
    expect(outcome(() => void approvedReleaseOf(ok.approval as BudgetApproval))).toBe(
      U('release_unbound'),
    );
    const { kw_budget_confirmation, release_id, release_sha256 } = V2;
    const seen: string[] = [];
    const all = { kw_budget_confirmation, release_id, release_sha256 };
    for (const add of [{ kw_budget_confirmation }, { release_id }, { release_sha256 }, all])
      seen.push((await approve({ ...BUILD, ...add }, 'build')).result);
    expect(seen).toEqual(Array.from({ length: 4 }, () => U('budget_shape')));
  });

  it('额度身份不含发布版:换一个发布版重新签,额度身份不变(已计额不会清零)', async () => {
    const a = await approve(V2);
    const b = await approve({
      ...V2,
      release_id: 'g00000002-0b0b0b0b.r001',
      release_sha256: sha('c'),
    });
    expect(`${a.result}|${b.result}`).toBe('ok|ok');
    expect(b.approval?.quota_id).toBe(a.approval?.quota_id);
    expect(a.approval?.quota_id).toBe(quotaIdentity(V1));
  });
});

describe('绑定比较:两处各自独立', () => {
  it('只有 id 不同 / 只有摘要不同 / 都相同', async () => {
    const a = (await approve(V2)).approval as BudgetApproval;
    const { release_id: id, release_sha256: digest } = TESTED;
    expect([bind(a, `${id}x`, digest), bind(a, id, sha('c')), bind(a, id, digest)]).toEqual([
      U('release_id'),
      U('release_sha256'),
      'ok',
    ]);
  });

  it('属性:确认记录里的发布版 id 或摘要任意改动一处,对着原来的发布版必被拒;没改则必通过', async () => {
    const ID_CHARS = [...'abcdefgxyzABC0123456789._-'];
    const HEX = [...'0123456789abcdef'];
    const put = (s: string, at: number, c: string): string => {
      const i = at % s.length;
      return s.slice(0, i) + c + s.slice(i + 1);
    };
    const edit = fc.record({
      field: fc.constantFrom('release_id' as const, 'release_sha256' as const),
      at: fc.nat(),
      id: fc.constantFrom(...ID_CHARS),
      hex: fc.constantFrom(...HEX),
      grow: fc.boolean(),
    });
    await holds(
      fc.asyncProperty(edit, async (m) => {
        const was = V2[m.field];
        const now =
          m.field === 'release_sha256'
            ? put(was, m.at, m.hex)
            : m.grow
              ? was + m.id
              : put(was, m.at, m.id);
        const r = await approve({ ...V2, [m.field]: now });
        // 改完仍合形状的:必须走到签发,再由比较函数拒;改坏形状的:解析就拒、端口零调用
        const got =
          r.approval === undefined
            ? `${r.result}|${r.asked}`
            : bind(r.approval, TESTED.release_id, TESTED.release_sha256);
        if (now === was) expect(got).toBe('ok');
        else if (m.field === 'release_sha256' || isReleaseIdShape(now))
          expect(got).toBe(U(m.field));
        else expect(got).toBe(`${U('budget_shape')}|0`);
      }),
      { numRuns: 300 },
    );
  });
});
