// @ts-check
import tseslint from 'typescript-eslint';

/**
 * A9 / A5 的静态护栏:
 *  - 文件系统:`node:fs` 系列只许出现在 src/io/safe-fs.ts(写)与 src/io/read-fs.ts(读)。
 *  - HOME / 环境变量 / cwd:`node:os`、`process.env`、`process.cwd` 只许出现在 src/io/paths.ts。
 *  - 子进程:`child_process` 只许出现在 src/io/exec.ts(git 白名单)、src/io/llm-exec.ts(受控 LLM 出口,R0)与 src/io/agent-probe.ts(agent 版本探测,N1 订正 #3)。
 *  - LLM 出口:除 src/reflect/backends/** 外,任何文件不得 import / re-export / 动态 import `llm-exec`
 *    (命令层、reflect 干跑路径、judge 都经依赖注入拿后端);测试里只有 llm-exec / backends 的测试可以。
 *  - S0(sync / doctor / update,contracts §19)预写的三道授权闸,对应文件 S1/S6/S7 才建,规则先就位:
 *      · HOME 写出口 `src/io/home-fs.ts`:只许 `src/sync/apply.ts`、`src/update/install.ts`、`src/rsi/personal/**`(见下 §21 W0-11)及其测试引用;
 *      · 网络出口 `src/io/net.ts`:只许 `src/update/**`(launcher 除外)、`src/commands/update.ts` 及其测试引用;
 *        只有它自己可以 import 网络模块 / 用全局 fetch;
 *      · 启动器 `src/update/launcher.ts`:只许 `cli.ts`、`src/cli.ts`、`src/update/**`、`src/commands/update.ts` 及其测试引用;
 *        `io/exec.ts` 将新增的 `runSelf`(S7,唯一能 spawn process.execPath 的入口)只许 launcher.ts 引用;
 *        R20-A0 起另放行零网络桥接 src/update/self-spawn.ts(自动 RSI,contracts §20.9 第 3 条),且该文件不得引用 net / 启动器 / home-fs。
 *        D-AU1/D-AU2 起 installed.ts / auto-install.ts / signal-code.ts 同样不得引用 net / 启动器 / home-fs(钩子闭包零网络)。
 *  - A5(contracts §20.15 R20-15.6):kit 钩子写出口 `src/io/hooks-fs.ts`(第四个写出口)只许 `src/rsi/hooks/**` 及其测试引用;
 *    sync / autosync / update / `src/rsi/{poke,hint,worker,kit-schedule}.ts` / §21 的 `src/rsi/{auto,capability,contrib,exec}/**` / doctor(`src/doctor/**`、`src/commands/doctor.ts`)引用即红;
 *    A6(R20-17.20)新增只读出口 `src/io/hooks-read.ts`(doctor D17 经它读钩子区),它自己可用 fs。
 *  - N1 订正 #3(contracts §20.15-12):agent 版本探测出口 `src/io/agent-probe.ts`(第三个可 import child_process 的文件,只跑 `pi --version`,环境恰为 PATH + 两个固定常量)
 *    只许 `src/rsi/hooks/**`、`src/rsi/agent-version-source.ts`(W0-53 第 2 条:hint / worker 取版本的唯一来源)及其测试 import(静态 / re-export / 动态 import 都拦);它不 import `exec.ts`、不经 `launcher.ts` / `net.ts`,`EXEC_ALLOWLIST` 仍恒为 git。
 *  - N4(contracts §20.18 R20-18.5 / R20-18.25):唯一控制终端出口 `src/io/tty.ts`(第五个出口)。`/dev/tty` 字面量与 `node:tty` 只许它自己;
 *    引用它的只有 `src/commands/judge-ingest.ts`、`src/judge/ingest/**` 及其测试;自动入口(poke / hint / worker / 顺带调度 / sync / update / §21)引用即红
 *    (`test/rsi/import-closure.test.ts` 另有 import 闭包断言)。
 *  - §21 W0-11(contracts §21.24;V1i-10 以契约为准):个人层目录 `src/rsi/personal/**` 是 HOME 写出口 `home-fs.ts` 的第三个授权使用方,
 *    **后置覆盖**收回 `src/rsi/personal/read/**` 与 `src/rsi/personal/judge-signal.ts`(只读侧 / 判定纯函数,仿 self-spawn.ts 的写法);
 *    命令入口 `src/rsi/auto/**` 不拿 home-fs。`runSync`(git 出口)在 `src/rsi/**` 内只许 `src/rsi/personal/{commit,commit-journal,repo-check}.ts`
 *    (私有仓库唯一 git 出口的机械保证;`src/rsi/hooks/**` 不在自动入口闭包内,保持既有放行)。
 *  - 另外禁网络模块与全局 fetch(A8 的运行期垫片是主判据,这里是便宜的第二道)、eval、动态 import、require。
 * 范围:cli.ts、src/、adapters/、test/、vitest.config.ts。ops/ 下的验收工具脚本(B17/B18)不在此列,
 * 它们本来就要读真实 HOME 做快照。
 *
 * 已知绕不过 lint 的洞(靠评审兜):借道第三方包间接写文件;process.stdout.write 重定向到文件;
 * 子进程里的命令自己写盘(exec 默认不继承 HOME,但不拦命令本身)。见 docs/architecture-p0.md。
 */

