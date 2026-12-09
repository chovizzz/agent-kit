import type { JudgeRequest, SupportJudge } from '../ports/types.js';
import type {
  AuthVerifier,
  ModelAdapter,
  ModelRequest,
  ModelResult,
  Usage,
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
      !['extract', 'verify', 'curate'].includes(m['purpose'] as string)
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
    for (const [j, s] of (steps as unknown[]).entries()) {
      if (!isObj(s) || Object.keys(s).some((k) => !STEP_KEYS.includes(k)))
        throw bad(`responses[${i}].steps[${j}]`);
    }
    return { match: m as FakeMatch, steps: steps as FakeStep[] };
  });
  return { responses };
}

export type FakeAdapterDeps = {
  script: FakeScript;
  verifier?: AuthVerifier;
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
    this.counters = d.script.responses.map(() => 0);
  }

  inputUpperBound(req: Pick<ModelRequest, 'system' | 'user'>): number {
    return bytes(req.system) + bytes(req.user);
  }

  async call(req: ModelRequest, signal: AbortSignal): Promise<ModelResult> {
    const refused = checkDispatch(req, this.d.verifier, this.d.onBypass);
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
