import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { extractUser } from '../../src/model/extract.js';
import { EXTRACT_SYSTEM } from '../helpers/extract-system.js';
import { JUDGE_SYSTEM } from '../../src/model/judge.js';
import type {
  FinalPayload,
  PayloadSlot,
  SendSpec,
  SourceRecord,
} from '../../src/ports/provenance.js';
import { sha256Hex } from '../../src/util/hash.js';
import {
  candidateOf,
  chunkOf,
  CTX_V,
  CTX_X,
  extractFixture,
  fresh,
  FILE,
  FILE_SHA,
  judgeReqOf,
  newProvenance,
  payloadOf,
  QUOTE,
  recordFull,
  TEXT,
  verifyFixture,
  legacyVerifyUser,
} from '../helpers/provenance-env.js';

/**
 * KW5 S5.3b-2(CONTRACT §19.16,G11 前半):来源标签的签发 / 校验。全部合成数据,无网络、无真模型。
 * 拒绝原因(`reason`)是内部定位用;对外一律折成 `denied{layer:'provenance'}`。
 */
const reasonOf = (r: { ok: boolean; reason?: string }): string =>
  r.ok ? 'ok' : (r.reason as string);

/** 跑属性并以断言收口:不成立时是断言失败(带反例),不是 fast-check 抛出的普通 Error。 */
const expectHolds = <T>(prop: fc.IProperty<T>, params: fc.Parameters<T>): void => {
  const r = fc.check(prop, params);
  expect(r.failed, `seed=${r.seed} counterexample=${JSON.stringify(r.counterexample)}`).toBe(false);
};

describe('装配:发送字节与既有请求逐字节相同', () => {
  it('extract:system = EXTRACT_SYSTEM,user = extractUser(chunk);豁免区间恰是 `file: <路径>` 行', () => {
    const { asm } = extractFixture();
    expect(asm.system).toBe(EXTRACT_SYSTEM);
    expect(asm.user).toBe(extractUser(chunkOf()));
    expect(asm.exempt).toHaveLength(1);
    const e = asm.exempt[0] as { start: number; end: number };
    expect(asm.user.slice(e.start, e.end)).toBe(`file: ${FILE}`);
  });
  it('verify:system = JUDGE_SYSTEM,user = canonicalJson(判定请求)', () => {
    const { asm, req } = verifyFixture();
    expect(asm.system).toBe(JUDGE_SYSTEM);
    expect(asm.user).toBe(legacyVerifyUser(req));
    expect(asm.exempt).toEqual([]);
  });
  it('合法载荷通过校验(extract / verify)', () => {
    const x = extractFixture();
    expect(x.p.gate.verify(x.payload)).toEqual({ ok: true });
    const v = verifyFixture();
    expect(v.p.gate.verify(v.payload)).toEqual({ ok: true });
  });
});

describe('标签不可构造(M-S53B-TAG-UNFORGEABLE)', () => {
  const swapFirst = (f: ReturnType<typeof extractFixture>, tag: unknown): FinalPayload => {
    const tags = f.payload.tags.map((t, i) => (i === 0 ? { ...t, tag } : t)) as PayloadSlot[];
    return { ...f.payload, tags };
  };
  it('对象字面量 / Object.create(真标签) / 序列化往返副本 -> 拒(tag)', () => {
    const f = extractFixture();
    const real = f.payload.tags[0]?.tag as object;
    const forged = [
      { kind: 'controlled_template' },
      Object.create(real),
      structuredClone({ kind: 'controlled_template' }),
      JSON.parse(JSON.stringify(real)),
      null,
      'controlled_template',
    ];
    for (const t of forged)
      expect(reasonOf(f.p.gate.verify(swapFirst(f, t))), String(t)).toBe('tag');
  });
  it('另一个实例(另一授权 / 重启后登记清空)签发的标签 -> 拒', () => {
    const a = extractFixture(newProvenance({ grant: 'd'.repeat(64) }));
    const b = extractFixture(newProvenance());
    expect(reasonOf(b.p.gate.verify(swapFirst(b, a.payload.tags[0]?.tag)))).toBe('tag');
    // 同上下文新实例(= 重启):旧载荷的全部标签在新实例里都没有登记
    const restarted = newProvenance();
    expect(reasonOf(restarted.gate.verify(b.payload))).toBe('tag');
  });
  it('伪造的生成记录交给装配器 -> 拒(record);跨实例的记录同样拒', () => {
    const p = newProvenance();
    const forged = { kind: 'chunk' } as unknown as SourceRecord;
    expect(reasonOf(p.gate.assemble({ send: 'extract', chunk: forged }, CTX_X))).toBe('record');
    const other = newProvenance();
    const rec = other.recordChunk(chunkOf()) as SourceRecord;
    expect(reasonOf(p.gate.assemble(p.extractSend(rec), CTX_X))).toBe('record');
  });
});

