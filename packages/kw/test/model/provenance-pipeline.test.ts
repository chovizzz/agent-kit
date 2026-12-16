import { describe, expect, it } from 'vitest';
import type {
  ExemptRange,
  FinalPayload,
  ProvenanceGate,
  TaggedModelRequest,
} from '../../src/ports/provenance.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { makeModelEnv, OK_TEXT, scriptOf } from '../helpers/model-env.js';
import {
  chunkOf,
  CTX_V,
  extractFixture,
  FILE,
  judgeReqOf,
  newProvenance,
  verifyFixture,
} from '../helpers/provenance-env.js';

/**
 * KW5 S5.3b-2:管线侧的来源标签闸——真路径必带标签(装配开关,不看请求)、顺序(标签先于扫描先于预留)、
 * 同一份冻结载荷、重试重新生成、豁免只作用于装配器记录的区间。全部合成数据。
 */
const BUDGET = { build_max_tokens: 100_000, call_max_tokens: 10_000 };
const MARK = 'SYNTHETIC-LEAK-MARK';
const markScanner = (log: string[] = []): Scanner => ({
  scan(text: string) {
    log.push(text);
    const at = text.indexOf(MARK);
    return at < 0 ? [] : [{ rule: 'synthetic', start: at, end: at + MARK.length }];
  },
});
const ledgerText = (e: ReturnType<typeof makeModelEnv>): string =>
  e.mem.exists(e.ledgerPath) ? e.mem.readText(e.ledgerPath) : '';
const taggedOf = (
  p: ReturnType<typeof newProvenance>,
  o: Partial<TaggedModelRequest> = {},
): TaggedModelRequest => {
  const chunk = p.recordChunk(chunkOf()) as never;
  return {
    purpose: 'extract',
    max_output_tokens: 100,
    call_id: 'x-1',
    send: p.extractSend(chunk),
    ...o,
  };
};
const zeroEffects = (e: ReturnType<typeof makeModelEnv>): void => {
  expect(e.adapter.calls).toBe(0);
  expect(e.reserves.n).toBe(0);
  expect(e.approvalChecks.n).toBe(0);
  expect(ledgerText(e)).toBe('');
};

describe('真路径必带标签:由装配开关决定,不由请求方决定(M-S53B-TAG-REAL-REQUIRED)', () => {
  it('装配了来源闸的管线:裸 system / user 请求 -> denied{provenance},零预留、零账本行、零请求', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    expect(await e.call('hello', { system: 'sys' })).toEqual({
      kind: 'denied',
      layer: 'provenance',
    });
    expect(await e.call('hello', { system: 'sys', paths: ['a/b'] })).toEqual({
      kind: 'denied',
      layer: 'provenance',
    });
    zeroEffects(e);
  });
  it('裸请求在入口就拒:即使来源闸本身全放行也到不了扫描 / 预留(不靠后面的逐字节校验兜底)', async () => {
    const seen = { capture: 0, assemble: 0, verify: 0 };
    const gate: ProvenanceGate = {
      capture: (s) => (seen.capture++, s),
      assemble: () => (seen.assemble++, { ok: true, system: 's', user: 'u', tags: [], exempt: [] }),
      verify: () => (seen.verify++, { ok: true }),
    };
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: gate,
    });
    expect(await e.call('hello', { system: 'sys' })).toEqual({
      kind: 'denied',
      layer: 'provenance',
    });
    expect(seen).toEqual({ capture: 0, assemble: 0, verify: 0 });
    zeroEffects(e);
  });
  it('夹具路径(未装配来源闸)收到带来源的请求同样拒(装配错位 fail-closed);裸请求照旧', async () => {
    const e = makeModelEnv({ script: scriptOf({ ok: { text: OK_TEXT } }), budget: BUDGET });
    expect(await e.callTagged(taggedOf(newProvenance()))).toEqual({
      kind: 'denied',
      layer: 'provenance',
    });
    zeroEffects(e);
    expect((await e.call('hello')).kind).toBe('ok');
  });
  it('带来源的请求不得夹带 system / user / paths 或缺键 -> 拒(运行时多余键)', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    for (const extra of [{ system: 'raw' }, { user: 'raw' }, { paths: ['x'] }, { auth: 1 }]) {
      expect(await e.callTagged({ ...taggedOf(p), ...extra })).toEqual({
        kind: 'denied',
        layer: 'provenance',
      });
    }
    const noId: Record<string, unknown> = { ...taggedOf(p) };
    delete noId['call_id'];
    expect(await e.callTagged(noId)).toEqual({ kind: 'denied', layer: 'provenance' });
    zeroEffects(e);
  });
  it('对照:合法带来源请求 -> ok;适配器收到的正文就是装配器生成的字节,且没有 paths', async () => {
    const p = newProvenance();
    const f = extractFixture(p);
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    expect((await e.callTagged(taggedOf(p))).kind).toBe('ok');
    expect(e.sent).toEqual([{ system: f.asm.system, user: f.asm.user }]);
    expect(e.pathsSeen).toEqual([false]);
  });
  it('错用途 / 来源记录不是本实例的 -> 拒', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    expect(await e.callTagged(taggedOf(p, { purpose: 'verify' }))).toEqual({
      kind: 'denied',
      layer: 'provenance',
    });
    expect(await e.callTagged(taggedOf(newProvenance()))).toEqual({
      kind: 'denied',
      layer: 'provenance',
    });
    zeroEffects(e);
  });
});

