import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { httpWireVersion } from '../../src/adapters/registry.js';
import { createApprovalGate } from '../../src/approval/gate.js';
import {
  approveForRealBuild,
  approveForRegisteredBuild,
  wirePipeline,
} from '../../src/cli/compose.js';
import { BUILD_GATES } from '../../src/cli/attempt-wire.js';
import { assertCurrencyApproved, sealedCurrencyGuardOf } from '../../src/cli/currency-approval.js';
import { cmdBuild, runCli } from '../../src/cli/main.js';
import { parseResult, parseStart } from '../../src/registry/records.js';
import type { CliHost } from '../../src/cli/host.js';
import { loadFrozenPairs } from '../../src/cli/eval-judge.js';
import {
  outboundNoEntropyScannerOf,
  outboundPathScannerOf,
  outboundScannerOf,
  provenanceOf,
  sealedFsOf,
  sealedSourceReaderOf,
} from '../../src/cli/real-build.js';
import { assembleRealBuild, productionRealBudgetPortOf } from '../../src/cli/real-gate.js';
import { productionBatchCredentialReady } from '../../src/cli/synthetic-gate.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import type { FsPort } from '../../src/ports/fs.js';
import { sourcesCurrencySha256 } from '../../src/realcorpus/currency-pin.js';
import { componentPathScanner } from '../../src/realcorpus/scan.js';
import { createScanner } from '../../src/scan/scanner.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { splitEndpoint } from '../../src/util/endpoint.js';
import { sha256Hex } from '../../src/util/hash.js';
import { extractPromptCfgOf } from '../../src/model/extract.js';
import { TOOL_VERSION } from '../../src/util/versions.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { syntheticAwsKey } from '../helpers/synthetic-keys.js';
import { cliEnv, EXAMPLES_DIR, readExamples } from '../helpers/cli-env.js';
import { OUT, TOOL_REPO } from '../corpus/env.js';
import {
  BUILD_MAX,
  CONFIG_PATH,
  CTL,
  ENDPOINT,
  EVAL_MAX,
  NOW,
  outcome,
  scenario,
} from '../real-corpus/env.js';
import type { Scenario } from '../real-corpus/env.js';
import { isKwError } from '../../src/ports/errors.js';

/**
 * KW5 S5.3(CONTRACT §19.15):闸后装配件与 CLI 闸接线。全部离线:假传输 / 假适配器、内存文件系统、合成值;
 * 不读真 key、不发任何网络请求。
 */
// 配置解析本身另有测试;这里只让 `runCli` 的 real build 分支拿到场景里已校验的配置(其余一切走真实代码)
const cfgOverride = vi.hoisted(() => ({
  value: undefined as undefined | { cfg: unknown; configPath: string },
}));
vi.mock('../../src/cli/status.js', async (orig) => {
  const actual = await orig<typeof import('../../src/cli/status.js')>();
  return {
    ...actual,
    readConfig: (...a: Parameters<typeof actual.readConfig>) =>
      cfgOverride.value !== undefined
        ? Promise.resolve(cfgOverride.value as Awaited<ReturnType<typeof actual.readConfig>>)
        : actual.readConfig(...a),
  };
});

// 真构建 I/O 用例需要「闸后回调」直接拿到通过物(生产里恒停在预算闸,回调不可达);平时原样转发真实装配
const gateOverride = vi.hoisted(() => ({ pass: undefined as unknown }));
vi.mock('../../src/cli/real-gate.js', async (orig) => {
  const actual = await orig<typeof import('../../src/cli/real-gate.js')>();
  return {
    ...actual,
    assembleRealBuild: ((...a: Parameters<typeof actual.assembleRealBuild>) =>
      gateOverride.pass !== undefined
        ? Promise.resolve(a[3](gateOverride.pass as never))
        : actual.assembleRealBuild(...a)) as typeof actual.assembleRealBuild,
  };
});

// KW5 W9:记录 `wirePipeline` 的实参(其余原样转发),用来断言真路径装配时传入的 build_id / attempt / 额度绑定
const wireSpy = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('../../src/cli/compose.js', async (orig) => {
  const actual = await orig<typeof import('../../src/cli/compose.js')>();
  return {
    ...actual,
    wirePipeline: ((...a: Parameters<typeof actual.wirePipeline>) => {
      wireSpy.calls.push(a);
      return actual.wirePipeline(...a);
    }) as typeof actual.wirePipeline,
  };
});

// KW5-CUR(§24):`stop` 为真时记录 `runBuild` 的选项并停住(不进入真构建);平时原样转发
const runSpy = vi.hoisted(() => ({ stop: false, opts: [] as unknown[] }));
vi.mock('../../src/pipeline/pipeline.js', async (orig) => {
  const actual = await orig<typeof import('../../src/pipeline/pipeline.js')>();
  return {
    ...actual,
    runBuild: ((...a: Parameters<typeof actual.runBuild>) => {
      if (!runSpy.stop) return actual.runBuild(...a);
      runSpy.opts.push(a[1]);
      return Promise.reject(new Error('stopped at runBuild'));
    }) as typeof actual.runBuild,
  };
});

/** 同步取 KwError 的闸拒绝原因(message 只含 code,不含 detail,不能用 toThrow(/原因/) 断言)。 */
function gateReason(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    const x = e as { code?: string; detail?: Record<string, unknown> };
    if (x.code !== 'E_REAL_CORPUS_GATE') throw e;
    return String(x.detail?.['reason']);
  }
  return 'NO_ERROR';
}

const FX = '/fx';
// KW5 W9(§19.26-w9):真语料 build 必带的登记旗标(这些既有用例的拒绝点都在登记之前,旗标值只需形状合法)
const REG_FLAGS = ['--run-id', 'run-w9', '--registry-root', '/reg-w9'];
const KEY_VAR = 'KW_TEST_API_KEY';
// 配置键名运行时拼装:对象字面量里不出现「键名 + 冒号 + 值」的赋值形态(A10 全量脱敏扫描)
const KEY_FIELD = ['api', 'key', 'env'].join('_');
// 生产凭据检查的局部别名(§19.26-wb):短小写词作值,避免 `credential: <长标识符>` 的赋值形态
const readyOf = (env: Record<string, string | undefined>, cfg: ValidatedConfig) => (): boolean =>
  productionBatchCredentialReady(env, cfg);
const synthKey = ['syn', 'thetic', 'placeholder'].join('-'); // 运行时拼装,仅用于证明「没被读」

const withSource = (s: Scenario): void => {
  Object.assign(s.cfg.sources[0] as object, {
    scope: { kind: 'none' },
    csv: { delimiter: ',', header: true },
    json: { records_pointer: '' },
  });
  Object.assign(s.cfg.model, {
    [KEY_FIELD]: KEY_VAR,
    models: { extract: 'm-e', verify: 'm-v', curate: 'm-c' },
  });
};

type Host = { host: CliHost; reads: string[] };
function hostOf(s: Scenario, envOver: Record<string, string | undefined> = {}): Host {
  const reads: string[] = [];
  const base: Record<string, string | undefined> = {
    KW_TEST_ENDPOINT: ENDPOINT,
    [KEY_VAR]: synthKey,
    KW_REAL_PIN_LOCK: s.pins.lock,
    KW_REAL_PIN_OWNER_GRANT: s.pins.owner_grant,
    KW_REAL_PIN_ACCEPTANCE: s.pins.acceptance_record,
    KW_REAL_PIN_BUDGET: s.pins.budget_confirmation,
    ...envOver,
  };
  const env = new Proxy(base, {
    get(t, k) {
      reads.push(String(k));
      return t[k as string];
    },
  });
  const host = {
    fs: s.mem,
    clock: { now: () => NOW },
    env,
    cwd: '/',
    homeDir: '/home/u',
    uid: 1000,
    toolRepoRoot: TOOL_REPO,
    fixtureRoot: FX,
    // 生产额度端口按需构造账本(§19.26-wb):只需要这几个进程能力,全部离线
    proc: {
      pid: 4242,
      host: 'h',
      isPidAlive: () => true,
      sleep: () => Promise.resolve(),
      newNonce: () => 'n1',
    },
  } as unknown as CliHost;
  return { host, reads };
}

/** 把真冻结对集拷进内存文件系统,并让质量报告与本次运行身份逐项一致(合法的真配置)。 */
async function legit(
  over: { origin?: string; verifyModel?: string; protocol?: 'responses' } = {},
): Promise<{ s: Scenario } & Host> {
  const s = await scenario();
  withSource(s);
  if (over.protocol !== undefined) Object.assign(s.cfg.model, { protocol: over.protocol });
  for (const [rel, b] of readExamples(join(EXAMPLES_DIR, 'judge-quality')))
    s.mem.writeFile(`${FX}/judge-quality/${rel}`, b);
  const h = hostOf(s);
  const { freeze, pairs } = await loadFrozenPairs(h.host);
  const origin = (splitEndpoint(ENDPOINT) as { origin: string }).origin;
  const rc = s.cfg.egress.real_corpus as {
    judge_quality_report: { tool_version: string; prompt_version: string };
  };
  rc.judge_quality_report.tool_version = TOOL_VERSION;
  rc.judge_quality_report.prompt_version = freeze.judge_prompt_version;
  const counts = {
    n_unsupported: pairs.filter((p) => p.label === 'unsupported').length,
    n_supported: pairs.filter((p) => p.label === 'supported').length,
  };
  const identity = {
    adapter: 'gateway',
    model: over.verifyModel ?? 'm-v',
    wire_version: httpWireVersion('gateway', over.protocol),
    endpoint_origin_sha256: sha256Hex(over.origin ?? origin),
  };
  // 直接调 `s.run` 的用例用 s.quality;经 CLI 接线的用例由 `qualityInputsOf` 自己算——两者必须一致
  s.quality = {
    freeze,
    counts,
    identity: { ...identity, tool_version: TOOL_VERSION },
    prompt_versions: { plain: 'kw verify v1', subject: 'kw verify v2' },
  };
  s.writeQuality({
    ...identity,
    pairs_sha256: freeze.pairs_sha256,
    prompt_version: freeze.judge_prompt_version,
    thresholds: freeze.thresholds,
    ...counts,
    missed: 0,
    false_rejected: 0,
    recall: 1,
    false_reject: 0,
    verdict: 'PASS',
  });
  return { s, ...h };
}

