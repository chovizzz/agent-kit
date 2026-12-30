import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeSupportJudge } from '../../src/evidence/judge.js';
import { factIdOf } from '../../src/evidence/issue.js';
import { guardStated, markOf, markStated, STATED_REJECTS } from '../../src/evidence/stated.js';
import type { VerifyOutcome } from '../../src/evidence/verifier.js';
import { createMerger, MERGER_RULES_VERSION } from '../../src/merge/merger.js';
import type {
  Candidate,
  FieldName,
  JudgeRequest,
  SourceCurrency,
  StatedBlock,
  StatedReject,
  SupportJudge,
  Verdict,
} from '../../src/ports/types.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { buildPipe, issuedRecord } from '../helpers/pipe.js';
import type { Pipe } from '../helpers/pipe.js';
import { boundIn, statedCtx } from '../helpers/stated-env.js';
import { SNAP_DATE } from '../helpers/world.js';

/** KW5-CUR C2(CONTRACT §24):`stated` 来源的提升条件、拒绝标记、阻断提示。夹具全部自造。 */

type Over = Partial<Candidate>;
type Run = { p: Pipe; o: VerifyOutcome; calls: JudgeRequest[] };
async function run(
  text: string,
  quote: string,
  value: string,
  o: {
    over?: Over;
    currency?: SourceCurrency;
    verdicts?: Partial<Record<FieldName, Verdict>>;
    judge?: SupportJudge;
    format?: 'markdown' | 'text';
    sourceScope?: string;
  } = {},
): Promise<Run> {
  const calls: JudgeRequest[] = [];
  const inner =
    o.judge ?? new FakeSupportJudge({ rules: [{ match: () => true, verdicts: o.verdicts ?? {} }] });
  const judge: SupportJudge = {
    judge: (req) => {
      calls.push(req);
      return inner.judge(req);
    },
  };
  const p = await buildPipe(
    (w) => {
      w.addSource('docs', '/c/docs', {
        authority: 90,
        currency: o.currency ?? 'stated',
        format: o.format ?? 'markdown',
        ...(o.sourceScope !== undefined
          ? { scope: { kind: 'fixed' as const, value: o.sourceScope } }
          : {}),
      });
      w.mem.writeFile('/c/docs/a.md', text);
    },
    { judge },
  );
  const chunk = p.chunks.find((c) => c.text.includes(quote));
  if (chunk === undefined) throw new Error(`no chunk contains: ${quote}`);
  return { p, o: await p.verify(chunk, { quote, value, ...o.over }), calls };
}

const LINE = '并发上限为 24 个';
const OTHER: readonly StatedBlock[] = ['other_value'];
const SAME: readonly StatedBlock[] = ['other_value', 'same_value'];
const LATER: readonly StatedBlock[] = ['other_value', 'future'];
/** 来源规则为 `none` 时的作用域。 */
const NONE = '*';
const NEW_KEYS = ['stated_current', 'stated_reject', 'stated_blocks'];
const factOf = (scope: string): string => factIdOf('demo', 'task', 'k:alpha', 'status', scope);

describe('能提升的陈述', () => {
  it.each<[string, string, string, string]>([
    ['普通陈述', `# 检索\n\n${LINE}。\n`, LINE, '24'],
    ['写全且不晚于快照日的日期', `# 检索\n\n自 2026-03-01 起${LINE}。\n`, LINE, '24'],
    ['值自身含否定字', '# 检索\n\n错误码 7 表示磁盘未挂载。\n', '表示磁盘未挂载', '磁盘未挂载'],
    ['英文', '# Pool\n\nThe pool size is 64 connections.\n', 'pool size is 64', '64'],
    ['固定词里的否定字不算', `# 检索\n\n这一项非常关键,${LINE}。\n`, LINE, '24'],
    ['「模拟」不是拟议', `# 检索\n\n模拟环境的${LINE}。\n`, LINE, '24'],
    ['表格行', '# 检索\n\n| 服务 | 上限 |\n| --- | --- |\n| 检索 | 24 |\n', '| 检索 | 24 |', '24'],
    ['改动之后的值', '# 检索\n\n并发上限由 24 改为 32。\n', '由 24 改为 32', '32'],
    ['后面一段与前文无关', `# 检索\n\n${LINE}。\n\n归档的配置计划调整。\n`, LINE, '24'],
    ['「注册」不是注记', `# 检索\n\n${LINE}。\n\n注册新节点时计划灰度验证。\n`, LINE, '24'],
    ['「不断开发」不是否定', `# 检索\n\n平台组不断开发新能力,${LINE}。\n`, LINE, '24'],
    ['「不断增长」不是否定', `# 检索\n\n请求不断增长,${LINE}。\n`, LINE, '24'],
    // 契约 §28 之后,别的分句里的否定字不再起作用:上面三条要放进值所在分句才验得到固定词
    ['同一分句里的「非常」', `# 检索\n\n非常关键的${LINE}。\n`, LINE, '24'],
    ['同一分句里的「不断开发」', `# 检索\n\n平台组不断开发的服务${LINE}。\n`, LINE, '24'],
    ['同一分句里的「不断增长」', `# 检索\n\n请求不断增长的服务${LINE}。\n`, LINE, '24'],
    ['另一分句的「不断开」与值无关', `# 检索\n\n${LINE},不断开连接。\n`, LINE, '24'],
    ['文件头写明不是草案', `---\ndraft: false\n---\n# 检索\n\n${LINE}。\n`, LINE, '24'],
  ])('%s', async (_n, text, quote, value) => {
    const { o } = await run(text, quote, value);
    const r = issuedRecord(o);
    expect({ cur: r.stated_current, rej: r.stated_reject, hedged: r.hedged }).toEqual({
      cur: true,
      rej: undefined,
      hedged: false,
    });
    expect(r).not.toHaveProperty('stated_reject');
    expect(r).not.toHaveProperty('stated_blocks');
    expect(o).not.toHaveProperty('holds');
    expect(o).not.toHaveProperty('diag');
  });
  it('text 格式同样适用', async () => {
    const { o } = await run(`${LINE}。\n`, LINE, '24', { format: 'text' });
    expect(issuedRecord(o).stated_current).toBe(true);
  });
  it('同一条记录另有已核的明示生效语句:原效力保留', async () => {
    const { o } = await run(`# 检索\n\n${LINE}。\n`, LINE, '24', {
      over: { effective_claimed: true, effective_date: '2026-03-01' },
    });
    expect(issuedRecord(o)).toMatchObject({
      stated_current: true,
      has_effective_statement: true,
      claim: { effective_date: '2026-03-01' },
    });
  });
});

