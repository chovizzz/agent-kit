/**
 * D3-nf(W0-50 占位):近似指纹的**合成语料生成器**与**阈值选取规则**。纯函数、确定性(种子化 PRNG,不读时钟 / 随机数 / 环境),**不含任何真实语料**;
 * 只在测试 / 语料工具模块里,不在生产 import 闭包内。经 `scripts/near-fp-synth.mjs` 以 Node 的 type stripping 直接加载,所以本文件只用可擦除的 TS 语法,
 * 运行时只 import `node:crypto`、`near-algo`(它也只依赖 `node:crypto`)与同目录的工具模块。**产物(jsonl)不提交进仓库**;测试进程内直接调用本模块。
 *
 * 语料单元(`SynthUnit`):候选原子正文(`do\nwhy\nverify`,与生产里被哈希的文本同形状)。来源 = 仓内 `rules/org/*.md` 与 `skills/<name>/SKILL.md` 的**正文**(去掉 frontmatter:
 * 含 owner 等个人信息)+ `near-fp-synth-units.ts` 的手写合成原子。含 `@` / 路径 / 链接 / 主机名词的单元在抽取时**丢弃并计数**(不是让扫描误红)。
 * 聚类(cluster)= 来源族:`rule` / `skill:<名>` / `synthetic:<topic>`。
 *
 * 正例(`label = match`;vetoed = 原子,candidate = 扰动后文本;扰动都在 `nearTokens` 的 token 层做,再以随机分隔符重组):
 *  承诺范围内(`IN_SCOPE_KINDS`,进阈值选取):
 *   - `case_punct_space`:大小写 / 标点 / 空白扰动(只在 token 边界与 CJK 字间插分隔符;token 序列不变 ⇒ 覆盖率恒 1);
 *   - `prefix_suffix`:前后缀扩写(token 序列包含原序列 ⇒ 覆盖率恒 1);
 *   - `template_fill`:≤ 3 个**连续**槽,槽位总量 ≤ 20% token,槽值取别的原子里同长的 token 段;
 *   - `delete_contiguous`:≤ 3 段**连续**删除,总量 ≤ 30% token(删减口径:连续段、按 token、总量 ≤ 30%)。
 *  承诺范围外(`OUT_OF_SCOPE_KINDS`,只报告覆盖率分布,**不得**当作承诺):
 *   - `delete_scattered`:散点删 30% token(3-shingle 下只剩约 1/3 的 shingle);
 *   - `synonym_substitute`:每个 token 以 35% 概率换成别的原子里的 token(「改写 / 同义替换」的代理)。
 * 负例(`label = nomatch`):`same_cluster`(同聚类不同原子)、`cross_cluster`(跨聚类)。
 * 用例 id 只含 kind 与序号,不含正文。
 *
 * 阈值选取规则(`chooseThreshold`,契约 W0-50 第 2 条):栅格 0.05;`fp(t)` = 负例在评估密钥集合内最坏密钥的误中数,`hit(t)` = **承诺范围内**正例的最坏密钥命中率;
 * `t_lo` = 最小的 t 使 `fp(t) = 0`;`t_hi` = 最大的 t 使 `hit(t) ≥ 0.95`;区间宽 `t_hi − t_lo ≥ 0.20` 才可冻结;冻结值 = 区间中点按 0.05 取整(两侧余量最大,不贴最差个例)。
 */
import {
  NEAR_MAX_INPUT_CHARS,
  nearCoverage,
  nearHashSet,
  nearShingles,
  nearSketch,
  nearTokens,
} from '../../src/rsi/personal/fp/near-algo.js';
import { createHash } from 'node:crypto';
import { CORPUS_KEYS, type CorpusCase } from './near-fp-corpus.js';
import { SYNTHETIC_ATOMS } from './near-fp-synth-units.js';

// ---------------------------------------------------------------------------
// 种子化 PRNG
// ---------------------------------------------------------------------------
export interface Rng {
  /** [0, 1) */
  next(): number;
  /** [0, n) 的整数;n ≥ 1 */
  int(n: number): number;
}

/** mulberry32:32 位状态,确定性、跨平台一致(只用整数运算 + `Math.imul`) */
export function makeRng(seed: number): Rng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n) => Math.floor(next() * n) };
}