const NODE_MODULES_FS = ['fs', 'fs/promises'];
const NODE_MODULES_CP = ['child_process', 'worker_threads', 'cluster', 'vm', 'inspector'];
const NODE_MODULES_ENV = ['os', 'process'];
const NODE_MODULES_NET = ['net', 'tls', 'http', 'https', 'http2', 'dns', 'dns/promises', 'dgram'];
const NODE_MODULES_LOADER = ['module'];
const NODE_MODULES_TTY = ['tty'];

/** @param {string[]} names */
const withNodePrefix = (names) => names.flatMap((n) => [n, `node:${n}`]);

const MESSAGES = {
  fs: '文件系统只经 src/io/safe-fs.ts(写)与 src/io/read-fs.ts(读)。',
  cp: '子进程只经 src/io/exec.ts(runSync,git)、src/io/llm-exec.ts(runLlm,受控 LLM 出口)与 src/io/agent-probe.ts(版本探测)。',
  llm: 'LLM 出口 src/io/llm-exec.ts 只许 src/reflect/backends/** 引用;其余代码经依赖注入拿后端。',
  homeFs:
    'HOME 写出口 src/io/home-fs.ts 只许 src/sync/apply.ts、src/update/install.ts 与 src/rsi/personal/**(read/ 与 judge-signal.ts 除外)(及其测试)引用。',
  hooksFs:
    'kit 钩子写出口 src/io/hooks-fs.ts 只许 src/rsi/hooks/**(及其测试)引用(contracts §20.15 R20-15.6)。',
  tty: '控制终端出口 src/io/tty.ts 是唯一可用 /dev/tty 字面量与 node:tty 的文件(contracts §20.18 R20-18.5)。',
  ttyUse:
    '控制终端出口 src/io/tty.ts 只许 src/commands/judge-ingest.ts 与 src/judge/ingest/**(及其测试)引用;自动入口禁引(contracts §20.18 R20-18.25)。',
  netOut:
    '网络出口 src/io/net.ts 只许 src/update/**(launcher.ts 除外)与 src/commands/update.ts(及其测试)引用。',
  launcher:
    '启动器 src/update/launcher.ts 只许 cli.ts / src/cli.ts / src/update/** / src/commands/update.ts(及其测试)引用。',
  agentProbe:
    'agent 版本探测出口 src/io/agent-probe.ts(只跑 `pi --version`)只许 src/rsi/hooks/** 与 src/rsi/agent-version-source.ts(及其测试)引用(contracts §20.15-12 N1 订正 #3、§21.24 W0-53)。',
  runSync:
    '`src/rsi/**` 内 runSync(git 出口)只许 src/rsi/personal/{commit,commit-journal,repo-check}.ts(私有仓库唯一 git 出口,contracts §21.24 W0-11;src/rsi/hooks/** 除外);runGitClosed(受限只读 git 适配器的 spawn 出口,W0-24)在 src/rsi/** 内只许 src/rsi/auto/deps.ts。',
  runSelf:
    'runSelf(spawn process.execPath)只许 src/update/launcher.ts 与零网络桥接 src/update/self-spawn.ts 引用。',
  sigstore: '`sigstore` 包(来源证明验签)只许 src/update/provenance.ts 引用。',
  env: 'HOME/环境/cwd 只经 src/io/paths.ts 的 IoContext。',
  net: 'P0 运行期零网络(A8)。',
  loader: '不得用 module/createRequire 绕开导入限制。',
};

/**
 * allowFs/allowCp/allowEnv/allowNet:该文件**自己**可以 import 对应的 node 模块(出口实现文件);
 * allowLlm/allowHomeFs/allowNetOut/allowLauncher/allowRunSelf:该文件可以 import 对应出口模块(授权使用方)。
 * @param {{ allowFs?: boolean; allowCp?: boolean; allowCpOnly?: boolean; allowEnv?: boolean; allowNet?: boolean; allowLlm?: boolean; allowTty?: boolean; allowTtyUse?: boolean; allowHomeFs?: boolean; allowHooksFs?: boolean; allowNetOut?: boolean; allowLauncher?: boolean; allowRunSelf?: boolean; allowAgentProbe?: boolean; allowSigstore?: boolean; denyRunSync?: boolean }} allow
 */
