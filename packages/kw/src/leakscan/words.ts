import { identityOf } from '../ports/fs.js';
import type { LeakFsPort } from '../ports/leak-fs.js';
import type { SecretSource } from '../ports/wire.js';
import { splitEndpoint } from '../util/endpoint.js';
import { isLosslessPath, isWellFormed } from './entries.js';
import { isFsNotFound } from './errid.js';
import { DEFAULT_DFA_CACHE_BYTES } from './automaton.js';
import { LeakMatcher } from './match.js';
import type { LeakRuleTable } from './rules.js';
import { leakFail, toLeakFail, type WordClass } from './types.js';
import { variantsFor, type PatternSpec } from './variants.js';

export type WordLimits = {
  readonly samplesBytes: number;
  readonly words: number;
  readonly wordCodePoints: number;
  readonly compiledStates: number;
  /** DFA 缓存的内存预算(估算字节;两台自动机各取一半):超出即整体清空缓存继续,不失败。 */
  readonly dfaCacheBytes: number;
};
export const DEFAULT_WORD_LIMITS: WordLimits = Object.freeze({
  samplesBytes: 1 << 20,
  words: 10_000,
  wordCodePoints: 4096,
  compiledStates: 2_000_000,
  dfaCacheBytes: DEFAULT_DFA_CACHE_BYTES,
});
const MIN_WORD_CODEPOINTS = 4;
const PLACEHOLDER = '[LeakVocabulary]';

