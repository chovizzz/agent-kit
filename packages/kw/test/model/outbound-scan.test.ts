import { describe, expect, it } from 'vitest';
import { createModelCandidateSource, extractUser } from '../../src/model/extract.js';
import type { UnauthorizedModelRequest } from '../../src/ports/model.js';
import { componentPathScanner } from '../../src/realcorpus/scan.js';
import { createScanner, DEFAULT_SCAN } from '../../src/scan/scanner.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { syntheticAwsKey } from '../helpers/synthetic-keys.js';
import { makeModelEnv, OK_TEXT, scriptOf } from '../helpers/model-env.js';

/**
 * KW5 S5.3(CONTRACT §19.15 第 8 条)最终出站正文扫描:每次尝试(含重试)在审批预检与预留之前扫 system / user /
 * 二者拼接;命中或扫描器抛错 -> denied{outbound_scan},零预留、零账本行、零请求。全部合成数据。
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

describe('最终出站正文扫描(pipeline)', () => {
  it('命中 user:denied(outbound_scan),适配器零调用,账本零行', async () => {
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: markScanner(),
    });
    expect(await e.call(`前缀 ${MARK} 后缀`)).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(e.adapter.calls).toBe(0);
    expect(ledgerText(e)).toBe('');
  });
  it('对照:无命中 -> 正常发出;扫描器看到 system、user 与二者拼接(防跨界命中)', async () => {
    const log: string[] = [];
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: markScanner(log),
    });
    expect((await e.call('hello', { system: 'sys' })).kind).toBe('ok');
    expect(e.adapter.calls).toBe(1);
    expect(log).toEqual(['sys', 'hello', 'sys\nhello']);
    expect(e.sent).toEqual([{ system: 'sys', user: 'hello' }]);
  });
  it('只有 system 命中 -> 拒,零调用、零账本行、零预留', async () => {
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: markScanner(),
    });
    expect(await e.call('clean', { system: `s ${MARK}` })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
    expect(e.reserves.n).toBe(0);
    expect(ledgerText(e)).toBe('');
  });
  it('跨界命中:system 与 user 单扫都不命中、仅拼接串命中 -> 拒(零调用、零预留)', async () => {
    const joined: Scanner = {
      scan: (t) => (t === 'left\nright' ? [{ rule: 'synthetic', start: 0, end: 1 }] : []),
    };
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: joined,
    });
    expect(await e.call('right', { system: 'left' })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
    expect(e.reserves.n).toBe(0);
    expect(ledgerText(e)).toBe('');
  });
  it('扫描器抛错一律当命中(fail-closed):零调用、零预留、零账本行', async () => {
    const boom: Scanner = {
      scan: () => {
        throw new Error('scanner down');
      },
    };
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: boom,
    });
    expect(await e.call('hello')).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(e.adapter.calls).toBe(0);
    expect(e.reserves.n).toBe(0);
    expect(ledgerText(e)).toBe('');
  });
  it('每次尝试都扫(含重试):首次通过并已预留,重试时扫描器变为命中 -> 预留只发生一次,适配器只调用一次', async () => {
    let n = 0;
    // 前三次 scan(= 第一次尝试的 system / user / 拼接)不命中;之后一律命中
    const flip: Scanner = {
      scan: () => (++n > 3 ? [{ rule: 'synthetic', start: 0, end: 1 }] : []),
    };
    const e = makeModelEnv({
      script: scriptOf({ retryable: { cause: 'server_error' } }, { ok: { text: OK_TEXT } }),
      budget: BUDGET,
      maxAttempts: 3,
      outbound: flip,
    });
    expect(await e.call('hello')).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(e.adapter.calls).toBe(1); // 第一次尝试已发出,重试被拦在预留之前
    expect(e.reserves.n).toBe(1); // 被拦的重试没有预留(先预留再扫的实现这里是 2)
    const rows = ledgerText(e)
      .split('\n')
      .filter((l) => l !== '');
    expect(rows.length).toBeGreaterThan(0); // 第一次尝试的记账还在(不被抹掉)
    expect(await e.call('again')).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(e.reserves.n).toBe(1);
    expect(
      ledgerText(e)
        .split('\n')
        .filter((l) => l !== '').length,
    ).toBe(rows.length);
  });
  it('扫描的正文就是发送的正文:预留等待期间改写调用方的请求对象,适配器仍只收到已扫描的值', async () => {
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: markScanner(),
      onReserve: (live) => {
        live.user = `改写 ${MARK}`;
        live.system = `改写 ${MARK}`;
      },
    });
    expect((await e.call('clean', { system: 'also clean' })).kind).toBe('ok');
    expect(e.sent).toEqual([{ system: 'also clean', user: 'clean' }]);
  });
  it('不给扫描器 = 既有行为不变(夹具 / fake 路径)', async () => {
    const e = makeModelEnv({ script: scriptOf({ ok: { text: OK_TEXT } }), budget: BUDGET });
    expect((await e.call(MARK)).kind).toBe('ok');
    expect(e.adapter.calls).toBe(1);
  });
});

/**
 * §19.15 第 8 条:请求头里的完整逻辑路径按路径口径扫(组件熵 + 完整路径只跑自定义词 / 正则),与 G7 同口径;
 * 其余正文整串扫描不放松。拒绝码恒为 outbound_scan(抽取阶段映射为失败块,不是预算停机)。
 */
