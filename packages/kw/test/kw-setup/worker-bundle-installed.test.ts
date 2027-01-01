/**
 * KW7 7f(CONTRACT §21.13):npm 安装的 kw 能找到包里带的查询 Worker 部署包,`setup cloudflare` 不报
 * `worker_bundle_missing`。包里的文件清单取打包门禁的期望集合(门禁对真实 tgz 逐项核它),内容由 typescript
 * 现编,放进内存里的安装布局 `<前缀>/node_modules/@chovizzz/kw/`;读取走生产端口 `cloudflarePortsOf`。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { WORKER_DIST, expectedSets } from '../../scripts/lib/pack-gate.mjs';
import { TRACKED_DIRS } from '../../scripts/lib/pack-cli.mjs';
import { moduleSpecifiers } from '../../scripts/lib/pack-imports.mjs';
import type { CliHost } from '../../src/cli/host.js';
import { cloudflarePortsOf } from '../../src/cli/setup.js';
import { packageRootOf } from '../../src/paths/guard.js';
import { WORKER_BUNDLE_DIR } from '../../src/setup/worker-bundle.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { MemFs } from '../helpers/mem-fs.js';
import { WORKER_CLOSURE } from '../worker/closure.js';

const read = (rel: string): string => readFileSync(join(PKG_ROOT, rel), 'utf8');
const INSTALLED = '/prefix/lib/node_modules/@chovizzz/kw';

/** `dir`(相对包目录)下的全部文件,相对路径用 `/`。 */
const listFiles = (dir: string): string[] =>
  readdirSync(join(PKG_ROOT, dir), { withFileTypes: true }).flatMap((n) =>
    n.isDirectory() ? listFiles(`${dir}/${n.name}`) : [`${dir}/${n.name}`],
  );

/** tgz 里 `dist-worker/` 下应有的文件(与打包门禁同一份推导;文件清单从磁盘走,不起 git)。 */
function packedWorkerFiles(): string[] {
  const tracked = TRACKED_DIRS.flatMap(listFiles);
  const e = expectedSets({
    tracked,
    buildConfig: JSON.parse(read('tsconfig.build.json')) as unknown,
    workerConfig: JSON.parse(read('tsconfig.worker.json')) as unknown,
    readSource: read,
    parseImports: moduleSpecifiers,
  });
  return [...e.worker].sort();
}

function installed(files: readonly string[]): MemFs {
  const mem = new MemFs(1000);
  for (const rel of files) {
    const source = `${rel.slice(`${WORKER_DIST}/`.length, -'.js'.length)}.ts`;
    const out = `${INSTALLED}/${rel}`;
    mem.mkdirp(dirname(out));
    mem.writeFile(
      out,
      ts.transpileModule(read(source), {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2023,
          verbatimModuleSyntax: true,
          removeComments: true,
        },
      }).outputText,
    );
  }
  return mem;
}

/** 入口在 `<包>/dist/cli/bin.js`;包目录用进程装配(`cli/bin.ts`)同一个推导函数。 */
const hostAt = (mem: MemFs): CliHost => {
  const pkgRoot = packageRootOf(`${INSTALLED}/dist/cli/bin.js`);
  return {
    fs: mem,
    homeDir: '/home/member',
    workerBundleDir: join(pkgRoot, WORKER_BUNDLE_DIR),
  } as unknown as CliHost;
};

describe('M-DIST-WORKER-DIR:安装形态下 setup 找得到包里带的部署包', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-WORKER-DIR
  it('目录名只有一个来源:常量、编译产物目录、门禁、发布清单、进程装配一致', () => {
    const cfg = JSON.parse(read('tsconfig.worker.json')) as {
      compilerOptions: { outDir: string };
    };
    const pkg = JSON.parse(read('package.json')) as { files: string[] };
    expect(WORKER_BUNDLE_DIR).toBe(cfg.compilerOptions.outDir);
    expect(WORKER_BUNDLE_DIR).toBe(WORKER_DIST);
    expect(pkg.files).toContain(`${WORKER_BUNDLE_DIR}/`);
    expect(read('src/cli/bin.ts')).toContain('workerBundleDir: join(pkgRoot, WORKER_BUNDLE_DIR),');
    expect(read('src/cli/bin.ts')).toContain(
      'const pkgRoot = packageRootOf(fileURLToPath(import.meta.url));',
    );
    expect(packageRootOf(`${INSTALLED}/dist/cli/bin.js`)).toBe(INSTALLED);
  });

  it('包里的部署包经生产端口读出:闭包完整,不是 worker_bundle_missing', async () => {
    const b = await cloudflarePortsOf(hostAt(installed(packedWorkerFiles()))).workerBundle();
    expect(b).not.toBeNull();
    expect(b?.main).toBe('worker/index.js');
    expect(b?.modules.map((m) => m.name)).toEqual(
      WORKER_CLOSURE.map((f) => f.replace(/\.ts$/, '.js')).sort(),
    );
  });

  it('负例:包里不带部署包 -> null(即 worker_bundle_missing);缺一个依赖模块 -> 拒', async () => {
    expect(await cloudflarePortsOf(hostAt(new MemFs(1000))).workerBundle()).toBeNull();
    const files = packedWorkerFiles().filter((f) => f !== `${WORKER_DIST}/worker/auth.js`);
    await expect(cloudflarePortsOf(hostAt(installed(files))).workerBundle()).rejects.toThrow(
      'worker_bundle_incomplete',
    );
  });
});
