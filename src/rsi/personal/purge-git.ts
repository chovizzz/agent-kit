/**
 * purge 改写私有仓库历史的 git 操作库(W0-33;设计 v4 §5 的 R0 / R1 / R3 / R5 / R6)。
 *
 * **git 出口不变**:本文件不 import `runSync`——全部 git 调用经调用方传入的 {@link ClosedGit}(`repo-check.ts` 的 `createClosedGit`,封闭配置),
 * 所以 `src/rsi/**` 里能拿到 `runSync` 的文件仍是 commit.ts / commit-journal.ts / repo-check.ts 三个(`test/lint/personal-single-git-exit.test.ts` 不变,
 * 另有用例钉住本文件不得 import `io/exec`)。本文件只做**读与对象写**(`hash-object -w` / `mktree` 写悬空对象)、R5 的 `reflog expire` / `gc`;
 * **不动任何 ref**(CAS 在 `commit.ts` 的 `commitPersonalRewrite`)。
 *
 * 所有函数同步(git 子进程是 `spawnSync`)。读取失败 = 抛 {@link PersonalGitError}(不当成「不存在」);
 * 历史本身不满足前提 = 抛 {@link PurgeHistoryError}(`code` 对应 `PurgeStayCode` 的需人处置类)。
 */
import { createHash } from 'node:crypto';
import { PersonalLifecycleRecordSchema } from '../../contracts/rsi-personal.js';
import { RSI_PURGE_FROZEN_MAX, type PurgeFrozenSet } from '../../contracts/rsi.js';
import { gitMust, PersonalGitError, revParse, type ClosedGit } from './repo-check.js';

export { PersonalGitError };

/** 历史不满足改写前提;`code` 即 `PurgeStayCode`(需人处置类)的子集 */
export class PurgeHistoryError extends Error {
  override readonly name = 'PurgeHistoryError';
  constructor(
    readonly code:
      'extra_refs' | 'history_not_linear' | 'history_unclassifiable' | 'frozen_set_too_large',
    detail?: string,
  ) {
    super(`purge history: ${code}${detail === undefined ? '' : ` (${detail})`}`);
  }
}

/** 重建后含 F 标识的提交消息整条替换成它(固定文案,不含任何标识) */
export const REDACTED_MESSAGE = 'rsi: purge_rewrite redacted\n';

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const uniqSorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

// ---------------------------------------------------------------------------
// 基础读
// ---------------------------------------------------------------------------

export interface Commit {
  oid: string;
  parents: string[];
}

/** `rev-list --parents --stdin`:`roots` 可达的全部提交(顺序不保证) */
export function listCommits(git: ClosedGit, roots: readonly string[]): Commit[] {
  if (roots.length === 0) return [];
  const out = gitMust(git, 'rev-list', ['rev-list', '--parents', '--stdin'], {
    input: `${roots.join('\n')}\n`,
    readOnly: true,
  });
  const res: Commit[] = [];
  for (const line of out.split('\n').filter((x) => x !== '')) {
    const [oid, ...parents] = line.split(' ');
    if (oid === undefined || !/^[0-9a-f]{40}$/.test(oid)) {
      throw new PurgeHistoryError('history_unclassifiable', 'rev-list');
    }
    res.push({ oid, parents });
  }
  return res;
}

export interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
}

/**
 * `ls-tree -r -z --full-tree`(默认只列叶子);`withTrees` = 加 `-t`,把目录条目(`type = 'tree'`,含显式空子树)也列出来——
 * 只用叶子重建 / 判定,空子树就「看不见」(W0-33 第 9 条⑤)。
 */
export function treeEntries(
  git: ClosedGit,
  commit: string,
  /** 只读查询(不重建)可跳过无法无损表示的路径:它们不可能等于任何(合法 UTF-8 的)冻结路径 */
  skipLossyPaths = false,
  withTrees = false,
): TreeEntry[] {
  const out = gitMust(
    git,
    'ls-tree',
    ['ls-tree', '-r', ...(withTrees ? ['-t'] : []), '-z', '--full-tree', commit],
    { readOnly: true },
  );
  const res: TreeEntry[] = [];
  for (const ent of out.split('\0').filter((x) => x !== '')) {
    const tab = ent.indexOf('\t');
    const meta = ent.slice(0, tab).split(' ');
    const [mode, type, oid] = meta;
    if (mode === undefined || type === undefined || oid === undefined || tab < 0) {
      throw new PurgeHistoryError('history_unclassifiable', 'ls-tree');
    }
    const p = ent.slice(tab + 1);
    // 路径不是合法 UTF-8(出现替换字符)→ 无法无损重建(会被改名 / 与别的路径合并):fail-closed,不猜
    if (p.includes('\uFFFD')) {
      if (skipLossyPaths) continue;
      throw new PurgeHistoryError('history_unclassifiable', 'non_utf8_path');
    }
    res.push({ mode, type, oid, path: p });
  }
  return res;
}

