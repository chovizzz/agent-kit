import { describe, expect, it } from 'vitest';
import { batchQuotaIdentity } from '../../src/realcorpus/synthetic-records.js';
import { isBatchBudgetApproval, verifyBatchBudget } from '../../src/cli/batch-budget-verify.js';
import type { VerifyBatchBudgetInput } from '../../src/cli/batch-budget-verify.js';
import { runJudgeEstimate } from '../../src/cli/judge-estimate.js';
import { loadFrozenPairs } from '../../src/cli/judge-pairs-load.js';
import { syntheticPlansOf, syntheticWireOf } from '../../src/cli/synthetic-plans.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { KwError } from '../../src/ports/errors.js';
import { denyAllBatchBudgetPort } from '../../src/realcorpus/batch-budget.js';
import type { BatchBudgetPort, BatchBudgetRequest } from '../../src/realcorpus/batch-budget.js';
import { planDigest } from '../../src/realcorpus/run-plan.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { readExamples } from '../helpers/cli-env.js';
import { MemFs } from '../helpers/mem-fs.js';

/**
 * KW5 S5.2c-1a(CONTRACT §19.24a):`verifyBatchBudget`——合成批的 G9。离线:内存文件系统、合成对集 / 记录;端口是记录型替身。
 * 覆盖:绑定链(验收记录 <-> 预算确认 <-> 冻结对集 <-> 重算计划)、带外摘要、与 `eval-judge --estimate` 同源、合成路径与真语料受控路径互异。
 */
const FX = '/fx';
const CTL = '/safe/ctl';
const ACC = `${CTL}/synth-acceptance.json`;
const BUD = `${CTL}/synth-budget.json`;
const ROOT = '/corp/src';
const RC = {
  lock: `${CTL}/real-lock.json`,
  grant: `${CTL}/real-grant.json`,
  acceptance: `${CTL}/real-acceptance.json`,
  budget: `${CTL}/real-budget.json`,
  report: `${CTL}/real-quality.json`,
};
const examples = readExamples();
const j = (o: unknown): Uint8Array => utf8(canonicalJson(o) + '\n');
const model = (o: Record<string, unknown> = {}): ValidatedConfig['model'] =>
  ({
    adapter: 'gateway',
    models: { extract: 'model-x', verify: 'model-v', curate: 'model-c' },
    retry: { max_attempts: 3 },
    ...o,
  }) as unknown as ValidatedConfig['model'];
const realBlock = (over: Partial<Record<keyof typeof RC, string>> = {}): unknown => ({
  scope: 'public_only',
  lock: { path: over.lock ?? RC.lock },
  owner_grant: { path: over.grant ?? RC.grant },
  acceptance_record: { path: over.acceptance ?? RC.acceptance },
  budget_confirmation: { path: over.budget ?? RC.budget },
  judge_quality_report: {
    path: over.report ?? RC.report,
    sha256: 'd'.repeat(64),
    tool_version: 't',
    prompt_version: 'p',
  },
});