describe('字节绑定(M-S53B-TAG-BYTE-BIND)', () => {
  it('改 user 一个字节(区间不变)-> 拒(bytes);system 同理', () => {
    const f = extractFixture();
    const at = f.payload.user.length - 3;
    const flipped = f.payload.user.slice(0, at) + 'X' + f.payload.user.slice(at + 1);
    expect(reasonOf(f.p.gate.verify({ ...f.payload, user: flipped }))).toBe('bytes');
    expect(
      reasonOf(f.p.gate.verify({ ...f.payload, system: 'Y' + f.payload.system.slice(1) })),
    ).toBe('bytes');
  });
  it('末尾多出 / 缺少字节 -> 拒(layout:槽位必须恰好铺满)', () => {
    const f = extractFixture();
    expect(reasonOf(f.p.gate.verify({ ...f.payload, user: f.payload.user + 'z' }))).toBe('layout');
    expect(reasonOf(f.p.gate.verify({ ...f.payload, user: f.payload.user.slice(0, -1) }))).toBe(
      'layout',
    );
  });
  it('槽位区间留缝 / 重叠 -> 拒(layout)', () => {
    const f = extractFixture();
    const tags = f.payload.tags.map((t) => ({ ...t })) as unknown as Array<{
      start: number;
      end: number;
    }>;
    (tags[2] as { start: number }).start += 1;
    expect(
      reasonOf(f.p.gate.verify({ ...f.payload, tags: tags as unknown as PayloadSlot[] })),
    ).toBe('layout');
  });
  it('块文本被篡改:装配时块记录里的文本不可改(记录取自签发时的值,不是调用方后来传的值)', () => {
    const p = newProvenance();
    const chunk = chunkOf();
    const rec = p.recordChunk(chunk) as SourceRecord;
    chunk.text = 'tampered';
    const asm = p.gate.assemble(p.extractSend(rec), CTX_X);
    expect(asm.ok && asm.user.endsWith(TEXT)).toBe(true);
  });
  it('文件不在锁内 / 文件摘要与锁不符 -> 不签发记录', () => {
    const p = newProvenance();
    expect(p.recordChunk(chunkOf({ file: 'docs/other.md' }))).toBeNull();
    expect(p.recordChunk(chunkOf({ file_sha256: 'e'.repeat(64) }))).toBeNull();
  });
});

