/**
 * W10b M4 夹具:授予三个来源的假读口(与生产来源同一份契约:读失败 = `unreadable` 或抛错,从不返回看起来正常的值),
 * 以及「真授予子步 + 真汇点 + 真复核 + 真来源映射」的组合世界。不调用被测的判定去算期望值。
 */
import * as path from 'node:path';
import { parseAtom } from '../../../src/atoms/parse.js';
import type {
  CanaryAdmission,
  PersonalLifecycleRecord,
  RsiRevocationLine,
} from '../../../src/contracts/rsi-personal.js';
import { exists, readText } from '../../../src/io/read-fs.js';
import { writeFile } from '../../../src/io/safe-fs.js';
import { makeGrantSinkPort } from '../../../src/rsi/assemble-growth.js';
import type { AdmissionEntry } from '../../../src/rsi/canary/canary-decide.js';
import type { GrantInput } from '../../../src/rsi/canary/canary-writer.js';
import { makeGrowthRecheck } from '../../../src/rsi/canary/growth-recheck.js';
import { readCanaryDoc } from '../../../src/rsi/canary/permit-read.js';
import { D2B_GROWTH_STAGE, makeGrowthClaim } from '../../../src/rsi/personal/growth/claim.js';
import { makeGrantPassMint } from '../../../src/rsi/personal/growth/grant-mint.js';
import {
  admissionFactOf,
  makeBodySource,
  makeGrantPlan,
  type AdmittedSources,
  type GrantPlanSources,
} from '../../../src/rsi/personal/growth/grant-source.js';
import {
  canaryReadOf,
  deployViaApply,
  runGrantStep,
} from '../../../src/rsi/personal/growth/grant-step.js';
import {
  makeGrowthReaders,
  type GrowthReaderSources,
} from '../../../src/rsi/personal/growth/readers.js';
import { newRoundFacts, type RoundFacts } from '../../../src/rsi/personal/growth/round-facts.js';
import type { GrowthPass, GrowthReaders } from '../../../src/rsi/personal/stage/growth.js';
import type { BothRound } from '../../../src/rsi/personal/stage/round.js';
import { CID, adm, admitted, makeCanaryWorld, type CanaryWorld } from '../canary/w5-fixture.js';
import { rec } from '../personal/transition-fixture.js';
import { world3, type World3 } from '../personal/w3-fixture.js';
import { openBoth } from '../stage/c1-fixture.js';
import { PI_VERSION, greenSources, piAdmitted } from '../w10b-m3/fixture.js';

export const PAYLOAD_SHA = `0123456789abcdef${'7'.repeat(48)}`;
export const POLICY_FP = 'c'.repeat(64);
/** 正文段原文(三个段标记都在);授予后 `canary.json` 的 `body` 必须逐字等于它 */
export const BODY_TEXT =
  '**做**:运行测试之前先确认依赖已经安装。\n**为什么**:缺少依赖时测试会以难懂的方式失败。\n**怎么验**:看安装命令的退出码。';
export const ATOM_TEXT = `---
id: ${CID.replace('_', '-')}
title: 安装依赖后再跑测试
layer: personal
strength: should
kind: practice
volatility: stable
status: proposed
owner: '@me'
created: '2026-11-05'
review_by: '2027-02-05'
evidence:
  - type: trace
    ref: sig-1
    excerpt: bash failed
verifier:
  type: none
---

${BODY_TEXT}
`;

export function candidate(over: Partial<PersonalLifecycleRecord> = {}): PersonalLifecycleRecord {
  const p = parseAtom(ATOM_TEXT, `rules/${CID}.md`);
  if (p.atom === undefined) throw new Error(`夹具原子应合法:${JSON.stringify(p.diagnostics)}`);
  return rec('canary', {
    content_sha256: p.atom.sha256,
    source_proposal: { run_id: 'run-20261105T000000Z-abc', proposal_id: '2026-11-05-001' },
    ...over,
  });
}

export const admDoc = (e: AdmissionEntry = piAdmitted()): CanaryAdmission => adm(e, 'pi');
/** claude 与 pi 都已准入 */
export const bothDoc = (claude: Partial<AdmissionEntry> = {}): CanaryAdmission => ({
  schema_version: 1,
  agents: { claude: admitted(claude), pi: piAdmitted() },
});

export const greenAdmitted = (over: Partial<AdmittedSources> = {}): AdmittedSources => ({
  doc: async () => ({ kind: 'ok', value: admDoc() }),
  shapeVersion: (a) => (a === 'pi' ? piAdmitted().shape_version : 'claude-1'),
  agentVersion: async (a) => (a === 'pi' ? PI_VERSION : '2.1.0'),
  ...over,
});
export const greenPlan = (over: Partial<GrantPlanSources> = {}): GrantPlanSources => ({
  admitted: greenAdmitted(),
  payload: async () => ({ kind: 'ok', sha256: PAYLOAD_SHA }),
  policyFp: async () => POLICY_FP,
  ...over,
});

