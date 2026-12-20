import { describe, expect, it } from 'vitest';
import { quotaOfBuildId, realBuildId } from '../../src/budget/quota-id.js';
import { createFileLedger } from '../../src/budget/ledger.js';
import { verifyBatchBudget } from '../../src/cli/batch-budget-verify.js';
import { approveForSyntheticBatch, guardOf, storeEnv } from '../../src/cli/compose.js';
import {
  assembleSyntheticBatch,
  assembleSyntheticBatchWith,
  productionBatchCredentialReady,
  productionBatchPortsOf,
} from '../../src/cli/synthetic-gate.js';
import type { SyntheticGateDeps } from '../../src/cli/synthetic-gate.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { readOnlyFsOf } from '../../src/fs/read-only.js';
import { KwError } from '../../src/ports/errors.js';
import { denyAllBatchBudgetPort } from '../../src/realcorpus/batch-budget.js';
import type { BatchBudgetPort } from '../../src/realcorpus/batch-budget.js';
import { utf8 } from '../../src/util/hash.js';
import { holds } from '../helpers/prop.js';
import fc from 'fast-check';
import { CONFIG } from '../helpers/cli-env.js';
import {
  ACC,
  BUD,
  COMMIT,
  EP,
  KEY_ENV_NAME,
  REG,
  syntheticWorld,
} from '../helpers/synthetic-world.js';
import type { SyntheticWorld } from '../helpers/synthetic-world.js';

/**
 * KW5 W6(CONTRACT §19.26-w6):合成批受闸入口 `assembleSyntheticBatchWith`。离线:内存文件系统、桩传输(按请求体回 oracle)、example.invalid 端点。
 * 覆盖:顺序与「前缀零」(失败点之后的写入 / 工厂 / 传输 / 密钥读取恒为 0)、预检、登记 start -> 结果顺序、额度归属、终态映射、生产恒拒与换线位置。
 */

/** 只看错误形态:`CODE:part|reason|which`;非 KwError 原样标出。 */
async function outcome(p: Promise<unknown>): Promise<string> {
  const [s] = await Promise.allSettled([p]);
  if (s.status === 'fulfilled') return 'OK';
  const e = s.reason as unknown;
  if (!(e instanceof KwError)) return `NON_KW:${String(e)}`;
  const d = e.detail as Record<string, unknown>;
  const which = d['which'] === undefined ? '' : `/${String(d['which'])}`;
  return `${e.code}:${String(d['part'] ?? d['reason'] ?? d['path'])}${which}`;
}
/** 受闸入口应当跑完(终态可以是失败):抛出时以断言失败呈现,而不是原始异常冒出。 */
async function done<T>(p: Promise<T>): Promise<T> {
  const [s] = await Promise.allSettled([p]);
  expect(s.status).toBe('fulfilled');
  if (s.status !== 'fulfilled') throw new Error('unreachable');
  return s.value;
}
const keyRead = (w: SyntheticWorld): boolean => w.gets.includes(KEY_ENV_NAME);
const ledgerDirMade = (w: SyntheticWorld): boolean => {
  try {
    w.cli.mem.list(`${w.cfg.paths.data_dir}/ledger`);
    return true;
  } catch {
    return false;
  }
};
/** 失败点之后的一切都为零:传输 / 工厂 / 登记目录 / 账本行 / 密钥读取。 */
function expectNothingAfter(
  w: SyntheticWorld,
  o: { dirs?: boolean; keyReadOnce?: boolean } = {},
): void {
  expect(w.counts).toEqual({ transports: 0, factories: 0 });
  expect(w.posts.n).toBe(0);
  expect(w.regDirs()).toEqual([]);
  expect(w.ledgerRows()).toEqual([]);
  // 凭据检查(第 7 步)自己会读一次密钥变量;其余步骤一律不读
  if (o.keyReadOnce === true) expect(w.gets.filter((g) => g === KEY_ENV_NAME)).toHaveLength(1);
  else expect(keyRead(w)).toBe(false);
  if (o.dirs !== true) expect(ledgerDirMade(w)).toBe(false);
}
const probePins = (w: SyntheticWorld): { acceptance: string; budget: string } => ({
  acceptance: w.base['KW_SYNTH_PIN_ACCEPTANCE'] as string,
  budget: w.base['KW_SYNTH_PIN_BUDGET'] as string,
});
/** 生产取值(真额度端口 + 真凭据检查);登记根核验器由世界桩(生产的子进程核验器另有覆盖,需要宿主的登记根文件端口)。 */
const prod = (w: SyntheticWorld): Partial<SyntheticGateDeps> => ({
  port: productionBatchPortsOf(w.cli.host, w.cfg),
  credentialReady: () => productionBatchCredentialReady(w.cli.host.env, w.cfg),
});
const cfgWithKeyName = (name: string): ValidatedConfig =>
  ({ model: { [['api_key', 'env'].join('_')]: name } }) as unknown as ValidatedConfig;
