/**
 * 错误出口的唯一渲染点(CONTRACT §19.26-ep):`error: <code> <detail>`,detail 里不出现绝对路径。
 * 真语料运行的 stderr 要过收尾泄漏扫描(§19.6),带本机目录名会把一次只是执行失败的运行判成命中。
 * 只在这里改渲染;`KwError.detail` 本身不动(进程内仍按原值分支)。
 */
import { canonicalJson } from '../util/hash.js';

/** 本次运行已知的目录;缺哪个就少认哪一类(退回 `<path>`),不影响「不输出绝对路径」。 */
export type ErrorRoots = {
  readonly dataDir?: string;
  readonly storeRoot?: string;
  readonly sourceRoots?: readonly string[];
  readonly toolRepoRoot?: string;
  readonly cwd?: string;
  readonly homeDir?: string;
};

/**
 * 绝对路径(含 `~/`)的起点。前一个字符是 ASCII 字母 / 数字 / `_` 时视为相对路径的内部分隔;
 * 其余一律按起点算(含中文等非 ASCII 字符之后:宁可多遮,不猜)。
 * `.` 不在放行之列:配置校验把未知键名接在 `.` 后面(`<位置>.<键>`),键名可以是一条绝对路径。
 */
// MUTATION-ANCHOR: M-ERRLINE-DOT
const PATH_START = /(?<![A-Za-z0-9_])~?\/(?=[\s\S])/;
const MAX_DEPTH = 8;

const trimEnd = (p: string): string => p.replace(/(?<=.)\/+$/, '');
const within = (p: string, base: string): boolean => p === base || p.startsWith(`${base}/`);
const usable = (p: string | undefined): p is string => p !== undefined && trimEnd(p).length > 1;

/** 归类结果:整段换成一个标签;或(data_dir 之下)换掉前缀,尾部还要继续归类。 */
type Placed = string | { readonly head: string; readonly tail: string };

/** `rest` = 从路径起点到串尾(路径可含空格与引号,结尾无从判断,整段一起换掉)。 */
function placeOf(rest: string, roots: ErrorRoots): Placed {
  if (rest.startsWith('~')) return '<home>';
  const D = usable(roots.dataDir) ? trimEnd(roots.dataDir) : null;
  const S = usable(roots.storeRoot) ? trimEnd(roots.storeRoot) : null;
  if (D !== null && within(rest, D)) {
    const tail = rest.slice(D.length + 1);
    // 只有 data_dir 之下给相对部分;带 `..` 的尾部能指回树外,只给类别
    // MUTATION-ANCHOR: M-ERRLINE-DOTDOT
    if (tail === '' || (tail.includes('..') && tail.split('/').includes('..'))) return '<data_dir>';
    // MUTATION-ANCHOR: M-ERRLINE-TAIL(尾部不再过一遍 -> 尾部里的第二条绝对路径原样输出)
    return { head: '<data_dir>/', tail };
  }
  if (S !== null && within(rest, S)) return '<storage_root>';
  // data_dir / 存放目录的祖先(如 ancestor_writable):给出向上几层
  const exact = trimEnd(rest);
  for (const [label, base] of [
    ['data_dir', D],
    ['storage_root', S],
  ] as const) {
    if (base !== null && base.startsWith(`${exact}/`))
      return `<${label}_ancestor:${base.slice(exact.length + 1).split('/').length}>`;
  }
  let best: { label: string; len: number } | null = null;
  for (const [label, raw] of [
    ...(roots.sourceRoots ?? []).map((r) => ['<source_root>', r] as const),
    ['<tool_repo>', roots.toolRepoRoot] as const,
    // 同长时靠前者胜:cwd 恰为家目录时记 <home>
    ['<home>', roots.homeDir] as const,
    ['<cwd>', roots.cwd] as const,
  ]) {
    if (!usable(raw)) continue;
    const base = trimEnd(raw);
    if (within(rest, base) && (best === null || base.length > best.len))
      best = { label, len: base.length };
  }
  return best?.label ?? '<path>';
}

/** 循环而非递归:尾部里路径重复极多时也不爆栈(爆栈会让整份 detail 丢成 `{}`)。 */
function scrub(text: string, roots: ErrorRoots): string {
  let done = '';
  let rest = text;
  for (;;) {
    const m = PATH_START.exec(rest);
    if (m === null) return done + rest;
    done += rest.slice(0, m.index);
    const placed = placeOf(rest.slice(m.index), roots);
    if (typeof placed === 'string') return done + placed;
    done += placed.head;
    rest = placed.tail;
  }
}

/** 任意值 -> 可序列化且不含绝对路径的值:所有字符串叶子与键名无条件过 `scrub`,不按键名放行。 */
function redact(v: unknown, roots: ErrorRoots, depth: number): unknown {
  // MUTATION-ANCHOR: M-ERRLINE-SCRUB
  if (typeof v === 'string') return scrub(v, roots);
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'object' || depth >= MAX_DEPTH) return '<omitted>';
  if (Array.isArray(v)) return v.map((x) => redact(x, roots, depth + 1));
  // MUTATION-ANCHOR: M-ERRLINE-KEYS
  // 值为 undefined 的键照 canonicalJson 的口径丢掉,不冒出多余字段
  const entries = Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .map(([k, x]) => ({ k, name: scrub(k, roots), x }));
  // 改过名的键可能撞到一起:没改名的先占位,后来者加序号,一个字段都不丢
  const taken = new Set(entries.filter((e) => e.name === e.k).map((e) => e.k));
  return Object.fromEntries(
    entries.map(({ k, name, x }) => {
      let free = name;
      if (name !== k) {
        for (let i = 2; taken.has(free); i++) free = `${name}#${i}`;
        taken.add(free);
      }
      return [free, redact(x, roots, depth + 1)];
    }),
  );
}

export function errorLine(
  e: { readonly code: string; readonly detail: unknown },
  roots: ErrorRoots = {},
): string {
  let detail: string;
  try {
    detail = canonicalJson(redact(e.detail, roots, 0));
  } catch {
    detail = '{}';
  }
  return `error: ${e.code} ${detail}\n`;
}

/** 进程级兜底要用到的最小面(`process` 满足它)。 */
export type CrashHost = {
  on(event: 'uncaughtException' | 'unhandledRejection', fn: () => void): unknown;
  stderr: { write(text: string): unknown };
  exit(code: number): unknown;
};

/** 漏网异常不交给 Node 缺省打印(message / stack 带安装目录与数据目录的绝对路径):只出固定一行。 */
export function installCrashGuard(p: CrashHost): void {
  const die = (): void => {
    try {
      p.stderr.write(errorLine({ code: 'E_INTERNAL', detail: {} }));
    } finally {
      // 写不出去也要退出,不能把异常交回 Node 缺省打印
      p.exit(1);
    }
  };
  // MUTATION-ANCHOR: M-ERRLINE-CRASH
  p.on('uncaughtException', die);
  p.on('unhandledRejection', die);
}
