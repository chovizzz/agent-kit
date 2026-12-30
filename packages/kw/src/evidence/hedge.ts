/** 否定 / 草案 / 拟议词表(版本化;CONTRACT §5.4)。zh 子串匹配;en 词边界、大小写不敏感。 */
export const HEDGE_LEXICON_VERSION = 1;

export const HEDGE_ZH = [
  '不',
  '未',
  '没有',
  '非',
  '无需',
  '草案',
  '拟',
  '拟议',
  '计划',
  '待',
  '暂定',
  '可能',
  '考虑',
];
export const HEDGE_EN = [
  'not',
  'no longer',
  'never',
  'draft',
  'proposed',
  'pending',
  'tentative',
  'planned',
  'may',
  'might',
  'TBD',
  'WIP',
];

const EN_RE = new RegExp(
  `(?<![A-Za-z0-9_])(?:${HEDGE_EN.map((w) => w.replace(/ /g, '\\s+')).join('|')})(?![A-Za-z0-9_])`,
  'iu',
);

export function isHedgedText(text: string, language: 'zh' | 'en'): boolean {
  // MUTATION-ANCHOR: M-HEDGE
  if (language === 'zh') return HEDGE_ZH.some((w) => text.includes(w));
  return EN_RE.test(text);
}

/**
 * ---- 以下只用于 `stated` 来源(CONTRACT §24、§28)。v1 词表与 `isHedgedText` 是 `explicit` 来源的签发规则,不得改动。----
 * 两种语言的词表总是都查。中文在去掉空白后按子串匹配,英文按字母数字边界匹配。
 * 词表只用合成夹具与 `judge-quality/dev.json` 调整。
 */
export const STATED_LEXICON_VERSION = 3;

/** 草案、拟议、将来时与不确定语气。`拟`、`未定` 另有排除写法,见 `DRAFT_ZH_RE`。 */
export const DRAFT_ZH_V2 = [
  '草案',
  '草稿',
  '草拟',
  '初稿',
  '拟议',
  '提案',
  '提议',
  '建议',
  '征求意见',
  '暂定',
  '待定',
  '待确认',
  '待审',
  '待批',
  '待评审',
  '待讨论',
  '待生效',
  '待实施',
  '有待',
  '尚待',
  '审批中',
  '审核中',
  '评审中',
  '讨论中',
  '规划中',
  '未决',
  '未批准',
  '未确认',
  '未生效',
  '未发布',
  '未上线',
  '尚未',
  '试行',
  '考虑',
  '可能',
  '或许',
  '也许',
  '大概',
  '似乎',
  '疑似',
  '猜测',
  '假设',
  '计划',
  '打算',
  '预计',
  '预期',
  '即将',
  '将要',
  '将于',
  '将会',
  '将在',
  '将从',
  '将改',
  '将被',
];
export const DRAFT_EN_V2 = [
  'draft',
  'drafts',
  'drafted',
  'proposed',
  'proposal',
  'proposals',
  'propose',
  'proposes',
  'suggested',
  'pending',
  'tentative',
  'tentatively',
  'provisional',
  'planned',
  'planning',
  'plan to',
  'plans to',
  'may',
  'might',
  'could',
  'maybe',
  'perhaps',
  'possibly',
  'probably',
  'likely',
  'considering',
  'under consideration',
  'under discussion',
  'under review',
  'in review',
  'awaiting',
  'awaits',
  'will',
  'going to',
  'intend to',
  'intends to',
  'if approved',
  'once approved',
  'subject to approval',
  'not yet',
  'to be determined',
  'to be confirmed',
  'to be decided',
  'TBD',
  'TBC',
  'TODO',
  'WIP',
];

/** 旧值标记,强:出现在值所在分句就足以说明这个值已经过时。 */
export const STALE_ZH = [
  '此前',
  '先前',
  '从前',
  '曾',
  '原为',
  '原来',
  '原先',
  '原本',
  '原值',
  '原定',
  '旧值',
  '旧版',
  '旧的',
  '老版',
  '上一版',
  '前一版',
  '历史值',
  '历史版本',
  '历史配置',
  '过时',
  '作废',
  '废弃',
  '废止',
  '弃用',
  '淘汰',
  '不再',
  '已停用',
  '已失效',
  '已过期',
  '已到期',
  '已下线',
  '已下架',
  '已取消',
  '已撤销',
  '已撤回',
  '已归档',
  '已替换',
  '被替',
  '被取代',
  '被撤销',
  '被撤回',
  '有效期至',
  '有效期到',
  '截至',
  '截止到',
  '为止',
  '当时',
];
export const STALE_EN = [
  'previously',
  'previous',
  'formerly',
  'former',
  'originally',
  'historically',
  'used to',
  'deprecated',
  'obsolete',
  'outdated',
  'superseded',
  'retired',
  'discontinued',
  'archived',
  'expired',
  'no longer',
  'legacy',
  'as of',
  'at the time',
  'prior to',
  'has been removed',
  'was removed',
];
/** 旧值标记,弱:也常有别的意思,只说明「陈旧与否不清」。 */
export const STALE_WEAK_ZH = [
  '之前',
  '以前',
  '过去',
  '早期',
  '历史',
  '旧',
  '临时',
  '暂时',
  '暂为',
  '撤销',
  '撤回',
];
export const STALE_WEAK_EN = [
  'was',
  'were',
  'had',
  'old',
  'until',
  'till',
  'temporary',
  'temporarily',
  'for now',
];

