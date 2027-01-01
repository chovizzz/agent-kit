/**
 * W10b M4c 整机:真 worker 的各个静音点各触发一次 → 在场期间不重授;原因消失后的下一轮重授,内容同授予时。以及暂停期间候选失去资格的四种情形:解除后都不重授。
 * 世界同 `grant-e2e.test.ts`。模块替身只在三处插入动作:触发评估(多报一个码,因为夹具里造不出两天的否决历史;或放一个暂停标记)、写标志那一刻换掉 state.json、
 * 增长步返回之后把它放回;都不改生产函数的结论。
 */
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import type { RsiAutoPauseReason } from '../../../src/contracts/rsi.js';
import type { CanaryDoc } from '../../../src/contracts/rsi-personal.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { readText } from '../../../src/io/read-fs.js';
import { rename } from '../../../src/io/safe-fs.js';
import { REVOKE, adm } from '../canary/w5-fixture.js';
import { RUN_ID, gitIn, type Ed1World } from '../d3d/ed1-fixture.js';
import { put, rm, runDirOf } from '../services-fixture.js';
import { PI_VERSION, piFailed } from '../w10b-m3/fixture.js';
import { HOUR, piState, putAdmission, round } from '../w10b-m3/world.js';
import {
  T3,
  T4,
  T5,
  T6,
  breakerReason,
  canaryText,
  collectShadow,
  judgeSource,
  observe,
  pause,
  pauseInRound,
  putState,
  resumeAuto,
  shadowWorld,
  stateText,
  theRecord,
  unpause,
  writeInRound,
} from './world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const seen = vi.hoisted(() => ({
  version: '',
  denied: [] as { op: string; code: string }[][],
  halted: null as string | null,
  /** 下一次触发评估额外报出的码(取走即清) */
  trigger: null as RsiAutoPauseReason | null,
  /** 包住真 `setFlagAndMute` 的一次调用 */
  aroundFlags: null as ((call: () => Promise<unknown>) => Promise<unknown>) | null,
  /** 触发评估那一刻:S0 / S2R 已过,扫尾还没跑 */
  atTriggers: null as (() => Promise<void>) | null,
  /** 增长步返回之后 */
  afterGrowth: null as (() => Promise<void>) | null,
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
      seen.halted = rep.halted;
      await seen.afterGrowth?.();
      return rep;
    };
  };
  return { ...real, makeGrowthStep };
});
vi.mock('../../../src/rsi/assemble-personal.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/assemble-personal.js')>();
  const makeRoundAssembly: typeof real.makeRoundAssembly = (...a) => {
    const ra = real.makeRoundAssembly(...a);
    const { recovery, s2 } = ra.ports;
    const setFlagAndMute: typeof recovery.setFlagAndMute = async (f) => {
      const call = () => recovery.setFlagAndMute(f);
      return (await (seen.aroundFlags?.(call) ?? call())) as Awaited<ReturnType<typeof call>>;
    };
    const evaluateTriggers: typeof s2.reduce.evaluateTriggers = async () => {
      await seen.atTriggers?.();
      const found = await s2.reduce.evaluateTriggers();
      const extra = seen.trigger;
      seen.trigger = null;
      return extra === null ? found : [...found, extra];
    };
    return {
      ...ra,
      ports: {
        ...ra.ports,
        recovery: { ...recovery, setFlagAndMute },
        s2: { ...s2, reduce: { ...s2.reduce, evaluateTriggers } },
      },
    };
  };
  return { ...real, makeRoundAssembly };
});

beforeEach(() => {
  seen.version = `${PI_VERSION}\n`;
  seen.denied.length = 0;
  seen.halted = null;
  seen.trigger = null;
  seen.aroundFlags = null;
  seen.atTriggers = null;
  seen.afterGrowth = null;
});
afterEach(() => vi.unstubAllEnvs());

