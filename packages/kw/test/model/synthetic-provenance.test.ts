import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createModelSupportJudge, JUDGE_SYSTEM, judgeUser } from '../../src/model/judge.js';
import { createSyntheticProvenance } from '../../src/model/synthetic-provenance.js';
import type { SyntheticPairFacts } from '../../src/model/synthetic-provenance.js';
import type { FinalPayload, PayloadSlot, TaggedModelRequest } from '../../src/ports/provenance.js';
import type { ModelPipeline } from '../../src/ports/model.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { makeModelEnv, OK_TEXT, scriptOf } from '../helpers/model-env.js';
import { CTX_V, fresh, judgeReqOf, newProvenance, payloadOf } from '../helpers/provenance-env.js';
import type { Ctx } from '../helpers/provenance-env.js';

/**
 * KW5 W5(CONTRACT §19.26-w5):合成对来源标签。全部合成数据:对在运行期拼装,无网络、无真模型。
 * 内部拒绝原因只用于定位;对外一律折成 `denied{layer:'provenance'}`。
 */
const SHA = 'd'.repeat(64);
const pairOf = (i: number, over: Partial<SyntheticPairFacts> = {}): SyntheticPairFacts => ({
  id: `p-${i}`,
  chunk_text: `Synthetic chunk ${i}: the window opens on day ${i}.\n"quoted" \\ line`,
  quote: `window opens on day ${i}`,
  fields: { entity: `service:w${i}`, attribute: 'opens', value: `day ${i}` },
  ...over,
});
const PAIRS = [0, 1, 2, 3].map((i) => pairOf(i));
const mk = (pairs: readonly SyntheticPairFacts[] = PAIRS) =>
  createSyntheticProvenance({ pairsSha256: SHA, pairs, verifySystem: JUDGE_SYSTEM });
const reqOf = (p: SyntheticPairFacts) => ({
  chunk_text: p.chunk_text,
  quote: p.quote,
  fields: p.fields as Record<string, string>,
});
const reasonOf = (r: { ok: boolean; reason?: string }): string =>
  r.ok ? 'ok' : (r.reason as string);

function fixture(i = 0, c: Ctx = CTX_V, sp = mk()) {
  const req = reqOf(PAIRS[i] as SyntheticPairFacts);
  const send = sp.verifySend(req);
  if (send === null) throw new Error('fixture: not member');
  const asm = sp.gate.assemble(send, c);
  if (!asm.ok) throw new Error(`fixture: ${asm.reason}`);
  return { sp, req, send, asm, c, payload: payloadOf(asm, c) };
}
const expectHolds = <T>(prop: fc.IProperty<T>, params: fc.Parameters<T>): void => {
  const r = fc.check(prop, params);
  expect(r.failed, `seed=${r.seed} counterexample=${JSON.stringify(r.counterexample)}`).toBe(false);
};
const withTags = (p: FinalPayload, tags: readonly PayloadSlot[]): FinalPayload => ({ ...p, tags });

describe('装配与校验:发送字节 = 既有判定请求字节', () => {
  it('对集内每一对:system = JUDGE_SYSTEM,user = judgeUser(请求),校验通过', () => {
    for (const [i, p] of PAIRS.entries()) {
      const { asm, payload, sp } = fixture(i);
      expect(asm.system).toBe(JUDGE_SYSTEM);
      expect(asm.user).toBe(judgeUser(reqOf(p)));
      expect(asm.exempt).toEqual([]);
      expect(sp.gate.verify(payload)).toEqual({ ok: true });
    }
  });
  it('recordPair:集内 id 有记录,集外 id 为 null', () => {
    const sp = mk();
    expect(sp.recordPair('p-1')).not.toBeNull();
    expect(sp.recordPair('p-9')).toBeNull();
    expect(sp.recordPair('__proto__')).toBeNull();
  });
});

