/**
 * `kw setup <目标>` 的组合层(CONTRACT §20.11):解析目标自己的旗标、注入端口、跑步骤框架、统一输出。
 * **注册口**:ssh / cloudflare 由后续块在 `SETUP_PROVIDERS` 里加一项(解析自己的参数,返回步骤表)。
 */
import { randomBytes } from 'node:crypto';
import { createGatewayProbe } from '../adapters/gateway-probe.js';
import { createHttpTransport } from '../adapters/http-transport.js';
import { createProcessRunner } from '../adapters/cli-runner.js';
import {
  HTTPS_SEND_DEFAULTS,
  createHttpsAdminSend,
  createHttpsSend,
} from '../object/https-send.js';
import { KwError } from '../ports/errors.js';
import { SmallFileError, readSmallFile } from '../fs/util.js';
import type { FsPort } from '../ports/fs.js';
import { cloudflareSteps } from '../setup/cloudflare.js';
import type { CloudflareMode, CloudflareSetupPorts } from '../setup/cloudflare.js';
import { BUNDLE_LIMITS, WorkerBundleError, collectWorkerBundle } from '../setup/worker-bundle.js';
import type { WorkerBundle } from '../setup/worker-bundle.js';
import { gatewaySteps } from '../setup/gateway.js';
import type { GatewayValues } from '../setup/gateway.js';
import { macKeychain } from '../setup/secret-store.js';
import { sshClientFactory, sshSteps } from '../setup/ssh.js';
import { runSetup } from '../setup/steps.js';
import type { SetupStep } from '../setup/steps.js';
import type { CliHost } from './host.js';
import { sshPortsOf } from './remote-wiring.js';
import { configPathOf } from './status.js';

export type SetupContext = { host: CliHost; configPath: string };

/** 参数不认识时抛 `E_CONFIG`(不回显参数内容)。`--check` 是各目标通用的布尔旗标。 */
export type SetupProvider = (
  ctx: SetupContext,
  args: readonly string[],
) => {
  steps: SetupStep[];
  checkOnly: boolean;
  close?: () => void;
  /** 运行后报出的非密字段(只有封闭形状的标识)。 */
  summary?: () => Record<string, string>;
};

const badArgs = (reason: string): KwError => new KwError('E_CONFIG', { path: 'argv', reason });

function parseFlags(
  args: readonly string[],
  allowed: readonly string[],
  switches: readonly string[] = [],
): { values: Map<string, string>; on: Set<string>; checkOnly: boolean } {
  const values = new Map<string, string>();
  const on = new Set<string>();
  let checkOnly = false;
  for (let i = 0; i < args.length; i++) {
    const name = args[i] as string;
    if (name === '--check') {
      if (checkOnly) throw badArgs('flag_repeated');
      checkOnly = true;
      continue;
    }
    if (switches.includes(name)) {
      if (on.has(name)) throw badArgs('flag_repeated');
      on.add(name);
      continue;
    }
    if (!allowed.includes(name)) throw badArgs('unexpected_argument');
    const value = args[++i];
    if (value === undefined || value.startsWith('--') || values.has(name))
      throw badArgs('flag_value');
    values.set(name, value);
  }
  return { values, on, checkOnly };
}

const VALUE_FLAGS = {
  '--account': 'account',
  '--extract-model': 'extract',
  '--verify-model': 'verify',
  '--curate-model': 'curate',
  '--answer-model': 'answer',
} as const;

