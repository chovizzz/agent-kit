import { describe, expect, it } from 'vitest';
import { buildFreeze, isFrozen, verifyFreeze } from '../../src/eval/freeze.js';
import type { FreezeInputs, Thresholds } from '../../src/eval/freeze.js';
import { isKwError } from '../../src/ports/errors.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { loadSet, SETS } from '../helpers/kw4-env.js';
import type { EvalSet } from '../helpers/kw4-env.js';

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

/** 改锁内容并重算摘要(攻击者同时控制锁与摘要文件的情形)。 */
export function relock(i: FreezeInputs, f: (lock: Record<string, unknown>) => void): FreezeInputs {
  const lock = JSON.parse(dec.decode(i.lockBytes)) as Record<string, unknown>;
  f(lock);
  const lockBytes = utf8(canonicalJson(lock) + '\n');
  return { ...i, lockBytes, lockDigestFile: `${sha256Hex(lockBytes)}  EVAL.lock.json\n` };
}

describe.each(SETS)('冻结锁(KW4 放行线 1):%s', (name) => {
  const s: EvalSet = loadSet(name);

  it('正:入库的锁通过核对,产出品牌冻结物;样本量与种类数与题集一致', () => {
    const f = verifyFreeze(s.inputs);
    expect(isFrozen(f)).toBe(true);
    expect(f.lock.sample_size).toBe(12);
    expect(f.questions).toHaveLength(12);
    expect(f.lock.kinds.answer + f.lock.kinds.refuse + f.lock.kinds.conflict).toBe(12);
    expect(isFrozen({ ...f })).toBe(false); // 复制品不是冻结物
  });

  it('buildFreeze 复现入库字节(锁与摘要文件)', () => {
    const b = buildFreeze({
      questionsBytes: s.inputs.questionsBytes,
      corpus: s.corpus,
      controlScriptBytes: s.inputs.controlScriptBytes,
      thresholds: verifyFreeze(s.inputs).lock.thresholds,
      arms: verifyFreeze(s.inputs).lock.arms,
    });
    expect(dec.decode(b.lockBytes)).toBe(dec.decode(s.inputs.lockBytes));
    expect(b.lockDigestFile).toBe(s.inputs.lockDigestFile);
  });

  it('负:题集任一字符被改 -> questions_digest(锁、摘要都不动)', () => {
    const t = dec.decode(s.inputs.questionsBytes);
    const bytes = utf8(t.replace('"id": "q01"', '"id": "q0x"'));
    expect(reasonOf(() => verifyFreeze({ ...s.inputs, questionsBytes: bytes }))).toBe(
      'questions_digest',
    );
  });

  it('负:标准答案被改(题集与锁里的题集摘要同步重算,答案摘要未更新)-> answers_digest', () => {
    const t = dec.decode(s.inputs.questionsBytes).replace('"answer"', '"refuse"');
    const qb = utf8(t);
    const i = relock(s.inputs, (l) => (l['questions_sha256'] = sha256Hex(qb)));
    expect(reasonOf(() => verifyFreeze({ ...i, questionsBytes: qb }))).toBe('answers_digest');
  });

  it('负:样本量 ±1 / 种类数被改 -> 拒(锁摘要重算后仍拒)', () => {
    for (const d of [1, -1])
      expect(
        reasonOf(() => verifyFreeze(relock(s.inputs, (l) => ((l['sample_size'] as number) += d)))),
      ).toBe('sample_size_mismatch');
    expect(
      reasonOf(() =>
        verifyFreeze(
          relock(s.inputs, (l) => {
            const k = l['kinds'] as Record<string, number>;
            k['answer'] = (k['answer'] as number) + 1;
            k['refuse'] = (k['refuse'] as number) - 1;
          }),
        ),
      ),
    ).toBe('kinds_mismatch');
  });

  it('负:题集被截成更少的题(自洽的摘要)而锁不动 -> 拒', () => {
    const j = JSON.parse(dec.decode(s.inputs.questionsBytes)) as { questions: unknown[] };
    j.questions.pop();
    const qb = utf8(JSON.stringify(j));
    expect(reasonOf(() => verifyFreeze({ ...s.inputs, questionsBytes: qb }))).toBe(
      'questions_digest',
    );
    const i = relock(s.inputs, (l) => (l['questions_sha256'] = sha256Hex(qb)));
    expect(reasonOf(() => verifyFreeze({ ...i, questionsBytes: qb }))).not.toBe('NO_ERROR');
  });

  it('负:语料多一个文件(例如题集被混入)/ 少一个 / 改一字节 / 非法路径 -> corpus_mismatch 或 corpus_path', () => {
    const plus = new Map(s.corpus).set('questions.json', dec.decode(s.inputs.questionsBytes));
    expect(reasonOf(() => verifyFreeze({ ...s.inputs, corpus: plus }))).toBe('corpus_mismatch');
    const minus = new Map(s.corpus);
    minus.delete([...minus.keys()][0] as string);
    expect(reasonOf(() => verifyFreeze({ ...s.inputs, corpus: minus }))).toBe('corpus_mismatch');
    const edited = new Map(s.corpus);
    const k = [...edited.keys()][0] as string;
    edited.set(k, (edited.get(k) as string) + ' ');
    expect(reasonOf(() => verifyFreeze({ ...s.inputs, corpus: edited }))).toBe('corpus_mismatch');
    for (const p of ['../x.md', './a.md', '/abs.md', 'a//b.md', 'a\\b.md', ''])
      expect(
        reasonOf(() => verifyFreeze({ ...s.inputs, corpus: new Map(s.corpus).set(p, 'x') })),
      ).toBe('corpus_path');
  });

  it('负:对照脚本被改 -> control_script_digest;判分口径摘要被改 -> scoring_digest', () => {
    expect(
      reasonOf(() =>
        verifyFreeze({
          ...s.inputs,
          controlScriptBytes: utf8(dec.decode(s.inputs.controlScriptBytes) + ' '),
        }),
      ),
    ).toBe('control_script_digest');
    expect(
      reasonOf(() => verifyFreeze(relock(s.inputs, (l) => (l['scoring_sha256'] = '0'.repeat(64))))),
    ).toBe('scoring_digest');
  });

  it('负:锁本体被改而摘要文件未更新 / 摘要文件格式不对 -> lock_digest', () => {
    expect(
      reasonOf(() =>
        verifyFreeze({ ...s.inputs, lockBytes: utf8(dec.decode(s.inputs.lockBytes) + ' ') }),
      ),
    ).toBe('lock_digest');
    const h = sha256Hex(s.inputs.lockBytes);
    for (const bad of [
      `${h} EVAL.lock.json\n`,
      `${h}  other.json\n`,
      `${h.toUpperCase()}  EVAL.lock.json\n`,
      `${h}  EVAL.lock.json\nextra\n`,
      '',
    ])
      expect(reasonOf(() => verifyFreeze({ ...s.inputs, lockDigestFile: bad }))).toBe(
        'lock_digest',
      );
  });

  it('带外固定摘要:一致通过;空串 / 大写 / 错值 一律拒(攻击者同时重写锁与摘要也拒)', () => {
    const h = sha256Hex(s.inputs.lockBytes);
    expect(isFrozen(verifyFreeze({ ...s.inputs, pinLockSha256: h }))).toBe(true);
    for (const p of ['', h.toUpperCase(), '0'.repeat(64)])
      expect(reasonOf(() => verifyFreeze({ ...s.inputs, pinLockSha256: p }))).toBe('lock_pin');
    const forged = relock(s.inputs, (l) => ((l['thresholds'] as Thresholds).answer_rate_min = 0));
    expect(reasonOf(() => verifyFreeze({ ...forged, pinLockSha256: h }))).toBe('lock_pin');
  });

  it('负:未知键 / 缺键 / 版本号不符 -> 拒(严格键集)', () => {
    expect(reasonOf(() => verifyFreeze(relock(s.inputs, (l) => (l['extra'] = 1))))).toMatch(
      /^keys:lock/,
    );
    expect(reasonOf(() => verifyFreeze(relock(s.inputs, (l) => delete l['arms'])))).toMatch(
      /^keys:lock/,
    );
    expect(reasonOf(() => verifyFreeze(relock(s.inputs, (l) => (l['kw_eval_lock'] = 2))))).toBe(
      'lock_version',
    );
    expect(
      reasonOf(() =>
        verifyFreeze(
          relock(
            s.inputs,
            (l) => ((l['thresholds'] as object as Record<string, unknown>)['x'] = 1),
          ),
        ),
      ),
    ).toMatch(/^keys:thresholds/);
  });

  it('负:锁不是规范 JSON + 结尾换行(缩进排版 / 缺结尾换行)-> lock_not_canonical(摘要同步重算也拒)', () => {
    const text = dec.decode(s.inputs.lockBytes);
    for (const t of [JSON.stringify(JSON.parse(text), null, 2) + '\n', text.slice(0, -1)]) {
      const lockBytes = utf8(t);
      const i = {
        ...s.inputs,
        lockBytes,
        lockDigestFile: `${sha256Hex(lockBytes)}  EVAL.lock.json\n`,
      };
      expect(reasonOf(() => verifyFreeze(i))).toBe('lock_not_canonical');
    }
  });

  it('门槛位 fail-closed:放宽 / 越界 / 非有限 / 非整数 / 缺失 一律拒;null(未定)可入锁', () => {
    const th = (f: (t: Record<string, unknown>) => void): FreezeInputs =>
      relock(s.inputs, (l) => f(l['thresholds'] as Record<string, unknown>));
    const cases: Array<[(t: Record<string, unknown>) => void, string]> = [
      [(t) => (t['wrong_current_max'] = 1), 'wrong_current_max_must_be_0'],
      [(t) => (t['kind_mismatch_max'] = 1), 'kind_mismatch_max_must_be_0'],
      [(t) => (t['should_refuse_answered_max'] = 2), 'should_refuse_answered_max'],
      [(t) => (t['conflict_missed_max'] = 2), 'conflict_missed_max'],
      [(t) => (t['conflict_missed_max'] = -1), 'conflict_missed_max'],
      [(t) => (t['conflict_missed_max'] = 0.5), 'conflict_missed_max'],
      [(t) => (t['key_fact_dropped_max'] = -1), 'key_fact_dropped_max'],
      [(t) => (t['answer_rate_min'] = 1.5), 'answer_rate_min'],
      [(t) => (t['answer_rate_min'] = -0.1), 'answer_rate_min'],
      [(t) => (t['citation_support_min'] = '1'), 'citation_support_min'],
    ];
    for (const [f, why] of cases) expect(reasonOf(() => verifyFreeze(th(f)))).toBe(why);
    expect(reasonOf(() => verifyFreeze(th((t) => delete t['answer_rate_min'])))).toMatch(
      /^keys:thresholds/,
    );
    const unset = verifyFreeze(
      th((t) => {
        t['answer_rate_min'] = null;
        t['citation_support_min'] = null;
        t['key_fact_dropped_max'] = null;
      }),
    );
    expect(unset.lock.thresholds.answer_rate_min).toBeNull();
  });

  it('预算 / 模型形状:0 / 小数 / 负 / 缺失 / 空模型名 一律拒', () => {
    const arms = (
      f: (a: Record<string, unknown>, b: Record<string, unknown>) => void,
    ): FreezeInputs =>
      relock(s.inputs, (l) => {
        const a = l['arms'] as Record<string, unknown>;
        f(a, a['budget'] as Record<string, unknown>);
      });
    for (const f of [
      (_a: Record<string, unknown>, b: Record<string, unknown>) => (b['max_read_chars'] = 0),
      (_a: Record<string, unknown>, b: Record<string, unknown>) => (b['max_tool_calls'] = 1.5),
      (_a: Record<string, unknown>, b: Record<string, unknown>) => (b['max_tool_calls'] = -1),
      (_a: Record<string, unknown>, b: Record<string, unknown>) => delete b['max_read_chars'],
      (a: Record<string, unknown>) => (a['model_id'] = ''),
    ])
      expect(reasonOf(() => verifyFreeze(arms(f)))).not.toBe('NO_ERROR');
  });
});

describe('两份题集互相独立', () => {
  it('实体、问题与摘要都不同;题型分布不同', () => {
    const [a, b] = SETS.map((n) => verifyFreeze(loadSet(n).inputs));
    const ids = (f: typeof a): string[] =>
      (f as NonNullable<typeof a>).questions.map((q) => q.expect.fact_key ?? '');
    expect(ids(a)).not.toEqual(ids(b));
    expect(new Set(ids(a)).size + new Set(ids(b)).size).toBe(new Set([...ids(a), ...ids(b)]).size);
    expect(a?.lock.questions_sha256).not.toBe(b?.lock.questions_sha256);
    expect(JSON.stringify(a?.lock.kinds)).not.toBe(JSON.stringify(b?.lock.kinds));
  });
});
