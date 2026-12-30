import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createAuthenticator } from '../../src/evidence/auth.js';
import type { BoundEvidence } from '../../src/evidence/bind.js';
import { issue } from '../../src/evidence/issue.js';
import { guardStated } from '../../src/evidence/stated.js';
import type { IssueOutcome } from '../../src/evidence/issue.js';
import type {
  FieldName,
  JudgeRequest,
  JudgeResult,
  SupportJudge,
  Verdict,
} from '../../src/ports/types.js';
import { canonicalJson } from '../../src/util/hash.js';
import { baselineIssue } from '../helpers/issue-baseline.js';
import { holds } from '../helpers/prop.js';
import { boundIn, statedCtx } from '../helpers/stated-env.js';

/** KW5-CUR C2 的两条属性(CONTRACT §24):严格来源的签发等价;往窗口里加可疑内容只减不增。 */

const auth = createAuthenticator(new Uint8Array(32).fill(7));
const judgeOf = (res: JudgeResult): { judge: SupportJudge; calls: JudgeRequest[] } => {
  const calls: JudgeRequest[] = [];
  return {
    calls,
    judge: {
      judge: (r) => {
        calls.push(r);
        return Promise.resolve(res);
      },
    },
  };
};
const ALL_OK: JudgeResult = {
  kind: 'ok',
  verdicts: {
    entity: 'supported',
    attribute: 'supported',
    statement: 'supported',
    value: 'supported',
    effective: 'supported',
    effective_date: 'supported',
    scope: 'supported',
    supersedes_target: 'supported',
  },
};

describe('PC2 explicit 来源:签发结果与引入本功能之前的函数一致', () => {
  const piece = fc.constantFrom(
    '并发上限为 24 个',
    '不',
    '草案',
    '此前',
    '拟',
    'not ',
    'draft ',
    'may ',
    'alpha ',
    '自 2027-01-01 起',
    '。',
    '\n',
  );
  const prose = fc
    .array(fc.oneof({ weight: 4, arbitrary: piece }, fc.string({ maxLength: 6 })), {
      minLength: 1,
      maxLength: 5,
    })
    .map((a) => a.join(''));
  const verdict = fc.constantFrom<Verdict>(
    'supported',
    'supported',
    'supported',
    'partial',
    'unsupported',
  );
  const result: fc.Arbitrary<JudgeResult> = fc.oneof(
    {
      weight: 8,
      arbitrary: fc
        .record({
          entity: verdict,
          attribute: verdict,
          statement: verdict,
          value: verdict,
          effective: verdict,
          effective_date: verdict,
          scope: verdict,
          supersedes_target: verdict,
        } satisfies Record<FieldName, fc.Arbitrary<Verdict>>)
        .map((verdicts) => ({ kind: 'ok' as const, verdicts })),
    },
    {
      weight: 1,
      arbitrary: fc
        .constantFrom('retryable', 'policy_refusal', 'protocol_error', 'usage_unknown')
        .map((cause) => ({ kind: 'failed' as const, cause })),
    },
  );
  const bound: fc.Arbitrary<BoundEvidence> = fc
    .record({
      quote: prose,
      statement: prose,
      value: prose,
      scope: fc.constantFrom('', 'gray', 'prod'),
      source_scope: fc.constantFrom('', 'prod'),
      scope_claimed: fc.boolean(),
      effective_claimed: fc.boolean(),
      date: fc.constantFrom(undefined, '2026-01-05', '2027-01-01'),
      authority: fc.integer({ min: 0, max: 100 }),
      edge: fc.boolean(),
      edgeRejected: fc.boolean(),
    })
    .map((r) => {
      const base = boundIn(`${r.quote}|`, `${r.quote}|`, r.value);
      return {
        ...base,
        quote: r.quote,
        statement: r.statement,
        scope: r.scope,
        source_scope: r.source_scope,
        scope_claimed: r.scope_claimed,
        effective_claimed: r.effective_claimed,
        ...(r.date !== undefined ? { effective_date: r.date } : {}),
        authority: r.authority,
        ...(r.edge
          ? {
              supersedes: {
                target_value: 'old',
                target_value_norm: 'old',
                evidence: base.evidence,
                quote: r.quote,
              },
            }
          : {}),
        supersede_edge_rejected: r.edgeRejected,
      };
    });

  it('任意候选与判定:结果、记录字节(含签名)、判定请求都相同', async () => {
    const seen: Record<string, number> = {};
    await holds(
      fc.asyncProperty(bound, result, fc.constantFrom('zh', 'en'), async (b, res, language) => {
        const a = judgeOf(res);
        const z = judgeOf(res);
        const now = await issue(b, { judge: a.judge, auth, language, project: 'demo' });
        const was = await baselineIssue(b, { judge: z.judge, auth, language, project: 'demo' });
        // MUTATION-ANCHOR: M-CUR-EXPLICIT-BYTES
        expect(canonicalJson(now)).toBe(canonicalJson(was));
        expect(a.calls).toEqual(z.calls);
        const k =
          now.kind === 'issued'
            ? `issued.${now.record.hedged}`
            : now.kind === 'gap'
              ? `gap.${now.hint?.reason ?? now.code}`
              : now.kind;
        seen[k] = (seen[k] ?? 0) + 1;
      }),
      { numRuns: 600, seed: 20261229 },
    );
    for (const k of [
      'issued.true',
      'issued.false',
      'gap.entity_or_attribute',
      'gap.statement_or_value',
      'judge_failed',
    ])
      expect(seen[k] ?? 0, k).toBeGreaterThan(20);
  });
});

