/**
 * `kw remote-purge --confirm <项目名> [--writers-stopped]`(CONTRACT §20.13 第 8 条)的命令入口。
 * 删除端口(`remote/purge.ts`、`remote/ssh-purge.ts`、`object/purge.ts`)只许本文件导入(依赖闸)。
 *
 * 次序:旗标(`--confirm` 缺失 -> `E_CONFIG{purge_usage}`,零读写)→ 配置(调用方读;不拒真语料配置,清除不读语料)
 * → `--confirm` 须等于 `project.name`(`E_CONFIG{purge_confirm}`)→ `local` 没有远端(`E_REFUSED`)→ 开门表
 * → 装配清除端口 → `runPurge`。不要求 `storage` 审批,不读审批记录。
 * 生产装配:开门表是 `local`、`ssh`(§20.16),但远端清除端口没有生产接线:ssh 过了开门表之后在装配处恒拒
 * (`E_BACKEND_UNAVAILABLE{not_wired}`),cloudflare 在开门表处拒。
 *
 * 退出码:清净 0;`purge_pending`(对象存储未声明停写)3;`purge_incomplete` / `purge_overdue` 7;端口错误按其码。
 */
import type { ValidatedConfig } from '../config/types.js';
import { KwError } from '../ports/errors.js';
import type { Clock } from '../ports/fs.js';
import { runPurge } from '../remote/purge.js';
import type { PurgePort, PurgeState } from '../remote/purge.js';
import type { InitWant } from '../remote/resolve.js';
import { OPEN_BACKENDS } from './backends.js';
import type { Backend } from './backends.js';

export type RemotePurgeFlags = { readonly confirm: string; readonly writersStopped: boolean };

const usage = (): KwError => new KwError('E_CONFIG', { path: 'argv', reason: 'purge_usage' });

/** 旗标(读配置之前):`--confirm` 必带且是项目名文法。 */
export function remotePurgeFlagsOf(c: {
  confirm: string | undefined;
  writersStopped: boolean;
}): RemotePurgeFlags {
  if (c.confirm === undefined || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(c.confirm)) throw usage();
  return Object.freeze({ confirm: c.confirm, writersStopped: c.writersStopped });
}

/** 由配置装配远端清除端口与目标期望(测试装配注入;生产未接线)。 */
export type PurgeAssembly = (cfg: Pick<ValidatedConfig, 'storage' | 'project'>) => {
  port: PurgePort;
  want: InitWant;
  close(): void;
};

const notWired: PurgeAssembly = (cfg) => {
  throw new KwError('E_BACKEND_UNAVAILABLE', { backend: cfg.storage.backend, reason: 'not_wired' });
};

const EXIT_OF: Readonly<Record<PurgeState, number>> = {
  purged: 0,
  purge_pending: 3,
  purge_incomplete: 7,
  purge_overdue: 7,
};

export async function cmdRemotePurge(
  cfg: Pick<ValidatedConfig, 'storage' | 'project'>,
  flags: RemotePurgeFlags,
  o: {
    clock: Clock;
    emit: (fields: Record<string, unknown>) => void;
    /** 测试装配可开门;缺省 = 生产开门表。 */
    openBackends?: readonly Backend[];
    assemble?: PurgeAssembly;
  },
): Promise<number> {
  // MUTATION-ANCHOR: M-RC-PURGE-CONFIRM
  if (flags.confirm !== cfg.project.name)
    throw new KwError('E_CONFIG', { path: 'argv', reason: 'purge_confirm' });
  const backend = cfg.storage.backend;
  if (backend === 'local') throw new KwError('E_REFUSED', { reason: 'purge_local_backend' });
  if (!(o.openBackends ?? OPEN_BACKENDS).includes(backend))
    throw new KwError('E_BACKEND_UNAVAILABLE', { backend });
  const a = (o.assemble ?? notWired)(cfg);
  try {
    const r = await runPurge({
      port: a.port,
      want: a.want,
      clock: o.clock,
      writersStopped: flags.writersStopped,
    });
    o.emit({
      purge: r.state,
      revoked_at: r.revoked_at,
      tokens_revoked: r.tokens_revoked,
      deleted: r.deleted,
      residue: r.residue,
      live_tokens: r.live_tokens,
      writers: r.writers,
    });
    return EXIT_OF[r.state];
  } finally {
    a.close();
  }
}
