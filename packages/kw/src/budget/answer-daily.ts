/**
 * 答题账本的只读聚合(CONTRACT §19.24b,S5.2c-1b):
 * - `AnswerDailyReader`:主账本闸读「答题账本当日合计」(补 §19.16 第 22 / 23 条命名的遗留:主侧写者原先不读答题合计);
 * - `createAnswerQuotaChargedView`:某个额度身份的答题账本已计额(含未结算预留全额),供 `createQuotaBudgetPort` 的「额度尚余」取数;
 * - `AnswerLedgerDir` 端口 + 文件实现 `createFileAnswerLedgerDir`:枚举 `D/eval/answer-ledger/` 下**全部**账本文件。
 *
 * 枚举是严格的:目录里出现账本文件与锁 / 撕裂备份之外的任何名字、符号链接或非普通文件 -> `E_LEDGER_CORRUPT{reason:'answer_dir_entry'}`,**不跳过、不当 0**
 * (跳过 = 少算已用额度 = 越额放行)。目录不存在只在「父目录是目录、叶子 lstat 同为不存在、前后两次父目录 realpath 一致」时算空;其余读取失败一律上抛。
 * 加锁:逐本「取答题锁 -> 重放 -> 立即释放」(任一时刻最多一把答题锁;调用方已持主账本锁时锁序 = 主 -> 答₁ < 答₂ ...,与答题闸 `reserve` 的「主 -> 自己那本」同向,无环)。
 * 只读:不追加任何行(文件版 `withLock` 进锁时仍会修复撕裂尾部,与既有重放口径相同)。
 */
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import { FsNotFoundError, identityOf } from '../ports/fs.js';
import { answerChargedOf, answerQuotaCharged, createFileAnswerLedger } from './answer-ledger.js';
import type { AnswerLedgerPort, FileAnswerLedgerDeps } from './answer-ledger.js';
import { isQuotaId } from './answer-row.js';

export type AnswerDailySnapshot = {
  /** 全部答题账本里最大的末次预留日(无预留 = null);主侧据它与自己的末次预留日取大,时钟回拨不重置日额度。 */
  readonly lastDay: string | null;
  /** 全部答题账本在某日(预留所属日)的已计额之和(已结算 = 结算额,未结算 = 预留全额)。 */
  chargedOn(day: string): number;
};
export interface AnswerDailyReader {
  snapshot(): Promise<AnswerDailySnapshot>;
}

/** 答题账本目录的窄端口:列出已存在的账本(额度身份,按字节序)与按额度身份打开某一本。 */
export interface AnswerLedgerDir {
  list(): Promise<readonly string[]>;
  open(quotaId: string): AnswerLedgerPort;
}

const corrupt = (reason: string): KwError => new KwError('E_LEDGER_CORRUPT', { reason });

export function createAnswerDailyReader(dir: AnswerLedgerDir): AnswerDailyReader {
  return {
    async snapshot(): Promise<AnswerDailySnapshot> {
      const ids = [...(await dir.list())].sort();
      const byDay = new Map<string, number>();
      let lastDay: string | null = null;
      for (const id of ids) {
        await dir.open(id).withLock((tx) => {
          const st = tx.replay();
          if (st.lastDay !== null && (lastDay === null || st.lastDay > lastDay))
            lastDay = st.lastDay;
          for (const r of st.res.values()) {
            const sum = (byDay.get(r.reserve.day) ?? 0) + answerChargedOf(r);
            if (!Number.isSafeInteger(sum)) throw corrupt('answer_sum');
            byDay.set(r.reserve.day, sum);
          }
          return Promise.resolve();
        });
      }
      return { lastDay, chargedOn: (day) => byDay.get(day) ?? 0 };
    },
  };
}

/** 某额度身份的答题账本已计额(账本尚不存在 = 0;读取失败原样上抛,由调用方 fail-closed)。 */
export function createAnswerQuotaChargedView(dir: AnswerLedgerDir): {
  charged(quotaId: string): Promise<number>;
} {
  return {
    async charged(quotaId: string): Promise<number> {
      if (!isQuotaId(quotaId)) throw corrupt('answer_quota_id');
      if (!(await dir.list()).includes(quotaId)) return 0;
      return dir.open(quotaId).withLock((tx) => Promise.resolve(answerQuotaCharged(tx.replay())));
    },
  };
}

