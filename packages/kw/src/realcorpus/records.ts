/**
 * 三份受控输入的解析(CONTRACT §19.2「信任根」/ §19.14):`OwnerGrant`、验收方核对记录(`acceptance_record`)、预算确认。
 * 共同口径(照 `parseLock`):带外摘要(调用方经环境变量 / 命令行给出,本模块不读环境)= 原始字节的 SHA-256 →
 * 严格 UTF-8 → 规范 JSON 往返字节全等(拒重复键 / 多余空白 / 非规范键序)→ 键集严格相等 → 字段形状。
 * **工具只验绑定,不验谁提供**(§19.2 诚实边界):本模块不认证 owner 是谁。
 */
import { isCategory, isCommitSha, isLabel, isRepoId } from '../corpus/lock.js';
import { KwError } from '../ports/errors.js';
import { canonicalJson, decodeStrict, sha256Hex, utf8 } from '../util/hash.js';
import { isIsoDate } from '../util/utc.js';

export type OwnerGrant = {
  granted_by: string;
  granted_on: string;
  repo_id: string;
  commit_sha: string;
  files_manifest_sha256: string;
  whitelist_sha256: string;
  category: string;
  reachability_evidence_sha256: string;
  content_reviewed: true;
  /** 可选块:eval 必填;build 与 `--estimate` 不要求也不读取它。 */
  eval?: { questions_sha256: string; eval_lock_sha256: string };
};

/** 验收方核对记录(公开可达核对结论;绑定完整 grant 的原始字节摘要)。 */
export type AcceptanceRecord = {
  accepted_by: string;
  accepted_on: string;
  grant_sha256: string;
  reachability_evidence_sha256: string;
  public_reachable: true;
  /**
   * 可选(CONTRACT §20.13 第 2 条,只增):登记根规范路径的 sha256,由验收方出具并带外钉住。带此键时真语料 build / eval
   * 在登记之前核 `--registry-root`;`kw publish` 要求此键存在且相符。
   */
  registry_root_sha256?: string;
  /**
   * 可选(CONTRACT §22 第 5 条,只增):各来源现行口径的摘要(`currency-pin.ts` 的 `sourcesCurrencySha256`)。
   * 有来源为 `stated` 时必须带且相符;带了就核,含全 `explicit` 的情形。
   */
  sources_currency_sha256?: string;
};

export type BudgetKind = 'build' | 'eval';
export type BudgetConfirmation = {
  by: string;
  on: string;
  plan_sha256: string;
  grant_sha256: string;
  build_max_tokens: number;
  /** 仅 eval。 */
  eval_max_tokens?: number;
};

export type Parsed<T> = { value: T; sha256: string };

const HEX64 = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
export const isHex = (x: unknown): x is string => typeof x === 'string' && HEX64.test(x);
export const isDate = (x: unknown): x is string =>
  typeof x === 'string' && DATE.test(x) && isIsoDate(x);
export const posInt = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x > 0;

/** 解析失败的错误工厂:授权 / 验收记录 -> `E_REAL_CORPUS_GATE{reason:'attestation', part}`;预算 -> `E_REAL_BUDGET_UNCONFIRMED{part}`。 */
type Fail = (part: string) => KwError;
export const attestationFail: Fail = (part) =>
  new KwError('E_REAL_CORPUS_GATE', { reason: 'attestation', part });
export const budgetFail: Fail = (part) => new KwError('E_REAL_BUDGET_UNCONFIRMED', { part });

export function openRecord(
  bytes: Uint8Array,
  pin: string,
  name: string,
  keys: readonly string[],
  optional: readonly string[],
  fail: Fail,
): Record<string, unknown> {
  // MUTATION-ANCHOR: M-RC-TRUST-ROOT-SEPARATE(受控记录的带外摘要必须核对;不核 / 只核一份 -> 自签材料放行)
  if (typeof pin !== 'string' || !HEX64.test(pin) || sha256Hex(bytes) !== pin)
    throw fail(`${name}_pin`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeStrict(bytes));
  } catch {
    throw fail(`${name}_shape`);
  }
  let canon: Uint8Array;
  try {
    canon = utf8(canonicalJson(parsed) + '\n');
  } catch {
    throw fail(`${name}_shape`);
  }
  if (canon.length !== bytes.length || canon.some((b, k) => b !== bytes[k]))
    throw fail(`${name}_shape`);
  if (!isObj(parsed)) throw fail(`${name}_shape`);
  const ks = Object.keys(parsed);
  const allowed = new Set([...keys, ...optional]);
  if (ks.some((k) => !allowed.has(k)) || keys.some((k) => !ks.includes(k)))
    throw fail(`${name}_shape`);
  return parsed;
}