describe('CLI 闸接线:合法的真配置恰停在预算闸,零 key、零工厂', () => {
  it('assembleRealBuild:合法真配置经生产接线(真额度端口 + 计划重算)停在 G9 的 plan_changed(场景确认的计划摘要不等于重算值);装配回调未进入;key 变量从未被读', async () => {
    const { s, host, reads } = await legit();
    // 预算拒绝期间不得有任何写类文件系统操作(open 非 read、write、rename、unlink、chmod、mkdir、link、ftruncate、rmdir)
    const writes: string[] = [];
    const WRITE_OPS = new Set([
      'write',
      'rename',
      'unlink',
      'chmod',
      'mkdir',
      'link',
      'ftruncate',
      'rmdir',
    ]);
    const innerFs = host.fs;
    host.fs = new Proxy(innerFs, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          if (WRITE_OPS.has(String(k)) || (k === 'open' && a[1] !== 'read'))
            writes.push(`${String(k)} ${String(a[0])}`);
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
    let entered = 0;
    const factories: string[] = [];
    Object.assign(host, {
      httpTransportFactory: () => (factories.push('transport'), {}),
      httpAdapterFactories: { gateway: () => (factories.push('adapter'), {}) },
    });
    const o = await outcome(
      assembleRealBuild(host, s.cfg, CONFIG_PATH, () => {
        entered++;
      }),
    );
    // 精确停在预算端口:不是前面某个闸碰巧拒(质量前置、G1–G8 全部通过才会走到这里)
    expect(o).toEqual({ code: 'E_REAL_BUDGET_UNCONFIRMED', detail: { part: 'plan_changed' } });
    expect(entered).toBe(0);
    expect(factories).toEqual([]);
    expect(reads).not.toContain(KEY_VAR);
    expect(reads).toContain('KW_TEST_ENDPOINT'); // 对照:env 代理确实在记录
    expect(writes).toEqual([]);
  });
  it('runCli 端到端:合法的真配置 + build 经 CLI 走过全部闸,恰停在 G9 的 plan_changed(不再是 port_not_wired);零写入、零工厂、零 key 读取', async () => {
    const { s, host, reads } = await legit();
    const out: string[] = [];
    const err: string[] = [];
    const factories: string[] = [];
    const spy = (n: string) => (): never => {
      factories.push(n);
      throw new Error(`factory called: ${n}`);
    };
    Object.assign(host, {
      stdout: (t: string) => void out.push(t),
      stderr: (t: string) => void err.push(t),
      adapterFactory: spy('adapterFactory'),
      httpTransportFactory: spy('httpTransportFactory'),
      processRunnerFactory: spy('processRunnerFactory'),
      httpAdapterFactories: { gateway: spy('gateway'), 'claude-api': spy('claude-api') },
    });
    const before = s.mem.walk('/').join('\n');
    cfgOverride.value = { cfg: s.cfg, configPath: CONFIG_PATH };
    try {
      const code = await runCli(['build', '--config', CONFIG_PATH, ...REG_FLAGS], host);
      expect(code).toBe(3);
    } finally {
      cfgOverride.value = undefined;
    }
    // 精确的错误码与 part:前面任何一道闸拒都不会是这个值(普通 build 退化成固定的 pins / 不过闸,这里都会红)
    expect(err.join('')).toBe('error: E_REAL_BUDGET_UNCONFIRMED {"part":"plan_changed"}\n');
    expect(out).toEqual([]);
    expect(factories).toEqual([]);
    expect(reads).not.toContain(KEY_VAR);
    expect(reads).toContain('KW_REAL_PIN_LOCK'); // 闸确实读了带外摘要
    expect(s.mem.walk('/').join('\n')).toBe(before);
  });
  it('runCli eval 端到端:合法的真配置与题集锁走过全部前置闸,恰停在真计划重算的 plan_changed(场景确认的计划摘要不等于重算值);零写入、零工厂、零 key 读取', async () => {
    const { s } = await legit();
    s.sealEval({ armsModel: 'm-a' });
    Object.assign(s.cfg.model, { answer_model: 'm-a' });
    s.seal();
    const { host, reads } = hostOf(s);
    const err: string[] = [];
    const factories: string[] = [];
    const spy = (n: string) => (): never => {
      factories.push(n);
      throw new Error(`factory called: ${n}`);
    };
    Object.assign(host, {
      stdout: () => undefined,
      stderr: (t: string) => void err.push(t),
      adapterFactory: spy('adapterFactory'),
      httpTransportFactory: spy('httpTransportFactory'),
      processRunnerFactory: spy('processRunnerFactory'),
      httpAdapterFactories: { gateway: spy('gateway'), 'claude-api': spy('claude-api') },
    });
    const p = s.evalPaths;
    expect(p).toBeDefined();
    if (p === undefined) return;
    const before = s.mem.walk('/').join('\n');
    cfgOverride.value = { cfg: s.cfg, configPath: CONFIG_PATH };
    try {
      const code = await runCli(
        [
          'eval',
          ...['--config', CONFIG_PATH, '--questions', p.questions, '--eval-lock', p.lock],
          ...['--eval-lock-sha256', p.lockDigest, '--control-script', p.controlScript],
          ...['--out', '/out/report.json', '--eval-max-tokens', String(EVAL_MAX)],
          ...['--release', 'g00000001-0a0a0a0a.r001', ...REG_FLAGS],
        ],
        host,
      );
      expect(code).toBe(3);
    } finally {
      cfgOverride.value = undefined;
    }
    expect(err.join('')).toBe('error: E_REAL_BUDGET_UNCONFIRMED {"part":"plan_changed"}\n');
    expect(factories).toEqual([]);
    expect(reads).not.toContain(KEY_VAR);
    expect(s.mem.walk('/').join('\n')).toBe(before);
  });
  it('runCli 端到端对照:同一合法配置缺一个带外摘要 -> 闸的 pins(更早的拒绝),不是 port_not_wired', async () => {
    const a = await legit();
    const noPin = hostOf(a.s, { KW_REAL_PIN_LOCK: undefined });
    const err: string[] = [];
    Object.assign(noPin.host, { stdout: () => undefined, stderr: (t: string) => void err.push(t) });
    cfgOverride.value = { cfg: a.s.cfg, configPath: CONFIG_PATH };
    try {
      expect(await runCli(['build', '--config', CONFIG_PATH, ...REG_FLAGS], noPin.host)).toBe(3);
    } finally {
      cfgOverride.value = undefined;
    }
    expect(err.join('')).toContain('E_REAL_CORPUS_GATE');
    expect(err.join('')).toContain('pins');
    expect(err.join('')).not.toContain('port_not_wired');
  });
  it('endpoint_env 与 api_key_env 同名 -> 闸前拒绝(aliases_key),key 变量从未被读', async () => {
    const { s, host, reads } = await legit();
    Object.assign(s.cfg.model, { endpoint_env: KEY_VAR });
    const o = await outcome(assembleRealBuild(host, s.cfg, CONFIG_PATH, () => 0));
    expect(o).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'aliases_key' } });
    expect(reads).not.toContain(KEY_VAR);
  });
  it('endpoint_env 不在 KW_*_ENDPOINT 命名空间(密钥变量 / 连接串变量 / pin 名 / 后缀启发式能放过的名字)-> 读任何变量之前就拒,getter 零调用', async () => {
    for (const bad of [
      'DATABASE_URL',
      'OTHER_SECRET_TOKEN',
      'KW_TEST_PLAIN',
      'KW_TEST_URL_KEY',
      'KW_TEST_URL',
      'PROD_ENDPOINT',
      'KW_ENDPOINT_X',
      'kw_test_endpoint',
    ]) {
      const { s, host, reads } = await legit();
      Object.assign(s.cfg.model, { endpoint_env: bad });
      Object.assign(host.env, { [bad]: 'https://x.invalid' });
      const o = await outcome(assembleRealBuild(host, s.cfg, CONFIG_PATH, () => 0));
      expect(o).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'endpoint_env_name' } });
      expect(reads).toEqual([]);
    }
    // 占用 pin 名(不论是否形如 KW_*_ENDPOINT)/ 与密钥变量同名:先报 aliases_key,同样零读取
    for (const bad of ['KW_REAL_PIN_X_ENDPOINT', 'KW_REAL_PIN_LOCK']) {
      const { s, host, reads } = await legit();
      Object.assign(s.cfg.model, { endpoint_env: bad });
      const o = await outcome(assembleRealBuild(host, s.cfg, CONFIG_PATH, () => 0));
      expect(o).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'aliases_key' } });
      expect(reads).toEqual([]);
    }
    {
      const { s, host, reads } = await legit();
      Object.assign(s.cfg.model, {
        endpoint_env: 'KW_TEST_ENDPOINT',
        [KEY_FIELD]: 'KW_TEST_ENDPOINT',
      });
      const o = await outcome(assembleRealBuild(host, s.cfg, CONFIG_PATH, () => 0));
      expect(o).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'aliases_key' } });
      expect(reads).toEqual([]);
    }
    const { s, host, reads } = await legit();
    Object.assign(s.cfg.model, { [KEY_FIELD]: 'KW_REAL_PIN_LOCK' });
    const o = await outcome(assembleRealBuild(host, s.cfg, CONFIG_PATH, () => 0));
    expect(o).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'aliases_key' } });
    expect(reads).toEqual([]);
  });
  it('命名空间内名字含敏感词(auth / key / token / pass / cred / secret ...)-> 读任何变量之前就拒 endpoint_env_name,零读取;KW_TEST_ENDPOINT 对照仍可读', async () => {
    for (const bad of [
      'KW_AUTH_ENDPOINT',
      'KW_API_KEY_ENDPOINT',
      'KW_X_TOKEN_ENDPOINT',
      'KW_PASSWD_ENDPOINT',
      'KW_CRED_ENDPOINT',
      'KW_MYSECRET_ENDPOINT',
      'KW_APIKEY_ENDPOINT',
      'KW_BYPASS_ENDPOINT',
    ]) {
      const { s, host, reads } = await legit();
      Object.assign(s.cfg.model, { endpoint_env: bad });
      Object.assign(host.env, { [bad]: 'https://x.invalid' });
      const o = await outcome(assembleRealBuild(host, s.cfg, CONFIG_PATH, () => 0));
      expect(o).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'endpoint_env_name' } });
      expect(reads).toEqual([]);
    }
    const ok = await legit();
    await outcome(assembleRealBuild(ok.host, ok.s.cfg, CONFIG_PATH, () => 0));
    expect(ok.reads).toContain('KW_TEST_ENDPOINT');
  });
  it('过闸后 env 改投另一个同样有审批的端点 -> 装配拒(endpoint_changed);发送目的地也被钉死(空端点)', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    const other = 'https://other.invalid/v1';
    const base = s.cfg.egress.approvals[0] as ValidatedConfig['egress']['approvals'][number];
    s.cfg.egress.approvals.push({ ...base, id: 'ap-other', endpoint: other });
    const e = cliEnv();
    const factories: string[] = [];
    Object.assign(e.host, {
      env: { KW_TEST_ENDPOINT: other, [KEY_VAR]: synthKey },
      httpTransportFactory: () => (factories.push('t'), {}),
      httpAdapterFactories: { gateway: () => (factories.push('a'), {}) },
    });
    expect(gateReason(() => approveForRealBuild(s.cfg, e.host, pass))).toBe('endpoint_changed');
    expect(factories).toEqual([]);
    // 装配时端点一致,发送前被改投
    const env2: Record<string, string> = { KW_TEST_ENDPOINT: ENDPOINT, [KEY_VAR]: synthKey };
    Object.assign(e.host, {
      env: env2,
      httpAdapterFactories: {
        gateway: () => ({
          id: 'x',
          bound: 'enforced',
          inputUpperBound: () => 0,
          call: async () => ({}),
        }),
      },
    });
    const a = approveForRealBuild(s.cfg, e.host, pass);
    expect(a.resolveDestination().endpoint).toBe(a.dest.endpoint);
    env2['KW_TEST_ENDPOINT'] = other;
    expect(a.resolveDestination().endpoint).toBe('');
  });
  it('生产凭据检查(§19.26-wb):额度端口放行(场景自带)时,缺 / 空变量 -> E_ADAPTER_CREDENTIAL;变量有值 -> 过闸', async () => {
    const miss = await legit();
    const rd1 = readyOf({ KW_TEST_ENDPOINT: ENDPOINT }, miss.s.cfg);
    const o1 = await outcome(miss.s.run('build', { credential: rd1 }));
    expect(o1.code).toBe('E_ADAPTER_CREDENTIAL');
    const empty = await legit();
    const rd2 = readyOf({ [KEY_VAR]: '' }, empty.s.cfg);
    const o2 = await outcome(empty.s.run('build', { credential: rd2 }));
    expect(o2.code).toBe('E_ADAPTER_CREDENTIAL');
    const ok = await legit();
    const rd3 = readyOf({ [KEY_VAR]: synthKey }, ok.s.cfg);
    const o3 = await outcome(ok.s.run('build', { credential: rd3 }));
    expect(o3.code).toBe('NO_ERROR');
  });
  it('生产额度端口工厂不是恒拒:build 的 approve 不再恒 port_not_wired(缺 plan -> 真端口的 plan_unwired)', async () => {
    const { s, host } = await legit();
    const port = productionRealBudgetPortOf(host, s.cfg);
    const o = await outcome(
      port.approve({ kind: 'build', confirmation: {}, quotaId: '' } as never),
    );
    expect(o).toEqual({ code: 'E_REAL_BUDGET_UNCONFIRMED', detail: { part: 'plan_unwired' } });
  });
  it('闸前任一步不过 -> 更早、更具体的拒绝(带外摘要缺失 / 授权被篡改),不是 port_not_wired', async () => {
    const a = await legit();
    const noPin = hostOf(a.s, { KW_REAL_PIN_LOCK: undefined });
    const o1 = await outcome(assembleRealBuild(noPin.host, a.s.cfg, CONFIG_PATH, () => 0));
    expect(o1).toMatchObject({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'pins' } });
    const b = await legit();
    b.s.mem.writeFile(`${CTL}/grant.json`, '{}\n');
    const o2 = await outcome(assembleRealBuild(b.host, b.s.cfg, CONFIG_PATH, () => 0));
    expect(o2.code).toBe('E_REAL_CORPUS_GATE');
    expect(o2.detail['reason']).not.toBe('port_not_wired');
  });
  it('缺端点变量名(未配置 endpoint_env):不是别名问题 —— 带外摘要先拒(pins),摘要齐了才是 bad_endpoint(E_CONFIG)', async () => {
    const a = await legit();
    delete (a.s.cfg.model as { endpoint_env?: string }).endpoint_env;
    const noPin = hostOf(a.s, { KW_REAL_PIN_LOCK: undefined });
    const o1 = await outcome(assembleRealBuild(noPin.host, a.s.cfg, CONFIG_PATH, () => 0));
    expect(o1).toMatchObject({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'pins' } });
    const b = await legit();
    delete (b.s.cfg.model as { endpoint_env?: string }).endpoint_env;
    const o2 = await outcome(assembleRealBuild(b.host, b.s.cfg, CONFIG_PATH, () => 0));
    expect(o2).toMatchObject({ code: 'E_CONFIG', detail: { reason: 'bad_endpoint' } });
  });
  it('real-gate.ts 不引用任何密钥变量名 / process.env(凭据路径不读环境)', () => {
    const text = readFileSync(join(PKG_ROOT, 'src', 'cli', 'real-gate.ts'), 'utf8');
    // 只禁「按名取值」:字段名出现在名字核对里是允许的(核名不读值,实际读取以 env 代理记录为准)
    expect(/process\.env|\.secret\b|\benv\[|host\.env\./.test(text)).toBe(false);
  });
  it('TOOL_VERSION 与 package.json 版本相等(质量登记键的比较对象不漂移)', () => {
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(TOOL_VERSION).toBe(pkg.version);
  });
});

