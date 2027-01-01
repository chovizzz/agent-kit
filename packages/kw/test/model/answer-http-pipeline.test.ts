import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { httpAdapterFactories } from '../../src/adapters/registry.js';
import { ANSWER_RES_OPEN } from '../../src/eval/answer-prompt.js';
import { evalPlanFromEstimate } from '../../src/cli/real-eval-estimate.js';
import type { Approval, ValidatedConfig } from '../../src/config/types.js';
import { projectionOf } from '../../src/eval/estimate-input.js';
import { ReadMeter } from '../../src/eval/meter.js';
import type { WikiView } from '../../src/eval/answerer.js';
import type { WireResponse } from '../../src/ports/http.js';
import { KwError } from '../../src/ports/errors.js';
import { claudeVendor, gatewayVendor, responsesVendor } from '../adapters/vendors.js';
import type { Vendor } from '../adapters/wire-suite.js';
import { answerWorld, finalRefuse, toolCall } from '../helpers/answer-pipe-env.js';
import type { World } from '../helpers/answer-pipe-env.js';
import { approvalFor } from '../helpers/model-env.js';
import { holds } from '../helpers/prop.js';
import { settled } from '../helpers/settled.js';

/**
 * CONTRACT §19.26-c6:答题请求走**真链路**——答题臂 -> 发送端口 -> 管线(来源 / 审批 / 答题额度预留)-> 真 HTTP 适配器 -> 录制传输。
 * 全部离线(`example.invalid`,合成凭据)。两组不变量:
 *  - 审批或额度不过 = 零请求、零读密钥;
 *  - eval 估算 >= 账本里的预留 >= 实际请求体字节(三个编解码,任意模型名长度、题面与读入内容)。
 */
type Variant = { id: 'gateway' | 'claude-api'; protocol?: 'responses'; vendor: Vendor };
const VARIANTS: Array<[string, Variant]> = [
  ['gateway chat', { id: 'gateway', vendor: gatewayVendor }],
  ['gateway responses', { id: 'gateway', protocol: 'responses', vendor: responsesVendor }],
  ['claude-api', { id: 'claude-api', vendor: claudeVendor }],
];
const ENDPOINT = 'https://example.invalid/v1';
const ROLE = { extract: 'm-x', verify: 'm-v', curate: 'm-c' };
const OUT_CAP = 200; // answerWorld 的发送端口固定用这个输出上限
const bytes = (s: string): number => new TextEncoder().encode(s).length;
const view: WikiView = {
  readPage: () => Promise.reject(new KwError('E_PAGE_UNKNOWN')),
  readFact: () => Promise.reject(new KwError('E_FACT_UNKNOWN')),
};

type Opts = {
  models?: typeof ROLE;
  answerModel?: string;
  approvals?: Approval[];
  cap?: number;
  evalMax?: number;
  maxAttempts?: number;
  noAnswerBudget?: boolean;
  question?: string;
  corpus?: ReadonlyMap<string, string>;
  /** 第 n 次发送的应答(从 0 起):状态码 + 文本;缺省 = 200 + 最终拒答。 */
  reply?: (n: number) => { status: number; text: string };
};
function httpWorld(v: Variant, o: Opts = {}) {
  const dest = { adapter: v.id, endpoint: ENDPOINT, account: 'acct' };
  const bodies: string[] = [];
  let keyReads = 0;
  const w = answerWorld({
    dest,
    approvals: o.approvals ?? [approvalFor('answer', dest)],
    cap: o.cap ?? 1_000_000,
    ...(o.evalMax !== undefined ? { evalMax: o.evalMax } : {}),
    ...(o.maxAttempts !== undefined ? { maxAttempts: o.maxAttempts } : {}),
    ...(o.noAnswerBudget !== undefined ? { noAnswerBudget: o.noAnswerBudget } : {}),
    ...(o.question !== undefined ? { questions: [{ id: 'q-1', question: o.question }] } : {}),
    ...(o.corpus !== undefined ? { corpus: o.corpus } : {}),
    adapter: ({ verifier, vouchers }) =>
      httpAdapterFactories[v.id]({
        ...(v.protocol !== undefined ? { protocol: v.protocol } : {}),
        models: o.models ?? ROLE,
        answerModel: o.answerModel ?? 'm-answer',
        temperature: 0.123456789,
        verifier,
        vouchers,
        transport: {
          post: (_e, req): Promise<WireResponse> => {
            const r = o.reply?.(bodies.length) ?? { status: 200, text: finalRefuse };
            bodies.push(req.body);
            return Promise.resolve({
              status: r.status,
              headers: {},
              body: new TextEncoder().encode(
                JSON.stringify(v.vendor.ok(r.text, v.vendor.usage(1, 1))),
              ),
            });
          },
        },
        secret: () => {
          keyReads++;
          return 'synthetic-credential';
        },
      }),
  });
  return { w, dest, bodies, keyReads: () => keyReads };
}
const rowsOf = async (w: World) => [
  ...(await w.env.answer.withLock((tx) => Promise.resolve(tx.replay()))).res.values(),
];
const ask = (w: World) =>
  w.senderOf('wiki').send({
    arm: 'wiki',
    query: { id: 'q-alpha', question: 'ignored by sender' },
    ordinal: 0,
    round: 1,
    transcript: [],
  });

