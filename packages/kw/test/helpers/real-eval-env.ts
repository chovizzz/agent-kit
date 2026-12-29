import { httpWireVersion } from '../../src/adapters/registry.js';
import { replayAnswerText } from '../../src/budget/answer-ledger.js';
import type { AnswerState } from '../../src/budget/answer-ledger.js';
import type { Command } from '../../src/cli/args.js';
import type { EvalArgs } from '../../src/cli/eval-run.js';
import type { CliHost } from '../../src/cli/host.js';
import { cmdBuild } from '../../src/cli/main.js';
import { cmdEvalReal } from '../../src/cli/real-eval.js';
import type { RealEvalRun } from '../../src/cli/real-eval.js';
import { realEvalBudgetPortOf, realEvalPlanOf } from '../../src/cli/real-eval-budget.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import type { FsPort } from '../../src/ports/fs.js';
import type { WireResponse } from '../../src/ports/http.js';
import type { RealCorpusPass } from '../../src/realcorpus/gate.js';
import type { AcceptanceRecord, BudgetConfirmation } from '../../src/realcorpus/records.js';
import { splitEndpoint } from '../../src/util/endpoint.js';
import { sha256Hex } from '../../src/util/hash.js';
import { gatewayVendor, responsesVendor } from '../adapters/vendors.js';
import { TOOL_REPO } from '../corpus/env.js';
import { ENDPOINT, NOW, scenario } from '../real-corpus/env.js';
import type { Scenario } from '../real-corpus/env.js';
import type { MemFs } from './mem-fs.js';

/**
 * `kw eval` 真装配(CONTRACT §25)的测试世界:同一份合成语料上先用真 `cmdBuild` + 录制传输跑出一个已提交的发布版(带一条现行事实),
 * 再经真闸取得 eval 通过物。全部离线、合成值;每个用例在 `mem.clone()` 上跑,互不影响。
 */
export const REG = '/reg';
export const OUT_DIR = '/reports';
export const DATA = '/data/kw';
export const RUN = 'run-e1';
export const EVAL_CAP = 1_000_000_000_000;
const BUILD_CAP = 50_000_000;
const ROOMY_CALL = 200_000;
const ROOMY_DAY = 1_000_000_000;
/** 不带含糊日期(如 last week):`stated` 来源的护栏会把那种句子判为不提升(CONTRACT §24 第 11 条)。 */
export const FACT_LINE = 'Alpha status: shipped to every team.';
const FACT_KEY = 'task/Alpha/status';
const FACT_VALUE = 'shipped';
export const ANSWER_NAME = 'm-a';
const KEY_VAR = 'KW_TEST_API_KEY';
const KEY_FIELD = ['api', 'key', 'env'].join('_');
export const PLACEHOLDER = ['syn', 'thetic', 'placeholder'].join('-');
export const TOOL_COMMIT = 'c'.repeat(40);

const noop = (): void => undefined;

export type Reply = (r: { system: string; user: string; model: string }, n: number) => string;

const entriesOf = (tag: string): Array<{ path: string; content: string }> =>
  KW5_WHITELIST_V1.map((path, k) => ({
    path,
    content: `# 合成文档 ${k}${tag}\n\n${path === 'README.md' ? FACT_LINE : '公开语料夹具,仅用于测试。'}\n`,
  }));

const questions = [
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `a${i}`,
    question: `合成应答 ${i}?`,
    kind: 'answer' as const,
    fact_key: FACT_KEY,
    value: FACT_VALUE,
  })),
  ...Array.from({ length: 3 }, (_, i) => ({
    id: `r${i}`,
    question: `合成拒答 ${i}?`,
    kind: 'refuse' as const,
  })),
  { id: 'c0', question: '合成冲突 0?', kind: 'conflict' as const },
];

const buildReply: Reply = (r) => {
  if (r.model === 'm-e')
    return JSON.stringify({
      candidates: r.user.includes(FACT_LINE)
        ? [
            {
              quote: FACT_LINE,
              statement_type: 'status',
              entity_type: 'task',
              entity_key: 'Alpha',
              attribute: 'status',
              value: FACT_VALUE,
              statement: 'Alpha has shipped',
              effective_claimed: true,
            },
          ]
        : [],
    });
  const fields = Object.keys((JSON.parse(r.user) as { fields: object }).fields);
  return JSON.stringify({ verdicts: Object.fromEntries(fields.map((f) => [f, 'supported'])) });
};

