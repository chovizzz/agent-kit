/**
 * 真语料闸测试环境:内存文件系统 + S5.1 的内存对象库导出 + 一整套自洽的合成受控记录。
 * 全部是合成值:没有真实端点、凭据、仓库或路径;URL 在运行期拼装。
 */
import type { ValidatedConfig } from '../../src/config/types.js';
import type { RealCorpusLock } from '../../src/corpus/lock.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import { buildFreezeV2 } from '../../src/eval/freeze.js';
import type { Provenance, Thresholds } from '../../src/eval/freeze.js';
import type { Freeze } from '../../src/eval/judge-pairs.js';
import { DEFAULT_SCAN } from '../../src/scan/scanner.js';
import { assertRealCorpusGate } from '../../src/realcorpus/gate.js';
import type { RealCorpusGateInput } from '../../src/realcorpus/gate.js';
import { lockFilesDigest, lockWhitelistDigest } from '../../src/realcorpus/bindings.js';
import type { BudgetPort, BudgetRequest } from '../../src/realcorpus/budget.js';
import type { RealPins } from '../../src/realcorpus/pins.js';
import type {
  AcceptanceRecord,
  BudgetConfirmation,
  OwnerGrant,
} from '../../src/realcorpus/records.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { exportEnv, OUT, TOOL_REPO } from '../corpus/env.js';
import type { Env as ExportEnv } from '../corpus/env.js';
import type { MemFs } from '../helpers/mem-fs.js';

export const CTL = '/safe/ctl';
export const NOW = new Date('2026-12-15T00:00:00Z');
export const ENDPOINT = ['https:', '//gw.example.test/v1'].join('');
export const CONFIG_PATH = `${CTL}/kw.yaml`;
export const CATEGORY = 'public_docs';
export const BUILD_MAX = 100_000;
export const EVAL_MAX = 50_000;
export const sha = (c: string): string => c.repeat(64);
/** 缺省的被批准发布版(只有绑定用例关心取值;真评测世界另给真的)。 */
export const TESTED = { release_id: 'g00000001-0a0a0a0a.r001', release_sha256: sha('b') } as const;

export type Over = {
  grant: Partial<OwnerGrant>;
  acceptance: Partial<AcceptanceRecord>;
  budget: Partial<BudgetConfirmation>;
};

export type Scenario = {
  env: ExportEnv;
  mem: MemFs;
  cfg: ValidatedConfig;
  lock: RealCorpusLock;
  lockSha: string;
  pins: RealPins;
  over: Over;
  quality: RealCorpusGateInput['quality'];
  freeze: Freeze;
  /** 额度端口调用与凭据检查调用的计数。 */
  calls: { budget: BudgetRequest[]; credential: number };
  budgetPort: BudgetPort;
  credentialOk: boolean;
  /** 评测输入(调用过 `sealEval` 后才有)。 */
  evalPaths?: NonNullable<RealCorpusGateInput['eval']>;
  evalLockSha?: string;
  questionsSha?: string;
  /** 重新生成并写出 grant / 验收 / 预算确认(按 `over`),更新三个带外摘要。 */
  seal(): void;
  /** 生成并写出一份题集锁 v2(及其 grant.eval 绑定,调用方随后 `seal()`)。 */
  sealEval(o?: EvalOpts): void;
  /** 写质量报告并更新配置里的登记摘要。 */
  writeQuality(over?: Record<string, unknown>): void;
  input(kind?: 'build' | 'eval', extra?: Partial<RealCorpusGateInput>): RealCorpusGateInput;
  run(
    kind?: 'build' | 'eval',
    extra?: Partial<RealCorpusGateInput>,
  ): ReturnType<typeof assertRealCorpusGate>;
};

export type EvalOpts = {
  provenance?: Provenance;
  thresholds?: Thresholds;
  questions?: Array<{
    id: string;
    question: string;
    kind: 'answer' | 'refuse' | 'conflict';
    /** 应答题的判分键与标准值(默认 `e/<id>/x` 与 `1`)。 */
    fact_key?: string;
    value?: string;
  }>;
  /** 判分口径版本(默认 1)。 */
  scoringVersion?: 1 | 2;
  /** 两臂的读取预算(默认 1000 字符、8 次工具)。 */
  armsBudget?: { max_read_chars: number; max_tool_calls: number };
  /** 覆盖锁里的语料锁摘要(默认 = 真语料锁摘要)。 */
  corpusLockSha256?: string;
  /** 锁里两臂的答题模型名(默认 `m-x`)。 */
  armsModel?: string;
};

