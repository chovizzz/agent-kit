import { expect } from 'vitest';
import type {
  AttemptEndLease,
  AttemptEndPort,
  AttemptEndProof,
  IdSource,
  SelfTestReceipt,
} from '../../src/ports/attempt-end.js';
import { PathGuard } from '../../src/paths/guard.js';
import { sealRun, type SealOutcome, type SealRunInput } from '../../src/leakscan/seal.js';
import {
  loadPass,
  openSealed,
  listSealedFiles,
  type SealedRun,
} from '../../src/leakscan/sealed-run.js';
import { CHANNELS, type CaptureReceipt, type ChannelId } from '../../src/leakscan/types.js';
import type { LeakVocabulary } from '../../src/leakscan/words.js';
import { sha256Hex } from '../../src/util/hash.js';
import { settled, type Settled } from '../helpers/settled.js';
import { DurableFs } from './durable-fs.js';
import { baseFs, loadVocab, LOCAL_ROOTS, REMOTE_ROOTS, LeakMemFs } from './env.js';

export const CTRL = '/ctrl';
export const RUN = 'run-a1';
export const TOOL_REPO = '/repo';

let vocabP: Promise<LeakVocabulary> | null = null;
/** 一份共享词表(与文件系统无关;只加载一次)。 */
export function sharedVocab(): Promise<LeakVocabulary> {
  vocabP ??= loadVocab(baseFs(() => new LeakMemFs()));
  return vocabP;
}

/** 32 位小写十六进制:种子 -> 确定的 seal_id。 */
export const sealIdOf = (seed: number): string => seed.toString(16).padStart(32, '0');

/** 标识来源:第一次给 seal_id,之后每次给新的(作废记录的临时名)。 */
export function idsOf(seed = 1, spare = 1000): IdSource & { calls: number } {
  const src = {
    calls: 0,
    next(): string {
      const k = src.calls++;
      return k === 0 ? sealIdOf(seed) : sealIdOf(spare + k);
    },
  };
  return src;
}

export function clockOf(start = Date.UTC(2026, 11, 16, 0, 0, 0)): { now: () => Date } {
  let k = 0;
  return { now: () => new Date(start + 1000 * k++) };
}

/**
 * 标准场景:十个本地频道(外加 `remote` 时两个远端频道),控制目录 `/ctrl`(0700)。
 * 内容都是不含任何词的干净文本;搭好之后整体标为已持久化。
 */
export function makeWorld(o: { remote?: boolean } = {}): DurableFs {
  const fs = new DurableFs();
  fs.mkdirp(CTRL, 0o700);
  fs.mkdirp(TOOL_REPO);
  fs.writeFile(`${TOOL_REPO}/src/x.ts`, 'export const x = 1;\n');
  fs.writeFile('/w/data/a.txt', 'alpha data\n');
  fs.writeFile('/w/data/sub/b.txt', 'beta nested data\n');
  fs.writeFile('/w/store/c.txt', 'gamma store\n');
  fs.mkdirp('/w/out');
  fs.writeFile('/w/logs/l.txt', 'delta log\n');
  fs.writeFile('/w/batch/m.txt', 'epsilon batch\n');
  fs.writeFile(LOCAL_ROOTS.proc_stdout, 'zeta stdout\n');
  fs.writeFile(LOCAL_ROOTS.proc_stderr, 'eta stderr\n');
  fs.writeFile(LOCAL_ROOTS.error_output, 'theta error\n');
  fs.writeFile(LOCAL_ROOTS.pr_draft, 'iota draft\n');
  if (o.remote === true) {
    fs.writeFile(REMOTE_ROOTS.remote_steps, 'kappa steps\n');
    fs.writeFile(REMOTE_ROOTS.remote_job_log, 'lambda job\n');
  }
  fs.commit();
  return fs;
}

export const rootsOf = (loc: 'local' | 'remote'): Partial<Record<ChannelId, string>> =>
  loc === 'local' ? { ...LOCAL_ROOTS } : { ...LOCAL_ROOTS, ...REMOTE_ROOTS };

