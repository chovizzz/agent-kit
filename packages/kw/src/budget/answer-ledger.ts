import { acquireOwnedLock } from '../lock/owned-lock.js';
import type { OwnedLockOptions } from '../lock/owned-lock.js';
import { SmallFileError, readSmallFile, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { Clock, FsPort } from '../ports/fs.js';
import { FsExistsError, FsNotFoundError } from '../ports/fs.js';
import { bytesEqual, splitComplete } from '../util/bytes.js';
import { canonicalJson, decodeStrict, utf8 } from '../util/hash.js';
import { attemptKey, unsettledCharge } from './accounting.js';
import {
  ANSWER_LEDGER_VERSION,
  isQuotaId,
  validateAnswerRow,
  validateAnswerSettleAgainst,
} from './answer-row.js';
import type {
  AnswerArm,
  AnswerEntry,
  AnswerReserveRow,
  AnswerRow,
  AnswerSettleRow,
} from './answer-row.js';
import { ZERO_HASH, hashOfLine, verifyLink } from './ledger-core.js';

/**
 * 答题账本的状态、重放、盖章与两种实现(文件 / 内存)(CONTRACT §19.16 续)。
 * 与 `ledger.ts`(主账本)平行:同一套「规范 JSON + 哈希链 + 撕裂尾部修复 + OwnedLock」语义,行模式不同(`answer-row.ts`)。
 */

export type AnswerRes = { reserve: AnswerReserveRow; settle?: AnswerSettleRow };
export type AnswerState = {
  lastSeq: number;
  lastHash: string;
  rows: AnswerRow[];
  /** key = attemptKey(run_id, call_id, attempt) */
  res: Map<string, AnswerRes>;
  lastDay: string | null;
  /** 已见到合法的 `a_open` 首行。 */
  opened: boolean;
};

export const emptyAnswerState = (): AnswerState => ({
  lastSeq: 0,
  lastHash: ZERO_HASH,
  rows: [],
  res: new Map(),
  lastDay: null,
  opened: false,
});

const corrupt = (reason: string, seq?: number): KwError =>
  new KwError('E_LEDGER_CORRUPT', seq === undefined ? { reason } : { reason, seq });

const ENTRY_T = new Set(['a_open', 'a_reserve', 'a_settle', 'a_deny']);

/** 状态转移校验(不改状态):首行必须是 a_open 且只能是首行;重复 reserve / 无 reserve 的 settle / 重复 settle / settle 与 reserve 不一致。 */
function assertTransition(st: AnswerState, row: AnswerRow, quotaId: string): void {
  if (row.t === 'a_open') {
    if (st.lastSeq !== 0) throw corrupt('open_misplaced', row.seq);
    if (row.quota_id !== quotaId) throw corrupt('quota_mismatch', row.seq);
    return;
  }
  if (!st.opened) throw corrupt('open_missing', row.seq);
  if (row.t === 'a_reserve') {
    if (st.res.has(attemptKey(row.run_id, row.call_id, row.attempt)))
      throw corrupt('duplicate_reserve', row.seq);
  } else if (row.t === 'a_settle') {
    const rec = st.res.get(attemptKey(row.run_id, row.call_id, row.attempt));
    if (rec === undefined) throw corrupt('settle_without_reserve', row.seq);
    if (rec.settle !== undefined) throw corrupt('double_settle', row.seq);
    validateAnswerSettleAgainst(rec.reserve, row);
  }
}

function applyRow(st: AnswerState, row: AnswerRow, quotaId: string): void {
  validateAnswerRow(row);
  assertTransition(st, row, quotaId);
  if (row.t === 'a_open') st.opened = true;
  else if (row.t === 'a_reserve') {
    st.res.set(attemptKey(row.run_id, row.call_id, row.attempt), { reserve: row });
    if (st.lastDay === null || row.day > st.lastDay) st.lastDay = row.day;
  } else if (row.t === 'a_settle') {
    (st.res.get(attemptKey(row.run_id, row.call_id, row.attempt)) as AnswerRes).settle = row;
  }
}

export type AnswerReplayed = {
  state: AnswerState;
  tornTail: string;
  tornBytes: Uint8Array;
  goodBytes: number;
};

const lossyDecoder = new TextDecoder();

/** 全量重放并校验(同主账本 §7.4):规范 JSON、seq 连续、prev 链接、字段合法、首行 a_open 且额度身份与文件主名一致。 */
export function replayAnswerBytes(bytes: Uint8Array, quotaId: string): AnswerReplayed {
  const st = emptyAnswerState();
  const { complete, tail } = splitComplete(bytes);
  const tornTail = tail.length === 0 ? '' : lossyDecoder.decode(tail);
  if (complete.length === 0) return { state: st, tornTail, tornBytes: tail, goodBytes: 0 };
  let text: string;
  try {
    text = decodeStrict(complete);
  } catch {
    throw corrupt('utf8_invalid');
  }
  for (const line of text.slice(0, -1).split('\n')) {
    const seq = st.lastSeq + 1;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      throw corrupt('unparsable', seq);
    }
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) throw corrupt('shape', seq);
    const row = obj as AnswerRow;
    if (
      typeof row.seq !== 'number' ||
      typeof row.prev !== 'string' ||
      typeof row.ts !== 'string' ||
      typeof row.t !== 'string' ||
      !ENTRY_T.has(row.t)
    )
      throw corrupt('shape', seq);
    if (canonicalJson(row) !== line) throw corrupt('not_canonical', seq);
    verifyLink(row, seq, st.lastHash);
    applyRow(st, row, quotaId);
    st.rows.push(row);
    st.lastSeq = seq;
    st.lastHash = hashOfLine(line);
  }
  return { state: st, tornTail, tornBytes: tail, goodBytes: complete.length };
}

