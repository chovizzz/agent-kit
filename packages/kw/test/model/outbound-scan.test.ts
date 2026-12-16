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
  it('正文命中且审批也会拒:返回 outbound_scan(扫描先于审批预检),审批预检零调用、零预留', async () => {
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      approvals: [], // 没有任何审批:预检若先于扫描,会返回 approval 层
      outbound: markScanner(),
    });
    expect(await e.call(`前缀 ${MARK}`)).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(e.approvalChecks.n).toBe(0);
    expect(e.reserves.n).toBe(0);
    expect(e.adapter.calls).toBe(0);
    // 对照:同一审批配置下正文干净 -> 预检被调用并以 approval 层拒绝(证明上面确实是扫描先拒)
    const c = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      approvals: [],
      outbound: markScanner(),
    });
    const r = await c.call('clean');
    expect(r).toMatchObject({ kind: 'denied', layer: 'approval' });
    expect(c.approvalChecks.n).toBe(1);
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
    expect(e.approvalChecks.n).toBe(1); // 第一次尝试通过扫描后才走审批预检
    expect(e.adapter.calls).toBe(1); // 第一次尝试已发出,重试被拦在预留之前
    expect(e.reserves.n).toBe(1); // 被拦的重试没有预留(先预留再扫的实现这里是 2)
    const rows = ledgerText(e)
      .split('\n')
      .filter((l) => l !== '');
    expect(rows.length).toBeGreaterThan(0); // 第一次尝试的记账还在(不被抹掉)
    expect(await e.call('again')).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(e.approvalChecks.n).toBe(1); // 扫描先于预检:被拦的调用不再触发预检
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
  // 纯熵词元:24 个互异字母(运行时生成,≥ 24 字符且熵 > 4.0,不匹配任何内置规则);源码里不出现该字面量
  const pureEntropy = (): string =>
    Array.from({ length: 24 }, (_, i) => String.fromCharCode(97 + i)).join('');
  const noEntropyOf = (c: typeof SCAN): Scanner =>
    createScanner({ ...c, entropy: { ...c.entropy, enabled: false } });
  const NEVER: Scanner = { scan: () => [] };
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
  it('真命中:路径组件里的纯熵串(不匹配任何内置规则)-> denied(outbound_scan);拒绝只可能来自组件扫描器', async () => {
    const file = `repo-docs/${pureEntropy()}/a.md`;
    const user = extractUser(chunkOf(file));
    // 前提:原文上的无熵扫描(内置 + 自定义)不命中;而组件扫描器对该路径命中(熵)
    expect(noEntropyOf(SCAN).scan(user)).toEqual([]);
    expect(componentPathScanner(SCAN).scan(file).length).toBeGreaterThan(0);
    // 原文无熵扫描器换成永不命中的:拒绝只能来自 pathScanner 的命中(命中被忽略的实现这里会放行)
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: createScanner(SCAN),
      outboundPath: componentPathScanner(SCAN),
      outboundNoEntropy: NEVER,
    });
    expect(await e.call(user, { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
    expect(e.reserves.n).toBe(0);
  });
  it('真命中:完整路径命中自定义词(跨组件的词不被组件切开)-> denied(outbound_scan);拒绝只可能来自路径扫描器', async () => {
    const scan = { ...SCAN, custom_terms: ['org/secret-plan'] };
    const file = 'repo-docs/org/secret-plan/a.md';
    const user = extractUser(chunkOf(file));
    expect(componentPathScanner(scan).scan(file).length).toBeGreaterThan(0);
    // 占位符替换后的正文本身不命中(命中只在路径上)
    expect(createScanner(scan).scan(user.replace(file, '<path>'))).toEqual([]);
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: createScanner(scan),
      outboundPath: componentPathScanner(scan),
      outboundNoEntropy: NEVER,
    });
    expect(await e.call(user, { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.reserves.n).toBe(0);
    // 对照:路径扫描器不命中(同一正文、无该自定义词的路径扫描器)-> 放行
    const ok = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: createScanner(scan),
      outboundPath: componentPathScanner(SCAN),
      outboundNoEntropy: NEVER,
    });
    // 整串扫看到的是占位符,路径扫描器又不含该词:没有任何一层能拒
    expect((await ok.call(user, { paths: [file] })).kind).toBe('ok');
  });
  it('正文里再次出现同一个长路径:只豁免头字段,正文里的同串仍按熵规则整串扫 -> 拒', async () => {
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
  it('同一个长路径出现在 system 里:头字段合法也不豁免 system 里的同串 -> 拒(对照:system 干净 -> 放行)', async () => {
    const file = LONG[1] as string;
    expect(createScanner(SCAN).scan(file).length).toBeGreaterThan(0); // 前提:整串熵误报
    const user = extractUser(chunkOf(file));
    const bad = env();
    expect(await bad.call(user, { paths: [file], system: `参考 ${file}` })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(bad.adapter.calls).toBe(0);
    const ok = env();
    expect((await ok.call(user, { paths: [file], system: '参考' })).kind).toBe('ok');
  });
  it('声明的路径与头里的 `file:` 不符(缺失 / 不同 / 只在正文里)-> 拒(fail-closed),即便正文本身干净', async () => {
    const file = LONG[0] as string;
    const other = LONG[2] as string;
    // 头里是另一个路径
    const a = env();
    expect(await a.call(extractUser(chunkOf(other)), { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    // 没有抽取头(没有 `---` 分隔)
    const b = env();
    expect(await b.call(`file: ${file}`, { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    // 只在正文里出现、头里是别的路径
    const c = env();
    const user = extractUser({ ...chunkOf(other), text: `file: ${file}` });
    expect(await c.call(user, { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect([a, b, c].map((x) => x.adapter.calls)).toEqual([0, 0, 0]);
  });
  it('头行含声明路径但带多余字符(后缀 / 前缀)-> 不是恰好一行 `file: <路径>`,不豁免 -> 拒', async () => {
    const file = LONG[1] as string;
    expect(createScanner(SCAN).scan(file).length).toBeGreaterThan(0); // 前提:整串熵误报,豁免才有意义
    const good = extractUser(chunkOf(file));
    const exact = `file: ${file}`;
    expect(good.split('\n')).toContain(exact);
    const calls: number[] = [];
    for (const line of [`${exact}x`, `x${exact}`, `${exact} `]) {
      const e = env();
      expect(await e.call(good.replace(exact, line), { paths: [file] })).toEqual({
        kind: 'denied',
        layer: 'outbound_scan',
      });
      calls.push(e.adapter.calls);
    }
    expect(calls).toEqual([0, 0, 0]);
    expect((await env().call(good, { paths: [file] })).kind).toBe('ok'); // 对照:原样头 -> 放行
  });
  it('头部只到第一个 `\\n---\\n`:分隔符之前没有任何 `file:` 行,声明路径只在两个分隔符之间唯一精确出现 -> 拒;合法头照放', async () => {
    const file = LONG[1] as string;
    expect(createScanner(SCAN).scan(file).length).toBeGreaterThan(0);
    // 第一个分隔符之前无 `file:` 行;唯一精确匹配的声明行位于第一与第二个分隔符之间
    const user = `chunk_id: c1\nformat: md\n---\nfile: ${file}\n---\n正文`;
    const head = user.split('\n---\n')[0] as string;
    expect(head.split('\n').some((l) => l.startsWith('file:'))).toBe(false); // 前提
    expect(user.split('\n---\n').length).toBeGreaterThan(2); // 前提:确有第二个分隔符
    expect(user.split('\n').filter((l) => l === `file: ${file}`)).toHaveLength(1); // 前提:唯一精确匹配
    const e = env();
    expect(await e.call(user, { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
    // 对照:合法头(声明行在第一个分隔符之前)放行
    expect((await env().call(extractUser(chunkOf(file)), { paths: [file] })).kind).toBe('ok');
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
  it('路径扫描器抛错 -> 当命中(fail-closed);用合法头与干净正文,对照:换成不抛错的路径扫描器即放行', async () => {
    const boom: Scanner = {
      scan: () => {
        throw new Error('down');
      },
    };
    const file = 'repo-docs/a/b.md';
    const user = extractUser(chunkOf(file));
    const mk = (path: Scanner) =>
      makeModelEnv({
        script: scriptOf({ ok: { text: OK_TEXT } }),
        budget: BUDGET,
        outbound: createScanner(SCAN),
        outboundPath: path,
        outboundNoEntropy: NEVER,
      });
    expect((await mk(NEVER).call(user, { paths: [file] })).kind).toBe('ok');
    const e = mk(boom);
    expect(await e.call(user, { paths: [file] })).toEqual({
      kind: 'denied',
      layer: 'outbound_scan',
    });
    expect(e.adapter.calls).toBe(0);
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