describe('顺序:标签校验先于出站扫描先于审批预检先于预留(M-S53B-TAG-BEFORE-SCAN)', () => {
  it('标签不过:扫描器一次都没被调用;账本零行', async () => {
    const log: string[] = [];
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: newProvenance().gate,
      outbound: markScanner(log),
    });
    await e.call('hello'); // 裸请求:标签缺失
    await e.callTagged(taggedOf(newProvenance())); // 他实例的记录
    expect(log).toEqual([]);
    zeroEffects(e);
  });
  it('标签过、扫描命中(正文含标记):返回 outbound_scan 而非 provenance;预检 / 预留零次', async () => {
    const p = newProvenance();
    const chunk = p.recordChunk(chunkOf({ text: `# T\n${MARK}\n` })) as never;
    const log: string[] = [];
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
      outbound: markScanner(log),
    });
    const r = await e.callTagged({ ...taggedOf(p), send: p.extractSend(chunk) });
    expect(r).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(log.length).toBeGreaterThan(0);
    zeroEffects(e);
  });
});

describe('顺序:最终 verify 拒绝(真装配成功、仅最终校验拒)先于扫描 / 预检 / 预留(M-S53B-TAG-BEFORE-SCAN)', () => {
  it('装配成功但 verify 返回拒绝:扫描器零调用、预检零、预留零、账本零、适配器零', async () => {
    const p = newProvenance();
    const log: string[] = [];
    const gate: ProvenanceGate = {
      capture: (s) => p.gate.capture(s),
      assemble: (s, c) => p.gate.assemble(s, c),
      verify: () => ({ ok: false, reason: 'bytes' }),
    };
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: gate,
      outbound: markScanner(log),
    });
    expect(await e.callTagged(taggedOf(p))).toEqual({ kind: 'denied', layer: 'provenance' });
    expect(log).toEqual([]);
    zeroEffects(e);
  });
});

/** 记录每次装配 / 校验的探针(委托真实现;只是观察,不改结果)。 */
const spyGate = (inner: ProvenanceGate) => {
  const seen = { assembled: [] as number[], verified: [] as FinalPayload[] };
  const gate: ProvenanceGate = {
    capture: (s) => inner.capture(s),
    assemble: (s, c) => {
      seen.assembled.push(c.attempt);
      return inner.assemble(s, c);
    },
    verify: (pl) => {
      seen.verified.push(pl);
      return inner.verify(pl);
    },
  };
  return { gate, seen };
};

