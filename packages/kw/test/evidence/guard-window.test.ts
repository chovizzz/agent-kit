import { describe, expect, it } from 'vitest';
import { guardWindowOf, headOf, indexGuardFile } from '../../src/evidence/guard-window.js';
import { dateSignals } from '../../src/evidence/stated.js';
import { boundedOccurrences, isBooleanValue } from '../../src/evidence/value-polarity.js';
import { boundIn, statedCtx } from '../helpers/stated-env.js';
import { SNAP_DATE } from '../helpers/world.js';

/** KW5-CUR C2:窗口成员、文件开头、值的边界、布尔类与日期写法的直接用例。夹具全部自造。 */

const windowOf = (text: string, quote: string, format: 'markdown' | 'text' = 'markdown') => {
  const w = guardWindowOf(
    statedCtx(text, { format }).index,
    boundIn(text, quote, 'v').evidence.locator,
    quote,
  );
  const cut = (s: { start: number; end: number }): string => w.text.slice(s.start, s.end).trim();
  return {
    complete: w.complete,
    own: w.own.map(cut),
    sentences: w.sentences.map(cut),
    context: w.context.map((s) => s.trim()),
    governing: w.governing.map((s) => s.trim()),
  };
};

describe('窗口成员', () => {
  it('段落:本段整个取,前一段整个取;更早的段落与后面的段落不取;标题路径全取', () => {
    const t = '# A\n\n更早。\n\n前一。前二。\n\n本一。本二目标。本三。\n\n后面。\n';
    expect(windowOf(t, '本二目标')).toEqual({
      complete: true,
      own: ['本一。本二目标。本三。'],
      sentences: ['本二目标。'],
      context: ['A', '前一。前二。'],
      governing: ['A'],
    });
  });
  it('软换行不分段、不断句', () => {
    const w = windowOf('# A\n\n前半\n目标后半。\n', '目标后半');
    expect(w.own).toEqual(['前半\n目标后半。']);
    expect(w.sentences).toEqual(['前半\n目标后半。']);
  });
  it('不跨标题取前一单元;祖先标题仍在', () => {
    const w = windowOf('# A\n\n上节末段。\n\n## B\n\n目标文字。\n', '目标文字');
    expect(w.context).toEqual(['A', 'B', '## B']);
  });
  it('嵌套列表:逐级取上级项与引导段,同级的更早项不取', () => {
    const t = '# A\n\n引导:\n\n- 一\n  - 二甲\n  - 二乙\n    - 目标文字\n- 三\n';
    const w = windowOf(t, '目标文字');
    expect(w.own).toEqual(['- 目标文字']);
    expect(w.context).toEqual(['A', '- 二乙', '- 一', '引导:']);
    expect(w.governing).toEqual(['A', '- 二乙', '- 一', '引导:']);
  });
  it('表格:表头、前一行与引导段;分隔行不算单元', () => {
    const t = '# A\n\n引导段。\n\n| h1 | h2 |\n|---|---|\n| a | 1 |\n| b | 2 |\n| c | 3 |\n';
    const w = windowOf(t, '| c | 3 |');
    expect(w.own).toEqual(['| c | 3 |']);
    expect(w.context).toEqual(['A', '| b | 2 |', '| h1 | h2 |', '引导段。']);
  });
  it('没有分隔行的竖线段落不是表格:整段都看', () => {
    const w = windowOf('# A\n\n| 设置\n| 草案\n| 备注\n| 目标文字。\n', '目标文字');
    expect(w.own).toEqual(['| 设置\n| 草案\n| 备注\n| 目标文字。']);
  });
  it('很长的标点前段、很长的元数据、很多单元:照常取窗口', () => {
    const w = windowOf(`# A\n\n甲${'。'.repeat(60_000)}乙\n\n目标文字。\n`, '目标文字');
    expect(w.complete).toBe(true);
    expect(w.governing).toHaveLength(2); // 前段没有以句末标点收尾
    const meta = windowOf(`---\n${'\n'.repeat(300_000)}---\n\n# B\n\n目标文字。\n`, '目标文字');
    expect(meta.complete).toBe(false); // 元数据全文计入上限
    const many = `${Array.from({ length: 5000 }, (_x, i) => `- 第${i}项\n`).join('')}\n目标文字。\n`;
    expect(windowOf(many, '目标文字').context).toEqual(['- 第4999项']);
  });
  it('引文跨多行表格:每一行各自展开', () => {
    const t = '# A\n\n| h1 | h2 |\n|---|---|\n| a | 1 |\n| b | 2 |\n';
    const w = windowOf(t, '| a | 1 |\n| b | 2 |');
    expect(w.own).toEqual(['| a | 1 |', '| b | 2 |']);
    expect(w.sentences).toEqual(['| a | 1 |', '| b | 2 |']);
    expect(w.context).toEqual(['A', '| h1 | h2 |']);
  });
  it('围栏代码块整个是一个单元,句子按行;块内的 # 与 | 不当作结构', () => {
    const t = '# A\n\n说明。\n\n```\n# 注释\nkey = 目标\n| x |\n```\n';
    const w = windowOf(t, 'key = 目标');
    expect(w.own).toEqual(['```\n# 注释\nkey = 目标\n| x |\n```']);
    expect(w.sentences).toEqual(['key = 目标']);
    expect(w.context).toEqual(['A', '说明。']);
  });
  it('引用块里的列表按去掉引用符之后的缩进算', () => {
    const w = windowOf('# A\n\n> - 上级\n>   - 目标文字\n', '目标文字');
    expect(w.context).toEqual(['A', '> - 上级']);
  });
  it('超长节被切块:窗口不受切点影响', () => {
    const t = `# A\n\n草案声明。${'甲'.repeat(7000)}目标文字。\n`;
    const w = windowOf(t, '目标文字');
    expect(w.complete).toBe(true);
    expect(w.own[0]?.startsWith('草案声明。')).toBe(true);
  });
  it('同名标题各成一节,互不串', () => {
    const w = windowOf('# A\n\n第一节内容。\n\n# A\n\n目标文字。\n', '目标文字');
    expect(w.context).toEqual(['A', '# A']);
  });
  it('text 格式:# 行只是普通文字', () => {
    const w = windowOf('# 草案\n目标文字。\n', '目标文字', 'text');
    expect(w.own).toEqual(['# 草案\n目标文字。']);
    expect(w.governing).toEqual([]);
  });
  it('字节不是合法 UTF-8 -> 没有索引', () => {
    expect(indexGuardFile(new Uint8Array([0x61, 0xff]), 'text')).toBeNull();
  });
});

