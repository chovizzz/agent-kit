import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpWireVersion } from '../../src/adapters/codecs.js';
import { buildExtractKey } from '../../src/cache/key.js';
import { loadFrozenPairs } from '../../src/cli/judge-pairs-load.js';
import { syntheticPlansOf } from '../../src/cli/synthetic-plans.js';
import { extractUser } from '../../src/model/extract.js';
import { JUDGE_SYSTEM, judgeUser } from '../../src/model/judge.js';
import { planDigest } from '../../src/realcorpus/run-plan.js';
import { sha256Hex } from '../../src/util/hash.js';
import { cliEnv } from '../helpers/cli-env.js';
import { EXTRACT_SYSTEM } from '../helpers/extract-system.js';
import { chunkOf, extractFixture, judgeReqOf, verifyFixture } from '../helpers/provenance-env.js';
import { CONFIG_PATH, DATA_DIR, estimateWorld } from '../helpers/real-estimate-env.js';

/**
 * KW5-X(CONTRACT §29):配置不写来源主体时,请求字节、缓存键与计划摘要和本功能之前相同。
 * 摘要是在本功能合入之前的源码上取得的冻结值;本文件只引用两边都有的模块,可以原样放回旧源码上复核。不要随实现改它。
 */
afterEach(() => vi.restoreAllMocks());

const hashes = (o: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, sha256Hex(v)]));

describe('不写来源主体:逐字节冻结', () => {
  it('抽取与判定请求(裸请求与带来源标签的装配)', () => {
    const x = extractFixture().asm;
    const v = verifyFixture().asm;
    expect(
      hashes({
        extract_system: EXTRACT_SYSTEM,
        extract_user: extractUser(chunkOf()),
        verify_system: JUDGE_SYSTEM,
        verify_user: judgeUser(judgeReqOf()),
        tagged_extract: JSON.stringify([x.system, x.user, x.exempt, x.tags.map((t) => t.slot)]),
        tagged_verify: JSON.stringify([v.system, v.user, v.exempt, v.tags.map((t) => t.slot)]),
      }),
    ).toEqual({
      extract_system: 'PENDING',
      extract_user: 'PENDING',
      verify_system: 'PENDING',
      verify_user: 'PENDING',
      tagged_extract: 'PENDING',
      tagged_verify: 'PENDING',
    });
  });
  it('抽取缓存键', () => {
    expect(
      buildExtractKey(chunkOf(), {
        adapter: 'gateway',
        model: 'm-x',
        temperature: 0,
        max_output_tokens: 512,
        endpoint: 'https://gw.example.invalid/v1',
        system: EXTRACT_SYSTEM,
      }),
    ).toBe('PENDING');
  });
  it('构建计划的摘要(估算端到端)', async () => {
    const w = await estimateWorld();
    const r = await w.run([
      'build',
      '--estimate',
      '--write-report',
      '--config',
      CONFIG_PATH,
      '--json',
    ]);
    expect(r.code, r.err).toBe(0);
    expect(w.mem.list(`${DATA_DIR}/eval`)).toEqual(['PENDING']);
  });
  it('质量批与冒烟的计划摘要', async () => {
    const { freeze, pairs } = await loadFrozenPairs(cliEnv().host);
    const p = syntheticPlansOf({
      wire: httpWireVersion('gateway', undefined),
      verifyModel: 'm-v',
      boundModels: ['m-x', 'm-v', 'm-c'],
      retryMax: 3,
      pairs_sha256: freeze.pairs_sha256,
      pairs,
    });
    expect([planDigest(p.quality), planDigest(p.smoke)]).toEqual(['PENDING', 'PENDING']);
  });
});
