import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createControlArm, parseControlScript } from '../../src/eval/control.js';
import { meterBytes, meterView, ReadMeter } from '../../src/eval/meter.js';
import type { WikiView } from '../../src/eval/answerer.js';
import { isKwError } from '../../src/ports/errors.js';
import { loadSet } from '../helpers/kw4-env.js';

const B = { max_read_chars: 100, max_tool_calls: 3 };
const codeOf = (f: () => unknown): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    return isKwError(e) ? e.code : 'OTHER';
  }
};

describe('读入计量(放行线 2):唯一计量点', () => {
  it('恰等于上限通过,+1 溢出;溢出不交付、不改状态', () => {
    const m = new ReadMeter(B);
    m.read(100);
    expect(m.chars()).toBe(100);
    expect(codeOf(() => m.read(1))).toBe('E_EVAL_BUDGET');
    expect([m.chars(), m.calls()]).toEqual([100, 1]);
    const m2 = new ReadMeter(B);
    expect(codeOf(() => m2.read(101))).toBe('E_EVAL_BUDGET');
    expect([m2.chars(), m2.calls()]).toEqual([0, 0]);
  });
  it('调用次数上限:空读也占一次;第 4 次溢出', () => {
    const m = new ReadMeter(B);
    m.read(0);
    m.read(0);
    m.read(0);
    expect(m.calls()).toBe(3);
    expect(codeOf(() => m.read(0))).toBe('E_EVAL_BUDGET');
    expect(m.calls()).toBe(3);
  });
  it('非法读取量(负 / 小数 / NaN)拒', () => {
    const m = new ReadMeter(B);
    for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(codeOf(() => m.read(n))).toBe('E_EVAL_ARMS');
  });
  it('属性:任意读取序列下 chars = Σ成功量 ≤ 预算,calls = 成功次数 ≤ 上限,溢出读取不改状态', () => {
    fc.assert(
      fc.property(fc.array(fc.nat(60), { maxLength: 12 }), (reads) => {
        const m = new ReadMeter(B);
        let sum = 0;
        let ok = 0;
        for (const r of reads) {
          const before = [m.chars(), m.calls()];
          if (codeOf(() => m.read(r)) === null) {
            sum += r;
            ok++;
          } else expect([m.chars(), m.calls()]).toEqual(before);
        }
        return m.chars() === sum && m.calls() === ok && sum <= 100 && ok <= 3;
      }),
      { numRuns: 300 },
    );
  });
  it('wiki 三类读取(索引页 / 事实 / 回源字节)都计量,各一例', async () => {
    const inner: WikiView = {
      readPage: async () => ({ text: 'x'.repeat(7) }),
      readFact: async () => ({ a: 1 }) as never,
    };
    const m = new ReadMeter({ max_read_chars: 1000, max_tool_calls: 10 });
    const v = meterView(inner, m);
    await v.readPage('facts.json');
    expect(m.chars()).toBe(7);
    await v.readFact('f-1');
    expect(m.chars()).toBe(7 + JSON.stringify({ a: 1 }).length);
    const before = m.chars();
    await meterBytes(async () => new Uint8Array(13), m)('docs/a.md');
    expect(m.chars()).toBe(before + 13);
    expect(m.calls()).toBe(3);
  });
  it('对照臂:grep 输出与读入全文都计量;读语料外路径 / 缺题 -> E_EVAL_ARMS', async () => {
    const s = loadSet('synthetic');
    const script = parseControlScript(s.inputs.controlScriptBytes);
    const arm = createControlArm({
      script,
      budget: { max_read_chars: 100000, max_tool_calls: 16 },
      corpus: s.corpus,
    });
    const m = new ReadMeter(arm.budget);
    await arm.run({ id: 'q01', question: 'x' }, m);
    const alpha = s.corpus.get('alpha.md') as string;
    // grep "alpha" 的输出行 + 读入 alpha.md 全文
    const grep = alpha
      .split('\n')
      .flatMap((l, i) => (l.toLowerCase().includes('alpha') ? [`alpha.md:${i + 1}:${l}`] : []))
      .join('\n');
    expect(m.chars()).toBe(grep.length + alpha.length);
    expect(m.calls()).toBe(2);
    await expect(
      arm.run({ id: 'zz', question: 'x' }, new ReadMeter(arm.budget)),
    ).rejects.toMatchObject({
      code: 'E_EVAL_ARMS',
    });
    const evil = createControlArm({
      script: {
        model_id: 'm',
        answers: {
          q: { steps: [{ tool: 'read', path: 'questions.json' }], final: { kind: 'refuse' } },
        },
      },
      budget: arm.budget,
      corpus: s.corpus,
    });
    await expect(
      evil.run({ id: 'q', question: 'x' }, new ReadMeter(arm.budget)),
    ).rejects.toMatchObject({
      code: 'E_EVAL_ARMS',
    });
  });
  it('脚本是文件输入:未知键 / 形状错误 / 非 JSON 一律 E_EVAL_ARMS', () => {
    const enc = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
    const ok = {
      model_id: 'm',
      answers: { q: { steps: [{ tool: 'grep', pattern: 'a' }], final: { kind: 'refuse' } } },
    };
    expect(parseControlScript(enc(ok)).model_id).toBe('m');
    for (const bad of [
      { ...ok, extra: 1 },
      { model_id: '', answers: {} },
      {
        model_id: 'm',
        answers: { q: { steps: [{ tool: 'rm', path: 'a' }], final: { kind: 'refuse' } } },
      },
      {
        model_id: 'm',
        answers: { q: { steps: [{ tool: 'grep', pattern: '' }], final: { kind: 'refuse' } } },
      },
      { model_id: 'm', answers: { q: { steps: [], final: { kind: 'answer', value: 'v' } } } },
      { model_id: 'm', answers: { q: { steps: [], final: { kind: 'other' } } } },
    ])
      expect(codeOf(() => parseControlScript(enc(bad)))).toBe('E_EVAL_ARMS');
    expect(codeOf(() => parseControlScript(new TextEncoder().encode('{')))).toBe('E_EVAL_ARMS');
  });
});
