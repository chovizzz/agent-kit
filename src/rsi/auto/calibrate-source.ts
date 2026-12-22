/**
 * `rsi calibrate` 的生产组装(V1.5 块 h;SOLID 的 D:业务依赖 {@link CalibrateDeps},具体实现在这里注入)。
 * 取数全部只读;**读不到的部分记 `null`**(结论引擎记 `missing`),不静默当空。唯一的写出口是 `write`(只在 `--write` 时调用)。
 * 只经写侧装配入口 `commands.ts` 进来,读侧闭包不含本文件。
 */
import * as path from 'node:path';
import {
  RSI_CALIB_REPORT_FILE,
  RSI_DIR_MODE,
  RSI_FILE_MODE,
  RSI_MAX_CANARY_DAYS,
} from '../../contracts/rsi.js';
import { RsiAuditLineSchema } from '../../contracts/rsi-personal.js';
import { getRealHome, type IoContext } from '../../io/paths.js';
import { lstat, readFileSafe } from '../../io/read-fs.js';
import { createExclusive, mkdirp, remove, rename } from '../../io/safe-fs.js';
import { makeAnalysisSource } from '../analysis/read.js';
import { makeAnalysisReadPorts } from '../analysis/source-ports.js';
import { ELIGIBILITY_DAYS, READ_LOOKBACK_DAYS } from '../analysis/types.js';
import { makeSimHistorySource } from '../calib/history-adapter.js';
import { historyClusters } from '../calib/history-clusters.js';
import { loadSimHistory, type SimHistory } from '../calib/history-port.js';
import { collectFromLedger, recordStart, type Collected } from '../calib/collect.js';
import type { CalibInputs } from '../calib/report.js';
import { makeBreakerMarkerReader } from '../canary/pause-marker-read.js';
import { loadRsiConfig } from '../config.js';
import { RSI_FILE_OWNER, rsiDirReadonly } from '../lock-read.js';
import type { ClusterSignature } from '../personal/gate-types.js';
import { makeGitReadonly } from '../personal/read/git-readonly.js';
import { makeHomeReadPort } from '../personal/read/home-reads.js';
import { unwiredRecordedRead } from '../personal/read/recorded-port.js';
import { rsiDir } from '../rsi-dir.js';
import { classifierFor } from '../services/attribution.js';
import { openRsiIo } from '../services/open.js';
import { parseRsiStateDoc } from '../state.js';
import { RsiFailClosedError, type RsiEarlyContext } from '../types.js';
import {
  LEGIT_OFF,
  PERSONAL_GIT_DIR_REL,
  forbiddenExtra,
  productionGitSpawn,
  untrustedReason,
} from './deps.js';
import { resolveWiredGitPath } from './git-path.js';
import { makePeekRecords } from './read/peek.js';
import { AutoUsageError } from './read/ports.js';
import type { CalibrateDeps } from './write/calibrate.js';

/** 功效模拟读多长的历史(两个 canary 上限) */
export const HISTORY_LOOKBACK_DAYS = 2 * RSI_MAX_CANARY_DAYS;
const DAY_MS = 86_400_000;
const FILE_MAX_BYTES = 64 * 1024 * 1024;

/** 读不了 / 不合规 = `null`(缺输入);编程错误照常抛,不吞成缺输入 */
async function soft<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError) throw e;
    return null;
  }
}

async function readFixed(dir: string, name: string): Promise<Buffer | null> {
  const r = await readFileSafe(path.join(dir, name), {
    maxBytes: FILE_MAX_BYTES,
    owner: RSI_FILE_OWNER,
  });
  if (r.kind === 'ok') return r.bytes;
  if (r.kind === 'missing') return null;
  throw new RsiFailClosedError('state_dir_unsafe');
}

/**
 * 期间无「熔断后又恢复」、无 `rollback_storm`(R21-25.8)。状态里只要有熔断码或解除痕迹、暂停标记在、审计里出现过 `rollback_storm` 就算不干净。
 * 任一来源读不出 = 抛错(调用方记 `known = false`)。
 */
