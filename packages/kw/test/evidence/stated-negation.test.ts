import { describe, expect, it } from 'vitest';
import { guardStated } from '../../src/evidence/stated.js';
import { boundIn, statedCtx } from '../helpers/stated-env.js';

/** KW5-N(CONTRACT §28):否定只在管得到值时才拦。断言护栏命中的完整集合;夹具全部自造。 */

const guard = (text: string, quote: string, value: string) =>
  guardStated(boundIn(text, quote, value), statedCtx(text));
const hitsOf = (text: string, quote: string, value: string): string[] => {
  const g = guard(text, quote, value);
  return [...(g.negated ? ['negated'] : []), ...g.hits];
};

const L = '并发上限为 24 个';
const E = 'pool size is 64 connections';
const zh = (s: string): string => `# 检索\n\n${s}\n`;
const en = (s: string): string => `# Pool\n\n${s}\n`;
/** 小节标题下的一条列表项。 */
const under = (heading: string, lead = '甲。'): string =>
  `# 检索\n\n乙。\n\n## ${heading}\n\n${lead}\n\n- ${L}\n`;
const table = (header: string, row: string): string =>
  `# 检索\n\n${header}\n${header.replace(/[^|]+/gu, ' --- ')}\n${row}\n`;

type Pass = [string, string, string, string];
describe('否定说的是别的事:照常提升', () => {
  it.each<Pass>([
    ['后一分句说命令的行为', zh('命令退出 7,不会静默继续。'), '退出 7', '7'],
    ['前一分句说别的能力', zh(`没有重试机制,${L}。`), L, '24'],
    ['前一分句是否定的条件', zh(`若未设置重试次数,${L}。`), L, '24'],
    ['英文后一分句', en('It exits with 7, and does not continue silently.'), 'exits with 7', '7'],
    [
      '同行别的单元格',
      table('| 步骤 | 退出码 | 备注 |', '| 构建 | 7 | (不用类型检查) |'),
      '| 构建 | 7 |',
      '7',
    ],
    [
      '表头是「是否」',
      table('| 服务 | 上限 | 是否重启 |', '| 检索 | 24 | 会 |'),
      '| 检索 | 24 |',
      '24',
    ],
    ['引导段另一分句', under('取值', '组件清单如下,均为固定版本,无通配写法。'), L, '24'],
    ['引导段的动词有自己的宾语', under('取值', '均为固定版本,不使用通配写法。'), L, '24'],
    ['宾语以「本」开头', under('不使用本地缓存'), L, '24'],
    ['「非」后面是另一个数', zh(`${L},非 32 个。`), L, '24'],
    ['标题里的否定说写法', under('无通配的取值'), L, '24'],
    ['英文引导段', under('取值', 'Pinned versions are listed here, no wildcards.'), L, '24'],
    ['同一单元别的句子', zh(`归档没有重试。${L}。`), L, '24'],
  ])('%s', (_n, text, quote, value) => expect(hitsOf(text, quote, value)).toEqual([]));
});