/** 用真文件账本给某额度身份播一笔未结算预留(已计额 = tokens);同时建好账本目录。 */
async function seedCharged(w: SyntheticWorld, quotaId: string, tokens: number): Promise<void> {
  await w.prepareDirs();
  const e = storeEnv(w.cli.host);
  const guard = guardOf(w.cfg, w.cli.host);
  const ledger = createFileLedger({
    fs: w.cli.host.fs,
    clock: w.cli.host.clock,
    dir: `${w.cfg.paths.data_dir}/ledger`,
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
      day: '2026-12-20',
      deadline: '2026-12-20T01:00:00.000Z',
    }),
  );
}
const withBudget = (
  cfg: ValidatedConfig,
  b: Partial<ValidatedConfig['model']['budget']>,
): ValidatedConfig => ({ ...cfg, model: { ...cfg.model, budget: { ...cfg.model.budget, ...b } } });

describe('受闸入口:正常路径(桩传输,登记 start 先于发送、终态在收尾登记)', () => {
  it('smoke:恰 1 次请求、取 id 最小的一对;start / result 登记;预留 build_id = realBuildId(额度身份, run_id)', async () => {
    const seen: string[] = [];
    const w = await syntheticWorld('smoke', {
      answer: (p) => {
        seen.push(p.id);
        return p.expected as Record<string, string>;
      },
    });
    const [settled] = await Promise.allSettled([w.run('smoke-run-1')]);
    // 冒烟恰 1 次请求:多发时在这里以断言失败(而不是让异常冒出)
    expect(w.posts.n).toBe(1);
    expect(settled.status).toBe('fulfilled');
    if (settled.status !== 'fulfilled') return;
    const r = settled.value;
    expect(r.fail).toBeNull();
    expect(r.fields).toEqual({
      kind: 'smoke',
      run_id: 'smoke-run-1',
      round_trip_ok: true,
      tokens_charged: 52,
      terminal: 'completed',
    });
    // MUTATION-ANCHOR 对应:M-WIRE-SMOKE-ONE
    expect(w.posts.n).toBe(1);
    expect(seen).toEqual([[...w.pairs.map((p) => p.id)].sort()[0]]);
    const start = w.regFile('smoke-run-1', 'start') as Record<string, unknown>;
    expect(start).toMatchObject({
      kind: 'smoke',
      run_location: 'local',
      model: 'm-v',
      adapter: 'gateway',
      pairs_sha256: w.freeze.pairs_sha256,
      tool_commit_sha: COMMIT,
      prompt_versions: { judge: 'kw_verify_v1' },
    });
    const ref = start['budget_confirmation_ref'] as Record<string, string>;
    expect(ref['plan_sha256']).toBe(w.calls[0]?.plan_sha256);
    expect(w.regFile('smoke-run-1', 'result')).toMatchObject({
      terminal: 'completed',
      tokens_charged: 52,
      outcome: { round_trip_ok: true },
    });
    const reserves = w.reserveRows();
    expect(reserves).toHaveLength(1);
    for (const x of reserves)
      expect(x.build_id).toBe(realBuildId(ref['quota_id'] as string, 'smoke-run-1'));
    // 密钥只在凭据检查之后被读;读过的变量名只有这几个
    expect(new Set(w.gets)).toEqual(
      new Set([
        'KW_SYNTH_PIN_ACCEPTANCE',
        'KW_SYNTH_PIN_BUDGET',
        'KW_TEST_ENDPOINT',
        KEY_ENV_NAME,
        'KW_TOOL_COMMIT_SHA',
      ]),
    );
  });

  it('judge_quality:48 次请求、报告落盘、远端来源 -> accepted;输出只有固定标量字段', async () => {
    const w = await syntheticWorld('judge_quality');
    const r = await done(w.run('quality-run-1'));
    expect(r.fail).toBeNull();
    expect(Object.keys(r.fields).sort()).toEqual(
      ['accepted', 'kind', 'passed', 'run_id', 'terminal', 'tokens_charged'].sort(),
    );
    expect(r.fields).toMatchObject({ passed: true, accepted: true, terminal: 'completed' });
    expect(w.posts.n).toBe(w.pairs.length);
    const report = JSON.parse(
      w.cli.mem.readText(`${w.cfg.paths.data_dir}/eval/judge-quality-quality-run-1.json`),
    ) as Record<string, unknown>;
    expect(report).toMatchObject({ verdict: 'PASS', endpoint_kind: 'remote' });
    expect(w.regFile('quality-run-1', 'result')).toMatchObject({
      terminal: 'completed',
      outcome: { passed: true, accepted: true },
    });
    expect(w.reserveRows()).toHaveLength(w.pairs.length);
  });

  it('responses 协议 + 非回环端点:只有受闸入口放行(allowRemoteResponses),smoke 正常完成', async () => {
    const w = await syntheticWorld('smoke', { variant: 'gateway-responses' });
    const r = await done(w.run('resp-run-1'));
    expect(r.fail).toBeNull();
    expect(w.posts.n).toBe(1);
  });
});