describe('文件开头', () => {
  it('元数据全文 + 前 10 个非空行,到第二个标题为止', () => {
    expect(headOf('---\na: 1\nb: 2\n---\n# T\n\nx\n## S\ny\n')).toBe('a: 1\nb: 2\n# T\nx');
    const many = Array.from({ length: 14 }, (_x, i) => `L${i}`);
    expect(headOf(many.join('\n\n')).split('\n')).toEqual(many.slice(0, 10));
  });
  it('没有收尾的分隔线不当元数据;`draft: false` 去掉,`draft: true` 留下', () => {
    expect(headOf('---\na: 1\n')).toBe('---\na: 1');
    expect(headOf('---\ndraft: false\nk: v\n---\n')).toBe('k: v');
    expect(headOf('---\ndraft: true\n---\n')).toBe('draft: true');
  });
  it('代码块与 text 格式里的 # 不当标题:不提前收尾', () => {
    const code = '```\n# 甲\n# 乙\n```\n状态:草案';
    expect(headOf(code)).toBe(code);
    expect(headOf(`${code}\n# T\nx\n## S\ny`)).toBe(`${code}\n# T\nx`);
    expect(headOf('# 甲\n# 乙\n状态:草案', false)).toBe('# 甲\n# 乙\n状态:草案');
    expect(statedCtx('# 甲\n# 乙\n状态:草案\n', { format: 'text' }).index?.head).toContain('草案');
    expect(headOf('# 甲\n# 乙\n状态:草案')).toBe('# 甲');
  });
});

