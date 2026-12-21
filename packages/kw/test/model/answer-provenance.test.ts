import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { excerptLength } from '../../src/eval/arms-model.js';
import {
  ANSWER_ERRORS,
  ANSWER_SYSTEM_CONTROL,
  ANSWER_TEMPLATES,
} from '../../src/eval/answer-prompt.js';
import { EXTRACT_SYSTEM } from '../helpers/extract-system.js';
import { JUDGE_SYSTEM } from '../../src/model/judge.js';
import { ANSWER_MAX_TURNS, createProvenance } from '../../src/model/provenance.js';
import type { Provenance } from '../../src/model/provenance.js';
import type { FinalPayload, SendSpec, SourceRecord } from '../../src/ports/provenance.js';
import { sha256Hex } from '../../src/util/hash.js';

/**
 * KW5 S5.3b-3b:答题来源标签的签发 / 装配 / 校验(CONTRACT §19.16 续三)。全部合成数据。
 * 拒绝原因是内部定位用;对外一律折成 denied{provenance}。
 */
const expectHolds = <T>(prop: fc.IProperty<T>, params: fc.Parameters<T>): void => {
  const r = fc.check(prop, params);
  expect(r.failed, `seed=${r.seed} counterexample=${JSON.stringify(r.counterexample)}`).toBe(false);
};

const GUIDE = '# Guide\nThe synthetic window opens on Tuesday.\nOwner: team-one\n';
const NOTES = '# Notes\nUnrelated synthetic line.\n';
const FILES = new Map([
  ['docs/guide.md', sha256Hex(GUIDE)],
  ['docs/notes.md', sha256Hex(NOTES)],
]);
const QS = new Map([
  ['q-alpha', 'When does the synthetic window open?'],
  ['q-beta', 'Who owns the synthetic queue?'],
]);
const make = (o: { answer?: boolean; files?: Map<string, string> } = {}): Provenance =>
  createProvenance({
    grantSha256: 'a'.repeat(64),
    corpusSha256: 'b'.repeat(64),
    files: o.files ?? FILES,
    templates: { extract_system: EXTRACT_SYSTEM, verify_system: JUDGE_SYSTEM },
    ...(o.answer === false ? {} : { answer: { templates: ANSWER_TEMPLATES, questions: QS } }),
  });

type Ctx = { purpose: 'answer'; call_id: string; attempt: number; nonce: object };
const ctx = (call = 'control-q0-r1'): Ctx => ({
  purpose: 'answer',
  call_id: call,
  attempt: 1,
  nonce: Object.freeze({}),
});
const payloadOf = (
  asm: Extract<ReturnType<Provenance['gate']['assemble']>, { ok: true }>,
  c: Ctx,
  over: Partial<FinalPayload> = {},
): FinalPayload => ({
  purpose: 'answer',
  system: asm.system,
  user: asm.user,
  max_output_tokens: 100,
  call_id: c.call_id,
  attempt: c.attempt,
  attempt_nonce: c.nonce,
  destination: { adapter: 'fake', endpoint: 'none:', account: 'acct' },
  adapter: 'fake',
  protocol: '',
  model: '',
  tags: asm.tags,
  exempt: asm.exempt,
  ...over,
});
const rec = <T>(r: T | null): T => {
  expect(r).not.toBeNull();
  return r as T;
};
const READ_OF = (file: string, text: string) => ({
  file,
  fileText: text,
  body: text,
  derivation: 'read' as const,
});

