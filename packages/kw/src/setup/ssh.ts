/**
 * `kw setup ssh <主机>`(CONTRACT §20.11 / §20.5 / I9):六步——配置、连接与版本握手、远端目录、归属、分配记录、ready。
 *
 *  - 只读 `kw.yaml`(不写);主机、端口、用户、目录只来自 `storage.ssh`,`<主机>` 须等于 `storage.ssh.host`。
 *  - 远端操作全部经远端助手的帧协议(不拼 shell 片段);资源管理不传语料字节,不要求 `storage` 审批(§20.9)。
 *  - I9 固定次序:目录 → `owner`(以「不存在」条件认领)→ 分配记录 → `ready`,每步可在崩溃后续做。
 *  - `owner.corpus_class` 按 `project.corpus` 写入,写后不可改;已有 `owner` 属别的项目 / 别的类别 → `conflict`,零写。
 *  - 目录有撤销记录(§20.13 第 8 条)→ `conflict{revoked}`,零写:已撤销的命名空间不复用、不续做(远端助手同样拒写)。
 */
import { parseStrictYaml } from '../config/yaml.js';
import { readSmallFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { ALLOC_INITIAL, READY_RECORD, ownerRecord } from '../remote/server.js';
import { createSshSetupClient, sshDestOf } from '../remote/ssh-transport.js';
import type { SshBackendDeps, SshDest, SshSetupClient } from '../remote/ssh-transport.js';
import { sha256Hex, utf8 } from '../util/hash.js';
import { assertTrusted } from './gateway.js';
import { StepError } from './steps.js';
import type { CheckResult, SetupStep } from './steps.js';

export const SSH_STEP_IDS = [
  'ssh.config',
  'ssh.connect',
  'ssh.dir',
  'ssh.owner',
  'ssh.alloc',
  'ssh.ready',
] as const;

const MAX_CONFIG_BYTES = 1_048_576;
const DOC = 'docs/SETUP-ssh.md#';

export type SshSetupDeps = {
  fs: FsPort;
  uid: number;
  configPath: string;
  /** 命令行的 `<主机>`(须等于 `storage.ssh.host`);缺省 = 未给出(`ssh.config` 冲突)。 */
  hostArg: string | undefined;
  /** 由目的地构造远端客户端(组合根注入:生产 = 真 ssh;测试 = 回环子进程或一次性容器)。 */
  client: (dest: SshDest) => SshSetupClient;
};

type Loaded = { project: string; corpus: 'fixture' | 'real'; dest: SshDest };

/** 读配置里 setup ssh 需要的字段(只读);任何问题以 `StepError` 结束,不带配置内容。 */
async function load(d: SshSetupDeps): Promise<Loaded> {
  // MUTATION-ANCHOR: M-SETUP-SSH-CONFIG-TRUSTED
  await assertTrusted(d);
  const bytes = await readSmallFile(d.fs, d.configPath, MAX_CONFIG_BYTES).catch(() => {
    throw new StepError('config_unreadable');
  });
  if (bytes === null) throw new StepError('config_not_found');
  let top: Record<string, unknown>;
  try {
    top = parseStrictYaml(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new StepError('config_invalid');
  }
  const obj = (v: unknown): Record<string, unknown> => {
    if (typeof v !== 'object' || v === null || Array.isArray(v))
      throw new StepError('config_invalid');
    return v as Record<string, unknown>;
  };
  const project = obj(top['project']);
  const name = project['name'];
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name))
    throw new StepError('config_invalid');
  const corpus = project['corpus'] === undefined ? 'real' : project['corpus'];
  if (corpus !== 'real' && corpus !== 'fixture') throw new StepError('config_invalid');
  const storage = obj(top['storage']);
  if (storage['backend'] !== 'ssh') throw new StepError('backend_not_ssh');
  const s = obj(storage['ssh']);
  let dest: SshDest;
  try {
    dest = sshDestOf({ host: s['host'], port: s['port'], user: s['user'], dir: s['dir'] });
  } catch (e) {
    throw new StepError(
      e instanceof KwError && e.code === 'E_CONFIG_HALF' ? 'user_missing' : 'ssh_shape',
    );
  }
  if (d.hostArg === undefined) throw new StepError('host_arg_missing');
  // MUTATION-ANCHOR: M-SETUP-SSH-HOST-ARG
  if (d.hostArg !== dest.host) throw new StepError('host_mismatch');
  return { project: name, corpus, dest };
}

