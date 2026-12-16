import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ANSWER_READ_MAX_CHARS,
  createModelControlArm,
  createModelWikiArm,
  excerptLength,
} from '../../src/eval/arms-model.js';
import type { AnswerRoundRequest, AnswerRoundResult } from '../../src/eval/arms-model.js';
import { ANSWER_ERRORS, ANSWER_MAX_TOOL_CALLS } from '../../src/eval/answer-prompt.js';
import type { WikiView } from '../../src/eval/answerer.js';
import type { AnswerQuery } from '../../src/eval/arms.js';
import { ReadMeter } from '../../src/eval/meter.js';
import { KwError } from '../../src/ports/errors.js';
import type { FactRecord } from '../../src/render/types.js';
import { settled } from '../helpers/settled.js';

/**
 * 两个模型驱动臂的循环语义(CONTRACT 19.16 续三;M-S53B3B-ROUND-CAP / TOOL-BUDGET-METER / ACTION-PATH-LOCKSET / ANSWER-NO-ORACLE / GREP-OUTPUT-CAP)。
 * 发送端口用脚本桩:不经管线,只测臂自己的轮次 / 计量 / 投影 / 工具。属性测试以断言收口(fc.check + expect)。
 */

const j = (o: unknown): string => JSON.stringify(o);
const tool = (name: string, args: unknown = {}): string => j({ action: 'tool', tool: name, args });
const fin = (answer: unknown): string => j({ action: 'final', answer });
const REFUSE = fin({ kind: 'refuse' });

type Scripted = {
  reqs: AnswerRoundRequest[];
  send(r: AnswerRoundRequest): Promise<AnswerRoundResult>;
};
/** 按序应答的发送桩;脚本用尽后一直回最后一条。记录每次请求(深拷贝,防被后续改动)。 */
function scripted(texts: readonly (string | AnswerRoundResult)[]): Scripted {
  const reqs: AnswerRoundRequest[] = [];
  return {
    reqs,
    send(r) {
      reqs.push(structuredClone(r));
      const t = texts[Math.min(reqs.length - 1, texts.length - 1)] as string | AnswerRoundResult;
      return Promise.resolve(typeof t === 'string' ? { kind: 'ok', text: t } : t);
    },
  };
}

const factOf = (value: string): FactRecord =>
  ({
    outcome: 'current',
    rows: [
      {
        status: 'current',
        value,
        evidence: [{ file: 'docs/a.md', locator: { kind: 'md', start: 0, end: 4 } }],
      },
    ],
  }) as unknown as FactRecord;

const notFound = (id: string): KwError =>
  new KwError(id.startsWith('f') ? 'E_FACT_UNKNOWN' : 'E_PAGE_UNKNOWN');
const view = (o: { tamper?: boolean } = {}): WikiView & { reads: string[] } => {
  const reads: string[] = [];
  return {
    reads,
    async readPage(id) {
      reads.push(`page:${id}`);
      if (o.tamper === true) throw new KwError('E_RELEASE_TAMPERED', { reason: 'page_digest' });
      if (id === 'facts.json') return { text: '{"facts":{"f1":{}}}' };
      if (id === 'p1') return { text: 'page one text' };
      throw notFound(id);
    },
    async readFact(id) {
      reads.push(`fact:${id}`);
      if (id === 'f1') return factOf('Tuesday');
      throw notFound(id);
    },
  };
};
const Q: AnswerQuery = { id: 'q1', question: 'When?' };
const budget = (calls: number, chars = 10_000) => ({
  max_tool_calls: calls,
  max_read_chars: chars,
});
const meterOf = (calls: number, chars = 10_000): ReadMeter => new ReadMeter(budget(calls, chars));