/** 上限只能收紧不能放宽:给定值与缺省取小;非法值 -> internal。 */
export function tighten<T extends Record<string, number>>(
  base: T,
  given: Partial<T> | undefined,
): T {
  const out = { ...base };
  if (given === undefined) return out;
  for (const k of Object.keys(base) as Array<keyof T>) {
    const v = given[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw leakFail('internal');
    out[k] = Math.min(base[k] as number, v) as T[keyof T];
  }
  return out;
}

type WordCounters = Readonly<{
  words: number;
  variants: number;
  variants_skipped: number;
  states: number;
}>;

/**
 * 编译产物(词 -> 变体 -> 自动机)。不可序列化(`toJSON` / inspect 返回占位),词只在编译后的自动机里。
 * 它**不是**扫描入口接受的词表:`scanSurfaces` 只认 `loadWordSources` 签发的 `LeakVocabulary`(四类词源齐全且已校验)。
 */
export class CompiledWords {
  #matcher: LeakMatcher | null;
  #counters: { words: number; variants: number; variants_skipped: number; states: number };

  constructor(
    words: ReadonlyArray<{ cls: WordClass; text: string }>,
    limits: WordLimits,
    ruleTable?: LeakRuleTable,
  ) {
    let skipped = 0;
    let variants = 0;
    function* specs(): Generator<PatternSpec> {
      for (const w of words) {
        const v = variantsFor(w.cls, w.text);
        skipped += v.skipped;
        variants += v.specs.length;
        yield* v.specs;
      }
    }
    const m = new LeakMatcher(specs(), limits.compiledStates, ruleTable, limits.dfaCacheBytes);
    this.#matcher = m;
    this.#counters = {
      words: words.length,
      variants,
      variants_skipped: skipped,
      states: m.nodeCount,
    };
    Object.freeze(this);
  }

  /** 取匹配器;已 dispose 即抛(`internal`)。只给同模块的扫描入口与匹配器单测用,不经 `LeakVocabulary` 公开。 */
  matcher(): LeakMatcher {
    if (this.#matcher === null) throw leakFail('internal');
    return this.#matcher;
  }
  /** 只含非负整数的计数。 */
  counters(): WordCounters {
    if (this.#matcher === null) throw leakFail('internal');
    return { ...this.#counters };
  }
  /** 只承诺禁止再用并释放引用,不承诺清除 JS 内存。 */
  dispose(): void {
    this.#matcher = null;
  }
  toJSON(): string {
    return PLACEHOLDER;
  }
  toString(): string {
    return PLACEHOLDER;
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return PLACEHOLDER;
  }
}
Object.freeze(CompiledWords.prototype);

const ISSUE = Symbol('leakscan.vocabulary.issue');
/** 签发登记:按对象身份查(`WeakMap` 不触发任何调用方可覆盖的方法 / 陷阱);扫描入口只信这里的记录。 */
const ISSUED_VOCABS = new WeakMap<object, CompiledWords>();

/**
 * 取签发句柄背后的编译产物;不是本模块签发的(含原型伪造的对象)-> undefined。
 * **只供 `scan.ts` 使用**(依赖闸 `test/gates/leakscan-deps.test.ts` 钉住:src 里只有它能 import 这个名字);
 * 句柄本身不再公开匹配器,编译产物与匹配器的实例和原型都已冻结。
 */
export function compiledOf(v: unknown): CompiledWords | undefined {
  return typeof v === 'object' && v !== null ? ISSUED_VOCABS.get(v) : undefined;
}

/**
 * 词表句柄:**只由 `loadWordSources` 在四类词源都载入并校验后签发**(构造需要模块私有令牌),
 * 空词表 / 缺类的词表拿不到它,所以扫描入口不会在没有有效词时返回 `clean`。
 * 词与编译产物共享这一个句柄的生命周期;`dispose()` 只承诺禁止再用并释放引用,不承诺清除内存。
 */
export class LeakVocabulary {
  readonly #c: CompiledWords;
  constructor(token: typeof ISSUE, compiled: CompiledWords) {
    if (token !== ISSUE) throw leakFail('words_missing');
    this.#c = compiled;
    ISSUED_VOCABS.set(this, compiled);
    Object.freeze(this);
  }
  counters(): WordCounters {
    return this.#c.counters();
  }
  dispose(): void {
    this.#c.dispose();
  }
  toJSON(): string {
    return PLACEHOLDER;
  }
  toString(): string {
    return PLACEHOLDER;
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return PLACEHOLDER;
  }
}
Object.freeze(LeakVocabulary.prototype);

/**
 * 生产词表登记(CONTRACT §19.20):只由 `loadWordSources`(四类词源齐全且已校验)加入;按对象身份查。
 * 「仅标记词表」(自测专用)不在其中,所以 `sealRun` 与 runner 的生产扫描拒绝它(`words_missing`)。
 */
const PRODUCTION = new WeakSet<object>();
export function isProductionVocab(v: unknown): boolean {
  // MUTATION-ANCHOR: M-SELFTEST-PROD-VOCAB(生产调用只认 loadWordSources 签发的词表:仅标记词表 / 伪造对象一律不是)
  return typeof v === 'object' && v !== null && PRODUCTION.has(v);
}

/**
 * **仅标记词表**:只含合成标记(`synthetic_marker`,每个 >= 4 码点),自测逐标记隔离扫描用。
 * 依赖闸钉住:src 里只有 `leakscan/selftest.ts` 能导入它;它**不是**生产词表(不在 `PRODUCTION` 登记),
 * 所以 `sealRun` / runner 的生产扫描拿它会得到 `words_missing`。
 */
export function markerOnlyVocabulary(markers: readonly string[]): LeakVocabulary {
  try {
    if (!Array.isArray(markers) || markers.length === 0) throw leakFail('words_missing');
    const limits = DEFAULT_WORD_LIMITS;
    const words: Array<{ cls: WordClass; text: string }> = [];
    const seen = new Set<string>();
    for (const m of markers) {
      checkWord(m, limits);
      if (seen.has(m)) continue;
      seen.add(m);
      words.push({ cls: 'synthetic_marker', text: m });
    }
    return new LeakVocabulary(ISSUE, new CompiledWords(words, limits));
  } catch (e) {
    throw toLeakFail(e);
  }
}

export type LoadWordSourcesOptions = {
  readonly fs: LeakFsPort;
  /** 真实敏感词样本文件的绝对规范路径(0600、属主 = uid、单链接普通文件、不在任何 git 树内)。 */
  readonly samplesPath: string;
  readonly uid: number;
  /** 与 runner 同一个 `SecretSource`(`api_key_env` 变量或钥匙串),由调用方持有直至扫描结束。 */
  readonly keySource: SecretSource;
  /** 端点字符串(与 runner 同一来源);缺失 / 解析失败 -> 失败。 */
  readonly endpoint: string | undefined | null;
  /** 可选的合成标记(自测用;生产词表里保留)。 */
  readonly markers?: readonly string[];
  /**
   * 可选:发布进程本身持有的后端发布凭证值(CONTRACT §20.13 第 6 条,上传前扫描另加的词源)。给了就每个都必须取到非空值,
   * 任一取不到 / 为空 -> `words_missing`(与 key 同口径:去首尾空白的写法必入词表)。
   */
  readonly credentialSources?: readonly SecretSource[];
  readonly limits?: Partial<WordLimits>;
};

const codePoints = (s: string): number => Array.from(s).length;

function checkWord(s: unknown, limits: WordLimits): asserts s is string {
  if (typeof s !== 'string' || !isWellFormed(s)) throw leakFail('words_unsafe');
  const n = codePoints(s);
  // MUTATION-ANCHOR: M-LEAK-WORD-MIN-LEN(过短的词必须失败,不静默丢)
  if (n < MIN_WORD_CODEPOINTS) throw leakFail('words_unsafe'); // 过短会淹没报告:不静默丢
  if (n > limits.wordCodePoints) throw leakFail('limit');
}

/** 路径任一祖先目录含 `.git` -> 在 git 树内(PathGuard.checkOutput 的同一套判定;窄端口不满足其 FsPort 类型,故在此重写)。 */
async function assertNotInGitTree(fs: LeakFsPort, absPath: string): Promise<void> {
  // 字符串路径无法无损表示的分量(非 UTF-8 被替换成 U+FFFD 等)会让 `.git` 探测落到别的路径上:先拒,不探测
  // MUTATION-ANCHOR: M-LEAK-SAMPLE-PATH-LOSSLESS(样本字面路径与每次 realpath 的每个分量都要无损往返)
  if (!isLosslessPath(absPath)) throw leakFail('words_unsafe');
  const parts = absPath.split('/').filter((c) => c.length > 0);
  for (let n = parts.length - 1; n >= 0; n--) {
    const dir = n === 0 ? '' : '/' + parts.slice(0, n).join('/');
    try {
      await fs.lstat(`${dir}/.git`);
      throw leakFail('words_unsafe');
    } catch (e) {
      if (isFsNotFound(e)) continue;
      throw e;
    }
  }
}

async function readSamples(
  fs: LeakFsPort,
  path: string,
  uid: number,
  limits: WordLimits,
): Promise<string> {
  if (!isLosslessPath(path)) throw leakFail('words_unsafe');
  let lst;
  try {
    lst = await fs.lstat(path);
  } catch (e) {
    throw isFsNotFound(e) ? leakFail('words_missing') : leakFail('words_unsafe');
  }
  const safe = (st: typeof lst): boolean =>
    // MUTATION-ANCHOR: M-LEAK-WORDS-FILE-SAFE(属主 / 权限 / 单链接 / 普通文件任一放宽即漏拒)
    st.kind === 'file' && st.uid === uid && (st.mode & 0o7777) === 0o600 && st.nlink === 1;
  if (!safe(lst)) throw leakFail('words_unsafe');
  if (lst.size > limits.samplesBytes) throw leakFail('limit');
  await assertNotInGitTree(fs, path);
  await assertNotInGitTree(fs, await fs.realpath(path));
  const fd = await fs.open(path, 'read');
  const chunks: Uint8Array[] = [];
  try {
    // 属性在**打开的 fd** 上核:与 lstat 同一对象、同样安全
    const st = await fs.fstat(fd);
    if (!safe(st) || identityOf(st) !== identityOf(lst)) throw leakFail('words_unsafe');
    let total = 0;
    for (;;) {
      const c = await fs.read(fd, 65536);
      if (c.length === 0) break;
      total += c.length;
      if (total > limits.samplesBytes) throw leakFail('limit');
      // MUTATION-ANCHOR: M-LEAK-SAMPLE-COPY(存块取副本:端口可以复用同一个读缓冲区,不能把引用留到读完之后)
      chunks.push(Uint8Array.from(c));
    }
    // 读完后在同一 fd 上复核:身份、大小、mtime、安全属性都没变(等长改写也会改 mtime)
    const post = await fs.fstat(fd);
    if (
      total !== st.size ||
      !safe(post) ||
      identityOf(post) !== identityOf(st) ||
      post.size !== st.size ||
      post.mtimeNs !== st.mtimeNs
    )
      throw leakFail('words_unsafe');
    // 读取期间祖先里出现 .git / 路径被换:读后再按路径核一遍(与读前同一套判定)
    await assertNotInGitTree(fs, path);
    await assertNotInGitTree(fs, await fs.realpath(path));
    const again = await fs.lstat(path);
    if (
      !safe(again) ||
      identityOf(again) !== identityOf(post) ||
      again.size !== post.size ||
      again.mtimeNs !== post.mtimeNs
    )
      throw leakFail('words_unsafe');
  } finally {
    await fs.close(fd);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw leakFail('words_unsafe');
  }
}

/** 四类词源都必须有:样本文件、key、端点(域名 + origin);任一缺 / 不安全 / 过短 -> `E_LEAK_SCAN_FAILED`。 */
export async function loadWordSources(o: LoadWordSourcesOptions): Promise<LeakVocabulary> {
  try {
    const limits = tighten(DEFAULT_WORD_LIMITS, o.limits);
    const words: Array<{ cls: WordClass; text: string }> = [];
    const seen = new Set<string>();
    const add = (cls: WordClass, text: string): void => {
      checkWord(text, limits);
      const k = `${cls}\0${text}`;
      if (seen.has(k)) return;
      seen.add(k);
      words.push({ cls, text });
      if (words.length > limits.words) throw leakFail('limit');
    };

    const text = await readSamples(o.fs, o.samplesPath, o.uid, limits);
    let samples = 0;
    for (const line of text.split('\n')) {
      const w = line.trim();
      if (w.length === 0) continue;
      add('sample', w);
      samples++;
    }
    if (samples === 0) throw leakFail('words_missing');

    let key: unknown;
    try {
      key = o.keySource();
    } catch {
      throw leakFail('words_missing');
    }
    if (typeof key !== 'string' || key.trim().length === 0) throw leakFail('words_missing');
    // 首尾带空白的 key:去空白后的写法必入词表(过短判定按它),原样与之不同则原样也入
    // MUTATION-ANCHOR: M-LEAK-KEY-TRIMMED(key 去首尾空白后的写法必入词表)
    const trimmed = key.trim();
    add('secret', trimmed);
    if (key !== trimmed) add('secret', key);

    const ep = typeof o.endpoint === 'string' ? splitEndpoint(o.endpoint) : null;
    if (ep === null) throw leakFail('words_missing');
    add('endpoint_host', ep.hostname);
    add('endpoint_origin', ep.origin);
    // 缺省端口常被省略:origin 另认不带端口的写法
    const dflt = ep.scheme === 'https' ? 443 : 80;
    if (ep.port === dflt) {
      const host = ep.origin.slice(0, ep.origin.lastIndexOf(':'));
      add('endpoint_origin', host);
    }
    for (const m of o.markers ?? []) add('synthetic_marker', m);
    // MUTATION-ANCHOR: M-RC-SCAN-WORDS(发布凭证值必入词表:任一取不到 / 为空即 words_missing,不静默少一类词)
    const creds = o.credentialSources;
    if (creds !== undefined) {
      if (!Array.isArray(creds) || creds.length === 0) throw leakFail('words_missing');
      for (const src of creds) {
        let v: unknown;
        try {
          v = (src as SecretSource)();
        } catch {
          throw leakFail('words_missing');
        }
        if (typeof v !== 'string' || v.trim().length === 0) throw leakFail('words_missing');
        add('secret', v.trim());
        if (v !== v.trim()) add('secret', v);
      }
    }

    // 四类词源齐全:样本 / 密钥 / 域名 / origin 各至少一个(上面逐类校验过,这里再按类核一遍,不依赖控制流)
    for (const cls of ['sample', 'secret', 'endpoint_host', 'endpoint_origin'] as const) {
      if (!words.some((x) => x.cls === cls)) throw leakFail('words_missing');
    }
    const vocab = new LeakVocabulary(ISSUE, new CompiledWords(words, limits));
    PRODUCTION.add(vocab);
    return vocab;
  } catch (e) {
    throw toLeakFail(e);
  }
}