/** 一个合法的两轮对照臂发送规格(read 摘录 + 受控错误)。 */
function controlSend(p: Provenance) {
  const q = rec(p.recordQuestion('q-alpha'));
  const o0 = rec(p.recordOutput(q, 'control', '{"action":"tool","tool":"read"}'));
  const r0 = rec(p.recordExcerpt(q, [READ_OF('docs/guide.md', GUIDE)]));
  const o1 = rec(p.recordOutput(q, 'control', '{"action":"tool","tool":"grep"}'));
  const r1 = rec(p.recordToolError(q, 'not_found'));
  const send = p.answerSend('control', q, [
    { output: o0, result: r0 },
    { output: o1, result: r1 },
  ]);
  return { q, o0, r0, o1, r1, send };
}
const asmOk = (p: Provenance, send: SendSpec, c: Ctx = ctx()) => {
  const a = p.gate.assemble(send, c);
  if (!a.ok) throw new Error(`assemble: ${a.reason}`);
  return { a, c, payload: payloadOf(a, c) };
};
const reasonOf = (r: { ok: boolean; reason?: string }): string =>
  r.ok ? 'ok' : (r.reason as string);

describe('签发入口', () => {
  it('题只能按冻结题集里的 id 签发;题集外 id、非字符串、未配置答题都得 null', () => {
    const p = make();
    expect(p.recordQuestion('q-alpha')).not.toBeNull();
    expect(p.recordQuestion('q-nope')).toBeNull();
    expect(p.recordQuestion('__proto__')).toBeNull();
    expect(p.recordQuestion(7 as never)).toBeNull();
    expect(make({ answer: false }).recordQuestion('q-alpha')).toBeNull();
  });
  it('输出 / wiki / 错误记录必须绑本实例签发的题记录;别的实例或伪造对象 -> null', () => {
    const p = make();
    const other = make();
    const q = rec(p.recordQuestion('q-alpha'));
    const foreign = rec(other.recordQuestion('q-alpha'));
    expect(p.recordOutput(foreign, 'wiki', 't')).toBeNull();
    expect(p.recordWiki(foreign, 't')).toBeNull();
    expect(p.recordToolError(foreign, 'not_found')).toBeNull();
    expect(p.recordExcerpt(foreign, [READ_OF('docs/guide.md', GUIDE)])).toBeNull();
    const fake = { kind: 'question' } as unknown as SourceRecord;
    expect(p.recordOutput(fake, 'wiki', 't')).toBeNull();
    expect(p.recordOutput(q, 'other' as never, 't')).toBeNull();
    expect(p.recordOutput(q, 'wiki', 5 as never)).toBeNull();
  });
  it('错误码不在受控错误表里 -> null;表内码可签发', () => {
    const p = make();
    const q = rec(p.recordQuestion('q-alpha'));
    for (const code of [
      'invalid_action',
      'unknown_tool',
      'bad_args',
      'not_found',
      'path_not_allowed',
    ])
      expect(p.recordToolError(q, code), code).not.toBeNull();
    for (const code of ['', 'nope', '__proto__', 'not_found\n'])
      expect(p.recordToolError(q, code), code).toBeNull();
  });
  it('摘录派生核对:文件不在锁内 / 文件文本摘要与锁不符 / read 正文不是整文 -> null', () => {
    const p = make();
    const q = rec(p.recordQuestion('q-alpha'));
    expect(p.recordExcerpt(q, [READ_OF('docs/other.md', GUIDE)])).toBeNull();
    expect(p.recordExcerpt(q, [READ_OF('docs/guide.md', `${GUIDE}x`)])).toBeNull();
    expect(
      p.recordExcerpt(q, [{ ...READ_OF('docs/guide.md', GUIDE), body: GUIDE.slice(0, 5) }]),
    ).toBeNull();
    expect(p.recordExcerpt(q, [])).toBeNull();
    expect(p.recordExcerpt(q, [READ_OF('docs/guide.md\nfile: x', GUIDE)])).toBeNull();
  });
  it('grep 派生核对:行号须严格递增且行文本逐字等于该文件第 n 行;越界 / 重复 / 篡改 / 空正文 -> null', () => {
    const p = make();
    const q = rec(p.recordQuestion('q-alpha'));
    const g = (body: string) =>
      p.recordExcerpt(q, [{ file: 'docs/guide.md', fileText: GUIDE, body, derivation: 'grep' }]);
    expect(g('2:The synthetic window opens on Tuesday.')).not.toBeNull();
    expect(g('2:The synthetic window opens on Tuesday.\n3:Owner: team-one')).not.toBeNull();
    expect(g('3:Owner: team-one\n2:The synthetic window opens on Tuesday.')).toBeNull();
    expect(
      g('2:The synthetic window opens on Tuesday.\n2:The synthetic window opens on Tuesday.'),
    ).toBeNull();
    expect(g('2:The synthetic window opens on Wednesday.')).toBeNull();
    expect(g('99:x')).toBeNull();
    expect(g('0:# Guide')).toBeNull();
    expect(g('')).toBeNull();
    expect(g('no line number')).toBeNull();
  });
});