async function granted(prefix: string): Promise<{ e: Ed1World; doc: CanaryDoc }> {
  const e = await shadowWorld(prefix);
  await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } });
  await round(e.w, T3);
  const doc = JSON.parse((await canaryText(e)) as string) as CanaryDoc;
  expect(doc, '前提:已授予').toMatchObject({ agents_inject: ['pi'], generation: 1 });
  return { e, doc };
}
const grantCodes = (): string[] =>
  (seen.denied.at(-1) ?? []).filter((d) => d.op === 'grant').map((d) => d.code);
/** `state.json` 里的停用状态;从来没写过 = 没有停用原因 */
const autoPause = async (e: Ed1World): Promise<Record<string, unknown>> =>
  (JSON.parse(await stateText(e)) as { auto_pause?: Record<string, unknown> }).auto_pause ?? {
    reasons: [],
    diverged: false,
    owner_changed: false,
  };

interface Cause {
  name: string;
  /** 触发它;返回的检查在那一轮之后跑,证明走到的确实是这一个原因 */
  arm(e: Ed1World, at: number): Promise<() => Promise<void>>;
  clear(e: Ed1World, at: number): Promise<void>;
  /**
   * 那一轮授予子步给出的拒绝码;空 = 跑完而没有拒绝。
   * 字符串 = 授予子步没有跑:个人步的中止码(`threw` = 增长步抛了)。原因本身也否决授予,见 `regrant-step.test.ts`
   */
  codes: string[] | string;
  /** 给了就在原因仍在时再跑一轮:拒绝码是它,文件逐字节不变 */
  again?: string[];
}

const headFile = (e: Ed1World): string =>
  path.join(e.home, '.local/state/agent-kit/rsi-personal/head.json');
const awayDir = (e: Ed1World): string => path.join(e.w.s.state, 'away-run');
const saved = { head: '', owner: '', staged: [] as unknown[] };
/** 换掉 `counts.json` 里的暂存清单,返回原来的 */
async function swapStaged(e: Ed1World, staged: unknown[]): Promise<unknown[]> {
  const file = path.join(e.w.s.rsi, 'counts.json');
  const doc = JSON.parse(await readText(file)) as { staged: unknown[] };
  const was = doc.staged;
  await put(e.w.s, file, `${JSON.stringify({ ...doc, staged })}\n`, 0o600);
  return was;
}

