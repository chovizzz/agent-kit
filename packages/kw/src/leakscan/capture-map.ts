import type {
  CaptureChannelId,
  CapturePort,
  CaptureRootVerifier,
  CaptureSession,
  LaunchRequest,
} from '../ports/capture.js';
import { CAPTURE_CHANNELS } from '../ports/capture.js';
import { verifyControlRoot, verifyDisjoint, type ControlGuard } from './control.js';
import type { SealFs } from './fsio.js';
import { leakFail, type CaptureReceipt, type ChannelId, type LeakReason } from './types.js';

/**
 * 消费方一侧的采集接线(CONTRACT §19.19;S5.5-c1):适配器不引 `leakscan/`,所以「核验规则」「结果 -> 封闭 reason」都在这里。
 * 本模块只经端口与 `control.ts`,不碰 `adapters/`;真实适配器在部署组装处注入。
 */

/**
 * 采集根在运行目录下的固定名(CONTRACT §20.13a A):与采集适配器(`adapters/capture-protocol.ts` 的 `NAME_OF`)逐项相同。
 * 本目录不引适配器,故另写一份;测试钉两份相等(改一处不改另一处即红)。
 */
export const CAPTURE_ROOT_NAMES: Readonly<Record<CaptureChannelId, string>> = Object.freeze({
  proc_stdout: 'stdout.cap',
  proc_stderr: 'stderr.cap',
  logs: 'logs',
  error_output: 'error_output',
  batch_artifacts: 'batch_artifacts',
  pr_draft: 'pr_draft',
});

/** 只支持本机运行:`remote` 在任何写入之前即 `unsupported_location`(远端两频道的采集待 S5.6 的运行地点 / 密钥送达)。 */
export function assertLocalOnly(loc: unknown): asserts loc is 'local' {
  // MUTATION-ANCHOR: M-CAP-LOCAL-ONLY(只支持 local:remote(以及任何其它值)一律 unsupported_location,先于任何写入)
  if (loc === 'local') return;
  throw leakFail(loc === 'remote' ? 'unsupported_location' : 'internal');
}

export type CaptureRootVerifierDeps = {
  readonly fs: SealFs;
  readonly guard: ControlGuard;
  readonly uid: number;
  /** 控制目录:与捕获根互不包含。 */
  readonly control_root: string;
  /** 全部面根(数据目录 / 存储根 / 外部输出 / 工作树等):与捕获根互不包含。 */
  readonly surface_roots: ReadonlyArray<{ readonly channel_id: ChannelId; readonly root: string }>;
};

/**
 * 捕获根核验器:与控制目录**同一套**核验(`verifyControlRoot`:规范路径 / 字面 = realpath / 真实目录 / 0700 / 属主 / 祖先无 `.git` /
 * 不在也不含工具仓库 / 守卫纵深),并与控制根、全部面根双向不相交(`verifyDisjoint`:字面 / realpath / dev:ino 祖先链 / 独立枚举)。
 * 任一不符、任何抛出的值一律 `launch_refused`(不带原因细节)。适配器在**任何写入之前**调用它。
 */
export function makeCaptureRootVerifier(o: CaptureRootVerifierDeps): CaptureRootVerifier {
  const control = o.control_root;
  const surfaces = o.surface_roots.map((s) => ({ channel_id: s.channel_id, root: s.root }));
  return async (capture_root: string, tool_repo_root: string): Promise<void> => {
    try {
      const deps = { fs: o.fs, guard: o.guard, uid: o.uid, toolRepoRoot: tool_repo_root };
      const id = await verifyControlRoot(deps, capture_root);
      await verifyDisjoint(deps, capture_root, id, [
        { channel_id: 'control_root', root: control },
        ...surfaces,
      ]);
    } catch {
      throw leakFail('launch_refused');
    }
  };
}

/**
 * 启动采集并把判别联合收成会话或封闭失败:`refused` -> `launch_refused`;`failed` / `aborted` -> `capture_failed`
 * (中止 = 该次运行不可封存);端口抛出的任何值 -> `capture_failed`,不带原值。
 */
export async function launchCapture(
  port: CapturePort,
  req: LaunchRequest,
): Promise<CaptureSession> {
  let r: unknown;
  try {
    r = await port.launch(req);
  } catch {
    throw leakFail('capture_failed');
  }
  const kind = (r as { kind?: unknown } | null)?.kind;
  if (kind === 'ok') {
    const session = (r as { session?: unknown }).session;
    if (typeof session !== 'object' || session === null) throw leakFail('capture_failed');
    return session as CaptureSession;
  }
  const reason: LeakReason = kind === 'refused' ? 'launch_refused' : 'capture_failed';
  throw leakFail(reason);
}

/** 会话的 6 个采集凭据(`sealRun` 的 `receipts` 入参形状):复核不过 / 抛错 -> `capture_failed`。 */
export async function captureReceipts(
  session: CaptureSession,
): Promise<Partial<Record<ChannelId, CaptureReceipt>>> {
  let got: unknown;
  try {
    got = await session.receipts();
  } catch {
    throw leakFail('capture_failed');
  }
  if (typeof got !== 'object' || got === null) throw leakFail('capture_failed');
  const out: Partial<Record<ChannelId, CaptureReceipt>> = {};
  for (const ch of CAPTURE_CHANNELS) {
    const x = (got as Partial<Record<CaptureChannelId, CaptureReceipt>>)[ch];
    if (
      typeof x !== 'object' ||
      x === null ||
      x.channel_id !== ch ||
      x.closed !== true ||
      !/^[0-9a-f]{64}$/.test(x.capture_id) ||
      !/^[0-9a-f]{64}$/.test(x.root_sha256)
    )
      throw leakFail('capture_failed');
    out[ch] = {
      channel_id: ch,
      root_sha256: x.root_sha256,
      closed: true,
      capture_id: x.capture_id,
    };
  }
  if (new Set(Object.values(out).map((r) => r.capture_id)).size !== CAPTURE_CHANNELS.length)
    throw leakFail('capture_failed');
  return out;
}