type Opts = {
  kind?: 'judge_quality' | 'smoke';
  max?: number;
  synthPaths?: { acceptance_record: string; budget_confirmation: string };
  real?: unknown;
  model?: ValidatedConfig['model'];
  noSynth?: boolean;
};
async function world(o: Opts = {}) {
  const mem = new MemFs();
  for (const n of ['FREEZE.json', 'PAIRS.sha256', 'pairs.json'])
    mem.writeFile(`${FX}/judge-quality/${n}`, examples.get(`judge-quality/${n}`) as Uint8Array);
  mem.mkdirp(ROOT);
  const m = o.model ?? model();
  const { freeze, pairs } = await loadFrozenPairs({ fs: mem, fixtureRoot: FX });
  const plans = syntheticPlansOf({
    ...syntheticWireOf(m),
    pairs_sha256: freeze.pairs_sha256,
    pairs,
  });
  const kind = o.kind ?? 'judge_quality';
  const plan = kind === 'judge_quality' ? plans.quality : plans.smoke;
  const accObj = {
    accepted_by: 'acceptor-label',
    accepted_on: '2026-12-18',
    pairs_sha256: freeze.pairs_sha256,
    quality_plan_sha256: planDigest(plans.quality),
    smoke_plan_sha256: planDigest(plans.smoke),
  };
  const sp = o.synthPaths ?? { acceptance_record: ACC, budget_confirmation: BUD };
  const accBytes = j(accObj);
  const budObj = {
    by: 'owner-label',
    on: '2026-12-18',
    plan_sha256: planDigest(plan),
    acceptance_sha256: sha256Hex(accBytes),
    max_tokens: o.max ?? plan.tokens.worst,
  };
  const budBytes = j(budObj);
  mem.writeFile(sp.acceptance_record, accBytes);
  mem.writeFile(sp.budget_confirmation, budBytes);
  const cfg: VerifyBatchBudgetInput['cfg'] = {
    model: m,
    sources: [{ root: ROOT }] as unknown as ValidatedConfig['sources'],
    egress: {
      ...(o.noSynth === true
        ? {}
        : {
            synthetic_batch: {
              acceptance_record: { path: sp.acceptance_record },
              budget_confirmation: { path: sp.budget_confirmation },
            },
          }),
      ...(o.real !== undefined ? { real_corpus: o.real as never } : {}),
    },
  };
  const rec = new RecordingFs(mem);
  const calls: BatchBudgetRequest[] = [];
  const port: BatchBudgetPort = {
    approve: (r) => {
      calls.push(r);
      return Promise.resolve();
    },
  };
  const pins = { acceptance: sha256Hex(accBytes), budget: sha256Hex(budBytes) };
  const input = (more: Partial<VerifyBatchBudgetInput> = {}): VerifyBatchBudgetInput => ({
    kind,
    cfg,
    fs: rec,
    fixtureRoot: FX,
    pins,
    port,
    ...more,
  });
  return { mem, rec, calls, port, pins, input, plan, plans, accObj, budObj, accBytes, kind, cfg };
}
type W = Awaited<ReturnType<typeof world>>;
/** 先断言状态(allSettled),再取字段:变异后丢 AssertionError 不会变成原生异常。 */
async function result(w: W, more: Partial<VerifyBatchBudgetInput> = {}): Promise<string> {
  const [s] = await Promise.allSettled([verifyBatchBudget(w.input(more))]);
  if (s.status === 'fulfilled') return 'OK';
  const e = s.reason as unknown;
  return e instanceof KwError
    ? `${e.code}:${String(e.detail['part'] ?? e.detail['reason'])}`
    : `RAW:${String(e)}`;
}
const BAD = (p: string): string => `E_REAL_BUDGET_UNCONFIRMED:${p}`;
/** 改写两份记录并重新自洽地签摘要(绑定链里只剩被改的那一环不符)。 */
function rewrite(
  w: W,
  acc: Record<string, unknown>,
  bud: Record<string, unknown>,
  relink = true,
): Partial<VerifyBatchBudgetInput> {
  const ab = j(acc);
  const bb = j({ ...bud, ...(relink ? { acceptance_sha256: sha256Hex(ab) } : {}) });
  w.mem.overwrite(ACC, ab);
  w.mem.overwrite(BUD, bb);
  return { pins: { acceptance: sha256Hex(ab), budget: sha256Hex(bb) } };
}