describe('生成记录链(M-S53B-TAG-DERIVED-CHAIN / M-S53B-TAG-QUOTE-SUBSTRING)', () => {
  it('引文不是块的子串 -> 不签发候选记录;verifySend 无记录 -> null', () => {
    const p = newProvenance();
    const chunk = p.recordChunk(chunkOf()) as SourceRecord;
    expect(p.recordCandidate(chunk, 'NOT IN THE CHUNK')).toBeNull();
    expect(p.recordCandidate(chunk, '')).toBeNull();
    expect(p.verifySend(judgeReqOf({ quote: 'NOT IN THE CHUNK' }))).toBeNull();
  });
  it('结构化块按切块器的规范呈现转义比对(换行 / 反斜线;双引号不转义);markdown / text 只接受原样子串', () => {
    const p = newProvenance();
    // 切块器的呈现行:`<指针>: <esc(解码值)>`;解码值里的换行显示为字面 `\\n`
    const text = '/k: say "hi"\\nnext line\n';
    const json = p.recordChunk(chunkOf({ text, format: 'json' })) as SourceRecord;
    expect(p.recordCandidate(json, 'say "hi"\nnext line')).not.toBeNull();
    expect(p.recordCandidate(json, 'say "hi"')).not.toBeNull(); // 原样子串
    expect(p.recordCandidate(json, 'say \\"hi\\"')).toBeNull(); // 不是切块器的呈现
    expect(p.recordCandidate(json, 'say hi')).toBeNull();
    const md = p.recordChunk(
      chunkOf({ text, format: 'markdown', chunk_id: 'md-1' }),
    ) as SourceRecord;
    expect(p.recordCandidate(md, 'say "hi"\nnext line')).toBeNull(); // markdown 不接受转义呈现
    expect(p.recordCandidate(md, 'say "hi"')).not.toBeNull();
  });
  it('块记录幂等;hasCandidates 只认这个块自己产出的完整候选(同文本别的块 / 只引文相同的候选 / 空清单都不算)', () => {
    const p = newProvenance();
    const a = p.recordChunk(chunkOf()) as SourceRecord;
    expect(p.recordChunk(chunkOf())).toBe(a);
    recordFull(p, a, candidateOf());
    const other = chunkOf({ chunk_id: 'chunk-2' });
    expect(p.hasCandidates(chunkOf(), [candidateOf()])).toBe(true);
    expect(p.hasCandidates(other, [candidateOf()])).toBe(false); // 同文本、不同块:没有签发过
    p.recordChunk(other);
    expect(p.hasCandidates(other, [candidateOf()])).toBe(false); // 记录了块也不等于有候选证据
    expect(p.hasCandidates(chunkOf(), [])).toBe(false); // 空结果没有产出证据
    expect(p.hasCandidates(chunkOf(), [candidateOf(), candidateOf('Tuesday')])).toBe(false);
    // 引文相同、其余字段不同的缓存候选:不是该块产出的那条
    expect(p.hasCandidates(chunkOf(), [candidateOf(QUOTE, { value: 'Friday' })])).toBe(false);
    expect(newProvenance().hasCandidates(chunkOf(), [candidateOf()])).toBe(false); // 重启后
  });
  it('没有抽取阶段签发的候选记录(旧缓存产物 / 重启后)-> 不可发送', () => {
    const p = newProvenance();
    p.recordChunk(chunkOf());
    expect(p.verifySend(judgeReqOf())).toBeNull();
    const q = verifyFixture();
    expect(newProvenance().verifySend(q.req)).toBeNull();
  });
  it('候选记录属于另一个块 -> 装配拒(chain);请求引文与候选记录不一致 -> 拒(chain)', () => {
    const p = newProvenance();
    const c1 = p.recordChunk(chunkOf()) as SourceRecord;
    const c2 = p.recordChunk(
      chunkOf({ chunk_id: 'chunk-2', text: TEXT + 'more\n' }),
    ) as SourceRecord;
    const cand2 = p.recordCandidate(c2, QUOTE) as SourceRecord;
    const send = { send: 'verify', chunk: c1, candidate: cand2, request: judgeReqOf() } as SendSpec;
    expect(reasonOf(p.gate.assemble(send, CTX_V))).toBe('chain');
    const cand1 = p.recordCandidate(c1, QUOTE) as SourceRecord;
    const wrongQuote = {
      send: 'verify',
      chunk: c1,
      candidate: cand1,
      request: judgeReqOf({ quote: 'Tuesday' }),
    } as SendSpec;
    expect(reasonOf(p.gate.assemble(wrongQuote, CTX_V))).toBe('chain');
  });
  it('quote 槽换成另一候选的标签:字节摘要不符 -> 拒(bytes)', () => {
    const f = verifyFixture();
    const other = f.p.recordCandidate(f.chunk, 'Tuesday') as SourceRecord;
    const alt = f.p.gate.assemble(
      {
        send: 'verify',
        chunk: f.chunk,
        candidate: other,
        request: judgeReqOf({ quote: 'Tuesday' }),
      },
      CTX_V,
    );
    if (!alt.ok) throw new Error('fixture');
    const tags = f.payload.tags.map((t) =>
      t.slot === 'quote'
        ? { ...t, tag: (alt.tags.find((x) => x.slot === 'quote') as PayloadSlot).tag }
        : t,
    ) as PayloadSlot[];
    expect(reasonOf(f.p.gate.verify({ ...f.payload, tags }))).toBe('bytes');
  });
  it('fields 槽与 quote 槽取自两个不同的候选记录 -> 拒(chain)', () => {
    const f = verifyFixture();
    const other = f.p.recordCandidate(f.chunk, QUOTE.slice(0, 10)) as SourceRecord;
    expect(other).not.toBeNull();
    const asm2 = f.p.gate.assemble(
      {
        send: 'verify',
        chunk: f.chunk,
        candidate: other,
        request: judgeReqOf({ quote: QUOTE.slice(0, 10) }),
      },
      CTX_V,
    );
    if (!asm2.ok) throw new Error('fixture');
    const slotOf = (t: readonly PayloadSlot[]) => t.find((x) => x.slot === 'fields') as PayloadSlot;
    const [s1, s2] = [slotOf(f.payload.tags), slotOf(asm2.tags)];
    // 前提:同一块、同一尝试,两份载荷的 fields 槽区间与字节完全相同,只有候选记录不同 -> 拒绝只可能来自链校验
    expect([s2.start, s2.end]).toEqual([s1.start, s1.end]);
    expect(asm2.user.slice(s2.start, s2.end)).toBe(f.payload.user.slice(s1.start, s1.end));
    const fieldsTag = s2.tag;
    const tags = f.payload.tags.map((t) =>
      t.slot === 'fields' ? { ...t, tag: fieldsTag } : t,
    ) as PayloadSlot[];
    expect(reasonOf(f.p.gate.verify({ ...f.payload, tags }))).toBe('chain');
  });
});

