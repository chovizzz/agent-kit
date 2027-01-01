/**
 * W10b M4 夹具:授予三个来源的假读口(与生产来源同一份契约:读失败 = `unreadable` 或抛错,从不返回看起来正常的值),
 * 以及「真授予子步 + 真汇点 + 真复核 + 真来源映射」的组合世界。不调用被测的判定去算期望值。
 */
import * as path from 'node:path';
import { parseAtom } from '../../../src/atoms/parse.js';
import type {
  CanaryAdmission,
  PersonalLifecycleRecord,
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
import { deployViaApply, runGrantStep } from '../../../src/rsi/personal/growth/grant-step.js';
import { makeGrowthReaders } from '../../../src/rsi/personal/growth/readers.js';
import { newRoundFacts } from '../../../src/rsi/personal/growth/round-facts.js';
import type { GrowthPass, GrowthReaders } from '../../../src/rsi/personal/stage/growth.js';
import { CID, adm, admitted, makeCanaryWorld } from '../canary/w5-fixture.js';
import { rec } from '../personal/transition-fixture.js';
import { world3 } from '../personal/w3-fixture.js';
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
  plan?: Partial<GrantPlanSources>;
  /** 只换授予输入看到的准入来源;G11 另给 */
  planAdmitted?: Partial<AdmittedSources>;
  g11?: Partial<AdmittedSources>;
  head?: (rec: PersonalLifecycleRecord) => Promise<string | null>;
  record?: PersonalLifecycleRecord;
  /** 预先放在 `canary.json` 的原始字节 */
  canary?: string;
}

/** 真 `runGrantStep` + 真铸造口 + 真 `grantCanary` + 真复核 + 真 `applyEvent`;假件只有各来源的读口 */
export async function makeGrantRig(o: GrantRigOpts = {}) {
  const cw = await makeCanaryWorld('w10b-m4-');
  const w3 = world3({ phase: 2 });
  const { round } = await openBoth();
  const record = o.record ?? candidate();
  w3.store.put(record);
  const file = path.join(cw.rsi, 'canary.json');
  if (o.canary !== undefined) {
    await writeFile(cw.io, file, o.canary, { mode: 0o600 });
  }
  const readRecord = async (id: string): Promise<PersonalLifecycleRecord | null> =>
    w3.store.records.get(id) ?? null;
  const facts = newRoundFacts();
  facts.recordRescanDone(round.id);
  facts.recordScan(round.id, 'ok');
  const g11 = greenAdmitted(o.g11);
  const base = makeGrowthReaders(
    greenSources({
      roundFacts: facts,
      candidateTaint: async () => 'clean',
      candidateExtra: { check: async () => ({ ok: true }) },
      admission: () => admissionFactOf(g11),
    }),
  );
  const readers: GrowthReaders = { ...base, judge: async () => ({ ok: true }) };
  const held = { assertHeld: async (): Promise<void> => undefined };
  const mint = makeGrantPassMint({ round, readers, stage: D2B_GROWTH_STAGE, readRecord });
  const claim = makeGrowthClaim({ round, readers, stage: D2B_GROWTH_STAGE, readRecord });
  const head = o.head ?? (async () => ATOM_TEXT);
  const planSources = greenPlan(o.plan);
  const run = () =>
    runGrantStep<GrowthPass, GrantInput>({
      readAll: async () => {
        const r = await w3.store.readAll();
        return r.kind === 'ok' ? { kind: 'ok', value: r.value } : { kind: 'unreadable' };
      },
      readCanary: async (c) => {
        const doc = await readCanaryDoc(cw.rsi);
        if (doc.kind === 'unreadable') return { kind: 'unreadable' };
        return doc.kind === 'ok' && doc.value.candidate_id === c.id
          ? { kind: 'match', agents: doc.value.agents_inject }
          : { kind: 'none' };
      },
      mintGrant: (c) => mint.mintGrant(c),
      plan: makeGrantPlan({
        ...planSources,
        admitted:
          o.planAdmitted === undefined ? planSources.admitted : greenAdmitted(o.planAdmitted),
      }),
      grant: makeGrantSinkPort({
        round,
        canary: {
          io: cw.io,
          rsiDir: cw.rsi,
          locks: { rsi: held, personal: held },
          revocations: { read: async () => ({ kind: 'ok', lines: [] }) },
          store: w3.store,
          bodyOf: makeBodySource((r) => head(r)),
          recheck: makeGrowthRecheck({ round, readers, readRecord, revoked: async () => false }),
        },
      }),
      deploy: deployViaApply({ ...w3.d, growth: claim }),
    });
  return {
    run,
    record,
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