describe('正向:两种批都通过;凭证与端口请求', () => {
  it.each(['judge_quality', 'smoke'] as const)(
    '%s:签发品牌凭证,端口只被调用一次且请求深冻结',
    async (kind) => {
      const w = await world({ kind });
      const [s] = await Promise.allSettled([verifyBatchBudget(w.input())]);
      expect(s.status).toBe('fulfilled');
      if (s.status !== 'fulfilled') return;
      const a = s.value;
      expect(isBatchBudgetApproval(a)).toBe(true);
      expect(isBatchBudgetApproval({ ...a })).toBe(false);
      expect(a.kind).toBe(kind);
      expect(a.plan_sha256).toBe(planDigest(w.plan));
      expect(a.cap_tokens).toBe(w.plan.tokens.worst);
      expect(a.acceptance_sha256).toBe(w.pins.acceptance);
      expect(a.quota_id).toBe(
        batchQuotaIdentity({ plan_sha256: a.plan_sha256, acceptance_sha256: a.acceptance_sha256 }),
      );
      expect(w.calls).toHaveLength(1);
      const req = w.calls[0] as BatchBudgetRequest & { quota_id: string; max_tokens: number };
      expect(Object.isFrozen(req) && Object.isFrozen(req.plan)).toBe(true);
      expect(req.plan).toEqual(w.plan);
      expect(req.quota_id).toBe(a.quota_id);
      expect(req.max_tokens).toBe(a.cap_tokens);
    },
  );
  it('与 `eval-judge --estimate` 同源:估算输出的计划摘要 = 重算摘要(同一函数 syntheticPlansOf)', async () => {
    const w = await world();
    const est = await runJudgeEstimate({ fs: w.mem, fixtureRoot: FX }, {
      model: model(),
      sources: [],
    } as unknown as ValidatedConfig);
    const f = est.fields as Record<string, { plan_sha256: string }>;
    expect(f['judge_quality']?.plan_sha256).toBe(planDigest(w.plans.quality));
    expect(f['smoke']?.plan_sha256).toBe(planDigest(w.plans.smoke));
  });
  it('额度数值只来自确认记录:cap = 记录的 max_tokens(可大于 worst)', async () => {
    const w = await world({ max: 10_000_000 });
    const [s] = await Promise.allSettled([verifyBatchBudget(w.input())]);
    expect(s.status === 'fulfilled' && s.value.cap_tokens).toBe(10_000_000);
  });
  it('端口拒绝原样传出(占位 denyAll -> port_not_wired);凭证不签发', async () => {
    const w = await world();
    expect(await result(w, { port: denyAllBatchBudgetPort })).toBe(BAD('port_not_wired'));
  });
});

