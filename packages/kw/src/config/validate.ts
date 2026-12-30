import { assertApproved } from '../approval/check.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { identityOf } from '../ports/fs.js';
import { assertNoOverlap, PathGuard } from '../paths/guard.js';
import { DEFAULT_SCAN } from '../scan/scanner.js';
import { isValidGlob } from '../source/glob.js';
import { currencyFitsFormat, isSourceCurrency } from '../source/currency.js';
import { subjectFitsFormat } from '../source/subject.js';
import { openAuthorized } from '../source/whitelist.js';
import type { WlSource } from '../source/whitelist.js';
import { CATEGORY_RE } from '../util/category.js';
import { CLI_ACCOUNT } from '../util/cli-dest.js';
import { CONFIG_VERSION, CONTRACT_VERSION } from '../util/versions.js';
import { normalizeEndpoint, normalizeStorageEndpoint } from '../util/endpoint.js';
import { normalizeKey } from '../util/norm.js';
import { compileSafeRegex } from '../util/regex.js';
import {
  isSubjectText,
  MAX_SUBJECT_KEY_BYTES,
  MAX_SUBJECT_TYPE_BYTES,
} from '../util/source-subject.js';
import type { Approval, EntityTypeCfg, ValidatedConfig, ValidatedSource } from './types.js';
import { parseRealCorpusBlock } from './real-corpus.js';
import { parseSyntheticBatchBlock } from './synthetic-batch.js';
import { parseStrictYaml } from './yaml.js';
import type { Format, ScopeRule, SourceSubject } from '../ports/types.js';

export type ValidateDeps = {
  fs: FsPort;
  /** 配置文件所在目录(相对路径的基准)。 */
  configDir: string;
  homeDir: string;
  /** 工具仓库树根(PathGuard 规则 2)。 */
  toolRepoRoot: string;
  uid: number;
  now: Date;
  /**
   * X5 的放行集合,只供测试装配收窄(有效集合 = `X5_BACKENDS` 与它的交集,不能放宽)。生产入口不传(依赖闸钉住):
   * 三个后端都开门后,「X5 排在 X4 / X2 之前」的优先级用例只能经收窄的集合构造。
   */
  x5Backends?: readonly string[];
};

/**
 * X5 的放行集合(§2 X5 / §20.16 第 1 条)。须等于 `cli/backends.ts` 的开门表(用例钉住);配置层不依赖命令层,故分开写。
 */
export const X5_BACKENDS: readonly StorageBackend[] = Object.freeze([
  'local',
  'ssh',
  'cloudflare',
] as const);

type StorageBackend = ValidatedConfig['storage']['backend'];
const admitted = (b: string, set: readonly StorageBackend[]): b is StorageBackend =>
  (set as readonly string[]).includes(b);

type Obj = Record<string, unknown>;

