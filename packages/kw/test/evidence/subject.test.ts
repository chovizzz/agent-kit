import { describe, expect, it } from 'vitest';
import { issue } from '../../src/evidence/issue.js';
import type { JudgeRequest, SourceSubject, Verdict } from '../../src/ports/types.js';
import { boundIn } from '../helpers/stated-env.js';

/** KW5-X(CONTRACT §29):声明不免判。实体恰好等于声明的主体时,判定器说不支持,记录照样丢弃。 */
const CRANE: SourceSubject = { type: 'task', key: 'Paper Crane' };
const TEXT = 'The Glue Pot tool is in version 4.2.';
const run = async (entity: Verdict, subject?: SourceSubject) => {
  const seen: JudgeRequest[] = [];
  const out = await issue(
    boundIn(TEXT, TEXT, '4.2', { entity_type: 'task', entity_key: 'k:paper crane' }),
    {
      judge: {
        judge: (r) => {
          seen.push(r);
          const verdicts = Object.fromEntries(Object.keys(r.fields).map((k) => [k, 'supported']));
          return Promise.resolve({ kind: 'ok', verdicts: { ...verdicts, entity } });
        },
      },
      auth: { sign: (r) => ({ ...r, sig: 's' }) as never },
      language: 'en',
      project: 'demo',
      ...(subject ? { subject } : {}),
    },
  );
  return { out, seen };
};

describe('主体声明与签发', () => {
  // MUTATION-ANCHOR: M-JUDGE-ENTITY(实体等于声明的主体就免判 -> 真引文挂到声明的主体上,这里红)
  it.each(['unsupported', 'partial'] as const)(
    '实体等于声明的主体而判定为 %s -> 丢弃',
    async (v) => {
      const { out } = await run(v, CRANE);
      expect(out).toMatchObject({
        kind: 'gap',
        code: 'semantic_unsupported',
        hint: { reason: 'entity_or_attribute' },
      });
    },
  );
  it('判定支持 -> 签发;记录里没有声明的痕迹,与不带声明时逐字段相同', async () => {
    const on = await run('supported', CRANE);
    const off = await run('supported');
    expect(on.out.kind).toBe('issued');
    expect(on.out).toEqual(off.out);
  });
  it('判定请求带着同一份声明,实体字段仍在要核的字段里', async () => {
    const { seen } = await run('supported', CRANE);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.source_subject).toEqual(CRANE);
    expect(seen[0]?.fields.entity).toBe('task:k:paper crane');
  });
});
