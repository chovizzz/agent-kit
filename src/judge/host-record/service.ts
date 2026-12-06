/**
 * `judge --record-host --run <run_id> [--proposal <id>]… [--write]`(JV-1,docs/contracts.md W0-37):给 `session_declared` 提案补写「宿主记录」。
 *
 * 两种来源,同一套判据(`src/host/record.ts`):
 *  - 提案已带 `reflector.host_session`(新 ingest 写的指针;当时没读成或之后补读):按它记下的会话与窗口重读;
 *  - 存量旧提案没有指针:按 run_id 里的时间戳在宿主会话目录里找「kit 当时输出了 `run=<run_id>`」的**唯一**会话
 *    (`discoverClaudeSessionByRun`,只认窗口内 `user` 行的 tool_result;找不到 / 不唯一 → 不放行),窗口 = run 时间戳之前 {@link BACKFILL_LOOKBACK_MS}。
 * 两条路径都要**绑定**:读取时被读会话在 [run 时间戳, +10 分钟] 内须有宿主写的工具结果行含 `run=<run_id>`(`HostAnchor`);指针指向别的会话 → `anchor_not_found`、不写。
 * 厂商证据只来自宿主文件里的模型字段;run_id 定位 / 绑定只是缩小候选,不是证据,也不会被写成证据。
 *
 * 默认干跑(只读,不取锁);`--write` 在 `rsi/lock` 内逐条走 `writeProposal`(临时文件 + rename + 写前重读比对)。已有 `reflector.confirmed` 的提案不碰
 * (其存量绑定不变,且已是 `self_confirmed`);已有有效 `host_recorded` 的提案报 `already`。
 */
import { ProposalSchema, type Proposal } from '../../contracts/proposal.js';
import type { JudgeFailClosedReason } from '../../contracts/judge-ingest.js';
import type { Redactor } from '../../contracts/redact.js';
import { reflectorEvidence } from '../../contracts/vendor.js';
import { planHostRecord, type HostRecordWhy } from '../../host/record.js';
import type {
  HostDiscoverResult,
  HostModelReader,
  HostSessionDiscoverer,
  HostWindow,
} from '../../host/types.js';
import type { IoContext } from '../../io/paths.js';
import { WriteDeniedError, assertWritable } from '../../io/safe-fs.js';
import { JudgeStateError } from '../errors.js';
import { readRegular } from '../store-read.js';
import type { IngestExit, LockedSession } from '../ingest/types.js';
import { IngestLockLostError, IngestPurgePendingError } from '../ingest/types.js';
import {
  JudgeRunNotFoundError,
  SAFE_STORE_FS,
  applyHostFields,
  loadRunEntries,
  serializeProposal,
  writeProposal,
  type LoadedProposal,
  type StoreFs,
} from '../store.js';

/** 旧提案没有 digest 签发时间:取 run 时间戳之前 15 分钟(宿主会话里这段时间窗内出现的模型都要能推出同一厂商,窗口越宽越容易不放行,只会更严) */
export const BACKFILL_LOOKBACK_MS = 15 * 60_000;
/** 定位用:kit 的 `run=<run_id>` 输出出现在宿主工具结果里的时间,在 run 时间戳之后这么久之内 */
export const BACKFILL_LOCATE_AFTER_MS = 10 * 60_000;

export interface HostRecordDeps {
  readonly io: IoContext;
  readonly redactor: Pick<Redactor, 'pass2'>;
  readonly now: () => Date;
  readonly kitVersion: string;
  readonly read: HostModelReader;
  readonly discover: HostSessionDiscoverer;
  readonly gate: () => Promise<IngestExit | null>;
  readonly underLock: <T>(fn: (s: LockedSession) => Promise<T>) => Promise<T>;
  readonly storeFs?: StoreFs;
}

export interface HostRecordRequest {
  readonly runId: string;
  readonly write: boolean;
  readonly proposalFilter: readonly string[];
}

export type HostRecordStatus = 'recorded' | 'would_record' | 'already' | 'skipped' | 'unresolved';

export interface HostRecordRow {
  readonly id: string;
  readonly status: HostRecordStatus;
  /** `skipped` / `unresolved` 的原因;`recorded` / `would_record` / `already` 为空 */
  readonly why?: string;
  readonly vendor?: string;
  readonly models?: readonly string[];
}

export type HostRecordOutcome =
  | {
      readonly kind: 'report';
      readonly runId: string;
      readonly write: boolean;
      readonly rows: readonly HostRecordRow[];
      readonly written: number;
      readonly failure: JudgeFailClosedReason | undefined;
    }
  | { readonly kind: 'usage'; readonly reason: 'bad_run' | 'proposal_unknown' }
  | { readonly kind: 'fail_closed'; readonly reason: JudgeFailClosedReason }
  | { readonly kind: 'not_run'; readonly code: 'RSI_NOT_RUN'; readonly reason: 'purge_pending' }
  | { readonly kind: 'exit'; readonly exit: IngestExit };

