/**
 * W10b M5 整机:授予之后改策略(排除项 / overlay / agents)→ hint 立即停;确认仍有效(或重新确认之后)的下一轮重授。
 * 世界同 `w10b-m4/grant-e2e.test.ts`;改配置是真的改 `config.toml`,确认走真 `rsi confirm`。
 * 模块替身只记录增长步的拒绝码与「是否已授予」的每次判断;`lieAt` 把其中一次的结论换成「待授予」,用来证明提交 deploy_inject 的条件用的也是它。
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import type { CanaryDoc } from '../../../src/contracts/rsi-personal.js';
import { buildRsiPolicy, loadRsiConfig, policyFingerprint } from '../../../src/rsi/config.js';
import { RUN_ID, gitIn, type Ed1World } from '../d3d/ed1-fixture.js';
import { put, runDirOf } from '../services-fixture.js';
import { PI_VERSION } from '../w10b-m3/fixture.js';
import { HOUR, hintText, round } from '../w10b-m3/world.js';
import { exists } from '../../../src/io/read-fs.js';
import {
  T3,
  T4,
  T5,
  T6,
  T7,
  breakerReason,
  canaryText,
  collectShadow,
  confirmPolicy,
  confirmedAsIs,
  setPolicy,
  shadowWorld,
  theRecord,
} from '../w10b-m4/world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const seen = vi.hoisted(() => ({
  version: '',
  denied: [] as { op: string; code: string }[][],
  reads: [] as { kind: string; fp: unknown }[],
  lieAt: 0,
}));
vi.mock('../../../src/io/agent-probe.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  runAgentVersionCommand: () => ({
    status: 0,
    signal: null,
    stdout: seen.version,
    stderr: '',
    timedOut: false,
  }),
}));
vi.mock('../../../src/rsi/assemble-growth.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/assemble-growth.js')>();
  const makeGrowthStep: typeof real.makeGrowthStep = (d) => {
    const step = real.makeGrowthStep(d);
    return async (input) => {
      const rep = await step(input);
      seen.denied.push([...rep.denied]);
      return rep;
    };
  };
  return { ...real, makeGrowthStep };
});
vi.mock('../../../src/rsi/personal/growth/grant-step.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/personal/growth/grant-step.js')>();
  const canaryReadOf: typeof real.canaryReadOf = (doc, cand, fp) => {
    const out = real.canaryReadOf(doc, cand, fp);
    seen.reads.push({ kind: out.kind, fp });
    return seen.reads.length === seen.lieAt ? { kind: 'none' } : out;
  };
  return { ...real, canaryReadOf };
});

beforeEach(() => {
  seen.version = `${PI_VERSION}\n`;
  seen.denied.length = 0;
  seen.reads.length = 0;
  seen.lieAt = 0;
});
afterEach(() => vi.unstubAllEnvs());

const lastDenied = () => seen.denied.at(-1);
const docOf = (t: string | null): CanaryDoc => JSON.parse(t as string) as CanaryDoc;
/** 现在这份配置的策略指纹 */
async function policyNow(e: Ed1World): Promise<string> {
  const cfg = await loadRsiConfig({ home: e.home });
  if (cfg.status !== 'on') throw new Error(`rsi config off (${cfg.reason})`);
  return policyFingerprint(await buildRsiPolicy(cfg));
}
async function granted(prefix: string): Promise<{ e: Ed1World; text: string; doc: CanaryDoc }> {
  const e = await shadowWorld(prefix);
  await confirmedAsIs(e);
  await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } });
  await round(e.w, T3);
  const text = (await canaryText(e)) as string;
  const doc = docOf(text);
  expect(doc, '前提:已授予').toMatchObject({ agents_inject: ['pi'], generation: 1 });
  expect(doc.policy_fp, '前提:写下的是当时的策略').toBe(await policyNow(e));
  return { e, text, doc };
}

describe('使确认失效的策略变化', () => {
  it.each<readonly [string, (e: Ed1World) => Promise<void>]>([
    ['放宽排除项', (e) => setPolicy(e, { exclude: [] })],
    [
      '加 overlay',
      async (e) => {
        const overlay = path.join(e.w.s.f.cfgDir, 'overlay.toml');
        await put(e.w.s, overlay, 'exclude_dirs = []\n', 0o600);
        await setPolicy(e, { overlay });
      },
    ],
  ])(
    'e2e_policy_needs_confirm:%s → hint 停,没有重新确认的每一轮都拒 config、文件逐字节不变;确认后的下一轮重授并恢复注入',
    async (_, change) => {
      const { e, text, doc } = await granted('m5-confirm-');
      expect(await hintText(e.w, T3 + HOUR, 5)).toContain(doc.body);
      const head = gitIn(e, ['rev-parse', 'HEAD']);
      await change(e);
      const fp = await policyNow(e);
      expect(fp).not.toBe(doc.policy_fp);
      expect(await hintText(e.w, T3 + 2 * HOUR, 6)).not.toContain(doc.body);
      for (const at of [T4, T5]) {
        await round(e.w, at);
        expect(lastDenied()).toContainEqual({ op: 'grant', code: 'config' });
        expect(await canaryText(e)).toBe(text);
      }

      expect(await confirmPolicy(e, T5 + HOUR)).toBe('confirm ok');
      const r = await round(e.w, T6);
      expect(r.rounds.flatMap((x) => x.faults)).toEqual([]);
      expect(lastDenied()).toEqual([]);
      const back = await canaryText(e);
      expect(docOf(back)).toEqual({ ...doc, policy_fp: fp, generation: 2 });
      expect(gitIn(e, ['rev-parse', 'HEAD']), '没有第二次 deploy_inject 提交').toBe(head);
      expect(await hintText(e.w, T6 + HOUR, 7)).toContain(doc.body);
      await round(e.w, T7);
      expect(await canaryText(e), '健康轮不动文件').toBe(back);
    },
  );
});