const CAUSES: readonly Cause[] = [
  {
    name: 'S2 触发的熔断(标记 + 状态码)',
    arm: async (e) => {
      seen.trigger = 'user_vetoes';
      return async () => {
        expect(await breakerReason(e)).toBe('user_vetoes');
        expect(await autoPause(e)).toMatchObject({ reasons: ['user_vetoes'] });
      };
    },
    clear: async (e, at) => {
      const r = await resumeAuto(e, at, true);
      expect(r.out).toContain('cleared=user_vetoes');
    },
    codes: ['paused'],
  },
  {
    name: '私有仓库被外部提交改动(diverged)',
    arm: async (e) => {
      saved.head = gitIn(e, ['rev-parse', 'HEAD']);
      const id = ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid'];
      const other = gitIn(e, [...id, 'commit-tree', 'HEAD~1^{tree}', '-p', 'HEAD', '-m', 'x']);
      gitIn(e, ['update-ref', gitIn(e, ['symbolic-ref', 'HEAD']), other]);
      return async () => expect(await autoPause(e)).toMatchObject({ diverged: true });
    },
    clear: async (e) =>
      void gitIn(e, ['update-ref', gitIn(e, ['symbolic-ref', 'HEAD']), saved.head]),
    codes: 'repo_deferred',
  },
  {
    name: '私有仓库的归属变化(owner_changed)',
    arm: async (e) => {
      saved.owner = await readText(headFile(e));
      const head = JSON.parse(saved.owner) as Record<string, unknown>;
      await put(e.w.s, headFile(e), canonicalJson({ ...head, owner_repo_fp: 'f'.repeat(16) }));
      return async () => expect(await autoPause(e)).toMatchObject({ owner_changed: true });
    },
    clear: (e) => put(e.w.s, headFile(e), saved.owner),
    codes: 'repo_deferred',
  },
  {
    name: '候选的来源查不实(source_unknown)',
    arm: async (e) => {
      await rename(e.w.s.f.fx, runDirOf(e.w.s, RUN_ID), awayDir(e));
      // 计数还列着它时暂存提案读不出,增长步在授予子步之前就抛错;去掉这一项,才走得到授予自己的否决
      saved.staged = await swapStaged(e, []);
      return async () => {
        expect(await breakerReason(e)).toBeNull();
        expect(theRecord(e)).toMatchObject({ lifecycle: 'canary' });
      };
    },
    clear: async (e) => {
      await rename(e.w.s.f.fx, awayDir(e), runDirOf(e.w.s, RUN_ID));
      await swapStaged(e, saved.staged);
    },
    codes: ['taint_pending'],
    again: ['taint_pending'],
  },
  {
    name: '写标志时 state.json 不在,到授予时仍不在',
    arm: async (e) => {
      let good: string | null = null;
      seen.aroundFlags = async (call) => {
        good = await stateText(e);
        await writeInRound(e, () => rm(e.w.s, path.join(e.w.s.rsi, 'state.json')));
        return call();
      };
      seen.afterGrowth = () => writeInRound(e, () => putState(e, good as string));
      return async () => expect(good).not.toBeNull();
    },
    clear: async () => {
      seen.aroundFlags = null;
      seen.afterGrowth = null;
    },
    // 确认记录也在 state.json 里,所以先拦下的是配置项;`state_invalid` 单独拦住的情形见 `regrant-step.test.ts`
    codes: ['config'],
  },
  {
    name: '写标志时 state.json 不合规(写失败),随后恢复',
    arm: async (e) => {
      let hit = 0;
      seen.aroundFlags = async (call) => {
        const good = await stateText(e);
        await writeInRound(e, () => putState(e, '{'));
        try {
          hit += 1;
          return await call();
        } finally {
          await writeInRound(e, () => putState(e, good));
        }
      };
      return async () => expect(hit).toBe(1);
    },
    clear: async () => void (seen.aroundFlags = null),
    codes: ['recovery_incomplete'],
  },
  {
    name: 'S0 与 S2R 之后才出现暂停标记(扫尾静音)',
    arm: async (e) => {
      const before: (string | null)[] = [];
      seen.atTriggers = async () => {
        before.push(await canaryText(e));
        await pauseInRound(e);
      };
      return async () => {
        expect(before).toHaveLength(1);
        expect(JSON.parse(before[0] as string), '前提:此前没有静音').toMatchObject({
          agents_inject: ['pi'],
        });
      };
    },
    clear: async (e) => {
      seen.atTriggers = null;
      await unpause(e);
    },
    codes: ['paused'],
  },
];

describe('整机:每个静音点', () => {
  // 每轮都是真 worker,分两组跑,各自离单例时限远一些;两组合起来就是整张表
  it.each([
    ['e2e_mute_sites_head', CAUSES.slice(0, 3)],
    ['e2e_mute_sites_tail', CAUSES.slice(3)],
  ])(
    '%s:逐个触发 → 那一轮静音且不重授;原因消失的下一轮重授,除 generation 外同第一次授予',
    async (_, causes) => {
      const { e, doc } = await granted('m4c-sites-');
      let at = T3;
      let generation = doc.generation;
      for (const c of causes) {
        at += 7 * HOUR;
        const happened = await c.arm(e, at);
        seen.denied.length = 0;
        const { rounds } = await round(e.w, at);
        await happened();
        const muted = { ...doc, agents_inject: [], p_by_agent: {}, generation: ++generation };
        expect(JSON.parse((await canaryText(e)) as string), c.name).toEqual(muted);
        const codes = seen.denied.length === 0 ? 'threw' : (seen.halted ?? grantCodes());
        expect.soft(codes, `${c.name} ${JSON.stringify(rounds)}`).toEqual(c.codes);

        if (c.again !== undefined) {
          const before = await canaryText(e);
          at += 7 * HOUR;
          seen.denied.length = 0;
          await round(e.w, at);
          expect(grantCodes(), `${c.name}:第二轮`).toEqual(c.again);
          expect(await canaryText(e), `${c.name}:第二轮`).toBe(before);
        }

        await c.clear(e, at + HOUR);
        at += 7 * HOUR;
        seen.denied.length = 0;
        await round(e.w, at);
        expect(seen.denied, `${c.name}:解除后`).toHaveLength(1);
        expect(grantCodes(), `${c.name}:解除后`).toEqual([]);
        expect(JSON.parse((await canaryText(e)) as string), `${c.name}:解除后`).toEqual({
          ...doc,
          generation: ++generation,
        });
      }
    },
  );
});

