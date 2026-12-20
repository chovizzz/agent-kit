/**
 * 发送端口的来源标签类型(CONTRACT §19.16,S5.3b-2「G11 前半」)。只含类型,零运行时依赖。
 *
 * 两样东西要分清(§12-5):
 * - `SourceRecord`:**生成记录**,由产生该制品的阶段在产出时签发(内容寻址,可在同一进程内复用);
 * - `SourceTag`:**单次发送标签**,绑 `purpose + call_id + attempt + 槽位`,每次尝试由生成记录重新签发,消费方不得补签。
 * 二者都是不透明品牌类型:运行时只认签发它们的 `Provenance` 实例登记的对象(`WeakMap`),
 * 结构相同的对象字面量 / `Object.create` / 序列化往返的副本都不被承认。
 * `WeakMap` 登记只证明「本实例签过」,不证明「本次发送获准」——后者由 `ProvenanceGate.verify` 的槽位 / 字节 / 上下文校验承担。
 */
import type { JudgeRequest } from './types.js';

export type SendPurpose = 'extract' | 'verify' | 'answer';
export type TagKind =
  | 'controlled_template'
  | 'approved_corpus_chunk'
  | 'derived_from'
  | 'frozen_question'
  /** 合成批(§19.26-w5):只绑冻结对集内某一对的规范摘要(`model/synthetic-provenance.ts` 签发)。 */
  | 'approved_synthetic_pair';

declare const recordBrand: unique symbol;
declare const tagBrand: unique symbol;
export type SourceRecord = {
  readonly [recordBrand]: true;
  readonly kind:
    'chunk' | 'candidate' | 'question' | 'output' | 'excerpt' | 'wiki' | 'toolerr' | 'pair';
};
export type SourceTag = { readonly [tagBrand]: true; readonly kind: TagKind };

/** 按用途的专用发送规格:调用方只给来源证据,不给 system / user 正文。 */
export type SendSpec =
  | { readonly send: 'extract'; readonly chunk: SourceRecord }
  | {
      /**
       * 答题(S5.3b-3b):一道题的第 k 轮请求 = 冻结题 + 前 k-1 轮的(模型输出, 工具结果)记录。**没有任何文本字段**:
       * 正文由拼装器按固定槽位表生成,每个字节都由本实例签发的记录支撑。
       */
      readonly send: 'answer';
      readonly arm: 'wiki' | 'control';
      readonly question: SourceRecord;
      readonly turns: ReadonlyArray<{
        readonly output: SourceRecord;
        readonly result: SourceRecord;
      }>;
    }
  | {
      readonly send: 'verify';
      readonly chunk: SourceRecord;
      readonly candidate: SourceRecord;
      readonly request: JudgeRequest;
    }
  | {
      /**
       * 合成批判定(§19.26-w5):`pair` = 冻结对集内某一对的生成记录(只由 `SyntheticProvenance` 按对集签发);`request` 必须逐字节等于该对的判定请求。
       * 与 `verify` 同属 `verify` 用途,但只被合成实例的闸承认;真语料实例对它一律拒(用途不符)。
       */
      readonly send: 'synthetic_verify';
      readonly pair: SourceRecord;
      readonly request: JudgeRequest;
    };

/** 带来源的请求:**没有** `system` / `user` / `paths` 字段(类型上没有,运行时多余键一律拒)。 */
export type TaggedModelRequest = {
  purpose: 'extract' | 'verify' | 'answer';
  max_output_tokens: number;
  call_id: string;
  send: SendSpec;
};

export type PayloadSlot = {
  readonly slot: string;
  readonly target: 'system' | 'user';
  /** 在 `target` 串里的半开区间 `[start, end)`;同一 target 的槽位必须首尾相接、恰好铺满。 */
  readonly start: number;
  readonly end: number;
  readonly tag: SourceTag;
};

/** 路径熵豁免区间:只由拼装器在生成 `file: <路径>` 头行时记录;`system` 无豁免。 */
export type ExemptRange = { readonly slot: 'user'; readonly start: number; readonly end: number };

/**
 * 一次尝试的**冻结最终有效载荷**:来源校验、出站扫描、预留估算、授权凭证与适配器入参都从它取字段(§12-4)。
 * 深冻结、一次生成;重试重新生成并重新校验。
 */
export type FinalPayload = {
  readonly purpose: 'extract' | 'verify' | 'curate' | 'answer';
  readonly system: string;
  readonly user: string;
  readonly max_output_tokens: number;
  readonly call_id: string;
  readonly attempt: number;
  /** 管线为本次尝试独立生成的令牌(每次尝试一个新对象):标签绑定它,同号的另一次装配的标签不通用。 */
  readonly attempt_nonce: object;
  readonly destination: {
    readonly adapter: string;
    readonly endpoint: string;
    readonly account: string;
  };
  readonly adapter: string;
  readonly protocol: string;
  readonly model: string;
  readonly tags: readonly PayloadSlot[];
  readonly exempt: readonly ExemptRange[];
};

/** 内部拒绝原因(只用于测试定位;对外一律折成 `denied{layer:'provenance'}`,不落账)。 */
export type ProvenanceDenyReason =
  | 'no_send'
  | 'shape'
  | 'purpose'
  | 'layout'
  | 'tag'
  | 'attempt'
  | 'context'
  | 'bytes'
  | 'chain'
  | 'exempt'
  | 'record';

export type AssembleResult =
  | {
      ok: true;
      system: string;
      user: string;
      tags: readonly PayloadSlot[];
      exempt: readonly ExemptRange[];
    }
  | { ok: false; reason: ProvenanceDenyReason };

export type VerifyResult = { ok: true } | { ok: false; reason: ProvenanceDenyReason };

/** 管线侧的窄端口:只有「装配」与「校验」,拿不到签发生成记录的入口。 */
export interface ProvenanceGate {
  /**
   * 入口一次性固定发送规格及其数据:返回深冻结的副本(记录引用保持不变,判定请求被深拷贝并冻结);形状不符 -> null。
   * 管线对每次调用只 `capture` 一次,重试只换尝试令牌、重新签发标签,**不再读调用方的原对象**。
   */
  capture(send: SendSpec): SendSpec | null;
  assemble(
    send: SendSpec,
    ctx: {
      purpose: 'extract' | 'verify' | 'answer';
      call_id: string;
      attempt: number;
      nonce: object;
    },
  ): AssembleResult;
  verify(payload: FinalPayload): VerifyResult;
}
