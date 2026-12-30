/**
 * 来源标签的签发与校验(CONTRACT §19.16,S5.3b-2「G11 前半」)。只依赖 `ports/` 与纯函数 `util/hash`、`util/display-esc`。
 *
 * 一个 `Provenance` 实例 = 一个授权上下文(`grant` 摘要 + `VerifiedCorpus` 摘要 + 锁内文件集合 + 受控模板登记):
 * - 生产者(抽取阶段)签发**生成记录**:`recordChunk`(块,绑锁内文件与块文本摘要)、`recordCandidate`(候选的引文必须是块的子串);
 * - 发送装配(`gate.assemble`)按用途的**固定槽位表**生成最终 `system` / `user` 字节,并为每个槽位签发**单次发送标签**
 *   (绑 purpose / call_id / attempt / 槽位 / 字节摘要);调用方不手拼正文;
 * - `gate.verify` **只信本实例登记的对象与重算的摘要**:槽位与用途、首尾相接铺满、标签归属 / 上下文 / 尝试、
 *   重算每个区间的 sha256、块与候选的追溯链、路径熵豁免区间。任一不过 → 拒(预留之前,不落账,零请求)。
 * 不持久化:新实例 = 登记清空,旧缓存产物 / 旧 release 内容没有证据 → 不可发送(§12-5,fail-closed;不做补签)。
 */
import type {
  AssembleResult,
  ExemptRange,
  FinalPayload,
  PayloadSlot,
  ProvenanceDenyReason,
  ProvenanceGate,
  SendPurpose,
  SendSpec,
  SourceRecord,
  SourceTag,
  TagKind,
  VerifyResult,
} from '../ports/provenance.js';
import type { Candidate, Chunk, JudgeRequest, SourceSubject } from '../ports/types.js';
import { escDisplay } from '../util/display-esc.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';

/** 受控模板 id -> 文本:由组合根在装配时给定(类型上没有调用方数据入口)。 */
export type SendTemplates = { readonly extract_system: string; readonly verify_system: string };

/** 答题的受控模板(`eval/answer-prompt.ts` 的常量由装配处原样交进来;校验按它逐字节比对)。 */
export type AnswerTemplates = {
  readonly system_wiki: string;
  readonly system_control: string;
  readonly q_open: string;
  readonly out_open: string;
  readonly res_open: string;
  readonly close: string;
  /** 工具错误码 -> 固定文案(不含调用方数据)。 */
  readonly errors: Readonly<Record<string, string>>;
};

/** 答题发送的轮数上限(= 载荷里 turns 的最大个数):更多的轮次 -> 装配 / 校验按 `layout` 拒。 */
export const ANSWER_MAX_TURNS = 256;

/** 对照臂工具结果的一个块(由臂产出的**声称**;签发时对锁内文件文本重新核对)。 */
export type ExcerptInput = {
  file: string;
  /** 锁内该文件的完整文本(调用方持有的语料):签发时重算摘要与锁比对。 */
  fileText: string;
  /** 渲染后的块正文:`read` = 整个文件;`grep` = 命中行 `<行号>:<行文本>` 以换行连接。 */
  body: string;
  derivation: 'read' | 'grep';
};

export type ProvenanceInit = {
  /** 授权链摘要(`OwnerGrant` 的 sha256)与已验证语料(锁)摘要:二者拼成上下文,标签 / 记录跨上下文复用即拒。 */
  grantSha256: string;
  corpusSha256: string;
  /** 锁内文件:逻辑路径(`<源 id>/<锁内路径>`)-> 文件 sha256。 */
  files: ReadonlyMap<string, string>;
  templates: SendTemplates;
  /**
   * 来源主体的配置声明(§29):装配处从**通过物**里取(验收记录核过的那一份),本实例内是定值,所以按受控模板的口径逐字节核。
   * 块或判定请求带的声明与它不同(含一边有一边没有)-> 不签发、零请求。真语料恰有一个来源,所以一个实例只有一份。
   */
  subject?: SourceSubject;
  /**
   * 答题用途(S5.3b-3b)的授权材料:受控模板与**冻结题集**(题 id -> 题文本)。缺省 = 本实例不支持 answer,任何答题载荷一律拒(`purpose`)。
   * 题集在装配时取自已通过 `verifyFreeze` 的冻结物;题文本只在这里,调用方发送时只给记录。
   */
  answer?: { readonly templates: AnswerTemplates; readonly questions: ReadonlyMap<string, string> };
};

export type ChunkFacts = Pick<
  Chunk,
  'chunk_id' | 'file' | 'file_sha256' | 'format' | 'span' | 'text' | 'source_subject'
>;

export type Provenance = {
  readonly gate: ProvenanceGate;
  /** 签发块的生成记录:文件不在锁内或 `file_sha256` 与锁不符 -> null。 */
  recordChunk(c: ChunkFacts): SourceRecord | null;
  /**
   * 签发候选的生成记录:引文不是该块的子串 -> null(链断,不补签)。`candidateSha256`(完整候选的规范摘要)给了就同时登记为
   * 「这个块产出过这条完整候选」,供缓存命中核对(只有引文相同、其余字段不同的候选不算有证据)。
   */
  recordCandidate(
    chunk: SourceRecord,
    quote: string,
    candidateSha256?: string,
  ): SourceRecord | null;
  /**
   * **这个块**(按 `chunk_id / file / file_sha256 / 块文本摘要` 取它自己的记录)是否已有这些引文的候选记录;
   * 没有块记录 / 候选清单为空(空结果没有产出证据)/ 任一**完整候选**(规范摘要)不是该块产出时登记过的 -> false。不新签发任何记录。
   */
  hasCandidates(c: ChunkFacts, cands: readonly Candidate[]): boolean;
  extractSend(chunk: SourceRecord): SendSpec;
  /**
   * `frozen_question` 签发入口:只按**冻结题集里已有的题 id** 签发,题文本取自装配时的冻结题集(调用方给不了文本);题集外的 id / 未配置答题 -> null。
   */
  recordQuestion(id: string): SourceRecord | null;
  /** 一轮模型输出的生成记录(绑题与臂;文本摘要在载荷校验时重算)。题记录不是本实例签发 / 臂非法 / 文本不是字符串 -> null。 */
  recordOutput(question: SourceRecord, arm: 'wiki' | 'control', text: string): SourceRecord | null;
  /** wiki 臂工具结果文本的记录(`derived_from`;本块用内存证据,持久化来源证据是命名的未做项)。 */
  recordWiki(question: SourceRecord, text: string): SourceRecord | null;
  /**
   * 对照臂工具结果(`approved_corpus_chunk`):每个块的文件必须在锁内、`fileText` 的摘要等于锁、`body` 是该文本的整文(read)
   * 或逐行命中(grep:行号严格递增、行文本逐字等于该文件第 n 行);任一不符 -> null。渲染文本与路径头豁免区间由本函数产出(不经调用方)。
   */
  recordExcerpt(question: SourceRecord, blocks: readonly ExcerptInput[]): SourceRecord | null;
  /** 固定错误文案的记录(`controlled_template`):码不在受控错误表里 -> null。 */
  recordToolError(question: SourceRecord, code: string): SourceRecord | null;
  /** 答题发送规格(无文本字段;形状 / 记录的真伪在 `capture` / `assemble` 校验)。 */
  answerSend(
    arm: 'wiki' | 'control',
    question: SourceRecord,
    turns: ReadonlyArray<{ output: SourceRecord; result: SourceRecord }>,
  ): SendSpec;
  /**
   * 判定请求的发送规格;形状不符(不执行 getter、异常代理不抛)/ 块或候选没有本实例签发的记录 -> null。
   * 返回的 `request` 先校验、再深冻结:查记录与派生 `call_id` 都只读它,不再读调用方原对象;管线入口 `capture` 仍独立快照一次,装配读管线的快照。
   */
  verifySend(req: JudgeRequest): Extract<SendSpec, { send: 'verify' }> | null;
};