export const replayAnswerText = (text: string, quotaId: string): AnswerReplayed =>
  replayAnswerBytes(utf8(text), quotaId);

/** 盖章:返回整行(含 \n)与新行对象;写前校验字段与状态转移,非法条目不落盘、不改状态。 */
export function stampAnswerRow(
  st: AnswerState,
  entry: AnswerEntry,
  ts: string,
  quotaId: string,
): { line: string; row: AnswerRow } {
  const row = { ...entry, seq: st.lastSeq + 1, prev: st.lastHash, ts } as AnswerRow;
  try {
    validateAnswerRow(row);
    assertTransition(st, row, quotaId);
  } catch (e) {
    if (e instanceof KwError)
      throw new KwError('E_INTERNAL', {
        reason: 'ledger_entry_invalid',
        cause: String(e.detail['reason'] ?? ''),
      });
    throw e;
  }
  return { line: canonicalJson(row) + '\n', row };
}

export function absorbAnswer(st: AnswerState, row: AnswerRow, line: string, quotaId: string): void {
  applyRow(st, row, quotaId);
  st.rows.push(row);
  st.lastSeq = row.seq;
  st.lastHash = hashOfLine(line.endsWith('\n') ? line.slice(0, -1) : line);
}

// ---- 记账(纯函数;与主账本同口径:已结算 = 结算额,未结算(含崩溃遗留)= 预留全额) ----

export const answerChargedOf = (r: AnswerRes): number =>
  r.settle !== undefined ? r.settle.charged : unsettledCharge(r.reserve.tokens);

/** 答题账本里某日(预留所属日)已计额。 */
export function answerDailyCharged(st: AnswerState, day: string): number {
  let n = 0;
  for (const r of st.res.values()) if (r.reserve.day === day) n += answerChargedOf(r);
  return n;
}

/** 某次评测运行(run_id)已计额。 */
export function answerRunCharged(st: AnswerState, runId: string): number {
  let n = 0;
  for (const r of st.res.values()) if (r.reserve.run_id === runId) n += answerChargedOf(r);
  return n;
}

/**
 * 整个账本文件(= 一个额度身份)内全部 run 的已计额:答题闸 `capScope:'quota'` 的比较对象(CONTRACT §19.24b,S5.2c-1b)。
 * 文件本就按额度身份分文件,所以这里不再按 run 过滤;含未结算预留全额(崩溃遗留不减账)。
 */
export function answerQuotaCharged(st: AnswerState): number {
  let n = 0;
  for (const r of st.res.values()) n += answerChargedOf(r);
  return n;
}

/** 当前未过期的未结算预留数(过期后不占并发名额,但仍占 token 额度;与主账本 `activeReservations` 同口径)。 */
export function activeAnswerReservations(st: AnswerState, nowMs: number): number {
  let n = 0;
  for (const r of st.res.values())
    if (r.settle === undefined && Date.parse(r.reserve.deadline) > nowMs) n++;
  return n;
}

