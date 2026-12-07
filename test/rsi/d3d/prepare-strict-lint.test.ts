/**
 * D3d(验收评审高 1):RSI 读边界对 `lintRepo` 自身的 error 也 fail-closed;CLI(check / probe)行为不变。
 * `prepareBudgetInputsWith(..., { strictLint: true })`:lint error → `failure: 'lint'`(无 inputs);不传 → 与旧行为一致(只看合并诊断)。
 */
import { describe, expect, it } from 'vitest';
import { prepareBudgetInputsWith } from '../../../src/budget/prepare.js';
import { makeRepo } from '../../atoms/helpers.js';
import { KIT_TOML } from './ed1-fixture.js';

describe('prepare_strict_lint(lint error 在 RSI 路径 fail-closed)', () => {
  it('干净仓库:strict 与非 strict 都得到 inputs', async () => {
    const { root } = await makeRepo({ 'kit.toml': KIT_TOML });
    const lax = await prepareBudgetInputsWith(root, () => undefined);
    const strict = await prepareBudgetInputsWith(root, () => undefined, undefined, {
      strictLint: true,
    });
    expect(lax.inputs).toBeDefined();
    expect(strict.inputs).toBeDefined();
  });

  it('lint error(rules/ 下散落文件 ATOM_PATH_LAYOUT):strict → failure=lint 且无 inputs;非 strict 行为不变(仍有 inputs)', async () => {
    const { root } = await makeRepo({ 'kit.toml': KIT_TOML, 'rules/stray.md': 'x\n' });
    const strict = await prepareBudgetInputsWith(root, () => undefined, undefined, {
      strictLint: true,
    });
    expect(strict.inputs).toBeUndefined();
    expect(strict.failure).toBe('lint');
    expect(strict.diagnostics.map((d) => d.code)).toContain('ATOM_PATH_LAYOUT');
    const lax = await prepareBudgetInputsWith(root, () => undefined);
    expect(lax.inputs).toBeDefined();
  });
});