describe('闸后装配:同一份已验证字节(前置 a)', () => {
  const touchedUnderRoot = (log: string[]): string[] =>
    log.filter((l) => l.includes(`${OUT}/corpus`));
  function recordingFs(inner: FsPort, log: string[]): FsPort {
    return new Proxy(inner, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          const first = a[0];
          if (typeof first === 'string') log.push(`${String(k)} ${first}`);
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
  }
  it('闸之后改字节 / 删文件 / 换成 FIFO / 重绑语料根:冻结快照仍逐字节等于已验证字节,根下底层调用为 0', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    const originals = new Map(
      KW5_WHITELIST_V1.map((p) => [p, s.mem.readBytes(`${OUT}/corpus/${p}`)] as const),
    );
    // 闸之后:改一个字节、删一个、换成 FIFO 一个、整棵换成别的内容(重绑)
    s.mem.overwrite(`${OUT}/corpus/README.md`, 'TAMPERED\n');
    s.mem.removeTree(`${OUT}/corpus/docs/deps.md`);
    s.mem.removeTree(`${OUT}/corpus/docs/block-boundaries.md`);
    s.mem.mkfifo(`${OUT}/corpus/docs/block-boundaries.md`);
    s.mem.removeTree(`${OUT}/corpus/rules`);
    s.mem.mkdirp(`${OUT}/corpus/rules`, 0o755);
    s.mem.writeFile(`${OUT}/corpus/rules/evil.md`, 'evil\n');
    // 重绑语料根:整个根被另一棵树取代(新根的 dev:ino 与已验证的根不同)
    const rootBefore = s.mem.identity(`${OUT}/corpus`);
    s.mem.removeTree(`${OUT}/corpus`);
    s.mem.writeFile(`${OUT}/corpus/README.md`, 'rebound root\n');
    s.mem.writeFile(`${OUT}/corpus/evil-root.md`, 'evil\n');
    expect(s.mem.identity(`${OUT}/corpus`)).not.toBe(rootBefore);
    const log: string[] = [];
    const reader = sealedSourceReaderOf(
      { fs: recordingFs(s.mem, log), clock: { now: () => NOW } },
      pass,
      true,
    );
    const snap = await reader.freeze(s.cfg, 0);
    expect(snap.manifest.files.map((f) => f.path).sort()).toEqual(
      KW5_WHITELIST_V1.map((p) => `repo-docs/${p}`).sort(),
    );
    for (const [p, bytes] of originals)
      expect(await snap.readVerified(`repo-docs/${p}`)).toEqual(bytes);
    expect(touchedUnderRoot(log)).toEqual([]);
  });
  it('根身份不变、局部变更(FIFO / 局部改写 / 子树替换)后直接冻结:仍逐字节等于已验证字节,根下底层调用为 0', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    const originals = new Map(
      KW5_WHITELIST_V1.map((p) => [p, s.mem.readBytes(`${OUT}/corpus/${p}`)] as const),
    );
    const rootBefore = s.mem.identity(`${OUT}/corpus`);
    s.mem.overwrite(`${OUT}/corpus/README.md`, 'TAMPERED\n');
    s.mem.removeTree(`${OUT}/corpus/docs/block-boundaries.md`);
    s.mem.mkfifo(`${OUT}/corpus/docs/block-boundaries.md`);
    s.mem.removeTree(`${OUT}/corpus/rules`);
    s.mem.mkdirp(`${OUT}/corpus/rules`, 0o755);
    s.mem.writeFile(`${OUT}/corpus/rules/evil.md`, 'evil\n');
    expect(s.mem.identity(`${OUT}/corpus`)).toBe(rootBefore); // 根没有被重绑:只发生了局部变更
    const log: string[] = [];
    const reader = sealedSourceReaderOf(
      { fs: recordingFs(s.mem, log), clock: { now: () => NOW } },
      pass,
      true,
    );
    const snap = await reader.freeze(s.cfg, 0);
    expect(snap.manifest.files.map((f) => f.path).sort()).toEqual(
      KW5_WHITELIST_V1.map((p) => `repo-docs/${p}`).sort(),
    );
    for (const [p, bytes] of originals)
      expect(await snap.readVerified(`repo-docs/${p}`)).toEqual(bytes);
    expect(touchedUnderRoot(log)).toEqual([]);
  });
  it('路径按组件扫描:整串扫描会误拒真白名单里的长路径,组件扫描不会(快照因此是 13 个文件)', async () => {
    const { s } = await legit();
    const long = 'repo-docs/rules/org/quality-gates-on-changed-code.md';
    expect(createScanner(s.cfg.egress.scan).scan(long).length).toBeGreaterThan(0); // 整串:熵误报
    expect(componentPathScanner(s.cfg.egress.scan).scan(long)).toEqual([]);
    const pass = await s.run('build');
    const reader = sealedSourceReaderOf({ fs: s.mem, clock: { now: () => NOW } }, pass, true);
    const snap = await reader.freeze(s.cfg, 0);
    expect(snap.manifest.files.map((f) => f.path)).toContain(long);
  });
  it('来源标签的锁内文件键 = 封存读取器输出的块路径与摘要:真通过物的每个文件都能签发块记录(§19.16)', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    const reader = sealedSourceReaderOf({ fs: s.mem, clock: { now: () => NOW } }, pass, true);
    const snap = await reader.freeze(s.cfg, 0);
    const prov = provenanceOf(pass, extractPromptCfgOf(s.cfg));
    const rec = (file: string, file_sha256: string) =>
      prov.recordChunk({
        chunk_id: 'c',
        file,
        file_sha256,
        format: 'markdown',
        span: { start: 0, end: 1 },
        text: 'x',
      });
    expect(snap.manifest.files.length).toBe(KW5_WHITELIST_V1.length);
    for (const f of snap.manifest.files)
      expect(rec(f.path, f.frozen_sha256), f.path).not.toBeNull();
    const first = snap.manifest.files[0] as (typeof snap.manifest.files)[number];
    expect(rec(first.path.split('/').slice(1).join('/'), first.frozen_sha256)).toBeNull();
    expect(rec(first.path, sha256Hex('other'))).toBeNull();
  });
  it('冻结结果与锁不精确相等 -> snapshot_mismatch(通过 G7 的白名单文件被 reader 拒收时不得静默少文件)', async () => {
    const { s } = await legit();
    // 自定义词只命中 reader 的逻辑路径(`repo-docs/...`),不命中 G7 看到的相对路径与内容 -> 闸通过,reader 拒收
    s.cfg.egress.scan.custom_terms = ['repo-docs'];
    const pass = await s.run('build');
    const reader = sealedSourceReaderOf({ fs: s.mem, clock: { now: () => NOW } }, pass, true);
    expect(await outcome(reader.freeze(s.cfg, 0))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'snapshot_mismatch' },
    });
  });
  it('freeze 收到指向别处的配置(语料根 / 身份 / 源个数不符)-> snapshot_mismatch,且底层 fs 零调用', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    const log: string[] = [];
    const reader = sealedSourceReaderOf(
      { fs: recordingFs(s.mem, log), clock: { now: () => NOW } },
      pass,
      true,
    );
    const src = s.cfg.sources[0] as ValidatedConfig['sources'][number];
    const bad: ValidatedConfig[] = [
      { ...s.cfg, sources: [{ ...src, root: '/other/corpus' }] },
      { ...s.cfg, sources: [{ ...src, rootIdentity: 'y:2' }] },
      { ...s.cfg, sources: [src, { ...src, id: 'second' }] },
      { ...s.cfg, sources: [] },
    ];
    for (const c of bad)
      expect(await outcome(reader.freeze(c, 0))).toEqual({
        code: 'E_REAL_CORPUS_GATE',
        detail: { reason: 'snapshot_mismatch' },
      });
    expect(log).toEqual([]);
  });
  it('入口只收闸签发的通过物:伪造的对象 -> 拒', async () => {
    const { s } = await legit();
    const fake = { kind: 'build', corpus: { source: s.cfg.sources[0], files: new Map() } };
    expect(() =>
      sealedSourceReaderOf({ fs: s.mem, clock: { now: () => NOW } }, fake as never, true),
    ).toThrow();
    expect(() => outboundScannerOf(fake as never)).toThrow();
    expect(() => outboundPathScannerOf(fake as never)).toThrow();
    expect(() => approveForRealBuild(s.cfg, hostOf(s).host, fake as never)).toThrow();
  });
});

