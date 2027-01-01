/**
 * W0-53 第 4.5 条:安装变体的决定(`makeVariantOf`)与 `rsi auto status` 的重装提示。真配置 / 状态 / 假 HOME;不起子进程。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RSI_INFO_LINE_CODES } from '../../../src/contracts/rsi.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { makeVariantOf, readHookActions } from '../../../src/rsi/auto/hook-action.js';
import type { HookAction } from '../../../src/rsi/auto/read/ports.js';
import { runAutoStatus } from '../../../src/rsi/auto/read/status.js';
import { ctxOf, rewriteCfg, type A4World } from '../a4-fixture.js';
import { makeSink, makeWorld, portsOf } from '../auto/auto-fixture.js';
import { adm } from '../canary/w5-fixture.js';
import { put, rm } from '../services-fixture.js';
import { PI_VERSION, piAdmitted, piFailed } from './fixture.js';
import { PI_TARGET, hooksCmd, makeAutoWorld, piSource, putAdmission, putPi } from './world.js';

const NOW = Date.parse('2026-11-10T12:00:00Z');
const AUTO = '\n[rsi.auto]\nenabled = true\n';
const ctx = (w: A4World) => ctxOf(w, [], { o: '', e: '' });
const pi = (w: A4World, version: string | undefined = PI_VERSION, phase = 2) =>
  makeVariantOf(ctx(w), () => version, phase)('pi');

describe('makeVariantOf', () => {
  it('variant_all_four_conditions:四个条件同时成立 → pi 装 canary;claude / codex(形状不可写)→ plain', async () => {
    const w = await makeAutoWorld('m3-var-');
    const of = makeVariantOf(ctx(w), () => '9.9.9', 2);
    expect([await of('pi'), await of('claude'), await of('codex')]).toEqual([
      'canary',
      'plain',
      'plain',
    ]);
    const r = await hooksCmd(w, ['--install', '--agent', 'pi'], { nowMs: NOW });
    expect(r.out).toContain('variant=canary');
    const p1 = await hooksCmd(w, ['--install', '--agent', 'pi'], { nowMs: NOW, phase: 1 });
    expect(p1.out).toContain('variant=plain');
  });

  it('variant_plain_when_any_condition_missing:相位 1(含生产缺省)、版本未知 / 过旧、未开启、未确认、STOP、配置读失败 → plain', async () => {
    const w = await makeAutoWorld('m3-var-off-');
    expect(await pi(w)).toBe('canary');
    expect(await pi(w, PI_VERSION, 1)).toBe('plain');
    expect(await makeVariantOf(ctx(w), () => PI_VERSION)('pi')).toBe('plain');
    expect(await makeVariantOf(ctx(w), () => undefined, 2)('pi')).toBe('plain');
    expect(await pi(w, '1.4.9')).toBe('plain');
    await put(w.s, path.join(w.s.rsi, 'STOP'), '{"at":"2026-10-26T00:00:00.000Z","by":"user"}');
    expect(await pi(w)).toBe('plain');
    await rm(w.s, path.join(w.s.rsi, 'STOP'));
    expect(await pi(w)).toBe('canary');
    await rewriteCfg(w, {});
    expect(await pi(w)).toBe('plain');
    await rewriteCfg(w, { rsiExtra: '\n[rsi.auto]\nenabled = "yes"\n' });
    expect(await pi(w)).toBe('plain');
    await put(w.s, w.s.f.cfgFile, '[[[', 0o600);
    expect(await pi(w)).toBe('plain');
    expect(await pi(await makeAutoWorld('m3-var-armed-', { armed: true }))).toBe('plain');
  });

  it('一次命令内只算一次:中途配置变了,同一个取值口仍给同一个答案', async () => {
    const w = await makeAutoWorld('m3-var-memo-');
    const of = makeVariantOf(ctx(w), () => PI_VERSION, 2);
    expect(await of('pi')).toBe('canary');
    await rewriteCfg(w, {});
    expect(await of('pi')).toBe('canary');
    await rewriteCfg(w, { rsiExtra: AUTO });
  });
});

describe('重装提示', () => {
  it('status_reinstall_reasons:装着的不是 canary → not_canary;准入 failed → admission_failed;其余不提示', async () => {
    const w = await makeAutoWorld('m3-act-');
    const at = (phase = 2) => readHookActions(ctx(w), phase);
    expect(await at(), '没装 = 不提示').toEqual([]);
    await putPi(w, piSource('plain'));
    expect(await at()).toEqual([{ agent: 'pi', reason: 'not_canary' }]);
    expect(await at(1), '相位 < V1b').toEqual([]);
    await putPi(w, piSource('canary'));
    expect(await at()).toEqual([]);
    await putAdmission(w, canonicalJson(adm(piAdmitted(), 'pi')));
    expect(await at()).toEqual([]);
    await putAdmission(w, canonicalJson(adm(piFailed(), 'pi')));
    expect(await at()).toEqual([{ agent: 'pi', reason: 'admission_failed' }]);
    await putAdmission(w, '{');
    expect(await at(), '准入文件读不出').toEqual([]);
    await rewriteCfg(w, {});
    await putPi(w, piSource('plain'));
    expect(await at(), '自动循环未开启').toEqual([]);
  });

  it('目录被环境变量改走时不提示;目标不安全(不是普通文件)时不提示', async () => {
    const w = await makeAutoWorld('m3-act-dir-');
    await putPi(w, piSource('plain'));
    const c = ctx(w);
    expect(
      await readHookActions({ ...c, env: { ...c.env, PI_CODING_AGENT_DIR: '/x' } }, 2),
    ).toEqual([]);
    await rm(w.s, path.join(w.s.f.home, PI_TARGET));
    await put(w.s, path.join(w.s.f.home, PI_TARGET, 'x'), '', 0o600);
    expect(await readHookActions(c, 2)).toEqual([]);
  });

  it('status_info_line:人读输出时每条一行、退出码不变;--json 不取也不打;端口缺省不打', async () => {
    const status = async (json: boolean, wired = true) => {
      const sink = makeSink();
      let asked = 0;
      const hookActions = async (): Promise<readonly HookAction[]> => {
        asked++;
        return [{ agent: 'pi', reason: 'not_canary' }];
      };
      const ports = { ...portsOf(makeWorld()), ...(wired ? { hookActions } : {}) };
      const code = await runAutoStatus(ports, { json, phase: 2, forbidden: [] }, sink);
      return { code, asked, ...sink.text() };
    };
    const human = await status(false);
    const json = await status(true);
    const none = await status(false, false);
    const line = 'RSI_AUTO_HOOKS_ACTION agent=pi action=reinstall reason=not_canary\n';
    expect(human.err).toBe(line);
    expect(human.out).toBe(none.out);
    expect(none.err).toBe('');
    expect([human.code, json.code, none.code]).toEqual([0, 0, 0]);
    expect(json.err).toBe('');
    expect(json.asked).toBe(0);
    expect(RSI_INFO_LINE_CODES).toContain('RSI_AUTO_HOOKS_ACTION');
  });
});