describe.each(VARIANTS)('按闸放行:%s', (_n, v) => {
  it('审批 + 额度都在 -> 一次发送、一行预留且已结算;请求体用答题模型名', async () => {
    const e = httpWorld(v);
    expect(await ask(e.w)).toEqual({ kind: 'ok', text: finalRefuse });
    expect(e.bodies).toHaveLength(1);
    expect(v.vendor.readReq(JSON.parse(e.bodies[0] as string)).model).toBe('m-answer');
    const rows = await rowsOf(e.w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.settle).toMatchObject({ charged: 2, reason: 'exact' });
  });
  it('重试由同一管线承担:503 后成功 = 两次发送、两行预留', async () => {
    const e = httpWorld(v, {
      maxAttempts: 2,
      reply: (n) => ({ status: n === 0 ? 503 : 200, text: finalRefuse }),
    });
    expect((await ask(e.w)).kind).toBe('ok');
    expect(e.bodies).toHaveLength(2);
    expect(await rowsOf(e.w)).toHaveLength(2);
  });
  it('没有审批 / 没有额度 -> 零请求、零读密钥、零预留行', async () => {
    const dest = { adapter: v.id, endpoint: ENDPOINT, account: 'acct' };
    const cases: Array<[string, Opts, string]> = [
      ['一条审批都没有', { approvals: [] }, 'denied:approval'],
      [
        '只批了 extract / verify',
        { approvals: [approvalFor('extract', dest), approvalFor('verify', dest)] },
        'denied:approval',
      ],
      [
        'answer 批给了另一个端点',
        { approvals: [approvalFor('answer', { ...dest, endpoint: 'https://other.invalid/v1' })] },
        'denied:approval',
      ],
      [
        'answer 审批已过期',
        { approvals: [approvalFor('answer', { ...dest, expires_at: '2026-01-01T00:00:00Z' })] },
        'denied:approval',
      ],
      ['没接答题额度端口', { noAnswerBudget: true }, 'denied:ledger'],
      ['单笔上限不够', { cap: 100 }, 'denied:call'],
      ['评测额度不够', { evalMax: 100 }, 'denied:build'],
    ];
    for (const [name, o, why] of cases) {
      const e = httpWorld(v, o);
      expect(await ask(e.w), name).toEqual({ kind: 'failed', why });
      expect(e.bodies, name).toHaveLength(0);
      expect(e.keyReads(), name).toBe(0);
      expect(await rowsOf(e.w), name).toHaveLength(0);
    }
  });
});