describe('闸后装配:审批范围与出站扫描器', () => {
  it('approveForRealBuild:范围 = pass.purposes × [锁类别];没有 curate 审批也能装配(不要求 curate);curate 仍被拒', async () => {
    const { s, host } = await legit();
    const pass = await s.run('build');
    const calls: string[] = [];
    Object.assign(host, {
      httpTransportFactory: () => (calls.push('transport'), {}),
      httpAdapterFactories: {
        gateway: () => (
          calls.push('adapter'),
          { id: 'x', bound: 'enforced', inputUpperBound: () => 0, call: async () => ({}) }
        ),
      },
    });
    const a = approveForRealBuild(s.cfg, host, pass);
    expect(calls).toEqual(['transport', 'adapter']);
    expect(a.categories).toEqual([pass.corpus.lock.category]);
    const dest = { adapter: 'gateway', endpoint: ENDPOINT, account: 'acct' };
    for (const p of pass.purposes)
      expect(a.gate.check(dest, [...a.categories], p, NOW).ok).toBe(true);
    expect(a.gate.check(dest, [...a.categories], 'curate', NOW).ok).toBe(false);
    expect([...pass.purposes]).not.toContain('curate');
  });
  it('responses + 非回环端点:kw build 的范围(egress gated、不传 allowRemoteResponses)仍拒 responses_remote_blocked;transport / 工厂零构造', async () => {
    const { s, host } = await legit({ protocol: 'responses' });
    const pass = await s.run('build');
    const calls: string[] = [];
    Object.assign(host, {
      httpTransportFactory: () => (calls.push('transport'), {}),
      httpAdapterFactories: { gateway: () => (calls.push('adapter'), {}) },
    });
    expect(() => approveForRealBuild(s.cfg, host, pass)).toThrowError(
      expect.objectContaining({
        code: 'E_CONFIG',
        detail: { path: 'model.protocol', reason: 'responses_remote_blocked' },
      }) as Error,
    );
    expect(calls).toEqual([]);
  });
  it('配置里存在有效的 curate 审批:真装配的发送授权仍拒 curate 与 answer(build);整理器是空序实现,不发请求', async () => {
    const { s } = await legit();
    const base = s.cfg.egress.approvals[0] as ValidatedConfig['egress']['approvals'][number];
    s.cfg.egress.approvals.push({ ...base, id: 'ap-curate', purpose: 'curate' });
    const pass = await s.run('build');
    const e = cliEnv();
    const calls: string[] = [];
    Object.assign(e.host, {
      env: { KW_TEST_ENDPOINT: ENDPOINT, [KEY_VAR]: synthKey },
      httpTransportFactory: () => ({}),
      httpAdapterFactories: {
        gateway: () => ({
          id: 'x',
          bound: 'enforced',
          inputUpperBound: () => 0,
          call: async () => (calls.push('call'), {}),
        }),
      },
    });
    const a = approveForRealBuild(s.cfg, e.host, pass);
    const dest = { adapter: 'gateway', endpoint: ENDPOINT, account: 'acct' };
    const cats = [...a.categories];
    for (const p of ['curate', 'answer'] as const) {
      expect(a.gate.check(dest, cats, p, NOW).ok).toBe(false);
      expect(a.gate.authorize(dest, cats, p, NOW)).toMatchObject({ kind: 'denied' });
    }
    const { deps } = wirePipeline(s.cfg, e.host, a, 'b-1', {
      source: sealedSourceReaderOf(e.host, pass, true),
      outbound: outboundScannerOf(pass),
      provenance: provenanceOf(pass, extractPromptCfgOf(s.cfg)),
      attempt: null, // 本用例只测整理器零出站;attempt 前置见 test/model/attempt-pipeline.test.ts
    });
    expect(await deps.curator.order([{} as never])).toEqual([]);
    expect(deps.denials.curate()).toEqual([]); // 模型整理器在这里会因审批被拒而记一笔 approval
    expect(calls).toEqual([]);
  });
  it('出站扫描策略与审批绑定在通过物上:闸后改调用方配置(放宽扫描 / 删审批)不改变它们', async () => {
    const { s, host } = await legit();
    const pass = await s.run('build');
    s.cfg.egress.scan.custom_terms = ['闸后加的词'];
    s.cfg.egress.scan.builtin = false;
    s.cfg.egress.approvals.length = 0;
    const sc = outboundScannerOf(pass);
    const leaky = syntheticAwsKey();
    expect(sc.scan(`value ${leaky} end`).length).toBeGreaterThan(0); // 通过物里的内置规则仍开
    expect(sc.scan('闸后加的词').length).toBe(0); // 闸后追加的词不在通过物的策略里
    Object.assign(host, {
      httpTransportFactory: () => ({}),
      httpAdapterFactories: {
        gateway: () => ({
          id: 'x',
          bound: 'enforced',
          inputUpperBound: () => 0,
          call: async () => ({}),
        }),
      },
    });
    const a = approveForRealBuild(s.cfg, host, pass);
    const dest = { adapter: 'gateway', endpoint: ENDPOINT, account: 'acct' };
    expect(a.gate.check(dest, [...a.categories], 'extract', NOW).ok).toBe(true);
  });
  it('approveForRealBuild:eval 通过物不能用于 build 装配', async () => {
    const { s, host } = await legit();
    s.sealEval();
    s.seal();
    const evalPass = await s.run('eval');
    expect(() => approveForRealBuild(s.cfg, host, evalPass)).toThrow();
  });
  it('outboundPathScannerOf:取通过物的扫描策略,按组件口径(长路径放行,组件内高熵串与完整路径自定义词仍命中)', async () => {
    const { s } = await legit();
    s.cfg.egress.scan.custom_terms = ['org/secret-plan'];
    const pass = await s.run('build');
    s.cfg.egress.scan.custom_terms = []; // 闸后清空调用方配置不影响通过物
    const sc = outboundPathScannerOf(pass);
    expect(sc.scan('repo-docs/rules/org/quality-gates-on-changed-code.md')).toEqual([]);
    // 纯熵组件(24 个互异字母,运行时生成,不匹配任何内置 / 自定义规则):命中的规则只能是熵规则
    const pureEntropy = Array.from({ length: 24 }, (_, i) => String.fromCharCode(97 + i)).join('');
    const entropyHits = sc.scan(`repo-docs/${pureEntropy}/a.md`);
    expect(entropyHits.length).toBeGreaterThan(0);
    expect(entropyHits.every((h) => h.rule === 'high_entropy')).toBe(true);
    expect(sc.scan('repo-docs/org/secret-plan/a.md').length).toBeGreaterThan(0);
  });
  it('outboundNoEntropyScannerOf:内置 + 自定义规则开、熵关(高熵长路径不命中,密钥形态与自定义正则命中)', async () => {
    const { s } = await legit();
    s.cfg.egress.scan.custom_regex = ['file: repo-docs/org/forbidden'];
    const pass = await s.run('build');
    const sc = outboundNoEntropyScannerOf(pass);
    expect(sc.scan('file: repo-docs/rules/org/quality-gates-on-changed-code.md')).toEqual([]);
    expect(sc.scan(`x ${syntheticAwsKey()} y`).length).toBeGreaterThan(0);
    expect(sc.scan('file: repo-docs/org/forbidden/a.md').length).toBeGreaterThan(0);
    expect(() => outboundNoEntropyScannerOf({ ...pass } as never)).toThrow();
  });
  it('outboundScannerOf:取 cfg.egress.scan,命中合成高熵串 / 不命中普通正文', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    const sc = outboundScannerOf(pass);
    const leaky = syntheticAwsKey(); // 运行时拼装的合成访问键形状
    expect(sc.scan(`value ${leaky} end`).length).toBeGreaterThan(0);
    expect(sc.scan('普通的公开文档正文').length).toBe(0);
  });
});

