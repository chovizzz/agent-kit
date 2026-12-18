/**
 * `--run-id` / `--registry-root` 的纯解析与同源校验(CONTRACT §19.23,S5.2b-3;**纯函数,零 IO,不接任何现有 CLI**):
 * 把它们接进 `kw build` / `kw eval` / `kw leak-scan run` 属 S5.4 前的「真跑接线块」。
 * 只认「`--旗标 值`」两段式;`--旗标=值`、缺值、值以 `--` 开头、重复出现、`run_id` 不符 `RUN_ID_RE`、登记根不是规范绝对路径,一律拒(`E_REGISTRY`)。
 * 同源:`leak-scan run` 自己的值与子命令行里的值必须**字节全等**(二者对不上则 scan 行与 start 行落在不同目录,聚合会把该 attempt 当失联)。
 */
import { RUN_ID_RE } from '../leakscan/records.js';
import { regErr } from './records.js';

export type RegistryFlags = { readonly run_id: string; readonly registry_root: string };

const RUN = '--run-id';
const ROOT = '--registry-root';

/** 规范绝对路径:以 `/` 开头、非根、无空段 / `.` / `..` / 末尾斜杠 / NUL / 控制字符。 */
export function isCanonicalAbsolute(p: unknown): p is string {
  if (typeof p !== 'string' || p.length < 2 || !p.startsWith('/') || p.endsWith('/')) return false;
  if (/[\x00-\x1f\x7f]/.test(p)) return false;
  return p
    .slice(1)
    .split('/')
    .every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function take(argv: readonly string[], name: string): string {
  let found: string | undefined;
  let n = 0;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (typeof a !== 'string') throw regErr('flag_value');
    // 等号形式不接受(不做二义解析)
    if (a.startsWith(`${name}=`)) throw regErr('flag_value');
    if (a !== name) continue;
    n++;
    const v = argv[i + 1];
    if (typeof v !== 'string' || v.length === 0 || v.startsWith('--')) throw regErr('flag_value');
    found = v;
    i++;
  }
  // MUTATION-ANCHOR: M-ATTEMPTREG-FLAG-STRICT(缺旗标 / 重复旗标不拒 -> 同源用例红)
  if (n === 0) throw regErr('flag_missing');
  if (n > 1) throw regErr('flag_duplicate');
  return found as string;
}

/** 解析一条命令行里的两个必带旗标。 */
export function parseRegistryFlags(argv: readonly string[]): RegistryFlags {
  if (!Array.isArray(argv)) throw regErr('flag_value');
  const run_id = take(argv, RUN);
  const registry_root = take(argv, ROOT);
  if (!RUN_ID_RE.test(run_id) || !isCanonicalAbsolute(registry_root)) throw regErr('flag_value');
  return Object.freeze({ run_id, registry_root });
}

/**
 * 外壳(`leak-scan run`)自己的值 vs 子命令行(`--` 之后)里的值:缺 / 重复 / 形状不符 -> 对应 reason;`run_id` 或登记根不等 -> `run_id_mismatch` / `root_mismatch`。
 * `shell` 自己也过一遍同一校验(外壳的值不免检)。返回子命令行解析出的值(与外壳相等)。
 */
export function assertSameSource(
  shell: RegistryFlags,
  childArgv: readonly string[],
): RegistryFlags {
  const own = parseRegistryFlags([
    '--run-id',
    shell?.run_id,
    '--registry-root',
    shell?.registry_root,
  ] as string[]);
  const child = parseRegistryFlags(childArgv);
  // MUTATION-ANCHOR: M-ATTEMPTREG-RUNID-SAME(不核子命令行 --run-id 与外壳相等 -> 不同源用例红)
  if (child.run_id !== own.run_id) throw regErr('run_id_mismatch');
  // MUTATION-ANCHOR: M-ATTEMPTREG-ROOT-SAME(不核子命令行 --registry-root 与外壳字节全等 -> 不同源用例红)
  if (child.registry_root !== own.registry_root) throw regErr('root_mismatch');
  return child;
}