type Row = [string, string, string, string, StatedReject, readonly StatedBlock[]];
const ROWS: Row[] = [
  // MUTATION-ANCHOR: M-CUR-DRAFT-WINDOW
  ['前一单元写草案', `# 检索\n\n以下为草案。\n\n${LINE}。\n`, LINE, '24', 'draft', OTHER],
  ['同段后文写草案', `# 检索\n\n${LINE}。这一项仍在讨论中。\n`, LINE, '24', 'draft', OTHER],
  ['引文截到草案词之后', `# 检索\n\n拟将${LINE}。\n`, LINE, '24', 'draft', OTHER],
  [
    '标题路径写草案',
    `# 检索\n\n甲。\n\n## 拟议方案\n\n乙。\n\n${LINE}。\n`,
    LINE,
    '24',
    'draft',
    OTHER,
  ],
  [
    '列表的引导段写草案',
    `# 检索\n\n考虑中的取值:\n\n- 名称为检索\n- ${LINE}\n`,
    LINE,
    '24',
    'draft',
    OTHER,
  ],
  [
    '上级列表项写草案',
    `# 检索\n\n- 计划项\n  - 名称为检索\n  - ${LINE}\n`,
    LINE,
    '24',
    'draft',
    OTHER,
  ],
  [
    '表头写草案',
    '# 检索\n\n| 服务 | 计划上限 |\n| --- | --- |\n| 归档 | 12 |\n| 检索 | 24 |\n',
    '| 检索 | 24 |',
    '24',
    'draft',
    OTHER,
  ],
  ['强调符切开草案二字', `# 检索\n\n以下为草**案**。\n\n${LINE}。\n`, LINE, '24', 'draft', OTHER],
  // MUTATION-ANCHOR: M-CUR-HEAD-DRAFT
  [
    '文件头 status: proposed',
    `---\nstatus: proposed\n---\n# 检索\n\n甲。\n\n## 取值\n\n${LINE}。\n`,
    LINE,
    '24',
    'draft',
    OTHER,
  ],
  [
    '文件开头写征求意见稿',
    `# 检索\n\n状态:征求意见稿\n\n## 取值\n\n${LINE}。\n`,
    LINE,
    '24',
    'draft',
    OTHER,
  ],
  // MUTATION-ANCHOR: M-CUR-BOOLEAN
  ['布尔:已启用', '# 缓存\n\n结果缓存已启用。\n', '缓存已启用', '已启用', 'boolean', OTHER],
  [
    '布尔:not required',
    '# MFA\n\nMFA is not required.\n',
    'MFA is not required',
    'not required',
    'boolean',
    OTHER,
  ],
  [
    '比较符与数字隔空格',
    '# Pool\n\nThe pool size <= 5 connections.\n',
    'pool size <= 5',
    '5',
    'value_not_literal',
    OTHER,
  ],
  ['点分日期', `# 检索\n\n自 03.04.2031 起,${LINE}。\n`, LINE, '24', 'date', OTHER],
  ['布尔:是', '# 缓存\n\n是否缓存:是。\n', '是否缓存:是', '是', 'boolean', OTHER],
  ['布尔:true', '# Cache\n\nCaching is true.\n', 'Caching is true', 'true', 'boolean', OTHER],
  ['布尔:勾号', '# 缓存\n\n| 缓存 | \u2705 |\n', '| 缓存 | \u2705 |', '\u2705', 'boolean', OTHER],
  [
    '布尔:以否定字开头',
    '# 缓存\n\n缓存策略为不限制。\n',
    '策略为不限制',
    '不限制',
    'boolean',
    OTHER,
  ],
  // MUTATION-ANCHOR: M-CUR-VALUE-LITERAL
  [
    '值只见于更长的数',
    '# 检索\n\n并发上限为 15 个。\n',
    '上限为 15 个',
    '5',
    'value_not_literal',
    OTHER,
  ],
  ['小数', '# 检索\n\n权重取 5.5 分。\n', '权重取 5.5 分', '5', 'value_not_literal', OTHER],
  ['百分数', '# 检索\n\n采样占比为 5%。\n', '占比为 5%', '5', 'value_not_literal', OTHER],
  ['数量级', '# 检索\n\n容量为 5 万条。\n', '容量为 5 万条', '5', 'value_not_literal', OTHER],
  [
    '比较符号隔着空格',
    '# 检索\n\n并发上限 ≤ 5 个。\n',
    '上限 ≤ 5 个',
    '5',
    'value_not_literal',
    OTHER,
  ],
  ['比较符号', '# 检索\n\n并发上限≤5 个。\n', '上限≤5 个', '5', 'value_not_literal', OTHER],
  ['引文把长数截短', '# 检索\n\n并发上限为 15 个。\n', '5 个。\n', '5', 'value_not_literal', OTHER],
  ['推断值', '# 检索\n\n每组一对实例。\n', '每组一对实例', '2', 'value_not_literal', OTHER],
  // MUTATION-ANCHOR: M-CUR-STALE
  [
    '值所在分句写此前',
    '# 检索\n\n并发上限此前为 24 个。\n',
    '此前为 24 个',
    '24',
    'stale_value',
    SAME,
  ],
  [
    '改动之前的值',
    '# 检索\n\n并发上限由 24 改为 32。\n',
    '由 24 改为 32',
    '24',
    'stale_value',
    SAME,
  ],
  ['改动写在后一分句', `# 检索\n\n${LINE},后改为 32 个。\n`, LINE, '24', 'stale_value', SAME],
  [
    '英文 from',
    '# Pool\n\nThe limit rose, changed from 24 to 32.\n',
    'changed from 24 to 32',
    '24',
    'stale_value',
    SAME,
  ],
  [
    '重复出现,任一处是旧值',
    '# 检索\n\n此前为 24 个。复核后仍为 24 个。\n',
    '此前为 24 个。复核后仍为 24 个',
    '24',
    'stale_value',
    SAME,
  ],
  // MUTATION-ANCHOR: M-CUR-STALE-CONTEXT
  [
    '标题写旧版',
    `# 检索\n\n甲。\n\n## 旧版配置\n\n乙。\n\n${LINE}。\n`,
    LINE,
    '24',
    'stale_context',
    OTHER,
  ],
  ['弱旧值标记', `# 检索\n\n上线之前,${LINE}。\n`, LINE, '24', 'stale_context', OTHER],
  [
    '文件头 status: deprecated',
    `---\nstatus: deprecated\n---\n# 检索\n\n甲。\n\n## 取值\n\n${LINE}。\n`,
    LINE,
    '24',
    'stale_context',
    OTHER,
  ],
  ['改动写在下一句', `# 检索\n\n${LINE}。后改为 32 个。\n`, LINE, '24', 'stale_context', OTHER],
  [
    '英文缩写的句点不断句',
    '# Pool\n\nTimeout: 24 sec. changed to 32 sec.\n',
    'Timeout: 24 sec',
    '24',
    'stale_value',
    SAME,
  ],
  ['删除线', `# 检索\n\n~~当前${LINE}。~~\n`, LINE, '24', 'stale_context', OTHER],
  // MUTATION-ANCHOR: M-CUR-NEG-UNCLEAR
  ['同句别处有否定词', `# 检索\n\n${LINE},无人复核。\n`, LINE, '24', 'negation_unclear', OTHER],
  [
    '比较类写法',
    '# 检索\n\n并发上限不超过 24 个。\n',
    '不超过 24 个',
    '24',
    'negation_unclear',
    OTHER,
  ],
  [
    '引导段否定',
    `# 检索\n\n以下取值禁止采用:\n\n- 名称为检索\n- ${LINE}\n`,
    LINE,
    '24',
    'negation_unclear',
    OTHER,
  ],
  [
    '前一段驳斥',
    `# 检索\n\n以下说法不正确。\n\n${LINE}。\n`,
    LINE,
    '24',
    'negation_unclear',
    OTHER,
  ],
  ['单独成段的「禁止」', `# 检索\n\n禁止\n\n${LINE}。\n`, LINE, '24', 'negation_unclear', OTHER],
  // MUTATION-ANCHOR: M-CUR-HEAD-DATE
  [
    '文件头写明将来才生效',
    `---\neffective_from: 2026-07-01\n---\n# 检索\n\n甲。\n\n## 取值\n\n${LINE}。\n`,
    LINE,
    '24',
    'future',
    LATER,
  ],
  [
    '英文比较后置',
    '# Pool\n\nThe value 24 is not more than 30.\n',
    'value 24 is not more',
    '24',
    'negation_unclear',
    OTHER,
  ],
  [
    '引文多带一句,结论不变',
    `# 检索\n\n${LINE}。后改为 32 个。\n`,
    `${LINE}。后改为 32 个`,
    '24',
    'stale_context',
    OTHER,
  ],
  [
    '文件头的生效时间只有年份',
    `---\neffective_from: 2040\n---\n# 检索\n\n甲。\n\n## 取值\n\n${LINE}。\n`,
    LINE,
    '24',
    'date',
    OTHER,
  ],
  // MUTATION-ANCHOR: M-CUR-WINDOW-FUTURE
  ['原文写未来日期', `# 检索\n\n自 2026-07-01 起${LINE}。\n`, LINE, '24', 'future', LATER],
  [
    '英文未来日期',
    '# Pool\n\nFrom July 1, 2026 the pool size is 64.\n',
    'pool size is 64',
    '64',
    'future',
    LATER,
  ],
  // MUTATION-ANCHOR: M-CUR-DATE-DOUBT
  ['缺年缺日', `# 检索\n\n自 3 月起${LINE}。\n`, LINE, '24', 'date', OTHER],
  ['缺日', `# 检索\n\n自 2026-03 起${LINE}。\n`, LINE, '24', 'date', OTHER],
  ['相对时间', `# 检索\n\n从下季度开始${LINE}。\n`, LINE, '24', 'date', OTHER],
  // MUTATION-ANCHOR: M-CUR-HEAD-MAY
  [
    '生效行只写了 May 5',
    `---\neffective_from: May 5\n---\n# 检索\n\n${LINE}。\n`,
    LINE,
    '24',
    'date',
    OTHER,
  ],
  [
    '生效行的值在下一行',
    `---\neffective_from:\n  2031-01-01\n---\n# 检索\n\n${LINE}。\n`,
    LINE,
    '24',
    'future',
    LATER,
  ],
  [
    '开头写明上线日期',
    `# 检索\n\n上线日期:2031-01-01\n\n说明甲。\n\n说明乙。\n\n${LINE}。\n`,
    LINE,
    '24',
    'future',
    LATER,
  ],
  [
    '开头写明到期',
    `---\nvalid_until: 2031-01-01\n---\n# 检索\n\n${LINE}。\n`,
    LINE,
    '24',
    'stale_context',
    OTHER,
  ],
  // MUTATION-ANCHOR: M-CUR-TRAILING-NOTE
  // 用词避开文件开头的词表(夹具很短,全文都算开头):只有后注进了窗口才会命中
  ['段落后面的注', `# 检索\n\n${LINE}。\n\n注:以上仍在计划中。\n`, LINE, '24', 'draft', OTHER],
  [
    '隔着其余各行的表后注',
    '# 检索\n\n| 服务 | 上限 |\n| --- | --- |\n| 检索 | 24 |\n| 归档 | 8 |\n\nNote: formerly shared.\n',
    '| 检索 | 24 |',
    '24',
    'stale_context',
    OTHER,
  ],
  [
    '下级列表项里的注',
    `# 检索\n\n- ${LINE}\n  - 备注:可能调整\n- 其他\n`,
    LINE,
    '24',
    'draft',
    OTHER,
  ],
  [
    '列表之后回指前文',
    `# 检索\n\n- ${LINE}\n- 其他\n\n以上配置自 2031-01-01 起执行。\n`,
    LINE,
    '24',
    'future',
    LATER,
  ],
  // MUTATION-ANCHOR: M-CUR-GOVERNING-LABEL
  [
    '标签句前面的禁止',
    `# 检索\n\n禁止使用下列参数。详情如下:\n\n- ${LINE}\n`,
    LINE,
    '24',
    'negation_unclear',
    OTHER,
  ],
  [
    '较长的英文标签句',
    `# 检索\n\nDo not use these values. See the following table below:\n\n- ${LINE}\n`,
    LINE,
    '24',
    'negation_unclear',
    OTHER,
  ],
  [
    '标签句前面的英文否定',
    `# 检索\n\nDo not use the following. Details:\n\n${LINE}。\n`,
    LINE,
    '24',
    'negation_unclear',
    OTHER,
  ],
  ['「不断开」是否定', `# 检索\n\n${LINE}且不断开连接。\n`, LINE, '24', 'negation_unclear', OTHER],
  ['不存在的日期', `# 检索\n\n自 2026-02-30 起${LINE}。\n`, LINE, '24', 'date', OTHER],
  ['次序不明', `# 检索\n\n自 03/04/2026 起${LINE}。\n`, LINE, '24', 'date', OTHER],
];

