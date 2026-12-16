import { KwError, isKwError } from '../ports/errors.js';
import type { FactRecord } from '../render/types.js';
import { parseAnswerAction } from './answer-action.js';
import type { FinalAnswer, ToolCall } from './answer-action.js';
import { ANSWER_ERRORS, ANSWER_MAX_TOOL_CALLS } from './answer-prompt.js';
import type { AnswerErrorCode } from './answer-prompt.js';
import type { WikiView } from './answerer.js';
import type { Arm, AnswerQuery, ArmAnswer } from './arms.js';
import type { CorpusText } from './control.js';
import type { ArmBudget, ReadMeter } from './meter.js';

/**
 * 两个模型驱动的答题臂(CONTRACT §19.16 续三,S5.3b-3b):多轮受限工具循环。每轮一次发送(经注入的 `AnswerSender`,
 * 组合根把它接到完整 `ModelPipeline`:来源标签 / 出站扫描 / 答题额度闸 / 审批都在那一侧),模型回一个严格 JSON 动作;
 * 工具在本地执行,**每个非最终动作恰占一次工具额度**(无效动作、越界路径、解析失败同样占一次:唯一口径),
 * 结果先经 `ReadMeter.read()`(超限抛 `E_EVAL_BUDGET`,该次不交付),再进入下一轮的上下文。模型轮数 ≤ `max_tool_calls + 1`。
 *
 * 判分侧数据隔离:`run(q)` 的第一步把题目**显式投影**成新对象 `{id, question}`(只取两键,运行时丢弃其余自有键,不靠结构类型),
 * 之后的所有代码只见这份投影——事实键 / 标准答案 / 来源引用在这里就已不可达。
 * 依赖闸:本文件不 import 模型 / 适配器 / 预算 / 审批(只引 `eval/` 内部与端口无关的类型),发送端口在此本地声明。
 */

/** 发给模型的题目:显式投影,只有这两个字段。 */
export type ModelAnswerQuery = { readonly id: string; readonly question: string };

export type ExcerptBlock = {
  /** 锁内文件的规范路径(与语料表的键一致)。 */
  file: string;
  /** `read` = 整个文件文本;`grep` = 命中行 `<行号>:<行文本>`,以换行连接。 */
  body: string;
  derivation: 'read' | 'grep';
};
export type AnswerToolResult =
  | { kind: 'wiki'; text: string }
  | { kind: 'excerpt'; blocks: readonly ExcerptBlock[] }
  | { kind: 'error'; code: AnswerErrorCode };
export type AnswerTurn = { output: string; result: AnswerToolResult };

export type AnswerRoundRequest = {
  arm: 'wiki' | 'control';
  query: ModelAnswerQuery;
  /** 本臂内第几道题(从 0 起):组合根据此造出唯一的调用 id,不使用题目 id。 */
  ordinal: number;
  /** 本题第几轮(从 1 起)。 */
  round: number;
  transcript: readonly AnswerTurn[];
};
export type AnswerRoundResult = { kind: 'ok'; text: string } | { kind: 'failed'; why: string };
/** 发送端口(窄):组合根实现;臂拿不到管线 / 预算 / 适配器。 */
export interface AnswerSender {
  send(r: AnswerRoundRequest): Promise<AnswerRoundResult>;
}

export type ModelArmHooks = {
  /** 模型调用未得到文本(被拒 / 拒答 / 协议错误等):按错记,不缩分母;只上报,不影响判分口径。 */
  onFailure?: (f: { arm: 'wiki' | 'control'; id: string; why: string }) => void;
};

/** `read` 工具单文件上限(UTF-16 码元数,≈ 256 KiB 的文本)。 */
export const ANSWER_READ_MAX_CHARS = 262_144;
const HEADER = 'file: ';
const INVALID_OUTPUT = '{"action":"invalid"}';

/** 与载荷拼装一致的结果文本长度(用于计量):块头一行 + 正文,块之间一个换行。 */
export const excerptLength = (blocks: readonly ExcerptBlock[]): number =>
  blocks.reduce((n, b) => n + HEADER.length + b.file.length + 1 + b.body.length, 0) +
  Math.max(0, blocks.length - 1);

const lengthOf = (r: AnswerToolResult): number =>
  r.kind === 'wiki'
    ? r.text.length
    : r.kind === 'excerpt'
      ? excerptLength(r.blocks)
      : ANSWER_ERRORS[r.code].length;

const checkBudget = (b: ArmBudget): void => {
  if (
    !Number.isSafeInteger(b.max_tool_calls) ||
    b.max_tool_calls < 0 ||
    b.max_tool_calls > ANSWER_MAX_TOOL_CALLS
  )
    throw new KwError('E_EVAL_ARMS', { reason: 'tool_calls_cap' });
};

