import { expect } from 'vitest';
import {
  recordResult,
  recordScan,
  registerAttemptStart,
  type AttemptStarted,
} from '../../src/registry/attempt.js';
import type {
  AttemptKind,
  LeakScanSummary,
  ResultInput,
  StartInput,
  SynthKind,
  SynthStartInput,
} from '../../src/registry/records.js';
import type { RegistryDeps } from '../../src/registry/store.js';
import { canonicalJson, sha256Canonical, sha256Hex, utf8 } from '../../src/util/hash.js';
import { DurableFs } from '../leak/durable-fs.js';

/** 合成摘要:运行时由标签算出(源码里没有长十六进制字面量)。 */
export const h64 = (tag: string): string => sha256Hex(`registry-test:${tag}`);
export const h40 = (tag: string): string => h64(tag).slice(0, 40);

export const REG = '/regroot';
export const CORPUS_LOCK = h64('corpus-lock');
export const EVAL_LOCK = h64('eval-lock');
export const AT = '2026-12-18T00:00:00.000Z';

export function world(): DurableFs {
  const fs = new DurableFs();
  fs.mkdirp(REG, 0o700);
  fs.commit();
  return fs;
}

let nonceSeq = 0;
export function depsOf(fs: DurableFs, over: Partial<RegistryDeps> = {}): RegistryDeps {
  return {
    fs,
    uid: fs.uid,
    root: REG,
    verifyRoot: async () => undefined,
    nonce: () => `n${nonceSeq++}`,
    ...over,
  };
}

export const startInput = (
  run_id: string,
  over: Partial<StartInput> = {},
  kind: 'build' | 'eval' = 'eval',
): StartInput => ({
  run_id,
  kind,
  run_location: 'local',
  model: 'model-a',
  adapter: 'adapter-a',
  protocol: 'protocol-a',
  wire_version: 'wire-1',
  endpoint_origin_sha256: h64('origin'),
  corpus_commit_sha: h40('commit'),
  corpus_lock_sha256: CORPUS_LOCK,
  eval_lock_sha256: kind === 'eval' ? EVAL_LOCK : null,
  prompt_versions: { extract: 'p1', verify: 'p2' },
  started_at: AT,
  budget_confirmation_ref: {
    quota_id: h64('quota'),
    plan_sha256: h64('plan'),
    confirmation_sha256: h64('confirm'),
  },
  gates: { g1: 'passed', g2: 'passed' },
  tool_version: 'kw-test',
  tool_commit_sha: h40('tool'),
  ...over,
});

export const PAIRS = h64('pairs');
export const synthStartInput = (
  run_id: string,
  over: Partial<SynthStartInput> = {},
  kind: SynthKind = 'judge_quality',
): SynthStartInput => ({
  run_id,
  kind,
  run_location: 'local',
  model: 'model-a',
  adapter: 'adapter-a',
  protocol: 'protocol-a',
  wire_version: 'wire-1',
  endpoint_origin_sha256: h64('origin'),
  pairs_sha256: PAIRS,
  prompt_versions: { judge: 'p1' },
  started_at: AT,
  budget_confirmation_ref: {
    quota_id: h64('quota'),
    plan_sha256: h64('plan'),
    confirmation_sha256: h64('confirm'),
  },
  gates: { g1: 'passed', g2: 'passed' },
  tool_version: 'kw-test',
  tool_commit_sha: h40('tool'),
  ...over,
});

export const evalOk: ResultInput = {
  terminal: 'completed',
  tokens_charged: 10,
  outcome: { passed: true, identity_proof: 'ok', thresholds_passed: { a: true, b: true } },
  ended_at: AT,
};
export const buildOk: ResultInput = {
  terminal: 'completed',
  tokens_charged: 10,
  outcome: { published: true, failed_ratio_ok: true },
  ended_at: AT,
};
export const judgeOk: ResultInput = {
  terminal: 'completed',
  tokens_charged: 10,
  outcome: { passed: true, accepted: true },
  ended_at: AT,
};
export const smokeOk: ResultInput = {
  terminal: 'completed',
  tokens_charged: 10,
  outcome: { round_trip_ok: true },
  ended_at: AT,
};
/** 各 kind 的「全通过」终态。 */
export const okOf = (kind: AttemptKind): ResultInput =>
  kind === 'eval' ? evalOk : kind === 'build' ? buildOk : kind === 'smoke' ? smokeOk : judgeOk;
