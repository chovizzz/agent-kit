/**
 * D1b-2 夹具:**造真 `GrowthPass`**——走真 `evaluateGrowth`(全绿读端口 + 真回合 `openBoth`),不伪造 `minted` 登记。
 * 增影响汇点(`grantCanary` / `stepAdmission`)的既有用例经它取 pass;强转对象 / `null` / 拒绝值只出现在负向用例里。
 */
import type { PersonalLifecycleRecord } from '../../../src/contracts/rsi-personal.js';
import {
  makeGrowthRecheck,
  type GrowthRecheckPort,
} from '../../../src/rsi/canary/growth-recheck.js';
import {
  evaluateGrowth,
  isGrowthPass,
  type GrowthPass,
  type GrowthReq,
} from '../../../src/rsi/personal/stage/growth.js';
import { STAGE_ALL, cand, openBoth, readers } from './c1-fixture.js';

/** 一个由真 `evaluateGrowth` 铸造的 pass(op 缺省 `grant`;候选类 op 带夹具候选) */
export async function mintTestPass(op: GrowthReq['op'] = 'grant'): Promise<GrowthPass> {
  const w = await openBoth();
  const req: GrowthReq =
    op === 'shadow_to_canary' || op === 'grant' || op === 'deploy_inject'
      ? { op, cand: cand() }
      : ({ op } as GrowthReq);
  const v = await evaluateGrowth(w.round, req, readers(), STAGE_ALL);
  if (!isGrowthPass(v))
    throw new Error(`fixture: expected a minted pass, got ${JSON.stringify(v)}`);
  return v;
}

/** 占位复核端口:被调用即失败(用于「本用例不走提交前复核」的 deps 占位,例如被包装函数会自己换成真端口) */
export const UNUSED_RECHECK: GrowthRecheckPort = {
  grant: async () => {
    throw new Error('fixture: recheck not wired');
  },
  admission: async () => {
    throw new Error('fixture: recheck not wired');
  },
};

export interface RecheckWiring {
  /** 候选类 op 的候选身份(缺省取夹具候选);汇点的 `GrantInput` 与它必须一致,否则复核 op_mismatch */
  cand?: { id: string; content_sha256: string };
  readRecord?: (id: string) => Promise<PersonalLifecycleRecord | null>;
  revoked?: (id: string, sha: string) => Promise<boolean>;
}

/**
 * D2 S1-b:**同一回合**的真 pass + 真复核端口(`makeGrowthRecheck`,读口全绿)。汇点在 rename 前经复核端口消耗 pass,pass 与端口必须同属一个回合,所以成对给出。
 * 既有汇点用例经它取得「能走到 written」的 pass / 端口,断言与用例名不变;拒绝路径见 `d2b/sink-recheck.test.ts`。
 */
export async function mintWithRecheck(
  op: GrowthReq['op'] = 'grant',
  wiring: RecheckWiring = {},
): Promise<{ pass: GrowthPass; recheck: GrowthRecheckPort }> {
  const w = await openBoth();
  const rd = readers();
  const c = wiring.cand === undefined ? cand() : cand(wiring.cand);
  const req: GrowthReq =
    op === 'shadow_to_canary' || op === 'grant' || op === 'deploy_inject'
      ? { op, cand: c }
      : ({ op } as GrowthReq);
  const v = await evaluateGrowth(w.round, req, rd, STAGE_ALL);
  if (!isGrowthPass(v))
    throw new Error(`fixture: expected a minted pass, got ${JSON.stringify(v)}`);
  const recheck = makeGrowthRecheck({
    round: w.round,
    readers: rd,
    readRecord:
      wiring.readRecord ??
      (async () => {
        throw new Error('fixture: readRecord not wired');
      }),
    revoked: wiring.revoked ?? (async () => false),
  });
  return { pass: v, recheck };
}
