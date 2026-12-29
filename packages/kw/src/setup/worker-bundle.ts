/**
 * 查询 Worker 的打包产物(KW6 6b3-5;§20.21 第 5 条「Worker 的打包产物随 6b3-5 交付」)。
 *
 * 产物由 `tsconfig.worker.json` 编译(`pnpm run build:worker`,输出在包目录的 `dist-worker/`,随 npm 包发布,§21.13):目录里
 * `worker/` 与 `src/` 保持源码的相对布局,ES 模块原样上传,模块名就是相对产物根的路径(入口 `worker/index.js`),
 * 平台按模块名解析相对导入。本文件只从入口出发按**值导入**收集传递闭包(与 `test/worker/deps.test.ts` 的冻结
 * 清单同一口径),不引内置模块,读文件经注入的读取口。
 *
 * 不变量(失败时的行为):
 *  - 入口不存在 -> null(未构建;`cloudflare.worker` 报 `worker_bundle_missing`)。
 *  - 闭包里的模块缺失、模块名不合文法(只许 `worker/` 与 `src/` 之下的小写路径,无 `.` / `..` 段)、相对导入越出产物根、
 *    包说明符不是 `node:crypto`、有动态导入或 `require`、导入 / 导出名带引号、不是合法 UTF-8、模块数或字节数超上限 -> `WorkerBundleError`
 *    (封闭枚举;不带文件内容)。不跳过、不猜(M-SETUP-CF-BUNDLE-CLOSURE)。
 *  - 结果按模块名排序,与读取次序无关;同一份产物得到同一个部署摘要。
 */

/** Worker 的打包产物:ES 模块(`main` 是入口)、兼容日期与开关。 */
export type WorkerBundle = {
  readonly main: string;
  readonly modules: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
};

/**
 * 产物目录名(相对包目录)。与 `tsconfig.worker.json` 的 `outDir`、`package.json` 的 `files` 是同一个名字
 * (§21.13);进程装配(`cli/bin.ts`)只从这里取。
 */
// MUTATION-ANCHOR: M-DIST-WORKER-DIR
export const WORKER_BUNDLE_DIR = 'dist-worker';
/** 入口模块名(相对产物根)。 */
export const WORKER_MAIN = 'worker/index.js';
/**
 * 兼容日期与开关:`node:crypto`(签名与摘要)要 Node 兼容层。日期固定,升级运行时语义须显式改这里并重新部署
 * (部署摘要覆盖它)。
 */
export const WORKER_COMPAT = Object.freeze({
  date: '2025-09-01',
  flags: Object.freeze(['nodejs_compat']) as readonly string[],
});
/** 闭包上限:模块数、单模块字节、总字节(平台对脚本大小有上限,超了上传也会被拒)。 */
export const BUNDLE_LIMITS = Object.freeze({
  modules: 64,
  moduleBytes: 1024 * 1024,
  totalBytes: 3 * 1024 * 1024,
});
/** 闭包里唯一允许的包说明符(与 Worker 依赖闸同一份)。 */
export const BUNDLE_PACKAGES: ReadonlySet<string> = new Set(['node:crypto']);

/** 模块名:`worker/` 或 `src/` 之下的小写路径,目录段不含点,末段以 `.js` 结尾。 */
const MODULE_NAME =
  /^(?:worker|src)\/(?:[a-z0-9][a-z0-9_-]*\/){0,6}[a-z0-9][a-z0-9_.-]{0,100}\.js$/;
