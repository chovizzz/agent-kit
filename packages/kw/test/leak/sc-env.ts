import { PathGuard } from '../../src/paths/guard.js';
import { createWorktreeWatch } from '../../src/leakscan/worktree-watch.js';
import type { RunSealedInput } from '../../src/leakscan/runner.js';
import type { ChannelId } from '../../src/leakscan/types.js';
import type { IdSource } from '../../src/ports/attempt-end.js';
import {
  CAPTURE_CHANNELS,
  PROBE_ENV_OF,
  PROBE_FILE,
  type CaptureChannelId,
  type CapturePort,
  type CaptureReceiptData,
  type CaptureRootVerifier,
  type FsWatchFactory,
  type FsWatchHandle,
  type LaunchRequest,
  type LaunchResult,
  type WorktreeWatch,
  type WorktreeWatchHandle,
} from '../../src/ports/capture.js';
import { sha256Hex } from '../../src/util/hash.js';
import { DurableFs } from './durable-fs.js';
import { ENDPOINT, PROBE, SAMPLE_A, SAMPLE_B } from './env.js';

/** 运行时拼装的合成值,测试源码里不出现字面量形态的凭据(A10 扫描的是键名加冒号的中文注释形状)。 */
export const SYNTH_VAL = PROBE;

export const SC = {
  samples: '/home/u/words/samples.txt',
  ctrl: '/ctrl',
  cap: '/cap',
  repo: '/repo',
  data: '/w/data',
  store: '/w/store',
  out: '/w/out',
  run: 'run-c2',
  node: '/usr/bin/node',
  probe: '/opt/kw/adapters/capture-probe.js',
} as const;

/** 内存世界:样本文件、控制目录 / 捕获根(0700)、工具仓库(含一个文件)、三个数据面。 */
export function makeScWorld(fs: DurableFs = new DurableFs()): DurableFs {
  fs.mkdirp('/home/u/words', 0o700);
  fs.writeFile(SC.samples, `${SAMPLE_A}\n\n  ${SAMPLE_B}  \n`, 0o600);
  fs.mkdirp(SC.ctrl, 0o700);
  fs.mkdirp(SC.cap, 0o700);
  fs.mkdirp(`${SC.repo}/src`);
  fs.writeFile(`${SC.repo}/src/x.ts`, 'export const x = 1;\n');
  fs.writeFile(`${SC.data}/a.txt`, 'alpha data\n');
  fs.writeFile(`${SC.store}/c.txt`, 'gamma store\n');
  fs.mkdirp(SC.out);
  fs.commit();
  return fs;
}

/** 递增的 32 位十六进制标识。 */
export function seqIds(start = 0x1000): IdSource & { calls: number } {
  let n = start;
  const src = {
    calls: 0,
    next(): string {
      src.calls++;
      return (++n).toString(16).padStart(32, '0');
    },
  };
  return src;
}

/** 假监视工厂:记录开 / 关,可手动触发事件。 */
export class FakeFactory implements FsWatchFactory {
  opened: string[] = [];
  closed = 0;
  throwOnOpen = false;
  onEvent: () => void = () => undefined;
  onError: () => void = () => undefined;
  open(root: string, onEvent: () => void, onError: () => void): FsWatchHandle {
    if (this.throwOnOpen) throw new Error('watch');
    this.opened.push(root);
    this.onEvent = onEvent;
    this.onError = onError;
    return {
      close: (): void => {
        this.closed++;
      },
    };
  }
}

/** 生产子进程的行为(在假采集里同步写文件)。 */
export type ProdChild = (ctx: {
  fs: DurableFs;
  roots: Readonly<Record<CaptureChannelId, string>>;
  req: LaunchRequest;
}) => void | Promise<void>;

/**
 * 假采集端口(内存):同样调用注入的捕获根核验器,按真实布局建运行目录与 6 个根;
 * 探针子进程(参数里是探针入口)按 `PROBE_ENV_OF` 写各频道标记,可注入「关闭某个捕获」「串线」;
 * 生产子进程由 `prod` 回调写内容。真实捕获路径由 `selftest-real` 的真子进程用例覆盖。
 */