export function receiptsOf(
  roots: Partial<Record<ChannelId, string>>,
): Partial<Record<ChannelId, CaptureReceipt>> {
  const out: Partial<Record<ChannelId, CaptureReceipt>> = {};
  for (const spec of CHANNELS) {
    const root = roots[spec.id];
    if (!spec.receipt || root === undefined) continue;
    out[spec.id] = {
      channel_id: spec.id,
      root_sha256: sha256Hex(root),
      closed: true,
      capture_id: sha256Hex(`capture:${spec.id}`),
    };
  }
  return out;
}

export function proofOf(
  roots: Partial<Record<ChannelId, string>>,
  run_id = RUN,
  attempt_id = 'attempt-1',
): AttemptEndProof {
  return {
    run_id,
    attempt_id,
    ended: true,
    surfaces: CHANNELS.filter((c) => roots[c.id] !== undefined).map((c) => ({
      channel_id: c.id,
      root_sha256: sha256Hex(roots[c.id] as string),
    })),
  };
}

export function selftestOf(
  roots: Partial<Record<ChannelId, string>>,
  run_id = RUN,
): SelfTestReceipt {
  return {
    run_id,
    completed: true,
    probed: CHANNELS.filter((c) => c.kind === 'writable' && roots[c.id] !== undefined).map(
      (c) => c.id,
    ),
    readonly_fixture_hit: true,
    probes_removed: true,
  };
}

/** 测试替身:`AttemptEndPort`。`timeline` 记录租约调用,可与文件系统事件交错比对。 */
export class FakeAttemptEnd implements AttemptEndPort {
  holds = 0;
  releases = 0;
  stillHeldCalls = 0;
  /** `stillHeld()` 的结果(可为函数);默认 true。 */
  held: boolean | (() => boolean | Promise<boolean>) = true;
  throwOnHold = false;
  throwOnRelease = false;
  /** 改写 / 替换交给调用方的证明(返回任意值,含不合法的)。 */
  mutateProof: ((p: AttemptEndProof) => unknown) | null = null;
  onStillHeld: (() => void) | null = null;
  constructor(readonly roots: Partial<Record<ChannelId, string>>) {}
  hold(run_id: string): Promise<AttemptEndLease> {
    this.holds++;
    if (this.throwOnHold) return Promise.reject(new Error('hold failed'));
    const base = proofOf(this.roots, run_id);
    const proof = (this.mutateProof === null ? base : this.mutateProof(base)) as AttemptEndProof;
    const lease: AttemptEndLease = {
      proof,
      stillHeld: async (): Promise<boolean> => {
        this.stillHeldCalls++;
        this.onStillHeld?.();
        return typeof this.held === 'function' ? await this.held() : this.held;
      },
      release: async (): Promise<void> => {
        this.releases++;
        if (this.throwOnRelease) throw new Error('release failed');
      },
    };
    return Promise.resolve(lease);
  }
}

export type Kit = {
  fs: DurableFs;
  lease: FakeAttemptEnd;
  input: SealRunInput;
  guard: PathGuard;
};

export const guardOf = (fs: DurableFs, toolRepoRoot = TOOL_REPO): PathGuard =>
  new PathGuard({ fs, uid: fs.uid, toolRepoRoot, allowInsideGit: false });

/** 组一份 `sealRun` 入参(默认本地、全部干净);`over` 覆盖任意字段。 */
export async function kitOf(
  fs: DurableFs,
  over: Partial<SealRunInput> = {},
  loc: 'local' | 'remote' = 'local',
  seed = 1,
): Promise<Kit> {
  const roots = rootsOf(loc);
  const lease = new FakeAttemptEnd(roots);
  const guard = guardOf(fs);
  const input: SealRunInput = {
    fs,
    vocab: await sharedVocab(),
    runLocation: loc,
    run_id: RUN,
    surfaces: roots,
    receipts: receiptsOf(roots),
    control_root: CTRL,
    guard,
    uid: fs.uid,
    toolRepoRoot: TOOL_REPO,
    attemptEnd: lease,
    selftest: selftestOf(roots),
    clock: clockOf(),
    ids: idsOf(seed),
    ...over,
  };
  return { fs, lease, input, guard };
}

export async function seal(
  fs: DurableFs,
  over: Partial<SealRunInput> = {},
  loc: 'local' | 'remote' = 'local',
  seed = 1,
): Promise<{ kit: Kit; r: Settled<SealOutcome> }> {
  const kit = await kitOf(fs, over, loc, seed);
  return { kit, r: await settled(sealRun(kit.input)) };
}

