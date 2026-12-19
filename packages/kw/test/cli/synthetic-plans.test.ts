import { describe, expect, it } from 'vitest';
import { createHttpModelAdapter } from '../../src/adapters/http-adapter.js';
import { httpCodec } from '../../src/adapters/codecs.js';
import { wireInputUpperBound } from '../../src/adapters/wire-bound.js';
import { syntheticPlansOf, syntheticWireOf } from '../../src/cli/synthetic-plans.js';
import type { SyntheticModelCfg } from '../../src/cli/synthetic-plans.js';
import type { JudgePair } from '../../src/eval/judge-pairs.js';
import { JUDGE_SYSTEM, judgeUser } from '../../src/model/judge.js';
import { KwError } from '../../src/ports/errors.js';
import { QUALITY_CALLS } from '../../src/realcorpus/synthetic-plan.js';

/**
 * CONTRACT §19.26-wa1:合成批输入上界取**运行期模型名表**(三个角色名),不只取 verify。
 * 参照物是真 `createHttpModelAdapter` 对同一批请求给出的 `inputUpperBound`(同一函数产出模型表,不是「碰巧相同」)。
 */
const pairs: JudgePair[] = Array.from({ length: QUALITY_CALLS }, (_, i) => ({
  id: `p${i}`,
  kind: 'unsupported',
  label: 'unsupported',
  chunk_text: `chunk ${i} ${'x'.repeat(i * 7)}`,
  quote: `quote ${i}`,
  fields: {},
  expected: {},
})) as unknown as JudgePair[];
const SHA = 'a'.repeat(64);

const cfgOf = (models: { extract: string; verify: string; curate: string }): SyntheticModelCfg =>
  ({
    adapter: 'gateway',
    models,
    retry: { max_attempts: 2 },
  }) as unknown as SyntheticModelCfg;

const adapterOf = (models: { extract: string; verify: string; curate: string }) =>
  createHttpModelAdapter({
    id: 'gateway',
    codec: httpCodec('gateway'),
    transport: { post: () => Promise.reject(new Error('unused')) },
    secret: () => 'unused',
    models,
    temperature: 0,
    verifier: {} as never,
    vouchers: {} as never,
  });

const requests = pairs.map((p) => ({
  system: JUDGE_SYSTEM,
  user: judgeUser({ chunk_text: p.chunk_text, quote: p.quote, fields: p.fields }),
}));

describe('合成批输入上界与运行期同表', () => {
  it('extract / curate 名长于 verify:质量批 input = 真适配器逐笔 inputUpperBound 之和', () => {
    const models = {
      extract: 'extract-model-with-a-rather-long-name-0123456789',
      verify: 'v',
      curate: 'curate-model-with-an-even-longer-name-0123456789-abcdef',
    };
    const w = syntheticWireOf(cfgOf(models));
    const { quality, smoke } = syntheticPlansOf({ ...w, pairs_sha256: SHA, pairs });
    const adapter = adapterOf(models);
    const real = requests.map((r) => adapter.inputUpperBound(r));
    expect(quality.tokens.input).toBe(real.reduce((a, b) => a + b, 0));
    expect(smoke.tokens.input).toBe(Math.max(...real));
    // 计划里 model 仍是 verify 名(请求体里编码的模型名)
    expect(quality.model).toBe('v');
    // 对照:只取 verify 名的旧口径严格偏小(同一用例在旧口径下必红)
    const verifyOnly = requests.map((r) => wireInputUpperBound(w.wire, ['v'], r));
    expect(verifyOnly.reduce((a, b) => a + b, 0)).toBeLessThan(quality.tokens.input);
  });

  it('三个角色名等长:数值与旧口径相同(既有夹具的计划摘要不变)', () => {
    const models = { extract: 'm-e', verify: 'm-v', curate: 'm-c' };
    const w = syntheticWireOf(cfgOf(models));
    const { quality } = syntheticPlansOf({ ...w, pairs_sha256: SHA, pairs });
    const old = requests.map((r) => wireInputUpperBound(w.wire, ['m-v'], r));
    expect(quality.tokens.input).toBe(old.reduce((a, b) => a + b, 0));
  });

  it('syntheticWireOf 带出三个角色名;缺模型表仍 E_CONFIG', () => {
    const w = syntheticWireOf(cfgOf({ extract: 'e', verify: 'v', curate: 'c' }));
    expect([...w.boundModels].sort()).toEqual(['c', 'e', 'v']);
    const none = { adapter: 'gateway', retry: { max_attempts: 1 } } as unknown as SyntheticModelCfg;
    let err: unknown;
    try {
      syntheticWireOf(none);
    } catch (e) {
      err = e;
    }
    expect(err instanceof KwError).toBe(true);
    expect((err as KwError).code).toBe('E_CONFIG');
  });
});
