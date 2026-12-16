import { describe, expect, it } from 'vitest';
import { assertLockInputShape, isCategory as lockIsCategory } from '../../src/corpus/lock.js';
import { CATEGORY_RE, isCategory } from '../../src/util/category.js';
import { cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

/** §19.16 A 项:配置与语料锁共用同一个类别口径 `^[a-z][a-z0-9_]{0,31}$`。 */
const GOOD = ['docs', 'public_docs', 'a', 'a1', 'a_', 'a'.repeat(32)];
const BAD = [
  '',
  'Docs',
  'DOCS',
  'public-docs',
  '1docs',
  '_docs',
  'a'.repeat(33),
  'docs\n',
  '\ndocs',
  'do cs',
  'dócs',
  'docs\u0000',
];

describe('类别口径单一定义', () => {
  it('合法 / 非法边界(含大写、连字符、空、33 字符、末尾换行)', () => {
    for (const g of GOOD) expect(isCategory(g), g).toBe(true);
    for (const b of BAD) expect(isCategory(b), JSON.stringify(b)).toBe(false);
    expect(isCategory(undefined)).toBe(false);
    expect(isCategory(1)).toBe(false);
  });
  it('锁侧复用同一函数(不是第二份正则)', () => {
    expect(lockIsCategory).toBe(isCategory);
    expect(CATEGORY_RE.flags).toBe('');
  });
  it('导出入参形状(--category 的去向)对同一集合同口径', () => {
    const base = {
      repoId: 'example-org/example-repo',
      commitSha: '1'.repeat(40),
      namedBy: 'owner-label',
      namedOn: '2026-12-15',
    };
    const reason = (c: string): string | null => {
      try {
        assertLockInputShape({ ...base, category: c });
      } catch (e) {
        return (e as { detail: { reason: string } }).detail.reason;
      }
      return null;
    };
    for (const g of GOOD) expect(reason(g), g).toBeNull();
    for (const b of BAD) expect(reason(b), JSON.stringify(b)).toBe('lock_input');
  });
  it('配置侧对同一集合同口径:合法集合全部通过(含恰 32 字符),非法集合逐值拒在具体字段与原因上', async () => {
    const e = cfgEnv();
    // JSON 字符串字面量是合法的 YAML 双引号标量,换行 / NUL 等经转义原样进入配置值
    const yamlWith = (category: string, allow: string): string =>
      patch('category: docs', `category: ${JSON.stringify(category)}`).replace(
        'allow_categories: [docs]',
        `allow_categories: [${JSON.stringify(allow)}]`,
      );
    for (const g of GOOD) {
      const r = await codeOf(e.validate(yamlWith(g, g)));
      expect(r, `good ${g}`).toEqual({ code: 'NO_ERROR', detail: {} });
    }
    // 上界:32 字符通过、33 字符在 sources[0].category 拒绝(两侧各自断言,不合并)
    expect(await codeOf(e.validate(yamlWith('a'.repeat(32), 'a'.repeat(32))))).toEqual({
      code: 'NO_ERROR',
      detail: {},
    });
    expect(await codeOf(e.validate(yamlWith('a'.repeat(33), 'a'.repeat(33))))).toEqual({
      code: 'E_CONFIG',
      detail: { path: 'sources[0].category', reason: 'bad_format' },
    });
    // NUL 不进 YAML 层(解析器对控制字符的处理不是本测试要证明的);其余非法值全测
    for (const b of BAD.filter((x) => !x.includes('\u0000'))) {
      const r = await codeOf(e.validate(yamlWith(b, 'docs')));
      // 空串在形状层先于格式被拒(not_a_string),其余都是 bad_format;二者都落在同一个字段上
      expect(r.code, JSON.stringify(b)).toBe('E_CONFIG');
      expect(r.detail['path'], JSON.stringify(b)).toBe('sources[0].category');
      expect(r.detail['reason'], JSON.stringify(b)).toBe(b === '' ? 'not_a_string' : 'bad_format');
    }
    // 尾随换行:来源类别合法而 allow_categories 带尾随换行 -> 不是任何来源的类别(egress.allow_categories),
    // 不会被「宽松匹配」成 docs
    expect(await codeOf(e.validate(yamlWith('docs', 'docs\n')))).toEqual({
      code: 'E_CONFIG',
      detail: { path: 'egress.allow_categories', reason: 'X6_no_source_for_category' },
    });
  });
});