describe('同一份冻结载荷(M-S53B-PAYLOAD-SINGLE)', () => {
  it('校验的载荷深冻结,且字段(system / user / call_id / purpose)就是适配器收到的与预留估算用的', async () => {
    const p = newProvenance();
    const { gate, seen } = spyGate(p.gate);
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: gate,
    });
    expect((await e.callTagged(taggedOf(p))).kind).toBe('ok');
    expect(seen.verified).toHaveLength(1);
    const pl = seen.verified[0] as FinalPayload;
    expect(Object.isFrozen(pl) && Object.isFrozen(pl.tags) && Object.isFrozen(pl.exempt)).toBe(
      true,
    );
    expect(Object.isFrozen(pl.destination) && pl.tags.every((t) => Object.isFrozen(t))).toBe(true);
    expect(() => {
      (pl as { user: string }).user = 'x';
    }).toThrow(TypeError);
    expect(e.sent).toEqual([{ system: pl.system, user: pl.user }]);
    expect(pl.adapter).toBe('fake');
    expect(pl.attempt).toBe(1);
    // 预留 = 载荷 system + user 字节 + 输出上限(fake 适配器的上界公式)
    expect(ledgerText(e)).toContain(`"call_id":"${pl.call_id}"`);
  });
  it('预留等待期间调用方改写原请求对象:预留估算、授权用途、适配器入参都仍以已校验载荷为准', async () => {
    const p = newProvenance();
    const req = taggedOf(p);
    const { gate, seen } = spyGate(p.gate);
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: gate,
      onReserve: (live) => {
        const r = live as unknown as Record<string, unknown>;
        r['call_id'] = 'swapped';
        r['max_output_tokens'] = 1;
        r['purpose'] = 'verify';
      },
    });
    const f = extractFixture(newProvenance());
    expect((await e.callTagged(req)).kind).toBe('ok');
    expect(seen.verified).toHaveLength(1);
    const pl = seen.verified[0] as FinalPayload;
    expect(e.sent).toEqual([{ system: f.asm.system, user: f.asm.user }]);
    // 预留入参 = 载荷字段(估算用载荷的 system / user,不是改写后的值)
    expect(e.reserves.args).toEqual([
      {
        purpose: 'extract',
        call_id: 'x-1',
        input_upper: e.adapter.inputUpperBound({ system: pl.system, user: pl.user }),
        output_cap: 100,
      },
    ]);
    expect(ledgerText(e)).not.toContain('swapped');
  });
  it('入口只收精确四个自有数据属性:getter / symbol 键 / 不可枚举键 / 畸形标量 -> 拒(不抛、零副作用)', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    const good = taggedOf(p);
    // 计数式 getter:返回**合法值**。若入口读了它,请求本会通过;拒绝且计数为 0 才证明「getter 不执行」而不是「值不合法」
    let getterReads = 0;
    const withGetter = { ...good };
    Object.defineProperty(withGetter, 'call_id', {
      enumerable: true,
      get() {
        getterReads++;
        return 'x-1';
      },
    });
    const withSymbol = { ...good, [Symbol('x')]: 1 };
    const hidden = { ...good };
    Object.defineProperty(hidden, 'extra', { value: 1, enumerable: false });
    const bad = [
      withGetter,
      withSymbol,
      hidden,
      { ...good, max_output_tokens: 0 },
      { ...good, max_output_tokens: 1.5 },
      { ...good, max_output_tokens: '100' },
      { ...good, call_id: '' },
      { ...good, call_id: 7 },
      { ...good, send: null },
      { ...good, purpose: 'curate' },
    ];
    for (const [i, b] of bad.entries()) {
      expect(await e.callTagged(b as never), `bad[${i}]`).toEqual({
        kind: 'denied',
        layer: 'provenance',
      });
    }
    expect(getterReads).toBe(0);
    zeroEffects(e);
  });
  it('四个必填键各自必须是**可枚举**的自有数据属性:值合法但不可枚举 -> 拒(M-S53B3-TAGGED-ENUMERABLE),对照:可枚举时同值通过', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    for (const k of ['call_id', 'max_output_tokens', 'purpose', 'send'] as const) {
      const good = taggedOf(p);
      const hiddenKey: Record<string, unknown> = { ...good };
      Object.defineProperty(hiddenKey, k, {
        value: good[k],
        enumerable: false,
        writable: true,
        configurable: true,
      });
      expect(await e.callTagged(hiddenKey as never), k).toEqual({
        kind: 'denied',
        layer: 'provenance',
      });
      zeroEffects(e);
    }
    // 正向对照:同一组值全部可枚举 -> 通过(证明上面的拒绝来自「不可枚举」,不是别的字段)
    expect((await e.callTagged(taggedOf(p))).kind).toBe('ok');
  });
  it('重试:每次尝试重新装配并重新校验,新标签不复用;适配器两次收到的字节相同', async () => {
    const p = newProvenance();
    const { gate, seen } = spyGate(p.gate);
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'server_error' } }, { ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: gate,
    });
    expect((await e.callTagged(taggedOf(p))).kind).toBe('ok');
    expect(seen.assembled).toEqual([1, 2]);
    expect(seen.verified.map((x) => x.attempt)).toEqual([1, 2]);
    expect(seen.verified[0]?.tags[0]?.tag).not.toBe(seen.verified[1]?.tags[0]?.tag);
    expect(e.sent[0]).toEqual(e.sent[1]);
  });
  it('重试时来源校验转为拒绝(模拟标签被换):预留只发生一次,账本保留首次尝试', async () => {
    const p = newProvenance();
    let n = 0;
    const gate: ProvenanceGate = {
      capture: (s) => p.gate.capture(s),
      assemble: (s, c) => p.gate.assemble(s, c),
      verify: (pl) => (++n > 1 ? { ok: false, reason: 'tag' } : p.gate.verify(pl)),
    };
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'server_error' } }, { ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: gate,
    });
    expect(await e.callTagged(taggedOf(p))).toEqual({ kind: 'denied', layer: 'provenance' });
    expect(e.adapter.calls).toBe(1);
    expect(e.reserves.n).toBe(1);
  });
});

