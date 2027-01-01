/**
 * ci.yml 的全量测试分片:所有分片都跑、跑同一条命令,`verify`(合并规则与发版取数口认的名字)在任何一片没有成功时必须失败。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { spawnTool } from './real-pack-helper.js';

type Step = Record<string, unknown> & { name?: string; run?: string };
type Job = Record<string, unknown> & { steps: Step[] };
const { jobs } = parse(await readText(path.join(REPO_ROOT, '.github/workflows/ci.yml'))) as {
  jobs: Record<string, Job>;
};
const tests = jobs['tests'] as Job;
const verify = jobs['verify'] as Job;

describe('ci.yml 测试分片', () => {
  it('分片号是 1..N 连续,命令里的分母恰为 N;没有跳过条件与容错', () => {
    const { matrix, ...rest } = tests['strategy'] as { matrix: Record<string, unknown> };
    expect(rest).toEqual({ 'fail-fast': false });
    const shards = matrix['shard'] as number[];
    expect(Object.keys(matrix)).toEqual(['shard']);
    expect(shards.length).toBeGreaterThan(1);
    expect(shards).toEqual(shards.map((_, i) => i + 1));
    const step = tests.steps.find((s) => s.name === 'Test') as Step;
    expect(step['env']).toEqual({ SHARD: '${{ matrix.shard }}' });
    expect((step.run ?? '').trimEnd().split('\n').at(-1)).toBe(
      `pnpm run test --shard="$SHARD/${shards.length}"`,
    );
    for (const o of [tests, ...tests.steps]) {
      expect(o['if']).toBeUndefined();
      expect(o['continue-on-error']).toBeUndefined();
    }
    expect(tests['needs']).toBeUndefined();
    const checkout = tests.steps.find((s) => s.name === 'Checkout');
    expect(checkout?.['with'], '有用例要读历史提交').toMatchObject({ 'fetch-depth': 0 });
  });

  it('verify 依赖 tests、总会运行,第一步就是把关;没有容错', () => {
    expect(verify['needs']).toEqual(['tests']);
    expect(verify['if']).toBe('always()');
    expect(verify['continue-on-error']).toBeUndefined();
    expect(verify.steps[0]).toEqual({
      name: 'All test shards passed',
      env: { TESTS_RESULT: '${{ needs.tests.result }}' },
      run: 'test "$TESTS_RESULT" = success',
    });
    for (const s of verify.steps) {
      expect(s['if'], s.name).toBeUndefined();
      expect(s['continue-on-error'], s.name).toBeUndefined();
    }
  });

  it.each([
    ['success', 0],
    ['failure', 1],
    ['cancelled', 1],
    ['skipped', 1],
    ['', 1],
  ])('把关步骤真执行:tests 的结果是「%s」→ 退 %i', (result, code) => {
    const r = spawnTool('bash', ['-e', '-c', verify.steps[0]?.run ?? ''], REPO_ROOT, {
      TESTS_RESULT: result,
    });
    expect(r.status).toBe(code);
  });
});
