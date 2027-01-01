/**
 * D3d(W0-40第 5 条):`GrowthReaders`(C1a 冻结的 13 个读口)的**生产映射**。本文件只做「事实源 → 读口返回值」的映射与 fail-closed 收敛,
 * 事实源本身(读盘 / 读仓库 / 读锁)经 {@link GrowthReaderSources} 注入(依赖倒置;真实来源在 `assemble-growth.ts`,测试用假件,**假件遵守同一份契约:读失败 = 抛错或拒绝,绝不返回「放行」的默认值**)。
 *  - G1 能力 = `phaseAtLeast(该 op 的最低相位, phase) ∧ missingPhaseCaps(phase, wired) 为空`,`phase` / `wired` 是 `assembleWorkerStage` 的同一份(`eligible()` 用的那份),不另设来源;
 *  - G6:`rescanRequired` = 本轮 L0 到期;重扫 / 扫描证据只读 {@link RoundFacts}(装配在 S2P 记录,带 `roundId`),`roundId !== round.id` = 未做;
 *  - G7:`capabilityReady` = `wired` 含 `purge_personal_rewrite`;`journalPresent` 由事实源现读;
 *  - G8:现读最新权威记录后经 `checkJudgeGrowth`(`JudgeGrowthSlot.check` 的运行期包装);
 *  - G11:`admission` 由事实源现读准入文件与版本(W0-53 第 5 条;真实映射在 `grant-source.ts`),缺来源 = `wired:false`;extra:`bootstrap` / `candidate_create` 经 `CreationExtra`;D2 S1-b 起候选类 op(`shadow_to_canary` / `grant` / `deploy_inject`)经注入的 `candidateExtra`(缺 = `creation_unready`),其余(`admission`)一律 `creation_unready`。
 * 读口抛错由 `evaluateGrowth` 收敛成各项的 fail-closed 码(`CHECK_FAILURE_CODE`);本文件不吞错。
 */
import type { PersonalLifecycleRecord } from '../../../contracts/rsi-personal.js';
import { phaseAtLeast, type RsiAutoPhaseName } from '../../../contracts/rsi.js';
import { missingPhaseCaps } from '../../../contracts/rsi-phase-caps.js';
import type { CreationExtra } from '../creation-extra.js';
import type { CandidateExtra } from './candidate-extra.js';
import { checkJudgeGrowth, type JudgeGrowthSlot, type JudgeGrowthVerdict } from '../judge-slot.js';
import type {
  AdmissionFact,
  BarrierDeny,
  CandidateReq,
  CheckResult,
  ConfigFact,
  ExtraDeny,
  GrowthOp,
  GrowthOpName,
  GrowthReaders,
  GrowthReq,
  PurgeFact,
  StateFact,
  TaintFact,
  VetoFact,
} from '../stage/growth.js';
import type { BothRound } from '../stage/round.js';
import type { RoundFacts } from './round-facts.js';

const OP_PHASE: Readonly<Record<GrowthOpName, RsiAutoPhaseName>> = Object.freeze({
  bootstrap: 'V1a',
  candidate_create: 'V1a',
  admission: 'V1b',
  shadow_to_canary: 'V1b',
  grant: 'V1b',
  deploy_inject: 'V1b',
});

