/**
 * `REALCORPUS.lock.json`(CONTRACT §19.4 / §19.13)。
 * 字节只由输入决定:无时钟、无绝对路径;规范 JSON(递归键序)+ 结尾换行;摘要覆盖**原始字节**。
 */
import { KwError } from '../ports/errors.js';
import { canonicalJson, decodeStrict, sha256Hex, utf8 } from '../util/hash.js';
import { assertExactWhitelist, denyReason, KW5_WHITELIST_V1, safeRelPath } from './whitelist.js';

export type RealCorpusLock = {
  kw_realcorpus_lock: 1;
  repo_kind: 'public_git_commit';
  repo_id: string;
  commit_sha: string;
  category: string;
  whitelist: { include: string[]; exclude: string[]; named_by: string; named_on: string };
  files: Array<{ path: string; sha256: string }>;
  file_count: number;
  total_bytes: number;
};

export type LockInput = {
  repoId: string;
  commitSha: string;
  category: string;
  namedBy: string;
  namedOn: string;
  files: ReadonlyArray<{ path: string; bytes: Uint8Array }>;
};

export type EncodedLock = {
  lock: RealCorpusLock;
  lockBytes: Uint8Array;
  lockSha256: string;
  digestFile: string;
};

export const LOCK_FILE_NAME = 'REALCORPUS.lock.json';
export const DIGEST_FILE_NAME = 'REALCORPUS.lock.sha256';

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
// 仓库标识串(非 URL):可带一个 `/`;不含 `:`、空白与 `@`,故 URL / scp 形式都不合法
const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?$/;
const CATEGORY = /^[a-z0-9][a-z0-9-]{0,63}$/;

const gate = (reason: string, extra: Record<string, string> = {}): KwError =>
  new KwError('E_REAL_CORPUS_GATE', { reason, ...extra });

export const isCommitSha = (s: unknown): s is string => typeof s === 'string' && HEX40.test(s);
export const isRepoId = (s: unknown): s is string => typeof s === 'string' && REPO_ID.test(s);
export const isCategory = (s: unknown): s is string => typeof s === 'string' && CATEGORY.test(s);
/** owner 点名的标签:非空、已修剪、≤ 128、无控制字符(Unicode Cc)。 */
export const isLabel = (s: unknown): s is string =>
  typeof s === 'string' && s.length > 0 && s.length <= 128 && s === s.trim() && !/\p{Cc}/u.test(s); // Unicode Cc:C0、DEL 与 C1(含 U+0085)

/** 导出入参的形状(导出前、读任何对象前调用)。 */
export function assertLockInputShape(i: Omit<LockInput, 'files'>): void {
  if (
    !isRepoId(i.repoId) ||
    !isCategory(i.category) ||
    !isLabel(i.namedBy) ||
    !isLabel(i.namedOn) ||
    !isCommitSha(i.commitSha)
  )
    throw gate('lock_input');
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function encodeLock(i: LockInput): EncodedLock {
  assertLockInputShape(i);
  const files = [...i.files].sort((a, b) => cmp(a.path, b.path));
  assertExactWhitelist(
    { include: [...KW5_WHITELIST_V1], exclude: [] },
    files.map((f) => f.path),
  );
  const lock: RealCorpusLock = {
    kw_realcorpus_lock: 1,
    repo_kind: 'public_git_commit',
    repo_id: i.repoId,
    commit_sha: i.commitSha,
    category: i.category,
    whitelist: {
      include: [...KW5_WHITELIST_V1],
      exclude: [],
      named_by: i.namedBy,
      named_on: i.namedOn,
    },
    files: files.map((f) => ({ path: f.path, sha256: sha256Hex(f.bytes) })),
    file_count: files.length,
    total_bytes: files.reduce((n, f) => n + f.bytes.length, 0),
  };
  const lockBytes = utf8(canonicalJson(lock) + '\n');
  const lockSha256 = sha256Hex(lockBytes);
  return { lock, lockBytes, lockSha256, digestFile: `${lockSha256}  ${LOCK_FILE_NAME}\n` };
}

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): void {
  const ks = Object.keys(o).sort();
  const want = [...keys].sort();
  if (ks.length !== want.length || ks.some((k, i) => k !== want[i])) throw gate('lock_shape');
}
const shape = (ok: boolean): void => {
  if (!ok) throw gate('lock_shape');
};
const strArray = (x: unknown): x is string[] =>
  Array.isArray(x) && x.every((e) => typeof e === 'string');