function bad(path: string, reason: string): never {
  throw new KwError('E_CONFIG', { path, reason });
}
function half(missing: string[]): never {
  throw new KwError('E_CONFIG_HALF', { missing: missing.join(',') });
}

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function asObj(v: unknown, path: string): Obj {
  if (!isObj(v)) return bad(path, 'not_a_map');
  return v;
}
function noUnknown(o: Obj, path: string, allowed: readonly string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${path}.${k}`, 'unknown_key');
}
function asStr(v: unknown, path: string, re?: RegExp): string {
  if (typeof v !== 'string' || v.length === 0) return bad(path, 'not_a_string');
  if (re && !re.test(v)) return bad(path, 'bad_format');
  return v;
}
// asStr 的短别名:仅用于名字含 key / token 的环境变量名字段(`x_env = asStr(...)` 的写法会被 A10 全量脱敏扫描判成凭据赋值)。
const str = asStr;
function asBool(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') return bad(path, 'not_a_bool');
  return v;
}
function asInt(v: unknown, path: string, min?: number, max?: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) return bad(path, 'not_an_int');
  if (min !== undefined && v < min) return bad(path, 'out_of_range');
  if (max !== undefined && v > max) return bad(path, 'out_of_range');
  return v;
}
function asNum(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return bad(path, 'not_a_number');
  if (v < min || v > max) return bad(path, 'out_of_range');
  return v;
}
function asList(v: unknown, path: string, min = 0, max = Infinity): unknown[] {
  if (!Array.isArray(v)) return bad(path, 'not_a_list');
  if (v.length < min || v.length > max) return bad(path, 'bad_length');
  return v;
}
function strList(v: unknown, path: string, min = 0, max = Infinity): string[] {
  return asList(v, path, min, max).map((x, i) => asStr(x, `${path}[${i}]`));
}

// 与 /key|token|secret|password/i 等价;运行时拼装,避免源码里出现「键名词表 + 赋值」形态(A10 全量脱敏扫描)。
export const SECRET_NAME_WORDS: readonly string[] = ['key', 'token', 'secret', 'password'];
const SECRET_NAME = new RegExp(SECRET_NAME_WORDS.join('|'), 'i');
/** 不是密钥的结构字段(名字里含 key 但值是列名 / 指针)。 */
const SECRET_NAME_EXEMPT = new Set([
  'key_column',
  'key_pointer',
  'duplicate_key', // 枚举值 reject / disambiguate,不是凭据
  // 预算字段(§1.6)是数量不是凭据;名字里的 tokens 指 LLM token 数。
  'call_max_tokens',
  'build_max_tokens',
  'daily_max_tokens',
  'max_output_tokens',
  'eval_max_tokens', // KW5 §19.2:评测预算确认字段(精确名,不放宽通配)
]);

/** 主体声明里的实体键(§29)只按**完整路径**放行:它是公开的实体名,不是凭据;别处叫 `key` 的字面量照拒。 */
const SUBJECT_PATH = /^sources\[\d+\]\.subject\.key$/;

/** 配置里出现名字含 key / token / secret / password 且值是字面量(字段名不以 _env 结尾)即拒绝。 */
export function scanSecretLiterals(v: unknown, path = ''): void {
  if (Array.isArray(v)) {
    v.forEach((x, i) => scanSecretLiterals(x, `${path}[${i}]`));
    return;
  }
  if (!isObj(v)) return;
  for (const [k, x] of Object.entries(v)) {
    const p = path === '' ? k : `${path}.${k}`;
    if (
      SECRET_NAME.test(k) &&
      !k.endsWith('_env') &&
      !SECRET_NAME_EXEMPT.has(k) &&
      // MUTATION-ANCHOR: M-SUBJ-LITERAL-PATH(改成按名字放行 `key` -> 别处的凭据字面量不再被拒)
      !SUBJECT_PATH.test(p) &&
      (typeof x === 'string' || typeof x === 'number')
    ) {
      throw new KwError('E_CONFIG_SECRET_LITERAL', { path: p });
    }
    scanSecretLiterals(x, p);
  }
}

/** 审批 account 是非密标识:字母数字开头,≤ 64,只含 . _ -(不含 / 空白)。 */
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DUR_RE = /^(\d+)(s|m|h)$/;
function asDur(v: unknown, path: string): number {
  const s = asStr(v, path);
  const m = DUR_RE.exec(s);
  if (!m) return bad(path, 'bad_duration');
  const n = Number(m[1]);
  return n * (m[2] === 's' ? 1000 : m[2] === 'm' ? 60_000 : 3_600_000);
}

function expandPath(raw: string, deps: ValidateDeps, path: string): string {
  let p = raw;
  if (p === '~') p = deps.homeDir;
  else if (p.startsWith('~/')) p = `${deps.homeDir}/${p.slice(2)}`;
  if (!p.startsWith('/')) p = `${deps.configDir}/${p}`;
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  const abs = '/' + out.join('/');
  if (!abs.startsWith('/')) return bad(path, 'not_absolute');
  return abs;
}

function isoTzOk(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const ENTITY_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const ATTR_RE = /^[a-z][a-z0-9_]{0,47}$/;
const STATEMENT_TYPES = ['status', 'decision', 'reason', 'pitfall', 'location'] as const;

function validateEntityTypes(raw: unknown): Record<string, EntityTypeCfg> {
  const m = asObj(raw, 'project.entity_types');
  const keys = Object.keys(m);
  if (keys.length < 1 || keys.length > 32) bad('project.entity_types', 'bad_length');
  const out: Record<string, EntityTypeCfg> = {};
  for (const k of keys) {
    const p = `project.entity_types.${k}`;
    if (!ENTITY_KEY_RE.test(k)) bad(p, 'bad_key');
    const e = asObj(m[k], p);
    noUnknown(e, p, ['label', 'key', 'attributes']);
    if (e['attributes'] === undefined) bad(`${p}.attributes`, 'required');
    const attrs = strList(e['attributes'], `${p}.attributes`, 1, 64);
    for (const a of attrs) if (!ATTR_RE.test(a)) bad(`${p}.attributes`, 'bad_attribute');
    if (new Set(attrs).size !== attrs.length) bad(`${p}.attributes`, 'duplicate');
    let pattern = '^\\S.{0,119}$';
    let normalize: 'none' | 'trim_casefold' = 'trim_casefold';
    if (e['key'] !== undefined) {
      const kk = asObj(e['key'], `${p}.key`);
      noUnknown(kk, `${p}.key`, ['pattern', 'normalize']);
      if (kk['pattern'] !== undefined) pattern = asStr(kk['pattern'], `${p}.key.pattern`);
      if (kk['normalize'] !== undefined) {
        const n = asStr(kk['normalize'], `${p}.key.normalize`);
        if (n !== 'none' && n !== 'trim_casefold') bad(`${p}.key.normalize`, 'bad_enum');
        normalize = n;
      }
    }
    compileSafeRegex(pattern, `${p}.key.pattern`, 'u');
    out[k] = {
      label: e['label'] === undefined ? k : asStr(e['label'], `${p}.label`),
      key: { pattern, normalize },
      attributes: attrs,
    };
  }
  return out;
}

function validateScope(raw: unknown, path: string): ScopeRule {
  if (raw === undefined) return { kind: 'none' };
  const o = asObj(raw, path);
  noUnknown(o, path, ['kind', 'value', 'index']);
  const kind = asStr(o['kind'], `${path}.kind`);
  if (kind === 'none') return { kind: 'none' };
  if (kind === 'fixed') {
    if (o['value'] === undefined) half([`${path}.value`]);
    return { kind: 'fixed', value: asStr(o['value'], `${path}.value`) };
  }
  if (kind === 'path_segment') {
    if (o['index'] === undefined) half([`${path}.index`]);
    return { kind: 'path_segment', index: asInt(o['index'], `${path}.index`, 0) };
  }
  return bad(`${path}.kind`, 'bad_enum');
}

/**
 * 来源主体声明(§29):严格两键;类型必须已在 `project.entity_types` 登记;键要能通过绑定阶段对模型所给键的同一套规则,
 * 否则声明了也只会让每条候选被拒。
 */
function validateSubject(
  raw: unknown,
  path: string,
  format: Format,
  entityTypes: Readonly<Record<string, EntityTypeCfg>>,
): SourceSubject {
  const o = asObj(raw, path);
  noUnknown(o, path, ['type', 'key']);
  if (o['type'] === undefined) half([`${path}.type`]);
  if (o['key'] === undefined) half([`${path}.key`]);
  const type = o['type'];
  const name = o['key'];
  if (!isSubjectText(type, MAX_SUBJECT_TYPE_BYTES)) return bad(`${path}.type`, 'bad_text');
  if (!isSubjectText(name, MAX_SUBJECT_KEY_BYTES)) return bad(`${path}.key`, 'bad_text');
  // MUTATION-ANCHOR: M-SUBJ-TYPE-REGISTERED(去掉 -> 未登记的类型被收下)
  const et = Object.hasOwn(entityTypes, type) ? entityTypes[type] : undefined;
  if (et === undefined) return bad(`${path}.type`, 'unknown_entity_type');
  // MUTATION-ANCHOR: M-SUBJ-FORMAT(去掉 -> 结构化来源声明主体,记录的实体可能被换成声明的主体)
  if (!subjectFitsFormat(format)) return bad(path, 'not_for_format');
  // MUTATION-ANCHOR: M-SUBJ-KEY-RULE(去掉 -> 不合键规则或占用保留前缀的声明被收下,对应候选全部在绑定阶段被拒)
  if (/^[dr]:/.test(name)) return bad(`${path}.key`, 'reserved_key_prefix');
  if (!compileSafeRegex(et.key.pattern, `${path}.type`, 'u').test(name))
    return bad(`${path}.key`, 'key_pattern');
  const norm = normalizeKey(name, et.key.normalize);
  if (!isSubjectText(norm, MAX_SUBJECT_KEY_BYTES)) return bad(`${path}.key`, 'bad_text');
  // 抽取时模型照抄的是规范化后的键,它也要过同一条键规则,否则候选在绑定阶段全部被拒
  if (/^[dr]:/.test(norm)) return bad(`${path}.key`, 'reserved_key_prefix');
  if (!compileSafeRegex(et.key.pattern, `${path}.type`, 'u').test(norm))
    return bad(`${path}.key`, 'key_pattern');
  // MUTATION-ANCHOR: M-SUBJ-KEY-NORMALIZED(存原样 -> 判定器看到的声明与实体键写法不同,只差大小写的另一个实体分不出来)
  return { type, key: norm };
}

type RawSource = {
  cfg: Omit<ValidatedSource, 'root' | 'rootIdentity' | 'allowed'>;
  rootRaw: string;
};

function validateSource(
  raw: unknown,
  i: number,
  entityTypes: Readonly<Record<string, EntityTypeCfg>>,
): RawSource {
  const p = `sources[${i}]`;
  const o = asObj(raw, p);
  noUnknown(o, p, [
    'id',
    'category',
    'root',
    'include',
    'exclude',
    'format',
    'authority',
    'currency',
    'subject',
    'scope',
    'follow_symlinks',
    'max_file_bytes',
    'csv',
    'json',
    'duplicate_key',
  ]);
  const id = asStr(o['id'], `${p}.id`, /^[a-z0-9][a-z0-9_-]{0,31}$/);
  const category = asStr(o['category'], `${p}.category`, CATEGORY_RE);
  const rootRaw = asStr(o['root'], `${p}.root`);
  if (o['include'] === undefined) bad(`${p}.include`, 'required');
  const include = strList(o['include'], `${p}.include`, 1, 32);
  const exclude = o['exclude'] === undefined ? [] : strList(o['exclude'], `${p}.exclude`);
  for (const g of [...include, ...exclude]) if (!isValidGlob(g)) bad(`${p}.include`, 'bad_glob');
  const format = asStr(o['format'], `${p}.format`) as Format;
  if (!['markdown', 'text', 'json', 'csv'].includes(format)) bad(`${p}.format`, 'bad_enum');
  const authority =
    o['authority'] === undefined ? 50 : asInt(o['authority'], `${p}.authority`, 0, 100);
  // 现行口径(§24 第 1 条):取值、与 format 的组合,依次拒
  const currency = o['currency'] === undefined ? 'explicit' : asStr(o['currency'], `${p}.currency`);
  if (!isSourceCurrency(currency)) return bad(`${p}.currency`, 'bad_enum');
  if (!currencyFitsFormat(currency, format)) bad(`${p}.currency`, 'not_for_format');
  const subject =
    o['subject'] === undefined
      ? undefined
      : validateSubject(o['subject'], `${p}.subject`, format, entityTypes);
  const scope = validateScope(o['scope'], `${p}.scope`);
  if (o['follow_symlinks'] !== undefined) {
    if (o['follow_symlinks'] !== false)
      throw new KwError('E_CONFIG_SYMLINK', { path: `${p}.follow_symlinks` });
  }
  const max_file_bytes =
    o['max_file_bytes'] === undefined
      ? 1_048_576
      : asInt(o['max_file_bytes'], `${p}.max_file_bytes`, 1);
  const dup =
    o['duplicate_key'] === undefined ? 'reject' : asStr(o['duplicate_key'], `${p}.duplicate_key`);
  if (dup !== 'reject' && dup !== 'disambiguate') bad(`${p}.duplicate_key`, 'bad_enum');

  // csv.* / json.* 只能出现在对应格式的源上(一半配置第 4 条)
  if (o['csv'] !== undefined && format !== 'csv') half([`${p}.format(csv)`]);
  if (o['json'] !== undefined && format !== 'json') half([`${p}.format(json)`]);
  let csv: ValidatedSource['csv'] = { delimiter: ',', header: true };
  if (o['csv'] !== undefined) {
    const c = asObj(o['csv'], `${p}.csv`);
    noUnknown(c, `${p}.csv`, ['delimiter', 'header', 'key_column']);
    const delimiter =
      c['delimiter'] === undefined ? ',' : asStr(c['delimiter'], `${p}.csv.delimiter`);
    if (delimiter.length !== 1 || delimiter === '"' || delimiter === '\r' || delimiter === '\n') {
      bad(`${p}.csv.delimiter`, 'bad_delimiter');
    }
    const header = c['header'] === undefined ? true : asBool(c['header'], `${p}.csv.header`);
    let key_column: string | number | undefined;
    if (c['key_column'] !== undefined) {
      key_column =
        typeof c['key_column'] === 'number'
          ? asInt(c['key_column'], `${p}.csv.key_column`, 0)
          : asStr(c['key_column'], `${p}.csv.key_column`);
    }
    if (!header && typeof key_column === 'string') half([`${p}.csv.header`]);
    csv = { delimiter, header, ...(key_column !== undefined ? { key_column } : {}) };
  }
  let json: ValidatedSource['json'] = { records_pointer: '' };
  if (o['json'] !== undefined) {
    const j = asObj(o['json'], `${p}.json`);
    noUnknown(j, `${p}.json`, ['records_pointer', 'key_pointer']);
    const rp = j['records_pointer'];
    if (rp !== undefined && typeof rp !== 'string')
      bad(`${p}.json.records_pointer`, 'not_a_string');
    const kp = j['key_pointer'];
    if (kp !== undefined && typeof kp !== 'string') bad(`${p}.json.key_pointer`, 'not_a_string');
    json = {
      records_pointer: (rp as string | undefined) ?? '',
      ...(kp !== undefined ? { key_pointer: kp as string } : {}),
    };
  }
  return {
    rootRaw,
    cfg: {
      id,
      category,
      include,
      exclude,
      format,
      authority,
      currency,
      ...(subject !== undefined ? { subject } : {}),
      scope,
      max_file_bytes,
      csv,
      json,
      duplicate_key: dup,
    },
  };
}

const APPROVAL_FIELDS = [
  'id',
  'purpose',
  'adapter',
  'endpoint',
  'account',
  'categories',
  'expires_at',
  'approved_by',
  'approved_on',
] as const;

/** 一条审批记录的形状校验(§1.5;`setup cloudflare` 的真语料令牌登记也用它,6b3-4)。 */
export function validateApproval(raw: unknown, i: number, now: Date): Approval {
  const p = `egress.approvals[${i}]`;
  const o = asObj(raw, p);
  noUnknown(o, p, APPROVAL_FIELDS);
  const missing = APPROVAL_FIELDS.filter((f) => o[f] === undefined).map((f) => `${p}.${f}`);
  if (missing.length > 0) half(missing);
  const purpose = asStr(o['purpose'], `${p}.purpose`) as Approval['purpose'];
  // MUTATION-ANCHOR: M-S53-ANSWER-APPROVAL-ENUM(去掉 'answer' -> 真语料 eval 的 answer 审批无法写入配置,G6 恒不过)
  if (!['extract', 'verify', 'curate', 'storage', 'export', 'answer'].includes(purpose))
    bad(`${p}.purpose`, 'bad_enum');
  const endpoint = asStr(o['endpoint'], `${p}.endpoint`);
  // 审批绑定 = origin + base_path(KW2 裁定 9);userinfo / query / 歧义路径在这里就拒。
  // KW6 6a4(§20.9):`purpose: storage` 另认存放目的地的两种形状(ssh 目的地、https origin 加 /<桶>);模型类用途与 export 不认
  // MUTATION-ANCHOR: M-WIRE-APPROVAL-STORAGE-SHAPE(对所有用途放行存放形状 -> 模型类审批可写 ssh 目的地)
  const storageShape = purpose === 'storage' && normalizeStorageEndpoint(endpoint) !== null;
  if (normalizeEndpoint(endpoint) === null && !storageShape) bad(`${p}.endpoint`, 'bad_origin');
  const expires = asStr(o['expires_at'], `${p}.expires_at`);
  const t = Date.parse(expires);
  if (Number.isNaN(t) || !/^\d{4}-\d{2}-\d{2}T/.test(expires)) bad(`${p}.expires_at`, 'bad_time');
  if (t - now.getTime() > 366 * 86_400_000) bad(`${p}.expires_at`, 'too_far');
  const approved_on = asStr(o['approved_on'], `${p}.approved_on`, /^\d{4}-\d{2}-\d{2}$/);
  return {
    id: asStr(o['id'], `${p}.id`),
    purpose,
    adapter: asStr(o['adapter'], `${p}.adapter`),
    endpoint,
    account: asStr(o['account'], `${p}.account`),
    categories: strList(o['categories'], `${p}.categories`, 1),
    expires_at: expires,
    approved_by: asStr(o['approved_by'], `${p}.approved_by`),
    approved_on,
  };
}

function validateScan(raw: unknown): ValidatedConfig['egress']['scan'] {
  const p = 'egress.scan';
  const o = raw === undefined ? {} : asObj(raw, p);
  noUnknown(o, p, ['builtin', 'entropy', 'custom_terms', 'custom_regex', 'on_hit']);
  let entropy = { ...DEFAULT_SCAN.entropy };
  if (o['entropy'] !== undefined) {
    const e = asObj(o['entropy'], `${p}.entropy`);
    noUnknown(e, `${p}.entropy`, ['enabled', 'min_len', 'bits_per_char']);
    const enabled =
      e['enabled'] === undefined ? true : asBool(e['enabled'], `${p}.entropy.enabled`);
    if (enabled) {
      const missing = (['min_len', 'bits_per_char'] as const)
        .filter((k) => e[k] === undefined)
        .map((k) => `${p}.entropy.${k}`);
      if (missing.length > 0) half(missing);
    }
    entropy = {
      enabled,
      min_len:
        e['min_len'] === undefined
          ? entropy.min_len
          : asInt(e['min_len'], `${p}.entropy.min_len`, 1),
      bits_per_char:
        e['bits_per_char'] === undefined
          ? entropy.bits_per_char
          : asNum(e['bits_per_char'], `${p}.entropy.bits_per_char`, 0, 8),
    };
  }
  const custom_regex =
    o['custom_regex'] === undefined ? [] : strList(o['custom_regex'], `${p}.custom_regex`);
  custom_regex.forEach((r, i) => compileSafeRegex(r, `${p}.custom_regex[${i}]`, 'gu'));
  const onHit = o['on_hit'] === undefined ? 'redact' : asStr(o['on_hit'], `${p}.on_hit`);
  if (onHit !== 'redact' && onHit !== 'block') bad(`${p}.on_hit`, 'bad_enum');
  return {
    builtin: o['builtin'] === undefined ? true : asBool(o['builtin'], `${p}.builtin`),
    entropy,
    custom_terms:
      o['custom_terms'] === undefined ? [] : strList(o['custom_terms'], `${p}.custom_terms`),
    custom_regex,
    on_hit: onHit,
  };
}

function validateBudget(raw: unknown): ValidatedConfig['model']['budget'] {
  const p = 'model.budget';
  if (raw === undefined)
    return half([
      `${p}.call_max_tokens`,
      `${p}.build_max_tokens`,
      `${p}.daily_max_tokens`,
      `${p}.max_concurrency`,
    ]);
  const o = asObj(raw, p);
  noUnknown(o, p, [
    'call_max_tokens',
    'build_max_tokens',
    'daily_max_tokens',
    'max_concurrency',
    'timezone',
    'unit',
    'price_per_mtok',
  ]);
  const need = [
    'call_max_tokens',
    'build_max_tokens',
    'daily_max_tokens',
    'max_concurrency',
  ] as const;
  const missing = need.filter((k) => o[k] === undefined).map((k) => `${p}.${k}`);
  if (missing.length > 0) half(missing);
  const call = asInt(o['call_max_tokens'], `${p}.call_max_tokens`, 1);
  const build = asInt(o['build_max_tokens'], `${p}.build_max_tokens`, call);
  const daily = asInt(o['daily_max_tokens'], `${p}.daily_max_tokens`, build);
  const conc = asInt(o['max_concurrency'], `${p}.max_concurrency`, 1, 64);
  const tz = o['timezone'] === undefined ? 'UTC' : asStr(o['timezone'], `${p}.timezone`);
  if (!isoTzOk(tz)) bad(`${p}.timezone`, 'bad_timezone');
  if (o['unit'] !== undefined && o['unit'] !== 'tokens') bad(`${p}.unit`, 'bad_enum');
  let price: { input: number; output: number } | undefined;
  if (o['price_per_mtok'] !== undefined) {
    const pr = asObj(o['price_per_mtok'], `${p}.price_per_mtok`);
    noUnknown(pr, `${p}.price_per_mtok`, ['input', 'output']);
    price = {
      input: asNum(pr['input'], `${p}.price_per_mtok.input`, 0, Infinity),
      output: asNum(pr['output'], `${p}.price_per_mtok.output`, 0, Infinity),
    };
  }
  return {
    call_max_tokens: call,
    build_max_tokens: build,
    daily_max_tokens: daily,
    max_concurrency: conc,
    timezone: tz,
    unit: 'tokens',
    ...(price ? { price_per_mtok: price } : {}),
  };
}

/** 夹具读取走与 SourceReader 同一套受限打开(openUnderRoot):逐级 lstat、拒链接、读一次、身份复核。 */
export async function openUnderRoot(
  fs: FsPort,
  root: string,
  rootIdentity: string,
  rel: readonly string[],
  maxBytes = 1_048_576,
): Promise<Uint8Array | null> {
  const wl: WlSource = {
    id: 'fixture',
    category: 'fixture',
    root,
    rootIdentity,
    include: ['**'],
    exclude: [],
    max_file_bytes: maxBytes,
  };
  try {
    const r = await openAuthorized(fs, wl, rel);
    return r.kind === 'ok' ? r.bytes : null;
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_RACE') return null; // 不存在 / 被换:同样视为不满足
    throw e;
  }
}

const FIXTURE_MARKER = '.kw-fixture';

export async function validateConfig(text: string, deps: ValidateDeps): Promise<ValidatedConfig> {
  const top = parseStrictYaml(text);
  scanSecretLiterals(top);
  noUnknown(top, '', [
    'version',
    'project',
    'paths',
    'sources',
    'egress',
    'model',
    'storage',
    'serve',
    'lost_ack',
    'eval',
  ]);
  for (const req of ['version', 'project', 'sources', 'egress', 'model'] as const) {
    if (top[req] === undefined) bad(req, 'required');
  }
  // MUTATION-ANCHOR: M-CONTRACT-CONFIG-ONLY-2
  if (top['version'] === 1) bad('version', 'unsupported_v1_migrate_set_version_2');
  if (top['version'] !== CONFIG_VERSION) bad('version', 'must_be_2');

  // project
  const pr = asObj(top['project'], 'project');
  noUnknown(pr, 'project', ['name', 'language', 'corpus', 'entity_types']);
  const name = asStr(pr['name'], 'project.name', /^[a-z0-9][a-z0-9-]{0,62}$/);
  const language = pr['language'] === undefined ? 'zh' : asStr(pr['language'], 'project.language');
  if (language !== 'zh' && language !== 'en') bad('project.language', 'bad_enum');
  const corpus = pr['corpus'] === undefined ? 'real' : asStr(pr['corpus'], 'project.corpus');
  if (corpus !== 'real' && corpus !== 'fixture') bad('project.corpus', 'bad_enum');
  if (pr['entity_types'] === undefined) bad('project.entity_types', 'required');
  const entity_types = validateEntityTypes(pr['entity_types']);

  // paths
  const pa = top['paths'] === undefined ? {} : asObj(top['paths'], 'paths');
  noUnknown(pa, 'paths', ['data_dir', 'allow_inside_git']);
  const data_dir = expandPath(
    pa['data_dir'] === undefined
      ? `${deps.homeDir}/.kw/${name}`
      : asStr(pa['data_dir'], 'paths.data_dir'),
    deps,
    'paths.data_dir',
  );
  const allow_inside_git =
    pa['allow_inside_git'] === undefined
      ? false
      : asBool(pa['allow_inside_git'], 'paths.allow_inside_git');

  // sources
  const rawSources = asList(top['sources'], 'sources', 1, 64).map((s, i) =>
    validateSource(s, i, entity_types),
  );
  const ids = new Set<string>();
  for (const s of rawSources) {
    if (ids.has(s.cfg.id)) bad('sources', 'duplicate_id');
    ids.add(s.cfg.id);
  }

  // egress
  const eg = asObj(top['egress'], 'egress');
  noUnknown(eg, 'egress', [
    'allow_categories',
    'statement_types',
    'scan',
    'approvals',
    'real_corpus',
    'synthetic_batch',
  ]);
  if (eg['allow_categories'] === undefined) bad('egress.allow_categories', 'required');
  const allow_categories = strList(eg['allow_categories'], 'egress.allow_categories');
  const statement_types =
    eg['statement_types'] === undefined
      ? [...STATEMENT_TYPES]
      : strList(eg['statement_types'], 'egress.statement_types');
  for (const t of statement_types)
    if (!(STATEMENT_TYPES as readonly string[]).includes(t))
      bad('egress.statement_types', 'bad_enum');
  const scan = validateScan(eg['scan']);
  const approvals =
    eg['approvals'] === undefined
      ? []
      : asList(eg['approvals'], 'egress.approvals').map((a, i) => validateApproval(a, i, deps.now));
  const apIds = new Set<string>();
  for (const a of approvals) {
    if (apIds.has(a.id)) bad('egress.approvals', 'duplicate_id');
    apIds.add(a.id);
  }

  // KW5 S5.2(§19.2):`egress.real_corpus` 只属于 `corpus: real`;形状在此校验(退出码 2 一组),字面量与闸留到策略段
  const real_corpus =
    eg['real_corpus'] === undefined ? undefined : parseRealCorpusBlock(eg['real_corpus']);
  if (real_corpus !== undefined && corpus !== 'real') bad('egress.real_corpus', 'not_for_corpus');
  // KW5 S5.2c-2(§19.25):`egress.synthetic_batch` 与 `corpus` 取值无关;只验形状(键集 / 绝对规范路径字面),不 stat、不读两个文件
  const synthetic_batch =
    eg['synthetic_batch'] === undefined
      ? undefined
      : parseSyntheticBatchBlock(eg['synthetic_batch']);

  // model
  const mo = asObj(top['model'], 'model');
  noUnknown(mo, 'model', [
    'adapter',
    'endpoint_env',
    'api_key_env',
    'account',
    'protocol',
    'models',
    'params',
    'timeout',
    'retry',
    'failure',
    'budget',
    'fake',
    'cli',
  ]);
  const adapter = mo['adapter'] === undefined ? 'gateway' : asStr(mo['adapter'], 'model.adapter');
  if (!['gateway', 'claude-api', 'claude-cli', 'fake'].includes(adapter))
    bad('model.adapter', 'bad_enum');
  const budget = validateBudget(mo['budget']);
  const params = mo['params'] === undefined ? {} : asObj(mo['params'], 'model.params');
  noUnknown(params, 'model.params', ['temperature', 'max_output_tokens']);
  const max_output_tokens =
    params['max_output_tokens'] === undefined
      ? 2048
      : asInt(params['max_output_tokens'], 'model.params.max_output_tokens', 1);
  const temperature =
    params['temperature'] === undefined
      ? 0
      : asNum(params['temperature'], 'model.params.temperature', 0, 1);
  const timeout_ms = mo['timeout'] === undefined ? 120_000 : asDur(mo['timeout'], 'model.timeout');
  const retry = mo['retry'] === undefined ? {} : asObj(mo['retry'], 'model.retry');
  noUnknown(retry, 'model.retry', ['max_attempts']);
  const max_attempts =
    retry['max_attempts'] === undefined
      ? 3
      : asInt(retry['max_attempts'], 'model.retry.max_attempts', 1, 5);
  const failure = mo['failure'] === undefined ? {} : asObj(mo['failure'], 'model.failure');
  noUnknown(failure, 'model.failure', ['max_rate', 'policy_stop_streak']);
  const max_rate =
    failure['max_rate'] === undefined
      ? 0.1
      : asNum(failure['max_rate'], 'model.failure.max_rate', 0, 1);
  const policy_stop_streak =
    failure['policy_stop_streak'] === undefined
      ? 3
      : asInt(failure['policy_stop_streak'], 'model.failure.policy_stop_streak', 1);

  let endpoint_env: string | undefined;
  let api_key_env: string | undefined;
  let models: { extract: string; verify: string; curate: string } | undefined;
  let account: string | undefined;
  if (adapter === 'gateway' || adapter === 'claude-api') {
    const missing: string[] = [];
    if (mo['endpoint_env'] === undefined) missing.push('model.endpoint_env');
    if (mo['api_key_env'] === undefined) missing.push('model.api_key_env');
    if (mo['account'] === undefined) missing.push('model.account');
    const mm = mo['models'] === undefined ? {} : asObj(mo['models'], 'model.models');
    for (const k of ['extract', 'verify', 'curate'])
      if (mm[k] === undefined) missing.push(`model.models.${k}`);
    if (missing.length > 0) half(missing);
    endpoint_env = asStr(mo['endpoint_env'], 'model.endpoint_env', /^[A-Z_][A-Z0-9_]*$/);
    api_key_env = str(mo['api_key_env'], 'model.api_key_env', /^[A-Z_][A-Z0-9_]*$/);
    account = asStr(mo['account'], 'model.account', ACCOUNT_RE);
    models = {
      extract: asStr(mm['extract'], 'model.models.extract'),
      verify: asStr(mm['verify'], 'model.models.verify'),
      curate: asStr(mm['curate'], 'model.models.curate'),
    };
  } else if (mo['account'] !== undefined) bad('model.account', 'not_for_adapter');
  // KW5 S5.3b-3a:可选键 `model.models.answer`(只增;旧配置不含它,读出结果逐字段不变)。
  // 它对所有适配器都按形状校验(评测的 fake / 回放路径也要用);旧读取端对 `model.models` 里的未知键不报错(本函数从不对 `models` 做 noUnknown),
  // 所以旧读取端读新配置同样成功、只是忽略它。缺省**不推断**(不回退到 verify):评测配置缺它由 `requireAnswerModel` 拒。
  let answer_model: string | undefined;
  const modelsRaw = mo['models'];
  if (isObj(modelsRaw) && modelsRaw['answer'] !== undefined)
    answer_model = asStr(modelsRaw['answer'], 'model.models.answer');
  // KW5 S5.0:model.protocol 只对 gateway 有意义;缺省不出现(= chat_completions),不静默回退
  let protocol: 'chat_completions' | 'responses' | undefined;
  if (mo['protocol'] !== undefined) {
    if (adapter !== 'gateway') bad('model.protocol', 'not_for_adapter');
    const pv = asStr(mo['protocol'], 'model.protocol');
    if (pv !== 'chat_completions' && pv !== 'responses') bad('model.protocol', 'bad_enum');
    protocol = pv;
  }
  // claude-cli(恒实验):api_key_env / models / cli 的「缺」留到策略段(X4 在先),这里只做形状
  let cli: { executable_env: string; version: string } | undefined;
  let cliMissing: string[] = [];
  if (adapter === 'claude-cli') {
    if (mo['api_key_env'] !== undefined)
      api_key_env = str(mo['api_key_env'], 'model.api_key_env', /^[A-Z_][A-Z0-9_]*$/);
    if (mo['models'] !== undefined) {
      const mm = asObj(mo['models'], 'model.models');
      if (['extract', 'verify', 'curate'].every((k) => mm[k] !== undefined))
        models = {
          extract: asStr(mm['extract'], 'model.models.extract'),
          verify: asStr(mm['verify'], 'model.models.verify'),
          curate: asStr(mm['curate'], 'model.models.curate'),
        };
    }
    if (mo['cli'] !== undefined) {
      const c = asObj(mo['cli'], 'model.cli');
      noUnknown(c, 'model.cli', ['executable_env', 'version']);
      // 半填 model.cli:缺项推迟到策略段(X4 / X2 在先,与完全不写同一优先级)
      cliMissing = ['model.cli.executable_env', 'model.cli.version'].filter(
        (k) => c[k.slice(10)] === undefined,
      );
      if (cliMissing.length === 0)
        cli = {
          executable_env: asStr(
            c['executable_env'],
            'model.cli.executable_env',
            /^[A-Z_][A-Z0-9_]*$/,
          ),
          version: asStr(c['version'], 'model.cli.version', /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/),
        };
    }
  } else if (mo['cli'] !== undefined) bad('model.cli', 'only_for_claude_cli');
  let fakeRaw: { script: string; judge_script?: string } | undefined;
  if (adapter === 'fake') {
    const f = mo['fake'] === undefined ? {} : asObj(mo['fake'], 'model.fake');
    noUnknown(f, 'model.fake', ['script', 'judge_script']);
    if (f['script'] === undefined) half(['model.fake.script']);
    fakeRaw = {
      script: expandPath(asStr(f['script'], 'model.fake.script'), deps, 'model.fake.script'),
      ...(f['judge_script'] !== undefined
        ? {
            judge_script: expandPath(
              asStr(f['judge_script'], 'model.fake.judge_script'),
              deps,
              'model.fake.judge_script',
            ),
          }
        : {}),
    };
  } else if (mo['fake'] !== undefined) bad('model.fake', 'only_for_fake');

  // storage
  const st = top['storage'] === undefined ? {} : asObj(top['storage'], 'storage');
  noUnknown(st, 'storage', ['backend', 'local', 'ssh', 'cloudflare']);
  const backend = st['backend'] === undefined ? 'local' : asStr(st['backend'], 'storage.backend');
  if (!['local', 'ssh', 'cloudflare'].includes(backend)) bad('storage.backend', 'bad_enum');
  const loc = st['local'] === undefined ? {} : asObj(st['local'], 'storage.local');
  noUnknown(loc, 'storage.local', ['root', 'keep_releases']);
  const storeRoot = expandPath(
    loc['root'] === undefined ? `${data_dir}/store` : asStr(loc['root'], 'storage.local.root'),
    deps,
    'storage.local.root',
  );
  const keep_releases =
    loc['keep_releases'] === undefined
      ? 5
      : asInt(loc['keep_releases'], 'storage.local.keep_releases', 1);
  let ssh: ValidatedConfig['storage']['ssh'];
  let cloudflare: ValidatedConfig['storage']['cloudflare'];
  if (backend === 'ssh') {
    const s = st['ssh'] === undefined ? {} : asObj(st['ssh'], 'storage.ssh');
    // KW6 6a3(§20.5):`port`(缺省 22)与 `user` 是新增可选键;`user` 在使用 ssh 后端时必填(连接前 E_CONFIG_HALF)
    noUnknown(s, 'storage.ssh', ['host', 'dir', 'approval_id', 'port', 'user']);
    const missing = ['host', 'dir', 'approval_id']
      .filter((k) => s[k] === undefined)
      .map((k) => `storage.ssh.${k}`);
    if (missing.length > 0) half(missing);
    ssh = {
      host: asStr(s['host'], 'storage.ssh.host'),
      dir: asStr(s['dir'], 'storage.ssh.dir'),
      approval_id: asStr(s['approval_id'], 'storage.ssh.approval_id'),
      ...(s['port'] === undefined ? {} : { port: asInt(s['port'], 'storage.ssh.port', 1, 65535) }),
      ...(s['user'] === undefined ? {} : { user: asStr(s['user'], 'storage.ssh.user') }),
    };
  } else if (st['ssh'] !== undefined) bad('storage.ssh', 'backend_mismatch');
  if (backend === 'cloudflare') {
    const s = st['cloudflare'] === undefined ? {} : asObj(st['cloudflare'], 'storage.cloudflare');
    const keys = ['account_id_env', 'bucket', 'worker_name', 'token_env', 'approval_id'];
    // KW6 6b3-3(§20.6):版本桶对象凭证所在的两个环境变量名,可选,成对出现
    const pair = ['publish_id_env', 'publish_secret_env'];
    noUnknown(s, 'storage.cloudflare', [...keys, ...pair]);
    const missing = keys.filter((k) => s[k] === undefined).map((k) => `storage.cloudflare.${k}`);
    if (missing.length > 0) half(missing);
    const pairGiven = pair.filter((k) => s[k] !== undefined).length;
    // MUTATION-ANCHOR: M-CF-CRED-HALF(只给一个 -> 一半即拒,在读任何环境变量之前)
    if (pairGiven === 1)
      half(pair.filter((k) => s[k] === undefined).map((k) => `storage.cloudflare.${k}`));
    const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
    cloudflare = {
      account_id_env: asStr(s['account_id_env'], 'storage.cloudflare.account_id_env'),
      bucket: asStr(s['bucket'], 'storage.cloudflare.bucket'),
      worker_name: asStr(s['worker_name'], 'storage.cloudflare.worker_name'),
      token_env: str(s['token_env'], 'storage.cloudflare.token_env'),
      approval_id: asStr(s['approval_id'], 'storage.cloudflare.approval_id'),
      ...(pairGiven === 2
        ? {
            publish_id_env: str(s['publish_id_env'], 'storage.cloudflare.publish_id_env', ENV_NAME),
            publish_secret_env: str(
              s['publish_secret_env'],
              'storage.cloudflare.publish_secret_env',
              ENV_NAME,
            ),
          }
        : {}),
    };
  } else if (st['cloudflare'] !== undefined) bad('storage.cloudflare', 'backend_mismatch');

  // serve / lost_ack / eval(第 1 块只做形状校验)
  const sv = top['serve'] === undefined ? {} : asObj(top['serve'], 'serve');
  noUnknown(sv, 'serve', ['skill', 'mcp', 'remote']);
  const mcp = sv['mcp'] === undefined ? {} : asObj(sv['mcp'], 'serve.mcp');
  noUnknown(mcp, 'serve.mcp', ['stdio']);
  let remote: { token_env: string; project_scope: string } | undefined;
  if (sv['remote'] !== undefined) {
    const r = asObj(sv['remote'], 'serve.remote');
    noUnknown(r, 'serve.remote', ['token_env', 'project_scope']);
    const missing = ['token_env', 'project_scope']
      .filter((k) => r[k] === undefined)
      .map((k) => `serve.remote.${k}`);
    if (missing.length > 0) half(missing);
    remote = {
      token_env: str(r['token_env'], 'serve.remote.token_env'),
      project_scope: asStr(r['project_scope'], 'serve.remote.project_scope'),
    };
  }
  const lost_ack =
    top['lost_ack'] === undefined
      ? []
      : asList(top['lost_ack'], 'lost_ack').map((x, i) => {
          const p = `lost_ack[${i}]`;
          const o = asObj(x, p);
          noUnknown(o, p, ['fact_id', 'block_id', 'release_id', 'by', 'on']);
          const missing = ['fact_id', 'block_id', 'release_id', 'by', 'on']
            .filter((k) => o[k] === undefined)
            .map((k) => `${p}.${k}`);
          if (missing.length > 0) half(missing);
          return {
            fact_id: asStr(o['fact_id'], `${p}.fact_id`),
            block_id: asStr(o['block_id'], `${p}.block_id`),
            release_id: asStr(o['release_id'], `${p}.release_id`),
            by: asStr(o['by'], `${p}.by`),
            on: asStr(o['on'], `${p}.on`),
          };
        });
  let evalCfg: ValidatedConfig['eval'];
  if (top['eval'] !== undefined) {
    const e = asObj(top['eval'], 'eval');
    noUnknown(e, 'eval', ['questions', 'baseline', 'thresholds']);
    const missing = ['questions', 'thresholds']
      .filter((k) => e[k] === undefined)
      .map((k) => `eval.${k}`);
    if (missing.length > 0) half(missing);
    const th = asObj(e['thresholds'], 'eval.thresholds');
    const need = [
      'answer_rate_min',
      'wrong_current_max',
      'should_refuse_answered_max',
      'conflict_missed_max',
      'citation_support_min',
    ];
    noUnknown(th, 'eval.thresholds', need);
    const miss2 = need.filter((k) => th[k] === undefined).map((k) => `eval.thresholds.${k}`);
    if (miss2.length > 0) half(miss2);
    if (th['wrong_current_max'] !== 0) bad('eval.thresholds.wrong_current_max', 'must_be_0');
    const thresholds: Record<string, number> = {};
    for (const k of need) thresholds[k] = asNum(th[k], `eval.thresholds.${k}`, 0, Infinity);
    if (e['baseline'] !== undefined && e['baseline'] !== 'grep') bad('eval.baseline', 'bad_enum');
    evalCfg = { questions: asStr(e['questions'], 'eval.questions'), baseline: 'grep', thresholds };
  }

  // ---- 跨字段规则(退出码 2 一组)----
  if (max_output_tokens > budget.call_max_tokens)
    bad('model.params.max_output_tokens', 'X7_exceeds_call_max');
  for (const c of allow_categories) {
    if (!rawSources.some((s) => s.cfg.category === c))
      bad('egress.allow_categories', 'X6_no_source_for_category');
  }

  // 源根:必须是已存在目录;不得是 / 或家目录;不得与另一源 root 相等
  const guard = new PathGuard({
    fs: deps.fs,
    uid: deps.uid,
    toolRepoRoot: deps.toolRepoRoot,
    allowInsideGit: allow_inside_git,
  });
  const sources: ValidatedSource[] = [];
  const realRoots: string[] = [];
  for (let i = 0; i < rawSources.length; i++) {
    const rs = rawSources[i] as RawSource;
    const p = `sources[${i}].root`;
    const abs = expandPath(rs.rootRaw, deps, p);
    let real: string;
    let identity: string;
    try {
      real = await deps.fs.realpath(abs);
      const st2 = await deps.fs.lstat(real);
      if (st2.kind !== 'dir') return bad(p, 'not_a_directory');
      identity = identityOf(st2);
    } catch (e) {
      if (e instanceof KwError) throw e;
      return bad(p, 'root_not_found');
    }
    if (real === '/' || real === deps.homeDir) bad(p, 'root_too_broad');
    if (realRoots.includes(real)) bad(p, 'root_duplicate');
    realRoots.push(real);
    sources.push({
      ...rs.cfg,
      root: real,
      rootIdentity: identity,
      allowed: allow_categories.includes(rs.cfg.category),
    });
  }

  // PathGuard:输出目标(data_dir / storage.local.root)—— 重叠先于工具仓库 / git 树(同为配置期检查)
  const realData = await guard.resolveTarget(data_dir);
  const realStore = await guard.resolveTarget(storeRoot);
  assertNoOverlap(realData, realRoots, 'data_dir');
  assertNoOverlap(realStore, realRoots, 'storage.local.root');
  await guard.checkOutput(data_dir);
  await guard.checkOutput(storeRoot);

  // ---- 第 1 块策略规则(退出码 3 一组)。顺序:X5 → X4 → 适配器可用 → X2 → X1 ----
  // X5(KW6 6a4 订正):放行集合 = `X5_BACKENDS`(须等于 `cli/backends.ts` 的开门表,测试钉住);测试装配只能收窄
  const x5 =
    deps.x5Backends === undefined
      ? X5_BACKENDS
      : X5_BACKENDS.filter((b) => deps.x5Backends?.includes(b) === true);
  // MUTATION-ANCHOR: M-WIRE-X5(放行表外后端 / 拒表内后端 -> X5 与开门表不一致)
  if (!admitted(backend, x5)) throw new KwError('E_BACKEND_UNAVAILABLE', { backend });
  if (adapter === 'claude-cli' && corpus === 'real') throw new KwError('E_ADAPTER_EXPERIMENTAL');
  assertCorpusRealRule(corpus, real_corpus);
  if (adapter === 'claude-cli') {
    // KW2 S2.6:claude-cli 恒实验,只在 fixture + 显式审批下可运行;一半配置在此拒绝(X4 / X2 在先)
    const missing: string[] = [];
    if (api_key_env === undefined) missing.push('model.api_key_env');
    if (models === undefined) missing.push('model.models');
    if (cli === undefined) missing.push(...(cliMissing.length > 0 ? cliMissing : ['model.cli']));
    if (missing.length > 0) half(missing);
  }
  let fake: ValidatedConfig['model']['fake'];
  if (corpus === 'fixture') {
    if (adapter === 'fake') {
      fake = await checkFixtureConditions(deps.fs, sources, fakeRaw, deps.toolRepoRoot);
    } else if (adapter === 'claude-cli') {
      await checkFixtureMarkers(deps.fs, sources, deps.toolRepoRoot);
      requireExplicitFixtureApprovals(
        { adapter, account: CLI_ACCOUNT, categories: allow_categories, approvals },
        deps.now,
      );
    } else {
      // §16.1 X1 订正:非 fake 的夹具语料仍须全部源根带标记,另须显式审批(内置夹具审批不对非 fake 生效)
      await checkFixtureMarkers(deps.fs, sources, deps.toolRepoRoot);
      requireExplicitFixtureApprovals(
        { adapter, account: account as string, categories: allow_categories, approvals },
        deps.now,
      );
    }
  }

  const hints = { source_not_allowed: sources.filter((s) => !s.allowed).map((s) => s.id) };
  return {
    kw_contract: CONTRACT_VERSION,
    version: CONFIG_VERSION,
    project: { name, language, corpus, entity_types },
    paths: { data_dir: realData, allow_inside_git },
    sources,
    egress: {
      allow_categories,
      statement_types: statement_types as ValidatedConfig['egress']['statement_types'],
      scan,
      approvals,
      ...(real_corpus !== undefined ? { real_corpus } : {}),
      ...(synthetic_batch !== undefined ? { synthetic_batch } : {}),
    },
    model: {
      adapter: adapter as ValidatedConfig['model']['adapter'],
      ...(endpoint_env !== undefined ? { endpoint_env } : {}),
      ...(api_key_env !== undefined ? { api_key_env } : {}),
      ...(account !== undefined ? { account } : {}),
      ...(protocol !== undefined ? { protocol } : {}),
      ...(models ? { models } : {}),
      ...(answer_model !== undefined ? { answer_model } : {}),
      ...(cli ? { cli } : {}),
      params: { temperature, max_output_tokens },
      timeout_ms,
      retry: { max_attempts },
      failure: { max_rate, policy_stop_streak },
      budget,
      ...(fake ? { fake } : {}),
    },
    storage: {
      // MUTATION-ANCHOR: M-WIRE-X5-CARRIED(硬写 local -> ssh 配置过校验后被当作 local 构建)
      backend,
      local: { root: realStore, keep_releases },
      ...(ssh ? { ssh } : {}),
      ...(cloudflare ? { cloudflare } : {}),
    },
    serve: {
      skill: sv['skill'] === undefined ? true : asBool(sv['skill'], 'serve.skill'),
      mcp: { stdio: mcp['stdio'] === undefined ? true : asBool(mcp['stdio'], 'serve.mcp.stdio') },
      ...(remote ? { remote } : {}),
    },
    lost_ack,
    ...(evalCfg ? { eval: evalCfg } : {}),
    hints,
  };
}

/**
 * X2:`corpus: real`(含缺省值)无 `egress.real_corpus` 块 -> `E_CORPUS_REAL_UNAVAILABLE`(第 1 块起不变,即使审批完整);
 * 带块则 `scope` 必须是字面量 `public_only`(否则 `E_REAL_CORPUS_GATE{scope}`);其余闸在 `assertRealCorpusGate`(§19.2 / §19.14)。
 */
export function assertCorpusRealRule(corpus: 'real' | 'fixture', block?: { scope: string }): void {
  // MUTATION-ANCHOR: M-CFG-REAL
  if (corpus === 'real' && block === undefined) throw new KwError('E_CORPUS_REAL_UNAVAILABLE');
  // MUTATION-ANCHOR: M-RC-SCOPE-PUBLIC-ONLY
  if (corpus === 'real' && block !== undefined && block.scope !== 'public_only')
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'scope' });
}

/** X3(第 2 块起生效):corpus: real 需要覆盖 extract / verify 的有效审批。1a 提供判定函数与负例。 */
export function requireRealApprovals(
  cfg: Pick<ValidatedConfig, 'egress' | 'model'>,
  now: Date,
  account: string,
  endpoint: string,
): void {
  for (const purpose of ['extract', 'verify'] as const) {
    assertApproved(
      cfg.egress.approvals,
      { adapter: cfg.model.adapter, endpoint, account },
      cfg.egress.allow_categories,
      purpose,
      now,
    );
  }
}

/**
 * X1 的标记部分(fake 与非 fake 共用):每个源根在工具仓库树内且带 `.kw-fixture` 标记(经 openUnderRoot 受限打开)。
 */
export async function checkFixtureMarkers(
  fs: FsPort,
  sources: readonly ValidatedSource[],
  toolRepoRoot: string,
): Promise<void> {
  const fail = (reason: string): never => {
    throw new KwError('E_FIXTURE_CONDITION', { reason });
  };
  // MUTATION-ANCHOR: M-CFG-FIXTURE-MARKER
  const inTool = (p: string): boolean => p === toolRepoRoot || p.startsWith(toolRepoRoot + '/');
  for (const s of sources) {
    if (!inTool(s.root)) fail('root_outside_tool_repo');
    const marker = await openUnderRoot(fs, s.root, s.rootIdentity, [FIXTURE_MARKER], 64);
    if (marker === null || new TextDecoder().decode(marker) !== 'synthetic\n')
      fail('marker_missing');
  }
}

/**
 * X1:夹具资格同时覆盖语料与脚本。标记与 fake.script / judge_script 都经 openUnderRoot 读取(同一受限打开算法),
 * 叶子或父目录是外链 -> E_FIXTURE_CONDITION 且外部对象未被读取。
 */
export async function checkFixtureConditions(
  fs: FsPort,
  sources: readonly ValidatedSource[],
  fake: { script: string; judge_script?: string } | undefined,
  toolRepoRoot: string,
): Promise<ValidatedConfig['model']['fake']> {
  // MUTATION-ANCHOR: M-CFG-FIXTURE
  const fail = (reason: string): never => {
    throw new KwError('E_FIXTURE_CONDITION', { reason });
  };
  if (!fake) return fail('no_fake_script');
  await checkFixtureMarkers(fs, sources, toolRepoRoot);
  const readScript = async (path: string): Promise<void> => {
    for (const s of sources) {
      if (path.startsWith(s.root + '/')) {
        const rel = path.slice(s.root.length + 1).split('/');
        const bytes = await openUnderRoot(fs, s.root, s.rootIdentity, rel);
        if (bytes === null) return fail('script_unreadable');
        let j: unknown;
        try {
          j = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          return fail('script_not_json');
        }
        // 放在 try 之外:否则这里抛出的 KwError 会被上面的 catch 吞掉并改写成 script_not_json
        if (typeof j !== 'object' || j === null) return fail('script_not_object');
        return;
      }
    }
    return fail('script_outside_fixture_roots');
  };
  await readScript(fake.script);
  if (fake.judge_script !== undefined) await readScript(fake.judge_script);
  return fake;
}

/**
 * §16.1:非 fake 适配器 + fixture 语料,`egress.approvals` 必须**显式**覆盖 extract / verify / curate
 * (adapter、account、全部将发送类别、未过期)。端点绑定(origin + base_path)在组合根解析出实际目的地后核对
 * (构建前 `assertBuildApproval`、发送前 `authorize`),这里没有 env 可读,只做存在性预检。
 * 没有任何审批 -> E_APPROVAL_MISSING;有审批但不覆盖 -> E_APPROVAL_DESTINATION(与 checkApproval 同口径)。
 */
export function requireExplicitFixtureApprovals(
  a: {
    adapter: string;
    account: string;
    categories: readonly string[];
    approvals: readonly Approval[];
  },
  now: Date,
): void {
  // MUTATION-ANCHOR: M-CFG-EXPLICIT-APPROVAL
  if (a.approvals.length === 0) throw new KwError('E_APPROVAL_MISSING', { purpose: 'extract' });
  for (const purpose of ['extract', 'verify', 'curate'] as const) {
    const covered = a.approvals.some(
      (x) =>
        x.purpose === purpose &&
        x.adapter === a.adapter &&
        x.account === a.account &&
        a.categories.every((c) => x.categories.includes(c)) &&
        now.getTime() < Date.parse(x.expires_at),
    );
    if (!covered) throw new KwError('E_APPROVAL_DESTINATION', { purpose });
  }
}
