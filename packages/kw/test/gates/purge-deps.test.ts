import { readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PKG_ROOT, importsOf, srcFiles } from '../helpers/deps.js';

/**
 * KW6 6r2 依赖闸:删除端口(§20.13 第 8 条撤销清除)只在清除路径上可达。
 *  - 清除编排 `remote/purge.ts` 与两个实现(`remote/ssh-purge.ts`、`object/purge.ts`)只被清除命令与彼此引用;
 *  - 对象存储的删除端口类型(`ObjectPurgeStore` / `ObjectAuthPurgeStore`)只出现在 `object/port.ts` 与 `object/purge.ts`;
 *  - 帧协议的删除操作 `purge_delete` 只出现在协议表、远端助手与 ssh 清除端口;
 *  - 远端助手里递归删除只在 `purge_delete` 分支里调用一次;Worker 不引用任何清除代码。
 */
type File = { rel: string; text: string };

const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, ' ');
const targetOf = (rel: string, spec: string): string =>
  posix.normalize(posix.join(posix.dirname(rel), spec)).replace(/\.js$/, '.ts');

const PURGE_MODULES = ['remote/purge.ts', 'remote/ssh-purge.ts', 'object/purge.ts'];
const ALLOWED_IMPORTERS: Readonly<Record<string, readonly string[]>> = {
  'remote/purge.ts': ['cli/remote-purge.ts', 'remote/ssh-purge.ts', 'object/purge.ts'],
  'remote/ssh-purge.ts': ['cli/remote-purge.ts'],
  'object/purge.ts': ['cli/remote-purge.ts'],
  'cli/remote-purge.ts': ['cli/main.ts'],
};

/** 违规的引用:引了清除模块而不在允许名单里。 */
function importViolations(files: readonly File[]): string[] {
  const out: string[] = [];
  for (const f of files)
    for (const s of importsOf(f.text)) {
      if (!s.startsWith('.')) continue;
      const t = targetOf(f.rel, s);
      const allow = ALLOWED_IMPORTERS[t];
      if (allow !== undefined && !allow.includes(f.rel)) out.push(`${f.rel} -> ${t}`);
    }
  return out;
}

/** 名字(在去掉注释的代码里)只许出现在给定文件里。 */
function mentionViolations(
  files: readonly File[],
  re: RegExp,
  allowed: readonly string[],
): string[] {
  return files.filter((f) => re.test(strip(f.text)) && !allowed.includes(f.rel)).map((f) => f.rel);
}

/** 远端助手里 `removeTree(` 的调用:恰一次,且在 `case 'purge_delete'` 与下一个 `case` 之间。 */
function removeTreeViolations(server: string): string[] {
  const code = strip(server);
  const calls = [...code.matchAll(/\bremoveTree\s*\(/g)].map((m) => m.index);
  const start = code.indexOf("case 'purge_delete'");
  const end = start < 0 ? -1 : code.indexOf('case ', start + 1);
  if (calls.length !== 1) return [`calls=${calls.length}`];
  const at = calls[0] as number;
  if (start < 0 || at < start || (end >= 0 && at > end)) return ['outside_purge_delete'];
  return [];
}

const SRC: File[] = srcFiles();
const WORKER: File[] = readdirSync(join(PKG_ROOT, 'worker'))
  .filter((n) => n.endsWith('.ts'))
  .map((n) => ({ rel: `worker/${n}`, text: readFileSync(join(PKG_ROOT, 'worker', n), 'utf8') }));
const SERVER = SRC.find((f) => f.rel === 'remote/server.ts') as File;

describe('依赖闸:删除端口只在清除路径上(6r2)', () => {
  it('扫描不是空转:三个清除模块与命令入口都在', () => {
    const names = SRC.map((f) => f.rel);
    for (const m of [...PURGE_MODULES, 'cli/remote-purge.ts']) expect(names, m).toContain(m);
    expect(WORKER.map((f) => f.rel)).toContain('worker/index.ts');
    expect(SERVER).toBeDefined();
  });

  // MUTATION-ANCHOR(测试侧): M-RC-PURGE-DEPS
  it('清除模块只被允许的文件引用', () => {
    expect(importViolations(SRC)).toEqual([]);
  });

  it('对象删除端口类型只在 object/port.ts 与 object/purge.ts', () => {
    expect(
      mentionViolations(SRC, /\bObject(Auth)?PurgeStore\b/, ['object/port.ts', 'object/purge.ts']),
    ).toEqual([]);
  });

  it("帧协议的 'purge_delete' 只在协议表、远端助手与 ssh 清除端口", () => {
    expect(
      mentionViolations(SRC, /'purge_delete'/, [
        'remote/protocol.ts',
        'remote/server.ts',
        'remote/ssh-purge.ts',
      ]),
    ).toEqual([]);
  });

  it('远端助手里递归删除恰一次,在 purge_delete 分支内', () => {
    expect(removeTreeViolations(SERVER.text)).toEqual([]);
  });

  it('Worker 不引用清除代码与删除端口', () => {
    for (const f of WORKER) {
      const code = strip(f.text);
      expect(/purge/i.test(importsOf(f.text).join('\n')), f.rel).toBe(false);
      expect(/\bObject(Auth)?PurgeStore\b|\.remove\s*\(|'DELETE'/.test(code), f.rel).toBe(false);
    }
  });

  it('负:越界引用、越界提及与分支外删除都被发现', () => {
    expect(
      importViolations([
        { rel: 'publish/publisher.ts', text: "import { runPurge } from '../remote/purge.js';" },
        {
          rel: 'remote/orchestrate.ts',
          text: "import { createSshPurgePort } from './ssh-purge.js';",
        },
        {
          rel: 'cli/compose.ts',
          text: "import { createObjectPurgePort } from '../object/purge.js';",
        },
        { rel: 'remote/pull.ts', text: "import { cmdRemotePurge } from '../cli/remote-purge.js';" },
      ]),
    ).toHaveLength(4);
    // 允许名单里的引用放行
    expect(
      importViolations([
        { rel: 'cli/remote-purge.ts', text: "import { runPurge } from '../remote/purge.js';" },
        { rel: 'object/purge.ts', text: "import type { PurgePort } from '../remote/purge.js';" },
      ]),
    ).toEqual([]);
    expect(
      mentionViolations(
        [{ rel: 'object/publish-target.ts', text: 'const s: ObjectPurgeStore = x;' }],
        /\bObject(Auth)?PurgeStore\b/,
        ['object/port.ts', 'object/purge.ts'],
      ),
    ).toEqual(['object/publish-target.ts']);
    // 注释里的提及不算
    expect(
      mentionViolations(
        [{ rel: 'remote/pull.ts', text: "// 'purge_delete' 只在清除路径\nconst a = 1;" }],
        /'purge_delete'/,
        [],
      ),
    ).toEqual([]);
    const twice = "case 'purge_delete': { removeTree(a); }\ncase 'x': { removeTree(b); }";
    expect(removeTreeViolations(twice)).toEqual(['calls=2']);
    const outside = "case 'commit': { removeTree(a); }\ncase 'purge_delete': { n++; }";
    expect(removeTreeViolations(outside)).toEqual(['outside_purge_delete']);
    expect(removeTreeViolations("case 'purge_delete': { removeTree(a); }")).toEqual([]);
  });
});
