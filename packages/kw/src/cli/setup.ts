/**
 * `kw setup <目标>` 的组合层(CONTRACT §20.11):解析目标自己的旗标、注入端口、跑步骤框架、统一输出。
 * **注册口**:ssh / cloudflare 由后续块在 `SETUP_PROVIDERS` 里加一项(解析自己的参数,返回步骤表)。
 */
import { createGatewayProbe } from '../adapters/gateway-probe.js';
import { createHttpTransport } from '../adapters/http-transport.js';
import { KwError } from '../ports/errors.js';
import { gatewaySteps } from '../setup/gateway.js';
import type { GatewayValues } from '../setup/gateway.js';
import { runSetup } from '../setup/steps.js';
import type { SetupStep } from '../setup/steps.js';
import type { CliHost } from './host.js';
import { configPathOf } from './status.js';

export type SetupContext = { host: CliHost; configPath: string };

/** 参数不认识时抛 `E_CONFIG`(不回显参数内容)。`--check` 是各目标通用的布尔旗标。 */
export type SetupProvider = (
  ctx: SetupContext,
  args: readonly string[],
) => { steps: SetupStep[]; checkOnly: boolean };

const badArgs = (reason: string): KwError => new KwError('E_CONFIG', { path: 'argv', reason });

function parseFlags(
  args: readonly string[],
  allowed: readonly string[],
): { values: Map<string, string>; checkOnly: boolean } {
  const values = new Map<string, string>();
  let checkOnly = false;
  for (let i = 0; i < args.length; i++) {
    const name = args[i] as string;
    if (name === '--check') {
      if (checkOnly) throw badArgs('flag_repeated');
      checkOnly = true;
      continue;
    }
    if (!allowed.includes(name)) throw badArgs('unexpected_argument');
    const value = args[++i];
    if (value === undefined || value.startsWith('--') || values.has(name))
      throw badArgs('flag_value');
    values.set(name, value);
  }
  return { values, checkOnly };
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

export const SETUP_PROVIDERS: Readonly<Record<string, SetupProvider>> = { gateway };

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
  const { steps, checkOnly } = provider(ctx, args);
  const report = await runSetup(steps, { checkOnly });
  emit({ setup: target, check_only: checkOnly, steps: report.steps });
  const f = report.failure;
  if (f === null) return 0;
  for (const line of f.manual) host.stderr(`manual [${f.step}] ${line}\n`);
  host.stderr(`doc ${f.anchor}\n`);
  throw new KwError('E_SETUP_STEP', { step: f.step, reason: f.reason });
}