function restrictions(allow = {}) {
  /** @type {{name: string; message: string}[]} */
  const paths = [];
  /** @type {string[]} */
  const dynamicBanned = [];
  const add = (names, message, allowed) => {
    if (allowed) return;
    for (const name of withNodePrefix(names)) paths.push({ name, message });
    dynamicBanned.push(...names);
  };
  add(NODE_MODULES_FS, MESSAGES.fs, allow.allowFs);
  // allowCpOnly:只放开 child_process;vm / worker_threads / cluster / inspector 照旧禁,动态 import child_process 也照旧禁
  add(
    allow.allowCpOnly ? NODE_MODULES_CP.filter((n) => n !== 'child_process') : NODE_MODULES_CP,
    MESSAGES.cp,
    allow.allowCp,
  );
  if (allow.allowCpOnly) dynamicBanned.push('child_process');
  add(NODE_MODULES_ENV, MESSAGES.env, allow.allowEnv);
  add(NODE_MODULES_NET, MESSAGES.net, allow.allowNet);
  add(NODE_MODULES_LOADER, MESSAGES.loader, false);
  add(NODE_MODULES_TTY, MESSAGES.tty, allow.allowTty);

  const dynamicRe = `^(node:)?(${dynamicBanned.map((n) => n.replace('/', '\\/')).join('|')})$`;
  /** llm-exec 的各种写法:`../io/llm-exec.js`、`./llm-exec`、`src/io/llm-exec.ts` */
  const LLM_EXEC_GROUP = ['**/llm-exec', '**/llm-exec.js', '**/llm-exec.ts', '**/llm-exec.*'];

  const TTY_GROUP = ['**/io/tty', '**/io/tty.*', './tty', './tty.*'];

  /** S0 出口模块的各种写法(import / export-from / 动态 import 共用同一组文件名模式) */
  const HOME_FS_GROUP = ['**/home-fs', '**/home-fs.*'];
  const HOOKS_FS_GROUP = ['**/hooks-fs', '**/hooks-fs.*'];
  const NET_OUT_GROUP = ['**/io/net', '**/io/net.*', './net', './net.*'];
  const LAUNCHER_GROUP = ['**/launcher', '**/launcher.*'];
  const EXEC_GROUP = ['**/io/exec', '**/io/exec.*', './exec', './exec.*'];
  const AGENT_PROBE_GROUP = ['**/agent-probe', '**/agent-probe.*'];

  /** @type {{selector: string; message: string}[]} */
  const syntax = [
    ...(allow.allowTty
      ? []
      : [
          {
            selector: 'Literal[value=/\\/dev\\/tty/]',
            message: `/dev/tty 字面量只许控制终端出口。${MESSAGES.tty}`,
          },
          {
            selector: 'TemplateElement[value.raw=/\\/dev\\/tty/]',
            message: `/dev/tty 字面量只许控制终端出口。${MESSAGES.tty}`,
          },
        ]),
    ...(allow.allowTtyUse
      ? []
      : [
          {
            selector: 'ImportExpression[source.value=/(^|[^a-z])tty(\\.js|\\.ts)?$/]',
            message: `动态 import 也不得绕开控制终端出口限制。${MESSAGES.ttyUse}`,
          },
        ]),
    ...(allow.allowHomeFs
      ? []
      : [
          {
            selector: 'ImportExpression[source.value=/home-fs/]',
            message: `动态 import 也不得绕开 HOME 写出口限制。${MESSAGES.homeFs}`,
          },
        ]),
    ...(allow.allowHooksFs
      ? []
      : [
          {
            selector: 'ImportExpression[source.value=/hooks-fs/]',
            message: `动态 import 也不得绕开 kit 钩子写出口限制。${MESSAGES.hooksFs}`,
          },
        ]),
    ...(allow.allowNetOut
      ? []
      : [
          {
            // 来源以 net / net.js / net.ts 结尾,且 net 前一个字符不是字母(不误伤 magnet 之类)
            selector: 'ImportExpression[source.value=/(^|[^a-z])net(\\.js|\\.ts)?$/]',
            message: `动态 import 也不得绕开网络出口限制。${MESSAGES.netOut}`,
          },
        ]),
    ...(allow.allowRunSelf
      ? []
      : [
          {
            // 动态 import 整个 exec 模块可以绕过 importNames 限制;非 launcher 文件一律禁(静态命名导入 runSync 不受影响)。
            // 前一字符不得是字母或连字符,所以不误伤 llm-exec(它有自己的闸)。
            selector: 'ImportExpression[source.value=/(^|[^a-z-])exec(\\.js|\\.ts)?$/]',
            message: `动态 import 也不得绕开 runSelf 限制。${MESSAGES.runSelf}`,
          },
        ]),
    ...(allow.allowSigstore
      ? []
      : [
          {
            selector: 'ImportExpression[source.value=/^@?sigstore(\\/|$)/]',
            message: `动态 import 也不得绕开 sigstore 限制。${MESSAGES.sigstore}`,
          },
        ]),
    ...(allow.allowLauncher
      ? []
      : [
          {
            selector: 'ImportExpression[source.value=/launcher/]',
            message: `动态 import 也不得绕开启动器限制。${MESSAGES.launcher}`,
          },
        ]),
    ...(allow.allowAgentProbe
      ? []
      : [
          {
            selector: 'ImportExpression[source.value=/agent-probe/]',
            message: `动态 import 也不得绕开版本探测出口限制。${MESSAGES.agentProbe}`,
          },
        ]),
    ...(allow.allowLlm
      ? []
      : [
          {
            selector: 'ImportExpression[source.value=/llm-exec/]',
            message: `动态 import 也不得绕开 LLM 出口限制。${MESSAGES.llm}`,
          },
        ]),
    {
      selector: `ImportExpression[source.value=/${dynamicRe}/]`,
      message: '动态 import 也不得绕开 io 出口。',
    },
    {
      selector: 'ImportExpression[source.value=/%/]',
      message: '动态 import 的来源不得含 % 编码(可借 %2D 之类绕开路径匹配)。',
    },
    {
      selector: 'ImportExpression[source.value=/^(data|http|https|file):/]',
      message: '不得动态 import data:/http(s):/file: URL(静态分析看不到其内容)。',
    },
    {
      selector: "ImportExpression:not([source.type='Literal'])",
      message: '动态 import 的来源必须是字面量(否则无法静态审计)。',
    },
    {
      selector: "CallExpression[callee.name='require']",
      message: '本仓是 ESM,不得使用 require。',
    },
    { selector: "CallExpression[callee.name='eval']", message: '禁止 eval。' },
    {
      selector: "MemberExpression[property.name='constructor']",
      message: '禁止 .constructor(可借 constructor.constructor 造出 Function)。',
    },
    {
      selector: "Property[shorthand=true][key.name='process']",
      message: '不得把 process 放进对象简写属性。',
    },
    { selector: "NewExpression[callee.name='Function']", message: '禁止 new Function。' },
    {
      selector: 'Identifier[name=/^(globalThis|global)$/]',
      message: '不得经 globalThis/global 取 process 等全局绕开限制。',
    },
    {
      // process 只能以 process.<成员> 的形式出现,不能赋给变量、解构、当参数传递
      selector:
        "*:not(MemberExpression):not(Property):not(TSTypeQuery) > Identifier[name='process']",
      message: 'process 只能以 process.<成员> 的形式使用,不得赋值/解构/传递。',
    },
    {
      selector:
        "MemberExpression[object.name='process'][computed=true]:not([property.type='Literal'])",
      message: '不得用动态键访问 process。',
    },
  ];

  /** @type {{object: string; property: string; message: string}[]} */
  const props = [];
  if (!allow.allowEnv) {
    for (const property of ['env', 'cwd', 'chdir', 'umask']) {
      props.push({ object: 'process', property, message: MESSAGES.env });
    }
  }
  for (const property of [
    'binding',
    '_linkedBinding',
    'dlopen',
    'getBuiltinModule',
    'mainModule',
  ]) {
    props.push({ object: 'process', property, message: '不得用 process 的底层入口绕开限制。' });
  }

  return {
    'no-restricted-imports': [
      'error',
      {
        paths,
        patterns: [
          {
            group: ['**/ops/**', 'ops/**'],
            message: 'ops/ 是验收工具脚本,不属于产品代码;src/ adapters/ test/ 不得 import 它。',
          },
          ...(allow.allowLlm ? [] : [{ group: LLM_EXEC_GROUP, message: MESSAGES.llm }]),
          ...(allow.allowSigstore
            ? []
            : [{ group: ['sigstore', 'sigstore/**', '@sigstore/**'], message: MESSAGES.sigstore }]),
          ...(allow.allowTtyUse ? [] : [{ group: TTY_GROUP, message: MESSAGES.ttyUse }]),
          ...(allow.allowHomeFs ? [] : [{ group: HOME_FS_GROUP, message: MESSAGES.homeFs }]),
          ...(allow.allowHooksFs ? [] : [{ group: HOOKS_FS_GROUP, message: MESSAGES.hooksFs }]),
          ...(allow.allowNetOut ? [] : [{ group: NET_OUT_GROUP, message: MESSAGES.netOut }]),
          ...(allow.allowLauncher ? [] : [{ group: LAUNCHER_GROUP, message: MESSAGES.launcher }]),
          // importNames:命名导入、`import *`、`export {…} from` 都会被它拦下
          ...(allow.allowRunSelf
            ? []
            : [{ group: EXEC_GROUP, importNames: ['runSelf'], message: MESSAGES.runSelf }]),
          // §21 W0-11:`src/rsi/**` 内 runSync 的限域(命名导入 / import * / export-from 都被 importNames 拦下)
          ...(allow.denyRunSync
            ? [{ group: EXEC_GROUP, importNames: ['runSync'], message: MESSAGES.runSync }]
            : []),
          // §21 W0-24:`runGitClosed` 在 `src/rsi/**` 内只许 deps.ts(与 runSync 的授权互不相通)
          ...(allow.denyRunGitClosed
            ? [{ group: EXEC_GROUP, importNames: ['runGitClosed'], message: MESSAGES.runSync }]
            : []),
          ...(allow.allowAgentProbe
            ? []
            : [{ group: AGENT_PROBE_GROUP, message: MESSAGES.agentProbe }]),
        ],
      },
    ],
    'no-restricted-syntax': ['error', ...syntax],
    'no-restricted-properties': ['error', ...props],
    'no-restricted-globals': allow.allowNet
      ? 'off'
      : [
          'error',
          { name: 'fetch', message: MESSAGES.net },
          { name: 'XMLHttpRequest', message: MESSAGES.net },
          { name: 'WebSocket', message: MESSAGES.net },
          { name: 'EventSource', message: MESSAGES.net },
        ],
    'no-console': 'error',
  };
}

