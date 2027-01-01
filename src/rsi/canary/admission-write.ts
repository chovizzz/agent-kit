/**
 * `canary-admission.json` 的**唯一写入方**(docs/contracts.md §21.24 W0-3;worker 持 `rsi/lock` 与 `personal/lock`,0600)。
 * 判定在 `admission-plan.ts`(纯函数);本文件只做:读现有文件 → 交给判定 → 有变化才原子写。
 *
 * 现有文件读不到 / 不合规(`unreadable`):**不覆盖、不重探**,返回 `blocked`(fail-closed:一个损坏的准入文件不该被静默替换成「重新开始」——
 * hint 对它的解释是 `permit_unreadable`,也就是不授予);修复(删除坏文件)是人的动作。文件不存在 = 没有任何 agent 条目。
 * 本函数不决定是否「应该运行」(自动循环有效等条件在 `AdmissionPlanInput` 里传入判定)。
 *
 * 两个写入函数:`stepAdmission`(增影响汇点,带 pass 与提交前复核)与 {@link revokeAdmission}(只减影响,不带 pass;W0-53 第 4.2 条)。
 */
import { canonicalJson } from '../../io/canonical-json.js';
import { CanaryAdmissionSchema } from '../../contracts/rsi-personal.js';
import type { IoContext } from '../../io/paths.js';
import { PreRenameDenied, writeRsiFileAtomic, type HeldLock } from './atomic-write.js';
import {
  ADMISSION_SCOPE,
  isRecheckReceipt,
  recheckWired,
  type GrowthRecheckPort,
} from './growth-recheck.js';
import { planAdmission, type AdmissionChange, type AdmissionPlanInput } from './admission-plan.js';
import { CANARY_FILES } from './files.js';
import { readAdmissionDoc } from './permit-read.js';
import { hasSinkPass } from './growth-sinks.js';
import { RsiFailClosedError } from '../types.js';
import type { GrowthPass } from '../personal/stage/growth.js';

export interface AdmissionWriterDeps {
  io: IoContext;
  rsiDir: string;
  locks: { rsi: HeldLock; personal: HeldLock };
  /** 提交前复核端口(D2 S1-b;必填):rename 之前强制调用;缺 / 畸形 → `blocked{growth_denied:recheck_unwired}`,先于任何读写 */
  recheck: GrowthRecheckPort;
}

export type AdmissionStep =
  | { kind: 'unchanged' }
  | { kind: 'written'; changes: AdmissionChange[] }
  | {
      kind: 'blocked';
      why: 'admission_file_unreadable' | 'growth_denied' | `growth_denied:${string}`;
    };

/** 除 `current`(本函数自己读)之外的判定输入 */
export type AdmissionInputs = Omit<AdmissionPlanInput, 'current'>;

/** **增影响汇点**(`GROWTH_SINKS`):`pass` 必填、非可选;第一条语句检查其存在与品牌,缺 / 伪 → `blocked{growth_denied}`,零写入(任何锁断言 / 读写之前) */
export async function stepAdmission(
  d: AdmissionWriterDeps,
  inputs: AdmissionInputs,
  pass: GrowthPass,
): Promise<AdmissionStep> {
  if (!hasSinkPass(pass)) return { kind: 'blocked', why: 'growth_denied' };
  await d.locks.rsi.assertHeld();
  await d.locks.personal.assertHeld();
  if (!recheckWired(d.recheck, 'admission')) {
    return { kind: 'blocked', why: 'growth_denied:recheck_unwired' };
  }
  const cur = await readAdmissionDoc(d.rsiDir);
  if (cur.kind === 'unreadable') return { kind: 'blocked', why: 'admission_file_unreadable' };
  const plan = planAdmission({ ...inputs, current: cur.kind === 'ok' ? cur.value : null });
  if (!plan.changed) return { kind: 'unchanged' };
  const doc = CanaryAdmissionSchema.parse(plan.next);
  try {
    await writeRsiFileAtomic(
      d.io,
      d.rsiDir,
      CANARY_FILES.admission,
      canonicalJson(doc),
      [d.locks.rsi, d.locks.personal],
      async (ticket) => {
        const receipt = await d.recheck.admission(pass, ticket);
        if (!isRecheckReceipt(receipt, pass, ticket, ADMISSION_SCOPE))
          throw new PreRenameDenied('recheck_unverified');
      },
    );
  } catch (e) {
    if (e instanceof PreRenameDenied) return { kind: 'blocked', why: `growth_denied:${e.code}` };
    throw e;
  }
  return { kind: 'written', changes: plan.changes };
}

/** `revokeAdmission` 的依赖:没有 `recheck`(减影响的写不走增影响闸) */
export type AdmissionRevokeDeps = Omit<AdmissionWriterDeps, 'recheck'>;
export type AdmissionRevoke =
  | { kind: 'unchanged' }
  | { kind: 'written'; changes: AdmissionChange[] }
  | { kind: 'blocked'; why: 'admission_file_unreadable' };

/**
 * **只撤销**(W0-53 第 4.2 条第 4 步):铸造被拒(暂停、熔断、闸不过)时,已准入 / 探针中的条目仍要能变成 `failed`。
 * 强制 `autoLoopEffective: false`,所以判定里的重新 armed 与 admitted 都不可达;写之前再断言全部变更的 `to === 'failed'`,
 * 不成立 = 判定与本函数的前提不符,抛内部错误、零写入。不带 pass:调用方手里若有 pass,调用前必须已作废。
 */
export async function revokeAdmission(
  d: AdmissionRevokeDeps,
  inputs: AdmissionInputs,
): Promise<AdmissionRevoke> {
  const held = [d.locks.rsi, d.locks.personal];
  for (const h of held) await h.assertHeld();
  const prev = await readAdmissionDoc(d.rsiDir);
  if (prev.kind === 'unreadable') return { kind: 'blocked', why: 'admission_file_unreadable' };
  const current = prev.kind === 'ok' ? prev.value : null;
  const plan = planAdmission({ ...inputs, autoLoopEffective: false, current });
  if (!plan.changed) return { kind: 'unchanged' };
  if (!plan.changes.every((c) => c.to === 'failed')) throw new RsiFailClosedError('internal');
  const text = canonicalJson(CanaryAdmissionSchema.parse(plan.next));
  await writeRsiFileAtomic(d.io, d.rsiDir, CANARY_FILES.admission, text, held);
  return { kind: 'written', changes: plan.changes };
}
