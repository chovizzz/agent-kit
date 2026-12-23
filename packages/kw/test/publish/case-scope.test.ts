import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scopedCreate } from '../helpers/case-scope.js';
import { PKG_ROOT } from '../helpers/deps.js';

describe('一致性套件:超时用例不得牵连后续用例', () => {
  it('signal 中止后拒绝建 bench,且不再调用 create', async () => {
    const ctl = new AbortController();
    let calls = 0;
    const create = scopedCreate(async () => ++calls, ctl.signal);
    expect(await create()).toBe(1);
    ctl.abort(new Error('case timed out'));
    await expect(create()).rejects.toThrow('case timed out');
    expect(calls).toBe(1);
  });

  it('建 bench 途中中止:结果不交给被放弃的用例体', async () => {
    const ctl = new AbortController();
    const create = scopedCreate(async () => ctl.abort(new Error('case timed out')), ctl.signal);
    await expect(create()).rejects.toThrow('case timed out');
  });

  it('套件里建 bench 只有经 scopedCreate 这一处', () => {
    const src = readFileSync(join(PKG_ROOT, 'test', 'publish', 'conformance.ts'), 'utf8');
    expect(src.match(/harness\.create\b/g)).toHaveLength(1);
    expect(src).toContain('scopedCreate(() => harness.create(');
  });
});