/** 改动动词:跟在值后面(同句)时,前面的值是改动之前的值。 */
export const CHANGE_ZH = [
  '改为',
  '改成',
  '改到',
  '改至',
  '调整为',
  '调整到',
  '调整至',
  '变更为',
  '变为',
  '变成',
  '更新为',
  '升级为',
  '升级到',
  '替换为',
  '换成',
  '换为',
  '提高到',
  '提升到',
  '提升至',
  '降到',
  '降至',
  '降低到',
  '迁移到',
  '迁移至',
];
export const CHANGE_EN = [
  'changed',
  'changes to',
  'replaced',
  'replaces',
  'raised',
  'lowered',
  'increased',
  'decreased',
  'reduced',
  'updated',
  'upgraded',
  'migrated',
  'switched',
  'moved',
];

/** 否定词。中文单字按子串匹配;`NEGATION_ZH_HARMLESS` 里的固定词先剔除。 */
export const NEGATION_ZH = ['不', '未', '没', '无', '非', '否', '勿', '莫', '禁止', '严禁', '拒绝'];
export const NEGATION_ZH_HARMLESS = ['非常', '不仅', '不但', '无论', '不论'];
export const NEGATION_EN = [
  'not',
  'no',
  'non',
  'never',
  'none',
  'neither',
  'nor',
  'without',
  'cannot',
  'dont',
  'doesnt',
  'isnt',
  'arent',
  'cant',
  'wont',
  'shouldnt',
  'mustnt',
  'didnt',
  'wasnt',
  'werent',
  'couldnt',
  'wouldnt',
  'hasnt',
  'havent',
  'hadnt',
  'forbid',
  'forbids',
  'forbidden',
  'prohibit',
  'prohibits',
  'prohibited',
  'disallow',
  'disallows',
  'disallowed',
  'ban',
  'banned',
  'deny',
  'denies',
  'denied',
  'unsupported',
  'invalid',
  'incorrect',
  'wrong',
  'false',
];
/** 比较类写法:含否定字,但说的是上下限,不是在否定这个值;只算「意味不清」。 */
export const BOUND_PHRASES = [
  '不超过',
  '不超出',
  '不多于',
  '不少于',
  '不低于',
  '不高于',
  '不大于',
  '不小于',
  '不晚于',
  '不早于',
  '不足',
  'no more than',
  'not more than',
  'no less than',
  'not less than',
  'no later than',
  'no fewer than',
  'not exceed',
  'not exceeding',
];
/** 驳斥语:否定的是别处的整句话。 */
export const REFUTE_ZH = [
  '不对',
  '不正确',
  '不准确',
  '不成立',
  '不属实',
  '不适用',
  '不可用',
  '并非如此',
  '有误',
  '误传',
  '是错误的',
  '都是错',
  '是错的',
];
export const REFUTE_EN = [
  'incorrect',
  'wrong',
  'untrue',
  'inaccurate',
  'myth',
  'misconception',
  'does not apply',
  'do not apply',
  'no longer applies',
  'no longer apply',
];

/** 文件开头(文件头元数据与前几行)的强标记:对整个文件生效,所以不收「可能」「计划」这类常用词。 */
export const HEAD_DRAFT_ZH = [
  '草案',
  '草稿',
  '初稿',
  '拟议',
  '提案',
  '提议',
  '征求意见',
  '暂定',
  '待定',
  '待确认',
  '待审',
  '待批',
  '待评审',
  '审批中',
  '审核中',
  '评审中',
  '讨论中',
  '未批准',
  '未生效',
  '尚未生效',
  '尚未批准',
];
export const HEAD_DRAFT_EN = [
  'draft',
  'drafted',
  'proposed',
  'proposal',
  'pending',
  'tentative',
  'provisional',
  'under review',
  'in review',
  'under discussion',
  'TBD',
  'WIP',
];
export const HEAD_STALE_ZH = [
  '作废',
  '废弃',
  '废止',
  '弃用',
  '过时',
  '已停用',
  '已失效',
  '已过期',
  '已归档',
  '已撤销',
  '已撤回',
  '不再维护',
  '不再适用',
  '被取代',
  '被替代',
  '有效期至',
  '有效期到',
  '到期日',
  '失效日期',
  '失效时间',
];
export const HEAD_STALE_EN = [
  'deprecated',
  'obsolete',
  'outdated',
  'superseded',
  'retired',
  'archived',
  'withdrawn',
  'rejected',
  'expired',
  'expires',
  'expiry',
  'expiration',
  'valid until',
  'valid_until',
  'valid-until',
  'valid till',
  'valid_till',
  'valid-till',
  'valid to',
  'valid_to',
  'valid-to',
  'end of life',
  'end-of-life',
  'end_of_life',
  'no longer maintained',
];