const manual = (lines: readonly string[]) => (): readonly string[] => lines;

/** 远端错误 → 固定 reason(不回显外部输出)。 */
function stepReason(e: unknown): StepError {
  if (e instanceof StepError) return e;
  if (e instanceof KwError) {
    if (e.code === 'E_BACKEND_IO') return new StepError('connect');
    if (e.code === 'E_BACKEND_PROTO') return new StepError('remote_kw');
    if (e.code === 'E_BACKEND_UNAVAILABLE') return new StepError('nested_dir');
    if (e.code === 'E_REMOTE_REVOKED') return new StepError('revoked');
    if (e.code.startsWith('E_PATH_') || e.code === 'E_CONFIG') return new StepError('dir_unsafe');
    return new StepError('remote_refused');
  }
  return new StepError('remote_failed');
}

/** 归属记录的判定:与本项目、本类别的记录字节相同才算完成。 */
function ownerVerdict(owner: Uint8Array, want: Uint8Array): CheckResult {
  if (sha256Hex(owner) === sha256Hex(want)) return { state: 'done' };
  let o: Record<string, unknown> | null = null;
  try {
    o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(owner)) as Record<
      string,
      unknown
    >;
  } catch {
    return { state: 'conflict', reason: 'owner_shape' };
  }
  const w = JSON.parse(new TextDecoder().decode(want)) as Record<string, unknown>;
  if (typeof o !== 'object' || o === null) return { state: 'conflict', reason: 'owner_shape' };
  if (o['project'] !== w['project']) return { state: 'conflict', reason: 'not_owned' };
  // §20.13 第 3 条:类别写后不可改;缺键、取值不认识、不相等一律冲突
  // MUTATION-ANCHOR: M-SETUP-SSH-CORPUS-CLASS
  if (o['corpus_class'] !== w['corpus_class']) return { state: 'conflict', reason: 'corpus_class' };
  return { state: 'conflict', reason: 'owner_shape' };
}