// ---------------------------------------------------------------------------
// 单元抽取
// ---------------------------------------------------------------------------
export interface SynthUnit {
  /** 稳定 id(来源 + 序号;不含正文) */
  id: string;
  cluster: string;
  /** 来源文件(留一文件验证用):仓内相对路径,或 `synthetic` */
  source: string;
  text: string;
}

/** 单元最少 token 数(更短的原子草图太粗,统计不可靠;契约「已知局限」) */
export const MIN_UNIT_TOKENS = 30;
/** 原子体积上限(与 `kit.toml` 的 `atom_max_bytes` 同口径) */
export const MAX_UNIT_BYTES = 600;

/** 脱敏过滤:含这些的单元整条丢弃(个人数据 / 路径 / 链接 / 主机名词) */
const SENSITIVE: readonly RegExp[] = [/@/, /\/Users\//, /\/home\//, /:\/\//];
/**
 * 主机名词:只存小写整词的 sha256(公开仓库不写内部主机名明文)。判定与 `/\b(?:…)\b/i` 等价:
 * ASCII 词字符串(`\w` 的连续段)整段等于其中之一即命中。含 `localhost`(测试经它走同一路径)。
 */
const HOST_WORD_SHA256: ReadonlySet<string> = new Set([
  '63cd6b71b5385b2c539a6605082886def1b5214042bb50b66f48014e4b0dd2d0',
  'f0f668bf610e5cf9f11d2aa50f924ada10797100e8f05de085842ddb6370a867',
  '532f011ec89ff0e2e1be76953593b588d47e8a454d18f554e4f2ea6d89615a10',
  '09e28e9c5875ef3b2b7463e1c9adc3cefbd35af73283f9f9281dc9b8c48f9524',
  '06deac5b8d4a128e257bee1443a9ce063604e9ae63620479e7161fb01a668ac1',
  '49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763',
]);
const hasHostWord = (t: string): boolean =>
  (t.match(/\w+/g) ?? []).some((w) =>
    HOST_WORD_SHA256.has(createHash('sha256').update(w.toLowerCase()).digest('hex')),
  );
export const isSensitiveText = (t: string): boolean =>
  SENSITIVE.some((re) => re.test(t)) || hasHostWord(t);

const stripFrontmatter = (text: string): string => {
  if (!text.startsWith('---\n')) return text;
  const end = text.indexOf('\n---\n', 4);
  return end < 0 ? text : text.slice(end + 5);
};

export interface ExtractStats {
  /** 因含敏感形状被丢弃的单元数 */
  droppedSensitive: number;
  /** 因过短 / 过大被丢弃的单元数 */
  droppedSize: number;
}

const byteLen = (s: string): number => new TextEncoder().encode(s).length;

/** 规则文件:正文三行 `**做**:… / **为什么**:… / **怎么验**:…` → `do\nwhy\nverify`(去掉标签,同生产里被哈希的文本) */
function ruleUnit(body: string): string | null {
  const grab = (label: string): string | null => {
    const m = new RegExp(`^\\*\\*${label}\\*\\*:(.*)$`, 'm').exec(body);
    return m === null ? null : (m[1] as string).trim();
  };
  const d = grab('做');
  const w = grab('为什么');
  const v = grab('怎么验');
  return d === null || w === null || v === null ? null : `${d}\n${w}\n${v}`;
}

/**
 * 从一个仓内文件抽取单元。`rules/org/*.md` → 至多 1 个单元(cluster `rule`);`skills/<name>/SKILL.md` → 正文里按空行分块、
 * 块超过体积上限时逐行,去掉标题行 / 代码围栏块 / 表格(cluster `skill:<名>`)。其它路径 → 空。
 */
export function extractUnits(
  file: string,
  text: string,
  stats: ExtractStats = { droppedSensitive: 0, droppedSize: 0 },
): SynthUnit[] {
  const body = stripFrontmatter(text);
  const out: SynthUnit[] = [];
  const push = (cluster: string, t: string): void => {
    if (isSensitiveText(t)) {
      stats.droppedSensitive++;
      return;
    }
    if (byteLen(t) > MAX_UNIT_BYTES || nearTokens(t).length < MIN_UNIT_TOKENS) {
      stats.droppedSize++;
      return;
    }
    out.push({ id: `${file}#${out.length}`, cluster, source: file, text: t });
  };
  if (/^rules\/org\/[^/]+\.md$/.test(file)) {
    const u = ruleUnit(body);
    if (u !== null) push('rule', u);
    return out;
  }
  const sk = /^skills\/([^/]+)\/SKILL\.md$/.exec(file);
  if (sk !== null) {
    const cluster = `skill:${sk[1] as string}`;
    let fence = false;
    const blocks: string[][] = [[]];
    for (const line of body.split('\n')) {
      if (line.trimStart().startsWith('```')) {
        fence = !fence;
        continue;
      }
      if (fence) continue;
      if (line.trim() === '') {
        blocks.push([]);
        continue;
      }
      if (/^\s*#/.test(line) || /^\s*\|/.test(line)) continue;
      (blocks[blocks.length - 1] as string[]).push(line.replace(/^\s*(?:[-*]|\d+\.)\s+/, ''));
    }
    for (const b of blocks) {
      if (b.length === 0) continue;
      const joined = b.join('\n');
      if (byteLen(joined) <= MAX_UNIT_BYTES) push(cluster, joined);
      else for (const l of b) push(cluster, l);
    }
  }
  return out;
}

/** 手写合成原子 → 单元(不过 `extractUnits` 的体积过滤:夹具自身保证形状,但仍走敏感过滤以防后人误加) */
export function syntheticUnits(): SynthUnit[] {
  return SYNTHETIC_ATOMS.filter((a) => !isSensitiveText(a.text)).map((a, i) => ({
    id: `synthetic#${i}`,
    cluster: a.cluster,
    source: 'synthetic',
    text: a.text,
  }));
}

// ---------------------------------------------------------------------------
// 扰动(token 层)
// ---------------------------------------------------------------------------
const isCjkToken = (t: string): boolean => {
  const cp = t.codePointAt(0) as number;
  return (
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2ffff)
  );
};
/** 只含 ASCII 字母数字的 token(可安全大写:`toLowerCase(toUpperCase(x)) = x`) */
const isAsciiWord = (t: string): boolean => /^[a-z0-9]+$/.test(t);

/** 分隔符词表:全部不含 `\p{L}\p{N}`、不在 CJK 区间、NFKC 下不变 */
const SEPARATORS: readonly string[] = [
  ' ',
  '  ',
  '\n',
  '\t',
  ', ',
  '. ',
  '; ',
  ' - ',
  ' (',
  ') ',
  ': ',
  '、',
  '。',
  ' — ',
  '\n\n',
];
/** 可为空分隔符的相邻对:任一侧是 CJK token(「字间」不需要分隔) */
const mayJoinDirectly = (a: string, b: string): boolean => isCjkToken(a) || isCjkToken(b);

/** 把 token 序列以随机分隔符与随机大小写重组成文本;`nearTokens` 之后与输入序列逐项相同(不变量,测试钉住) */
export function renderTokens(tokens: readonly string[], rng: Rng, perturb: boolean): string {
  let out = '';
  tokens.forEach((t, i) => {
    let piece = t;
    if (perturb && isAsciiWord(t)) {
      const r = rng.int(3);
      piece = r === 0 ? t : r === 1 ? t.toUpperCase() : t.charAt(0).toUpperCase() + t.slice(1);
    }
    if (i > 0) {
      const prev = tokens[i - 1] as string;
      if (!perturb) out += mayJoinDirectly(prev, t) ? '' : ' ';
      else if (mayJoinDirectly(prev, t) && rng.int(3) === 0) out += '';
      else out += SEPARATORS[rng.int(SEPARATORS.length)] as string;
    }
    out += piece;
  });
  return out;
}

const FILLER: readonly string[] = [
  'note',
  'also',
  'please',
  'before',
  'after',
  'then',
  'remember',
  'always',
  '另外',
  '注意',
  '同时',
  '务必',
];

/** 从别的原子的 token 里取 `len` 个连续 token(不够长时循环补齐) */
function foreignRun(pool: readonly (readonly string[])[], len: number, rng: Rng): string[] {
  const src = pool[rng.int(pool.length)] as readonly string[];
  const start = src.length > len ? rng.int(src.length - len + 1) : 0;
  const out: string[] = [];
  for (let i = 0; i < len; i++) out.push(src[(start + i) % src.length] as string);
  return out;
}

/** 把总量 `total` 拆成 `parts` 个正整数(每份 ≥ 1) */
function splitTotal(total: number, parts: number, rng: Rng): number[] {
  const sizes = Array.from({ length: parts }, () => 1);
  for (let i = parts; i < total; i++) {
    const k = rng.int(parts);
    sizes[k] = (sizes[k] as number) + 1;
  }
  return sizes;
}

/** 在 `n` 个位置里放 `sizes` 个不重叠的连续段(按位置升序);返回每段 [start, len] */
function placeSpans(n: number, sizes: readonly number[], rng: Rng): [number, number][] {
  const used = sizes.reduce((a, b) => a + b, 0);
  const free = n - used;
  const cuts = sizes.map(() => rng.int(free + 1)).sort((a, b) => a - b);
  const spans: [number, number][] = [];
  let before = 0;
  sizes.forEach((len, i) => {
    spans.push([(cuts[i] as number) + before, len]);
    before += len;
  });
  return spans;
}

export type PositiveKind =
  | 'case_punct_space'
  | 'prefix_suffix'
  | 'template_fill'
  | 'delete_contiguous'
  | 'delete_scattered'
  | 'synonym_substitute';
export type NegativeKind = 'same_cluster' | 'cross_cluster';
export const IN_SCOPE_KINDS: readonly PositiveKind[] = Object.freeze([
  'case_punct_space',
  'prefix_suffix',
  'template_fill',
  'delete_contiguous',
]);
export const OUT_OF_SCOPE_KINDS: readonly PositiveKind[] = Object.freeze([
  'delete_scattered',
  'synonym_substitute',
]);
/** 承诺范围内的上限(契约 W0-50 第 2 条) */
export const MAX_SPANS = 3;
export const MAX_FILL_FRACTION = 0.2;
export const MAX_DELETE_FRACTION = 0.3;

/** 对 token 序列做一种扰动,返回扰动后的 token 序列(分隔符 / 大小写另由 {@link renderTokens} 决定) */
export function perturbTokens(
  kind: PositiveKind,
  tokens: readonly string[],
  pool: readonly (readonly string[])[],
  rng: Rng,
): string[] {
  const n = tokens.length;
  switch (kind) {
    case 'case_punct_space':
      return [...tokens];
    case 'prefix_suffix': {
      const noise = (): string[] => {
        const len = 1 + rng.int(Math.max(2, Math.floor(n / 2)));
        return rng.int(2) === 0
          ? Array.from({ length: len }, () => FILLER[rng.int(FILLER.length)] as string)
          : foreignRun(pool, len, rng);
      };
      return [...noise(), ...tokens, ...noise()];
    }
    case 'template_fill':
    case 'delete_contiguous': {
      const frac = kind === 'template_fill' ? MAX_FILL_FRACTION : MAX_DELETE_FRACTION;
      // 总量上限只由比例决定;短输入时段数随之收缩(可以为 0 = 不改),不为凑段数突破上限
      const maxTotal = Math.floor(n * frac);
      const spansN = Math.min(1 + rng.int(MAX_SPANS), maxTotal);
      const total = spansN + rng.int(maxTotal - spansN + 1);
      const spans = placeSpans(n, splitTotal(total, spansN, rng), rng);
      const out: string[] = [];
      let at = 0;
      for (const [start, len] of spans) {
        out.push(...tokens.slice(at, start));
        if (kind === 'template_fill') out.push(...foreignRun(pool, len, rng));
        at = start + len;
      }
      out.push(...tokens.slice(at));
      return out;
    }
    case 'delete_scattered': {
      const drop = new Set<number>();
      const want = Math.floor(n * 0.3);
      while (drop.size < want) drop.add(rng.int(n));
      return tokens.filter((_t, i) => !drop.has(i));
    }
    case 'synonym_substitute':
      return tokens.map((t) => (rng.next() < 0.35 ? (foreignRun(pool, 1, rng)[0] as string) : t));
  }
}

// ---------------------------------------------------------------------------
// 语料生成
// ---------------------------------------------------------------------------
export interface SynthOptions {
  seed: number;
  /** 每个单元每种正例 kind 生成几条(缺省 2) */
  perUnit?: number;
  /** 每种负例 kind 的条数上限(缺省 5000:实际取全部可用的单元对,选取不依赖抽样) */
  maxNegativesPerKind?: number;
}
export interface SynthCorpus {
  /** 承诺范围内正例 + 全部负例(喂阈值选取) */
  inScope: CorpusCase[];
  /** 承诺范围外正例(只报告覆盖率分布) */
  outOfScope: CorpusCase[];
}

function shuffle<T>(xs: readonly T[], rng: Rng): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
}

