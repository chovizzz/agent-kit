import type { JudgeRequest, SupportJudge } from '../ports/types.js';
import type {
  AuthVerifier,
  ModelAdapter,
  ModelRequest,
  ModelResult,
  Usage,
  VoucherClaimer,
} from '../ports/model.js';
import { KwError } from '../ports/errors.js';
import { canonicalJson } from '../util/hash.js';
import { checkDispatch } from './dispatch.js';
import type { BypassReport } from './dispatch.js';

/** 脚本步骤(§6.5):result 键至多一个;delay_ms 可与 result 键组合(先等再返回)。 */
export type FakeStep = {
  ok?: { text: string; usage?: Usage };
  policy_refusal?: { code: string };
  retryable?: {
    cause: 'timeout' | 'rate_limit' | 'server_error' | 'network';
    retry_after_ms?: number;
    usage?: Usage;
  };
  protocol_error?: { code: string };
  usage_unknown?: { text?: string };
  delay_ms?: number;
  hang?: true;
};
export type FakeMatch = {
  purpose?: ModelRequest['purpose'];
  user_contains?: string;
  chunk_ids?: string[];
};
export type FakeScript = { responses: Array<{ match: FakeMatch; steps: FakeStep[] }> };

const STEP_KEYS = [
  'ok',
  'policy_refusal',
  'retryable',
  'protocol_error',
  'usage_unknown',
  'delay_ms',
  'hang',
];
const bad = (path: string): KwError => new KwError('E_CONFIG', { path, reason: 'fake_script' });

const isObjR = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const isNat = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const RESULT_KEYS = ['ok', 'policy_refusal', 'retryable', 'protocol_error', 'usage_unknown'];
const CAUSES = ['timeout', 'rate_limit', 'server_error', 'network'];

/**
 * usage:`{kind:'unknown'}` 或 `{kind:'exact', input_tokens, output_tokens}`(均为非负安全整数;正数超额是合法脚本,§6.5)。
 * `{kind:'not_sent'}`(§19.26-ng)只在 `allowNotSent`(retryable 步骤)时接受;其余步骤一律拒。
 */
function checkUsage(u: unknown, path: string, allowNotSent = false): void {
  if (!isObjR(u)) throw bad(path);
  if (u['kind'] === 'unknown' || (allowNotSent && u['kind'] === 'not_sent')) {
    if (Object.keys(u).length !== 1) throw bad(path);
    return;
  }
  if (
    u['kind'] !== 'exact' ||
    Object.keys(u).some((k) => !['kind', 'input_tokens', 'output_tokens'].includes(k)) ||
    !isNat(u['input_tokens']) ||
    !isNat(u['output_tokens'])
  )
    throw bad(path);
}

/** 单步逐键深验(M-FAKE-SCRIPT-DEEP):result 键恰好一个(或仅 hang),delay_ms 非负整数,各分支字段类型 / 枚举。 */
function parseStep(s: unknown, path: string): void {
  if (!isObjR(s) || Object.keys(s).some((k) => !STEP_KEYS.includes(k))) throw bad(path);
  const results = Object.keys(s).filter((k) => RESULT_KEYS.includes(k));
  const hang = s['hang'];
  if (hang !== undefined && hang !== true) throw bad(`${path}.hang`);
  if (results.length + (hang === true ? 1 : 0) !== 1) throw bad(path);
  if (s['delay_ms'] !== undefined && !isNat(s['delay_ms'])) throw bad(`${path}.delay_ms`);
  const exactKeys = (o: unknown, allowed: string[], p: string): Record<string, unknown> => {
    if (!isObjR(o) || Object.keys(o).some((k) => !allowed.includes(k))) throw bad(p);
    return o;
  };
  if (s['ok'] !== undefined) {
    const o = exactKeys(s['ok'], ['text', 'usage'], `${path}.ok`);
    if (typeof o['text'] !== 'string') throw bad(`${path}.ok.text`);
    if (o['usage'] !== undefined) checkUsage(o['usage'], `${path}.ok.usage`);
  }
  if (s['policy_refusal'] !== undefined) {
    const o = exactKeys(s['policy_refusal'], ['code'], `${path}.policy_refusal`);
    if (typeof o['code'] !== 'string') throw bad(`${path}.policy_refusal.code`);
  }
  if (s['protocol_error'] !== undefined) {
    const o = exactKeys(s['protocol_error'], ['code'], `${path}.protocol_error`);
    if (typeof o['code'] !== 'string') throw bad(`${path}.protocol_error.code`);
  }
  if (s['usage_unknown'] !== undefined) {
    const o = exactKeys(s['usage_unknown'], ['text'], `${path}.usage_unknown`);
    if (o['text'] !== undefined && typeof o['text'] !== 'string')
      throw bad(`${path}.usage_unknown.text`);
  }
  if (s['retryable'] !== undefined) {
    const o = exactKeys(s['retryable'], ['cause', 'retry_after_ms', 'usage'], `${path}.retryable`);
    if (typeof o['cause'] !== 'string' || !CAUSES.includes(o['cause']))
      throw bad(`${path}.retryable.cause`);
    if (o['retry_after_ms'] !== undefined && !isNat(o['retry_after_ms']))
      throw bad(`${path}.retryable.retry_after_ms`);
    if (o['usage'] !== undefined) checkUsage(o['usage'], `${path}.retryable.usage`, true);
  }
}