describe('不使确认失效的策略变化(R20-1.5)', () => {
  it('e2e_policy_still_confirmed:多排除一个无关项目 → 不需要重新确认,下一轮重授;去掉 pi 这个 agent → 照样重授而 hint 不给 pi 输出;加回来又恢复', async () => {
    const { e, doc } = await granted('m5-tighten-');
    const exclude = [e.w.roots.ex, e.w.roots.other];
    await setPolicy(e, { exclude });
    expect(await hintText(e.w, T3 + HOUR, 5), '重授之前 hint 不注入').not.toContain(doc.body);
    expect(await confirmPolicy(e, T3 + 2 * HOUR), '没有要确认的').toBe('confirm already');
    const regranted = async (at: number, generation: number): Promise<void> => {
      await round(e.w, at);
      expect(lastDenied()).toEqual([]);
      const fp = await policyNow(e);
      expect(docOf(await canaryText(e))).toEqual({ ...doc, policy_fp: fp, generation });
    };
    await regranted(T4, 2);
    expect(await hintText(e.w, T4 + HOUR, 6)).toContain(doc.body);

    await setPolicy(e, { exclude, agents: ['claude', 'codex'] });
    await regranted(T5, 3);
    expect(await hintText(e.w, T5 + HOUR, 7)).toBe('');
    await setPolicy(e, { exclude });
    await regranted(T6, 4);
    expect(await hintText(e.w, T6 + HOUR, 8)).toContain(doc.body);
  });

  it('e2e_policy_excludes_evidence:候选的证据项目被排除 → L0 未到期的轮拒 source_unknown、文件不动;到期轮判污染并回滚;改回配置也不再重授', async () => {
    const { e, text, doc } = await granted('m5-evidence-');
    await setPolicy(e, { exclude: [e.w.roots.ex, e.w.roots.cur] });
    await round(e.w, T3 + HOUR);
    expect(lastDenied()).toContainEqual({ op: 'grant', code: 'source_unknown' });
    expect(await canaryText(e)).toBe(text);
    expect(theRecord(e)).toMatchObject({ lifecycle: 'canary' });
    expect(await hintText(e.w, T3 + 2 * HOUR, 5)).not.toContain(doc.body);

    await round(e.w, T4);
    expect(await exists(path.join(runDirOf(e.w.s, RUN_ID), 'TAINTED'))).toBe(true);
    expect(theRecord(e)).toMatchObject({ lifecycle: 'rolled_back', terminal_reason: 'tainted' });
    expect(await canaryText(e)).toBeNull();

    await setPolicy(e, { exclude: [] });
    expect(await confirmPolicy(e, T4 + HOUR)).toBe('confirm ok');
    for (const at of [T5, T6]) {
      await round(e.w, at);
      expect(await canaryText(e)).toBeNull();
    }
    expect(theRecord(e)).toMatchObject({ lifecycle: 'rolled_back' });
    expect(await breakerReason(e)).toBeNull();
  });
});

describe('同一份判断', () => {
  it('e2e_one_mapping:授予子步与 deploy_inject 的条件读的是同一个判断、同一个现算指纹;只有后者看到「待授予」时,已写下文件但不注入,下一轮补上', async () => {
    const e = await shadowWorld('m5-mapping-');
    await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } });
    // 第 1 次:授予之前;第 2 次:授予之后的现读;第 3 次:deploy_inject 的授权
    seen.lieAt = 3;
    await round(e.w, T3);
    const fp = await policyNow(e);
    expect(seen.reads.map((r) => r.kind)).toEqual(['none', 'match', 'match']);
    expect(new Set(seen.reads.map((r) => r.fp))).toEqual(new Set([fp]));
    expect(lastDenied()).toEqual([{ op: 'deploy_inject', code: 'creation_unready' }]);
    const text = await canaryText(e);
    expect(docOf(text)).toMatchObject({ agents_inject: ['pi'], policy_fp: fp });
    expect(theRecord(e)).toMatchObject({ deploy: { pi: 'none' } });

    await round(e.w, T4);
    expect(lastDenied()).toEqual([]);
    expect(theRecord(e)).toMatchObject({ deploy: { pi: 'injected' } });
    expect(await canaryText(e), '没有再授予一次').toBe(text);
  });
});
