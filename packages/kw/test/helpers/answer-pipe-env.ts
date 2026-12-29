import { createApprovalGate } from '../../src/approval/gate.js';
import { checkDispatch } from '../../src/adapters/dispatch.js';
import { createAnswerBudgetShim, createCallObserver } from '../../src/budget/answer-shim.js';
import type { CallObserver } from '../../src/budget/answer-shim.js';
import { ANSWER_TEMPLATES } from '../../src/eval/answer-prompt.js';
import { createModelControlArm, createModelWikiArm } from '../../src/eval/arms-model.js';
import type { AnswerSender } from '../../src/eval/arms-model.js';
import type { WikiView } from '../../src/eval/answerer.js';
import type { Arm } from '../../src/eval/arms.js';
import { createAnswerSender } from '../../src/model/answer-send.js';
import { EXTRACT_SYSTEM } from './extract-system.js';
import { JUDGE_SYSTEM } from '../../src/model/judge.js';
import { createModelPipeline } from '../../src/model/pipeline.js';
import { createProvenance } from '../../src/model/provenance.js';
import type { Provenance } from '../../src/model/provenance.js';
import type { Approval } from '../../src/config/types.js';
import type {
  AuthVerifier,
  Destination,
  ModelAdapter,
  ModelPipeline,
  ModelRequest,
  ModelResult,
  VoucherClaimer,
} from '../../src/ports/model.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { sha256Hex } from '../../src/util/hash.js';
import { makeAnswerEnv } from './answer-env.js';
import type { AnswerEnv } from './answer-env.js';
import { ManualScheduler } from './budget-env.js';
import { approvalFor } from './model-env.js';

/** 合成题集 / 语料(占位值,无真内容)。 */
export const QUESTIONS: ReadonlyArray<{ id: string; question: string }> = [
  { id: 'q-alpha', question: 'When does the synthetic window open?' },
  { id: 'q-beta', question: 'Who owns the synthetic queue?' },
];
export const GUIDE = '# Guide\nThe synthetic window opens on Tuesday.\nOwner: team-one\n';
export const NOTES = '# Notes\nUnrelated synthetic line.\n';
export const CORPUS: ReadonlyMap<string, string> = new Map([
  ['docs/guide.md', GUIDE],
  ['docs/notes.md', NOTES],
]);
export const filesOf = (c: ReadonlyMap<string, string>): Map<string, string> =>
  new Map([...c].map(([k, v]) => [k, sha256Hex(v)]));

/** 收到一次适配器调用时的完整记录(录制传输桩:不联网,只记录并按 `respond` 应答)。 */
export type Sent = {
  purpose: string;
  system: string;
  user: string;
  call_id: string;
  max_output_tokens: number;
};

export const okText = (text: string): ModelResult => ({
  kind: 'ok',
  text,
  usage: { kind: 'exact', input_tokens: 10, output_tokens: 5 },
});
export const finalRefuse = JSON.stringify({ action: 'final', answer: { kind: 'refuse' } });

export type World = {
  env: AnswerEnv;
  prov: Provenance;
  observer: CallObserver;
  sent: Sent[];
  adapterCalls: { n: number };
  pipelineOf(arm: 'wiki' | 'control'): ModelPipeline;
  senderOf(arm: 'wiki' | 'control'): AnswerSender;
  wikiArm(view: WikiView, maxCalls?: number, maxChars?: number): Arm;
  controlArm(maxCalls?: number, maxChars?: number): Arm;
};

/**
 * 答题管线的测试装配(**不经 CLI**,real 开关由 `real` 决定:给了 = 必带来源标签校验 + 出站扫描 + 冻结载荷;适配器是录制传输桩,
 * 不构造任何真传输)。`respond(req, n)`:第 n 次适配器调用(从 0 起)的应答。
 */