/** 静态导入 / 导出转出(`import … from` / `export … from`)与纯副作用导入。 */
const STATIC_FROM = /\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g;
const SIDE_EFFECT = /\bimport\s*['"]([^'"]+)['"]/g;
/** 动态导入与 `require`:产物里不该有,有即拒(打包闭包看不全)。 */
const DYNAMIC = /\bimport\s*\(|\brequire\s*\(/;
/** 带引号的导入 / 导出名(`{ "a-b" as x }`、`* as "x"`):上面两条扫描看不全,有即拒。 */
const QUOTED_NAME =
  /\b(?:import|export)\b\s*(?:[^\s,{}()'"`;=*]+\s*,\s*)?(?:\{[^{}]*?['"]|\*\s*as\s*['"])/;

export class WorkerBundleError extends Error {
  constructor(
    readonly reason:
      | 'incomplete'
      | 'module_name'
      | 'outside_root'
      | 'package'
      | 'dynamic_import'
      | 'quoted_name'
      | 'encoding'
      | 'too_large'
      | 'unreadable',
  ) {
    super(`worker_bundle_${reason}`);
    this.name = 'WorkerBundleError';
  }
}

/** 读一个模块的字节(名字已核文法);不存在 -> null。别的读失败按原样抛(由调用方归为 `unreadable`)。 */
export type ModuleRead = (name: string) => Promise<Uint8Array | null>;

/** 相对说明符 -> 模块名(相对 `from` 所在目录)。越出产物根 -> null。 */
export function resolveModule(from: string, spec: string): string | null {
  const parts = from.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length === 0 ? null : parts.join('/');
}

/** 一个模块的值导入说明符(产物已去注释;类型导入在编译时已擦掉)。有动态导入或带引号的名字 -> 抛。 */
export function moduleSpecifiers(text: string): string[] {
  // MUTATION-ANCHOR: M-SETUP-CF-BUNDLE-DYNAMIC
  if (DYNAMIC.test(text)) throw new WorkerBundleError('dynamic_import');
  // MUTATION-ANCHOR: M-WK-BUNDLE-QUOTED-NAME
  if (QUOTED_NAME.test(text)) throw new WorkerBundleError('quoted_name');
  const out: string[] = [];
  for (const m of text.matchAll(STATIC_FROM)) out.push(m[1] as string);
  for (const m of text.matchAll(SIDE_EFFECT)) out.push(m[1] as string);
  return out;
}

/**
 * 从入口收集打包产物。入口不存在 -> null;其余不合即抛 `WorkerBundleError`(见文件头)。
 */
export async function collectWorkerBundle(read: ModuleRead): Promise<WorkerBundle | null> {
  const load = async (name: string): Promise<Uint8Array | null> => {
    try {
      return await read(name);
    } catch (e) {
      if (e instanceof WorkerBundleError) throw e;
      throw new WorkerBundleError('unreadable');
    }
  };
  const entry = await load(WORKER_MAIN);
  if (entry === null) return null;
  const seen = new Map<string, Uint8Array>();
  const queue: Array<[string, Uint8Array | null]> = [[WORKER_MAIN, entry]];
  let total = 0;
  const dec = new TextDecoder('utf-8', { fatal: true });
  while (queue.length > 0) {
    const [name, given] = queue.shift() as [string, Uint8Array | null];
    if (seen.has(name)) continue;
    // MUTATION-ANCHOR: M-SETUP-CF-BUNDLE-NAME
    if (!MODULE_NAME.test(name)) throw new WorkerBundleError('module_name');
    const bytes = given ?? (await load(name));
    // MUTATION-ANCHOR: M-SETUP-CF-BUNDLE-CLOSURE
    if (bytes === null) throw new WorkerBundleError('incomplete');
    total += bytes.length;
    if (
      bytes.length > BUNDLE_LIMITS.moduleBytes ||
      total > BUNDLE_LIMITS.totalBytes ||
      seen.size + 1 > BUNDLE_LIMITS.modules
    )
      throw new WorkerBundleError('too_large');
    seen.set(name, bytes);
    let text: string;
    try {
      text = dec.decode(bytes);
    } catch {
      throw new WorkerBundleError('encoding');
    }
    for (const spec of moduleSpecifiers(text)) {
      if (!spec.startsWith('.')) {
        // MUTATION-ANCHOR: M-SETUP-CF-BUNDLE-PACKAGES
        if (!BUNDLE_PACKAGES.has(spec)) throw new WorkerBundleError('package');
        continue;
      }
      const next = resolveModule(name, spec);
      if (next === null) throw new WorkerBundleError('outside_root');
      if (!seen.has(next)) queue.push([next, null]);
    }
  }
  const modules = [...seen.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, bytes]) => Object.freeze({ name, bytes }));
  return Object.freeze({
    main: WORKER_MAIN,
    modules: Object.freeze(modules),
    compatibilityDate: WORKER_COMPAT.date,
    compatibilityFlags: WORKER_COMPAT.flags,
  });
}