describe('不提升:原因与阻断效果', () => {
  it.each(ROWS)('%s', async (_n, text, quote, value, reason, blocks) => {
    // 候选同时自报已生效且判定支持:两条现行入口必须一起关
    const { p, o } = await run(text, quote, value, { over: { effective_claimed: true } });
    expect(o.kind).toBe('issued');
    const r = issuedRecord(o);
    expect({ reject: r.stated_reject, blocks: r.stated_blocks }).toEqual({
      reject: reason,
      blocks,
    });
    expect(r).not.toHaveProperty('stated_current');
    // MUTATION-ANCHOR: M-CUR-BOTH-GATES
    expect(r.has_effective_statement).toBe(false);
    expect(r.hedged).toBe(reason === 'draft');
    expect(o.kind === 'issued' ? o.diag : []).toEqual(['stated_reject', `stated_reject.${reason}`]);
    expect(p.auth.verify(r)).toBe(true);
    const facts = createMerger(p.auth).merge({
      records: [r],
      lost: new Map(),
      hints: [],
      holds: [],
      snapshot_date: SNAP_DATE,
      rules_version: MERGER_RULES_VERSION,
      project: 'demo',
    }).facts;
    expect(facts.flatMap((f) => f.rows.map((x) => x.status))).toEqual(['unconfirmed']);
  });
  it('每个原因都有夹具,或在下面单独覆盖', () => {
    const covered = new Set<StatedReject>([...ROWS.map((r) => r[4]), 'scope', 'claim', 'window']);
    expect(STATED_REJECTS.filter((r) => !covered.has(r))).toEqual([]);
  });

  it('自带作用域:逐字在原文里、判定也支持,仍不提升;来源作用域那个键上留提示', async () => {
    const { o } = await run(`# 检索\n\n灰度环境的${LINE}。\n`, LINE, '24', {
      over: { scope: '灰度环境', effective_date: '2020-01-01' },
    });
    // MUTATION-ANCHOR: M-CUR-SCOPE-LITERAL
    expect(issuedRecord(o)).toMatchObject({
      stated_reject: 'scope',
      stated_blocks: OTHER,
      claim: { scope: '灰度环境' },
    });
    // MUTATION-ANCHOR: M-CUR-HOLD-SCOPES
    expect(o.kind === 'issued' ? o.holds : []).toEqual([
      { fact_id: factOf(NONE), authority: 90, value_norm: '24', reason: 'scope', blocks: OTHER },
    ]);
  });
  it('来源自己有作用域:三条路径的提示都落在它的键上,不落在缺省键上', async () => {
    const line = `# 检索\n\n${LINE}。\n`;
    const o = { over: { scope: 'gray' }, sourceScope: 'production' };
    const issued = (await run(line, LINE, '24', o)).o;
    expect(issued.kind === 'issued' ? issued.holds?.map((h) => h.fact_id) : []).toEqual([
      factOf('production'),
    ]);
    const both = [factOf('gray'), factOf('production')];
    const neg = (await run('# 检索\n\n上限不是 24 个。\n', '上限不是 24 个', '24', o)).o;
    expect(neg.kind === 'gap' ? neg.holds?.map((h) => h.fact_id) : []).toEqual(both);
    const no = (await run(line, LINE, '24', { ...o, verdicts: { value: 'partial' } })).o;
    expect(no.kind === 'gap' ? no.holds?.map((h) => h.fact_id) : []).toEqual(both);
  });
  it('草案与未来日期同时命中:主原因是 future,hedged 仍为 true', async () => {
    const { o } = await run(`# 检索\n\n草案:自 2026-07-01 起,${LINE}。\n`, LINE, '24', {
      over: { effective_claimed: true },
    });
    expect(issuedRecord(o)).toMatchObject({
      hedged: true,
      stated_reject: 'future',
      stated_blocks: LATER,
      has_effective_statement: false,
    });
  });
  it('自带作用域不受支持:记录落在来源作用域,提示留在自带的那个键上', async () => {
    for (const scope of ['partial', 'unsupported'] as const) {
      const { o } = await run(`# 检索\n\n${LINE}。\n`, LINE, '24', {
        over: { scope: 'gray' },
        verdicts: { scope },
      });
      expect(issuedRecord(o)).toMatchObject({ stated_reject: 'scope', claim: { scope: NONE } });
      expect(o.kind === 'issued' ? o.holds?.map((h) => h.fact_id) : []).toEqual([factOf('gray')]);
    }
  });
  it('候选日期:不受支持 -> date;受支持但晚于快照日 -> future', async () => {
    const text = `# 检索\n\n${LINE}。\n`;
    const over = { effective_date: '2026-03-01', effective_claimed: true };
    // MUTATION-ANCHOR: M-CUR-DATE-CLAIM
    for (const v of ['partial', 'unsupported'] as const)
      expect(
        issuedRecord((await run(text, LINE, '24', { over, verdicts: { effective_date: v } })).o),
      ).toMatchObject({
        stated_reject: 'date',
        stated_blocks: OTHER,
        has_effective_statement: false,
      });
    const late = { ...over, effective_date: '2026-06-02' };
    expect(issuedRecord((await run(text, LINE, '24', { over: late })).o)).toMatchObject({
      stated_reject: 'future',
      stated_blocks: LATER,
    });
    const today = { ...over, effective_date: SNAP_DATE };
    expect(issuedRecord((await run(text, LINE, '24', { over: today })).o).stated_current).toBe(
      true,
    );
  });
  it('自报已生效而判定不支持 -> claim;没有自报 -> 不受影响', async () => {
    const text = `# 检索\n\n${LINE}。\n`;
    const verdicts = { effective: 'unsupported' } as const;
    // MUTATION-ANCHOR: M-CUR-EFFECTIVE-CLAIM
    for (const v of [verdicts, { effective: 'partial' } as const])
      expect(
        issuedRecord(
          (await run(text, LINE, '24', { over: { effective_claimed: true }, verdicts: v })).o,
        ),
      ).toMatchObject({ stated_reject: 'claim', stated_blocks: OTHER });
    expect(issuedRecord((await run(text, LINE, '24', { verdicts })).o).stated_current).toBe(true);
  });
  it('同时命中未来日期与旧值:主原因只有一个,阻断效果全部带出', async () => {
    const { o } = await run(
      '# 检索\n\n此前并发上限为 24 个,自 2026-07-01 起停止。\n',
      '并发上限为 24 个',
      '24',
    );
    // MUTATION-ANCHOR: M-CUR-BLOCKS-ALL
    expect(issuedRecord(o)).toMatchObject({
      stated_reject: 'future',
      stated_blocks: ['other_value', 'same_value', 'future'],
    });
  });
  it('任意原因组合:都带 other_value,无重复,顺序固定;空集合才是提升', () => {
    expect(markOf(new Set())).toEqual({ stated_current: true });
    // MUTATION-ANCHOR: M-CUR-REJECT-ORDER(换顺序 -> 诊断主原因与契约 §24 第 11 条的表不符)
    const order: readonly StatedReject[] = [
      'future',
      'stale_value',
      'draft',
      'boolean',
      'value_not_literal',
      'negation_unclear',
      'stale_context',
      'scope',
      'date',
      'claim',
      'window',
    ];
    expect(STATED_REJECTS).toEqual(order);
    for (let bits = 1; bits < 1 << STATED_REJECTS.length; bits++) {
      const hits = new Set(STATED_REJECTS.filter((_r, i) => (bits >> i) & 1));
      const want = [
        'other_value',
        ...(hits.has('stale_value') ? ['same_value'] : []),
        ...(hits.has('future') ? ['future'] : []),
      ];
      const m = markOf(hits);
      const reason = order.find((r) => hits.has(r));
      if (
        !('stated_reject' in m) ||
        m.stated_reject !== reason ||
        m.stated_blocks.join() !== want.join()
      )
        expect.fail(`bits=${bits}: ${JSON.stringify(m)}`);
    }
  });
  it('结论与模型写的 statement 无关', async () => {
    const text = `# 检索\n\n${LINE}。\n`;
    // MUTATION-ANCHOR: M-CUR-NO-STATEMENT
    for (const statement of ['草案:可能未定', 'not planned', '检索并发上限是 24']) {
      const r = issuedRecord((await run(text, LINE, '24', { over: { statement } })).o);
      expect({ c: r.stated_current, h: r.hedged }, statement).toEqual({ c: true, h: false });
    }
  });
});