/** `run-YYYYMMDDTHHMMSSZ-xxxxxx` → 毫秒时间戳;不是这个形状 → undefined */
export function runIdTimeMs(runId: string): number | undefined {
  const m = /^run-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-[0-9a-f]+$/.exec(runId);
  if (m === null) return undefined;
  const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  return Number.isNaN(t) ? undefined : t;
}

function reasonOf(e: unknown): JudgeFailClosedReason {
  if (e instanceof IngestLockLostError) return 'lock_lost';
  if (e instanceof WriteDeniedError) return 'write_denied';
  if (e instanceof JudgeStateError) return 'state_invalid';
  return 'internal';
}

interface Planned {
  readonly row: HostRecordRow;
  readonly next?: Record<string, unknown>;
  readonly loaded: LoadedProposal;
}

async function planOne(deps: HostRecordDeps, l: LoadedProposal, write: boolean): Promise<Planned> {
  const p = l.proposal;
  const skip = (why: string): Planned => ({ row: { id: p.id, status: 'skipped', why }, loaded: l });
  if (p.reflector.provenance !== 'session_declared') return skip('not_session_declared');
  if (p.reflector.confirmed !== undefined) return skip('has_confirmed');
  if (p.reflector.host_recorded !== undefined) {
    return reflectorEvidence(p).side.tier === 'host_recorded'
      ? { row: { id: p.id, status: 'already' }, loaded: l }
      : { row: { id: p.id, status: 'unresolved', why: 'existing_record_invalid' }, loaded: l };
  }
  // 会话与窗口:提案自带的指针优先;否则按 run_id 的时间戳定位。两条路径都要绑定:被读会话在 [run 时间戳, +10 分钟] 内
  // 须有宿主写的工具结果行含 `run=<id>`(提案没存 digest id,只能用 ingest 输出的 run id)
  const t = runIdTimeMs(p.reflector.run_id);
  if (t === undefined) return skip('run_id_unparsable');
  const anchorWindow: HostWindow = { fromMs: t, toMs: t + BACKFILL_LOCATE_AFTER_MS };
  let sessionId: string;
  let window: HostWindow;
  const ptr = p.reflector.host_session;
  if (ptr !== undefined) {
    sessionId = ptr.session_id;
    window = { fromMs: Date.parse(ptr.window_from), toMs: Date.parse(ptr.window_to) };
  } else {
    const found: HostDiscoverResult = await Promise.resolve()
      .then(() => deps.discover(p.reflector.run_id, anchorWindow))
      .catch((): HostDiscoverResult => ({ ok: false, why: 'io_error' }));
    if (!found.ok)
      return { row: { id: p.id, status: 'unresolved', why: `locate_${found.why}` }, loaded: l };
    sessionId = found.sessionId;
    window = { fromMs: t - BACKFILL_LOOKBACK_MS, toMs: t };
  }
  const plan = await planHostRecord({
    sessionId,
    window,
    anchor: { kind: 'run_id', id: p.reflector.run_id, window: anchorWindow },
    read: deps.read,
    now: deps.now(),
    kitVersion: deps.kitVersion,
    redactor: deps.redactor,
  });
  if (plan.recorded === undefined) {
    return {
      row: {
        id: p.id,
        status: 'unresolved',
        why: (plan.why ?? 'io_error') satisfies HostRecordWhy,
      },
      loaded: l,
    };
  }
  // 绑定要算在「已带 host_session 的提案」上
  const withSession: Proposal = ProposalSchema.parse({
    ...l.raw,
    reflector: { ...(l.raw['reflector'] as Record<string, unknown>), host_session: plan.session },
  });
  const rec = plan.recorded(withSession);
  const row: HostRecordRow = {
    id: p.id,
    status: write ? 'recorded' : 'would_record',
    vendor: rec.vendor,
    models: rec.models,
  };
  return {
    row,
    next: applyHostFields(l.raw, { host_session: plan.session, host_recorded: rec }),
    loaded: l,
  };
}

