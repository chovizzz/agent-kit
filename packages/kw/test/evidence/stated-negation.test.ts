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
    [
      '括注前的英文单位很长',
      en('The cap is 24 microtransactions (spares do not count).'),
      '24 microtransactions',
      '24',
      NU,
    ],
    ['括注里隔着逗号', zh(`${L}(按请求统计,不含备用节点)。`), L, '24', NU],
    ['括注第一段不止一个词', zh(`${L}(按 API 请求统计,不含备用节点)。`), L, '24', NU],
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

/** 第二轮修复(契约 §28 第 2 到 7 条):每组误放都有负例,每组误拦正反都有。 */
describe('带单位的枚举:统领它的否定管到每一项', () => {
  // MUTATION-ANCHOR: M-CURN-LIST-ITEM
  it.each<Block>([
    ['否定在前', zh('配置里没有 16 批, 24 批, 32 批。'), '24 批', '24', NU],
    ['否定在后', zh('可选的 16 批, 24 批, 32 批都没有写进配置。'), '24 批', '24', NU],
    ['否定在后,值是第一项', zh('可选的 16 批, 24 批, 32 批都没有写进配置。'), '16 批', '16', NU],
    ['只有两项', zh('可选的 16 批, 24 批都没有写进配置。'), '16 批', '16', NU],
    ['单位是两个词', zh('配置里没有 16 个 worker, 24 个 worker。'), '24 个 worker', '24', NU],
    [
      '单位很长但两项相同',
      zh('配置里没有 16 个并发写入连接, 24 个并发写入连接。'),
      '24 个并发写入连接',
      '24',
      NU,
    ],
    [
      '汉字数字,值是第一项',
      zh('可选的十六批,二十四批都没有写进配置。'),
      '可选的十六批',
      '十六',
      NU,
    ],
    [
      '汉字数字,三项',
      zh('可选的十六个 worker,二十四个 worker,三十二个 worker 都没有写进配置。'),
      '可选的十六个 worker',
      '十六',
      NU,
    ],
    [
      '数后面的单位里有「一」',
      zh('可选的 16 个统一批次, 24 个统一批次都没有写进配置。'),
      '16 个统一批次',
      '16',
      NU,
    ],
    [
      '英文单位很长,前面有 or',
      en('There are no 16 shards, or 24 microtransactions.'),
      '24 microtransactions',
      '24',
      NU,
    ],
    ['值与单位自成一段', zh('没有写进配置,24 批。'), '24 批', '24', NU],
    ['带「第」', zh('文档里没有第 16 批, 第 24 批。'), '第 24 批', '24', NU],
    ['英文', en('There are no 16 shards, 64 shards or 128 shards.'), '64 shards', '64', NU],
    [
      '英文单位很长',
      en('There are no 16 shards, 24 microtransactions.'),
      '24 microtransactions',
      '24',
      NU,
    ],
  ])('拦:%s', (_n, text, quote, value, hits) => expect(hitsOf(text, quote, value)).toEqual(hits));
  it.each<Pass>([
    ['值前面有自己的主语', zh('没有重试机制,批量上限为 24 批。'), '批量上限为 24 批', '24'],
    [
      '值后面有自己的谓语',
      zh('没有重试机制,24 个并发写入连接同时工作。'),
      '24 个并发写入连接同时工作',
      '24',
    ],
    ['后一分句以汉字数字开头,单位不同', zh('最多排队 7 批,三次后不会重试。'), '最多排队 7 批', '7'],
    ['谓语很短', zh('没有重试机制,24 批已就绪。'), '24 批已就绪', '24'],
    ['后一分句以数开头,有谓语', zh('最多排队 7 批,3 次后不会重试。'), '最多排队 7 批', '7'],
    [
      '值是名称,后面是谓语',
      en('Redis handles caching, and does not persist rows.'),
      'Redis handles caching',
      'Redis',
    ],
    ['英文有谓语', en('There is no cache, 64 shards handle all traffic.'), '64 shards', '64'],
  ])('放行:%s', (_n, text, quote, value) => expect(hitsOf(text, quote, value)).toEqual([]));
});