/** 匹配前的统一写法:NFKC、小写、去掉不可见字符与强调符、折叠空白。 */
export function foldText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Cf}*`]/gu, '')
    .replace(/\s+/gu, ' ');
}

export type Lexicon = { zh: RegExp | null; en: RegExp | null };

const esc = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const zhRe = (words: readonly string[]): RegExp | null =>
  words.length === 0 ? null : new RegExp(words.map(esc).join('|'), 'u');
const enRe = (words: readonly string[]): RegExp | null =>
  words.length === 0
    ? null
    : new RegExp(
        `(?<![a-z0-9])(?:${words.map((w) => esc(w.toLowerCase())).join('|')})(?![a-z0-9])`,
        'u',
      );

/** 「模拟」「虚拟」「拟合」「拟人」不是拟议;「未定义」不是未定。 */
const DRAFT_ZH_RE = new RegExp(
  `${DRAFT_ZH_V2.map(esc).join('|')}|(?<![模虚])拟(?![合人])|未定(?!义)`,
  'u',
);
export const DRAFT: Lexicon = { zh: DRAFT_ZH_RE, en: enRe(DRAFT_EN_V2) };
export const STALE: Lexicon = { zh: zhRe(STALE_ZH), en: enRe(STALE_EN) };
export const STALE_WEAK: Lexicon = { zh: zhRe(STALE_WEAK_ZH), en: enRe(STALE_WEAK_EN) };
export const CHANGE: Lexicon = { zh: zhRe(CHANGE_ZH), en: enRe(CHANGE_EN) };
export const REFUTE: Lexicon = { zh: zhRe(REFUTE_ZH), en: enRe(REFUTE_EN) };
export const HEAD_DRAFT: Lexicon = { zh: zhRe(HEAD_DRAFT_ZH), en: enRe(HEAD_DRAFT_EN) };
export const HEAD_STALE: Lexicon = { zh: zhRe(HEAD_STALE_ZH), en: enRe(HEAD_STALE_EN) };

export function hitsLexicon(text: string, lex: Lexicon): boolean {
  const folded = foldText(text);
  // 中文去掉空白再查:换行、空格不能把一个词切开
  return lex.zh?.test(folded.replace(/ /g, '')) === true || lex.en?.test(folded) === true;
}

/** 「不断增长」不是否定;「不断开」「不断电」是。 */
const HARMLESS_RE = new RegExp(
  `${NEGATION_ZH_HARMLESS.map(esc).join('|')}|不断(?!开(?![发启展拓])|连(?!续)|[电网链言线流供裂])`,
  'gu',
);
const NEG_ZH_RE = zhRe(NEGATION_ZH) as RegExp;
const NEG_EN_SRC = `(?<![a-z0-9])(?:${NEGATION_EN.map(esc).join('|')}|[a-z]{1,8}n['\u2019]t)(?![a-z0-9])`;
const NEG_EN_RE = new RegExp(NEG_EN_SRC, 'u');
const BOUND_RE = new RegExp(BOUND_PHRASES.map(esc).join('|'), 'gu');

function negated(folded: string, drop: RegExp | null): boolean {
  const zh = folded.replace(/ /g, '');
  const cut = (t: string): string => (drop === null ? t : t.replace(drop, '\u0000'));
  return NEG_ZH_RE.test(cut(zh).replace(HARMLESS_RE, '\u0000')) || NEG_EN_RE.test(cut(folded));
}

/** 有任何否定词(比较类写法也算)。 */
export function hasNegation(text: string): boolean {
  return negated(foldText(text), null);
}

/** 去掉比较类写法之后仍有否定词。 */
export function hasPlainNegation(text: string): boolean {
  return negated(foldText(text), BOUND_RE);
}

const AFTER_ZH_RE = new RegExp(
  `^(?:已|也|仍|均|都|就|又|还|则|是|经|被)*(?:${NEGATION_ZH.map(esc).join('|')})`,
  'u',
);
const AFTER_EN_RE = new RegExp(
  `^ ?(?:(?:is|are|was|were|has|have|had|be|been|also|still|already|which|that|does|do|did) )*${NEG_EN_SRC}`,
  'u',
);

/** 否定词紧跟在开头(中间只允许空白、引号与虚词):「5 已不允许」「5 is not allowed」。 */
export function startsWithNegation(text: string): boolean {
  const folded = foldText(text)
    // 引号去掉,词中间的撇号留着(isn't)
    .replace(/["“”「」『』_~]|(?<![a-z])['’‘]|['’‘](?![a-z])/gu, '')
    .replace(BOUND_RE, '\u0000');
  const zh = folded.replace(/ /g, '').replace(BOUND_RE, '\u0000').replace(HARMLESS_RE, '\u0000');
  return AFTER_ZH_RE.test(zh) || AFTER_EN_RE.test(folded);
}

/**
 * ---- 否定的效力(CONTRACT §28)。----
 * 与值不在同一分句的否定,只有命中下面的词表或写法才拦。每条都只在文字本身含否定词时才查,
 * 所以这里不收「废弃」「deprecated」一类:它们归旧值词表。
 */

/** 查效力之前的写法:中文去掉引号与空白;英文把强调符、下划线、连字符当空格,撇号统一。 */
function effectForms(text: string): { zh: string; en: string } {
  const folded = foldText(text).replace(/["“”「」『』]/gu, '');
  return {
    zh: folded.replace(/[ _~]/gu, ''),
    en: folded
      .replace(/[\u2018\u2019]/gu, "'")
      .replace(/[_~-]/gu, ' ')
      .replace(/ +/gu, ' '),
  };
}

/** 说的是「这个值算不算数」的谓语:前面有否定词即是效力否定(不支持、未经确认、并不适用)。 */
const EFFECT_PRED_ZH = [
  ...['支持', '允许', '许可', '准许', '适用', '适合', '适宜', '可用', '兼容', '有效', '生效'],
  ...['确认', '核实', '核对', '验证', '证实', '复核', '审核', '审批', '批准', '评审', '测试'],
  ...['认可', '认定', '授权', '定稿', '敲定', '拍板', '落实', '同意', '采纳', '接受', '达成'],
  ...['推荐', '建议', '提倡', '鼓励', '保证', '承诺', '担保', '作数', '算', '作准', '为准'],
  ...['属实', '真实', '准确', '正确', '成立', '合法', '合规', '合格', '可靠', '可信', '安全'],
  ...['得到', '维护', '用于', '作为', '视为', '当作', '起作用', '管用', '奏效', '好使', '值得'],
  ...['合适', '合理', '妥', '靠谱', '确切', '商定', '在用', '投产'],
  ...['确定', '清楚', '明确', '一定', '稳定', '是', '属于', '等于', '代表'],
];
/** 可以带自己宾语的动词:「不使用通配写法」否定的是宾语;后面没有宾语(或只是指代)时才算效力否定。 */
const EFFECT_VERB_ZH = [
  ...['使用', '采用', '选用', '启用', '引用', '沿用', '执行', '实施', '实现', '提供', '发布'],
  ...['上线', '部署', '落地', '合入', '合并', '通过', '纳入', '列入', '计入', '收录', '覆盖'],
  ...['包含', '包括', '含', '用', '做', '行'],
];
/** 「不要在生产环境使用」一类:情态词之后不远处是使用类动词。 */
const USE_ZH =
  '使用|采用|选用|启用|引用|沿用|套用|参考|参照|依赖|照搬|照抄|相信|当作|当成|作为|视为|设为|设成|填写|填入|用(?![户例途量])';
const NEG_PREFIX_ZH = '(?:不|未|没有|没|无法|无人|没人)';
const EFFECT_ZH_RE = new RegExp(
  [
    `${NEG_PREFIX_ZH}(?:再|会|能|被|予以?|经过?|正式|最终|进行|完成|受)*(?:${EFFECT_PRED_ZH.join('|')})`,
    `${NEG_PREFIX_ZH}(?:再|会|能|被)*(?:${EFFECT_VERB_ZH.join('|')})(?:$|[的了过此该这它]|上$|其(?![他它余中])|本(?:值|项|表|节|条)|上述|以下|下列|以上)`,
    `(?:不要|不得|不应|不该|不能|不可以?|不许|不准|不宜|勿|莫)(?:$|.{0,8}?(?:${USE_ZH}))`,
    `(?:不|未|没有?)在.{0,8}?(?:${USE_ZH}|部署|上线|生效)`,
    '不再|不予|不许|不准(?!确)|不宜|未经|未获|未被|未得|未予',
    '不可(?:用|使|采|选|取|行|靠|信|接受)',
    '无效|无法(?:使用|采用)|无人(?!值守|机|驾)|没人|没有人|无权',
    '(?:无|没有?)(?:任何)?(?:依据|根据|共识|定论|结论|把握|意义|效力|效果|作用|支持|授权)',
    '(?:尚|还|仍|暂|至今)(?:然|时|且)?(?:没|无|未|不)',
    '并非|绝非|决非|禁止|严禁|拒绝(?:使用|采用|接受)|否决|否认',
    '非(?:目标|正式|官方|最终|法(?!国)|生产|线上|现行|标准|推荐|建议|默认|定稿|有效|本期|范围)',
    '不(?:同|一样|一致)$|没有$',
  ].join('|'),
  'u',
);

const NEG_PREFIX_EN =
  "(?:not|never|no longer|cannot|[a-z]{1,8}n't|dont|doesnt|isnt|arent|cant|wont|shouldnt|mustnt|didnt|wasnt|werent)";
const EFFECT_FILL_EN =
  'be|been|being|yet|ever|to|officially|formally|actually|really|also|currently|generally|considered|it|them|this|that|these|those|the|a|an|any|is|are|fully|directly';
const EFFECT_PRED_EN = [
  'support(?:s|ed)?|allow(?:s|ed)?|permit(?:s|ted)?|available|applicable|appl(?:y|ies|ied)|valid',
  'enforced?|us(?:e|ed|ing|able)|recommend(?:ed)?|rel(?:y|ied)|final|official|confirmed|approved',
  'accept(?:ed|able)?|correct|right|true|accurate|real|active|effective|enabled?|in (?:use|effect|force)',
  'work(?:s|ing)?|guaranteed?|authoritative|current|default|deployed|shipped|released|merged',
  'implemented|adopted|honou?red|verified|reviewed|tested|the case|safe|suitable|intended|meant',
  'live|rolled out|ready|finali[sz]ed|signed off|agreed|in place|ratified|authori[sz]ed|endorsed',
  'compatible|trust(?:ed)?|binding|for|in|on|at|under',
].join('|');
const EFFECT_EN_RE = new RegExp(
  `(?<![a-z0-9'])(?:${[
    `${NEG_PREFIX_EN}(?: (?:${EFFECT_FILL_EN})){0,3} (?:${EFFECT_PRED_EN})`,
    'unsupported|invalid|incorrect|wrong|false|forbid(?:s|den)?|prohibit(?:s|ed)?|disallow(?:s|ed)?|banned|den(?:y|ies|ied)',
    'no one|none of|no such|no (?:approval|confirmation|sign ?off|support|guarantee|effect|evidence|consensus|agreement|decision)',
    'without (?:approval|confirmation|sign ?off|support|guarantee|evidence|review|agreement)',
    'non (?:goals?|production|prod|final|binding|normative|existent|compliant|standard|default|official)',
  ].join('|')})(?![a-z0-9])`,
  'u',
);

/** 整个分句只有否定词:「无」「不用」「否」「no」「none」。 */
const BARE_NEG_RE =
  /^[^\p{L}\p{N}]*(?:(?:不用|不要|不行|不对|不|未|没有|没|无|否|非|勿|not|no|none|neither|nor|never|cannot|without|false|[a-z]{1,8}n't|了)[^\p{L}\p{N}]*)+$/u;
/** 汉字数字:至少两位,或一位后面是「个」或结尾。「一线」「三方」「十分」不是数。 */
const HAN_NUMBER =
  '(?:[一二两三四五六七八九][十百千万亿]|十[一二三四五六七八九万亿])[〇零一二两三四五六七八九十百千万亿]*|[二两三四五六七八九十](?=个|[^\\p{L}\\p{N}]*$)';
const QUANTITY = `["'$]?(?:\\d+(?:[.,:]+\\d+)*%?|${HAN_NUMBER})(?: ?(?:个\\p{Script=Han}{0,3}|\\p{Script=Han}{1,2}|(?!bit(?![a-z]))[a-z]+(?:(?:/| per )[a-z]+)?))?`;
/** 后面直到结尾只是另一个数,可带单位。 */
const ONLY_NUMBER = `${QUANTITY}(?: ?(?:or|nor|and|[或和及]) ?${QUANTITY})*[^\\p{L}\\p{N}\\0]*$`;
/** 分句以「非」「not」「non-」开头,后面不只是另一个数:限定前文的适用范围(「24,非生产环境」)。 */
// MUTATION-ANCHOR: M-CURN-OTHER-NUMBER(去掉 ONLY_NUMBER -> 「24,非三十二个」「64, non-32」被拦)
const HEAD_NEG_ZH_RE = new RegExp(`^[^\\p{L}\\p{N}\\0]*非(?!常|空|零|功能|${ONLY_NUMBER})`, 'u');
const HEAD_NEG_EN_RE = new RegExp(
  `^[^a-z0-9\\0]*(?:(?:no|not|never|none) )*(?:not (?!${ONLY_NUMBER})|non (?!functional|empty|zero|${ONLY_NUMBER}))`,
  'u',
);
/** 分句停在否定词上,被否定的话在切点之后(「Do not, under any circumstances, use」)。 */
const CUT_SHORT_RE = new RegExp(
  `(?:(?:不|未|没有?|勿|无法)(?:再|会|能|被|应|可|予)*|(?<![a-z0-9'])${NEG_PREFIX_EN}(?: (?:${EFFECT_FILL_EN}))*)[^\\p{L}\\p{N}\\0]*$`,
  'u',
);

/** 分句里的否定说的是效力:命中词表、只有否定词,或以限定式的否定开头。`open`:分句后面还有话。 */
export function negatesEffect(clause: string, open: boolean): boolean {
  if (!hasNegation(clause)) return false;
  const { zh, en } = effectForms(clause);
  // MUTATION-ANCHOR: M-CURN-EFFECT(去掉任一半 -> 「禁止使用下列参数」「do not use these values」照常提升)
  if (EFFECT_ZH_RE.test(zh) || EFFECT_EN_RE.test(en)) return true;
  // MUTATION-ANCHOR: M-CURN-CUT-SHORT(去掉 -> 标题「Do not, under any circumstances, use」不拦)
  if (open && (CUT_SHORT_RE.test(zh) || CUT_SHORT_RE.test(en))) return true;
  // MUTATION-ANCHOR: M-CURN-BARE-NEG(去掉 -> 同行的「否」、标题「非默认取值」不拦)
  return BARE_NEG_RE.test(en) || HEAD_NEG_ZH_RE.test(zh) || HEAD_NEG_EN_RE.test(en);
}

/** 后面那些值的统称,以及分不清是不是统称的名词。中文按子串,宁可多收。 */
const VALUE_NOUN_ZH = [
  '[值数量限额式法版型率键]|项(?!目)|名称|地址|端口|账号|编号|配置|设置|设定|方案|策略|规则|规格|规范|标准',
  '默认|内容|条目|类别|种类|模型|平台|系统|环境|场景|范围|情况|情形|条件|要求|功能|特性|命令|接口|协议',
  '字段|变量|属性|组件|插件|依赖|工具|软件|示例|例子|结论|结果|说明|约定|决定|部分|东西|记录|选项',
  '以[上下]|[这那其该此]',
].join('|');
const VALUE_NOUN_EN = [
  'value|param|parameter|argument|config|configuration|setting|version|release|option|flag|syntax|usage|use',
  'form|format|way|method|approach|approache|practice|pattern|limit|cap|threshold|quota|number|size|default',
  'field|key|variable|name|type|mode|kind|range|unit|case|item|entry|entrie|combination|example|platform',
  'environment|system|model|port|protocol|algorithm|feature|command|tool|package|library|librarie|dependency',
  'dependencie|plugin|component|setup|choice|figure|amount|count|rate|level|spec|rule|property|propertie',
  'attribute|constant|one|thing|content|part|tier|plan|url|path|addresse|id|record|result',
  'these|those|this|that|following|below|above',
].join('|');
const VALUE_NOUN_RE = new RegExp(`${VALUE_NOUN_ZH}|(?<![a-z])(?:${VALUE_NOUN_EN})s?(?![a-z])`, 'u');
const NEG_STOP_ZH = '[不未没无非否勿莫]|禁止|严禁|拒绝';
/**
 * 「不合格的归档文件」:否定作定语。只认能确认的前文(段首、并列词、「关于」「处理」一类),
 * 「均为」「摘自」「成了」等一律不认;「非…的」多半在限定范围,也不认。
 */
const ATTRIBUTIVE_ZH_RE = new RegExp(
  `(?=[不未没无]|禁止|严禁|拒绝)(?<=(?:^[^\\p{L}\\p{N}]{0,8}|[与和及或对]|关于|对于|[另还]有|[处整清管]理|排查|统计|列出|汇总|收集|删除|检查|查看)[尚还仍暂 ]{0,3})(?:[不未没无]|禁止|严禁|拒绝)(?:(?!${NEG_STOP_ZH}|的).){1,16}的(?! ?[是有就都也均])(?:(?!${NEG_STOP_ZH}).)*?\\p{Script=Han}(?=[^\\p{L}\\p{N}]*(?:$|${NEG_STOP_ZH}|[a-z]))`,
  'gu',
);
const NOT_NOUN_EN =
  '(?:in|on|at|for|by|to|of|via|per|over|than|as|and|or|nor|but|since|until|with|within|without|from|under|outside|inside|during|after|before|among|between|because|when|if|is|are|was|were|has|does|its|us|status|always|sometimes|perhaps|nowadays|means|[a-z]+wards?|[a-z]*ss)(?![a-z])';
const ADJECTIVE_EN =
  '(?:unsupported|invalid|incorrect|wrong|forbidden|prohibited|disallowed|banned|denied|non[- ](?:compliant|conforming|conformant|functional|existent))';
/** 「invalid archives」:段首或并列词之后的形容词,后面至多隔两个词就是复数名词。 */
const ATTRIBUTIVE_EN_RE = new RegExp(
  `(?=${ADJECTIVE_EN})(?<=(?:^[^\\p{L}\\p{N}]{0,8}|(?<![a-z])(?:and|or|with|for|about|handling|removing|finding|skipping) )(?:(?:the|all|any|some) )?)${ADJECTIVE_EN}(?: (?!${NOT_NOUN_EN})[a-z]+){0,2} (?!${NOT_NOUN_EN})[a-z]{2,}s(?![a-z])`,
  'gu',
);
/** 统领文字里的否定都只是别的名词的定语:连同后文 `more` 都没有值的统称,去掉这些定语后也不再有效力否定。 */
export function negatesOtherNoun(phrase: string, more: string): boolean {
  const t = foldText(phrase);
  // MUTATION-ANCHOR: M-CURN-VALUE-NOUN(去掉 -> 「不支持的版本」「unsupported versions」标题下的值照常提升)
  if (VALUE_NOUN_RE.test(t) || VALUE_NOUN_RE.test(foldText(more))) return false;
  // MUTATION-ANCHOR: M-CURN-ATTRIBUTIVE(不去掉定语 -> 标题「等待中的任务与不合格的归档文件」下面的值被拦)
  const rest = t.replace(ATTRIBUTIVE_ZH_RE, '\u0001').replace(ATTRIBUTIVE_EN_RE, '\u0001');
  return !negatesEffect(rest, true);
}

/** 与值同句的其余分句另查:笼统的禁止语气,与以代词开头、回指前文的否定。 */
const PROHIBIT_ZH_RE = /不要|不得|不应|不该|不能|不可(?![变见逆分少])|勿|莫(?!名)/u;
const PROHIBIT_EN_RE =
  /(?<![a-z])(?:(?:must|should|shall|may) not|(?:must|should|shall)n'?t)(?![a-z])|^[^a-z0-9\0]*(?:(?:and|so|but|please) )*(?:do not|don'?t)(?![a-z])/u;
const PRONOUN_ZH_RE =
  /^[^\p{L}\p{N}\0]*(?:而且?|且|并且|同时|因此|所以|故|即)?(?:这|那|此(?![外时后前处类])|该|其(?![他它余中次实])|它|前者|后者|本[值项条]|上述|以上)/u;
const PRONOUN_EN_RE =
  /^[^a-z0-9\0]*(?:(?:and|so|as|but) )*(?:this|that|which|it|they|these|those|its|such)(?![a-z])/u;
export function negatesBackward(clause: string): boolean {
  if (!hasNegation(clause)) return false;
  const { zh, en } = effectForms(clause);
  // MUTATION-ANCHOR: M-CURN-PROHIBIT(去掉 -> 「为 5,不得改大」一类禁止语气不拦)
  if (PROHIBIT_ZH_RE.test(zh) || PROHIBIT_EN_RE.test(en)) return true;
  // MUTATION-ANCHOR: M-CURN-PRONOUN(去掉 -> 「为 5,这没有写进配置」不拦)
  return PRONOUN_ZH_RE.test(zh) || PRONOUN_EN_RE.test(en);
}

/** 统领文字里,提到后文(以下、这些、following)的分句同时有否定:否定的就是后文。 */
const FORWARD_RE =
  /以下|下列|下述|下表|下面|下方|下文|如下|这些|这组|这几|上述|以上|(?<![a-z])(?:following|below|these|those|above)(?![a-z])/u;
export function negatesForward(clause: string): boolean {
  // MUTATION-ANCHOR: M-CURN-FORWARD(去掉 -> 「以下取值没有写进配置:」统领的值照常提升)
  return hasNegation(clause) && FORWARD_RE.test(foldText(clause));
}

// 「不但」也算:否则在「但」前面插一个「不」反而会放行
const ADVERSE_ZH = '但|不过(?![滤期])|然而|可是|只是|(?<![冷忘推退])却|除非';
const ADVERSE_EN = 'but|however|though|although|except|unless';
const ADVERSE_RE = new RegExp(`${ADVERSE_ZH}|(?<![a-z])(?:${ADVERSE_EN})(?![a-z])`, 'u');
const LIMIT_RE = new RegExp(
  `${ADVERSE_ZH}|除了|除外|仅|只(?!读)|限于|其实|实际上|事实上|(?<![a-z])(?:${ADVERSE_EN}|yet|only|while|whereas|instead|actually|otherwise)(?![a-z])`,
  'u',
);
/** 转折词:其后的否定多半是在收回前面的话。 */
export const turnsBack = (clause: string): boolean => ADVERSE_RE.test(foldText(clause));
/** 转折或限定词(「仅」「只」「only」)。 */
export const limitsBack = (clause: string): boolean => LIMIT_RE.test(foldText(clause));

const FILE_EXT =
  'mdx?|txt|rst|adoc|ya?ml|json[5cl]?|toml|ini|cfg|conf|env|csv|tsv|xml|html?|s?css|[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kt|swift|c|h|cpp|sh|bash|zsh|ps1|sql|proto|tf|lock|log|pdf|docx?|xlsx?|png|jpe?g|svg';
const PATH_FILE = new RegExp(`^[\\p{L}\\p{N}._/\\\\*?~@{}$%#+-]+\\.(?:${FILE_EXT})$`, 'u');
/** 有路径证据:带协议、以 `/ ./ ../ ~/` 开头、以斜线结尾、至少两级,或斜线与通配符并存。 */
const PATH_SLASH =
  /^(?:[a-z][a-z0-9+.-]*:\/\/|\.{0,2}\/|~\/)[\w./*?~@{}$%#+-]+$|^[\w.*?@{}$%#+-]+(?:\/[\w.*?@{}$%#+-]*)*\/$|^[\w.*?@{}$%#+-]+(?:\/[\w.*?@{}$%#+-]+){2,}$|^(?=[^*]*\*)[\w.*?@{}$%#+-]+\/[\w.*?@{}$%#+-]+$/;
/** 多词标识符,首尾有说明它只是个名字的词。`pending_review`、`v3-draft`、`is_draft` 像状态,照常算。 */
const IDENT_WORDS = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+$/;
const IDENT_HEAD = new Set(['max', 'min', 'num', 'list', 'get', 'set', 'count']);
const IDENT_TAIL = new Set(['dir', 'path', 'file', 'files', 'count', 'queue', 'jobs', 'id', 'ids']);

function isCodeName(token: string): boolean {
  const t = token.normalize('NFKC').toLowerCase();
  if (PATH_FILE.test(t) || PATH_SLASH.test(t)) return true;
  if (!IDENT_WORDS.test(t)) return false;
  const words = t.split(/[_-]/);
  return IDENT_HEAD.has(words[0] as string) || IDENT_TAIL.has(words[words.length - 1] as string);
}

/** 转义的字符(原样越过),或同一行内成对的行内代码。 */
const INLINE_CODE_RE = /\\[^\n]|(?<!`)(`+)(?!`)[^`\n]+\1(?!`)/gu;
const FENCE_LINE_RE = /^ {0,3}`{3,}[^`\n]*$/gmu;
/** 逐段改写行内代码。只要还有配不成对的反引号,就说不清哪些字在代码里:原文不动。 */
function mapInlineCode(text: string, to: (code: string) => string): string {
  // MUTATION-ANCHOR: M-CURN-INLINE-CODE(去掉 -> 转义的、跨行错开的反引号也豁免草案词)
  if (text.replace(FENCE_LINE_RE, '').replace(INLINE_CODE_RE, '').includes('`')) return text;
  return text.replace(INLINE_CODE_RE, (all: string, ticks?: string) =>
    ticks === undefined ? all : to(all),
  );
}

/** 行内代码里的路径与标识符换成占位符,只供草案词匹配用;普通词加反引号(`草案`)原样留下。须在 `foldText` 之前做:它会去掉反引号。 */
export function maskCodeNames(text: string): string {
  return mapInlineCode(text, (code) =>
    // MUTATION-ANCHOR: M-CURN-CODE-NAME(一律当作代码名 -> 反引号里的「草案」不再算草案)
    code.replace(/[^\s`]+/gu, (t) => (isCodeName(t) ? '\u0000' : t)),
  );
}

/** 只含符号的行内代码(`* +`、`[]`)换成等长的占位词,两边留空格:它是否定的宾语,不与前后的词粘连,里面的符号也不是分句的切点。 */
export function maskSymbolCode(text: string): string {
  // MUTATION-ANCHOR: M-CURN-SYMBOL-CODE(去掉 -> 「无 `* +`」被当成整个分句只有「无」)
  return mapInlineCode(text, (code) =>
    /[\p{L}\p{N}]/u.test(code) || !/(?!`)[\p{P}\p{S}]/u.test(code)
      ? code
      : ` ${'x'.repeat(code.length - 2)} `,
  );
}