export const GOOD_THRESHOLDS: Thresholds = {
  wrong_current_max: 0,
  should_refuse_answered_max: 0,
  conflict_missed_max: 0,
  kind_mismatch_max: 0,
  key_fact_dropped_max: 1,
  answer_rate_min: 0.5,
  citation_support_min: 0.5,
};

export const goodQuestions = (): NonNullable<EvalOpts['questions']> => [
  ...Array.from({ length: 6 }, (_, i) => ({
    id: `a${i}`,
    question: `合成问题 a${i}?`,
    kind: 'answer' as const,
  })),
  ...Array.from({ length: 3 }, (_, i) => ({
    id: `r${i}`,
    question: `合成拒答 r${i}?`,
    kind: 'refuse' as const,
  })),
  ...Array.from({ length: 2 }, (_, i) => ({
    id: `c${i}`,
    question: `合成冲突 c${i}?`,
    kind: 'conflict' as const,
  })),
];

const j = (o: unknown): Uint8Array => utf8(canonicalJson(o) + '\n');

/**
 * 默认语料内容:不含路径字面。共享夹具的标准内容把整条路径写进正文,
 * `rules/org/quality-gates-on-changed-code` 在内容里会连成 39 字符词元(熵 4.05 >= 4.0)被默认熵规则命中;
 * 路径只在逐组件扫描时才不误报(§19.14),所以这里的正文用序号而不是路径。
 */
const safeEntries = (): Array<{ path: string; content: string }> =>
  KW5_WHITELIST_V1.map((p, k) => ({
    path: p,
    content: `# 合成文档 ${k}\n\n公开语料夹具,仅用于测试。\n`,
  }));