describe('受闸入口:顺序与前缀零(P-W6d:失败点之后的记录计数恒为 0)', () => {
  it('生产装配 + 合法记录与 pin + 账本目录尚不存在 + 凭据变量缺:越过预算核对(探测按 0),停在凭据检查;零写入、零传输 / 工厂、无登记(N1 / ws)', async () => {
    const w = await syntheticWorld('smoke');
    delete w.base[KEY_ENV_NAME];
    const before = JSON.stringify(w.cli.mem.walk('/'));
    expect(ledgerDirMade(w)).toBe(false);
    const got = await outcome(
      assembleSyntheticBatch(w.cli.host, w.cfg, CONFIG, w.flags('prod-run-1')),
    );
    expect(got).toBe(['E_ADAPTER_CREDENTIAL', 'model.api_key_env'].join(':'));
    expectNothingAfter(w, { keyReadOnce: true });
    expect(JSON.stringify(w.cli.mem.walk('/'))).toBe(before);
    // 密钥变量只在第 7 步被读一次;其余只有两个 pin 与端点变量
    expect(w.gets.filter((g) => g === KEY_ENV_NAME)).toHaveLength(1);
    expect(new Set(w.gets)).toEqual(
      new Set(['KW_SYNTH_PIN_ACCEPTANCE', 'KW_SYNTH_PIN_BUDGET', 'KW_TEST_ENDPOINT', KEY_ENV_NAME]),
    );
  });

  it('生产装配 + 确认额度小于估算上界:停在预算核对(estimate_exceeds),此前此后都不读密钥、零写入(N1:密钥读取时点)', async () => {
    const w = await syntheticWorld('smoke', { maxTokens: (n) => n - 1 });
    const before = JSON.stringify(w.cli.mem.walk('/'));
    expect(
      await outcome(assembleSyntheticBatch(w.cli.host, w.cfg, CONFIG, w.flags('prod-run-2'))),
    ).toBe('E_REAL_BUDGET_UNCONFIRMED:estimate_exceeds');
    expectNothingAfter(w);
    expect(JSON.stringify(w.cli.mem.walk('/'))).toBe(before);
  });

  it('生产取值:productionBatchPortsOf 是按额度判的真端口(余量够放行、已计额挤占后拒、超额确认拒);凭据检查读 cfg 指名的变量', async () => {
    const w = await syntheticWorld('smoke');
    // 先断言放行(拒绝以断言失败呈现,不让 KwError 原样冒出),再取字段
    const approval = await done(
      verifyBatchBudget({
        kind: w.kind,
        cfg: w.cfg,
        fs: readOnlyFsOf(w.cli.host.fs),
        fixtureRoot: w.cli.host.fixtureRoot,
        pins: {
          acceptance: w.base['KW_SYNTH_PIN_ACCEPTANCE'] as string,
          budget: w.base['KW_SYNTH_PIN_BUDGET'] as string,
        },
        port: productionBatchPortsOf(w.cli.host, w.cfg),
      }),
    );
    expect(approval.cap_tokens).toBe(w.plan.tokens.worst);
    // 恒拒占位不再是生产取值
    expect(productionBatchPortsOf(w.cli.host, w.cfg)).not.toBe(denyAllBatchBudgetPort);
    // 已计额 1 之后:余量 < 估算 -> quota_exhausted
    await seedCharged(w, approval.quota_id, 1);
    expect(
      await outcome(
        verifyBatchBudget({
          kind: w.kind,
          cfg: w.cfg,
          fs: readOnlyFsOf(w.cli.host.fs),
          fixtureRoot: w.cli.host.fixtureRoot,
          pins: {
            acceptance: w.base['KW_SYNTH_PIN_ACCEPTANCE'] as string,
            budget: w.base['KW_SYNTH_PIN_BUDGET'] as string,
          },
          port: productionBatchPortsOf(w.cli.host, w.cfg),
        }),
      ),
    ).toBe('E_REAL_BUDGET_UNCONFIRMED:quota_exhausted');
  });

  it('目录探测抛出非「不存在」错误 -> 上抛,端口拒为 ledger_unreadable(不当 0、不当目录不存在)', async () => {
    const w = await syntheticWorld('smoke');
    const real = w.cli.host.fs;
    const dir = `${w.cfg.paths.data_dir}/ledger`;
    const fs = new Proxy(real, {
      get(t, k) {
        if (k === 'lstat')
          return (p: string) => (p === dir ? Promise.reject(new Error('probe-io')) : t.lstat(p));
        const v = Reflect.get(t, k) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const host = { ...w.cli.host, fs };
    expect(
      await outcome(
        verifyBatchBudget({
          kind: w.kind,
          cfg: w.cfg,
          fs: readOnlyFsOf(w.cli.host.fs),
          fixtureRoot: w.cli.host.fixtureRoot,
          pins: probePins(w),
          port: productionBatchPortsOf(host, w.cfg),
        }),
      ),
    ).toBe('E_REAL_BUDGET_UNCONFIRMED:ledger_unreadable');
  });

  it.each([
    ['有值', 'v-set', true],
    ['空串', '', false],
    ['缺', undefined, false],
  ] as const)('生产凭据检查:cfg 指名的变量 %s -> %s', (_n, val, want) => {
    const env = { [KEY_ENV_NAME]: val, OTHER_SET: 'x' };
    expect(productionBatchCredentialReady(env, cfgWithKeyName(KEY_ENV_NAME))).toBe(want);
  });
  it('生产凭据检查:读的是配置里的名字,不是别的变量;名字未配 -> 假', async () => {
    const w = await syntheticWorld('smoke');
    const env = { OTHER_SET: 'x', [KEY_ENV_NAME]: undefined };
    expect(productionBatchCredentialReady(env, w.cfg)).toBe(false);
    expect(productionBatchCredentialReady({ [KEY_ENV_NAME]: 'v' }, w.cfg)).toBe(true);
    const bare = { ...w.cfg, model: { ...w.cfg.model } };
    delete bare.model.api_key_env;
    expect(productionBatchCredentialReady({ [KEY_ENV_NAME]: 'v' }, bare)).toBe(false);
  });

  it('生产装配凭据变量为空串 -> 同样停在凭据检查', async () => {
    const w = await syntheticWorld('smoke');
    w.base[KEY_ENV_NAME] = '';
    expect(
      await outcome(assembleSyntheticBatch(w.cli.host, w.cfg, CONFIG, w.flags('prod-run-3'))),
    ).toBe(['E_ADAPTER_CREDENTIAL', 'model.api_key_env'].join(':'));
    expectNothingAfter(w, { keyReadOnce: true });
  });

  it('P-WS:放行当且仅当 剩余额度 ≥ 单次最坏值(任意已计额 × 任意确认额度;账本目录缺 = 0)', async () => {
    const probe = await syntheticWorld('smoke');
    const worst = probe.plan.tokens.worst;
    await holds(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 3 * worst }),
        fc.integer({ min: 1, max: 3 * worst }),
        async (charged, cap) => {
          const w = await syntheticWorld('smoke', { maxTokens: () => cap });
          const approval = await verifyBatchBudget({
            kind: w.kind,
            cfg: w.cfg,
            fs: readOnlyFsOf(w.cli.host.fs),
            fixtureRoot: w.cli.host.fixtureRoot,
            pins: probePins(w),
            port: w.permissive,
          });
          if (charged > 0) await seedCharged(w, approval.quota_id, charged);
          const [s] = await Promise.allSettled([
            verifyBatchBudget({
              kind: w.kind,
              cfg: w.cfg,
              fs: readOnlyFsOf(w.cli.host.fs),
              fixtureRoot: w.cli.host.fixtureRoot,
              pins: probePins(w),
              port: productionBatchPortsOf(w.cli.host, w.cfg),
            }),
          ]);
          expect(s.status === 'fulfilled').toBe(cap - charged >= worst);
        },
      ),
      { numRuns: 40, seed: 20261220 },
    );
  });

  it('端到端(生产装配、不预建目录、合成数据):合法记录 + 凭据有值 -> 走到 wireModel、额度实际扣账;同 run_id 二次 -> run_id_reused;额度不足 -> 在登记之前拒', async () => {
    const w = await syntheticWorld('smoke', { maxTokens: (n) => n * 2 });
    const r1 = await done(w.run('e2e-run-1', prod(w)));
    expect(r1.fail).toBeNull();
    expect(r1.fields['terminal']).toBe('completed');
    expect(w.posts.n).toBe(1);
    const rows = w.reserveRows();
    expect(rows).toHaveLength(1);
    const ref = (w.regFile('e2e-run-1', 'start') as Record<string, Record<string, string>>)[
      'budget_confirmation_ref'
    ] as Record<string, string>;
    expect(rows[0]?.build_id).toBe(realBuildId(ref['quota_id'] as string, 'e2e-run-1'));
    // 同 run_id 二次:run_id_reused,请求数不变,登记目录不变
    expect(await outcome(w.run('e2e-run-1', prod(w)))).toBe('E_REGISTRY:run_id_reused');
    expect(w.posts.n).toBe(1);
    expect(w.regDirs()).toEqual(['e2e-run-1']);
    // 额度不足:确认额度 = 一次最坏值,第一个 attempt 记账后,第二个 run_id 在登记之前被拒
    const w2 = await syntheticWorld('smoke');
    await done(w2.run('e2e-run-2a', prod(w2)));
    const n = w2.posts.n;
    expect(await outcome(w2.run('e2e-run-2b', prod(w2)))).toBe(
      'E_REAL_BUDGET_UNCONFIRMED:quota_exhausted',
    );
    expect(w2.posts.n).toBe(n);
    expect(w2.regDirs()).toEqual(['e2e-run-2a']);
  });

  it.each([
    ['DATABASE_URL'],
    // 以 _ENDPOINT 结尾但不在 KW_ 命名空间(运行时拼装)
    [['FOO', 'ENDPOINT'].join('_')],
  ])(
    '变量名冲突(端点变量 %s 不在 KW_*_ENDPOINT 命名空间)-> E_CONFIG,在读任何变量之前',
    async (name) => {
      const w = await syntheticWorld('smoke');
      const cfg = { ...w.cfg, model: { ...w.cfg.model, endpoint_env: name } };
      expect(await outcome(w.run('x1', {}, { cfg }))).toBe('E_CONFIG:endpoint_env_name');
      expect(w.gets).toEqual([]);
      expectNothingAfter(w);
    },
  );

  it('缺合成批块 -> synth_unconfigured,不读任何变量', async () => {
    const w = await syntheticWorld('smoke');
    const eg = { ...w.cfg.egress };
    delete eg.synthetic_batch;
    expect(await outcome(w.run('x2', {}, { cfg: { ...w.cfg, egress: eg } }))).toBe(
      'E_REAL_BUDGET_UNCONFIRMED:synth_unconfigured',
    );
    expect(w.gets).toEqual([]);
  });

  it.each([
    [
      '缺一个 pin',
      'bad_budget',
      (b: Record<string, string | undefined>) => void delete b['KW_SYNTH_PIN_BUDGET'],
    ],
    [
      '多一个带前缀的未知名',
      'unknown_name',
      (b: Record<string, string | undefined>) => void (b['KW_SYNTH_PIN_EXTRA'] = 'a'.repeat(64)),
    ],
    [
      '形状错',
      'bad_acceptance',
      (b: Record<string, string | undefined>) => void (b['KW_SYNTH_PIN_ACCEPTANCE'] = 'XYZ'),
    ],
  ])(
    'pin %s -> 在读任何记录文件之前拒(记录文件已被删除仍报 pins,不是 missing)',
    async (_n, part, mutate) => {
      const w = await syntheticWorld('smoke');
      mutate(w.base);
      await w.cli.host.fs.unlink(ACC);
      await w.cli.host.fs.unlink(BUD);
      expect(await outcome(w.run('x3'))).toBe(`E_REAL_CORPUS_GATE:${part}`);
      expect(w.calls).toEqual([]);
      expectNothingAfter(w);
    },
  );

  it('端点变量缺 -> bad_endpoint(先于记录读取:记录已删除)', async () => {
    const w = await syntheticWorld('smoke');
    delete w.base['KW_TEST_ENDPOINT'];
    await w.cli.host.fs.unlink(ACC);
    expect(await outcome(w.run('x4'))).toBe('E_CONFIG:bad_endpoint');
    expectNothingAfter(w);
  });

  it('带外摘要与记录不符 -> 预算核对拒(端口未被调用)', async () => {
    const w = await syntheticWorld('smoke');
    w.base['KW_SYNTH_PIN_BUDGET'] = 'e'.repeat(64);
    expect(await outcome(w.run('x5'))).toBe('E_REAL_BUDGET_UNCONFIRMED:synth_budget_pin');
    expect(w.calls).toEqual([]);
    expectNothingAfter(w);
  });

  it.each([
    ['单笔上限', 'call', () => ({ call_max_tokens: 100 })],
    [
      '单 attempt 上限',
      'build',
      (w: SyntheticWorld) => ({ build_max_tokens: w.plan.tokens.worst - 1 }),
    ],
    ['当日余量', 'daily', (w: SyntheticWorld) => ({ daily_max_tokens: w.plan.tokens.worst - 1 })],
  ] as const)(
    '配置预检:%s 不足 -> config_budget/%s,先于凭据与登记(不产生失联 attempt)',
    async (_n, which, over) => {
      const w = await syntheticWorld('judge_quality');
      const cfg = withBudget(w.cfg, over(w));
      expect(await outcome(w.run('x6', {}, { cfg }))).toBe(
        `E_REAL_BUDGET_UNCONFIRMED:config_budget/${which}`,
      );
      expect(w.calls).toHaveLength(1); // 预算端口已过(预检在它之后)
      expectNothingAfter(w);
    },
  );

  it('当日已计取不到(账本叶子是目录)-> 拒,不当 0;仍先于登记', async () => {
    const w = await syntheticWorld('smoke');
    w.cli.mem.mkdirp(`${w.cfg.paths.data_dir}/ledger/usage.jsonl`);
    expect(await outcome(w.run('x7'))).toBe('E_LEDGER_CORRUPT:ledger_unreadable');
    expect(w.regDirs()).toEqual([]);
    expect(w.posts.n).toBe(0);
    expect(keyRead(w)).toBe(false);
  });

  it('对集预扫描命中 -> E_REAL_CORPUS_SCAN_HIT,先于凭据与登记(不留失联 attempt)', async () => {
    const w = await syntheticWorld('smoke');
    const word = (
      w.pairs[3]?.chunk_text.split(/\s+/).find((t) => t.length >= 6) ?? ''
    ).toLowerCase();
    expect(word.length).toBeGreaterThan(0);
    const cfg = {
      ...w.cfg,
      egress: {
        ...w.cfg.egress,
        scan: { ...w.cfg.egress.scan, custom_terms: [...w.cfg.egress.scan.custom_terms, word] },
      },
    };
    expect(await outcome(w.run('x9', {}, { cfg }))).toMatch(/^E_REAL_CORPUS_SCAN_HIT:/);
    expect(w.posts.n).toBe(0);
    expect(w.regDirs()).toEqual([]);
    expect(keyRead(w)).toBe(false);
  });

  it('凭据检查为假 -> 拒;此前不读密钥变量,不登记', async () => {
    const w = await syntheticWorld('smoke');
    expect(await outcome(w.run('x10', { credentialReady: () => false }))).toBe(
      ['E_ADAPTER_CREDENTIAL', 'model.api_key_env'].join(':'),
    );
    expectNothingAfter(w);
  });

  it('工具提交变量缺 / 形状错 -> 拒,不登记', async () => {
    const w = await syntheticWorld('smoke');
    w.base['KW_TOOL_COMMIT_SHA'] = 'DEADBEEF';
    expect(await outcome(w.run('x11'))).toBe('E_CONFIG:bad_value');
    expect(w.regDirs()).toEqual([]);
    expect(w.posts.n).toBe(0);
  });

  it('登记根核验失败 -> E_REGISTRY{root};start 未落盘 = 没有能力 = 零请求、零预留行', async () => {
    const w = await syntheticWorld('smoke');
    expect(
      await outcome(w.run('x12', { verifyRoot: () => Promise.reject(new Error('nope')) })),
    ).toBe('E_REGISTRY:root');
    expect(w.posts.n).toBe(0);
    expect(w.reserveRows()).toEqual([]);
    expect(w.regDirs()).toEqual([]);
  });

  it('登记目录写失败(登记根不存在)-> start_io;零请求、零预留行', async () => {
    const w = await syntheticWorld('smoke');
    await w.cli.host.fs.rmdir(REG);
    const got = await outcome(w.run('x13'));
    expect(got).toMatch(/^E_REGISTRY:/);
    expect(w.posts.n).toBe(0);
    expect(w.reserveRows()).toEqual([]);
  });

  it('同 run_id 二次 -> run_id_reused,第二次请求数 0(P-W6c;即使时钟同毫秒 start 字节全等)', async () => {
    const w = await syntheticWorld('smoke');
    await done(w.run('dup-run-1'));
    const n = w.posts.n;
    expect(await outcome(w.run('dup-run-1'))).toBe('E_REGISTRY:run_id_reused');
    expect(w.posts.n).toBe(n);
    expect(w.regDirs()).toEqual(['dup-run-1']);
  });

  it('装配后端点变量被改投 -> 每笔发送拒(approval),零请求;终态 failed 且已登记', async () => {
    const w = await syntheticWorld('smoke');
    const sentinel = ['sk', 'test', 'sentinel', 'only'].join('-');
    Object.defineProperty(w.base, KEY_ENV_NAME, {
      configurable: true,
      get() {
        w.base['KW_TEST_ENDPOINT'] = 'https://other.example.invalid';
        return sentinel;
      },
    });
    const r = await done(w.run('reroute-1'));
    expect(w.posts.n).toBe(0);
    expect(r.fields['terminal']).toBe('failed');
    expect(r.fail).toBe('failed');
    expect(w.regFile('reroute-1', 'result')).toMatchObject({ terminal: 'failed' });
  });
});