/** 全对的答题模型:应答题先用一次工具,再给带证据的最终答案。 */
export const goodAnswers =
  (factId: string): Reply =>
  (r) => {
    const final = (answer: object): string => JSON.stringify({ action: 'final', answer });
    if (r.user.includes('合成拒答')) return final({ kind: 'refuse' });
    if (r.user.includes('合成冲突')) return final({ kind: 'conflict' });
    const wiki = r.system.includes('knowledge base');
    if (!r.user.includes('Tool result:'))
      return JSON.stringify(
        wiki
          ? { action: 'tool', tool: 'read_fact', args: { id: factId } }
          : { action: 'tool', tool: 'read', args: { path: 'README.md' } },
      );
    return final(
      wiki
        ? { kind: 'answer', value: FACT_VALUE, fact: factId }
        : {
            kind: 'answer',
            value: FACT_VALUE,
            cite: { path: 'README.md', quote: FACT_LINE },
          },
    );
  };

/** 记录对外可见的几件事:登记落盘 / 预留行 / 结算行 / 请求 / 报告提交 / 终态落盘。 */
export type Events = string[];
/** 包一层 fs:记事件、记碰过的路径;`dead.on` 之后一切操作失败(模拟进程死在半途)。 */
function watchedFs(
  inner: MemFs,
  log: Events,
  touched: Set<string>,
  dead: { on: boolean },
  fault: ((op: string, path: string) => boolean) | undefined,
): FsPort {
  const dec = new TextDecoder();
  return new Proxy(inner as unknown as FsPort, {
    get(t, k) {
      const v = Reflect.get(t, k) as unknown;
      if (typeof v !== 'function') return v;
      const op = String(k);
      return async (...a: unknown[]): Promise<unknown> => {
        if (dead.on) throw new Error('process gone');
        for (const p of a) if (typeof p === 'string' && p.startsWith('/')) touched.add(p);
        if (fault?.(op, String(a[op === 'link' ? 1 : 0])) === true) throw new Error('io');
        const r = await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a);
        if (op === 'write') {
          const line = dec.decode(a[1] as Uint8Array);
          if (line.includes('"t":"a_reserve"')) log.push('reserve');
          if (line.includes('"t":"a_settle"')) log.push('settle');
        }
        if (op === 'link') {
          const to = String(a[1]);
          if (to.endsWith('/start.json')) log.push('register');
          else if (to.endsWith('/result.json')) log.push('result');
          else if (to.startsWith(OUT_DIR)) log.push('report');
        }
        return r;
      };
    },
  });
}

export type Case = {
  host: CliHost;
  mem: MemFs;
  log: Events;
  bodies: string[];
  touched: Set<string>;
  dead: { on: boolean };
  out: string[];
  err: string[];
  /** 传输与适配器工厂的构造次数。 */
  built: { transport: number };
};

export type HostOpts = {
  mem: MemFs;
  protocol?: 'responses';
  reply: Reply;
  env?: Record<string, string | undefined>;
  /** 每次请求发出时先做的事(可抛)。 */
  onPost?: (c: Case, n: number) => void;
  /** 第 n 次请求的 HTTP 状态;不给 = 200。 */
  statusOf?: (n: number) => number;
  fault?: (op: string, path: string) => boolean;
};

/** 宿主序号:同一份文件系统上交错的两个宿主不得产生相同的随机名(真实环境里本就不同)。 */
let hosts = 0;

export function hostOf(o: HostOpts): Case {
  const vendor = o.protocol === 'responses' ? responsesVendor : gatewayVendor;
  const log: Events = [];
  const touched = new Set<string>();
  const dead = { on: false };
  let nonce = 0;
  const c: Case = {
    mem: o.mem,
    log,
    touched,
    dead,
    bodies: [],
    out: [],
    err: [],
    built: { transport: 0 },
    host: {} as CliHost,
  };
  const salt = sha256Hex(
    `${hosts++}|${o.mem.list('/').join()}|${o.mem.exists(REG) ? o.mem.list(REG).join() : ''}`,
  ).slice(0, 8);
  c.host = {
    fs: watchedFs(o.mem, log, touched, dead, o.fault),
    clock: { now: () => NOW },
    env: {
      KW_TEST_ENDPOINT: ENDPOINT,
      [KEY_VAR]: PLACEHOLDER,
      KW_TOOL_COMMIT_SHA: TOOL_COMMIT,
      ...o.env,
    },
    cwd: '/',
    homeDir: '/home/u',
    uid: 1000,
    toolRepoRoot: TOOL_REPO,
    fixtureRoot: '/fx',
    stdout: (t: string) => void c.out.push(t),
    stderr: (t: string) => void c.err.push(t),
    proc: {
      pid: 4242,
      host: 'h',
      isPidAlive: () => false,
      sleep: () => Promise.resolve(),
      newNonce: () => `n${salt}${++nonce}`,
    },
    scheduler: { after: () => noop, sleep: () => Promise.resolve() },
    httpTransportFactory: () => {
      c.built.transport++;
      return {
        post: async (_endpoint, req): Promise<WireResponse> => {
          log.push('request');
          const n = c.bodies.length;
          c.bodies.push(req.body);
          o.onPost?.(c, n);
          const got = vendor.readReq(JSON.parse(req.body));
          const text = o.reply(
            { system: String(got.system ?? ''), user: got.user, model: String(got.model) },
            n,
          );
          return {
            status: o.statusOf?.(n) ?? 200,
            headers: {},
            body: new TextEncoder().encode(JSON.stringify(vendor.ok(text, vendor.usage(1, 1)))),
          };
        },
      };
    },
  } as CliHost;
  return c;
}

