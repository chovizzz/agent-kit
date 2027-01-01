/**
 * W10b M4 端到端(W0-53 第 1、5 条的置真证据):`assembleWorkerStage`(相位 2、能力齐全)+ 真 `runWorker` 跑到一次真实授予。
 * 世界:假 HOME、真私有仓库、真存储核;agent 版本来自替身的版本命令出口(不起任何 agent 进程)。
 * 模块替身:增长步报告、复核端口之前的一个时刻、授予来源的调用计数——都只观察或插入外部事件,不改生产函数的结论。
 * 观测会话数与命中数没有替身:来自假 HOME 里的会话文件经真 L0 写出的计数库与信号库(单独的边界用例见 `shadow-e2e.test.ts`)。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import type { CanaryDoc } from '../../../src/contracts/rsi-personal.js';
import { RUN_ID, gitIn, type Ed1World } from '../d3d/ed1-fixture.js';
import { PI_VERSION, caught } from '../w10b-m3/fixture.js';
import { HOUR, hintText, piState, putAdmission, round } from '../w10b-m3/world.js';
import {
  T3,
  T4,
  T5,
  T6,
  T7,
  SECOND_RUN,
  admitPi,
  breakerReason,
  canaryText,
  collectShadow,
  dropSyncLedger,
  headBody,
  judgeSource,
  observe,
  pause,
  pauseInRound,
  putSyncLedger,
  recordFrom,
  shadowOf,
  shadowWorld,
  stageSecond,
  theRecord,
  unpause,
} from './world.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

const seen = vi.hoisted(() => ({
  version: '',
  denied: [] as { op: string; code: string }[][],
  /** pass 已铸、tmp 已写、rename 之前 */
  beforeRecheck: null as (() => Promise<void>) | null,
  sources: [] as string[],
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
vi.mock('../../../src/rsi/canary/growth-recheck.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/canary/growth-recheck.js')>();
  const makeGrowthRecheck: typeof real.makeGrowthRecheck = (d) => {
    const port = real.makeGrowthRecheck(d);
    return {
      admission: (...a) => port.admission(...a),
      grant: async (...a) => {
        await seen.beforeRecheck?.();
        return port.grant(...a);
      },
    };
  };
  return { ...real, makeGrowthRecheck };
});
vi.mock('../../../src/rsi/personal/growth/grant-source.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/personal/growth/grant-source.js')>();
  return {
    ...real,
    admissionFactOf: (s: Parameters<typeof real.admissionFactOf>[0]) => {
      seen.sources.push('admission');
      return real.admissionFactOf(s);
    },
    makeGrantPlan: (s: Parameters<typeof real.makeGrantPlan>[0]) => {
      const f = real.makeGrantPlan(s);
      return (r: Parameters<typeof f>[0]) => (seen.sources.push('plan'), f(r));
    },
    makeBodySource: (read: Parameters<typeof real.makeBodySource>[0]) => {
      const f = real.makeBodySource(read);
      return (r: Parameters<typeof f>[0]) => (seen.sources.push('body'), f(r));
    },
  };
});

beforeEach(() => {
  seen.version = `${PI_VERSION}\n`;
  seen.denied.length = 0;
  seen.sources.length = 0;
  seen.beforeRecheck = null;
});
afterEach(() => vi.unstubAllEnvs());
async function ready(prefix: string, o: { phase?: number } = {}): Promise<Ed1World> {
  const e = await shadowWorld(prefix, o);
  await collectShadow(e, { sessions: 20, hits: { Bash: 2, Grep: 3 } }, o);
  return e;
}
const lastDenied = () => seen.denied.at(-1);