describe('整机:暂停期间候选失去资格', () => {
  /** 授予 → 暂停并静音 → `change` → 再跑一轮暂停 → 解除 → 再跑一轮 */
  async function changeWhilePaused(
    prefix: string,
    change: (e: Ed1World, doc: CanaryDoc) => Promise<void>,
  ) {
    const { e, doc } = await granted(prefix);
    await pause(e);
    await round(e.w, T4);
    const muted = await canaryText(e);
    expect(JSON.parse(muted as string), '前提:已静音').toMatchObject({ agents_inject: [] });
    await change(e, doc);
    await round(e.w, T5);
    const during = theRecord(e);
    await unpause(e);
    await round(e.w, T6);
    expect(await autoPause(e), '前提:解除之后没有别的停用原因').toMatchObject({
      reasons: [],
      diverged: false,
      owner_changed: false,
    });
    return { e, muted, during };
  }

  it('e2e_revoked_while_paused:撤销凭据落盘 → 下一轮就摘掉 canary.json 并回滚,解除后不重授', async () => {
    const r = await changeWhilePaused('m4c-revoke-', (e, d) =>
      put(
        e.w.s,
        path.join(path.dirname(headFile(e)), 'revocations.jsonl'),
        `${JSON.stringify(REVOKE(d.candidate_id, d.content_sha256))}\n`,
      ),
    );
    expect(r.during.lifecycle).toBe('rolled_back');
    expect(await canaryText(r.e)).toBeNull();
  });

  it('e2e_rolled_back_while_paused:判官改判拒绝 → 回滚,解除后不重授', async () => {
    const r = await changeWhilePaused('m4c-rollback-', (e) => judgeSource(e, 'reject'));
    expect(r.during.lifecycle).toBe('rolled_back');
    expect(await canaryText(r.e)).toBeNull();
  });

  it('e2e_admission_lost_while_paused:准入转为 failed → 解除后拒 admission,文件保持静音', async () => {
    const r = await changeWhilePaused('m4c-admission-', (e) =>
      putAdmission(e.w, canonicalJson(adm(piFailed(), 'pi'))),
    );
    expect((await piState(r.e.w))?.state).toBe('failed');
    expect(theRecord(r.e)).toMatchObject({ lifecycle: 'canary' });
    expect(grantCodes()).toEqual(['admission']);
    expect(await canaryText(r.e)).toBe(r.muted);
  });

  it('e2e_expired_while_paused:进入 canary 满 90 日 → 到期,解除后不重授', async () => {
    const { e } = await granted('m4c-expire-');
    await pause(e);
    await round(e.w, T4);
    // 91 天没有会话会触发 no_observation;放几个新会话,让它在到期之后自动解除,不与本用例要看的结论混在一起
    const late = T3 + 91 * 24 * HOUR;
    await observe(e, { first: 400, fromMs: late - 2 * HOUR, sessions: 4, hits: {} });
    await round(e.w, late);
    expect(theRecord(e)).toMatchObject({ lifecycle: 'expired' });
    await unpause(e);
    await round(e.w, late + 7 * HOUR);
    await round(e.w, late + 14 * HOUR);
    expect(await autoPause(e), '前提:没有剩下的停用原因').toMatchObject({ reasons: [] });
    expect(await breakerReason(e)).toBeNull();
    expect(await canaryText(e)).toBeNull();
  });
});