describe('装配与校验', () => {
  it('合法两轮发送:user 依序含题面 / 输出 / 摘录 / 受控错误文案,校验通过;槽位 = 4 加 4k', () => {
    const p = make();
    const { send } = controlSend(p);
    const { a, payload } = asmOk(p, send);
    expect(a.system).toBe(ANSWER_SYSTEM_CONTROL);
    expect(a.user).toContain(JSON.stringify(QS.get('q-alpha')));
    expect(a.tags).toHaveLength(12);
    const slotText = (name: string): string => {
      const s = a.tags.find((x) => x.slot === name);
      return s === undefined ? `no slot ${name}` : a.user.slice(s.start, s.end);
    };
    expect(a.tags.map((x) => x.slot)).toEqual([
      ...['system', 'q_open', 'question'],
      ...['out_open_0', 'out_0', 'res_open_0', 'res_0'],
      ...['out_open_1', 'out_1', 'res_open_1', 'res_1'],
      'close',
    ]);
    expect(slotText('res_0')).toContain('Tuesday');
    expect(Object.values(ANSWER_ERRORS)).toContain(slotText('res_1'));
    expect(slotText('out_0')).toBe(JSON.stringify('{"action":"tool","tool":"read"}'));
    expect(slotText('out_1')).toBe(JSON.stringify('{"action":"tool","tool":"grep"}'));
    expect(p.gate.verify(payload)).toEqual({ ok: true });
  });
  it('摘录的路径熵豁免只覆盖 `file: <路径>` 头行,不覆盖正文', () => {
    const p = make();
    const { send } = controlSend(p);
    const { a } = asmOk(p, send);
    expect(a.exempt).toHaveLength(1);
    const e = a.exempt[0] as { start: number; end: number };
    expect(a.user.slice(e.start, e.end)).toBe('file: docs/guide.md');
  });
  it('零轮发送合法;轮数超上限 -> shape', () => {
    const p = make();
    const q = rec(p.recordQuestion('q-alpha'));
    const zero = asmOk(p, p.answerSend('wiki', q, []), ctx('wiki-q0-r1'));
    expect(p.gate.verify(zero.payload)).toEqual({ ok: true });
    const o = rec(p.recordOutput(q, 'wiki', 'x'));
    const w = rec(p.recordWiki(q, 'y'));
    // 256 是契约值(§19.16 第 38 条),不从实现常量推
    const turnsOf = (n: number) => Array.from({ length: n }, () => ({ output: o, result: w }));
    const full = asmOk(p, p.answerSend('wiki', q, turnsOf(256)), ctx('wiki-q0-r1'));
    expect(p.gate.verify(full.payload)).toEqual({ ok: true });
    const r = p.gate.assemble(p.answerSend('wiki', q, turnsOf(257)), ctx('wiki-q0-r1'));
    expect(reasonOf(r)).toBe('shape');
  });
  it('未配置答题实例:装配与校验都按 purpose 拒', () => {
    const p = make({ answer: false });
    const full = make();
    const { send } = controlSend(full);
    expect(reasonOf(p.gate.assemble(send, ctx()))).toBe('purpose');
    const { payload } = asmOk(full, send);
    expect(reasonOf(p.gate.verify(payload))).toBe('purpose');
  });
  it('臂与记录不匹配:wiki 臂用对照臂摘录、对照臂用 wiki 文本、输出记录的臂不符 -> 拒', () => {
    const p = make();
    const q = rec(p.recordQuestion('q-alpha'));
    const oC = rec(p.recordOutput(q, 'control', 'x'));
    const oW = rec(p.recordOutput(q, 'wiki', 'x'));
    const ex = rec(p.recordExcerpt(q, [READ_OF('docs/guide.md', GUIDE)]));
    const wk = rec(p.recordWiki(q, 'wiki text'));
    expect(p.gate.assemble(p.answerSend('wiki', q, [{ output: oW, result: ex }]), ctx()).ok).toBe(
      false,
    );
    expect(
      p.gate.assemble(p.answerSend('control', q, [{ output: oC, result: wk }]), ctx()).ok,
    ).toBe(false);
    expect(
      reasonOf(p.gate.assemble(p.answerSend('wiki', q, [{ output: oC, result: wk }]), ctx())),
    ).toBe('chain');
  });
  it('跨题记录:别的题的输出 / 结果混进来 -> 拒', () => {
    const p = make();
    const qa = rec(p.recordQuestion('q-alpha'));
    const qb = rec(p.recordQuestion('q-beta'));
    const ob = rec(p.recordOutput(qb, 'wiki', 'x'));
    const wa = rec(p.recordWiki(qa, 'y'));
    const wb = rec(p.recordWiki(qb, 'y'));
    expect(p.gate.assemble(p.answerSend('wiki', qa, [{ output: ob, result: wa }]), ctx()).ok).toBe(
      false,
    );
    const oa = rec(p.recordOutput(qa, 'wiki', 'x'));
    expect(p.gate.assemble(p.answerSend('wiki', qa, [{ output: oa, result: wb }]), ctx()).ok).toBe(
      false,
    );
  });
  it('形状错误:多余字段 / turns 非数组 / 臂非法 / 输出位放了结果记录 -> 拒', () => {
    const p = make();
    const { send, q, r0 } = controlSend(p);
    const bad: unknown[] = [
      { ...send, extra: 1 },
      { ...send, turns: 'x' },
      { ...send, arm: 'judge' },
      p.answerSend('control', q, [{ output: r0, result: r0 }]),
    ];
    for (const b of bad) expect(p.gate.assemble(b as SendSpec, ctx()).ok).toBe(false);
  });
});

