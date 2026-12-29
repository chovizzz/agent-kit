import type { AuthVerifier, ModelAdapter, Scheduler, VoucherClaimer } from '../ports/model.js';
import type { BypassReport } from '../adapters/dispatch.js';
import type { Clock, FsPort } from '../ports/fs.js';
import type { ValidatedConfig } from '../config/types.js';
import type { FakeScript } from '../adapters/fake.js';
import type { SupportJudge } from '../ports/types.js';
import type { HttpGetter, HttpTransport } from '../ports/http.js';
import type { ProcessRunner } from '../ports/process.js';
import type { HttpAdapterFactory, HttpAdapterId } from '../adapters/registry.js';
import type { StdioIo } from '../mcp/stdio.js';
import type { RemoteStoreIo } from '../remote/server.js';
import type { SpawnPort, SshTrustFiles } from '../remote/ssh-transport.js';
import type { PurgeHttpSend } from '../object/https-send.js';
import type { RunSealedInput } from '../leakscan/runner.js';
import type { CloudflareSetupPorts } from '../setup/cloudflare.js';

/** 适配器工厂(测试接缝:T7.11a 用计数工厂断言审批不符时「从未被调用」)。 */
export type AdapterFactory = (a: {
  cfg: ValidatedConfig;
  /** 只含 verify 的运行时窄端口(拿不到 authorize / check)。 */
  verifier: AuthVerifier;
  /** voucher 认领端口(绑定前一律 forged);旁路上报只计无 voucher / 无授权。 */
  vouchers: VoucherClaimer;
  onBypass: BypassReport;
  script: FakeScript;
  judge?: SupportJudge;
  /** 脚本 delay_ms 的休眠(走 host.scheduler;signal 触发即返回)。 */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}) => ModelAdapter;

/**
 * 进程环境(§14.2:cli 是组合根,唯一读环境变量 / argv / 时钟 / 进程身份的层)。
 * 真实值由 `cli/bin.ts` 装配;测试注入内存实现,这样每个退出码都能直接触发。
 */
export type CliHost = {
  fs: FsPort;
  clock: Clock;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  homeDir: string;
  uid: number;
  /** 工具仓库树根(PathGuard 规则 2)。 */
  toolRepoRoot: string;
  /** `examples/synthetic/` 的绝对路径(`kw init --fixture` 骨架指向它)。 */
  fixtureRoot: string;
  /**
   * 查询 Worker 打包产物的目录(KW6 6b3-5:包目录下的 `dist-worker/`,由 `build:worker` 生成,随 npm 包发布,§21.13)。
   * 缺省 = 本宿主没有产物(`setup cloudflare` 的 Worker 一步报 `worker_bundle_missing`)。
   */
  workerBundleDir?: string;
  /** `kw mcp` 的协议通道(stdin 行入、stdout 行出);缺省 = 本宿主不提供(命令退出码 3)。只有 bin.ts 装配真实流。 */
  mcpIo?: StdioIo;
  /** `kw remote-store --stdio` 的字节通道(§20.5);缺省 = 本宿主不提供(退出码 3)。只有 bin.ts 装配真实流。 */
  remoteStoreIo?: RemoteStoreIo;
  stdout(text: string): void;
  stderr(text: string): void;
  proc: {
    pid: number;
    host: string;
    isPidAlive(pid: number): boolean;
    sleep(ms: number): Promise<void>;
    newNonce(): string;
  };
  scheduler: Scheduler;
  adapterFactory?: AdapterFactory;
  /** 测试接缝(T7.11a 的「构造前拒绝」对真适配器同样适用:审批不符时二者都不得被调用)。缺省 = 真传输 / 注册表。 */
  httpTransportFactory?: (o: { allowLoopbackHttp: boolean }) => HttpTransport;
  /** 测试接缝:`kw setup gateway` 连通检查的只读端口(缺省 = 真传输)。 */
  httpGetterFactory?: (o: { allowLoopbackHttp: boolean }) => HttpGetter;
  /**
   * 测试接缝:ssh 后端的子进程端口与(一次性容器用的)known_hosts / 身份文件。缺省 = 真 `ssh`、使用者自己的配置。
   * bin.ts 不装配它。
   */
  sshPorts?: () => { spawn: SpawnPort; trust?: SshTrustFiles };
  /**
   * 测试接缝(KW6 6b3-3):cloudflare 后端的发送端,对象存储接口与平台核验接口共用。缺省 = 生产 https 发送端
   * (`object/https-send.ts`)。bin.ts 不装配它;读它的只有 `remote-wiring.ts` 与 `remote-purge.ts`(依赖闸)。
   */
  objectSend?: () => PurgeHttpSend;
  /**
   * 测试接缝(KW6 6b3-4):`kw setup cloudflare` 的端口(平台管理接口与对象存储的发送端、钥匙串、随机源、Worker 打包产物)。
   * 缺省 = 生产实现(`cli/setup.ts`)。bin.ts 不装配它;读它的只有 `cli/setup.ts`(依赖闸)。
   */
  cloudflareSetup?: () => CloudflareSetupPorts;
  /** 测试接缝:claude-cli 的子进程端口(缺省 = 真 runner)。 */
  processRunnerFactory?: () => ProcessRunner;
  httpAdapterFactories?: Partial<Record<HttpAdapterId, HttpAdapterFactory>>;
  /**
   * `kw leak-scan` 的端口(CONTRACT §19.20):缺省 = 本宿主不提供(命令以 `internal` 失败,不降级)。
   * 真实值只由 `cli/bin.ts` 装配(`NodeFs`、`capture-spawn`、`fs-watch`、真随机标识);测试注入替身。
   */
  leakScan?: {
    fs: RunSealedInput['fs'];
    ids: RunSealedInput['ids'];
    watch: RunSealedInput['watch'];
    makeCapture: RunSealedInput['makeCapture'];
    /** 探针子进程与目标子命令用的可执行文件(绝对路径)。 */
    node: string;
    /** 探针入口脚本(`adapters/capture-probe`;绝对路径)。 */
    probeEntry: string;
    /** 目标子命令的启动前缀:`kw` 自身的入口(如 `[bin.js]`);其后接 `build` / `eval` / `eval-judge` 与 `--config <cfg>`。 */
    childArgsPrefix: readonly string[];
    signal?: AbortSignal;
  };
};
