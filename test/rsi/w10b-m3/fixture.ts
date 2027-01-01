/**
 * W10b M3 夹具:`makeGrowthReaders` 的全绿事实源(逐项可覆盖)。假件遵守同一份契约:读失败 = 抛错或拒绝,绝不返回放行的默认值。
 * 不调用被测的判定;期望值由测试自己写。
 */
import * as path from 'node:path';
import {
  PRODUCTION_SHAPES,
  type HookShape,
  type HooksLedger,
  type HooksTxnRecord,
} from '../../../src/contracts/rsi-hooks.js';
import type { CanaryAdmission, RsiCanaryLedgerLine } from '../../../src/contracts/rsi-personal.js';
import { RSI_ASSEMBLY_CAPS } from '../../../src/contracts/rsi-phase-caps.js';
import type { RsiCursor } from '../../../src/contracts/rsi.js';
import { canonicalJson } from '../../../src/io/canonical-json.js';
import { exists, readDir, readText } from '../../../src/io/read-fs.js';
import { writeFile } from '../../../src/io/safe-fs.js';
import { makeAdmissionSinkPort } from '../../../src/rsi/assemble-growth.js';
import type { RsiAutoConfig } from '../../../src/rsi/auto-config.js';
import {
  collectAdmissionInputs,
  type AdmissionReadPorts,
  type LiveSessionFile,
} from '../../../src/rsi/canary/admission-inputs.js';
import { runAdmissionStep, type AdmissionDenial } from '../../../src/rsi/canary/admission-step.js';
import type { AdmissionEntry } from '../../../src/rsi/canary/canary-decide.js';
import { CANARY_FILES } from '../../../src/rsi/canary/files.js';
import {
  makeGrowthRecheck,
  type GrowthRecheckPort,
} from '../../../src/rsi/canary/growth-recheck.js';
import type { StatItem } from '../../../src/rsi/canary/marker-view.js';
import { readAdmissionDoc } from '../../../src/rsi/canary/permit-read.js';
import {
  ADMISSION_GROWTH_STAGE,
  makeAdmissionPassMint,
} from '../../../src/rsi/personal/growth/admission-mint.js';
import {
  makeGrowthReaders,
  type GrowthReaderSources,
} from '../../../src/rsi/personal/growth/readers.js';
import { newRoundFacts } from '../../../src/rsi/personal/growth/round-facts.js';
import type { GrowthPass, GrowthStage } from '../../../src/rsi/personal/stage/growth.js';
import { T0, adm, makeCanaryWorld, probing, type CanaryWorld } from '../canary/w5-fixture.js';
import { openBoth, type World } from '../stage/c1-fixture.js';

export const ALL_CAPS: ReadonlySet<string> = new Set<string>(RSI_ASSEMBLY_CAPS);

export function greenSources(over: Partial<GrowthReaderSources> = {}): GrowthReaderSources {
  return {
    phase: 2,
    wired: ALL_CAPS,
    roundFacts: newRoundFacts(),
    l0Due: true,
    s0Clean: true,
    config: async () => ({ trusted: true, autoEnabled: true, confirmed: true }),
    state: async () => ({ valid: true, paused: false, flags: false }),
    repo: async () => ({ ok: true }),
    barrier: async () => ({ ok: true }),
    purgeJournalPresent: async () => false,
    judge: { slot: null, readRecord: async () => null },
    extra: { check: async () => ({ ok: true }) },
    externalVeto: async () => ({ vetoed: false }),
    locks: async () => undefined,
    ...over,
  };
}

// ---------- 准入输入的假读端口(与生产来源同一份契约:读失败 = 抛错 / `unreadable`,从不返回「空」冒充成功) ----------
export const PI: HookShape = PRODUCTION_SHAPES.pi;
export const PI_VERSION = '1.5.0';
export const MIN = 60_000;
const hex = (n: number): string => n.toString(16).padStart(16, '0');
export const marker = (n: number): string => `rsm_${hex(n)}`;
export const ref = (n: number): string => `s_${hex(n)}`;
/** 取出拒绝的错误;没有拒绝 = `null`(用 `expect(await caught(p))` 断言:`.rejects` / `.resolves` 失败时抛的是普通 Error) */
export const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
export const iso = (ms: number): string => new Date(ms).toISOString();

/** pi 的探针中条目:12 小时前 armed、7 天窗口、第 1 代 */
export const piProbing = (over: Partial<AdmissionEntry> = {}): AdmissionEntry =>
  probing({
    shape_version: PI.shape_version,
    agent_version: PI_VERSION,
    armed_at: '2026-11-10T00:00:00Z',
    probe_expires_at: '2026-11-17T00:00:00Z',
    ...over,
  });
export const piAdmitted = (over: Partial<AdmissionEntry> = {}): AdmissionEntry =>
  piProbing({ state: 'admitted', decided_at: '2026-11-10T05:00:00Z', ...over });