describe('wiki 臂:多轮循环', () => {
  it('facts_index -> read_fact -> 最终答案;证据取自本题读到的事实,每轮请求只带投影与已有轮次', async () => {
    const s = scripted([
      tool('facts_index'),
      tool('read_fact', { id: 'f1' }),
      fin({ kind: 'answer', value: 'Tuesday', fact: 'f1' }),
    ]);
    const arm = createModelWikiArm({ model_id: 'm', budget: budget(3), view: view(), sender: s });
    const meter = meterOf(3);
    const a = await arm.run(Q, meter);
    expect(a.kind).toBe('answer');
    if (a.kind !== 'answer') return;
    expect(a.value).toBe('Tuesday');
    expect(a.evidence.kind).toBe('wiki');
    if (a.evidence.kind === 'wiki') expect(a.evidence.items).toHaveLength(1);
    expect(s.reqs.map((r) => r.round)).toEqual([1, 2, 3]);
    expect(s.reqs.map((r) => r.transcript.length)).toEqual([0, 1, 2]);
    expect(s.reqs.every((r) => r.arm === 'wiki' && r.ordinal === 0)).toBe(true);
    expect(meter.calls()).toBe(2);
  });
  it('最终答案引用没读过的事实 -> 答案照给但没有证据 引用不成立由判分侧判', async () => {
    const s = scripted([fin({ kind: 'answer', value: 'Tuesday', fact: 'f9' })]);
    const arm = createModelWikiArm({ model_id: 'm', budget: budget(2), view: view(), sender: s });
    const a = await arm.run(Q, meterOf(2));
    expect(a).toMatchObject({ kind: 'answer', evidence: { kind: 'wiki', items: [] } });
  });
  it('refuse / conflict 直接返回', async () => {
    for (const kind of ['refuse', 'conflict'] as const) {
      const arm = createModelWikiArm({
        model_id: 'm',
        budget: budget(1),
        view: view(),
        sender: scripted([fin({ kind })]),
      });
      expect(await arm.run(Q, meterOf(1))).toEqual({ kind });
    }
  });
  it('页面 / 事实不存在 -> 固定 not_found 文案回灌 不回显 id;篡改错误向外传播不被吞', async () => {
    const s = scripted([tool('read_page', { id: 'zzz' }), REFUSE]);
    const v = view();
    const arm = createModelWikiArm({ model_id: 'm', budget: budget(2), view: v, sender: s });
    await arm.run(Q, meterOf(2));
    expect(s.reqs[1]?.transcript[0]?.result).toEqual({ kind: 'error', code: 'not_found' });
    expect(j(s.reqs[1])).not.toContain('zzz"}');
    const t = createModelWikiArm({
      model_id: 'm',
      budget: budget(2),
      view: view({ tamper: true }),
      sender: scripted([tool('facts_index'), REFUSE]),
    });
    const r = await settled(t.run(Q, meterOf(2)));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('E_RELEASE_TAMPERED');
  });
});