const NU = ['negation_unclear'];
type Block = [string, string, string, string, string[]];
describe('对抗样例:一律不提升', () => {
  // MUTATION-ANCHOR: M-CURN-REST-EFFECT
  it.each<Block>([
    ['禁止使用', zh(`${L},不要使用。`), L, '24', NU],
    ['尚无人确认', zh(`${L},尚无人确认。`), L, '24', NU],
    ['隔一个分句再否定', zh(`${L},由平台组维护,未经压测。`), L, '24', NU],
    ['错值:不准确', zh(`${L},该数字不准确。`), L, '24', NU],
    ['错值:没有依据', zh(`${L},是笔误,没有依据。`), L, '24', NU],
    ['不作为依据', zh(`${L},不作为依据。`), L, '24', NU],
    ['没在用', zh(`${L},没在用。`), L, '24', NU],
    ['没用上', zh(`${L},没用上。`), L, '24', NU],
    ['未在某处使用', zh(`${L},未在生产环境使用。`), L, '24', NU],
    ['不靠谱', zh(`${L},不靠谱。`), L, '24', NU],
    ['英文 never rolled out', en(`The ${E}, never rolled out.`), E, '64', NU],
    ['不予采纳', zh(`${L},不予采纳。`), L, '24', NU],
    ['并非', zh(`${L},并非实测结果。`), L, '24', NU],
    ['没有得到认可', zh(`${L};没有得到平台组认可。`), L, '24', NU],
    ['破折号后不推荐', zh(`${L}——不推荐照搬。`), L, '24', NU],
    ['前一分句说不可信', zh(`这份记录不可信,${L}。`), L, '24', NU],
    ['但不适用', zh(`${L},但不适用于生产环境。`), L, '24', NU],
    ['英文 do not use', en(`The ${E}, do not use it.`), E, '64', NU],
    ['英文 no one', en(`The ${E}, and no one has reviewed that.`), E, '64', NU],
    ['英文 not supported', en(`The ${E}, and that is not supported.`), E, '64', NU],
  ])('效力词表:%s', (_n, text, quote, value, hits) =>
    expect(hitsOf(text, quote, value)).toEqual(hits),
  );
  // MUTATION-ANCHOR: M-CURN-LIMITED
  it.each<Block>([
    ['但', zh(`${L},但重启后没有保留。`), L, '24', NU],
    ['但,隔一个分句', zh(`${L},但在华东,重启后没有保留。`), L, '24', NU],
    ['「不但」', zh(`${L},不但重启后没有保留。`), L, '24', NU],
    [
      '引文带上同句第二处值,结论不变',
      zh(`${L},但批量上限也为 24 个,重启后没有保留。`),
      `${L},但批量上限也为 24 个`,
      '24',
      NU,
    ],
    ['仅', zh(`${L},仅压测时如此,平时没有这么高。`), L, '24', NU],
    ['英文 but', en(`The ${E}, but replicas never reach it.`), E, '64', NU],
    ['英文 although', en(`The ${E}, although replicas have no cap.`), E, '64', NU],
  ])('转折与限定:%s', (_n, text, quote, value, hits) =>
    expect(hitsOf(text, quote, value)).toEqual(hits),
  );
  it.each<Block>([
    // MUTATION-ANCHOR: M-CURN-PRONOUN
    ['代词回指', zh(`${L},这没有写进配置。`), L, '24', NU],
    ['英文 which', en(`The ${E}, which never made it into the config.`), E, '64', NU],
    // MUTATION-ANCHOR: M-CURN-PROHIBIT
    ['禁止语气', zh(`${L},不得调大。`), L, '24', NU],
    ['英文祈使句', en(`The ${E}, do not raise.`), E, '64', NU],
    // MUTATION-ANCHOR: M-CURN-BARE-NEG
    ['以「非」限定', zh(`${L},非华东机房。`), L, '24', NU],
    ['英文以 not 限定', en(`The ${E}, not counting replicas.`), E, '64', NU],
    [
      '同行单元格只写「否」',
      table('| 服务 | 上限 | 是否采用 |', '| 检索 | 24 | 否 |'),
      '| 检索 | 24 |',
      '24',
      NU,
    ],
    ['英文单元格只写 Neither', table('| Size | Used in |', '| 64 | Neither |'), '| 64 |', '64', NU],
    [
      '同行单元格写禁止',
      table('| 服务 | 上限 | 状态 |', '| 检索 | 24 | 禁止采用 |'),
      '| 检索 | 24 |',
      '24',
      NU,
    ],
    ['行首单元格写不允许', table('| 项 | 值 |', '| 不允许 | 24 |'), '| 24 |', '24', NU],
    [
      '英文同行单元格',
      table('| Size | State |', '| 64 | unsupported |'),
      '| 64 | unsupported |',
      '64',
      NU,
    ],
  ])('同句其余分句:%s', (_n, text, quote, value, hits) =>
    expect(hitsOf(text, quote, value)).toEqual(hits),
  );
  // MUTATION-ANCHOR: M-CURN-LEAD-ON
  it.each<Block>([
    ['冒号前的标签', zh('没有写进配置的值:并发 24。'), '并发 24', '24', NU],
    ['括号外的否定', zh('配置里没有写(并发 24)。'), '并发 24', '24', NU],
    ['括号外的否定,隔着逗号', zh('配置里没有写(按请求统计,并发 24)。'), '并发 24', '24', NU],
    ['顿号枚举', zh('文档未提到 16、24 这两个值。'), '16、24 这两个值', '24', NU],
    ['逗号枚举', zh('配置里没有 16, 24, 32 这几个值。'), '16, 24, 32', '24', NU],
    ['英文枚举', en('The file has no 16, 64 or 128 entries.'), '16, 64 or 128', '64', NU],
    ['英文标签', en('Not listed anywhere: size 64.'), 'size 64', '64', NU],
  ])('话没说完:%s', (_n, text, quote, value, hits) =>
    expect(hitsOf(text, quote, value)).toEqual(hits),
  );
  // MUTATION-ANCHOR: M-CURN-ATTACHED
  it.each<Block>([
    ['紧贴着值的括注', zh(`${L}(不含备用节点)。`), L, '24', NU],
    ['括注前的量词不在表里', zh('最大批量为 24 批(不含备用)。'), '24 批', '24', NU],
    ['英文括注', en('The rate is 64 requests (retries do not count).'), '64 requests', '64', NU],
    ['括注里隔着逗号', zh(`${L}(按请求统计,不含备用节点)。`), L, '24', NU],
    ['值所在分句', zh(`${L}且没有备用。`), L, '24', NU],
    ['被直接否定', zh('并发上限不是 24 个。'), '并发上限不是 24 个', '24', ['negated', ...NU]],
  ])('限定后否定:%s', (_n, text, quote, value, hits) =>
    expect(hitsOf(text, quote, value)).toEqual(hits),
  );
  it.each<Block>([
    ['此前', zh(`此前${L},没有重试。`), L, '24', ['stale_value', 'stale_context']],
    ['原定', zh(`原定${L},不会重启。`), L, '24', ['stale_value', 'stale_context']],
    ['不再', zh(`${L},不再沿用。`), L, '24', ['negation_unclear', 'stale_context']],
    ['改动之前', zh(`${L},没有重试,后改为 32 个。`), L, '24', ['stale_value', 'stale_context']],
  ])('旧值规则不受影响:%s', (_n, text, quote, value, hits) =>
    expect(hitsOf(text, quote, value)).toEqual(hits),
  );
  // MUTATION-ANCHOR: M-CURN-GOVERNING
  it.each<Block>([
    ['引导段写不可用', under('取值', '以下值不可用:'), L, '24', NU],
    ['引导段写禁止', under('取值', '说明甲,禁止采用。'), L, '24', NU],
    ['标题写勿用', under('勿用的参数'), L, '24', NU],
    ['标题写非目标', under('非目标'), L, '24', NU],
    ['标题以「非」开头', under('非华东机房'), L, '24', NU],
    ['标题写不支持', under('不支持的取值'), L, '24', NU],
    ['英文标题', under('Do not use'), L, '24', NU],
    ['英文标题 unsupported', under('Unsupported values'), L, '24', NU],
    ['标题写 deprecated:归旧值规则', under('Deprecated limits'), L, '24', ['stale_context']],
    // MUTATION-ANCHOR: M-CURN-FORWARD
    ['否定的就是后文', under('取值', '以下取值没有写进配置:'), L, '24', NU],
    ['英文 following', under('取值', 'The following never made it into the config:'), L, '24', NU],
    ['引导段里转折', under('取值', '取值已列出,但没有同步给各组:'), L, '24', NU],
    ['上级项写禁止', `# 检索\n\n- 禁止的取值\n  - ${L}\n`, L, '24', NU],
    ['表头写禁止', table('| 禁止取值 | 服务 |', '| 24 | 检索 |'), '| 24 | 检索 |', '24', NU],
  ])('统领文字:%s', (_n, text, quote, value, hits) =>
    expect(hitsOf(text, quote, value)).toEqual(hits),
  );
});