export const piFailed = (over: Partial<AdmissionEntry> = {}): AdmissionEntry =>
  piProbing({
    state: 'failed',
    decided_at: '2026-11-10T05:00:00Z',
    reason: 'marker_not_retrieved',
    ...over,
  });

export const probeLine = (n: number, generation = 1): RsiCanaryLedgerLine => ({
  kind: 'assign',
  at: `2026-11-10T0${n}:00:00Z`,
  agent: 'pi',
  marker: marker(n),
  candidate_id: null,
  arm: 'excluded',
  reason: 'admission_probe',
  p: 0,
  background_fp: '0'.repeat(16),
  background_fp_ex: '0'.repeat(16),
  policy_fp: 'b'.repeat(64),
  case_set_sha256: null,
  overlaps_preset: false,
  hint_version: 1,
  probe_generation: generation,
  probe_ticket: n,
});
/** 准入之后(06:00 起)发给 pi 的注入标记 */
export const treatLine = (n: number): RsiCanaryLedgerLine =>
  ({
    ...probeLine(1),
    at: '2026-11-10T06:00:00Z',
    marker: marker(n),
    candidate_id: 'ra_0123456789ab',
    arm: 'treat',
    reason: null,
    p: 0.5,
    probe_generation: null,
    probe_ticket: null,
  }) as RsiCanaryLedgerLine;

export const stat = (n: number, markers?: readonly string[]): StatItem => ({
  agent: 'pi',
  stat: {
    session_ref: ref(n),
    project_key: 'p_aaaaaaaaaaaaaaaa',
    ts: '2026-11-10T04:00:00Z',
    external_content: false,
    counts: { user_messages: 1, tool_calls: 0, tool_failures: 0, unknown_event_types: {} },
    ...(markers === undefined ? {} : { rsi_markers: [...markers].sort(), injection_excluded: 1 }),
  },
});
/** 准入之后的多标记证据:一个会话取回两个标记,其中一个是准入之后发出的 */
export const MULTI = { lines: [treatLine(8)], stats: [stat(8, [marker(8), marker(9)])] };

/** 会话 n 的现场元数据:两小时前最后一次写 */
export const live = (n: number, over: Partial<LiveSessionFile> = {}): LiveSessionFile => ({
  size: 100 + n,
  mtimeMs: T0 - 120 * MIN,
  ino: 1000 + n,
  ...over,
});
export const cursorOf = (
  files: readonly (readonly [number, LiveSessionFile])[],
  over: Partial<RsiCursor['files'][string]> = {},
): RsiCursor => ({
  schema_version: 1,
  fingerprint: 'c'.repeat(64),
  full_scan: { epoch: 4, started_at: null, done: true, last_completed_at: null },
  files: Object.fromEntries(
    files.map(([n, f]) => [
      ref(n),
      {
        agent: 'pi' as const,
        size: f.size,
        mtime_ms: f.mtimeMs,
        dev: 1,
        ino: f.ino,
        project_key: null,
        epoch: 4,
        status: 'ok' as const,
        ...over,
      },
    ]),
  ),
});

const txn = (i: number): string => `20261110T${String(i).padStart(6, '0')}Z-${hex(i)}`;
/** 钩子账本里一条 pi 的事务记录 */
export function hookTxn(i: number, over: Partial<HooksTxnRecord> = {}): HooksTxnRecord {
  return {
    txn_id: txn(i),
    agent: 'pi',
    op: 'install',
    status: 'applied',
    added: [
      {
        agent: 'pi',
        event: 'session_start',
        fingerprint: 'd'.repeat(64),
        shape_version: PI.shape_version,
        variant: 'canary',
        txn_id: txn(i),
      },
    ],
    removed: [],
    before_exists: false,
    before_sha256: null,
    after_exists: true,
    after_sha256: 'e'.repeat(64),
    backup: 'none',
    at: '2026-11-10T08:00:00Z',
    ...over,
  };
}
export const hooksLedger = (...txns: HooksTxnRecord[]): HooksLedger => ({
  schema_version: 1,
  generation: txns.length,
  entries: [],
  applied_txns: txns,
});

const ON: RsiAutoConfig = {
  status: 'ok',
  enabled: true,
  profile: 'lite',
  profile_effective: 'lite',
  exec: 'off',
};

