/**
 * KW6 6a4 远端生产装配的结构闸:
 *  - ssh 传输只在 `cli/remote-wiring.ts` 构造(组合根唯一出口);
 *  - `src/cli` 里构造本机读者只经 `compose.ts` 的 `localReaderOf`(远端后端套镜像核对),别处不得直接 `createReleaseReader`;
 *  - 远端闸用生产常量表(调用方不能换表);
 *  - 配置校验 X5 的测试缝 `x5Backends` 生产代码不设(6b3 开门块):src 里只在 `config/validate.ts` 出现。
 */
import { describe, expect, it } from 'vitest';
import { srcFiles } from '../helpers/deps.js';

const count = (text: string, needle: string): number => text.split(needle).length - 1;

describe('依赖闸:远端生产装配(KW6 6a4)', () => {
  const files = srcFiles();
  const cli = files.filter((f) => f.rel.startsWith('cli/'));
  it('createSshBackend 只在 cli/remote-wiring.ts 构造(src 全部文件)', () => {
    const hits = files
      .filter((f) => f.rel !== 'remote/ssh-transport.ts' && /\bcreateSshBackend\(/.test(f.text))
      .map((f) => f.rel);
    expect(hits).toEqual(['cli/remote-wiring.ts']);
  });
  it('src/cli 里 createReleaseReader( 只出现一次,在 compose.ts(localReaderOf)', () => {
    const hits = cli.flatMap((f) =>
      count(f.text, 'createReleaseReader(') > 0
        ? [`${f.rel}:${count(f.text, 'createReleaseReader(')}`]
        : [],
    );
    expect(hits).toEqual(['cli/compose.ts:1']);
    const compose = cli.find((f) => f.rel === 'cli/compose.ts')?.text ?? '';
    const at = compose.indexOf('export function localReaderOf(');
    const next = compose.indexOf('\nexport ', at + 1);
    expect(at).toBeGreaterThan(-1);
    expect(compose.slice(at, next)).toContain('createReleaseReader(');
  });
  it('远端闸的表是生产常量表', () => {
    const w = cli.find((f) => f.rel === 'cli/remote-wiring.ts')?.text ?? '';
    expect(count(w, 'openBackends: OPEN_BACKENDS,')).toBe(1);
    expect(count(w, 'realOpenBackends: REAL_CORPUS_OPEN_BACKENDS,')).toBe(1);
    expect(count(w, 'openBackends:')).toBe(1);
    expect(count(w, 'realOpenBackends:')).toBe(1);
  });
  // MUTATION-ANCHOR(测试侧): M-WIRE-X5-SEAM-TEST-ONLY
  it('X5 的测试缝 x5Backends 只在 config/validate.ts 出现(生产入口不收窄也不传表)', () => {
    const hits = files.filter((f) => /\bx5Backends\b/.test(f.text)).map((f) => f.rel);
    expect(hits).toEqual(['config/validate.ts']);
  });
});