describe('受闸入口:终态映射(收尾路径内一定登记)', () => {
  it('中途预算耗尽 -> budget_exhausted,不写质量报告,聚合 fail;result 已登记', async () => {
    const w = await syntheticWorld('judge_quality', { usage: { input: 500000, output: 10 } });
    const r = await done(w.run('budget-run-1'));
    expect(r.fields['terminal']).toBe('budget_exhausted');
    expect(r.fail).toBe('budget_exhausted');
    expect(r.fields).toMatchObject({ passed: false, accepted: false });
    expect(w.posts.n).toBeLessThan(w.pairs.length);
    expect(w.cli.mem.list(`${w.cfg.paths.data_dir}/eval`)).toEqual([]);
    // MUTATION-ANCHOR 对应:M-WIRE-RESULT-ALWAYS
    expect(w.regFile('budget-run-1', 'result')).toMatchObject({
      terminal: 'budget_exhausted',
      outcome: { passed: false, accepted: false },
    });
  });

  it('信号中止 -> aborted,不再发新请求;result 已登记', async () => {
    const ctl = new AbortController();
    const w = await syntheticWorld('judge_quality', {
      onPost: (n) => {
        if (n === 2) ctl.abort();
      },
    });
    const r = await done(w.run('abort-run-1', { signal: ctl.signal }));
    expect(r.fields['terminal']).toBe('aborted');
    expect(r.fail).toBe('aborted');
    expect(w.posts.n).toBe(2);
    expect(w.regFile('abort-run-1', 'result')).toMatchObject({ terminal: 'aborted' });
  });

  it('桩永远答「全部 supported」:质量批判定不通过(passed false)但正常结束;fail 带原因,result 登记 completed', async () => {
    const w = await syntheticWorld('judge_quality', {
      answer: (p) => Object.fromEntries(Object.keys(p.fields).map((k) => [k, 'supported'])),
    });
    const r = await done(w.run('weak-run-1'));
    expect(r.fields).toMatchObject({ passed: false, terminal: 'completed' });
    expect(r.fail).not.toBeNull();
    expect(w.regFile('weak-run-1', 'result')).toMatchObject({
      terminal: 'completed',
      outcome: { passed: false },
    });
  });
});

