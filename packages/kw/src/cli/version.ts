/**
 * `kw --version`(CONTRACT §21.6 第 1 条)。argv 恰为 `--version`,或恰为 `--version` 与 `--json` 两项(任意顺序);
 * `--version` 与其他参数同时出现 → `E_CONFIG{path:'argv'}`(退出码 2)。只看 `--` 之前的参数
 * (`kw leak-scan … -- <子命令参数>` 里 `--` 之后属于目标子命令)。
 * 不读配置、不读 `KW_CONFIG`、不写文件、不联网;取值只来自下列常量(`src/index.ts` 的 `KW_CONTRACT` 不是来源)。
 */
import { KwError } from '../ports/errors.js';
import { PROTO } from '../remote/protocol.js';
import { canonicalJson } from '../util/hash.js';
import {
  CONFIG_VERSION,
  CONTRACT_VERSION,
  READ_CONTRACT_VERSIONS,
  TOOL_VERSION,
} from '../util/versions.js';

export type VersionRequest = { readonly json: boolean };

/** 不是版本请求 → null;是且形状合法 → `{json}`;带了别的参数 → 抛 `E_CONFIG{path:'argv'}`。 */
export function versionRequestOf(argv: readonly string[]): VersionRequest | null {
  const sep = argv.indexOf('--');
  const head = sep < 0 ? argv : argv.slice(0, sep);
  if (!head.includes('--version')) return null;
  // MUTATION-ANCHOR: M-DIST-VERSION-OUTPUT(放宽参数组合 -> `kw --version build` / `kw build --version` 不再判 E_CONFIG)
  const ok =
    (argv.length === 1 && argv[0] === '--version') ||
    (argv.length === 2 && argv.includes('--version') && argv.includes('--json'));
  if (!ok) throw new KwError('E_CONFIG', { path: 'argv', reason: 'version_exclusive' });
  return { json: argv.includes('--json') };
}

/** 版本输出(含结尾换行)。 */
export function versionText(req: VersionRequest): string {
  if (req.json)
    return (
      canonicalJson({
        config_version: CONFIG_VERSION,
        kw: TOOL_VERSION,
        kw_contract: CONTRACT_VERSION,
        kw_contract_read: [...READ_CONTRACT_VERSIONS],
        proto: PROTO,
      }) + '\n'
    );
  return `kw ${TOOL_VERSION} (proto ${PROTO}, kw_contract ${CONTRACT_VERSION})\n`;
}
