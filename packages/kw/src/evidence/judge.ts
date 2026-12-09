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
    verdicts?: Partial<Record<FieldName, Verdict>>;
    fail?: JudgeFailure;
  }>;
  default?: Verdict;
};

/** 确定性、无时钟、无随机。strict=true 时规则不覆盖全部请求字段即抛 E_JUDGE_INCOMPLETE(不比真判定器宽松)。 */
export class FakeSupportJudge implements SupportJudge {
  private readonly dflt: Verdict;
  constructor(
    private readonly opts: { rules: FakeJudgeRule[]; default?: Verdict; strict?: boolean } = {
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
          verdicts[k] = this.dflt;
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
      (r.quote_contains === undefined || req.quote.includes(r.quote_contains)) &&
      (r.statement_contains === undefined ||
        (req.fields.statement ?? '').includes(r.statement_contains));
    if (r.fail !== undefined) return { match, fail: r.fail };
    return { match, verdicts: r.verdicts ?? {} };
  });
  return new FakeSupportJudge({
    rules,
    ...(script.default !== undefined ? { default: script.default } : {}),
  });
}
