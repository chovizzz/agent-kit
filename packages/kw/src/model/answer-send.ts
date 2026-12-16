import type { CallObserver } from '../budget/answer-shim.js';
import type { AnswerRoundRequest, AnswerRoundResult, AnswerSender } from '../eval/arms-model.js';
import type { ModelPipeline } from '../ports/model.js';
import type { SourceRecord } from '../ports/provenance.js';
import type { Provenance } from './provenance.js';

/** 报告里允许出现的错误码形状;不符的一律写 `other`。 */
const SHORT_CODE = /^[a-z0-9_]{1,48}$/;

/**
 * 答题发送端口的实现(CONTRACT §19.16 续三):臂只给「题 id + 本题已有的轮次」,这里把每个字节都换成**本实例签发的来源记录**
 * (题 = `frozen_question`;上一轮输出 / wiki 文本 = `derived_from`;对照臂摘录 = `approved_corpus_chunk`;错误 = 受控模板),
 * 再经完整 `ModelPipeline`(来源校验 -> 出站扫描(装配给了扫描器时;夹具 + fake 的装配与夹具 build 一样不给)-> 审批预检 -> 答题额度预留 -> 适配器)发送。臂没有任何办法让未签发的字节进入请求。
 *
 * 观测:每次 `pipeline.call` 记一笔 `initiated`;真走到预留的尝试由预算垫片记 `reserved`(见 `budget/answer-shim.ts`)。
 * 任何非 `ok` 的结局都折成 `failed{why}`(固定短码,不含正文):`denied:<层>` / `policy_refusal` / `retryable:<原因>` / `protocol_error:<码>` / `usage_unknown`。
 * `protocol_error`(含 http_403)与 `policy_refusal` 是两回事:前者按失败计,不当作「应拒答命中」。
 */
export function createAnswerSender(d: {
  arm: 'wiki' | 'control';
  pipeline: ModelPipeline;
  provenance: Pick<
    Provenance,
    | 'recordQuestion'
    | 'recordOutput'
    | 'recordWiki'
    | 'recordExcerpt'
    | 'recordToolError'
    | 'answerSend'
  >;
  /** 本次评测运行 id(= 管线的 `buildId`,答题账本的 `run_id`)。 */
  runId: string;
  categories: string[];
  maxOutputTokens: number;
  observer: CallObserver;
  /** 对照臂:锁内语料(路径 -> 文本),签发摘录记录时对锁重新核对;wiki 臂不需要。 */
  corpus?: ReadonlyMap<string, string>;
}): AnswerSender {
  const p = d.provenance;
  return {
    async send(r: AnswerRoundRequest): Promise<AnswerRoundResult> {
      if (r.arm !== d.arm) return { kind: 'failed', why: 'arm_mismatch' };
      const q = p.recordQuestion(r.query.id);
      if (q === null) return { kind: 'failed', why: 'question_not_frozen' };
      const turns: Array<{ output: SourceRecord; result: SourceRecord }> = [];
      for (const t of r.transcript) {
        const output = p.recordOutput(q, d.arm, t.output);
        const res = t.result;
        const result =
          res.kind === 'wiki'
            ? p.recordWiki(q, res.text)
            : res.kind === 'error'
              ? p.recordToolError(q, res.code)
              : p.recordExcerpt(
                  q,
                  res.blocks.map((b) => ({
                    file: b.file,
                    fileText: d.corpus?.get(b.file) ?? '',
                    body: b.body,
                    derivation: b.derivation,
                  })),
                );
        if (output === null || result === null) return { kind: 'failed', why: 'record' };
        turns.push({ output, result });
      }
      const callId = `${d.arm}-q${r.ordinal}-r${r.round}`;
      d.observer.initiated(d.arm, callId);
      const out = await d.pipeline.call(
        {
          purpose: 'answer',
          max_output_tokens: d.maxOutputTokens,
          call_id: callId,
          send: p.answerSend(d.arm, q, turns),
        },
        { buildId: d.runId, categories: d.categories },
      );
      switch (out.kind) {
        case 'ok':
          return { kind: 'ok', text: out.text };
        case 'denied':
          return { kind: 'failed', why: `denied:${out.layer}` };
        case 'policy_refusal':
          return { kind: 'failed', why: 'policy_refusal' };
        case 'retryable':
          return { kind: 'failed', why: `retryable:${out.cause}` };
        case 'protocol_error':
          // MUTATION-ANCHOR: M-S53B3B-WHY-SHORT-CODE(原样拼接 -> 适配器给的任意长文本进入报告)
          return {
            kind: 'failed',
            why: `protocol_error:${SHORT_CODE.test(out.code) ? out.code : 'other'}`,
          };
        case 'usage_unknown':
          return { kind: 'failed', why: 'usage_unknown' };
      }
    },
  };
}