async function breakerClean(dir: string): Promise<boolean> {
  const doc = parseRsiStateDoc(await readFixed(dir, 'state.json'));
  if (doc.kind === 'invalid') throw new RsiFailClosedError('state_invalid');
  const ap = doc.kind === 'absent' ? undefined : doc.state.auto_pause;
  if (ap !== undefined) {
    if (ap.reasons.some((r) => r !== 'user_paused')) return false;
    if (ap.released_marker_id !== undefined) return false;
  }
  if ((await makeBreakerMarkerReader(dir).read()) !== null) return false;
  const audit = await readFixed(dir, 'audit.jsonl');
  if (audit === null) return true;
  for (const row of audit.toString('utf8').split('\n')) {
    if (row === '') continue;
    const line = RsiAuditLineSchema.parse(JSON.parse(row));
    if (line.reason === 'rollback_storm') return false;
  }
  return true;
}

interface LoadCtx {
  io: IoContext;
  home: string;
  cfg: Parameters<typeof classifierFor>[1];
  now: Date;
}

const EMPTY_RECORD = {
  start_at: null,
  utc_days: 0,
  observed_sessions: 0,
  random_days: 0,
  breaker_clean: false,
  known: false,
} as const;

export async function loadCalibInputs(d: LoadCtx): Promise<CalibInputs> {
  const missing: CalibInputs = {
    record: { ...EMPTY_RECORD },
    history: null,
    c4Bytes: null,
    c6Complete: null,
    label: null,
    missingness: null,
  };
  const dirRead = await rsiDirReadonly(d.io);
  if (dirRead.kind === 'unsafe') throw new RsiFailClosedError('state_dir_unsafe');
  if (dirRead.kind === 'missing') return missing;
  const dir = dirRead.dir;

  let classifier: Promise<(k: string) => Promise<'P' | 'X' | 'U'>> | undefined;
  const classify = async (k: string): Promise<'P' | 'X' | 'U'> =>
    (await (classifier ??= classifierFor(d.io, d.cfg)))(k);
  const analysis = makeAnalysisSource({
    io: d.io,
    rsiDir: dir,
    ...makeAnalysisReadPorts({
      home: d.home,
      rsiDir: dir,
      classify,
      readState: () => readFixed(dir, 'state.json'),
    }),
  });

  const gitPath = await resolveWiredGitPath();
  const records = await soft(async () => {
    const r = await makePeekRecords({
      home: makeHomeReadPort(d.home),
      recorded:
        gitPath === null
          ? unwiredRecordedRead
          : makeGitReadonly({
              gitPath,
              gitDir: path.join(d.home, ...PERSONAL_GIT_DIR_REL.split('/')),
              spawn: productionGitSpawn,
            }),
    })();
    if (r.kind === 'absent') return [];
    if (r.kind !== 'ok') throw new RsiFailClosedError('personal_repo_invalid');
    return r.value;
  });

  const history: SimHistory | null = await soft(() =>
    loadSimHistory(
      makeSimHistorySource({
        io: d.io,
        classify,
        // 读不到候选记录时抛错,不用空列表冒充「没有重叠」
        async presetSignatures() {
          if (records === null) throw new RsiFailClosedError('personal_repo_invalid');
          return records.flatMap((r) =>
            r.overlaps_preset && r.cluster_signature !== undefined ? [r.cluster_signature] : [],
          );
        },
      }),
      { sinceIso: new Date(d.now.getTime() - HISTORY_LOOKBACK_DAYS * DAY_MS).toISOString() },
    ),
  );

  const signatures =
    records === null
      ? null
      : new Map<string, ClusterSignature>(
          records.flatMap((r) =>
            r.cluster_signature === undefined ? [] : [[r.id, r.cluster_signature]],
          ),
        );

  const collected: Collected | null = await soft(async () => {
    const ledger = await analysis.ledger();
    const start = recordStart(ledger);
    const floor =
      start === null ? d.now.getTime() : Math.floor(Date.parse(start) / DAY_MS) * DAY_MS;
    const stats = await analysis.stats(new Date(floor - READ_LOOKBACK_DAYS * DAY_MS).toISOString());
    const signals = await analysis.signals(
      new Date(floor - (READ_LOOKBACK_DAYS + ELIGIBILITY_DAYS) * DAY_MS).toISOString(),
    );
    const collecting = new Set<string>();
    for (const key of new Set([
      ...stats.map((s) => s.stat.project_key),
      ...signals.map((s) => s.project_key),
    ]))
      if ((await classify(key)) === 'P') collecting.add(key);
    return collectFromLedger({
      now: d.now,
      ledger,
      stats,
      signals,
      collectedThroughIso: await analysis.collectedThrough(),
      collecting: (k) => collecting.has(k),
      signatures,
      clusters: history === null ? null : historyClusters(history),
    });
  });

  const clean = await soft(() => breakerClean(dir));
  return {
    record: {
      ...(collected?.record ?? EMPTY_RECORD),
      breaker_clean: clean === true,
      known: collected?.record.known === true && clean !== null,
    },
    history,
    c4Bytes: await soft(() => analysis.c4Bytes()),
    c6Complete: collected?.c6Complete ?? null,
    label: collected?.label ?? null,
    missingness: collected?.missingness ?? null,
  };
}