describe('闸后装配:判定器身份绑定(§19.15 第 7 条)', () => {
  type Spy = { models: unknown[]; calls: string[] };
  const spyHost = (): { host: CliHost; spy: Spy } => {
    const e = cliEnv();
    const spy: Spy = { models: [], calls: [] };
    Object.assign(e.host, {
      env: { KW_TEST_ENDPOINT: ENDPOINT, [KEY_VAR]: synthKey },
      httpTransportFactory: () => (spy.calls.push('transport'), {}),
      httpAdapterFactories: {
        gateway: (o: { models: unknown }) => (
          spy.calls.push('adapter'),
          spy.models.push(o.models),
          { id: 'x', bound: 'enforced', inputUpperBound: () => 0, call: async () => ({}) }
        ),
      },
    });
    return { host: e.host, spy };
  };
  it('对照:与通过物一致的配置装配成功,适配器收到的 models 是通过物的深冻结快照', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    const { host, spy } = spyHost();
    approveForRealBuild(s.cfg, host, pass);
    expect(spy.calls).toEqual(['transport', 'adapter']);
    expect(spy.models[0]).toEqual({ extract: 'm-e', verify: 'm-v', curate: 'm-c' });
    expect(Object.isFrozen(spy.models[0])).toBe(true);
    expect(pass.judge).toMatchObject({ adapter: 'gateway', model: 'm-v' });
  });
  it('质量报告的端点 origin 摘要与通过物里实际发送端点不一致(闸入口签出的组合)-> 装配拒 judge_identity', async () => {
    const { s } = await legit({ origin: 'https://other-origin.invalid' });
    const pass = await s.run('build'); // 场景自带的质量输入与报告彼此一致,闸本身放行
    const { host, spy } = spyHost();
    expect(gateReason(() => approveForRealBuild(s.cfg, host, pass))).toBe('judge_identity');
    expect(spy.calls).toEqual([]);
  });
  it('入口审批同时覆盖同一端点上的另一个账户:过闸后改用它仍拒(account 绑定在通过物上)', async () => {
    const { s } = await legit();
    const base = s.cfg.egress.approvals[0] as ValidatedConfig['egress']['approvals'][number];
    for (const p of ['extract', 'verify', 'answer'] as const)
      s.cfg.egress.approvals.push({ ...base, id: `ap2-${p}`, purpose: p, account: 'acct-2' });
    const pass = await s.run('build');
    expect(pass.account).toBe('acct');
    Object.assign(s.cfg.model, { account: 'acct-2' });
    const { host, spy } = spyHost();
    expect(gateReason(() => approveForRealBuild(s.cfg, host, pass))).toBe('judge_identity');
    expect(spy.calls).toEqual([]);
  });
  it('过闸后改 model.models.verify(或任一模型名 / 协议 / 适配器)-> judge_identity,工厂零调用', async () => {
    const muts: Array<[string, (c: ValidatedConfig) => void]> = [
      ['verify', (c) => void ((c.model.models as Record<string, string>)['verify'] = 'm-other')],
      ['extract', (c) => void ((c.model.models as Record<string, string>)['extract'] = 'm-other')],
      ['protocol', (c) => void Object.assign(c.model, { protocol: 'responses' })],
      ['adapter', (c) => void Object.assign(c.model, { adapter: 'claude-api' })],
      // G6 核过的是 acct 的审批;同一端点上改用另一个账户(即便入口审批同时覆盖了它)也拒
      ['account', (c) => void Object.assign(c.model, { account: 'acct-2' })],
    ];
    for (const [name, mut] of muts) {
      const { s } = await legit();
      const pass = await s.run('build');
      mut(s.cfg);
      const { host, spy } = spyHost();
      expect(
        gateReason(() => approveForRealBuild(s.cfg, host, pass)),
        name,
      ).toBe('judge_identity');
      expect(spy.calls, name).toEqual([]);
    }
  });
  it('装配之后再改调用方的 model.models:适配器已持有的是通过物快照,不随之变化', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    const { host, spy } = spyHost();
    approveForRealBuild(s.cfg, host, pass);
    (s.cfg.model.models as Record<string, string>)['verify'] = 'm-other';
    expect((spy.models[0] as Record<string, string>)['verify']).toBe('m-v');
    expect(s.cfg.model.models).not.toBe(spy.models[0]);
  });
});

describe('闸后装配:源列表在入口固定 + 输出别名', () => {
  it('过闸后、枚举期间追加一个根在覆盖层之外的源:不进入读取,底层 fs 对它零调用,快照仍是已验证的 13 个文件', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    s.mem.writeFile('/other/corpus/evil.md', '# evil\n');
    const log: string[] = [];
    const rec = new Proxy(s.mem as FsPort, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          if (typeof a[0] === 'string') log.push(`${String(k)} ${a[0]}`);
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
    const reader = sealedSourceReaderOf({ fs: rec, clock: { now: () => NOW } }, pass, true);
    const src = s.cfg.sources[0] as ValidatedConfig['sources'][number];
    const c: ValidatedConfig = { ...s.cfg, sources: [src] };
    const p = reader.freeze(c, 0);
    // 第一个源的枚举挂起(封存 fs 的 await)期间,调用方追加另一个类别已允许的源
    c.sources.push({ ...src, id: 'late', root: '/other/corpus', rootIdentity: 'z:9' });
    const snap = await p;
    expect(snap.manifest.files.map((f) => f.path).sort()).toEqual(
      KW5_WHITELIST_V1.map((x) => `repo-docs/${x}`).sort(),
    );
    expect(log.filter((l) => l.includes('/other'))).toEqual([]);
  });
  it('data_dir/staged 预置为指向语料根的符号链接:G3 通过,但封存写入被拒(output_alias),语料根零新增', async () => {
    const { s } = await legit();
    const pass = await s.run('build'); // G3 只比较配置里的两个输出根,不看其下的子目录
    s.mem.symlink(`${OUT}/corpus`, '/data/kw/staged'); // 子目录是预置的链接(与「闸后才出现」同样要拒)
    const before = s.mem.walk(`${OUT}/corpus`).join('\n');
    const reader = sealedSourceReaderOf({ fs: s.mem, clock: { now: () => NOW } }, pass, false);
    expect(await outcome(reader.freeze(s.cfg, 0))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'output_alias' },
    });
    expect(s.mem.walk(`${OUT}/corpus`).join('\n')).toBe(before);
  });
  it('整个构建的 I/O 用 sealedFsOf:data_dir/state 等任意输出子目录预置为指向语料根的链接 -> 写入被拒,语料根零新增', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    s.mem.symlink(`${OUT}/corpus`, '/data/kw/state');
    const before = s.mem.walk(`${OUT}/corpus`).join('\n');
    const fs = sealedFsOf(s.mem, pass);
    expect(
      await outcome(
        fs.open('/data/kw/state/build.lock', 'create_excl', 0o600) as unknown as Promise<unknown>,
      ),
    ).toEqual({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'output_alias' } });
    expect(s.mem.walk(`${OUT}/corpus`).join('\n')).toBe(before);
    expect(() => sealedFsOf(s.mem, { ...pass } as never)).toThrow(); // 只收闸签发的通过物
  });
  it('对照:data_dir/staged 是普通目录时同一非 dry-run 冻结成功(快照写进 data_dir)', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    const reader = sealedSourceReaderOf({ fs: s.mem, clock: { now: () => NOW } }, pass, false);
    const snap = await reader.freeze(s.cfg, 0);
    expect(snap.manifest.files.length).toBe(KW5_WHITELIST_V1.length);
    expect(s.mem.exists('/data/kw/staged')).toBe(true);
  });
});

describe('闸后装配:逐请求授权的类别钉在锁的类别上', () => {
  it('同用途、同目的地、覆盖锁类别与另一类别的审批:另一类别(含改过的 cfg.sources 类别)的 check / authorize 仍拒', async () => {
    const { s } = await legit();
    const base = s.cfg.egress.approvals[0] as ValidatedConfig['egress']['approvals'][number];
    s.cfg.egress.approvals.push({
      ...base,
      id: 'ap-wide',
      purpose: 'extract',
      categories: [...base.categories, 'other-cat'],
    });
    const pass = await s.run('build');
    const e = cliEnv();
    Object.assign(e.host, {
      env: { KW_TEST_ENDPOINT: ENDPOINT, [KEY_VAR]: synthKey },
      httpTransportFactory: () => ({}),
      httpAdapterFactories: {
        gateway: () => ({
          id: 'x',
          bound: 'enforced',
          inputUpperBound: () => 0,
          call: async () => ({}),
        }),
      },
    });
    const a = approveForRealBuild(s.cfg, e.host, pass);
    const dest = { adapter: 'gateway', endpoint: ENDPOINT, account: 'acct' };
    const lock = pass.corpus.lock.category;
    expect(a.gate.check(dest, [lock], 'extract', NOW).ok).toBe(true); // 对照:锁类别照常放行
    expect(a.gate.check(dest, ['other-cat'], 'extract', NOW).ok).toBe(false);
    expect(a.gate.check(dest, [lock, 'other-cat'], 'extract', NOW).ok).toBe(false);
    expect(a.gate.authorize(dest, ['other-cat'], 'extract', NOW)).toMatchObject({ kind: 'denied' });
  });
});

describe('闸后装配:answer 审批存在时 build 仍不授权', () => {
  it('原始 answer 审批确能匹配(对照),真装配的 check 与 authorize 仍拒;purposes 不含 answer', async () => {
    const { s } = await legit();
    const raw = createApprovalGate({ approvals: [...s.cfg.egress.approvals] });
    const dest = { adapter: 'gateway', endpoint: ENDPOINT, account: 'acct' } as const;
    const pass = await s.run('build');
    const cats = [pass.corpus.lock.category];
    // 对照:这条 answer 审批本身有效(目的地、账户、类别、有效期都匹配),缺了它下面的拒绝就不构成证据
    expect(raw.check(dest, cats, 'answer', NOW).ok).toBe(true);
    expect(raw.authorize(dest, cats, 'answer', NOW)).not.toMatchObject({ kind: 'denied' });
    const e = cliEnv();
    Object.assign(e.host, {
      env: { KW_TEST_ENDPOINT: ENDPOINT, [KEY_VAR]: synthKey },
      httpTransportFactory: () => ({}),
      httpAdapterFactories: {
        gateway: () => ({
          id: 'x',
          bound: 'enforced',
          inputUpperBound: () => 0,
          call: async () => ({}),
        }),
      },
    });
    const a = approveForRealBuild(s.cfg, e.host, pass);
    expect(a.gate.check(dest, [...a.categories], 'answer', NOW).ok).toBe(false);
    expect(a.gate.authorize(dest, [...a.categories], 'answer', NOW)).toMatchObject({
      kind: 'denied',
    });
    expect([...pass.purposes]).not.toContain('answer');
  });
});

/** 变异补洞(S5.3 r4):判定器 verify 模型、逐文件摘要、构建 I/O 经封存层。 */
describe('闸后装配:身份 / 摘要 / 构建 I/O 的独立约束', () => {
  const stubFactories = {
    httpTransportFactory: () => ({}),
    httpAdapterFactories: {
      gateway: () => ({
        id: 'x',
        bound: 'enforced',
        inputUpperBound: () => 0,
        call: async () => ({}),
      }),
    },
  };
  it('质量前置核过的 verify 模型与 model.models.verify 不同(其余、含整份 models 都与通过物一致)-> judge_identity', async () => {
    const { s, host } = await legit({ verifyModel: 'm-quality-judged' });
    const pass = await s.run('build');
    Object.assign(host, stubFactories);
    // 整份 models 与通过物里的快照逐项相同,只有「被质量核验的 verify 模型」(pass.judge.model)与配置不同
    expect(pass.judge.model).toBe('m-quality-judged');
    expect(pass.models).toEqual(s.cfg.model.models);
    expect(gateReason(() => approveForRealBuild(s.cfg, host, pass))).toBe('judge_identity');
    // 对照:判定模型与配置一致 -> 装配通过
    const ok = await legit();
    const okPass = await ok.s.run('build');
    Object.assign(ok.host, stubFactories);
    expect(gateReason(() => approveForRealBuild(ok.s.cfg, ok.host, okPass))).toBe('NO_ERROR');
  });
  it('冻结结果的逐文件摘要必须等于锁:调用方配置闸后改成 redact + 命中语料内容的自定义词 -> 路径集合不变但字节被改写 -> snapshot_mismatch', async () => {
    const { s } = await legit();
    const pass = await s.run('build');
    // 闸后:调用方配置改为「脱敏继续」并加一个只出现在文件内容里的词(路径不含它,路径集合与文件个数都不变)
    s.cfg.egress.scan.on_hit = 'redact';
    s.cfg.egress.scan.custom_terms = ['公开语料夹具'];
    const reader = sealedSourceReaderOf({ fs: s.mem, clock: { now: () => NOW } }, pass, true);
    expect(await outcome(reader.freeze(s.cfg, 0))).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'snapshot_mismatch' },
    });
  });
  it('真构建的全部文件 I/O 经封存层:data_dir/ledger 预置为指向语料根的链接 -> 构建以 output_alias 拒,语料字节不变', async () => {
    const { s, host } = await legit();
    const pass = await s.run('build');
    const dataDir = s.cfg.paths.data_dir;
    s.mem.mkdirp(dataDir, 0o700);
    s.mem.symlink(`${OUT}/corpus`, `${dataDir}/ledger`);
    const before = s.mem.walk(`${OUT}/corpus`).join('|');
    const bytesOf = (): string =>
      s.mem
        .walk(`${OUT}/corpus`)
        .map((p) => (p.endsWith('/') ? p : `${p}=${s.mem.readText(`${OUT}/corpus/${p}`)}`))
        .join('|');
    const bytesBefore = bytesOf();
    const err: string[] = [];
    Object.assign(host, stubFactories, {
      stdout: () => undefined,
      stderr: (t: string) => void err.push(t),
    });
    cfgOverride.value = { cfg: s.cfg, configPath: CONFIG_PATH };
    gateOverride.pass = pass;
    try {
      expect(await runCli(['build', '--config', CONFIG_PATH, ...REG_FLAGS], host)).toBe(3);
    } finally {
      gateOverride.pass = undefined;
      cfgOverride.value = undefined;
    }
    expect(err.join('')).toContain('output_alias');
    expect(s.mem.walk(`${OUT}/corpus`).join('|')).toBe(before);
    expect(bytesOf()).toBe(bytesBefore); // 语料文件字节前后相等(不只目录项)
  });
});