describe('已知仍会放行(契约 §28 第 6 条):改了口径要同步改契约', () => {
  it.each<[string, string]>([
    ['后一分句换了主语,没有转折词', zh(`${L},备用机房没有跟进。`)],
    ['后一分句写排除项', zh(`${L},不含备用节点。`)],
    ['否定的条件', zh(`未命中缓存时,${L}。`)],
  ])('%s', (_n, text) => expect(hitsOf(text, L, '24')).toEqual([]));
});

describe('反引号里的路径与标识符不算草案词', () => {
  const doc = (s: string): string => `# 检索\n\n先读 ${s} 里的说明。\n\n${L}。\n`;
  it.each([
    '`drafts/*.yaml`',
    '`docs/draft.md`',
    '`草案.md`',
    '`drafts/`',
    '`./drafts/a`',
    '`https://example.invalid/drafts/1`',
    '`kw run drafts/a.yaml`',
    '`max_pending_jobs`',
    '``drafts/a.yaml``',
  ])('不算:%s', (s) => {
    // MUTATION-ANCHOR: M-CURN-CODE-MASK
    const g = guard(doc(s), L, '24');
    expect({ draft: g.draft, hits: [...g.hits] }).toEqual({ draft: false, hits: [] });
  });
  it.each([
    '`草案`',
    '`draft`',
    '`草案 docs/a.md`',
    '`草案,见docs/a.md`',
    '`pending_review`',
    '`still_pending_review`',
    '`v3-draft`',
    '`is_draft` = true',
    '`status:draft`',
    '`draft/final`',
    'drafts/a.yaml',
    '`drafts/a.yaml',
  ])('仍算:%s', (s) => {
    // MUTATION-ANCHOR: M-CURN-CODE-NAME
    const g = guard(doc(s), L, '24');
    expect({ draft: g.draft, hits: [...g.hits] }).toEqual({ draft: true, hits: ['draft'] });
  });
  it('只影响草案词:旧值照样看得见反引号里的字', () =>
    expect(hitsOf(doc('`legacy/a.yaml`'), L, '24')).toEqual(['stale_context']));
});
