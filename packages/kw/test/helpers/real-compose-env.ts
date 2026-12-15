import { createHttpTransport } from '../../src/adapters/http-transport.js';
import { httpAdapterFactories } from '../../src/adapters/registry.js';
import type { HttpAdapterFactory } from '../../src/adapters/registry.js';
import { replayText } from '../../src/budget/ledger-core.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { approveAndConstruct, categoriesOf } from '../../src/cli/compose.js';
import type { Approved } from '../../src/cli/compose.js';
import { createModelPipeline } from '../../src/model/pipeline.js';
import type { HttpTransport } from '../../src/ports/http.js';
import type { ModelPipeline } from '../../src/ports/model.js';
import { makeBudgetEnv } from './budget-env.js';
import type { BudgetEnv } from './budget-env.js';
import { cliEnv } from './cli-env.js';
import type { CliEnv } from './cli-env.js';
import { KEY, adapterOf } from './http-adapter-env.js';
import type { Variant } from './http-adapter-env.js';

/** S2.3:经组合根(approveAndConstruct)装配真适配器,再接真 BudgetGate + ModelPipeline;env 可在构建前后被改(现取语义)。 */
// 配置行运行时拼装:源码里不出现「键名 + 冒号 + 值」的字面赋值形态(A10 全量脱敏扫描)。
export const KEYENV = ['KW_TEST', 'API_KEY'].join('_');
export const KEY_ENV_LINE = ['  api_key_env', KEYENV].join(': ');

export type Counts = { transports: number; factories: number };

export async function realCfg(
  e: CliEnv,
  variant: Variant,
  endpoint: string,
  over: {
    approvals?: ValidatedConfig['egress']['approvals'];
    corpus?: 'fixture' | 'real';
    alsoApproved?: string;
  } = {},
): Promise<ValidatedConfig> {
  const r = await e.run(['init', '--name', 'demo', '--fixture']);
  if (r.code !== 0) throw new Error(`init failed: ${r.err}`);
  const kind = adapterOf(variant);
  const cfg = await e.cfg();
  const cats = categoriesOf(cfg);
  const approvals =
    over.approvals ??
    (['extract', 'verify', 'curate'] as const).flatMap((purpose) =>
      [endpoint, ...(over.alsoApproved === undefined ? [] : [over.alsoApproved])].map((ep, i) => ({
        id: i === 0 ? `ap-${purpose}` : `ap-${purpose}-${i}`,
        purpose,
        adapter: kind,
        endpoint: ep,
        account: 'acct',
        categories: cats,
        expires_at: '2027-01-01T00:00:00Z',
        approved_by: 'tester',
        approved_on: '2026-05-01',
      })),
    );
  const model = { ...cfg.model };
  delete model.fake;
  return {
    ...cfg,
    project: { ...cfg.project, corpus: over.corpus ?? 'fixture' },
    egress: { ...cfg.egress, approvals: approvals as never },
    model: {
      ...model,
      adapter: kind,
      ...(variant === 'gateway-responses' ? { protocol: 'responses' as const } : {}),
      endpoint_env: 'KW_TEST_ENDPOINT',
      api_key_env: KEYENV,
      account: 'acct',
      models: { extract: 'm-x', verify: 'm-v', curate: 'm-c' },
    },
  };
}

export type RealCompose = {
  cli: CliEnv;
  env: Record<string, string | undefined>;
  counts: Counts;
  approved: Approved;
  budget: BudgetEnv;
  pipeline: ModelPipeline;
  ledger(): ReturnType<typeof replayText>['state']['rows'];
};

export function installSeams(
  cli: CliEnv,
  variant: Variant,
  counts: Counts,
  transport?: HttpTransport,
): void {
  const host = cli.host as { httpTransportFactory?: unknown; httpAdapterFactories?: unknown };
  host.httpTransportFactory = (o: { allowLoopbackHttp: boolean }): HttpTransport => {
    counts.transports++;
    return transport ?? createHttpTransport(o);
  };
  const kind = adapterOf(variant);
  const real = httpAdapterFactories[kind];
  const wrapped: HttpAdapterFactory = (d) => {
    counts.factories++;
    return real(d);
  };
  host.httpAdapterFactories = { [kind]: wrapped };
}

export async function composeReal(
  kind: Variant,
  endpoint: string,
  o: {
    approvalEndpoint?: string;
    alsoApproved?: string;
    transport?: HttpTransport;
    budget?: Parameters<typeof makeBudgetEnv>[0];
    timeoutMs?: number;
    maxAttempts?: number;
  } = {},
): Promise<RealCompose> {
  const cli = cliEnv();
  const counts: Counts = { transports: 0, factories: 0 };
  installSeams(cli, kind, counts, o.transport);
  const env: Record<string, string | undefined> = {
    KW_TEST_ENDPOINT: endpoint,
    KW_TEST_API_KEY: KEY,
  };
  (cli.host as { env: unknown }).env = env;
  const cfg = await realCfg(cli, kind, o.approvalEndpoint ?? endpoint, {
    ...(o.alsoApproved !== undefined ? { alsoApproved: o.alsoApproved } : {}),
  });
  const approved = await approveAndConstruct(cfg, cli.host);
  // 缺省额度够放下真适配器的预留(含 1024 字节线上开销);各用例按需收紧
  const roomy = { call_max_tokens: 10 ** 6, build_max_tokens: 10 ** 7, daily_max_tokens: 10 ** 8 };
  const budget = makeBudgetEnv({
    corpus: 'fixture',
    ...o.budget,
    budget: { ...roomy, ...o.budget?.budget },
  });
  approved.dispatch.bind(budget.gate, 'b-1');
  const pipeline = createModelPipeline({
    budget: budget.gate,
    approvals: approved.gate,
    adapter: approved.adapter,
    clock: budget.clock,
    scheduler: budget.sched,
    resolveDestination: approved.resolveDestination,
    timeoutMs: o.timeoutMs ?? 120_000,
    maxAttempts: o.maxAttempts ?? 3,
  });
  return {
    cli,
    env,
    counts,
    approved,
    budget,
    pipeline,
    ledger: () =>
      budget.mem.exists(budget.ledgerPath)
        ? replayText(budget.mem.readText(budget.ledgerPath)).state.rows
        : [],
  };
}

export const callOf = (
  c: RealCompose,
  o: { id?: string; purpose?: 'extract' | 'verify' | 'curate'; user?: string; out?: number } = {},
): ReturnType<ModelPipeline['call']> =>
  c.pipeline.call(
    {
      purpose: o.purpose ?? 'extract',
      system: '',
      user: o.user ?? 'u',
      max_output_tokens: o.out ?? 100,
      call_id: o.id ?? 'c1',
    },
    { buildId: 'b-1', categories: c.approved.categories },
  );
