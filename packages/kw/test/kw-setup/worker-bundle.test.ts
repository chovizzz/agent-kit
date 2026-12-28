/**
 * KW6 6b3-5 Worker 打包产物(`setup/worker-bundle.ts` 与生产读取口 `cli/setup.ts` 的 `workerBundleFrom`):
 * 从入口按值导入收集闭包,与 Worker 依赖闸的冻结清单同一口径;缺失、越界、包说明符、动态导入、编码、上限一律拒。
 * 真产物用 `typescript.transpileModule` 按构建同一组语义选项(`verbatimModuleSyntax`、去注释)现编,不依赖 `dist-worker/`。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { workerBundleFrom } from '../../src/cli/setup.js';
import {
  BUNDLE_LIMITS,
  WORKER_COMPAT,
  WORKER_MAIN,
  WorkerBundleError,
  collectWorkerBundle,
  moduleSpecifiers,
  resolveModule,
} from '../../src/setup/worker-bundle.js';
import type { ModuleRead } from '../../src/setup/worker-bundle.js';
import { utf8 } from '../../src/util/hash.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { MemFs } from '../helpers/mem-fs.js';
import { holds } from '../helpers/prop.js';
import { WORKER_CLOSURE } from '../worker/closure.js';

const ROOT = '/pkg/dist-worker';

/** 与 `tsconfig.worker.json` 同一组影响导入形态的选项。 */
function transpile(rel: string): string {
  return ts.transpileModule(readFileSync(join(PKG_ROOT, rel), 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
      verbatimModuleSyntax: true,
      removeComments: true,
    },
  }).outputText;
}

/** 内存文件系统里放一份由真源码现编的产物(闭包里的全部模块,外加一个不在闭包里的旁路文件)。 */
function realTree(): MemFs {
  const mem = new MemFs(1000);
  for (const rel of WORKER_CLOSURE) {
    const out = `${ROOT}/${rel.replace(/\.ts$/, '.js')}`;
    mem.mkdirp(out.slice(0, out.lastIndexOf('/')));
    mem.writeFile(out, transpile(rel));
  }
  mem.mkdirp(`${ROOT}/src/cli`);
  mem.writeFile(`${ROOT}/src/cli/bin.js`, 'export {};\n');
  return mem;
}

/** 虚拟模块表上的读取口(计数每个名字的读取次数)。 */
function table(files: Record<string, string | Uint8Array>): { read: ModuleRead; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    read: async (name) => {
      reads.push(name);
      const v = files[name];
      return v === undefined ? null : typeof v === 'string' ? utf8(v) : v;
    },
  };
}

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof WorkerBundleError ? e.reason : `other:${String(e)}`;
  }
}