const sha = (s: string): string => sha256Hex(s);

type ChunkInfo = {
  kind: 'chunk';
  ctx: string;
  chunk_id: string;
  file: string;
  format: string;
  text: string;
  textSha: string;
  start: number;
  end: number;
};
type CandInfo = { kind: 'candidate'; ctx: string; chunk: SourceRecord; quote: string };
type QuestionInfo = { kind: 'question'; ctx: string; id: string; text: string };
type OutputInfo = {
  kind: 'output';
  ctx: string;
  q: SourceRecord;
  arm: 'wiki' | 'control';
  text: string;
};
type WikiInfo = { kind: 'wiki'; ctx: string; q: SourceRecord; text: string };
type ExcerptInfo = {
  kind: 'excerpt';
  ctx: string;
  q: SourceRecord;
  text: string;
  /** 路径头行在 `text` 里的区间(渲染时由签发函数记录)。 */
  exempt: ReadonlyArray<{ start: number; end: number }>;
};
type ToolErrInfo = { kind: 'toolerr'; ctx: string; q: SourceRecord; code: string };
type RecInfo =
  ChunkInfo | CandInfo | QuestionInfo | OutputInfo | WikiInfo | ExcerptInfo | ToolErrInfo;
type TagInfo = {
  kind: TagKind;
  ctx: string;
  purpose: SendPurpose;
  call_id: string;
  attempt: number;
  /** 管线为本次尝试独立持有的令牌:同号 (purpose, call_id, attempt) 的两次独立装配也互不通用。 */
  nonce: object;
  slot: string;
  textSha: string;
  rec?: SourceRecord;
  templateId?: string;
};

type SlotRule = {
  slot: string;
  target: 'system' | 'user';
  kinds: readonly TagKind[];
  template?: string;
};
/**
 * 用途分表(§4.-2.3):extract 只允许 {controlled_template, approved_corpus_chunk};verify 只允许
 * {controlled_template, approved_corpus_chunk(块文本), derived_from(引文 / 字段)};answer(-3)的槽位表在 -3 才有,
 * 此处未登记 = 任何 answer 载荷一律拒。`frozen_question` 只声明类型,本块没有签发入口。
 */
// MUTATION-ANCHOR: M-S53B-TAG-PURPOSE-TABLE(放宽分表 -> 用途与标签类别错配的载荷被放行)
const LAYOUT: Readonly<Partial<Record<SendPurpose, readonly SlotRule[]>>> = {
  extract: [
    {
      slot: 'system',
      target: 'system',
      kinds: ['controlled_template'],
      template: 'extract_system',
    },
    { slot: 'head', target: 'user', kinds: ['approved_corpus_chunk'] },
    { slot: 'body', target: 'user', kinds: ['approved_corpus_chunk'] },
  ],
  verify: [
    { slot: 'system', target: 'system', kinds: ['controlled_template'], template: 'verify_system' },
    { slot: 'u_open', target: 'user', kinds: ['controlled_template'], template: 'verify_open' },
    { slot: 'chunk', target: 'user', kinds: ['approved_corpus_chunk'] },
    { slot: 'u_fields', target: 'user', kinds: ['controlled_template'], template: 'verify_fields' },
    { slot: 'fields', target: 'user', kinds: ['derived_from'] },
    { slot: 'u_quote', target: 'user', kinds: ['controlled_template'], template: 'verify_quote' },
    { slot: 'quote', target: 'user', kinds: ['derived_from'] },
    { slot: 'u_close', target: 'user', kinds: ['controlled_template'], template: 'verify_close' },
  ],
};

/** 判定请求 `canonicalJson` 的固定骨架片段(键序固定:chunk_text < fields < quote < source_subject);装配结果与 `canonicalJson(req)` 逐字节比对。 */
export const VERIFY_FRAGMENTS = {
  verify_open: '{"chunk_text":',
  verify_fields: ',"fields":',
  verify_quote: ',"quote":',
  verify_close: '}',
} as const;

export const KEYS_PAYLOAD = [
  'purpose',
  'system',
  'user',
  'max_output_tokens',
  'call_id',
  'attempt',
  'attempt_nonce',
  'destination',
  'adapter',
  'protocol',
  'model',
  'tags',
  'exempt',
].sort();
/** 自有键集合精确相等(与顺序无关;symbol / 不可枚举键算多余)。 */
export const sameKeys = (o: object, want: readonly string[]): boolean => {
  const k = Reflect.ownKeys(o).map(String).sort();
  const w = [...want].sort();
  return k.length === w.length && k.every((x, i) => x === w[i]);
};

export const deepFreeze = <T>(v: T): T => {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
};

const JUDGE_FIELDS = [
  'entity',
  'attribute',
  'statement',
  'value',
  'effective',
  'effective_date',
  'scope',
  'supersedes_target',
];
export const dataProps = (o: unknown): Record<string, unknown> | null => {
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return null;
  // 无原型:普通 `{}` 上给 `__proto__` 赋值不会留下自有键,非法键会在后面的精确键集检查之前被吞掉
  const out = Object.create(null) as Record<string, unknown>;
  for (const k of Reflect.ownKeys(o)) {
    const d = Object.getOwnPropertyDescriptor(o, k);
    if (typeof k !== 'string' || d === undefined || !('value' in d) || !d.enumerable) return null;
    out[k] = d.value;
  }
  return out;
};
/** 判定请求里引文之后的声明片段(§29);没有声明 = 空串,骨架与本功能之前逐字节相同。 */
export const subjectFragment = (s: SourceSubject | undefined): string =>
  s === undefined ? '' : `,"source_subject":${canonicalJson(s)}`;