const LEDGER_NAME = /^([0-9a-f]{64})\.jsonl$/;
// 同目录里账本自己留下的附属名:锁(含获取时的临时名、回收的陈旧名与回收互斥目录)与撕裂尾部备份。其余名字一律异常
const SIDE_NAME =
  /^[0-9a-f]{64}\.(?:lock(?:\.(?:tmp|stale)-[A-Za-z0-9-]+|\.reclaim)?|jsonl\.torn-[A-Za-z0-9-]+)$/;

export type FileAnswerLedgerDirDeps = {
  fs: FsPort;
  clock: Clock;
  /** 答题账本目录 `D/eval/answer-ledger`(绝对规范路径)。 */
  dir: string;
  lock: FileAnswerLedgerDeps['lock'];
  checkLeaf: FileAnswerLedgerDeps['checkLeaf'];
  maxBytes?: number;
};

export function createFileAnswerLedgerDir(d: FileAnswerLedgerDirDeps): AnswerLedgerDir {
  const parent = d.dir.slice(0, Math.max(d.dir.lastIndexOf('/'), 1));
  async function parentReal(): Promise<string> {
    try {
      const real = await d.fs.realpath(parent);
      if ((await d.fs.lstat(real)).kind !== 'dir') throw corrupt('answer_dir_unreadable');
      return real;
    } catch (e) {
      if (e instanceof KwError) throw e;
      throw corrupt('answer_dir_unreadable');
    }
  }
  return {
    open: (quotaId) =>
      createFileAnswerLedger({
        fs: d.fs,
        clock: d.clock,
        dir: d.dir,
        quotaId,
        lock: d.lock,
        checkLeaf: d.checkLeaf,
        ...(d.maxBytes !== undefined ? { maxBytes: d.maxBytes } : {}),
      }),
    async list(): Promise<readonly string[]> {
      const before = await parentReal();
      let st;
      try {
        st = await d.fs.lstat(d.dir);
      } catch (e) {
        if (!(e instanceof FsNotFoundError)) throw corrupt('answer_dir_unreadable');
        // 缺目录:仅当父链前后一致时才算空(账本尚不存在);否则读取期间父目录被换走,不当 0
        // MUTATION-ANCHOR: M-QUOTA-ANSWER-DIR-STRICT(缺目录 / 父链变化当 0 -> 目录被换走时额度归零,缺目录用例红)
        if ((await parentReal()) !== before) throw corrupt('answer_dir_changed');
        return [];
      }
      if (st.kind !== 'dir') throw corrupt('answer_dir_unreadable');
      let names: string[] = [];
      try {
        const dh = await d.fs.opendir(d.dir);
        try {
          if (dh.identity !== identityOf(st)) throw corrupt('answer_dir_changed');
          const entries = await dh.readdir();
          const ids: string[] = [];
          for (const e of entries) {
            const m = LEDGER_NAME.exec(e.name);
            if (m !== null) {
              // MUTATION-ANCHOR: M-QUOTA-ANSWER-DIR-KIND(账本名的非普通文件 / 链接被跳过或当账本读 -> 目录条目类型用例红)
              if (e.kind !== 'file') throw corrupt('answer_dir_entry');
              ids.push(m[1] as string);
            } else if (SIDE_NAME.test(e.name)) {
              if (e.kind === 'symlink') throw corrupt('answer_dir_entry');
            } else {
              // MUTATION-ANCHOR: M-QUOTA-ANSWER-DIR-ENTRY(陌生名字被跳过 -> 未知文件里的已用额度被漏算,answer_dir_entry 用例红)
              throw corrupt('answer_dir_entry');
            }
          }
          names = ids;
        } finally {
          await dh.close();
        }
      } catch (e) {
        if (e instanceof KwError) throw e;
        throw corrupt('answer_dir_unreadable');
      }
      if ((await parentReal()) !== before) throw corrupt('answer_dir_changed');
      return names.sort();
    },
  };
}
