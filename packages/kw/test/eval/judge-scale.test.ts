import { describe, expect, it } from 'vitest';
import { loadFrozenPairs } from '../../src/cli/eval-judge.js';
import type { JudgePair } from '../../src/eval/judge-pairs.js';
import { sha256Hex } from '../../src/util/hash.js';
import { cliEnv, readExamples } from '../helpers/cli-env.js';

/** 验收第 2 轮 #3:质量门要锁样本规模(28 unsupported / 20 supported),自洽的缩减对集不得过门。 */
const ex = readExamples();
const dec = (n: string): string => new TextDecoder().decode(ex.get(`judge-quality/${n}`));
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** 用给定对集重算 pairs.json 摘要,并同步改写 FREEZE.json 与 PAIRS.sha256(三者自洽)。 */
function withPairs(pairs: JudgePair[]): Map<string, Uint8Array> {
  const bytes = enc(JSON.stringify(pairs));
  const sha = sha256Hex(bytes);
  const freeze = { ...JSON.parse(dec('FREEZE.json')), pairs_sha256: sha };
  const digests = dec('PAIRS.sha256').replace(/^[0-9a-f]{64}( {2}pairs\.json)$/m, `${sha}$1`);
  const m = new Map(ex);
  m.set('judge-quality/pairs.json', bytes);
  m.set('judge-quality/FREEZE.json', enc(JSON.stringify(freeze)));
  m.set('judge-quality/PAIRS.sha256', enc(digests));
  return m;
}
const all = JSON.parse(dec('pairs.json')) as JudgePair[];
const load = (pairs: JudgePair[]) => loadFrozenPairs(cliEnv({ examples: withPairs(pairs) }).host);

describe('冻结测试集规模', () => {
  it('对照:原对集(28 / 20)自洽重算后可加载', async () => {
    expect((await load(all)).pairs).toHaveLength(48);
  });
  it('各类只剩一条的自洽缩减集 -> E_EVAL_JUDGE_PAIRS', async () => {
    const one = [
      all.find((p) => p.label === 'unsupported') as JudgePair,
      all.find((p) => p.label === 'supported') as JudgePair,
    ];
    await expect(load(one)).rejects.toMatchObject({
      code: 'E_EVAL_JUDGE_PAIRS',
      detail: { reason: 'pair_scale' },
    });
  });
  it('总数对但类别比例不对(多一条 unsupported、少一条 supported)-> 拒绝', async () => {
    const u = all.filter((p) => p.label === 'unsupported');
    const s = all.filter((p) => p.label === 'supported');
    const extra = { ...(u[0] as JudgePair), id: 'dup-extra' };
    await expect(load([...u, extra, ...s.slice(1)])).rejects.toMatchObject({
      detail: { reason: 'pair_scale' },
    });
  });
});