describe('轮数与工具额度', () => {
  it('模型一直给工具动作:发送恰 max_tool_calls 加 1 次,第 max_tool_calls 加 1 个工具动作抛 E_EVAL_BUDGET', async () => {
    for (const max of [0, 1, 2, 5]) {
      const s = scripted([tool('facts_index')]);
      const arm = createModelWikiArm({
        model_id: 'm',
        budget: budget(max),
        view: view(),
        sender: s,
      });
      const meter = meterOf(max);
      const r = await settled(arm.run(Q, meter));
      expect(r.ok, `max=${max}`).toBe(false);
      if (!r.ok) expect(r.code).toBe('E_EVAL_BUDGET');
      expect(s.reqs.length, `max=${max}`).toBe(max + 1);
      expect(meter.calls(), `max=${max}`).toBe(max);
    }
  });
  it('额度用完后的工具动作不再执行:底层读取恰 max_tool_calls 次 而不是多一次', async () => {
    for (const max of [0, 1, 3]) {
      const v = view();
      const arm = createModelWikiArm({
        model_id: 'm',
        budget: budget(max),
        view: v,
        sender: scripted([tool('facts_index')]),
      });
      const r = await settled(arm.run(Q, meterOf(max)));
      expect(r.ok, `max=${max}`).toBe(false);
      expect(v.reads.length, `max=${max}`).toBe(max);
    }
  });
  it('属性:任意长度的动作序列,模型轮数不超过 max_tool_calls 加 1,工具额度不超过 max_tool_calls', () => {
    const step = fc.constantFrom(
      tool('facts_index'),
      tool('read_page', { id: 'p1' }),
      tool('nonsense'),
      'garbage',
      REFUSE,
    );
    return (async () => {
      let ran = 0;
      const res = await fc.check(
        fc.asyncProperty(
          fc.integer({ min: 0, max: 6 }),
          fc.array(step, { maxLength: 12 }),
          async (max, steps) => {
            const s = scripted(steps.length === 0 ? [REFUSE] : steps);
            const arm = createModelWikiArm({
              model_id: 'm',
              budget: budget(max),
              view: view(),
              sender: s,
            });
            const meter = meterOf(max);
            await settled(arm.run(Q, meter));
            ran++;
            expect(s.reqs.length).toBeLessThanOrEqual(max + 1);
            expect(meter.calls()).toBeLessThanOrEqual(max);
          },
        ),
        { numRuns: 120, seed: 20261216 },
      );
      expect(res.failed, `seed=${res.seed} ce=${JSON.stringify(res.counterexample)}`).toBe(false);
      expect(ran).toBeGreaterThan(0);
    })();
  });
  it('无效动作也占一次工具额度:max=1 时 无效 -> 最终 通过;无效 -> 无效 -> 额度耗尽', async () => {
    const ok = createModelWikiArm({
      model_id: 'm',
      budget: budget(1),
      view: view(),
      sender: scripted(['garbage', REFUSE]),
    });
    const m1 = meterOf(1);
    expect(await ok.run(Q, m1)).toEqual({ kind: 'refuse' });
    expect(m1.calls()).toBe(1);
    const s = scripted(['garbage']);
    const bad = createModelWikiArm({ model_id: 'm', budget: budget(1), view: view(), sender: s });
    const r = await settled(bad.run(Q, meterOf(1)));
    expect(r.ok).toBe(false);
    expect(s.reqs).toHaveLength(2);
    // 无效动作的回灌是固定文案码,不含模型原文
    expect(s.reqs[1]?.transcript[0]?.result).toEqual({ kind: 'error', code: 'invalid_action' });
  });
  it('读入字数边界:结果长度恰等于剩余额度通过;多 1 个字符 -> E_EVAL_BUDGET 且不交付', async () => {
    const text = 'x'.repeat(19);
    const v: WikiView = {
      readPage: () => Promise.resolve({ text }),
      readFact: () => Promise.reject(notFound('f1')),
    };
    const run = async (chars: number): Promise<{ ok: boolean; sends: number }> => {
      const s = scripted([tool('read_page', { id: 'p1' }), REFUSE]);
      const arm = createModelWikiArm({
        model_id: 'm',
        budget: budget(2, chars),
        view: v,
        sender: s,
      });
      const r = await settled(arm.run(Q, meterOf(2, chars)));
      return { ok: r.ok, sends: s.reqs.length };
    };
    expect(await run(19)).toEqual({ ok: true, sends: 2 });
    expect(await run(18)).toEqual({ ok: false, sends: 1 });
  });
  it('空的计数上限 0:首轮只能最终作答', async () => {
    const s = scripted([REFUSE]);
    const arm = createModelWikiArm({ model_id: 'm', budget: budget(0), view: view(), sender: s });
    expect(await arm.run(Q, meterOf(0))).toEqual({ kind: 'refuse' });
    const t = scripted([tool('facts_index')]);
    const bad = createModelWikiArm({ model_id: 'm', budget: budget(0), view: view(), sender: t });
    const r = await settled(bad.run(Q, meterOf(0)));
    expect(r.ok).toBe(false);
    expect(t.reqs).toHaveLength(1);
  });
  it('max_tool_calls 超过载荷轮数上限 -> 构造即 E_EVAL_ARMS;上限本身可构造', () => {
    const mk = (n: number) => () =>
      createModelWikiArm({
        model_id: 'm',
        budget: budget(n),
        view: view(),
        sender: scripted([REFUSE]),
      });
    expect(mk(ANSWER_MAX_TOOL_CALLS)).not.toThrow();
    expect(mk(ANSWER_MAX_TOOL_CALLS + 1)).toThrow('E_EVAL_ARMS');
    expect(mk(-1)).toThrow('E_EVAL_ARMS');
    expect(mk(1.5)).toThrow('E_EVAL_ARMS');
  });
});