describe('路径熵豁免只作用于装配器记录的区间(M-S53B-EXEMPT-RANGE-ONLY)', () => {
  const PATH = 'docs/very-long-synthetic-path.md';
  /** 外层扫描器把「路径串」当命中;路径扫描器(按组件口径)不命中——模拟「路径熵」只在头行豁免。 */
  const outbound: Scanner = {
    scan: (t) => (t.includes(PATH) ? [{ rule: 'synthetic-path', start: 0, end: 1 }] : []),
  };
  const pathScanner: Scanner = { scan: () => [] };
  const mk = (user: string, exempt: ExemptRange[]) => {
    const gate: ProvenanceGate = {
      capture: (s) => s,
      assemble: () => ({ ok: true, system: 's', user, tags: [], exempt }),
      verify: () => ({ ok: true }), // 只测扫描侧:校验放行的替身(真校验另有断言)
    };
    return makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: gate,
      outbound,
      outboundPath: pathScanner,
    });
  };
  const head = `chunk_id: c\nfile: ${PATH}\nformat: markdown\n---\n`;
  const range = (u: string): ExemptRange => {
    const start = u.indexOf('file: ');
    return { slot: 'user', start, end: start + `file: ${PATH}`.length };
  };
  const fakeSend = taggedOf(newProvenance());
  it('路径只在头行(区间内)-> 放行', async () => {
    const u = head + 'body';
    const e = mk(u, [range(u)]);
    expect((await e.callTagged(fakeSend)).kind).toBe('ok');
  });
  it('同一路径串又出现在正文 -> 命中(区间外不豁免)', async () => {
    const u = head + `see ${PATH}`;
    const e = mk(u, [range(u)]);
    expect(await e.callTagged(fakeSend)).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(e.adapter.calls).toBe(0);
  });
  it('区间越界 / 倒置 / 重叠 -> 命中(fail-closed)', async () => {
    const u = head + 'body';
    const r = range(u);
    for (const bad of [
      [{ ...r, end: u.length + 5 }],
      [{ ...r, start: r.end, end: r.start }],
      [r, { ...r }],
    ]) {
      const e = mk(u, bad);
      expect(await e.callTagged(fakeSend)).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    }
  });
  it('真闸下:同一路径串出现在块正文里 -> 命中;头行里的路径不连累(端到端经真实装配)', async () => {
    const p = newProvenance();
    const chunk = p.recordChunk(chunkOf({ text: `# T\nmentions ${FILE} again\n` })) as never;
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
      outbound: {
        scan: (t) => (t.includes(FILE) ? [{ rule: 'synthetic-path', start: 0, end: 1 }] : []),
      },
      outboundPath: pathScanner,
    });
    expect(await e.callTagged({ ...taggedOf(p), send: p.extractSend(chunk) })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    const clean = newProvenance();
    const e2 = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: clean.gate,
      outbound: {
        scan: (t) => (t.includes(FILE) ? [{ rule: 'synthetic-path', start: 0, end: 1 }] : []),
      },
      outboundPath: pathScanner,
    });
    expect((await e2.callTagged(taggedOf(clean))).kind).toBe('ok');
  });
});