describe('PC4 往窗口里加草案 / 否定 / 存疑日期:只会减少提升', () => {
  const VALUE = '24';
  const DRAFTS = ['草案', '拟', '计划', '待确认', '可能', 'draft', 'planned', 'TBD'];
  const NEGS = ['不', '未', '并非', '无', 'not', 'never', '不再'];
  const DATES = ['2031-01-01', '3 月起', '2026-02-30', '下季度', 'next month', '2026-05'];
  type Ins = {
    where: 'heading' | 'prev' | 'own';
    gap: number;
    kind: 'draft' | 'neg' | 'date';
    text: string;
  };
  /** 干净片段;插入只发生在片段间隙,不切开词语,也不引入空行与标题(那会改变哪段统领哪段)。 */
  const CLEAN = {
    heading: ['检索服务', '取值一览', 'Limits'],
    prev: ['表格按服务排列。', '缓存由平台组维护。', 'The service reads the table.'],
    lead: ['', '检索服务的', '平台组确认,', '首段。检索的'],
    tail: ['。', '', '。由平台组维护。', ',由平台组设定。'],
  };
  const token = fc.oneof(
    fc.record({ kind: fc.constant('draft' as const), text: fc.constantFrom(...DRAFTS) }),
    fc.record({ kind: fc.constant('neg' as const), text: fc.constantFrom(...NEGS) }),
    fc.record({ kind: fc.constant('date' as const), text: fc.constantFrom(...DATES) }),
  );
  const ins: fc.Arbitrary<Ins> = fc
    .tuple(
      fc.constantFrom('heading', 'prev', 'own', 'own', 'own'),
      fc.nat({ max: 5 }),
      token,
      fc.boolean(),
    )
    .map(([where, gap, t, sentence]) => ({
      where: where as Ins['where'],
      // 整句形式的否定只放在本段最前:插在句子中间会把原句切断,那是改变结构,不是往窗口里加内容
      gap: sentence && t.kind === 'neg' ? 0 : gap,
      kind: t.kind,
      text: sentence && where !== 'heading' ? `${t.text}。` : ` ${t.text} `,
    }));
  const base = fc.record({
    heading: fc.constantFrom(...CLEAN.heading),
    prev: fc.subarray(CLEAN.prev, { minLength: 1 }),
    lead: fc.constantFrom(...CLEAN.lead),
    tail: fc.constantFrom(...CLEAN.tail),
    claimed: fc.boolean(),
  });
  type Base = typeof base extends fc.Arbitrary<infer T> ? T : never;

  /** 按片段拼文档;同一间隙里,后加的整句排在先加的前面(见上)。引文从「并发上限为」取到「个」。 */
  function render(b: Base, list: readonly Ins[]): { text: string; quote: string } {
    const put = (where: Ins['where'], parts: readonly string[]): string[] =>
      Array.from({ length: parts.length + 1 }, (_x, g) => {
        const here = list
          .filter((i) => i.where === where && Math.min(i.gap, parts.length) === g)
          .map((i) => i.text)
          .reverse()
          .join('');
        return here + (parts[g] ?? '');
      });
    const own = put('own', [b.lead, '并发上限为', ` ${VALUE}`, ' 个', b.tail]);
    const heading = put('heading', [b.heading]).join('');
    // 引文以片段为界:起点是「并发上限为」本身,不含它前面的插入
    const lead = own[1]?.slice(0, own[1].length - '并发上限为'.length) ?? '';
    const quote = `并发上限为${own[2] ?? ''}${own[3] ?? ''}`;
    const text = `# ${heading}\n\n${put('prev', b.prev).join('')}\n\n${own[0] ?? ''}${lead}${quote}${own[4] ?? ''}${own[5] ?? ''}\n`;
    return { text, quote };
  }
  async function promoted(b: Base, list: readonly Ins[], language: 'zh' | 'en' = 'zh') {
    const { text, quote } = render(b, list);
    const o: IssueOutcome = await issue(
      boundIn(text, quote, VALUE, { effective_claimed: b.claimed }),
      {
        judge: judgeOf(ALL_OK).judge,
        auth,
        language,
        project: 'demo',
        stated: statedCtx(text),
      },
    );
    const yes = o.kind === 'issued' && o.record.stated_current === true;
    // 不提升的每条结果都带阻断信息,且两条现行入口都关
    if (!yes) {
      const blocks =
        o.kind === 'issued' ? o.record.stated_blocks : (o.holds ?? []).flatMap((h) => h.blocks);
      expect(blocks ?? []).toContain('other_value');
      if (o.kind === 'issued') expect(o.record.has_effective_statement).toBe(false);
    }
    return yes;
  }

  it('任意位置、任意数量:提升结果只能不变或变成不提升', async () => {
    const seen = { kept: 0, never: 0, draft: 0, neg: 0, date: 0, clause: 0 };
    await holds(
      fc.asyncProperty(
        base,
        fc.array(ins, { maxLength: 1 }),
        fc.array(ins, { minLength: 1, maxLength: 3 }),
        fc.constantFrom('zh', 'en'),
        async (b, first, more, language) => {
          const before = await promoted(b, first, language);
          const after = await promoted(b, [...first, ...more], language);
          if (after) expect(before).toBe(true);
          // 草案与存疑日期:加在窗口任何一处都致拒
          if (more.some((i) => i.kind !== 'neg')) expect(after).toBe(false);
          // 值所在分句(片段间隙 1 到 4)里加否定:必不提升
          if (more.some((i) => i.kind === 'neg' && i.where === 'own' && i.gap >= 1 && i.gap <= 4)) {
            // MUTATION-ANCHOR: M-CURN-OWN-CLAUSE
            expect(after).toBe(false);
            if (before && more.every((i) => i.kind === 'neg')) seen.clause++;
          }
          if (before && after) seen.kept++;
          if (!before) seen.never++;
          // 只在单一信号时计数:混着加证明不了每类护栏各自有效
          const kinds = [...new Set(more.map((i) => i.kind))];
          if (before && !after && kinds.length === 1) seen[kinds[0] as Ins['kind']]++;
        },
      ),
      { numRuns: 1500, seed: 20261230 },
    );
    for (const [k, n] of Object.entries(seen)) expect(n, k).toBeGreaterThan(10);
  });
  it('干净的窗口都能提升(否则上面的属性是空的)', async () => {
    await holds(
      fc.asyncProperty(base, async (b) => {
        expect(await promoted(b, [])).toBe(true);
      }),
      { numRuns: 100, seed: 20261231 },
    );
  });
});

