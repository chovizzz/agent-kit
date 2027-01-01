/**
 * 合成批的来源标签(CONTRACT §19.26-w5,G11 合成对形态)。只依赖 `ports/` 与纯函数;与真语料的来源标签实例是**两个互不通用的实例类型**:
 * 合成实例的登记表里只有冻结对集内的对(装配时一次建好),没有「签发入口」可给集外的对补签。
 *
 * - `verifySend(req)`:判定请求的**逐字节**(规范序列化)必须等于对集内某一对的请求,否则 null(集外的对不签发);
 * - `gate.assemble`:按固定槽位表生成 `system` / `user`;`chunk` / `fields` / `quote` 三个数据槽都绑**同一对**的规范摘要
 *   (`sha256(canonicalJson({id, chunk_text, quote, fields[, source_subject]}))`;对带主体声明时,声明并在引文槽的字节里,§29),其余槽是受控模板 / 骨架片段;
 * - `gate.verify`:只信本实例登记的对象与重算值——槽位表、首尾相接铺满、标签归属 / 上下文 / 尝试令牌、三数据槽绑同一对且摘要等于该对、
 *   每个槽的字节**逐字节重算自对集里的对 / 受控模板**(不是自标签里取;首尾相接铺满,所以整串无多余字节)。任一字节被改 → 拒。
 * 装配时拒绝重复(同 id / 同请求字节):重复的请求字节会让 `call_id = v-<sha(user)>` 撞键(同键预留幂等语义下两对合并)。
 */
import type {
  AssembleResult,
  FinalPayload,
  PayloadSlot,
  ProvenanceDenyReason,
  ProvenanceGate,
  SendSpec,
  SourceRecord,
  SourceTag,
  TagKind,
  VerifyResult,
} from '../ports/provenance.js';
import { KwError } from '../ports/errors.js';
import type { JudgeRequest, SourceSubject } from '../ports/types.js';
import { canonicalJson, sha256Hex } from '../util/hash.js';
import {
  deepFreeze,
  judgeRequestOf,
  KEYS_PAYLOAD,
  sameKeys,
  subjectFragment,
  VERIFY_FRAGMENTS,
} from './provenance.js';

/** 冻结对集里一对的最小事实(`eval/judge-pairs.ts` 的 `JudgePair` 是它的超集)。 */
export type SyntheticPairFacts = {
  id: string;
  chunk_text: string;
  quote: string;
  fields: Readonly<Record<string, string | undefined>>;
  source_subject?: SourceSubject;
};

/** 冻结对集里的一对 -> 判定请求的入参(登记与发送前预扫描共用;没有声明时不带 `source_subject` 键)。 */
export const pairRequestInput = (p: SyntheticPairFacts): JudgeRequest => ({
  chunk_text: p.chunk_text,
  quote: p.quote,
  fields: p.fields as JudgeRequest['fields'],
  ...(p.source_subject !== undefined ? { source_subject: p.source_subject } : {}),
});

export type SyntheticProvenanceInit = {
  /** 冻结对集文件摘要(`FREEZE.json` 的 `pairs_sha256`):并入上下文,换对集 = 新上下文,旧标签不通用。 */
  pairsSha256: string;
  pairs: readonly SyntheticPairFacts[];
  /** 判定 system 的受控模板(由装配处原样交进来;校验按它逐字节比对)。 */
  verifySystem: string;
};

export type SyntheticSendSpec = Extract<SendSpec, { send: 'synthetic_verify' }>;

/** judge 侧的窄接口(与真语料实例的 `verifySend` 同形):请求 -> 带来源的发送规格,或 null(零请求)。 */
export type SyntheticProvenance = {
  readonly gate: ProvenanceGate;
  /** 对象内的对 id 的生成记录;集外的 id -> null。 */
  recordPair(id: string): SourceRecord | null;
  /** 判定请求逐字节等于对集内某一对 -> 发送规格;形状不符 / 集外 -> null。 */
  verifySend(req: JudgeRequest): SyntheticSendSpec | null;
};

type PairInfo = {
  id: string;
  /** 该对的规范请求串(= `judgeUser(request)`)。 */
  user: string;
  chunkBytes: string;
  fieldsBytes: string;
  quoteBytes: string;
  digest: string;
};
type TagInfo = {
  kind: TagKind;
  ctx: string;
  call_id: string;
  attempt: number;
  nonce: object;
  slot: string;
  pair?: SourceRecord;
  pairDigest?: string;
  templateId?: string;
};
type Rule = {
  slot: string;
  target: 'system' | 'user';
  kind: TagKind;
  template?: string;
};

const sha = (s: string): string => sha256Hex(s);
const HEX64 = /^[0-9a-f]{64}$/;
const bad = (reason: string): never => {
  throw new KwError('E_EVAL_JUDGE_PAIRS', { reason });
};