// ---- 端口 ----

export interface AnswerLedgerTx {
  replay(): AnswerState;
  /**
   * 追加一行(含 fsync);空账本的第一次追加会先写 `a_open`;持有者复核在内部做。同一事务内的并发追加按调用顺序逐条执行。
   * 必须在 `withLock` 的回调返回前等到结果;回调结束后事务即关闭,再调用一律拒(零写入)。
   */
  append(entry: Exclude<AnswerEntry, { t: 'a_open' }>): Promise<void>;
}
export interface AnswerLedgerPort {
  /** 锁超时抛 E_LEDGER_BUSY;持锁期间不调用模型、不做网络。 */
  withLock<T>(fn: (tx: AnswerLedgerTx) => Promise<T>): Promise<T>;
}

// ---- 内存实现(测试;与文件实现同一套重放 / 盖章 / 撕裂语义) ----

export type MemoryAnswerLedger = AnswerLedgerPort & { text(): string; setText(t: string): void };

export function createMemoryAnswerLedger(
  clock: Clock,
  quotaId: string,
  initial = '',
): MemoryAnswerLedger {
  let text = initial;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    text: () => text,
    setText(t: string) {
      text = t;
    },
    withLock<T>(fn: (tx: AnswerLedgerTx) => Promise<T>): Promise<T> {
      const run = async (): Promise<T> => {
        let r = replayAnswerText(text, quotaId);
        if (r.tornTail !== '') {
          text = text.slice(0, text.length - r.tornTail.length);
          r = replayAnswerText(text, quotaId);
        }
        const state = r.state;
        const put = (entry: AnswerEntry): void => {
          const { line, row } = stampAnswerRow(state, entry, clock.now().toISOString(), quotaId);
          text += line;
          absorbAnswer(state, row, line, quotaId);
        };
        return fn({
          replay: () => state,
          async append(entry): Promise<void> {
            if (!state.opened) put({ t: 'a_open', ver: ANSWER_LEDGER_VERSION, quota_id: quotaId });
            put(entry);
          },
        });
      };
      const p = tail.then(run, run);
      tail = p.catch(() => undefined);
      return p;
    },
  };
}

// ---- 文件实现 ----

/**
 * 答题账本(及其 `.torn-*` 备份)的读取上限(字节):持锁读取不得把任意大的文件整份读入内存(再解码、重放)。
 * 超限 -> `E_LEDGER_CORRUPT{reason:'ledger_too_large'}`:不追加、不截断、不签发预留。
 */
/** 结算行相对预留行的长度余量(字节):写入侧预留结算空间用。 */
const SETTLE_SLACK = 128;
export const ANSWER_LEDGER_MAX_BYTES = 16 * 1024 * 1024;

export type FileAnswerLedgerDeps = {
  fs: FsPort;
  clock: Clock;
  /** 答题账本目录 `D/eval/answer-ledger`(须已存在,权限由组合根 / PathGuard 保证)。 */
  dir: string;
  /** 额度身份(64 位十六进制):文件主名,同时写进首行并在每次重放时核对。 */
  quotaId: string;
  lock: Omit<OwnedLockOptions, 'fs' | 'clock' | 'path' | 'timeoutMs'> & { timeoutMs?: number };
  /** 打开写入 / 追加已有文件前的叶子检查(PathGuard.checkLeaf);不存在的叶子应通过。**必填**:省略会让守卫被装配静默跳过。 */
  checkLeaf: (path: string) => Promise<void>;
  /** 账本文件字节上限(读写两侧同一个值);缺省 `ANSWER_LEDGER_MAX_BYTES`。测试可调小。 */
  maxBytes?: number;
};

/**
 * 追加 / 截断前的叶子防线(§3.1「答题账本文件」行):已存在的叶子必须是普通文件(符号链接、FIFO、目录一律拒);
 * `nlink` 大于 1 或底层不报 `nlink` 一律拒(`output_hardlink`,与封存层同口径与同错误形态)。叶子不存在放行(走 `create_excl`)。
 */