export class FakeCapture implements CapturePort {
  launches: LaunchRequest[] = [];
  /** 探针里不写的频道(模拟捕获 fd 被指向 /dev/null)。 */
  drop = new Set<CaptureChannelId>();
  /** 串线:`from` 的标记写进 `to` 的根(`from` 自己不写)。 */
  cross: Array<{ from: CaptureChannelId; to: CaptureChannelId }> = [];
  prod: ProdChild = () => undefined;
  exit: number | null = 0;
  /** 探针子进程的退出码(非 0 = 探针自己失败)。 */
  probeExit: number | null = 0;
  signal: string | null = null;
  /** 返回的联合:非空时直接返回它(不建任何东西)。 */
  forced: LaunchResult | null = null;
  receiptsThrow = false;
  groupAliveAfter = false;
  constructor(
    readonly fs: DurableFs,
    readonly verify: CaptureRootVerifier,
  ) {}

  async launch(req: LaunchRequest): Promise<LaunchResult> {
    this.launches.push(req);
    if (this.forced !== null) return this.forced;
    try {
      await this.verify(req.capture_root, req.tool_repo_root);
    } catch {
      return { kind: 'refused' };
    }
    const runDir = `${req.capture_root}/${req.run_id}`;
    try {
      await this.fs.mkdir(runDir, 0o700);
    } catch {
      return { kind: 'refused' };
    }
    const names: Record<CaptureChannelId, string> = {
      proc_stdout: `${runDir}/stdout.cap`,
      proc_stderr: `${runDir}/stderr.cap`,
      logs: `${runDir}/logs`,
      error_output: `${runDir}/error_output`,
      batch_artifacts: `${runDir}/batch_artifacts`,
      pr_draft: `${runDir}/pr_draft`,
    };
    for (const ch of CAPTURE_CHANNELS) {
      if (ch === 'proc_stdout' || ch === 'proc_stderr') this.fs.writeFile(names[ch], '', 0o600);
      else this.fs.mkdirp(names[ch], 0o700);
    }
    const isProbe = req.child.args.length === 1 && req.child.args[0] === SC.probe;
    if (isProbe) this.simulateProbe(req, names);
    else await this.prod({ fs: this.fs, roots: names, req });
    this.fs.commit();
    const exit = isProbe ? this.probeExit : this.exit;
    const signal = isProbe ? null : this.signal;
    const alive = this.groupAliveAfter;
    const throws = this.receiptsThrow;
    return {
      kind: 'ok',
      session: {
        roots: Object.freeze({ ...names }),
        outcome: Object.freeze({ exit_code: exit, signal }),
        groupAlive: (): Promise<boolean> => Promise.resolve(alive),
        receipts: (): Promise<Readonly<Record<CaptureChannelId, CaptureReceiptData>>> => {
          if (throws) return Promise.reject(new Error('receipts'));
          const out = {} as Record<CaptureChannelId, CaptureReceiptData>;
          for (const ch of CAPTURE_CHANNELS)
            out[ch] = {
              channel_id: ch,
              root_sha256: sha256Hex(names[ch]),
              closed: true,
              capture_id: sha256Hex(`${req.run_id}\0${ch}`),
            };
          return Promise.resolve(out);
        },
      },
    };
  }

  private simulateProbe(req: LaunchRequest, roots: Record<CaptureChannelId, string>): void {
    const marker = (ch: CaptureChannelId): string => req.child.env[PROBE_ENV_OF[ch]] as string;
    const put = (from: CaptureChannelId, to: CaptureChannelId, text: string): void => {
      if (to === 'proc_stdout' || to === 'proc_stderr') this.fs.append(roots[to], `${text}\n`);
      else
        this.fs.writeFile(
          from === to ? `${roots[to]}/${PROBE_FILE}` : `${roots[to]}/${PROBE_FILE}.from-${from}`,
          `${text}\n`,
          0o600,
        );
    };
    for (const ch of CAPTURE_CHANNELS) {
      if (this.drop.has(ch)) continue;
      const x = this.cross.find((c) => c.from === ch);
      put(ch, x === undefined ? ch : x.to, marker(ch));
    }
  }
}