/**
 * 语料卫生:负例必须是「确实不同的原子」。两个单元的**无密钥** 3-shingle 集合,任一方向的包含率 ≥ 本常量即视为近重复,
 * 该有序对**不进负例**(它们按定义就是近似拷贝,应被近似指纹拦下)。判据只依赖文本本身,与阈值、密钥无关;被排除的对数与 id 由报告列出(契约「已知局限」)。
 */
export const NEAR_DUP_CONTAINMENT = 0.6;

/** 近重复的有序对(`"i:j"`,i / j 为 units 下标;两个方向都标记) */
export function nearDuplicateIndexPairs(units: readonly SynthUnit[]): Set<string> {
  const sets = units.map((u) => new Set(nearShingles(u.text)));
  const out = new Set<string>();
  const contained = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
    if (a.size === 0) return 0;
    let hit = 0;
    for (const s of a) if (b.has(s)) hit++;
    return hit / a.size;
  };
  units.forEach((_a, i) =>
    units.forEach((_b, j) => {
      if (i >= j) return;
      const sa = sets[i] as Set<string>;
      const sb = sets[j] as Set<string>;
      if (contained(sa, sb) >= NEAR_DUP_CONTAINMENT || contained(sb, sa) >= NEAR_DUP_CONTAINMENT) {
        out.add(`${i}:${j}`);
        out.add(`${j}:${i}`);
      }
    }),
  );
  return out;
}