async function assertSingleLinkLeaf(fs: FsPort, file: string): Promise<void> {
  let st;
  try {
    st = await fs.lstat(file);
  } catch (e) {
    if (e instanceof FsNotFoundError) return;
    throw e;
  }
  if (st.kind !== 'file') throw new KwError('E_PATH_LEAF', { path: file, reason: st.kind });
  // MUTATION-ANCHOR: M-S53B3-ANSWER-NLINK-GUARD(去掉 -> 答题账本与别处文件共享 inode 时追加改到另一个名字下的对象)
  if (st.nlink === undefined || st.nlink > 1)
    throw new KwError('E_REAL_CORPUS_GATE', { reason: 'output_hardlink' });
}

export function createFileAnswerLedger(d: FileAnswerLedgerDeps): AnswerLedgerPort {
  if (!isQuotaId(d.quotaId)) throw new KwError('E_INTERNAL', { reason: 'answer_quota_id' });
  if (typeof d.checkLeaf !== 'function')
    throw new KwError('E_INTERNAL', { reason: 'answer_check_leaf_missing' });
  const maxBytes = d.maxBytes ?? ANSWER_LEDGER_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new KwError('E_INTERNAL', { reason: 'answer_max_bytes' });
  const file = `${d.dir}/${d.quotaId}.jsonl`;
  const prefix = `${d.quotaId}.jsonl.torn-`;

  const readBytes = async (): Promise<Uint8Array> => {
    try {
      // MUTATION-ANCHOR: M-S53B3-ANSWER-READ-CAP(读取不带上限 -> 超大的账本文件在持锁期间整份读入内存)
      return (await readSmallFile(d.fs, file, maxBytes)) ?? new Uint8Array(0);
    } catch (e) {
      // 非普通文件 / 身份反复变化 / 过大:账本不可读 -> 上抛,绝不当作空账本(空账本 = 额度充足)
      if (e instanceof SmallFileError)
        throw new KwError('E_LEDGER_CORRUPT', { reason: `ledger_${e.reason}` });
      throw e;
    }
  };

  async function repairTorn(tailBytes: Uint8Array, goodBytes: number): Promise<void> {
    const dh = await d.fs.opendir(d.dir);
    let existing: string[];
    try {
      existing = (await dh.readdir()).filter((e) => e.name.startsWith(prefix)).map((e) => e.name);
    } finally {
      await dh.close();
    }
    let have: string | null = null;
    for (const name of existing) {
      // 备份只需与撕裂尾部逐字节比较:比尾部更大的备份不可能相等,超限读取即视为不等(不整份读入)
      let b: Uint8Array | null;
      try {
        b = await readSmallFile(d.fs, `${d.dir}/${name}`, tailBytes.length);
      } catch (e) {
        if (e instanceof SmallFileError && e.reason === 'too_large') continue;
        throw e;
      }
      if (b !== null && bytesEqual(b, tailBytes)) have = name;
    }
    if (have !== null) {
      const bf = await d.fs.open(`${d.dir}/${have}`, 'append');
      try {
        await d.fs.fsync(bf);
      } finally {
        await d.fs.close(bf);
      }
      await d.fs.fsyncDir(d.dir);
    } else {
      const stamp = d.clock.now().toISOString().replace(/[-:.]/g, '');
      for (let n = 0; ; n++) {
        const name = `${d.dir}/${prefix}${stamp}${n === 0 ? '' : `-${n}`}`;
        try {
          await writeNewFile(d.fs, name, tailBytes);
          break;
        } catch (e) {
          if (!(e instanceof FsExistsError)) throw e;
        }
      }
      await d.fs.fsyncDir(d.dir);
    }
    await d.checkLeaf(file);
    await assertSingleLinkLeaf(d.fs, file);
    const fd = await d.fs.open(file, 'append');
    try {
      await d.fs.ftruncate(fd, goodBytes);
      await d.fs.fsync(fd);
    } finally {
      await d.fs.close(fd);
    }
  }

  return {
    async withLock<T>(fn: (tx: AnswerLedgerTx) => Promise<T>): Promise<T> {
      const lock = await acquireOwnedLock({
        ...d.lock,
        fs: d.fs,
        clock: d.clock,
        path: `${d.dir}/${d.quotaId}.lock`,
        timeoutMs: d.lock.timeoutMs ?? 10_000,
      }).catch((e: unknown) => {
        if (e instanceof KwError && e.code === 'E_LOCK_TIMEOUT') throw new KwError('E_LEDGER_BUSY');
        throw e;
      });
      let queue: Promise<void> = Promise.resolve();
      let closed = false;
      try {
        let r = replayAnswerBytes(await readBytes(), d.quotaId);
        if (r.tornBytes.length > 0) {
          await repairTorn(r.tornBytes, r.goodBytes);
          r = replayAnswerBytes(await readBytes(), d.quotaId);
          if (r.tornBytes.length > 0) throw corrupt('torn_repair_failed');
        }
        const state = r.state;
        let size = r.goodBytes;
        let uncertain = false;
        let exists = false;
        try {
          await d.fs.lstat(file);
          exists = true;
        } catch (e) {
          if (!(e instanceof FsNotFoundError)) throw e;
        }
        const put = async (entry: AnswerEntry): Promise<void> => {
          // 上一次写入结果不确定(写 / fsync / 目录同步中途失败)后,本事务的链头已不可信:不得继续追加,须重新取锁重放
          // MUTATION-ANCHOR: M-S53B3-TX-POISON(去掉不确定态标记 -> 回调捕获同步错误后再追加,同一链头被写两次,下次重放被拒)
          if (uncertain) throw new KwError('E_INTERNAL', { reason: 'answer_tx_uncertain' });
          await lock.assertHeld(); // 围栏:外部可见写入前复核
          const { line, row } = stampAnswerRow(
            state,
            entry,
            d.clock.now().toISOString(),
            d.quotaId,
          );
          const lineBytes = utf8(line).length;
          // 写入侧上限:写端不得产出读端必拒的账本。预留还要给每一笔未结算预留(含本笔)留出结算行的空间(以预留行长度 + 余量为界)
          // 除结算行本身(它用的就是被留出的空间)外,任何追加(含 a_deny)都不得吃掉已承诺给未结算预留的结算空间
          let need = size + lineBytes;
          if (row.t !== 'a_settle') {
            for (const rec of state.res.values())
              if (!rec.settle) need += utf8(canonicalJson(rec.reserve)).length + SETTLE_SLACK;
            if (row.t === 'a_reserve') need += lineBytes + SETTLE_SLACK;
          }
          // MUTATION-ANCHOR: M-S53B3-ANSWER-WRITE-CAP(写入侧不核大小 -> 账本越过读取上限后,结算与用量读取全部被挡在门外)
          if (need > maxBytes)
            throw new KwError('E_LEDGER_CORRUPT', { reason: 'ledger_too_large' });
          await d.checkLeaf(file);
          uncertain = true;
          let fd: number;
          if (!exists) {
            try {
              fd = await d.fs.open(file, 'create_excl', 0o600);
            } catch (e) {
              if (e instanceof FsExistsError) throw corrupt('file_appeared');
              throw e;
            }
          } else {
            await assertSingleLinkLeaf(d.fs, file);
            try {
              fd = await d.fs.open(file, 'append');
            } catch (e) {
              if (e instanceof FsNotFoundError) throw corrupt('file_vanished');
              throw e;
            }
          }
          try {
            await d.fs.write(fd, utf8(line));
            await d.fs.fsync(fd);
          } finally {
            await d.fs.close(fd);
          }
          // 目录项持久化屏障:**每次写入**返回前都 fsync 目录。不能只在「新建文件 / 仅有 a_open」时做:
          // 目录同步可以连续失败多次,而每次失败前行已写入,下一次重入看到的行数只增不减,按行数判断迟早漏掉
          // MUTATION-ANCHOR: M-S53B3-ANSWER-DIR-SYNC(去掉每次写入后的目录同步 -> 目录同步失败过的账本,下一次新键预留在目录项未持久化时即放行)
          await d.fs.fsyncDir(d.dir);
          exists = true;
          size += lineBytes;
          uncertain = false;
          absorbAnswer(state, row, line, d.quotaId);
        };
        // 同一事务里的追加串行执行:盖章(取链头)到吸收新行之间有多个 await,重叠的追加会用同一个链头写出两行
        // MUTATION-ANCHOR: M-S53B3-TX-SERIAL(去掉串行 -> 并发追加都返回成功,下次重放才因链断被拒)
        const tx: AnswerLedgerTx = {
          replay: () => state,
          async append(entry): Promise<void> {
            // MUTATION-ANCHOR: M-S53B3-TX-CLOSED(不关入口 -> 逸出的事务对象在放锁期间通过持有者复核,放锁之后才写入)
            if (closed) throw new KwError('E_INTERNAL', { reason: 'answer_tx_closed' });
            const p = queue.then(async () => {
              if (!state.opened)
                await put({ t: 'a_open', ver: ANSWER_LEDGER_VERSION, quota_id: d.quotaId });
              await put(entry);
            });
            queue = p.catch(() => undefined); // 只用于排队;失败仍由下面的 await 交给调用方(漏等则成为未处理拒绝,不静默)
            await p;
          },
        };
        return await fn(tx);
      } finally {
        closed = true; // 先关入口,再等已接收的追加:放锁之后不得再有写入
        await queue;
        await lock.release();
      }
    },
  };
}

