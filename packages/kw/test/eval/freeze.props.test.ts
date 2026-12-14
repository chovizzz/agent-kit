import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { verifyFreeze } from '../../src/eval/freeze.js';
import type { FreezeInputs } from '../../src/eval/freeze.js';
import { isKwError } from '../../src/ports/errors.js';
import { sha256Hex } from '../../src/util/hash.js';
import { loadSet, SETS } from '../helpers/kw4-env.js';

const rejects = (i: FreezeInputs): boolean => {
  try {
    verifyFreeze(i);
    return false;
  } catch (e) {
    return isKwError(e, 'E_EVAL_FREEZE');
  }
};

type Op = { kind: 'flip' | 'insert' | 'delete' | 'truncate'; at: number; byte: number };
const opArb = fc.record({
  kind: fc.constantFrom('flip', 'insert', 'delete', 'truncate'),
  at: fc.nat(100000),
  byte: fc.integer({ min: 1, max: 255 }),
}) as fc.Arbitrary<Op>;

/** 任意位置翻转 / 插入 / 删除 / 截断;保证产出与原字节不同。 */
function mutate(b: Uint8Array, op: Op): Uint8Array {
  const at = op.at % b.length;
  const a = Array.from(b);
  if (op.kind === 'flip') a[at] = (a[at] as number) ^ op.byte;
  else if (op.kind === 'insert') a.splice(at, 0, op.byte);
  else if (op.kind === 'delete') a.splice(at, 1);
  else a.length = at;
  return Uint8Array.from(a);
}
const differs = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length !== b.length || a.some((x, i) => x !== b[i]);

describe.each(SETS)('摘要锁:任意篡改必拒(fast-check):%s', (name) => {
  const s = loadSet(name);
  const enc = new TextEncoder();
  it('基线:原输入通过(属性的前提)', () => {
    expect(rejects(s.inputs)).toBe(false);
  });

  it('题集字节任意篡改 -> 拒', () => {
    fc.assert(
      fc.property(opArb, (op) => {
        const m = mutate(s.inputs.questionsBytes, op);
        fc.pre(differs(m, s.inputs.questionsBytes));
        return rejects({ ...s.inputs, questionsBytes: m });
      }),
      { numRuns: 200 },
    );
  });

  it('对照脚本字节任意篡改 -> 拒', () => {
    fc.assert(
      fc.property(opArb, (op) => {
        const m = mutate(s.inputs.controlScriptBytes, op);
        fc.pre(differs(m, s.inputs.controlScriptBytes));
        return rejects({ ...s.inputs, controlScriptBytes: m });
      }),
      { numRuns: 200 },
    );
  });

  it('锁字节任意篡改(摘要文件不动)-> 拒;摘要文件被同步重写也拒(带外固定摘要)', () => {
    const pin = sha256Hex(s.inputs.lockBytes);
    fc.assert(
      fc.property(opArb, (op) => {
        const m = mutate(s.inputs.lockBytes, op);
        fc.pre(differs(m, s.inputs.lockBytes));
        const rewritten = {
          ...s.inputs,
          lockBytes: m,
          lockDigestFile: `${sha256Hex(m)}  EVAL.lock.json\n`,
          pinLockSha256: pin,
        };
        return rejects({ ...s.inputs, lockBytes: m }) && rejects(rewritten);
      }),
      { numRuns: 200 },
    );
  });

  it('语料任一文件任意位置字符改动 / 删除 / 追加 -> 拒', () => {
    const keys = [...s.corpus.keys()];
    fc.assert(
      fc.property(
        fc.nat(keys.length - 1),
        fc.nat(100000),
        fc.constantFrom('flip', 'append', 'truncate'),
        (ki, at, kind) => {
          const k = keys[ki] as string;
          const t = s.corpus.get(k) as string;
          const p = at % t.length;
          const nt =
            kind === 'flip'
              ? t.slice(0, p) + (t[p] === 'x' ? 'y' : 'x') + t.slice(p + 1)
              : kind === 'append'
                ? t + 'x'
                : t.slice(0, p);
          fc.pre(nt !== t);
          return rejects({ ...s.inputs, corpus: new Map(s.corpus).set(k, nt) });
        },
      ),
      { numRuns: 150 },
    );
  });

  it('随机编码的题集:任何与锁摘要不符的字节都在解析之前被拒(不抛非 KwError)', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (t) => {
        const b = enc.encode(t);
        fc.pre(differs(b, s.inputs.questionsBytes));
        return rejects({ ...s.inputs, questionsBytes: b });
      }),
      { numRuns: 100 },
    );
  });
});