export interface GrowthReaderSources {
  /** 与 `assembleWorkerStage` 的 `eligible()` 同一份 */
  readonly phase: number;
  readonly wired: ReadonlySet<string>;
  readonly roundFacts: RoundFacts;
  /** 本轮 L0 是否到期(P 在 S2 之后用当前 state 现算) */
  readonly l0Due: boolean;
  /** 本轮 S0 是否干净(`false` = 有 S0 故障 → G3 `safety_fault`) */
  readonly s0Clean: boolean;
  config(): Promise<ConfigFact>;
  /** `valid` = state.json 合规;`paused` = `auto_pause` 有码 ∨ B ∨ U;`flags` = diverged ∨ owner_changed */
  state(): Promise<Pick<StateFact, 'valid' | 'paused' | 'flags'>>;
  repo(): Promise<CheckResult<'repo'>>;
  barrier(): Promise<CheckResult<BarrierDeny>>;
  purgeJournalPresent(): Promise<boolean>;
  /** 逐候选污染事实(候选类 op 才读);缺省 = `unknown`(fail-closed) */
  candidateTaint?(req: CandidateReq): Promise<NonNullable<TaintFact['candidate']>>;
  judge: {
    readonly slot: JudgeGrowthSlot | null;
    /** 现读最新权威记录;不存在 = `null` */
    readRecord(id: string): Promise<PersonalLifecycleRecord | null>;
  };
  readonly extra: CreationExtra;
  /** D2 S1-b:候选类 op(`shadow_to_canary` / `grant` / `deploy_inject`)的 D 专属列;缺 = 这些 op 的 extra 位恒 `creation_unready`(fail-closed) */
  readonly candidateExtra?: CandidateExtra;
  /** G11 的准入事实(候选类 op 才读);缺 = 未接线(`wired:false`) */
  admission?(): Promise<AdmissionFact>;
  externalVeto(op: GrowthOp): Promise<VetoFact>;
  /** 两把锁 `assertHeld`(任一丢失抛对应的失锁错误) */
  locks(): Promise<void>;
}

export function makeGrowthReaders(src: GrowthReaderSources): GrowthReaders {
  return {
    async capability(_round: BothRound, req: GrowthReq) {
      const need = OP_PHASE[req.op];
      const ready =
        phaseAtLeast(need, src.phase) && missingPhaseCaps(src.phase, src.wired).length === 0;
      return { ready };
    },
    config: () => src.config(),
    async state(): Promise<StateFact> {
      const s = await src.state();
      return { valid: s.valid, paused: s.paused, flags: s.flags, safetyFault: !src.s0Clean };
    },
    repo: () => src.repo(),
    barrier: () => src.barrier(),
    async taint(round: BothRound, req: GrowthReq): Promise<TaintFact> {
      const rs = src.roundFacts.rescan();
      const sc = src.roundFacts.scan();
      const scan = sc.roundId === round.id && sc.verdict !== null ? sc.verdict : 'unavailable';
      const base = {
        capabilityReady: src.wired.has('taint_scan'),
        scan,
        rescanRequired: src.l0Due,
        rescanned: rs.roundId === round.id,
        rescanRoundId: rs.roundId,
      } as const;
      if (req.op === 'shadow_to_canary' || req.op === 'grant' || req.op === 'deploy_inject') {
        const c = await (src.candidateTaint?.(req) ?? Promise.resolve('unknown' as const));
        return { ...base, candidate: c };
      }
      return base;
    },
    async purge(): Promise<PurgeFact> {
      return {
        capabilityReady: src.wired.has('purge_personal_rewrite'),
        journalPresent: await src.purgeJournalPresent(),
      };
    },
    async judge(_round: BothRound, req: CandidateReq): Promise<JudgeGrowthVerdict> {
      const rec = await src.judge.readRecord(req.cand.id);
      if (rec === null) return { ok: false, code: 'judge_indeterminate' };
      return checkJudgeGrowth(src.judge.slot, rec);
    },
    async throttle() {
      return { due: src.l0Due };
    },
    locks: () => src.locks(),
    async admission(): Promise<AdmissionFact> {
      if (src.admission === undefined) {
        return { wired: false, effective: false, versionsMatch: false };
      }
      return src.admission();
    },
    async extra(round: BothRound, req: GrowthReq): Promise<CheckResult<ExtraDeny>> {
      if (req.op === 'bootstrap' || req.op === 'candidate_create') return src.extra.check(round);
      if (req.op === 'shadow_to_canary' || req.op === 'grant' || req.op === 'deploy_inject') {
        return src.candidateExtra === undefined
          ? { ok: false, code: 'creation_unready' }
          : src.candidateExtra.check(round, req);
      }
      return { ok: false, code: 'creation_unready' };
    },
    externalVeto: (_round: BothRound, op: GrowthOp) => src.externalVeto(op),
  };
}