describe('对集成员核对(M-WIRE-SYNTH-PAIR-SET):集外的对不签发', () => {
  it('任一字段改一个字符 -> verifySend 为 null', () => {
    const sp = mk();
    const r = reqOf(PAIRS[0] as SyntheticPairFacts);
    for (const bad of [
      { ...r, chunk_text: `${r.chunk_text}x` },
      { ...r, quote: r.quote.slice(1) },
      { ...r, fields: { ...r.fields, value: 'other' } },
      { ...r, fields: { ...r.fields, extra: 'x' } },
      { ...r, fields: {} },
    ])
      expect(sp.verifySend(bad)).toBeNull();
  });
  it('属性:任意不在对集内的请求 -> null;对集内的请求 -> 签发', () => {
    const sp = mk();
    const member = new Set(PAIRS.map((p) => judgeUser(reqOf(p))));
    expectHolds(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.string({ maxLength: 20 }),
        fc.string({ maxLength: 20 }),
        (chunk_text, quote, value) => {
          const req = { chunk_text, quote, fields: { value } };
          if (member.has(judgeUser(req))) return true;
          return sp.verifySend(req) === null;
        },
      ),
      { numRuns: 400 },
    );
    for (const p of PAIRS) expect(sp.verifySend(reqOf(p))).not.toBeNull();
  });
  it('伪造的记录 / 集外请求夹在集内记录之下 -> assemble 拒;另一实例的记录不被承认', () => {
    const a = mk();
    const b = mk();
    const specA = a.verifySend(reqOf(PAIRS[0] as SyntheticPairFacts))!;
    const specB = b.verifySend(reqOf(PAIRS[0] as SyntheticPairFacts))!;
    expect(reasonOf(a.gate.assemble(specB, fresh(CTX_V)))).toBe('record');
    const lie = { ...specA, request: reqOf(PAIRS[1] as SyntheticPairFacts) };
    expect(reasonOf(a.gate.assemble(lie, fresh(CTX_V)))).toBe('chain');
    const lie2 = { ...specA, request: { ...specA.request, quote: 'forged' } };
    expect(reasonOf(a.gate.assemble(lie2, fresh(CTX_V)))).toBe('chain');
    const forged = { send: 'synthetic_verify' as const, pair: {} as never, request: specA.request };
    expect(reasonOf(a.gate.assemble(forged, fresh(CTX_V)))).toBe('record');
  });
});

describe('逐字节重算(M-WIRE-SYNTH-PAIR-BYTES):任一字节变异必拒', () => {
  it('属性:对任意合成对与载荷里任意一处单字符替换 / 删除 / 插入 -> verify 拒', () => {
    const pairs = Array.from({ length: 6 }, (_, i) => pairOf(i));
    const sp = mk(pairs);
    expectHolds(
      fc.property(
        fc.integer({ min: 0, max: pairs.length - 1 }),
        fc.constantFrom('system', 'user'),
        fc.nat(),
        fc.constantFrom('replace', 'delete', 'insert'),
        fc.string({ minLength: 1, maxLength: 1 }),
        (pi, target, at, how, ch) => {
          const send = sp.verifySend(reqOf(pairs[pi] as SyntheticPairFacts))!;
          const c = fresh(CTX_V);
          const asm = sp.gate.assemble(send, c);
          if (!asm.ok) return false;
          const base = payloadOf(asm, c);
          const src = target === 'system' ? base.system : base.user;
          const k = at % (src.length + (how === 'insert' ? 1 : 0));
          const rep = how === 'replace' && src[k] === ch ? `${ch}!` : ch;
          const out =
            how === 'replace'
              ? src.slice(0, k) + rep + src.slice(k + 1)
              : how === 'delete'
                ? src.slice(0, k) + src.slice(k + 1)
                : src.slice(0, k) + ch + src.slice(k);
          const mutated = { ...base, [target]: out } as FinalPayload;
          return !sp.gate.verify(mutated).ok;
        },
      ),
      { numRuns: 600 },
    );
  });
  it('数据槽三处各改一字节(同时改槽区间使之首尾相接)仍拒:数据槽按对重算,不信标签里的区间', () => {
    const { sp, payload } = fixture(0);
    for (const slot of ['chunk', 'fields', 'quote']) {
      const i = payload.tags.findIndex((t) => t.slot === slot);
      const t = payload.tags[i] as PayloadSlot;
      const user = `${payload.user.slice(0, t.start)}#${payload.user.slice(t.start + 1)}`;
      expect(reasonOf(sp.gate.verify({ ...payload, user }))).toBe('bytes');
    }
  });
  it('把另一对的字节整体换进载荷(标签仍是本对的)-> 拒', () => {
    const sp = mk();
    const a = fixture(0, fresh(CTX_V), sp);
    const b = fixture(1, fresh(CTX_V), sp);
    expect(sp.gate.verify({ ...a.payload, user: b.payload.user }).ok).toBe(false);
    // 标签整体取自另一对:槽区间对不上 / 绑的对不同
    const mixed = a.payload.tags.map((t, i) =>
      t.slot === 'quote' ? (b.payload.tags[i] as PayloadSlot) : t,
    );
    expect(reasonOf(sp.gate.verify(withTags(a.payload, mixed)))).toMatch(
      /attempt|chain|bytes|layout/,
    );
  });
});