describe('额度归属(I-4:一条业务键 = 额度身份 + run_id)', () => {
  it('额度共享:确认额度 = 一次最坏值,第一个 attempt 记账后,第二个(不同 run_id)在 approve 处 quota_exhausted,零请求、零登记', async () => {
    const w = await syntheticWorld('smoke');
    await w.prepareDirs();
    const port = w.quotaPort();
    await done(w.run('quota-a1', { port }));
    const n = w.posts.n;
    expect(await outcome(w.run('quota-a2', { port }))).toBe(
      'E_REAL_BUDGET_UNCONFIRMED:quota_exhausted',
    );
    expect(w.posts.n).toBe(n);
    expect(w.regDirs()).toEqual(['quota-a1']);
  });

  it('额度层真生效:确认额度小于一次预留 -> 该次被额度层拒,适配器 0 次、无预留行(装配期 quota 绑定)', async () => {
    const w = await syntheticWorld('smoke', { maxTokens: () => 1 });
    const [settled] = await Promise.allSettled([w.run('quota-cap-1')]);
    expect(settled.status).toBe('fulfilled');
    expect(w.posts.n).toBe(0);
    expect(w.reserveRows()).toEqual([]);
    if (settled.status === 'fulfilled')
      expect(settled.value.fields['terminal']).toBe('budget_exhausted');
  });

  it('首次运行(账本目录尚不存在,不预建):真额度端口按已计额 0 放行;核对前零写入;其后正常记账', async () => {
    const w = await syntheticWorld('smoke');
    const real = w.quotaPort();
    const before = JSON.stringify(w.cli.mem.walk('/'));
    let atApprove: string | null = null;
    const port: BatchBudgetPort = {
      approve: (req) => {
        atApprove = JSON.stringify(w.cli.mem.walk('/'));
        return real.approve(req);
      },
    };
    const [settled] = await Promise.allSettled([w.run('first-run-1', { port })]);
    expect(settled.status).toBe('fulfilled');
    expect(atApprove).toBe(before);
    expect(w.posts.n).toBe(1);
    expect(w.reserveRows()).toHaveLength(1);
    if (settled.status === 'fulfilled') expect(settled.value.fields['terminal']).toBe('completed');
  });

  it('对照:账本目录存在但账本不可读 -> ledger_unreadable(不当 0),零请求、零登记', async () => {
    const w = await syntheticWorld('smoke');
    await w.prepareDirs();
    w.cli.mem.writeFile(`${w.cfg.paths.data_dir}/ledger/usage.jsonl`, utf8('not-a-ledger-row\n'));
    expect(await outcome(w.run('unreadable-1', { port: w.quotaPort() }))).toBe(
      'E_REAL_BUDGET_UNCONFIRMED:ledger_unreadable',
    );
    expect(w.posts.n).toBe(0);
    expect(w.regDirs()).toEqual([]);
  });

  it('P-W6a:任意合法 run_id 的预留 build_id 反解出同一个额度身份,且恰为 realBuildId(额度, run_id)', async () => {
    const id = fc
      .tuple(
        fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'.split('')),
        fc.array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789-'.split('')), {
          maxLength: 10,
        }),
      )
      .map(([h, t]) => `${h}${t.join('')}`);
    await holds(
      fc.asyncProperty(id, async (runId) => {
        const w = await syntheticWorld('smoke');
        await w.run(runId);
        const ref = (w.regFile(runId, 'start') as Record<string, Record<string, string>>)[
          'budget_confirmation_ref'
        ] as Record<string, string>;
        const rows = w.reserveRows();
        return (
          rows.length === 1 &&
          rows.every(
            (x) =>
              quotaOfBuildId(x.build_id) === ref['quota_id'] &&
              x.build_id === realBuildId(ref['quota_id'] as string, runId),
          )
        );
      }),
      { numRuns: 6 },
    );
  });
});