/** fake 脚本是文件输入(信任边界):运行时严格校验形状与未知键。 */
export function parseFakeScript(v: unknown): FakeScript {
  const isObj = (x: unknown): x is Record<string, unknown> =>
    typeof x === 'object' && x !== null && !Array.isArray(x);
  if (!isObj(v) || Object.keys(v).some((k) => k !== 'responses') || !Array.isArray(v['responses']))
    throw bad('responses');
  const responses = (v['responses'] as unknown[]).map((r, i) => {
    if (!isObj(r) || Object.keys(r).some((k) => k !== 'match' && k !== 'steps'))
      throw bad(`responses[${i}]`);
    const m = r['match'];
    if (
      !isObj(m) ||
      Object.keys(m).some((k) => !['purpose', 'user_contains', 'chunk_ids'].includes(k))
    )
      throw bad(`responses[${i}].match`);
    if (
      m['purpose'] !== undefined &&
      !['extract', 'verify', 'curate', 'answer'].includes(m['purpose'] as string)
    )
      throw bad(`responses[${i}].match.purpose`);
    if (m['user_contains'] !== undefined && typeof m['user_contains'] !== 'string')
      throw bad(`responses[${i}].match.user_contains`);
    if (
      m['chunk_ids'] !== undefined &&
      !(
        Array.isArray(m['chunk_ids']) &&
        (m['chunk_ids'] as unknown[]).every((x) => typeof x === 'string')
      )
    )
      throw bad(`responses[${i}].match.chunk_ids`);
    const steps = r['steps'];
    if (!Array.isArray(steps) || steps.length === 0) throw bad(`responses[${i}].steps`);
    for (const [j, s] of (steps as unknown[]).entries())
      parseStep(s, `responses[${i}].steps[${j}]`);
    return { match: m as FakeMatch, steps: steps as FakeStep[] };
  });
  return { responses };
}