describe('三数据槽绑同一对(same-pair 锚点)', () => {
  it('同一 call_id / attempt / 令牌下,A 的 chunk 槽拼 B 的 fields / quote 槽(各槽字节与区间都自洽)-> chain', () => {
    const sp = mk();
    const c = fresh(CTX_V);
    const a = fixture(0, c, sp);
    const b = fixture(1, c, sp);
    const fromB = new Set(['fields', 'quote']);
    const cursor = { system: 0, user: 0 };
    const parts: string[] = [];
    const tags: PayloadSlot[] = a.payload.tags.map((t) => {
      const src = fromB.has(t.slot) ? b.payload : a.payload;
      const st = src.tags.find((x) => x.slot === t.slot) as PayloadSlot;
      const body = st.target === 'system' ? src.system : src.user;
      const text = body.slice(st.start, st.end);
      const start = cursor[st.target];
      cursor[st.target] += text.length;
      if (st.target === 'user') parts.push(text);
      return { slot: st.slot, target: st.target, start, end: start + text.length, tag: st.tag };
    });
    const mixed = { ...a.payload, user: parts.join(''), tags };
    // 前提:拼出的串确实不等于任一对的发送字节,且每个数据槽逐字节等于其所属对的重算值
    expect(mixed.user).not.toBe(a.payload.user);
    expect(mixed.user).not.toBe(b.payload.user);
    const r = sp.gate.verify(mixed);
    expect(r.ok).toBe(false);
    expect(reasonOf(r)).toBe('chain');
    // 对照:各自完整的载荷仍通过(同一上下文下两次装配互不污染)
    expect(sp.gate.verify(a.payload)).toEqual({ ok: true });
    expect(sp.gate.verify(b.payload)).toEqual({ ok: true });
  });
});

describe('标签结构与上下文', () => {
  it('结构相同的伪造标签 / 缺标签 / 多标签 / 重复同一标签 -> 拒', () => {
    const { sp, payload } = fixture(0);
    const forge = payload.tags.map((t) => ({ ...t, tag: { kind: t.tag.kind } as never }));
    expect(reasonOf(sp.gate.verify(withTags(payload, forge)))).toBe('tag');
    expect(sp.gate.verify(withTags(payload, payload.tags.slice(1))).ok).toBe(false);
    expect(
      sp.gate.verify(withTags(payload, [...payload.tags, payload.tags[0] as PayloadSlot])).ok,
    ).toBe(false);
    const dup = payload.tags.map((t, i) =>
      i === 3 ? { ...t, tag: (payload.tags[1] as PayloadSlot).tag } : t,
    );
    expect(sp.gate.verify(withTags(payload, dup)).ok).toBe(false);
  });
  it('跨尝试令牌 / 跨 call_id / 跨 attempt 复用 -> 拒;另一实例的标签 -> 拒', () => {
    const { sp, payload } = fixture(0);
    expect(reasonOf(sp.gate.verify({ ...payload, attempt_nonce: Object.freeze({}) }))).toBe(
      'attempt',
    );
    expect(reasonOf(sp.gate.verify({ ...payload, call_id: 'v-other' }))).toBe('attempt');
    expect(reasonOf(sp.gate.verify({ ...payload, attempt: 2 }))).toBe('attempt');
    const other = mk();
    expect(reasonOf(other.gate.verify(payload))).toBe('tag');
  });
  it('槽位错位 / 区间不相接 / 多余豁免区间 / 非 verify 用途 -> 拒', () => {
    const { sp, payload } = fixture(0);
    const swap = [...payload.tags];
    [swap[2], swap[4]] = [swap[4] as PayloadSlot, swap[2] as PayloadSlot];
    expect(sp.gate.verify(withTags(payload, swap)).ok).toBe(false);
    const gap = payload.tags.map((t, i) => (i === 3 ? { ...t, start: t.start + 1 } : t));
    expect(sp.gate.verify(withTags(payload, gap)).ok).toBe(false);
    expect(
      reasonOf(sp.gate.verify({ ...payload, exempt: [{ slot: 'user', start: 0, end: 1 }] })),
    ).toBe('exempt');
    expect(reasonOf(sp.gate.verify({ ...payload, purpose: 'extract' }))).toBe('purpose');
    expect(reasonOf(sp.gate.verify({ ...payload, extra: 1 } as never))).toBe('shape');
  });
  it('模板槽接受数据 / 数据槽标签换成模板标签 -> 拒', () => {
    const { sp, payload } = fixture(0);
    const mix = payload.tags.map((t, i) =>
      i === 2 ? { ...t, tag: (payload.tags[1] as PayloadSlot).tag } : t,
    );
    expect(sp.gate.verify(withTags(payload, mix)).ok).toBe(false);
  });
});

