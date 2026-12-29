import { describe, expect, it } from 'vitest';
import type { Arm } from '../../src/eval/arms.js';
import {
  buildFreeze,
  buildFreezeV2,
  SCORING_SHA256,
  SCORING_SHA256_V2,
  scoringVersionOf,
  verifyEvalLockForEstimate,
  verifyFreeze,
} from '../../src/eval/freeze.js';
import type { BuildInputs, FreezeInputs, Frozen, Thresholds } from '../../src/eval/freeze.js';
import { runEvaluation } from '../../src/eval/harness.js';
import { releaseFactOracle } from '../../src/eval/judge.js';
import { ReadMeter } from '../../src/eval/meter.js';
import { parseQuestions } from '../../src/eval/questions.js';
import { SCORING_SPEC_V1, SCORING_SPEC_V2 } from '../../src/eval/scoring-spec.js';
import type { ArmScoreV2 } from '../../src/eval/scoring-v2.js';
import { isKwError } from '../../src/ports/errors.js';
import type { FactRecord } from '../../src/render/types.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { buildRelease, frozenOf, loadSet, sidesFor, tamperCurrent } from '../helpers/kw4-env.js';
import type { Release } from '../helpers/kw4-env.js';

const s = loadSet('synthetic');
const dec = new TextDecoder();
const TH: Thresholds = {
  wrong_current_max: 0,
  should_refuse_answered_max: 0,
  conflict_missed_max: 0,
  kind_mismatch_max: 0,
  key_fact_dropped_max: 0,
  answer_rate_min: 0.5,
  citation_support_min: 0.9,
};
const base = frozenOf(s);
const buildInputs = (over: Partial<BuildInputs> = {}): BuildInputs => ({
  questionsBytes: s.inputs.questionsBytes,
  corpus: s.corpus,
  controlScriptBytes: s.inputs.controlScriptBytes,
  thresholds: TH,
  arms: base.lock.arms,
  scoringVersion: 2,
  ...over,
});
const inputsOf = (i: BuildInputs): FreezeInputs => ({
  ...buildFreeze(i),
  questionsBytes: i.questionsBytes,
  corpus: i.corpus,
  controlScriptBytes: i.controlScriptBytes,
});
const frozen2: Frozen = verifyFreeze(inputsOf(buildInputs()));
const reasonOf = (f: () => unknown): string => {
  try {
    f();
    return 'NO_ERROR';
  } catch (e) {
    return isKwError(e) ? String(e.detail['reason']) : 'OTHER';
  }
};
/** 异步结果折成一个串再断言:没抛 -> RESOLVED;非 KwError -> OTHER(失败时是断言失败,不是别的异常)。 */
const outcomeOf = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'RESOLVED',
    (e: unknown) => (isKwError(e) ? `${e.code}:${String(e.detail['reason'])}` : 'OTHER'),
  );
/** 改锁里的字段并重算摘要(绕过生成侧自检,直接考解析侧)。 */
const relock = (i: FreezeInputs, mut: (l: Record<string, unknown>) => void): FreezeInputs => {
  const l = JSON.parse(dec.decode(i.lockBytes)) as Record<string, unknown>;
  mut(l);
  const lockBytes = utf8(canonicalJson(l) + '\n');
  return { ...i, lockBytes, lockDigestFile: `${sha256Hex(lockBytes)}  EVAL.lock.json\n` };
};
type Q = { id: string; question: string; expect: Record<string, unknown> };
const questionsWith = (mut: (q: Q) => void): Uint8Array => {
  const j = JSON.parse(dec.decode(s.inputs.questionsBytes)) as { questions: Q[] };
  j.questions.forEach(mut);
  return utf8(JSON.stringify(j));
};

