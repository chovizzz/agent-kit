import { describe, expect, it } from 'vitest';
import { createFileLedger } from '../../src/budget/ledger.js';
import { realBuildId } from '../../src/budget/quota-id.js';
import { guardOf, storeEnv } from '../../src/cli/compose.js';
import { productionRealBudgetPortOf, productionRealPlanOf } from '../../src/cli/real-gate.js';
import { productionBatchCredentialReady } from '../../src/cli/synthetic-gate.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { mkdirs } from '../../src/fs/util.js';
import { KwError } from '../../src/ports/errors.js';
import { FsNotFoundError } from '../../src/ports/fs.js';
import { quotaIdentity } from '../../src/realcorpus/budget.js';
import type { BudgetRequest } from '../../src/realcorpus/budget.js';
import type { BudgetConfirmation } from '../../src/realcorpus/records.js';
import { buildPlanOf, evalPlanOf, planDigest } from '../../src/realcorpus/run-plan.js';
import type { BuildPlan } from '../../src/realcorpus/run-plan.js';
import { utf8 } from '../../src/util/hash.js';
import { cliEnv } from '../helpers/cli-env.js';

/**
 * KW5 build 换线(CONTRACT §19.26-wb):`productionRealBudgetPortOf` / 凭据检查的生产取值。
 * 全部合成值;账本是内存文件系统上的真文件账本(与 §19.26-ws 同一套取值路径)。每条用例先断言结算状态,再取字段。
 */
const H = (c: string): string => c.repeat(64);
const DATA = '/data/kw';
const LEDGER = `${DATA}/ledger`;
const KEY_NAME = 'KW_TEST_API_KEY';
const KEY_FIELD = ['api', 'key', 'env'].join('_');

const cfgOf = (): ValidatedConfig =>
  ({
    paths: { data_dir: DATA, allow_inside_git: false },
    model: { [KEY_FIELD]: KEY_NAME },
  }) as unknown as ValidatedConfig;

const plan = (): BuildPlan =>
  buildPlanOf({
    corpus_lock_sha256: H('1'),
    adapter: 'gateway',
    protocol: null,
    wire_version: 'wire-v1',
    models: { extract: 'model-e', verify: 'model-v' },
    prompt_versions: { extract: 'pe-1', verify: 'pv-1' },
    templates_sha256: { extract: 'e'.repeat(64), verify: 'f'.repeat(64) },
    chunker_version: 'ch-1',
    output_caps: { extract: 512, verify: 128 },
    retry_max_attempts: 2,
    calls: { extract: 10, verify: 40 },
    tokens: { extract: 20_000, verify: 30_000 },
  });
const confOf = (p: BuildPlan, cap: number): BudgetConfirmation => ({
  by: 'owner-label',
  on: '2026-12-20',
  plan_sha256: planDigest(p),
  grant_sha256: H('4'),
  build_max_tokens: cap,
});
const reqOf = (p: BuildPlan, cap: number = p.tokens.worst): BudgetRequest => {
  const confirmation = confOf(p, cap);
  return {
    kind: 'build',
    confirmation,
    quotaId: quotaIdentity(confirmation),
    plan: { digest: planDigest(p), value: p },
  };
};
const code = async (f: () => Promise<unknown>): Promise<string> => {
  const [s] = await Promise.allSettled([f()]);
  if (s.status === 'fulfilled') return 'OK';
  const e = s.reason as unknown;
  return e instanceof KwError ? `${e.code}:${String(e.detail['part'])}` : `RAW:${String(e)}`;
};
const U = (part: string): string => `E_REAL_BUDGET_UNCONFIRMED:${part}`;