/** 与运行期同一份配置 / 题集 / 臂预算,经生产的 eval 计划构造点得到估算(不在测试里另写一套)。 */
function planOf(
  v: Variant,
  i: {
    models: typeof ROLE;
    answerModel: string;
    question: string;
    calls: number;
    chars: number;
    retry: number;
    callMax: number;
  },
) {
  const cfg = {
    model: {
      adapter: v.id,
      ...(v.protocol !== undefined ? { protocol: v.protocol } : {}),
      models: i.models,
      answer_model: i.answerModel,
      retry: { max_attempts: i.retry },
      params: { max_output_tokens: OUT_CAP },
      budget: { call_max_tokens: i.callMax },
    },
  } as unknown as ValidatedConfig;
  return evalPlanFromEstimate({
    cfg,
    lock: {
      arms: {
        model_id: i.answerModel,
        budget: { max_tool_calls: i.calls, max_read_chars: i.chars },
      },
      sample_size: 1,
    } as Parameters<typeof evalPlanFromEstimate>[0]['lock'],
    lockSha256: 'c'.repeat(64),
    projection: projectionOf([{ question: i.question }]),
    buildPlanSha256: 'd'.repeat(64),
  });
}

type Case = {
  models: typeof ROLE;
  answerModel: string;
  question: string;
  content: string;
  pad: number;
  calls: number;
  fail: boolean;
  /** wiki 臂:缺省发对照臂的 read(它不认,走错误文案);`true` = 发 read_page 真读到页面。 */
  wikiRead?: boolean;
};
/** 跑一题两臂,核三层:逐臂计划总额 >= 预留之和;逐臂单笔最大预留被计划的单笔判定覆盖;每笔预留 >= 该次请求体字节。返回发送次数。 */
async function checkCase(v: Variant, c: Case): Promise<number> {
  const path = 'docs/case.md';
  const retry = c.fail ? 2 : 1;
  // 每轮一份整文(块头 + 正文);另留 10 个字符,最短内容下 wiki 臂的错误文案也读得下
  const chars = c.calls * (c.content.length + path.length + 17);
  let sends = 0;
  // 两臂的读动作不同:对照臂 read(path),wiki 臂 read_page(id);先跑对照臂,`wikiRead` 时再切换
  let action = toolCall('read', { path });
  const pages: WikiView = {
    ...view,
    readPage: () => Promise.resolve({ text: c.content }),
  };
  const e = httpWorld(v, {
    models: c.models,
    answerModel: c.answerModel,
    question: c.question,
    corpus: new Map([[path, c.content]]),
    maxAttempts: retry,
    // 每轮都读整份文件(额度几乎用满);`fail` 时每轮第一次尝试回 503
    reply: () => ({
      status: c.fail && sends++ % 2 === 0 ? 503 : 200,
      text: '\n'.repeat(c.pad) + action,
    }),
  });
  const meter = () => new ReadMeter({ max_tool_calls: c.calls, max_read_chars: chars });
  const q = { id: 'q-1', question: c.question } as never;
  await settled(e.w.controlArm(c.calls, chars).run(q, meter()));
  if (c.wikiRead === true) action = toolCall('read_page', { id: 'pages/case.md' });
  const controlSends = e.bodies.length;
  await settled(e.w.wikiArm(pages, c.calls, chars).run(q, meter()));
  // wiki 臂真读到了页面:它最后一次请求的用户载荷里,工具结果段就是页面原文(控制字符不预先转义)
  if (c.wikiRead === true && c.calls > 0) {
    const last = v.vendor.readReq(JSON.parse(e.bodies.slice(controlSends).at(-1) as string));
    expect(last.user).toContain(ANSWER_RES_OPEN + c.content);
  }
  const rows = (await rowsOf(e.w)).map((r) => r.reserve);
  // 不是空转:两臂都真的跑满轮数(control 每轮读文件;wiki 每轮是无效动作或读页),每笔预留恰一次发送
  expect(rows).toHaveLength(2 * (c.calls + 1) * retry);
  expect(e.bodies).toHaveLength(rows.length);
  for (const [i, r] of rows.entries())
    expect(r.input_upper, `第 ${i} 笔`).toBeGreaterThanOrEqual(bytes(e.bodies[i] as string));
  for (const arm of ['wiki', 'control'] as const) {
    const mine = rows.filter((r) => r.arm === arm);
    const est = planOf(v, {
      models: c.models,
      answerModel: c.answerModel,
      question: c.question,
      calls: c.calls,
      chars,
      retry,
      // 单笔上限比本臂实际最大预留少 1:估算必须已判超(估算的末轮上界 >= 实际最大预留)
      callMax: Math.max(...mine.map((r) => r.tokens)) - 1,
    });
    expect(arm === 'wiki' ? est.wikiOverCall : est.controlOverCall, arm).toBe(true);
    const total = mine.reduce((n, r) => n + r.tokens, 0);
    expect(est.plan.tokens[`answer_${arm}` as const] * retry, arm).toBeGreaterThanOrEqual(total);
  }
  return rows.length;
}