/** 判定请求的运行时形状:自有数据属性恰为 `chunk_text` / `fields` / `quote`,可另有 `source_subject`(恰两个字符串键),`fields` 的键 ∈ 已发布字段名且值全是字符串。 */
export function judgeRequestOf(r: unknown): JudgeRequest | null {
  const o = dataProps(r);
  if (o === null) return null;
  const declared = Object.hasOwn(o, 'source_subject');
  if (!sameKeys(o, ['chunk_text', 'fields', 'quote', ...(declared ? ['source_subject'] : [])]))
    return null;
  if (typeof o['chunk_text'] !== 'string' || typeof o['quote'] !== 'string') return null;
  const f = dataProps(o['fields']);
  if (f === null) return null;
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) {
    if (!JUDGE_FIELDS.includes(k) || typeof v !== 'string') return null;
    fields[k] = v;
  }
  const req = { chunk_text: o['chunk_text'], quote: o['quote'], fields };
  if (!declared) return deepFreeze(req);
  const s = dataProps(o['source_subject']);
  if (s === null || !sameKeys(s, ['type', 'key'])) return null;
  const { type, key } = s;
  if (typeof type !== 'string' || typeof key !== 'string') return null;
  return deepFreeze({ ...req, source_subject: { type, key } });
}

/**
 * 引文是块的子串:原样子串;json / csv 块里的值按切块器的规范呈现转义(`escDisplay`,与切块器共用)后再比。
 * markdown / text 块只接受原样子串;其余形态 fail-closed 拒。
 */
// MUTATION-ANCHOR: M-S53B-TAG-QUOTE-SUBSTRING(去掉子串检查 -> 非授权块内容的引文被签发 / 放行)
function quoteInChunk(format: string, text: string, quote: string): boolean {
  if (quote.length === 0) return false;
  if (text.includes(quote)) return true;
  return (format === 'json' || format === 'csv') && text.includes(escDisplay(quote));
}

const headOf = (i: ChunkInfo, subjectLine: string): { head: string; fileAt: number } => {
  const pre = `chunk_id: ${i.chunk_id}\n`;
  const line = `file: ${i.file}`;
  return { head: `${pre}${line}\nformat: ${i.format}\n${subjectLine}---\n`, fileAt: pre.length };
};