async function prepareDirs(cli: ReturnType<typeof cliEnv>, cfg: ValidatedConfig): Promise<void> {
  await guardOf(cfg, cli.host).createPrivateDir(DATA);
  await mkdirs(cli.host.fs, LEDGER);
}
async function seedCharged(
  cli: ReturnType<typeof cliEnv>,
  cfg: ValidatedConfig,
  quotaId: string,
  tokens: number,
): Promise<void> {
  await prepareDirs(cli, cfg);
  const e = storeEnv(cli.host);
  const guard = guardOf(cfg, cli.host);
  const ledger = createFileLedger({
    fs: cli.host.fs,
    clock: cli.host.clock,
    dir: LEDGER,
    lock: {
      host: e.host,
      pid: e.pid,
      isPidAlive: e.isPidAlive,
      sleep: e.sleep,
      newNonce: e.newNonce,
    },
    checkLeaf: (p) => guard.checkLeaf(p),
  });
  await ledger.withLock((tx) =>
    tx.append({
      t: 'reserve',
      build_id: realBuildId(quotaId, 'seeded'),
      call_id: 'c1',
      attempt: 1,
      purpose: 'verify',
      tokens,
      input_upper: tokens,
      output_cap: 0,
      day: '2026-06-01',
      deadline: '2026-06-01T09:00:00.000Z',
    }),
  );
}