describe('负向:绑定链每一环 fail-closed(端口调用数恒 0)', () => {
  it('缺文件 / 带外摘要不符 / 形状非法', async () => {
    const w = await world();
    expect(await result(w, { pins: { ...w.pins, acceptance: 'f'.repeat(64) } })).toBe(
      BAD('synth_acceptance_pin'),
    );
    expect(await result(w, { pins: { ...w.pins, budget: 'f'.repeat(64) } })).toBe(
      BAD('synth_budget_pin'),
    );
    expect(await result(w, { pins: { ...w.pins, budget: undefined as never } })).toBe(
      BAD('synth_budget_pin'),
    );
    const ab = j({ ...w.accObj, extra: 1 });
    w.mem.overwrite(ACC, ab);
    expect(await result(w, { pins: { ...w.pins, acceptance: sha256Hex(ab) } })).toBe(
      BAD('synth_acceptance_shape'),
    );
    const w2 = await world();
    w2.mem.removeTree(BUD);
    expect(await result(w2)).toBe(BAD('synth_budget_missing'));
    const w3 = await world();
    w3.mem.removeTree(ACC);
    expect(await result(w3)).toBe(BAD('synth_acceptance_missing'));
    expect([w, w2, w3].flatMap((x) => x.calls)).toHaveLength(0);
  });
  it('预算确认不绑当前验收记录 -> acceptance_binding(换验收记录后旧确认失效)', async () => {
    const w = await world();
    const p = rewrite(w, { ...w.accObj, accepted_on: '2026-12-19' }, w.budObj, false);
    expect(await result(w, p)).toBe(BAD('acceptance_binding'));
    expect(w.calls).toHaveLength(0);
  });
  it('验收记录不绑当前对集 -> pairs_binding;换对集(自洽改写)同样拒', async () => {
    const w = await world();
    const p = rewrite(w, { ...w.accObj, pairs_sha256: 'e'.repeat(64) }, w.budObj);
    expect(await result(w, p)).toBe(BAD('pairs_binding'));
    const w2 = await world();
    const pairs = JSON.parse(
      new TextDecoder().decode(w2.mem.readBytes(`${FX}/judge-quality/pairs.json`)),
    ) as Array<{ chunk_text: string }>;
    const first = pairs[0] as { chunk_text: string };
    first.chunk_text = `${first.chunk_text} Tail.`;
    const bytes = utf8(JSON.stringify(pairs));
    const sha = sha256Hex(bytes);
    w2.mem.overwrite(`${FX}/judge-quality/pairs.json`, bytes);
    const fz = JSON.parse(
      new TextDecoder().decode(w2.mem.readBytes(`${FX}/judge-quality/FREEZE.json`)),
    ) as Record<string, unknown>;
    w2.mem.overwrite(
      `${FX}/judge-quality/FREEZE.json`,
      utf8(JSON.stringify({ ...fz, pairs_sha256: sha })),
    );
    const dg = new TextDecoder().decode(w2.mem.readBytes(`${FX}/judge-quality/PAIRS.sha256`));
    w2.mem.overwrite(`${FX}/judge-quality/PAIRS.sha256`, utf8(dg.replace(/^[0-9a-f]{64}/m, sha)));
    expect(await result(w2)).toBe(BAD('pairs_binding'));
    expect(w.calls.length + w2.calls.length).toBe(0);
  });
  it('验收记录绑的计划摘要不符 -> plan_binding(质量批看 quality_plan,冒烟批看 smoke_plan)', async () => {
    for (const kind of ['judge_quality', 'smoke'] as const) {
      const w = await world({ kind });
      const key = kind === 'judge_quality' ? 'quality_plan_sha256' : 'smoke_plan_sha256';
      const p = rewrite(w, { ...w.accObj, [key]: '1'.repeat(64) }, w.budObj);
      expect(await result(w, p), kind).toBe(BAD('plan_binding'));
      expect(w.calls).toHaveLength(0);
    }
  });
  it('预算确认的计划摘要不符 -> plan_changed(含:确认的是另一种批的摘要)', async () => {
    const w = await world();
    const p = rewrite(w, w.accObj, { ...w.budObj, plan_sha256: '2'.repeat(64) });
    expect(await result(w, p)).toBe(BAD('plan_changed'));
    const w2 = await world();
    const p2 = rewrite(w2, w2.accObj, { ...w2.budObj, plan_sha256: planDigest(w2.plans.smoke) });
    expect(await result(w2, p2)).toBe(BAD('plan_changed'));
    expect(w.calls.length + w2.calls.length).toBe(0);
  });
  it('只换协议 / 只换判定模型 / 只换重试次数:旧验收与确认不再匹配重算计划(§19.12 ② 负例)', async () => {
    for (const m of [
      model({ protocol: 'responses' }),
      model({ models: { extract: 'model-x', verify: 'model-w', curate: 'model-c' } }),
      model({ retry: { max_attempts: 4 } }),
    ]) {
      const w = await world();
      expect(await result(w, { cfg: { ...w.cfg, model: m } }), JSON.stringify(m)).toBe(
        BAD('plan_binding'),
      );
      expect(w.calls).toHaveLength(0);
    }
  });
  it('缺 `egress.synthetic_batch` -> synth_unconfigured;kind 非法 -> kind;适配器不合格 -> E_CONFIG(先于任何读取)', async () => {
    const w = await world({ noSynth: true });
    expect(await result(w)).toBe(BAD('synth_unconfigured'));
    const w2 = await world();
    expect(await result(w2, { kind: 'build' as never })).toBe(BAD('kind'));
    const w3 = await world();
    w3.rec.clear();
    expect(await result(w3, { cfg: { ...w3.cfg, model: model({ adapter: 'fake' }) } })).toBe(
      'E_CONFIG:wire_version',
    );
    expect(w3.rec.events.filter((e) => e.op === 'open')).toHaveLength(0);
    expect(w.calls.length + w2.calls.length + w3.calls.length).toBe(0);
  });
  it('不读环境、不要 grant:入参里没有 env / grant 成员(合成路径不借用真语料授权)', async () => {
    const w = await world();
    expect(Object.keys(w.input()).sort()).toEqual(
      ['cfg', 'fixtureRoot', 'fs', 'kind', 'pins', 'port'].sort(),
    );
    expect(await result(w)).toBe('OK');
  });
});

