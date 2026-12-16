import { describe, expect, it } from 'vitest';
import { assertLockInputShape, isCategory as lockIsCategory } from '../../src/corpus/lock.js';
import { CATEGORY_RE, isCategory } from '../../src/util/category.js';
import { BASE_YAML, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';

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
  it('配置侧对同一集合同口径', async () => {
    const e = cfgEnv();
    for (const g of GOOD.slice(0, 3)) {
      const y = patch('category: docs', `category: ${g}`).replace(
        /allow_categories: .*/,
        `allow_categories: [${g}]`,
      );
      expect((await codeOf(e.validate(y))).code, g).toBe('NO_ERROR');
    }
    for (const b of ['Docs', 'public-docs', '1docs', 'a'.repeat(33)]) {
      const y = patch('category: docs', `category: ${b}`, BASE_YAML);
      expect((await codeOf(e.validate(y))).code, b).toBe('E_CONFIG');
    }
  });
});