describe('approveForSyntheticBatch:凭证与装配的身份绑定', () => {
  async function approvalOf(w: SyntheticWorld) {
    return await verifyBatchBudget({
      kind: w.kind,
      cfg: w.cfg,
      fs: readOnlyFsOf(w.cli.host.fs),
      fixtureRoot: w.cli.host.fixtureRoot,
      pins: {
        acceptance: w.base['KW_SYNTH_PIN_ACCEPTANCE'] as string,
        budget: w.base['KW_SYNTH_PIN_BUDGET'] as string,
      },
      port: w.permissive,
    });
  }
  it('通过:钉死端点并返回装配结果;key 只在其内被读', async () => {
    const w = await syntheticWorld('smoke');
    const a = await approvalOf(w);
    const approved = approveForSyntheticBatch(w.cfg, w.cli.host, a, EP);
    expect(approved.dest.endpoint).toBe(`${EP}:443`);
    expect(w.counts.factories).toBe(1);
  });
  it.each([
    [
      '重试上限变了',
      (c: ValidatedConfig) => ({
        ...c,
        model: { ...c.model, retry: { ...c.model.retry, max_attempts: 5 } },
      }),
    ],
    [
      '判定模型名变了',
      (c: ValidatedConfig) => ({
        ...c,
        model: {
          ...c.model,
          models: { ...(c.model.models as object), verify: 'other-model' } as never,
        },
      }),
    ],
    [
      '协议变了',
      (c: ValidatedConfig) => ({ ...c, model: { ...c.model, protocol: 'responses' as const } }),
    ],
  ])('%s -> synth_identity;零工厂、零传输、不读密钥', async (_n, change) => {
    const w = await syntheticWorld('smoke');
    const a = await approvalOf(w);
    const before = w.gets.length;
    expect(
      await outcome(
        Promise.resolve().then(() => approveForSyntheticBatch(change(w.cfg), w.cli.host, a, EP)),
      ),
    ).toBe('E_REAL_CORPUS_GATE:synth_identity');
    expect(w.counts).toEqual({ transports: 0, factories: 0 });
    expect(w.gets.slice(before)).toEqual([]);
  });
  it('伪造的凭证 -> synth_approval;零工厂', async () => {
    const w = await syntheticWorld('smoke');
    const forged = {
      kind: 'smoke',
      quota_id: 'a'.repeat(64),
      plan_sha256: 'b'.repeat(64),
      acceptance_sha256: 'c'.repeat(64),
      cap_tokens: 1,
      wire_version: 'x',
      model: 'm-v',
      retry_max_attempts: 3,
      pairs_sha256: 'd'.repeat(64),
      confirmation_sha256: 'e'.repeat(64),
    };
    expect(
      await outcome(
        Promise.resolve().then(() =>
          approveForSyntheticBatch(w.cfg, w.cli.host, forged as never, EP),
        ),
      ),
    ).toBe('E_REAL_CORPUS_GATE:synth_approval');
    expect(w.counts).toEqual({ transports: 0, factories: 0 });
  });
  it('入口给出的端点 ≠ 当前环境端点 -> endpoint_changed', async () => {
    const w = await syntheticWorld('smoke');
    const a = await approvalOf(w);
    expect(
      await outcome(
        Promise.resolve().then(() =>
          approveForSyntheticBatch(w.cfg, w.cli.host, a, 'https://other.example.invalid'),
        ),
      ),
    ).toBe('E_REAL_CORPUS_GATE:endpoint_changed');
    expect(w.counts.factories).toBe(0);
  });
});

describe('生产包装', () => {
  it('assembleSyntheticBatchWith 与生产包装同一入口:注入放行端口 + 凭据时能跑通(测试专用),生产取值下缺凭据即停', async () => {
    const w = await syntheticWorld('smoke');
    const ok = await done(
      assembleSyntheticBatchWith(w.cli.host, w.cfg, CONFIG, w.flags('wrap-1'), w.deps()),
    );
    expect(ok.fail).toBeNull();
    const w2 = await syntheticWorld('smoke');
    delete w2.base[KEY_ENV_NAME];
    expect(
      await outcome(assembleSyntheticBatch(w2.cli.host, w2.cfg, CONFIG, w2.flags('wrap-2'))),
    ).toBe(['E_ADAPTER_CREDENTIAL', 'model.api_key_env'].join(':'));
    expect(w2.posts.n).toBe(0);
  });
});