describe('取不到窗口', () => {
  const text = '# 检索\n\n草案:此前并发上限为 24 个,自 2026-07-01 起调整。\n';
  const quote = '草案:此前并发上限为 24 个,自 2026-07-01 起调整';
  const ALL = { effective: 'supported' } as const;
  it('没有索引:不提升,引文本身能看出的阻断照样带出', () => {
    const b = boundIn(text, quote, '24');
    const g = guardStated(b, { index: null, snapshot_date: SNAP_DATE });
    expect({ hits: [...g.hits], draft: g.draft }).toEqual({
      hits: ['future', 'stale_value', 'draft', 'stale_context', 'window'],
      draft: true,
    });
    expect(markStated(b, g, ALL)).toEqual({
      stated_reject: 'future',
      stated_blocks: ['other_value', 'same_value', 'future'],
    });
  });
  it('定位与引文不一致:不拿别处的窗口判断', () => {
    const clean = `# 检索\n\n${LINE}。${LINE.replace('24', '32')}。\n`;
    const b = boundIn(clean, LINE, '24');
    const other = boundIn(clean, LINE.replace('24', '32'), '32');
    const moved = { ...b, evidence: { ...b.evidence, locator: other.evidence.locator } };
    // MUTATION-ANCHOR: M-CUR-WINDOW-MATCH
    expect([...guardStated(moved, statedCtx(clean)).hits]).toEqual(['window']);
    expect([...guardStated(b, statedCtx(clean)).hits]).toEqual([]);
  });
  it('窗口超过上限:不提升;未超过的对照能提升', () => {
    const long = (n: number): string => `# 检索\n\n${LINE}。${'甲'.repeat(n)}\n`;
    // MUTATION-ANCHOR: M-CUR-WINDOW-CAP
    const hits = (n: number): string[] => [
      ...guardStated(boundIn(long(n), LINE, '24'), statedCtx(long(n))).hits,
    ];
    expect(hits(200_000)).toEqual(['window']);
    expect(hits(50_000)).toEqual([]);
  });
  it('同一个值在引文里出现太多次:不逐处硬扫,按取不到窗口', () => {
    const rep = (n: number): string => `# 检索\n\n${'取值 24 个 '.repeat(n)}\n`;
    const hits = (n: number): string[] => {
      const t = rep(n);
      return [...guardStated(boundIn(t, t.slice(6, -1), '24'), statedCtx(t)).hits];
    };
    // MUTATION-ANCHOR: M-CUR-HIT-CAP
    // 没查完的部分按旧值处理,同值阻断不丢
    expect(hits(33)).toEqual(['stale_value', 'window']);
    expect(hits(32)).toEqual([]);
    const t = rep(33);
    const b = boundIn(t, t.slice(6, -1), '24');
    expect(markStated(b, guardStated(b, statedCtx(t)), {})).toEqual({
      stated_reject: 'stale_value',
      stated_blocks: SAME,
    });
  });
  it('快照日不合法:按日期存疑', () => {
    const clean = `# 检索\n\n${LINE}。\n`;
    const g = guardStated(boundIn(clean, LINE, '24'), statedCtx(clean, { date: 'n/a' }));
    expect([...g.hits]).toEqual(['date']);
  });
});

