import { KwError } from '../ports/errors.js';
import type {
  FieldName,
  JudgeFailure,
  JudgeRequest,
  JudgeResult,
  SupportJudge,
  Verdict,
} from '../ports/types.js';

export type FakeJudgeRule =
  | { match: (req: JudgeRequest) => boolean; verdicts: Partial<Record<FieldName, Verdict>> }
  | { match: (req: JudgeRequest) => boolean; fail: JudgeFailure };

/**
 * 声明式规则:`quote_contains` / `statement_contains` 命中即用其 verdicts(或 fail)。
 * 用于 `fake.judge_script`(JSON),与 `FakeSupportJudge` 的 rules 同构。
 */
export type JudgeScript = {
  rules: Array<{
    quote_contains?: string;
    statement_contains?: string;
    /** 无匹配键的兜底规则:只允许末位且显式 `catch_all:true`(KW1h #3,拼错匹配键不再变成「无条件匹配」)。 */
    catch_all?: true;
    verdicts?: Partial<Record<FieldName, Verdict>>;
    fail?: JudgeFailure;
  }>;
  default?: Verdict;
};

const FIELD_SET: Record<FieldName, true> = {
  entity: true,
  attribute: true,
  statement: true,
  value: true,
  effective: true,
  effective_date: true,
  scope: true,
  supersedes_target: true,
};
const VERDICT_SET: readonly string[] = ['supported', 'unsupported', 'partial'];
const FAIL_SET: readonly string[] = [
  'retryable',
  'policy_refusal',
  'protocol_error',
  'usage_unknown',
];
const badScript = (path: string): KwError =>
  new KwError('E_CONFIG', { path, reason: 'judge_script' });
const isObjJ = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** `fake.judge_script` 是文件输入(信任边界):逐条严格校验,错误统一 `E_CONFIG{reason:'judge_script'}`(M-JUDGE-SCRIPT-KEYS)。 */
export function parseJudgeScript(v: unknown): JudgeScript {
  const P = 'model.fake.judge_script';
  if (!isObjJ(v) || Object.keys(v).some((k) => k !== 'rules' && k !== 'default'))
    throw badScript(P);
  const rules = v['rules'];
  if (!Array.isArray(rules)) throw badScript(`${P}.rules`);
  const dflt = v['default'];
  if (dflt !== undefined && (typeof dflt !== 'string' || !VERDICT_SET.includes(dflt)))
    throw badScript(`${P}.default`);
  const out: JudgeScript['rules'] = [];
  (rules as unknown[]).forEach((r, i) => {
    const rp = `${P}.rules[${i}]`;
    if (
      !isObjJ(r) ||
      Object.keys(r).some(
        (k) =>
          !['quote_contains', 'statement_contains', 'catch_all', 'verdicts', 'fail'].includes(k),
      )
    )
      throw badScript(rp);
    for (const k of ['quote_contains', 'statement_contains'] as const)
      if (r[k] !== undefined && (typeof r[k] !== 'string' || r[k] === ''))
        throw badScript(`${rp}.${k}`);
    const hasMatch = r['quote_contains'] !== undefined || r['statement_contains'] !== undefined;
    if (r['catch_all'] !== undefined && r['catch_all'] !== true) throw badScript(`${rp}.catch_all`);
    if (r['catch_all'] === true) {
      if (hasMatch || i !== rules.length - 1) throw badScript(`${rp}.catch_all`);
    } else if (!hasMatch) throw badScript(rp);
    const hasV = r['verdicts'] !== undefined;
    const hasF = r['fail'] !== undefined;
    if (hasV === hasF) throw badScript(rp); // 恰好一个
    if (hasV) {
      const vd = r['verdicts'];
      if (!isObjJ(vd)) throw badScript(`${rp}.verdicts`);
      for (const [k, x] of Object.entries(vd))
        if (!Object.hasOwn(FIELD_SET, k) || typeof x !== 'string' || !VERDICT_SET.includes(x))
          throw badScript(`${rp}.verdicts`);
    }
    if (hasF && (typeof r['fail'] !== 'string' || !FAIL_SET.includes(r['fail'])))
      throw badScript(`${rp}.fail`);
    out.push(r as JudgeScript['rules'][number]);
  });
  return { rules: out, ...(dflt !== undefined ? { default: dflt as Verdict } : {}) };
}

/** 确定性、无时钟、无随机。strict=true 时规则不覆盖全部请求字段即抛 E_JUDGE_INCOMPLETE(不比真判定器宽松)。 */
export class FakeSupportJudge implements SupportJudge {
  private readonly dflt: Verdict;
  constructor(
    private readonly opts: {
      rules: FakeJudgeRule[];
      default?: Verdict;
      strict?: boolean;
      /** 命中规则却缺字段时补的判定(缺省 = default;脚本来源的判定器用 unsupported,fail-closed)。 */
      missingInRule?: Verdict;
    } = {
      rules: [],
    },
  ) {
    this.dflt = opts.default ?? 'supported';
  }
  async judge(req: JudgeRequest): Promise<JudgeResult> {
    const keys = Object.keys(req.fields) as FieldName[];
    for (const r of this.opts.rules) {
      if (!r.match(req)) continue;
      if ('fail' in r) return { kind: 'failed', cause: r.fail };
      const verdicts: Partial<Record<FieldName, Verdict>> = {};
      for (const k of keys) {
        const v = r.verdicts[k];
        if (v === undefined) {
          if (this.opts.strict) throw new KwError('E_JUDGE_INCOMPLETE', { field: k });
          verdicts[k] = this.opts.missingInRule ?? this.dflt;
        } else verdicts[k] = v;
      }
      return { kind: 'ok', verdicts };
    }
    const verdicts: Partial<Record<FieldName, Verdict>> = {};
    for (const k of keys) verdicts[k] = this.dflt;
    return { kind: 'ok', verdicts };
  }
}

export function judgeFromScript(script: JudgeScript): FakeSupportJudge {
  const rules: FakeJudgeRule[] = script.rules.map((r) => {
    const match = (req: JudgeRequest): boolean =>
      r.catch_all === true ||
      ((r.quote_contains === undefined || req.quote.includes(r.quote_contains)) &&
        (r.statement_contains === undefined ||
          (req.fields.statement ?? '').includes(r.statement_contains)));
    if (r.fail !== undefined) return { match, fail: r.fail };
    return { match, verdicts: r.verdicts ?? {} };
  });
  return new FakeSupportJudge({
    rules,
    missingInRule: 'unsupported', // §5.4:命中规则缺字段不得补成 supported(KW1h #3)
    ...(script.default !== undefined ? { default: script.default } : {}),
  });
}