/** `calibration/report.json` 的原子写:独占建临时文件(0600)→ `rename`(提交点);失败删临时文件 */
export async function writeCalibReport(io: IoContext, text: string): Promise<void> {
  const base = await rsiDir(io);
  const dest = path.join(base, ...RSI_CALIB_REPORT_FILE.split('/'));
  const dir = path.dirname(dest);
  const pre = await lstat(dir).catch(() => undefined);
  if (pre !== undefined && (pre.isSymbolicLink() || !pre.isDirectory()))
    throw new RsiFailClosedError('state_dir_unsafe');
  await mkdirp(io, dir, RSI_DIR_MODE);
  const tmp = `${dest}.${process.pid}.tmp`;
  await remove(io, tmp);
  try {
    await createExclusive(io, tmp, text, RSI_FILE_MODE);
    await rename(io, tmp, dest);
  } catch (e) {
    await remove(io, tmp).catch(() => undefined);
    throw e;
  }
}

export async function productionCalibrateDeps(
  ctx: RsiEarlyContext,
  opts: { now?: () => Date } = {},
): Promise<CalibrateDeps> {
  const env = ctx.env;
  const cfg = await loadRsiConfig({ ...(env !== undefined ? { env } : {}) });
  if (cfg.status === 'off' && !LEGIT_OFF.has(cfg.reason))
    throw new RsiFailClosedError(untrustedReason(cfg.reason));
  const now = opts.now ?? ((): Date => new Date());
  const home = getRealHome(env);
  const gitDir = path.join(home, ...PERSONAL_GIT_DIR_REL.split('/'));
  if (cfg.status !== 'on') {
    const off = async (): Promise<never> => {
      throw new RsiFailClosedError('internal');
    };
    return {
      rsiOn: false,
      now,
      load: off,
      write: off,
      outputForbidden: forbiddenExtra(ctx, null, null, gitDir),
    };
  }
  const open = await openRsiIo(ctx);
  if (open.kind === 'usage') throw new AutoUsageError(open.reason);
  if (open.kind !== 'ready') throw new RsiFailClosedError('internal');
  const io = open.ctx.io;
  return {
    rsiOn: true,
    now,
    load: () => loadCalibInputs({ io, home, cfg, now: now() }),
    write: (text) => writeCalibReport(io, text),
    outputForbidden: forbiddenExtra(ctx, io, cfg.repo, gitDir),
  };
}