export const leakPass: LeakScanSummary = {
  verdict: 'pass',
  seal_id: h64('seal').slice(0, 32),
  pass_sha256: h64('pass'),
  surfaces: ['data_dir', 'proc_stdout'],
};
export const leakHit: LeakScanSummary = {
  verdict: 'hit',
  seal_id: h64('seal').slice(0, 32),
  pass_sha256: null,
  surfaces: ['data_dir'],
};

/** 走完一个 attempt 到指定阶段。 */
export async function runAttempt(
  d: RegistryDeps,
  run_id: string,
  stage: 'start' | 'result' | 'scan',
  o: {
    kind?: AttemptKind;
    start?: Partial<StartInput> | Partial<SynthStartInput>;
    result?: ResultInput;
    leak?: LeakScanSummary;
  } = {},
): Promise<AttemptStarted> {
  const kind = o.kind ?? 'eval';
  const input =
    kind === 'judge_quality' || kind === 'smoke'
      ? synthStartInput(run_id, (o.start ?? {}) as Partial<SynthStartInput>, kind)
      : startInput(run_id, (o.start ?? {}) as Partial<StartInput>, kind);
  const cap = await settled(registerAttemptStart(d, input));
  if (stage === 'start') return cap;
  await settled(recordResult(d, cap, o.result ?? okOf(kind)));
  if (stage === 'result') return cap;
  await settled(recordScan(d, { run_id, leak_scan: o.leak ?? leakPass, at: AT }));
  return cap;
}

export const QUERY = {
  judge_quality: { kind: 'judge_quality', current: { pairs_sha256: PAIRS } },
  smoke: { kind: 'smoke', current: { pairs_sha256: PAIRS } },
  eval: { kind: 'eval', current: { corpus_lock_sha256: CORPUS_LOCK, eval_lock_sha256: EVAL_LOCK } },
  build: { kind: 'build', current: { corpus_lock_sha256: CORPUS_LOCK, eval_lock_sha256: null } },
} as const;

/** 先断言状态,再取字段:被测调用的成败只表现为断言。 */
export async function outcome<T>(
  p: Promise<T>,
): Promise<
  { ok: true; value: T } | { ok: false; code: string | undefined; reason: string | undefined }
> {
  const r = await Promise.allSettled([p]);
  const x = r[0];
  if (x.status === 'fulfilled') return { ok: true, value: x.value };
  const e = x.reason as { code?: string; detail?: { reason?: string } };
  return { ok: false, code: e?.code, reason: e?.detail?.reason };
}

/** 被测调用必须成功:失败收成断言(不让夹具 / 被测抛的 KwError 成为用例的首行错误),成功返回值。 */
export async function settled<T>(p: Promise<T>): Promise<T> {
  const r = await outcome(p);
  expect(r.ok, r.ok ? '' : `unexpected ${String(r.code)} ${String(r.reason)}`).toBe(true);
  return (r as { ok: true; value: T }).value;
}
/** `settled` 的同步版。 */
export function ensure<T>(f: () => T): T {
  let value: T | undefined;
  const e = thrown(() => {
    value = f();
  });
  expect(e, e === null ? '' : `unexpected ${String(e.code)} ${String(e.reason)}`).toBeNull();
  return value as T;
}

export async function expectReg(p: Promise<unknown>, reason: string): Promise<void> {
  const r = await outcome(p);
  expect(r.ok, 'expected E_REGISTRY').toBe(false);
  if (!r.ok) {
    expect(r.code).toBe('E_REGISTRY');
    expect(r.reason).toBe(reason);
  }
}

/** 改一个字段后重算自摘要:构造「结构合法、自摘要也对」的篡改记录。 */
export const reseal = (o: Record<string, unknown>): Uint8Array => {
  const rest = { ...o };
  delete rest['self_sha256'];
  return utf8(`${canonicalJson({ ...rest, self_sha256: sha256Canonical(rest) })}\n`);
};

/** 同步调用的失败收成 `{code, reason}`(未抛 = null)。 */
export const thrown = (f: () => unknown): { code?: string; reason?: string } | null => {
  try {
    f();
    return null;
  } catch (e) {
    const x = e as { code?: string; detail?: { reason?: string } };
    return { code: x.code, reason: x.detail?.reason };
  }
};
