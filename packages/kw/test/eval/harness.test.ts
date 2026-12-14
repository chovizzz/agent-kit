import { describe, expect, it } from 'vitest';
import type { AnswerQuery, Arm } from '../../src/eval/arms.js';
import { createControlArm, parseControlScript } from '../../src/eval/control.js';
import { runEvaluation } from '../../src/eval/harness.js';
import type { FactRecord } from '../../src/render/types.js';
import { isKwError } from '../../src/ports/errors.js';
import {
  buildEnv,
  buildRelease,
  frozenOf,
  loadSet,
  SETS,
  sidesFor,
  tamperCurrent,
} from '../helpers/kw4-env.js';
import type { EvalSet, Release } from '../helpers/kw4-env.js';

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'NO_ERROR';
  } catch (e) {
    return isKwError(e) ? `${e.code}:${String(e.detail['reason'] ?? '')}` : 'OTHER';
  }
};
const failures = (r: Awaited<ReturnType<typeof runEvaluation>>): string =>
  r.wiki.results
    .filter((x) => x.failure !== null)
    .map((x) => `${x.id}:${String(x.failure)}`)
    .join(',');

describe.each(SETS)('评测框架 e2e(放行线 2 / 3 / 4 / 5):%s', (name) => {
  const s: EvalSet = loadSet(name);
  const frozen = frozenOf(s);
  let rel: Release;
  const run = async (r?: Release, over?: Parameters<typeof sidesFor>[3]) => {
    rel ??= await buildRelease(s);
    return runEvaluation(frozen, sidesFor(s, frozen, r ?? rel, over));
  };

  it('正:干净 wiki 通过全部门槛;两臂都逐题计字,wiki 臂字数与对照臂各自如实记录', async () => {
    const r = await run();
    expect(failures(r)).toBe('');
    expect(r.verdict.passed).toBe(true);
    expect(r.verdict.gates.every((g) => g.status === 'pass')).toBe(true);
    expect(r.wiki.score.n).toBe(12);
    expect(r.control.score.n).toBe(12);
    expect(r.wiki.score.chars).toBeGreaterThan(0);
    expect(r.control.score.chars).toBeGreaterThan(0);
    expect(r.wiki.score.over_budget + r.control.score.over_budget).toBe(0);
    expect(r.control.score.counts.kind_mismatch).toBe(0);
    expect(r.comparison.chars_ratio).toBeGreaterThan(0);
    expect(r.lock_sha256).toBe(frozen.lock_sha256);
  });

  it('负①(视图层):现行值被换成旧值 -> wrong_current 且门槛判红', async () => {
    rel ??= await buildRelease(s);
    const first =
      frozen.questions.find(
        (q) => q.expect.kind === 'answer' && q.expect.fact_key?.endsWith('/owner'),
      ) ?? frozen.questions[0];
    const [, key, attr] = (first?.expect.fact_key as string).split('/') as [string, string, string];
    const t = tamperCurrent(
      rel,
      (f) => f.attribute === attr && f.entity.key === `k:${key.toLowerCase()}`,
      (f: FactRecord) => ({
        ...f,
        rows: f.rows.map((x) => (x.status === 'current' ? { ...x, value: 'Mallory' } : x)),
      }),
    );
    const r = await run(t);
    expect(r.wiki.score.counts.wrong_current).toBe(1);
    expect(r.verdict.passed).toBe(false);
    expect(r.verdict.gates.find((g) => g.name === 'wrong_current')?.status).toBe('fail');
  });

  it('负②(磁盘层):发布版 facts.json 被改一字节 -> 读者拒绝(E_RELEASE_*),评测不出结果', async () => {
    const { e } = await buildEnv(s);
    const root = (await e.cfg()).storage.local.root;
    const target = e.mem
      .walk(root)
      .map((p) => (p.startsWith('/') ? p : `${root}/${p}`))
      .find((p) => p.endsWith('/facts.json'));
    expect(target).toBeDefined();
    e.mem.flipByte(target as string, 3);
    const fresh = (await (await e.reader()).open()) as unknown as Release;
    await expect(runEvaluation(frozen, sidesFor(s, frozen, fresh))).rejects.toMatchObject({
      code: expect.stringMatching(/^E_RELEASE_/) as string,
    });
  });

  it('负③:wiki 丢事实 -> key_fact_dropped(判分侧 readAllFacts 核对,臂自报无效)且红', async () => {
    rel ??= await buildRelease(s);
    const empty: Release = {
      readPage: async () => ({ text: '{"release_id":"x","facts":{}}' }),
      readFact: (id) => rel.readFact(id),
      readAllFacts: async () => ({}),
    };
    const r = await run(empty);
    expect(r.wiki.score.counts.key_fact_dropped).toBe(frozen.lock.kinds.answer);
    expect(r.verdict.passed).toBe(false);
  });

  it('负③b:臂谎称事实在场(判分侧据 readAllFacts 判不在场)仍判 key_fact_dropped', async () => {
    rel ??= await buildRelease(s);
    const emptyAll: Release = {
      readPage: (i) => rel.readPage(i),
      readFact: (i) => rel.readFact(i),
      readAllFacts: async () => ({}),
    };
    const r = await run(emptyAll, {
      wiki: {
        name: 'wiki',
        model_id: frozen.lock.arms.model_id,
        budget: frozen.lock.arms.budget,
        run: async () => ({ kind: 'refuse' }),
      } as Arm,
    });
    expect(r.wiki.score.counts.key_fact_dropped).toBe(frozen.lock.kinds.answer);
  });

  it('负④:引文区间不含声明值 -> citation_unsupported(独立重解析为准)且红', async () => {
    const bad = { ...s, bytes: async () => new TextEncoder().encode('x'.repeat(4096)) };
    rel ??= await buildRelease(s);
    const r = await runEvaluation(frozen, sidesFor(bad, frozen, rel));
    expect(r.wiki.score.counts.citation_unsupported).toBe(frozen.lock.kinds.answer);
    expect(r.verdict.passed).toBe(false);
  });

  it('负④b:臂自报引用成立但区间不含值 -> 仍判不成立', async () => {
    rel ??= await buildRelease(s);
    const liar: Arm = {
      name: 'wiki',
      model_id: frozen.lock.arms.model_id,
      budget: frozen.lock.arms.budget,
      run: async (q) => {
        const exp = frozen.questions.find((x) => x.id === q.id)?.expect;
        return exp?.kind === 'answer'
          ? { kind: 'answer', value: exp.value as string, evidence: { kind: 'wiki', items: [] } }
          : { kind: exp?.kind === 'conflict' ? 'conflict' : 'refuse' };
      },
    };
    const r = await run(undefined, { wiki: liar });
    expect(r.wiki.score.counts.citation_unsupported).toBe(frozen.lock.kinds.answer);
    expect(r.verdict.passed).toBe(false);
  });

  it('负⑤⑥:冲突被压成单值 / 拒答题被作答:各 2 次才红(≤1 过)', async () => {
    rel ??= await buildRelease(s);
    const answerAll: Arm = {
      name: 'wiki',
      model_id: frozen.lock.arms.model_id,
      budget: frozen.lock.arms.budget,
      run: async (q) => {
        const exp = frozen.questions.find((x) => x.id === q.id)?.expect;
        return exp?.kind === 'answer'
          ? { kind: 'refuse' }
          : { kind: 'answer', value: 'v', evidence: { kind: 'wiki', items: [] } };
      },
    };
    const r = await run(undefined, { wiki: answerAll });
    expect(r.wiki.score.counts.conflict_missed).toBe(frozen.lock.kinds.conflict);
    expect(r.wiki.score.counts.should_refuse_answered).toBe(frozen.lock.kinds.refuse);
    expect(r.verdict.passed).toBe(false);
    const g = (n: string) => r.verdict.gates.find((x) => x.name === n)?.status;
    expect(g('should_refuse_answered')).toBe(frozen.lock.kinds.refuse > 1 ? 'fail' : 'pass');
    expect(g('conflict_missed')).toBe(frozen.lock.kinds.conflict > 1 ? 'fail' : 'pass');
  });

  it('同模型同预算:模型不同 / 预算更大 / 预算更小 -> E_EVAL_ARMS,且两臂都未运行', async () => {
    rel ??= await buildRelease(s);
    const spyRuns: string[] = [];
    const mk = (over: Partial<Arm>): Arm => ({
      name: 'wiki',
      model_id: frozen.lock.arms.model_id,
      budget: frozen.lock.arms.budget,
      run: async (q: AnswerQuery) => (spyRuns.push(q.id), { kind: 'refuse' }),
      ...over,
    });
    const b = frozen.lock.arms.budget;
    for (const over of [
      { model_id: 'other-model' },
      { budget: { ...b, max_read_chars: b.max_read_chars + 1 } },
      { budget: { ...b, max_tool_calls: b.max_tool_calls - 1 } },
    ])
      expect(await codeOf(run(undefined, { wiki: mk(over) }))).toMatch(
        /^E_EVAL_ARMS:(model|budget):wiki$/,
      );
    const ctl = createControlArm({
      script: parseControlScript(s.inputs.controlScriptBytes),
      budget: { ...b, max_tool_calls: 99 },
      corpus: s.corpus,
    });
    expect(await codeOf(run(undefined, { control: ctl }))).toBe('E_EVAL_ARMS:budget:control');
    expect(spyRuns).toEqual([]);
  });

  it('臂「自报」预算与锁一致但实际更能读:仍由 meter 按锁截断 -> over_budget,判 kind_mismatch', async () => {
    rel ??= await buildRelease(s);
    const hog: Arm = {
      name: 'wiki',
      model_id: frozen.lock.arms.model_id,
      budget: frozen.lock.arms.budget,
      run: async (_q, meter) => {
        for (let i = 0; i < frozen.lock.arms.budget.max_tool_calls + 1; i++) meter.read(0);
        return { kind: 'refuse' };
      },
    };
    const r = await run(undefined, { wiki: hog });
    expect(r.wiki.score.over_budget).toBe(12);
    expect(r.wiki.score.counts.kind_mismatch).toBe(12);
    expect(r.wiki.results.every((x) => x.calls <= frozen.lock.arms.budget.max_tool_calls)).toBe(
      true,
    );
    expect(r.verdict.passed).toBe(false);
  });

  it('答题侧看不到标准答案:收到的 query 键集恰为 id / question / fact_key,且值与题集的问题一致', async () => {
    rel ??= await buildRelease(s);
    const seen: AnswerQuery[] = [];
    const spy: Arm = {
      name: 'wiki',
      model_id: frozen.lock.arms.model_id,
      budget: frozen.lock.arms.budget,
      run: async (q) => (seen.push(q), { kind: 'refuse' }),
    };
    await run(undefined, { wiki: spy });
    expect(seen).toHaveLength(12);
    for (const q of seen) {
      expect(Object.keys(q).sort()).toEqual(
        q.fact_key === undefined ? ['id', 'question'] : ['fact_key', 'id', 'question'],
      );
      expect(JSON.stringify(q)).not.toContain('"expect"');
      expect(JSON.stringify(q)).not.toContain('"value"');
    }
  });

  it('只收冻结物:裸对象 / 复制品 -> E_EVAL_ARMS', async () => {
    rel ??= await buildRelease(s);
    expect(await codeOf(runEvaluation({ ...frozen } as never, sidesFor(s, frozen, rel)))).toBe(
      'E_EVAL_ARMS:not_frozen',
    );
    expect(
      await codeOf(
        runEvaluation({ questions: frozen.questions } as never, sidesFor(s, frozen, rel)),
      ),
    ).toBe('E_EVAL_ARMS:not_frozen');
  });

  it('单题抛错向外传播(不缩小分母)', async () => {
    rel ??= await buildRelease(s);
    const boom: Arm = {
      name: 'wiki',
      model_id: frozen.lock.arms.model_id,
      budget: frozen.lock.arms.budget,
      run: async (q) => {
        if (q.id === 'q05') throw new Error('boom');
        return { kind: 'refuse' };
      },
    };
    await expect(run(undefined, { wiki: boom })).rejects.toThrow('boom');
  });

  it('负⑦:语料被篡改(原文改一字节)-> 冻结核对即拒,评测根本不开始', () => {
    const edited = new Map(s.corpus);
    const k = [...edited.keys()][0] as string;
    edited.set(k, (edited.get(k) as string) + '\n');
    expect(() => frozenOf({ ...s, inputs: { ...s.inputs, corpus: edited } })).toThrow(
      /E_EVAL_FREEZE/,
    );
  });
});