// ---- 同模型证明(读账本行,不读臂的自报;§19.5 订正后的取证口径) ----

export type ArmObservation = {
  /** 该臂发起过的调用笔数(含首笔就在预留之前被拒的;由调用点的独立观测器记,不依赖账本)。 */
  initiated: number;
  /** 其中真的走到预留的笔数(每次预留含每次重试各一笔)。 */
  reserved: number;
};
export type IdentityProof = {
  /** `absent` = 有调用发起但某臂一行预留都没有:缺证明,**不得**据此判通过。 */
  identity_proof: 'ok' | 'absent';
  rows: Record<AnswerArm, number>;
};

/**
 * 重放得到的账本状态 + 独立观测 -> 同模型证明。失败分开报(`E_EVAL_ARMS{reason:'model', part}`):
 * `no_calls`(某臂根本没有发起调用:程序错误)/ `coverage`(观测到的预留笔数与账本行数对不上:缺行 / 多行 / 重复行 / 跨 run 行都落在这里,
 * 且按**该 run** 的行数核,别的 run 的行不计入)/ `identity`(合法行但任一行的身份摘要不等于期望值)。账本损坏(链断等)在重放时已是 `E_LEDGER_CORRUPT`。
 */
export function proveSameModel(
  st: AnswerState,
  i: { run_id: string; expected_ident_sha256: string; observed: Record<AnswerArm, ArmObservation> },
): IdentityProof {
  const rows: Record<AnswerArm, number> = { wiki: 0, control: 0 };
  const mine: AnswerReserveRow[] = [];
  for (const r of st.res.values())
    if (r.reserve.run_id === i.run_id) {
      rows[r.reserve.arm]++;
      mine.push(r.reserve);
    }
  const fail = (part: 'no_calls' | 'coverage' | 'identity'): never => {
    throw new KwError('E_EVAL_ARMS', { reason: 'model', part });
  };
  // 观测自身必须自洽,否则不是有效的独立覆盖证据:计数须是非负安全整数(编程错误 -> E_INTERNAL),且预留笔数不得多于发起笔数(-> coverage)
  for (const arm of ['wiki', 'control'] as const) {
    const o = i.observed[arm];
    const ok = (n: unknown): boolean => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
    if (!ok(o.initiated) || !ok(o.reserved))
      throw new KwError('E_INTERNAL', { reason: 'answer_observation' });
  }

  for (const arm of ['wiki', 'control'] as const) {
    // MUTATION-ANCHOR: M-S53B3-IDENT-NO-CALLS(臂零调用也放行 -> 一个臂根本没跑,证明对它空真)
    if (i.observed[arm].initiated === 0) fail('no_calls');
  }
  for (const arm of ['wiki', 'control'] as const)
    // MUTATION-ANCHOR: M-S53B3-IDENT-OBSERVATION(不核「预留笔数 <= 发起笔数」 -> 不可能的观测配上恰好相等的行数被判 ok)
    if (i.observed[arm].reserved > i.observed[arm].initiated) fail('coverage');
  for (const arm of ['wiki', 'control'] as const) {
    // MUTATION-ANCHOR: M-S53B3-IDENT-COVERAGE(不核观测笔数与行数 -> 漏记 / 重复 / 跨 run 的行不被发现)
    if (i.observed[arm].reserved !== rows[arm]) fail('coverage');
  }
  // MUTATION-ANCHOR: M-S53B3-SAME-MODEL-LEDGER(不核每行的身份摘要 -> 合法行里混入另一模型的调用也算同模型)
  for (const r of mine) if (r.ident_sha256 !== i.expected_ident_sha256) fail('identity');
  return {
    identity_proof: rows.wiki > 0 && rows.control > 0 ? 'ok' : 'absent',
    rows,
  };
}