describe('入口只读一次', () => {
  it('摘录块带 getter:字段只读一次,校验与渲染用同一份值(不能在两次读取之间换正文)', () => {
    const p = make();
    const q = rec(p.recordQuestion('q-alpha'));
    let reads = 0;
    const block = {
      file: 'docs/guide.md',
      fileText: GUIDE,
      derivation: 'read' as const,
      get body(): string {
        reads++;
        return reads === 1 ? GUIDE : 'forged text';
      },
    };
    const r = rec(p.recordExcerpt(q, [block]));
    expect(reads).toBe(1);
    const o = rec(p.recordOutput(q, 'control', 'x'));
    const { a } = asmOk(p, p.answerSend('control', q, [{ output: o, result: r }]));
    expect(a.user).toContain('The synthetic window opens on Tuesday.');
    expect(a.user).not.toContain('forged text');
  });
  it('摘录文本含孤立代理项 而锁内同位置是替换字符:摘要相同也不签发 read 与 grep 都拒', () => {
    const locked = 'a \ufffd b';
    const forged = 'a \ud800 b';
    expect(sha256Hex(forged)).toBe(sha256Hex(locked));
    const p = make({ files: new Map([['docs/u.md', sha256Hex(locked)]]) });
    const q = rec(p.recordQuestion('q-alpha'));
    const one = (fileText: string, body: string, derivation: 'read' | 'grep') =>
      p.recordExcerpt(q, [{ file: 'docs/u.md', fileText, body, derivation }]);
    expect(one(locked, locked, 'read')).not.toBeNull();
    expect(one(forged, forged, 'read')).toBeNull();
    expect(one(forged, `1:${forged}`, 'grep')).toBeNull();
  });
  it('capture 对发送规格只取一次数据快照:两次给不同长度的数组代理绕不过上限;getter 不执行', () => {
    const p = make();
    const q = rec(p.recordQuestion('q-alpha'));
    const o = rec(p.recordOutput(q, 'wiki', 'x'));
    const w = rec(p.recordWiki(q, 'y'));
    let lens = 0;
    const turns = new Proxy([] as unknown[], {
      get: (t, k, r) => {
        if (k === 'length') return lens++ === 0 ? 0 : ANSWER_MAX_TURNS + 50;
        return Reflect.get(t, k, r) as unknown;
      },
      getOwnPropertyDescriptor: (t, k) =>
        typeof k === 'string' && /^[0-9]+$/.test(k)
          ? { value: { output: o, result: w }, enumerable: true, configurable: true }
          : Reflect.getOwnPropertyDescriptor(t, k),
    });
    const cap = p.gate.capture({ send: 'answer', arm: 'wiki', question: q, turns } as never);
    const got = cap !== null && cap.send === 'answer' ? cap.turns.length : -1;
    expect(got).toBe(0);
    expect(lens).toBe(1);
    let hits = 0;
    const evil = {
      send: 'answer',
      question: q,
      turns: [],
      get arm() {
        hits++;
        return 'wiki';
      },
    };
    expect(p.gate.capture(evil as never)).toBeNull();
    const badTurns: unknown[] = [];
    Object.defineProperty(badTurns, 0, {
      enumerable: true,
      get: () => {
        hits++;
        return { output: o, result: w };
      },
    });
    for (const kind of ['answer', 'extract', 'verify']) {
      const viaKind = {
        arm: 'wiki',
        question: q,
        turns: [],
        get send() {
          hits++;
          return kind;
        },
      };
      expect(p.gate.capture(viaKind as never), kind).toBeNull();
    }
    const viaIndex = { send: 'answer', arm: 'wiki', question: q, turns: badTurns };
    expect(p.gate.capture(viaIndex as never)).toBeNull();
    expect(hits).toBe(0);
  });
  it('capture 不调用输入数组自带的迭代器:长度检查之后的遍历按有界下标', () => {
    const p = make();
    const q = rec(p.recordQuestion('q-alpha'));
    const o = rec(p.recordOutput(q, 'wiki', 'x'));
    const w = rec(p.recordWiki(q, 'y'));
    let iterCalls = 0;
    const turns = [{ output: o, result: w }];
    Object.defineProperty(turns, Symbol.iterator, {
      value: function* () {
        iterCalls++;
        for (let i = 0; i < 1000; i++) yield { output: o, result: w };
      },
    });
    const cap = p.gate.capture(p.answerSend('wiki', q, turns));
    expect(iterCalls).toBe(0);
    expect(cap).not.toBeNull();
    if (cap !== null && cap.send === 'answer') expect(cap.turns).toHaveLength(1);
  });
});