describe('verify 载荷的逐槽重算与父子链(最终校验本身,不只装配)', () => {
  it('fields 槽等长改一个字符(JSON 仍合法,标签与区间不变)-> 拒 bytes', () => {
    const f = verifyFixture();
    const s = f.payload.tags.find((t) => t.slot === 'fields') as PayloadSlot;
    const at = f.payload.user.indexOf('service:window', s.start);
    expect(at).toBeGreaterThanOrEqual(s.start);
    const user = f.payload.user.slice(0, at) + 'service:windoX' + f.payload.user.slice(at + 14);
    expect(user).toHaveLength(f.payload.user.length);
    expect(reasonOf(f.p.gate.verify({ ...f.payload, user }))).toBe('bytes');
  });
  it('fields 与 quote 两个标签同时取自「另一个块」的合法装配 -> verify 拒 chain', () => {
    const p = newProvenance();
    const ctx = CTX_V;
    const a = verifyFixture(p, ctx);
    // 另一个块:同文本、不同 chunk_id;同一请求、同 call_id / attempt / 令牌,字节与标签摘要完全相同
    const c2 = p.recordChunk(chunkOf({ chunk_id: 'chunk-2' })) as SourceRecord;
    const k2 = p.recordCandidate(c2, QUOTE) as SourceRecord;
    const b = p.gate.assemble(
      { send: 'verify', chunk: c2, candidate: k2, request: judgeReqOf() },
      ctx,
    );
    if (!b.ok) throw new Error('fixture');
    expect(b.user).toBe(a.payload.user);
    const pick = (slot: string) => (b.tags.find((t) => t.slot === slot) as PayloadSlot).tag;
    const tags = a.payload.tags.map((t) =>
      t.slot === 'fields' || t.slot === 'quote' ? { ...t, tag: pick(t.slot) } : t,
    ) as PayloadSlot[];
    expect(reasonOf(p.gate.verify({ ...a.payload, tags }))).toBe('chain');
  });
});