describe('口径选版与题集锁', () => {
  it('两版摘要各自对应版本;未知摘要 -> null;缺省冻结仍是 v1', () => {
    expect(SCORING_SHA256).toBe(sha256Hex(SCORING_SPEC_V1));
    expect(SCORING_SHA256_V2).toBe(sha256Hex(SCORING_SPEC_V2));
    expect(scoringVersionOf(SCORING_SHA256)).toBe(1);
    expect(scoringVersionOf(SCORING_SHA256_V2)).toBe(2);
    expect(scoringVersionOf('0'.repeat(64))).toBeNull();
    const dflt = inputsOf(buildInputs({ scoringVersion: undefined }));
    expect(verifyFreeze(dflt).lock.scoring_sha256).toBe(SCORING_SHA256);
    expect(frozen2.lock.scoring_sha256).toBe(SCORING_SHA256_V2);
    for (const line of SCORING_SPEC_V2.split('\n')) expect(line).not.toMatch(/["'\\]/);
  });
  it('v1 文本摘要逐字节钉住', () => {
    expect(SCORING_SHA256).toBe(
      (JSON.parse(dec.decode(s.inputs.lockBytes)) as { scoring_sha256: string }).scoring_sha256,
    );
  });
  it('v2 锁:应拒答 / 冲突门槛给 1 -> 生成与解析两侧都拒;v1 锁照旧收', () => {
    for (const k of ['should_refuse_answered_max', 'conflict_missed_max'] as const) {
      const th = { ...TH, [k]: 1 };
      expect(reasonOf(() => buildFreeze(buildInputs({ thresholds: th })))).toBe(
        'threshold_invalid',
      );
      const forged = relock(inputsOf(buildInputs()), (l) => (l['thresholds'] = th));
      expect(reasonOf(() => verifyFreeze(forged))).toBe('threshold_invalid');
      const v1 = inputsOf(buildInputs({ thresholds: th, scoringVersion: 1 }));
      expect(reasonOf(() => verifyFreeze(v1))).toBe('NO_ERROR');
    }
  });
  it('v2 锁:应答题缺三段键 -> question_key(生成与核对两侧)', () => {
    for (const key of [undefined, 'task/A', 'task//s']) {
      const questionsBytes = questionsWith((q) => {
        if (q.expect['kind'] === 'answer') q.expect['fact_key'] = key;
      });
      expect(reasonOf(() => buildFreeze(buildInputs({ questionsBytes })))).toBe('question_key');
      const v1 = inputsOf(buildInputs({ questionsBytes, scoringVersion: 1 }));
      expect(reasonOf(() => verifyFreeze(v1))).toBe('NO_ERROR');
      const forged = relock(v1, (l) => (l['scoring_sha256'] = SCORING_SHA256_V2));
      const zero = relock(forged, (l) => (l['thresholds'] = TH));
      expect(reasonOf(() => verifyFreeze(zero))).toBe('question_key');
    }
  });
  it('v2 锁:应答题缺字符串标准值 -> question_value;v1 照旧收', () => {
    for (const value of [undefined, '', 3]) {
      const questionsBytes = questionsWith((q) => {
        if (q.expect['kind'] === 'answer') q.expect['value'] = value;
      });
      expect(reasonOf(() => buildFreeze(buildInputs({ questionsBytes })))).toBe('question_value');
      const v1 = inputsOf(buildInputs({ questionsBytes, scoringVersion: 1 }));
      expect(reasonOf(() => verifyFreeze(v1))).toBe('NO_ERROR');
      const forged = relock(v1, (l) => (l['scoring_sha256'] = SCORING_SHA256_V2));
      expect(reasonOf(() => verifyFreeze(forged))).toBe('question_value');
    }
  });
  it('scope:v2 解析并进答案摘要,v1 忽略;类型不对即拒', () => {
    const questionsBytes = questionsWith((q) => (q.expect['scope'] = 'eu'));
    const d = `${sha256Hex(questionsBytes)}  questions.json\n`;
    expect(parseQuestions(questionsBytes, d)[0]?.expect.scope).toBeUndefined();
    expect(parseQuestions(questionsBytes, d, { scope: true })[0]?.expect.scope).toBe('eu');
    const v2 = verifyFreeze(inputsOf(buildInputs({ questionsBytes })));
    expect(v2.questions[0]?.expect.scope).toBe('eu');
    expect(v2.lock.answers_sha256).not.toBe(frozen2.lock.answers_sha256);
    const v1Inputs = inputsOf(buildInputs({ questionsBytes, scoringVersion: 1 }));
    expect(reasonOf(() => verifyFreeze(v1Inputs))).toBe('NO_ERROR');
    const v1 = verifyFreeze(v1Inputs);
    expect(v1.lock.answers_sha256).toBe(base.lock.answers_sha256);
    const bad = questionsWith((q) => (q.expect['scope'] = 1));
    expect(reasonOf(() => buildFreeze(buildInputs({ questionsBytes: bad })))).toBe('shape');
  });
  it('核对入口:未知口径摘要配带 scope 的题集,仍报 scoring_digest', () => {
    const questionsBytes = questionsWith((q) => (q.expect['scope'] = 'eu'));
    const forged = relock(inputsOf(buildInputs({ questionsBytes })), (l) => {
      l['scoring_sha256'] = '0'.repeat(64);
    });
    expect(reasonOf(() => verifyFreeze(forged))).toBe('scoring_digest');
  });
  it('估算入口:未知口径摘要 -> scoring_digest', () => {
    const corpusLockSha256 = 'a'.repeat(64);
    const questionsBytes = questionsWith(() => undefined);
    const built = buildFreezeV2({
      ...buildInputs({ questionsBytes }),
      provenance: 'owner_confirmed_real',
      corpusLockSha256,
    });
    const i = { ...inputsOf(buildInputs()), ...built };
    expect(reasonOf(() => verifyEvalLockForEstimate({ ...i, corpusLockSha256 }))).toBe('NO_ERROR');
    const forged = relock(i, (l) => (l['scoring_sha256'] = '0'.repeat(64)));
    expect(reasonOf(() => verifyEvalLockForEstimate({ ...forged, corpusLockSha256 }))).toBe(
      'scoring_digest',
    );
  });
});

const rec = (scope: string, outcome: FactRecord['outcome'], status: string): FactRecord => ({
  page: 'p',
  anchor: 'a',
  entity: { type: 'task', key: 'k:a' },
  attribute: 's',
  scope,
  outcome,
  rows: [{ row_id: 'r', status, reason: '', value: 'v', evidence: [] }],
});
const oracle = (...records: FactRecord[]) =>
  releaseFactOracle({
    readAllFacts: async () => Object.fromEntries(records.map((r, i) => [`f${String(i)}`, r])),
  });
const stateOf = (records: FactRecord[], key = 'task/A/s', scope?: string) =>
  oracle(...records).current?.(key, scope);

describe('现行状态(判分侧)', () => {
  const cur = rec('eu', 'current', 'current');
  const unconf = rec('us', 'unconfirmed', 'unconfirmed');
  const confl = rec('apac', 'conflict', 'conflict');
  it('有现行行 / 未确认 / 冲突 / 没有这条事实', async () => {
    expect(await stateOf([cur])).toBe('current');
    expect(await stateOf([unconf])).toBe('none');
    expect(await stateOf([confl])).toBe('conflict');
    expect(await stateOf([])).toBe('none');
    expect(await stateOf([cur], 'task/B/s')).toBe('none');
    expect(await stateOf([cur], 'other/A/s')).toBe('none');
    expect(await stateOf([cur], 'task/A/t')).toBe('none');
  });
  it('没写作用域:全部作用域合看,任一有现行即有(与记录顺序无关)', async () => {
    expect(await stateOf([unconf, cur])).toBe('current');
    expect(await stateOf([confl, unconf, cur])).toBe('current');
    expect(await stateOf([unconf, confl])).toBe('conflict');
  });
  it('写了作用域:只认完全相同的串', async () => {
    expect(await stateOf([cur, unconf], 'task/A/s', 'eu')).toBe('current');
    expect(await stateOf([cur, unconf], 'task/A/s', 'us')).toBe('none');
    expect(await stateOf([cur, unconf], 'task/A/s', 'EU')).toBe('none');
  });
  it('fail-closed:键形状不对、outcome 与行状态不一致都按有现行', async () => {
    expect(await stateOf([], 'task/A')).toBe('current');
    expect(await stateOf([rec('eu', 'current', 'superseded')])).toBe('current');
  });
});

describe('harness 端到端(口径 v2)', () => {
  let rel: Release;
  const run = async (f: Frozen, r?: Release, over?: Parameters<typeof sidesFor>[3]) => {
    rel ??= await buildRelease(s);
    return runEvaluation(f, sidesFor(s, f, r ?? rel, over));
  };
  const v2Of = (x: { score: unknown }) => (x.score as ArmScoreV2).v2;
  const answers = frozen2.lock.kinds.answer;

  it('正:干净发布物过;报告标明口径、覆盖 100%,对照臂覆盖为 null', async () => {
    const r = await run(frozen2);
    expect(r.verdict.scoring_version).toBe(2);
    expect(r.verdict.passed).toBe(true);
    expect(v2Of(r.wiki)).toMatchObject({ answer_total: answers, current_coverage: 1 });
    expect(v2Of(r.control).current_coverage).toBeNull();
    const v1 = await run(base);
    expect(v1.verdict.scoring_version).toBe(1);
    expect('v2' in v1.wiki.score).toBe(false);
    expect(v1.wiki.results.some((x) => 'current' in x)).toBe(false);
  });

  it('一题现行行降为未确认:v2 只扣应答率,v1 同一发布物仍红', async () => {
    rel ??= await buildRelease(s);
    const key = base.questions.find((q) => q.expect.kind === 'answer')?.expect.fact_key as string;
    const [, k, attr] = key.split('/') as [string, string, string];
    const t = tamperCurrent(
      rel,
      (f) => f.attribute === attr && f.entity.key === `k:${k.toLowerCase()}`,
      (f) => ({
        ...f,
        outcome: 'unconfirmed',
        rows: f.rows.map((x) => ({ ...x, status: 'unconfirmed' })),
      }),
    );
    const r = await run(frozen2, t);
    expect(v2Of(r.wiki).refused_no_current).toBeGreaterThan(0);
    expect(v2Of(r.wiki).refused_with_current).toBe(0);
    expect(r.wiki.score.counts.kind_mismatch).toBe(0);
    expect(r.verdict.passed).toBe(true);
    expect((await run(base, t)).verdict.passed).toBe(false);
  });

  it('臂全部拒答:有现行却拒答,红;空发布物下全部拒答同样红', async () => {
    const mute: Arm = {
      name: 'wiki',
      model_id: base.lock.arms.model_id,
      budget: base.lock.arms.budget,
      run: async () => ({ kind: 'refuse' }),
    };
    const r = await run(frozen2, undefined, { wiki: mute });
    expect(v2Of(r.wiki).refused_with_current).toBe(answers);
    expect(r.verdict.passed).toBe(false);
    const empty: Release = {
      readPage: async () => ({ text: '{"release_id":"x","facts":{}}' }),
      readFact: (id) => rel.readFact(id),
      readAllFacts: async () => ({}),
    };
    const e = await run(frozen2, empty, { wiki: mute });
    expect(v2Of(e.wiki)).toMatchObject({ refused_no_current: answers, current_coverage: 0 });
    expect(e.verdict.passed).toBe(false);
  });

  it('对照臂拒答不因发布物缺行而宽免', async () => {
    const mute: Arm = {
      name: 'control',
      model_id: base.lock.arms.model_id,
      budget: base.lock.arms.budget,
      run: async () => ({ kind: 'refuse' }),
    };
    // 空发布物:应答题状态全是 none,状态一旦串给对照臂就会被宽免
    rel ??= await buildRelease(s);
    const empty: Release = {
      readPage: async () => ({ text: '{"release_id":"x","facts":{}}' }),
      readFact: (id) => rel.readFact(id),
      readAllFacts: async () => ({}),
    };
    const r = await run(frozen2, empty, { control: mute });
    expect(v2Of(r.wiki).refused_no_current).toBe(answers);
    expect(v2Of(r.control).refused_no_current).toBe(0);
    expect(r.control.score.counts.kind_mismatch).toBeGreaterThanOrEqual(answers);
  });

  it('臂吞掉超限异常再拒答:v2 仍按超预算判 kind_mismatch,无现行也不宽免', async () => {
    rel ??= await buildRelease(s);
    const swallow: Arm = {
      name: 'wiki',
      model_id: base.lock.arms.model_id,
      budget: base.lock.arms.budget,
      run: async (_q, meter) => {
        try {
          meter.read(base.lock.arms.budget.max_read_chars + 1);
        } catch {
          // 故意吞掉
        }
        return { kind: 'refuse' };
      },
    };
    const sides = sidesFor(s, frozen2, rel, { wiki: swallow });
    sides.wiki.judge = {
      ...sides.wiki.judge,
      facts: { present: async () => false, current: async () => 'none' },
    };
    const r = await runEvaluation(frozen2, sides);
    expect(r.wiki.score.over_budget).toBe(r.wiki.score.n);
    expect(r.wiki.score.counts.kind_mismatch).toBe(r.wiki.score.n);
    expect(v2Of(r.wiki).refused_no_current).toBe(0);
  });

  it('臂在实例上遮蔽 exhausted():超限仍判超预算', async () => {
    rel ??= await buildRelease(s);
    const shadow: Arm = {
      name: 'wiki',
      model_id: base.lock.arms.model_id,
      budget: base.lock.arms.budget,
      run: async (_q, meter) => {
        try {
          meter.read(base.lock.arms.budget.max_read_chars + 1);
        } catch {
          meter.exhausted = () => false;
        }
        return { kind: 'refuse' };
      },
    };
    const r = await run(frozen2, undefined, { wiki: shadow });
    expect(r.wiki.score.over_budget).toBe(r.wiki.score.n);
  });

  it('臂返回后才超限的读取(引用核验期间):仍判超预算,整次不过', async () => {
    rel ??= await buildRelease(s);
    const honest = sidesFor(s, frozen2, rel).wiki.arm;
    let late: (() => void) | undefined;
    const lagging: Arm = {
      name: 'wiki',
      model_id: base.lock.arms.model_id,
      budget: base.lock.arms.budget,
      run: async (q, meter) => {
        late = () => {
          try {
            meter.read(base.lock.arms.budget.max_read_chars + 1);
          } catch {
            // 故意吞掉
          }
        };
        return honest.run(q, meter);
      },
    };
    const sides = sidesFor(s, frozen2, rel, { wiki: lagging });
    const inner = sides.wiki.judge.citations;
    sides.wiki.judge = {
      ...sides.wiki.judge,
      citations: {
        supports: async (e, v) => {
          late?.();
          return inner.supports(e, v);
        },
      },
    };
    const r = await runEvaluation(frozen2, sides);
    expect(r.wiki.score.over_budget).toBe(answers);
    expect(v2Of(r.wiki).answered_correct).toBe(0);
    expect(r.verdict.passed).toBe(false);
  });

  it('臂换不掉计量器的预算:赋值与遮蔽都不放宽上限', () => {
    const cap = { max_read_chars: 5, max_tool_calls: 9 };
    const wide = { max_read_chars: 1000, max_tool_calls: 1000 };
    const m = new ReadMeter(cap);
    expect(Reflect.set(m, 'budget', wide)).toBe(false);
    Object.defineProperty(m, 'budget', { value: wide });
    expect(() => m.read(6)).toThrow('E_EVAL_BUDGET');
    expect(m.exhausted()).toBe(true);
    m.read(5);
    expect(m.chars()).toBe(5);
  });

  it('臂改不动查询对象:题号借不到别题的现行状态', async () => {
    rel ??= await buildRelease(s);
    const ids = frozen2.questions.map((q) => q.id);
    const rename: Arm = {
      name: 'wiki',
      model_id: base.lock.arms.model_id,
      budget: base.lock.arms.budget,
      run: async (q) => {
        expect(Reflect.set(q, 'id', ids[0])).toBe(false);
        return { kind: 'refuse' };
      },
    };
    const r = await run(frozen2, undefined, { wiki: rename });
    expect(r.wiki.results.map((x) => x.id)).toEqual(ids);
  });

  it('臂产出形状不对:即使发布物里没有现行行也不当作拒答,中止', async () => {
    rel ??= await buildRelease(s);
    const badEvidence = [
      undefined,
      {},
      { kind: 'wiki' },
      { kind: 'wiki', items: [1] },
      { kind: 'raw', path: 'p' },
    ].map((evidence) => ({ kind: 'answer', value: 'v', evidence }));
    for (const out of [
      null,
      undefined,
      {},
      { kind: 'invalid' },
      { kind: 'answer', value: 1 },
      ...badEvidence,
    ]) {
      const broken: Arm = {
        name: 'wiki',
        model_id: base.lock.arms.model_id,
        budget: base.lock.arms.budget,
        run: async () => out as never,
      };
      const sides = sidesFor(s, frozen2, rel, { wiki: broken });
      sides.wiki.judge = {
        ...sides.wiki.judge,
        facts: { present: async () => false, current: async () => 'none' },
      };
      expect(await outcomeOf(runEvaluation(frozen2, sides)), JSON.stringify(out)).toBe(
        'E_EVAL_ARMS:output:wiki',
      );
    }
  });

  it('现行端口返回值不在三种状态里 -> E_EVAL_ARMS,两臂都不运行', async () => {
    rel ??= await buildRelease(s);
    for (const out of [undefined, null, 'yes', true]) {
      let runs = 0;
      const spy = (name: 'wiki' | 'control'): Arm => ({
        name,
        model_id: base.lock.arms.model_id,
        budget: base.lock.arms.budget,
        run: async () => (runs++, { kind: 'refuse' }),
      });
      const sides = sidesFor(s, frozen2, rel, { wiki: spy('wiki'), control: spy('control') });
      sides.wiki.judge = {
        ...sides.wiki.judge,
        facts: { present: async () => true, current: async () => out as never },
      };
      expect(await outcomeOf(runEvaluation(frozen2, sides)), String(out)).toBe(
        'E_EVAL_ARMS:current_oracle',
      );
      expect(runs).toBe(0);
    }
  });

  it('wiki 臂判分缺现行端口 -> E_EVAL_ARMS,两臂都不运行', async () => {
    rel ??= await buildRelease(s);
    let runs = 0;
    const spy = (name: 'wiki' | 'control'): Arm => ({
      name,
      model_id: base.lock.arms.model_id,
      budget: base.lock.arms.budget,
      run: async () => (runs++, { kind: 'refuse' }),
    });
    const sides = sidesFor(s, frozen2, rel, { wiki: spy('wiki'), control: spy('control') });
    sides.wiki.judge = { ...sides.wiki.judge, facts: { present: async () => true } };
    expect(await outcomeOf(runEvaluation(frozen2, sides))).toBe('E_EVAL_ARMS:current_oracle');
    expect(runs).toBe(0);
  });
});