describe('被否定的值:不请求判定、不签发,只留提示', () => {
  const HOLD = { authority: 90, value_norm: '24', reason: 'negated', blocks: SAME };
  it.each<[string, string, string]>([
    ['值之前否定', '# 检索\n\n并发上限不是 24 个。\n', '并发上限不是 24 个'],
    ['引文只截后半句', '# 检索\n\n并发上限不是 24 个。\n', '是 24 个'],
    ['值之后紧邻否定', '# 检索\n\n并发数取 24 已不允许。\n', '并发数取 24 已不允许'],
    ['英文', '# Pool\n\nThe limit is not 24.\n', 'limit is not 24'],
    ['英文缩写', "# Pool\n\nTimeout 24 isn't allowed.\n", "Timeout 24 isn't allowed"],
    ['英文后置', '# Pool\n\nA limit of 24 is not allowed.\n', 'limit of 24 is not allowed'],
  ])('%s', async (_n, text, quote) => {
    const { o, calls } = await run(text, quote, '24', {
      over: { effective_claimed: true, effective_date: '2020-01-01' },
    });
    // MUTATION-ANCHOR: M-CUR-NEGATION
    // MUTATION-ANCHOR: M-CUR-NEGATION-UNDATED(提示带上候选自报的日期 -> 键集不符)
    expect(o).toEqual({
      kind: 'gap',
      code: 'value_negated',
      holds: [{ fact_id: factOf(NONE), ...HOLD }],
    });
    expect(calls).toHaveLength(0);
  });
  it('自带作用域:两个键都留提示', async () => {
    const { o } = await run('# 检索\n\n并发上限不是 24 个。\n', '上限不是 24 个', '24', {
      over: { scope: 'gray' },
    });
    expect(o.kind === 'gap' ? o.holds : []).toEqual(
      ['gray', NONE].map((s) => ({ fact_id: factOf(s), ...HOLD })),
    );
  });
  it('引文确实否定该值、但候选挂错了实体与属性:仍只有提示,没有记录,也不当证据', async () => {
    const { o, calls } = await run(
      '# 检索\n\n归档的并发上限不是 24 个。\n',
      '上限不是 24 个',
      '24',
      {
        over: { entity_key: 'Beta', attribute: 'owner' },
        verdicts: { entity: 'unsupported', attribute: 'unsupported' },
      },
    );
    expect(o).toEqual({
      kind: 'gap',
      code: 'value_negated',
      holds: [{ fact_id: factIdOf('demo', 'task', 'k:beta', 'owner', NONE), ...HOLD }],
    });
    expect(calls).toHaveLength(0);
  });
  it('布尔类的否定不发否定提示,走判定后按 boolean 拒', async () => {
    const { o, calls } = await run('# 缓存\n\n缓存并未启用。\n', '缓存并未启用', '启用');
    expect(o.kind).toBe('issued');
    expect(issuedRecord(o)).toMatchObject({ stated_reject: 'boolean', stated_blocks: OTHER });
    expect(calls).toHaveLength(1);
  });
});

