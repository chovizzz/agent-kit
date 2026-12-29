/**
 * KW6 6r1 真语料远端发布的测试装配(CONTRACT §20.13a E,`remote-mem`):
 * 测试采集替身按固定布局建采集根 → 管线暂存写 `data_dir/pending/<run_id>/` 与快照目录 → 独立 `sealRun` 封存 →
 * 按 §19.23 库入口登记 build attempt(暂存形状)与三次 eval attempt(`release_sha256` 取自封存字节的只读读取端)→
 * 由新的发布实例只经 `loadPass`、事后引用入口与 `openSealed` 取输入,发布到内存目标。
 * 开门只在这里(测试装配给 `realOpenBackends`);生产表为空。所有敏感词都是运行时合成的。
 */
import { expect } from 'vitest';
import { sealRun } from '../../src/leakscan/seal.js';
import { loadPass, type SealedRun } from '../../src/leakscan/sealed-run.js';
import type { ChannelId } from '../../src/leakscan/types.js';
import type { Manifest } from '../../src/ports/types.js';
import type { RenderedRelease } from '../../src/ports/release.js';
import { recordResult, recordScan, registerAttemptStart } from '../../src/registry/attempt.js';
import type { RegistryDeps } from '../../src/registry/store.js';
import {
  createPendingStage,
  parsePending,
  PENDING_FILE,
  renderPending,
  type Pending,
} from '../../src/remote/pending.js';
import {
  publishReal,
  sealedReleaseSource,
  type RealPublishDeps,
  type RealPublishFlags,
  type VerifiedGrantFacts,
} from '../../src/remote/publish-real.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';
import { DurableFs } from '../leak/durable-fs.js';
import { ENDPOINT, PROBE, SAMPLE_A, SAMPLE_B, SAMPLES_PATH, synth } from '../leak/env.js';
import {
  clockOf,
  FakeAttemptEnd,
  guardOf,
  idsOf,
  receiptsOf,
  selftestOf,
  sealIdOf,
  sharedVocab,
} from '../leak/seal-env.js';
import { settled } from '../helpers/settled.js';
import { buildRelease, FakeBudget, makePubEnv } from '../helpers/pub-env.js';
import {
  RemoteMem,
  storageApproval,
  type MemDiag,
  type MemProcOpts,
} from '../helpers/remote-mem.js';
import {
  AT,
  CORPUS_LOCK,
  EVAL_LOCK,
  evalOk,
  h64,
  outcome as settle,
  startInput,
} from '../registry/env.js';

export const RUN = 'run-a1';
export const CTRL = '/ctrl';
export const CAP = '/cap';
export const REGR = '/reg';
export const DATA = '/w/data';
export const STORE = '/w/store';
export const OUT = '/w/out';
export const TOOL = '/repo';
export const GRANT = h64('grant');
/** 发布进程持有的后端凭证值(合成)。 */
export const CRED = `c${synth('publish-cred', 14)}Z`;
export const RUN_DIR = `${CAP}/${RUN}`;
export const PENDING = `${DATA}/pending/${RUN}`;
export const SEAL_DIR = `${CTRL}/${RUN}.${sealIdOf(1)}`;
export const VOID = `${SEAL_DIR}/void.json`;

/** 采集根(§20.13a A 的固定布局)。 */
export const CAPTURE_ROOTS = {
  proc_stdout: `${RUN_DIR}/stdout.cap`,
  proc_stderr: `${RUN_DIR}/stderr.cap`,
  logs: `${RUN_DIR}/logs`,
  error_output: `${RUN_DIR}/error_output`,
  batch_artifacts: `${RUN_DIR}/batch_artifacts`,
  pr_draft: `${RUN_DIR}/pr_draft`,
} as const;
export const ROOTS: Partial<Record<ChannelId, string>> = {
  data_dir: DATA,
  storage_root: STORE,
  external_out: OUT,
  tool_worktree: TOOL,
  ...CAPTURE_ROOTS,
};

export type WorldOpts = {
  /** 评测 attempt:每项是 release_sha256 的取法(`'self'` = 本版本;`null` = 不带键;其它字符串原样)与结局。 */
  evals?: ReadonlyArray<{ rel: 'self' | null | string; pass?: boolean; stage?: 'start' | 'scan' }>;
  /** 跳过 build 登记的某一步(`none` = 不登记)。 */
  build?: 'full' | 'none' | 'start' | 'result';
  /** 渲染产物里另加的页面(路径 -> 文本;进 `RELEASE.json.files`)。 */
  extra?: Record<string, string>;
  /** build 登记的 outcome(缺省 `{staged:true, failed_ratio_ok:true}`)。 */
  buildOutcome?: { staged: boolean; failed_ratio_ok: boolean };
  /** 封存之前改写 `pending.json`;登记的 `pending_sha256` 随改写后的字节走(摘要仍相符)。 */
  editPending?: (p: Pending) => Pending;
  /** 封存之前对文件系统的改动(例如往快照或暂存目录多放一个文件)。 */
  beforeSeal?: (fs: DurableFs) => void;
  /** 来源的现行口径(进快照清单;缺省 = explicit)。 */
  currency?: 'explicit' | 'stated';
  /** 目标(内存远端)。 */
  mem?: RemoteMem;
};