describe('生产额度端口(build 换线):按额度放行,探测语义与 §19.26-ws 同口径', () => {
  it('缺账本目录 = 已计 0:余量足 -> 放行;放行后仍不建目录、不写任何东西', async () => {
    const cli = cliEnv();
    const cfg = cfgOf();
    const before = cli.mem.walk('/').join('\n');
    const port = productionRealBudgetPortOf(cli.host, cfg);
    const o = await code(() => port.approve(reqOf(plan())));
    expect(o).toBe('OK');
    expect(cli.mem.walk('/').join('\n')).toBe(before);
  });

  it('账本目录在、已计额使余量不足一次 attempt -> quota_exhausted;余量恰好足 -> 放行(已计额计入)', async () => {
    const p = plan();
    const req = reqOf(p, p.tokens.worst + 10);
    const cli = cliEnv();
    const cfg = cfgOf();
    await seedCharged(cli, cfg, req.quotaId, 11);
    const port = productionRealBudgetPortOf(cli.host, cfg);
    expect(await code(() => port.approve(req))).toBe(U('quota_exhausted'));
    const cli2 = cliEnv();
    await seedCharged(cli2, cfg, req.quotaId, 10);
    const port2 = productionRealBudgetPortOf(cli2.host, cfg);
    expect(await code(() => port2.approve(req))).toBe('OK');
  });

  it('其它额度身份的已计额不计入本额度', async () => {
    const p = plan();
    const req = reqOf(p);
    const cli = cliEnv();
    const cfg = cfgOf();
    await seedCharged(cli, cfg, H('9'), 1_000_000);
    const port = productionRealBudgetPortOf(cli.host, cfg);
    expect(await code(() => port.approve(req))).toBe('OK');
  });

  it('坏账本(目录在、账本不可读)-> ledger_unreadable(不当 0)', async () => {
    const cli = cliEnv();
    const cfg = cfgOf();
    await prepareDirs(cli, cfg);
    cli.mem.writeFile(`${LEDGER}/usage.jsonl`, utf8('not-a-ledger-row\n'));
    const port = productionRealBudgetPortOf(cli.host, cfg);
    expect(await code(() => port.approve(reqOf(plan())))).toBe(U('ledger_unreadable'));
  });

  it('目录探测抛出非「不存在」错误 -> 上抛,端口拒为 ledger_unreadable(不当 0、不当目录不存在)', async () => {
    const cli = cliEnv();
    const cfg = cfgOf();
    const real = cli.host.fs;
    const fs = new Proxy(real, {
      get(t, k) {
        if (k === 'lstat')
          return (p: string) => (p === LEDGER ? Promise.reject(new Error('probe-io')) : t.lstat(p));
        const v = Reflect.get(t, k) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const port = productionRealBudgetPortOf({ ...cli.host, fs }, cfg);
    expect(await code(() => port.approve(reqOf(plan())))).toBe(U('ledger_unreadable'));
  });

  it('守卫解析时探测正常、重探账本目录时才抛非「不存在」错误 -> 上抛,端口拒为 ledger_unreadable(不当 0)', async () => {
    const cli = cliEnv();
    const cfg = cfgOf();
    await guardOf(cfg, cli.host).createPrivateDir(DATA);
    let hits = 0;
    const real = cli.host.fs;
    const fs = new Proxy(real, {
      get(t, k) {
        if (k === 'lstat')
          return (p: string) => {
            if (p !== LEDGER) return t.lstat(p);
            hits += 1;
            return hits >= 2 ? Promise.reject(new Error('probe-io')) : t.lstat(p);
          };
        const v = Reflect.get(t, k) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const port = productionRealBudgetPortOf({ ...cli.host, fs }, cfg);
    expect(await code(() => port.approve(reqOf(plan())))).toBe(U('ledger_unreadable'));
    expect(hits).toBe(2);
  });

  it('账本目录是符号链接(或其它非目录)-> ledger_unreadable,不在链接目标里建锁 / 写任何东西', async () => {
    const cli = cliEnv();
    const cfg = cfgOf();
    await guardOf(cfg, cli.host).createPrivateDir(DATA);
    cli.mem.mkdirp('/elsewhere', 0o700);
    cli.mem.symlink('/elsewhere', LEDGER);
    const before = cli.mem.walk('/').join('\n');
    const port = productionRealBudgetPortOf(cli.host, cfg);
    expect(await code(() => port.approve(reqOf(plan())))).toBe(U('ledger_unreadable'));
    expect(cli.mem.walk('/').join('\n')).toBe(before);
  });

  it('data_dir 是常规文件(祖先非目录,ENOTDIR 映射为不存在)-> ledger_unreadable;零 key 读取、零工厂、不写任何东西', async () => {
    const cli = cliEnv();
    const cfg = cfgOf();
    cli.mem.writeFile(DATA, utf8('x'));
    const before = cli.mem.walk('/').join('\n');
    // 前置状态:探测确实报成「不存在」(与生产 NodeFs 对 ENOTDIR 的映射同形)
    await expect(cli.host.fs.lstat(LEDGER)).rejects.toBeInstanceOf(FsNotFoundError);
    const reads: string[] = [];
    const env = new Proxy(cli.host.env, {
      get(t, k) {
        reads.push(String(k));
        return Reflect.get(t, k) as unknown;
      },
    });
    const port = productionRealBudgetPortOf({ ...cli.host, env }, cfg);
    expect(await code(() => port.approve(reqOf(plan())))).toBe(U('ledger_unreadable'));
    expect(reads).toEqual([]);
    expect(cli.mem.walk('/').join('\n')).toBe(before);
  });

  it('data_dir 的祖先是常规文件 -> ledger_unreadable', async () => {
    const cli = cliEnv();
    const cfg = cfgOf();
    cli.mem.writeFile('/data', utf8('x'));
    const port = productionRealBudgetPortOf(cli.host, cfg);
    expect(await code(() => port.approve(reqOf(plan())))).toBe(U('ledger_unreadable'));
  });

  it('data_dir 是指向树外的符号链接(其下 ledger 是目录)-> ledger_unreadable,不在链接目标里建锁', async () => {
    const cli = cliEnv();
    const cfg = cfgOf();
    cli.mem.mkdirp('/elsewhere/ledger', 0o700);
    cli.mem.mkdirp('/data', 0o700);
    cli.mem.symlink('/elsewhere', DATA);
    const before = cli.mem.walk('/').join('\n');
    const st = await cli.host.fs.lstat(DATA);
    expect(st.kind).toBe('symlink');
    const port = productionRealBudgetPortOf(cli.host, cfg);
    expect(await code(() => port.approve(reqOf(plan())))).toBe(U('ledger_unreadable'));
    expect(cli.mem.walk('/').join('\n')).toBe(before);
  });

  it('祖先正常、账本目录不存在 -> 仍按已计 0 放行(原行为)', async () => {
    const cli = cliEnv();
    const cfg = cfgOf();
    await guardOf(cfg, cli.host).createPrivateDir(DATA);
    const port = productionRealBudgetPortOf(cli.host, cfg);
    expect(await code(() => port.approve(reqOf(plan())))).toBe('OK');
  });

  it('请求自洽核对仍在:估算超过确认额度 -> estimate_exceeds;缺 plan -> plan_unwired', async () => {
    const p = plan();
    const cli = cliEnv();
    const port = productionRealBudgetPortOf(cli.host, cfgOf());
    expect(await code(() => port.approve(reqOf(p, p.tokens.worst - 1)))).toBe(
      U('estimate_exceeds'),
    );
    const noPlan = { ...reqOf(p) } as Partial<BudgetRequest>;
    delete noPlan.plan;
    expect(await code(() => port.approve(noPlan as BudgetRequest))).toBe(U('plan_unwired'));
  });

  it('G9 之前零账本构造:取得端口本身不读 host.proc / 不碰文件系统', () => {
    const touched: string[] = [];
    const guardFs = new Proxy(cliEnv().host.fs, {
      get(t, k) {
        touched.push(String(k));
        return Reflect.get(t, k) as unknown;
      },
    });
    const host = { ...cliEnv().host, fs: guardFs, proc: undefined } as unknown as Parameters<
      typeof productionRealBudgetPortOf
    >[0];
    const port = productionRealBudgetPortOf(host, cfgOf());
    expect(typeof port.approve).toBe('function');
    expect(touched).toEqual([]);
  });

  it('eval 仍恒拒(port_not_wired),即使请求自洽、额度充足;非法 kind 同样恒拒', async () => {
    const cli = cliEnv();
    const port = productionRealBudgetPortOf(cli.host, cfgOf());
    const ep = evalPlanOf({
      build_plan_sha256: H('2'),
      eval_lock_sha256: H('3'),
      arms: { model_id: 'model-a', budget: { max_tool_calls: 4, max_read_chars: 2000 } },
      answer_model: 'model-a',
      wire_version: 'wire-v1',
      protocol: null,
      answer_prompt_version: 'ap-1',
      output_cap_tokens: 512,
      output_max_bytes: 4096,
      retry_max_attempts: 2,
      sample_size: 11,
      tokens: { answer_wiki: 30_000, answer_control: 20_000 },
    });
    const confirmation: BudgetConfirmation = {
      by: 'owner-label',
      on: '2026-12-20',
      plan_sha256: planDigest(ep),
      grant_sha256: H('4'),
      build_max_tokens: 1_000_000,
      eval_max_tokens: ep.tokens.worst_total,
    };
    const req: BudgetRequest = {
      kind: 'eval',
      confirmation,
      quotaId: quotaIdentity(confirmation),
      plan: { digest: planDigest(ep), value: ep },
    };
    expect(await code(() => port.approve(req))).toBe(U('port_not_wired'));
    expect(await code(() => port.approve({ ...req, kind: 'x' } as never))).toBe(
      U('port_not_wired'),
    );
    expect(await code(() => port.approve(null as never))).toBe(U('port_not_wired'));
  });

  it('生产计划重算是函数(给 build 用),取得它不触碰文件系统', () => {
    const cli = cliEnv();
    expect(typeof productionRealPlanOf(cli.host)).toBe('function');
  });
});

describe('生产凭据检查(build 换线,复用 §19.26-ws 同一函数):api_key_env 所指变量存在且非空', () => {
  const cfg = cfgOf();
  it.each([
    ['有值', 'v-set', true],
    ['空串', '', false],
    ['缺', undefined, false],
  ] as const)('指名变量 %s -> %s', (_n, val, want) => {
    const got = productionBatchCredentialReady({ [KEY_NAME]: val, OTHER_SET: 'x' }, cfg);
    expect(got).toBe(want);
  });
  it('读的是配置里的名字,不是别的变量;名字未配 -> 假', () => {
    expect(productionBatchCredentialReady({ OTHER_SET: 'x' }, cfg)).toBe(false);
    const bare = { ...cfg, model: {} } as unknown as ValidatedConfig;
    expect(productionBatchCredentialReady({ [KEY_NAME]: 'v' }, bare)).toBe(false);
  });
});