/** 全绿:3 张探针票各被一个静止 120 分钟的会话取回;`calls` 记录调用顺序 */
export function greenReads(
  over: Partial<AdmissionReadPorts> = {},
): AdmissionReadPorts & { calls: string[] } {
  const calls: string[] = [];
  const all = [1, 2, 3] as const;
  const base: AdmissionReadPorts = {
    phase: 2,
    now: () => new Date(T0),
    auto: () => ON,
    confirmed: async () => true,
    paused: async () => false,
    admission: async () => ({ kind: 'absent' }),
    ledger: async () => ({ kind: 'ok', lines: all.map((n) => probeLine(n)) }),
    stats: async () => all.map((n) => stat(n, [marker(n)])),
    cursor: async () => ({ kind: 'ok', value: cursorOf(all.map((n) => [n, live(n)] as const)) }),
    sessions: async () => new Map(all.map((n) => [ref(n), live(n)])),
    maxUsedGeneration: async () => 0,
    canaryInstalled: async (a) => a === 'pi',
    agentVersions: () => ({ current: async (a) => (a === 'pi' ? PI_VERSION : null) }),
    hooksLedger: async () => null,
    shape: (a) => PRODUCTION_SHAPES[a],
  };
  const merged = { ...base, ...over } as unknown as Record<string, unknown>;
  for (const [k, f] of Object.entries(merged)) {
    if (typeof f !== 'function') continue;
    merged[k] = (...a: unknown[]): unknown => {
      calls.push(k);
      return (f as (...x: unknown[]) => unknown)(...a);
    };
  }
  return Object.assign(merged as unknown as AdmissionReadPorts, { calls });
}

// ---------- 整个准入子步:真回合 / 真读口 / 真铸造口 / 真写者 / 真复核;假件只有事实源与准入输入来源 ----------
export interface RigOpts {
  entry?: AdmissionEntry | null;
  /** 准入文件的原始字节(优先于 `entry`) */
  raw?: string;
  sources?: Partial<GrowthReaderSources>;
  reads?: Partial<AdmissionReadPorts>;
  /** `null` = 不给 stage */
  stage?: GrowthStage | null;
  /** `null` = 不接复核端口 */
  recheck?: null;
  /** tmp 写完之后、rename 之前 */
  beforeRename?: (r: Rig) => Promise<void> | void;
}
export interface Rig {
  w: CanaryWorld;
  both: World;
  sources: GrowthReaderSources;
  reads: AdmissionReadPorts & { calls: string[] };
  /** 子步内各端口的调用顺序 */
  trace: string[];
  passes: GrowthPass[];
  run(): Promise<AdmissionDenial[]>;
  text(): Promise<string | null>;
  entry(agent?: 'claude' | 'pi'): Promise<AdmissionEntry | undefined>;
  names(): Promise<string[]>;
}

export async function makeRig(o: RigOpts = {}): Promise<Rig> {
  const w = await makeCanaryWorld('w10b-m3-');
  const both = await openBoth();
  const file = path.join(w.rsi, CANARY_FILES.admission);
  const initial =
    o.raw ??
    ((o.entry ?? null) === null ? null : canonicalJson(adm(o.entry as AdmissionEntry, 'pi')));
  if (initial !== null) await writeFile(w.io, file, initial, { mode: 0o600 });
  const sources = greenSources({
    locks: async () => {
      await both.rsi.assertHeld();
      await both.personal.assertHeld();
    },
    ...o.sources,
  });
  const readers = makeGrowthReaders(sources);
  const reads = greenReads({ admission: () => readAdmissionDoc(w.rsi), ...o.reads });
  const trace: string[] = [];
  const passes: GrowthPass[] = [];
  const real = makeGrowthRecheck({
    round: both.round,
    readers,
    readRecord: async () => null,
    revoked: async () => true,
  });
  const recheck: GrowthRecheckPort = {
    grant: (...a) => real.grant(...a),
    admission: async (...a) => {
      await o.beforeRename?.(rig);
      return real.admission(...a);
    },
  };
  const writer = {
    io: w.io,
    rsiDir: w.rsi,
    locks: { rsi: both.rsi, personal: both.personal },
    recheck: o.recheck === null ? (undefined as unknown as GrowthRecheckPort) : recheck,
  };
  const sinks = makeAdmissionSinkPort({ round: both.round, writer });
  const mint = makeAdmissionPassMint({
    round: both.round,
    readers,
    stage: o.stage === null ? undefined : (o.stage ?? ADMISSION_GROWTH_STAGE),
  });
  const rig: Rig = {
    w,
    both,
    sources,
    reads,
    trace,
    passes,
    run: () =>
      runAdmissionStep<GrowthPass>({
        collect: () => (trace.push('collect'), collectAdmissionInputs(reads)),
        mint: async () => {
          trace.push('mint');
          const m = await mint();
          if (m.ok) passes.push(m.pass);
          return m;
        },
        step: (i, p) => (trace.push('step'), sinks.step(i, p)),
        revoke: (i) => (trace.push('revoke'), sinks.revoke(i)),
      }),
    text: async () => ((await exists(file)) ? readText(file) : null),
    entry: async (agent = 'pi') => {
      const t = (await exists(file)) ? await readText(file) : null;
      return t === null ? undefined : (JSON.parse(t) as CanaryAdmission).agents[agent];
    },
    names: async () => (await readDir(w.rsi)).map((e) => e.name).sort(),
  };
  return rig;
}