const EXT = '{ts,mts,cts,js,mjs,cjs}';
const GUARDED = [
  'cli.ts',
  `src/**/*.${EXT}`,
  `adapters/**/*.${EXT}`,
  `test/**/*.${EXT}`,
  'vitest.config.ts',
];

/** 必须起子进程的黑盒测试(验收脚本 ops/、打包产物冒烟、子进程内真 schema 校验)。 */
const SUBPROCESS_TESTS = [
  'test/accept/helpers.ts',
  'test/accept/a3.test.ts',
  'test/accept/a15.test.ts',
  'test/accept/p1-ops.test.ts',
  'test/accept/p1-lifecycle-ops.test.ts',
  'test/accept/p1-sync-update-ops.test.ts',
  'test/ops/helpers.ts',
  // R20 A1:真进程锁测试的子进程支撑(vite 打包 child-entry 后用 node 跑)
  'test/rsi/proc/helper.ts',
  // R20 A2 B3a:零写入审计的真子进程支撑(vite 打包 ro-entry 后用 node 跑 main())
  'test/rsi/proc/ro-helper.ts',
  // R20 A2 B5b:confirm 拒绝路径零写入的真子进程支撑(vite 打包 confirm-entry 后用 node 跑 main())
  'test/rsi/proc/confirm-helper.ts',
  // 装配块 A 段:空写入根(KIT_WRITE_ROOTS=:)下真子进程跑只读适配器的支撑(vite 打包 asm-a-entry 后用 node 跑)
  'test/rsi/proc/asm-a-helper.ts',
  // 装配块 D1a:语料评估启动器 scripts/near-fp-corpus.mjs 的真子进程冒烟(语料为测试合成的临时文件)
  'test/rsi/d1a/near-corpus-launcher.test.ts',
  'test/build/bundle-artifact.test.ts',
  // D-AU3:真实构建 + 真实 npm pack 的支撑与发布前门禁脚本的子进程测试
  'test/build/real-pack-helper.ts',
  'test/build/release-tgz-gate.test.ts',
  // R20 A2 B5-0:发布冻结脚本在沙箱 cwd 里的真子进程测试
  'test/build/publish-freeze.test.ts',
  // R20 A3:真实发布产物(vite 构建的 dist/cli.js)上的钩子入口四组合、stdin 不关闭、端到端起 worker
  'test/rsi/a3-dist.test.ts',
  // 装配块 C1b:真第二进程持个人锁 / kill -9 崩溃点的子进程支撑(vite 打包 c1b-entry 后用 node 跑),与相位 0 下基线 dist vs 当前 dist 的真子进程字节快照(E7)
  'test/rsi/proc/c1b-helper.ts',
  'test/rsi/stage/c1b-e7-dist.test.ts',
  // D-AU1 / D-AU2:真实发布产物上的钩子转发到 current、poke 顺带调度 update(同 a3-dist 的办法)
  'test/rsi/hook-forward-dist.test.ts',
  // 回放用例 check.sh 的正负对照(bash 子进程,写入只落在 makeTempDir 的临时目录)
  'test/cases/replay-checks.test.ts',
  // R21 W7 H3:熔断标记遇到已存在的 FIFO 的拒绝路径;Node 没有建 FIFO 的 API,只能起 mkfifo(只落在 makeTempDir 的临时目录)
  'test/rsi/rollback/w7-pause-marker.test.ts',
];

