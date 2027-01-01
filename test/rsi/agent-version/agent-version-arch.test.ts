/**
 * W0-53 第 2 条(W10b M1)架构门:唯一来源、闭包、引用方。每条都有正向对照(检查器不是空跑)。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readDir, readText } from '../../../src/io/read-fs.js';
import { ROOT, closureOf, identHits } from '../closure-util.js';

const SOURCE = 'src/rsi/agent-version-source.ts';
const PROBE = 'src/io/agent-probe.ts';

async function srcFiles(rel = 'src'): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readDir(path.join(ROOT, rel))) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory) out.push(...(await srcFiles(r)));
    else if (e.isFile && r.endsWith('.ts')) out.push(r);
  }
  return out;
}

describe('唯一来源', () => {
  it('src/ 里引用探测出口的文件恰为来源模块与写闸两个;`probeAgentVersion` 不被第三处引用', async () => {
    const importers: string[] = [];
    const users: string[] = [];
    for (const f of await srcFiles()) {
      const t = await readText(path.join(ROOT, f));
      if (/from '[^']*\/agent-probe\.js'/.test(t)) importers.push(f);
      if (/\bprobeAgentVersion\b/.test(t)) users.push(f);
    }
    expect(importers.sort()).toEqual([SOURCE, 'src/rsi/hooks/agent-version.ts']);
    expect(users.sort()).toEqual([SOURCE, 'src/rsi/hooks/agent-version.ts']);
  });

  it('hint 经来源模块取版本;hint / worker 的闭包不含 src/rsi/hooks/**', () => {
    for (const e of [
      'src/rsi/hint.ts',
      'src/rsi/worker.ts',
      'src/rsi/assemble-worker.ts',
      SOURCE,
    ]) {
      const c = closureOf([e], { includeTypes: true });
      expect(c.unresolved, e).toEqual([]);
      expect(
        [...c.files].filter((f) => f.startsWith('src/rsi/hooks/')),
        e,
      ).toEqual([]);
    }
    const c = closureOf(['src/rsi/hint.ts']);
    expect(c.files.has(SOURCE)).toBe(true);
    expect(c.files.has(PROBE)).toBe(true);
    expect(identHits(c, ['makeAgentVersionSource'])).toContain(
      'src/rsi/hint.ts:makeAgentVersionSource',
    );
    // 正向对照:写闸的命令入口确实含该目录
    expect(
      [...closureOf(['src/commands/rsi.ts']).files].some((f) => f.startsWith('src/rsi/hooks/')),
    ).toBe(true);
  });

  it('来源模块的闭包不含 LLM 出口 / reflect 后端 / 网络出口;缓存模块自己不碰探测出口', () => {
    const c = closureOf([SOURCE], { includeTypes: true });
    expect(
      [...c.files].filter(
        (f) =>
          f === 'src/io/llm-exec.ts' ||
          f === 'src/io/net.ts' ||
          f.startsWith('src/reflect/backends/'),
      ),
    ).toEqual([]);
    const cache = closureOf(['src/rsi/agent-version-cache.ts'], { includeTypes: true });
    expect(cache.files.size).toBeGreaterThan(3);
    expect(cache.files.has(PROBE)).toBe(false);
  });
});
