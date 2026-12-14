import { describe, expect, it } from 'vitest';
import { importsOf, violationsOf } from '../helpers/deps.js';

/** KW2 S2.4:cache/ 只依赖端口、FsPort、纯函数与 model/extract 的解析器;不得碰适配器 / 预算 / 审批 / 组合根 / 流水线 / 发布。 */
const bad = (rel: string, code: string): string[] => violationsOf(rel, importsOf(code));

describe('依赖闸:cache/', () => {
  it('允许:ports、util、fs/util、paths/guard(类型)、model/extract(解析器)', () => {
    for (const s of [
      '../ports/cache.js',
      '../util/hash.js',
      '../fs/util.js',
      '../paths/guard.js',
      '../model/extract.js',
    ])
      expect(bad('cache/candidate-cache.ts', `import x from '${s}';`), s).toEqual([]);
  });
  it('负例:cache/ 引 adapters / budget / approval / cli / pipeline / publish / evidence 仍红', () => {
    for (const s of [
      '../adapters/http-adapter.js',
      '../budget/gate.js',
      '../approval/gate.js',
      '../cli/compose.js',
      '../pipeline/pipeline.js',
      '../publish/store.js',
      '../evidence/verifier.js',
      '../source/snapshot.js',
      '../merge/merger.js',
      '../render/renderer.js',
      '../chunk/chunker.js',
      '../config/validate.js',
      '../eval/judge-run.js',
    ])
      expect(bad('cache/cached-extractor.ts', `import x from '${s}';`), s).toHaveLength(1);
  });
  it('负例:cache/ 只可引 model/extract(解析器);model/ 其余模块(管线 / 判定 / 整理 / 预留)仍红', () => {
    for (const s of [
      '../model/pipeline.js',
      '../model/judge.js',
      '../model/curate.js',
      '../model/reservation.js',
      '../model/extract-extra.js',
      '../model/index.js',
    ])
      expect(bad('cache/candidate-cache.ts', `import x from '${s}';`), s).toHaveLength(1);
    expect(
      bad('cache/cached-extractor.ts', "import type { X } from '../model/judge.js';"),
    ).toHaveLength(1);
  });
  it('负例:cache/ 引具体驱动 / 未列入允许表的相对模块仍红(正向允许列表)', () => {
    for (const s of [
      '../fs/node-fs.js',
      '../fs/recording-fs.js',
      '../paths/other.js',
      '../lock/owned-lock.js',
    ])
      expect(bad('cache/candidate-cache.ts', `import x from '${s}';`), s).toHaveLength(1);
    expect(bad('cache/candidate-cache.ts', "import x from './key.js';")).toEqual([]);
  });
  it('负例:相对说明符先按导入者目录规范化再判(`./../fs/node-fs.js` 等绕写不得漏过)', () => {
    for (const s of [
      './../fs/node-fs.js',
      '../cache/../fs/node-fs.js',
      './sub/../../fs/node-fs.js',
      '../cache/../fs/recording-fs.js',
      '../../outside.js',
    ])
      expect(bad('cache/candidate-cache.ts', `import x from '${s}';`), s).toHaveLength(1);
    // 正例对照:规范化后落在允许表内的绕写不误报
    for (const s of [
      './../ports/cache.js',
      '../cache/key.js',
      './../util/hash.js',
      './../model/extract.js',
      './../fs/util.js',
    ])
      expect(bad('cache/candidate-cache.ts', `import x from '${s}';`), s).toEqual([]);
  });
  it('负例:cache/ 引 node:fs / http 仍红(只经 FsPort)', () => {
    expect(bad('cache/candidate-cache.ts', "import fs from 'node:fs';")).toHaveLength(1);
    expect(bad('cache/candidate-cache.ts', "import h from 'node:http';")).toHaveLength(1);
  });
});