// ---------------------------------------------------------------- KW5 W9(CONTRACT §19.26-w9):kw build 真路径的登记
const W9_REG = '/reg-w9';
const W9_RUN = 'run-w9';
const W9_COMMIT = 'c'.repeat(40);
const W9_CMD: Parameters<typeof cmdBuild>[2] = {
  cmd: 'build',
  rebuild: undefined,
  estimate: false,
  writeReport: false,
  runId: undefined,
  registryRoot: undefined,
};
const startPathOf = (run = W9_RUN): string => `${W9_REG}/${run}/start.json`;
const resultPathOf = (run = W9_RUN): string => `${W9_REG}/${run}/result.json`;
/** 把一次调用收成数据(成功 / 失败都是值),不读被抛的值本身。 */
async function settle9(
  p: Promise<unknown>,
): Promise<{ ok: true } | { ok: false; code: string | undefined; reason: unknown }> {
  const r = await Promise.allSettled([p]);
  const x = r[0];
  if (x.status === 'fulfilled') return { ok: true };
  const e = x.reason as { code?: string; detail?: { reason?: unknown } };
  return { ok: false, code: e?.code, reason: e?.detail?.reason };
}

/**
 * 真路径世界:合法的真配置 + 离线通过物 + 已建好的登记根;适配器是计数桩(调用即抛,从不外发)。
 * 宿主桩刻意没有 proc / scheduler:管线装配在**登记之后**抛 TypeError,终态落 failed(同时覆盖「装配抛错也登记终态」),不进入真构建。
 */
async function w9World(over: { protocol?: 'responses'; prep?: (s: Scenario) => void } = {}) {
  wireSpy.calls.length = 0;
  const { s } = await legit(over);
  if (over.prep !== undefined) {
    over.prep(s);
    s.seal();
  }
  const pass = await s.run('build');
  s.mem.mkdirp(W9_REG, 0o700);
  s.mem.mkdirp(s.cfg.paths.data_dir, 0o700);
  const { host, reads } = hostOf(s, { KW_TOOL_COMMIT_SHA: W9_COMMIT });
  // hostOf 默认带 proc(生产额度端口按需构造账本用);本世界要求没有 proc(见上),显式去掉
  Object.assign(host, { proc: undefined });
  const t = { factories: 0, adapterCalls: 0 };
  const err: string[] = [];
  Object.assign(host, {
    stdout: () => undefined,
    stderr: (x: string) => void err.push(x),
    httpTransportFactory: () => ({}),
    httpAdapterFactories: {
      gateway: () => (
        t.factories++,
        {
          id: 'x',
          bound: 'enforced',
          inputUpperBound: () => 0,
          call: async () => {
            t.adapterCalls++;
            throw new Error('stub');
          },
        }
      ),
    },
  });
  const run = (
    verifyRoot: (root: string) => Promise<void> = () => Promise.resolve(),
    run_id = W9_RUN,
    rebuild?: string,
  ): Promise<number> =>
    cmdBuild(host, s.cfg, { ...W9_CMD, rebuild }, true, pass, {
      flags: { run_id, registry_root: W9_REG },
      verifyRoot,
    });
  return { s, pass, host, reads, t, err, run };
}