const fail = (arm: 'wiki' | 'control', id: string, why: string, h: ModelArmHooks): never => {
  h.onFailure?.({ arm, id, why });
  throw new KwError('E_EVAL_BUDGET', { reason: 'model_failed' });
};

type Tools = {
  exec(c: ToolCall): Promise<AnswerToolResult>;
  finish(a: FinalAnswer): ArmAnswer;
};

/** 两臂共用的轮次循环(工具集与最终答案的落点由 `tools` 给出)。 */
async function drive(
  arm: 'wiki' | 'control',
  budget: ArmBudget,
  sender: AnswerSender,
  hooks: ModelArmHooks,
  ordinal: number,
  query: ModelAnswerQuery,
  meter: ReadMeter,
  tools: Tools,
): Promise<ArmAnswer> {
  const transcript: AnswerTurn[] = [];
  // MUTATION-ANCHOR: M-S53B3B-ROUND-CAP(轮数上限写大 / 去掉 -> 模型轮数超过 max_tool_calls + 1)
  const maxRounds = budget.max_tool_calls + 1;
  for (let round = 1; round <= maxRounds; round++) {
    const r = await sender.send({ arm, query, ordinal, round, transcript: [...transcript] });
    if (r.kind !== 'ok') return fail(arm, query.id, r.why, hooks);
    const act = parseAnswerAction(arm, r.text);
    if (act.kind === 'final') return tools.finish(act.answer);
    // 最后一轮(第 max_tool_calls + 1 轮)工具额度已用完,只能是最终答案:在执行工具**之前**停,不做读盘 / 全语料扫描
    // MUTATION-ANCHOR: M-S53B3B-NO-EXEC-OVER-BUDGET(先执行再计量 -> 额度耗尽后仍真的执行一次工具)
    if (round === maxRounds) break;
    // 无效动作与工具调用一样占一次工具额度(固定错误文案,不回显模型原文)
    const result: AnswerToolResult =
      act.kind === 'invalid' ? { kind: 'error', code: act.code } : await tools.exec(act.call);
    // MUTATION-ANCHOR: M-S53B3B-TOOL-BUDGET-METER(工具结果不经计量 -> 超过 max_read_chars / max_tool_calls 的结果仍被交付给模型)
    meter.read(lengthOf(result));
    // 无效动作:不把模型原文(可能超长 / 含任意内容)回灌,换成固定占位
    transcript.push({ output: act.kind === 'invalid' ? INVALID_OUTPUT : r.text, result });
  }
  throw new KwError('E_EVAL_BUDGET', { reason: 'rounds' });
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** wiki 臂:工具 = `facts_index` / `read_page(id)` / `read_fact(id)`;最终答案引用的事实必须是本题读过的。 */
export function createModelWikiArm(o: {
  model_id: string;
  budget: ArmBudget;
  view: WikiView;
  sender: AnswerSender;
  hooks?: ModelArmHooks;
}): Arm {
  checkBudget(o.budget);
  const hooks = o.hooks ?? {};
  let ordinal = 0;
  return {
    name: 'wiki',
    model_id: o.model_id,
    budget: o.budget,
    async run(q: AnswerQuery, meter: ReadMeter): Promise<ArmAnswer> {
      // MUTATION-ANCHOR: M-S53B3B-ANSWER-NO-ORACLE(整条题目对象 / fact_key 传给下游 -> 判分侧数据进入发送上下文)
      const query: ModelAnswerQuery = Object.freeze({
        id: String(q.id),
        question: String(q.question),
      });
      const my = ordinal++;
      const facts = new Map<string, FactRecord>();
      const notFound = (e: unknown): boolean =>
        isKwError(e, 'E_PAGE_UNKNOWN') || isKwError(e, 'E_FACT_UNKNOWN');
      return drive('wiki', o.budget, o.sender, hooks, my, query, meter, {
        async exec(c): Promise<AnswerToolResult> {
          try {
            if (c.tool === 'facts_index')
              return { kind: 'wiki', text: (await o.view.readPage('facts.json')).text };
            if (c.tool === 'read_page')
              return { kind: 'wiki', text: (await o.view.readPage(c.id)).text };
            if (c.tool === 'read_fact') {
              const rec = await o.view.readFact(c.id);
              facts.set(c.id, rec);
              return { kind: 'wiki', text: JSON.stringify(rec) };
            }
          } catch (e) {
            if (notFound(e)) return { kind: 'error', code: 'not_found' };
            throw e; // 篡改 / 读失败等不是「没有这页」:向外传播,不吞
          }
          return { kind: 'error', code: 'unknown_tool' };
        },
        finish(a): ArmAnswer {
          if (a.kind !== 'answer') return { kind: a.kind };
          if (!('fact' in a)) return { kind: 'refuse' };
          const rec = facts.get(a.fact);
          const cur =
            rec?.outcome === 'current' ? rec.rows.find((r) => r.status === 'current') : undefined;
          // 证据取自本题读到的事实记录(判分侧对冻结快照字节独立重解析;未读过的事实 = 无证据 = 引用不成立)
          const items =
            cur === undefined ? [] : (cur.evidence as unknown as Array<Record<string, unknown>>);
          return {
            kind: 'answer',
            value: a.value,
            evidence: { kind: 'wiki', items: items.filter(isRecord) },
          };
        },
      });
    },
  };
}

/**
 * grep 命中行的块:定串、大小写不敏感。**逐行**核渲染长度:累计将超过 `limit`(剩余读入额度)时立即停止并报 `overflow`
 * (调用方据此按预算耗尽处理,不交付被静默截断的部分结果;结果构造本身也受 `limit` 约束)。
 */
function grepBlocks(
  corpus: CorpusText,
  pattern: string,
  limit: number,
): { blocks: ExcerptBlock[]; overflow: boolean } {
  const p = pattern.toLowerCase();
  const out: ExcerptBlock[] = [];
  let total = 0;
  for (const file of [...corpus.keys()].sort()) {
    const base = excerptLength([{ file, body: '', derivation: 'grep' }]);
    const sep = out.length === 0 ? 0 : 1;
    const lines: string[] = [];
    let bodyLen = 0;
    const all = (corpus.get(file) as string).split('\n');
    for (const [ix, line] of all.entries()) {
      if (!line.toLowerCase().includes(p)) continue;
      const item = `${ix + 1}:${line}`;
      const add = item.length + (lines.length === 0 ? 0 : 1);
      // MUTATION-ANCHOR: M-S53B3B-GREP-OUTPUT-CAP(去掉产出上限 -> grep 在超出剩余读入额度之后仍继续构造 / 静默截断)
      if (total + sep + base + bodyLen + add > limit) return { blocks: out, overflow: true };
      lines.push(item);
      bodyLen += add;
    }
    if (lines.length === 0) continue;
    out.push({ file, body: lines.join('\n'), derivation: 'grep' });
    total += sep + base + bodyLen;
  }
  return { blocks: out, overflow: false };
}

/** 对照臂:工具 = `grep(pattern)`(字面量子串)/ `read(path)`(路径必须精确属于锁内语料表)。 */
export function createModelControlArm(o: {
  model_id: string;
  budget: ArmBudget;
  corpus: CorpusText;
  sender: AnswerSender;
  hooks?: ModelArmHooks;
}): Arm {
  checkBudget(o.budget);
  const hooks = o.hooks ?? {};
  let ordinal = 0;
  return {
    name: 'control',
    model_id: o.model_id,
    budget: o.budget,
    async run(q: AnswerQuery, meter: ReadMeter): Promise<ArmAnswer> {
      const query: ModelAnswerQuery = Object.freeze({
        id: String(q.id),
        question: String(q.question),
      });
      const my = ordinal++;
      return drive('control', o.budget, o.sender, hooks, my, query, meter, {
        exec(c): Promise<AnswerToolResult> {
          if (c.tool === 'grep') {
            const left = Math.max(0, o.budget.max_read_chars - meter.chars());
            const { blocks, overflow } = grepBlocks(o.corpus, c.pattern, left);
            if (overflow) meter.read(left + 1); // 必抛 E_EVAL_BUDGET:超出剩余额度的结果不交付
            return Promise.resolve(
              blocks.length === 0
                ? { kind: 'error', code: 'not_found' }
                : { kind: 'excerpt', blocks },
            );
          }
          if (c.tool === 'read') {
            // MUTATION-ANCHOR: M-S53B3B-ACTION-PATH-LOCKSET(路径不按锁内集合精确匹配 -> 模型可读锁外路径 / 别名)
            const text = o.corpus.get(c.path);
            if (text === undefined || text.length > ANSWER_READ_MAX_CHARS)
              return Promise.resolve({ kind: 'error', code: 'path_not_allowed' });
            return Promise.resolve({
              kind: 'excerpt',
              blocks: [{ file: c.path, body: text, derivation: 'read' }],
            });
          }
          return Promise.resolve({ kind: 'error', code: 'unknown_tool' });
        },
        finish(a): ArmAnswer {
          if (a.kind !== 'answer') return { kind: a.kind };
          if (!('path' in a)) return { kind: 'refuse' };
          return {
            kind: 'answer',
            value: a.value,
            evidence: { kind: 'raw', path: a.path, quote: a.quote },
          };
        },
      });
    },
  };
}