/** 失败结局的 reason(成功 / 无 detail 时为 undefined)。 */
export function reasonOf(r: Settled<unknown>): string | undefined {
  if (r.ok) return undefined;
  const d = r.detail as { reason?: unknown } | undefined;
  return typeof d?.reason === 'string' ? d.reason : `<${String(r.code)}>`;
}

/** 结局转成纯数据(断言用):成功 `{ok:true}`;失败取 code / detail 的键 / reason / message。 */
export const outcomeOf = (r: Settled<unknown>): unknown =>
  r.ok
    ? { ok: true }
    : {
        code: r.code,
        keys: Object.keys((r.detail as object | undefined) ?? {}),
        reason: (r.detail as { reason?: string } | undefined)?.reason,
        message: r.message,
      };
export const failedWith = (reason: string): unknown => ({
  code: 'E_LEAK_SCAN_FAILED',
  keys: ['reason'],
  reason,
  message: 'E_LEAK_SCAN_FAILED',
});

type Passed = Extract<SealOutcome, { outcome: 'passed' }>;
const NO_PASS: Passed = { outcome: 'passed', run_id: '', seal_id: '', pass_sha256: '' };
/** 断言结局是 `passed` 并返回它(不是则断言失败,返回占位)。 */
export function passedOf(r: Settled<SealOutcome>): Passed {
  expect(r.ok && r.value.outcome, JSON.stringify(outcomeOf(r))).toBe('passed');
  return r.ok && r.value.outcome === 'passed' ? r.value : NO_PASS;
}

type Hit = Extract<SealOutcome, { outcome: 'hit' }>;
const NO_HIT: Hit = {
  outcome: 'hit',
  hits: [],
  hits_truncated: false,
  counters: {
    files: -1,
    dirs: -1,
    bytes: -1,
    hits: -1,
    variants_skipped: -1,
    uninspected_containers: -1,
  },
};
export function hitOf(r: Settled<SealOutcome>): Hit {
  expect(r.ok && r.value.outcome, JSON.stringify(outcomeOf(r))).toBe('hit');
  return r.ok && r.value.outcome === 'hit' ? r.value : NO_HIT;
}

export const sealDirOf = (seed = 1, run = RUN): string => `${CTRL}/${run}.${sealIdOf(seed)}`;

export function loadOf(fs: DurableFs, seed = 1, run = RUN): Promise<Settled<SealedRun>> {
  return settled(
    loadPass({
      fs,
      guard: guardOf(fs),
      uid: fs.uid,
      control_root: CTRL,
      run_id: run,
      seal_id: sealIdOf(seed),
    }),
  );
}

/** 重启后(或此刻)读出一个 run 的全部封存文件:`channel\0rel` -> 字节;任一打不开即抛(返回结局而不是抛)。 */
export async function openAll(run: SealedRun): Promise<Settled<Map<string, Buffer>>> {
  return settled(
    (async (): Promise<Map<string, Buffer>> => {
      const out = new Map<string, Buffer>();
      for (const f of listSealedFiles(run)) {
        out.set(
          `${f.channel_id}\0${f.rel}`,
          Buffer.from(await openSealed(run, f.channel_id, f.rel)),
        );
      }
      return out;
    })(),
  );
}

/** 活跃面里的全部文件字节(只含可写频道;`channel\0rel` -> 字节),用来和封存字节比对。 */
export function liveFiles(
  fs: DurableFs,
  roots: Partial<Record<ChannelId, string>>,
): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const spec of CHANNELS) {
    const root = roots[spec.id];
    if (spec.kind !== 'writable' || root === undefined) continue;
    if (fs.kindOf(root) === 'file') {
      out.set(`${spec.id}\0${root.slice(root.lastIndexOf('/') + 1)}`, fs.bytes(root));
      continue;
    }
    for (const rel of fs.walk(root)) {
      if (rel.endsWith('/')) continue;
      out.set(`${spec.id}\0${rel}`, fs.bytes(`${root}/${rel}`));
    }
  }
  return out;
}

/** 封存文件映射转成可比较的纯数据(键 -> 十六进制)。 */
export const hexMap = (m: Map<string, Buffer>): Record<string, string> =>
  Object.fromEntries(
    [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => [k, v.toString('hex')]),
  );