const gateway: SetupProvider = ({ host, configPath }, args) => {
  const { values, checkOnly } = parseFlags(args, [
    '--endpoint-env',
    '--api-key-env',
    ...Object.keys(VALUE_FLAGS),
  ]);
  const fills: GatewayValues = {};
  for (const [flag, name] of Object.entries(VALUE_FLAGS)) {
    const v = values.get(flag);
    if (v !== undefined) fills[name] = v;
  }
  const endpointName = values.get('--endpoint-env');
  const credentialName = values.get('--api-key-env');
  const steps = gatewaySteps({
    fs: host.fs,
    uid: host.uid,
    env: host.env,
    configPath,
    toolRepoRoot: host.toolRepoRoot,
    validate: { homeDir: host.homeDir, toolRepoRoot: host.toolRepoRoot, now: host.clock.now() },
    newNonce: () => host.proc.newNonce(),
    probe: createGatewayProbe({
      getter: host.httpGetterFactory ?? ((o) => createHttpTransport(o)),
      after: (ms, fn) => host.scheduler.after(ms, fn),
    }),
    ...(endpointName !== undefined ? { endpointEnv: endpointName } : {}),
    ...(credentialName !== undefined ? { credentialEnv: credentialName } : {}),
    values: fills,
  });
  return { steps, checkOnly };
};

/**
 * `kw setup ssh <主机>`:`<主机>` 是唯一的位置参数(须等于 `storage.ssh.host`,由 `ssh.config` 步核对);旗标只有 `--check`。
 * 远端客户端:生产 = 真 `ssh`(参数数组,不经 shell);测试缝见 `remote-wiring.ts` 的 `sshPortsOf`。
 */
const ssh: SetupProvider = ({ host, configPath }, args) => {
  let hostArg: string | undefined;
  const rest: string[] = [];
  for (const a of args) {
    if (hostArg === undefined && !a.startsWith('--')) hostArg = a;
    else rest.push(a);
  }
  const { checkOnly } = parseFlags(rest, []);
  const ports = sshPortsOf(host);
  const built = sshSteps({
    fs: host.fs,
    uid: host.uid,
    configPath,
    hostArg,
    client: sshClientFactory({
      spawn: ports.spawn,
      env: host.env,
      after: (ms, fn) => host.scheduler.after(ms, fn),
      ...(ports.trust === undefined ? {} : { trust: ports.trust }),
    }),
  });
  return { steps: built.steps, checkOnly, close: built.close };
};

/** 平台管理接口应答体上限(信封 JSON;Worker 设置含绑定清单)。 */
const CF_API_MAX_BYTES = 256 * 1024;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * 构建产物目录里的 Worker 打包产物(6b3-5):模块经 `readSmallFile` 读(不跟随链接、只认常规文件、单模块有上限)。
 * 没有产物目录(宿主没给)或入口不存在 -> null(`worker_bundle_missing`);其余不合由 `collectWorkerBundle` 抛。
 */
export function workerBundleFrom(
  fs: FsPort,
  dir: string | undefined,
): () => Promise<WorkerBundle | null> {
  return async () => {
    if (dir === undefined) return null;
    // 模块名已由收集器核过文法(无 `.` / `..` 段),直接拼在产物根下;超上限的模块按「太大」报
    return collectWorkerBundle((name) =>
      readSmallFile(fs, `${dir}/${name}`, BUNDLE_LIMITS.moduleBytes).catch((e: unknown) => {
        if (e instanceof SmallFileError && e.reason === 'too_large')
          throw new WorkerBundleError('too_large');
        throw e;
      }),
    );
  };
}

/**
 * `kw setup cloudflare` 的生产端口。钥匙串只在 macOS 上有(别的平台为 null,令牌一步提示改用环境变量);
 * Worker 打包产物取自宿主给的构建产物目录(`CliHost.workerBundleDir`,没有构建时 `cloudflare.worker` 报
 * `worker_bundle_missing`)。
 */
export function cloudflarePortsOf(host: CliHost): CloudflareSetupPorts {
  return (
    host.cloudflareSetup?.() ?? {
      apiSend: createHttpsAdminSend({ ...HTTPS_SEND_DEFAULTS, maxResponseBytes: CF_API_MAX_BYTES }),
      storeSend: createHttpsSend(),
      keychain:
        process.platform === 'darwin'
          ? macKeychain({ runner: createProcessRunner(), homeDir: host.homeDir })
          : null,
      random32: () => new Uint8Array(randomBytes(32)),
      workerBundle: workerBundleFrom(host.fs, host.workerBundleDir),
    }
  );
}

