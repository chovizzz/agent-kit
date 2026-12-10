/**
 * 第 5 轮 mid#2(主代理裁定):S3 建仓的「先开、后无条件推进 gen」收尾不得吞掉原始错误。
 * 旧写法 `try { open } finally { await advance() }`:`advance` 自己抛错(例如此刻失锁)时,finally 里的异常顶替 try 里的原始错误。
 * 现 `openThenAdvance`:open 抛错 → 原始错误上抛(清理错误只挂在 `cleanupError` 上);open 成功 → advance 的错误照常上抛;advance 恰好一次。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { readTextSync } from '../../../src/io/read-fs.js';
import { openThenAdvance } from '../../../src/rsi/assemble-growth.js';
import { RsiLockError } from '../../../src/rsi/lock-error.js';
import { ROOT } from '../closure-util.js';

describe('openThenAdvance(原始错误优先)', () => {
  it('open 成功:返回其结果,advance 恰好一次', async () => {
    let n = 0;
    const r = await openThenAdvance(
      async () => 'ready',
      async () => {
        n++;
      },
    );
    expect(r).toBe('ready');
    expect(n).toBe(1);
  });

  it('open 抛错、advance 正常:原始错误原样上抛(同一对象),advance 恰好一次', async () => {
    let n = 0;
    const original = new Error('open_failed');
    await expect(
      openThenAdvance(
        async () => {
          throw original;
        },
        async () => {
          n++;
        },
      ),
    ).rejects.toBe(original);
    expect(n).toBe(1);
    expect('cleanupError' in original).toBe(false);
  });

  it('负向:open 抛错且 advance 也抛(失锁)→ 上抛的仍是原始错误,不是清理错误;清理错误挂在 cleanupError 上', async () => {
    const original = new Error('open_failed');
    const cleanup = new RsiLockError('lock_lost');
    let caught: unknown;
    try {
      await openThenAdvance(
        async () => {
          throw original;
        },
        async () => {
          throw cleanup;
        },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(original);
    expect((caught as { cleanupError?: unknown }).cleanupError).toBe(cleanup);
    expect(Object.keys(caught as object)).not.toContain('cleanupError');
  });

  it('负向:原始错误是 RsiLockError、清理错误是别的错 → 仍上抛原始的失锁错误(调用方按失锁类分流不被打乱)', async () => {
    const original = new RsiLockError('lock_lost');
    await expect(
      openThenAdvance(
        async () => {
          throw original;
        },
        async () => {
          throw new Error('advance_failed');
        },
      ),
    ).rejects.toBe(original);
  });

  it('原始抛出物是非对象(字符串)且 advance 也抛:仍上抛原始值', async () => {
    await expect(
      openThenAdvance(
        async () => {
          throw 'plain';
        },
        async () => {
          throw new Error('advance_failed');
        },
      ),
    ).rejects.toBe('plain');
  });

  it('原始错误对象被冻结:挂不上痕迹也不改变上抛的是原始错误', async () => {
    const original = Object.freeze(new Error('frozen'));
    await expect(
      openThenAdvance(
        async () => {
          throw original;
        },
        async () => {
          throw new Error('advance_failed');
        },
      ),
    ).rejects.toBe(original);
  });

  it('open 成功但 advance 抛错:advance 的错误照常上抛(此时没有更早的原始错误)', async () => {
    const cleanup = new Error('advance_failed');
    await expect(
      openThenAdvance(
        async () => 'ready',
        async () => {
          throw cleanup;
        },
      ),
    ).rejects.toBe(cleanup);
  });
});

describe('makeGrowthStep 的建仓收尾走 openThenAdvance(源码形状)', () => {
  const sf = ts.createSourceFile(
    'assemble-growth.ts',
    readTextSync(path.join(ROOT, 'src/rsi/assemble-growth.ts')),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const all = (pred: (n: ts.Node) => boolean): ts.Node[] => {
    const out: ts.Node[] = [];
    const visit = (n: ts.Node): void => {
      if (pred(n)) out.push(n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  };

  it('openPersonalRepo 的调用位于 openThenAdvance 的实参里,且整个文件没有包住它的 try/finally', () => {
    const calls = all(
      (n) => ts.isCallExpression(n) && n.expression.getText(sf) === 'openPersonalRepo',
    );
    expect(calls).toHaveLength(1);
    let a: ts.Node | undefined = calls[0]?.parent;
    let inHelper = false;
    while (a !== undefined) {
      if (ts.isCallExpression(a) && a.expression.getText(sf) === 'openThenAdvance') inHelper = true;
      a = a.parent;
    }
    expect(inHelper, 'openPersonalRepo 必须在 openThenAdvance(...) 里').toBe(true);
    const finallies = all((n) => ts.isTryStatement(n) && n.finallyBlock !== undefined);
    expect(
      finallies.map((t) => t.getText(sf).slice(0, 80)),
      '装配文件里不应再有会掩盖原始错误的 finally',
    ).toEqual([]);
  });
});