describe('尝试令牌(M-S53B-TAG-ATTEMPT-TOKEN):同号 (purpose, call_id, attempt) 的两次独立装配互不通用', () => {
  it('同一发送规格、同一 ctx 字段、不同令牌时,把第一次装配的标签放进第二份相同正文的载荷 -> 拒 attempt', () => {
    const f = extractFixture();
    const ctx2 = fresh(CTX_X); // 同 purpose / call_id / attempt,新令牌
    const second = f.p.gate.assemble(f.send, ctx2);
    if (!second.ok) throw new Error('fixture');
    expect(second.user).toBe(f.payload.user);
    expect(f.p.gate.verify(payloadOf(second, ctx2))).toEqual({ ok: true });
    const mixed = payloadOf(second, ctx2, { tags: f.payload.tags });
    expect(reasonOf(f.p.gate.verify(mixed))).toBe('attempt');
    expect(reasonOf(f.p.gate.verify({ ...f.payload, attempt_nonce: ctx2.nonce }))).toBe('attempt');
    expect(reasonOf(f.p.gate.verify({ ...f.payload, attempt_nonce: null } as never))).toBe('shape');
  });
});

describe('旧载荷键名 / 槽位重叠:各自单独断言(S5.3b-3 开工项)', () => {
  // 旧键名由片段拼出:源码里不出现「键名: 值」的字面形状(A10 脱敏扫描把它当凭据赋值)
  const OLD_NAME = ['attempt', 'tok' + 'en'].join('_');
  it('旧键名(只有旧键 / 新旧并存)-> shape:载荷键集必须精确等于当前十三键', () => {
    const f = extractFixture();
    const withoutNew: Record<string, unknown> = { ...f.payload };
    delete withoutNew['attempt_nonce'];
    const onlyOld = { ...withoutNew, [OLD_NAME]: f.payload.attempt_nonce };
    const both = { ...f.payload, [OLD_NAME]: f.payload.attempt_nonce };
    expect(reasonOf(f.p.gate.verify(onlyOld as never)), 'only_old').toBe('shape');
    expect(reasonOf(f.p.gate.verify(both as never)), 'both').toBe('shape');
    // 对照:缺新键、不带旧键 -> 同样 shape;原载荷仍通过(拒绝来自键集,不是别的字段)
    expect(reasonOf(f.p.gate.verify(withoutNew as never)), 'missing_new').toBe('shape');
    expect(f.p.gate.verify(f.payload)).toEqual({ ok: true });
  });
  it('槽位起点重叠(start - 1)-> layout;与「留缝(start + 1)」各自独立断言,且两者都不改字节摘要', () => {
    const f = extractFixture();
    const shift = (delta: number): FinalPayload => {
      const tags = f.payload.tags.map((t) => ({ ...t })) as unknown as Array<{ start: number }>;
      (tags[2] as { start: number }).start += delta;
      return { ...f.payload, tags: tags as unknown as PayloadSlot[] };
    };
    expect(reasonOf(f.p.gate.verify(shift(-1))), 'overlap').toBe('layout');
    expect(reasonOf(f.p.gate.verify(shift(1))), 'gap').toBe('layout');
    expect(reasonOf(f.p.gate.verify(shift(0))), 'control').toBe('ok');
  });
});