describe('互不通用:真语料实例与合成实例(穷尽分支)', () => {
  it('真语料闸:capture 拒合成形态,assemble 拒用途,verify 拒合成标签', () => {
    const real = newProvenance();
    const { send, payload } = fixture(0);
    expect(real.gate.capture(send)).toBeNull();
    expect(reasonOf(real.gate.assemble(send, fresh(CTX_V)))).toBe('purpose');
    expect(reasonOf(real.gate.verify(payload))).toBe('tag');
  });
  it('合成闸(M-WIRE-SYNTH-NO-BARE):capture 只收合成形态;真语料 / 答题 / 抽取形态与裸对象一律 null', () => {
    const sp = mk();
    const real = newProvenance();
    const verifySpec = real.verifySend(judgeReqOf());
    expect(
      sp.gate.capture({ send: 'verify', chunk: {}, candidate: {}, request: judgeReqOf() } as never),
    ).toBeNull();
    expect(verifySpec).toBeNull(); // 没有记录的真语料请求本来也无规格
    expect(sp.gate.capture({ send: 'extract', chunk: {} } as never)).toBeNull();
    expect(
      sp.gate.capture({ send: 'answer', arm: 'wiki', question: {}, turns: [] } as never),
    ).toBeNull();
    expect(sp.gate.capture({ system: 's', user: 'u' } as never)).toBeNull();
    expect(sp.gate.capture(null as never)).toBeNull();
    const getter = Object.defineProperty({ pair: {}, request: {} }, 'send', {
      get: () => 'synthetic_verify',
      enumerable: true,
    });
    expect(sp.gate.capture(getter as never)).toBeNull();
    const ok = sp.verifySend(reqOf(PAIRS[0] as SyntheticPairFacts))!;
    expect(sp.gate.capture({ ...ok, extra: 1 } as never)).toBeNull();
    expect(sp.gate.capture(ok)).not.toBeNull();
    const asm = sp.gate.assemble({ send: 'extract', chunk: {} } as never, fresh(CTX_V));
    expect(reasonOf(asm)).toBe('purpose');
  });
  it('合成闸(M-WIRE-SYNTH-NO-BARE):三键规格里 send 取其它值(含 verify)一律 null', () => {
    const sp = mk();
    const ok = sp.verifySend(reqOf(PAIRS[0] as SyntheticPairFacts))!;
    type Spec = Parameters<typeof sp.gate.capture>[0];
    for (const v of ['verify', 'answer', 'extract', 'synthetic_verifyx', 'SYNTHETIC_VERIFY', ''])
      expect(
        sp.gate.capture({ send: v, pair: ok.pair, request: ok.request } as unknown as Spec),
      ).toBeNull();
    expect(sp.gate.capture(ok)).not.toBeNull();
  });
});