describe('最终出站正文扫描:路径口径(三个长路径白名单文件)', () => {
  const SCAN = { ...structuredClone(DEFAULT_SCAN), on_hit: 'block' as const };
  const LONG = [
    'repo-docs/rules/org/keep-changes-minimal.md',
    'repo-docs/rules/org/quality-gates-on-changed-code.md',
    'repo-docs/rules/org/run-full-checks-before-commit.md',
  ];
  const chunkOf = (file: string) => ({
    chunk_id: 'c-1',
    file,
    format: 'markdown' as const,
    text: '普通的公开文档正文',
  });
  const leak = syntheticAwsKey(); // 运行时拼装的合成访问键形状
  const env = (over: { path?: boolean; scan?: typeof SCAN } = {}) =>
    makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: createScanner(over.scan ?? SCAN),
      ...(over.path === false ? {} : { outboundPath: componentPathScanner(over.scan ?? SCAN) }),
      ...(over.path === false
        ? {}
        : {
            outboundNoEntropy: createScanner({
              ...(over.scan ?? SCAN),
              entropy: { ...(over.scan ?? SCAN).entropy, enabled: false },
            }),
          }),
    });

  it('前提:整串扫描会误拒其中至少一个路径(否则本组用例不构成对照)', () => {
    const whole = createScanner(SCAN);
    expect(
      LONG.filter((p) => whole.scan(extractUser(chunkOf(p))).length > 0).length,
    ).toBeGreaterThan(0);
  });
  it.each(LONG)('抽取请求头带 %s:放行(适配器收到一次,且不带 paths)', async (file) => {
    const e = env();
    const r = await e.call(extractUser(chunkOf(file)), { paths: [file] });
    expect(r.kind).toBe('ok');
    expect(e.adapter.calls).toBe(1);
    expect(e.pathsSeen).toEqual([false]);
    // 发出的正文仍是原文(占位符只用于扫描)
    expect(e.sent[0]?.user).toContain(`file: ${file}`);
  });
  it.each(LONG)('只给 outbound(缺省路径扫描器)也按组件扫:%s 放行', async (file) => {
    const e = env({ path: false });
    expect((await e.call(extractUser(chunkOf(file)), { paths: [file] })).kind).toBe('ok');
  });
  it('对照:不声明 paths 时整串扫描照旧(不放松正文口径)', async () => {
    const whole = createScanner(SCAN);
    const file = LONG.find((p) => whole.scan(extractUser(chunkOf(p))).length > 0) as string;
    const e = env();
    expect(await e.call(extractUser(chunkOf(file)))).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
  });
  it('真命中:路径组件里的高熵串 -> denied(outbound_scan),零调用、零预留', async () => {
    const file = `repo-docs/${leak}/a.md`;
    const e = env();
    expect(await e.call(extractUser(chunkOf(file)), { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
    expect(e.reserves.n).toBe(0);
  });
  it('真命中:完整路径命中自定义词(跨组件的词不被组件切开)-> denied(outbound_scan)', async () => {
    const scan = { ...SCAN, custom_terms: ['org/secret-plan'] };
    const file = 'repo-docs/org/secret-plan/a.md';
    const e = env({ scan });
    expect(await e.call(extractUser(chunkOf(file)), { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.reserves.n).toBe(0);
  });
  it('正文里再次出现同一个长路径:只豁免头字段(首次出现),正文里的同串仍按熵规则整串扫 -> 拒', async () => {
    const whole = createScanner(SCAN);
    const file = LONG.find((p) => whole.scan(extractUser(chunkOf(p))).length > 0) as string;
    const e = env();
    const user = extractUser({ ...chunkOf(file), text: `正文里又写了 ${file} 一遍` });
    expect(await e.call(user, { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
  });
  it('真命中:跨 `file:` 与路径的自定义正则(路径被占位符替换后单看路径 / 替换文都不命中)-> 仍拒', async () => {
    const scan = { ...SCAN, custom_regex: ['file: repo-docs/org/forbidden'] };
    const file = 'repo-docs/org/forbidden/a.md';
    const e = env({ scan });
    expect(await e.call(extractUser(chunkOf(file)), { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
    // 对照:同一配置下不含该上下文的长路径照常放行
    const ok = env({ scan });
    expect(
      (await ok.call(extractUser(chunkOf(LONG[1] as string)), { paths: [LONG[1] as string] })).kind,
    ).toBe('ok');
  });
  it('真命中:正文(非路径)带密钥形态,即使声明了 paths 也拒', async () => {
    const file = LONG[0] as string;
    const e = env();
    const user = extractUser({ ...chunkOf(file), text: `正文 ${leak} 结束` });
    expect(await e.call(user, { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
  });
  it('真命中:声明的 paths 不在正文里时,正文照常整串扫(声明不是豁免)', async () => {
    const e = env();
    expect(await e.call(`普通 ${leak}`, { paths: [LONG[0] as string] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
  });
  it('路径扫描器抛错 -> 当命中(fail-closed)', async () => {
    const boom: Scanner = {
      scan: () => {
        throw new Error('down');
      },
    };
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: createScanner(SCAN),
      outboundPath: boom,
    });
    expect(await e.call('x', { paths: ['a/b.md'] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
  });
});

describe('抽取阶段对 outbound_scan 的映射', () => {
  const chunk = {
    chunk_id: 'c-9',
    file: 'repo-docs/rules/org/quality-gates-on-changed-code.md',
    format: 'markdown' as const,
    text: 't',
  };
  const stubOf = (layer: 'outbound_scan' | 'daily', seen: UnauthorizedModelRequest[] = []) => ({
    call: async (req: UnauthorizedModelRequest) => {
      seen.push(req);
      return { kind: 'denied' as const, layer };
    },
  });
  const sourceOf = (layer: 'outbound_scan' | 'daily', seen?: UnauthorizedModelRequest[]) =>
    createModelCandidateSource({
      pipeline: stubOf(layer, seen),
      buildId: 'b',
      categoryOf: () => 'docs',
      maxOutputTokens: 10,
    });
  it('outbound_scan -> failed{outbound_scan}(失败块,计入失败阈值),不记入 stats.denied(不触发 denied_in_extract 停机)', async () => {
    const seen: UnauthorizedModelRequest[] = [];
    const src = sourceOf('outbound_scan', seen);
    expect(await src.extract(chunk as never)).toEqual({ kind: 'failed', cause: 'outbound_scan' });
    expect(src.stats.denied).toEqual([]);
    expect(seen[0]?.paths).toEqual([chunk.file]); // 请求声明了头里的路径
  });
  it('对照:预算层拒绝仍是 budget_denied 且记层(停机语义不变)', async () => {
    const src = sourceOf('daily');
    expect(await src.extract(chunk as never)).toEqual({ kind: 'failed', cause: 'budget_denied' });
    expect(src.stats.denied).toEqual(['daily']);
  });
});
