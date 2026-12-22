/**
 * `kw setup <目标>` 的组合层(CONTRACT §20.11):解析目标自己的旗标、注入端口、跑步骤框架、统一输出。
 * **注册口**:ssh / cloudflare 由后续块在 `SETUP_PROVIDERS` 里加一项(解析自己的参数,返回步骤表)。
 */
import { createGatewayProbe } from '../adapters/gateway-probe.js';
import { createHttpTransport } from '../adapters/http-transport.js';
import { KwError } from '../ports/errors.js';
import { gatewaySteps } from '../setup/gateway.js';
import { runSetup } from '../setup/steps.js';
import type { SetupStep } from '../setup/steps.js';
import type { CliHost } from './host.js';
import { configPathOf } from './status.js';

export type SetupContext = { host: CliHost; configPath: string };

/** 参数不认识时抛 `E_CONFIG`(不回显参数内容)。 */
export type SetupProvider = (ctx: SetupContext, args: readonly string[]) => SetupStep[];

const badArgs = (reason: string): KwError => new KwError('E_CONFIG', { path: 'argv', reason });

function valueFlags(args: readonly string[], allowed: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i] as string;
    const value = args[i + 1];
    if (!allowed.includes(name)) throw badArgs('unexpected_argument');
    if (value === undefined || value.startsWith('--') || out.has(name)) throw badArgs('flag_value');
    out.set(name, value);
  }
  return out;
}

const gateway: SetupProvider = ({ host, configPath }, args) => {
  const flags = valueFlags(args, ['--endpoint-env', '--api-key-env']);
  const endpointName = flags.get('--endpoint-env');
  const credentialName = flags.get('--api-key-env');
  return gatewaySteps({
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
  });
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
  const checkOnly = args.includes('--check');
  const rest = args.filter((a) => a !== '--check');
  const steps = provider({ host, configPath: configPathOf(host, configFlag) }, rest);
  const report = await runSetup(steps, { checkOnly });
  emit({ setup: target, check_only: checkOnly, steps: report.steps });
  const f = report.failure;
  if (f === null) return 0;
  for (const line of f.manual) host.stderr(`manual [${f.step}] ${line}\n`);
  host.stderr(`doc ${f.anchor}\n`);
  throw new KwError('E_SETUP_STEP', { step: f.step, reason: f.reason });
}