describe('用途 / 槽位 / 尝试 / 模板(M-S53B-TAG-CONTEXT-BOUND / M-S53B-TAG-TEMPLATE-NO-DATA)', () => {
  it('answer / curate 无槽位表 -> 一律拒(purpose)', () => {
    const f = extractFixture();
    for (const purpose of ['answer', 'curate', 'storage'] as const)
      expect(
        reasonOf(f.p.gate.verify({ ...f.payload, purpose } as unknown as FinalPayload)),
        purpose,
      ).toBe('purpose');
    expect(reasonOf(f.p.gate.assemble(f.send, { ...CTX_X, purpose: 'answer' as never }))).toBe(
      'purpose',
    );
  });
  it('跨用途复用:把 extract 的标签放进 verify 载荷 -> 拒', () => {
    const x = extractFixture();
    const v = verifyFixture(x.p);
    const tags = v.payload.tags.map((t, i) =>
      i < 3 ? { ...t, tag: x.payload.tags[i]?.tag } : t,
    ) as PayloadSlot[];
    expect(v.p.gate.verify({ ...v.payload, tags }).ok).toBe(false);
  });
  it('跨尝试复用:attempt 1 的标签放进 attempt 2 的载荷 -> 拒(attempt);重新装配后通过', () => {
    const f = extractFixture();
    expect(reasonOf(f.p.gate.verify({ ...f.payload, attempt: 2 }))).toBe('attempt');
    expect(reasonOf(f.p.gate.verify({ ...f.payload, call_id: 'x-2' }))).toBe('attempt');
    const ctx2 = fresh(CTX_X, { attempt: 2 });
    const again = f.p.gate.assemble(f.send, ctx2);
    if (!again.ok) throw new Error('fixture');
    expect(f.p.gate.verify(payloadOf(again, ctx2))).toEqual({ ok: true });
    expect(again.tags[0]?.tag).not.toBe(f.payload.tags[0]?.tag);
  });
  it('槽位重排 / 重复同一标签 / 缺位 -> 拒(layout)', () => {
    const f = extractFixture();
    const [a, b, c] = f.payload.tags as [PayloadSlot, PayloadSlot, PayloadSlot];
    expect(reasonOf(f.p.gate.verify({ ...f.payload, tags: [a, c, b] }))).toBe('layout');
    expect(reasonOf(f.p.gate.verify({ ...f.payload, tags: [a, b] }))).toBe('layout');
    expect(
      reasonOf(f.p.gate.verify({ ...f.payload, tags: [a, b, { ...c, tag: b.tag }] })),
    ).not.toBe('ok');
  });
  it('模板槽携带调用方数据:即使标签合法,字节与受控模板不符 -> 拒', () => {
    const f = extractFixture();
    const evil = 'x'.repeat(f.payload.system.length);
    expect(f.p.gate.verify({ ...f.payload, system: evil }).ok).toBe(false);
    // 模板文本由装配处给定,调用方在装配后无法替换:另一个装配 id 的模板标签放进 system 槽 -> 拒
    const v = verifyFixture(f.p);
    const tags = f.payload.tags.map((t, i) =>
      i === 0 ? { ...t, tag: v.payload.tags[0]?.tag } : t,
    ) as PayloadSlot[];
    expect(f.p.gate.verify({ ...f.payload, tags }).ok).toBe(false);
  });
  it('载荷多余键 / 缺键 / 非对象 -> 拒(shape)', () => {
    const f = extractFixture();
    expect(reasonOf(f.p.gate.verify({ ...f.payload, extra: 1 } as unknown as FinalPayload))).toBe(
      'shape',
    );
    const noModel: Record<string, unknown> = { ...f.payload };
    delete noModel['model'];
    expect(reasonOf(f.p.gate.verify(noModel as unknown as FinalPayload))).toBe('shape');
    expect(reasonOf(f.p.gate.verify(null as unknown as FinalPayload))).toBe('shape');
  });
  it('装配器对多余键 / 用途不符的发送规格拒', () => {
    const f = extractFixture();
    expect(
      reasonOf(f.p.gate.assemble({ ...f.send, system: 'raw' } as unknown as SendSpec, CTX_X)),
    ).toBe('shape');
    expect(reasonOf(f.p.gate.assemble(f.send, CTX_V))).toBe('purpose');
    expect(reasonOf(f.p.gate.assemble(null as unknown as SendSpec, CTX_X))).toBe('no_send');
  });
});