export function sshSteps(d: SshSetupDeps): { steps: SetupStep[]; close(): void } {
  let loaded: Loaded | null = null;
  let client: SshSetupClient | null = null;
  const cfg = async (): Promise<Loaded> => (loaded ??= await load(d));
  const remote = async (): Promise<SshSetupClient> => {
    const l = await cfg();
    client ??= d.client(l.dest);
    return client;
  };
  const guarded = async (f: () => Promise<CheckResult>): Promise<CheckResult> => {
    try {
      return await f();
    } catch (e) {
      throw stepReason(e);
    }
  };
  const apply = (f: () => Promise<void>) => async (): Promise<void> => {
    try {
      await f();
    } catch (e) {
      throw stepReason(e);
    }
  };
  /** 目录缺失时后续步骤一律 `missing`(远端助手在目录缺失时只接受建目录)。 */
  const present = async (): Promise<boolean> => (await (await remote()).probe()) === 'present';
  const ownerBytes = async (): Promise<Uint8Array> => {
    const l = await cfg();
    return ownerRecord(l.project, l.corpus);
  };

  const steps: SetupStep[] = [
    {
      id: 'ssh.config',
      anchor: `${DOC}ssh-config`,
      manual: manual([
        'set storage.backend: ssh and storage.ssh.{host, port, user, dir, approval_id} in kw.yaml',
        'pass the same host as storage.ssh.host: kw setup ssh <host>',
      ]),
      check: () =>
        guarded(async () => {
          await cfg();
          return { state: 'done' };
        }),
      apply: async () => undefined,
    },
    {
      id: 'ssh.connect',
      anchor: `${DOC}ssh-connect`,
      manual: manual([
        'add the remote host key to your known_hosts and load your key into ssh-agent',
        'install the same kw version on the remote host (Node >= 22, `kw` on PATH)',
      ]),
      check: () =>
        guarded(async () => {
          await (await remote()).probe();
          return { state: 'done' };
        }),
      apply: async () => undefined,
    },
    {
      id: 'ssh.dir',
      anchor: `${DOC}ssh-dir`,
      manual: manual([
        'the parent of storage.ssh.dir must exist and must not be writable by group or others',
        'storage.ssh.dir must be owned by the ssh user with mode 0700, outside any git tree',
      ]),
      check: () =>
        guarded(async () => ((await present()) ? { state: 'done' } : { state: 'missing' })),
      apply: apply(async () => (await remote()).mkdir()),
    },
    {
      id: 'ssh.owner',
      anchor: `${DOC}ssh-owner`,
      manual: manual([
        'storage.ssh.dir belongs to another project or corpus class, is not empty, or was revoked',
        'use a new empty directory for this project and corpus class',
      ]),
      check: () =>
        guarded(async () => {
          if (!(await present())) return { state: 'missing' };
          const init = await (await remote()).readInit();
          if (init.owner === null)
            return init.nonEmpty
              ? { state: 'conflict', reason: 'not_owned' }
              : { state: 'missing' };
          // 次序与 checkInit 相同(§20.13b 第 3 条):归属先于撤销记录
          const verdict = ownerVerdict(init.owner, await ownerBytes());
          // MUTATION-ANCHOR: M-SETUP-SSH-REVOKED
          if (verdict.state === 'done' && init.revoked)
            return { state: 'conflict', reason: 'revoked' };
          return verdict;
        }),
      // MUTATION-ANCHOR: M-SETUP-SSH-OWNER-FIRST
      apply: apply(async () => void (await (await remote()).put('owner', await ownerBytes()))),
    },
    {
      id: 'ssh.alloc',
      anchor: `${DOC}ssh-alloc`,
      manual: manual([
        'the remote directory has `ready` but no allocation record; it will not be recreated',
        'restore the allocation record from backup or start over in a new directory',
      ]),
      check: () =>
        guarded(async () => {
          if (!(await present())) return { state: 'missing' };
          const init = await (await remote()).readInit();
          if (init.alloc) return { state: 'done' };
          // I9:ready 在而分配记录缺失 → 不补建
          // MUTATION-ANCHOR: M-SETUP-SSH-ALLOC-NORESET
          if (init.ready) return { state: 'conflict', reason: 'alloc_missing' };
          return { state: 'missing' };
        }),
      apply: apply(async () => void (await (await remote()).put('alloc', utf8(ALLOC_INITIAL)))),
    },
    {
      id: 'ssh.ready',
      anchor: `${DOC}ssh-ready`,
      manual: manual(['rerun kw setup ssh <host>; every step resumes where it stopped']),
      check: () =>
        guarded(async () => {
          if (!(await present())) return { state: 'missing' };
          return (await (await remote()).readInit()).ready
            ? { state: 'done' }
            : { state: 'missing' };
        }),
      apply: apply(async () => void (await (await remote()).put('ready', utf8(READY_RECORD)))),
    },
  ];
  return {
    steps,
    close: () => {
      client?.close();
      client = null;
    },
  };
}

/** 组合根用:由宿主端口构造 ssh 客户端工厂。 */
export const sshClientFactory =
  (base: Omit<SshBackendDeps, 'dest'>) =>
  (dest: SshDest): SshSetupClient =>
    createSshSetupClient({ ...base, dest });