describe('题目投影:判分侧数据进不了发送上下文', () => {
  it('题目对象带 fact_key / expect / source_ref 金丝雀:发送请求的 query 只有 id 与 question,全部请求字节里 0 次', async () => {
    const canary = {
      fact_key: 'task/ZZCANARYKEY/status',
      expect: { value: 'ZZCANARYVALUE' },
      source_ref: 'ZZCANARYREF',
    };
    const q = { id: 'q1', question: 'When?', ...canary } as unknown as AnswerQuery;
    for (const make of [
      (s: Scripted) =>
        createModelWikiArm({ model_id: 'm', budget: budget(2), view: view(), sender: s }),
      (s: Scripted) =>
        createModelControlArm({
          model_id: 'm',
          budget: budget(2),
          corpus: new Map([['a.md', 'x']]),
          sender: s,
        }),
    ]) {
      const s = scripted([REFUSE]);
      await make(s).run(q, meterOf(2));
      expect(s.reqs).toHaveLength(1);
      expect(Object.keys((s.reqs[0] as AnswerRoundRequest).query).sort()).toEqual([
        'id',
        'question',
      ]);
      const bytes = j(s.reqs);
      for (const c of ['ZZCANARYKEY', 'ZZCANARYVALUE', 'ZZCANARYREF'])
        expect(bytes).not.toContain(c);
    }
  });
  it('发送桩改动它收到的 transcript 不影响臂下一轮的请求', async () => {
    const seen: number[] = [];
    const sender = {
      send(r: AnswerRoundRequest): Promise<AnswerRoundResult> {
        seen.push(r.transcript.length);
        (r.transcript as unknown[]).push({ junk: true });
        return Promise.resolve({
          kind: 'ok',
          text: seen.length < 3 ? tool('facts_index') : REFUSE,
        });
      },
    };
    const arm = createModelWikiArm({ model_id: 'm', budget: budget(3), view: view(), sender });
    await arm.run(Q, meterOf(3));
    expect(seen).toEqual([0, 1, 2]);
  });
  it('每道题的 ordinal 递增 调用 id 由它造,不用题目 id', async () => {
    const s = scripted([REFUSE]);
    const arm = createModelWikiArm({ model_id: 'm', budget: budget(1), view: view(), sender: s });
    await arm.run(Q, meterOf(1));
    await arm.run({ id: 'q2', question: 'Who?' }, meterOf(1));
    expect(s.reqs.map((r) => r.ordinal)).toEqual([0, 1]);
  });
});

describe('模型调用失败', () => {
  it('发送端口回 failed -> 按错记:E_EVAL_BUDGET 且上报原因;不会被当作拒答', async () => {
    const failures: string[] = [];
    for (const why of ['denied:provenance', 'policy_refusal', 'protocol_error:http_403']) {
      const arm = createModelWikiArm({
        model_id: 'm',
        budget: budget(2),
        view: view(),
        sender: scripted([{ kind: 'failed', why }]),
        hooks: { onFailure: (f) => failures.push(`${f.arm}:${f.id}:${f.why}`) },
      });
      const r = await settled(arm.run(Q, meterOf(2)));
      expect(r.ok, why).toBe(false);
      if (!r.ok) expect(r.code).toBe('E_EVAL_BUDGET');
    }
    expect(failures).toEqual([
      'wiki:q1:denied:provenance',
      'wiki:q1:policy_refusal',
      'wiki:q1:protocol_error:http_403',
    ]);
  });
});

const CORPUS = new Map([
  ['docs/a.md', 'Alpha line\nThe (a+)+$ literal here\nbeta Line\n'],
  ['docs/b.md', 'nothing here\n'],
  ['docs/c.md', 'ALPHA again\n'],
]);