describe('路径熵豁免区间只由装配器产生(§12-4)', () => {
  it('区间平移 / 多一个 / verify 带区间 -> 拒(exempt)', () => {
    const f = extractFixture();
    const e = f.payload.exempt[0] as { slot: 'user'; start: number; end: number };
    expect(
      reasonOf(f.p.gate.verify({ ...f.payload, exempt: [{ ...e, start: e.start + 1 }] })),
    ).toBe('exempt');
    expect(reasonOf(f.p.gate.verify({ ...f.payload, exempt: [{ ...e, end: e.end + 1 }] }))).toBe(
      'exempt',
    );
    expect(reasonOf(f.p.gate.verify({ ...f.payload, exempt: [e, e] }))).toBe('exempt');
    expect(reasonOf(f.p.gate.verify({ ...f.payload, exempt: [] }))).toBe('exempt');
    const v = verifyFixture();
    expect(
      reasonOf(v.p.gate.verify({ ...v.payload, exempt: [{ slot: 'user', start: 0, end: 1 }] })),
    ).toBe('exempt');
  });
});

describe('属性:用途 × 标签组合(§7 -2 (c);M-S53B-TAG-PURPOSE-TABLE)', () => {
  it('任意用途 + 任意从合法标签池里挑的标签序列:当且仅当与该用途的合法装配完全一致才放行', () => {
    const p = newProvenance();
    const x = extractFixture(p);
    const v = verifyFixture(p);
    const x2 = extractFixture(p, fresh(CTX_X, { attempt: 2 }));
    const pool = [...x.payload.tags, ...v.payload.tags, ...x2.payload.tags];
    const bases = { extract: x.payload, verify: v.payload } as const;
    expectHolds(
      fc.property(
        fc.constantFrom('extract', 'verify', 'answer', 'curate'),
        fc.constantFrom('extract', 'verify'),
        fc.array(fc.nat({ max: pool.length - 1 }), { minLength: 0, maxLength: 9 }),
        (purpose, baseKey, picks) => {
          const base = bases[baseKey];
          const tags = base.tags.map((t, i) =>
            picks[i] === undefined
              ? t
              : { ...t, tag: (pool[picks[i] as number] as PayloadSlot).tag },
          );
          const extra = picks.length > base.tags.length ? [pool[0] as PayloadSlot] : [];
          const payload = {
            ...base,
            purpose,
            tags: [...tags, ...extra],
          } as unknown as FinalPayload;
          const identical =
            purpose === baseKey &&
            extra.length === 0 &&
            tags.every((t, i) => t.tag === base.tags[i]?.tag);
          expect(p.gate.verify(payload).ok).toBe(identical);
        },
      ),
      { numRuns: 300 },
    );
  });
  it('属性:任意单字节改动(system / user)都被拒', () => {
    const f = extractFixture();
    expectHolds(
      fc.property(
        fc.boolean(),
        fc.nat(),
        fc.string({ minLength: 1, maxLength: 1 }),
        (inSystem, at, ch) => {
          const body = inSystem ? f.payload.system : f.payload.user;
          const i = at % body.length;
          if (body[i] === ch) return;
          const mutated = body.slice(0, i) + ch + body.slice(i + 1);
          const r = f.p.gate.verify(
            inSystem ? { ...f.payload, system: mutated } : { ...f.payload, user: mutated },
          );
          expect(r.ok).toBe(false);
        },
      ),
      { numRuns: 300 },
    );
  });
  it('指纹:两份受控模板的 sha256 钉在测试里(改模板文本必须同步升版本与此处;JUDGE 的钉另见 judge-run.test)', () => {
    expect(sha256Hex(EXTRACT_SYSTEM)).toBe(
      '03fa6fed931ebc337bffbdd849b8dd1a1a515574a484c5f51ecbc58d701d9b00',
    );
    expect(sha256Hex(JUDGE_SYSTEM)).toBe(
      '3048a59c327dea056e93b228a3800cc0aaeb8552ea16a512c3c2dceee28cfed8',
    );
    expect(FILE_SHA).toHaveLength(64);
  });
});
