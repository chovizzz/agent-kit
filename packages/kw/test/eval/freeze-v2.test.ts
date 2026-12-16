import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assertRealEvalUsable,
  buildFreeze,
  buildFreezeV2,
  isFrozen,
  REAL_SAMPLE_FLOORS,
  verifyFreeze,
} from '../../src/eval/freeze.js';
import type { FreezeInputs, Thresholds } from '../../src/eval/freeze.js';
import { isKwError } from '../../src/ports/errors.js';
import { canonicalJson, decodeStrict, sha256Hex, utf8 } from '../../src/util/hash.js';

/** §19.4 题集锁 v2(provenance + corpus_lock_sha256)、§19.5 真调用前断言、§19.12 ④ 冲突门槛。全部合成值。 */

const CORPUS_SHA = 'c'.repeat(64);
const dec = new TextDecoder();
const reasonOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (isKwError(e, 'E_EVAL_FREEZE')) return String(e.detail['reason']);
    throw e;
  }
  return 'NO_ERROR';
};
const T = (over: Partial<Thresholds> = {}): Thresholds => ({
  wrong_current_max: 0,
  should_refuse_answered_max: 0,
  conflict_missed_max: 0,
  kind_mismatch_max: 0,
  key_fact_dropped_max: 1,
  answer_rate_min: 0.5,
  citation_support_min: 0.5,
  ...over,
});
type Kinds = { answer: number; refuse: number; conflict: number };
const questions = (k: Kinds): Uint8Array => {
  const out: unknown[] = [];
  for (let i = 0; i < k.answer; i++)
    out.push({
      id: `a${i}`,
      question: `问 a${i}`,
      expect: { kind: 'answer', fact_key: `e/${i}/x`, value: '1' },
    });
  for (let i = 0; i < k.refuse; i++)
    out.push({ id: `r${i}`, question: `问 r${i}`, expect: { kind: 'refuse' } });
  for (let i = 0; i < k.conflict; i++)
    out.push({ id: `c${i}`, question: `问 c${i}`, expect: { kind: 'conflict' } });
  return utf8(JSON.stringify({ questions: out }));
};
const GOOD: Kinds = { answer: 6, refuse: 3, conflict: 2 };
const corpus = (): Map<string, string> =>
  new Map([
    ['a.md', '# a\n'],
    ['docs/bom.md', '﻿带 BOM 的文件\n'],
  ]);
const CONTROL = utf8('{"script":[]}');
const build = (
  o: {
    kinds?: Kinds;
    provenance?: 'draft' | 'owner_confirmed_real';
    thresholds?: Thresholds;
    corpusLockSha256?: string;
  } = {},
): { lockBytes: Uint8Array; lockDigestFile: string; inputs: FreezeInputs } => {
  const qb = questions(o.kinds ?? GOOD);
  const b = buildFreezeV2({
    questionsBytes: qb,
    corpus: corpus(),
    controlScriptBytes: CONTROL,
    thresholds: o.thresholds ?? T(),
    arms: { model_id: 'm-x', budget: { max_read_chars: 1000, max_tool_calls: 8 } },
    provenance: o.provenance ?? 'owner_confirmed_real',
    corpusLockSha256: o.corpusLockSha256 ?? CORPUS_SHA,
  });
  return {
    ...b,
    inputs: {
      lockBytes: b.lockBytes,
      lockDigestFile: b.lockDigestFile,
      questionsBytes: qb,
      corpus: corpus(),
      controlScriptBytes: CONTROL,
      corpusLockSha256: CORPUS_SHA,
    },
  };
};
/** 改锁内容并重算摘要(攻击者同时控制锁与摘要文件)。 */
function relock(i: FreezeInputs, f: (l: Record<string, unknown>) => void): FreezeInputs {
  const lock = JSON.parse(dec.decode(i.lockBytes)) as Record<string, unknown>;
  f(lock);
  const lockBytes = utf8(canonicalJson(lock) + '\n');
  return { ...i, lockBytes, lockDigestFile: `${sha256Hex(lockBytes)}  EVAL.lock.json\n` };
}