export interface GrantRigOpts {
  /** 当前策略指纹的唯一来源:判断是否已授予、写进授予输入都用它。`plan.policyFp` 另给时只换授予输入那一份 */
  policyFp?: () => Promise<string>;
  plan?: Partial<GrantPlanSources>;
  /** 只换授予输入看到的准入来源;G11 另给 */
  planAdmitted?: Partial<AdmittedSources>;
  g11?: Partial<AdmittedSources>;
  head?: (rec: PersonalLifecycleRecord) => Promise<string | null>;
  record?: PersonalLifecycleRecord;
  /** 预先放在 `canary.json` 的原始字节 */
  canary?: string;
  /** 在已有的世界里再开一个新回合(同一份 `canary.json` 与权威记录);缺省 = 新世界 */
  on?: GrantWorld;
  /** 逐项覆盖增长闸的事实源 */
  sources?: Partial<GrowthReaderSources>;
  /** 撤销凭据(授予汇点与提交前复核读同一份) */
  revocations?: () => readonly RsiRevocationLine[];
  /** 子步开始之前对本回合做的事 */
  prepare?: (round: BothRound, facts: RoundFacts) => void;
}
export interface GrantWorld {
  cw: CanaryWorld;
  w3: World3;
}

/** 真 `runGrantStep` + 真铸造口 + 真 `grantCanary` + 真复核 + 真 `applyEvent`;假件只有各来源的读口 */
export async function makeGrantRig(o: GrantRigOpts = {}) {
  const cw = o.on?.cw ?? (await makeCanaryWorld('w10b-m4-'));
  const w3 = o.on?.w3 ?? world3({ phase: 2 });
  const { round } = await openBoth();
  const record = o.record ?? candidate();
  if (o.on === undefined) w3.store.put(record);
  const lines = o.revocations ?? (() => []);
  const file = path.join(cw.rsi, 'canary.json');
  if (o.canary !== undefined) {
    await writeFile(cw.io, file, o.canary, { mode: 0o600 });
  }
  const readRecord = async (id: string): Promise<PersonalLifecycleRecord | null> =>
    w3.store.records.get(id) ?? null;
  const facts = newRoundFacts();
  facts.recordRescanDone(round.id);
  facts.recordScan(round.id, 'ok');
  o.prepare?.(round, facts);
  const g11 = greenAdmitted(o.g11);
  const base = makeGrowthReaders(
    greenSources({
      roundFacts: facts,
      candidateTaint: async () => 'clean',
      candidateExtra: { check: async () => ({ ok: true }) },
      admission: () => admissionFactOf(g11),
      ...o.sources,
    }),
  );
  const readers: GrowthReaders = { ...base, judge: async () => ({ ok: true }) };
  const held = { assertHeld: async (): Promise<void> => undefined };
  const mint = makeGrantPassMint({ round, readers, stage: D2B_GROWTH_STAGE, readRecord });
  const claim = makeGrowthClaim({ round, readers, stage: D2B_GROWTH_STAGE, readRecord });
  const head = o.head ?? (async () => ATOM_TEXT);
  const policyFp = o.policyFp ?? (async () => POLICY_FP);
  const planSources = greenPlan({ policyFp, ...o.plan });
  const sink = makeGrantSinkPort({
    round,
    canary: {
      io: cw.io,
      rsiDir: cw.rsi,
      locks: { rsi: held, personal: held },
      revocations: { read: async () => ({ kind: 'ok', lines: [...lines()] }) },
      store: w3.store,
      bodyOf: makeBodySource((r) => head(r)),
      recheck: makeGrowthRecheck({
        round,
        readers,
        readRecord,
        revoked: async (id, sha) =>
          lines().some((l) => l.candidate_id === id && l.content_sha256 === sha),
      }),
    },
  });
  const plan = makeGrantPlan({
    ...planSources,
    admitted: o.planAdmitted === undefined ? planSources.admitted : greenAdmitted(o.planAdmitted),
  });
  const run = () =>
    runGrantStep<GrowthPass, GrantInput>({
      readAll: async () => {
        const r = await w3.store.readAll();
        return r.kind === 'ok' ? { kind: 'ok', value: r.value } : { kind: 'unreadable' };
      },
      readCanary: async (c) => canaryReadOf(await readCanaryDoc(cw.rsi), c, await policyFp()),
      mintGrant: (c) => mint.mintGrant(c),
      plan,
      grant: sink,
      deploy: deployViaApply({ ...w3.d, growth: claim }),
    });
  return {
    run,
    record,
    world: { cw, w3 } satisfies GrantWorld,
    /** 不经授予子步:铸一张真 pass,改掉授予输入里的几项,直接交给真汇点 */
    sink: async (over: Partial<GrantInput>) => {
      const m = await mint.mintGrant({ id: record.id, content_sha256: record.content_sha256 });
      const p = await plan(record);
      if (!m.ok || p === null) throw new Error('前提:pass 与授予输入都应可得');
      return sink({ ...p, ...over }, m.pass);
    },
    /** 候选类 op 的真授权:放行 = `null`,否则拒绝码 */
    denial: async (op: 'shadow_to_canary' | 'deploy_inject'): Promise<string | null> => {
      const c = await claim.claim(op, { id: record.id, content_sha256: record.content_sha256 });
      return c.ok ? null : c.code;
    },
    text: async (): Promise<string | null> => ((await exists(file)) ? readText(file) : null),
    commits: () => w3.store.commits.length,
    deployed: () => w3.store.records.get(record.id)?.deploy,
  };
}