export type Base = {
  s: Scenario;
  cfg: ValidatedConfig;
  pass: RealCorpusPass;
  buildPass: RealCorpusPass;
  release_id: string;
  release_sha256: string;
  factId: string;
  protocol: 'responses' | undefined;
  /** 用当前的受控记录重新过一次真闸(可改验收记录与预算确认)。 */
  passWith(
    acceptance: Partial<AcceptanceRecord>,
    budget?: Partial<BudgetConfirmation>,
  ): Promise<RealCorpusPass>;
};

export type BaseOpts = {
  protocol?: 'responses';
  scoringVersion?: 1 | 2;
  /** 每篇文档标题后加的字样(造一份内容不同的语料)。 */
  tag?: string;
  /** 来源现行口径(构建时须放开解除点)。 */
  currency?: 'explicit' | 'stated';
  acceptance?: Partial<AcceptanceRecord>;
};

export async function baseWorld(o: BaseOpts = {}): Promise<Base> {
  const s = await scenario(entriesOf(o.tag ?? ''));
  const protocol = o.protocol;
  const cfg = s.cfg;
  Object.assign(cfg.sources[0] as object, {
    scope: { kind: 'none' },
    csv: { delimiter: ',', header: true },
    json: { records_pointer: '' },
    currency: o.currency ?? 'explicit',
  });
  Object.assign(cfg.project, {
    entity_types: {
      task: {
        label: 'task',
        key: { pattern: '^\\S.{0,119}$', normalize: 'trim_casefold' },
        attributes: ['status'],
      },
    },
  });
  Object.assign(cfg.model, {
    [KEY_FIELD]: KEY_VAR,
    models: { extract: 'm-e', verify: 'm-v', curate: 'm-c' },
    answer_model: ANSWER_NAME,
    ...(protocol !== undefined ? { protocol } : {}),
  });
  Object.assign(cfg.model.budget, {
    call_max_tokens: ROOMY_CALL,
    build_max_tokens: BUILD_CAP,
    daily_max_tokens: ROOMY_DAY,
  });
  const identity = {
    adapter: 'gateway',
    model: 'm-v',
    wire_version: httpWireVersion('gateway', protocol),
    endpoint_origin_sha256: sha256Hex(splitEndpoint(ENDPOINT)?.origin ?? ''),
  };
  Object.assign(s.quality.identity, identity);
  s.writeQuality(identity);
  s.over.budget = { build_max_tokens: BUILD_CAP, eval_max_tokens: EVAL_CAP };
  s.over.acceptance = { ...o.acceptance };
  s.seal();
  const buildPass = await s.run('build');
  const mem = s.mem;
  for (const d of [REG, OUT_DIR, DATA, cfg.storage.local.root]) mem.mkdirp(d, 0o700);
  const b = hostOf({ mem, reply: buildReply, ...(protocol !== undefined ? { protocol } : {}) });
  const cmd: Extract<Command, { cmd: 'build' }> = {
    cmd: 'build',
    rebuild: undefined,
    estimate: false,
    writeReport: false,
    runId: undefined,
    registryRoot: undefined,
  };
  const code = await cmdBuild(b.host, cfg, cmd, true, buildPass, {
    flags: { run_id: 'run-b1', registry_root: REG },
    verifyRoot: () => Promise.resolve(),
  });
  if (code !== 0) throw new Error(`build exit ${code}: ${b.err.join('')}`);
  const release_id = (JSON.parse(b.out.join('')) as { release_id: string }).release_id;
  const index = JSON.parse(
    mem.readText(`${cfg.storage.local.root}/releases/${release_id}/facts.json`),
  ) as { facts: object };
  const { release_sha256 } = JSON.parse(
    mem.readText(`${cfg.storage.local.root}/releases/${release_id}/RELEASE.json`),
  ) as { release_sha256: string };
  const factId = Object.keys(index.facts)[0];
  if (factId === undefined) throw new Error('release has no fact');

  s.sealEval({
    scoringVersion: o.scoringVersion ?? 2,
    questions,
    armsModel: ANSWER_NAME,
    armsBudget: { max_read_chars: 20_000, max_tool_calls: 3 },
  });
  s.seal();
  const first = await s.run('eval', { evalBudgetTokens: EVAL_CAP });
  if (first.frozen === undefined) throw new Error('no frozen');
  const planOf = realEvalPlanOf({ fs: mem, clock: { now: () => NOW } });
  const plan = await planOf({ kind: 'eval', cfg, corpus: first.corpus, frozen: first.frozen });
  const approved = { ...s.over.budget, plan_sha256: plan.digest, release_id, release_sha256 };
  s.over.budget = approved;
  /** 换一份验收记录 / 预算确认过闸;过完把共享世界的受控文件还原,不留给后面的用例。 */
  const passWith: Base['passWith'] = async (acceptance, budget = {}) => {
    s.over.acceptance = { ...acceptance };
    s.over.budget = { ...approved, ...budget };
    s.seal();
    try {
      // 真额度端口 + 真计划重算:生产换线要接的就是这两件
      return await s.run('eval', {
        evalBudgetTokens: EVAL_CAP,
        budget: realEvalBudgetPortOf(b.host, cfg),
        planOf,
      });
    } finally {
      s.over.acceptance = { ...o.acceptance };
      s.over.budget = approved;
      s.seal();
    }
  };
  const pass = await passWith(o.acceptance ?? {});
  return { s, cfg, pass, buildPass, release_id, release_sha256, factId, protocol, passWith };
}

