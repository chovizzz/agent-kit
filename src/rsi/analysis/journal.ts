/**
 * 评估日志(V1.5 块 b;docs/contracts.md R21-25.1 – 25.3):聚合的旁路记录,**不参与任何判定**。
 *
 *  - 本文件只有纯函数与窄端口:行构造(`buildJournalLine`)、写入口(`makeJournalSink`)、只读口(`readJournal`)。文件系统绑定在 `journal-file.ts`。
 *  - 旁路:`journalSink.record` 永不抛错、永不改变调用方的 `StepOutcome`;任何失败(行构造 / 读 / 追加)只记审计 `journal_write_failed`
 *    (审计端口自己抛错也吞掉)。同键 `(candidate_id, segment_seq, look_k)` 只写一行(第二次起跳过)。
 *  - 行 = `RsiEvalJournalLineSchema`(严格对象;无正向字段、正文、路径、项目键、时间戳):写前、读后都过一遍 schema。
 *  - 决策路径(`analysis/**` 其余文件、`personal/**`、`canary/**`)不得引用本模块;读口只给校准报告(块 h)用。
 */
import {
  RsiCandidateIdSchema,
  RsiEvalJournalLineSchema,
  type RsiEvalJournalLine,
} from '../../contracts/rsi.js';
import { canonicalJsonLine } from '../../io/canonical-json.js';
import type { LookResult } from './analyze.js';
import type { AnalysisOutcome } from './run.js';

/** 只追加文件的窄端口:读全文(不存在 = missing;读不了 / 不安全 = 抛错)与追加一段文本 */
export interface JournalFilePort {
  read(): Promise<{ kind: 'missing' } | { kind: 'ok'; text: string }>;
  append(text: string): Promise<void>;
}

export type JournalFailureCause = 'build' | 'read' | 'append';

/** 审计端口:记一条 `journal_write_failed`(审计 detail;不是稳定码、不改退出码)。只带候选 id 与失败阶段,不带原因文本 */
export interface JournalAuditPort {
  journalWriteFailed(info: {
    /** `cause = build` 且 id 未过 `RsiCandidateIdSchema` 时为 `null`(不透传原始文本) */
    candidate_id: string | null;
    cause: JournalFailureCause;
  }): Promise<void> | void;
}

/** 写入口(R21-25.3 的 `journalSink.record(candidateId, outcome)`):永不抛错 */
export interface JournalSink {
  record(candidateId: string, outcome: AnalysisOutcome): Promise<void>;
}

type MetricName = 'c1' | 'c2' | 'c3' | 'c6';

const lastValidLook = (looks: readonly LookResult[]): LookResult | null => {
  for (let i = looks.length - 1; i >= 0; i--) {
    const l = looks[i] as LookResult;
    if (l.valid) return l;
  }
  return null;
};

/**
 * 分析产出 → 一行(R21-25.3:最后一次有效查看)。`unavailable` / `paused` / 无有效查看 → `null`(不写)。
 * 产出形状不合 schema(如指标缺项)→ 抛错,由 sink 记 `journal_write_failed`。
 * `arms`:该次查看前缀上、与主判据同一批分层数据的会话数 / 事件数(`LookResult.arms`),不随后续会话变化。
 */
export function buildJournalLine(
  candidateId: string,
  outcome: AnalysisOutcome,
): RsiEvalJournalLine | null {
  // MUTATION-ANCHOR journal_unavailable_written: 去掉本行的 unavailable / paused 判断
  if (outcome.kind === 'unavailable' || outcome.kind === 'paused') return null;
  // MUTATION-ANCHOR journal_skip_no_harm: 在此对 no_harm / no_decision(或 harm)提前 return null
  const a = outcome.analysis;
  const look = lastValidLook(a.looks);
  if (look === null) return null;
  const metric = (name: MetricName) => {
    const m = look.metrics.find((x) => x.metric === name);
    if (m === undefined) throw new Error('journal_metric_missing');
    return { status: m.status, p: m.p, boundary: m.boundary };
  };
  return RsiEvalJournalLineSchema.parse({
    schema_version: 1,
    candidate_id: candidateId,
    // MUTATION-ANCHOR journal_write_includes_project_key: 在下面这个对象里多放一个 project_key 键(strictObject 即拒)
    segment_seq: a.sensitivity.length,
    look_k: look.k,
    info_time: look.t,
    plan_version: a.plan_version,
    metrics: { c1: metric('c1'), c2: metric('c2'), c3: metric('c3'), c6: metric('c6') },
    // MUTATION-ANCHOR journal_arms_whole_segment: 改回取整段 a.treat_observed / a.primary 计数(不随该次查看前缀)
    arms: look.arms,
  });
}

