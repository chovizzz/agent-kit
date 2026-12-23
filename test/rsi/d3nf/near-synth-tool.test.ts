/** 合成语料工具的边界行为:`--out` 空串拒绝;短输入下扰动量不超过承诺上限。 */
import { describe, expect, it } from 'vitest';
import { runSynthCli, type SynthCliIo } from '../../tools/near-fp-synth-cli.js';
import {
  MAX_DELETE_FRACTION,
  MAX_FILL_FRACTION,
  makeRng,
  perturbTokens,
} from '../../tools/near-fp-synth.js';

describe('runSynthCli 参数', () => {
  it('--out 空串:退出 2、打印用法、零写入', async () => {
    const written: string[] = [];
    let errText = '';
    const io: SynthCliIo = {
      readRepoFiles: async () => [],
      writeFile: async (p) => {
        written.push(p);
      },
      out: () => undefined,
      err: (s) => {
        errText += s;
      },
    };
    expect(await runSynthCli(['--out', ''], io)).toBe(2);
    expect(errText).toContain('usage:');
    expect(written).toEqual([]);
  });
});

describe('perturbTokens 短输入边界', () => {
  const foreign = Array.from({ length: 40 }, (_v, i) => `x${i}`);
  const sizes = [...Array.from({ length: 21 }, (_v, i) => i), 40];
  const tokensOf = (n: number): string[] => Array.from({ length: n }, (_v, i) => `t${i}`);

  it('delete_contiguous:删除量 ≤ floor(n × 上限),结果是原序列的子序列', () => {
    for (const n of sizes) {
      const tokens = tokensOf(n);
      for (let seed = 0; seed < 200; seed++) {
        const t = perturbTokens('delete_contiguous', tokens, [foreign], makeRng(seed));
        expect(n - t.length, `n=${n} seed=${seed}`).toBeLessThanOrEqual(
          Math.floor(n * MAX_DELETE_FRACTION),
        );
        let at = 0;
        for (const x of tokens) if (t[at] === x) at++;
        expect(at, `n=${n} seed=${seed}`).toBe(t.length);
      }
    }
  });

  it('template_fill:长度不变,被填充的位置数 ≤ floor(n × 上限)', () => {
    for (const n of sizes) {
      const tokens = tokensOf(n);
      for (let seed = 0; seed < 200; seed++) {
        const t = perturbTokens('template_fill', tokens, [foreign], makeRng(seed));
        expect(t.length, `n=${n} seed=${seed}`).toBe(n);
        const changed = t.filter((x, i) => x !== tokens[i]).length;
        expect(changed, `n=${n} seed=${seed}`).toBeLessThanOrEqual(
          Math.floor(n * MAX_FILL_FRACTION),
        );
      }
    }
  });

  it('对照:长输入上两种扰动确实改动了内容', () => {
    const tokens = tokensOf(40);
    expect(perturbTokens('delete_contiguous', tokens, [foreign], makeRng(1)).length).toBeLessThan(
      40,
    );
    expect(perturbTokens('template_fill', tokens, [foreign], makeRng(1))).not.toEqual(tokens);
  });
});