describe('锁 v2:正例与绑定', () => {
  it('正:owner_confirmed_real + 合格样本 -> 通过 verifyFreeze,真调用前断言也过;锁带 provenance 与语料锁摘要', () => {
    const b = build();
    const f = verifyFreeze(b.inputs);
    expect(isFrozen(f)).toBe(true);
    expect(f.lock.kw_eval_lock).toBe(2);
    if (f.lock.kw_eval_lock === 2) {
      expect(f.lock.provenance).toBe('owner_confirmed_real');
      expect(f.lock.corpus_lock_sha256).toBe(CORPUS_SHA);
    }
    expect(() => assertRealEvalUsable(f)).not.toThrow();
  });
  it('语料清单对「已验证的字节」逐字相等:含 BOM 的文件解码再编码后摘要不变', () => {
    const b = build();
    const lock = JSON.parse(dec.decode(b.lockBytes)) as {
      corpus: Array<{ path: string; sha256: string }>;
    };
    const bomBytes = utf8('﻿带 BOM 的文件\n');
    expect(bomBytes.slice(0, 3)).toEqual(Uint8Array.from([0xef, 0xbb, 0xbf]));
    // 闸里用的解码(保留 BOM)再编码 = 原字节,故按文本算的清单摘要与按原始字节算的相等
    expect(utf8(decodeStrict(bomBytes))).toEqual(bomBytes);
    expect(lock.corpus.find((e) => e.path === 'docs/bom.md')?.sha256).toBe(sha256Hex(bomBytes));
  });
  it('v2 必须带已验证的语料锁摘要且相等:缺 / 不等 -> corpus_lock_mismatch(题集因此绑定到语料)', () => {
    const b = build();
    const { corpusLockSha256: _x, ...noPin } = b.inputs;
    void _x;
    expect(reasonOf(() => verifyFreeze(noPin))).toBe('corpus_lock_mismatch');
    expect(reasonOf(() => verifyFreeze({ ...b.inputs, corpusLockSha256: 'd'.repeat(64) }))).toBe(
      'corpus_lock_mismatch',
    );
  });
  it('语料被改一个字节 -> corpus_mismatch(沿用 §18.2 精确相等)', () => {
    const b = build();
    const c = corpus();
    c.set('a.md', '# a!\n');
    expect(reasonOf(() => verifyFreeze({ ...b.inputs, corpus: c }))).toBe('corpus_mismatch');
  });
});

describe('锁 v2:版本与键集(v1 照旧可验)', () => {
  it('v1 锁(buildFreeze)不受影响:忽略 corpusLockSha256;v1 允许 conflict_missed_max: 1 配 1 道冲突题', () => {
    const qb = questions({ answer: 3, refuse: 1, conflict: 1 });
    const b = buildFreeze({
      questionsBytes: qb,
      corpus: corpus(),
      controlScriptBytes: CONTROL,
      thresholds: T({ conflict_missed_max: 1 }),
      arms: { model_id: 'm-x', budget: { max_read_chars: 1000, max_tool_calls: 8 } },
    });
    const i: FreezeInputs = {
      lockBytes: b.lockBytes,
      lockDigestFile: b.lockDigestFile,
      questionsBytes: qb,
      corpus: corpus(),
      controlScriptBytes: CONTROL,
    };
    expect(isFrozen(verifyFreeze(i))).toBe(true);
    expect(isFrozen(verifyFreeze({ ...i, corpusLockSha256: 'e'.repeat(64) }))).toBe(true);
    // v1 无 provenance:真调用前一律拒(按「未确认」)
    expect(reasonOf(() => assertRealEvalUsable(verifyFreeze(i)))).toBe('questions_unconfirmed');
  });
  it('v1 正文改标 2 -> lock_version;v2 缺 provenance / 缺 corpus_lock_sha256 / 多键 -> keys:lock;provenance 取值非法 -> provenance', () => {
    const b = build();
    const v1 = buildFreeze({
      questionsBytes: b.inputs.questionsBytes,
      corpus: corpus(),
      controlScriptBytes: CONTROL,
      thresholds: T(),
      arms: { model_id: 'm-x', budget: { max_read_chars: 1000, max_tool_calls: 8 } },
    });
    const relabeled = relock(
      { ...b.inputs, lockBytes: v1.lockBytes, lockDigestFile: v1.lockDigestFile },
      (l) => (l['kw_eval_lock'] = 2),
    );
    expect(reasonOf(() => verifyFreeze(relabeled))).toBe('lock_version');
    for (const k of ['provenance', 'corpus_lock_sha256'])
      expect(reasonOf(() => verifyFreeze(relock(b.inputs, (l) => delete l[k])))).toMatch(
        /^keys:lock/,
      );
    expect(reasonOf(() => verifyFreeze(relock(b.inputs, (l) => (l['extra'] = 1))))).toMatch(
      /^keys:lock/,
    );
    expect(
      reasonOf(() => verifyFreeze(relock(b.inputs, (l) => (l['provenance'] = 'confirmed')))),
    ).toBe('provenance');
    expect(
      reasonOf(() => verifyFreeze(relock(b.inputs, (l) => (l['corpus_lock_sha256'] = 'Z')))),
    ).toBe('hex:corpus_lock_sha256');
    expect(reasonOf(() => verifyFreeze(relock(b.inputs, (l) => (l['kw_eval_lock'] = 3))))).toBe(
      'lock_version',
    );
  });
});

