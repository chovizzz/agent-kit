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
      extract_system: 'f1b3160fec6abb3fc5cc9f3f5cc74bbcdc672f29803118a49c4fd0c221470952',
      extract_user: 'ada35f737b812171185f0d2583981df89c5bdee1ee03e69f95ea83bb13326b3b',
      verify_system: '3048a59c327dea056e93b228a3800cc0aaeb8552ea16a512c3c2dceee28cfed8',
      verify_user: '20ee911e6d228b16e2dc13a055037f41796254da84beee50e665b3d39563eb57',
      tagged_extract: '08695d73dc361fa0da1fe77da61fa2e6b39f3db8f0ef95512c06c7c2f771e156',
      tagged_verify: '423b8a453054c9255ccd7373e69282f569363bf04349ca14a03ae48f8e08ef6b',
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
    ).toBe('7e4f145e2081838e46a8d20e9456d91ed7fcc2d7a03b6bc817939f54678ae4b6');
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
    expect(w.mem.list(`${DATA_DIR}/eval`)).toEqual([
      'estimate-build-83f48f13103d5585f8644cc5a1677502e243f99032e7d98c51a02ad60ac4fdd5.json',
    ]);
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
    expect([planDigest(p.quality), planDigest(p.smoke)]).toEqual([
      'e5ab9bb00bbaed60d9880bf75521ae8abf3583e314f7a354c3d279c43a0969a5',
      '736684e216b311161ca70f77d206cdba370babd5e5396449d0898be64c6389c8',
    ]);
  });
});