/** 生成合成语料:同一 `units` 与 `opts` 恒得到逐字节相同的结果(无时钟 / 无随机数 / 无 I/O) */
export function synthesizeCorpus(units: readonly SynthUnit[], opts: SynthOptions): SynthCorpus {
  const perUnit = opts.perUnit ?? 2;
  const maxNeg = opts.maxNegativesPerKind ?? 5000;
  const rng = makeRng(opts.seed);
  const toks = units.map((u) => nearTokens(u.text));
  const inScope: CorpusCase[] = [];
  const outOfScope: CorpusCase[] = [];
  const seq: Record<string, number> = {};
  const nextId = (kind: string): string => {
    seq[kind] = (seq[kind] ?? -1) + 1;
    return `${kind}-${String(seq[kind]).padStart(4, '0')}`;
  };
  for (const kind of [...IN_SCOPE_KINDS, ...OUT_OF_SCOPE_KINDS]) {
    units.forEach((u, ui) => {
      const own = toks[ui] as string[];
      const others = toks.filter((_t, i) => i !== ui);
      const pool = others.length > 0 ? others : [own];
      for (let k = 0; k < perUnit; k++) {
        const t = perturbTokens(kind, own, pool, rng);
        const candidate = renderTokens(t, rng, true);
        if (candidate.length > NEAR_MAX_INPUT_CHARS) continue;
        const c: CorpusCase = {
          id: nextId(kind),
          label: 'match',
          vetoed: u.text,
          candidate,
          kind,
        };
        (IN_SCOPE_KINDS.includes(kind) ? inScope : outOfScope).push(c);
      }
    });
  }
  const dup = nearDuplicateIndexPairs(units);
  const same: [number, number][] = [];
  const cross: [number, number][] = [];
  units.forEach((a, i) =>
    units.forEach((b, j) => {
      if (i === j || dup.has(`${i}:${j}`)) return;
      (a.cluster === b.cluster ? same : cross).push([i, j]);
    }),
  );
  for (const [kind, pairs] of [
    ['same_cluster', same],
    ['cross_cluster', cross],
  ] as const) {
    for (const [i, j] of shuffle(pairs, rng).slice(0, maxNeg)) {
      inScope.push({
        id: nextId(kind),
        label: 'nomatch',
        vetoed: (units[i] as SynthUnit).text,
        candidate: (units[j] as SynthUnit).text,
        kind,
      });
    }
  }
  return { inScope, outOfScope };
}