// ---------------------------------------------------------------------------
// R0:结构与线性检查
// ---------------------------------------------------------------------------

/**
 * R0:仓库里**只有** `refs/heads/rsi` 一个 ref(其它分支 / stash / 标签 → `extra_refs`,不删用户引用),且 `refs/heads/rsi` 的历史线性
 * (任一提交有 >1 个父提交 → `history_not_linear`)。返回 tip(`rsi` 不存在 → 抛 `history_unclassifiable`)。
 * 工作树 / HEAD / 属主判定不在这里(`openPersonalRepo` 已做)。
 */
export function checkRewritable(git: ClosedGit): string {
  const refs = gitMust(git, 'for-each-ref', ['for-each-ref', '--format=%(refname)'], {
    readOnly: true,
  })
    .split('\n')
    .filter((x) => x !== '');
  if (refs.some((r) => r !== 'refs/heads/rsi')) throw new PurgeHistoryError('extra_refs');
  const tip = revParse(git, 'refs/heads/rsi^{commit}');
  if (tip === null) throw new PurgeHistoryError('history_unclassifiable', 'no_rsi_ref');
  for (const c of listCommits(git, [tip])) {
    if (c.parents.length > 1) throw new PurgeHistoryError('history_not_linear');
  }
  return tip;
}

// ---------------------------------------------------------------------------
// R1:发现并冻结 F
// ---------------------------------------------------------------------------

/** 记录某个历史版本里与 purge 有关的字段 */
interface RecordVersion {
  id: string;
  runId: string | null;
  paths: string[];
  sha: string;
}

const LIFECYCLE_FILE_RE = /^lifecycle\/(ra_[0-9a-f]{12})\.json$/;

/** 候选 `id` 在两个类别下的目标路径(`gates.expectedTargetPath` 的两种取值;测试对照真实函数) */
export const categoryTargetPaths = (id: string): string[] => [
  `rules/${id}.md`,
  `pitfalls/${id}.md`,
];

export interface Discovery {
  /** F:id / 路径 / 冻结时的 blob oid / content_sha256(各自升序去重) */
  frozen: PurgeFrozenSet;
  /** 来源未知(`source_proposal` 缺失 / null)而**未纳入** F 的候选 id(报告 `provenance_unknown`) */
  provenanceUnknown: string[];
  /** 本次扫描过的提交数(诊断) */
  commits: number;
}

interface Scan {
  commits: Commit[];
  versions: RecordVersion[];
  pathOids: Map<string, Set<string>>;
  /** 每个提交的叶子路径集合(判据 b 用) */
  pathsByCommit: Map<string, Set<string>>;
  unknown: Set<string>;
}

function parseRecord(
  git: ClosedGit,
  blob: string,
  pathHint: string,
): RecordVersion & { hasSource: boolean } {
  const raw = gitMust(git, 'cat-file', ['cat-file', 'blob', blob], { readOnly: true });
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new PurgeHistoryError('history_unclassifiable', 'record_json');
  }
  const p = PersonalLifecycleRecordSchema.safeParse(json);
  if (!p.success) throw new PurgeHistoryError('history_unclassifiable', 'record_schema');
  const r = p.data;
  if (`lifecycle/${r.id}.json` !== pathHint) {
    throw new PurgeHistoryError('history_unclassifiable', 'record_id_path');
  }
  const runId = r.source_proposal?.run_id ?? null;
  return {
    id: r.id,
    runId,
    paths: [...r.target_paths],
    sha: r.content_sha256,
    hasSource: r.source_proposal !== null && r.source_proposal !== undefined,
  };
}