describe('合成批受控路径与真语料受控路径互异(主代理加项;首次读取位置校验)', () => {
  const synth = (a: string, b: string): Opts => ({
    synthPaths: { acceptance_record: a, budget_confirmation: b },
  });
  /** 位置校验失败的用例里,核对函数一次 open 都不许发生(世界的 RecordingFs 只记录本次核对的操作)。 */
  const opened = (w: W): string[] => w.rec.ops('open').map((e) => e.path);
  it('正:与真语料各路径互异时放行', async () => {
    const w = await world({ real: realBlock() });
    expect(await result(w)).toBe('OK');
  });
  it('负:两条合成记录同一路径 / 互相包含 -> synth_record_paths,且两个文件都没被打开', async () => {
    const w = await world(synth(ACC, ACC));
    expect(await result(w)).toBe(BAD('synth_record_paths'));
    expect(opened(w)).toEqual([]);
    const w2 = await world(synth(`${CTL}/dir`, `${CTL}/dir/inner.json`));
    expect(await result(w2)).toBe(BAD('synth_record_paths'));
    expect(opened(w2)).toEqual([]);
  });
  it('负:合成路径与真语料任一受控路径相同或互相包含 -> synth_record_paths(五个角色逐一)', async () => {
    for (const role of Object.keys(RC) as Array<keyof typeof RC>) {
      const same = await world({ ...synth(RC[role], BUD), real: realBlock() });
      expect(await result(same), `acc==${role}`).toBe(BAD('synth_record_paths'));
      const sameB = await world({ ...synth(ACC, RC[role]), real: realBlock() });
      expect(await result(sameB), `bud==${role}`).toBe(BAD('synth_record_paths'));
      const nested = await world({ ...synth(`${RC[role]}/x.json`, BUD), real: realBlock() });
      expect(await result(nested), `nested ${role}`).toBe(BAD('synth_record_paths'));
      expect(opened(same)).toEqual([]);
      expect(opened(sameB).concat(opened(nested))).toEqual([]);
      expect(same.calls.length + sameB.calls.length + nested.calls.length).toBe(0);
    }
  });
  it('负:符号链接别名 / 大小写折叠别名 / 落在语料根之下 -> synth_record_paths', async () => {
    const viaLink = await world({
      ...synth('/alias/real-acceptance.json', BUD),
      real: realBlock(),
    });
    viaLink.mem.symlink(CTL, '/alias');
    expect(await result(viaLink)).toBe(BAD('synth_record_paths'));
    const fold = await world({
      ...synth(`${CTL}/REAL-ACCEPTANCE.json`, BUD),
      real: realBlock(),
    });
    expect(await result(fold)).toBe(BAD('synth_record_paths'));
    const inRoot = await world(synth(`${ROOT}/synth-acceptance.json`, BUD));
    expect(await result(inRoot)).toBe(BAD('synth_record_paths'));
    expect(viaLink.calls.length + fold.calls.length + inRoot.calls.length).toBe(0);
    expect(opened(inRoot).concat(opened(viaLink), opened(fold))).toEqual([]);
  });
});