// ---------------------------------------------------------------------------
// 阈值选取
// ---------------------------------------------------------------------------
export const GRID: readonly number[] = Object.freeze(
  Array.from({ length: 20 }, (_v, i) => Math.round((i + 1) * 5) / 100),
);
export const HIT_TARGET = 0.95;
export const MIN_INTERVAL_WIDTH = 0.2;
export const HOLDOUT_HIT_TARGET = 0.9;
/** 冻结值两侧至少保留的栅格余量(= 两档) */
export const MIN_MARGIN = 0.1;

export interface Selection {
  /** 最小的 t 使 fp(t) = 0;不存在 → null */
  tLo: number | null;
  /** 最大的 t 使 hit(t) ≥ HIT_TARGET;不存在 → null */
  tHi: number | null;
  /** 冻结值(区间宽 < MIN_INTERVAL_WIDTH 或端点缺失 → null:不冻结) */
  threshold: number | null;
  table: { t: number; fp: number; hit: number | null }[];
  counts: { match: number; nomatch: number };
}

const round05 = (x: number): number => Math.round(x * 20) / 20;

/** 选取规则本体(纯函数,输入是按 t 升序的阈值表):`t_lo` / `t_hi` / 冻结值 */
export function selectFromTable(
  table: readonly { t: number; fp: number; hit: number | null }[],
): Pick<Selection, 'tLo' | 'tHi' | 'threshold'> {
  const lo = table.find((s) => s.fp === 0);
  const his = table.filter((s) => s.hit !== null && s.hit >= HIT_TARGET);
  const tLo = lo === undefined ? null : lo.t;
  const tHi = his.length === 0 ? null : (his[his.length - 1] as { t: number }).t;
  const threshold =
    tLo !== null && tHi !== null && tHi - tLo >= MIN_INTERVAL_WIDTH - 1e-9
      ? round05((tLo + tHi) / 2)
      : null;
  return { tLo, tHi, threshold };
}