describe('括注不切断它前后的文字', () => {
  // MUTATION-ANCHOR: M-CURN-ASIDE
  it.each<Block>([
    ['英文标题', under('Do not (under any circumstances) use'), L, '24', NU],
    ['英文标题,被动', under('Must never (even in tests) be used'), L, '24', NU],
    ['英文标题,括注在动词中间', under('Sizes must not be (knowingly) used'), L, '24', NU],
    ['英文标题,两处括注', under('Sizes should (all) never (ever) be used'), L, '24', NU],
    ['中文标题', under('取值不(再)支持'), L, '24', NU],
    ['中文标题,全角', under('取值无法（在任何机房）采用'), L, '24', NU],
    ['中文引导段', under('取值', '取值不能算(无论何时)有效。'), L, '24', NU],
    ['同句其余分句', en(`The ${E}, and is not (yet) approved.`), E, '64', NU],
    ['同句其余分句,中文', zh(`${L},也不会(在任何机房)采用。`), L, '24', NU],
    ['值与否定隔着括注', zh(`${L}(按请求统计)并没有保留。`), L, '24', NU],
    ['否定与值隔着括注', zh('没有写明(见附录)的上限为 24 个。'), '上限为 24 个', '24', NU],
  ])('拦:%s', (_n, text, quote, value, hits) => expect(hitsOf(text, quote, value)).toEqual(hits));
  // MUTATION-ANCHOR: M-CURN-CUT-SHORT
  it.each<Block>([
    ['逗号插入语', under('Do not, under any circumstances, use'), L, '24', NU],
    ['破折号插入语', under('Must never — even in tests — be used'), L, '24', NU],
    ['同句', en(`The ${E}, and must never, even in tests, be used.`), E, '64', NU],
  ])('否定停在半句上,拦:%s', (_n, text, quote, value, hits) =>
    expect(hitsOf(text, quote, value)).toEqual(hits),
  );
  it.each<Pass>([
    ['括注自己说别的事', zh(`检索(不用类型检查)的${L}。`), `的${L}`, '24'],
    ['括注后接的不是效力', under('The service has never (even in tests) failed'), L, '24'],
    ['标题里的括注说别的事', under('取值(不用类型检查)一览'), L, '24'],
  ])('放行:%s', (_n, text, quote, value) => expect(hitsOf(text, quote, value)).toEqual([]));
});

describe('括号配不上时,重接前后两种读法都查', () => {
  // MUTATION-ANCHOR: M-CURN-MISPAIR
  it.each<Block>([
    ['标题', under('Do not (even in tests] continue'), L, '24', NU],
    ['同句', en(`The ${E}, spares are never (even in tests] mentioned.`), E, '64', NU],
    ['先错配,后面又有配得上的', under('Do not (even] ever (in tests) continue'), L, '24', NU],
    ['内层错配', under('Do not (even [in tests) here] continue'), L, '24', NU],
    ['内层错配,外层配得上', under('Do not (even [in tests} here) continue'), L, '24', NU],
    ['重接后才有值和否定', zh(`${L}(按请求统计]并没有保留。`), L, '24', NU],
  ])('拦:%s', (_n, text, quote, value, hits) => expect(hitsOf(text, quote, value)).toEqual(hits));
  it('错配只影响它所在的那一句', () =>
    expect(hitsOf(under('甲(乙]丙。Do not (even in tests) continue'), L, '24')).toEqual([]));
  it('全角半角混用算配得上', () =>
    expect(hitsOf(under('Do not \uff08even in tests) continue'), L, '24')).toEqual([]));
});

