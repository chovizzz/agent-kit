import ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';

export const PKG_ROOT = resolve(import.meta.dirname, '../..');
export const SRC_ROOT = join(PKG_ROOT, 'src');
export const REPO_ROOT = resolve(PKG_ROOT, '../..');

const SPEC_RE =
  /\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

/** 抽取一个源文件的全部模块说明符(静态 / 动态 import、export-from、require)。先去掉注释,避免注释里的示例触发。 */
export function importsOf(source: string): string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const out: string[] = [];
  for (const m of stripped.matchAll(SPEC_RE)) {
    const s = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (s !== undefined) out.push(s);
  }
  return out;
}

export function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listTs(p));
    else if (name.endsWith('.ts')) out.push(p);
  }
  return out.sort();
}

export function srcFiles(): Array<{ rel: string; text: string }> {
  return listTs(SRC_ROOT).map((p) => ({
    rel: relative(SRC_ROOT, p),
    text: readFileSync(p, 'utf8'),
  }));
}

const strip = (s: string): string => s.replace(/^node:/, '');
const FS_MODS = new Set(['fs', 'fs/promises']);
const NET_MODS = new Set([
  'net',
  'http',
  'https',
  'http2',
  'dns',
  'dns/promises',
  'tls',
  'dgram',
  'child_process',
  'worker_threads',
  'cluster',
  'vm',
]);

/**
 * KW2 裁定 3:断网 / 依赖闸的文件级窄例外(键 = 相对 src/ 的精确路径,子目录同名文件不继承)。
 * 禁止集不变,只放行这两个驱动文件各自需要的模块;任何新增条目都是对检查面的改动,须经验收逐条核。
 */
export const NET_ALLOW: Readonly<Record<string, readonly string[]>> = {
  'adapters/http-transport.ts': ['http', 'https'],
  'adapters/cli-runner.ts': ['child_process'],
  // KW5 S5.5-c1(CONTRACT §19.19):采集启动助手与它的启动方,各只放行 child_process
  'adapters/capture-spawn.ts': ['child_process'],
  'adapters/capture-helper.ts': ['child_process'],
  // KW6 6a3(CONTRACT §20.5):ssh 传输,只以参数数组启动 `ssh`(不经 shell)
  'remote/ssh-transport.ts': ['child_process'],
  // KW6 6b3(CONTRACT §20.6):对象存储的生产发送端,只放行 https(明文 http 不放行)
  'object/https-send.ts': ['https'],
};
const netAllowed = (rel: string, bare: string): boolean =>
  Object.prototype.hasOwnProperty.call(NET_ALLOW, rel) && (NET_ALLOW[rel] ?? []).includes(bare);

/**
 * `node:fs` 的文件级例外(键 = 相对 src/ 的精确路径;默认只有 `fs/node-fs.ts`)。KW5 S5.5-c1:
 *   adapters/capture-helper.ts  相对名创建需要 openSync / mkdirSync / chdir 后的同步系统调用(`FsPort` 不提供 openat 语义)
 *   adapters/fs-watch.ts        递归文件监视(`fs.watch`;`FsPort` 没有监视能力)
 *   adapters/capture-probe.ts   (S5.5-c2)探针入口:经被测的真实捕获路径写 stdout / stderr 与目录(同步系统调用)
 * 任何新增条目都是对检查面的改动,须经验收逐条核。
 */
export const FS_ALLOW: Readonly<Record<string, readonly string[]>> = {
  'adapters/capture-helper.ts': ['fs'],
  'adapters/fs-watch.ts': ['fs'],
  // KW5 S5.5-c2(CONTRACT §19.20):植入自测的探针入口——向 stdout / stderr 与 4 个目录写标记(writeSync / writeFileSync)
  'adapters/capture-probe.ts': ['fs'],
};
const fsAllowed = (rel: string, bare: string): boolean =>
  rel === 'fs/node-fs.ts' ||
  (Object.prototype.hasOwnProperty.call(FS_ALLOW, rel) &&
    (FS_ALLOW[rel] ?? []).includes('fs') &&
    bare === 'fs');

