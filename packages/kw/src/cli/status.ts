import { claudeCliRealCorpusReady } from '../adapters/cli-audit.js';
import { CLAUDE_CLI_EXPERIMENTAL, EXPERIMENTAL_NOTE } from '../adapters/claude-cli.js';
import { validateConfig } from '../config/validate.js';
import type { ValidatedConfig } from '../config/types.js';
import { readSmallFile } from '../fs/util.js';
import { todayChargedReadOnly } from '../pipeline/estimate.js';
import { parseReleaseJson, recomputeReleaseSha } from '../publish/release-json.js';
import { createInspector } from '../publish/publisher.js';
import { KwError } from '../ports/errors.js';
import { FsNotFoundError } from '../ports/fs.js';
import { STDIO_BOUNDARY_NOTE } from '../mcp/boundary.js';
import { assertMirrorOrigin } from '../remote/pull.js';
import { storeEnv } from './compose.js';
import type { CliHost } from './host.js';
import { mirrorCheckOf } from './remote-wiring.js';

export const DEFENSE_SCOPE =
  'Defense scope: kw reads only whitelisted paths with component-level matching, freezes a scanned and redacted copy, and refuses symlinks, special files and races. It is not a sandbox against a malicious local user, and approvals are records, not technical proof of vendor retention.';
export const APPROVAL_NOTE =
  'Approvals are an audit record, not a technical proof of what the vendor retains.';

/** 配置文件的绝对路径:`--config` > `KW_CONFIG` > `<cwd>/kw.yaml`。 */
export function configPathOf(host: CliHost, flag: string | undefined): string {
  const path = flag ?? host.env['KW_CONFIG'] ?? `${host.cwd}/kw.yaml`;
  return path.startsWith('/') ? path : `${host.cwd}/${path}`;
}

/** 本次运行读到的配置(只给错误行渲染认目录用;`runCli` 开头清掉)。 */
const SEEN = new WeakMap<CliHost, ValidatedConfig>();
export const seenConfigOf = (host: CliHost): ValidatedConfig | undefined => SEEN.get(host);
export const forgetConfig = (host: CliHost): void => void SEEN.delete(host);

/** 读取并校验配置;同时返回配置文件的绝对路径(真语料闸 G8 要对它做位置检查)。**不**拒 real:调用方必须自己过闸或拒。 */
export async function readConfig(
  host: CliHost,
  flag: string | undefined,
): Promise<{ cfg: ValidatedConfig; configPath: string }> {
  const abs = configPathOf(host, flag);
  let bytes: Uint8Array | null;
  try {
    bytes = await readSmallFile(host.fs, abs);
  } catch {
    throw new KwError('E_CONFIG', { path: 'config', reason: 'unreadable' });
  }
  if (bytes === null) throw new KwError('E_CONFIG', { path: 'config', reason: 'not_found' });
  const cfg = await validateConfig(new TextDecoder().decode(bytes), {
    fs: host.fs,
    configDir: abs.slice(0, abs.lastIndexOf('/')) || '/',
    homeDir: host.homeDir,
    toolRepoRoot: host.toolRepoRoot,
    uid: host.uid,
    now: host.clock.now(),
  });
  // MUTATION-ANCHOR: M-ERRLINE-SEEN
  SEEN.set(host, cfg);
  return { cfg, configPath: abs };
}

export async function loadConfig(
  host: CliHost,
  flag: string | undefined,
): Promise<ValidatedConfig> {
  const { cfg } = await readConfig(host, flag);
  // KW5 S5.2(§19.14):带 `egress.real_corpus` 块的 real 配置能通过**配置校验**,但任何命令入口在「闸通过物 -> 装配」之前一律拒绝
  // (恒拒,不取缺省)。S5.3(§19.15)起只有 `kw build`(非 --estimate)经 `readConfig` + 闸接线;其余命令(status / mcp /
  // eval-judge / build --estimate)仍走本函数,对 real 配置保持恒拒。
  // MUTATION-ANCHOR: M-RC-CLI-DENY-REAL(删掉本行 -> real 配置流进 build / mcp / eval-judge)
  if (cfg.project.corpus === 'real')
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'cli_not_wired' });
  return cfg;
}