/** `readEval: false`(build):`eval` 子块不读取、不校验(§19.2:build 不要求也不读取它);整份 grant 的字节摘要照常核对。 */
export function parseOwnerGrant(
  bytes: Uint8Array,
  pin: string,
  opts: { readEval: boolean } = { readEval: true },
): Parsed<OwnerGrant> {
  const fail = attestationFail;
  const o = openRecord(
    bytes,
    pin,
    'grant',
    [
      'granted_by',
      'granted_on',
      'repo_id',
      'commit_sha',
      'files_manifest_sha256',
      'whitelist_sha256',
      'category',
      'reachability_evidence_sha256',
      'content_reviewed',
    ],
    ['eval'],
    fail,
  );
  // MUTATION-ANCHOR: M-RC-GRANT-ALLFIELDS(字段形状放宽 / 漏检任一字段 -> 半成品授权放行)
  const ok =
    isLabel(o['granted_by']) &&
    isDate(o['granted_on']) &&
    isRepoId(o['repo_id']) &&
    isCommitSha(o['commit_sha']) &&
    isHex(o['files_manifest_sha256']) &&
    isHex(o['whitelist_sha256']) &&
    isCategory(o['category']) &&
    isHex(o['reachability_evidence_sha256']) &&
    o['content_reviewed'] === true;
  if (!ok) throw fail('grant_shape');
  let ev: OwnerGrant['eval'];
  if (opts.readEval && o['eval'] !== undefined) {
    const e = o['eval'];
    if (
      !isObj(e) ||
      Object.keys(e).sort().join() !== 'eval_lock_sha256,questions_sha256' ||
      !isHex(e['questions_sha256']) ||
      !isHex(e['eval_lock_sha256'])
    )
      throw fail('grant_shape');
    ev = { questions_sha256: e['questions_sha256'], eval_lock_sha256: e['eval_lock_sha256'] };
  }
  return {
    sha256: pin,
    value: {
      granted_by: o['granted_by'] as string,
      granted_on: o['granted_on'] as string,
      repo_id: o['repo_id'] as string,
      commit_sha: o['commit_sha'] as string,
      files_manifest_sha256: o['files_manifest_sha256'] as string,
      whitelist_sha256: o['whitelist_sha256'] as string,
      category: o['category'] as string,
      reachability_evidence_sha256: o['reachability_evidence_sha256'] as string,
      content_reviewed: true,
      ...(ev !== undefined ? { eval: ev } : {}),
    },
  };
}

export function parseAcceptanceRecord(bytes: Uint8Array, pin: string): Parsed<AcceptanceRecord> {
  const fail = attestationFail;
  const o = openRecord(
    bytes,
    pin,
    'acceptance',
    [
      'accepted_by',
      'accepted_on',
      'grant_sha256',
      'reachability_evidence_sha256',
      'public_reachable',
    ],
    ['registry_root_sha256', 'sources_currency_sha256'],
    fail,
  );
  if (
    !isLabel(o['accepted_by']) ||
    !isDate(o['accepted_on']) ||
    !isHex(o['grant_sha256']) ||
    !isHex(o['reachability_evidence_sha256']) ||
    o['public_reachable'] !== true ||
    ('registry_root_sha256' in o && !isHex(o['registry_root_sha256'])) ||
    ('sources_currency_sha256' in o && !isHex(o['sources_currency_sha256']))
  )
    throw fail('acceptance_shape');
  return {
    sha256: pin,
    value: {
      accepted_by: o['accepted_by'],
      accepted_on: o['accepted_on'],
      grant_sha256: o['grant_sha256'],
      reachability_evidence_sha256: o['reachability_evidence_sha256'],
      public_reachable: true,
      ...(isHex(o['registry_root_sha256'])
        ? { registry_root_sha256: o['registry_root_sha256'] }
        : {}),
      ...(isHex(o['sources_currency_sha256'])
        ? { sources_currency_sha256: o['sources_currency_sha256'] }
        : {}),
    },
  };
}

/**
 * 登记根钉住(CONTRACT §20.13 第 2 条 / §20.13a 第 6 条):`required` = 发布(缺键即拒);`optional` = build / eval(带键才核)。
 * 比较对象是登记根规范路径字面的 sha256。返回是否相符;调用方按各自错误码拒绝,零登记零请求。
 */
export function registryRootPinned(
  pin: string | null | undefined,
  registryRoot: string,
  mode: 'required' | 'optional',
): boolean {
  // MUTATION-ANCHOR: M-RC-REGISTRY-PIN(登记根钉住:发布缺键即拒、带键时 build / eval / 发布都核摘要相等)
  if (pin === undefined || pin === null) return mode === 'optional';
  return isHex(pin) && sha256Hex(registryRoot) === pin;
}

/** 预算确认(按 kind 键集严格):build = {by,on,plan_sha256,grant_sha256,build_max_tokens};eval = build + eval_max_tokens。 */
export function parseBudgetConfirmation(
  bytes: Uint8Array,
  pin: string,
  kind: BudgetKind,
): Parsed<BudgetConfirmation> {
  const fail = budgetFail;
  const base = ['by', 'on', 'plan_sha256', 'grant_sha256', 'build_max_tokens'];
  const o = openRecord(
    bytes,
    pin,
    'budget',
    kind === 'eval' ? [...base, 'eval_max_tokens'] : base,
    [],
    fail,
  );
  if (
    !isLabel(o['by']) ||
    !isDate(o['on']) ||
    !isHex(o['plan_sha256']) ||
    !isHex(o['grant_sha256']) ||
    !posInt(o['build_max_tokens']) ||
    (kind === 'eval' && !posInt(o['eval_max_tokens']))
  )
    throw fail('budget_shape');
  return {
    sha256: pin,
    value: {
      by: o['by'],
      on: o['on'],
      plan_sha256: o['plan_sha256'],
      grant_sha256: o['grant_sha256'],
      build_max_tokens: o['build_max_tokens'],
      ...(kind === 'eval' ? { eval_max_tokens: o['eval_max_tokens'] as number } : {}),
    },
  };
}