describe('计量与渲染同口径', () => {
  it('摘录槽位在 user 里的长度恒等于臂计量用的 excerptLength 单块与多块;read 与 grep', () => {
    const p = make();
    const q = rec(p.recordQuestion('q-alpha'));
    const o = rec(p.recordOutput(q, 'control', 'x'));
    const sets = [
      [{ file: 'docs/guide.md', body: GUIDE, derivation: 'read' as const }],
      [
        {
          file: 'docs/guide.md',
          body: '2:The synthetic window opens on Tuesday.',
          derivation: 'grep' as const,
        },
        { file: 'docs/notes.md', body: NOTES, derivation: 'read' as const },
      ],
    ];
    for (const blocks of sets) {
      const r = rec(
        p.recordExcerpt(
          q,
          blocks.map((b) => ({
            ...b,
            fileText: b.file === 'docs/guide.md' ? GUIDE : NOTES,
          })),
        ),
      );
      const { a } = asmOk(p, p.answerSend('control', q, [{ output: o, result: r }]));
      const slot = a.tags.find((t) => t.slot === 'res_0');
      expect(slot).toBeDefined();
      expect((slot?.end ?? 0) - (slot?.start ?? 0)).toBe(excerptLength(blocks));
    }
  });
});

describe('篡改与伪造被校验拒绝', () => {
  it('篡改 user 一个字节 含摘录正文内-> 校验拒绝', () => {
    const p = make();
    const { send } = controlSend(p);
    const { payload } = asmOk(p, send);
    for (const at of [0, 20, Math.floor(payload.user.length / 2), payload.user.length - 1]) {
      const user =
        payload.user.slice(0, at) +
        (payload.user[at] === 'Z' ? 'Y' : 'Z') +
        payload.user.slice(at + 1);
      expect(p.gate.verify({ ...payload, user }).ok, `at=${at}`).toBe(false);
    }
  });
  it('属性:任意位置的单字符替换 user 或 system都被拒', () => {
    const p = make();
    const { send } = controlSend(p);
    const { payload } = asmOk(p, send);
    expectHolds(
      fc.property(
        fc.boolean(),
        fc.nat(100_000),
        fc.constantFrom('Z', '0', ' ', 'é'),
        (inUser, k, ch) => {
          const base = inUser ? payload.user : payload.system;
          const at = k % base.length;
          if (base[at] === ch) return;
          const m = base.slice(0, at) + ch + base.slice(at + 1);
          const forged = inUser ? { ...payload, user: m } : { ...payload, system: m };
          expect(p.gate.verify(forged).ok).toBe(false);
        },
      ),
      { numRuns: 200, seed: 20261216 },
    );
  });
  it('槽位重排 / 删除 / 改 tag / 改豁免区间 -> 校验拒绝', () => {
    const p = make();
    const { send } = controlSend(p);
    const { payload } = asmOk(p, send);
    const tags = [...payload.tags];
    const swapped = [...tags];
    [swapped[3], swapped[7]] = [swapped[7] as never, swapped[3] as never];
    expect(p.gate.verify({ ...payload, tags: swapped }).ok).toBe(false);
    expect(p.gate.verify({ ...payload, tags: tags.slice(0, -1) }).ok).toBe(false);
    const t0 = tags[0] as { tag: object };
    expect(
      p.gate.verify({
        ...payload,
        tags: [{ ...(tags[0] as object), tag: { ...t0.tag } } as never, ...tags.slice(1)],
      }).ok,
    ).toBe(false);
    const e = payload.exempt[0] as { slot: 'user'; start: number; end: number };
    expect(p.gate.verify({ ...payload, exempt: [{ ...e, end: e.end + 5 }] }).ok).toBe(false);
    expect(
      p.gate.verify({ ...payload, exempt: [...payload.exempt, { slot: 'user', start: 0, end: 3 }] })
        .ok,
    ).toBe(false);
    expect(p.gate.verify({ ...payload, exempt: [] }).ok).toBe(false);
  });
  it('另一次尝试的标签不通用:换 nonce / call_id / attempt -> 拒', () => {
    const p = make();
    const { send } = controlSend(p);
    const { payload } = asmOk(p, send);
    expect(p.gate.verify({ ...payload, attempt_nonce: Object.freeze({}) }).ok).toBe(false);
    expect(p.gate.verify({ ...payload, call_id: 'control-q0-r9' }).ok).toBe(false);
    expect(p.gate.verify({ ...payload, attempt: 2 }).ok).toBe(false);
  });
  it('别的实例装配的载荷:本实例校验拒绝', () => {
    const a = make();
    const b = make();
    const { payload } = asmOk(a, controlSend(a).send);
    expect(b.gate.verify(payload).ok).toBe(false);
  });
  it('用途伪装:把 answer 载荷改标 extract / verify -> 拒', () => {
    const p = make();
    const { payload } = asmOk(p, controlSend(p).send);
    expect(p.gate.verify({ ...payload, purpose: 'extract' }).ok).toBe(false);
    expect(p.gate.verify({ ...payload, purpose: 'verify' }).ok).toBe(false);
  });
});
