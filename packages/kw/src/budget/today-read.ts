/**
 * 「今日已计」的严格只读(CONTRACT §19.16 第 8 条;S5.3b-1 起在 `cli/real-estimate.ts`,KW5 W6 抽到本模块,行为不变):
 * `kw build --estimate`(真语料估算)与合成批受闸入口的配置预检(`cli/synthetic-gate.ts`)共同依赖它,运行入口不再依赖估算入口。
 * 只读:只经 `FsPort` 的读方法、`PathGuard` 的解析与账本重放;不取锁、不建文件、不碰网络与环境。
 */
import { dailyCharged, dayOf } from './accounting.js';
import { replayBytes } from './ledger-core.js';
import { readSmallFile } from '../fs/util.js';
import { PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';

/** 本读取只要配置里的两项:数据目录与记账时区。 */
export type TodayCfg = { data_dir: string; timezone: string };
/** 不得被当作账本打开的受控记录:绝对路径表(原样比对)与配置文件路径(整理 `.` 段后比对)。 */
export type TodayControls = { paths: readonly string[]; configPath: string };

const LEDGER_REL = 'ledger/usage.jsonl';
const LEDGER_MAX = 256 * 1024 * 1024;
const corrupt = (reason: string): KwError => new KwError('E_LEDGER_CORRUPT', { reason });

const dropDotSegments = (p: string): string => {
  // 相对路径原样返回(交给 PathGuard 拒:fail-closed);只整理绝对路径
  if (!p.startsWith('/')) return p;
  return `/${p
    .split('/')
    .filter((c) => c !== '' && c !== '.')
    .join('/')}`;
};

/**
 * 路径相同:字面相等,或仅大小写不同。大小写不敏感的文件系统(macOS / Windows 缺省)上 `Usage.jsonl` 与 `usage.jsonl` 是同一个文件,
 * 不能让受控记录靠换大小写躲过角色碰撞检查;大小写敏感的系统上这会多拒一条只差大小写的合法路径,属 fail-closed 方向。
 */
const sameName = (a: string, b: string): boolean => a === b || a.toLowerCase() === b.toLowerCase();

/**
 * 受控记录(授权 / 验收 / 预算 / 质量报告 / 合成批两份记录 ...)的路径不得与账本叶子相同(字面或经父目录别名解析后相同):
 * 配置校验不禁止角色碰撞,否则这些「不应被当账本打开」的文件会被当账本打开。只对其父目录做解析,不触碰这些文件本身。
 * 调用方给出受控记录路径表(`paths`,原样比对:必须是绝对路径,非规范写法一律拒)与配置文件路径(只整理 `.` 段)。
 */
async function assertNotControlRecord(
  guard: PathGuard,
  controls: TodayControls,
  ledgerFile: string,
  ledgerReal: string,
): Promise<void> {
  const paths = [
    ...controls.paths,
    // `--config ./kw.yaml` 按 cwd 拼出的路径带 `/./`,而 `PathGuard` 只收规范绝对路径,不先去掉就被误报成 ledger_path。
    // `.` 段与空段不改变解析结果;`..` 原样保留,仍被 `PathGuard` 拒。**只整理配置路径**:其余受控记录来自配置正文,
    // 前置的角色碰撞检查按原字符串比对,这里若整理它们就会放行那一步没认出来的非规范写法(fail-closed:一律拒)
    // MUTATION-ANCHOR: M-S53B-EST-DOT-SEGMENTS(改回原始 configPath -> 合法的 `./` 相对配置路径被误拒为 ledger_path)
    dropDotSegments(controls.configPath),
  ];
  // MUTATION-ANCHOR: M-S53B-EST-LEDGER-ROLE(去掉 -> 受控记录路径指向账本时,估算按账本打开并读取它)
  // MUTATION-ANCHOR: M-S53B-EST-DOT-CONFIG-ONLY(对全部角色都整理点段 -> 非规范的受控记录路径被放行)
  for (const p of paths) {
    // 受控记录路径必须是绝对路径:相对路径(含单段文件名)不得靠「父目录取根」之类的隐含解析通过角色碰撞检查
    if (!p.startsWith('/')) throw corrupt('ledger_path');
    const cut = p.lastIndexOf('/');
    let dir: string;
    try {
      dir = await guard.resolveTarget(cut <= 0 ? '/' : p.slice(0, cut));
    } catch {
      throw corrupt('ledger_path');
    }
    const cand = `${dir === '/' ? '' : dir}/${p.slice(cut + 1)}`;
    if (
      sameName(p, ledgerFile) ||
      sameName(p, ledgerReal) ||
      sameName(cand, ledgerReal) ||
      sameName(cand, ledgerFile)
    )
      throw corrupt('ledger_path');
  }
}

async function leafIsNonRegularUnderTrustedParent(
  fs: FsPort,
  guard: PathGuard,
  file: string,
): Promise<boolean> {
  try {
    await guard.resolveTarget(file.slice(0, file.lastIndexOf('/')));
    return (await fs.lstat(file)).kind !== 'file';
  } catch {
    return false;
  }
}

/** `real`(已 realpath 化的叶子路径)的最深已存在祖先必须是目录;其它类型或非「不存在」的错误 -> ledger_unreadable。 */
export async function assertAncestorDir(fs: FsPort, real: string): Promise<void> {
  let cur = real;
  for (;;) {
    const cut = cur.lastIndexOf('/');
    if (cut <= 0) return; // 到根了(根必是目录)
    cur = cur.slice(0, cut);
    try {
      const st = await fs.lstat(cur);
      if (st.kind !== 'dir') throw corrupt('ledger_unreadable');
      return;
    } catch (e) {
      if (e instanceof KwError) throw e;
      if (!(e instanceof FsNotFoundError)) throw corrupt('ledger_unreadable');
    }
  }
}

/**
 * 严格的「今日已计」:先经 `PathGuard.resolveTarget` 判父目录链可信(任一级符号链接必须指向其父目录之内),
 * 叶子字面 `lstat` 必须是常规文件(链接 / FIFO / 目录 -> ledger_unreadable);读完再解析一次,前后两次 realpath 化的目标必须相同(ledger_changed)。
 * 只有「父链可信 + 叶子 ENOENT + 前后一致」才算 0;半行 / 重放失败上抛。枚举化的 reason,不带路径。
 */
export async function strictTodayCharged(
  fs: FsPort,
  cfg: TodayCfg,
  clock: Clock,
  uid: number,
  toolRepoRoot: string,
  controls: TodayControls,
): Promise<number> {
  const file = `${cfg.data_dir}/${LEDGER_REL}`;
  const guard = new PathGuard({ fs, uid, toolRepoRoot, allowInsideGit: true });
  const resolve = async (): Promise<string> => {
    try {
      return await guard.resolveTarget(file);
    } catch {
      throw corrupt('ledger_path');
    }
  };
  let before: string;
  try {
    before = await guard.resolveTarget(file);
  } catch {
    // 父目录链可信、只是叶子本身是链接(悬空 / 指向父目录之外)时,与「叶子是符号链接」同一类(CONTRACT §19.16 第 8 条:链接 -> ledger_unreadable);
    // 父链本身不可信仍报 ledger_path。只对叶子做一次 lstat(不跟随),不打开
    if (await leafIsNonRegularUnderTrustedParent(fs, guard, file))
      throw corrupt('ledger_unreadable');
    throw corrupt('ledger_path');
  }
  await assertNotControlRecord(guard, controls, file, before);
  let st;
  try {
    st = await fs.lstat(file);
  } catch (e) {
    if (!(e instanceof FsNotFoundError)) throw corrupt('ledger_unreadable');
    st = null;
  }
  // 叶子不存在时,最深的已存在祖先必须是目录:`ENOTDIR`(父路径是常规文件)在生产 fs 里与 ENOENT 同被报成「不存在」,
  // 不得把它当作「账本还没建」
  // MUTATION-ANCHOR: M-S53B-EST-LEDGER-DIR(去掉 -> data_dir/ledger 是常规文件时按缺失算 0)
  if (st === null) await assertAncestorDir(fs, before);
  let bytes: Uint8Array | null = null;
  if (st !== null) {
    // MUTATION-ANCHOR: M-S53B-EST-LEDGER-LEAF(放行链接 / 非常规叶子 -> 读到别处或阻塞在 FIFO)
    if (st.kind !== 'file') throw corrupt('ledger_unreadable');
    // 已知限制:路径检查与按路径读取之间,有写权限的本地攻击者可「换走再换回」父目录链(前后两次解析相同);
    // 本入口不是针对恶意本地用户的沙箱(DEFENSE_SCOPE),账本只用来估「今日已计」,读到的字节仍要通过规范链重放
    try {
      bytes = await readSmallFile(fs, file, LEDGER_MAX);
    } catch (e) {
      if (e instanceof KwError) throw e;
      throw corrupt('ledger_unreadable');
    }
  }
  // 已见到常规文件、读取却得到「不存在」:被删或被换(同一解析路径下也可能),不当作空账本
  if (st !== null && bytes === null) throw corrupt('ledger_changed');
  // MUTATION-ANCHOR: M-S53B-EST-LEDGER-CHG(去掉 -> 读取期间父目录链被换走,ENOENT 当作空账本)
  if ((await resolve()) !== before) throw corrupt('ledger_changed');
  if (bytes === null) return 0;
  let replayed;
  try {
    replayed = replayBytes(bytes);
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_LEDGER_CORRUPT') throw corrupt('ledger_content');
    throw e;
  }
  if (replayed.tornBytes.length > 0) throw corrupt('torn_tail');
  const s = replayed.state;
  return dailyCharged(s, dayOf(clock.now(), cfg.timezone, s.lastDay));
}
