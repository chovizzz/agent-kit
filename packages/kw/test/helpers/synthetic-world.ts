import { replayText } from '../../src/budget/ledger-core.js';
import { createFileLedger } from '../../src/budget/ledger.js';
import type { LedgerRow } from '../../src/budget/types.js';
import { mkdirs } from '../../src/fs/util.js';
import { FsNotFoundError } from '../../src/ports/fs.js';
import { createQuotaChargedView } from '../../src/budget/quota-view.js';
import { guardOf, storeEnv } from '../../src/cli/compose.js';
import { syntheticPlansOf, syntheticWireOf } from '../../src/cli/synthetic-plans.js';
import { assembleSyntheticBatchWith } from '../../src/cli/synthetic-gate.js';
import type { SyntheticFlags, SyntheticGateDeps } from '../../src/cli/synthetic-gate.js';
import type { SyntheticRunResult } from '../../src/cli/synthetic-run.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { loadFrozenPairs } from '../../src/cli/judge-pairs-load.js';
import type { JudgePair } from '../../src/eval/judge-pairs.js';
import { judgeUser } from '../../src/model/judge.js';
import type { HttpTransport } from '../../src/ports/http.js';
import { createBatchQuotaBudgetPort } from '../../src/realcorpus/batch-budget-port.js';
import type { BatchBudgetPort, BatchBudgetRequest } from '../../src/realcorpus/batch-budget.js';
import { planDigest } from '../../src/realcorpus/run-plan.js';
import type { SyntheticPlan } from '../../src/realcorpus/synthetic-plan.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { VENDORS } from './http-adapter-env.js';
import type { Variant } from './http-adapter-env.js';
import { CONFIG, cliEnv } from './cli-env.js';
import { KEYENV, KEY_ENV_LINE, installSeams } from './real-compose-env.js';
import type { Counts } from './real-compose-env.js';

/**
 * KW5 W6 的离线世界:内存文件系统 + 真 YAML 配置(gateway,https 端点只作字符串)+ 桩传输(按请求体里的对返回 oracle 判定)+ 登记根。
 * 端点一律 example.invalid;密钥哨兵运行时拼装;不碰网络。
 */
export const EP = 'https://llm.example.invalid';
export const CTL = '/safe/ctl';
export const ACC = `${CTL}/synth-acceptance.json`;
export const BUD = `${CTL}/synth-budget.json`;
export const REG = '/home/u/reg';
export const COMMIT = 'c'.repeat(40);
export const KEY_ENV_NAME = KEYENV;

const j = (o: unknown): Uint8Array => utf8(canonicalJson(o) + '\n');

export type WorldOpts = {
  variant?: Extract<Variant, 'gateway' | 'gateway-responses'>;
  /** 每次响应报告的 token 用量(缺省 40 / 12)。 */
  usage?: { input: number; output: number };
  /** 对某一对的判定回答(缺省 = oracle:`expected`)。 */
  answer?: (p: JudgePair, n: number) => Record<string, string>;
  /** 预算确认里的额度(缺省 = 计划最坏值)。 */
  maxTokens?: (worst: number) => number;
  /** 每次桩传输调用时回调(n 从 1 起)。 */
  onPost?: (n: number) => void;
};

export type SyntheticWorld = Awaited<ReturnType<typeof syntheticWorld>>;