describe('真实授予', () => {
  it('e2e_grant:判官接受的候选 → 同一轮进 canary、写 canary.json、deploy.pi = injected;hint 随后真的给出候选正文;下一轮不再授予', async () => {
    const e = await ready('m4-grant-');
    expect(theRecord(e)).toMatchObject({ lifecycle: 'shadow' });
    expect(await canaryText(e)).toBeNull();

    const r = await round(e.w, T3);
    expect(r.rounds.flatMap((x) => x.faults)).toEqual([]);
    expect(lastDenied()).toEqual([]);
    const rec = theRecord(e);
    expect(rec).toMatchObject({ lifecycle: 'canary', deploy: { claude: 'none', pi: 'injected' } });
    const text = await canaryText(e);
    expect(text).not.toBeNull();
    const doc = JSON.parse(text as string) as CanaryDoc;
    expect({ ...doc, policy_fp: '' }).toEqual({
      candidate_id: rec.id,
      content_sha256: rec.content_sha256,
      body: headBody(e),
      content_sha12: rec.content_sha256.slice(0, 12),
      p_by_agent: { pi: 0.5 },
      agents_inject: ['pi'],
      background_fp: '0123456789abcdef',
      background_fp_ex: '0123456789abcdef',
      policy_fp: '',
      revocation_gen: 0,
      generation: 1,
      overlaps_preset: false,
    });

    // 排除策略指纹、形状与版本若和 hint 现算的不一致,hint 只会记 excluded,不会输出正文
    const out = await hintText(e.w, T3 + HOUR, 5);
    expect(out).toContain(`\n${doc.content_sha12}\n${doc.body}\n`);

    // 之后连跑三轮健康 worker:不再授予,`canary.json` 整份不变,部署状态不动,hint 仍给出正文
    seen.sources.length = 0;
    for (const at of [T4, T5, T6]) {
      const h = await round(e.w, at);
      expect(h.rounds.flatMap((x) => x.faults)).toEqual([]);
      expect(lastDenied()).toEqual([]);
      expect(await canaryText(e)).toBe(text);
    }
    expect(seen.sources).not.toContain('plan');
    expect(theRecord(e)).toMatchObject({ lifecycle: 'canary', deploy: { pi: 'injected' } });
    expect(await hintText(e.w, T6 + HOUR, 6)).toContain(`\n${doc.content_sha12}\n${doc.body}\n`);
  });

  it('e2e_pause_regrant:授予后出现暂停标记 → 下一轮静音,暂停期间零授予;撤掉标记后的下一轮重授,内容同暂停前;之后的健康轮不动文件', async () => {
    const e = await ready('m4-pause-');
    await round(e.w, T3);
    const before = JSON.parse((await canaryText(e)) as string) as CanaryDoc;
    expect(before).toMatchObject({ agents_inject: ['pi'], p_by_agent: { pi: 0.5 }, generation: 1 });
    const shown = `\n${before.content_sha12}\n${before.body}\n`;

    await pause(e);
    await round(e.w, T4);
    const muted = await canaryText(e);
    expect(JSON.parse(muted as string)).toEqual({
      ...before,
      agents_inject: [],
      p_by_agent: {},
      generation: 2,
    });
    expect(await hintText(e.w, T4 + HOUR, 7)).not.toContain(before.body);
    await round(e.w, T5);
    expect(lastDenied()).toContainEqual({ op: 'grant', code: 'paused' });
    expect(await canaryText(e), '暂停期间多轮:文件不再变').toBe(muted);
    // 重授的前置:候选仍在 canary,准入仍有效,部署状态仍是 injected
    const head = gitIn(e, ['rev-parse', 'HEAD']);
    expect(theRecord(e)).toMatchObject({ lifecycle: 'canary', deploy: { pi: 'injected' } });
    expect((await piState(e.w))?.state).toBe('admitted');

    await unpause(e);
    const r = await round(e.w, T6);
    expect(r.rounds.flatMap((x) => x.faults)).toEqual([]);
    expect(lastDenied()).toEqual([]);
    const back = await canaryText(e);
    expect(JSON.parse(back as string)).toEqual({ ...before, generation: 3 });
    expect(gitIn(e, ['rev-parse', 'HEAD']), '没有第二次 deploy_inject 提交').toBe(head);
    expect(await hintText(e.w, T6 + HOUR, 8)).toContain(shown);

    for (const at of [T7, T7 + 7 * HOUR]) {
      const h = await round(e.w, at);
      expect(h.rounds.flatMap((x) => x.faults)).toEqual([]);
      expect(await canaryText(e)).toBe(back);
    }
    expect(await hintText(e.w, T7 + 8 * HOUR, 9)).toContain(shown);
  });
});

describe('已有已部署记录时的新候选', () => {
  it('e2e_second_candidate:第一条已注入 → 第二条照常过闸进 shadow,循环不熔断、第一条的注入不动;第二条达标后因评估名额被占而排队', async () => {
    const e = await ready('m4-second-');
    await round(e.w, T3);
    const text = await canaryText(e);
    expect(text).not.toBeNull();
    await stageSecond(e);
    const now = async () => ({
      breaker: await breakerReason(e),
      first: recordFrom(e, RUN_ID)?.lifecycle,
      second: recordFrom(e, SECOND_RUN)?.lifecycle,
      denied: lastDenied(),
      injectionKept: (await canaryText(e)) === text,
    });
    const healthy = {
      breaker: null,
      first: 'canary',
      second: 'shadow',
      denied: [],
      injectionKept: true,
    };
    await round(e.w, T4);
    expect(await now()).toEqual(healthy);

    const id = recordFrom(e, SECOND_RUN)?.id as string;
    expect(await shadowOf(e, id)).toMatchObject({ queued_since: null });
    await observe(e, { first: 300, fromMs: T4, sessions: 20, hits: { Grep: 2 } });
    for (const at of [T5, T6]) {
      await round(e.w, at);
      expect(await now()).toEqual(healthy);
    }
    expect(await shadowOf(e, id)).toMatchObject({
      canary_ready_since: '2026-11-12',
      queued_since: '2026-11-12',
    });
  });
});

