import { describe, expect, it } from 'vitest';
import { prescanSyntheticPairs, syntheticOutboundScanner } from '../../src/cli/synthetic-scan.js';
import { JUDGE_SYSTEM } from '../../src/model/judge.js';
import {
  createSyntheticProvenance,
  pairRequestInput,
} from '../../src/model/synthetic-provenance.js';
import type { SyntheticPairFacts } from '../../src/model/synthetic-provenance.js';
import { DEFAULT_SCAN } from '../../src/scan/scanner.js';
import { canonicalJson } from '../../src/util/hash.js';

/** KW5 W5(§19.26-w5):合成批预扫描与发送前扫描同一套配置;命中 / 配置不合格都在任何发送之前拒。合成词运行时拼装。 */
const BLOCK = { ...DEFAULT_SCAN, on_hit: 'block' as const };
const ghLike = (): string => ['gh', 'p_'].join('') + 'b'.repeat(36);
const pair = (i: number, over: Partial<SyntheticPairFacts> = {}): SyntheticPairFacts => ({
  id: `s-${i}`,
  chunk_text: `Synthetic text ${i}: the window opens on day ${i}.`,
  quote: `opens on day ${i}`,
  fields: { entity: `svc:w${i}`, value: `day ${i}` },
  ...over,
});
const run = (f: () => unknown): { code: string; detail: Record<string, unknown> } => {
  try {
    f();
  } catch (e) {
    const x = e as { code: string; detail: Record<string, unknown> };
    return { code: x.code, detail: x.detail };
  }
  return { code: 'NO_ERROR', detail: {} };
};
const provOf = (pairs: SyntheticPairFacts[]) =>
  createSyntheticProvenance({ pairsSha256: 'e'.repeat(64), pairs, verifySystem: JUDGE_SYSTEM });
const prescan = (
  pairs: SyntheticPairFacts[],
  scan: Parameters<typeof prescanSyntheticPairs>[0]['scan'] = BLOCK,
) => run(() => prescanSyntheticPairs({ scan, provenance: provOf(pairs), pairs }));

describe('对集预扫描(M-WIRE-SYNTH-PRESCAN)', () => {
  it('干净的对集通过', () => {
    expect(prescan([pair(0), pair(1), pair(2)]).code).toBe('NO_ERROR');
  });
  it.each(['chunk_text', 'quote', 'field'])(
    '任一对的 %s 含命中内容 -> E_REAL_CORPUS_SCAN_HIT,且只报规则名与对摘要',
    (where) => {
      const secret = ghLike();
      const bad =
        where === 'chunk_text'
          ? pair(1, { chunk_text: `x ${secret} y`, quote: 'x' })
          : where === 'quote'
            ? pair(1, { chunk_text: `x ${secret} y`, quote: secret })
            : pair(1, { fields: { value: secret } });
      // 最后一对命中:前面的对不得掩盖(循环不提前返回)
      const r = prescan([pair(0), bad]);
      expect(r.code).toBe('E_REAL_CORPUS_SCAN_HIT');
      expect(Object.keys(r.detail).sort()).toEqual(['label_sha256_16', 'rule']);
      expect(JSON.stringify(r.detail)).not.toContain(secret);
    },
  );
  it('对集外的对 -> E_REAL_CORPUS_GATE{synth_prescan_not_member}(不跳过、不放行)', () => {
    const r = run(() =>
      prescanSyntheticPairs({
        scan: BLOCK,
        provenance: provOf([pair(0), pair(1)]),
        pairs: [pair(0), pair(5), pair(1)],
      }),
    );
    expect(r.code).toBe('E_REAL_CORPUS_GATE');
    expect(r.detail['reason']).toBe('synth_prescan_not_member');
  });
  // 现行为说明:空对集不靠预扫描拦(它只遍历传入的对),靠 provenance 构造拒绝
  it('空对集:预扫描本身不报错;provenance 构造拒绝', () => {
    const provenance = provOf([pair(0)]);
    const r = run(() => prescanSyntheticPairs({ scan: BLOCK, provenance, pairs: [] }));
    expect(r.code).toBe('NO_ERROR');
    expect(run(() => provOf([])).code).toBe('E_EVAL_JUDGE_PAIRS');
  });
  it('自定义词规则同样生效', () => {
    const scan = { ...BLOCK, custom_terms: ['JUDGE_BOUNDARY_TERM'] };
    const r = prescan([pair(0, { chunk_text: 'JUDGE_BOUNDARY_TERM here', quote: 'here' })], scan);
    expect(r.code).toBe('E_REAL_CORPUS_SCAN_HIT');
  });
});

describe('同一套配置(M-WIRE-SYNTH-SCAN-CFG)', () => {
  it.each([
    ['on_hit redact', { ...BLOCK, on_hit: 'redact' as const }, 'scan_on_hit'],
    ['关内置规则', { ...BLOCK, builtin: false }, 'scan_config'],
    ['关熵', { ...BLOCK, entropy: { ...BLOCK.entropy, enabled: false } }, 'scan_config'],
    ['弱熵阈值', { ...BLOCK, entropy: { ...BLOCK.entropy, bits_per_char: 8 } }, 'scan_config'],
  ])('%s:发送前扫描器与预扫描都拒', (_n, scan, reason) => {
    const a = run(() => syntheticOutboundScanner(scan));
    expect(a.code).toBe('E_REAL_CORPUS_GATE');
    expect(a.detail['reason']).toBe(reason);
    const b = prescan([pair(0)], scan);
    expect(b.code).toBe('E_REAL_CORPUS_GATE');
    expect(b.detail['reason']).toBe(reason);
  });
  it('发送前扫描器对同一内容的判定与预扫描一致', () => {
    const sc = syntheticOutboundScanner(BLOCK);
    expect(sc.scan(ghLike()).length).toBeGreaterThan(0);
    expect(sc.scan('plain text').length).toBe(0);
  });
});

describe('对 -> 判定请求入参:登记与预扫描共用一个构造器', () => {
  const pair = { id: 'p-1', chunk_text: 'c', quote: 'q', fields: { value: '5' } };
  it('没有声明时不带 source_subject 键;有声明时原样带上;不带对 id', () => {
    expect(canonicalJson(pairRequestInput(pair))).toBe(
      canonicalJson({ chunk_text: 'c', quote: 'q', fields: { value: '5' } }),
    );
    expect(Object.hasOwn(pairRequestInput(pair), 'source_subject')).toBe(false);
    const source_subject = { type: 'entity', key: 'alpha' };
    expect(canonicalJson(pairRequestInput({ ...pair, source_subject }))).toBe(
      canonicalJson({ chunk_text: 'c', quote: 'q', fields: { value: '5' }, source_subject }),
    );
  });
});