describe('KW5 W9:kw build 真路径的登记、build_id 与额度绑定', () => {
  it('登记先于运行:start 记 build 键集的全部事实(额度 / 计划 / 确认摘要 / 语料锁与提交 / 提示版本 / 工具提交),result 的 start 链接一致;终态与是否成功一致', async () => {
    const w = await w9World();
    const r = await settle9(w.run());
    expect(w.s.mem.exists(startPathOf())).toBe(true);
    const startBytes = w.s.mem.readBytes(startPathOf());
    const start = parseStart(startBytes);
    expect(start.kind).toBe('build');
    expect(start.run_id).toBe(W9_RUN);
    expect(start.run_location).toBe('local');
    expect(start.budget_confirmation_ref).toEqual({
      quota_id: w.pass.budget.quota_id,
      plan_sha256: w.pass.budget.plan_sha256,
      confirmation_sha256: w.s.pins.budget_confirmation,
    });
    expect(start).toMatchObject({
      corpus_lock_sha256: w.pass.corpus.lockSha256,
      corpus_commit_sha: w.pass.grant.commit_sha,
      eval_lock_sha256: null,
      tool_commit_sha: W9_COMMIT,
      model: 'm-e',
      adapter: w.pass.judge.adapter,
      wire_version: w.pass.judge.wire_version,
      endpoint_origin_sha256: w.pass.judge.endpoint_origin_sha256,
    });
    expect(start.prompt_versions).toEqual({ extract: 'kw-extract-3', judge: 'kw_verify_v1' });
    expect({ ...start.gates }).toEqual({ ...BUILD_GATES });
    // 终态一定登记:宿主桩没有 proc,装配在登记之后抛错 -> 终态 failed(不留失联 attempt),原错误上抛
    expect(r.ok).toBe(false);
    expect(w.s.mem.exists(resultPathOf())).toBe(true);
    const res = parseResult(w.s.mem.readBytes(resultPathOf()), { kind: 'build', run_id: W9_RUN });
    expect(res.start_sha256).toBe(sha256Hex(startBytes));
    expect(res.terminal).toBe('failed');
    expect(res.tokens_charged).toBe(0);
    expect(res.outcome).toEqual({ published: false, failed_ratio_ok: false });
  });
  it('装配实参:build_id = q<额度身份>-<run_id>(取代 b<时间>-<nonce>);attempt 绑定同一 run_id 与登记库能力;额度 = 确认额度', async () => {
    const w = await w9World();
    await settle9(w.run());
    expect(wireSpy.calls).toHaveLength(1);
    const a = wireSpy.calls[0] as unknown[];
    expect(a[3]).toBe(`q${w.pass.budget.quota_id}-${W9_RUN}`);
    const real = a[4] as {
      attempt: { run_id: string; attempt: { run_id: string; kind: string }; quota: unknown };
    };
    expect(real.attempt.run_id).toBe(W9_RUN);
    expect(real.attempt.attempt).toMatchObject({ run_id: W9_RUN, kind: 'build' });
    expect(real.attempt.quota).toEqual({
      id: w.pass.budget.quota_id,
      maxTokens: w.pass.budget.cap_tokens,
    });
    expect(w.pass.budget.cap_tokens).toBe(BUILD_MAX);
  });
  it('登记根核验器拒:E_REGISTRY{root},零装配(wirePipeline 未调用)、零适配器请求、没有 start / run 目录', async () => {
    const w = await w9World();
    const r = await settle9(w.run(() => Promise.reject(new Error('no'))));
    expect(r).toEqual({ ok: false, code: 'E_REGISTRY', reason: 'root' });
    expect(wireSpy.calls).toHaveLength(0);
    expect(w.t.adapterCalls).toBe(0);
    expect(w.s.mem.exists(startPathOf())).toBe(false);
    expect(w.s.mem.exists(`${W9_REG}/${W9_RUN}`)).toBe(false);
  });
  it('登记落盘失败(写登记根下的任一路径):E_REGISTRY{start_io},零装配、零请求、没有 result', async () => {
    const w = await w9World();
    const inner = w.s.mem;
    const failing = new Proxy(inner, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          const writes =
            k === 'mkdir' || k === 'link' || k === 'rename' || (k === 'open' && a[1] !== 'read');
          if (writes && String(a[0]).startsWith(W9_REG)) return Promise.reject(new Error('io'));
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
    w.host.fs = failing;
    const r = await settle9(w.run());
    expect(r).toEqual({ ok: false, code: 'E_REGISTRY', reason: 'start_io' });
    expect(wireSpy.calls).toHaveLength(0);
    expect(w.t.adapterCalls).toBe(0);
    expect(inner.exists(startPathOf())).toBe(false);
    expect(inner.exists(resultPathOf())).toBe(false);
  });
  it('同 run_id 第二次:E_REGISTRY{run_id_reused},在登记之前:不再装配、不再请求、start 字节不变', async () => {
    const w = await w9World();
    await settle9(w.run());
    // 先断言第一次已登记(start 已落盘),再取字节:第一次被拒时以断言失败呈现,不让读文件的错误原样冒出
    expect(w.s.mem.exists(startPathOf())).toBe(true);
    const bytes = Buffer.from(w.s.mem.readBytes(startPathOf()));
    const calls = w.t.adapterCalls;
    const wired = wireSpy.calls.length;
    expect(wired).toBe(1);
    const r = await settle9(w.run());
    expect(r).toEqual({ ok: false, code: 'E_REGISTRY', reason: 'run_id_reused' });
    expect(wireSpy.calls).toHaveLength(wired);
    expect(w.t.adapterCalls).toBe(calls);
    expect(Buffer.from(w.s.mem.readBytes(startPathOf())).equals(bytes)).toBe(true);
  });
  it('成对核对:真通过物不带登记输入 / 登记输入不带通过物 -> 拒,零适配器工厂', async () => {
    const w = await w9World();
    const noReal = await settle9(cmdBuild(w.host, w.s.cfg, W9_CMD, true, w.pass));
    expect(noReal).toEqual({ ok: false, code: 'E_REAL_CORPUS_GATE', reason: 'attempt_wiring' });
    const noPass = await settle9(
      cmdBuild(w.host, w.s.cfg, W9_CMD, true, undefined, {
        flags: { run_id: W9_RUN, registry_root: W9_REG },
        verifyRoot: () => Promise.resolve(),
      }),
    );
    expect(noPass).toEqual({ ok: false, code: 'E_REAL_CORPUS_GATE', reason: 'attempt_wiring' });
    expect(w.t.factories).toBe(0);
    expect(wireSpy.calls).toHaveLength(0);
    expect(w.s.mem.exists(startPathOf())).toBe(false);
  });
  it('工具提交变量缺失 / 形状错:在登记之前拒(E_CONFIG),零 start、零装配', async () => {
    for (const bad of [undefined, 'XYZ', 'C'.repeat(40)]) {
      const w = await w9World();
      const h = hostOf(w.s, { KW_TOOL_COMMIT_SHA: bad });
      Object.assign(h.host, {
        stdout: () => undefined,
        stderr: () => undefined,
        httpTransportFactory: () => ({}),
        httpAdapterFactories: { gateway: w.host.httpAdapterFactories?.gateway },
      });
      const r = await settle9(
        cmdBuild(h.host, w.s.cfg, W9_CMD, true, w.pass, {
          flags: { run_id: W9_RUN, registry_root: W9_REG },
          verifyRoot: () => Promise.resolve(),
        }),
      );
      expect(r, String(bad)).toEqual({ ok: false, code: 'E_CONFIG', reason: 'bad_value' });
      expect(w.s.mem.exists(startPathOf()), String(bad)).toBe(false);
      expect(wireSpy.calls, String(bad)).toHaveLength(0);
    }
  });
});

describe('KW5-CUR(§24 第 5 条):验收记录约束将要使用的封存口径', () => {
  const setCurrency = (s: Scenario, currency: 'explicit' | 'stated'): void =>
    void Object.assign(s.cfg.sources[0] as object, { currency });
  const pinFor = (currency: 'explicit' | 'stated'): string =>
    sourcesCurrencySha256([{ id: 'repo-docs', format: 'markdown', currency }]);
  const world = (
    cfg: 'explicit' | 'stated',
    pin?: 'explicit' | 'stated',
  ): ReturnType<typeof w9World> =>
    w9World({
      prep: (s) => {
        setCurrency(s, cfg);
        s.over.acceptance = pin === undefined ? {} : { sources_currency_sha256: pinFor(pin) };
      },
    });
  const REFUSED = { ok: false, code: 'E_REAL_CORPUS_GATE', reason: 'sources_currency' };
  type W9 = Awaited<ReturnType<typeof w9World>>;
  const expectUntouched = (w: W9, name: string): void => {
    expect(w.s.mem.exists(`${W9_REG}/${W9_RUN}`), name).toBe(false);
    expect(wireSpy.calls, name).toHaveLength(0);
    expect(w.t.adapterCalls, name).toBe(0);
  };
  afterEach(() => {
    runSpy.stop = false;
    runSpy.opts.length = 0;
  });

  it('普通构建:stated 缺键 / 不符、explicit 而记录带 stated 的摘要 -> 登记之前拒,零登记、零装配、零请求', async () => {
    const rows: Array<['explicit' | 'stated', 'explicit' | 'stated' | undefined]> = [
      ['stated', undefined],
      ['stated', 'explicit'],
      ['explicit', 'stated'],
    ];
    for (const [cfg, pin] of rows) {
      const w = await world(cfg, pin);
      const r = await settle9(w.run());
      expect(r, `${cfg}/${pin}`).toEqual(REFUSED);
      expectUntouched(w, `${cfg}/${pin}`);
    }
  });
  it('普通构建:stated 且相符、explicit 且相符、explicit 缺键 -> 越过核对并登记', async () => {
    const rows: Array<['explicit' | 'stated', 'explicit' | 'stated' | undefined]> = [
      ['stated', 'stated'],
      ['explicit', 'explicit'],
      ['explicit', undefined],
    ];
    for (const [cfg, pin] of rows) {
      const w = await world(cfg, pin);
      await settle9(w.run());
      expect(w.s.mem.exists(startPathOf()), `${cfg}/${pin}`).toBe(true);
    }
  });
  it('核的是通过物里的来源:过闸后把调用方配置改回 explicit 仍拒', async () => {
    const w = await world('stated');
    setCurrency(w.s, 'explicit');
    expect(await settle9(w.run())).toEqual(REFUSED);
    expectUntouched(w, 'mutated');
  });

  /** 用另一份通过物把同一语料按给定口径封存一次,返回快照 id;不影响 `w.pass`。 */
  async function sealAs(w: W9, currency: 'explicit' | 'stated'): Promise<string> {
    const keep = (w.s.cfg.sources[0] as { currency?: 'explicit' | 'stated' }).currency;
    setCurrency(w.s, currency);
    const pass = await w.s.run('build');
    const snap = await sealedSourceReaderOf(w.host, pass, false).freeze(w.s.cfg, 1);
    setCurrency(w.s, keep ?? 'explicit');
    expect(snap.manifest.kw_contract).toBe(currency === 'stated' ? 4 : 3);
    return snap.manifest.snapshot_id;
  }
  const rebuildOf = (w: W9, id: string) => settle9(w.run(() => Promise.resolve(), W9_RUN, id));

  it('--rebuild 核快照清单而不是当前配置:封存为 stated 而记录缺键 -> 拒;记录与封存相符 -> 登记(当前配置是 explicit)', async () => {
    const missing = await world('explicit');
    expect(await rebuildOf(missing, await sealAs(missing, 'stated'))).toEqual(REFUSED);
    expectUntouched(missing, 'missing');
    const match = await world('explicit', 'stated');
    await rebuildOf(match, await sealAs(match, 'stated'));
    expect(match.s.mem.exists(startPathOf())).toBe(true);
  });
  it('--rebuild:封存为 explicit 而记录带 stated 的摘要 -> 拒,即使当前配置与记录相符', async () => {
    const w = await world('stated', 'stated');
    expect(await rebuildOf(w, await sealAs(w, 'explicit'))).toEqual(REFUSED);
    expectUntouched(w, 'explicit snapshot');
  });
  it('--rebuild 的 id 形状错 -> 登记之前 E_CONFIG{snapshot_id},记录与封存相符也一样', async () => {
    const w = await world('explicit', 'stated');
    await sealAs(w, 'stated');
    expect(await rebuildOf(w, '../../x')).toEqual({
      ok: false,
      code: 'E_CONFIG',
      reason: 'snapshot_id',
    });
    expectUntouched(w, 'bad id');
  });
  it('流水线拿到同一核对:传给 runBuild 的 assertSealed 按记录判清单', async () => {
    const w = await world('explicit');
    const full = hostOf(w.s);
    Object.assign(w.host, {
      proc: full.host.proc,
      scheduler: { after: () => () => undefined, sleep: () => Promise.resolve() },
    });
    runSpy.stop = true;
    await settle9(w.run());
    expect(runSpy.opts).toHaveLength(1);
    const o = runSpy.opts[0] as { assertSealed?: (m: unknown) => void };
    expect(typeof o.assertSealed).toBe('function');
    const m = (currency?: 'stated') => ({
      sources: [{ id: 'repo-docs', format: 'markdown', ...(currency ? { currency } : {}) }],
    });
    expect(gateReason(() => o.assertSealed?.(m('stated')))).toBe('sources_currency');
    expect(gateReason(() => o.assertSealed?.(m()))).toBe('NO_ERROR');
  });
  it('只收闸签发的通过物;登记前的核对先认通过物,不先读来源、不先打开快照', async () => {
    expect(gateReason(() => sealedCurrencyGuardOf({} as never)({ sources: [] } as never))).toBe(
      'pass',
    );
    for (const rebuild of [undefined, `s-${'0'.repeat(12)}`])
      expect(
        await assertCurrencyApproved({} as never, {} as never, {} as never, rebuild).then(
          () => 'RESOLVED',
          (e: unknown) => (isKwError(e) ? `${e.code}:${String(e.detail['reason'])}` : 'OTHER'),
        ),
      ).toBe('E_REAL_CORPUS_GATE:pass');
  });
});

describe('KW5 W9:Q3 闸(responses + 非回环)对 kw build 的条件解除', () => {
  it('受闸入口 approveForRegisteredBuild 放行并按审批装配;旧入口 approveForRealBuild 对同一通过物仍拒 responses_remote_blocked(零工厂)', async () => {
    const { s, host } = await legit({ protocol: 'responses' });
    const pass = await s.run('build');
    const calls: string[] = [];
    Object.assign(host, {
      httpTransportFactory: () => (calls.push('transport'), {}),
      httpAdapterFactories: {
        gateway: () => (
          calls.push('adapter'),
          { id: 'x', bound: 'enforced', inputUpperBound: () => 0, call: async () => ({}) }
        ),
      },
    });
    // 旧入口先试:拒绝且零构造
    expect(gateReasonOf(() => approveForRealBuild(s.cfg, host, pass))).toBe(
      'responses_remote_blocked',
    );
    expect(calls).toEqual([]);
    // 受闸入口:放行,构造一次
    // 先显式断言「应放行」:被拒时以断言失败呈现(而不是抛出的 KwError)
    let a!: ReturnType<typeof approveForRegisteredBuild>;
    expect(
      gateReasonOf(() => {
        a = approveForRegisteredBuild(s.cfg, host, pass);
      }),
    ).toBe('NO_ERROR');
    expect(calls).toEqual(['transport', 'adapter']);
    // 发送侧同口径放行(不是空端点):目的地仍钉死在通过物的端点
    const dest = a.resolveDestination().endpoint;
    expect(dest).not.toBe('');
    expect(dest).toBe(a.dest.endpoint);
    expect((splitEndpoint(dest) as { origin: string }).origin).toBe(
      (splitEndpoint(pass.endpoint) as { origin: string }).origin,
    );
    expect(a.categories).toEqual([pass.corpus.lock.category]);
  });
  it('受闸入口仍核通过物品牌(伪造 -> 拒);正常通过物照常装配', async () => {
    const { s, host } = await legit();
    const pass = await s.run('build');
    Object.assign(host, {
      httpTransportFactory: () => ({}),
      httpAdapterFactories: { gateway: () => ({}) },
    });
    const fake = { kind: 'build', corpus: { source: s.cfg.sources[0], files: new Map() } };
    expect(gateReasonOf(() => approveForRegisteredBuild(s.cfg, host, fake as never))).toBe('pass');
    expect(() => approveForRegisteredBuild(s.cfg, host, pass)).not.toThrow();
  });
});

/** `E_CONFIG{model.protocol,...}` 与 `E_REAL_CORPUS_GATE{reason}` 的原因取值。 */
function gateReasonOf(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    const x = e as { detail?: Record<string, unknown> };
    return String(x.detail?.['reason']);
  }
  return 'NO_ERROR';
}