/**
 * 阈值表的快速路径(与 `evaluateCorpus` 同口径:每把评估密钥各算一遍覆盖率,`fp` 取最坏密钥的误中数,`hit` 取最坏密钥的命中率;`coverage ≥ t` 即命中):
 * 每个用例每把密钥只算一次覆盖率,再对所有阈值计数,并按文本缓存草图 / 哈希集合。等价性由 `near-freeze-rule.test.ts` 与 `evaluateCorpus` 逐项对照。
 */
export function thresholdTable(
  cases: readonly CorpusCase[],
  thresholds: readonly number[],
): {
  table: { t: number; fp: number; hit: number | null }[];
  counts: { match: number; nomatch: number };
} {
  const usable = cases.filter((c) => nearShingles(c.vetoed).length > 0);
  const nMatch = usable.filter((c) => c.label === 'match').length;
  const rowsByKey = CORPUS_KEYS.map((key) => {
    const sk = new Map<string, string[]>();
    const hs = new Map<string, ReadonlySet<string>>();
    return usable.map((c) => {
      let s = sk.get(c.vetoed);
      if (s === undefined) sk.set(c.vetoed, (s = nearSketch(key, c.vetoed)));
      let h = hs.get(c.candidate);
      if (h === undefined) hs.set(c.candidate, (h = nearHashSet(key, c.candidate)));
      return { label: c.label, cov: nearCoverage(s, h) as number };
    });
  });
  const table = thresholds.map((t) => {
    let fp = 0;
    let tp = Number.POSITIVE_INFINITY;
    for (const rows of rowsByKey) {
      let kFp = 0;
      let kTp = 0;
      for (const r of rows) {
        if (r.cov >= t) {
          if (r.label === 'match') kTp++;
          else kFp++;
        }
      }
      fp = Math.max(fp, kFp);
      tp = Math.min(tp, kTp);
    }
    return { t, fp, hit: nMatch === 0 ? null : tp / nMatch };
  });
  return { table, counts: { match: nMatch, nomatch: usable.length - nMatch } };
}

export function chooseThreshold(inScope: readonly CorpusCase[]): Selection {
  const { table, counts } = thresholdTable(inScope, GRID);
  return { ...selectFromTable(table), table, counts };
}

/** 种子(契约 W0-50 第 2 条):S0 定值;S1–S4 只做留出验证,不调参 */
export const SEED_SELECT = 20261214;
export const SEEDS_HOLDOUT: readonly number[] = Object.freeze([101, 202, 303, 404]);

/** 一组语料在给定阈值下的最坏密钥误中数与承诺范围内命中率(留出验证用;不调参) */
export function scoreAt(
  inScope: readonly CorpusCase[],
  t: number,
): { fp: number; hit: number | null } {
  const s = thresholdTable(inScope, [t]).table[0] as { fp: number; hit: number | null };
  return { fp: s.fp, hit: s.hit };
}