/** 对 `roots` 可达的**全部提交**逐个扫描(任一记录读不出 / 解析失败 → `history_unclassifiable`,不猜) */
function scan(git: ClosedGit, roots: readonly string[]): Scan {
  const commits = listCommits(git, roots);
  const versions: RecordVersion[] = [];
  const cache = new Map<string, RecordVersion & { hasSource: boolean }>();
  const pathOids = new Map<string, Set<string>>();
  const pathsByCommit = new Map<string, Set<string>>();
  const unknown = new Set<string>();
  for (const c of commits) {
    const set = new Set<string>();
    for (const e of treeEntries(git, c.oid, false, true)) {
      set.add(e.path);
      if (e.type === 'tree') {
        // 目录条目只进「路径集合」(判据 b);不是叶子:不进 pathOids / oids。`lifecycle/` 下不许有任何子树
        if (e.path.startsWith('lifecycle/')) {
          throw new PurgeHistoryError('history_unclassifiable', 'lifecycle_entry');
        }
        continue;
      }
      let s = pathOids.get(e.path);
      if (s === undefined) pathOids.set(e.path, (s = new Set()));
      s.add(e.oid);
      if (e.path.startsWith('lifecycle/')) {
        if (!LIFECYCLE_FILE_RE.test(e.path) || e.type !== 'blob') {
          throw new PurgeHistoryError('history_unclassifiable', 'lifecycle_entry');
        }
        let v = cache.get(e.oid);
        if (v === undefined) {
          v = parseRecord(git, e.oid, e.path); // 读不出 / 解析失败 → 抛 history_unclassifiable(不猜)
          cache.set(e.oid, v);
          versions.push(v);
          if (!v.hasSource) unknown.add(v.id);
        } else if (`lifecycle/${v.id}.json` !== e.path) {
          // 同一 blob 出现在别的 lifecycle 路径:缓存只省解析,身份校验对每个条目都做
          throw new PurgeHistoryError('history_unclassifiable', 'record_id_path');
        }
      }
    }
    pathsByCommit.set(c.oid, set);
  }
  return { commits, versions, pathOids, pathsByCommit, unknown };
}

/** `taintRuns` 命中的 id 集合(来源 run ∈ 目标;某个 id 的任一历史版本命中即纳入) */
function membersOf(s: Scan, taintRuns: ReadonlySet<string>): Set<string> {
  const m = new Set<string>();
  for (const v of s.versions) if (v.runId !== null && taintRuns.has(v.runId)) m.add(v.id);
  return m;
}

/**
 * R1:对 `roots`(R1 / R3 开始时传 tip)可达的全部提交发现 F。`frozenIds` 非空时(重新发现)把它们并入成员(F 只增不减)。
 * 超过冻结集上限 → `frozen_set_too_large`(不截断)。
 */
export function discover(
  git: ClosedGit,
  roots: readonly string[],
  taintRuns: readonly string[],
  keep: Pick<PurgeFrozenSet, 'ids' | 'paths'> & Partial<Pick<PurgeFrozenSet, 'shas'>> = {
    ids: [],
    paths: [],
  },
): Discovery {
  const s = scan(git, roots);
  const ids = membersOf(s, new Set(taintRuns));
  for (const id of keep.ids) ids.add(id);
  // 旧一代冻结路径一并沿用:记录本身已被改写掉后,只靠记录版本重建不出它的 target_paths,后继提交写到这些路径上的新 blob 也必须进 oids(判据 e)
  const paths = new Set<string>(keep.paths);
  // 旧一代的 content_sha256 一并沿用:记录被改写移除后,只靠本轮发现的记录版本拿不到它们(提交消息标识要用合并后的 ids / shas 判)
  const shas = new Set<string>(keep.shas ?? []);
  for (const v of s.versions) {
    if (!ids.has(v.id)) continue;
    for (const p of v.paths) paths.add(p);
    shas.add(v.sha);
  }
  for (const id of ids) {
    for (const p of categoryTargetPaths(id)) paths.add(p);
    paths.add(`lifecycle/${id}.json`);
  }
  const oids = new Set<string>();
  for (const p of paths) for (const o of s.pathOids.get(p) ?? []) oids.add(o);
  // 对象库声明(W0-33 第 9 条③):消息含 F 标识的原提交也要物理清除,它们的 OID 同样进 oids(判据 e);提交没有路径别名,判据 c 不给共享豁免
  for (const o of markerCommits(git, roots, { ids, shas })) oids.add(o);
  const frozen: PurgeFrozenSet = {
    ids: uniqSorted(ids),
    paths: uniqSorted(paths),
    oids: uniqSorted(oids),
    shas: uniqSorted(shas),
  };
  if (
    frozen.ids.length > RSI_PURGE_FROZEN_MAX.ids ||
    frozen.paths.length > RSI_PURGE_FROZEN_MAX.paths ||
    frozen.oids.length > RSI_PURGE_FROZEN_MAX.oids ||
    frozen.shas.length > RSI_PURGE_FROZEN_MAX.shas
  ) {
    throw new PurgeHistoryError('frozen_set_too_large');
  }
  return {
    frozen,
    provenanceUnknown: uniqSorted([...s.unknown].filter((id) => !ids.has(id))),
    commits: s.commits.length,
  };
}