describe('真调用前断言 assertRealEvalUsable(M-EVAL-PROVENANCE / THRESHOLD-NULL / KIND-EMPTY)', () => {
  it('draft 可演练(含 null 门槛、小样本)能被 verifyFreeze 通过,但真调用前一律拒 questions_unconfirmed', () => {
    const b = build({
      provenance: 'draft',
      kinds: { answer: 1, refuse: 0, conflict: 0 },
      thresholds: T({
        key_fact_dropped_max: null,
        answer_rate_min: null,
        citation_support_min: null,
      }),
    });
    const f = verifyFreeze(b.inputs);
    expect(reasonOf(() => assertRealEvalUsable(f))).toBe('questions_unconfirmed');
  });
  it('把 draft 锁手工改标 owner_confirmed_real(自签)不改变 verifyFreeze 的结论,真调用仍按其余规则拒', () => {
    const b = build({
      provenance: 'draft',
      thresholds: T({ answer_rate_min: null }),
    });
    const f = verifyFreeze(relock(b.inputs, (l) => (l['provenance'] = 'owner_confirmed_real')));
    expect(reasonOf(() => assertRealEvalUsable(f))).toBe('threshold_unset');
  });
  it.each(['key_fact_dropped_max', 'answer_rate_min', 'citation_support_min'] as const)(
    '门槛 %s 仍为 null -> 生成真锁即拒;手工改出的真锁 -> 真调用前 threshold_unset(缺值不取缺省)',
    (k) => {
      expect(reasonOf(() => build({ thresholds: T({ [k]: null }) }))).toBe('threshold_unset');
      const d = build({ provenance: 'draft', thresholds: T({ [k]: null }) });
      const f = verifyFreeze(relock(d.inputs, (l) => (l['provenance'] = 'owner_confirmed_real')));
      expect(reasonOf(() => assertRealEvalUsable(f))).toBe('threshold_unset');
    },
  );
  it.each([
    [{ answer: 6, refuse: 2, conflict: 2 }, 'kind_empty'],
    [{ answer: 6, refuse: 3, conflict: 0 }, 'kind_empty'],
    [{ answer: 0, refuse: 6, conflict: 3 }, 'kind_empty'],
    [{ answer: 4, refuse: 3, conflict: 2 }, 'sample_floor'],
  ] as const)(
    '样本 %j 低于下限 -> 生成真锁即拒 %s;draft 手工改标后真调用前同样拒',
    (kinds, reason) => {
      expect(reasonOf(() => build({ kinds }))).toBe(reason);
      const d = build({ provenance: 'draft', kinds });
      const f = verifyFreeze(relock(d.inputs, (l) => (l['provenance'] = 'owner_confirmed_real')));
      expect(reasonOf(() => assertRealEvalUsable(f))).toBe(reason);
    },
  );
  it('下限常量就是契约值(只许收紧):sample 10 / answer 1 / refuse 3 / conflict 1', () => {
    expect(REAL_SAMPLE_FLOORS).toEqual({ sample_size: 10, answer: 1, refuse: 3, conflict: 1 });
  });
  it('只收通过 verifyFreeze 的冻结物:裸对象 / 复制品 -> not_frozen', () => {
    const f = verifyFreeze(build().inputs);
    expect(reasonOf(() => assertRealEvalUsable({ ...f }))).toBe('not_frozen');
    expect(reasonOf(() => assertRealEvalUsable({} as never))).toBe('not_frozen');
  });
  it('属性:真调用前通过 <=> 来源已确认 且 三个门槛非 null 且 各下限成立', () => {
    fc.assert(
      fc.property(
        fc
          .record({ answer: fc.nat(8), refuse: fc.nat(5), conflict: fc.nat(4) })
          .filter((k) => k.answer + k.refuse + k.conflict > 0),
        fc.boolean(),
        fc.constantFrom<number | null>(null, 0, 1),
        (kinds, confirmed, drop) => {
          const th = T({ key_fact_dropped_max: drop });
          const sample = kinds.answer + kinds.refuse + kinds.conflict;
          const floorsOk =
            sample >= 10 && kinds.answer >= 1 && kinds.refuse >= 3 && kinds.conflict >= 1;
          const d = build({ provenance: 'draft', kinds, thresholds: th });
          const f = verifyFreeze(
            confirmed
              ? relock(d.inputs, (l) => (l['provenance'] = 'owner_confirmed_real'))
              : d.inputs,
          );
          const ok = reasonOf(() => assertRealEvalUsable(f)) === 'NO_ERROR';
          expect(ok).toBe(confirmed && drop !== null && floorsOk);
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe('§19.12 ④:冲突样本 < 2 题时 conflict_missed_max 必须为 0(只用于 v2)', () => {
  it('1 道冲突题 + conflict_missed_max: 1 -> threshold_invalid(生成与解析两处);2 道则放行;0 恒放行', () => {
    const one: Kinds = { answer: 6, refuse: 3, conflict: 1 };
    expect(reasonOf(() => build({ kinds: one, thresholds: T({ conflict_missed_max: 1 }) }))).toBe(
      'threshold_invalid',
    );
    expect(reasonOf(() => build({ kinds: one, thresholds: T({ conflict_missed_max: 0 }) }))).toBe(
      'NO_ERROR',
    );
    expect(reasonOf(() => build({ thresholds: T({ conflict_missed_max: 1 }) }))).toBe('NO_ERROR');
    // 自洽的手工锁(攻击者同时控制锁与摘要文件):解析处同样拒
    const ok = build({ kinds: one });
    const forged = relock(
      ok.inputs,
      (l) => ((l['thresholds'] as Thresholds).conflict_missed_max = 1),
    );
    expect(reasonOf(() => verifyFreeze(forged))).toBe('threshold_invalid');
  });
  it('draft 同样受此规则约束(它是锁的一致性规则,不是真调用规则)', () => {
    expect(
      reasonOf(() =>
        build({
          provenance: 'draft',
          kinds: { answer: 1, refuse: 1, conflict: 1 },
          thresholds: T({ conflict_missed_max: 1 }),
        }),
      ),
    ).toBe('threshold_invalid');
  });
});

describe('签发物不可变 / 生成侧自检', () => {
  it('冻结物深冻结:验证后改门槛 / 种类 / 题目文本都抛错', () => {
    // MUTATION-ANCHOR: M-FREEZE-DEEP(只浅冻结 -> 验证后可把 null 门槛补成数值、扫描后可替换题目文本)
    const f = verifyFreeze(build().inputs);
    expect(() => ((f.lock.thresholds as Thresholds).answer_rate_min = 0.1)).toThrow(TypeError);
    expect(() => ((f.lock.kinds as { answer: number }).answer = 99)).toThrow(TypeError);
    expect(() => ((f.questions[0] as { question: string }).question = 'x')).toThrow(TypeError);
    expect(Object.isFrozen(f.lock.corpus)).toBe(true);
    expect(() => assertRealEvalUsable(f)).not.toThrow();
  });
  it('生成侧自检:门槛越界 / 来源取值非法的 v2 不产出(与解析侧同一口径)', () => {
    expect(reasonOf(() => build({ thresholds: T({ answer_rate_min: 2 }) }))).not.toBe('NO_ERROR');
    expect(reasonOf(() => build({ provenance: 'confirmed' as unknown as 'draft' }))).toBe(
      'provenance',
    );
  });
});