export function createProvenance(init: ProvenanceInit): Provenance {
  const ctx = sha(canonicalJson({ g: init.grantSha256, c: init.corpusSha256 }));
  const files = new Map(init.files);
  // 主体声明在构造时取一次并固定成文本;之后所有比较都对这份文本
  const subject = init.subject === undefined ? undefined : canonicalJson(init.subject);
  const subjectLine = subject === undefined ? '' : `source_subject: ${subject}\n`;
  const sameDeclaration = (s: SourceSubject | undefined): boolean =>
    (s === undefined ? undefined : canonicalJson(s)) === subject;
  const templates: Record<string, string> = {
    extract_system: init.templates.extract_system,
    verify_system: init.templates.verify_system,
    ...VERIFY_FRAGMENTS,
    // MUTATION-ANCHOR: M-SUBJ-PROV-CLOSE(收尾片段取请求自带的声明 -> 没批过的声明随判定请求发出)
    verify_close: subjectFragment(init.subject) + VERIFY_FRAGMENTS.verify_close,
  };
  const records = new WeakMap<object, RecInfo>();
  const tagInfo = new WeakMap<object, TagInfo>();
  const byText = new Map<string, SourceRecord[]>();
  /** 同一块(同 id / 文件 / 摘要 / 形态 / 文本)只有一条记录:候选记录按**这个块**登记与查询。 */
  const byChunk = new Map<string, SourceRecord>();
  const chunkKey = (c: ChunkFacts): string =>
    canonicalJson([
      c.chunk_id,
      c.file,
      c.file_sha256,
      c.format,
      c.span.start,
      c.span.end,
      sha(c.text),
    ]);
  const candidates = new WeakMap<object, Map<string, SourceRecord>>();
  const produced = new WeakMap<object, Set<string>>();

  const mkRecord = (kind: RecInfo['kind'], info: RecInfo): SourceRecord => {
    const r = Object.freeze({ kind }) as unknown as SourceRecord;
    records.set(r, info);
    return r;
  };
  // MUTATION-ANCHOR: M-S53B-TAG-UNFORGEABLE(承认任意结构相同的对象 / 去掉登记 -> 伪造标签被放行)
  const mkTag = (i: TagInfo): SourceTag => {
    const t = Object.freeze({ kind: i.kind }) as unknown as SourceTag;
    tagInfo.set(t, i);
    return t;
  };
  const chunkInfoOf = (r: unknown): ChunkInfo | null => {
    if (typeof r !== 'object' || r === null) return null;
    const i = records.get(r);
    return i !== undefined && i.kind === 'chunk' && i.ctx === ctx ? i : null;
  };
  const candInfoOf = (r: unknown): CandInfo | null => {
    if (typeof r !== 'object' || r === null) return null;
    const i = records.get(r);
    return i !== undefined && i.kind === 'candidate' && i.ctx === ctx ? i : null;
  };

  const recordChunk = (c: ChunkFacts): SourceRecord | null => {
    const lockSha = files.get(c.file);
    if (lockSha === undefined || lockSha !== c.file_sha256) return null;
    // MUTATION-ANCHOR: M-SUBJ-PROV-CHUNK(不核 -> 块带着没批过的声明也签发)
    if (!sameDeclaration(c.source_subject)) return null;
    if (
      !Number.isInteger(c.span.start) ||
      !Number.isInteger(c.span.end) ||
      c.span.end < c.span.start
    )
      return null;
    const key = chunkKey(c);
    const had = byChunk.get(key);
    if (had !== undefined) return had;
    const info: ChunkInfo = {
      kind: 'chunk',
      ctx,
      chunk_id: c.chunk_id,
      file: c.file,
      format: c.format,
      text: c.text,
      textSha: sha(c.text),
      start: c.span.start,
      end: c.span.end,
    };
    const rec = mkRecord('chunk', info);
    byChunk.set(key, rec);
    const list = byText.get(info.textSha) ?? [];
    list.push(rec);
    byText.set(info.textSha, list);
    return rec;
  };

  const recordCandidate = (
    chunk: SourceRecord,
    quote: string,
    candidateSha256?: string,
  ): SourceRecord | null => {
    const ci = chunkInfoOf(chunk);
    if (ci === null || typeof quote !== 'string' || !quoteInChunk(ci.format, ci.text, quote))
      return null;
    if (candidateSha256 !== undefined) {
      const set = produced.get(chunk) ?? new Set<string>();
      set.add(candidateSha256);
      produced.set(chunk, set);
    }
    const m = candidates.get(chunk) ?? new Map<string, SourceRecord>();
    const have = m.get(quote);
    if (have !== undefined) return have;
    const rec = mkRecord('candidate', { kind: 'candidate', ctx, chunk, quote });
    m.set(quote, rec);
    candidates.set(chunk, m);
    return rec;
  };

  const findCandidate = (
    text: string,
    quote: string,
  ): { chunk: SourceRecord; cand: SourceRecord } | null => {
    for (const chunk of byText.get(sha(text)) ?? []) {
      const cand = candidates.get(chunk)?.get(quote);
      if (cand !== undefined) return { chunk, cand };
    }
    return null;
  };

  const tagOf = (
    kind: TagKind,
    c: { purpose: SendPurpose; call_id: string; attempt: number; nonce: object },
    slot: string,
    text: string,
    extra: { rec?: SourceRecord; templateId?: string } = {},
  ): SourceTag =>
    mkTag({
      kind,
      ctx,
      purpose: c.purpose,
      call_id: c.call_id,
      attempt: c.attempt,
      nonce: c.nonce,
      slot,
      textSha: sha(text),
      ...extra,
    });

  const deny = (reason: ProvenanceDenyReason): { ok: false; reason: ProvenanceDenyReason } => ({
    ok: false,
    reason,
  });

  // ---- 答题(S5.3b-3b):记录签发、槽位表、装配与校验 ----
  const at = init.answer;
  const aq = at === undefined ? new Map<string, string>() : new Map(at.questions);
  const answerTemplate = (id: string): string | undefined => {
    if (at === undefined) return undefined;
    const t = at.templates;
    switch (id) {
      case 'answer_system_wiki':
        return t.system_wiki;
      case 'answer_system_control':
        return t.system_control;
      case 'answer_q_open':
        return t.q_open;
      case 'answer_out_open':
        return t.out_open;
      case 'answer_res_open':
        return t.res_open;
      case 'answer_close':
        return t.close;
      default:
        return id.startsWith('answer_err_') &&
          Object.hasOwn(t.errors, id.slice('answer_err_'.length))
          ? t.errors[id.slice('answer_err_'.length)]
          : undefined;
    }
  };
  const infoOf = <K extends RecInfo['kind']>(
    r: unknown,
    kind: K,
  ): Extract<RecInfo, { kind: K }> | null => {
    if (typeof r !== 'object' || r === null) return null;
    const i = records.get(r);
    return i !== undefined && i.kind === kind && i.ctx === ctx
      ? (i as Extract<RecInfo, { kind: K }>)
      : null;
  };
  const isArm = (a: unknown): a is 'wiki' | 'control' => a === 'wiki' || a === 'control';

  const recordQuestion = (id: string): SourceRecord | null => {
    if (typeof id !== 'string' || !aq.has(id)) return null;
    const text = aq.get(id) as string;
    return mkRecord('question', { kind: 'question', ctx, id, text });
  };
  const recordOutput = (
    question: SourceRecord,
    arm: 'wiki' | 'control',
    text: string,
  ): SourceRecord | null => {
    if (infoOf(question, 'question') === null || !isArm(arm) || typeof text !== 'string')
      return null;
    return mkRecord('output', { kind: 'output', ctx, q: question, arm, text });
  };
  const recordWiki = (question: SourceRecord, text: string): SourceRecord | null => {
    if (infoOf(question, 'question') === null || typeof text !== 'string') return null;
    return mkRecord('wiki', { kind: 'wiki', ctx, q: question, text });
  };
  const recordToolError = (question: SourceRecord, code: string): SourceRecord | null => {
    if (infoOf(question, 'question') === null || typeof code !== 'string') return null;
    if (answerTemplate(`answer_err_${code}`) === undefined) return null;
    return mkRecord('toolerr', { kind: 'toolerr', ctx, q: question, code });
  };
  /** 块正文必须是该文件文本的整文(read)或逐行命中(grep:`<n>:<第 n 行>`,n 严格递增)。 */
  const bodyDerives = (b: ExcerptInput): boolean => {
    if (b.derivation === 'read') return b.body === b.fileText;
    if (b.derivation !== 'grep' || b.body === '') return false;
    const fl = b.fileText.split('\n');
    let last = 0;
    for (const line of b.body.split('\n')) {
      const m = /^([1-9][0-9]{0,8}):/.exec(line);
      if (m === null) return false;
      const n = Number(m[1]);
      if (n <= last || n > fl.length || line.slice(m[0].length) !== fl[n - 1]) return false;
      last = n;
    }
    return true;
  };
  // MUTATION-ANCHOR: M-S53B3B-EXCERPT-DERIVES(不核块正文与锁内文件文本的派生关系 -> 臂可以把任意文本冒充成锁内文件的摘录)
  const recordExcerpt = (
    question: SourceRecord,
    blocks: readonly ExcerptInput[],
  ): SourceRecord | null => {
    if (infoOf(question, 'question') === null || !Array.isArray(blocks) || blocks.length === 0)
      return null;
    let text = '';
    const exempt: Array<{ start: number; end: number }> = [];
    // 每个块的字段只读一次成局部快照:校验与渲染用同一份值(带 getter 的块不能在两次读取之间换内容)
    const n = blocks.length;
    for (let i = 0; i < n; i++) {
      const raw = blocks[i];
      if (typeof raw !== 'object' || raw === null) return null;
      const b: ExcerptInput = {
        file: raw.file,
        fileText: raw.fileText,
        body: raw.body,
        derivation: raw.derivation,
      };
      if (
        typeof b.file !== 'string' ||
        typeof b.fileText !== 'string' ||
        typeof b.body !== 'string'
      )
        return null;
      if (/[\r\n]/.test(b.file)) return null;
      // 摘要按 UTF-8 算:孤立代理项会被编码成 U+FFFD,与锁内真正的 U+FFFD 同摘要 -> 非良构文本先拒
      // MUTATION-ANCHOR: M-S53B3B-EXCERPT-WELLFORMED(去掉 -> 与锁内文本不同的字符串以同一摘要签发)
      if (/\p{Cs}/u.test(b.fileText) || /\p{Cs}/u.test(b.body)) return null;
      const lockSha = files.get(b.file);
      if (lockSha === undefined || sha(b.fileText) !== lockSha || !bodyDerives(b)) return null;
      if (text !== '') text += '\n';
      const start = text.length;
      text += `file: ${b.file}\n${b.body}`;
      exempt.push({ start, end: start + 'file: '.length + b.file.length });
    }
    return mkRecord('excerpt', { kind: 'excerpt', ctx, q: question, text, exempt });
  };

  type AnswerSend = Extract<SendSpec, { send: 'answer' }>;
  type Part = {
    slot: string;
    target: 'system' | 'user';
    text: string;
    kind: TagKind;
    extra: { rec?: SourceRecord; templateId?: string };
    exempt?: ReadonlyArray<{ start: number; end: number }>;
  };
  const answerSystemId = (arm: 'wiki' | 'control'): string => `answer_system_${arm}`;

  const assembleAnswer = (
    send: AnswerSend,
    c: { purpose: SendPurpose; call_id: string; attempt: number; nonce: object },
  ): AssembleResult => {
    if (at === undefined) return deny('purpose');
    if (!sameKeys(send, ['send', 'arm', 'question', 'turns'])) return deny('shape');
    if (!isArm(send.arm) || !Array.isArray(send.turns) || send.turns.length > ANSWER_MAX_TURNS)
      return deny('shape');
    const qi = infoOf(send.question, 'question');
    if (qi === null) return deny('record');
    const arm = send.arm;
    const tpl = (id: string): string => answerTemplate(id) as string;
    const parts: Part[] = [
      {
        slot: 'system',
        target: 'system',
        text: tpl(answerSystemId(arm)),
        kind: 'controlled_template',
        extra: { templateId: answerSystemId(arm) },
      },
      {
        slot: 'q_open',
        target: 'user',
        text: tpl('answer_q_open'),
        kind: 'controlled_template',
        extra: { templateId: 'answer_q_open' },
      },
      {
        slot: 'question',
        target: 'user',
        text: JSON.stringify(qi.text),
        kind: 'frozen_question',
        extra: { rec: send.question },
      },
    ];
    for (const [i, turn] of send.turns.entries()) {
      if (!sameKeys(turn, ['output', 'result'])) return deny('shape');
      const oi = infoOf(turn.output, 'output');
      if (oi === null) return deny('record');
      if (oi.q !== send.question || oi.arm !== arm) return deny('chain');
      parts.push(
        {
          slot: `out_open_${i}`,
          target: 'user',
          text: tpl('answer_out_open'),
          kind: 'controlled_template',
          extra: { templateId: 'answer_out_open' },
        },
        {
          slot: `out_${i}`,
          target: 'user',
          text: JSON.stringify(oi.text),
          kind: 'derived_from',
          extra: { rec: turn.output },
        },
        {
          slot: `res_open_${i}`,
          target: 'user',
          text: tpl('answer_res_open'),
          kind: 'controlled_template',
          extra: { templateId: 'answer_res_open' },
        },
      );
      const wi = infoOf(turn.result, 'wiki');
      const xi = infoOf(turn.result, 'excerpt');
      const ei = infoOf(turn.result, 'toolerr');
      if (wi !== null && arm === 'wiki' && wi.q === send.question)
        parts.push({
          slot: `res_${i}`,
          target: 'user',
          text: wi.text,
          kind: 'derived_from',
          extra: { rec: turn.result },
        });
      else if (xi !== null && arm === 'control' && xi.q === send.question)
        parts.push({
          slot: `res_${i}`,
          target: 'user',
          text: xi.text,
          kind: 'approved_corpus_chunk',
          extra: { rec: turn.result },
          exempt: xi.exempt,
        });
      else if (ei !== null && ei.q === send.question)
        parts.push({
          slot: `res_${i}`,
          target: 'user',
          text: tpl(`answer_err_${ei.code}`),
          kind: 'controlled_template',
          extra: { templateId: `answer_err_${ei.code}` },
        });
      else return deny(xi !== null || wi !== null || ei !== null ? 'chain' : 'record');
    }
    parts.push({
      slot: 'close',
      target: 'user',
      text: tpl('answer_close'),
      kind: 'controlled_template',
      extra: { templateId: 'answer_close' },
    });
    let userAt = 0;
    let user = '';
    let system = '';
    const slots: PayloadSlot[] = [];
    const exempt: ExemptRange[] = [];
    for (const p of parts) {
      const start = p.target === 'system' ? 0 : userAt;
      if (p.target === 'system') system = p.text;
      else {
        user += p.text;
        userAt += p.text.length;
      }
      for (const e of p.exempt ?? [])
        exempt.push({ slot: 'user', start: start + e.start, end: start + e.end });
      slots.push(
        Object.freeze({
          slot: p.slot,
          target: p.target,
          start,
          end: start + p.text.length,
          tag: tagOf(p.kind, c, p.slot, p.text, p.extra),
        }),
      );
    }
    return {
      ok: true,
      system,
      user,
      tags: Object.freeze(slots),
      exempt: Object.freeze(exempt.map((x) => Object.freeze(x))),
    };
  };

  const verifyAnswer = (p: FinalPayload): VerifyResult => {
    if (at === undefined) return deny('purpose');
    const n = p.tags.length;
    if (n < 4 || (n - 4) % 4 !== 0 || (n - 4) / 4 > ANSWER_MAX_TURNS) return deny('layout');
    const turns = (n - 4) / 4;
    const slotOf = (i: number): { slot: string; kinds: readonly TagKind[] } => {
      if (i === 0) return { slot: 'system', kinds: ['controlled_template'] };
      if (i === 1) return { slot: 'q_open', kinds: ['controlled_template'] };
      if (i === 2) return { slot: 'question', kinds: ['frozen_question'] };
      if (i === n - 1) return { slot: 'close', kinds: ['controlled_template'] };
      const t = Math.floor((i - 3) / 4);
      const r = (i - 3) % 4;
      return r === 0
        ? { slot: `out_open_${t}`, kinds: ['controlled_template'] }
        : r === 1
          ? { slot: `out_${t}`, kinds: ['derived_from'] }
          : r === 2
            ? { slot: `res_open_${t}`, kinds: ['controlled_template'] }
            : {
                slot: `res_${t}`,
                kinds: ['controlled_template', 'derived_from', 'approved_corpus_chunk'],
              };
    };
    const seen = new Set<object>();
    const cursor = { system: 0, user: 0 };
    const infos: TagInfo[] = [];
    const texts: string[] = [];
    const starts: number[] = [];
    for (let i = 0; i < n; i++) {
      const rule = slotOf(i);
      const s = p.tags[i] as PayloadSlot;
      if (
        typeof s !== 'object' ||
        s === null ||
        !sameKeys(s, ['slot', 'target', 'start', 'end', 'tag'])
      )
        return deny('shape');
      const target = i === 0 ? 'system' : 'user';
      if (s.slot !== rule.slot || s.target !== target) return deny('layout');
      const body = target === 'system' ? p.system : p.user;
      if (
        s.start !== cursor[target] ||
        !Number.isInteger(s.end) ||
        s.end < s.start ||
        s.end > body.length
      )
        return deny('layout');
      cursor[target] = s.end;
      const t = typeof s.tag === 'object' && s.tag !== null ? tagInfo.get(s.tag) : undefined;
      if (t === undefined) return deny('tag');
      if (seen.has(s.tag)) return deny('layout');
      seen.add(s.tag);
      if (t.ctx !== ctx) return deny('context');
      if (t.purpose !== 'answer' || t.slot !== rule.slot || !rule.kinds.includes(t.kind))
        return deny('layout');
      if (t.attempt !== p.attempt || t.call_id !== p.call_id || t.nonce !== p.attempt_nonce)
        return deny('attempt');
      const text = body.slice(s.start, s.end);
      if (sha(text) !== t.textSha) return deny('bytes');
      infos.push(t);
      texts.push(text);
      starts.push(s.start);
    }
    if (cursor.system !== p.system.length || cursor.user !== p.user.length) return deny('layout');
    const tmplOk = (i: number, id: string): boolean => {
      const t = infos[i] as TagInfo;
      const want = answerTemplate(id);
      return t.templateId === id && want !== undefined && texts[i] === want;
    };
    const arm: 'wiki' | 'control' | null = tmplOk(0, answerSystemId('wiki'))
      ? 'wiki'
      : tmplOk(0, answerSystemId('control'))
        ? 'control'
        : null;
    if (arm === null) return deny('bytes');
    if (!tmplOk(1, 'answer_q_open') || !tmplOk(n - 1, 'answer_close')) return deny('bytes');
    // 题:记录必须是本实例签发的题,文本必须仍等于装配时的冻结题集(不是调用方给的)
    const qrec = (infos[2] as TagInfo).rec;
    const qi = infoOf(qrec, 'question');
    if (qi === null || qrec === undefined) return deny('record');
    // MUTATION-ANCHOR: M-S53B3B-QUESTION-FROZEN-BOUND(不核题文本与冻结题集 -> 题文本可以被换成冻结题集以外的字节)
    if (aq.get(qi.id) !== qi.text || texts[2] !== JSON.stringify(qi.text)) return deny('bytes');
    const exempt: Array<{ start: number; end: number }> = [];
    for (let k = 0; k < turns; k++) {
      const base = 3 + 4 * k;
      if (!tmplOk(base, 'answer_out_open') || !tmplOk(base + 2, 'answer_res_open'))
        return deny('bytes');
      // 上一轮输出:derived_from 记录,绑同一题与同一臂,文本逐字节等于记录
      // MUTATION-ANCHOR: M-S53B3B-TAG-DERIVED-OUTPUT(不核回灌的模型输出与其记录 -> 回灌内容可被篡改 / 换题的输出可混入)
      const oi = infoOf((infos[base + 1] as TagInfo).rec, 'output');
      if (oi === null) return deny('record');
      if (oi.q !== qrec || oi.arm !== arm) return deny('chain');
      if (texts[base + 1] !== JSON.stringify(oi.text)) return deny('bytes');
      const rt = infos[base + 3] as TagInfo;
      if (rt.kind === 'controlled_template') {
        if (rt.templateId === undefined || !rt.templateId.startsWith('answer_err_'))
          return deny('bytes');
        if (!tmplOk(base + 3, rt.templateId)) return deny('bytes');
      } else if (rt.kind === 'derived_from') {
        const wi = infoOf(rt.rec, 'wiki');
        if (wi === null) return deny('record');
        if (arm !== 'wiki' || wi.q !== qrec) return deny('chain');
        if (texts[base + 3] !== wi.text) return deny('bytes');
      } else {
        const xi = infoOf(rt.rec, 'excerpt');
        if (xi === null) return deny('record');
        if (arm !== 'control' || xi.q !== qrec) return deny('chain');
        if (texts[base + 3] !== xi.text) return deny('bytes');
        const off = starts[base + 3] as number;
        for (const e of xi.exempt) exempt.push({ start: off + e.start, end: off + e.end });
      }
    }
    // 路径熵豁免区间:恰等于各块头 `file: <锁内路径>` 行的最终字节区间(只由拼装器产生,不按字符串全局忽略)
    // MUTATION-ANCHOR: M-S53B3B-ANSWER-EXEMPT-HEADER-ONLY(豁免区间放宽 / 不核 -> 工具结果正文或模型输出里的同串被当作路径头豁免)
    if (p.exempt.length !== exempt.length) return deny('exempt');
    for (const [i, e] of exempt.entries()) {
      const g = p.exempt[i];
      if (
        g === undefined ||
        !sameKeys(g, ['slot', 'start', 'end']) ||
        g.slot !== 'user' ||
        g.start !== e.start ||
        g.end !== e.end ||
        !p.user.slice(e.start, e.end).startsWith('file: ') ||
        !files.has(p.user.slice(e.start + 'file: '.length, e.end))
      )
        return deny('exempt');
    }
    return { ok: true };
  };

  const assemble: ProvenanceGate['assemble'] = (send, c): AssembleResult => {
    try {
      if (
        typeof send === 'object' &&
        send !== null &&
        send.send === 'answer' &&
        c.purpose === 'answer'
      )
        return assembleAnswer(send, c);
      if (typeof send !== 'object' || send === null) return deny('no_send');
      if (send.send !== c.purpose) return deny('purpose');
      if (c.purpose === 'extract') {
        const s = send as Extract<SendSpec, { send: 'extract' }>;
        if (!sameKeys(s, ['send', 'chunk'])) return deny('shape');
        const ci = chunkInfoOf(s.chunk);
        if (ci === null) return deny('record');
        const { head, fileAt } = headOf(ci, subjectLine);
        const sys = templates['extract_system'] as string;
        const user = head + ci.text;
        const slots: PayloadSlot[] = [
          {
            slot: 'system',
            target: 'system',
            start: 0,
            end: sys.length,
            tag: tagOf('controlled_template', c, 'system', sys, { templateId: 'extract_system' }),
          },
          {
            slot: 'head',
            target: 'user',
            start: 0,
            end: head.length,
            tag: tagOf('approved_corpus_chunk', c, 'head', head, { rec: s.chunk }),
          },
          {
            slot: 'body',
            target: 'user',
            start: head.length,
            end: user.length,
            tag: tagOf('approved_corpus_chunk', c, 'body', ci.text, { rec: s.chunk }),
          },
        ];
        const exempt: ExemptRange[] = [
          { slot: 'user', start: fileAt, end: fileAt + `file: ${ci.file}`.length },
        ];
        return {
          ok: true,
          system: sys,
          user,
          tags: Object.freeze(slots.map((x) => Object.freeze(x))),
          exempt: Object.freeze(exempt.map((x) => Object.freeze(x))),
        };
      }
      if (c.purpose === 'verify') {
        const s = send as Extract<SendSpec, { send: 'verify' }>;
        if (!sameKeys(s, ['send', 'chunk', 'candidate', 'request'])) return deny('shape');
        const ci = chunkInfoOf(s.chunk);
        const ki = candInfoOf(s.candidate);
        if (ci === null || ki === null) return deny('record');
        if (ki.chunk !== s.chunk) return deny('chain');
        const req = s.request;
        if (req.chunk_text !== ci.text || req.quote !== ki.quote) return deny('chain');
        const parts = {
          open: VERIFY_FRAGMENTS.verify_open,
          chunk: JSON.stringify(req.chunk_text),
          fields_t: VERIFY_FRAGMENTS.verify_fields,
          fields: canonicalJson(req.fields),
          quote_t: VERIFY_FRAGMENTS.verify_quote,
          quote: JSON.stringify(req.quote),
          close: templates['verify_close'] as string,
        };
        const user = Object.values(parts).join('');
        // 装配结果必须与既有判定请求序列化逐字节相同(发送字节不因来源机制改变)
        if (user !== canonicalJson(req)) return deny('layout');
        const sys = templates['verify_system'] as string;
        const seq: Array<
          [string, 'system' | 'user', string, TagKind, { rec?: SourceRecord; templateId?: string }]
        > = [
          ['system', 'system', sys, 'controlled_template', { templateId: 'verify_system' }],
          ['u_open', 'user', parts.open, 'controlled_template', { templateId: 'verify_open' }],
          ['chunk', 'user', parts.chunk, 'approved_corpus_chunk', { rec: s.chunk }],
          [
            'u_fields',
            'user',
            parts.fields_t,
            'controlled_template',
            { templateId: 'verify_fields' },
          ],
          ['fields', 'user', parts.fields, 'derived_from', { rec: s.candidate }],
          ['u_quote', 'user', parts.quote_t, 'controlled_template', { templateId: 'verify_quote' }],
          ['quote', 'user', parts.quote, 'derived_from', { rec: s.candidate }],
          ['u_close', 'user', parts.close, 'controlled_template', { templateId: 'verify_close' }],
        ];
        let at = 0;
        const slots = seq.map(([slot, target, text, kind, extra]) => {
          const start = target === 'system' ? 0 : at;
          if (target === 'user') at += text.length;
          return Object.freeze({
            slot,
            target,
            start,
            end: start + text.length,
            tag: tagOf(kind, c, slot, text, extra),
          });
        });
        return {
          ok: true,
          system: sys,
          user,
          tags: Object.freeze(slots),
          exempt: Object.freeze([]),
        };
      }
      return deny('purpose');
    } catch {
      return deny('shape');
    }
  };

  const captureAnswer = (send: object): SendSpec | null => {
    const s = dataProps(send);
    if (s === null || !sameKeys(s, ['send', 'arm', 'question', 'turns'])) return null;
    const arm = s['arm'];
    const list = s['turns'];
    if (s['send'] !== 'answer' || !isArm(arm) || !Array.isArray(list)) return null;
    // 长度只读一次,核过的那个值就是循环上限;按下标的数据属性复制,不调用输入自带的迭代器与下标 getter
    // MUTATION-ANCHOR: M-S53B3B-CAPTURE-LEN-ONCE(核一次、循环再读一次 -> 两次给不同长度的代理绕过轮数上限)
    const len: unknown = list.length;
    if (!Number.isSafeInteger(len) || (len as number) < 0 || (len as number) > ANSWER_MAX_TURNS)
      return null;
    const turns: Array<{ output: SourceRecord; result: SourceRecord }> = [];
    for (let i = 0; i < (len as number); i++) {
      const t = dataProps(Object.getOwnPropertyDescriptor(list, String(i))?.value);
      if (t === null || !sameKeys(t, ['output', 'result'])) return null;
      turns.push(
        Object.freeze({ output: t['output'] as SourceRecord, result: t['result'] as SourceRecord }),
      );
    }
    return Object.freeze({
      send: 'answer',
      arm,
      question: s['question'] as SourceRecord,
      turns: Object.freeze(turns),
    });
  };

  const capture: ProvenanceGate['capture'] = (send) => {
    try {
      if (typeof send !== 'object' || send === null) return null;
      // 判别字段只按自有**数据**属性取一次:访问器 / 缺失 / 继承来的一律拒,之后不再读 `send.send`(不执行 getter)
      // MUTATION-ANCHOR: M-S53B3B-CAPTURE-DISCRIMINANT(改回普通读取 -> 来源校验执行调用方的 getter)
      const d = Object.getOwnPropertyDescriptor(send, 'send');
      if (d === undefined || !('value' in d)) return null;
      const which: unknown = d.value;
      if (which === 'answer') return captureAnswer(send);
      if (which === 'extract') {
        const x = send as Extract<SendSpec, { send: 'extract' }>;
        if (!sameKeys(x, ['send', 'chunk'])) return null;
        return Object.freeze({ send: 'extract', chunk: x.chunk });
      }
      if (which === 'verify') {
        const x = send as Extract<SendSpec, { send: 'verify' }>;
        if (!sameKeys(x, ['send', 'chunk', 'candidate', 'request'])) return null;
        const request = judgeRequestOf(x.request);
        if (request === null) return null;
        return Object.freeze({
          send: 'verify',
          chunk: x.chunk,
          candidate: x.candidate,
          request,
        });
      }
      return null;
    } catch {
      return null;
    }
  };

  const verify = (p: FinalPayload): VerifyResult => {
    try {
      if (typeof p !== 'object' || p === null || !sameKeys(p, KEYS_PAYLOAD)) return deny('shape');
      if (typeof p.system !== 'string' || typeof p.user !== 'string') return deny('shape');
      if (typeof p.attempt_nonce !== 'object' || p.attempt_nonce === null) return deny('shape');
      if (!Array.isArray(p.tags) || !Array.isArray(p.exempt)) return deny('shape');
      if (p.purpose === 'answer') return verifyAnswer(p);
      const layout = (LAYOUT as Record<string, readonly SlotRule[] | undefined>)[p.purpose];
      if (layout === undefined) return deny('purpose');
      if (p.tags.length !== layout.length) return deny('layout');
      const seen = new Set<object>();
      const cursor = { system: 0, user: 0 };
      const bytes: Record<string, string> = {};
      let chunkRec: SourceRecord | undefined;
      for (let i = 0; i < layout.length; i++) {
        const rule = layout[i] as SlotRule;
        const s = p.tags[i] as PayloadSlot;
        if (
          typeof s !== 'object' ||
          s === null ||
          !sameKeys(s, ['slot', 'target', 'start', 'end', 'tag'])
        )
          return deny('shape');
        if (s.slot !== rule.slot || s.target !== rule.target) return deny('layout');
        // 首尾相接、恰好铺满:不留未标注的字节,不重叠
        const body = rule.target === 'system' ? p.system : p.user;
        if (
          s.start !== cursor[rule.target] ||
          !Number.isInteger(s.end) ||
          s.end < s.start ||
          s.end > body.length
        )
          return deny('layout');
        cursor[rule.target] = s.end;
        const t = typeof s.tag === 'object' && s.tag !== null ? tagInfo.get(s.tag) : undefined;
        // MUTATION-ANCHOR: M-S53B-TAG-UNKNOWN-DENY(未登记的标签当作可信 -> 伪造 / 未知标签放行)
        if (t === undefined) return deny('tag');
        // 合成对标签只属合成实例(`model/synthetic-provenance.ts`):真语料闸显式拒,不靠「登记表里没有」的隐含结论
        if (t.kind === 'approved_synthetic_pair') return deny('tag');
        if (seen.has(s.tag)) return deny('layout');
        seen.add(s.tag);
        // MUTATION-ANCHOR: M-S53B-TAG-CONTEXT-BOUND(不核上下文 / 用途 / 槽位 / 尝试 -> 跨 grant、跨用途、跨槽或旧尝试的标签复用被放行)
        if (t.ctx !== ctx) return deny('context');
        if (t.purpose !== p.purpose || t.slot !== rule.slot || !rule.kinds.includes(t.kind))
          return deny('layout');
        // MUTATION-ANCHOR: M-S53B-TAG-ATTEMPT-TOKEN(不核管线持有的尝试令牌 -> 同号的另一次装配的标签可混入本次载荷)
        if (t.attempt !== p.attempt || t.call_id !== p.call_id || t.nonce !== p.attempt_nonce)
          return deny('attempt');
        const text = body.slice(s.start, s.end);
        // MUTATION-ANCHOR: M-S53B-TAG-BYTE-BIND(不重算摘要 -> 改一个字节的载荷仍被放行)
        if (sha(text) !== t.textSha) return deny('bytes');
        bytes[rule.slot] = text;
        if (t.kind === 'controlled_template') {
          // MUTATION-ANCHOR: M-S53B-TAG-TEMPLATE-NO-DATA(模板槽接受调用方文本 -> 数据冒充模板)
          const want = rule.template === undefined ? undefined : templates[rule.template];
          if (t.templateId !== rule.template || want === undefined || text !== want)
            return deny('bytes');
        } else {
          const ri = t.rec;
          if (t.kind === 'approved_corpus_chunk') {
            const ci = chunkInfoOf(ri);
            if (ci === null || ri === undefined) return deny('record');
            if (files.get(ci.file) === undefined) return deny('record');
            if (chunkRec !== undefined && chunkRec !== ri) return deny('chain');
            chunkRec = ri;
            const want =
              rule.slot === 'head'
                ? headOf(ci, subjectLine).head
                : rule.slot === 'body'
                  ? ci.text
                  : JSON.stringify(ci.text);
            if (text !== want) return deny('bytes');
          }
        }
      }
      if (cursor.system !== p.system.length || cursor.user !== p.user.length) return deny('layout');
      // 追溯链:derived_from 的候选记录必须属于同一授权链里**同一个**块,且引文是该块的子串
      if (p.purpose === 'verify') {
        // MUTATION-ANCHOR: M-S53B-TAG-DERIVED-CHAIN(不核候选记录与块记录同源 -> 链断的候选被放行)
        const ci = chunkRec === undefined ? null : chunkInfoOf(chunkRec);
        if (ci === null) return deny('chain');
        const recOf = (slot: string): SourceRecord | undefined =>
          tagInfo.get((p.tags.find((x) => x.slot === slot) as PayloadSlot).tag)?.rec;
        const cand = recOf('quote');
        if (cand === undefined || recOf('fields') !== cand) return deny('chain');
        const ki = candInfoOf(cand);
        if (ki === null || ki.chunk !== chunkRec) return deny('chain');
        if (!quoteInChunk(ci.format, ci.text, ki.quote)) return deny('chain');
        if (bytes['quote'] !== JSON.stringify(ki.quote)) return deny('bytes');
        if (p.exempt.length !== 0) return deny('exempt');
      } else {
        // extract:恰一个豁免区间,且恰是头槽里的 `file: <锁内路径>` 行
        const ci = chunkRec === undefined ? null : chunkInfoOf(chunkRec);
        if (ci === null) return deny('chain');
        const { fileAt } = headOf(ci, subjectLine);
        const e = p.exempt[0];
        if (
          p.exempt.length !== 1 ||
          e === undefined ||
          !sameKeys(e, ['slot', 'start', 'end']) ||
          e.slot !== 'user' ||
          e.start !== fileAt ||
          e.end !== fileAt + `file: ${ci.file}`.length ||
          p.user.slice(e.start, e.end) !== `file: ${ci.file}`
        )
          return deny('exempt');
      }
      return { ok: true };
    } catch {
      return deny('shape');
    }
  };

  return {
    gate: { capture, assemble, verify },
    recordChunk,
    recordCandidate,
    hasCandidates(c, cands) {
      // 只查这个块自己的记录(同文本的别的块有证据不算);块没签发过 / 没有候选 = 没有产出证据;
      // 命中的每条候选必须是该块产出时登记过的**完整候选**(只引文相同不算)
      const rec = byChunk.get(chunkKey(c));
      const have = rec === undefined ? undefined : produced.get(rec);
      return (
        have !== undefined &&
        cands.length > 0 &&
        cands.every((x) => have.has(sha(canonicalJson(x))))
      );
    },
    extractSend: (chunk) => Object.freeze({ send: 'extract', chunk }),
    recordQuestion,
    recordOutput,
    recordWiki,
    recordExcerpt,
    recordToolError,
    answerSend: (arm, question, turns) =>
      Object.freeze({
        send: 'answer',
        arm,
        question,
        turns: Object.freeze(
          turns.map((t) => Object.freeze({ output: t.output, result: t.result })),
        ),
      }),
    verifySend(req) {
      let request: JudgeRequest | null;
      try {
        request = judgeRequestOf(req);
      } catch {
        return null;
      }
      if (request === null) return null;
      // MUTATION-ANCHOR: M-SUBJ-PROV-REQUEST(不核 -> 声明与批准的不同的判定请求进入装配)
      if (!sameDeclaration(request.source_subject)) return null;
      const f = findCandidate(request.chunk_text, request.quote);
      if (f === null) return null;
      return Object.freeze({ send: 'verify', chunk: f.chunk, candidate: f.cand, request });
    },
  };
}
