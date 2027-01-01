/**
 * W10b M4 端到端(W0-53 第 1、5 条的置真证据):`assembleWorkerStage`(相位 2、能力齐全)+ 真 `runWorker` 跑到一次真实授予。
 * 世界:假 HOME、真私有仓库、真存储核;agent 版本来自替身的版本命令出口(不起任何 agent 进程)。
 * 模块替身:增长步报告、复核端口之前的一个时刻、授予来源的调用计数——都只观察或插入外部事件,不改生产函数的结论。
 * **例外一处**:`promoteFacts` 的观测会话数与命中数由替身给出(20 / 2)。生产装配没有接 `withShadowCounts`,这两项恒为 0,
 * 候选因此走不到 canary;本文件**不证明**生产里 shadow → canary 的计数条件能成立,只证明条件成立之后的判官、G11、授予与注入。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import type { CanaryDoc } from '../../../src/contracts/rsi-personal.js';
import type { Ed1World } from '../d3d/ed1-fixture.js';
import { PI_VERSION, caught } from '../w10b-m3/fixture.js';
import { HOUR, hintText, putAdmission, round } from '../w10b-m3/world.js';
import {
  T3,
  T4,
  T5,
  admitPi,
  autoPause,
  canaryText,
  dropSyncLedger,
  headBody,
  judgeSource,
  pauseInRound,
  putSyncLedger,
  shadowWorld,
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
  /** 观测会话数与命中数是否达标(见文件头) */
  promotable: false,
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
vi.mock('../../../src/rsi/personal/facts/production-facts.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/personal/facts/production-facts.js')>();
  const makeProductionFactsProvider: typeof real.makeProductionFactsProvider = (d) => {
    const f = real.makeProductionFactsProvider(d);
    return {
      ...f,
      promoteFacts: async (rec, wc) => {
        const pf = await f.promoteFacts(rec, wc);
        return pf === null || !seen.promotable ? pf : { ...pf, sessions: 20, hits: 2 };
      },
    };
  };
  return { ...real, makeProductionFactsProvider };
});
const dbg: unknown[] = [];
vi.mock('../../../src/rsi/personal/steps/taint-scan.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/personal/steps/taint-scan.js')>();
  return {
    ...real,
    createTaintScanner: (f: Parameters<typeof real.createTaintScanner>[0]) => {
      const x = real.createTaintScanner(f);
      return {
        scan: async (...a: Parameters<typeof x.scan>) => {
          const r = await x.scan(...a);
          dbg.push({ cands: a[1], r });
          return r;
        },
      };
    },
  };
});
vi.mock('../../../src/rsi/canary/canary-mute.js', async (orig) => {
  const real = await orig<typeof import('../../../src/rsi/canary/canary-mute.js')>();
  return {
    ...real,
    muteCanary: async (d: Parameters<typeof real.muteCanary>[0]) => {
      dbg.push(new Error('mute').stack);
      return real.muteCanary(d);
    },
  };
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
  seen.promotable = false;
});
afterEach(() => vi.unstubAllEnvs());
async function ready(prefix: string, o: { phase?: number } = {}): Promise<Ed1World> {
  const e = await shadowWorld(prefix, o);
  seen.promotable = true;
  return e;
}
const lastDenied = () => seen.denied.at(-1);

describe('真实授予', () => {
  it('e2e_grant:判官接受的候选 → 同一轮进 canary、写 canary.json、deploy.pi = injected;hint 随后真的给出候选正文;下一轮不再写', async () => {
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

    dbg.length = 0;
    const again = await round(e.w, T4);
    expect(lastDenied()).toEqual([]);
    const why = JSON.stringify({ pause: await autoPause(e), rounds: again.rounds, dbg });
    expect(await canaryText(e), why).toBe(text);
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
