/**
 * D3d(验收评审高 1):RSI 读边界对 `lintRepo` 自身的 error 也 fail-closed;CLI(check / probe)行为不变。
 * `prepareBudgetInputsWith(..., { strictLint: true })`:lint error → `failure: 'lint'`(无 inputs);不传 → 与旧行为一致(只看合并诊断)。
 */
import { describe, expect, it } from 'vitest';
import { prepareBudgetInputsWith } from '../../../src/budget/prepare.js';
import { GOOD_ATOM, makeRepo, OWNER_LINE, STUB_MARKER, stubRedactor } from '../../atoms/helpers.js';
import { KIT_TOML } from './ed1-fixture.js';

describe('prepare_strict_lint(lint error 在 RSI 路径 fail-closed)', () => {
  it('干净仓库:strict 与非 strict 都得到 inputs', async () => {
    const { root } = await makeRepo({ 'kit.toml': KIT_TOML });
    const lax = await prepareBudgetInputsWith(root, () => undefined);
    const strict = await prepareBudgetInputsWith(root, () => undefined, undefined, {
      strictLint: true,
      redactor: stubRedactor,
    });
    expect(lax.inputs).toBeDefined();
    expect(strict.inputs).toBeDefined();
  });

  it('lint error(rules/ 下散落文件 ATOM_PATH_LAYOUT):strict → failure=lint 且无 inputs;非 strict 行为不变(仍有 inputs)', async () => {
    const { root } = await makeRepo({ 'kit.toml': KIT_TOML, 'rules/stray.md': 'x\n' });
    const strict = await prepareBudgetInputsWith(root, () => undefined, undefined, {
      strictLint: true,
      redactor: stubRedactor,
    });
    expect(strict.inputs).toBeUndefined();
    expect(strict.failure).toBe('lint');
    expect(strict.diagnostics.map((d) => d.code)).toContain('ATOM_PATH_LAYOUT');
    const lax = await prepareBudgetInputsWith(root, () => undefined);
    expect(lax.inputs).toBeDefined();
  });

  it('strict_lint_rescans_evidence_and_enforces_budget(R2-1):strict 路径传 redactor + kit.toml 预算——证据残留 / block 预算超限 → failure=lint;非 strict 同一仓库仍通过(CLI 行为不变);对照干净仓库通过', async () => {
    const run = (root: string, strict: boolean) =>
      prepareBudgetInputsWith(
        root,
        () => undefined,
        undefined,
        strict ? { strictLint: true, redactor: stubRedactor } : {},
      );
    // cases/x/case.yaml:GOOD_ATOM 的 verifier.ref 必须真存在,否则 lint 自带 ATOM_VERIFIER_REF_MISSING error,对照仓库会因无关原因失败、其余 failure=lint 断言空转
    const base = { 'kit.toml': KIT_TOML, CODEOWNERS: OWNER_LINE, 'cases/x/case.yaml': 'name: x\n' };
    const clean = await makeRepo({ ...base, 'rules/team/good-atom.md': GOOD_ATOM });
    expect((await run(clean.root, true)).inputs, '对照:干净').toBeDefined();

    const dirty = await makeRepo({
      ...base,
      'rules/team/good-atom.md': GOOD_ATOM.replace('合成的证据摘录', `含 ${STUB_MARKER} 的摘录`),
    });
    const d = await run(dirty.root, true);
    expect(d.inputs).toBeUndefined();
    expect(d.failure).toBe('lint');
    expect(d.diagnostics.map((x) => x.code)).toContain('ATOM_EVIDENCE_REDACTION_RESIDUAL');
    expect((await run(dirty.root, false)).inputs, '非 strict:不复扫,行为不变').toBeDefined();

    const big = GOOD_ATOM.replace('做某件具体的事。', `做某件具体的事。${'超限正文'.repeat(120)}`);
    const over = await makeRepo({ ...base, 'rules/team/good-atom.md': big });
    const o = await run(over.root, true);
    expect(o.failure).toBe('lint');
    expect(o.diagnostics.map((x) => x.code)).toContain('ATOM_BODY_TOO_LARGE');
    const warnToml = KIT_TOML.replace('enforce = "block"', 'enforce = "warn"');
    const warn = await makeRepo({ ...base, 'kit.toml': warnToml, 'rules/team/good-atom.md': big });
    expect(
      (await run(warn.root, true)).inputs,
      'enforce=warn:超限只是 warn(只改配置一个变量)',
    ).toBeDefined();
  });
});