export const journalKey = (
  l: Pick<RsiEvalJournalLine, 'candidate_id' | 'segment_seq' | 'look_k'>,
) => `${l.candidate_id}|${l.segment_seq}|${l.look_k}`;

export interface JournalRead {
  lines: RsiEvalJournalLine[];
  /** 不合规的行数(空行不算;坏行不进 `lines`,也不让读取失败) */
  bad: number;
}

/** 逐行严格解析;同键重复行只保留第一行(`bad` 不计) */
export function parseJournal(text: string): JournalRead {
  const lines: RsiEvalJournalLine[] = [];
  const seen = new Set<string>();
  let bad = 0;
  for (const raw of text.split('\n')) {
    if (raw === '') continue;
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      bad++;
      continue;
    }
    const p = RsiEvalJournalLineSchema.safeParse(v);
    if (!p.success) {
      bad++;
      continue;
    }
    const k = journalKey(p.data);
    if (seen.has(k)) continue;
    seen.add(k);
    lines.push(p.data);
  }
  return { lines, bad };
}

/** 只读口(给校准报告用;决策路径不得引用):文件不存在 = 空 */
export async function readJournal(file: Pick<JournalFilePort, 'read'>): Promise<JournalRead> {
  const r = await file.read();
  return r.kind === 'missing' ? { lines: [], bad: 0 } : parseJournal(r.text);
}

export function makeJournalSink(file: JournalFilePort, audit: JournalAuditPort): JournalSink {
  // 串行化:同一个 sink 上的并发 record 依次执行,「先读已有键再追加」不会被同键并发穿透
  let tail: Promise<void> = Promise.resolve();
  const run = async (candidateId: string, outcome: AnalysisOutcome): Promise<void> => {
    let cause: JournalFailureCause = 'build';
    try {
      const line = buildJournalLine(candidateId, outcome);
      if (line === null) return;
      cause = 'read';
      const cur = await file.read();
      const text = cur.kind === 'ok' ? cur.text : '';
      // MUTATION-ANCHOR journal_dedupe_off: 去掉下一行的同键跳过
      if (parseJournal(text).lines.some((l) => journalKey(l) === journalKey(line))) return;
      cause = 'append';
      // 撕裂尾(上次写到一半):先补换行,免得新行接在残行后面一起坏掉
      const lead = text !== '' && !text.endsWith('\n') ? '\n' : '';
      await file.append(lead + canonicalJsonLine(line));
    } catch {
      // MUTATION-ANCHOR journal_sink_rethrows: 在本 catch 末尾 throw(sink 违约抛错)
      try {
        await audit.journalWriteFailed({
          candidate_id: RsiCandidateIdSchema.safeParse(candidateId).success ? candidateId : null,
          cause,
        });
      } catch {
        /* 审计也写不了:吞掉,日志是旁路 */
      }
    }
  };
  return {
    record(candidateId, outcome) {
      const p = tail.then(() => run(candidateId, outcome));
      tail = p;
      return p;
    },
  };
}

/**
 * 调用点用的兜底(装配处在**所有转移做完之后**调一次):依次记每条产出;即便注入的 sink 违约抛错(含同步抛错),也不改变调用方的结果、
 * 不让后面的条目被跳过。`sink` 缺省 = 不记。与 `makeJournalSink` 的「永不抛」是两层防线:这里防的是别的实现 / 测试假件。
 */
export async function flushJournal(
  sink: JournalSink | undefined,
  entries: ReadonlyArray<{ id: string; o: AnalysisOutcome }>,
): Promise<void> {
  if (sink === undefined) return;
  for (const e of entries) {
    // MUTATION-ANCHOR journal_failure_blocks_rollback: 去掉下面的 try / catch,让 sink 的错误传出去
    try {
      await sink.record(e.id, e.o);
    } catch {
      /* 旁路 */
    }
  }
}