const RULES: readonly Rule[] = [
  { slot: 'system', target: 'system', kind: 'controlled_template', template: 'verify_system' },
  { slot: 'u_open', target: 'user', kind: 'controlled_template', template: 'verify_open' },
  { slot: 'chunk', target: 'user', kind: 'approved_synthetic_pair' },
  { slot: 'u_fields', target: 'user', kind: 'controlled_template', template: 'verify_fields' },
  { slot: 'fields', target: 'user', kind: 'approved_synthetic_pair' },
  { slot: 'u_quote', target: 'user', kind: 'controlled_template', template: 'verify_quote' },
  { slot: 'quote', target: 'user', kind: 'approved_synthetic_pair' },
  { slot: 'u_close', target: 'user', kind: 'controlled_template', template: 'verify_close' },
];

export function createSyntheticProvenance(init: SyntheticProvenanceInit): SyntheticProvenance {
  if (typeof init.pairsSha256 !== 'string' || !HEX64.test(init.pairsSha256)) bad('pairs_sha256');
  if (typeof init.verifySystem !== 'string' || init.verifySystem === '') bad('verify_system');
  if (!Array.isArray(init.pairs) || init.pairs.length === 0) bad('pairs_empty');
  const ctx = sha(canonicalJson({ synthetic_pairs: init.pairsSha256 }));
  const templates: Readonly<Record<string, string>> = Object.freeze({
    verify_system: init.verifySystem,
    ...VERIFY_FRAGMENTS,
  });

  const records = new WeakMap<object, PairInfo>();
  const tagInfo = new WeakMap<object, TagInfo>();
  const byId = new Map<string, SourceRecord>();
  const byUser = new Map<string, SourceRecord>();
  // MUTATION-ANCHOR: M-WIRE-SYNTH-PAIR-SET(集合成员只在构造时一次建好;放宽为「任意请求都签发」-> 对集外的请求被放行)
  for (const p of init.pairs) {
    if (typeof p !== 'object' || p === null) return bad('pair_shape');
    const req = judgeRequestOf(pairRequestInput(p));
    if (typeof p.id !== 'string' || p.id === '' || req === null) return bad('pair_shape');
    const user = canonicalJson(req);
    // 重复 id / 重复请求字节:call_id 撞键 -> 拒装配(不自行改冻结对集)
    if (byId.has(p.id)) bad('duplicate_id');
    if (byUser.has(user)) bad('duplicate_request');
    const info: PairInfo = {
      id: p.id,
      user,
      chunkBytes: JSON.stringify(req.chunk_text),
      fieldsBytes: canonicalJson(req.fields),
      // 声明紧跟在引文之后(规范键序),同属这一对的数据,逐字节重算
      quoteBytes: JSON.stringify(req.quote) + subjectFragment(req.source_subject),
      digest: sha(
        canonicalJson({
          id: p.id,
          chunk_text: req.chunk_text,
          quote: req.quote,
          fields: req.fields,
          ...(req.source_subject !== undefined ? { source_subject: req.source_subject } : {}),
        }),
      ),
    };
    const rec = Object.freeze({ kind: 'pair' }) as unknown as SourceRecord;
    records.set(rec, info);
    byId.set(p.id, rec);
    byUser.set(user, rec);
  }

  const infoOf = (r: unknown): PairInfo | null =>
    typeof r === 'object' && r !== null ? (records.get(r) ?? null) : null;
  const deny = (reason: ProvenanceDenyReason): { ok: false; reason: ProvenanceDenyReason } => ({
    ok: false,
    reason,
  });
  const dataBytes = (i: PairInfo, slot: string): string | undefined =>
    slot === 'chunk'
      ? i.chunkBytes
      : slot === 'fields'
        ? i.fieldsBytes
        : slot === 'quote'
          ? i.quoteBytes
          : undefined;

  const mkTag = (t: TagInfo): SourceTag => {
    const tag = Object.freeze({ kind: t.kind }) as unknown as SourceTag;
    tagInfo.set(tag, t);
    return tag;
  };

  const capture: ProvenanceGate['capture'] = (send) => {
    try {
      if (typeof send !== 'object' || send === null) return null;
      const d = Object.getOwnPropertyDescriptor(send, 'send');
      if (d === undefined || !('value' in d)) return null;
      // MUTATION-ANCHOR: M-WIRE-SYNTH-NO-BARE(放行其它形态的发送规格 -> 真语料 / 答题形态或裸请求借合成实例的闸发出)
      if (d.value !== 'synthetic_verify') return null;
      const x = send as SyntheticSendSpec;
      if (!sameKeys(x, ['send', 'pair', 'request'])) return null;
      const request = judgeRequestOf(x.request);
      if (request === null) return null;
      return Object.freeze({ send: 'synthetic_verify', pair: x.pair, request });
    } catch {
      return null;
    }
  };

  const assemble: ProvenanceGate['assemble'] = (send, c): AssembleResult => {
    try {
      if (typeof send !== 'object' || send === null) return deny('no_send');
      if (send.send !== 'synthetic_verify' || c.purpose !== 'verify') return deny('purpose');
      if (!sameKeys(send, ['send', 'pair', 'request'])) return deny('shape');
      const info = infoOf(send.pair);
      if (info === null) return deny('record');
      // 请求字节必须逐字节等于该对的规范请求(调用方不能在对的记录之下夹带别的正文)
      if (canonicalJson(send.request) !== info.user) return deny('chain');
      const texts: Record<string, string> = {
        system: templates['verify_system'] as string,
        u_open: VERIFY_FRAGMENTS.verify_open,
        chunk: info.chunkBytes,
        u_fields: VERIFY_FRAGMENTS.verify_fields,
        fields: info.fieldsBytes,
        u_quote: VERIFY_FRAGMENTS.verify_quote,
        quote: info.quoteBytes,
        u_close: VERIFY_FRAGMENTS.verify_close,
      };
      const user = RULES.filter((r) => r.target === 'user')
        .map((r) => texts[r.slot] as string)
        .join('');
      if (user !== info.user) return deny('layout');
      let at = 0;
      const slots = RULES.map((r) => {
        const text = texts[r.slot] as string;
        const start = r.target === 'system' ? 0 : at;
        if (r.target === 'user') at += text.length;
        const tag = mkTag({
          kind: r.kind,
          ctx,
          call_id: c.call_id,
          attempt: c.attempt,
          nonce: c.nonce,
          slot: r.slot,
          ...(r.kind === 'approved_synthetic_pair'
            ? { pair: send.pair, pairDigest: info.digest }
            : { templateId: r.template as string }),
        });
        return Object.freeze({
          slot: r.slot,
          target: r.target,
          start,
          end: start + text.length,
          tag,
        });
      });
      return {
        ok: true,
        system: texts['system'] as string,
        user,
        tags: Object.freeze(slots),
        exempt: Object.freeze([]),
      };
    } catch {
      return deny('shape');
    }
  };

  const verify = (p: FinalPayload): VerifyResult => {
    try {
      if (typeof p !== 'object' || p === null || !sameKeys(p, KEYS_PAYLOAD)) return deny('shape');
      if (typeof p.system !== 'string' || typeof p.user !== 'string') return deny('shape');
      if (typeof p.attempt_nonce !== 'object' || p.attempt_nonce === null) return deny('shape');
      if (!Array.isArray(p.tags) || !Array.isArray(p.exempt)) return deny('shape');
      if (p.purpose !== 'verify') return deny('purpose');
      if (p.tags.length !== RULES.length) return deny('layout');
      const seen = new Set<object>();
      const cursor = { system: 0, user: 0 };
      let pairRec: SourceRecord | undefined;
      for (let i = 0; i < RULES.length; i++) {
        const rule = RULES[i] as Rule;
        const s = p.tags[i] as PayloadSlot;
        if (
          typeof s !== 'object' ||
          s === null ||
          !sameKeys(s, ['slot', 'target', 'start', 'end', 'tag'])
        )
          return deny('shape');
        if (s.slot !== rule.slot || s.target !== rule.target) return deny('layout');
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
        if (t === undefined) return deny('tag');
        if (seen.has(s.tag)) return deny('layout');
        seen.add(s.tag);
        if (t.ctx !== ctx) return deny('context');
        if (t.slot !== rule.slot || t.kind !== rule.kind) return deny('layout');
        if (t.attempt !== p.attempt || t.call_id !== p.call_id || t.nonce !== p.attempt_nonce)
          return deny('attempt');
        const text = body.slice(s.start, s.end);
        if (rule.kind === 'controlled_template') {
          const want = rule.template === undefined ? undefined : templates[rule.template];
          if (t.templateId !== rule.template || want === undefined || text !== want)
            return deny('bytes');
        } else {
          const info = infoOf(t.pair);
          if (info === null || t.pair === undefined) return deny('record');
          if (pairRec !== undefined && pairRec !== t.pair) return deny('chain');
          pairRec = t.pair;
          if (t.pairDigest !== info.digest) return deny('chain');
          // MUTATION-ANCHOR: M-WIRE-SYNTH-PAIR-BYTES(不按对集里的对逐字节重算 -> 改一个字节的数据槽仍被放行)
          if (text !== dataBytes(info, rule.slot)) return deny('bytes');
        }
      }
      if (cursor.system !== p.system.length || cursor.user !== p.user.length) return deny('layout');
      // 三个数据槽必须绑同一对(逐槽已核记录同一、摘要等于该对);槽位首尾相接铺满 + 每槽逐字节等于重算值 => 整串 user / system 无任何多余字节
      if (pairRec === undefined) return deny('chain');
      if (p.exempt.length !== 0) return deny('exempt');
      return { ok: true };
    } catch {
      return deny('shape');
    }
  };

  return {
    gate: { capture, assemble, verify },
    recordPair: (id) => byId.get(id) ?? null,
    verifySend(req) {
      let request: JudgeRequest | null;
      try {
        request = judgeRequestOf(req);
      } catch {
        return null;
      }
      if (request === null) return null;
      const pair = byUser.get(canonicalJson(request));
      if (pair === undefined) return null;
      return deepFreeze({ send: 'synthetic_verify', pair, request }) as SyntheticSendSpec;
    },
  };
}