/**
 * `kw setup cloudflare [--rotate | --revoke <token_id>] [--read-id-env <名> --read-secret-env <名>] [--check]`。
 * 旗标只收环境变量**名**与记录标识;`--rotate` 与 `--revoke` 互斥。端口在第一次远端操作时才构造。
 */
const cloudflare: SetupProvider = ({ host, configPath }, args) => {
  // `--rotate` 按位置解析:夹在某个取值旗标与它的值之间会报错,不会被静默摘掉
  const { values, on, checkOnly } = parseFlags(
    args,
    ['--revoke', '--read-id-env', '--read-secret-env'],
    ['--rotate'],
  );
  const rotate = on.has('--rotate');
  const revokeId = values.get('--revoke');
  if (revokeId !== undefined && !RECORD_ID.test(revokeId)) throw badArgs('flag_value');
  if (revokeId !== undefined && rotate) throw badArgs('flag_conflict');
  const idEnv = values.get('--read-id-env');
  const valueEnv = values.get('--read-secret-env');
  if ((idEnv === undefined) !== (valueEnv === undefined)) throw badArgs('flag_half');
  for (const n of [idEnv, valueEnv])
    if (n !== undefined && !ENV_NAME.test(n)) throw badArgs('flag_value');
  const mode: CloudflareMode =
    revokeId !== undefined
      ? { kind: 'revoke', recordId: revokeId }
      : rotate
        ? { kind: 'rotate' }
        : { kind: 'setup' };
  // `--rotate` / `--revoke` 不部署 Worker:给了只读凭证旗标即拒,不静默忽略
  // MUTATION-ANCHOR: M-SETUP-CF-NARROW-NO-READ
  if (mode.kind !== 'setup' && idEnv !== undefined) throw badArgs('flag_conflict');
  let ports: CloudflareSetupPorts | null = null;
  const built = cloudflareSteps({
    fs: host.fs,
    uid: host.uid,
    configPath,
    env: host.env,
    now: () => host.clock.now(),
    mode,
    ...(idEnv !== undefined && valueEnv !== undefined
      ? { readPairEnv: { id: idEnv, value: valueEnv } }
      : {}),
    ports: () => (ports ??= cloudflarePortsOf(host)),
  });
  return { steps: built.steps, checkOnly, summary: built.summary };
};

export const SETUP_PROVIDERS: Readonly<Record<string, SetupProvider>> = {
  gateway,
  ssh,
  cloudflare,
};

export async function cmdSetup(
  host: CliHost,
  configFlag: string | undefined,
  target: string,
  args: readonly string[],
  emit: (fields: Record<string, unknown>) => void,
): Promise<number> {
  const provider = Object.hasOwn(SETUP_PROVIDERS, target) ? SETUP_PROVIDERS[target] : undefined;
  if (provider === undefined) throw new KwError('E_REFUSED', { reason: 'setup_target_unknown' });
  const ctx = { host, configPath: configPathOf(host, configFlag) };
  const { steps, checkOnly, close, summary } = provider(ctx, args);
  let report: Awaited<ReturnType<typeof runSetup>>;
  try {
    report = await runSetup(steps, { checkOnly });
  } finally {
    close?.();
  }
  // 固定字段在后:目标自带的字段盖不掉它们
  emit({ ...(summary?.() ?? {}), setup: target, check_only: checkOnly, steps: report.steps });
  const f = report.failure;
  if (f === null) return 0;
  for (const line of f.manual) host.stderr(`manual [${f.step}] ${line}\n`);
  host.stderr(`doc ${f.anchor}\n`);
  throw new KwError('E_SETUP_STEP', { step: f.step, reason: f.reason });
}