describe('KW5 W9:runCli 的 build 真路径旗标', () => {
  const rows: Array<[string, string[], string, string]> = [
    ['缺 --run-id', ['--registry-root', W9_REG], 'build_args_missing', '--run-id'],
    ['缺 --registry-root', ['--run-id', W9_RUN], 'build_args_missing', '--registry-root'],
    ['两个都缺', [], 'build_args_missing', '--run-id'],
    [
      'run_id 形状错',
      ['--run-id', 'Bad_ID', '--registry-root', W9_REG],
      'build_args_invalid',
      '--run-id',
    ],
    [
      '登记根相对路径',
      ['--run-id', W9_RUN, '--registry-root', 'reg'],
      'build_args_invalid',
      '--registry-root',
    ],
  ];
  it.each(rows)(
    '%s -> E_REFUSED(退出码 3):任何环境变量读取次数为 0(pin / 端点 / key 都没碰)、零写入、零工厂',
    async (_n, flags, reason, flag) => {
      const { s, host, reads } = await legit();
      const out: string[] = [];
      const err: string[] = [];
      const factories: string[] = [];
      const spy = (n: string) => (): never => {
        factories.push(n);
        throw new Error(`factory called: ${n}`);
      };
      Object.assign(host, {
        stdout: (t: string) => void out.push(t),
        stderr: (t: string) => void err.push(t),
        httpTransportFactory: spy('transport'),
        httpAdapterFactories: { gateway: spy('gateway'), 'claude-api': spy('claude-api') },
      });
      const before = s.mem.walk('/').join('\n');
      cfgOverride.value = { cfg: s.cfg, configPath: CONFIG_PATH };
      let code: number;
      try {
        code = await runCli(['build', '--config', CONFIG_PATH, ...flags], host);
      } finally {
        cfgOverride.value = undefined;
      }
      expect(code).toBe(3);
      expect(err.join('')).toContain('E_REFUSED');
      expect(err.join('')).toContain(reason);
      expect(err.join('')).toContain(flag);
      expect(out).toEqual([]);
      expect(reads).toEqual([]);
      expect(factories).toEqual([]);
      expect(s.mem.walk('/').join('\n')).toBe(before);
    },
  );
  it('旗标齐全且合法:通过旗标校验后才读带外摘要(env 读取开始),生产预算端口按额度核对(场景确认的计划摘要不符):退出码 3、plan_changed,登记根下零写入', async () => {
    const { s, host, reads } = await legit();
    s.mem.mkdirp(W9_REG, 0o700);
    const err: string[] = [];
    Object.assign(host, { stdout: () => undefined, stderr: (t: string) => void err.push(t) });
    const before = s.mem.walk('/').join('\n');
    cfgOverride.value = { cfg: s.cfg, configPath: CONFIG_PATH };
    try {
      expect(await runCli(['build', '--config', CONFIG_PATH, ...REG_FLAGS], host)).toBe(3);
    } finally {
      cfgOverride.value = undefined;
    }
    expect(err.join('')).toBe('error: E_REAL_BUDGET_UNCONFIRMED {"part":"plan_changed"}\n');
    expect(reads).toContain('KW_REAL_PIN_LOCK');
    expect(s.mem.walk('/').join('\n')).toBe(before);
    expect(s.mem.exists(`${W9_REG}/${W9_RUN}`)).toBe(false);
  });
});

describe('KW5-X(§29):主体声明经验收记录与判定质量报告两道约束', () => {
  type Subject = { type: string; key: string };
  const CRANE: Subject = { type: 'repo', key: 'Paper Crane' };
  const BOAT: Subject = { type: 'repo', key: 'Paper Boat' };
  const declare = (s: Scenario, subject: Subject | undefined): void => {
    const src = s.cfg.sources[0] as { subject?: Subject };
    if (subject === undefined) delete src.subject;
    else src.subject = subject;
  };
  const pinFor = (subject?: Subject): string =>
    sourcesCurrencySha256([
      { id: 'repo-docs', format: 'markdown', ...(subject === undefined ? {} : { subject }) },
    ]);
  const V2 = 'kw verify v2';
  /** 主体版提示词的冻结与报告(生产由 `qualityInputsOf` 给,最后两条用例走真入口)。 */
  const withSubjectQuality = (s: Scenario): void => {
    s.quality = { ...s.quality, freeze: { ...s.quality.freeze, judge_prompt_version: V2 } };
    const rc = s.cfg.egress.real_corpus as { judge_quality_report: { prompt_version: string } };
    rc.judge_quality_report.prompt_version = V2;
    const { tool_version: _t, ...identity } = s.quality.identity;
    void _t;
    s.writeQuality({
      ...identity,
      pairs_sha256: s.quality.freeze.pairs_sha256,
      prompt_version: V2,
      thresholds: s.quality.freeze.thresholds,
      ...s.quality.counts,
      missed: 0,
      false_rejected: 0,
      recall: 1,
      false_reject: 0,
      verdict: 'PASS',
    });
  };
  /** 声明了主体的场景,质量材料同步换成主体版。 */
  const world = (subject?: Subject, pin?: string): ReturnType<typeof w9World> =>
    w9World({
      prep: (s) => {
        declare(s, subject);
        if (subject !== undefined) withSubjectQuality(s);
        s.over.acceptance = pin === undefined ? {} : { sources_currency_sha256: pin };
      },
    });
  const REFUSED = { ok: false, code: 'E_REAL_CORPUS_GATE', reason: 'sources_currency' };
  const untouched = (w: Awaited<ReturnType<typeof w9World>>, name: string): void => {
    expect(w.s.mem.exists(`${W9_REG}/${W9_RUN}`), name).toBe(false);
    expect(wireSpy.calls, name).toHaveLength(0);
    expect(w.t.adapterCalls, name).toBe(0);
  };

  it('声明了而记录缺键、记录批的是另一个主体、记录批的是没有声明 -> 登记之前拒,零请求', async () => {
    const rows: Array<[string, Subject | undefined, string | undefined]> = [
      ['缺键', CRANE, undefined],
      ['另一个主体', CRANE, pinFor(BOAT)],
      ['批的是没有声明', CRANE, pinFor()],
      ['批了声明而配置没有', undefined, pinFor(CRANE)],
    ];
    for (const [name, subject, pin] of rows) {
      const w = await world(subject, pin);
      expect(await settle9(w.run()), name).toEqual(REFUSED);
      untouched(w, name);
    }
  });
  it('相符 -> 登记,登记里是带主体声明的两个提示词版本;没有声明的登记仍是原版本', async () => {
    for (const [subject, versions] of [
      [CRANE, { extract: 'kw-extract-4', judge: 'kw_verify_v2' }],
      [undefined, { extract: 'kw-extract-3', judge: 'kw_verify_v1' }],
    ] as const) {
      const w = await world(subject, pinFor(subject));
      await settle9(w.run());
      expect(parseStart(w.s.mem.readBytes(startPathOf())).prompt_versions).toEqual(versions);
    }
  });
  it('声明了主体,质量材料却整套是没有声明的那一版 -> 拒,即使彼此自洽', async () => {
    const { s } = await legit();
    declare(s, CRANE);
    s.over.acceptance = { sources_currency_sha256: pinFor(CRANE) };
    s.seal();
    expect(await outcome(s.run())).toEqual({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'judge_quality_missing', part: 'prompt_version' },
    });
  });
  it('核的是通过物里的声明:过闸后从调用方配置里删掉仍拒;换成别的主体不影响封存', async () => {
    const w = await world(CRANE);
    declare(w.s, undefined);
    expect(await settle9(w.run())).toEqual(REFUSED);
    untouched(w, 'removed');
    const x = await world(CRANE, pinFor(CRANE));
    declare(x.s, BOAT);
    const snap = await sealedSourceReaderOf(x.host, x.pass, true).freeze(x.s.cfg, 1);
    expect(snap.manifest.kw_contract).toBe(5);
    expect(snap.manifest.sources[0]?.subject).toEqual(CRANE);
  });
  it('来源标签实例:提示词视图与通过物一边有声明一边没有 -> 拒', async () => {
    const { pass, s } = await world(CRANE, pinFor(CRANE));
    expect(gateReason(() => provenanceOf(pass, extractPromptCfgOf(s.cfg)))).toBe('NO_ERROR');
    declare(s, undefined);
    expect(gateReason(() => provenanceOf(pass, extractPromptCfgOf(s.cfg)))).toBe(
      'sources_currency',
    );
  });
  it('--rebuild:封存的声明与当前配置不同 -> 登记之前拒,即使记录与封存相符', async () => {
    const w = await world(CRANE, pinFor(CRANE));
    const snap = await sealedSourceReaderOf(w.host, w.pass, false).freeze(w.s.cfg, 1);
    declare(w.s, BOAT);
    const r = await settle9(w.run(() => Promise.resolve(), W9_RUN, snap.manifest.snapshot_id));
    expect(r).toEqual({ ok: false, code: 'E_CONFIG', reason: 'subject_drift' });
    untouched(w, 'drift');
  });
  it('选完对集之后配置才补上或删掉声明:闸按自己的快照再核,拒', async () => {
    const DENIED = {
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'judge_quality_missing', part: 'prompt_version' },
    };
    const late = async (before: Subject | undefined, after: Subject | undefined) => {
      const { s } = await legit();
      for (const [rel, b] of readExamples(join(EXAMPLES_DIR, 'judge-quality-subject')))
        s.mem.writeFile(`${FX}/judge-quality-subject/${rel}`, b);
      declare(s, before);
      s.over.acceptance = { sources_currency_sha256: pinFor(after) };
      s.seal();
      const { host } = hostOf(s);
      // 入口同步取完「有没有声明」就让出;这里在它等读对集时改写调用方的配置
      const p = outcome(assembleRealBuild(host, s.cfg, CONFIG_PATH, () => 0));
      declare(s, after);
      return p;
    };
    expect(await late(undefined, CRANE)).toEqual(DENIED);
    expect(await late(CRANE, undefined)).toEqual(DENIED);
  });
  it('原版本的质量报告不能放行声明了主体的真构建;换成主体对集的报告后越过质量闸', async () => {
    const { s } = await legit();
    for (const [rel, b] of readExamples(join(EXAMPLES_DIR, 'judge-quality-subject')))
      s.mem.writeFile(`${FX}/judge-quality-subject/${rel}`, b);
    declare(s, CRANE);
    s.over.acceptance = { sources_currency_sha256: pinFor(CRANE) };
    s.seal();
    const { host } = hostOf(s); // 带外摘要在这里取,要在重新封存之后
    const gate = () => outcome(assembleRealBuild(host, s.cfg, CONFIG_PATH, () => 0));
    expect(await gate()).toMatchObject({
      code: 'E_REAL_CORPUS_GATE',
      detail: { reason: 'judge_quality_missing' },
    });
    const { freeze } = await loadFrozenPairs(host, true);
    expect(freeze.judge_prompt_version).toBe('kw verify v2');
    const rc = s.cfg.egress.real_corpus as { judge_quality_report: { prompt_version: string } };
    rc.judge_quality_report.prompt_version = freeze.judge_prompt_version;
    s.writeQuality({
      ...s.quality.identity,
      tool_version: undefined,
      pairs_sha256: freeze.pairs_sha256,
      prompt_version: freeze.judge_prompt_version,
      thresholds: freeze.thresholds,
      ...s.quality.counts,
      missed: 0,
      false_rejected: 0,
      recall: 1,
      false_reject: 0,
      verdict: 'PASS',
    });
    expect(await gate()).toMatchObject({ code: 'E_REAL_BUDGET_UNCONFIRMED' });
  });
});