async function compute(
  deps: HostRecordDeps,
  req: HostRecordRequest,
): Promise<{ kind: 'planned'; items: Planned[] } | { kind: 'result'; result: HostRecordOutcome }> {
  let loaded: LoadedProposal[];
  try {
    loaded = (await loadRunEntries(deps.io, req.runId)).loaded;
  } catch (e) {
    if (e instanceof JudgeRunNotFoundError) {
      return { kind: 'result', result: { kind: 'usage', reason: 'bad_run' } };
    }
    return { kind: 'result', result: { kind: 'fail_closed', reason: 'state_invalid' } };
  }
  const ids = new Set(loaded.map((l) => l.proposal.id));
  if (req.proposalFilter.some((id) => !ids.has(id))) {
    return { kind: 'result', result: { kind: 'usage', reason: 'proposal_unknown' } };
  }
  const chosen =
    req.proposalFilter.length === 0
      ? loaded
      : loaded.filter((l) => req.proposalFilter.includes(l.proposal.id));
  const items: Planned[] = [];
  try {
    for (const l of chosen) {
      if (l.proposal.reflector.run_id !== req.runId) {
        throw new JudgeStateError('JUDGE_STATE_INVALID: 提案的 reflector.run_id 与 --run 不一致');
      }
      items.push(await planOne(deps, l, req.write));
    }
  } catch (e) {
    return { kind: 'result', result: { kind: 'fail_closed', reason: reasonOf(e) } };
  }
  return { kind: 'planned', items };
}

export async function runHostRecord(
  deps0: HostRecordDeps,
  req: HostRecordRequest,
): Promise<HostRecordOutcome> {
  // 同一次命令里同一 run 的定位只做一次(一个 run 常有多份提案;逐份重扫会反复读同一批会话文件)
  const located = new Map<string, Promise<HostDiscoverResult>>();
  const deps: HostRecordDeps = {
    ...deps0,
    discover: (runId, window) => {
      const key = `${runId}|${window.fromMs}|${window.toMs}`;
      let hit = located.get(key);
      if (hit === undefined) {
        hit = deps0.discover(runId, window);
        located.set(key, hit);
      }
      return hit;
    },
  };
  const g1 = await deps.gate();
  if (g1 !== null) return { kind: 'exit', exit: g1 };
  if (!req.write) {
    const c = await compute(deps, req);
    if (c.kind === 'result') return c.result;
    return {
      kind: 'report',
      runId: req.runId,
      write: false,
      rows: c.items.map((i) => i.row),
      written: 0,
      failure: undefined,
    };
  }
  try {
    return await deps.underLock(async (s: LockedSession): Promise<HostRecordOutcome> => {
      await s.enter();
      const g2 = await s.gate();
      if (g2 !== null) return { kind: 'exit', exit: g2 };
      const c = await compute(deps, req);
      if (c.kind === 'result') return c.result;
      // 预检(零写入):更新后的提案过 schema、往返一致、可写
      try {
        for (const it of c.items) {
          if (it.next === undefined) continue;
          if (!ProposalSchema.safeParse(it.next).success) {
            throw new JudgeStateError('JUDGE_STATE_INVALID: 更新后的提案未通过 ProposalSchema');
          }
          serializeProposal(it.next);
          assertWritable(deps.io, it.loaded.file);
          assertWritable(deps.io, `${it.loaded.file}.preflight.tmp`);
        }
      } catch (e) {
        return { kind: 'fail_closed', reason: reasonOf(e) };
      }
      const fsx = deps.storeFs ?? SAFE_STORE_FS;
      const rows: HostRecordRow[] = [];
      let written = 0;
      let failure: JudgeFailClosedReason | undefined;
      for (const it of c.items) {
        if (it.next === undefined || failure !== undefined) {
          rows.push(
            it.next !== undefined
              ? { id: it.row.id, status: 'unresolved', why: 'not_written' }
              : it.row,
          );
          continue;
        }
        try {
          await s.assertHeld();
          await writeProposal(deps.io, it.loaded.file, it.next, it.loaded.text, fsx);
          // 写后回读:落盘的就是预期的序列化结果(rename 之后的一致性,不只是 rename 之前的原文比对)
          if ((await readRegular(it.loaded.file, '提案文件')) !== serializeProposal(it.next)) {
            throw new JudgeStateError('JUDGE_STATE_INVALID: 写后回读与预期不一致');
          }
        } catch (e) {
          failure = reasonOf(e);
          rows.push({ id: it.row.id, status: 'unresolved', why: 'not_written' });
          continue;
        }
        written++;
        rows.push(it.row);
      }
      const settled = await s.settle(written > 0);
      if (settled !== undefined) return { kind: 'exit', exit: settled };
      return { kind: 'report', runId: req.runId, write: true, rows, written, failure };
    });
  } catch (e) {
    if (e instanceof IngestPurgePendingError) {
      return { kind: 'not_run', code: 'RSI_NOT_RUN', reason: 'purge_pending' };
    }
    throw e;
  }
}