/**
 * §21 装配块 A 段:读侧组合根与只读适配器(`src/rsi/assemble-read.ts` 等)不得 import 写出口 / 锁 / 子进程出口 / 含写出口的原模块
 * (它们的读侧已拆到 `*-read.ts`)。其余限制照旧(`restrictions` 的全部项 + `denyRunSync` / `denyRunGitClosed`),只**追加**一个 pattern,不放宽任何一项。
 * flat config 后面的同名规则整条替换前面的,所以这里在 `restrictions()` 的结果上追加。负对照在 `test/rsi/asm/a-zero-write.test.ts`(真实 eslint 夹具)。
 */
const READ_ROOT_FILES = [
  'src/rsi/assemble-read.ts',
  'src/rsi/analysis/source-ports.ts',
  'src/rsi/auto/git-path.ts',
  'src/rsi/auto/read/peek.ts',
  'src/rsi/personal/read/credentials.ts',
  'src/rsi/personal/read/step-sources.ts',
  'src/rsi/canary/pause-marker-read.ts',
  'src/rsi/canary/ledger-read.ts',
  'src/judge/store-read.ts',
];
// 同目录 / 上一级的相对写法(`./lock.js`、`../lock.js`)不含路径前缀,所以不带目录段的文件名用「任意目录下的该文件名」形式(与 `lock-read.js` / `ledger-read.js` 等读侧同族文件名不冲突)
const READ_ROOT_FORBIDDEN_MODULES = [
  '**/io/safe-fs.js',
  '**/io/home-fs.js',
  '**/io/exec.js',
  '**/lock.js',
  '**/with-lock.js',
  '**/rsi-dir.js',
  '**/rsi/snapshot.js',
  './snapshot.js',
  '../snapshot.js',
  '**/home-state.js',
  '**/commit.js',
  '**/personal-lock.js',
  '**/rollback-ports.js',
  '**/rollback-repo.js',
  '**/pause-marker.js',
  '**/ledger.js',
  '**/canary-writer.js',
  '**/judge/store.js',
  './store.js',
  '**/state-store.js',
];
function readRootRestrictions() {
  const base = restrictions({ denyRunSync: true, denyRunGitClosed: true });
  const [level, opts] = base['no-restricted-imports'];
  return {
    ...base,
    'no-restricted-imports': [
      level,
      {
        ...opts,
        patterns: [
          ...opts.patterns,
          {
            group: READ_ROOT_FORBIDDEN_MODULES,
            message:
              '§21 装配块 A 段:读侧组合根 / 只读适配器不得 import 写出口、锁、子进程出口或含写出口的原模块(读侧在 *-read.ts)。',
          },
        ],
      },
    ],
  };
}

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'out/**',
      '.state/**',
      // 故意违规的反向对照样本:正常 lint 跳过,test/lint 用 ESLint API 以 ignore:false 单独检查
      'test/fixtures/lint-violations/**',
    ],
  },
  ...tseslint.configs.recommended,
  { files: GUARDED, rules: restrictions() },
  // §21 W0-11:`src/rsi/**` 内 runSync 限域(personal 三个文件放行;hooks 目录保持既有放行)。排在其它 `src/rsi/**` 专属块之前,
  // 它们若要保留该限域须自带 denyRunSync(flat config 后面的同名规则整条替换前面的)。
  {
    files: [`src/rsi/**/*.${EXT}`],
    rules: restrictions({ denyRunSync: true, denyRunGitClosed: true }),
  },
  // §21 W0-11:个人层目录是 HOME 写出口的授权使用方,但只读侧与判定纯函数后置收回;三个 git 文件另放行 runSync。
  {
    files: [`src/rsi/personal/**/*.${EXT}`],
    rules: restrictions({ allowHomeFs: true, denyRunSync: true, denyRunGitClosed: true }),
  },
  {
    files: [
      'src/rsi/personal/commit.ts',
      'src/rsi/personal/commit-journal.ts',
      'src/rsi/personal/repo-check.ts',
    ],
    rules: restrictions({ allowHomeFs: true, denyRunGitClosed: true }),
  },
  {
    files: [`src/rsi/personal/read/**/*.${EXT}`, 'src/rsi/personal/judge-signal.ts'],
    rules: restrictions({ denyRunSync: true, denyRunGitClosed: true }),
  },
  // §21 W0-24:受限只读 git 适配器的 spawn 出口 `runGitClosed` 只在部署组装处(deps.ts)引用;适配器本身(personal/read/)拿注入的 spawn。
  { files: ['src/rsi/auto/deps.ts'], rules: restrictions({ denyRunSync: true }) },
  { files: READ_ROOT_FILES, rules: readRootRestrictions() },
  { files: ['src/io/safe-fs.ts', 'src/io/read-fs.ts'], rules: restrictions({ allowFs: true }) },
  { files: ['src/io/paths.ts'], rules: restrictions({ allowEnv: true }) },
  { files: ['src/io/exec.ts'], rules: restrictions({ allowCp: true }) },
  // N1 订正 #3(contracts §20.15-12):agent 版本探测出口。自己可用 child_process;能 import 它的只有 src/rsi/hooks/**、src/rsi/agent-version-source.ts 与其测试(见下)。
  { files: ['src/io/agent-probe.ts'], rules: restrictions({ allowCp: true }) },
  // R0:受控 LLM 出口。llm-exec.ts 自己可用 child_process;能引用它的只有 reflect 后端目录与它们的测试。
  // 注意:flat config 里后面的同名规则会**整条替换**前面的,所以放行必须走 restrictions({...}) 生成,不能另写一块只含局部规则的 override。
  { files: ['src/io/llm-exec.ts'], rules: restrictions({ allowCp: true }) },
  {
    files: [
      `src/reflect/backends/**/*.${EXT}`,
      'test/io/llm-exec.test.ts',
      // host-env 测试只用纯函数 filterLlmEnv / LLM_ENV_ALLOW 钉住 hostEnv 与子进程白名单一致,不 spawn、不碰 runLlm
      'test/io/llm-exec-host-env.test.ts',
      `test/reflect/backends/**/*.${EXT}`,
    ],
    rules: restrictions({ allowLlm: true }),
  },
  // N4(R20-18.5 / R20-18.25):控制终端出口。tty.ts 自己可用 node:fs / node:tty 与 /dev/tty 字面量;
  // 能引用它的只有 judge-ingest 命令入口、src/judge/ingest/** 与对应测试(每块都必须由 restrictions({...}) 生成完整规则)。
  { files: ['src/io/tty.ts'], rules: restrictions({ allowFs: true, allowTty: true }) },
  {
    files: [
      'src/commands/judge-ingest.ts',
      `src/judge/ingest/**/*.${EXT}`,
      'test/io/tty*.test.ts',
      `test/judge/ingest/**/*.${EXT}`,
    ],
    rules: restrictions({ allowTtyUse: true }),
  },
  // S0:HOME 写出口。home-fs.ts 自己可用 fs(它是第三个写出口);能引用它的只有下面这几个文件与对应测试。
  // 同样注意:每块都必须由 restrictions({...}) 生成完整规则,后面同名规则会整条替换前面的。
  { files: ['src/io/home-fs.ts'], rules: restrictions({ allowFs: true }) },
  // 测试夹具:在守卫之外造 / 拆 nlink>1 的中间态(原因见文件头注释);只此一个文件放开 node:fs。
  { files: ['test/helpers/raw-links.ts'], rules: restrictions({ allowFs: true }) },
  // 测试夹具:进程级 umask 切换(原因见文件头注释);只此一个文件放开 process.env / cwd / chdir / umask。
  { files: ['test/helpers/umask.ts'], rules: restrictions({ allowEnv: true }) },
  { files: ['src/sync/apply.ts'], rules: restrictions({ allowHomeFs: true }) },
  { files: ['test/io/home-fs*.test.ts'], rules: restrictions({ allowHomeFs: true }) },
  { files: ['test/sync/apply*.test.ts'], rules: restrictions({ allowHomeFs: true }) },
  // A5(R20-15.6):kit 钩子写出口。hooks-fs.ts 自己可用 fs;能引用它的只有 src/rsi/hooks/** 与对应测试(同样必须由 restrictions({...}) 生成完整规则)。
  { files: ['src/io/hooks-fs.ts'], rules: restrictions({ allowFs: true }) },
  // A6(R20-17.20):钩子区的只读出口 hooks-read.ts(只含读取;doctor 只许 import 它)自己可用 fs,但不得引用 hooks-fs / 子进程 / 网络 / 环境。
  { files: ['src/io/hooks-read.ts'], rules: restrictions({ allowFs: true }) },
  {
    files: [`src/rsi/hooks/**/*.${EXT}`],
    rules: restrictions({ allowHooksFs: true, allowAgentProbe: true }),
  },
  {
    files: [`test/rsi/hooks/**/*.${EXT}`, 'test/io/hooks-fs*.test.ts'],
    rules: restrictions({ allowHooksFs: true, allowAgentProbe: true }),
  },
  // W0-53 第 2 条:hint / worker 取 agent 版本的唯一来源模块。恰好这一个文件(及其一个测试文件)多放行探测出口;`src/rsi/**` 的 git 限域照旧。
  {
    files: ['src/rsi/agent-version-source.ts'],
    rules: restrictions({ allowAgentProbe: true, denyRunSync: true, denyRunGitClosed: true }),
  },
  {
    files: ['test/rsi/agent-version/agent-version-source.test.ts'],
    rules: restrictions({ allowAgentProbe: true }),
  },
  // 授权闸的红绿对测试要同时演练通用 home-fs 对 kit-hooks 条目的拒绝(这一个文件才多放行 home-fs)
  {
    files: ['test/rsi/hooks/a5-gate.test.ts'],
    rules: restrictions({ allowHooksFs: true, allowHomeFs: true, allowAgentProbe: true }),
  },
  // S0:网络出口。net.ts 自己可用网络模块与全局 fetch;使用方是 update 模块(launcher 除外)。
  { files: ['src/io/net.ts'], rules: restrictions({ allowNet: true }) },
  { files: ['test/io/net*.test.ts'], rules: restrictions({ allowNetOut: true }) },
  {
    files: [`src/update/**/*.${EXT}`],
    rules: restrictions({ allowNetOut: true, allowLauncher: true }),
  },
  {
    files: ['src/commands/update.ts'],
    rules: restrictions({ allowNetOut: true, allowLauncher: true }),
  },
  {
    // update 测试(安装器测试另可引用 home-fs;不能把 test/update/** 整体放开 home-fs)
    files: [`test/update/**/*.${EXT}`],
    rules: restrictions({ allowNetOut: true, allowLauncher: true }),
  },
  // S0:启动器。launcher.ts 本身不得引用 net.ts / home-fs(最小权限),只它能引用 runSelf。
  // 以下三块排在上面 src/update/** 之后,对 launcher.ts / install.ts 的更窄(或更宽)规则整条覆盖。
  { files: ['src/update/launcher.ts'], rules: restrictions({ allowRunSelf: true }) },
  // R20-A0(contracts §20.1 R20-1.1、§20.9 第 3 条 ①):自动 RSI 的零网络 runSelf 桥接。poke / hint / worker 的 import 闭包不得含
  // net.ts,所以不能经 launcher.ts(→ install.ts → net.ts)。这一块**只**多放行 runSelf;它排在上面的 `src/update/**` 之后,
  // 把该目录给的 allowNetOut / allowLauncher 整条收回——桥接文件不得引用 net / 启动器 / home-fs / sigstore,其余限制与默认一致。
  { files: ['src/update/self-spawn.ts'], rules: restrictions({ allowRunSelf: true }) },
  // D-AU1 / D-AU2(contracts §20.19):钩子入口经 self-spawn.ts 引用的 update 只读构件——current 判据 / 状态读取 / 完整树校验(installed.ts)、
  // auto_install 读取(auto-install.ts)、退出码折算(signal-code.ts)。它们的 import 闭包必须零网络(R20-1.1),
  // 所以同样把 `src/update/**` 给的 allowNetOut / allowLauncher 整条收回:不得引用 net.ts / 启动器 / home-fs / sigstore / runSelf。
  // policy.ts / state.ts 的零网络由 import 闭包测试钉(它们既有的 lint 放行不动;网络码表已搬到 contracts/net-error.ts)。
  {
    files: ['src/update/installed.ts', 'src/update/auto-install.ts', 'src/update/signal-code.ts'],
    rules: restrictions({}),
  },
  // S7a:来源证明验签。provenance.ts 是唯一可 import `sigstore` 的文件(其余权限同 src/update/**)。
  {
    files: ['src/update/provenance.ts'],
    rules: restrictions({ allowNetOut: true, allowLauncher: true, allowSigstore: true }),
  },
  {
    files: ['src/update/install.ts'],
    rules: restrictions({ allowNetOut: true, allowLauncher: true, allowHomeFs: true }),
  },
  {
    files: ['test/update/install*.test.ts'],
    rules: restrictions({ allowNetOut: true, allowLauncher: true, allowHomeFs: true }),
  },
  {
    files: ['test/update/launcher*.test.ts'],
    rules: restrictions({ allowLauncher: true, allowRunSelf: true }),
  },
  // R20-A0:桥接文件的测试同样只多放行 runSelf(不放行 launcher / net)。
  { files: ['test/update/self-spawn*.test.ts'], rules: restrictions({ allowRunSelf: true }) },
  { files: ['cli.ts', 'src/cli.ts'], rules: restrictions({ allowLauncher: true }) },
  // K6:以子进程方式跑 CLI / 验收脚本的黑盒测试(原先各自行内 eslint-disable)。只放开 child_process,fs/os/env 等照旧禁;
  // 范围是下面这几个具体文件,不放开 test/accept/**、test/ops/** 整个目录(新增的此类测试要显式登记在这里)。
  {
    files: SUBPROCESS_TESTS,
    rules: restrictions({ allowCpOnly: true }),
  },
  // D-AU3:真实 npm pack 产物的安装端到端测试。要 spawn vite / npm / node(child_process),并用启动器的 smokeCandidate 做真冒烟;
  // 排在上面的 `test/update/install*.test.ts` 与 SUBPROCESS_TESTS 之后,只给这一个文件 child_process + 启动器两项(不放 runSelf / net / home-fs)。
  {
    files: ['test/update/install-real-pack.test.ts'],
    rules: restrictions({ allowCpOnly: true, allowLauncher: true }),
  },
  {
    // 本机口径:vitest 配置文件里允许 console 以外的一切照旧;eqeqeq 全局
    rules: { eqeqeq: ['error', 'always'] },
  },
);