describe('同一份载荷贯穿扫描 / 授权 / 发送(M-S53B-PAYLOAD-SINGLE)', () => {
  it('扫描器收到的正文(含豁免后的视图)、授权凭证用途、适配器入参都与同一次 verify 的载荷一致', async () => {
    const p = newProvenance();
    const { gate, seen } = spyGate(p.gate);
    const log: string[] = [];
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: gate,
      outbound: markScanner(log),
      outboundPath: { scan: () => [] },
      onReserve: (live) => {
        const r = live as unknown as Record<string, unknown>;
        r['call_id'] = 'swapped';
        r['max_output_tokens'] = 1;
        r['purpose'] = 'verify';
      },
    });
    expect((await e.callTagged(taggedOf(p))).kind).toBe('ok');
    expect(seen.verified).toHaveLength(1);
    const pl = seen.verified[0] as FinalPayload;
    const ex = pl.exempt[0] as { start: number; end: number };
    const usr = pl.user.slice(0, ex.start) + 'file: <path>' + pl.user.slice(ex.end);
    expect(log).toEqual([pl.system, usr, `${pl.system}\n${usr}`]);
    expect(e.reqs).toEqual([
      {
        purpose: pl.purpose,
        call_id: pl.call_id,
        max_output_tokens: pl.max_output_tokens,
        auth_purpose: pl.purpose,
      },
    ]);
    expect(e.reqs[0]?.call_id).toBe('x-1');
  });
  it('入口固定发送规格及其数据:重试等待期间改写判定请求的 fields,下一次装配仍用入口时的值', async () => {
    const p = newProvenance();
    const v = verifyFixture(p, CTX_V);
    const send = {
      send: 'verify',
      chunk: v.chunk,
      candidate: v.cand,
      request: judgeReqOf(),
    } as const;
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'server_error' } }, { ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
      onReserve: () => {
        (send.request.fields as Record<string, string>)['entity'] = 'tampered:entity';
      },
    });
    const r = await e.callTagged({
      purpose: 'verify',
      max_output_tokens: 100,
      call_id: 'v-1',
      send,
    });
    expect(r.kind).toBe('ok');
    expect(e.sent).toHaveLength(2);
    expect(e.sent[0]).toEqual(e.sent[1]);
    expect(e.sent[1]?.user).toBe(v.asm.user);
    expect(e.sent[1]?.user).not.toContain('tampered');
  });
  it('capture:改写原对象不影响副本;形状不符 -> null;副本深冻结', () => {
    const p = newProvenance();
    const v = verifyFixture(p);
    const orig = judgeReqOf();
    const cap = p.gate.capture({
      send: 'verify',
      chunk: v.chunk,
      candidate: v.cand,
      request: orig,
    });
    expect(cap).not.toBeNull();
    (orig.fields as Record<string, string>)['entity'] = 'x';
    const c = cap as { request: { fields: Record<string, string> } };
    expect(c.request.fields['entity']).toBe('service:window');
    expect(Object.isFrozen(cap) && Object.isFrozen(c.request.fields)).toBe(true);
    expect(p.gate.capture({ send: 'extract' } as never)).toBeNull();
    expect(p.gate.capture({ ...v.send, extra: 1 } as never)).toBeNull();
    expect(p.gate.capture(null as never)).toBeNull();
  });
  it('capture 对判定请求做运行时形状校验:多余键 / 未知字段名 / 非字符串值 / 数组 / getter 一律 null', () => {
    const p = newProvenance();
    const v = verifyFixture(p);
    const mk = (request: unknown) =>
      p.gate.capture({ send: 'verify', chunk: v.chunk, candidate: v.cand, request } as never);
    const ok = judgeReqOf();
    expect(mk(ok)).not.toBeNull();
    const own = (k: string, value: unknown, base: object): object =>
      Object.defineProperty({ ...base }, k, { value, enumerable: true });
    // 计数式 getter:返回合法引文;拒绝 + 计数 0 = 没执行它
    let getterReads = 0;
    const getter = { ...ok };
    Object.defineProperty(getter, 'quote', {
      enumerable: true,
      get() {
        getterReads++;
        return ok.quote;
      },
    });
    const bad = [
      { ...ok, extra: 1 },
      { chunk_text: ok.chunk_text, quote: ok.quote },
      { ...ok, fields: [] },
      { ...ok, fields: { value: { unexpected: 'text' } } },
      { ...ok, fields: { ...ok.fields, unknown_field: 'x' } },
      { ...ok, fields: { ...ok.fields, value: 7 } },
      // 自有数据键 `__proto__`:不得在复制时被静默吞掉
      own('__proto__', 'x', ok),
      { ...ok, fields: own('__proto__', 'x', ok.fields) },
      { ...ok, quote: 5 },
      getter,
      null,
      'str',
    ];
    // 断言消息只用下标:序列化 b 会自己触发 getter
    for (const [i, b] of bad.entries()) expect(mk(b), `bad[${i}]`).toBeNull();
    expect(getterReads).toBe(0);
  });
  it('异常代理 / 抛错的属性访问:拒而不抛', async () => {
    const p = newProvenance();
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      provenance: p.gate,
    });
    const boom = new Proxy(
      {},
      {
        has() {
          throw new Error('trap');
        },
      },
    );
    expect(await e.callTagged(boom as never)).toEqual({ kind: 'denied', layer: 'provenance' });
    zeroEffects(e);
  });
});