describe('PC4 统领文字:加否定效力词必不提升,加说别的事的否定分句不受影响(契约 §28)', () => {
  const EFFECTS = [
    ...['不支持', '不可用', '不允许', '不再', '无效', '禁止', '勿用', '未经确认'],
    ...['unsupported', 'invalid', 'not supported', 'do not use'],
  ];
  const NEUTRAL = [',无通配写法', ',没有浮动写法', '(不用类型检查)', ', no wildcards'];
  const HEADING = ['取值', '一览'];
  const LEAD = ['组件清单如下', ',均为固定版本', ':'];
  const place = fc.record({
    where: fc.constantFrom('heading' as const, 'lead' as const, 'header' as const),
    gap: fc.nat({ max: 3 }),
    table: fc.boolean(),
  });
  type Place = typeof place extends fc.Arbitrary<infer T> ? T : never;
  function hitsWith(p: Place, extra: string): string[] {
    const put = (where: Place['where'], parts: readonly string[], max: number): string =>
      parts
        .concat('')
        .map((x, g) => (p.where === where && Math.min(p.gap, max) === g ? extra : '') + x)
        .join('');
    // 说别的事的分句只能接在完整的片段后面,效力词可以在任何间隙
    const body = p.table
      ? `| ${put('header', ['组件'], 1)} | 上限 |\n| --- | --- |\n| 检索 | 24 |`
      : '- 并发上限为 24';
    const text = `# 检索\n\n甲。\n\n## ${put('heading', HEADING, 2)}\n\n${put('lead', LEAD, 3)}\n\n${body}\n`;
    const quote = p.table ? '| 检索 | 24 |' : '并发上限为 24';
    return [...guardStated(boundIn(text, quote, '24'), statedCtx(text)).hits];
  }
  const applies = (p: Place): boolean => p.where !== 'header' || p.table;
  it('效力词:任意位置都拦', async () => {
    const seen: Record<string, number> = {};
    await holds(
      fc.asyncProperty(place.filter(applies), fc.constantFrom(...EFFECTS), async (p, w) => {
        // MUTATION-ANCHOR: M-CURN-GOVERNING
        expect(hitsWith(p, ` ${w} `)).toContain('negation_unclear');
        seen[p.where] = (seen[p.where] ?? 0) + 1;
        return Promise.resolve();
      }),
      { numRuns: 400, seed: 20261232 },
    );
    for (const k of ['heading', 'lead', 'header']) expect(seen[k] ?? 0, k).toBeGreaterThan(40);
  });
  it('说别的事的否定分句:照常提升', async () => {
    await holds(
      fc.asyncProperty(place.filter(applies), fc.constantFrom(...NEUTRAL), async (p, w) => {
        const gap = { heading: 2, lead: p.gap % 2 === 0 ? 1 : 2, header: 1 }[p.where];
        expect(hitsWith({ ...p, gap }, w)).toEqual([]);
        return Promise.resolve();
      }),
      { numRuns: 200, seed: 20261233 },
    );
  });
  it('效力词被括注拆开:照样拦', async () => {
    const SPLIT = [
      ...[
        ['不', '支持'],
        ['无法', '采用'],
        ['未', '批准'],
        ['不会', '采用'],
      ],
      ...[
        ['do not', 'use'],
        ['is not', 'supported'],
        ['must never', 'be used'],
      ],
    ] as Array<[string, string]>;
    const ASIDE = ['(任何情况)', '（甲(乙)丙）', ' (under any circumstances) ', '(甲)(乙)'];
    await holds(
      fc.asyncProperty(
        place.filter(applies),
        fc.constantFrom(...SPLIT),
        fc.constantFrom(...ASIDE),
        async (p, [a, b], aside) => {
          // MUTATION-ANCHOR: M-CURN-ASIDE
          expect(hitsWith(p, ` ${a}${aside}${b} `)).toContain('negation_unclear');
          return Promise.resolve();
        },
      ),
      { numRuns: 400, seed: 20261234 },
    );
  });
  it('「不…的」接名词:值的统称必拦,别的名词不受影响', async () => {
    const PRED = ['不合格', '未核实', '不支持', '无效', '未授权'];
    const OTHER = ['归档文件', '工单', '访客'];
    const VALUE = ['值', '取值', '参数', '配置', '版本', '选项', '写法', '用法', '做法', '方案'];
    const at = fc.record({
      pred: fc.constantFrom(...PRED),
      noun: fc.constantFrom(...OTHER, ...VALUE),
      where: fc.constantFrom('heading' as const, 'lead' as const),
    });
    await holds(
      fc.asyncProperty(at, async ({ pred, noun, where }) => {
        // MUTATION-ANCHOR: M-CURN-VALUE-NOUN
        const extra = where === 'heading' ? `、${pred}的${noun}` : `,另有${pred}的${noun}`;
        const hits = hitsWith({ where, gap: 2, table: false }, extra);
        expect(hits).toEqual(VALUE.includes(noun) ? ['negation_unclear'] : []);
        return Promise.resolve();
      }),
      { numRuns: 400, seed: 20261235 },
    );
  });
});