describe('只有真正的行内代码才豁免草案词', () => {
  const doc = (s: string): string => `# 检索\n\n先读 ${s} 里的说明。\n\n${L}。\n`;
  // MUTATION-ANCHOR: M-CURN-INLINE-CODE
  it.each([
    ['两边都转义', doc('\\` drafts/a.yaml \\`')],
    ['只转义开头', doc('\\`drafts/a.yaml`')],
    ['转义的后面跟着真代码', doc('\\` drafts/a.yaml `b`')],
    ['转义的一对,旁边有真代码', doc('`b` \\` drafts/a.yaml \\`')],
    ['代码跨行,配对错开', doc('`b\n` drafts/a.yaml `c`')],
    ['标题', `# \\\` draft.md \\\`\n\n${L}。\n`],
    ['文件开头,离值很远', `# 甲\n\n\\\` draft.md \\\`\n\n乙。\n\n丙。\n\n## 检索\n\n${L}。\n`],
  ])('仍算草案:%s', (_n, text) => expect(hitsOf(text, L, '24')).toEqual(['draft']));
  it.each([
    ['反斜线自己被转义', doc('\\\\`drafts/a.yaml`')],
    ['代码里的反斜线不转义', doc('`a\\` 与 `drafts/a.yaml`')],
    ['旁边有转义的一对', doc('\\`甲\\` 与 `drafts/a.yaml`')],
    ['文件开头还有代码块', `# 甲\n\n见 \`drafts/a.yaml\`。\n\n\`\`\`sh\nls\n\`\`\`\n\n${L}。\n`],
  ])('不算:%s', (_n, text) => expect(hitsOf(text, L, '24')).toEqual([]));
});

describe('「非」「not」「non-」后面只是另一个数', () => {
  // MUTATION-ANCHOR: M-CURN-OTHER-NUMBER
  it.each<Pass>([
    ['汉字数字', zh(`${L},非三十二个。`), L, '24'],
    ['汉字数字,没有单位', zh(`${L},非三十二。`), L, '24'],
    ['汉字数字,一位', zh(`${L},非六个。`), L, '24'],
    ['两个数', zh(`${L},非 32 个或 48 个。`), L, '24'],
    ['英文 non-', en(`The ${E}, non-32.`), E, '64'],
    ['英文 not', en(`The ${E}, not 32 connections.`), E, '64'],
    ['单位是 bits', en('The mask width is 64 bits, not 32 bits.'), 'width is 64 bits', '64'],
  ])('放行:%s', (_n, text, quote, value) => expect(hitsOf(text, quote, value)).toEqual([]));
  it.each<Block>([
    ['以数字字开头的普通词', zh(`${L},非一线机房。`), L, '24', NU],
    ['非三方', zh(`${L},非三方组件。`), L, '24', NU],
    ['非十分', zh(`${L},非十分必要。`), L, '24', NU],
    ['数只是限定语的一部分', zh(`${L},非 32 位系统。`), L, '24', NU],
    ['英文限定语', en(`The ${E}, non-32-bit hosts.`), E, '64', NU],
    ['英文限定语 not', en(`The ${E}, not 32-bit hosts.`), E, '64', NU],
  ])('拦:%s', (_n, text, quote, value, hits) => expect(hitsOf(text, quote, value)).toEqual(hits));
});

describe('否定词后面是只含符号的行内代码:有宾语', () => {
  // MUTATION-ANCHOR: M-CURN-SYMBOL-CODE
  it.each<Pass>([
    ['引导段', under('取值', '均为固定写法,无 `* +`。'), L, '24'],
    ['引导段,动词', under('取值', '均为固定写法,不使用 `*`。'), L, '24'],
    ['符号本身是句末符', under('取值', '均为固定写法,无 `?`。'), L, '24'],
    ['符号本身是分句符', under('取值', '均为固定写法,无 `[]`、`|` 写法。'), L, '24'],
    ['标题', under('无 `^` `~`'), L, '24'],
    ['英文', under('取值', 'Pinned sizes, no `*`.'), L, '24'],
    ['同句', zh(`${L},无 \`* +\`。`), L, '24'],
  ])('放行:%s', (_n, text, quote, value) => expect(hitsOf(text, quote, value)).toEqual([]));
  it.each<Block>([
    ['只有「无」', under('取值', '均为固定写法,无。'), L, '24', NU],
    ['只有「不用」', under('取值', '均为固定写法,不用。'), L, '24', NU],
    ['反引号里的「无」', under('取值', '均为固定写法,`无`。'), L, '24', NU],
    ['符号没写成代码', under('取值', '均为固定写法,无 +。'), L, '24', NU],
    ['反引号是转义的', under('取值', '均为固定写法,无 \\`+\\`。'), L, '24', NU],
    ['效力词不看宾语', under('取值', '均为固定写法,禁止 `*`。'), L, '24', NU],
    ['英文祈使句不看宾语', under('Do not use`+`'), L, '24', NU],
    ['同句只有「无」', zh(`${L},无。`), L, '24', NU],
  ])('拦:%s', (_n, text, quote, value, hits) => expect(hitsOf(text, quote, value)).toEqual(hits));
});