/** 一次运行的全部可变件。 */
export type RunKit = {
  fs: DurableFs;
  factory: FakeFactory;
  cap: () => FakeCapture;
  input: RunSealedInput;
  ids: IdSource & { calls: number };
  /** 对 `RunSealedInput.watch` 的包装:可强制 `triggered` / `unchanged`。 */
  witness: {
    forceTriggered: boolean;
    forceChanged: boolean;
    /** 元数据复核恒报「未变」(用来单独检验内容级比对)。 */
    forceSame: boolean;
    starts: number;
  };
  /** makeCapture 被调用的次数。 */
  made: { n: number };
};

export function runKit(
  o: {
    fs?: DurableFs;
    over?: Partial<RunSealedInput>;
    setup?: (cap: FakeCapture) => void;
  } = {},
): RunKit {
  const fs = o.fs ?? makeScWorld();
  const factory = new FakeFactory();
  const ids = seqIds();
  const real: WorktreeWatch = createWorktreeWatch({ fs, factory });
  const witness = { forceTriggered: false, forceChanged: false, forceSame: false, starts: 0 };
  const watch: WorktreeWatch = {
    async start(root: string): Promise<WorktreeWatchHandle> {
      witness.starts++;
      const h = await real.start(root);
      return {
        root: h.root,
        baseline: h.baseline,
        triggered: (): boolean => witness.forceTriggered || h.triggered(),
        unchanged: async (): Promise<boolean> =>
          witness.forceSame ? true : !witness.forceChanged && (await h.unchanged()),
        close: (): void => h.close(),
      };
    },
  };
  let cap: FakeCapture | null = null;
  const made = { n: 0 };
  const input: RunSealedInput = {
    run_location: 'local',
    run_id: SC.run,
    fs,
    guard: new PathGuard({ fs, uid: fs.uid, toolRepoRoot: SC.repo, allowInsideGit: false }),
    uid: fs.uid,
    clock: { now: () => new Date(Date.UTC(2026, 11, 18, 0, 0, 0)) },
    ids,
    keySource: () => SYNTH_VAL,
    endpoint: ENDPOINT,
    samplesPath: SC.samples,
    capture_root: SC.cap,
    control_root: SC.ctrl,
    tool_worktree: SC.repo,
    data_dir: SC.data,
    storage_root: SC.store,
    external_out: SC.out,
    child: { file: SC.node, args: ['kw.js', 'build'], cwd: SC.cap, env: {} },
    node: SC.node,
    probe_entry: SC.probe,
    signal: new AbortController().signal,
    makeCapture: (verify) => {
      made.n++;
      cap = new FakeCapture(fs, verify);
      o.setup?.(cap);
      return cap;
    },
    watch,
    ...o.over,
  };
  return {
    fs,
    factory,
    cap: (): FakeCapture => {
      if (cap === null) throw new Error('capture not made');
      return cap;
    },
    input,
    ids,
    witness,
    made,
  };
}

/** 生产子进程的常用写法:把给定文本写进某个采集频道 / 数据面的一个新文件(目录频道)或追加(文件频道)。 */
export function writeTo(
  fs: DurableFs,
  roots: Readonly<Record<CaptureChannelId, string>>,
  ch: ChannelId,
  text: string,
): void {
  if (ch === 'proc_stdout' || ch === 'proc_stderr') fs.append(roots[ch], text);
  else if ((CAPTURE_CHANNELS as readonly string[]).includes(ch))
    fs.writeFile(`${roots[ch as CaptureChannelId]}/out.txt`, text, 0o600);
  else if (ch === 'data_dir') fs.writeFile(`${SC.data}/leak.txt`, text, 0o600);
  else if (ch === 'storage_root') fs.writeFile(`${SC.store}/leak.txt`, text, 0o600);
  else if (ch === 'external_out') fs.writeFile(`${SC.out}/leak.txt`, text, 0o600);
  else throw new Error('channel');
}