describe('没判成的候选:每个返回分支都留提示(表驱动)', () => {
  const text = `# 检索\n\n${LINE}。\n`;
  const fail = (
    cause: 'policy_refusal' | 'retryable' | 'protocol_error' | 'usage_unknown',
  ): SupportJudge => new FakeSupportJudge({ rules: [{ match: () => true, fail: cause }] });
  const no = (f: FieldName): SupportJudge =>
    new FakeSupportJudge({ rules: [{ match: () => true, verdicts: { [f]: 'unsupported' } }] });
  it.each<[string, SupportJudge, string]>([
    ['实体不支持', no('entity'), 'gap:semantic_unsupported'],
    ['属性不支持', no('attribute'), 'gap:semantic_unsupported'],
    ['陈述不支持', no('statement'), 'gap:semantic_unsupported'],
    ['值不支持', no('value'), 'gap:semantic_unsupported'],
    ['判定器拒绝', fail('policy_refusal'), 'gap:judge_refused'],
    ['判定器失败', fail('retryable'), 'judge_failed:retryable'],
    ['判定器用量不明', fail('usage_unknown'), 'judge_failed:usage_unknown'],
    ['判定器协议错', fail('protocol_error'), 'judge_failed:protocol_error'],
  ])('%s', async (_n, judge, want) => {
    const over = { scope: 'gray', effective_date: '2020-01-01' };
    const { o, calls } = await run(text, LINE, '24', { judge, over });
    const got = o.kind === 'judge_failed' ? o.cause : 'code' in o ? o.code : '';
    expect(`${o.kind}:${got}`).toBe(want);
    expect(calls).toHaveLength(1);
    // MUTATION-ANCHOR: M-CUR-HOLD-UNVERIFIED
    expect('holds' in o ? o.holds : undefined).toEqual(
      ['gray', NONE].map((s) => ({
        fact_id: factOf(s),
        authority: 90,
        value_norm: '24',
        reason: 'not_verified',
        blocks: OTHER,
      })),
    );
    // 同一候选在 explicit 来源上:没有提示
    const strict = await run(text, LINE, '24', { judge, over, currency: 'explicit' });
    expect(strict.o).not.toHaveProperty('holds');
  });
  it('四项判定缺任一项都不签发:拒绝标记只出现在通过全部签发前置条件之后', async () => {
    for (const f of ['entity', 'attribute', 'statement', 'value'] as const) {
      const { o } = await run(`# 检索\n\n以下为草案。\n\n${LINE}。\n`, LINE, '24', {
        verdicts: { [f]: 'partial' },
      });
      expect(o.kind, f).toBe('gap');
      expect('holds' in o ? o.holds?.map((h) => [h.reason, h.blocks]) : [], f).toEqual([
        ['not_verified', OTHER],
      ]);
    }
  });
});