async function gapCountsOf(
  host: CliHost,
  cfg: ValidatedConfig,
  releaseId: string,
): Promise<Record<string, number>> {
  const dir = `${cfg.paths.data_dir}/logs`;
  let names: string[];
  try {
    const dh = await host.fs.opendir(dir);
    try {
      names = (await dh.readdir()).map((e) => e.name).filter((n) => /^build-.*\.jsonl$/.test(n));
    } finally {
      await dh.close();
    }
  } catch (e) {
    if (e instanceof FsNotFoundError) return {};
    throw e;
  }
  for (const n of names.sort().reverse().slice(0, 50)) {
    const b = await readSmallFile(host.fs, `${dir}/${n}`).catch(() => null);
    if (b === null) continue;
    for (const line of new TextDecoder().decode(b).split('\n')) {
      if (line === '') continue;
      try {
        const o = JSON.parse(line) as Record<string, unknown>;
        if (o['ev'] === 'end' && o['release_id'] === releaseId) {
          const out: Record<string, number> = {};
          for (const [k, v] of Object.entries(o))
            if (k.startsWith('gap_') && typeof v === 'number') out[k.slice(4)] = v;
          return out;
        }
      } catch {
        /* 日志行损坏:跳过 */
      }
    }
  }
  return {};
}

/** claude-cli 恒实验:status / 构建摘要如实输出(其他适配器不带这些字段,既有输出不变)。 */
export function experimentalFields(cfg: Pick<ValidatedConfig, 'model'>): Record<string, unknown> {
  if (cfg.model.adapter !== 'claude-cli') return {};
  return {
    adapter_experimental: CLAUDE_CLI_EXPERIMENTAL,
    claude_cli_real_corpus_ready: claudeCliRealCorpusReady(),
    experimental_note: EXPERIMENTAL_NOTE,
  };
}

export type StatusReport = { exit: 0 | 7 | 9; fields: Record<string, unknown> };

/** `kw status`(§12.3):只读;不取锁、不改任何东西;配置无效在 loadConfig 处以 E_CONFIG(2)抛出。 */
export async function statusOf(host: CliHost, cfg: ValidatedConfig): Promise<StatusReport> {
  const S = cfg.storage.local.root;
  // 远端后端:本机存放目录是镜像,读版本内容前核来源记录(§20.4;local = null,不核)
  const mirror = mirrorCheckOf(cfg, host, storeEnv(host));
  const rep = await createInspector({ ...storeEnv(host), fs: host.fs, root: S }).inspect();
  const fields: Record<string, unknown> = {
    config: 'valid',
    source_not_allowed: cfg.hints.source_not_allowed,
    usage_today: await todayChargedReadOnly({ cfg, fs: host.fs, clock: host.clock }),
    usage_daily_max: cfg.model.budget.daily_max_tokens,
    orphan_releases: rep.orphan_releases.length,
    tmp_leftovers: rep.tmp.length,
    journal_pending: rep.pending,
    stale_lock: rep.stale_lock,
    defense_scope: DEFENSE_SCOPE,
    approval_note: APPROVAL_NOTE,
    mcp_boundary: STDIO_BOUNDARY_NOTE,
    ...experimentalFields(cfg),
  };
  if (rep.status === 'corrupt')
    return { exit: 7, fields: { ...fields, store: 'corrupt', code: 'E_STORE_CORRUPT' } };
  if (rep.current === null) return { exit: 9, fields: { ...fields, release: 'none' } };
  // MUTATION-ANCHOR: M-WIRE-STATUS-MIRROR(去掉 -> 别的目标 / 从 local 切过来的镜像被当作本目标的版本报告)
  if (mirror !== null) await assertMirrorOrigin(mirror);
  const c = rep.current;
  const bytes = await readSmallFile(host.fs, `${S}/releases/${c.release_id}/RELEASE.json`).catch(
    () => null,
  );
  if (bytes === null)
    return { exit: 7, fields: { ...fields, store: 'corrupt', code: 'E_STORE_CORRUPT' } };
  const rel = parseReleaseJson(bytes);
  if (recomputeReleaseSha(rel) !== c.release_sha256)
    throw new KwError('E_RELEASE_TAMPERED', { release_id: c.release_id });
  return {
    exit: 0,
    fields: {
      ...fields,
      release_id: c.release_id,
      snapshot_id: rel.snapshot_id,
      generation: c.generation,
      revision: c.revision,
      snapshot_created_at: rel.snapshot_created_at,
      counts: rel.counts,
      gaps: await gapCountsOf(host, cfg, c.release_id),
    },
  };
}