describe.each(VARIANTS)('估算 >= 预留 >= 请求体字节:%s', (_n, v) => {
  // 长度跨度让「答题名最长」与「角色名最长」都出现;答题名受计划形状约束(不含控制字符,至多 128 码元)
  const name = fc.string({
    unit: fc.constantFrom('a', 'Z', '9', '-', '.', '/', '"', '\\', '中', '😀'),
    minLength: 1,
    maxLength: 400,
  });
  const answerName = fc.string({
    unit: fc.constantFrom('a', '9', '-', '"', '\\', '中'),
    minLength: 1,
    maxLength: 128,
  });
  // 读入内容:良构文本(孤立代理项的摘录签发即拒),含转义膨胀最坏的控制字符
  const content = fc.string({
    unit: fc.constantFrom('\u0001', '"', '\\', '\n', 'a', '中', '😀'),
    minLength: 1,
    maxLength: 300,
  });
  const question = fc.oneof(
    fc.string({ unit: 'binary', maxLength: 300 }),
    fc.string({ unit: fc.constantFrom('\u0000', '\u001f', '\ud800', '"'), maxLength: 600 }),
  );
  it('属性:任意模型名长度、题面(含控制字符 / 孤立代理项)、读入内容与重试', async () => {
    let sent = 0;
    await holds(
      fc.asyncProperty(
        fc.record({
          models: fc.record({ extract: name, verify: name, curate: name }),
          answerModel: answerName,
          question,
          content,
          pad: fc.integer({ min: 0, max: 3000 }),
          calls: fc.integer({ min: 0, max: 3 }),
          fail: fc.boolean(),
          wikiRead: fc.boolean(),
        }),
        async (c) => {
          sent += await checkCase(v, c);
        },
      ),
      { numRuns: 40 },
    );
    expect(sent).toBeGreaterThan(40);
  }, 60_000);
  const base: Case = {
    models: ROLE,
    answerModel: 'm-answer',
    question: 'When does it open?',
    content: 'x',
    pad: 0,
    calls: 0,
    fail: false,
  };
  it('M-C6-ANSWER-BOUND-NAMES:答题名远长于角色名(反过来亦然)', async () => {
    // 空题面 + 三字节字符的最长答题名:估算的其他余量(约 270 字节)盖不住漏掉这个名字的差额(约 380 字节)
    await checkCase(v, { ...base, question: '', answerModel: '中'.repeat(128) });
    await checkCase(v, { ...base, models: { ...ROLE, extract: 'e'.repeat(9000) } });
  });
  it('M-C6-QUESTION-DOUBLE-ENCODE:整题都是控制字符 / 孤立代理项(两次编码后每码元 7 字节)', async () => {
    await checkCase(v, { ...base, question: '\u0001'.repeat(3000) });
    await checkCase(v, { ...base, question: '\ud800'.repeat(3000), calls: 2 });
  });
  it('读入内容整份都是控制字符(原文进载荷,只转义一次,每码元 6 字节)', async () => {
    const long = { ...base, content: '\u0001'.repeat(3000), calls: 2 };
    await checkCase(v, long);
    await checkCase(v, { ...long, wikiRead: true });
  });
});