export async function syntheticWorld(kind: 'judge_quality' | 'smoke', o: WorldOpts = {}) {
  const variant = o.variant ?? 'gateway';
  const vendor = VENDORS[variant];
  const cli = cliEnv();
  const counts: Counts = { transports: 0, factories: 0 };
  const posts = { n: 0 };
  const init = await cli.run(['init', '--name', 'demo', '--fixture']);
  if (init.code !== 0) throw new Error(init.err);
  const yaml = new TextDecoder().decode(cli.mem.readBytes(CONFIG));
  const approvals = (['extract', 'verify', 'curate'] as const)
    .map(
      (p, i) =>
        `${i === 0 ? '  approvals:\n' : ''}    - id: ap-${p}\n      purpose: ${p}\n      adapter: gateway\n      endpoint: ${EP}\n      account: acct\n      categories: [docs, synthetic-judge-eval]\n      expires_at: '2027-01-01T00:00:00Z'\n      approved_by: tester\n      approved_on: '2026-05-01'\n`,
    )
    .join('');
  const synthBlock = `  synthetic_batch:\n    acceptance_record:\n      path: ${ACC}\n    budget_confirmation:\n      path: ${BUD}\n`;
  const patched = yaml
    .replace('  approvals: []\n', '  scan:\n    on_hit: block\n' + approvals + synthBlock)
    .replace(
      /  adapter: fake\n  fake:\n    script: [^\n]*\n    judge_script: [^\n]*\n/,
      `  adapter: gateway\n${variant === 'gateway-responses' ? '  protocol: responses\n' : ''}  endpoint_env: KW_TEST_ENDPOINT\n${KEY_ENV_LINE}\n  account: acct\n  models: {extract: m-x, verify: m-v, curate: m-c}\n`,
    );
  if (patched === yaml) throw new Error('yaml patch failed');
  cli.mem.writeFile(CONFIG, utf8(patched));
  const cfg = await cli.cfg();
  const { freeze, pairs } = await loadFrozenPairs({
    fs: cli.mem,
    fixtureRoot: cli.host.fixtureRoot,
  });
  const plans = syntheticPlansOf({
    ...syntheticWireOf(cfg.model),
    pairs_sha256: freeze.pairs_sha256,
    pairs,
  });
  const plan: SyntheticPlan = kind === 'judge_quality' ? plans.quality : plans.smoke;
  const accBytes = j({
    accepted_by: 'acceptor-label',
    accepted_on: '2026-12-18',
    pairs_sha256: freeze.pairs_sha256,
    quality_plan_sha256: planDigest(plans.quality),
    smoke_plan_sha256: planDigest(plans.smoke),
  });
  const budBytes = j({
    by: 'owner-label',
    on: '2026-12-18',
    plan_sha256: planDigest(plan),
    acceptance_sha256: sha256Hex(accBytes),
    max_tokens: (o.maxTokens ?? ((w: number) => w))(plan.tokens.worst),
  });
  cli.mem.writeFile(ACC, accBytes);
  cli.mem.writeFile(BUD, budBytes);
  cli.mem.mkdirp(REG, 0o700);

  // 桩传输:按请求体里的判定请求找回对,回 oracle(或自定义)判定;不碰网络
  const byUser = new Map(
    pairs.map((p) => [
      judgeUser({ chunk_text: p.chunk_text, quote: p.quote, fields: p.fields }),
      p,
    ]),
  );
  const transport: HttpTransport = {
    post: (_endpoint, req) => {
      posts.n++;
      o.onPost?.(posts.n);
      const user = vendor.readReq(JSON.parse(req.body) as unknown).user;
      const pair = byUser.get(user);
      const verdicts =
        pair === undefined
          ? {}
          : o.answer !== undefined
            ? o.answer(pair, posts.n)
            : (pair.expected as Record<string, string>);
      const u = o.usage ?? { input: 40, output: 12 };
      const body = JSON.stringify(
        vendor.ok(JSON.stringify({ verdicts }), vendor.usage(u.input, u.output)),
      );
      return Promise.resolve({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: utf8(body),
      });
    },
  };
  installSeams(cli, variant, counts, transport);

  // 环境:记录读取的变量名(代理只记字符串键的 get)
  const gets: string[] = [];
  const base: Record<string, string | undefined> = {
    KW_TEST_ENDPOINT: EP,
    [KEY_ENV_NAME]: ['sk', 'test', 'sentinel', 'only'].join('-'),
    KW_SYNTH_PIN_ACCEPTANCE: sha256Hex(accBytes),
    KW_SYNTH_PIN_BUDGET: sha256Hex(budBytes),
    KW_TOOL_COMMIT_SHA: COMMIT,
  };
  const env = new Proxy(base, {
    get(t, k, r) {
      if (typeof k === 'string') gets.push(k);
      return Reflect.get(t, k, r) as unknown;
    },
  });
  (cli.host as { env: unknown }).env = env;

  const calls: BatchBudgetRequest[] = [];
  const permissive: BatchBudgetPort = {
    approve: (r) => {
      calls.push(r);
      return Promise.resolve();
    },
  };
  /** 真额度端口(账本只读视图):与生产换线后的取值同形,测试专用。 */
  const quotaPort = (): BatchBudgetPort => {
    const e = storeEnv(cli.host);
    const guard = guardOf(cfg, cli.host);
    const ledger = createFileLedger({
      fs: cli.host.fs,
      clock: cli.host.clock,
      dir: `${cfg.paths.data_dir}/ledger`,
      lock: {
        host: e.host,
        pid: e.pid,
        isPidAlive: e.isPidAlive,
        sleep: e.sleep,
        newNonce: e.newNonce,
      },
      checkLeaf: (p) => guard.checkLeaf(p),
    });
    return createBatchQuotaBudgetPort({
      quota: createQuotaChargedView(ledger, {
        ledgerDirExists: async () => {
          try {
            await cli.host.fs.lstat(`${cfg.paths.data_dir}/ledger`);
            return true;
          } catch (e) {
            if (e instanceof FsNotFoundError) return false;
            throw e;
          }
        },
      }),
    });
  };
  const flags = (run_id: string, k: SyntheticFlags['kind'] = kind): SyntheticFlags => ({
    kind: k,
    run_id,
    registry_root: REG,
  });
  const deps = (more: Partial<SyntheticGateDeps> = {}): SyntheticGateDeps => ({
    port: permissive,
    credentialReady: () => true,
    verifyRoot: () => Promise.resolve(),
    ...more,
  });
  const run = (
    run_id: string,
    more: Partial<SyntheticGateDeps> = {},
    over: { cfg?: ValidatedConfig; flags?: SyntheticFlags } = {},
  ): Promise<SyntheticRunResult> =>
    assembleSyntheticBatchWith(
      cli.host,
      over.cfg ?? cfg,
      CONFIG,
      over.flags ?? flags(run_id),
      deps(more),
    );
  const ledgerRows = (): ReturnType<typeof replayText>['state']['rows'] => {
    try {
      return replayText(cli.mem.readText(`${cfg.paths.data_dir}/ledger/usage.jsonl`)).state.rows;
    } catch {
      return [];
    }
  };
  const reserveRows = (): Array<LedgerRow & { t: 'reserve' }> =>
    ledgerRows().filter((x): x is LedgerRow & { t: 'reserve' } => x.t === 'reserve');
  /** 与受闸入口第 9 步同序建好数据目录与账本目录(真额度端口的已计额读取要求账本目录已存在)。 */
  const prepareDirs = async (): Promise<void> => {
    const guard = guardOf(cfg, cli.host);
    await guard.createPrivateDir(cfg.paths.data_dir);
    await guard.createPrivateDir(cfg.storage.local.root);
    await mkdirs(cli.host.fs, `${cfg.paths.data_dir}/ledger`);
  };
  const regFile = (run_id: string, name: 'start' | 'result' | 'scan'): unknown => {
    try {
      return JSON.parse(cli.mem.readText(`${REG}/${run_id}/${name}.json`)) as unknown;
    } catch {
      return null;
    }
  };
  const regDirs = (): string[] => cli.mem.list(REG);
  return {
    cli,
    cfg,
    kind,
    freeze,
    pairs,
    plan,
    plans,
    posts,
    counts,
    gets,
    base,
    env,
    calls,
    permissive,
    quotaPort,
    flags,
    deps,
    run,
    ledgerRows,
    reserveRows,
    prepareDirs,
    regFile,
    regDirs,
  };
}