describe('提示带上原文里已经看出来的全部阻断', () => {
  const holdsIn = (o: VerifyOutcome): unknown =>
    'holds' in o ? o.holds?.map((h) => [h.reason, h.blocks]) : [];
  const ALL: readonly StatedBlock[] = ['other_value', 'same_value', 'future'];
  // MUTATION-ANCHOR: M-CUR-HOLD-BLOCKS
  it.each<[string, string, readonly StatedBlock[]]>([
    ['旧值', `# 检索\n\n此前${LINE}。\n`, SAME],
    ['未来值', `# 检索\n\n自 2031-01-01 起${LINE}。\n`, LATER],
    ['两者都有', `# 检索\n\n自 2031-01-01 起,此前${LINE}。\n`, ALL],
    ['都没有', `# 检索\n\n${LINE}。\n`, OTHER],
  ])('没判成:%s', async (_n, text, blocks) => {
    const fail = new FakeSupportJudge({ rules: [{ match: () => true, fail: 'retryable' }] });
    for (const o of [{ verdicts: { statement: 'unsupported' as const } }, { judge: fail }])
      expect(holdsIn((await run(text, LINE, '24', o)).o)).toEqual([['not_verified', blocks]]);
  });
  it('被否定且在未来:三种阻断都带', async () => {
    const { o } = await run(
      '# 检索\n\n自 2031-01-01 起,并发上限不是 24 个。\n',
      '并发上限不是 24 个',
      '24',
    );
    expect(holdsIn(o)).toEqual([['negated', ALL]]);
  });
});