describe('统领文字里作定语的否定', () => {
  // MUTATION-ANCHOR: M-CURN-ATTRIBUTIVE
  it.each<Pass>([
    ['并列的后一项', under('等待中的任务与不合格的归档文件'), L, '24'],
    ['单独一项', under('不合格的归档文件'), L, '24'],
    ['介词之后', under('关于未核实的工单'), L, '24'],
    ['两处定语', under('未授权的访客、不合格的工单'), L, '24'],
    ['引导段', under('取值', '本节整理不合格的归档文件。'), L, '24'],
    ['英文 non-', under('Non-compliant archives'), L, '24'],
    ['英文 invalid', under('Running jobs and invalid archives'), L, '24'],
  ])('修饰另一个名词,放行:%s', (_n, text, quote, value) =>
    expect(hitsOf(text, quote, value)).toEqual([]),
  );
  // MUTATION-ANCHOR: M-CURN-VALUE-NOUN
  it.each([
    ...['不支持的版本', '不合规的取值', '未验证的参数', '未核实的上限', '不推荐的做法'],
    ...[
      '不合格的归档文件与取值',
      '不合格的归档文件、版本',
      '不合格的归档文件:版本',
      '未核实的归档文件, 取值',
      '未核实的吞吐量',
      '未验证的归档方案',
    ],
    ...['Unsupported versions', 'Non-compliant values', 'Invalid archives, versions and flags'],
  ])('修饰的是值的统称,拦:%s', (s) => expect(hitsOf(under(s), L, '24')).toEqual(NU));
  it.each([
    ...['归档文件不合格', '以下内容不合规', '不合格的归档文件不予采纳', '不合格归档文件'],
    // 判断句、来源:说的是后面的值本身
    ...['均为未核实的归档文件', '摘自未核实的会议纪要', '不合格的', '都成了未核实的归档文件'],
    ...['请勿使用未核实的归档文件', '以下未核实的归档文件', '非华东的机房'],
    ...['Archives are non-compliant', 'Unsupported in all regions', 'Do not use invalid archives'],
    ...['Taken from invalid archives', 'Extracted out of invalid archives'],
    ...['List of invalid archives', 'Non-production clusters'],
    ...['Both remain invalid regardless', 'Invalid regardless', 'All became invalid archives'],
  ])('谓语、来源、范围限定与分不清的,拦:%s', (s) => expect(hitsOf(under(s), L, '24')).toEqual(NU));
  it.each([
    ['逗号后', `${'+'.repeat(100_000)}备用机房没有跟进。`],
    ['数之后', `32${'+'.repeat(100_000)}备用机房没有跟进。`],
    ['「非」后的数带很长的点', `非 32${'.'.repeat(100_000)}1x2y`],
    ['「not」后的数带很长的点', `not 32${'.'.repeat(100_000)}x y`],
  ])('很长的符号串不会拖垮判断:%s', (_n, s) => {
    const t0 = performance.now();
    guard(zh(`${L},${s}`), L, '24');
    guard(under(s), L, '24');
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
  it('同一句里后面的话太长,看不全有没有统称:拦', () => {
    const tail = (n: number): string => ',甲'.repeat(n);
    expect(hitsOf(under(`不合格的归档文件${tail(8)}`), L, '24')).toEqual([]);
    expect(hitsOf(under(`不合格的归档文件${tail(9)}`), L, '24')).toEqual(NU);
  });
  it('很长的标题不会拖垮判断', () => {
    const t0 = performance.now();
    expect(hitsOf(under(`${'尚'.repeat(60_000)}不合格的归档文件`), L, '24')).toEqual(NU);
    expect(hitsOf(under('不合格的'.repeat(15_000)), L, '24')).toEqual(NU);
    expect(performance.now() - t0).toBeLessThan(5_000);
  });
});