/** 消息含 F 标识(id / content_sha256)的提交 OID(`roots` 可达的全部提交;升序去重)。F 的标识为空 → 不跑 git */
export function markerCommits(
  git: ClosedGit,
  roots: readonly string[],
  f: { ids: Iterable<string>; shas: Iterable<string> },
): string[] {
  const marks = { ids: [...f.ids], shas: [...f.shas] };
  if (roots.length === 0 || (marks.ids.length === 0 && marks.shas.length === 0)) return [];
  // `%H NUL %B NUL`(tformat 另给每条一个换行,落在下一个哈希前面,取值时 trim)
  const out = gitMust(git, 'log', ['log', '--stdin', '--format=%H%x00%B%x00'], {
    input: `${roots.join('\n')}\n`,
    readOnly: true,
  });
  const parts = out.split('\0');
  const res = new Set<string>();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const oid = (parts[i] as string).trim();
    if (!/^[0-9a-f]{40}$/.test(oid)) throw new PurgeHistoryError('history_unclassifiable', 'log');
    if (messageHasMarker(parts[i + 1] as string, marks)) res.add(oid);
  }
  return uniqSorted(res);
}

/**
 * R5 前补扫(消息侧):`roots`(含 reflog 两侧)可达的提交里,消息含 F 标识、却不在 `frozen.oids` 里的提交 OID。
 * 只被 reflog 持有的这类提交,R5 清掉 reflog 之后再没有东西能把它与 F 关联起来(被 `.keep` pack 留住时判据 e 不会去问它)。
 */
export function uncoveredMarkerCommits(
  git: ClosedGit,
  roots: readonly string[],
  frozen: PurgeFrozenSet,
): string[] {
  const have = new Set(frozen.oids);
  return markerCommits(git, roots, frozen).filter((o) => !have.has(o));
}

/** `a ⊆ b`(F 只增不减的比较;T1 判定 F′ ≠ F 即「F′ 有 F 没有的成员」) */
export function frozenCovers(have: PurgeFrozenSet, need: PurgeFrozenSet): boolean {
  const cov = (a: readonly string[], b: readonly string[]): boolean => {
    const s = new Set(a);
    return b.every((x) => s.has(x));
  };
  return (
    cov(have.ids, need.ids) &&
    cov(have.paths, need.paths) &&
    cov(have.oids, need.oids) &&
    cov(have.shas, need.shas)
  );
}

/** 两个冻结集的并集(E1 / E2:`frozen=F′`〔并集,取新值〕) */
export function frozenUnion(a: PurgeFrozenSet, b: PurgeFrozenSet): PurgeFrozenSet {
  return {
    ids: uniqSorted([...a.ids, ...b.ids]),
    paths: uniqSorted([...a.paths, ...b.paths]),
    oids: uniqSorted([...a.oids, ...b.oids]),
    shas: uniqSorted([...a.shas, ...b.shas]),
  };
}

/** 冻结集是否在上限之内(并集构造回边时复核;超限 = `frozen_set_too_large`,不截断) */
export function frozenWithinMax(f: PurgeFrozenSet): boolean {
  return (
    f.ids.length <= RSI_PURGE_FROZEN_MAX.ids &&
    f.paths.length <= RSI_PURGE_FROZEN_MAX.paths &&
    f.oids.length <= RSI_PURGE_FROZEN_MAX.oids &&
    f.shas.length <= RSI_PURGE_FROZEN_MAX.shas
  );
}

