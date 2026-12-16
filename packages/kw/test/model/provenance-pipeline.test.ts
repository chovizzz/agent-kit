import { describe, expect, it } from 'vitest';
import type {
  ExemptRange,
  FinalPayload,
  ProvenanceGate,
  TaggedModelRequest,
} from '../../src/ports/provenance.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { makeModelEnv, OK_TEXT, scriptOf } from '../helpers/model-env.js';
import { chunkOf, extractFixture, FILE, newProvenance } from '../helpers/provenance-env.js';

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

/** 记录每次装配 / 校验的探针(委托真实现;只是观察,不改结果)。 */
const spyGate = (inner: ProvenanceGate) => {
  const seen = { assembled: [] as number[], verified: [] as FinalPayload[] };
  const gate: ProvenanceGate = {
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
    const withGetter = { ...good };
    Object.defineProperty(withGetter, 'call_id', {
      enumerable: true,
      get() {
        throw new Error('getter must not run');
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
    for (const b of bad) {
      expect(await e.callTagged(b as never)).toEqual({ kind: 'denied', layer: 'provenance' });
    }
    zeroEffects(e);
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
