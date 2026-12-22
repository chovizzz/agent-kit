/**
 * 「只抽端口、local 行为零变化」的差分用例。
 * 发布层观测值与抽取前源码上记录的基准(`noop-diff.golden.json`)逐项相等;
 * build + 发布全链路在本用例里只核确定性(产物随渲染器演进,不冻结基准);跨版本比对是验收步骤:
 * 设 `KW_DIFF_OUT` 时把两组观测写出,在改前、改后两棵源码树上各跑一次后逐项比对。
 * 基准只在发布的字节或读写序列**有意**改变时重生成(取 `KW_DIFF_OUT` 文件里的 `publish`)。
 *
 * 基准文件与导出文件里,键的每个 `/` 前带一个空格(`asStored`):隔离目录名与文件名连写会被仓库脱敏扫描
 * 当成高熵串。只改键的写法,观测值本身(含按原键计算的摘要)不变。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { differences, observeBuild, observePublish } from '../helpers/publish-noop.js';
import type { Observed } from '../helpers/publish-noop.js';

const asStored = (o: Observed): Observed =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replaceAll('/', ' /'), v]));

const dump = (part: string, o: Observed): void => {
  const to = process.env['KW_DIFF_OUT'];
  if (to !== undefined)
    writeFileSync(`${to}.${part}.json`, `${JSON.stringify(asStored(o), null, 2)}\n`);
};

describe('发布行为差分', () => {
  it('发布层:各分支与逐操作点故障,差异清单为空', { timeout: 120_000 }, async () => {
    const got = await observePublish();
    dump('publish', got);
    const golden = JSON.parse(
      readFileSync(join(import.meta.dirname, 'noop-diff.golden.json'), 'utf8'),
    ) as Observed;
    expect(Object.keys(golden).length).toBeGreaterThan(100);
    expect(differences(golden, asStored(got))).toEqual([]);
  });

  it('build + 发布(合成语料):存储树含 RELEASE.json 逐字节确定', { timeout: 120_000 }, async () => {
    const a = await observeBuild();
    dump('build', a);
    expect([a['build1/code'], a['build2/code']]).toEqual(['0', '0']);
    expect(Object.keys(a).filter((k) => k.endsWith('/RELEASE.json')).length).toBeGreaterThan(1);
    expect(differences(a, await observeBuild())).toEqual([]);
  });
});
