import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles, violationsOf } from '../helpers/deps.js';

/** KW4:eval/ 的新文件(冻结 / 计量 / 判分 / 对照 / 编排)零违规,且只可经注入端口取数,不碰模型 / 预算 / 适配器 / 审批 / cli。 */
describe('依赖闸:eval/(KW4 新文件)', () => {
  const files = srcFiles().filter((f) => f.rel.startsWith('eval/'));
  it('扫描不是空转:KW4 的文件都在,且真实零违规、无 node: 内置模块的直接引用', () => {
    const names = files.map((f) => f.rel);
    for (const n of [
      'arms',
      'control',
      'freeze',
      'harness',
      'judge',
      'meter',
      'scoring',
      'scoring-spec',
    ])
      expect(names, n).toContain(`eval/${n}.ts`);
    for (const f of files) {
      expect(violationsOf(f.rel, importsOf(f.text)), f.rel).toEqual([]);
      if (/^eval\/(arms|control|freeze|harness|judge|meter|scoring|scoring-spec)\.ts$/.test(f.rel))
        expect(
          importsOf(f.text).filter((s) => !s.startsWith('.')),
          f.rel,
        ).toEqual([]);
    }
  });
  it('负:eval/ 引 model / adapters / approval / budget / cli / pipeline 实现 / 端口 model 仍红;引 util / ports/errors 放行', () => {
    const bad = (code: string): string[] => violationsOf('eval/x.ts', importsOf(code));
    for (const s of [
      '../model/pipeline.js',
      '../ports/model.js',
      '../adapters/fake.js',
      '../approval/gate.js',
      '../budget/gate.js',
      '../cli/compose.js',
      '../pipeline/pipeline.js',
    ])
      expect(bad(`import x from '${s}';`), s).toHaveLength(1);
    for (const s of ['../util/hash.js', '../ports/errors.js', '../render/types.js'])
      expect(bad(`import x from '${s}';`), s).toEqual([]);
    expect(bad("import net from 'node:net';")).toHaveLength(1);
  });
});
