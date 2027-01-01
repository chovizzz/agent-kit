/**
 * ci.yml 与 release.yml 的全量测试分片:所有分片都跑、跑同一条命令。任何一片没有成功时,ci.yml 的 `verify`(合并规则与发版取数口认的名字)必须失败,
 * release.yml 的 `publish` 必须不跑。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';
import { spawnTool } from './real-pack-helper.js';

type Step = Record<string, unknown> & { name?: string; run?: string };
type Job = Record<string, unknown> & { steps: Step[] };
type Workflow = { permissions?: unknown; jobs: Record<string, Job> };
const load = async (file: string): Promise<Workflow> =>
  parse(await readText(path.join(REPO_ROOT, '.github/workflows', file))) as Workflow;
const { jobs } = await load('ci.yml');
const releaseYml = await load('release.yml');
const release = releaseYml.jobs;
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

describe('release.yml 测试分片', () => {
  it('tests 与 ci.yml 的逐字相同(所以上面对 tests 的断言同样适用),没有环境与额外权限', () => {
    expect(release['tests']).toEqual(tests);
    expect(tests['environment']).toBeUndefined();
    expect(tests['permissions']).toBeUndefined();
    expect(releaseYml.permissions, '工作流级权限会被每个 job 继承').toEqual({ contents: 'read' });
  });

  it('publish 依赖 tests,且没有会绕开「依赖未成功就跳过」的条件或容错;只有它绑定发布环境', () => {
    const publish = release['publish'] as Job;
    expect(Object.keys(release)).toEqual(['tests', 'publish']);
    expect(publish['needs']).toEqual(['tests']);
    expect(publish['environment']).toBe('npm-publish');
    for (const o of [publish, ...publish.steps]) {
      expect(o['if'], String(o['name'])).toBeUndefined();
      expect(o['continue-on-error'], String(o['name'])).toBeUndefined();
    }
  });

  it('整个工作流只有一处取 secret:publish 的发布步(工作流级、job 级与其他 job 都没有)', () => {
    const publish = release['publish'] as Job;
    const count = (v: unknown): number => JSON.stringify(v).split('secrets').length - 1;
    expect(count(releaseYml)).toBe(1);
    expect(count(publish.steps.find((s) => s.name === 'Publish to npm'))).toBe(1);
  });
});
