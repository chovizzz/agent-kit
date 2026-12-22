/**
 * `kw publish`(CONTRACT §20.13 第 2 条 / §20.13a A 与拒绝次序)的命令入口。
 *
 * 生产次序:旗标 → 配置载入(调用方)→ `project.corpus` 须为 `real` → 后端开门表 → 真语料开门表(初始为空)
 * → 证据端口未接线 `E_REAL_CORPUS_GATE{cli_not_wired}`。KW5 真评测与泄露扫描生产接线完成前恒拒;
 * 三种拒绝都在任何连接、登记读取与封存目录读取之前。发布库(`remote/publish-real.ts`)只经测试装配开门。
 */
import type { ValidatedConfig } from '../config/types.js';
import { RUN_ID_RE, SEAL_ID_RE } from '../leakscan/records.js';
import { KwError } from '../ports/errors.js';
import type { RealPublishFlags } from '../remote/publish-real.js';
import { PUBLISH_FLAGS } from './args.js';
import { assertBackendOpen, assertRealCorpusOpen } from './backends.js';

const usage = (): KwError => new KwError('E_CONFIG', { path: 'argv', reason: 'publish_usage' });

const isAbsCanonical = (p: unknown): p is string =>
  typeof p === 'string' &&
  p.startsWith('/') &&
  p.length > 1 &&
  !p.endsWith('/') &&
  !p
    .split('/')
    .slice(1)
    .some((c) => c.length === 0 || c === '.' || c === '..');

/** 七个旗标全部必填:`--run-id` / `--seal-id` 按封存的 id 文法,其余为绝对规范路径;任一缺 / 非法 -> `E_CONFIG{publish_usage}`。 */
export function publishFlagsOf(
  raw: Readonly<Record<string, string | undefined>>,
): RealPublishFlags {
  for (const n of PUBLISH_FLAGS) if (typeof raw[n] !== 'string') throw usage();
  const v = (n: (typeof PUBLISH_FLAGS)[number]): string => raw[n] as string;
  const f: RealPublishFlags = {
    run_id: v('--run-id'),
    seal_id: v('--seal-id'),
    registry_root: v('--registry-root'),
    control_root: v('--control-root'),
    capture_root: v('--capture-root'),
    tool_worktree: v('--tool-worktree'),
    external_out: v('--external-out'),
  };
  if (!RUN_ID_RE.test(f.run_id) || !SEAL_ID_RE.test(f.seal_id)) throw usage();
  for (const p of [
    f.registry_root,
    f.control_root,
    f.capture_root,
    f.tool_worktree,
    f.external_out,
  ])
    if (!isAbsCanonical(p)) throw usage();
  return Object.freeze(f);
}

/** 读配置之后的生产判定;本块内恒拒(返回类型保留退出码,接线后由装配替换最后一步)。 */
export async function cmdPublish(
  cfg: Pick<ValidatedConfig, 'storage' | 'project'>,
  _flags: RealPublishFlags,
): Promise<number> {
  void _flags;
  // 合成语料不走两段式发布(构建即发布)
  if (cfg.project.corpus !== 'real')
    throw new KwError('E_CONFIG', { path: 'project.corpus', reason: 'not_for_corpus' });
  assertBackendOpen(cfg.storage.backend);
  assertRealCorpusOpen(cfg.storage.backend);
  // 证据端口(登记、封存、grant 重验、词源、发布凭证)的生产装配属 KW5 接线;未接线 -> 拒,零连接零读写
  // 本行在真语料开门表为空时不可达(上一行先拒);开门表加项的提交须同时把这里换成真装配,故不设变异锚点
  throw new KwError('E_REAL_CORPUS_GATE', { reason: 'cli_not_wired' });
}