export function answerWorld(
  o: {
    respond?: (r: ModelRequest, n: number) => ModelResult | Promise<ModelResult>;
    outbound?: Scanner;
    maxAttempts?: number;
    evalMax?: number;
    corpus?: ReadonlyMap<string, string>;
    questions?: ReadonlyArray<{ id: string; question: string }>;
    /** 不给答题预算端口(装配缺口):答题请求必须 denied{ledger}。 */
    noAnswerBudget?: boolean;
    cap?: number;
    /** 换掉录制桩适配器(如真 HTTP 适配器 + 录制传输):拿到的是同一个审批验证端与答题闸的凭证认领端口。 */
    adapter?: (x: { verifier: AuthVerifier; vouchers: VoucherClaimer }) => ModelAdapter;
    /** 目的地与审批(缺省 = fake 目的地 + 只含 `answer` 的审批)。 */
    dest?: Destination;
    approvals?: Approval[];
  } = {},
): World {
  const env = makeAnswerEnv({
    budget: { call_max_tokens: o.cap ?? 100_000, daily_max_tokens: 10_000_000 },
    evalMax: o.evalMax ?? 5_000_000,
  });
  const corpus = o.corpus ?? CORPUS;
  const qs = o.questions ?? QUESTIONS;
  const prov = createProvenance({
    grantSha256: 'a'.repeat(64),
    corpusSha256: 'b'.repeat(64),
    files: filesOf(corpus),
    templates: { extract_system: EXTRACT_SYSTEM, verify_system: JUDGE_SYSTEM },
    answer: { templates: ANSWER_TEMPLATES, questions: new Map(qs.map((q) => [q.id, q.question])) },
  });
  const dest = o.dest ?? { adapter: 'fake', endpoint: 'none:', account: 'acct' };
  const approvals = createApprovalGate({
    approvals: o.approvals ?? [approvalFor('answer', dest)],
  });
  const vouchers: VoucherClaimer = { claim: (v, x) => env.gate.claimVoucher(v, x) };
  const observer = createCallObserver();
  const sent: Sent[] = [];
  const adapterCalls = { n: 0 };
  const bytes = (s: string): number => new TextEncoder().encode(s).length;
  const recording: ModelAdapter = {
    id: 'fake',
    bound: 'enforced',
    inputUpperBound: (r) => bytes(r.system) + bytes(r.user),
    async call(req) {
      const refused = checkDispatch(req, {
        adapterId: 'fake',
        verifier: approvals,
        vouchers,
        inputUpperBound: (r) => bytes(r.system) + bytes(r.user),
      });
      if (refused) return refused;
      const n = adapterCalls.n++;
      sent.push({
        purpose: req.purpose,
        system: req.system,
        user: req.user,
        call_id: req.call_id,
        max_output_tokens: req.max_output_tokens,
      });
      return o.respond === undefined ? okText(finalRefuse) : o.respond(req, n);
    },
  };
  const adapter = o.adapter?.({ verifier: approvals, vouchers }) ?? recording;
  const sched = new ManualScheduler(env.clock);
  const noMain = {
    // 拒绝层故意与「缺答题端口」的 ledger 不同:答题请求若误走主账本闸,结局看得出来
    reserve: () => Promise.resolve({ kind: 'denied' as const, layer: 'build' as const }),
    settle: () => Promise.reject(new Error('main budget must not be used for answer')),
  };
  const pipelineOf = (arm: 'wiki' | 'control'): ModelPipeline =>
    createModelPipeline({
      budget: noMain,
      ...(o.noAnswerBudget === true
        ? {}
        : { answerBudget: createAnswerBudgetShim({ gate: env.gate, arm, observer }) }),
      approvals,
      adapter,
      clock: env.clock,
      scheduler: sched,
      resolveDestination: () => dest,
      timeoutMs: 120_000,
      maxAttempts: o.maxAttempts ?? 1,
      provenance: prov.gate,
      ...(o.outbound !== undefined ? { outbound: o.outbound } : {}),
      wireFacts: () => ({ protocol: 'fake-replay-1', model: 'synthetic-model' }),
    });
  const senderOf = (arm: 'wiki' | 'control'): AnswerSender =>
    createAnswerSender({
      arm,
      pipeline: pipelineOf(arm),
      provenance: prov,
      runId: 'run-1',
      categories: ['docs'],
      maxOutputTokens: 200,
      observer,
      ...(arm === 'control' ? { corpus } : {}),
    });
  const budget = (calls: number, chars: number) => ({
    max_tool_calls: calls,
    max_read_chars: chars,
  });
  return {
    env,
    prov,
    observer,
    sent,
    adapterCalls,
    pipelineOf,
    senderOf,
    wikiArm: (view, calls = 3, chars = 100_000) =>
      createModelWikiArm({
        model_id: 'synthetic-model',
        budget: budget(calls, chars),
        view,
        sender: senderOf('wiki'),
      }),
    controlArm: (calls = 3, chars = 100_000) =>
      createModelControlArm({
        model_id: 'synthetic-model',
        budget: budget(calls, chars),
        corpus,
        sender: senderOf('control'),
      }),
  };
}

export const act = (o: unknown): string => JSON.stringify(o);
export const toolCall = (tool: string, args: Record<string, unknown> = {}): string =>
  act({ action: 'tool', tool, args });
export const finalAnswer = (answer: Record<string, unknown>): string =>
  act({ action: 'final', answer });
