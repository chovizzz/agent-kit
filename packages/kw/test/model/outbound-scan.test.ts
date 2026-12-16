import { describe, expect, it } from 'vitest';
import type { Scanner } from '../../src/scan/scanner.js';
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
