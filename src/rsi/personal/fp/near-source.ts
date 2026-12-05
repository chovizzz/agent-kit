/**
 * 否决批次的 `near_fp` 来源(D3c;设计稿 v4 §4.1a;W0-35第 1 条取代「账类批次元信息 `near_fp = []` 的硬写」):
 * `forVeto(rec)` 对「含 `blacklist_veto` 的批次」给出 `ready{near}` 或 `deferred{why}`,**绝不回落 `[]` 占位**。
 *  - 能力非 `ready`(`unwired` / `key_unavailable` / `algo_unfrozen`)→ `deferred`:撤销凭据照常立即写(保护优先),账 / 墓碑 / 冷却随该批次延后,待能力 `ready` 后由
 *    `recoverTerminalEffects` 两遍重算再落(同键、同批内容,不产生 `key_conflict`:之前没有写过这一批);
 *  - 能力 `ready`:**从私有仓库 HEAD 的原子文件重算**(权威记录里没有正文):读不到 / 读失败 / 解析不了 / 正文 sha256 与记录的 `content_sha256` 不符 → `deferred`;
 *    producer 的输出越界(> 64 项、非 8 位小写十六进制、含重复)→ `deferred`(跨边界运行时校验,不让账写入层的 `effects_meta_missing` 抛进回滚执行器)。
 * 能力判定经**操作级快照**(`NearFpCapabilitySource.snapshot()`,每次 `forVeto` 恰取一次;消费者只用 `nearFpDenial` 读快照,不自行读 key)。
 * 错误面:除丢锁(`RsiLockError('lock_lost')` 与 `PersonalLockLost`)原样抛之外,**一切失败都返回 `deferred`,不抛**(否则凭据写会被连带阻塞)。
 * 端口类型在 `personal/near-port.ts`(适配器只依赖它)。本文件不 import 存储核与写出口;**生产未接线**(两处装配点各加一行归 D3d)。
 */
import type { HeadAtomReader } from '../facts/facts-ports.js';
import { parseHead } from '../facts/facts-pure.js';
import {
  isLockLoss,
  copyNearFp,
  type NearDeferWhy,
  type NearFpSource,
  type NearVerdict,
} from '../near-port.js';
import type { NearFpProducer } from './fp-ports.js';
import { nearFpDenial, type NearFpCapabilitySource } from './near-capability.js';

export interface NearFpSourceDeps {
  /** 能力快照端口(每次 `forVeto` 取一次) */
  capability: NearFpCapabilitySource;
  /** 近似指纹产生方(key 已内含;装配处按 `fp.key` 构造) */
  producer: NearFpProducer;
  /** 私有仓库 HEAD 里该候选的原子文件全文(读不到 = `null`;读失败抛错) */
  headAtoms: HeadAtomReader;
}

const CAP_WHY = {
  unwired: 'capability_unwired',
  key_unavailable: 'capability_key_unavailable',
  algo_unfrozen: 'capability_algo_unfrozen',
  ready: 'capability_failed',
} as const;

export function makeNearFpSource(d: NearFpSourceDeps): NearFpSource {
  const defer = (why: NearDeferWhy): NearVerdict => ({ kind: 'deferred', why });
  return {
    async forVeto(rec): Promise<NearVerdict> {
      let denial: ReturnType<typeof nearFpDenial>;
      try {
        denial = nearFpDenial(await d.capability.snapshot());
      } catch (e) {
        if (isLockLoss(e)) throw e;
        return defer('capability_failed');
      }
      if (denial !== null) return defer(CAP_WHY[denial.state]);
      let text: string | null;
      try {
        text = await d.headAtoms.read(rec);
      } catch (e) {
        if (isLockLoss(e)) throw e;
        return defer('head_unreadable');
      }
      if (text === null) return defer('head_absent');
      const relPath = rec.target_paths[0];
      const head = relPath === undefined ? null : parseHead(text, relPath);
      if (head === null) return defer('head_unparseable');
      if (head.sha256 !== rec.content_sha256) return defer('head_content_mismatch');
      let raw: readonly string[];
      try {
        raw = d.producer.compute(head.body);
      } catch (e) {
        if (isLockLoss(e)) throw e;
        return defer('producer_failed');
      }
      // 输出的校验与复制也在保护范围内:读 length / 元素抛普通错误 = `deferred`(丢锁原样抛),不让端口契约被工厂自己破坏
      try {
        const near = copyNearFp(raw);
        return near === null ? defer('producer_invalid') : { kind: 'ready', near };
      } catch (e) {
        if (isLockLoss(e)) throw e;
        return defer('producer_invalid');
      }
    },
  };
}
