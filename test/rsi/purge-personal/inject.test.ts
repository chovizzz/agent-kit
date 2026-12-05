/**
 * D3a:真实 `PersonalPurgePort` 只在两处部署组装点注入(`worker-entry.ts` 后台续做点、`purge.ts` 的前台 `subcommand`);
 * `tick.ts` / `worker.ts` / `purge-engine.ts` 的闭包里没有 home-fs / 私有仓库写代码(依赖倒置:业务只认端口类型)。
 * 另钉:purge-git.ts 不拿 io/exec 与写出口、能力键 `purge_personal_rewrite` 的三表一致。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  RSI_ASSEMBLY_CAPS,
  RSI_PRODUCTION_WIRED_CAPS,
} from '../../../src/contracts/rsi-phase-caps.js';
import { readTextSync } from '../../../src/io/read-fs.js';
import { ROOT, closureOf } from '../closure-util.js';

const read = (rel: string): string => readTextSync(path.join(ROOT, rel));
const sf = (rel: string): ts.SourceFile =>
  ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function importsOf(rel: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier)) {
      out.push(n.moduleSpecifier.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf(rel));
  return out;
}

/** 调用 `fn(...)` 的所有位置(含成员调用) */
function callsOf(rel: string, fn: string): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      const name = ts.isIdentifier(e)
        ? e.text
        : ts.isPropertyAccessExpression(e)
          ? e.name.text
          : null;
      if (name === fn) out.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf(rel));
  return out;
}

describe('purge_callers_inject_personal_port', () => {
  it('worker-entry.ts 与 purge.ts 注入真实端口工厂;worker.ts / tick.ts / purge-engine.ts 不 import assemble-purge', () => {
    expect(callsOf('src/rsi/worker-entry.ts', 'personalPurgePortFactory')).toHaveLength(1);
    expect(callsOf('src/rsi/purge.ts', 'personalPurgePortFactory')).toHaveLength(1);
    for (const f of ['src/rsi/worker.ts', 'src/rsi/tick.ts', 'src/rsi/services/purge-engine.ts']) {
      expect(
        importsOf(f).filter((s) => /assemble-purge|purge-port|purge-git/.test(s)),
        f,
      ).toEqual([]);
    }
  });

  it('注入被消费(不只是调用了工厂):worker-entry 把工厂作为 `purge:` 传入,worker 以 `personal: deps.purge(…)` 交给 resumePurgeUnderLock;purge.ts 的 subcommand 以 `personal:` 传入,pdeps 以 `personal: deps.personal(…)` 交给引擎', () => {
    expect(read('src/rsi/worker-entry.ts')).toMatch(/purge:\s*personalPurgePortFactory\(\)/);
    expect(read('src/rsi/worker.ts')).toMatch(/personal:\s*deps\.purge\(mctx\)/);
    expect(read('src/rsi/purge.ts')).toMatch(/personal:\s*deps\.personal\(lctx\)/);
    expect(read('src/rsi/purge.ts')).toMatch(/personal:\s*personalPurgePortFactory\(/);
    // tick 不带注入键
    expect(read('src/rsi/tick.ts')).not.toMatch(/personalPurgePortFactory/);
  });

  it('谁 import assemble-purge:恰为 worker-entry.ts 与 purge.ts(新增调用方 = 红)', () => {
    const all = closureOf(
      ['src/rsi/worker-entry.ts', 'src/rsi/purge.ts', 'src/rsi/tick.ts', 'src/rsi/worker.ts'],
      {
        includeTypes: true,
      },
    );
    const importers = [...all.files].filter((f) =>
      importsOf(f).some((s) => /(^|\/)assemble-purge(\.js)?$/.test(s)),
    );
    expect(importers.sort()).toEqual(['src/rsi/purge.ts', 'src/rsi/worker-entry.ts']);
  });

  it('tick / worker / purge-engine 的闭包(含类型)不含 assemble-purge / purge-port / purge-git / home-fs / personal/commit(正向对照:worker-entry 的闭包含它们)', () => {
    const FORBID = [
      'src/rsi/assemble-purge.ts',
      'src/rsi/personal/purge-port.ts',
      'src/rsi/personal/purge-git.ts',
      'src/rsi/personal/commit.ts',
    ];
    for (const e of ['src/rsi/tick.ts', 'src/rsi/worker.ts', 'src/rsi/services/purge-engine.ts']) {
      const c = closureOf([e], { includeTypes: true });
      expect(
        FORBID.filter((f) => c.files.has(f)),
        e,
      ).toEqual([]);
    }
    const entry = closureOf(['src/rsi/worker-entry.ts'], { includeTypes: false });
    expect(FORBID.every((f) => entry.files.has(f))).toBe(true);
  });

  it('purge-git.ts 不 import io/exec / safe-fs / home-fs(git 全经注入的 ClosedGit,只读文件系统都不碰)', () => {
    const bad = importsOf('src/rsi/personal/purge-git.ts').filter((s) =>
      /io\/exec|safe-fs|home-fs|node:fs|node:child_process/.test(s),
    );
    expect(bad).toEqual([]);
  });

  it('能力键 purge_personal_rewrite:组装集 / 生产已接线集 / assemble-worker 的表三处一致', () => {
    expect(RSI_ASSEMBLY_CAPS).toContain('purge_personal_rewrite');
    expect(RSI_PRODUCTION_WIRED_CAPS.has('purge_personal_rewrite')).toBe(true);
    expect(read('src/rsi/assemble-worker.ts')).toMatch(/purge_personal_rewrite:\s*true/);
  });
});