describe('对照臂工具', () => {
  it('grep 是字面量子串 加 大小写不敏感:正则元字符按字面匹配,结果按文件分块', async () => {
    const s = scripted([
      tool('grep', { pattern: '(a+)+$' }),
      tool('grep', { pattern: 'alpha' }),
      REFUSE,
    ]);
    const arm = createModelControlArm({
      model_id: 'm',
      budget: budget(3),
      corpus: CORPUS,
      sender: s,
    });
    await arm.run(Q, meterOf(3));
    const first = s.reqs[1]?.transcript[0]?.result;
    expect(first).toEqual({
      kind: 'excerpt',
      blocks: [{ file: 'docs/a.md', body: '2:The (a+)+$ literal here', derivation: 'grep' }],
    });
    const second = s.reqs[2]?.transcript[1]?.result;
    expect(second).toEqual({
      kind: 'excerpt',
      blocks: [
        { file: 'docs/a.md', body: '1:Alpha line', derivation: 'grep' },
        { file: 'docs/c.md', body: '1:ALPHA again', derivation: 'grep' },
      ],
    });
  });
  it('grep 无命中 -> 固定 not_found 文案;正则能匹配但字面量不出现的模式不命中', async () => {
    const s = scripted([tool('grep', { pattern: 'a.*e' }), REFUSE]);
    const arm = createModelControlArm({
      model_id: 'm',
      budget: budget(2),
      corpus: CORPUS,
      sender: s,
    });
    await arm.run(Q, meterOf(2));
    expect(s.reqs[1]?.transcript[0]?.result).toEqual({ kind: 'error', code: 'not_found' });
  });
  it('grep 产出上限 = 剩余读入额度:累计超限即停止扫描 后面的文件不再被读,并因超额抛 E_EVAL_BUDGET', async () => {
    let gets = 0;
    const counted = new Map(CORPUS);
    const inner = counted.get.bind(counted);
    counted.get = (k: string): string | undefined => {
      gets++;
      return inner(k);
    };
    const s = scripted([tool('grep', { pattern: 'a' }), REFUSE]);
    const arm = createModelControlArm({
      model_id: 'm',
      budget: budget(2, 10),
      corpus: counted,
      sender: s,
    });
    const r = await settled(arm.run(Q, meterOf(2, 10)));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('E_EVAL_BUDGET');
    expect(gets).toBe(1); // 第一个文件的块已超过上限,不再扫描 b / c
    expect(s.reqs).toHaveLength(1);
  });
  it('grep 边界:额度恰好够第一块且第二个文件也有命中 -> 超限不交付;只有第一块命中时恰好通过', async () => {
    const two = new Map([
      ['a.md', 'hit one\n'],
      ['b.md', 'hit two\n'],
    ]);
    const one = new Map([
      ['a.md', 'hit one\n'],
      ['b.md', 'nothing\n'],
    ]);
    const first = excerptLength([{ file: 'a.md', body: '1:hit one', derivation: 'grep' }]);
    const run = async (corpus: Map<string, string>) => {
      const s = scripted([tool('grep', { pattern: 'hit' }), REFUSE]);
      const arm = createModelControlArm({
        model_id: 'm',
        budget: budget(2, first),
        corpus,
        sender: s,
      });
      const r = await settled(arm.run(Q, meterOf(2, first)));
      return { ok: r.ok, code: r.ok ? undefined : r.code, sends: s.reqs.length };
    };
    expect(await run(one)).toEqual({ ok: true, code: undefined, sends: 2 });
    expect(await run(two)).toEqual({ ok: false, code: 'E_EVAL_BUDGET', sends: 1 });
  });
  it('超长模型输出被判无效后:下一轮请求里回灌的是固定占位,不含原文', async () => {
    const big = `{"action":"tool","tool":"facts_index","args":{},"pad":"${'z'.repeat(5000)}"}`;
    const s = scripted([big, REFUSE]);
    const arm = createModelWikiArm({ model_id: 'm', budget: budget(2), view: view(), sender: s });
    expect(await arm.run(Q, meterOf(2))).toEqual({ kind: 'refuse' });
    expect(s.reqs[1]?.transcript[0]?.output).toBe('{"action":"invalid"}');
    expect(j(s.reqs[1])).not.toContain('zzzz');
  });
  it('read:路径必须精确属于锁内集合;别名 / 相对 / 大小写 / 原型键 / 换行后缀一律不允许,且不回显模型给的路径', async () => {
    const bad = [
      './docs/a.md',
      'docs//a.md',
      'DOCS/a.md',
      '/docs/a.md',
      'docs/a.md\n',
      '__proto__',
      'constructor',
      'docs/../docs/a.md',
    ];
    for (const p of bad) {
      const s = scripted([tool('read', { path: p }), REFUSE]);
      const arm = createModelControlArm({
        model_id: 'm',
        budget: budget(2),
        corpus: CORPUS,
        sender: s,
      });
      const m = meterOf(2);
      await arm.run(Q, m);
      expect(s.reqs[1]?.transcript[0]?.result, p).toEqual({
        kind: 'error',
        code: 'path_not_allowed',
      });
      expect(m.calls(), p).toBe(1);
    }
    const s = scripted([tool('read', { path: 'docs/a.md' }), REFUSE]);
    const arm = createModelControlArm({
      model_id: 'm',
      budget: budget(2),
      corpus: CORPUS,
      sender: s,
    });
    await arm.run(Q, meterOf(2));
    expect(s.reqs[1]?.transcript[0]?.result).toEqual({
      kind: 'excerpt',
      blocks: [{ file: 'docs/a.md', body: CORPUS.get('docs/a.md'), derivation: 'read' }],
    });
  });
  it('read 超过单文件上限 -> 不允许 不交付半截', async () => {
    const big = new Map([['big.md', 'z'.repeat(ANSWER_READ_MAX_CHARS + 1)]]);
    const s = scripted([tool('read', { path: 'big.md' }), REFUSE]);
    const arm = createModelControlArm({
      model_id: 'm',
      budget: budget(2, 10_000_000),
      corpus: big,
      sender: s,
    });
    await arm.run(Q, meterOf(2, 10_000_000));
    expect(s.reqs[1]?.transcript[0]?.result).toEqual({ kind: 'error', code: 'path_not_allowed' });
  });
  it('计量单位 = 渲染后的结果长度 块头 加 正文 加 块间换行;错误文案按固定文案长度计', async () => {
    const s = scripted([
      tool('read', { path: 'docs/b.md' }),
      tool('read', { path: 'nope' }),
      REFUSE,
    ]);
    const arm = createModelControlArm({
      model_id: 'm',
      budget: budget(3),
      corpus: CORPUS,
      sender: s,
    });
    const m = meterOf(3);
    await arm.run(Q, m);
    const block = { file: 'docs/b.md', body: 'nothing here\n', derivation: 'read' as const };
    expect(m.chars()).toBe(excerptLength([block]) + ANSWER_ERRORS.path_not_allowed.length);
    expect(excerptLength([block, block])).toBe(2 * excerptLength([block]) + 1);
  });
  it('control 的最终答案带原文引用;wiki 形态的最终答案被解析器按无效处理', async () => {
    const s = scripted([
      fin({ kind: 'answer', value: 'v', cite: { path: 'docs/a.md', quote: 'Alpha line' } }),
    ]);
    const arm = createModelControlArm({
      model_id: 'm',
      budget: budget(1),
      corpus: CORPUS,
      sender: s,
    });
    expect(await arm.run(Q, meterOf(1))).toEqual({
      kind: 'answer',
      value: 'v',
      evidence: { kind: 'raw', path: 'docs/a.md', quote: 'Alpha line' },
    });
    const w = scripted([fin({ kind: 'answer', value: 'v', fact: 'f1' }), REFUSE]);
    const arm2 = createModelControlArm({
      model_id: 'm',
      budget: budget(1),
      corpus: CORPUS,
      sender: w,
    });
    expect(await arm2.run(Q, meterOf(1))).toEqual({ kind: 'refuse' });
    expect(w.reqs[1]?.transcript[0]?.result).toEqual({ kind: 'error', code: 'invalid_action' });
  });
});