export type RealWorld = Awaited<ReturnType<typeof realWorld>>;

export async function realWorld(o: WorldOpts = {}) {
  // 1. 真语料快照与渲染产物(发布侧只关心字节与清单)
  const e = makePubEnv();
  e.world.cfg.project.corpus = 'real';
  if (o.currency !== undefined)
    e.world.cfg.sources = e.world.cfg.sources.map((s) => ({
      ...s,
      currency: o.currency ?? 'explicit',
    }));
  const snap = await e.snap(1);
  const manifest: Manifest = snap.manifest;
  expect(manifest.corpus).toBe('real');
  const rendered: RenderedRelease = buildRelease({
    generation: 1,
    revision: 0,
    manifest,
    ...(o.extra === undefined ? {} : { extra: o.extra }),
  });

  // 2. 封存场景(一个持久化的内存文件系统):控制目录、工具仓库、四个面、采集根、词样本、登记根
  const fs = new DurableFs();
  fs.mkdirp(CTRL, 0o700);
  fs.writeFile(`${TOOL}/src/x.ts`, 'export const x = 1;\n');
  fs.writeFile(`${STORE}/c.txt`, 'gamma store\n');
  fs.mkdirp(OUT);
  fs.mkdirp(RUN_DIR, 0o700);
  fs.writeFile(CAPTURE_ROOTS.proc_stdout, 'zeta stdout\n', 0o600);
  fs.writeFile(CAPTURE_ROOTS.proc_stderr, 'eta stderr\n', 0o600);
  for (const d of ['logs', 'error_output', 'batch_artifacts', 'pr_draft'] as const)
    fs.mkdirp(CAPTURE_ROOTS[d], 0o700);
  fs.writeFile(`${CAPTURE_ROOTS.logs}/l.txt`, 'delta log\n');
  fs.mkdirp('/home/u/words', 0o700);
  fs.writeFile(SAMPLES_PATH, `${SAMPLE_A}\n\n  ${SAMPLE_B}  \n`, 0o600);
  fs.mkdirp(REGR, 0o700);
  // 快照目录原样复制到 data_dir/staged/<id>/
  for (const rel of e.mem.walk(snap.dir))
    if (!rel.endsWith('/'))
      fs.writeFile(
        `${DATA}/staged/${manifest.snapshot_id}/${rel}`,
        e.mem.readBytes(`${snap.dir}/${rel}`),
      );
  fs.commit();

  // 3. 管线暂存(真实写入器)
  const mem = o.mem ?? new RemoteMem({ corpusClass: 'real' });
  const stage = createPendingStage({
    fs,
    dataDir: DATA,
    runId: RUN,
    targetId: mem.targetId,
    grant_sha256: GRANT,
    corpus_lock_sha256: CORPUS_LOCK,
  });
  const st = await stage({ rendered, manifest, base: null });
  let pendingSha = st.pending_sha256;
  if (o.editPending !== undefined) {
    const file = `${PENDING}/${PENDING_FILE}`;
    const bytes = renderPending(o.editPending(parsePending(utf8(fs.text(file)))));
    fs.overwrite(file, bytes);
    pendingSha = sha256Hex(bytes);
  }
  o.beforeSeal?.(fs);
  fs.commit();

  // 4. 独立封存(测试采集替身给出与固定布局一致的凭据)
  const vocab = await sharedVocab();
  const sealed = await settled(
    sealRun({
      fs,
      vocab,
      runLocation: 'local',
      run_id: RUN,
      surfaces: ROOTS,
      receipts: receiptsOf(ROOTS),
      control_root: CTRL,
      guard: guardOf(fs, TOOL),
      uid: fs.uid,
      toolRepoRoot: TOOL,
      attemptEnd: new FakeAttemptEnd(ROOTS),
      selftest: selftestOf(ROOTS, RUN),
      clock: clockOf(),
      ids: idsOf(1),
    }),
  );
  expect(sealed.ok && sealed.value.outcome).toBe('passed');
  const passed =
    sealed.ok && sealed.value.outcome === 'passed'
      ? sealed.value
      : { run_id: RUN, seal_id: sealIdOf(1), pass_sha256: h64('none') };

  // 5. 登记(库入口)
  let nonce = 0;
  const reg = (over: Partial<RegistryDeps> = {}): RegistryDeps => ({
    fs,
    uid: fs.uid,
    root: REGR,
    verifyRoot: async () => undefined,
    nonce: () => `n${nonce++}`,
    ...over,
  });
  const loadRun = async (): Promise<SealedRun> =>
    loadPass({
      fs,
      guard: guardOf(fs, TOOL),
      uid: fs.uid,
      control_root: CTRL,
      run_id: RUN,
      seal_id: passed.seal_id,
    });
  const buildMode = o.build ?? 'full';
  if (buildMode !== 'none') {
    const cap = await registerAttemptStart(reg(), startInput(RUN, {}, 'build'));
    if (buildMode !== 'start') {
      // 装配本身的成败也只表现为断言:登记拒收暂存形状时红在这里
      const rr = await settle(
        recordResult(reg(), cap, {
          terminal: 'completed',
          tokens_charged: 10,
          outcome: o.buildOutcome ?? { staged: true, failed_ratio_ok: true },
          ended_at: AT,
          pending_sha256: pendingSha,
        }),
      );
      expect(rr).toMatchObject({ ok: true });
    }
    if (buildMode === 'full')
      await recordScan(reg(), {
        run_id: RUN,
        leak_scan: {
          verdict: 'pass',
          seal_id: passed.seal_id,
          pass_sha256: passed.pass_sha256,
          surfaces: ['data_dir'],
        },
        at: AT,
      });
  }
  // 评测读暂存版本只经封存字节的只读读取端
  const src = await sealedReleaseSource(await loadRun());
  const head = await src.readHead();
  const relSha = head.pointer?.release_sha256 ?? '';
  expect(relSha).toBe(rendered.release.release_sha256);
  const evals = o.evals ?? [{ rel: 'self' }, { rel: 'self' }, { rel: 'self' }];
  let k = 0;
  for (const ev of evals) {
    const id = `run-e${++k}`;
    const rs = ev.rel === 'self' ? relSha : ev.rel;
    const cap = await registerAttemptStart(
      reg(),
      startInput(id, rs === null ? {} : { release_sha256: rs }, 'eval'),
    );
    if (ev.stage === 'start') continue;
    await recordResult(
      reg(),
      cap,
      ev.pass === false ? { ...evalOk, outcome: { ...evalOk.outcome, passed: false } } : evalOk,
    );
    await recordScan(reg(), {
      run_id: id,
      leak_scan: {
        verdict: 'pass',
        seal_id: h64(`eval-seal-${k}`).slice(0, 32),
        pass_sha256: h64(`eval-pass-${k}`),
        surfaces: ['data_dir'],
      },
      at: AT,
    });
  }
  fs.commit();

  // 6. 发布实例的依赖(测试装配开门)
  let nowMs = Date.parse('2026-06-01T08:00:00Z');
  const clock = { now: () => new Date(nowMs) };
  const budget = new FakeBudget();
  const locks = { held: 0, taken: 0 };
  const grantFacts = (): VerifiedGrantFacts => ({
    grant_sha256: GRANT,
    corpus_lock_sha256: CORPUS_LOCK,
    lock_files: new Map(manifest.files.map((f) => [f.path, f.frozen_sha256] as const)),
    registry_root_sha256: sha256Hex(REGR),
    sources_currency_sha256: null,
    grant_eval_lock_sha256: EVAL_LOCK,
    current_eval_lock_sha256: EVAL_LOCK,
  });
  const flags: RealPublishFlags = {
    run_id: RUN,
    seal_id: passed.seal_id,
    registry_root: REGR,
    control_root: CTRL,
    capture_root: CAP,
    tool_worktree: TOOL,
    external_out: OUT,
  };
  type DepsOver = Partial<RealPublishDeps<MemDiag>> & { proc?: MemProcOpts };
  const deps = (over: DepsOver = {}): RealPublishDeps<MemDiag> => {
    const { proc, ...rest } = over;
    return {
      backend: mem.backend(proc),
      openBackends: ['local', 'ssh'],
      realOpenBackends: ['ssh'],
      cfg: {
        project: { name: 'demo', corpus: 'real' },
        allowCategories: ['docs'],
        approvals: [storageApproval()],
        approvalId: 'st-1',
      },
      clock,
      dataDir: DATA,
      storageRoot: STORE,
      budget,
      seal: { fs, guard: guardOf(fs, TOOL), uid: fs.uid, ids: idsOf(500) },
      registry: {
        fs,
        uid: fs.uid,
        verifyRoot: async () => undefined,
        nonce: () => `p${nonce++}`,
      },
      grant: { verify: async () => grantFacts() },
      words: {
        fs,
        samplesPath: SAMPLES_PATH,
        uid: fs.uid,
        keySource: () => PROBE,
        endpoint: ENDPOINT,
      },
      credentialSources: [() => CRED],
      buildLock: async () => {
        locks.held++;
        locks.taken++;
        return {
          release: async () => {
            locks.held--;
          },
        };
      },
      ...rest,
    };
  };
  /** 远端版本内容写(对象)数、指针提交数。 */
  const writes = (): { objects: number; commits: number } => ({
    objects: mem.objects.size,
    commits: mem.calls.filter((c) => c === 'commit').length,
  });
  return {
    e,
    fs,
    mem,
    manifest,
    rendered,
    pending: st,
    passed,
    relSha,
    flags,
    deps,
    reg,
    loadRun,
    budget,
    locks,
    grantFacts,
    writes,
    setNow: (iso: string) => void (nowMs = Date.parse(iso)),
    publish: (over: DepsOver = {}, f: Partial<RealPublishFlags> = {}) =>
      publishReal(deps(over), { ...flags, ...f }),
  };
}