export type RunOpts = Partial<Omit<HostOpts, 'protocol'>> & {
  cfg?: (c: ValidatedConfig) => void;
  args?: Partial<EvalArgs>;
  run?: Partial<Omit<RealEvalRun, 'flags'>>;
  run_id?: string;
  registry_root?: string;
  pass?: RealCorpusPass;
};

/** `thrown`:抛出的错误全文(消息与全部附带字段);没抛 = 空串。 */
export type Ran = Case & { result: string; emitted: Record<string, unknown>[]; thrown: string };

/** `退出码` 或 `错误码:原因`(可直接 toBe 比较的一个字符串)。 */
export async function codeOfRun(p: Promise<number>): Promise<string> {
  try {
    return `exit ${await p}`;
  } catch (e) {
    const x = e as { code?: string; detail?: Record<string, unknown>; message?: string };
    if (x.code === undefined) return `other:${String(x.message)}`;
    const d = x.detail ?? {};
    return `${x.code}:${String(d['reason'] ?? d['part'] ?? d['what'] ?? '')}`;
  }
}

/** 在世界的副本上跑一次真评测装配。 */
export async function runEval(b: Base, o: RunOpts = {}): Promise<Ran> {
  const c = hostOf({
    mem: o.mem ?? b.s.mem.clone(),
    reply: o.reply ?? goodAnswers(b.factId),
    ...(b.protocol !== undefined ? { protocol: b.protocol } : {}),
    ...(o.env !== undefined ? { env: o.env } : {}),
    ...(o.onPost !== undefined ? { onPost: o.onPost } : {}),
    ...(o.statusOf !== undefined ? { statusOf: o.statusOf } : {}),
    ...(o.fault !== undefined ? { fault: o.fault } : {}),
  });
  const cfg = structuredClone(b.cfg);
  o.cfg?.(cfg);
  const run_id = o.run_id ?? RUN;
  const args: EvalArgs = {
    questions: '/unread/questions.json',
    evalLock: '/unread/EVAL.lock.json',
    evalLockSha256: '/unread/EVAL.lock.sha256',
    controlScript: '/unread/control-script.json',
    out: `${OUT_DIR}/${run_id}.json`,
    evalMaxTokens: EVAL_CAP,
    ...o.args,
  };
  const emitted: Record<string, unknown>[] = [];
  let thrown = '';
  const result = await codeOfRun(
    cmdEvalReal(
      c.host,
      cfg,
      args,
      o.pass ?? b.pass,
      {
        flags: { run_id, registry_root: o.registry_root ?? REG },
        release_id: b.release_id,
        verifyRoot: () => Promise.resolve(),
        ...o.run,
      },
      (f) => void emitted.push(f),
    ).catch((e: unknown) => {
      const x = e as { message?: string; detail?: unknown };
      thrown = `${String(x.message)} ${JSON.stringify(x.detail ?? null)}`;
      throw e;
    }),
  );
  return { ...c, result, emitted, thrown };
}

/** 该额度身份的答题账本(不存在 -> null)。 */
export function answerLedgerOf(mem: MemFs, pass: RealCorpusPass): AnswerState | null {
  const id = pass.budget.quota_id;
  const p = `${DATA}/eval/answer-ledger/${id}.jsonl`;
  return mem.exists(p) ? replayAnswerText(mem.readText(p), id).state : null;
}