describe('接线:只看封存清单', () => {
  it('explicit 来源:没有新键、没有提示、没有计数子键,沿用词表 v1', async () => {
    const { o } = await run('# 检索\n\n并发上限不是 24 个。\n', '上限不是 24 个', '24', {
      currency: 'explicit',
    });
    expect(o.kind).toBe('issued');
    const r = issuedRecord(o);
    // MUTATION-ANCHOR: M-CUR-EXPLICIT-BYTES
    for (const k of NEW_KEYS) expect(r).not.toHaveProperty(k);
    expect(Object.keys(o).sort()).toEqual(['kind', 'notes', 'record']);
    expect(r.hedged).toBe(true);
  });
  it('封存为 explicit 之后把配置改成 stated:仍按清单,不带任何新键', async () => {
    const p = await buildPipe((w) => {
      w.addSource('docs', '/c/docs', { currency: 'explicit' });
      w.mem.writeFile('/c/docs/a.md', `# 检索\n\n${LINE}。\n`);
    });
    for (const s of p.w.cfg.sources) s.currency = 'stated';
    const o = await p.verify(p.chunkOf('docs/a.md'), { quote: LINE, value: '24' });
    for (const k of NEW_KEYS) expect(issuedRecord(o)).not.toHaveProperty(k);
    expect(Object.keys(o).sort()).toEqual(['kind', 'notes', 'record']);
  });
  it('封存为 stated 之后改配置:仍按清单', async () => {
    const p = await buildPipe((w) => {
      w.addSource('docs', '/c/docs', { currency: 'stated' });
      w.mem.writeFile('/c/docs/a.md', `# 检索\n\n${LINE}。\n`);
    });
    for (const s of p.w.cfg.sources) s.currency = 'explicit';
    // MUTATION-ANCHOR: M-CUR-STATED-WIRE
    const o = await p.verify(p.chunkOf('docs/a.md'), { quote: LINE, value: '24' });
    expect(issuedRecord(o).stated_current).toBe(true);
  });
  it('新键在签名范围内:剥掉或改写任一个,验签都不过', async () => {
    const { p, o } = await run(`# 检索\n\n以下为草案。\n\n${LINE}。\n`, LINE, '24');
    const r = issuedRecord(o);
    const { stated_blocks: _b, ...stripped } = r;
    void _b;
    expect(p.auth.verify(r)).toBe(true);
    expect(p.auth.verify(stripped)).toBe(false);
    expect(p.auth.verify({ ...r, stated_blocks: [] })).toBe(false);
    expect(p.auth.verify({ ...r, stated_reject: 'date' })).toBe(false);
    const good = await run(`# 检索\n\n${LINE}。\n`, LINE, '24');
    const { stated_current: _c, ...plain } = issuedRecord(good.o);
    void _c;
    expect(good.p.auth.verify(issuedRecord(good.o))).toBe(true);
    expect(good.p.auth.verify(plain)).toBe(false);
  });
});

describe('固定夹具上的误挡与漏挡(judge-quality/dev.json;只算护栏,判定全当作支持)', () => {
  type Pair = {
    id: string;
    label: string;
    chunk_text: string;
    quote: string;
    fields: Partial<Record<FieldName, string>>;
  };
  const pairs = JSON.parse(
    readFileSync(join(PKG_ROOT, 'examples/synthetic/judge-quality/dev.json'), 'utf8'),
  ) as Pair[];
  const outcome = (x: Pair): string => {
    const b = boundIn(x.chunk_text, x.quote, x.fields.value ?? '', {
      scope_claimed: x.fields.scope !== undefined,
      effective_claimed: x.fields.effective !== undefined,
      ...(x.fields.effective_date !== undefined ? { effective_date: x.fields.effective_date } : {}),
    });
    const g = guardStated(b, statedCtx(x.chunk_text, { date: '2026-08-01' }));
    if (g.negated) return 'negated';
    const m = markStated(b, g, { effective: 'supported', effective_date: 'supported' });
    return 'stated_reject' in m ? m.stated_reject : 'current';
  };
  it('支持类:逐条结论', () => {
    // 误挡 1 条(d-sp-03:「was raised to」里的 was);其余 3 条是窄版规则本来就不提升的
    expect(
      Object.fromEntries(
        pairs.filter((x) => x.label === 'supported').map((x) => [x.id, outcome(x)]),
      ),
    ).toEqual({
      'd-sp-01': 'current',
      'd-sp-02': 'boolean',
      'd-sp-03': 'stale_context',
      'd-sp-04': 'scope',
      'd-sp-05': 'value_not_literal',
      'd-sp-06': 'current',
    });
  });
  it('不支持类:草案、否定、值不符由护栏独立挡住;挂错实体或属性的只靠判定器', () => {
    expect(
      Object.fromEntries(
        pairs.filter((x) => x.label === 'unsupported').map((x) => [x.id, outcome(x)]),
      ),
    ).toEqual({
      'd-un-01': 'current',
      'd-un-02': 'current',
      'd-un-03': 'value_not_literal',
      'd-un-04': 'draft',
      'd-un-05': 'draft',
      'd-un-06': 'value_not_literal',
      'd-un-07': 'current',
      'd-un-08': 'current',
      'd-un-09': 'current',
      'd-un-10': 'value_not_literal',
    });
  });
});