describe('growth_guard:提交前复核', () => {
  it('e2e_veto_between_mint_and_rename:铸 pass 之后、rename 之前出现暂停标记 → canary.json 不落盘;撤掉标记后下一轮授予', async () => {
    const e = await ready('m4-veto-');
    const marked: unknown[] = [];
    seen.beforeRecheck = async () => {
      marked.push(await caught(pauseInRound(e)));
    };
    await round(e.w, T3);
    expect(marked, '恰一次,且标记写成功').toEqual([null]);
    expect(lastDenied()).toEqual([{ op: 'grant', code: 'growth_denied:stale:vetoed' }]);
    expect(await canaryText(e)).toBeNull();
    expect(theRecord(e)).toMatchObject({ lifecycle: 'canary', deploy: { pi: 'none' } });

    seen.beforeRecheck = null;
    await unpause(e);
    await round(e.w, T4);
    expect(await canaryText(e)).not.toBeNull();
    expect(theRecord(e)).toMatchObject({ deploy: { pi: 'injected' } });
  });
});

describe('judge_source:判官', () => {
  it('e2e_judge_unreadable:判官读不出来源提案 → 停在 shadow、不授予;读得出之后授予', async () => {
    const e = await ready('m4-judge-io-');
    await judgeSource(e, 'oversized');
    await round(e.w, T3);
    expect(lastDenied()).toContainEqual({ op: 'shadow_to_canary', code: 'judge_indeterminate' });
    expect(theRecord(e)).toMatchObject({ lifecycle: 'shadow' });
    expect(await canaryText(e)).toBeNull();
    await judgeSource(e, 'accept');
    await round(e.w, T4);
    expect(theRecord(e)).toMatchObject({ lifecycle: 'canary', deploy: { pi: 'injected' } });
    expect(await canaryText(e)).not.toBeNull();
  });

  it('e2e_judge_reject:判官拒绝来源提案 → 候选终止,不授予', async () => {
    const e = await ready('m4-judge-no-');
    await judgeSource(e, 'reject');
    await round(e.w, T3);
    expect(theRecord(e)).toMatchObject({ lifecycle: 'rejected', deploy: { pi: 'none' } });
    expect(await canaryText(e)).toBeNull();
  });
});

describe('grant_input_source:来源缺失 / 读不出', () => {
  it('e2e_payload_ledger:登记表不存在、不合规 → 各自 grant_plan_unavailable、canary.json 不落盘;补回后下一轮授予', async () => {
    const e = await ready('m4-ledger-');
    await dropSyncLedger(e);
    await round(e.w, T3);
    expect(lastDenied()).toEqual([{ op: 'grant', code: 'grant_plan_unavailable' }]);
    expect(await canaryText(e)).toBeNull();
    await putSyncLedger(e, '{}');
    await round(e.w, T4);
    expect(lastDenied()).toEqual([{ op: 'grant', code: 'grant_plan_unavailable' }]);
    expect(await canaryText(e)).toBeNull();
    await putSyncLedger(e);
    await round(e.w, T5);
    expect(lastDenied()).toEqual([]);
    expect(await canaryText(e)).not.toBeNull();
  });

  it('e2e_admission_unreadable:准入文件不合规 → G11 拒,停在 shadow、不授予;恢复后授予', async () => {
    const e = await ready('m4-adm-');
    await putAdmission(e.w, '{}');
    await round(e.w, T3);
    expect(lastDenied()).toContainEqual({ op: 'shadow_to_canary', code: 'admission' });
    expect(theRecord(e)).toMatchObject({ lifecycle: 'shadow' });
    expect(await canaryText(e)).toBeNull();
    await admitPi(e);
    await round(e.w, T4);
    expect(await canaryText(e)).not.toBeNull();
  });

  it('e2e_version_unknown:版本取不到 → grant 在 G11 拒 admission、canary.json 不落盘;取到后下一轮授予', async () => {
    const e = await ready('m4-ver-');
    seen.version = 'not a version\n';
    await round(e.w, T3);
    expect(lastDenied()).toEqual([{ op: 'grant', code: 'admission' }]);
    expect(await canaryText(e)).toBeNull();
    seen.version = `${PI_VERSION}\n`;
    await round(e.w, T4);
    expect(await canaryText(e)).not.toBeNull();
  });
});

describe('相位 1', () => {
  it('e2e_phase1:同一世界在相位 1 → 候选停在 shadow、没有 canary.json,准入事实 / 授予输入 / 正文三个来源一次都不读;报告只有准入子步那一条', async () => {
    const e = await ready('m4-p1-', { phase: 1 });
    await round(e.w, T3, { phase: 1 });
    expect(theRecord(e)).toMatchObject({ lifecycle: 'shadow' });
    expect(await canaryText(e)).toBeNull();
    expect(seen.sources).toEqual([]);
    expect(lastDenied()).toEqual([{ op: 'admission', code: 'phase' }]);
    // 对照:换成相位 2,下一轮三个来源都读到并授予
    await round(e.w, T4);
    expect(new Set(seen.sources)).toEqual(new Set(['admission', 'plan', 'body']));
    expect(await canaryText(e)).not.toBeNull();
  });
});
