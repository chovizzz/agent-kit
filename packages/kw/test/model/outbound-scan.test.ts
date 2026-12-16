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
    expect((await e.call('hello')).kind).toBe('ok');
    expect(e.adapter.calls).toBe(1);
    expect(log).toEqual(['', 'hello', '\nhello']);
  });
  it('跨界命中:标记被拆在 system 与 user 两端,单独扫都不命中,拼接串命中 -> 拒', async () => {
    // system 在 makeModelEnv 里恒为空串,这里直接构造一个只在拼接串上命中的扫描器
    const joined: Scanner = {
      scan: (t) => (t === '\nsplit' ? [{ rule: 'synthetic', start: 0, end: 1 }] : []),
    };
    const e = makeModelEnv({
      script: scriptOf({ ok: { text: OK_TEXT } }),
      budget: BUDGET,
      outbound: joined,
    });
    expect(await e.call('split')).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(e.adapter.calls).toBe(0);
  });
  it('扫描器抛错一律当命中(fail-closed):零调用、零账本行', async () => {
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
    expect(ledgerText(e)).toBe('');
  });
  it('每次尝试都扫(含重试):首次通过并已记账,重试时扫描器变为命中 -> 不新增调用与账本行', async () => {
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
    const r = await e.call('hello');
    expect(r).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(e.adapter.calls).toBe(1); // 第一次尝试已发出,重试被拦在预留之前
    const rows = ledgerText(e)
      .split('\n')
      .filter((l) => l !== '');
    const before = rows.length;
    expect(before).toBeGreaterThan(0); // 第一次尝试的记账还在(不被抹掉)
    // 再来一笔同样被拦的调用:账本不新增任何行
    expect(await e.call('again')).toEqual({ kind: 'denied', layer: 'outbound_scan' });
    expect(
      ledgerText(e)
        .split('\n')
        .filter((l) => l !== '').length,
    ).toBe(before);
  });
  it('不给扫描器 = 既有行为不变(夹具 / fake 路径)', async () => {
    const e = makeModelEnv({ script: scriptOf({ ok: { text: OK_TEXT } }), budget: BUDGET });
    expect((await e.call(MARK)).kind).toBe('ok');
    expect(e.adapter.calls).toBe(1);
  });
});