export type FakeAdapterDeps = {
  script: FakeScript;
  verifier: AuthVerifier;
  /** voucher 认领端口(KW1h #1):必传,缺失则任何派发都被拒。 */
  vouchers: VoucherClaimer;
  onBypass?: BypassReport;
  /** purpose=verify 且脚本无匹配时,由判定器应答(声明式 judge_script 的落点)。 */
  judge?: SupportJudge;
  /** 虚拟时间(测试不真等):到期返回;signal 触发时提前返回。 */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const bytes = (s: string): number => new TextEncoder().encode(s).length;
const ceilDiv4 = (n: number): number => Math.ceil(n / 4);

/**
 * FakeModelAdapter(§6.5):按脚本逐步消耗(第 n 次调用取第 n 步,用尽重复最后一步);无匹配 -> protocol_error no_script_match
 * (fail-closed,不默认成功)。禁止联网(本模块 import 图里没有网络模块)。`usage` 缺省为精确 ceil(bytes/4)。
 */
export class FakeModelAdapter implements ModelAdapter {
  readonly id = 'fake';
  readonly bound = 'enforced' as const;
  calls = 0;
  private readonly counters: number[];

  constructor(private readonly d: FakeAdapterDeps) {
    // fail-closed:脚本要求等待却没有 sleep,不静默跳过(KW1h #3)
    if (
      d.sleep === undefined &&
      d.script.responses.some((r) => r.steps.some((s) => s.delay_ms !== undefined))
    )
      throw bad('delay_ms');
    this.counters = d.script.responses.map(() => 0);
  }

  inputUpperBound(req: Pick<ModelRequest, 'system' | 'user'>): number {
    return bytes(req.system) + bytes(req.user);
  }

  async call(req: ModelRequest, signal: AbortSignal): Promise<ModelResult> {
    const refused = checkDispatch(req, {
      adapterId: this.id,
      verifier: this.d.verifier,
      vouchers: this.d.vouchers,
      inputUpperBound: (r) => this.inputUpperBound(r),
      onBypass: this.d.onBypass,
    });
    if (refused) return refused;
    this.calls++;
    const idx = this.d.script.responses.findIndex((r) => matches(r.match, req));
    if (idx < 0) {
      if (req.purpose === 'verify' && this.d.judge) return this.judgeAnswer(req);
      return { kind: 'protocol_error', code: 'no_script_match', usage: { kind: 'unknown' } };
    }
    const resp = this.d.script.responses[idx] as FakeScript['responses'][number];
    const n = this.counters[idx] as number;
    this.counters[idx] = n + 1;
    const step = resp.steps[Math.min(n, resp.steps.length - 1)] as FakeStep;
    if (step.delay_ms !== undefined && this.d.sleep) await this.d.sleep(step.delay_ms, signal);
    if (step.hang) {
      await new Promise<void>((res) => {
        if (signal.aborted) res();
        else signal.addEventListener('abort', () => res(), { once: true });
      });
      return { kind: 'retryable', cause: 'timeout', usage: { kind: 'unknown' } };
    }
    if (signal.aborted) return { kind: 'retryable', cause: 'timeout', usage: { kind: 'unknown' } };
    const inB = bytes(req.system) + bytes(req.user);
    if (step.ok)
      return {
        kind: 'ok',
        text: step.ok.text,
        usage: step.ok.usage ?? {
          kind: 'exact',
          input_tokens: ceilDiv4(inB),
          output_tokens: ceilDiv4(bytes(step.ok.text)),
        },
      };
    if (step.policy_refusal)
      return {
        kind: 'policy_refusal',
        code: step.policy_refusal.code,
        usage: { kind: 'exact', input_tokens: ceilDiv4(inB), output_tokens: 0 },
      };
    if (step.retryable)
      return {
        kind: 'retryable',
        cause: step.retryable.cause,
        ...(step.retryable.retry_after_ms !== undefined
          ? { retry_after_ms: step.retryable.retry_after_ms }
          : {}),
        usage: step.retryable.usage ?? { kind: 'unknown' },
      };
    if (step.protocol_error)
      return { kind: 'protocol_error', code: step.protocol_error.code, usage: { kind: 'unknown' } };
    if (step.usage_unknown)
      return {
        kind: 'usage_unknown',
        ...(step.usage_unknown.text !== undefined ? { text: step.usage_unknown.text } : {}),
        cause: 'fake_usage_unknown',
      };
    return { kind: 'protocol_error', code: 'script_step_incomplete', usage: { kind: 'unknown' } };
  }

  private async judgeAnswer(req: ModelRequest): Promise<ModelResult> {
    let jr: JudgeRequest;
    try {
      jr = JSON.parse(req.user) as JudgeRequest;
    } catch {
      return { kind: 'protocol_error', code: 'bad_verify_payload', usage: { kind: 'unknown' } };
    }
    const r = await (this.d.judge as SupportJudge).judge(jr);
    const inB = bytes(req.system) + bytes(req.user);
    if (r.kind === 'failed') {
      if (r.cause === 'policy_refusal')
        return {
          kind: 'policy_refusal',
          code: 'judge_refused',
          usage: { kind: 'exact', input_tokens: ceilDiv4(inB), output_tokens: 0 },
        };
      if (r.cause === 'retryable')
        return { kind: 'retryable', cause: 'server_error', usage: { kind: 'unknown' } };
      if (r.cause === 'usage_unknown')
        return { kind: 'usage_unknown', cause: 'judge_usage_unknown' };
      return { kind: 'protocol_error', code: 'judge_protocol_error', usage: { kind: 'unknown' } };
    }
    const text = canonicalJson({ verdicts: r.verdicts });
    return {
      kind: 'ok',
      text,
      usage: { kind: 'exact', input_tokens: ceilDiv4(inB), output_tokens: ceilDiv4(bytes(text)) },
    };
  }
}

function matches(m: FakeMatch, req: ModelRequest): boolean {
  if (m.purpose !== undefined && m.purpose !== req.purpose) return false;
  if (m.user_contains !== undefined && !req.user.includes(m.user_contains)) return false;
  if (m.chunk_ids !== undefined && !m.chunk_ids.some((id) => req.user.includes(id))) return false;
  return true;
}
