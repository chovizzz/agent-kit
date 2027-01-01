/**
 * W10b M3(W0-53 第 4.2 条):一轮里推进探针准入的固定顺序。只经注入端口工作,不做 I/O、不持有锁、不认识任何具体读口;装配在 `assemble-growth.ts`。
 *
 *  1. 收集输入;任一输入不可信 = 本轮不判定(既不推进也不撤销),只报原因码;
 *  2. 铸 pass;拒绝 → 4;
 *  3. 有 pass → `step`。`written` 以外的结局都没有消耗 pass,先作废;`blocked{growth_denied…}` → 4;
 *  4. 只撤销:`revoke`(不带 pass)。
 *
 * 普通拒绝只返回原因码,不中断候选流程;失锁与内部错误原样上抛(上抛前作废手里的 pass)。
 */
import type { AdmissionInputs, AdmissionRevoke, AdmissionStep } from './admission-write.js';

export type AdmissionCollected =
  | { readonly kind: 'ok'; readonly inputs: AdmissionInputs }
  | { readonly kind: 'undetermined'; readonly code: string };

export type AdmissionMinted<P> =
  | { readonly ok: true; readonly pass: P; discard(): void }
  | { readonly ok: false; readonly code: string };

export interface AdmissionStepPorts<P> {
  collect(): Promise<AdmissionCollected>;
  mint(): Promise<AdmissionMinted<P>>;
  step(inputs: AdmissionInputs, pass: P): Promise<AdmissionStep>;
  revoke(inputs: AdmissionInputs): Promise<AdmissionRevoke>;
}

export interface AdmissionDenial {
  readonly op: 'admission';
  readonly code: string;
}
const denial = (code: string): AdmissionDenial => ({ op: 'admission', code });

/** 返回本轮要并入报告 `denied` 的条目(空 = 推进或无变化) */
export async function runAdmissionStep<P>(p: AdmissionStepPorts<P>): Promise<AdmissionDenial[]> {
  const got = await p.collect();
  if (got.kind === 'undetermined') return [denial(got.code)];
  const { inputs } = got;

  const revokeOnly = async (why: string): Promise<AdmissionDenial[]> => {
    const r = await p.revoke(inputs);
    return r.kind === 'blocked' ? [denial(why), denial(r.why)] : [denial(why)];
  };

  const minted = await p.mint();
  if (!minted.ok) return revokeOnly(minted.code);

  let r: AdmissionStep;
  try {
    r = await p.step(inputs, minted.pass);
  } catch (e) {
    minted.discard();
    throw e;
  }
  if (r.kind === 'written') return [];
  minted.discard();
  if (r.kind === 'unchanged') return [];
  if (r.why === 'admission_file_unreadable') return [denial(r.why)];
  return revokeOnly(r.why);
}