describe('装配时拒绝(fail-closed):重复 id / 重复请求字节 / 坏摘要 / 空对集', () => {
  it.each([
    ['duplicate_id', [pairOf(0), pairOf(1, { id: 'p-0' })], SHA],
    [
      'duplicate_request',
      [
        pairOf(0),
        pairOf(1, {
          chunk_text: pairOf(0).chunk_text,
          quote: pairOf(0).quote,
          fields: pairOf(0).fields,
        }),
      ],
      SHA,
    ],
    ['pairs_empty', [], SHA],
    ['pairs_sha256', [pairOf(0)], 'xyz'],
    ['pair_shape', [pairOf(0, { quote: 5 as never })], SHA],
    ['pair_shape', [pairOf(0, { id: '' })], SHA],
    ['pair_shape', [null as never], SHA],
  ])('%s', (reason, pairs, sha) => {
    let detail: unknown;
    try {
      createSyntheticProvenance({ pairsSha256: sha, pairs, verifySystem: JUDGE_SYSTEM });
    } catch (e) {
      detail = (e as { detail: unknown }).detail;
    }
    expect(detail).toEqual({ reason });
  });
  it('冻结对集(examples):48 对的请求字节互不相同、call_id 互不相同,可装配', () => {
    const raw = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL('../../examples/synthetic/judge-quality/pairs.json', import.meta.url),
        ),
        'utf8',
      ),
    ) as SyntheticPairFacts[] | { pairs: SyntheticPairFacts[] };
    const pairs = Array.isArray(raw) ? raw : raw.pairs;
    expect(pairs.length).toBe(48);
    const ids = pairs.map((p) => `v-${sha256Hex(canonicalJson(reqOf(p))).slice(0, 24)}`);
    expect(new Set(ids).size).toBe(pairs.length);
    const sp = mk(pairs);
    for (const p of pairs) expect(sp.verifySend(reqOf(p))).not.toBeNull();
  });
});

describe('管线与判定器集成', () => {
  const BUDGET = { build_max_tokens: 100_000, call_max_tokens: 10_000 };
  const taggedOf = (
    sp: ReturnType<typeof mk>,
    i = 0,
    over: Partial<TaggedModelRequest> = {},
  ): TaggedModelRequest => {
    const req = reqOf(PAIRS[i] as SyntheticPairFacts);
    return {
      purpose: 'verify',
      max_output_tokens: 100,
      call_id: `v-${sha256Hex(judgeUser(req)).slice(0, 24)}`,
      send: sp.verifySend(req)!,
      ...over,
    };
  };
  it('集内的对经管线发送:适配器收到的字节 = JUDGE_SYSTEM + judgeUser', async () => {
    const sp = mk();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: sp.gate,
    });
    const r = await e.callTagged(taggedOf(sp));
    expect(r.kind).toBe('ok');
    expect(e.sent).toEqual([
      { system: JUDGE_SYSTEM, user: judgeUser(reqOf(PAIRS[0] as SyntheticPairFacts)) },
    ]);
  });
  it('裸请求 / 真语料形态 / 伪造规格 -> denied{provenance},零预留零请求', async () => {
    const sp = mk();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: sp.gate,
    });
    expect(await e.call('hello', { system: 'sys', purpose: 'verify' })).toEqual({
      kind: 'denied',
      layer: 'provenance',
    });
    const forged = taggedOf(sp, 0, {
      send: {
        send: 'synthetic_verify',
        pair: {},
        request: reqOf(PAIRS[0] as SyntheticPairFacts),
      } as never,
    });
    expect(await e.callTagged(forged)).toEqual({ kind: 'denied', layer: 'provenance' });
    const realShape = taggedOf(sp, 0, {
      send: {
        send: 'verify',
        chunk: {},
        candidate: {},
        request: reqOf(PAIRS[0] as SyntheticPairFacts),
      } as never,
    });
    expect(await e.callTagged(realShape)).toEqual({ kind: 'denied', layer: 'provenance' });
    expect(e.adapter.calls).toBe(0);
    expect(e.reserves.n).toBe(0);
  });
  it('判定器:集外的对 -> 零请求、denied 记 provenance、不落回裸路径;集内的对正常判定', async () => {
    const sp = mk();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: sp.gate,
    });
    const pipeline: ModelPipeline = { call: (r) => e.callTagged(r as TaggedModelRequest) };
    const j = createModelSupportJudge({
      pipeline,
      buildId: 'b-1',
      categories: ['docs'],
      maxOutputTokens: 100,
      provenance: sp,
    });
    const out = await j.judge({ chunk_text: 'not in set', quote: 'q', fields: { value: 'v' } });
    expect(out).toEqual({ kind: 'failed', cause: 'protocol_error' });
    expect(j.denied).toEqual(['provenance']);
    expect(e.adapter.calls).toBe(0);
    expect(e.reserves.n).toBe(0);
    await j.judge(reqOf(PAIRS[1] as SyntheticPairFacts));
    expect(e.adapter.calls).toBe(1);
  });
});