describe('Worker 打包产物(6b3-5)', () => {
  it('真产物:模块集合 = Worker 依赖闸的冻结清单(.ts -> .js),入口与兼容开关固定,按名排序,字节原样', async () => {
    const mem = realTree();
    const b = await workerBundleFrom(mem, ROOT)();
    expect(b).not.toBeNull();
    const names = (b?.modules ?? []).map((m) => m.name);
    expect(names).toEqual(WORKER_CLOSURE.map((r) => r.replace(/\.ts$/, '.js')));
    expect(names).not.toContain('src/cli/bin.js');
    expect(b?.main).toBe(WORKER_MAIN);
    expect([b?.compatibilityDate, b?.compatibilityFlags]).toEqual([
      WORKER_COMPAT.date,
      ['nodejs_compat'],
    ]);
    for (const m of b?.modules ?? [])
      expect(new TextDecoder().decode(m.bytes), m.name).toBe(
        transpile(m.name.replace(/\.js$/, '.ts')),
      );
    // 产物里唯一的包说明符
    const pkgs = new Set(
      (b?.modules ?? []).flatMap((m) =>
        moduleSpecifiers(new TextDecoder().decode(m.bytes)).filter((s) => !s.startsWith('.')),
      ),
    );
    expect([...pkgs]).toEqual(['node:crypto']);
  });

  it('没有产物目录或入口不存在 -> null(worker_bundle_missing)', async () => {
    expect(await workerBundleFrom(new MemFs(1000), undefined)()).toBeNull();
    expect(await workerBundleFrom(new MemFs(1000), ROOT)()).toBeNull();
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-CF-BUNDLE-CLOSURE
  it('闭包里的模块缺失 -> incomplete(不跳过)', async () => {
    const mem = realTree();
    mem.removeTree(`${ROOT}/src/object/sigv4.js`);
    expect(await reason(workerBundleFrom(mem, ROOT)())).toBe('incomplete');
    const t = table({ [WORKER_MAIN]: "import { a } from './x.js';\n" });
    expect(await reason(collectWorkerBundle(t.read))).toBe('incomplete');
  });

  it.each([
    ['模块名带大写', "import { a } from './X.js';\n", 'module_name'],
    ['不是 .js', "import { a } from './x.mjs';\n", 'module_name'],
    ['越出产物根', "import { a } from '../../x.js';\n", 'outside_root'],
    ['产物根之外的目录', "import { a } from '../lib/x.js';\n", 'module_name'],
    ['包说明符不是 node:crypto', "import fs from 'node:fs';\n", 'package'],
    ['裸包', "export { x } from 'yaml';\n", 'package'],
    ['动态导入', "export const m = () => import('./x.js');\n", 'dynamic_import'],
    ['require', "const r = require('./x.js');\n", 'dynamic_import'],
    ['副作用导入也跟', "import './missing.js';\n", 'incomplete'],
    ['带引号的导入名', 'import { "a-b" as x } from \'./x.js\';\n', 'quoted_name'],
    ['带引号的导出名', "export { a as 'b' } from 'node:fs';\n", 'quoted_name'],
    ['缺省导入后带引号的名字', 'import d, {"a" as b} from \'./x.js\';\n', 'quoted_name'],
    ['带引号的命名空间名', 'export * as "x" from \'./x.js\';\n', 'quoted_name'],
    ['本地导出的带引号名', 'const a = 1;\nexport{a as"b"};\n', 'quoted_name'],
  ])('入口%s -> %s', async (_n, text, want) => {
    expect(await reason(collectWorkerBundle(table({ [WORKER_MAIN]: text }).read))).toBe(want);
  });

  it('不是合法 UTF-8 -> encoding;读失败 -> unreadable;链接与超限的模块被读取口拒', async () => {
    expect(
      await reason(collectWorkerBundle(table({ [WORKER_MAIN]: new Uint8Array([0xff]) }).read)),
    ).toBe('encoding');
    expect(
      await reason(
        collectWorkerBundle(async () => {
          throw new Error('disk');
        }),
      ),
    ).toBe('unreadable');
    const mem = realTree();
    mem.removeTree(`${ROOT}/src/util/hash.js`);
    mem.symlink(`${ROOT}/src/util/endpoint.js`, `${ROOT}/src/util/hash.js`);
    expect(await reason(workerBundleFrom(mem, ROOT)())).toBe('unreadable');
    const big = realTree();
    big.overwrite(`${ROOT}/src/util/hash.js`, 'x'.repeat(BUNDLE_LIMITS.moduleBytes + 1));
    expect(await reason(workerBundleFrom(big, ROOT)())).toBe('too_large');
  });

  it('模块数与总字节上限', async () => {
    const many: Record<string, string> = {};
    const n = BUNDLE_LIMITS.modules;
    many[WORKER_MAIN] = Array.from({ length: n }, (_v, i) => `import './m${i}.js';`).join('\n');
    for (let i = 0; i < n; i++) many[`worker/m${i}.js`] = 'export {};\n';
    expect(await reason(collectWorkerBundle(table(many).read))).toBe('too_large');
    delete many[`worker/m${n - 1}.js`];
    many[WORKER_MAIN] = Array.from({ length: n - 1 }, (_v, i) => `import './m${i}.js';`).join('\n');
    expect(await reason(collectWorkerBundle(table(many).read))).toBe('ok');

    const chunk = 'x'.repeat(BUNDLE_LIMITS.moduleBytes - 8);
    const heavy: Record<string, string> = {
      [WORKER_MAIN]: "import './a.js';\nimport './b.js';\nimport './c.js';\n",
      'worker/a.js': chunk,
      'worker/b.js': chunk,
      'worker/c.js': chunk,
    };
    expect(await reason(collectWorkerBundle(table(heavy).read))).toBe('too_large');
  });

  // MUTATION-ANCHOR(测试侧): M-WK-BUNDLE-QUOTED-NAME
  it('带引号的值不算带引号的名字:缺省导出对象、常量与花括号导出照常放行', () => {
    expect(
      moduleSpecifiers(
        "import { a } from './a.js';\nexport default { k: 'v' };\nexport const o = { k: \"v\" };\nexport { a };\n",
      ),
    ).toEqual(['./a.js']);
  });

  it('相对说明符解析', () => {
    expect(resolveModule('worker/index.js', '../src/mcp/limits.js')).toBe('src/mcp/limits.js');
    expect(resolveModule('src/mcp/tools.js', './ids.js')).toBe('src/mcp/ids.js');
    expect(resolveModule('worker/index.js', '../../x.js')).toBeNull();
    expect(resolveModule('worker/index.js', './a/../b.js')).toBe('worker/b.js');
  });

  it('属性:任意模块图,结果 = 入口的可达集(按名排序),每个模块至多读一次,与说明符的书写次序无关', async () => {
    const ids = fc.integer({ min: 0, max: 7 });
    await holds(
      fc.asyncProperty(
        fc.array(fc.array(ids, { maxLength: 4 }), { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        async (edges, reverse) => {
          const name = (i: number): string => (i === 0 ? WORKER_MAIN : `src/m${i}.js`);
          const spec = (from: number, to: number): string =>
            from === 0
              ? to === 0
                ? './index.js'
                : `../src/m${to}.js`
              : to === 0
                ? '../worker/index.js'
                : `./m${to}.js`;
          const files: Record<string, string> = {};
          edges.forEach((outs, i) => {
            const list = reverse ? [...outs].reverse() : outs;
            files[name(i)] = list
              .filter((t) => t < edges.length)
              .map((t) => `import { v${t} } from '${spec(i, t)}';`)
              .join('\n');
          });
          // 可达集(参照实现)
          const seen = new Set<number>([0]);
          const todo = [0];
          while (todo.length > 0) {
            const i = todo.pop() as number;
            for (const t of edges[i] ?? [])
              if (t < edges.length && !seen.has(t)) {
                seen.add(t);
                todo.push(t);
              }
          }
          const t = table(files);
          const b = await collectWorkerBundle(t.read);
          const want = [...seen].map(name).sort();
          expect(b?.modules.map((m) => m.name)).toEqual(want);
          expect(new Set(t.reads).size).toBe(t.reads.length);
        },
      ),
    );
  });
});
