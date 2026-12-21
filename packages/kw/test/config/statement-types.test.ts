import { describe, expect, it } from 'vitest';
import { cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

const withTypes = (list: string): string =>
  patch('allow_categories: [docs]', `allow_categories: [docs]\n  statement_types: ${list}`);

describe('egress.statement_types 必须是 5 值枚举的子集(抽取提示词与 bind 共用)', () => {
  it('真子集通过并原样保留', async () => {
    const c = await cfgEnv().validate(withTypes('[status, decision]'));
    expect(c.egress.statement_types).toEqual(['status', 'decision']);
  });
  it('空串先被字符串列表校验拒绝(not_a_string),不会进入枚举比对', async () => {
    const r = await codeOf(cfgEnv().validate(withTypes('["", status]')));
    expect(r.code).toBe('E_CONFIG');
    expect(r.detail).toMatchObject({ reason: 'not_a_string' });
  });
  it.each(['[status, constraint]', '[Status]', '[metadata]'])(
    '枚举外取值 %s -> E_CONFIG bad_enum',
    async (list) => {
      const r = await codeOf(cfgEnv().validate(withTypes(list)));
      expect(r.code).toBe('E_CONFIG');
      expect(r.detail).toMatchObject({ reason: 'bad_enum' });
    },
  );
});