describe('值的边界', () => {
  const at = (text: string, value: string): number[] =>
    boundedOccurrences(text, { start: 0, end: text.length }, value);
  it.each<[string, string, boolean]>([
    ['上限为5个', '5', true],
    ['quota:5', '5', true],
    ['quota=5', '5', true],
    ['is 5.', '5', true],
    ['v5', '5', false],
    ['1,500', '500', false],
    ['1,500', '1', false],
    ['1-5', '5', false],
    ['-5 度', '5', false],
    ['5 %', '5', false],
    ['5 万', '5', false],
    [`5${' '.repeat(12)}万`, '5', false],
    ['5\t\u00a0%', '5', false],
    ['≤ 5 个', '5', false],
    ['1\u202f500 个', '500', false],
    ['1 500 个', '1', false],
    ['5\uff0e5 分', '5', false],
    ['>  5', '5', false],
    ['<= 5', '5', false],
    ['>= 5', '5', false],
    ['!= 5', '5', false],
    ['= 5', '5', true],
    ['quota: 5\n\n25 jobs', '5', true],
    ['- 5 个', '5', true],
    ['$5', '5', false],
    // MUTATION-ANCHOR: M-CUR-VALUE-INVISIBLE
    ['1\u200b5', '5', false],
    ['pre\u200bprod', 'prod', false], // 非数字:只有不可见字符这一条拦得住
    ['≤\u200b5', '5', false],
    ['5\u200b%', '5', false],
    ['5 \u200b万', '5', false],
    ['≤ \u2060 5', '5', false],
    ['\uff1c\uff1d5', '5', false],
    ['\uff01\uff1d 5', '5', false],
    ['\uff1d5', '5', true],
    ['\uff0b5', '5', false],
    ['温度 - 5 度', '5', false],
    ['温度 + 5 度', '5', false],
    ['$ 5', '5', false],
    ['1 - 5 个', '5', false],
    ['5 - 10 个', '5', false],
    ['5 ~ 10 个', '5', false],
    ['≤ **5**', '5', false],
    ['**5** 万', '5', false],
    ['上限 **5** 个', '5', true],
    ['上限 `5` 个', '5', true],
    ['甲:\n- 5 个', '5', true],
    ['甲:\n* 5 个', '5', true],
    ['上限 5\n- 10 个', '5', true],
    ['上限 5\n- 10 个', '10', true],
    ['1 \u301c 5', '5', false],
    ['5 \u301c 10', '5', false],
    ['温度 \u2013 5 度', '5', false],
    ['由 24 到 32', '32', true],
    ['Model - gpt-5', 'gpt-5', true],
    ['>=5', '5', false],
    ['≈5', '5', false],
    ['prod-eu', 'prod', false],
    ['prod 环境', 'prod', true],
    ['五百', '五', false],
    ['五个', '五', true],
    ['v1.2.3', 'v1.2', false],
    ['v1.2.', 'v1.2', true],
  ])('%s 里的 %s -> %s', (text, value, ok) => {
    expect(at(text, value).length > 0).toBe(ok);
  });
  it('全部出现位置,不只第一处;大小写与全角都不折算', () => {
    expect(at('5 与 15 与 5', '5')).toEqual([0, 9]);
    expect(at('Prod', 'prod')).toEqual([]);
    expect(at('\uff15', '5')).toEqual([]);
  });
});

describe('布尔类', () => {
  it.each([
    'true',
    'No',
    'enabled',
    'n/a',
    'yes, with approval',
    '是',
    '否',
    '有',
    '无',
    '允许',
    '不允许',
    '已启用',
    '未启用',
    '不支持',
    '需要',
    '可选的',
    '无需审批',
    'not required',
    'turned off',
    'switched on',
    'disabled by default',
    'allow all',
    'strictly forbidden',
    'always active',
    '\u2705',
    '\u2714\ufe0f',
    '不限',
  ])('%s', (v) => expect(isBooleanValue(v)).toBe(true));
  it.each([
    '24',
    '24 个',
    'postgres',
    '磁盘未挂载',
    '平台组',
    '不超过 5',
    'on-call',
    '有效期 5 天',
  ])('不是:%s', (v) => expect(isBooleanValue(v)).toBe(false));
});

describe('日期写法(快照日 2026-06-01)', () => {
  const sig = (t: string): string => {
    const s = dateSignals(t, SNAP_DATE);
    return `${s.future ? 'F' : ''}${s.doubtful ? 'D' : ''}`;
  };
  it.each([
    '2026-06-01',
    '2026/3/5 起',
    '2026 年 3 月 5 日',
    '2026.03.05',
    'March 5, 2026',
    '5th of March 2026',
    '20260305',
    '编号 99990000',
    '保留 3 个月',
    '每周一执行',
    '每季度复核',
    '上限 2048',
    '一个月',
    '每天 24 次',
  ])('不存疑:%s', (t) => expect(sig(t)).toBe(''));
  it.each(['2026-06-02', '2027 年 1 月 1 日', '1 January 2027', '20270101', '2026-06-02T08:00'])(
    '未来:%s',
    (t) => expect(sig(t)).toContain('F'),
  );
  it.each([
    '2026-05',
    '2026 年',
    '2026 年 5 月',
    '5 月起',
    '五月起',
    '5 日起',
    'Q3',
    '下半年',
    '下季度',
    '年底',
    '下个月',
    '明天',
    '下周一',
    '近期',
    '自 2025 起',
    '2025 规划',
    '3/4 起',
    '03-04-26',
    '03.04.2031 生效',
    '2026-13-01',
    '2026-02-30',
    '2026-xx-01',
    'YYYY-MM-DD',
    'in March',
    'next month',
    'by Friday',
    'since 2024',
    '二〇二六年',
    '未来',
  ])('存疑:%s', (t) => expect(sig(t)).toBe('D'));
});
