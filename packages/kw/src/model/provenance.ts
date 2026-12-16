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
import type { Candidate, Chunk, JudgeRequest } from '../ports/types.js';
import { escDisplay } from '../util/display-esc.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';

/** 受控模板 id -> 文本:由组合根在装配时给定(类型上没有调用方数据入口)。 */
export type SendTemplates = { readonly extract_system: string; readonly verify_system: string };

export type ProvenanceInit = {
  /** 授权链摘要(`OwnerGrant` 的 sha256)与已验证语料(锁)摘要:二者拼成上下文,标签 / 记录跨上下文复用即拒。 */
  grantSha256: string;
  corpusSha256: string;
  /** 锁内文件:逻辑路径(`<源 id>/<锁内路径>`)-> 文件 sha256。 */
  files: ReadonlyMap<string, string>;
  templates: SendTemplates;
};

export type ChunkFacts = Pick<
  Chunk,
  'chunk_id' | 'file' | 'file_sha256' | 'format' | 'span' | 'text'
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

/** 判定请求 `canonicalJson` 的固定骨架片段(键序固定:chunk_text < fields < quote);装配结果与 `canonicalJson(req)` 逐字节比对。 */
const VERIFY_FRAGMENTS = {
  verify_open: '{"chunk_text":',
  verify_fields: ',"fields":',
  verify_quote: ',"quote":',
  verify_close: '}',
} as const;

const KEYS_PAYLOAD = [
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
const sameKeys = (o: object, want: readonly string[]): boolean => {
  const k = Reflect.ownKeys(o).map(String).sort();
  const w = [...want].sort();
  return k.length === w.length && k.every((x, i) => x === w[i]);
};

const deepFreeze = <T>(v: T): T => {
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
const dataProps = (o: unknown): Record<string, unknown> | null => {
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
/** 判定请求的运行时形状:自有数据属性恰为 `chunk_text` / `fields` / `quote`,`fields` 的键 ∈ 已发布字段名且值全是字符串。 */
function judgeRequestOf(r: unknown): JudgeRequest | null {
  const o = dataProps(r);
  if (o === null || !sameKeys(o, ['chunk_text', 'fields', 'quote'])) return null;
  if (typeof o['chunk_text'] !== 'string' || typeof o['quote'] !== 'string') return null;
  const f = dataProps(o['fields']);
  if (f === null) return null;
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) {
    if (!JUDGE_FIELDS.includes(k) || typeof v !== 'string') return null;
    fields[k] = v;
  }
  return deepFreeze({ chunk_text: o['chunk_text'], quote: o['quote'], fields });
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

const headOf = (i: ChunkInfo): { head: string; fileAt: number } => {
  const pre = `chunk_id: ${i.chunk_id}\n`;
  const line = `file: ${i.file}`;
  return { head: `${pre}${line}\nformat: ${i.format}\n---\n`, fileAt: pre.length };
};

export function createProvenance(init: ProvenanceInit): Provenance {
  const ctx = sha(canonicalJson({ g: init.grantSha256, c: init.corpusSha256 }));
  const files = new Map(init.files);
  const templates: Record<string, string> = {
    extract_system: init.templates.extract_system,
    verify_system: init.templates.verify_system,
    ...VERIFY_FRAGMENTS,
  };
  const records = new WeakMap<object, ChunkInfo | CandInfo>();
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

  const mkRecord = (kind: 'chunk' | 'candidate', info: ChunkInfo | CandInfo): SourceRecord => {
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

  const assemble: ProvenanceGate['assemble'] = (send, c): AssembleResult => {
    try {
      if (typeof send !== 'object' || send === null) return deny('no_send');
      if (send.send !== c.purpose) return deny('purpose');
      if (c.purpose === 'extract') {
        const s = send as Extract<SendSpec, { send: 'extract' }>;
        if (!sameKeys(s, ['send', 'chunk'])) return deny('shape');
        const ci = chunkInfoOf(s.chunk);
        if (ci === null) return deny('record');
        const { head, fileAt } = headOf(ci);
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
          close: VERIFY_FRAGMENTS.verify_close,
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

  const capture: ProvenanceGate['capture'] = (send) => {
    try {
      if (typeof send !== 'object' || send === null) return null;
      if (send.send === 'extract') {
        if (!sameKeys(send, ['send', 'chunk'])) return null;
        return Object.freeze({ send: 'extract', chunk: send.chunk });
      }
      if (send.send === 'verify') {
        if (!sameKeys(send, ['send', 'chunk', 'candidate', 'request'])) return null;
        const request = judgeRequestOf(send.request);
        if (request === null) return null;
        return Object.freeze({
          send: 'verify',
          chunk: send.chunk,
          candidate: send.candidate,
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
                ? headOf(ci).head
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
        const { fileAt } = headOf(ci);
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
    verifySend(req) {
      let request: JudgeRequest | null;
      try {
        request = judgeRequestOf(req);
      } catch {
        return null;
      }
      if (request === null) return null;
      const f = findCandidate(request.chunk_text, request.quote);
      if (f === null) return null;
      return Object.freeze({ send: 'verify', chunk: f.chunk, candidate: f.cand, request });
    },
  };
}