/** `path` 的某个上级目录名恰是冻结路径(冻结路径在某个提交里是目录):按叶子精确匹配无法安全删除,调用方 fail-closed */
function underFrozenPath(path: string, drop: ReadonlySet<string>): boolean {
  for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
    if (drop.has(path.slice(0, i))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// R3:确定性重建(只写悬空对象)
// ---------------------------------------------------------------------------

interface DirNode {
  leaves: Map<string, { mode: string; type: string; oid: string }>;
  dirs: Map<string, DirNode>;
  /** 原树里这个目录条目本来就是空树(`ls-tree -t` 列出它却没有任何子条目):没有叶子也要写回;因删除 F 路径而变空的目录不带此标记 */
  keepEmpty: boolean;
}

const newDir = (): DirNode => ({ leaves: new Map(), dirs: new Map(), keepEmpty: false });

function dirOf(root: DirNode, segs: readonly string[]): DirNode {
  let node = root;
  for (const seg of segs) {
    let next = node.dirs.get(seg);
    if (next === undefined) node.dirs.set(seg, (next = newDir()));
    node = next;
  }
  return node;
}

function insertEntry(root: DirNode, e: TreeEntry): void {
  const segs = e.path.split('/');
  dirOf(root, segs.slice(0, -1)).leaves.set(segs[segs.length - 1] as string, {
    mode: e.mode,
    type: e.type,
    oid: e.oid,
  });
}

/** 写各层 tree(`mktree -z --missing`:gitlink 的对象不在库里);因删除而变空的目录不写,原本就是空树的目录写回;返回根树 oid */
function writeNode(git: ClosedGit, node: DirNode): string {
  const ents: string[] = [];
  for (const [name, l] of node.leaves) ents.push(`${l.mode} ${l.type} ${l.oid}\t${name}\0`);
  for (const [name, child] of node.dirs) {
    if (child.leaves.size === 0 && child.dirs.size === 0 && !child.keepEmpty) continue;
    ents.push(`040000 tree ${writeNode(git, child)}\t${name}\0`);
  }
  return gitMust(git, 'mktree', ['mktree', '-z', '--missing'], { input: ents.join('') });
}

interface RawCommit {
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  message: string;
}

/** 原提交的原始文本(`cat-file commit`,不经 `gitMust` 的换行裁剪)→ 逐字字段;不能无损往返(替换字符 / 缺行)→ `history_unclassifiable` */
function readCommit(git: ClosedGit, oid: string): RawCommit {
  const r = git.run(['cat-file', 'commit', oid], { readOnly: true });
  if (r.status !== 0) throw new PersonalGitError('cat-file commit', r);
  const raw = r.stdout;
  if (raw.includes('�')) throw new PurgeHistoryError('history_unclassifiable', 'non_utf8');
  const cut = raw.indexOf('\n\n');
  if (cut < 0) throw new PurgeHistoryError('history_unclassifiable', 'no_message_separator');
  const header = raw.slice(0, cut).split('\n');
  const message = raw.slice(cut + 2);
  let tree: string | null = null;
  const parents: string[] = [];
  let author: string | null = null;
  let committer: string | null = null;
  for (const line of header) {
    if (line.startsWith(' ')) continue; // gpgsig / mergetag 的续行:随扩展头一并丢弃
    if (line.startsWith('tree ')) tree = line.slice(5);
    else if (line.startsWith('parent ')) parents.push(line.slice(7));
    else if (line.startsWith('author ')) author = line;
    else if (line.startsWith('committer ')) committer = line;
    // gpgsig / encoding / mergetag 等扩展头:丢弃(重建后签名必然失效;R3 记 `signature_dropped` 信息项由调用方按 `droppedHeaders` 报)
  }
  if (tree === null || author === null || committer === null) {
    throw new PurgeHistoryError('history_unclassifiable', 'commit_header');
  }
  return { tree, parents, author, committer, message };
}

export interface RewritePlan {
  /** 新 tip(R3 重建出的悬空提交) */
  targetTip: string;
  targetTree: string;
  /** 重建的提交数 */
  commits: number;
}

/** 提交消息是否含 F 的任一 id / content_sha256 */
export function messageHasMarker(
  message: string,
  f: Pick<PurgeFrozenSet, 'ids' | 'shas'>,
): boolean {
  return f.ids.some((id) => message.includes(id)) || f.shas.some((s) => message.includes(s));
}

/**
 * R3:沿线性历史**从最老的提交起**逐个重建:树去掉 `frozen.paths`(含记录本身);提交对象自己拼原始文本、经 `hash-object -t commit -w --stdin` 写入——
 * 只含 `tree` / `parent`(旧→新映射)/ `author` / `committer`(两行**逐字复制**,含时区与身份)/ 空行 / message 原字节;message 含 F 的 id / content_sha256 → **整条**替换。
 * 不依赖 now / 时区 / 环境,所以同一输入得同一 tip(`rebuild_tip_identical_across_now_tz_env`)。
 */
export function rebuild(git: ClosedGit, oldHead: string, f: PurgeFrozenSet): RewritePlan {
  const commits = listCommits(git, [oldHead]);
  const byOid = new Map(commits.map((c) => [c.oid, c]));
  const chain: string[] = [];
  for (let cur: string | undefined = oldHead; cur !== undefined;) {
    const c = byOid.get(cur);
    if (c === undefined) throw new PurgeHistoryError('history_unclassifiable', 'chain');
    if (c.parents.length > 1) throw new PurgeHistoryError('history_not_linear');
    chain.push(cur);
    cur = c.parents[0];
  }
  if (chain.length !== commits.length) throw new PurgeHistoryError('history_not_linear');
  chain.reverse(); // 最老 → 最新
  const drop = new Set(f.paths);
  const map = new Map<string, string>();
  let tipTree = '';
  for (const oid of chain) {
    const rc = readCommit(git, oid);
    const root = newDir();
    const ents = treeEntries(git, oid, false, true);
    const hasChild = new Set<string>();
    for (const e of ents)
      for (let i = e.path.indexOf('/'); i >= 0; i = e.path.indexOf('/', i + 1))
        hasChild.add(e.path.slice(0, i));
    for (const e of ents) {
      // 冻结路径在这个提交里是目录(其下有文件,或本身是空子树):契约只授权删除候选文件,不授权删子树 → fail-closed
      if (e.type === 'tree') {
        if (drop.has(e.path) || underFrozenPath(e.path, drop))
          throw new PurgeHistoryError('history_unclassifiable', 'frozen_path_is_dir');
        // 原本就是空树的条目(无关路径)原样保留;非空目录由它的叶子重建
        if (!hasChild.has(e.path)) dirOf(root, e.path.split('/')).keepEmpty = true;
        continue;
      }
      if (drop.has(e.path)) continue;
      if (underFrozenPath(e.path, drop))
        throw new PurgeHistoryError('history_unclassifiable', 'frozen_path_is_dir');
      insertEntry(root, e);
    }
    const tree = writeNode(git, root);
    const parents = rc.parents.map((p) => {
      const np = map.get(p);
      if (np === undefined) throw new PurgeHistoryError('history_unclassifiable', 'parent_map');
      return np;
    });
    const msg = messageHasMarker(rc.message, f) ? REDACTED_MESSAGE : rc.message;
    const text =
      `tree ${tree}\n` +
      parents.map((p) => `parent ${p}\n`).join('') +
      `${rc.author}\n${rc.committer}\n\n${msg}`;
    const created = gitMust(git, 'hash-object', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      input: text,
    });
    map.set(oid, created);
    tipTree = tree;
  }
  const targetTip = map.get(oldHead);
  if (targetTip === undefined) throw new PurgeHistoryError('history_unclassifiable', 'tip_map');
  return { targetTip, targetTree: tipTree, commits: chain.length };
}

// ---------------------------------------------------------------------------
// R5:清理
// ---------------------------------------------------------------------------

/** 伪引用(重置 / 合并 / 摘取遗留):不是 `for-each-ref` 能列出的 ref,但会让旧对象保持可达 */
const PSEUDO_REFS = ['ORIG_HEAD', 'FETCH_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'];

/**
 * R5(幂等):删伪引用 → `reflog expire --expire=now --expire-unreachable=now --all` → `gc --prune=now`(封闭配置已设 `gc.auto=0`,这里显式调用)。
 * 任一步失败抛 {@link PersonalGitError};是否真的清掉由 R6 的判据 e 判定。
 */
export function cleanup(git: ClosedGit): void {
  for (const ref of PSEUDO_REFS) {
    // `--no-deref`:伪引用可能是指向 `refs/heads/rsi` 的符号引用(用户自己的 git 操作可造出);默认会解引用并删掉真分支
    const r = git.run(['update-ref', '-d', '--no-deref', ref]);
    if (r.status !== 0) {
      // 本来就不存在(退出码 0 的 git 版本居多;个别版本报错)——只在 ref 仍可解析时才算失败
      if (revParse(git, ref) !== null) throw new PersonalGitError('update-ref -d', r);
    }
  }
  gitMust(git, 'reflog', ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all']);
  gitMust(git, 'gc', ['gc', '--prune=now', '--quiet']);
}

// ---------------------------------------------------------------------------
// R6:HistorySnapshot 与完成判据 a–e
// ---------------------------------------------------------------------------

/** 统一快照类型,由**唯一函数** {@link takeSnapshot} 产生 */
export interface HistorySnapshot {
  tip: string;
  refs_sha256: string;
  reflog_sha256: string;
  /** tip ∪ 所有 ref 指向的 oid ∪ reflog 条目**两侧**(旧 / 新)的全部 oid(去重升序) */
  roots: string[];
}

/** 持久形(journal 的 `verified` / `cleaned`):`roots[]` 折成摘要 */
export function snapshotRecord(s: HistorySnapshot): {
  tip: string;
  refs_sha256: string;
  reflog_sha256: string;
  roots_sha256: string;
} {
  return {
    tip: s.tip,
    refs_sha256: s.refs_sha256,
    reflog_sha256: s.reflog_sha256,
    roots_sha256: sha256(s.roots.join('\n')),
  };
}

/**
 * `tip` = `refs/heads/rsi` 的 oid;`refs_sha256` = `for-each-ref` 全部输出的摘要;`reflog_sha256` = 所有 ref(含 `HEAD`)的 reflog **完整条目内容**
 * (序号 / 新 oid / 说明)的摘要——不是条目数:条目替换 / 过期后补入也会改变摘要。
 * reflog 的**旧侧**(`git log -g` 只显示新侧)经 `rev-list --no-walk --reflog <tip>`(git 把每条 reflog 的旧、新两个 oid 都当起点;已被清掉的对象只给警告)纳入根集合(进 `roots_sha256`);
 * 命令里恒带 `<tip>`:reflog 全空时不带显式修订,rev-list 会报用法错(退出 129)。
 */
export function takeSnapshot(git: ClosedGit): HistorySnapshot {
  const tip = revParse(git, 'refs/heads/rsi^{commit}');
  if (tip === null) throw new PurgeHistoryError('history_unclassifiable', 'no_rsi_ref');
  const refsOut = gitMust(
    git,
    'for-each-ref',
    ['for-each-ref', '--format=%(refname) %(objectname)'],
    { readOnly: true },
  );
  const refLines = refsOut.split('\n').filter((x) => x !== '');
  const names = ['HEAD', ...refLines.map((l) => l.split(' ')[0] as string)];
  const roots = new Set<string>([tip]);
  for (const l of refLines) roots.add(l.split(' ')[1] as string);
  const reflogParts: string[] = [];
  for (const n of names) {
    const out = gitMust(git, 'log', ['log', '-g', '--no-abbrev', '--format=%H%x09%gd%x09%gs', n], {
      readOnly: true,
    });
    reflogParts.push(`${n}\n${out}`);
    for (const l of out.split('\n').filter((x) => x !== '')) {
      const h = l.split('\t')[0] as string;
      if (/^[0-9a-f]{40}$/.test(h)) roots.add(h);
    }
  }
  const sides = gitMust(git, 'rev-list', ['rev-list', '--no-walk', '--reflog', tip], {
    readOnly: true,
  })
    .split('\n')
    .filter((x) => /^[0-9a-f]{40}$/.test(x));
  for (const h of sides) roots.add(h);
  return {
    tip,
    refs_sha256: sha256(refsOut),
    reflog_sha256: sha256(reflogParts.join('\n--\n')),
    roots: uniqSorted(roots),
  };
}

export const snapshotsEqual = (a: HistorySnapshot, b: HistorySnapshot): boolean =>
  a.tip === b.tip &&
  a.refs_sha256 === b.refs_sha256 &&
  a.reflog_sha256 === b.reflog_sha256 &&
  a.roots.length === b.roots.length &&
  a.roots.every((r, i) => r === b.roots[i]);

/**
 * 冻结路径在 `roots`(含 reflog 两侧)可达的**全部**提交里出现过的 blob OID 中,不在 `frozen.oids` 里的那些(升序)。
 * R5 清掉 reflog 之前调用:只被 reflog 引用的后继提交若在冻结路径上写过新对象,清理之后就没有任何东西能再把该路径与该 OID 关联起来,
 * 对象因 `.keep` pack 等原因留存时判据 e 也不会去问它。只读树、只取 blob、不解析记录、跳过无法无损表示的路径(清理会清掉的垃圾不应因此卡住)。
 * **不排除 tip 树里仍活着的 OID**(W0-33 第 9 条②):「tip 里活着」不能代替共享分类,别名是共享还是不可修复由判据 c 判;
 * 并入 F 之后下一轮不再命中,不会空转。冻结路径为空 → 不扫描。
 */
export function uncoveredFrozenPathOids(
  git: ClosedGit,
  roots: readonly string[],
  frozen: PurgeFrozenSet,
): string[] {
  if (frozen.paths.length === 0) return [];
  const drop = new Set(frozen.paths);
  const have = new Set(frozen.oids);
  const extra = new Set<string>();
  for (const c of listCommits(git, roots)) {
    for (const e of treeEntries(git, c.oid, true)) {
      if (e.type === 'blob' && drop.has(e.path) && !have.has(e.oid)) extra.add(e.oid);
    }
  }
  return uniqSorted(extra);
}

export type CriteriaResult =
  | { kind: 'ok'; shared: { oid: string; path: string }[] }
  /**
   * 判据 a–d 失败:F 的内容标识在当前历史再现(调用方:HEAD 是 `target_tip` 后代 → E2;否则停留)。
   * `unrepairable`:F 的 blob 仍经**非 F 的 `lifecycle/` 路径**可达(改写只删 F 路径,删不掉它)——E2 换代不会有进展,调用方固定停留(W0-33 第 9 条④)
   */
  | { kind: 'reintroduced'; why: 'record' | 'path' | 'object' | 'message'; unrepairable?: true };

const isLifecyclePath = (p: string): boolean => p === 'lifecycle' || p.startsWith('lifecycle/');

/**
 * 判据 a–d(对**捕获的 `roots[]`**显式检查,不用实时 `--all` / `--reflog`,所以必然针对同一份固定根集合):
 *  a 重新发现为空(没有来源 run ∈ `taintRuns` 的记录,没有 F 的 id 的记录;读不出 → `history_unclassifiable` 由 {@link scan} 抛出);
 *  b F 的 `paths[]` 在任何提交的树里无条目;
 *  c `rev-list --objects <roots>` ∩ `frozen.oids` = ∅(例外:oid 仍经**非 F、非 lifecycle 路径**可达 → `shared`,逐条列出,不静默放行);
 *  d 提交消息不含 F 的 id / content_sha256。
 */
export function checkCriteria(
  git: ClosedGit,
  snap: HistorySnapshot,
  f: PurgeFrozenSet,
  taintRuns: readonly string[],
): CriteriaResult {
  const s = scan(git, snap.roots);
  const runs = new Set(taintRuns);
  const ids = new Set(f.ids);
  for (const v of s.versions) {
    if ((v.runId !== null && runs.has(v.runId)) || ids.has(v.id)) {
      return { kind: 'reintroduced', why: 'record' };
    }
  }
  const drop = new Set(f.paths);
  const objs = gitMust(git, 'rev-list', ['rev-list', '--objects', '--stdin'], {
    input: `${snap.roots.join('\n')}\n`,
    readOnly: true,
  });
  const frozenOids = new Set(f.oids);
  // `rev-list --objects` 按 oid 去重,只给出一个路径名,且显示名有损(在第一个换行处截断);这里只取它的 oid(可达性),
  // 路径别名一律用扫描树(`ls-tree -z`)时收集的**精确**路径,不依赖遍历顺序,也不解析显示名
  const aliases = new Map<string, Set<string>>();
  for (const [p, oids] of s.pathOids) {
    for (const o of oids) {
      if (!frozenOids.has(o)) continue;
      let set = aliases.get(o);
      if (set === undefined) aliases.set(o, (set = new Set()));
      set.add(p);
    }
  }
  const shared: { oid: string; path: string }[] = [];
  let objectBack = false;
  for (const line of objs.split('\n').filter((x) => x !== '')) {
    const sp = line.indexOf(' ');
    const oid = sp < 0 ? line : line.slice(0, sp);
    if (!frozenOids.has(oid)) continue;
    const names = aliases.get(oid);
    if (names === undefined) {
      // 没有任何路径别名:只可能是消息含 F 标识的原提交(提交没有路径,不适用共享豁免;可修复:重建会整条脱敏);其它类型 → 不猜
      const t = gitMust(git, 'cat-file', ['cat-file', '-t', oid], { readOnly: true }).trim();
      if (t !== 'commit') throw new PurgeHistoryError('history_unclassifiable', 'oid_type');
      objectBack = true;
      continue;
    }
    // 不可修复优先(W0-33 第 9 条④):经非 F 的 lifecycle 路径可达,E2 换代删不掉它
    for (const p of names) {
      if (isLifecyclePath(p) && !drop.has(p)) {
        return { kind: 'reintroduced', why: 'object', unrepairable: true };
      }
    }
    if ([...names].some((p) => drop.has(p))) {
      objectBack = true;
      continue;
    }
    for (const p of [...names].sort()) shared.push({ oid, path: p });
  }
  for (const set of s.pathsByCommit.values()) {
    for (const p of set) {
      if (drop.has(p) || underFrozenPath(p, drop)) return { kind: 'reintroduced', why: 'path' };
    }
  }
  if (objectBack) return { kind: 'reintroduced', why: 'object' };
  const msgs = gitMust(git, 'log', ['log', '--stdin', '--format=%B%x00'], {
    input: `${snap.roots.join('\n')}\n`,
    readOnly: true,
  });
  for (const m of msgs.split('\0')) {
    if (messageHasMarker(m, f)) return { kind: 'reintroduced', why: 'message' };
  }
  return { kind: 'ok', shared };
}

/**
 * 候选 `id` 在 `head` 可达历史里**离 `head` 最近**的存在版本的 blob OID(没有任何版本 → `null`)。
 * R2 / CAS 前复核用:`head` 树里缺记录时,不能直接当作「已到终态」——只有记录在历史里一个版本也没有(前一代改写已移除)才放行。
 */
export function latestRecordBlob(git: ClosedGit, head: string, id: string): string | null {
  const path = `lifecycle/${id}.json`;
  const out = gitMust(git, 'rev-list', ['rev-list', head, '--', path], { readOnly: true });
  for (const c of out.split('\n').filter((x) => x !== '')) {
    const blob = revParse(git, `${c}:${path}`);
    if (blob !== null) return blob;
  }
  return null;
}

/** 判据 e:R5 之后,`oids`(`shared` 之外)逐个 `cat-file --batch-check` 必须 missing;返回仍存在的 oid(空 = 通过) */
export function stillPresent(
  git: ClosedGit,
  oids: readonly string[],
  shared: ReadonlySet<string>,
): string[] {
  const want = oids.filter((o) => !shared.has(o));
  if (want.length === 0) return [];
  const out = gitMust(git, 'cat-file', ['cat-file', '--batch-check'], {
    input: `${want.join('\n')}\n`,
    readOnly: true,
  });
  const present: string[] = [];
  for (const line of out.split('\n').filter((x) => x !== '')) {
    if (!line.endsWith(' missing')) present.push(line.split(' ')[0] as string);
  }
  return present;
}