/** 断网源码断言(offline.test.ts):src/ 里引用网络 / 子进程模块的文件(扣除 NET_ALLOW 的精确例外)。 */
export function netImportHits(files: ReadonlyArray<{ rel: string; text: string }>): string[] {
  return files.flatMap((f) =>
    importsOf(f.text)
      .filter((s) => /^(node:)?(net|http|https|dns|child_process|tls|dgram)$/.test(s))
      .filter((s) => !netAllowed(f.rel, strip(s)))
      .map((s) => `${f.rel}: ${s}`),
  );
}

/** 违规说明符(§14.2)。`rel` 为相对 src/ 的路径。返回人读的违规描述列表。 */
export function violationsOf(rel: string, specs: readonly string[]): string[] {
  const top = rel.split('/')[0] ?? '';
  const v: string[] = [];
  for (const s of specs) {
    const bare = strip(s);
    if (NET_MODS.has(bare) && !netAllowed(rel, bare))
      v.push(`${rel}: 禁止 import ${s}(网络 / 子进程 / 线程)`);
    if (FS_MODS.has(bare) && !fsAllowed(rel, bare))
      v.push(`${rel}: node:fs 只允许 FsPort 的 Node 实现(fs/node-fs.ts)与 FS_ALLOW 的文件级例外`);
    if (['merge', 'render', 'chunk'].includes(top)) {
      if (/(^|\/)(budget|publish|adapters)(\/|$)/.test(s))
        v.push(`${rel}: ${top}/ 不得 import ${s}`);
    }
    if (['merge', 'render', 'chunk'].includes(top) && /(^|\/)fs\//.test(s))
      v.push(`${rel}: ${top}/ 不得 import fs/ 实现 ${s}`);
    if (top === 'merge' && /(^|\/)evidence\/(auth|issue|verifier)/.test(s))
      v.push(`${rel}: merge/ 只持 verify(类型),不得 import 签发实现 ${s}`);
    if (top === 'adapters' && /(^|\/)(budget|approval)(\/|$)/.test(s))
      v.push(`${rel}: adapters/ 不得 import ${s}`);
    // cache/(KW2 S2.4):只依赖端口、FsPort、纯函数与 model/extract 的解析器;不得碰适配器 / 预算 / 审批 / 组合根 / 流水线 / 发布 / 证据
    if (
      top === 'cache' &&
      (/(^|\/)(adapters|budget|approval|cli|pipeline|publish|evidence|source|merge|render|chunk|config|eval|candidates)(\/|$)/.test(
        s,
      ) ||
        // model/ 只放行解析器(model/extract);管线 / 判定 / 整理 / 预留等其余模块一律不得碰
        /(^|\/)model\/(?!extract(\.js)?$)/.test(s))
    )
      v.push(`${rel}: cache/ 不得 import ${s}`);
    // cache/ 对相对路径引用另做正向允许列表(拒绝名单挡不住 ../fs/node-fs.js 这类具体驱动):
    // 先按导入者目录解析并规范化,再判目标(`./../fs/node-fs.js`、`../cache/../fs/node-fs.js` 与 `../fs/node-fs.js` 同等对待)。
    // 允许:cache/ 自身、ports、util、fs/util、paths/guard、model/extract
    if (top === 'cache' && s.startsWith('.')) {
      const target = posix.normalize(posix.join(posix.dirname(rel), s));
      if (
        !/^(cache\/|ports\/|util\/|fs\/util(\.js)?$|paths\/guard(\.js)?$|model\/extract(\.js)?$)/.test(
          target,
        ) &&
        // 已被上面的拒绝名单报过的不重复计
        !/(^|\/)(adapters|budget|approval|cli|pipeline|publish|evidence|source|merge|render|chunk|config|eval|candidates|model)(\/|$)/.test(
          s,
        )
      )
        v.push(
          `${rel}: cache/ 只可引 ports / util / fs/util / paths/guard / model/extract,不得 import ${s}(解析为 ${target})`,
        );
    }
    // publish/ 只依赖 FsPort / 端口 / 渲染产物类型 / 预算的类型(verdict 与 closeBuild 以窄端口注入);不得碰模型、审批、证据、合并、流水线、cli
    if (top === 'publish') {
      if (
        /(^|\/)(adapters|approval|model|evidence|merge|chunk|pipeline|cli|eval|candidates)(\/|$)/.test(
          s,
        )
      )
        v.push(`${rel}: publish/ 不得 import ${s}`);
      // KW6 6a1:发布层不引任何远端后端实现(端口在 ports/remote,实现由组装处注入)
      if (/(^|\/)(remote|object)\//.test(s)) v.push(`${rel}: publish/ 不得 import 后端实现 ${s}`);
      if (/(^|\/)budget\/(?!types(\.js)?$)/.test(s))
        v.push(`${rel}: publish/ 只可 import budget/types(窄端口注入),不得 import ${s}`);
    }
    // pipeline/ 只编排端口与纯函数:不得 import cli(组合根在它之上)、具体适配器与 fs 驱动
    if (top === 'pipeline' && /(^|\/)(cli|adapters)(\/|$)|(^|\/)fs\/(node-fs|recording-fs)/.test(s))
      v.push(`${rel}: pipeline/ 不得 import ${s}`);
    // eval/ 只经 ReleaseReader 读 wiki:不得 import cli / pipeline / publish 实现 / 预算 / 适配器
    if (
      top === 'eval' &&
      /(^|\/)(cli|pipeline|budget|adapters|approval|model|publish\/(publisher|store|commit|recover|journal|tmp|state))(\/|$|\.)/.test(
        s,
      )
    )
      v.push(`${rel}: eval/ 不得 import ${s}`);
    // mcp/(KW3):纯协议与校验逻辑,零运行时依赖——只可相对引用 mcp/ 自身、ports/、util/、render/types、publish/types;
    // 任何 node: 内置模块与包说明符一律不得出现;相对路径先按导入者目录规范化再判(`./../fs/node-fs.js` 之类绕写同样拒)
    if (top === 'mcp') {
      if (!s.startsWith('.')) v.push(`${rel}: mcp/ 不得 import 内置模块或包 ${s}`);
      else {
        const target = posix.normalize(posix.join(posix.dirname(rel), s));
        if (!/^(mcp\/|ports\/|util\/|render\/types(\.js)?$|publish\/types(\.js)?$)/.test(target))
          v.push(
            `${rel}: mcp/ 只可引 mcp / ports / util / render/types / publish/types,不得 import ${s}`,
          );
      }
    }
  }
  return v;
}

/**
 * kw 源码对主包的单向隔离判定(纯函数,供隔离测试与它的负例共用):
 * 不得出现 agent-kit 字样;相对 import 解析后必须仍落在 kw 的 src/ 内。
 */
export function isolationViolationsOf(file: string, text: string): string[] {
  const code = text.replace(/\/\/.*$/gm, '');
  const v: string[] = [];
  if (/agent-kit/.test(code)) v.push(`${file}: names agent-kit`);
  // 静态 / 动态 import、副作用 import、export-from、require 一并核对(与依赖闸共用 importsOf)
  for (const spec of importsOf(text)) {
    if (!spec.startsWith('.')) continue;
    const target = resolve(dirname(file), spec);
    if (!target.startsWith(SRC_ROOT + sep)) v.push(`${file} -> ${spec}`);
  }
  return v;
}

const printer = ts.createPrinter({ removeComments: true });
const printed = new Map<string, string>();
/** 去注释:按语法解析后重印,字符串与正则字面量里的 `//` 不会把后面的代码一起吃掉。 */
export function codeOf(text: string): string {
  let out = printed.get(text);
  if (out === undefined) {
    out = printer.printFile(ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest));
    printed.set(text, out);
  }
  return out;
}