export async function scenario(
  entries: Array<{ path: string; content: string }> = safeEntries(),
  category: string = CATEGORY,
): Promise<Scenario> {
  const env = exportEnv([], entries);
  const mem = env.mem;
  const r = await env.run({ category });
  const lock = JSON.parse(mem.readText(`${OUT}/REALCORPUS.lock.json`)) as RealCorpusLock;
  mem.mkdirp(CTL, 0o700);
  mem.writeFile(CONFIG_PATH, 'version: 2\n');
  const freeze: Freeze = {
    pairs_sha256: sha('b'),
    dev_sha256: sha('c'),
    thresholds: { unsupported_recall_min: 0.8, supported_false_reject_max: 0.2 },
    judge_prompt_version: 'jp-1',
    frozen_at: '2026-12-01T00:00:00.000Z',
  };
  const calls: Scenario['calls'] = { budget: [], credential: 0 };
  const cfg = {
    kw_contract: 3,
    version: 2,
    project: { name: 'demo', language: 'zh', corpus: 'real', entity_types: {} },
    paths: { data_dir: '/data/kw', allow_inside_git: false },
    sources: [
      {
        id: 'repo-docs',
        category,
        root: `${OUT}/corpus`,
        rootIdentity: 'x:1',
        include: ['**/*.md'],
        exclude: [],
        format: 'markdown',
        authority: 50,
        max_file_bytes: 1_000_000,
        duplicate_key: 'reject',
        allowed: true,
      },
    ],
    egress: {
      allow_categories: [category],
      statement_types: ['status'],
      // 深拷贝:G7 用例会改 entropy.enabled,浅拷贝会污染模块级 DEFAULT_SCAN,使后续用例都落到 scan_config
      scan: { ...structuredClone(DEFAULT_SCAN), on_hit: 'block' },
      approvals: (['extract', 'verify', 'answer'] as const).map((purpose) => ({
        id: `ap-${purpose}`,
        purpose,
        adapter: 'gateway',
        endpoint: ENDPOINT,
        account: 'acct',
        categories: [category],
        expires_at: '2027-06-01T00:00:00Z',
        approved_by: 'owner-label',
        approved_on: '2026-12-15',
      })),
      real_corpus: {
        scope: 'public_only',
        lock: { path: `${OUT}/REALCORPUS.lock.json` },
        owner_grant: { path: `${CTL}/grant.json` },
        acceptance_record: { path: `${CTL}/acceptance.json` },
        budget_confirmation: { path: `${CTL}/budget.json` },
        judge_quality_report: {
          path: `${CTL}/quality.json`,
          sha256: sha('0'),
          tool_version: 'tool-1',
          prompt_version: 'jp-1',
        },
      },
    },
    model: {
      adapter: 'gateway',
      endpoint_env: 'KW_TEST_ENDPOINT',
      account: 'acct',
      params: { temperature: 0, max_output_tokens: 512 },
      timeout_ms: 30_000,
      retry: { max_attempts: 2 },
      failure: { max_rate: 0.1, policy_stop_streak: 3 },
      budget: {
        call_max_tokens: 8192,
        build_max_tokens: BUILD_MAX,
        daily_max_tokens: 1_000_000,
        max_concurrency: 2,
        timezone: 'UTC',
        unit: 'tokens',
      },
    },
    storage: { backend: 'local', local: { root: '/store', keep_releases: 3 } },
    serve: { skill: true, mcp: { stdio: true } },
    lost_ack: [],
    hints: { source_not_allowed: [] },
  } as unknown as ValidatedConfig;

  const s: Scenario = {
    env,
    mem,
    cfg,
    lock,
    lockSha: r.lockSha256,
    pins: { lock: r.lockSha256, owner_grant: '', acceptance_record: '', budget_confirmation: '' },
    over: { grant: {}, acceptance: {}, budget: {} },
    quality: {
      freeze,
      counts: { n_unsupported: 10, n_supported: 10 },
      identity: {
        adapter: 'gateway',
        model: 'm-x',
        wire_version: 'openai-responses@2026-12',
        endpoint_origin_sha256: sha('d'),
        tool_version: 'tool-1',
      },
      current_prompt_version: 'jp-1',
    },
    freeze,
    calls,
    budgetPort: {
      approve: (req) => {
        calls.budget.push(req);
        return Promise.resolve();
      },
    },
    credentialOk: true,
    seal() {
      const grant: OwnerGrant = {
        granted_by: 'owner-label',
        granted_on: '2026-12-15',
        repo_id: lock.repo_id,
        commit_sha: lock.commit_sha,
        files_manifest_sha256: lockFilesDigest(lock),
        whitelist_sha256: lockWhitelistDigest(lock),
        category: lock.category,
        reachability_evidence_sha256: sha('e'),
        content_reviewed: true,
        ...(s.evalLockSha !== undefined && s.questionsSha !== undefined
          ? { eval: { questions_sha256: s.questionsSha, eval_lock_sha256: s.evalLockSha } }
          : {}),
        ...s.over.grant,
      };
      const gb = j(grant);
      mem.writeFile(`${CTL}/grant.json`, gb);
      const acc: AcceptanceRecord = {
        accepted_by: 'acceptor-label',
        accepted_on: '2026-12-15',
        grant_sha256: sha256Hex(gb),
        reachability_evidence_sha256: grant.reachability_evidence_sha256,
        public_reachable: true,
        ...s.over.acceptance,
      };
      const ab = j(acc);
      mem.writeFile(`${CTL}/acceptance.json`, ab);
      const bud: BudgetConfirmation = {
        by: 'owner-label',
        on: '2026-12-15',
        plan_sha256: sha('9'),
        grant_sha256: sha256Hex(gb),
        build_max_tokens: BUILD_MAX,
        eval_max_tokens: EVAL_MAX,
        ...s.over.budget,
      };
      // build 的确认没有 eval 的键(键集按 kind 严格);eval 用 2 版:另带版本键与被批准的发布版(CONTRACT §26 第 1 条)
      const budBuild: Record<string, unknown> = { ...bud };
      for (const k of ['eval_max_tokens', 'release_id', 'release_sha256']) delete budBuild[k];
      const budEval = {
        kw_budget_confirmation: 2,
        release_id: TESTED.release_id,
        release_sha256: TESTED.release_sha256,
        ...bud,
      };
      const bb = j(s.evalPaths === undefined ? budBuild : budEval);
      mem.writeFile(`${CTL}/budget.json`, bb);
      s.pins.owner_grant = sha256Hex(gb);
      s.pins.acceptance_record = sha256Hex(ab);
      s.pins.budget_confirmation = sha256Hex(bb);
    },
    sealEval(o = {}) {
      const qs = o.questions ?? goodQuestions();
      const qBytes = utf8(
        JSON.stringify({
          questions: qs.map((q) =>
            q.kind === 'answer'
              ? {
                  id: q.id,
                  question: q.question,
                  expect: {
                    kind: 'answer',
                    fact_key: q.fact_key ?? `e/${q.id}/x`,
                    value: q.value ?? '1',
                  },
                }
              : { id: q.id, question: q.question, expect: { kind: q.kind } },
          ),
        }),
      );
      const corpus = new Map<string, string>();
      for (const p of KW5_WHITELIST_V1) corpus.set(p, mem.readText(`${OUT}/corpus/${p}`));
      const built = buildFreezeV2({
        questionsBytes: qBytes,
        corpus,
        controlScriptBytes: utf8('{"script":[]}'),
        thresholds: o.thresholds ?? GOOD_THRESHOLDS,
        arms: {
          model_id: o.armsModel ?? 'm-x',
          budget: o.armsBudget ?? { max_read_chars: 1000, max_tool_calls: 8 },
        },
        ...(o.scoringVersion !== undefined ? { scoringVersion: o.scoringVersion } : {}),
        provenance: o.provenance ?? 'owner_confirmed_real',
        corpusLockSha256: o.corpusLockSha256 ?? r.lockSha256,
      });
      mem.mkdirp(`${CTL}/eval`, 0o700);
      mem.writeFile(`${CTL}/eval/EVAL.lock.json`, built.lockBytes);
      mem.writeFile(`${CTL}/eval/EVAL.lock.sha256`, built.lockDigestFile);
      mem.writeFile(`${CTL}/eval/questions.json`, qBytes);
      mem.writeFile(`${CTL}/eval/control-script.json`, utf8('{"script":[]}'));
      s.evalPaths = {
        lock: `${CTL}/eval/EVAL.lock.json`,
        lockDigest: `${CTL}/eval/EVAL.lock.sha256`,
        questions: `${CTL}/eval/questions.json`,
        controlScript: `${CTL}/eval/control-script.json`,
      };
      s.evalLockSha = sha256Hex(built.lockBytes);
      s.questionsSha = sha256Hex(qBytes);
    },
    writeQuality(over = {}) {
      const report = {
        adapter: 'gateway',
        model: 'm-x',
        endpoint_kind: 'remote',
        endpoint_origin_sha256: sha('d'),
        prompt_version: 'jp-1',
        wire_version: 'openai-responses@2026-12',
        pairs_sha256: freeze.pairs_sha256,
        n_unsupported: 10,
        n_supported: 10,
        missed: 1,
        false_rejected: 1,
        recall: 0.9,
        false_reject: 0.1,
        thresholds: freeze.thresholds,
        tokens_charged: 100,
        run_at: '2026-12-10T00:00:00.000Z',
        verdict: 'PASS',
        ...over,
      };
      const b = utf8(JSON.stringify(report));
      mem.writeFile(`${CTL}/quality.json`, b);
      (
        cfg.egress.real_corpus as { judge_quality_report: { sha256: string } }
      ).judge_quality_report.sha256 = sha256Hex(b);
    },
    input(kind = 'build', extra = {}) {
      return {
        kind,
        cfg,
        configPath: CONFIG_PATH,
        fs: mem,
        uid: 1000,
        toolRepoRoot: TOOL_REPO,
        now: NOW,
        pins: { ...s.pins },
        endpoint: ENDPOINT,
        quality: s.quality,
        budget: s.budgetPort,
        ...(kind === 'eval' ? { evalBudgetTokens: EVAL_MAX } : {}),
        ...(kind === 'eval' && s.evalPaths !== undefined ? { eval: s.evalPaths } : {}),
        credential: () => {
          calls.credential++;
          return s.credentialOk;
        },
        ...extra,
      };
    },
    run(kind = 'build', extra = {}) {
      return assertRealCorpusGate(s.input(kind, extra));
    },
  };
  s.writeQuality();
  s.seal();
  return s;
}

/** 取闸抛出的错误的 `{code, detail}`(不抛 -> code 为 'NO_ERROR')。 */
export async function outcome(
  p: Promise<unknown>,
): Promise<{ code: string; detail: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    const x = e as { code?: string; detail?: Record<string, unknown> };
    if (typeof x.code === 'string') return { code: x.code, detail: x.detail ?? {} };
    throw e;
  }
  return { code: 'NO_ERROR', detail: {} };
}