const nonNegInt = (x: unknown): x is number =>
  typeof x === 'number' && Number.isInteger(x) && x >= 0;

/**
 * 校验顺序(拒绝优先,每一步只依赖前面已通过的步骤):pin(原始字节摘要)→ 规范 JSON 往返字节全等(拒重复键 / 非规范)
 * → 键集严格相等 → 字段形状 → **内置拒收集合** → **白名单三者全等谓词** → 计数。
 * 内置拒收排在谓词前:对白名单外的点文件 / 密钥后缀路径可达,reason 区分为 `denied_path`。
 */
export function parseLock(bytes: Uint8Array, pin: string): RealCorpusLock {
  // MUTATION-ANCHOR: M-RC-LOCK-PIN
  if (typeof pin !== 'string' || !HEX64.test(pin) || sha256Hex(bytes) !== pin)
    throw gate('lock_pin');
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeStrict(bytes));
  } catch {
    throw gate('lock_shape');
  }
  // MUTATION-ANCHOR: M-RC-LOCK-CANONICAL
  let canon: Uint8Array;
  try {
    canon = utf8(canonicalJson(parsed) + '\n');
  } catch {
    throw gate('lock_shape'); // 例如 1e400 解析成 Infinity
  }
  if (canon.length !== bytes.length || canon.some((b, k) => b !== bytes[k]))
    throw gate('lock_shape');
  shape(isObj(parsed));
  const o = parsed as Record<string, unknown>;
  exactKeys(o, [
    'kw_realcorpus_lock',
    'repo_kind',
    'repo_id',
    'commit_sha',
    'category',
    'whitelist',
    'files',
    'file_count',
    'total_bytes',
  ]);
  shape(o['kw_realcorpus_lock'] === 1);
  // 私有 / 本地目录 / 其它语料形态一律拒:只认「公开 git 提交」一种
  shape(o['repo_kind'] === 'public_git_commit');
  shape(isRepoId(o['repo_id']) && isCommitSha(o['commit_sha']) && isCategory(o['category']));
  const wl = o['whitelist'];
  shape(isObj(wl));
  const w = wl as Record<string, unknown>;
  exactKeys(w, ['include', 'exclude', 'named_by', 'named_on']);
  shape(strArray(w['include']) && strArray(w['exclude']));
  shape(isLabel(w['named_by']) && isLabel(w['named_on']));
  const rawFiles = o['files'];
  shape(Array.isArray(rawFiles));
  const files: Array<{ path: string; sha256: string }> = [];
  for (const f of rawFiles as unknown[]) {
    shape(isObj(f));
    const fo = f as Record<string, unknown>;
    exactKeys(fo, ['path', 'sha256']);
    shape(typeof fo['path'] === 'string' && safeRelPath(fo['path']));
    shape(typeof fo['sha256'] === 'string' && HEX64.test(fo['sha256']));
    files.push({ path: fo['path'] as string, sha256: fo['sha256'] as string });
  }
  // 路径唯一且已排序(严格升序,UTF-16 码元序)
  for (let k = 1; k < files.length; k++)
    shape(cmp((files[k - 1] as { path: string }).path, (files[k] as { path: string }).path) < 0);
  shape(nonNegInt(o['file_count']) && o['file_count'] === files.length);
  shape(nonNegInt(o['total_bytes']));
  const include = w['include'] as string[];
  const exclude = w['exclude'] as string[];
  // MUTATION-ANCHOR: M-RC-LOCK-DENY-BEFORE-WHITELIST
  for (const p of [...files.map((f) => f.path), ...include]) {
    if (denyReason(p) !== null) throw gate('denied_path');
  }
  assertExactWhitelist(
    { include, exclude },
    files.map((f) => f.path),
  );
  return {
    kw_realcorpus_lock: 1,
    repo_kind: 'public_git_commit',
    repo_id: o['repo_id'] as string,
    commit_sha: o['commit_sha'] as string,
    category: o['category'] as string,
    whitelist: {
      include,
      exclude,
      named_by: w['named_by'] as string,
      named_on: w['named_on'] as string,
    },
    files,
    file_count: files.length,
    total_bytes: o['total_bytes'] as number,
  };
}
