/**
 * 发布流程的步骤顺序:端到端用例读包根的 payload/(构建产物,不进 git),所以凡是跑全量测试的 workflow 都必须先生成 payload。
 * 起因:release.yml 曾把「Build payload」排在「Test」之后,ci.yml 全绿而 v0.4.0 的发布必红。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readText } from '../../src/io/read-fs.js';
import { REPO_ROOT } from '../helpers/tmp.js';

interface Step {
  readonly name?: string;
  readonly run?: string;
}

const PAYLOAD = /^(node scripts\/build-payload\.mjs|pnpm run build:payload)$/m;
/** 两个 workflow 都按分片跑全量;分片齐不齐、谁来把关见 `ci-shards.test.ts` */
const SHARDED_TEST = /^pnpm run test --shard="\$SHARD\/\d+"$/m;
const BUILD = /^pnpm run build$/m;

/** 命令(不是步骤名)命中的步骤下标;必须恰一个,缺了或多了都算红 */
function only(steps: readonly Step[], re: RegExp): number {
  const hit = steps.flatMap((s, i) =>
    re.test((s.run ?? '').replace(/^[ \t]+/gm, '').trim()) ? [i] : [],
  );
  expect(hit, String(re)).toHaveLength(1);
  return hit[0] as number;
}

async function stepsOf(file: string, job: string): Promise<readonly Step[]> {
  const doc = parse(await readText(path.join(REPO_ROOT, '.github', 'workflows', file))) as {
    jobs: Record<string, { steps: Step[] }>;
  };
  return doc.jobs[job]?.steps ?? [];
}

describe('workflow 步骤顺序', () => {
  it.each(['release.yml', 'ci.yml'])('%s:构建 → 生成 payload → 全量测试', async (file) => {
    const steps = await stepsOf(file, 'tests');
    const payload = only(steps, PAYLOAD);
    expect(only(steps, BUILD)).toBeLessThan(payload);
    expect(payload).toBeLessThan(only(steps, SHARDED_TEST));
  });
  it('release.yml 的 publish 自己也先构建、再生成待发布包的 payload,之后才打包', async () => {
    const steps = await stepsOf('release.yml', 'publish');
    const payload = only(steps, PAYLOAD);
    expect(only(steps, BUILD)).toBeLessThan(payload);
    expect(payload).toBeLessThan(only(steps, /^npm pack /m));
  });
});
