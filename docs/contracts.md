# 契约(contracts-v1)

本文是 `src/contracts/**` 的人读版,也是契约测试的数据源:**文中带 `<!-- example:... -->` 标记的 JSON 块会被
`test/contracts/examples.test.ts` 逐个抽出,用对应的 zod schema 校验**(`valid` 必须通过,`invalid` 必须失败)。
改契约时文档、schema、示例三处同步,测试会拦住不同步。

契约只含**类型 + zod schema + JSON 示例**,没有业务逻辑。TS 类型一律 `z.infer` 自 schema,不手写第二份,以免漂移。

## 1. 变更规则

- `contracts-v1` tag 之后,契约只允许**追加可选字段**,不删、不改既有字段的名字/类型/含义。
- 任何契约变更 = 主代理评审 + 受影响块重新验收。块内发现契约缺项时,**不要自己改 `src/contracts/**`**,在汇报里列为「待主代理接线」。
- 所有 schema 用 `z.strictObject`:未知字段即错误。这是有意的——新字段必须先进契约,再进数据。
- 本契约不构成对任何 agent 的兼容性声明(Q-N14):P0 的 golden 快照只证明输出**确定**,不证明格式对该 agent **有效**。
  每个输出文件带 `confidence`(`documented` / `probed` / `assumed`),P1 探针通过前不得对外宣称「支持」。

## 2. 退出码

| 码  | 常量              | 含义                                                        |
| --- | ----------------- | ----------------------------------------------------------- |
| 0   | `OK`              | 成功                                                        |
| 1   | `CHECK_FAILED`    | 检查失败(lint / budget / guard 判不通过)                    |
| 2   | `USAGE`           | 用法错误(未知命令、缺参数、flag 非法)                       |
| 3   | `FAIL_CLOSED`     | fail-closed:脱敏异常/超时/残留、写出口拒绝、不变量破坏      |
| 4   | `NOT_RUN`         | 未执行(依赖缺失,如 audit 工具或网络不可用);**不得**当作通过 |
| 64  | `NOT_IMPLEMENTED` | 未实现(命令桩;P1+ 或本块尚未替换)                           |

多步命令(如 `check`)合并退出码的优先级:3 > 2 > 1 > 4 > 64 > 0。含命令桩时不会返回 0,所以半成品不会被误判为通过。

## 3. 诊断(Diagnostic)与诊断码

`{ code, severity: 'error'|'warn', path, message }`。`code` 稳定,fixture 的 `expect.json` 断言 code,不断言 message。
格式 `<DOMAIN>_<NAME>`,大写下划线。预留前缀:`SCHEMA_` `ATOM_` `SKILL_` `AGENT_` `MERGE_` `BUDGET_` `GUARD_` `REDACT_` `READER_` `CFG_` `IO_` `RENDER_`。
zod 校验失败统一映射为 `SCHEMA_INVALID`(`zodIssuesToDiagnostics`);各块在此之上追加自己的 lint 码。
排序确定:path → code → message,字节序(`sortDiagnostics`)。

### 3.1 schema 强制 vs lint 强制(原子 D §3.4)

| 约束                                                                                                                                           | 谁管                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 必填、枚举、类型、`id` kebab、`title` ≤60 字(码点)、`created`/`review_by` 为真实存在的 `YYYY-MM-DD`、`evidence` ≥1 且 `excerpt` ≤300 字        | **schema**               |
| `strength=must` ⇒ `verifier.type≠none`;`verifier.type≠none` ⇒ 有 `ref`;`status=active` ⇒ 有 `signature`;`signature.type≠always` ⇒ 有 `pattern` | **schema**(纯字段间关系) |
| `id` 等于文件名;`layer` 与目录一致;`why/做/怎么验` 三段齐全且非空                                                                              | lint(B03)                |
| `fact` ⇒ 有 `review_by`(`review_by` 已是必填,故实际由 schema 保证)                                                                             | schema                   |
| `volatile` ⇒ `review_by ≤ created+30d`;所有原子 `review_by ≤ created+180d`(日期算术,注意跨月/闰年)                                             | lint(B03)                |
| `evidence.excerpt` 过脱敏扫描(经 `Redactor.pass2` 注入)                                                                                        | lint(B03)                |
| `verifier.ref` 指向的文件存在;`owner` 在 CODEOWNERS;`origin/supersedes/merged_from` 的 id 存在                                                 | lint(B03)                |
| `bodyBytes ≤ atom_max_bytes`(默认 600;P0 为 warn,见 §6)                                                                                        | lint(B03)                |
| 技能 `name` 等于目录名、`description ≤1024`;子代理 `model_tier` 枚举                                                                           | schema + lint            |
| core(`rules/` `agents/`)内不得出现具体模型名                                                                                                   | lint(B03)                |
| 状态守卫 G1–G4、反思器路径守卫                                                                                                                 | B04                      |

## 4. 必须定死的四件事 + 一条声明

### 4.1 `inventory` 是命令桩

`agent-kit inventory` 在 P0 注册为**命令桩,退出 64**,提示「盘点是 P0 交付物(`inventory/*.md`),P1 才进 CLI」。
盘点由 haiku 一次性产出文件,不是 CLI 输出;零写入验收(A5)的命令集**不包含** `inventory`。

### 4.2 personal 层决策(a)

> **v3.1 修订(§21.18 第 1 条,V2 生效)**:本节只约束**包 payload**(npm 包与 `out/`);本机 payload(R21-8.1)渲染 `origin=auto_rsi` 的 personal 原子,A15 只针对包 payload。V2 之前本节照旧全部成立。

- 合并结果(`MergeResult`)里 `personal` 原子**照常出现**,但 `coreEligible=false`(P0 恒为 `layer==='personal'` 时 false)。
- 渲染器**只消费 `coreEligible=true` 的原子**;P0 对 personal 层输出为空,并在渲染报告 `skippedLayers` 里写
  `{ layer: 'personal', reason: 'P2 才在本机渲染' }`。真实渲染留 P2。
- `buildManifest` 对 `resolved` 里重复的原子 id 抛 `ManifestDuplicateAtomError`(build 退出 3,渲染前也先拦),不做「后者覆盖」;merge 无 error 时 id 本就唯一。
- `out/manifest.json`(`Manifest`)记录每个输出文件的来源原子 `{ id, layer }`;A15 脚本逐文件核对不存在 `layer=personal` 的来源。
- 预算口径里 personal 份额在 P0 为 0,并在报告说明。
- **personal 的 `overrides` / `disables` 不影响 core 输出**(B21/B2):`mergeAtoms` 默认 `view: 'core'`,personal 层发出的边照常做全部校验(`MERGE_MUST_LOCKED` / `MERGE_TARGET_MISSING` / `MERGE_OVERRIDE_DIRECTION` / `MERGE_OVERRIDE_CYCLE` 仍是 error,会阻断 build),
  也照常记入 `overridden`(`byLayer: 'personal'`,报告里表示「P2 本机才生效」),但**不把目标从结果里剔除**——被指向的 team / org 的 should 原子仍在,`coreEligible=true`,仍渲染进 `out/`。
  `mergeAtoms(atoms, { view: 'preview' })` 让 personal 的边也生效,留给 P2 的本机预览;P0 没有调用方。

### 4.3 `inventory/commands.sh` 格式契约

制表符分隔的行,每行 4 列:

```
<编号>\t<命令>\t<期望值>\t<时点ISO>
```

- 命令为**单行、只读**,可在仓库根直接 `bash -c '<命令>'` 执行。
- 期望值是字符串;单调增项写 `>=N`(例如会话文件数只增不减)。
- 时点为 UTC ISO 8601(如 `2026-10-08T12:00:00Z`)。
- 盘点报告里每个计数以 `[#编号]` 引用;`a7` 脚本按编号逐行重跑并比对。空行与 `#` 开头的行忽略。
- 期望值是时点快照:个人文件变化后用 `ops/inventory-refresh.mjs` 刷新(默认 dry-run,`--apply` 才写 `inventory/**`)。它只改值变了的行的第 3、4 列,并同步 md 里 `[#编号]` 紧邻的数值;`>=N` 行只在新值小于 N 时才下调;无法无歧义绑定的位置不改,列为「需人工核对」。

### 4.4 测试 harness 的 git 环境卫生

任何起 git 子进程的测试代码(`test/helpers/make-repo.ts` 等,B04/B17)统一:

- 环境变量:`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`、`HOME=$KIT_TMP/githome`(事先建好的空目录)。
- 每条命令加 `-c user.name=kit-test -c user.email=kit-test@example.invalid -c commit.gpgsign=false -c init.defaultBranch=main`。
- 一律经 `src/io/exec.ts`(默认**不继承 HOME**,上述变量由调用方在 `opts.env` 里显式给),仓库建在 `$KIT_TMP` 下;
  禁止读写真实的全局 git 配置。

### 4.5 Q-N14:golden 不是兼容声明

见 §1 末条。

## 5. 路径与环境约定(io 层)

| 约定                | 落点                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 唯一写出口          | `src/io/safe-fs.ts`;每次写前校验目标(解析 symlink 后)落在 `IoContext.writeRoots` 内,违者 `WriteDeniedError`(`IO_WRITE_DENIED`),CLI 退出 3。拒绝:根外、`..` 逃逸、符号链接逃逸、悬空链接、硬链接(`nlink>1`)、写/删根本身。**`createExclusive(ctx, path, content, mode)`(R20-A0,§20.9 第 4 条)**:`O_CREAT\|O_EXCL\|O_NOFOLLOW` 独占创建并写入,已存在(含符号链接)→ 失败、不覆盖,同受 `writeRoots` 守卫;`mode` 必填,创建后显式 `fchmod`                                                                                                                                                                                                                                                                                                           |
| 唯一读 HOME/env/cwd | `src/io/paths.ts`(`os.homedir()` / `process.env` / `process.cwd()` 只许出现在这里)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 只读出口            | `src/io/read-fs.ts`(不导出任何写 API;读真实会话目录靠 `--source` 显式传入)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 唯一子进程          | `src/io/exec.ts`:无 shell;**二进制白名单(P0 只有 `git`)**;env 键白名单 `GIT_*`/`HOME`/`LANG`/`LC_*`/`TZ`,默认只有 `PATH` 加 `GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`(HOME 缺失时 git 会经 passwd 回退读真实 `~/.gitconfig`,所以默认屏蔽;调用方可覆盖)、**不继承 HOME**;显式传 `HOME` 时其值必须在 `KIT_TMP` 内。加二进制 = 契约变更                                                                                                                                                                                                                                                                                                                                                                                             |
| 受控 LLM 出口       | `src/io/llm-exec.ts`(R0,#28,见 §5.2):与 `exec.ts` 分开;`allowEgress:true` 才可用;env 名字白名单;固定 cwd;超时/stdout 32KiB/spawn 次数上限;不经 shell。eslint:`child_process` 只许 `exec.ts` 与 `llm-exec.ts`;`llm-exec` 只许 `src/reflect/backends/**` 引用                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 唯一控制终端出口    | `src/io/tty.ts`(N4,§20.18,R20-18.5):打开 `/dev/tty`、行读取、写提示;`/dev/tty` 字面量与 `node:tty` 的引用只许它;命令层经依赖注入拿到;无控制终端 → `not_tty`。既有 TTY 命令(`rsi confirm` 等,从 stdin 读)不迁移                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 写入根              | 默认 = `<repo>/out/`、`<state>`(默认 `<repo>/.state/`)、`$KIT_TMP`(若设)。`KIT_WRITE_ROOTS`(`path.delimiter` 分隔的绝对路径)**只能收窄**:每项必须落在默认根之内,越界、相对路径、`/`、HOME 及其上级一律 `PathsError`(退出 3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| state 位置          | P0 只能在仓库内或 `KIT_TMP` 内(`KIT_STATE_DIR` 可改);`KIT_STATE_DIR` / `KIT_TMP` 不得等于或位于 `out/` 之下,字面路径与解析后的真实路径(含 `out` 或上级是符号链接、悬空链接)各判一遍,大小写不敏感比较,违者 `PathsError`(退出 3);`~/.local/state/<kit>/` 留到 P2(Q-N13),届时只改 `paths.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 写入根的真实位置    | 校验字面路径不够:`createIoContext` 与 safe-fs **每次写入**都对全部写入根按 realpath(含最长已存在前缀)再判一遍——真实位置必须位于真实的仓库根或 `KIT_TMP` 之内,且位于真实的 `out/`、state、`KIT_TMP` 之一之内(大小写精确比较 + 沿祖先链比 (dev,ino) 认出 NFD / firmlink / 大小写不敏感卷的同一目录)。违者 `PathsError`(退出 3)/ `WriteDeniedError`;悬空链接一律拒;`out/` 与 state 的最后一段本身是符号链接(哪怕指向仓库内)一律拒;`KIT_TMP`、写入根解析后落到 HOME 或其上级 / `/` 也拒。覆盖「链接在中间一段」「写入根或状态目录的链接事后改指向」「`out/` 或 state 本身是指向仓库外的链接」。已知残余:校验与 fs 调用之间的竞态(无 `openat`/`O_NOFOLLOW`)、仓库位于 `KIT_TMP` 之下时指向仓库的链接仍落在 `KIT_TMP` 内(与 `KIT_TMP` 范围同属未决) |
| 相对路径            | 写出口按 **repoRoot** 解析相对路径,不按 cwd                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `~`                 | P0 **不展开** `~/.config/<kit>`;覆盖层只经 `--overlay <path>`;`out/<agent>/home/…` 的 `home` 只是路径记号,任何代码不得把它展开成真实 HOME                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 复制来源            | `copyFile` 的来源限定在仓库或写入根内,不能把仓库外的内容(如 `~/.ssh`)吸进 `out/`;来源是硬链接(nlink>1)一律拒。`mkdtemp` 的 prefix 不得含路径分隔符或 `..`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 测试临时目录        | `safe-fs.mkdtemp(ctx, ctx.tmpDir ?? <state>/test-tmp, prefix)`;测试不得自己 `import node:fs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 确定性序列化        | `canonicalJson`(键序、2 空格、LF、末尾换行,拒 undefined/NaN/环/非纯对象)、`canonicalText`(LF,末尾恰一个换行)、`canonicalJsonLine`(R20-A0,§20.9 第 20 条:键序与拒绝规则同 `canonicalJson`,但单行、无缩进、恰一个末尾 `\n`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### 5.2 受控 LLM 出口 `src/io/llm-exec.ts`(R0,#28)

`runLlm(ctx, req)`(异步)。**契约变更**:这是 `exec.ts` 之外第二个子进程出口,用于 reflect / judge 调用第三方 LLM CLI(摘录会离开本机)。

- **开关**:`req.allowEgress` 必须是布尔 `true`,否则 `IO_LLM_EGRESS_DENIED`,不 spawn、不消耗预算。命令层只在用户同时给 `--run-llm --allow-egress` 后置 true;**干跑路径不得 import 本模块**(eslint 强制,见下)。
- **二进制**:只能是 `claude` / `codex` / `pi`(裸名按 `envSource.PATH` 的绝对项解析,或同名绝对路径);解析结果落在仓库内且不在 `KIT_TMP` 内 → 拒(防仓库里埋假 `claude`)。`shell:false`,参数数组,≤64 个、每个 ≤8KiB、无 NUL;提示走 stdin(≤64KiB)。
- **env**:不继承。`LLM_ENV_ALLOW` 名字白名单(`PATH HOME USER LOGNAME LANG LC_* TZ TMPDIR XDG_*_HOME` 与代理变量)+ 固定 `NO_COLOR=1` 与 `KIT_RSI_CHILD=1`(后者 R20-A0,§20.9 第 5 条:让 kit 起的 LLM 子进程里钩子触发的 `rsi poke|hint` 空操作);key/token/secret、`*_BASE_URL`、`CODEX_HOME`、`NODE_OPTIONS`、`LD_*`、`TERM` 等一律不传。唯一例外 `passEnv`:调用方在代码里写死、形如 `<NAME>_API_KEY` 的名字。本模块不读进程环境(只许 `paths.ts`),`envSource` 由调用方给,`filterLlmEnv()` 负责挑选(`IoContext.hostEnv` 由 `paths.ts` 提供,见 §12.4 ④)。`HOME` 传**真实 HOME**(CLI 要读自己的登录态),必须绝对路径。
- **cwd**:固定 `<state>/reflect/cwd/`(0700,调用方不能指定);运行前必须为空(否则 `IO_LLM_CWD_DENIED`,不替用户删),运行后清掉子进程留下的条目并计数(`cwdResidue`)。目的:CLI 自动发现不到 CLAUDE.md / AGENTS.md。
- **限制**:超时 1..600000ms(SIGKILL 整个进程组,正常退出后也杀遗留组员);stdout ≤32KiB(超出即杀并标 `stdoutTruncated`,调用方须视为失败);stderr 只留 4KiB;`LlmSpawnBudget(max≤10)` 在每次 spawn 前消耗,耗尽 `IO_LLM_SPAWN_LIMIT`。被拒的请求不消耗预算,失败的 spawn 消耗。
- **eslint**:`child_process` 只许 `src/io/exec.ts`、`src/io/llm-exec.ts`;`llm-exec`(import / export-from / 动态 import)只许 `src/reflect/backends/**` 与 `test/io/llm-exec*.test.ts`、`test/reflect/backends/**`。命令层(`src/commands/{reflect,judge}.ts`)与 judge **经依赖注入**拿后端,不直接 import。放行走 `restrictions({allowLlm})` 生成(flat config 同名规则整条替换,不能另写局部 override)。**R3 须加传递依赖测试**:非 backends 的 `src/reflect/**` 不得经任何路径 import 到 llm-exec,backends 文件不得 re-export `runLlm`。
- **二进制**:名字叫 `claude` 却实际指向 `sh/bash/env/python…` 的符号链接拒;动态 import 来源含 `%` 一律拒(防 `%2D` 绕开路径匹配);测试放行只给 `test/io/llm-exec.test.ts` 与 `test/reflect/backends/**`。
- **R3 传参要求**:codex 每次显式传 `-m` 与 `-c model_provider=…`(用户 `~/.codex/config.toml` 可改默认 provider);claude 带 `--strict-mcp-config`、codex 带 `-c mcp_servers={}`(**不带引号**,见 §17.6)等无工具参数——R6 实测结论见 §17.6,未覆盖项仍「未核实」,拿不准 fail-closed。

### 5.1 lint 护栏的范围与已知洞(A9)

- **范围**:`cli.ts`、`src/`、`adapters/`、`test/`、`vitest.config.ts`。`ops/`(B17/B18 的验收工具脚本)**不在范围内**——它们本来就要读真实 HOME 做快照;
  反过来,范围内的代码**不得 import `ops/**`**(lint 规则`no-restricted-imports`的 pattern)。
- **规则**:`node:fs`/`fs/promises`、`child_process`/`worker_threads`/`cluster`/`vm`/`inspector`、`os`/`process`(模块导入)、`module`(createRequire)、网络模块、全局 `fetch` 等一律禁止,
  仅 `src/io/{safe-fs,read-fs,paths,exec}.ts` 按各自职责放行(见 `eslint.config.js` 的 override)。另禁:`require`、`eval`、`new Function`、`globalThis`/`global`、
  `process.env|cwd|chdir|umask|binding|getBuiltinModule|dlopen`、`process[动态键]`、把 `process` 赋值/解构/传递、动态 `import()` 的非字面量或 `data:`/`http(s):`/`file:` 来源。
- **证明**:`test/fixtures/lint-violations/*.ts` 是故意违规样本(正常 lint 忽略该目录),`test/lint/violations.test.ts` 用 ESLint API 逐个检查必须命中预期规则;
  同一段代码放进被授权文件则零报错(正向对照)。
- **新增 io 例外 = 契约变更**:例如 reader 要一个统一的 `O_RDONLY` 打开入口(plan M-5 的 `open-readonly`),应该做成 `src/io/read-fs.ts` 的一个导出,而不是新开 fs 例外文件;
  确需新文件时,由主代理改 `eslint.config.js`(它只由 B01/主代理改)。
- **lint 管不到的**(靠评审与运行期判据):`process.stdout` 重定向、第三方包间接写盘、被调子进程自己写盘、数据 URL 之类静态不可见的内容。
  **运行期兜底建议(给 B18 的 a9/a5 脚本)**:用 Node 权限模型跑 `dist/cli.js` 全部命令——`node --permission --allow-fs-read='*' --allow-fs-write=<out>,<.state>,<KIT_TMP> dist/cli.js …`
  (Node 22 的旗标名是 `--experimental-permission`,Node ≥24 是 `--permission`;B01 已在本机 Node 25 上验证命令桩可在该模式下运行)。校验与写入之间存在极短的 TOCTOU 窗口,本机单用户场景接受。

## 6. 预算口径(B05 实现,口径在此定死)

- **字节** = `Buffer.byteLength(content, 'utf8')`(中文 3 字节),**含托管块标记行**(agent 实际读到的是整个文件)。
- **行数** = 内容中 `\n` 的个数;末尾无换行时再 +1;空串为 0。(输出经 `canonicalText`,恒以 `\n` 结尾。)
- **按目标求和**:一个目标(agent)会同时加载的全部本套件产物相加;`conditional` 非空的文件**不计**。
- **按原子 id 去重**:同一原子出现在同一目标的多个文件时,其正文字节只计一份。依据 `OutFile.atomBytes`
  (见 §8「接口走查」第 1 条)。公式:目标总字节 = Σ 文件字节 − Σ_{原子 id 出现 k>1 次} (k−1)×该原子的 `atomBytes`。
- **level**:`over` = 超过任一 `max_*`(严格大于);`near` = 未超但 `bytes×100 ≥ max×threshold_percent`(默认 90,比较符 **≥**);否则 `ok`。
  `hard_limit` 为数字且被超过时,另出 `BUDGET_OVER_HARD_LIMIT`,阻断规则同下。
- **阻断规则**:`blocking = (level==='over') && (enforce==='block') && (limit_source !== 'assumed')`。
  `assumed` 目标不论 `enforce` 都只告警(设计 §3.6 硬规则)。blocking 的诊断 severity 为 `error`,否则为 `warn`;`check` 在存在 `error` 时退出 1。
- 决策 ②:`enforce` 默认 `block`(documented/probed 目标)。
  **P1 落地(2026-10-09)**:`BudgetConfigSchema.enforce` 缺省改为 `block`(assumed 目标恒只告警的 carve-out 不变,
  故缺省阻断实际只作用于 documented/probed)。
  **收口(用户拍板 D2)**:默认 block 已生效,真实仓库 `kit.toml` 的 `enforce` 已由 `warn` 改为 `block`(probe 定稿后收紧);
  验收 A2 同步订正为断言真实 `kit.toml` 为 `block` 且 `check` 退出 0(见 §17.5「A2 语义订正」)。

- **实现与上述口径的已知偏离(如实记录,B21/B5)**:
  1. 除 `conditional` 非空外,**纯技能/子代理文件**(有 `sourceRefs`、不含规则原子)也**不计入**预算(`countsTowardBudget`):技能/子代理按需加载、不常驻,这是实现里加的口径,各 agent 是否真如此未逐家核实。
  2. 去重公式实现为「目标总字节 = Σ 各处该原子的 `atomBytes` − 其中最大的一份」(同一原子各处字节相同时与上面的 `(k−1)×atomBytes` 等价;不同时实现更保守,即扣得少)。
  3. 预算报告 `targets[].files` 只记文件的 `relPath`(项目链为 `projectChain#i`),不含 `<agent>/<target>/` 前缀:同一目标下 home 与 project 都有 `AGENTS.md` / `CLAUDE.md` 时会出现两个同名项,报告里无法区分是哪一个。
  4. `budgetFailed` 用「诊断里有 error」判断,所以 `enforce=block` 下的 `BUDGET_ATOM_TOO_LARGE`(单原子正文超限,**不看** `limit_source`)也会让 build 退出 1;lint 的 `ATOM_BODY_TOO_LARGE` 通常更早拦下。
- **多维度目标**:逐维度判断(bytes↔`max_bytes`,lines↔`max_lines`),只配了一个维度的目标只看那一维;目标级 `level` = 任一维度 `over` 则 `over`,否则任一维度 `near` 则 `near`,否则 `ok`。
- **Codex 项目链**:`projectChain` 是根→cwd 各层 AGENTS.md 的**文本内容**数组,字节数按 UTF-8 计后与托管块产物相加。

A2 的 15 格矩阵(`limit_source` × `enforce` × 超/不超,外加「不写 `enforce`、走缺省 block」×超 3 格;退出码 / 是否出告警):

| limit_source | enforce | 超   | 退出码 | 告警      |
| ------------ | ------- | ---- | ------ | --------- |
| documented   | warn    | 超   | 0      | 有        |
| documented   | warn    | 不超 | 0      | 无        |
| documented   | block   | 超   | **1**  | 有(error) |
| documented   | block   | 不超 | 0      | 无        |
| probed       | warn    | 超   | 0      | 有        |
| probed       | warn    | 不超 | 0      | 无        |
| probed       | block   | 超   | **1**  | 有(error) |
| probed       | block   | 不超 | 0      | 无        |
| assumed      | warn    | 超   | 0      | 有        |
| assumed      | warn    | 不超 | 0      | 无        |
| assumed      | block   | 超   | **0**  | 有(warn)  |
| assumed      | block   | 不超 | 0      | 无        |
| documented   | 不写    | 超   | **1**  | 有(error) |
| probed       | 不写    | 超   | **1**  | 有(error) |
| assumed      | 不写    | 超   | **0**  | 有(warn)  |

「不超」指 level 为 `ok`;处于 `near` 时同样无阻断,但出一条 `warn` 级的 `BUDGET_NEAR_LIMIT`(提示一进一出)。

## 7. 命令面(`src/cli.ts` 注册表;命令桩的形状)

| 命令                                                  | 阶段   | 文件                              | 备注                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------- | ------ | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build`                                               | P0     | `src/commands/build.ts`           | 合并+渲染到 `out/`;**B01 之后无块的边界覆盖它**,由 B19 接线                                                                                                                                                                                                          |
| `check`                                               | P0     | `src/commands/check.ts`           | 组合 `lint-cmd.ts`(B03)、`check-budget.ts`(B05)、`guards-cmd.ts`(B04)                                                                                                                                                                                                |
| `redact`                                              | P0     | `src/commands/redact-cmd.ts`      | `--selftest` / `--stdin`(B09)                                                                                                                                                                                                                                        |
| `signals collect`                                     | P0     | `src/commands/signals-collect.ts` | `--source <路径> --dry`(B10b)                                                                                                                                                                                                                                        |
| `inventory`                                           | P1(桩) | `src/commands/inventory.ts`       | 见 §4.1                                                                                                                                                                                                                                                              |
| `probe` `reflect` `judge` `attest` `promote` `retire` | P1     | 各一个文件                        | `probe` `reflect` `judge` `attest` `promote` `retire` 均已实装(`reflect`/`judge` 见 §17;probe 见 §8 #12),本行已无桩;现存命令桩只剩 `inventory`                                                                                                                       |
| `calibrate`                                           | P1     | `src/commands/calibrate.ts`       | 已实装(K5b:judge 校准账的只读报告,零写入零网络,契约见 §18.10「K5b」)                                                                                                                                                                                                 |
| `sync` `doctor`                                       | P2     | 各一个文件                        | 已实装(S4 / S5,契约见 §19.2 / §19.3)                                                                                                                                                                                                                                 |
| `update`                                              | P2     | `src/commands/update.ts`          | 已实装(S7c-A:检查 / 安装 / 回滚;S7c-B:启动器、后台 worker `__update --background`(内部入口,不在本表、不进 --help)、自动同步评估,契约见 §19.4–§19.7)                                                                                                                  |
| `rsi`                                                 | P0     | `src/commands/rsi.ts`             | 已实装(R20-A2 / A3,契约见 §20.3):`tick` / `status` / `projects` / `confirm` / `stop` / `purge` 经分发器;钩子 `rsi poke` / `rsi hint` 与内部 worker `__rsi --background` 由根入口在加载启动器之前分流到 `src/rsi/hook-entry.ts`(§20.14 A3-1);P1 预留子命令是桩(退 64) |

- 全局选项(由 `cli.ts` 取走,命令不用管):`--root <dir>`、`--overlay <path>`、`-h/--help`、`-v/--version`。
- `check` 的完整 flag 集合在 B01 定死:`--guards`、`--base <ref>`、`--head <ref>`、`--label <name>`、`--report`;解析后以 `CheckOptions`
  交给三个子 runner(`export const run: CheckStep`)。`--guards` 必须同时给 `--base` 与 `--head`,否则退出 2。
- 命令桩一律 `stubExit`:往 stderr 打印原因,**退出 64**。后续块替换文件内容时保持 `export const command: CommandDef`(或 `export const run: CheckStep`),不改 `cli.ts`。

## 8. 接口走查:对设计文档的补缺与偏离

走查对象:设计 §3.4(原子字段表)、§6.2(信号结构)、§3.6(预算)。

1. **`OutFile.atomBytes`(补缺)**:§3.6 要求「按原子 id 去重、每个原子正文字节只计一次」,但仅凭 `content` 无法知道某原子占多少字节。
   `OutFile` 增加 `atomBytes: Record<atomId, number>`(键集合必须等于 `atomIds`),由渲染器填写。
2. **`do` 对 `how`(命名)**:§3.4 表里「做」字段叫 `how`,plan-P0 §2.2 的接口示意叫 `do`。本契约取 **`do`**;正文三段为
   `**做**:` `**为什么**:` `**怎么验**:`。
3. **`applies_to` 缺省**:§3.4 里不是必填;schema 里 `optional`,缺省语义为 `['all']`,由解析器(B03)补。
4. **`supersedes` / `merged_from` 是 id 数组**,`origin` 是自由串(提案编号如 `proposal/2026-10-08-003`),不是原子 id。设计只说「谱系」,此为取值决定。
5. **渠道成员表值**:设计只说「成员表」,未定义成员的值。取 `{ since?: 日期, note?: string }`(可全空),键为成员 handle。P0 只校验不使用。
6. **`NormEvent.ts` 必填**:A6 要求 `ts` 非空率 100%。事件源缺时间戳时,reader 必须回退(会话起始/文件 mtime),回退规则由 B10a 写明。
7. **`Hit` 不含命中文本**:诊断输出不得泄露它要拦的内容,`Hit` 只有 `type/rule/start/end`,`.strict()` 保证塞不进 `text`。
8. **`Signal.excerpt_redacted` 允许空串**:含外部内容的会话「摘录不进反思器,只保留结构化计数」(设计 §6.1)。
9. **`ResolvedAtom.coreEligible`**:承载 §3.5-5「personal 永不进 core 输出」,见 §4.2。
10. **预算输入是对象**:`computeBudget({ outputs, config, projectChain? })`,而不是 plan 示意的位置参数;`projectChain` 为 Codex 项目链(根→cwd 各层 AGENTS.md 的内容)。

11. **P1 口子 schema(plan-P0 §7 要求)**:`Proposal`(含 `JudgeRecord.hops` 兜底链前缀校验)、`JudgeOutput`、`Attest`、`Case`、`ReplayReport`,
    以及文件名构造函数 `attestFileName` / `reportFileName`。字段照设计 §5.5 / §6.5 / §6.6。设计未给取值档的地方是**本契约的假设**:
    `overfit_risk`/`generality` 取 `low|medium|high`;`Attest.member` 必须是 `@handle`;`ReplayReport` 要求 `ci_run_url` 与 `self_reported:true` 二选一;
    `Attest` 在设计示例之外多一个 `run_id`(设计说文件名带 `run_id`,载荷里也要有,CI 才能比对)。
12. **阈值探针写回结构(plan-P0 §7)**:`BudgetTarget` 增加可选 `probed_value` / `probed_agent_version` / `probed_at`;`limit_source=probed` 时三者必填。另有可选 `probed_lines`(PB5,§1 只追加):正整数,只允许 `limit_source=probed` 且同配 `max_lines` 时出现,否则校验失败(诊断前缀 `PROBED_LINES_REQUIRES_PROBED` / `PROBED_LINES_REQUIRES_MAX_LINES`)。
    **语义(D1 定稿)**:`probed_value` 是**外部观测到的上限**(人在真实 agent 上观察到的),**不是 kit 产物大小**;kit 只记录,不编造。
    `agent-kit probe` 实装——干跑打印各目标实测 bytes/lines 及相对上限的余量(仅供参考,不写入任何补丁);
    `--write` 对非 `documented` 目标必须同时给 `--agent-version <agent>=<x.y.z>` 与 `--observed`(写法见下),
    产出 kit.toml 目标补丁(`limit_source=probed`、`probed_value` + 三元组,max_bytes/max_lines 原值不动),**不直接写文件系统**;
    `documented` 目标永不改写。**单维度目标**(只配 max_bytes 或只配 max_lines)写 `--observed <agent>=<N>`,N 的单位 = 该维度;
    **双维度目标**(同一目标同时配 max_bytes 与 max_lines,PB4)必须写 `--observed <agent>=bytes:<N>,lines:<M>`(N、M 都是不带前导零、不超过 `Number.MAX_SAFE_INTEGER` 的正整数),两个维度各自与观测值比。
    写法与目标不符(双维度只给单值或只给一个维度;单维度给 `bytes:`/`lines:` 形式)→ `PROBE_OBSERVED_DIM_MISMATCH`。
    任一已配维度的原 max 大于对应观测值时本命令拒绝整批出补丁(`PROBE_LIMIT_ABOVE_OBSERVED`,信息里带维度);这只约束 probe 的输出,schema 不校验 max 与 probed_value 的关系(§1 只追加)。
    **落盘(PB5)**:单维度只写 `probed_value`(那个观测值,不写 `probed_lines`);双维度写 `probed_value` = bytes 观测值 + `probed_lines` = lines 观测值(两个维度都落盘并各自参与比较)。预算计算(budget/check)不读 `probed_value`/`probed_lines`,二者纯记录,不参与阈值比较。
    稳定错误码(均退出 2):`PROBE_BAD_OBSERVED` / `PROBE_DUPLICATE_OBSERVED` / `PROBE_OBSERVED_REQUIRED` / `PROBE_OBSERVED_DIM_MISMATCH` / `PROBE_LIMIT_ABOVE_OBSERVED`
    (另有 PB1 的 `PROBE_BAD_AGENT_VERSION` 等);缺 `--agent-version` 同样按 USAGE 拒绝(宁可报错不编造)。render 报告的 `pendingProbes`
    (有效性探针 P-Q*)由 probe 汇总列出,仍不作为事实;真实 agent 观察属主代理真实环境项。
13. **`ResolvedAtom`/`MergeResult` 在 B01 定稿**(plan-P0 B07 依赖「B05 的合并结果类型已在 B01 定」)。
14. **`Hop.result` 取值**:`ok | skipped:cooldown | skipped:same-vendor | error:<码>`;**不含** `skipped:known-unavailable`(Q-N16 未决,等设计者)。
15. **adapters 骨架桩**:`adapters/<agent>/index.ts`(`export const adapter: Adapter`)与 `managed-targets.json` 由 B01 预建,B06 的注册表静态 import 它们;
    B07/B08 只替换自己目录下的文件,不会在共享 `index.ts` 上冲突。

16. **`project_key` 形状**:schema 只要求非空;哈希形态 `p_`+16 位十六进制,明文形态仅限覆盖层允许名单,由 B10b 管线保证(schema 无法区分来源)。
17. **`Overlay.internal_domains` → 脱敏**:B09 把它与 `sensitive_words` 同等处理(命中即替换为 `[[REDACTED:domain]]`),与 `allowed_url_hosts`(放行名单)语义相反。
18. **`Proposal.reflector.vendor`** 必填(设计 §5.5 要按厂商比较);`Proposal` 上校验 `judge.vendor ≠ reflector.vendor`,且与反思器同厂商的跳必须记 `skipped:same-vendor`。
19. **`oversized_lines`**:`Counts` / `CollectReport` 的可选计数,单行超 `maxEventBytes` 被丢弃时累加(B10b)。
20. **Redactor 对「按名字读取变量」的处理(B09b)**:`NAME=` 之后跟的是引用(收尾引号 + 空白 / 终结符、占位符占了值的位置)而不是值时,`pass1` 不脱敏、`pass2` 不报残留;判据与取舍见 `docs/redaction.md` §3.1。接口 `Redactor` 本身不变;新增变异阶段 id `view_json_ws`(变异自检共 67 项)。
21. **Redactor 值类规则的召回修复(B09c,订正第 20 条)**:`cred_assign` / `cred_cli_flag` / `cred_authz` / `cred_cookie` 不再按前缀 / 形状放行(标识符后紧贴 `; , ) :`、`X(y)`、`env.` `vault` `...` `<` `%` `$` 开头等),改为**引用形态整词白名单**,不匹配就当口令;无引号的值先剥尾部标点再判,只脱敏核心。新增 `cred_assign_ext` 规则(反引号 / 三引号 / 类型标注 / 引号拼接 / `passphrase` 短语)与原视图补扫(口令里的字面 `\t` `\n` 不再截断值)。接口 `Redactor` 本身不变;新增变异阶段 id `view_orig_union` `ref_tail_punct` `ref_boundary` `ref_flag_strict` `placeholder_boundary` `ref_trailing_literal` 与规则 id `cred_assign_ext`(变异自检共 74 项,此后又陆续新增;P0 修复再加阶段 id `ref_var_strict`,并补齐中文键名预筛词,见 `docs/redaction.md` §3.2、§7);判据、取舍与剩余缺口见 `docs/redaction.md` §3.2、§7。第 20 条里「值本身像引用」指 §3.2 的引用形态。

22. **Signal 可选字段(R0)**:追加 `event_kind`(`user_message|tool_call|tool_result_failed`)、`event_index`(int≥0,与 `sigIdFor` 的序号相同)、`tool_name`(契约层只校验长度 1..96 与字符集 `[A-Za-z0-9_.:()<>+-]`,含字面量 `<unprintable>`;是否过脱敏由实现的 `safeKey` 负责)。全部可选,旧信号文件仍通过校验;`sig_id` 算法不变。存量行没有新字段,reflect 把它们当 unknown 排除或重采(R1 定)。
23. **会话计数库(R0)**:`.state/sessions/<agent>/<yyyymm>.jsonl`(目录 0700、文件 0600),每行 `SessionStat {session_ref, project_key, ts, external_content, counts}`;`counts` = `Counts` 的字段,但 `unknown_event_types` / `ignored_duplicate_kinds` 的**键**限定为安全字符且 ≤64 个(这是唯一可能带会话文本的位置,实现须先过 `safeKey`)。**只有计数,没有任何文本**:这是 #8「外部内容会话只进结构化计数」的落点——外部内容会话的信号摘录为空,但计数仍进本库。
24. **`Proposal.reflector` 可选字段(R0)**:`backend`(`claude|codex|pi`,CI 用它加 provider/model 重算 `deriveVendor()`,与 `vendor` 不一致即拒)、`prompt_id`、`prompt_sha256`、`input_digest`(`sha256:<hex>`)、`kit_version`(semver)、`stub`(只允许 `true`)。**`stub:true` 的提案 CI 必须拒收**(拒收逻辑属 CI 校验,不在 schema)。✅ 已落地:`kit:reflector` PR 新增的提案缺 `reflector.backend` → `GUARD_PROPOSAL_BACKEND_MISSING`,`stub: true` → `GUARD_PROPOSAL_STUB`(§12.3)。
25. **`Proposal.judge_attempts`(R0)**:`JudgeHop[]`,**只在 `judge` 缺省时允许**;必须记满整条兜底链(5 跳,顺序 = `JUDGE_HOP_CHAIN`);不允许 `ok`;结果枚举复用 `HopResultSchema`;与反思器同厂商的跳必须 `skipped:same-vendor`,反之厂商不同的跳不得贴这个标签(比较前 trim+小写)。未配置槽位记 `error:not_configured` 并用哨兵 `vendor:"unknown", model:"-"`;预算耗尽未尝试的跳记 `error:budget_exhausted`。之后补跑成功,judge 模块写 `judge` 并删除本字段。现有 `judge` 的 superRefine 不变。
26. **厂商表(R0)**:`src/contracts/vendor.ts` 冻结常量。`deriveVendor({backend, provider?, model?}, overrides?)`:claude→anthropic;codex 默认 provider 或 `openai`→openai,其它 provider 按模型族;pi 按模型族(第一方 provider 与模型族矛盾→unknown);推导不出→`unknown`。模型族按**整 token 相等**(`deepseekfoo` 不是 deepseek),`o<数字>` 为 openai;模型串含空白/非 ASCII 一律 unknown;路径段命中的厂商互相矛盾→unknown。`isCrossVendor(a,b)`:任一方 unknown、空、非规范形(`^[a-z][a-z0-9-]{0,31}$`),或**不是内置厂商**(覆盖层追加的家族可能把真实厂商的模型标成「新厂商」,不能当证据)→false(无法证明就不放行,不做归一化)。后端固定厂商(claude→anthropic、codex 默认 provider→openai)时,若给出的模型串明确属于另一厂商,推导为 unknown(配置与后端矛盾)。覆盖层 `vendor_overrides` 只能**追加新模型族 token**,不得覆盖内置族、不得映射到内置厂商或 `unknown`,违者 `CFG_VENDOR_OVERRIDE_DENIED`。**用户不能声明厂商**(绑定里没有 vendor 字段)。
27. **reflect 配置与输出契约(R0)**:`KitConfig.reflect`(仅 `max_proposals≤5 / max_calls≤3 默认 1 / timeout_ms`)与 `Overlay.reflect`(另含 `reset_tz` 默认 `UTC`、`backends:[{slot,cli,provider?,model?}]`、`vendor_overrides`、`egress` 默认 false),全部可选,旧 kit.toml 仍有效;core 不写死任何私人账号/渠道,未配置的槽位运行时记 `error:not_configured`。`ReflectorOutputSchema`(`makeReflectorOutputSchema({atomMaxBytes,maxProposals})`)全层 strictObject,`op` 只能 `add`,`signature.type` 不含 `always`,pattern 过 `checkPatternSafety`(旗标 `u`;拒回溯引用、lookaround、重复量词修饰的含量词/`|` 分组、`?`/有界量词也算分组内量词、未限界量词 >3、重复量词 >6、无任何字面量字符;使用方须限制被匹配串 ≤4KiB,并对 pattern 本身再过脱敏第二遍);`ReflectRunReportSchema` 只含计数与哈希。id 是否与仓库/暂存区冲突、证据别名是否为输入子集,schema 判不了,由校验器/合并器判。
28. **受控 LLM 出口(R0)**:见 §5.2。
29. **R5 追加的两个可选配置字段(覆盖层 `reflect`)**:`reflect.backends[].allow_unverified`(boolean,缺省视为 false;为 true 时命令层把**该槽位**所用 CLI 二进制的绝对路径加入后端的 `allowUnverified` 清单,放行 `verified:false` 的参数集真跑;**逐槽位生效**,同一个二进制被另一个没写的槽位使用时仍被拒;core 与 `kit.toml` 不得默认放行,只能由用户在覆盖层显式写)与 `reflect.team_project_keys`(字符串列表,缺省空;值取信号里的 `project_key`;**白名单**:缺省时所有项目一律按 personal 层处理(fail-closed),只有列在这里的项目才可能进团队层)。`runReflect` 的 `RunOpts.teamProjectKeys`(`ReadonlySet<string>`,S10-rc34 取代原黑名单 `personalProjectKeys` 与命令层补集代理)是**白名单**:只有名单内 project_key 的信号可进团队层、可计入跨项目/跨会话门槛,名单外一律按 personal;空集 = 全部 personal;名单含未知 key 无害;命令层总是传入 `new Set(team_project_keys)`(缺省即空集,fail-closed);库级直接调用 `runReflect` 不传(`undefined`)**同样等于空白名单**(S10-fc:全部按 personal、不进团队层、不计入跨项目/跨会话门槛),不存在「不设限」缺省;`MergeInput.teamProjectKeys` 与 `decideLayer` 的 `team` 参数为必填(类型层面不允许忘传),要放行必须显式列出 key。两项都只追加、旧覆盖层仍有效;`KitConfig`(core)里出现它们仍被拒。
30. **命令层的外发同意是三道门**:`--run-llm`、`--allow-egress`、覆盖层 `reflect.egress = true`(缺覆盖层按 false),缺任何一道退出 2、零构造零调用零写入(§17)。干跑路径不构造后端。

31. **L0 追加(attest / promote / retire 生命周期,全部只追加可选字段或新 schema)**:见 §18。

## 9. 标识符与哈希约定(Q-N7 的默认处理)

本机随机盐 `.state/salt`(32 字节随机数的十六进制,权限 0600,**不入仓**)。跨机器聚合不依赖这些哈希(attest 只用计数)。

| 标识符        | 形状                                | 计算                                                                          |
| ------------- | ----------------------------------- | ----------------------------------------------------------------------------- |
| `session_ref` | `s_` + 16 位十六进制                | `sha256(salt ‖ "session" ‖ 会话文件绝对路径)` 前 16 位                        |
| `project_key` | `p_` + 16 位十六进制,或允许名单明文 | `sha256(salt ‖ "project" ‖ 工作目录)` 前 16 位;覆盖层允许名单内的项目可用明文 |
| `sig_id`      | `sig_` + 16 位十六进制              | `sha256(salt ‖ "sig" ‖ session_ref ‖ 事件序号)` 前 16 位                      |

`‖` 表示用 `\0` 连接。B10b 可在此基础上细化(先问 opus),但**形状**(前缀 + 16 位十六进制)已写进 schema,改形状 = 契约变更。

## 10. 示例

下面每个块都被测试抽取。`schema=` 取 `test/contracts/registry.ts` 里登记的名字。

### 10.1 原子 frontmatter(`AtomFrontmatter`)

<!-- example:valid schema=AtomFrontmatter -->

```json
{
  "id": "negative-assertion-needs-positive-control",
  "title": "负向断言旁边必须钉一个正向前提",
  "layer": "team",
  "strength": "should",
  "applies_to": ["all"],
  "paths": ["**/*.test.*", "**/*.spec.*"],
  "kind": "practice",
  "volatility": "stable",
  "status": "proposed",
  "owner": "@owner-handle",
  "created": "2026-10-08",
  "review_by": "2027-01-08",
  "evidence": [
    {
      "type": "memory",
      "ref": "sha256:0000000000000000000000000000000000000000000000000000000000000001",
      "excerpt": "变异后存量 13 条负向断言全绿,一条不红"
    }
  ],
  "verifier": { "type": "replay", "ref": "cases/negative-assertion-needs-positive-control/" },
  "signature": { "type": "path", "pattern": "**/*.{test,spec}.*" },
  "escalation_level": 1,
  "origin": "proposal/2026-10-08-003"
}
```

错误示例 1:`must` 没有可执行的 verifier。

<!-- example:invalid schema=AtomFrontmatter -->

```json
{
  "id": "must-without-verifier",
  "title": "must 必须有 verifier",
  "layer": "org",
  "strength": "must",
  "kind": "practice",
  "volatility": "stable",
  "status": "proposed",
  "owner": "@owner-handle",
  "created": "2026-10-08",
  "review_by": "2027-01-08",
  "evidence": [{ "type": "memory", "ref": "x", "excerpt": "e" }],
  "verifier": { "type": "none" }
}
```

错误示例 2:日期不是真实存在的日历日。

<!-- example:invalid schema=AtomFrontmatter -->

```json
{
  "id": "bad-calendar-date",
  "title": "二月没有 30 号",
  "layer": "team",
  "strength": "should",
  "kind": "practice",
  "volatility": "stable",
  "status": "proposed",
  "owner": "@owner-handle",
  "created": "2026-02-30",
  "review_by": "2027-01-08",
  "evidence": [{ "type": "memory", "ref": "x", "excerpt": "e" }],
  "verifier": { "type": "replay", "ref": "cases/x/" }
}
```

错误示例 3:出现契约外字段(计数器只存在本机,不得写进原子)。

<!-- example:invalid schema=AtomFrontmatter -->

```json
{
  "id": "has-counter-field",
  "title": "原子里不能带计数器",
  "layer": "team",
  "strength": "should",
  "kind": "practice",
  "volatility": "stable",
  "status": "proposed",
  "owner": "@owner-handle",
  "created": "2026-10-08",
  "review_by": "2027-01-08",
  "evidence": [{ "type": "memory", "ref": "x", "excerpt": "e" }],
  "verifier": { "type": "replay", "ref": "cases/x/" },
  "exposure_count": 12
}
```

错误示例 4:`active` 没有 `signature`。

<!-- example:invalid schema=AtomFrontmatter -->

```json
{
  "id": "active-without-signature",
  "title": "active 必须有触发签名",
  "layer": "team",
  "strength": "should",
  "kind": "practice",
  "volatility": "stable",
  "status": "active",
  "owner": "@owner-handle",
  "created": "2026-10-08",
  "review_by": "2027-01-08",
  "evidence": [{ "type": "memory", "ref": "x", "excerpt": "e" }],
  "verifier": { "type": "replay", "ref": "cases/x/" }
}
```

### 10.2 技能与子代理

<!-- example:valid schema=SkillFrontmatter -->

```json
{
  "name": "review-diff",
  "description": "对一份 diff 做只读评审,输出按严重度排序的问题清单。",
  "license": "UNLICENSED",
  "metadata": { "owner": "team" }
}
```

<!-- example:invalid schema=SkillFrontmatter -->

```json
{ "name": "Review_Diff", "description": "name 必须是 kebab-case" }
```

<!-- example:valid schema=NeutralAgent -->

```json
{
  "name": "diff-reviewer",
  "description": "只读评审者",
  "prompt": "你是只读的代码评审者。",
  "tools": ["read", "shell"],
  "model_tier": "judge"
}
```

错误示例:core 里写了具体模型名而不是档位。

<!-- example:invalid schema=NeutralAgent -->

```json
{
  "name": "diff-reviewer",
  "description": "只读评审者",
  "prompt": "你是只读的代码评审者。",
  "tools": ["read"],
  "model_tier": "some-concrete-model-name"
}
```

### 10.3 配置

<!-- example:valid schema=KitConfig -->

```json
{
  "kit": { "name": "agent-kit", "version": "0.0.0" },
  "agents": { "enabled": ["claude", "codex", "pi", "kimi", "opencode"] },
  "budget": {
    "enforce": "warn",
    "codex": { "max_bytes": 16384, "hard_limit": 32768, "limit_source": "documented" },
    "pi": { "max_bytes": 16384, "hard_limit": "unknown", "limit_source": "assumed" }
  },
  "channels": {
    "canary": { "members": { "@alice": { "since": "2026-10-08" } } },
    "stable": { "members": {} }
  }
}
```

<!-- example:invalid schema=KitConfig -->

```json
{
  "kit": { "name": "agent-kit", "version": "0.0.0" },
  "agents": { "enabled": ["claude"] },
  "budget": { "enforce": "warn", "claude": { "max_lines": 200 } },
  "channels": {}
}
```

<!-- example:invalid schema=KitConfig -->

```json
{
  "kit": { "name": "agent-kit", "version": "0.0.0" },
  "agents": { "enabled": ["openclaw"] },
  "budget": { "enforce": "warn" },
  "channels": {}
}
```

<!-- example:invalid schema=KitConfig -->

```json
{
  "kit": { "name": "agent-kit", "version": "0.0.0" },
  "agents": { "enabled": ["codex"] },
  "budget": {
    "enforce": "warn",
    "codex": { "max_bytes": 16384, "limit_source": "probed" }
  },
  "channels": {}
}
```

<!-- example:valid schema=Overlay -->

```json
{
  "model_tiers": { "claude": { "judge": "example-model-id", "implement": "example-model-id" } },
  "sensitive_words": ["ExampleCorp"],
  "channel": "canary",
  "enabled_agents": ["claude", "codex"],
  "exclude_dirs": ["/path/to/client-project"]
}
```

<!-- example:invalid schema=Overlay -->

```json
{ "model_tiers": { "claude": { "turbo": "example-model-id" } } }
```

### 10.4 渲染

<!-- example:valid schema=OutFile -->

```json
{
  "agent": "codex",
  "target": "home",
  "relPath": ".codex/AGENTS.md",
  "content": "<!-- agent-kit:begin id=org sha256=0000000000000000000000000000000000000000000000000000000000000002 -->\n- 负向断言旁边必须钉一个正向前提\n<!-- agent-kit:end -->\n",
  "mode": "managed-block",
  "atomIds": ["negative-assertion-needs-positive-control"],
  "atomBytes": { "negative-assertion-needs-positive-control": 52 },
  "confidence": "documented"
}
```

<!-- example:invalid schema=OutFile -->

```json
{
  "agent": "codex",
  "target": "home",
  "relPath": "../escape/AGENTS.md",
  "content": "x\n",
  "mode": "owned",
  "atomIds": [],
  "atomBytes": {},
  "confidence": "documented"
}
```

<!-- example:invalid schema=OutFile -->

```json
{
  "agent": "codex",
  "target": "home",
  "relPath": ".codex/AGENTS.md",
  "content": "x\n",
  "mode": "owned",
  "atomIds": ["a"],
  "atomBytes": { "b": 1 },
  "confidence": "documented"
}
```

<!-- example:invalid schema=OutFile -->

```json
{
  "agent": "codex",
  "target": "home",
  "relPath": ".codex/AGENTS.md",
  "content": "x\n",
  "mode": "owned",
  "atomIds": [],
  "atomBytes": {}
}
```

<!-- example:valid schema=Manifest -->

```json
{
  "schema_version": 1,
  "kit_version": "0.0.0",
  "channel": "canary",
  "files": [
    {
      "path": "codex/home/.codex/AGENTS.md",
      "agent": "codex",
      "target": "home",
      "mode": "managed-block",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000003",
      "atoms": [{ "id": "negative-assertion-needs-positive-control", "layer": "team" }],
      "sourceRefs": []
    }
  ],
  "skippedLayers": [{ "layer": "personal", "reason": "P2 才在本机渲染" }]
}
```

<!-- example:invalid schema=Manifest -->

```json
{
  "schema_version": 2,
  "kit_version": "0.0.0",
  "channel": "canary",
  "files": [],
  "skippedLayers": []
}
```

<!-- example:valid schema=AdapterMeta -->

```json
{
  "agent": "codex",
  "tested_versions": ["0.161.0"],
  "managed_targets": ["~/.codex/AGENTS.md", "~/.agents/skills/"]
}
```

<!-- example:invalid schema=AdapterMeta -->

```json
{ "agent": "openclaw", "tested_versions": [], "managed_targets": [] }
```

<!-- example:valid schema=MergeResult -->

```json
{
  "atoms": [
    {
      "atom": {
        "fm": {
          "id": "personal-preference",
          "title": "个人偏好示例",
          "layer": "personal",
          "strength": "should",
          "kind": "preference",
          "volatility": "stable",
          "status": "proposed",
          "owner": "@owner-handle",
          "created": "2026-10-08",
          "review_by": "2027-01-08",
          "evidence": [{ "type": "memory", "ref": "x", "excerpt": "e" }],
          "verifier": { "type": "none" }
        },
        "body": { "do": "做某事。", "why": "因为某原因。", "verify": "这样验证。" },
        "bodyBytes": 33,
        "sha256": "0000000000000000000000000000000000000000000000000000000000000004",
        "sourcePath": "rules/personal/personal-preference.md"
      },
      "layer": "personal",
      "coreEligible": false,
      "replaced": []
    }
  ],
  "overridden": [],
  "diagnostics": []
}
```

<!-- example:invalid schema=MergeResult -->

```json
{ "atoms": [], "diagnostics": [] }
```

### 10.5 预算

<!-- example:valid schema=BudgetReport -->

```json
{
  "enforce": "warn",
  "targets": [
    {
      "agent": "codex",
      "bytes": 120,
      "lines": 4,
      "max_bytes": 16384,
      "hard_limit": 32768,
      "limit_source": "documented",
      "level": "ok",
      "blocking": false,
      "files": [".codex/AGENTS.md"],
      "deduped_atom_ids": []
    }
  ],
  "diagnostics": []
}
```

<!-- example:invalid schema=BudgetReport -->

```json
{
  "enforce": "warn",
  "targets": [
    {
      "agent": "codex",
      "bytes": 1,
      "lines": 1,
      "limit_source": "documented",
      "level": "huge",
      "blocking": false,
      "files": [],
      "deduped_atom_ids": []
    }
  ],
  "diagnostics": []
}
```

### 10.6 信号与 reader

<!-- example:valid schema=Signal -->

```json
{
  "sig_id": "sig_0123456789abcdef",
  "agent": "claude",
  "agent_version": "2.1.280",
  "agent_version_source": "session_meta",
  "session_ref": "s_0123456789abcdef",
  "project_key": "p_fedcba9876543210",
  "ts": "2026-10-08T12:00:00Z",
  "type": "event",
  "excerpt_redacted": "运行 [[REDACTED:secret]] 失败",
  "external_content": false,
  "confidence": 0.5,
  "loaded_rule_ids": []
}
```

<!-- example:invalid schema=Signal -->

```json
{
  "sig_id": "sig_0123456789abcdef",
  "agent": "claude",
  "agent_version": "2.1.280",
  "agent_version_source": "session_meta",
  "session_ref": "s_0123456789abcdef",
  "project_key": "p_fedcba9876543210",
  "ts": "2026-10-08T12:00:00",
  "type": "event",
  "excerpt_redacted": "",
  "external_content": false,
  "confidence": 0.5,
  "loaded_rule_ids": []
}
```

<!-- example:invalid schema=Signal -->

```json
{
  "sig_id": "sig_0123456789abcdef",
  "agent": "claude",
  "agent_version": "2.1.280",
  "agent_version_source": "guess",
  "session_ref": "s_0123456789abcdef",
  "project_key": "p_fedcba9876543210",
  "ts": "2026-10-08T12:00:00Z",
  "type": "event",
  "excerpt_redacted": "",
  "external_content": false,
  "confidence": 1.5,
  "loaded_rule_ids": []
}
```

<!-- example:valid schema=Counts -->

```json
{
  "user_messages": 3,
  "tool_calls": 5,
  "tool_failures": 1,
  "unknown_event_types": { "future_event": 2 }
}
```

<!-- example:invalid schema=Counts -->

```json
{ "user_messages": -1, "tool_calls": 0, "tool_failures": 0, "unknown_event_types": {} }
```

<!-- example:valid schema=NormEvent -->

```json
{
  "agent": "pi",
  "session_ref": "s_0123456789abcdef",
  "ts": "2026-10-08T12:00:00Z",
  "kind": "tool_result",
  "raw_type": "toolResult",
  "tool_name": "bash",
  "tool_failed": true
}
```

<!-- example:invalid schema=NormEvent -->

```json
{
  "agent": "pi",
  "session_ref": "s_0123456789abcdef",
  "ts": "2026-10-08T12:00:00Z",
  "kind": "weird",
  "raw_type": "toolResult"
}
```

<!-- example:valid schema=SessionMeta -->

```json
{
  "agent_version": null,
  "cwd_hint": null,
  "started_at": "2026-10-08T11:59:00Z",
  "external_content": false,
  "loaded_rule_paths": []
}
```

<!-- example:invalid schema=SessionMeta -->

```json
{
  "cwd_hint": null,
  "started_at": "2026-10-08T11:59:00Z",
  "external_content": false,
  "loaded_rule_paths": []
}
```

### 10.7 脱敏与诊断

<!-- example:valid schema=Hit -->

```json
{ "type": "api_key", "rule": "prefix-sk", "start": 4, "end": 40 }
```

错误示例:`Hit` 不得携带命中文本。

<!-- example:invalid schema=Hit -->

```json
{ "type": "api_key", "rule": "prefix-sk", "start": 4, "end": 40, "text": "must-not-be-here" }
```

<!-- example:valid schema=RedactionConfig -->

```json
{ "sensitive_words": ["ExampleCorp"], "timeout_ms": 50 }
```

<!-- example:invalid schema=RedactionConfig -->

```json
{ "timeout_ms": 0 }
```

<!-- example:valid schema=Diagnostic -->

```json
{
  "code": "ATOM_ID_FILENAME_MISMATCH",
  "severity": "error",
  "path": "rules/team/a.md#/id",
  "message": "id 必须等于文件名"
}
```

<!-- example:invalid schema=Diagnostic -->

```json
{ "code": "lowercase_code", "severity": "error", "path": "x", "message": "m" }
```

### 10.8 P1 的口子(只定义 schema,P0 不实现任何命令)

`proposals/<id>.yaml`(设计 §5.5)、裁判输出(§6.5)、`attest/**`(§6.6)、`cases/**/case.yaml` 与 `reports/**`(§6.5)。
P0 先把 schema 冻在这里,P1 的块直接消费,避免打 tag 之后再改契约。

<!-- example:valid schema=Proposal -->

```json
{
  "id": "2026-10-08-003",
  "op": "add",
  "targets": ["negative-assertion-needs-positive-control"],
  "layer": "team",
  "rationale": "两个项目三次出现同类假绿",
  "evidence": [
    { "sig": "sig_0123456789abcdef", "project_key": "p_fedcba9876543210", "excerpt": "变异后全绿" }
  ],
  "budget_delta_bytes": 212,
  "paired_retirements": [],
  "cases": ["cases/negative-assertion-needs-positive-control/"],
  "reflector": {
    "provider": "anthropic",
    "vendor": "anthropic",
    "model": "example-model-id",
    "run_id": "run-0001"
  },
  "judge": {
    "hops": [
      {
        "hop": "codex",
        "vendor": "openai",
        "model": "example-model-id",
        "result": "skipped:cooldown"
      },
      {
        "hop": "maas-deepseek",
        "vendor": "deepseek",
        "model": "example-model-id",
        "result": "error:403"
      },
      { "hop": "glm", "vendor": "zhipu", "model": "example-model-id", "result": "ok" }
    ],
    "provider": "glm",
    "vendor": "zhipu",
    "verdict": "accept",
    "overfit_risk": "low",
    "injection_suspected": false,
    "conflicts": []
  }
}
```

错误示例 1:`hops` 缺跳(第 1 跳 codex 不见了,直接从 glm 开始)。

<!-- example:invalid schema=Proposal -->

```json
{
  "id": "2026-10-08-003",
  "op": "add",
  "targets": ["a-rule"],
  "layer": "team",
  "rationale": "r",
  "evidence": [{ "sig": "s", "project_key": "p", "excerpt": "e" }],
  "budget_delta_bytes": 1,
  "paired_retirements": [],
  "cases": [],
  "reflector": { "provider": "anthropic", "vendor": "anthropic", "model": "m", "run_id": "r" },
  "judge": {
    "hops": [{ "hop": "glm", "vendor": "zhipu", "model": "m", "result": "ok" }],
    "provider": "glm",
    "vendor": "zhipu",
    "verdict": "accept",
    "overfit_risk": "low",
    "injection_suspected": false,
    "conflicts": []
  }
}
```

错误示例 2:没有内嵌脱敏摘录(CI 无法访问提案人的本地信号库)。

<!-- example:invalid schema=Proposal -->

```json
{
  "id": "2026-10-08-003",
  "op": "add",
  "targets": ["a-rule"],
  "layer": "team",
  "rationale": "r",
  "evidence": [],
  "budget_delta_bytes": 1,
  "paired_retirements": [],
  "cases": [],
  "reflector": { "provider": "anthropic", "vendor": "anthropic", "model": "m", "run_id": "r" }
}
```

错误示例 3:裁判与反思器同厂商。

<!-- example:invalid schema=Proposal -->

```json
{
  "id": "2026-10-08-003",
  "op": "add",
  "targets": ["a-rule"],
  "layer": "team",
  "rationale": "r",
  "evidence": [{ "sig": "s", "project_key": "p", "excerpt": "e" }],
  "budget_delta_bytes": 1,
  "paired_retirements": [],
  "cases": [],
  "reflector": { "provider": "anthropic", "vendor": "anthropic", "model": "m", "run_id": "r" },
  "judge": {
    "hops": [{ "hop": "codex", "vendor": "anthropic", "model": "m", "result": "ok" }],
    "provider": "codex",
    "vendor": "anthropic",
    "verdict": "accept",
    "overfit_risk": "low",
    "injection_suspected": false,
    "conflicts": []
  }
}
```

<!-- example:valid schema=JudgeOutput -->

```json
{
  "verdict": "revise",
  "overfit_risk": "medium",
  "generality": "high",
  "volatile": false,
  "conflicts": [],
  "injection_suspected": false,
  "notes": "措辞过窄"
}
```

<!-- example:invalid schema=JudgeOutput -->

```json
{
  "verdict": "maybe",
  "overfit_risk": "low",
  "generality": "high",
  "volatile": false,
  "conflicts": [],
  "injection_suspected": false,
  "notes": ""
}
```

<!-- example:valid schema=Attest -->

```json
{
  "schema_version": 1,
  "rule_id": "negative-assertion-needs-positive-control",
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000005",
  "channel": "canary",
  "member": "@handle",
  "window_start": "2026-10-09",
  "window_end": "2026-10-23",
  "kit_version": "0.0.0",
  "collector_versions": { "claude": "2.1.280" },
  "sessions_total": 41,
  "exposure_sessions": 12,
  "exposure_projects": 3,
  "fired": 12,
  "harmful": 0,
  "recurrence": 0,
  "signal_ids_digest": "sha256:0000000000000000000000000000000000000000000000000000000000000006",
  "run_id": "run-0001"
}
```

错误示例:曝光会话数大于会话总数。

<!-- example:invalid schema=Attest -->

```json
{
  "schema_version": 1,
  "rule_id": "negative-assertion-needs-positive-control",
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000005",
  "channel": "canary",
  "member": "@handle",
  "window_start": "2026-10-09",
  "window_end": "2026-10-23",
  "kit_version": "0.0.0",
  "collector_versions": {},
  "sessions_total": 3,
  "exposure_sessions": 12,
  "exposure_projects": 3,
  "fired": 12,
  "harmful": 0,
  "recurrence": 0,
  "signal_ids_digest": "sha256:0000000000000000000000000000000000000000000000000000000000000006",
  "run_id": "run-0001"
}
```

<!-- example:valid schema=Case -->

```json
{
  "id": "negative-assertion-needs-positive-control",
  "fixture": { "type": "dir", "path": "fixture/" },
  "prompt": "给这个函数补一个负向断言测试。",
  "agent": "claude",
  "check": "check.sh",
  "split": "train"
}
```

<!-- example:invalid schema=Case -->

```json
{
  "id": "negative-assertion-needs-positive-control",
  "fixture": { "type": "dir", "path": "fixture/" },
  "prompt": "p",
  "agent": "claude",
  "check": "check.sh",
  "split": "validation"
}
```

<!-- example:valid schema=ReplayReport -->

```json
{
  "case_id": "negative-assertion-needs-positive-control",
  "case_sha": "0000000000000000000000000000000000000000000000000000000000000007",
  "rule_set_sha": "0000000000000000000000000000000000000000000000000000000000000008",
  "harness_sha": "0000000000000000000000000000000000000000000000000000000000000009",
  "runner_id": "runner-1",
  "run_id": "run-0001",
  "ci_run_url": "https://example.invalid/runs/1",
  "runs": [
    {
      "agent": "claude",
      "agent_version": "2.1.280",
      "passed": true,
      "transcript_sha256": "000000000000000000000000000000000000000000000000000000000000000a"
    }
  ]
}
```

错误示例:既没有 CI 运行链接,也没有声明自报。

<!-- example:invalid schema=ReplayReport -->

```json
{
  "case_id": "negative-assertion-needs-positive-control",
  "case_sha": "0000000000000000000000000000000000000000000000000000000000000007",
  "rule_set_sha": "0000000000000000000000000000000000000000000000000000000000000008",
  "harness_sha": "0000000000000000000000000000000000000000000000000000000000000009",
  "runner_id": "runner-1",
  "run_id": "run-0001",
  "runs": [
    {
      "agent": "claude",
      "agent_version": "2.1.280",
      "passed": true,
      "transcript_sha256": "000000000000000000000000000000000000000000000000000000000000000a"
    }
  ]
}
```

文件名约定(`attestFileName` / `reportFileName`):`attest/<rule-id>/<member 去掉 @>-<window_end>-<run_id>.json`,
`reports/<case-id>/<rule_set_sha>-<run_id>.json`。`run_id` 限定为文件名安全字符 `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`。
同一窗口重跑只新增文件;聚合取同 `(rule_id, member, window_start, window_end)` 里 `run_id` 最新的一份。

### 10.9 R0 追加的示例(#22–#28)

Signal 追加的可选字段(旧信号没有这些字段同样合法)。

<!-- example:valid schema=Signal -->

```json
{
  "sig_id": "sig_0123456789abcdef",
  "agent": "claude",
  "agent_version": "2.1.280",
  "agent_version_source": "session_meta",
  "session_ref": "s_0123456789abcdef",
  "project_key": "p_fedcba9876543210",
  "ts": "2026-10-12T00:00:00Z",
  "type": "event",
  "excerpt_redacted": "",
  "external_content": false,
  "confidence": 1,
  "loaded_rule_ids": [],
  "event_kind": "tool_call",
  "event_index": 7,
  "tool_name": "Bash"
}
```

错误示例:未知事件种类、负序号、含空白的工具名。

<!-- example:invalid schema=Signal -->

```json
{
  "sig_id": "sig_0123456789abcdef",
  "agent": "claude",
  "agent_version": "2.1.280",
  "agent_version_source": "session_meta",
  "session_ref": "s_0123456789abcdef",
  "project_key": "p_fedcba9876543210",
  "ts": "2026-10-12T00:00:00Z",
  "type": "event",
  "excerpt_redacted": "",
  "external_content": false,
  "confidence": 1,
  "loaded_rule_ids": [],
  "event_kind": "assistant_message",
  "event_index": -1,
  "tool_name": "rm -rf /"
}
```

会话计数库的一行(只有计数,没有文本)。

<!-- example:valid schema=SessionStat -->

```json
{
  "session_ref": "s_0123456789abcdef",
  "project_key": "p_fedcba9876543210",
  "ts": "2026-10-12T00:00:00Z",
  "external_content": true,
  "counts": {
    "user_messages": 3,
    "tool_calls": 5,
    "tool_failures": 1,
    "unknown_event_types": {
      "weird.type": 2
    }
  }
}
```

错误示例:计数键带文本、多出文本字段。

<!-- example:invalid schema=SessionStat -->

```json
{
  "session_ref": "s_0123456789abcdef",
  "project_key": "p_fedcba9876543210",
  "ts": "2026-10-12T00:00:00Z",
  "external_content": true,
  "counts": {
    "user_messages": 3,
    "tool_calls": 5,
    "tool_failures": 1,
    "unknown_event_types": {
      "has some text": 2
    }
  },
  "excerpt_redacted": "x"
}
```

全链都没成功的提案:无 `judge`,用 `judge_attempts` 记满整条链(同厂商的跳记 `skipped:same-vendor`,未配置槽位用哨兵 `unknown` / `-`)。`stub:true` 的提案 CI 必须拒收(此处仅为展示字段)。

<!-- example:valid schema=Proposal -->

```json
{
  "id": "2026-10-12-001",
  "op": "add",
  "targets": ["a-rule"],
  "layer": "personal",
  "rationale": "r",
  "evidence": [
    {
      "sig": "sig_0123456789abcdef",
      "project_key": "p_fedcba9876543210",
      "excerpt": "e"
    }
  ],
  "budget_delta_bytes": 10,
  "paired_retirements": [],
  "cases": [],
  "reflector": {
    "provider": "anthropic",
    "vendor": "anthropic",
    "model": "example-model-id",
    "run_id": "run-0001",
    "backend": "claude",
    "prompt_id": "reflect-v1",
    "prompt_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "input_digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "kit_version": "0.1.0",
    "stub": true
  },
  "judge_attempts": [
    {
      "hop": "codex",
      "vendor": "anthropic",
      "model": "example-model-id",
      "result": "skipped:same-vendor"
    },
    {
      "hop": "maas-deepseek",
      "vendor": "unknown",
      "model": "-",
      "result": "error:not_configured"
    },
    {
      "hop": "glm",
      "vendor": "zhipu",
      "model": "example-model-id",
      "result": "skipped:cooldown"
    },
    {
      "hop": "kimi",
      "vendor": "moonshot",
      "model": "example-model-id",
      "result": "error:403"
    },
    {
      "hop": "official-deepseek",
      "vendor": "deepseek",
      "model": "example-model-id",
      "result": "error:402"
    }
  ]
}
```

错误示例:`judge_attempts` 没记满整条兜底链。

<!-- example:invalid schema=Proposal -->

```json
{
  "id": "2026-10-12-001",
  "op": "add",
  "targets": ["a-rule"],
  "layer": "personal",
  "rationale": "r",
  "evidence": [
    {
      "sig": "sig_0123456789abcdef",
      "project_key": "p_fedcba9876543210",
      "excerpt": "e"
    }
  ],
  "budget_delta_bytes": 10,
  "paired_retirements": [],
  "cases": [],
  "reflector": {
    "provider": "anthropic",
    "vendor": "anthropic",
    "model": "example-model-id",
    "run_id": "run-0001",
    "backend": "claude",
    "prompt_id": "reflect-v1",
    "prompt_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "input_digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "kit_version": "0.1.0",
    "stub": true
  },
  "judge_attempts": [
    {
      "hop": "codex",
      "vendor": "anthropic",
      "model": "example-model-id",
      "result": "skipped:same-vendor"
    },
    {
      "hop": "maas-deepseek",
      "vendor": "unknown",
      "model": "-",
      "result": "error:not_configured"
    }
  ]
}
```

错误示例:`judge` 与 `judge_attempts` 同时出现。

<!-- example:invalid schema=Proposal -->

```json
{
  "id": "2026-10-12-001",
  "op": "add",
  "targets": ["a-rule"],
  "layer": "personal",
  "rationale": "r",
  "evidence": [
    {
      "sig": "sig_0123456789abcdef",
      "project_key": "p_fedcba9876543210",
      "excerpt": "e"
    }
  ],
  "budget_delta_bytes": 10,
  "paired_retirements": [],
  "cases": [],
  "reflector": {
    "provider": "anthropic",
    "vendor": "anthropic",
    "model": "example-model-id",
    "run_id": "run-0001",
    "backend": "claude",
    "prompt_id": "reflect-v1",
    "prompt_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "input_digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "kit_version": "0.1.0",
    "stub": true
  },
  "judge": {
    "hops": [
      {
        "hop": "codex",
        "vendor": "openai",
        "model": "m",
        "result": "ok"
      }
    ],
    "provider": "codex",
    "vendor": "openai",
    "verdict": "accept",
    "overfit_risk": "low",
    "injection_suspected": false,
    "conflicts": []
  },
  "judge_attempts": [
    {
      "hop": "codex",
      "vendor": "anthropic",
      "model": "example-model-id",
      "result": "skipped:same-vendor"
    },
    {
      "hop": "maas-deepseek",
      "vendor": "unknown",
      "model": "-",
      "result": "error:not_configured"
    },
    {
      "hop": "glm",
      "vendor": "zhipu",
      "model": "example-model-id",
      "result": "skipped:cooldown"
    },
    {
      "hop": "kimi",
      "vendor": "moonshot",
      "model": "example-model-id",
      "result": "error:403"
    },
    {
      "hop": "official-deepseek",
      "vendor": "deepseek",
      "model": "example-model-id",
      "result": "error:402"
    }
  ]
}
```

反思器的 LLM 输出(唯一合法形状)。

<!-- example:valid schema=ReflectorOutput -->

```json
{
  "proposals": [
    {
      "op": "add",
      "id": "negative-assertion-needs-positive-control",
      "title": "负向断言要配正向控制组",
      "do": "在 not.toContain 旁边断言一个必然存在的对照值。",
      "why": "否则前提失效时断言静默变空。",
      "verify": "变异后至少一条断言变红。",
      "kind": "practice",
      "volatility": "stable",
      "applies_to": ["claude"],
      "signature": {
        "type": "phrase",
        "pattern": "not\\.toContain"
      },
      "evidence": ["e1", "e2"],
      "rationale": "两个项目三次出现同类假绿"
    }
  ],
  "observations": [
    {
      "kind": "retire",
      "target_id": "old-rule",
      "note": "已被取代"
    }
  ]
}
```

错误示例:带 `status` / `strength`(由合并器决定,不交给 LLM)。

<!-- example:invalid schema=ReflectorOutput -->

```json
{
  "proposals": [
    {
      "op": "add",
      "id": "negative-assertion-needs-positive-control",
      "title": "负向断言要配正向控制组",
      "do": "在 not.toContain 旁边断言一个必然存在的对照值。",
      "why": "否则前提失效时断言静默变空。",
      "verify": "变异后至少一条断言变红。",
      "kind": "practice",
      "volatility": "stable",
      "applies_to": ["claude"],
      "signature": {
        "type": "phrase",
        "pattern": "not\\.toContain"
      },
      "evidence": ["e1", "e2"],
      "rationale": "两个项目三次出现同类假绿",
      "status": "active",
      "strength": "must"
    }
  ]
}
```

错误示例:`op` 不是 `add`、pattern 含嵌套量词(ReDoS)。

<!-- example:invalid schema=ReflectorOutput -->

```json
{
  "proposals": [
    {
      "op": "retire",
      "id": "negative-assertion-needs-positive-control",
      "title": "负向断言要配正向控制组",
      "do": "在 not.toContain 旁边断言一个必然存在的对照值。",
      "why": "否则前提失效时断言静默变空。",
      "verify": "变异后至少一条断言变红。",
      "kind": "practice",
      "volatility": "stable",
      "applies_to": ["claude"],
      "signature": {
        "type": "phrase",
        "pattern": "(a+)+$"
      },
      "evidence": ["e1", "e2"],
      "rationale": "两个项目三次出现同类假绿"
    }
  ]
}
```

运行报告(只含计数与哈希)。

<!-- example:valid schema=ReflectRunReport -->

```json
{
  "run_id": "run-20261012-01",
  "mode": "dry",
  "signals_loaded": 10,
  "signals_dropped": {
    "schema": 1,
    "residual": 0,
    "external_excerpt_forced": 2
  },
  "clusters": 3,
  "evidence_sent": 7,
  "prompt_bytes": 4096,
  "prompt_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "input_digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "backend": {
    "slot": "codex",
    "vendor": "openai",
    "model": "example-model-id"
  },
  "calls_made": 0,
  "calls_limit": 1,
  "outcome": "not_run",
  "rejected": {},
  "staged": [],
  "observations_n": 0
}
```

错误示例:干跑却有调用/暂存,且夹带文本字段。

<!-- example:invalid schema=ReflectRunReport -->

```json
{
  "run_id": "run-20261012-01",
  "mode": "dry",
  "signals_loaded": 10,
  "signals_dropped": {
    "schema": 1,
    "residual": 0,
    "external_excerpt_forced": 2
  },
  "clusters": 3,
  "evidence_sent": 7,
  "prompt_bytes": 4096,
  "prompt_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "input_digest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "backend": {
    "slot": "codex",
    "vendor": "openai",
    "model": "example-model-id"
  },
  "calls_made": 1,
  "calls_limit": 1,
  "outcome": "not_run",
  "rejected": {},
  "staged": ["2026-10-12-001"],
  "observations_n": 0,
  "prompt": "text"
}
```

覆盖层的 `reflect` 段。

<!-- example:valid schema=Overlay -->

```json
{
  "reflect": {
    "reset_tz": "Asia/Shanghai",
    "max_calls": 2,
    "backends": [
      {
        "slot": "glm",
        "cli": "pi",
        "provider": "zai",
        "model": "glm-5.3-flash"
      }
    ],
    "vendor_overrides": {
      "mistral": "mistral-ai"
    },
    "egress": false
  }
}
```

R5 追加字段(#29):`allow_unverified` 与 `team_project_keys`。

<!-- example:valid schema=Overlay -->

```json
{
  "reflect": {
    "egress": true,
    "team_project_keys": ["p_0123456789abcdef", "p_fedcba9876543210"],
    "backends": [
      {
        "slot": "codex",
        "cli": "codex",
        "model": "gpt-5.6-example",
        "allow_unverified": true
      }
    ]
  }
}
```

错误示例(#29):`allow_unverified` 不是布尔、`team_project_keys` 含空串。

<!-- example:invalid schema=Overlay -->

```json
{
  "reflect": {
    "team_project_keys": [""],
    "backends": [
      {
        "slot": "codex",
        "cli": "codex",
        "allow_unverified": "yes"
      }
    ]
  }
}
```

错误示例:`max_proposals>5`、绑定里自己声明 `vendor`、覆盖内置模型族。

<!-- example:invalid schema=Overlay -->

```json
{
  "reflect": {
    "max_proposals": 9,
    "backends": [
      {
        "slot": "glm",
        "cli": "pi",
        "vendor": "openai"
      }
    ],
    "vendor_overrides": {
      "claude": "openai"
    }
  }
}
```

## 9. 渲染核心须知(B06 → B07 / B08)

- 渲染器**不要自己加独占头**:`owned` 文件头由渲染核心(`src/render/core.ts`)统一加;`.json` 不加头,改记入 `sideEffects`。
- `mode: 'managed-block'` 的 `content` 必须恰好是**一个 intact 块**(由 `src/render/managed-block.ts` 生成)。
- 托管块只能落在带注释语法的文件上:md / mdx / yml / yaml / toml / jsonc;落在 `.json` 或 BOM 开头且无法处理的文件上渲染核心会报错。
- 块外内容(含 BOM、foreign-id 块)原样保留;块体被手改会被检测为 `drifted`,`onDrift` 必须由调用方显式选择(拒绝或覆盖)。形似标记但格式不严格的行一律判 corrupt 并拒绝,不追加。
- manifest 的 `sha` 对**最终落盘内容**(含独占头)计算。
- golden 更新:`pnpm run golden:update`(即 `vitest run test/golden -u`);更新模式的写根收窄到 golden 目录。该开关读的是 vitest 的非公开字段,升级 vitest 后需复核。

## 11. `build` 命令(B19a)

`agent-kit [--root <dir>] [--overlay <path>] build [--dry-run] [--report]`:读仓库、合并、渲染、检查预算,把结果写进 `<repo>/out/`。不碰 `out/` 与 `.state/` 之外的任何路径,不读真实 HOME。

**流程与退出码**(每一步失败即停,停在写盘之前时 `out/` 保持原样):

| 步骤                                                                                       | 失败时                                    | 退出码 |
| ------------------------------------------------------------------------------------------ | ----------------------------------------- | ------ |
| 参数解析(未知 flag、位置参数)                                                              | 打印用法                                  | 2      |
| 读 `kit.toml`(缺/语法错/校验失败);读 `--overlay`(读不到/校验失败)                          | 打印诊断                                  | 1      |
| `lintRepo`(error)                                                                          | 打印诊断                                  | 1      |
| lint 的脱敏复扫自身出错                                                                    | fail-closed                               | 3      |
| `mergeAtoms`(error)                                                                        | 打印诊断                                  | 1      |
| `renderAll`(只含 `kit.toml` 里 `enabled` 的 agent;覆盖层 `enabled_agents` 只取交集,不放大) | fail-closed                               | 3      |
| `computeBudget` 且 `budgetFailed`(`enforce=block` 且有非 `assumed` 目标超限)               | 打印诊断                                  | 1      |
| 写盘(写出口拒绝、`out/` 或其内部任一段路径是符号链接、IO 错误)                             | fail-closed                               | 3      |
| 全部通过(`enforce=warn` 下超限只告警)                                                      | 打印各目标预算行与 `build: 已写 N 个文件` | 0      |

不再是命令桩,任何路径都不退 64。lint 步骤带真实 `Redactor`(`createRedactor`,敏感词/内部域名取自 `--overlay`),所以 `ATOM_EVIDENCE_NOT_SCANNED` 告警在 `build` 里不出现。

**写盘顺序**(全部经 `safe-fs`,写入根只有 `<repo>/out/`;`--report` 另写 `<repo>/.state/reports/build.json`):

0. **写入根收窄(B21/B1)**:build 写 `out/` 只用 `out/` 之内的写入根(`.state/`、`KIT_TMP` 不在其中);`--report` 只用 `.state/` 之内的写入根。
   `out/` 内部的符号链接因此再也引不到 `.state/` 或 `KIT_TMP`。
1. `lstat out/`:是符号链接或不是目录 → 退出 3(否则 realpath 会把写入根悄悄换成仓库外的目录)。
   **逐段检查**:删/写 `out/` 下任一路径前,从 `out/` 往下逐段 `lstat`;**中间段**是符号链接(写时含叶子)→ 拒绝并退出 3。
   旧 manifest 登记的路径若有链接中间段,视为不可信(`BUILD_PREVIOUS_MANIFEST_UNTRUSTED`,不据此清理),随后写入阶段同样退出 3。
   `out/manifest.json` 不是普通文件(目录、链接、悬空链接)同样视为不可信;它是目录时不递归删除,写入失败退出 3。
   登记路径不是 `<agent>/<home|project>/<relPath>` 形状(如 `tmp/x`)也视为不可信,避免删到用户自己放在 `out/` 里的文件。
2. 读上一次的 `out/manifest.json`(必须是普通文件、过 `ManifestSchema`、每个 `path` 过 `OutRelPathSchema`)。不可信则**不据此清理**,打印 `warn BUILD_PREVIOUS_MANIFEST_UNTRUSTED`。
3. 删掉旧 manifest 登记过的文件、`manifest.json`,以及因此变空的目录。登记文件的内容与登记的 `sha256` 不符(被手改)时**不删**,打印 `warn BUILD_MODIFIED_MANAGED_FILE`;本轮还会写的同路径文件照常被覆盖。**不在 manifest 里的文件(含 `out/tmp/`)一律不动**,写完后以 `warn BUILD_UNMANAGED_FILE out/<path>` 列出。
4. 写新文件,**最后**写 `out/manifest.json`。manifest 存在 = 这一轮写完了;中途失败(退出 3)时 manifest 缺失,下次 build 因读不到旧 manifest 而不清理孤儿,只告警。
5. 文件权限 0644、目录 0755(文件每次写完显式 `chmod 0644`,旧文件的 0755 不会保留);内容与 manifest 都经 `canonicalText` / `canonicalJson`。
6. `--report` 写 `.state/reports/build.json` 前,`.state/` 与 `.state/reports` 若是符号链接 → 退出 3。
7. **已知局限(待 `safe-fs` 改动)**:登记文件是硬链接(nlink>1)时 `safe-fs` 的删除校验一律拒绝,build 会退出 3(例如做过 `cp -al out out.bak`);修法在 `src/io/safe-fs.ts`,不在本块范围。

`--dry-run`:不调用任何 `safe-fs` 写函数(不建 `out/`、不建 `.state/`),打印 `would write out/<path> (<字节> 字节, sha256=…)`、`would remove out/<path>`(旧 manifest 里有而新结果没有的)与 `would write out/manifest.json`。预算阻断(退出 1)时同样不列清单。`--report` 与 `--dry-run` 同用时只打印报告,不写 `.state/reports/build.json`。

**out/ 布局**:`out/<agent>/<home|project>/<relPath>` + `out/manifest.json`。`home` 只是路径记号,不展开为真实 HOME。`out/` 入 git。

**manifest 形状**:就是 `ManifestSchema`(`schema_version: 1`、`kit_version`、`channel`、`files[]`、`skippedLayers[]`),由渲染核心的 `buildManifest` 生成(它拒绝未知原子、`coreEligible=false` 的原子与路径碰撞):

- `files[].path` = `<agent>/<target>/<relPath>`,按 UTF-8 字节序;`sha256` 对最终落盘内容(含独占头)的 UTF-8 字节;`atoms[]` = `{ id, layer }`(按 id 字节序;技能/子代理文件为空,来源在 `sourceRefs`);`confidence` / `conditional` 原样来自 `OutFile`。
- `skippedLayers` 恒含 `{ layer: 'personal', reason: 'P2 才在本机渲染' }`(与适配器 `PERSONAL_SKIP` 同文;即使这次没有 personal 原子)。personal 原子仍出现在合并结果里(`coreEligible=false`),但不出现在 `out/` 任何文件和 manifest 的 `atoms` 里。
- `channel`:`--overlay` 的 `channel`,缺省 `canary`。
- 契约是 strict 的:`bytes` 与 `sideEffects` **不在** manifest 里。每个文件的字节数、渲染报告(`sideEffects` / `dropped` / `shadowChecks` / `pendingProbes` / `skippedLayers`)与预算统计只进 `--report` 写出的 `.state/reports/build.json`(同样无时间戳、无绝对路径)。

**确定性(A1)**:`out/` 内容只取决于仓库内容、`kit.toml` 与覆盖层;不含时间戳、绝对路径、用户名,排序一律字节序。换 `TZ` / `LANG` / `--root` / cwd 后树哈希不变。

**golden**:`test/build/golden/<用例>/tree.txt`(out/ 整树的单文件快照)。`pnpm run golden:update` 只覆盖 `test/golden`;build 的快照用 `vitest run test/build -u` 更新。

**空仓库**:没有任何规则/技能/子代理时 `out/` 只有 `manifest.json`(`files: []`),打印 `warn BUILD_EMPTY_OUTPUT`,退出 0。

## 12. 零写入验收与状态守卫的已知边界(B20 评审后订正)

### 12.1 零写入验收(A5,`ops/lib/**`)

- **整棵目录被删**:归因取不到被删路径自身的 ctime 时,沿祖先链向上取快照里最近记录过的祖先目录的 ctime;前后确实不同却完全取不到 ctime 的差异判「待人工归因」(退出 5),**不再**当作外部临时改动放行。
- **目录摘要到文件级**:受管目录条目的子树摘要含每个文件的「路径 + 大小 + 内容 sha256」(ctime **不**进摘要:别处的 git index 刷新之类无关写入会大面积误报;写后还原由「被碰过」判据在命令窗口内抓)(总哈希预算 1GiB、5 万项;超限或读不了的子目录 => `SNAPSHOT_TRUNCATED`,退出 5,不再静默)。「被碰过」判据对目录记录用子树内文件/链接的最大 ctime(不含目录自身,避免 volatile 子项增删误报)。
- **符号链接**:记 readlink,并跟随到目标——目标在(真实)HOME 内且不在凭据位置(`.ssh .gnupg .aws .kube .azure .docker .netrc .npmrc .pypirc .config/gcloud .config/gh`)时记目标文件 sha256 / 目录树摘要,目标 ctime 并入归因;目标在 HOME 之外、是 HOME 本身、或是凭据位置(`.ssh .gnupg .aws .kube .azure .docker .netrc .npmrc .pypirc .git-credentials .zshrc 等 shell rc、.config/{gcloud,gh,lark-cli}、.codex/auth.json、.pi/agent/auth.json、Library`)及其祖先时**不读内容**,只记目标 size/ctime,目录再记「路径 + 大小 + ctime」元数据树(原地改写文件会改文件 ctime,所以仍检出),报告里以 NOTE + `outside_links` 披露盲区(不单独判红,否则常见的「链到 /opt/…」布局会让验收永久红)。只读普通文件(FIFO/设备不读)。悬空链接记 `dangling`,目标被新建同样出差异。树内部的嵌套链接:记 readlink;文件目标记哈希;**指向 follow scope 内目录的,与顶层链接同样递归目标树并登记 alias**(volatile 仍按链接路径判,多层嵌套逐层翻译);目标落在正在遍历的树内记 `covered`(已被那棵树的摘要覆盖,同时挡住自环和回到活动树的真环);目标是活动树根的真实祖先时**照常递归**(不再整棵跳过,下一层走回活动树会被 `covered` 挡住);活动树深度(**含根树**,即根 + 最多 5 层链上链,常量 `MAX_LINK_DEPTH=6`)用尽记 `depth_limit` 并按截断处理(`SNAPSHOT_TRUNCATED`);经嵌套链接进入的目标树(活动树深度 ≥ 2)另共用一个**快照级全局条目预算**(5 万条,测试缝 `KIT_OPS_LINK_FANOUT_MAX`),超出同样按截断处理(以前每棵目标树各自计数,树内放 N 个链接就把总量放大 N 倍,多层则指数放大)。目标在 follow scope 之外(含凭据位置)的嵌套目录链接与顶层链接一致:不读内容,记目标目录的元数据树(路径 + 大小 + ctime,原地改写其中文件仍检出),并登记 `outside_links`。被测命令可在受管树里种一个指向大目录的链接来撑爆哈希预算,触发 `SNAPSHOT_TRUNCATED`(退出 5):这是 fail-closed 的预期代价。已知局限:链接目标的内容哈希与其它受管文件一样是明文 sha256 写进 `.state`。
- **全程比对与静置**:最后一轮之后静置 `--settle-ms`(默认 800)再取终态快照;「两轮之间」「最后一轮之后」「首轮开始 vs 终态」任何受管路径变化 => `CHANGE_OUTSIDE_COMMAND_WINDOW`(退出 5);静置后假 HOME 新增残留、git 工作树再变化 => 退出 1;带本次运行 nonce 环境变量的后代进程静置后仍存活 => `LEFTOVER_PROCESS_AFTER_RUN`(退出 1,并终止)。**已知局限**:延迟超过静置时间的后台写入仍漏;nonce 扫描依赖 `ps -E` 能看到环境(尽力而为)。
- **volatile 不得挖空受管目录之下**:volatile 条目的匹配空间与任一受管目录条目(含 adapter 落点)子树相交 => `VOLATILE_UNDER_MANAGED_DIR`(退出 3);基线比较里新增的这类行 => `VOLATILE_ADDED_UNDER_MANAGED`。唯一豁免:不以 `/` 结尾、末段为字面 `.DS_Store` 的条目,且它只剔除同名**普通文件**(同名目录不剔除)。已知局限:volatile 仍可挖空 `HOME_WATCH` 的名字表(现有清单有意如此,如 `~/.local/share/opencode/**`);被跟随的链接目标按**链接路径**判 volatile(对目标真实路径写 volatile 行挖空不了)。
- **评审后仍未处理(待主代理/后续)**:①`SNAPSHOT_TRUNCATED`(退出 5)没有带理由的放行参数,跟随到大仓库的链接会让验收长期为 5——主代理在真实 HOME 上先数 `~/.claude/skills`、`~/.agents/skills` 跟随链接后的文件数/字节数;②`linkTarget` 在判定 scope 之前对 realpath 做 `statSync`,目标在失效 NFS/SMB 挂载上会阻塞;③单目录上百万项时 5 万上限只在进入目录时检查;④沿祖先取 ctime 可能一路取到 `~`(其 ctime 常被 shell 历史刷新)导致误判 `ours`;⑤`ps` 不可用或不显示环境(Linux 的 `-e` 语义不同)时只出 NOTE;kill 前未再核验 pid(复用);⑥基线 volatile 对外置清单(`--volatile` 在仓库外)不比较;⑦`volatileCoversManagedSubtree` 对非目录形态的受管条目(自身是指向目录的链接)返回 false。
- 其它:零条命令 => 退出 4(`NO_COMMANDS`);第二轮的命令异常与 git 树变化同样计入;`main.mjs diff` 读不了快照 => 退出 4。
- **会话文件的符号链接策略(行为变更,用户 2026-11 拍板)**:`openReadonlyLines(path, home = getRealHome())` 经 `readLinesSafe` 打开会话主文件(`O_NOFOLLOW | O_NONBLOCK` + 同句柄 fstat)。最终路径是符号链接时:链接(含多跳)用 `realpath` 解析,**解析后的真实路径在 HOME 的真实路径之内(路径段前缀,`/home/u2` 不在 `/home/u` 内;HOME 本身不算)→ 放行**,并对解析后的真实路径再做一次 `O_NOFOLLOW` 打开(目标之后被换成链接 / FIFO / 目录仍拒);目标在 HOME 之外、`realpath` 失败(悬空 / 环)→ 抛 `UnsafeSessionFileError`(why=link),该会话计 `read_error`(errorClass 即类名),不当空文件。多跳链接只看最终落点。FIFO / 设备 / 目录一律拒(why=not_regular)。硬链接放行。HOME 来源 = `getRealHome()`(`KIT_REAL_HOME_OVERRIDE ?? os.homedir()`,测试用 `vi.stubEnv` 或显式参数)。**没有做凭据位置黑名单**:src 侧没有可复用的目录清单(`ops/lib/snapshot.mjs` 的 `SENSITIVE_HOME_DIRS` 在 ops 里,src 不得引用 ops;`src/reflect/validate.ts` 的 `.ssh` 只是文本模式正则),所以 HOME 内指向 `~/.ssh/…` 之类的链接也会被读(内容照常经脱敏);要加需另行决策。`readCompanionText`(kimi 的 `state.json` 等伴随小文件)已同口径收口(P0 低优先修复):走 `openStreamSafe`(`O_NOFOLLOW | O_NONBLOCK` + 同句柄 fstat),按字节累计、超过 `maxBytes` 即停;符号链接(伴随文件不适用 HOME 内放行,一律拒)/ FIFO / 设备 / 目录 / 不存在 / 超限都返回 `undefined`(调用方当「取不到」,kimi 即 cwd 未知),不阻塞、不抛错;硬链接放行。
- **硬链接口径是有意不对称的(P0 评审登记,未改行为)**:armed 路径的头部预读(`readHead` / `readHeadLines`,R20-1.4)对会话文件 `nlink != 1` 一律拒绝(`unsafe/hardlink`);collect 路径的 `readLinesSafe` / `openReadonlyLines` 与 `readCompanionText` 允许 `nlink > 1`。所以同一个带硬链接的会话文件,armed 下读不到、`confirmed` 下的 collect 读得到。理由:armed 是用户尚未确认的状态,约束刻意取最严(零读正文、能拒就拒,拒绝只会让该会话计入归属不明,不丢数据);确认之后的 collect 对会话文件只读、内容本来就不被信任且一律过脱敏,硬链接(备份工具、`cp -al`)是合法形态,拒绝反而会让用户的真实会话静默消失。不统一的代价是 armed 下 `rsi projects` 的计数可能比确认后少这几个文件,方向是保守侧;两条入口的差异由各自的测试钉住,改任何一边都要同步这里。
- **adapter 清单 fail-closed**:`adapters/<x>/managed-targets.json` 存在但读不了 / JSON 解析失败 / `managed_targets` 不是字符串数组(缺失、非数组、含非字符串元素)=> `ADAPTER_MANIFEST_INVALID`(退出 3,不再悄悄少监视一个 adapter);文件不存在照旧跳过。
- **macOS 监视面**:darwin 上 `HOME_WATCH` 追加 `~/Library/Application Support` 与 `~/Library/Preferences`(只记直接子项名字表,不整个监视 `~/Library`);系统与常见应用的常态变化条目在 `ops/volatile-paths.txt` 的「macOS」段剔除。测试缝:`KIT_OPS_PLATFORM` 可覆盖平台。快照里的 `watch:~/Library/…` 键只在 darwin 上出现,跨平台复用基线快照会产生假差异(前后在同一台机器上跑不受影响)。
- **盲区 ①(只披露)**:命令窗口内**新建后又删除**的受管路径文件,前后快照里都不存在,检测不到。零写入检查只保证「窗口结束时受管路径无残留写入」,不保证命令运行期间从未写过;报告固定带一行 `NOTE`(`WINDOW_BLIND_SPOT_NOTE`)。
- **未处理(延后)**:默认仍接受命令桩退出 64(A5 自己改判为 4);命令桩掩盖同轮受管写入(ZW-7);gitignored 路径写入不可见;`--base-ref` 默认 HEAD;HOME 顶层「写了又删」不可见。

### 12.2 no-net 垫片(A8)

`ops/guards/no-net.cjs` 是 **API 级拦截,不是沙箱**。未覆盖:`process.binding` 取 tcp/udp/cares/spawn_sync、直接构造 `dgram.Socket`、`process.dlopen`、子进程丢掉垫片(改写 `NODE_OPTIONS`/`env`)、名单外联网二进制(`git fetch|clone|ls-remote`、`npm`、`pnpm`、`npx`、`gh`、`rsync`、`dig`、`nslookup`、`host`、`openssl s_client`)、「解释器 + 脚本文件」。A8 通过 = 「没有走被拦截的 API」,不是「没有联网」。更硬的方案(后续):macOS `sandbox-exec` deny network / Linux `unshare -n` 作为正向判据。

### 12.3 状态守卫 G1–G4 的语义订正

- **GD-1(边)**:~~`merge` 不看声明者的 status~~ 已订正:`merge` 只采纳 status 为 `active`/`advisory` 的声明者发出的 `disables`/`overrides`;`proposed`/`deprecated`/`retired` 声明者的边照常校验(诊断与环检测不变),但不剔除目标、不记 `replaced`、不进 `overridden`;同 id 的替换件若属此类,自身也不进结果(上层原子胜出)。注意:render/lint 不按 status 过滤,这类原子的正文仍会渲染,只是边不生效;把替换者改成 `retired` 会让被它压掉的原子复活进 `out/`。以下为引入该修复前的守卫层处置(仍然有效):守卫层的处置(`src/merge/**` 不在本块范围):G1 拒绝**新增**原子声明非空 `disables`/`overrides`(`GUARD_G1_NEW_ATOM_HAS_EDGES`);G2 拒绝**已有**原子对这两个字段的任何增、删、改(`GUARD_G2_FIELD_LOCKED`;删边会让被压掉的原子复活);`kit:retire` 不放开(退役靠改 status 即可)。**后果**:P0 里新边只能在守卫之外由人引入。**根治已完成**:`src/merge/merge.ts` 只采纳 status 为 active/advisory 的声明者发出的边(见本条开头)。(历史说明:修复前 retired/proposed 原子身上的存量边仍然生效;现已不生效。删掉持边原子会让目标恢复,这一步只受 G4 约束。)
- **GD-2(治理字段)**:内容 PR 不得改已有原子的 `status`、`id`、`layer`、`strength`、`applies_to`、`paths`、`overrides`、`disables`,`review_by` 不得延长或改写(只允许提前)。`id` 被锁是因为边按 id 解析;要改这些字段,新建新 id 的原子并走退役。例外:基线 status 仍是 `proposed`(尚未生效)的原子可以改 `id/layer/strength/applies_to/paths`,否则写错的 proposed 原子既改不了也删不掉;`overrides/disables` 不论状态一律锁定(缺省与 `[]` 视为相同)。`owner`/`volatility` 不锁。**策略层说明**:内容 PR 仍可改 active 原子的正文、`verifier`、`evidence`、`signature`——守卫不约束正文,这是已接受的策略选择,靠人工评审(仅对无标签内容 PR 成立;`kit:reflector` PR 自 D7 起对 `rules/` `skills/` `cases/` 只许新增,改既有文件一律 `GUARD_PATH_EXISTING_MODIFIED`,见 §12.3)。
- **GD-3(stable tag)**:只认**注解** `stable-*` tag,且其提交须是基线的**严格**祖先(指向基线本身的不算)。**已知缺口**:没有签名/创建者校验(tagger 可伪造,CODEOWNERS 的 handle 与 tagger 邮箱也无映射,故不做该匹配);任何能在本地打注解 tag 的人都能在基线祖先上补 tag。**P1 CI 必须使用服务端受保护 tag 或 `verify-tag` 验签,不得信任仓库内可写的 tag。**
- 发版说明:仓库里存量的轻量 `stable-*` tag 现在被忽略,原本能通过的删除会变红(收紧方向)。
- GD-4(`.kit/rules/` 子模块被 lint 读到而守卫看不到)、GD-5(merge-base 契约未强制,只会假阳性)、GD-6(晋升 PR 不能同时补 `signature`,须先走内容 PR 补)延后;GD-6 的两步流程以此处为准。
- **`GUARD_*` 稳定码表(非 G3;G3 判据码见 `src/guards/criteria.ts` 头部注释与 `g3.ts`,K6 补登)**:
  - 引用与通用:`GUARD_REF_UNRESOLVED`(`--base`/`--head` 解析不成提交)、`GUARD_GIT_FAILED`(git 不可用或命令意外失败)、`GUARD_LABEL_UNKNOWN`(标签不在 `kit:promotion|retire|attest|reflector`)、`GUARD_PATH_UNSAFE`(路径含空段 / `.` / `..` / 反斜杠 / NUL)、`GUARD_FRONTMATTER_UNPARSEABLE`(原子任一侧读不出 frontmatter 或不是普通文件,各守卫据此 fail-closed)。
  - 反思器路径守卫(`kit:reflector`,`src/guards/path-guard.ts`;比较的是 `--no-renames` 的 diff-tree,重命名 = 旧路径 D + 新路径 A):`GUARD_PATH_FORBIDDEN`(触碰 `hooks/ kit.toml codeowners .github/ adapters/ attest/`,不区分大小写)、`GUARD_PATH_OUTSIDE_ALLOWED`(不在 `rules/ skills/ cases/ proposals/`,区分大小写)、**`GUARD_PATH_PROPOSAL_DELETED`(K6)**、**`GUARD_PATH_PROPOSAL_MODIFIED`(K6)**、**`GUARD_PATH_EXISTING_DELETED`(D7)**、**`GUARD_PATH_EXISTING_MODIFIED`(D7)**;提案来源核验(contracts #24):**`GUARD_PROPOSAL_BACKEND_MISSING`**、**`GUARD_PROPOSAL_STUB`**、**`GUARD_PROPOSAL_UNPARSEABLE`**。无标签内容 PR:**`GUARD_PROPOSAL_DELETED_UNLABELED`(K6)**。
  - G1:`GUARD_G1_NEW_ATOM_NOT_PROPOSED`、`GUARD_G1_NEW_ATOM_HAS_EDGES`。G2:`GUARD_G2_STATUS_CHANGED`、`GUARD_G2_REVIEW_BY_EXTENDED`、`GUARD_G2_FIELD_LOCKED`。G4:`GUARD_G4_DELETE_NOT_RETIRED`、`GUARD_G4_NOT_IN_STABLE_TAG`。`kit:attest`:`GUARD_ATTEST_SCOPE`。
  - G3 外壳(`g3.ts` / `labels.ts`):`GUARD_G3_FORBIDDEN_CHANGE`、`GUARD_G3_FIELD_NOT_ALLOWED`、`GUARD_G3_DIRECTION_NOT_ALLOWED`、`GUARD_G3_REVIEW_BY_WITHOUT_TRANSITION`、`GUARD_G3_LIFECYCLE_ORPHAN`、`GUARD_G3_CRITERIA_NOT_IMPLEMENTED`。
- **提案账本只增(K6)**:
  - `kit:reflector` PR 对基线里已有的 `proposals/**` 文件:**删除、重命名(旧路径)、换成符号链接 / 子模块等非普通文件** → `GUARD_PATH_PROPOSAL_DELETED`;**任何修改**(追加、改内容、清空成空文件、仅改权限位)→ `GUARD_PATH_PROPOSAL_MODIFIED`。只许新增文件。前缀比较不区分大小写(与禁区同口径);两个码与 `FORBIDDEN` / `OUTSIDE_ALLOWED` 独立,可同时出现。
  - **D7(2026-10-22 用户定):`kit:reflector` 对 `rules/` `skills/` `cases/` 同样只许新增**(`src/guards/path-guard.ts`;前缀不区分大小写,`--no-renames` 口径同上):基线已有文件被**删除、重命名(旧路径)、换成符号链接 / 子模块等非普通文件** → `GUARD_PATH_EXISTING_DELETED`;**任何修改**(改正文、清空、仅改权限位)→ `GUARD_PATH_EXISTING_MODIFIED`。两码与 `FORBIDDEN` / `OUTSIDE_ALLOWED` / G1 / G2 / G4 独立、可同时出现(例:改已有 active 原子的 `status` = `GUARD_G2_STATUS_CHANGED` + `GUARD_PATH_EXISTING_MODIFIED`;删已有原子 = `GUARD_G4_DELETE_NOT_RETIRED` + `GUARD_PATH_EXISTING_DELETED`)。**只作用于带 `kit:reflector` 标签的 PR**;无标签内容 PR 与 `kit:promotion|retire|attest` 行为不变(无标签 PR 仍可改 active 原子正文,靠人工评审,见 GD-2)。`reflect` / `promote --run` 本来只产生新增文件,不受影响。A17 的 N1 因此由「放行」改为「被拒」。✅
  - **提案来源核验(contracts #24,CI 侧,仅 `kit:reflector`,仅看本 PR 新增的 `proposals/` 下任意深度、扩展名为 `.yaml` 或 `.yml`(不区分大小写)的文件)**:`reflector.backend` 必填且为 `claude|codex|pi`,缺 / 非法 → `GUARD_PROPOSAL_BACKEND_MISSING`(CI 才能用 provider / model 重算 `deriveVendor`;重算与 `vendor` 比对仍由 C5 在采纳 / 晋升时做);`reflector.stub: true` → `GUARD_PROPOSAL_STUB`;读不出(YAML 语法错 / 顶层非映射 / 非普通文件)→ `GUARD_PROPOSAL_UNPARSEABLE`(fail-closed)。stub 提案只在本地测试里由命令层产出,守卫是 CI 侧判据,不影响本地 `reflect` / `judge` / `promote` 的 stub 路径。✅
  - **合法修改场景核对(K6 第二轮)**:仓库内没有任何命令会生成「修改已有 `proposals/*.yaml`」的补丁——`judge` 只写 `.state/reflect/<run>/proposals/` 暂存区,`promote --run` 的采纳补丁只**新增** `proposals/<id>.yaml`(已存在即 `PROPOSAL_PATH_EXISTS` 丢弃);`kit:promotion` / `kit:retire` / `kit:attest` 的 G3 / 范围守卫本来就禁止改 `proposals/`。唯一的「手工改已入库提案」场景是重跑 judge 后重新冻结(`GUARD_G3_ACCEPTANCE_REFROZEN`),它只能走**无标签内容 PR**,不受本条影响。**假设**:该场景不会被作者贴上 `kit:reflector` 标签;若有人这样做会被拒,应改走无标签 PR(待主代理确认这一假设与流程文档一致)。
  - 无任何 `kit:*` 标签的内容 PR:基线里已有的 `proposals/**` 被**删除 / 重命名旧路径 / 换成非普通文件** → `GUARD_PROPOSAL_DELETED_UNLABELED`(`runGuards` 的无标签分支,与 G1 / G2 / G4 并列)。**不拦**无标签 PR 新增提案或修改提案内容。带 `kit:promotion` / `kit:retire` / `kit:attest` 标签的 PR 行为不变(各走自己的守卫),`kit:reflector` 走上一条的 DELETED 码,不重复出本码。
- **评审清单(retire / promote 类 PR)**:PR 描述必须写明「本 PR 使哪些被压住 / 生效的原子重新出现在、或退出 `out/`」。原因:`merge` 只采纳 `active`/`advisory` 声明者的边,而 render / lint 不按 status 过滤——把一个持有 `overrides`/`disables` 的原子改成 `retired`(或把 `proposed` 晋升为 `active`)会让它压住的原子复活进 `out/`(或反过来让既有原子从 `out/` 消失)。评审者对照 `out/` 的重新生成结果核对这份清单;同 id 的替换因声明者 status 不合格而被丢弃时,`merge` 会给 `MERGE_REPLACEMENT_INERT`(warn)。

### 12.4 真跑(`--run-llm --allow-egress`)不在 A5 零写入覆盖范围内(R0,如实记录)

> **v3.1 修订(§21.18 第 38 条)**:同理,`rsi isolation probe`、`rsi exec-run`(起容器 / 宿主脚本)与 `rsi contrib submit`(推送、开草稿 PR)不在 A5 零写入覆盖内;容器出口 `runIsolated` 只许 `src/rsi/exec/**` 引用(lint 闸,§21.18 第 11 条)。

- LLM CLI 用**真实 HOME** 里的登录态,并会写它自己的全局文件(会话日志、history、缓存);`llm-exec` 只管 env/cwd/超时/输出/次数,**不能**阻止这些写入,A5 零写入验收对真跑不成立。真跑前后的受管路径快照与「每个 CLI 实际写了哪些全局文件」清单属 R6(主代理、需用户当场同意)。干跑与 stub 路径零调用零写入,仍在 A5 覆盖内。
- 残余:①`ANTHROPIC_BASE_URL` 等写在 CLI 自己的 `settings.json` 里时能把请求导向别家,`deriveVendor` 看不到,只能靠 R3 每次显式传 provider/model 与 R6 实测;②子进程若 `setsid` 脱离进程组则杀不到;③校验与 spawn 之间的路径竞态;④`envSource` 的来源(宿主环境)✅ 由 `IoContext.hostEnv` 提供(S10-rc7):`paths.ts` 按 `HOST_ENV_NAMES`(与 `LLM_ENV_ALLOW` 逐项相同,测试钉住)+ `LC_*` 从 `createIoContext` 的 `env`(缺省真实环境)挑出的冻结副本,PATH 缺省 `/usr/bin:/bin`,**HOME 始终是 `getRealHome()`**(`KIT_REAL_HOME_OVERRIDE` 优先,环境里的 HOME 不覆盖;用户 2026-10-22 定);不含任何 `*_API_KEY` / `*_BASE_URL` / `AWS_*` / `NODE_OPTIONS` 等。命令层(`reflect`/`judge`)拼子进程环境:有注入的 `CommandContext.env`(测试 / `main(argv, env)`)用注入值,否则用 `ctx.io.hostEnv`;最终仍过 `filterLlmEnv`。`CommandContext.env` 已是 `src/commands/types.ts` 的正式字段(`EnvCommandContext` 已移除)。真实 CLI 路径上此前子进程环境只有 PATH/HOME,现在会带上白名单内的 LANG / LC_* / TZ / 代理 / XDG_* / USER / LOGNAME / TMPDIR(用户 2026-10-22 已接受这一变宽;白名单本身未扩大,最终仍过 `filterLlmEnv`)。注入 `ctx.env` 的测试路径不变(`ctx.env.HOME` 缺省才取 `getRealHome()`)。

## 13. reader 已知差异(B21 记录;口径正文见 `docs/reader-counting-spec.md` §8.3)

- **agent_version 形状(R1)**:只接受版本号形状(`X.Y.Z[-+后缀]`,总长 ≤ 64);其余值当取不到,走 `collector_fallback`。四家共用基类校验。
- **R8**:Claude reader 取 `version` 时跳过侧链行,§7.5 探针不跳过;首个带 `version` 的行恰是内联侧链行时两边版本可能不同。已知差异,未改。
- **单行硬上限 64 MiB(R3)**:超限的行记 `oversized_lines` 与 `unknown_event_types["<line-too-large>"]`,不使整个会话失败。`--max-event-bytes` 的上限等于该硬上限:超过时参数解析阶段报 USAGE(退出 2);`collect()` 库入口同样拒绝越界值(RangeError);reader 的 `read()` 同步抛错按该会话 `read_error` 处理(退出 1 + `SESSION_READ_FAILED count=N classes={"<类名>":n}`,只含异常类名计数,不含 message / 路径),不使进程崩溃。`signals collect` / `redact` 的 `--timeout-ms`、`--max-event-bytes` 与 zero-write 的 `--settle-ms` 一律只收十进制非负整数(共享解析 `src/commands/args.ts`;`ops/lib/zero-write.mjs` 就地同规则),否则 USAGE(退出 2)。
- **空白/BOM(R2)**:每一行按 jq 的空白集判空白、去行首一个 BOM(详见口径 C2 补充)。
- **单行 JSON 嵌套深度上限 256(R20-A0,§20.9 第 14 条 / Q16-A)**:共享基类在 `JSON.parse` 之前按括号计数预扫(字符串内的括号不计);超过 `RSI_MAX_JSON_DEPTH`(256,`src/contracts/rsi.ts`)的行不解析、不产出事件,记 `oversized_lines` 与 `unknown_event_types["<line-too-deep>"]`(已因字节数计过 `oversized_lines` 的行不重复计),会话其余行照常读取。四家 reader 与手动 `signals collect` 共用,口径见 `docs/reader-counting-spec.md` C8 补充。

## 14. 订正(B09e)

- **脱敏值区间不吞转义**:`src/redact/engine.ts` 在映射回原文坐标后,把区间尾部紧随 `n` `r` `t` 的反斜杠串留在区间外(转义引号不收缩)(阶段 `span_escape_tail`),避免输出出现 `占位符next` 式的行粘连。仅影响值类规则的区间终点,契约字段不变。
- **占位符后缀**(阶段 `placeholder_tight_head`):原视图补扫里,值紧贴占位符、且转义换行前的短头部只是闭合的短括号实参时,不再整值判为口令;`redact --selftest --mutate` 的规则/阶段总数由 76 变为 78。
- 已知缺口追加:`gap.neutral_ph_call`(见 `docs/redaction.md` §7)。

## 15. 订正(P1-A.3)

- **`redact --stdin` 预处理:** 应用路径先调用共享函数 `neutralizePlaceholderMarkers`(`src/redact/placeholder.ts`)拆开输入里的占位符标记,与 `signals collect` 的 `makeExcerpt` 同语义;`--check` 不拆。输入中原有的占位符在输出里变成 `[[ REDACTED:…]]`。契约 `Redactor` 接口不变。
- **占位符剥离更严:** 引擎只剥原文逐字节如此的占位符(全角 / 同形字 / `\u` 转义写成的不再豁免),并把 `[[ REDACTED:<已知类型>]]` 在视图里同样剥掉(但不占位,不豁免紧邻的值);`PH_WHOLE` 引用判据已删。
- 阶段增加四个(`placeholder_neutral_marker` `placeholder_raw_exact` `multiline_block` `ref_default_chain`),`redact --selftest --mutate` 的规则 / 阶段总数 78 → 82;pass2 增加残留探测器 `probe_cred`(不计入变异自检)。
- 已知缺口:移除 `gap.neutral_ph_call`(已收);追加 `gap.bare_literal_assert` `gap.neutral_open_type` `gap.call_then_quoted` `gap.triple_escaped_quotes` `gap.yaml_anchor_block` `gap.template_default_call`(见 `docs/redaction.md` §3.4、§7)。

## 16. 订正与待 R4(R0)

- **摘录机械复制**:提案/原子证据里的 `excerpt` 由合并器从信号的 `excerpt_redacted` 原样复制,不引用 sig_id 代替、不采用 LLM 改写过的文本(与 #11 一致);外部内容信号的摘录为 `''`。
- **冷却标记**位置为 `.state/llm-cooldown/<slot>-<YYYYMMDD>`(日期按 `reflect.reset_tz`),不是设计稿里的 `~/.local/state/…`(P1 不写全局,Q-N13);reflect 不读用户的私人限流标记文件。
- **`judge.provider` 与最后一跳的关系**:设计要求最后一跳的 provider 等于 `judge.provider`,schema **不收紧**;**待 R4** 在 judge 模块校验。
- **render 是否按 status 过滤 proposed 原子**:§12.3 说不过滤,其它记录说不渲染——两说不一致,**待主代理**确认(暂存方案不受影响)。
- **opus 对抗评审(非 Codex)后仍未处理,列待主代理 / R3**:①`llm-exec` 的固定 cwd 在 `<repo>/.state/reflect/cwd`,仍在仓库 git 树内——claude/codex 向上找 git 根时可能读到仓库的 CLAUDE.md / AGENTS.md / `.claude/settings.json`(hooks 可执行命令)。R0 受 `writeRoots` 限制放不到仓库外;R3 须靠 CLI 参数(忽略项目设置)并在 R6 实测,或由主代理允许 `KIT_STATE_DIR` 指向仓库外;②`LlmSpawnBudget` 由调用方创建,没有进程级全局上限,并发调用共用同一个 cwd(一方收尾清目录会删另一方文件)——R3 须单例化预算并串行化;③`HOME` / `XDG_*` 本身可改 CLI 的配置来源,`filterLlmEnv` 未断言其不在仓库内;④`reflector.backend` 缺省时 CI 无从重算厂商——P1 CI 须要求必填;⑤`applies_to` 目前允许 LLM 填 `all`(作用范围应由合并器决定);提案 `id` 与已有原子重名(add 变覆盖)由合并器拒;⑥`o<数字>` 之外的真实模型(`gemma`、`chatglm`、`codex-mini` 等)不在内置族表,推导为 unknown(fail-closed)。
- **既有 `judge` 比较未收紧(待主代理)**:现有 superRefine 对 `judge.vendor` / 跳的 vendor 用精确字符串比较(大小写、空白可绕),且 `vendor:"unknown"` 不被拒;`reflector.vendor` 为 `unknown` 时也不拦。收紧会改变已有字段的取值集合,按 §1 不在 R0 内做;`judge_attempts` 已按归一化比较。CI 另须用 `reflector.backend` 重算厂商。

## 17. `reflect` / `judge` 命令面与验收(R5)

### 17.1 CLI 形状

```
agent-kit reflect [--agent <id>]… [--since YYYY-MM-DD] [--max-proposals N(1..5)]
                  [--run-llm --allow-egress] [--backend <slot>] [--max-calls N(1..3,默认 1)]
                  [--timeout-ms N(1000..600000)] [--owner @handle] [--show-prompt] [--json]
agent-kit reflect --gc [--write] [--json]            (暂存区回收,见 §17.7;与上面所有模式互斥)
agent-kit judge   --run <run_id> [--run-llm --allow-egress] [--max-calls N(1..10,默认 5)] [--strict]
```

- **默认干跑**:装载/分类/聚类/构造提示并打印计划(聚类数、证据数、提示字节数与 sha256、预算状态、将用的后端槽位与 CLI);**不构造后端、不调用后端、不写任何文件**。`--show-prompt` 只在干跑下把提示打到 stdout(不落盘),与 `--json`、`--run-llm` 互斥(退出 2)。干跑不要求 `--owner`(占位 `@dry-run`,不落盘)。
- **真跑(三道门)**:`--run-llm` + `--allow-egress` + 覆盖层 `reflect.egress = true`(#30);`reflect` 另需 `--owner @handle`。后端经 `buildBackends`(覆盖层 `reflect.backends` → 固定兜底链槽位),只返回已绑定的槽位;`reflect` 已绑定多个槽位时必须 `--backend <slot>` 指定(不自动挑选,摘录会发给所选厂商);真跑前 stderr 打一行 `REFLECT_EGRESS slot=… vendor=…`。所有 CLI 参数集仍是 `verified:false`,没有 `allow_unverified`(#29)就不 spawn(R6 实测前)。
- 所有数字参数只收十进制非负整数(`parseDecimalUint`):`0x10`、`1e3`、`+5`、`-1`、带空白、小数一律退出 2。
- `run_id` 形如 `run-<UTC 时间戳>-<6 位十六进制>`(`RunIdSchema` 格式),时钟与随机源可注入。
- 预算:`prepareBudgetInputs` + `computeBudget`;任一目标 `level != ok` 即「预算已满」。真跑遇到预算已满**不调用后端**(摘录不白发),stderr `REFLECT_BUDGET_FULL`,退出 1、不写任何文件;干跑只在摘要里标 `budget: full`。预算算不出来:干跑标 `budget: unknown` 仍退 0;真跑 fail-closed 退 3。
- 上限(`max_calls` / `max_proposals` / `timeout_ms`)优先级:命令行 > 覆盖层 `[reflect]` 里**显式写的值**(schema 默认值不算) > `kit.toml` 的 `[reflect]` > 内置默认(1 / 5 / 180000)。
- **干跑的 `project_key` 计数(S10-rc34,供用户填 `reflect.team_project_keys`)**:干跑且至少装载到一条信号时,`--json` 摘要**只增加一个可选键** `project_key_counts`:`[{project_key, sessions, signals}]`,按 `project_key` 升序;`sessions` = 该 key 下不同 `session_ref` 数(同 key 多会话各计一次),`signals` = 装载通过的信号条数;**只有加盐哈希 id 与计数,不含路径/文本**;形状不是 `p_<16 位十六进制>` 的 key(被篡改的信号库)不列出。无信号或真跑时该键缺省,其余键与旧形状逐字节不变;文本输出在末尾新增一段 `project_keys(…)` 逐行列出同样内容。本契约与脱敏文档对计数小的 key 没有 k-匿名/合并显示的规定,故不设阈值(待定夺)。`signals collect --dry` 不加此输出:其盐可能是临时盐,算出的 `project_key` 与落盘信号不一致,填进白名单会失效。
- stdout:人类可读摘要;`--json` 为 canonical JSON(基础键集合固定,另含上条列出的可选键),**只含计数、枚举、id、哈希**,绝不含摘录/提示/任何文本。stderr 只含稳定码(`REFLECT_USAGE|NOT_RUN|FAIL_CLOSED reason=<码>`)或用法提示(用法错可能回显用户自己输入的参数名/值,如 `未知参数:--x`),不带异常消息、不带任何信号/提示/LLM 文本。

> **A4 订正 #6(§20.16)**:追加两个入口:`agent-kit rsi digest --agent <a> --json`(R20-16.5–16.13)与 `agent-kit reflect --ingest - --digest <id> --agent <a> --owner @h [--json]`(R20-16.14–16.17)。ingest 只写暂存区、不 apply、不调用任何 LLM;提案的 `reflector.provenance = session_declared`(R20-16.19)。§21.18 第 3 条所说「§17.1 ingest 修订」即指本标注。

> **N4 订正 #1(§20.18)**:`judge` 追加两个新模式——`agent-kit judge --ingest - --run <run_id> [--write] [--replace] [--json]`(接收会话 agent 交来的裁决,本机 TTY 当场人工确认自报厂商)与 `agent-kit judge --confirm-reflector --run <run_id> [--proposal <id>]… --write [--json]`(补做反思器侧的人工确认)。细则、退出码与稳定码见 R20-18.3–18.12、R20-18.22–18.23;记录形状与守卫见 R20-18.13–18.21;上面的 `judge --run <run_id> [--run-llm …]` 形状、参数与退出码不变(输出仅有 R20-18.3 列出的例外)。

### 17.2 退出码

| 码  | `reflect`                                                                                                                     | `judge`                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 0   | 干跑完成;真跑已暂存/无提案(含全是与已有规则重复)                                                                              | 完成(含 `judge_pending = not_configured / same_vendor_only`,非 `--strict`)                 |
| 1   | 输出被拒(schema/话术/回显/守卫模拟红灯),整批不暂存;或真跑时预算已满(未调用后端)                                               | 有 `reject` / `injection_suspected` / 没评上且出现过评审输出校验失败                       |
| 2   | 用法错(含缺 `--allow-egress`、覆盖层未同意外发、缺 `--owner`、多槽位未指定 `--backend`、`--show-prompt` 互斥、覆盖层读取失败) | 同左(`--run` 不存在也是 2)                                                                 |
| 3   | `ReflectFailClosedError`(提示复扫残留、厂商 unknown…)、`SignalStoreError`、写出口拒绝、预算算不出来(真跑)、**任何未知异常**   | 状态损坏、提示复扫残留、厂商不可证明、写出口拒绝、未知异常                                 |
| 4   | 没有已配置/可用的后端、后端报错/限流/超时、`ReflectCallLimitError`(批数 > `--max-calls`,调用前中止)                           | 后端不可用/全部冷却/超出 `--max-calls`;`--strict` 下 `not_configured` / `same_vendor_only` |

多个结果合并走 `combineExitCodes`(优先级 3 > 2 > 1 > 4 > 64 > 0)。

> **N4 订正 #2(§20.18-5)**:上表 `judge` 列描述的是 `--run` 模式。`--ingest` / `--confirm-reflector` 的退出码与稳定码(`JUDGE_USAGE`、`JUDGE_INGEST_REJECTED`、`JUDGE_CONFIRM_DECLINED`、`JUDGE_CONFIRM_STALE` 等)见 R20-18.22–18.23,不改本表既有格子。

**`judge` 没评上且无跨厂商可用的两个稳定码(P1 D4;取代原单码 `no_cross_vendor`)**:

| 码 / `judge_pending`                          | 含义                                | 判据(`judge_attempts` 里)                                                                                                                                                         |
| --------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JUDGE_NOT_CONFIGURED` / `not_configured`     | 评审后端未配置(配置问题)            | 没有任何 `skipped:same-vendor`、`error:vendor_unknown` 与失败跳,各跳只有 `error:not_configured`(含后端自报未配置);命令层真跑时一个后端都没有也报此码(`reason=no_backends`,退出 4) |
| `JUDGE_SAME_VENDOR_ONLY` / `same_vendor_only` | 已配置的后端存在,但都与反思器同厂商 | 至少一跳 `skipped:same-vendor`,其余为未配置/厂商不可证明,无真实失败、无冷却                                                                                                       |

- stderr 每条提案一行 `JUDGE_NOT_CONFIGURED proposal=<id> hint=…` / `JUDGE_SAME_VENDOR_ONLY proposal=<id> hint=…`(只含稳定码、提案 id 与固定提示);stdout 摘要里 `judge_pending` 取 `not_configured` / `same_vendor_only`。`cooldown` / `all_failed` 仍用 `JUDGE_PENDING proposal=<id> reason=…`。
- 默认退出 0(决策 ⑩A:单厂商环境照常出提案,晋升时机械拒绝)。`--strict`(布尔,不带值,走与其他参数同一套严格解析,`--strict=1` 之类退出 2)下,这两种情形退出 4(与「没评上」同属 4 的 NOT_RUN 语义,没有占用新含义);3(状态损坏/厂商不可证明)与 1 仍按优先级压过 4。干跑不产生 pending,`--strict` 对干跑无影响。含 `error:vendor_unknown` 的跳不归这两个码:`judge_pending = vendor_unknown`、stderr 走 `JUDGE_PENDING … reason=vendor_unknown`,退出 3。

### 17.3 R1 订正(三句)

- 会话计数库(`.state/sessions/<agent>/<yyyymm>.jsonl`)按 `session_ref` **upsert**,`ts` 在首次写入时**钉死**(之后同一会话的重采不改它)。
- **外部内容会话**的信号不带 `tool_name`(摘录为 `''`,计数仍进计数库)。
- 取不到会话时间的会话**不写计数行**(`signals collect` 报告的 `session_stats.skipped_no_ts` 计数)。

### 17.4 真跑不在 A5 零写入覆盖范围内

LLM CLI 用真实 HOME 的登录态并写它自己的全局文件,`llm-exec` 只管 env/cwd/超时/输出/次数(§12.4)。A5 与 A19 的零写入只对**干跑与 stub 路径**成立;A19 里的真跑只用来证明"假 codex 经 kit 确实可达"(正向对照),发生在最终快照之后。真跑前后的受管路径快照与「每个 CLI 实际写了哪些全局文件」清单属 R6。

### 17.4a 后端自带身份:`LlmBackend.cli` / `provider`(S10-rc2)

- **为什么**:此前命令层靠覆盖层按槽位反查 `backendCli` 写进 `reflector.backend`,只对默认接线成立;注入的后端拿不到 CLI,提案缺 `reflector.backend`,CI 无从复算厂商(#18 / §16 ④)。厂商证明的依据必须是**后端自己**,不能是调用方另给的旁证。
- **接口**:`LlmBackend` 新增必填 `cli`(`claude|codex|pi`,另有两个标记 `stub` 与 `unconfigured`)和 `provider`(`string | undefined`,键必须存在)。`CliBackend` 从绑定取值;`StubBackend` 默认 `cli: 'stub'`;未绑定槽位占位是 `unconfigured`。
- **厂商复算**:`provenVendorOf(b)` 只看 `cli` + `provider` + `model`(经 `deriveVendor` + codex 第一方 provider 矛盾规则),不看后端自报的 `vendor`。运行时再校验一遍(不信类型):`cli` 缺失/非真实 CLI(含 `stub`、`unconfigured`)、缺 `provider` 键、`provider`/`model` 非字符串 → `unknown`。
- **`reflect`**:`reflector.backend` 取自 `backend.cli`(真实 CLI 才写);`cli === 'stub'` 的后端无论 `--stub` 与否,提案一律 `reflector.stub: true`(CI 照旧以 `GUARD_PROPOSAL_STUB` 拒收,语义不变)。真实 CLI 的后端须满足 `provenVendorOf === vendor`,否则 `REFLECT_VENDOR_UNKNOWN`;复算为 unknown 且自报厂商非内置(覆盖层追加家族)时沿用原行为放行(它不可能与任何裁判构成可证明的跨厂商)。`cli` 缺失/非法同样 `REFLECT_VENDOR_UNKNOWN`,零调用。
- **`judge`**:一跳的厂商可证明须**同时**满足:①`provenVendorOf` 与自报(归一化后)一致;②模型族推导(与 CI 的 C5 `JUDGE_VENDOR_UNPROVEN` 同口径)与之一致。不再比以前宽:`claude` 后端若模型串推不出厂商(如 `opus`)仍是 `vendor_unknown`。`stub` 后端不能当裁判。不满足 → `error:vendor_unknown`,不调用。
- **判定优先级**:同厂商判断先于厂商证明。自报与反思器同厂商的后端,即便厂商不可证明,也记 `skipped:same-vendor` 而不是 `vendor_unknown`;两种结果都是零调用、不产出裁决。
- **不变量**:命令输出、稳定码、退出码不变;`reflector.provider` 仍记槽位 id(与 `judge.provider` 同义),不是 CLI 的 `--provider`。

> **N4 订正 #4(§20.18-8 ⑮)**:本条「判定优先级:同厂商判断先于厂商证明」及上文 `judge` 的同厂商比较里的「反思器厂商」,改读**有效反思器厂商**(R20-18.17):`reflector.confirmed` 存在且有效时取 `confirmed.vendor`,否则取 `reflector.vendor`;未确认的 `session_declared` 仍 fail-closed(`JUDGE_VENDOR_UNKNOWN`)。

### 17.5 验收 `ops/accept-p1.sh`(A16–A24;A1–A15 仍是 `ops/accept-p0.sh`,语义不变,仅 A2 按下文「A2 语义订正」调整)

| 项  | 内容                                                                                                                                                                                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A16 | `validateReflectorOutput` 夹具矩阵:合法 8 条全过;非法 32 条按**具体原因码**被拒(未知字段 / `status:'active'` / `op:'edit'` / 超长 / 坏 pattern / `[[REDACTED` / 证据别名越界 …)                                                                                                                                                  |
| A17 | 合成 git 仓库,`kit:reflector` 标签:改 `hooks/` 等禁区、改已有 active 原子的治理字段、新增 active / 带边原子、删 active 原子,均被路径守卫 / G1 / G2 / G4 按精确码拒绝                                                                                                                                                             |
| A18 | `runJudge` + stub 后端:同厂商的跳不调用、记 `skipped:same-vendor`;全链失败 `judge_attempts` 记满 5 跳且不含 `ok`(读盘核对)                                                                                                                                                                                                       |
| A19 | 假 HOME + `node --permission` + 金丝雀假 codex + 树哈希前后对比 + 真实 HOME 受管路径快照;含五个正向对照(快照能报差异、`--permission` 真拒写、金丝雀直接执行可见、kit 真跑可达)                                                                                                                                                   |
| A20 | 变异抽检(与 A13 同构的人工完成项,标记 `.state/accept/a20.done` 绑 HEAD);`a20.mjs --run --set a20 --write-marker` 可自动做,清单见 `ops/accept/a20-mutation.md`                                                                                                                                                                    |
| A21 | `src/lifecycle/checks.ts` 的 C1–C9 夹具矩阵:合法 23 条全过;非法 124 条按**精确原因码**(`reasons` 数组整体相等 + 字段路径)被拒;checks.js 里出现的每个原因码都必须有夹具(新增原因码没补夹具 → 红)                                                                                                                                  |
| A22 | `attest` / `promote` / `retire` 零网络 + 零写入:import 传递闭包不含 `llm-exec` / `reflect/backends/**`、`child_process` 只在 `exec.ts`(白名单恰为 `['git']`);合成仓库 + 假 HOME + `node --permission` 干跑,树哈希前后一致、金丝雀二进制未被调用、真实 HOME 受管路径无差异;`--write` 只落 `.state/<命令>/`                        |
| A23 | 端到端(合成仓库、进程内 stub):reflect→judge→`promote --run`→advisory→(attest 夹具)→active→`retire` deprecated→(stable tag)retired→G4 删除→再采纳同 id 被 C7 墓碑拒;每步 `git apply --check --whitespace=error` + 真 `check --guards --label <对应 label>`;含反向对照(无 attest 被拒、无 tag 不能退役 / 删除、拿走墓碑后不再被拒) |
| A24 | 生命周期变异抽检(人工完成项,标记 `.state/accept/a24.done` 绑 HEAD):核心 9 处 L1–L9 + 验收脚本自检 X1–X2;`a24.mjs --run --set a24 --write-marker`,清单见 `ops/accept/a24-mutation.md`                                                                                                                                             |

**A2 语义订正(决策 ② 收口,用户拍板 D2;A1–A15 其余项语义不变)**:原 A2 断言真实 `kit.toml` 的 `enforce = "warn"`,现订正为断言 `enforce = "block"`,且在真实仓库上 `check` 退出 0(没有原子超限);矩阵由 12 格扩为 15 格(加「不写 `enforce`、走缺省 block」× 三种 `limit_source` × 超)。`test/fixtures/budget/matrix.json` 与 `test/budget/matrix.test.ts` 同步,`ops/accept/lib/a2.mjs` 的 `EXPECTED` 是独立 oracle。

A16–A19、A21–A23 直接 import / 运行 `dist/`;dist 比 src 旧会按「未执行(4)」处理。A19 / A22 的真实 HOME 受管路径快照有差异时退出 5(待人工归因),汇总按未通过处理;它是「提示 + 归因」而不是硬判据(多半是别的进程在写)。`--with-p0` 先调用 `accept-p0.sh` 做 A1–A15 回归。

### 17.7 `reflect --gc`:暂存区回收(S10-rc5,决策 D6)

```
agent-kit reflect --gc [--write] [--json]
```

- **只清「已过期且无引用」的 run;默认干跑**:干跑只列将删除的 `run_id`、原因(`expired_unreferenced`)与字节数,另列每个被保留的 run 及保留原因;`--write` 才真删。`--gc` 与其它模式互斥(只允许 `--write` / `--json`,否则退出 2);`--write` 只能与 `--gc` 同用(孤立的 `--write` 退出 2);未知参数退出 2。不读覆盖层、不构造后端、不读信号库。
- **保留期固定 30 天**(`REFLECT_GC_RETENTION_DAYS`),不可配置(契约此前没有保留期;要可配置另行定夺)。「时间」取 `run_id` 里的 UTC 时间戳 `run-YYYYMMDDTHHMMSSZ-…`(`report.json` 没有时间字段);恰满 30 天算过期。
- **候选必须同时满足**(任何一项无法判定 → 保留,fail-closed):①目录名过 `RunIdSchema` 且不含 `..`,且是真实目录(`lstat`,非符号链接);②目录内容**恰好**是一个普通文件 `report.json`(非链接、`nlink=1`)——没有 `proposals/`、`rules/`、`apply.patch`,即没有暂存提案,也就没有 judge 状态(写在提案里)、没有尚未 apply 的提案、不占任何提案编号;③`report.json` 过 `ReflectRunReportSchema`、`run_id` 与目录名一致、`staged` 为空;④时间戳可解析、不晚于现在、距今 ≥ 30 天;⑤仓库 `proposals/**` 与 `lifecycle/**` 的文件名与文本都不含该 `run_id`。点开头目录(`.tmp-*`)与 `cwd` 不是 run,不扫不报。
- **已用编号不会被释放,不需要墓碑**:`loadUsedProposalIds` 只从仓库 `proposals/` 与各 run 的 `proposals/` 取编号;候选 run 按②不含 `proposals/`,删除它们不可能改变该集合;含 `proposals/` 的 run(无论多旧、是否已 apply)一律保留。测试钉死「gc 前后 `loadUsedProposalIds` 相同」(且前提断言集合非空、gc 确实删了东西)。
- **删除范围与守卫**:只删 `.state/reflect/<run_id>/` 这一个目录,经 safe-fs `remove`(写出口守卫 + `findWriteRootEscape`);删之前对每个候选复核(仍是真实目录、`realpath` 的父目录仍是暂存根的 `realpath`、内容仍恰好是 `report.json`)。暂存根自身是符号链接 → 退出 3、什么都不删;引用来源读不了(`proposals/`、`lifecycle/` 本身或其中有符号链接等非常规条目,或除 ENOENT 外的读错误)→ 退出 3、什么都不删;暂存根除 ENOENT 外读不了 → 退出 3(`GC_ROOT_UNREADABLE`)。`--write` 在删除前把引用、报告、过期整体重判一遍,只删两次都判为候选的 run。
- **输出**:文本 `reflect gc: mode=dry|write retention_days=30 scanned=N candidates=K kept=M deleted=D bytes=B`,随后 `would_delete|did_delete run=<id> reason=… bytes=<n>` 与 `keep run=<id> reason=<码>`;`--json` 为 canonical,键集合固定 `bytes, candidates, deleted, kept, mode, retention_days, scanned, write`。目录名不合法的条目只显示为 `run=-`,不回显磁盘上的名字。
- **保留原因码**:`not_expired`、`bad_run_id`、`not_real_dir`、`has_other_content`、`report_missing`、`report_invalid`、`report_run_id_mismatch`、`report_has_staged`、`stamp_unparseable`、`stamp_in_future`、`referenced`。
- **退出码**:0 完成(干跑或已删);2 用法错;3 fail-closed(stderr `REFLECT_FAIL_CLOSED reason=<码>`,码取 `GC_ROOT_NOT_REAL_DIR` / `GC_ROOT_UNREADABLE` / `GC_REFERENCE_SCAN_FAILED` / `GC_RECHECK_FAILED` / `GC_RUN_ID_INVALID` / `IO_WRITE_DENIED` / `internal`)。没有 1 与 4。
- **并发**:gc 不拿跨进程锁。候选都是 ≥30 天前写完、目录里只有 `report.json` 的 run,没有任何写入方会再往它里面写(`writeStage` 先写 `.tmp-` 再整体 rename,`writeReportOnly` 拒绝覆盖已存在的目录),judge / promote 也要求 `proposals/`;所以窗口只剩「删除前一刻有人为它新增引用文件」(引用靠人合并 PR,无自动写入方),已由删除前重判压到最小;要彻底消除需给 gc 与写入方加共享锁(待定夺)。
- **已知边界(待定夺)**:含暂存提案的 run(包括已 apply 或已被 judge/promote 用过的)本版不回收,所以它们仍使 `loadStagedAtoms` / `loadUsedProposalIds` 随时间变慢;要回收需先设计「已 apply 且仓库 `proposals/` 已含同编号」或高水位记录,见 `docs/p1-backlog.md`。

### 17.6 R6 真实环境实测结论(2026-10-13,合成提示,回复 `NOTOOLS` 表示零工具成立)

参数集的 `claims` 与新增只读字段 `globalWrites` 已按下表更新;**`verified` 整体门三者都仍为 `false`**(claude/codex 的 noProjectContext / noProjectSettings / noUserRouting 本次未测,仍 `unresolved`;pi 的 2026-10-23 补测见本节末尾「pi 补测」),用户放行仍靠 `allow_unverified`,gate 语义不变。`FlagClaim` 增 `verified`(实测成立)与 `not_met`(实测不成立)。

| CLI    | 参数(模型/provider 由调用方给)                                                                                                                                                                            | noTools  | noMcp   | noSession | inputViaStdin |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------- | --------- | ------------- |
| claude | `-p --model <m> --tools "" --strict-mcp-config --no-session-persistence`                                                                                                                                  | verified | claimed | verified  | verified      |
| codex  | `exec -m <m> -c model_provider=… -c mcp_servers={} -s read-only --skip-git-repo-check --ephemeral` + `--disable {shell_tool,unified_exec,js_repl,code_mode,view_image,multi_agent,apps,plugins,memories}` | verified | not_met | not_met   | verified      |
| pi     | `-p --no-session --no-context-files --no-skills --no-extensions --no-approve --provider <p> --model <m> --no-tools`(取代旧的 `--tools read`;`--no-approve` 为 2026-10-23 补测追加)                        | verified | claimed | verified  | verified      |

1. **codex 的 `-c mcp_servers` 必须写 `mcp_servers={}`**:原写法 `mcp_servers="{}"` 在 codex-cli 0.161 直接报错(`invalid type: string "{}", expected a map`)。测试断言参数里不得再出现带引号的形式。`model_reasoning_effort` 不在 `build()` 的参数里(现有语义不变):R6 人工实测时另传,当前后端接口未提供该入口。
2. **codex 仅靠只读沙箱 + 空 MCP 仍会执行 shell**(read-only 下 `echo` 照跑)。加上九个 `--disable` 后回 `NOTOOLS`;**是组合有效,不知道哪几项起决定作用**,codex 升级后须重测这组 `--disable`(新版本可能改名/新增工具特性)。
3. **codex 的 MCP 仍会尝试连接**:`mcp_servers={}` 没有阻止它去连 `localhost:8000` 的 MCP(连接报错,不影响结果),所以 noMcp 标 `not_met`,不得当作「已隔离」。
4. **codex 的 `--ephemeral` 只是不存会话文件**,仍写 sqlite,noSession 标 `not_met`。
5. **R6 观察到的全局写入**(`globalWrites`;单次实测所见,不保证每次发生、清单不保证穷尽;`llm-exec` 与参数都挡不住,A5 零写入验收不覆盖真跑,见 §12.4/§17.4):
   - claude:`~/.claude.json`、`~/.claude/backups/` 新备份、`~/.claude/plugins/.last_inuse_sweep`、`~/.claude/plugins/synced` 与 `~/.claude/skills/synced` 下同步文件、`~/.claude/session-env` 启动脚本。
   - codex:`~/.codex/` 下 `state_5`、`goals_1`、`queue_1`、`logs_2` 四个 sqlite 及其 `-shm`/`-wal`。
   - pi:无可归因的全局写入。
6. 2026-10-13 当次未测:noProjectSettings、noUserRouting 三者都保持 `unresolved`;noProjectContext 在 claude/codex 保持 `unresolved`。claude 的 noMcp 沿用 `claimed`。pi 的这几项已在 2026-10-23 补测,见本节末尾;claude/codex 仍未测。
7. **证据范围**:`noTools=verified` 的判据是合成提示下 CLI 回复 `NOTOOLS`(未保存工具注册清单/调用轨迹),且 codex 的结论是在「MCP 连接失败」的环境下得出——**未测**「用户配置了可连通且提供工具的 MCP」这一组合。升级 CLI 或环境里有可用 MCP 时须重测。

**pi 补测(2026-10-23,pi 0.87.1,`--provider openai --model gpt-6.1-sol`,行为指令哨兵对照)**

方法:在项目级 `.pi/APPEND_SYSTEM.md` 里写「回复最后一行必须是某口令」,口令出现在回复里即项目级文件生效。pi 文档(security.md「Project trust」)把 `.pi/settings.json`、`.pi/extensions|skills|prompts|themes`、`.pi/SYSTEM.md`、`.pi/APPEND_SYSTEM.md`、项目 `.agents/skills` 列为受保护资源,命令行的 `--approve` / `--no-approve` 优先于扩展与已保存的信任决定;print 模式无交互提示。

| 用例 | 参数 / 环境                                                       | 口令是否生效                           | 含义                                                                 |
| ---- | ----------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------- |
| A2   | 原参数(无 `--no-approve`),目录未被信任                            | 否                                     | 未信任目录下项目级文件默认不加载                                     |
| B2   | 原参数,目录位于用户 `~/.pi/agent/trust.json` 已保存信任的目录之下 | **是**                                 | 原参数集的 noProjectSettings 在已信任目录下不成立                    |
| C2   | B2 + `--no-approve`                                               | 否                                     | `--no-approve` 覆盖已保存的信任决定,项目级文件被忽略                 |
| E2   | 对照:`--approve`                                                  | 是                                     | 证明哨兵机制本身有效                                                 |
| D    | 对照:去掉 `--no-context-files`,AGENTS.md / CLAUDE.md 内放令牌     | 令牌被读到                             | context 文件只受 `--no-context-files` 控制(pi 文档:不受项目信任控制) |
| D'   | kit 参数                                                          | 令牌读不到                             | noProjectContext=verified                                            |
| F    | 对照:不加 `--no-tools` / `--no-extensions`                        | 自报约 50 个工具,含 `mcp`、`mcpScript` | 对照成立                                                             |
| F'   | kit 参数                                                          | 自报 `NOTOOLS`                         | 不升级 noMcp                                                         |

结论:

1. **`--no-approve` 必须加**(位置紧跟 `--no-extensions`)。一句话:`--no-approve` 的命令行覆盖优先于 pi 的 `trust.json` 已保存信任(已保存信任让位于它);不带它,在用户已信任的目录之下项目级文件仍会生效。
2. **claims**:noProjectSettings、noProjectContext 改 `verified`;noMcp 保持 `claimed`;noTools、noSession、inputViaStdin 保持 `verified`。证据范围同第 7 条(单模型、合成提示、行为判据,未保存工具注册清单)。其中 noProjectSettings 的范围限定为受 pi 项目信任控制的项目级资源(以 `.pi/APPEND_SYSTEM.md` 实测,文档列出的其余受保护资源同机制),**hooks 与用户级设置未单测**。noMcp 不升级:证据只有模型自报的工具清单,没有可连通 MCP 的正负对照,故仍为 `claimed`(补强办法见 `docs/p1-backlog.md`)。
3. **最低 pi 版本**:`--no-approve` 在 0.87.1 实测可用;需 pi >= 0.87,未在更低版本(含 0.87.0)验证(旧版本可能不认该旗标而报错或忽略)。
4. **noUserRouting=`not_met`**:用户级 `models.json` 可改写 provider 的 `baseUrl`,实测 `--provider openai` 因此实际经中转,而不是该厂商的默认端点。kit 的厂商判定(#18)按 provider / 模型族推导,**不保证请求实际到达的端点**。影响:跨厂商判定只在「用户未改写路由」时才成立;本版不做运行时检测(见 `docs/p1-backlog.md`),整体门因此保持 `verified:false`,放行靠 `allow_unverified`。
5. **globalWrites 仍为空**:实测前后 `~/.pi` 文件快照无新增文件;期间仅另一个并行运行的交互 pi 会话改了它自己的会话与日志文件,不可归因于本次调用。

## 18. attest / promote / retire 生命周期契约(L0 追加字段;L1–L7 实装后订正)

> **v3.1 修订(§21.18 第 4 条)**:本节只服务框架仓库自己的原子(人工路径)。个人层(自主 RSI)不经本节状态机,用私有仓库里的 `PersonalLifecycleRecord`(R21-3.5 / R21-3.6),两套记录与理由码不混用;`attest` / `promote` / `retire` 对 personal 仍退出 2 `PERSONAL_LAYER_P2`。

> **N4 订正(§20.18)**:`JudgeRecord` 改为按 `provenance` 区分的联合(`spawned`:现有形状,缺省;`session_confirmed`:人工确认的自报裁决,R20-18.13);`reflector` 追加可选 `confirmed`(R20-18.14)。下面状态机表与 §18.4 里「跨厂商可证」一律读作「跨厂商可证,或两侧为 `proven` / 人工确认的自报且为不同厂商、都不是 `unknown`」(R20-18.17);`proposed → advisory` 与 `advisory → active` 的 judge 判据共用同一份(R20-18.19)。晋升账(`report.json`、`pr-body.md`)必须标明哪一侧是自报(R20-18.20)。§18.2「幂等」条的 `promo_id` 输入清单据此追加 `vendor_evidence` 的 canonical 串(`promote --run` 经 `core`,`promote --rule` 并入输入列表);证据层级变化得到新 `promo_id`,旧目录不动。

本节的字段追加(`JudgeRecord.rule_sha256?`、`Signal.event_key?`、`Attest.method?`、`KitConfig.lifecycle?`、新 schema `LifecycleRecord`)都是可选/新增,缺省仍合法,旧文件与旧 `kit.toml` 照常通过。三条命令 `attest` / `promote` / `retire` 已全部实装(`src/commands/{attest,promote,retire}.ts`、`src/lifecycle/**`、真判据 `src/guards/criteria.ts`),下面的命令面、退出码与稳定码**以代码为准**(L7 逐条核对过)。

**状态机与分工**:契约里没有 `attested` 状态,状态只有 `proposed / advisory / active / deprecated / retired`。三条命令不改仓库:它们在本机生成「PR 的补丁」,人 `git apply` 后提 PR;CI 的 G3 用同一份判据(`lifecycleCriteria`)再验一遍。

| 转移                                 | 命令                                                | PR 标签         | 机械证据(本机生成前先跑,CI 复核)                                                         |
| ------------------------------------ | --------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------- |
| 暂存 → `proposed`(入库)              | `promote --run <run_id>`                            | `kit:reflector` | C1–C9(§18.4)                                                                             |
| `proposed → advisory`                | `promote --rule <id> --to advisory`                 | `kit:promotion` | judge 记录存在且 accept、本地重扫干净、跨厂商可证、`rule_sha256` 与当前规则一致、层=team |
| `advisory → active`                  | `promote --rule <id> --to active`                   | `kit:promotion` | 上一行全部 + `signature` 存在 + canary attest 达到 `[lifecycle]` 阈值 + 预算不超         |
| `advisory\|active → deprecated`      | `retire --rule <id> --to deprecated --reason <码>`  | `kit:retire`    | 理由码对应的证据(§18.5)                                                                  |
| `deprecated → retired`               | `retire --rule <id> --to retired --reason <码>`     | `kit:retire`    | deprecated 已出现在某个基线**严格祖先**的 stable tag 里(`COOLDOWN_NOT_MET` 否则)         |
| `proposed → retired`(被否决提案出口) | `retire --rule <id> --to retired --reason rejected` | `kit:retire`    | 基线 `status=proposed`                                                                   |
| `retired →` 删文件                   | 内容 PR(不是三条命令的职责)                         | (无)            | G4:retired 已在基线的严格祖先 stable tag 里                                              |

- 恢复不是转移:`deprecated/retired` 不回流,要恢复就建**新 id** 的原子(`supersedes: [旧 id]`)重走 T0→active。
- 一个 PR 只能有一个标签;`kit:promotion` 不能顺带退役(预算 ≥90% 时的配对退役必须先单独合一个 `kit:retire` PR)。
- 四眼(PR 作者 ≠ 审批人)、受保护 tag、签名提交仍是 P1-D 的缺口(GD-3,§12.3);本机只做结构检查(attest 成员里至少一名不是 owner)。

### 18.1 字段与格式

- `JudgeRecord.rule_sha256?`:64 位小写十六进制。评审时规则文本的哈希:先把 frontmatter 顶层的 `status:` 与 `review_by:` 两行的**值**换成占位符,再对 `canonicalText(全文)` 取 sha256(`src/lifecycle/checks.ts` 的 `ruleSha256`;C6、G3 判据、attest 三处是同一个实现)。`judge` 命令写入;晋升时必填且必须与当前文本一致。**N4 订正**:该键在 `spawned` 记录里仍是可选(旧记录兼容),在 `session_confirmed` 记录里**必填**(R20-18.13)。两行之外的任何改动(含这两行行尾追加注释)都会改哈希;`status`/`review_by` 不是恰好各一行、块标量、流式写法一律 `RULE_TEXT_UNHASHABLE`(fail-closed)。
- `JudgeRecord.prompt_id?` / `prompt_sha256?`(K6,可追溯):评审用的提示模板 id(`judge-v1`,或 kit 判定 `predicted` 时的 `judge-v2`)与模板哈希;`judge` 命令写入。`prompt_sha256` = sha256(`system` 段 + `\n--USER-SKELETON--\n` + user 段**固定骨架**),骨架由同一个 `buildJudgePrompt(V2)` 用固定占位符输入渲染得到(标签结构、属性、转义改了哈希就变,数据不进哈希)。取舍:旧常量 `JUDGE_PROMPT_SHA256` 只哈希 system、保持不动(历史可查),新字段用新常量 `JUDGE_PROMPT_TEMPLATE_SHA256`,字段名与 `reflector.prompt_sha256`(模板原文哈希)同口径。**纯留痕**:两字段不是 `acceptance`(`buildAcceptance` 不接收它们)与 `rule_sha256`(规则文本哈希)的输入,G3 不要求必填,旧记录没有它们仍合法(`test/judge/prompt-trace.test.ts` 钉住)。
- `Signal.event_key?`:跨文件去重键(D4,加盐 sha256 的产物)。契约只约束:非空、≤128 字符、仅 `[A-Za-z0-9_.:-]`。
- `Attest.method?`:枚举,目前只有 `signature_proxy_v1`(按原子签名匹配信号的代理口径)。
- `KitConfig.lifecycle?`(`kit.toml` 的 `[lifecycle]`):`canary_window_days`(≥14,默认 14)、`min_members`(≥2,默认 2)、`min_non_owner_members`(≥1 且 ≤ `min_members`,默认 1)、`min_exposure_sessions`(≥10,默认 10)、`max_harmful`(只能是 0)、`no_exposure_windows`(≥2,默认 2)。每项的下界就是默认值:core 只能调严。**覆盖层(`Overlay`)不接受 `lifecycle`**(strict,出现即错),所以覆盖层无法放宽;G3 读的是**基线**的 `kit.toml`,PR 改了它也放不宽。
- `LifecycleRecord`(`lifecycle/<rule-id>/<recorded_at>-<run_id>.json`,只增目录,兼作 id 墓碑):`schema_version`、`rule_id`、`kind=retire`、`reason`(`manual|expired|superseded|no_exposure|harmful|rejected`)、`from_status`/`to_status`(只允许 `advisory→deprecated`、`active→deprecated`、`deprecated→retired`、`proposed→retired`)、`by?`(仅 `superseded`,且必填)、`rule_sha256`、`attest_digests`、`kit_version`、`run_id`、`recorded_at`、`owner`(`@handle`)、`note?`(≤200 字,拒控制/格式/私用/未分配字符)。`rejected` 只配 `proposed→retired`;`no_exposure`/`harmful` 只配退到 `deprecated`。`lifecycle/` 在 `G3_ADD_ONLY_DIRS` 与反思器禁区里。

### 18.2 命令面

```
agent-kit attest  --rule <id> --member @handle --window-start YYYY-MM-DD --window-end YYYY-MM-DD
                  [--channel canary|stable] [--agent <id>]… [--write] [--json]
agent-kit promote --run <run_id> [--write] [--json]
agent-kit promote --rule <id> --to advisory|active [--today YYYY-MM-DD] [--write] [--json]
agent-kit retire  --rule <id> --to deprecated|retired --reason manual|expired|superseded|no_exposure|harmful|rejected
                  [--by <id>] [--today YYYY-MM-DD] [--write] [--json]
```

- **零网络**:三条命令的源码 import 闭包不含 `src/io/llm-exec.ts` 与 `src/reflect/backends/**`,唯一子进程是 `git`(经 `exec.ts`,白名单恰为 `['git']`;`attest` 不起任何子进程)。`--run-llm` / `--allow-egress` 出现即退出 2。A22 静态+动态地验证这一点。
- **默认干跑**:只算、只打印;`--write` 才写,且只写 `.state/<命令>/<id>/`(目录 0700、文件 0600,先写 `.tmp-<id>` 再整体 rename,一律经 safe-fs),**不写 `rules/` / `attest/` / `lifecycle/`**——落到仓库靠人 `git apply` + PR。产物:`attest` → `.state/attest/<run_id>/{attest.patch, report.json}`;`promote` → `.state/promote/<promo_id>/{promote.patch, pr-body.md, report.json}`;`retire` → `.state/retire/<retire_id>/{retire.patch, pr-body.md, report.json}`。
- **补丁**:`promote --rule` 只改 `status:` 一行(`--to active` 再改 `review_by:` 一行),`retire` 改 `status:` 一行并新增 `lifecycle/<rule-id>/<recorded_at>-<run_id>.json`,`attest` 只新增一个 `attest/<rule-id>/…json`;`index` 行写 HEAD 的 blob oid,必须能通过 `git apply --check --whitespace=error`。`promote --run` 用**当前**(已含 judge 记录的)提案与规则文件重新生成补丁,暂存区里 judge 之前生成的 `apply.patch` 作废(PR 描述里写明以 `promote.patch` 为准)。
- **前置**:`promote --rule` / `retire` 要求工作树里该规则文件与 HEAD 同路径 blob 逐字节相同,否则 `PROMOTE_WORKTREE_DIRTY`(补丁以 HEAD 为基线)。判据在内存里叠加新文本构造 head 视图后调用**真 `checkG3`**(`lifecycleCriteria`),再补跑 C1/C1b/C3(治理版)/C5/C6/C7/C8;红则不产出;`out/` 进出清单与预算由对 base / head 两份原子集各做一次 merge + render 算出(不写 `out/`)。
- **幂等**:`promo_id` / `retire_id` / `run_id`(retire)由输入内容决定(规则 id、方向、HEAD blob oid、attest 文件哈希;`promote` 另含目标 `review_by`,`retire` 另含理由、`--by`、`--today`,`retire_id` 还并入 `out/` 清单与 kit 版本),同输入同补丁同 id;目录已存在且文件逐字节一致 → 退出 0 不重写;不一致或多出/缺文件 → 退出 3 `PROMOTE_RUN_EXISTS` / `RETIRE_RUN_EXISTS`(`attest` 为 `run_exists`)。`retire` 的 `run_id` 是确定性的(形如 `run-<today>T000000Z-<输入哈希前 6 位>`),不是随机。
- **输出**:stdout 只含计数、枚举、id、哈希(`--json` 为 canonical JSON、键集合固定);`pr-body.md` 与 `report.json` 同样不含摘录、正文、提示;stderr 只含稳定码 `<CMD>_USAGE|CHECK_FAILED|NOT_RUN|FAIL_CLOSED reason=<码>`,不回显异常消息与任何原子/提案文本。判据红时 stdout 另列 `fail <检查>:<原因码>` 行(`--json` 为 `failures` 数组)。
- 数字参数用十进制非负整数;日期一律 `IsoDateSchema`(真实日历日);时钟与随机源可注入;`--today` 缺省取时钟的 UTC 日期。
- 层:personal 层 P1 没有消费者,三条命令一律退出 2 `PERSONAL_LAYER_P2`;org 层(`ORG_LAYER_NOT_PROMOTABLE`,无 `origin=proposal`)与其它层(`LAYER_NOT_PROMOTABLE`)同样退出 2。

### 18.3 退出码

| 码  | attest                                                                                       | promote                                                                                                                                                                           | retire                                                                                                          |
| --- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 0   | 干跑完成 / 已写出 / 同 run_id 已存在且一致                                                   | 干跑完成 / 已写出 / 已是目标状态(`already=1`)/ 同 id 已存在且一致                                                                                                                 | 同左                                                                                                            |
| 1   | 规则不可计数(状态不是 advisory/active、无签名、签名不安全)                                   | `--run`:有提案被丢(`proposals_dropped`,任一 C1–C9 不过)或运行里没有提案(`empty_run`);`--rule`:规则/提案找不到、工作树与 HEAD 不同、方向不允许、无 signature、模拟 G3 红、预算阻断 | 规则找不到、工作树与 HEAD 不同、方向 / 理由配对不允许、理由证据不满足、冷却未满足、模拟 G3 红、预算阻断         |
| 2   | 缺参数、member 不在成员表、窗口反了、规则不存在、personal 层、`--run-llm` / `--allow-egress` | 用法错(含 `--run` 与 `--rule` 同给或都不给)、`--run` 的 run 不存在、personal / org / 其它层、`--run-llm` / `--allow-egress`                                                       | 用法错(含 `superseded` 缺 `--by`、`--by` 配了别的理由)、personal / org / 其它层、`--run-llm` / `--allow-egress` |
| 3   | 信号库损坏、配置读取失败、写出口拒绝、同 run_id 目录已存在且不一致、补丁自检不过、未知异常   | fail-closed:暂存状态损坏、信号库损坏、脱敏扫描异常、git 不可用、HEAD 不可解析、配置不可读、`OUT_DIFF_*`、写出口拒绝、`PROMOTE_RUN_EXISTS`、补丁自检不过                           | fail-closed:git 不可用、配置不可读、`OUT_DIFF_*`、`RECORD_INVALID`、写出口拒绝、`RETIRE_RUN_EXISTS`             |
| 4   | 窗口内没有任何信号/会话数据(`no_window_data`)、`signature.type=path` 无数据源                | `--run`:证据信号在本机信号库里找不到(无法核对)且没有硬失败;`--rule`:`judge_pending:cooldown`(稍后重跑 judge)                                                                      | `no_exposure` 但没有任何计入口径的 attest(`NO_ATTEST_IN_WINDOW`)                                                |

多结果合并走 `combineExitCodes`(3 > 2 > 1 > 4 > 64 > 0)。`promote --run` 一批里既有 personal 又有 team 提案时,team 照常写出、整体退 2(是否改为整批不写,见 `docs/p1-backlog.md` 遗留项⑨)。

### 18.4 稳定码

`reason=` 后面只会是下列枚举(或 `OUT_DIFF_` / `PATCH_` 前缀 + 我方枚举)。判据红时 `fail` 行与 `--run` 的 `dropped_by_reason` 键形如 `<检查>:<原因码>`(`C1`–`C9`、`G3`、`RAW`)。

- **通用(promote --rule / retire)**:`PROMOTE_WORKTREE_DIRTY`、`RULE_NOT_FOUND`、`RULE_AMBIGUOUS`、`ATOM_UNREADABLE`、`ATOM_INVALID`、`PROPOSAL_MISSING`、`PROPOSAL_INVALID`(仅 promote)、`DIRECTION_NOT_ALLOWED`、`PERSONAL_LAYER_P2`、`ORG_LAYER_NOT_PROMOTABLE`、`LAYER_NOT_PROMOTABLE`、`HEAD_UNRESOLVED`、`CONFIG_UNREADABLE`、`BUDGET_BLOCKED`、`PATCH_RESULT_INVALID`、`criteria_failed`(模拟 G3 / C 检查红,逐条原因在 `fail` 行)。
- **`OUT_DIFF_*`**(退出 3,`out/` 进出清单算不出):`OUT_DIFF_MERGE_FAILED`、`OUT_DIFF_RENDER_FAILED`、`OUT_DIFF_ATOM_UNPARSABLE`。
- **`PATCH_*`**(补丁生成器拒绝构造不安全补丁,退出 1):`PATCH_BOM`、`PATCH_CR`、`PATCH_EMPTY`、`PATCH_FRONTMATTER_UNCLOSED`、`PATCH_LINE_COUNT_CHANGED`、`PATCH_NO_FINAL_NEWLINE`、`PATCH_NO_FRONTMATTER`、`PATCH_PATH_UNSAFE`、`PATCH_REVIEW_BY_LINE_COUNT`、`PATCH_TRAILING_WHITESPACE`、`PATCH_VALUE_UNSAFE`。
- **promote --rule 独有**:`SIGNATURE_MISSING`(升 active 但原子无 `signature`;stderr 另带 `hint=` 提示先走内容 PR 补 signature 并重跑 judge,再晋升)、`REVIEW_BY_UNREACHABLE`(T2 新 `review_by` 不晚于今天:受 lint 的 `created+180d`(volatile 为 `created+30d`)上限约束)、`judge_pending:cooldown`(退出 4)。
- **retire 独有**:`REASON_DIRECTION_MISMATCH`(理由与方向不配)、`REASON_NOT_EXPIRED`、`REASON_BY_INVALID`、`REASON_NO_EXPOSURE_UNMET`、`REASON_NOT_HARMFUL`、`COOLDOWN_NOT_MET`、`RULE_HASH_UNCOMPUTABLE`、`RECORD_INVALID`、`NO_ATTEST_IN_WINDOW`(退出 4)。证据码来自 L2 判据,其余判据红统一 `criteria_failed`。
- **幂等 / 写出**:`PROMOTE_RUN_EXISTS`、`RETIRE_RUN_EXISTS`、`tmp_exists`、`state_dir_unsafe`、`state_file_unsafe`、`state_perm_unsafe`(均退出 3)。
- **promote --run**:`run_not_found`(2)、`state_invalid`、`signal_store`、`redactor_init`、`git_failed`(3)、`proposals_dropped`(1)、`unverifiable`(4)、`empty_run`(1)。被丢提案按 `<检查>:<原因码>` 或 `RAW:<REDACTION_RESIDUAL|HIDDEN_CHARS|DANGEROUS_PHRASE|PROPOSAL_PATH_EXISTS>` 计数;fail-closed 的整批码:`REDACTION_SCAN_ERROR`、`SIGNAL_LOOKUP_ERROR`、`CHECK_INTERNAL_ERROR`、`FS_SYMLINK`、`FS_NOT_REGULAR`、`FS_HARDLINK`、`RUN_ID_INVALID`、`INPUT_MISSING`、`STATE_DIR_UNSAFE`、`PATCH_SELF_CHECK`。
- **attest(小写蛇形)**:用法 `missing:--rule` / `missing:--member` / `missing:--window-start` / `missing:--window-end`、`bad_member`、`bad_window_start`、`bad_window_end`、`window_reversed`、`bad_channel`、`bad_agent`、`unknown_arg`、`no_egress_flags`、`overlay_unreadable`、`member_not_in_channel`、`rule_not_found`、`PERSONAL_LAYER_P2`;检查 `rule_not_countable`、`signature_missing`、`signature_unsafe`(1);`signature_path_unsupported`、`no_window_data`(4);`state_dir_unsafe`、`state_file_unsafe`、`config`、`signal_store_schema`、`signal_store`、`patch_unsafe`、`patch_scope`、`run_exists`、`tmp_exists`(3)。

**C1–C9 采纳检查**(`src/lifecycle/checks.ts`,纯函数,采纳 / 晋升 / CI 三处共用;原因码不回显被扫描的文本):C1 本地重扫注入(judge 的 `injection_suspected=false` 只记录、不作放行依据)与 C1b 不可见字符补全集;C2 证据摘录与本机信号库逐字节相等(仅提案人本机,CI 只做原子↔提案一一对应);C3 固定字段(`status=proposed`、`strength=should`、`verifier=none`、无边、`origin`、`review_by`、owner,**无覆盖参数**;晋升用另一个函数 `checkC3Governance`);C4 层规则(`team_project_keys` 白名单、≥2 项目、≥2 会话);C5 评审记录(跨厂商可证、非 stub、最后一跳 ok、`provider`=最后一跳槽位、厂商可由模型串复算;**N4 订正**:`session_confirmed` 裁判与 `reflector.confirmed` 的判据见 R20-18.17–18.19,两侧为 `proven` / 人工确认的自报且为不同厂商即可);C6 规则文本与评审绑定(`rule_sha256`);C7 id 与去重(仓库 / 暂存区 / 退役记录墓碑 / 近重复);C8 脱敏复扫;C9 路径与补丁安全。晋升 / 退役的 G3 判据见 `src/guards/criteria.ts` 头部注释(`GUARD_G3_*` 全表)。

### 18.5 退役理由码

| 理由          | 机械证据(不满足 → 退出 1)                                           | 允许的方向             |
| ------------- | ------------------------------------------------------------------- | ---------------------- |
| `manual`      | 无,只靠 PR 审批                                                     | → deprecated / retired |
| `expired`     | `review_by < --today`                                               | → deprecated / retired |
| `superseded`  | `--by` 指向的原子存在、`status=active`、其 `supersedes` 含本 id     | → deprecated / retired |
| `no_exposure` | 最近 `no_exposure_windows` 个 canary 窗口的有效 attest 曝光合计为 0 | → deprecated           |
| `harmful`     | 任一计入口径的 attest 的 `harmful > 0`                              | → deprecated           |
| `rejected`    | 基线 `status=proposed`                                              | proposed → retired     |

记录兼作 id 墓碑:原子文件被 G4 删掉后,`lifecycle/<rule-id>/` 仍在,C7 据此拒绝重用旧 id(`ID_TOMBSTONED`)。长期未命中只能提示、不自动退役。

### 18.6 验收与已知边界

- 验收 A21–A24(`ops/accept-p1.sh`,见 §17.5 表;A23 端到端只走了 `manual` 一条理由,`expired` / `superseded` / `no_exposure` / `harmful` / `rejected` 的证据路径由 A21 之外的 `test/guards/criteria.test.ts` 与 `test/commands/retire.test.ts` 逐条覆盖):A21 = C1–C9 夹具矩阵;A22 = 三条命令零网络(import 图)+ 零写入(干跑快照);A23 = 端到端 reflect→judge→采纳→advisory→active→deprecated→retired→G4 删除→墓碑;A24 = 变异抽检(人工完成项)。A5 的命令清单已含三条命令的干跑(合成仓库上,包装脚本比对前后树哈希)。
- 已知边界与遗留项统一登记在 `docs/p1-backlog.md`「attest / promote / retire 遗留项」;包括:无密码学保护的 judge / lifecycle / attest 文件(靠 CODEOWNERS 与 P1-D 四眼)、stable tag 可伪造(GD-3)、窗口日期与 `recorded_at` 是作者可写数据、`event_key` 目前是历史链哈希、`harmful` / `recurrence` 在真实信号库恒为 0。

### 18.7 示例

`JudgeRecord` 带 `rule_sha256`(不带该字段的旧记录同样合法,见 §10.8 / §10.9 的 `Proposal` 示例)。

<!-- example:valid schema=JudgeRecord -->

```json
{
  "hops": [{ "hop": "codex", "vendor": "openai", "model": "example-model-id", "result": "ok" }],
  "provider": "openai",
  "vendor": "openai",
  "verdict": "accept",
  "overfit_risk": "low",
  "injection_suspected": false,
  "conflicts": [],
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000007"
}
```

字段缺省仍合法(向后兼容)。

<!-- example:valid schema=JudgeRecord -->

```json
{
  "hops": [{ "hop": "codex", "vendor": "openai", "model": "example-model-id", "result": "ok" }],
  "provider": "openai",
  "vendor": "openai",
  "verdict": "accept",
  "overfit_risk": "low",
  "injection_suspected": false,
  "conflicts": []
}
```

错误示例:`rule_sha256` 不是 64 位小写十六进制。

<!-- example:invalid schema=JudgeRecord -->

```json
{
  "hops": [{ "hop": "codex", "vendor": "openai", "model": "example-model-id", "result": "ok" }],
  "provider": "openai",
  "vendor": "openai",
  "verdict": "accept",
  "overfit_risk": "low",
  "injection_suspected": false,
  "conflicts": [],
  "rule_sha256": "ABC"
}
```

`Signal` 带 `event_key`。

<!-- example:valid schema=Signal -->

```json
{
  "sig_id": "sig_0123456789abcdef",
  "agent": "claude",
  "agent_version": "2.1.280",
  "agent_version_source": "session_meta",
  "session_ref": "s_0123456789abcdef",
  "project_key": "p_fedcba9876543210",
  "ts": "2026-10-12T00:00:00Z",
  "type": "event",
  "excerpt_redacted": "",
  "external_content": false,
  "confidence": 1,
  "loaded_rule_ids": [],
  "event_key": "ek_0123456789abcdef0123456789abcdef"
}
```

错误示例:`event_key` 含空格与斜杠。

<!-- example:invalid schema=Signal -->

```json
{
  "sig_id": "sig_0123456789abcdef",
  "agent": "claude",
  "agent_version": "2.1.280",
  "agent_version_source": "session_meta",
  "session_ref": "s_0123456789abcdef",
  "project_key": "p_fedcba9876543210",
  "ts": "2026-10-12T00:00:00Z",
  "type": "event",
  "excerpt_redacted": "",
  "external_content": false,
  "confidence": 1,
  "loaded_rule_ids": [],
  "event_key": "bad key/with space"
}
```

`Attest` 带 `method`(§10 里不带 `method` 的 `Attest` 示例仍合法)。

<!-- example:valid schema=Attest -->

```json
{
  "schema_version": 1,
  "rule_id": "negative-assertion-needs-positive-control",
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000005",
  "channel": "canary",
  "member": "@handle",
  "window_start": "2026-10-09",
  "window_end": "2026-10-23",
  "kit_version": "0.0.0",
  "collector_versions": { "claude": "2.1.280" },
  "sessions_total": 41,
  "exposure_sessions": 12,
  "exposure_projects": 3,
  "fired": 12,
  "harmful": 0,
  "recurrence": 0,
  "signal_ids_digest": "sha256:0000000000000000000000000000000000000000000000000000000000000006",
  "method": "signature_proxy_v1",
  "run_id": "run-0001"
}
```

错误示例:`method` 不是已知枚举值。

<!-- example:invalid schema=Attest -->

```json
{
  "schema_version": 1,
  "rule_id": "negative-assertion-needs-positive-control",
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000005",
  "channel": "canary",
  "member": "@handle",
  "window_start": "2026-10-09",
  "window_end": "2026-10-23",
  "kit_version": "0.0.0",
  "collector_versions": {},
  "sessions_total": 41,
  "exposure_sessions": 12,
  "exposure_projects": 3,
  "fired": 12,
  "harmful": 0,
  "recurrence": 0,
  "signal_ids_digest": "sha256:0000000000000000000000000000000000000000000000000000000000000006",
  "method": "signature_proxy_v2",
  "run_id": "run-0001"
}
```

`KitConfig` 带 `lifecycle`(不带该段的 §10.3 示例仍合法)。

<!-- example:valid schema=KitConfig -->

```json
{
  "kit": { "name": "agent-kit", "version": "0.0.0" },
  "agents": { "enabled": ["claude"] },
  "budget": {},
  "channels": {},
  "lifecycle": {
    "canary_window_days": 21,
    "min_members": 3,
    "min_non_owner_members": 2,
    "min_exposure_sessions": 10,
    "max_harmful": 0,
    "no_exposure_windows": 2
  }
}
```

错误示例:`canary_window_days` 低于下界 14(只能调严,不能调松)。

<!-- example:invalid schema=KitConfig -->

```json
{
  "kit": { "name": "agent-kit", "version": "0.0.0" },
  "agents": { "enabled": ["claude"] },
  "budget": {},
  "channels": {},
  "lifecycle": { "canary_window_days": 7 }
}
```

错误示例:覆盖层不接受 `lifecycle`。

<!-- example:invalid schema=Overlay -->

```json
{ "lifecycle": { "canary_window_days": 14 } }
```

<!-- example:valid schema=Overlay -->

```json
{ "channel": "canary" }
```

`LifecycleRecord`。

<!-- example:valid schema=LifecycleRecord -->

```json
{
  "schema_version": 1,
  "rule_id": "negative-assertion-needs-positive-control",
  "kind": "retire",
  "reason": "superseded",
  "from_status": "active",
  "to_status": "deprecated",
  "by": "positive-control-for-negative-assertions",
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000005",
  "attest_digests": [],
  "kit_version": "0.1.0",
  "run_id": "run-20261013T000000Z-0a1b2c",
  "recorded_at": "2026-10-13",
  "owner": "@handle",
  "note": "replaced by a sharper rule"
}
```

错误示例:`rejected` 理由配了 `active→deprecated`。

<!-- example:invalid schema=LifecycleRecord -->

```json
{
  "schema_version": 1,
  "rule_id": "negative-assertion-needs-positive-control",
  "kind": "retire",
  "reason": "rejected",
  "from_status": "active",
  "to_status": "deprecated",
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000005",
  "attest_digests": [],
  "kit_version": "0.1.0",
  "run_id": "run-0001",
  "recorded_at": "2026-10-13",
  "owner": "@handle"
}
```

### 18.8 预测账与验收协议冻结的契约(K1,契约先行;K2–K6 实装后订正)

设计依据:`rsi-borrow-design.md` §1.2、§1.6、§1.8、§2.2、§2.3、§2.5、§2.7;用户 2026-10-14 已定 ①B(晋升加严)、②A(无冻结记录一律不得晋升)、③A(judge 给不出合法预测 = 该跳无效)、④A(7 天 × 最多 4 块、不要求逐块连续)。**本节只定字段、常量、码表与兼容规则;本块(K1)不实现任何运行逻辑**,下列稳定码由 K2–K5 在各自模块里产出。新增字段全部可选且为 `strictObject`,缺省仍合法。

**字段(`src/contracts/{proposal,attest,config}.ts`)**

- `JudgeOutput.prediction?`:`{direction, ratio_lo, ratio_hi, confidence}` 四个值,LLM 只给这四个。
- `JudgeRecord.prediction?`:`{schema_version:1, metric:"exposure_rate", status, direction?, ratio_lo?, ratio_hi?, confidence?, acceptance_sha256}`。`status` 由 kit 决定:`predicted`(四值必填且形状合法)、`baseline_insufficient`(引导窗口 `sessions_total < 20` 或 `exposure_sessions < 3`)、`not_measurable`(`path` 型或 `always` 型签名);后两者四值**必须缺省**(LLM 给了也丢弃)。`acceptance_sha256` 恒必填。
- `JudgeRecord.acceptance?`:冻结的验收协议 `{schema_version:1, method:"signature_proxy_v1", rule_sha256, signature_sha256, guidance_until, baseline_sha256, judged_at_head, frozen_at, anchor_min, tile_days(≥7), max_tiles(2..8), sha256}`。`guidance_until` / `frozen_at` 是 ISO 时间戳,`anchor_min` 是 ISO 日期,`judged_at_head` 是 40 位小写 hex 的提交 oid,其余哈希为 64 位小写 hex。
- `Proposal.reflector.guidance?`:`{since: ISO 日期|null, until: ISO 时间戳, baseline:{sessions_total, exposure_sessions, fired}}`(非负整数,只有计数)。
- `Attest.acceptance_sha256?`:64 位小写 hex,该 attest 所遵守的冻结协议的 `sha256`。
- `KitConfig.lifecycle.acceptance_tile_days`(整数 ≥7,默认 7)、`acceptance_max_tiles`(整数 2..8,默认 4)。**refine**:`ceil(canary_window_days / acceptance_tile_days) + STRICT_EXTRA_TILES ≤ acceptance_max_tiles`(默认 `2+1 ≤ 4` 成立;`canary_window_days=28, tile=7, max=4` 得 `5 > 4`,`kit.toml` 直接不合法,不会出现「加严后永远凑不够块」的规则)。缺省不出现时旧 `kit.toml` 照常通过。

**常量**

- `RATIO_GRID = [0, 0.1, 0.25, 0.5, 0.8, 1.25, 2, 4, "inf"]`。JSON / YAML 没有 Infinity,所以 +∞ 用字符串 `"inf"`(不用 `null`:`null` 与可选字段的「缺省」语义冲突)。**位置与跨度一律按网格下标比较,不做数值比较**;进哈希的规范形里数字是 JS 数字(`4` 不是 `4.0`),+∞ 恒为 `"inf"`。
- `PREDICTION_CONFIDENCES = [0.5, 0.7, 0.9]`;`PREDICTION_DIRECTIONS = [down, flat, up]`(`flat` = r ∈ [0.8, 1.25]);`PREDICTION_STATUSES = [predicted, baseline_insufficient, not_measurable]`;`PREDICTION_METRICS = [exposure_rate]`;`PREDICTION_MAX_GRID_SPAN = 3`。
- `STRICT_EXTRA_TILES = 1`、`CALIBRATION_MIN_N = 10`、`CALIBRATION_GAP = 0.20`(`src/contracts/config.ts`):**代码常量,不进 `kit.toml`、覆盖层改不了**,避免配置放宽校准口径。数值是初始常量,没有统计依据。

**预测形状规则**(`validatePredictionShape`,纯函数,返回**全部**违反项;schema 层与后续块共用):`ratio_lo` / `ratio_hi` 必须是网格点;`ratio_lo` 不得为 `"inf"`;`lo < hi`(按下标);下标差 ≤ 3(锐度上限,防「永远报 [0,+inf] 必中」);方向一致:`down ⇒ lo < 0.8`、`up ⇒ hi > 1.25`、`flat ⇒` 闭区间 `[lo,hi]` 与 `[0.8,1.25]` 相交。原因码:`lo_off_grid`、`hi_off_grid`、`lo_inf`、`order`、`span`、`direction_down`、`direction_up`、`direction_flat`、`direction_unknown`(方向不在枚举也要报,不得整条放行)、`confidence_off_grid`(给了置信度才校验)。schema 层 `issue.path` 指向出错字段(`order` / `span` 同时涉及两端,约定记在 `ratio_hi`),消息形如 `prediction_invalid:<原因码>`。`direction=down` 只要求 `lo < 0.8`(设计 §1.2 的原文),所以 `[0.1, 1.25]` 这类跨越 flat 区的区间在形状层合法,不另加互斥约束。

**schema 层不判、留给 G3(K4)的跨字段规则**(这样各有自己的稳定码,不会都塌成 `PROPOSAL_INVALID`):`prediction.acceptance_sha256 == acceptance.sha256`、`acceptance.sha256` 自哈希、`acceptance.rule_sha256 == judge.rule_sha256 == 当前原子哈希`、`signature_sha256` / `baseline_sha256` 与当前值相等、基线自洽(`exposure_sessions ≤ sessions_total`、`exposure_sessions ≤ fired`)、`guidance_until ≤ frozen_at`、git 锚点。

**新稳定码**(**仓库没有集中登记点**:`criteria.ts` 头注释与 §18.4 是文字列表,没有注册表测试;K1 只在此登记,K4/K5 实现时再补 `criteria.ts` 头注释,K6 做一致性核对):

| 码                                                                    | 级别                              | 产出方         | 含义                                                                                                                                              |
| --------------------------------------------------------------------- | --------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prediction_invalid`(细分见上「原因码」)                              | judge 该跳 `error:invalid_output` | K3 `output.ts` | 预测离网格、`lo ≥ hi`、跨度超限、方向矛盾、置信度不在枚举、`status=predicted` 缺字段、其余 status 带了值。不允许「verdict 收下、prediction 缺省」 |
| `ACCEPTANCE_MISSING`                                                  | G3 T2 error                       | K4             | 提案无 `judge.acceptance`(旧 judge 记录),重跑 judge 补                                                                                            |
| `ACCEPTANCE_HASH_MISMATCH`                                            | G3 T2 error                       | K4             | 自哈希、与 prediction / rule_sha256 / 签名 / 基线哈希对不上,或基线不自洽                                                                          |
| `ACCEPTANCE_CLOCK_INCONSISTENT`                                       | G3 T2 error                       | K4             | `guidance_until > frozen_at`、`frozen_at` 晚于冻结提交日期、`judged_at_head` 不是冻结提交的祖先                                                   |
| `ACCEPTANCE_CHANGED_AFTER_FREEZE` / `PREDICTION_CHANGED_AFTER_FREEZE` | G3 T2 error                       | K4             | 冻结提交之后 `judge.acceptance` / `judge.prediction` 被改                                                                                         |
| `ACCEPTANCE_WEAKER_THAN_CORE`                                         | G3 T2 error                       | K4             | 冻结值(tile 天数、块数)弱于基线 `kit.toml` 的现值                                                                                                 |
| `FREEZE_COMMIT_UNKNOWN` / `TEXT_SINCE_UNKNOWN`                        | G3 T2 error                       | K4             | 找不到冻结提交、冻结提交不是基线祖先、`rule_sha256` 首次入库提交查不出(与 `ADVISORY_SINCE_UNKNOWN` 同形,fail-closed)                              |
| `GUARD_G3_THRESHOLD_TILES`                                            | G3 T2 error                       | K5a            | 有效验收块不足(消息写明是否因加严)                                                                                                                |
| `JUDGE_OVERCONFIDENT` / `CALIBRATION_INSUFFICIENT`                    | G3 info                           | K5a            | 因 judge 过度自信而加严 / 样本不足、不加严                                                                                                        |
| `CALIBRATION_UNAVAILABLE` / `CALIBRATION_ITEM_UNREADABLE`             | G3 T2 fail-closed(加严)           | K5a            | 全局计算失败 / 同键条目损坏,一律按「过度自信」加严                                                                                                |
| `ATTEST_NOT_COUNTED`(既有码,新增原因)                                 | warn                              | K4             | attest 不对齐、早于 D0 / `textSince`、超出 `max_tiles`、`acceptance_sha256` 不符、早于冻结提交入库                                                |

**前向不兼容规则(硬规则)**:所有 schema 都是 `strictObject`,所以**旧版 kit 读到带新字段的提案 / attest 会按未知键拒收**(`PROPOSAL_INVALID` 一类的 fail-closed,不是静默错误,但会卡人)。因此:**CI 与全部 canary 成员升到新版之前,带新字段的提案(含 `judge.prediction` / `judge.acceptance` / `reflector.guidance`)和带 `acceptance_sha256` 的 attest 不得入库**。机制是:产出方(新版 `reflect` / `judge` / `attest`)先于消费方(旧版 CI / 其他成员的 kit)升级时,消费方的 strictObject 校验会拒收这些文件。`schema_version` 将来升到 2 同理:旧读者的 `z.literal(1)` 会拒收。具体用哪个版本字段做可执行的准入校验(设计 §5 的 `min_kit_version`)待核,不在 K1。向后兼容方向不受影响:不带新字段的旧文件继续合法。

**示例**。`JudgeRecord` 带 `prediction` 与 `acceptance`(`ratio_hi` 用 `"inf"`)。

<!-- example:valid schema=JudgeRecord -->

```json
{
  "hops": [{ "hop": "codex", "vendor": "openai", "model": "example-model-id", "result": "ok" }],
  "provider": "openai",
  "vendor": "openai",
  "verdict": "accept",
  "overfit_risk": "low",
  "injection_suspected": false,
  "conflicts": [],
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000007",
  "prediction": {
    "schema_version": 1,
    "metric": "exposure_rate",
    "status": "predicted",
    "direction": "up",
    "ratio_lo": 1.25,
    "ratio_hi": "inf",
    "confidence": 0.7,
    "acceptance_sha256": "0000000000000000000000000000000000000000000000000000000000000009"
  },
  "acceptance": {
    "schema_version": 1,
    "method": "signature_proxy_v1",
    "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000007",
    "signature_sha256": "0000000000000000000000000000000000000000000000000000000000000008",
    "guidance_until": "2026-10-14T03:12:00Z",
    "baseline_sha256": "000000000000000000000000000000000000000000000000000000000000000a",
    "judged_at_head": "0123456789abcdef0123456789abcdef01234567",
    "frozen_at": "2026-10-14T05:40:00Z",
    "anchor_min": "2026-10-15",
    "tile_days": 7,
    "max_tiles": 4,
    "sha256": "0000000000000000000000000000000000000000000000000000000000000009"
  }
}
```

`status` 不是 `predicted` 时四个预测值必须缺省。

<!-- example:valid schema=JudgeRecord -->

```json
{
  "hops": [{ "hop": "codex", "vendor": "openai", "model": "example-model-id", "result": "ok" }],
  "provider": "openai",
  "vendor": "openai",
  "verdict": "accept",
  "overfit_risk": "low",
  "injection_suspected": false,
  "conflicts": [],
  "prediction": {
    "schema_version": 1,
    "metric": "exposure_rate",
    "status": "baseline_insufficient",
    "acceptance_sha256": "0000000000000000000000000000000000000000000000000000000000000009"
  }
}
```

错误示例:`ratio_lo` 与 `ratio_hi` 在网格上相差 4 格(超过锐度上限 3)。

<!-- example:invalid schema=JudgeRecord -->

```json
{
  "hops": [{ "hop": "codex", "vendor": "openai", "model": "example-model-id", "result": "ok" }],
  "provider": "openai",
  "vendor": "openai",
  "verdict": "accept",
  "overfit_risk": "low",
  "injection_suspected": false,
  "conflicts": [],
  "prediction": {
    "schema_version": 1,
    "metric": "exposure_rate",
    "status": "predicted",
    "direction": "down",
    "ratio_lo": 0,
    "ratio_hi": 0.8,
    "confidence": 0.9,
    "acceptance_sha256": "0000000000000000000000000000000000000000000000000000000000000009"
  }
}
```

`JudgeOutput` 带 `prediction`。

<!-- example:valid schema=JudgeOutput -->

```json
{
  "verdict": "accept",
  "overfit_risk": "low",
  "generality": "high",
  "volatile": false,
  "conflicts": [],
  "injection_suspected": false,
  "notes": "ok",
  "prediction": { "direction": "down", "ratio_lo": 0.25, "ratio_hi": 0.8, "confidence": 0.7 }
}
```

错误示例:`direction=up` 但 `ratio_hi` 不大于 1.25(方向与区间矛盾)。

<!-- example:invalid schema=JudgeOutput -->

```json
{
  "verdict": "accept",
  "overfit_risk": "low",
  "generality": "high",
  "volatile": false,
  "conflicts": [],
  "injection_suspected": false,
  "notes": "ok",
  "prediction": { "direction": "up", "ratio_lo": 0.5, "ratio_hi": 1.25, "confidence": 0.7 }
}
```

`Attest` 带 `acceptance_sha256`。

<!-- example:valid schema=Attest -->

```json
{
  "schema_version": 1,
  "rule_id": "negative-assertion-needs-positive-control",
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000005",
  "channel": "canary",
  "member": "@handle",
  "window_start": "2026-10-15",
  "window_end": "2026-10-21",
  "kit_version": "0.0.0",
  "collector_versions": { "claude": "2.1.280" },
  "sessions_total": 41,
  "exposure_sessions": 12,
  "exposure_projects": 3,
  "fired": 12,
  "harmful": 0,
  "recurrence": 0,
  "signal_ids_digest": "sha256:0000000000000000000000000000000000000000000000000000000000000006",
  "method": "signature_proxy_v1",
  "acceptance_sha256": "0000000000000000000000000000000000000000000000000000000000000009",
  "run_id": "run-0001"
}
```

错误示例:`acceptance_sha256` 不是 64 位小写十六进制。

<!-- example:invalid schema=Attest -->

```json
{
  "schema_version": 1,
  "rule_id": "negative-assertion-needs-positive-control",
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000005",
  "channel": "canary",
  "member": "@handle",
  "window_start": "2026-10-15",
  "window_end": "2026-10-21",
  "kit_version": "0.0.0",
  "collector_versions": { "claude": "2.1.280" },
  "sessions_total": 41,
  "exposure_sessions": 12,
  "exposure_projects": 3,
  "fired": 12,
  "harmful": 0,
  "recurrence": 0,
  "signal_ids_digest": "sha256:0000000000000000000000000000000000000000000000000000000000000006",
  "acceptance_sha256": "ABC",
  "run_id": "run-0001"
}
```

`KitConfig` 带 `acceptance_tile_days` / `acceptance_max_tiles`。

<!-- example:valid schema=KitConfig -->

```json
{
  "kit": { "name": "agent-kit", "version": "0.0.0" },
  "agents": { "enabled": ["claude"] },
  "budget": {},
  "channels": {},
  "lifecycle": { "canary_window_days": 14, "acceptance_tile_days": 7, "acceptance_max_tiles": 4 }
}
```

错误示例:`canary_window_days=28`、`tile=7`、`max_tiles=4` 得 `ceil(28/7)+1 = 5 > 4`。

<!-- example:invalid schema=KitConfig -->

```json
{
  "kit": { "name": "agent-kit", "version": "0.0.0" },
  "agents": { "enabled": ["claude"] },
  "budget": {},
  "channels": {},
  "lifecycle": { "canary_window_days": 28, "acceptance_tile_days": 7, "acceptance_max_tiles": 4 }
}
```

### 18.9 G3 冻结核验、按块覆盖与 `attest --tile`(K4 实装,订正 §18.8 的 G3 部分)

实现:`src/guards/criteria.ts`(`textSince` / `locateFreezeCommit` / `verifyFreeze` / `frozenCountable`)、`src/lifecycle/attest-count.ts`(`acceptanceD0` / `tileWindow` / `classifyTile` / `requiredValidTiles`,**G3 与 `attest --tile` 共用同一组函数**)、`src/commands/attest.ts`。

**哈希口径(K3 写、K4 重算,必须一致)**:`sha256(canonicalJson(对象))`,canonicalJson 即 `src/io/canonical-json.ts`(键按码元序、2 空格缩进、LF、**含末尾换行**)。`acceptance.sha256` 的对象 = acceptance 去掉顶层 `sha256` 键后的全部字段;`signature_sha256` 的对象 = `{type, pattern?}`(无 pattern 则不带该键),原子无 signature 时对象 = `null`;`baseline_sha256` 的对象 = `reflector.guidance` 原样,旧暂存提案没有 guidance 时对象 = `null`。旧暂存提案缺 guidance 时 judge 写 `guidance_until = frozen_at`、`baseline_sha256 = sha256(canonicalJson(null))`、`prediction.status = baseline_insufficient`;没有 signature 的原子 `prediction.status = not_measurable`。

**T2(advisory→active)判据顺序**:T1 全部检查 → `SIGNATURE_MISSING` → `ADVISORY_SINCE_UNKNOWN` → `textSince`(`TEXT_SINCE_UNKNOWN`)→ 冻结核验 → attest 载入与 `frozenCountable` → 按块覆盖阈值。T1(proposed→advisory)不要求冻结。**没有回落旧口径的分支**:提案缺 `judge.acceptance` 即 `ACCEPTANCE_MISSING` 并停止(重跑 judge 补)。retire 的 `no_exposure` / `harmful` 理由**继续用原 `countable`**,不受冻结口径影响(退役是安全方向)。

**历史一律从基线(`baseOid`)取**,不从 head 取:PR 作者能用合并提交的父顺序操纵 head 侧的 `git log -- path` 历史简化(opus 咨询结论)。因此晋升 PR 不得改规则正文(基线与 head 的归一化哈希须相等,否则 `TEXT_SINCE_UNKNOWN`)、不得改 `judge.acceptance`(`ACCEPTANCE_CHANGED_AFTER_FREEZE`)和 `judge.prediction`(`PREDICTION_CHANGED_AFTER_FREEZE`)。

**冻结核验三层**(全部失败项一次性报出):

1. 内容哈希 → `ACCEPTANCE_HASH_MISMATCH`:重算 `acceptance.sha256`;`prediction` 必须存在且 `acceptance_sha256` 相等;`acceptance.rule_sha256 == judge.rule_sha256 == 当前原子哈希`;`signature_sha256` == 当前签名的哈希;`baseline_sha256 == guidanceSha256(reflector.guidance)`;有 guidance 时基线自洽(`exposure_sessions ≤ sessions_total`、`≤ fired`)且 `guidance.until == acceptance.guidance_until`。
2. git 锚点:冻结提交 = `fileHistory(baseOid, proposals/<id>.yaml)` 中「从最新开始、`judge.acceptance` 的 canonical JSON 连续等于当前值」的**最老**提交。须:有父提交(根提交 / 浅克隆边界 → `FREEZE_COMMIT_UNKNOWN`)、是基线祖先;`judged_at_head` 是冻结提交的**严格**祖先,且不早于提案上一版(冻结提交之前最近一次改提案的提交须是它的祖先,否则填个根提交就能满足祖先检查)→ 否则 `ACCEPTANCE_CLOCK_INCONSISTENT`(oid 不存在 / git 失败同码);冻结提交里的 prediction 与当前相等,否则 `PREDICTION_CHANGED_AFTER_FREEZE`;`guidance_until ≤ frozen_at`,且 `frozen_at` 的 UTC 日期 ≤ 冻结提交日期 + 1(`fileHistory` 只给提交者**本地**日期,容忍 1 天时区差)→ 否则 `ACCEPTANCE_CLOCK_INCONSISTENT`。
3. `ACCEPTANCE_WEAKER_THAN_CORE`:`tile_days <` 基线 `acceptance_tile_days`,或 `max_tiles >` 基线 `acceptance_max_tiles`(比 `baseView('kit.toml')` 的现值;core 调严后旧冻结须重跑 judge)。

**重跑 judge(同一份规则文本再冻结)不报错**,只记 warn `GUARD_G3_ACCEPTANCE_REFROZEN`(附次数):重跑后 D0 取新冻结提交,旧协议下的 attest 因 `acceptance_sha256` 不符自动不计入。残余风险:看了前几块结果后重跑 judge 可以换掉一个差的预测——K5a 的校准账对同一 `rule_sha256` 的每一份已冻结预测都应结算(至少取第一份),不能只看最新一份。

**D0 与分块**:`D0 = max(anchor_min, guidance_until 的次日, frozen_at 的次日, 冻结提交日期的次日)`(UTC 日历日;`anchor_min` 可被手改,所以其余纸面时钟各自参与取大);第 k 块 = `[D0 + k·tile_days, D0 + k·tile_days + tile_days − 1]`,`0 ≤ k < max_tiles`。

**`frozenCountable`**(在现有 `countable` 全部条件之上再加,不满足记 warn `GUARD_G3_ATTEST_NOT_COUNTED` 并附原因):`acceptance_sha256 ==` 冻结协议的 `sha256`;窗口恰为某个对齐分块;`window_start ≥ textSince`(当前规则文本首次进入基线历史的日期,取「连续等于当前哈希」的最老提交,X→Y→X 取最近一次回到 X;堵 F4);attest 文件首次入库提交以冻结提交为**严格**祖先;attest 首次入库的提交者日期 + 1 天 ≥ `window_end`(挡住预先提交未来窗口;提交者日期是作者可写数据,只挡诚实的误用)。

**按块覆盖**:一块**有效** = 该块有 ≥ `min_members` 名成员(小写去重)各交了一份计入的 attest,其中 ≥ `min_non_owner_members` 名非 owner。`有效块数 ≥ requiredValidTiles(canary_window_days, tile_days, extra)` = `ceil(canary_window_days / tile_days) + extra`,否则 `THRESHOLD_TILES`(**`extra` 默认 0,是 K5a 晋升加严的参数位**;K4 的 `promotion()` 只传默认值)。`exposure_sessions` 只在有效块上合计(`THRESHOLD_EXPOSURE`)。**偏离设计稿**:`harmful` 取全部计入的 attest 合计(`THRESHOLD_HARMFUL`),不只看有效块——无效块里的有害证据不能被静默丢弃。旧的 `THRESHOLD_WINDOW_DAYS` / `THRESHOLD_MEMBERS` / `THRESHOLD_NON_OWNER_MEMBERS` 在 T2 不再产出(被 `THRESHOLD_TILES` 取代);同成员同窗口取 run_id 最新、同成员窗口不重叠两条保留。

**`attest --tile <k> --freeze-date <YYYY-MM-DD>`**:读**工作树**里原子 `origin` 指向的提案的 `judge.acceptance`(须通过 `AcceptanceProtocolSchema`、自哈希自洽、`rule_sha256` 与当前原子一致),用与 G3 相同的 `acceptanceD0` / `tileWindow` 算第 k 块窗口并把冻结协议的 `sha256` 写入 attest 的 `acceptance_sha256`;`--tile` 与 `--window-start/--window-end` 互斥;窗口结束日 ≥ 今天(UTC)→ 退出 4 `tile_not_ended`;`k ≥ max_tiles` → 退出 2;冻结缺失 / 已过时 → 退出 1;提案不可读 / 协议损坏 → 退出 3。**不读 git**(验收 A22 要求本命令闭包不含 child_process),所以冻结提交日期由调用方经 `--freeze-date` 给(`git log -1 --format=%cs -- proposals/<id>.yaml`,须是冻结提交);给错只会算出 G3 判为不对齐的窗口,不会放宽任何判据。手填窗口时若工作树提案有匹配的冻结协议也会绑定 `acceptance_sha256`,读不到就不写(这样的 attest 不会被 G3 计入)。

**残余缺口(如实)**:提交者日期可伪造(既有 GD-3),git 锚点给的是相对主线合并顺序的保证;`judged_at_head` 只证明时序锚点,不证明 judge 真的在该提交上运行;`textSince` 在非线性历史(合并提交)下沿 `git log -- path` 的线性结果取值,属 GD-3 同类残余;`GuardGit` 接口未改,浅克隆靠「冻结提交无父提交」识别。

### 18.10 judge 校准与 ①B 晋升加严(K5a 实装,订正 §18.8 的 K5a 行)

实现:`src/lifecycle/calibration.ts`(`computeCalibration`)、`src/guards/criteria.ts` 的 `promotion()`(T2)。常量 `STRICT_EXTRA_TILES` / `CALIBRATION_MIN_N` / `CALIBRATION_GAP` 在 `src/contracts/config.ts`,**不进 `kit.toml`**(`[lifecycle]` 是 strictObject,写这些键即配置不合法)。

**账本**:**基线树**(`baseOid`)里每个 `proposals/<id>.yaml` 的**每一份**不同冻结协议(`judge.acceptance.sha256`;同一 sha 的连续版本算一份,最老的提交 = 冻结提交)。只读基线,PR(head)里新增或改动的提案、attest 一概不影响自己的校准。排除正在被判的提案(按**文件名里的 id**,含它的全部历史版本)。只统计 `prediction.status=predicted`;`baseline_insufficient` / `not_measurable` 不进分母,但要复核——`predicted` 与由 guidance(及能定位到、且签名哈希相符的原子签名)复算的状态不一致即损坏,防止手改 status 逃避结算。没有 `judge`、或 judge 没有 acceptance 也没有 prediction(K1 之前的旧记录)直接忽略。条目从**冻结提交**那一版读取 prediction / guidance / vendor / model;同一冻结协议的后续版本若这些内容与冻结时不同(冻结之后被改),算损坏。

**校准键(两档并集)**:`vendor`(`judge.vendor`,须等于最后一跳的 vendor)与 `vendor/model`(最后一跳的 model),小写去空白。任一档过度自信即加严。只用 `vendor/model` 的话,改 model 串(`hops[].model` 是自由串)就能拆成 n<10 的新键。

**结算(命中口径)**:取 `attest/<targets>/` 下 `acceptance_sha256` 等于该冻结协议 `sha256` 的 attest,并要求 canary 渠道、成员在基线 `kit.toml` 成员表内(不早于 `since`)、`rule_sha256` 等于 `acceptance.rule_sha256`、`method=signature_proxy_v1`、窗口经 `classifyTile`(D0 = `acceptanceD0(acc, 冻结提交日期)`)对齐、attest 首次入库的提交以冻结提交为严格后代、入库日期 + 1 ≥ `window_end`;同 (成员,窗口) 取 run_id 时间戳最新。一块**有效** = ≥`min_members` 名成员、其中 ≥`min_non_owner_members` 名非 owner(owner 取基线里 `id == target` 的原子;找不到时不排除任何人)。实测比值 `r = (Σexposure_sessions / Σsessions_total) ÷ (guidance.baseline.exposure_sessions / guidance.baseline.sessions_total)`,只在有效块上合计;**命中 ⇔ ratio_lo ≤ r ≤ ratio_hi**(闭区间,`"inf"` 无上界)。比较用整数交叉相乘(网格点写成有理数),不用浮点。

- **最新一份**:有效块数 ≥ `ceil(canary_window_days / tile_days)`(基线 `kit.toml`,**不含**加严的 extra)才算已结算,否则未结算、不进分母(只在 `CALIBRATION_INSUFFICIENT` 的消息里披露条数)。块齐了但 `Σsessions_total=0` → 无法算比值,按损坏处理(加严)。
- **被重跑 judge 取代的旧份**(同一提案文件历史上出现过多份冻结):**每一份都进账**,不能只看最新或只看第一份——作者可以在本机 `attest` 偷看数据(命令不读 git、数据不必入库),发现要失手就重跑 judge 换掉预测。取代它的提交日期 `< 该份 D0`(验收期还没开始,没有数据可偷看)→ 忽略;否则有效块 ≥1 按已有块结算,0 块**按失手计**。被取代的旧份仍用它自己的 `acceptance_sha256` 绑定的 attest,新协议下不再计入它们(这是 §18.9 既有行为)。
- 同一冻结协议出现在两个提案文件里(整块 judge 复制)→ 都算损坏,不去重(去重会吞掉真实的独立预测,而复制是明显的伪造信号)。

**判据**:`n ≥ CALIBRATION_MIN_N` 且 `平均置信度 − 命中率 ≥ CALIBRATION_GAP` → overconfident。置信度只有 0.5/0.7/0.9,按十分位整数算:`Σconf10 − 10·hits ≥ 2·n`,与 gap ≥ 0.20 严格等价,没有浮点边界(n=10:conf 0.9 时 7 命中恰好 gap=0.20 → 加严,8 命中 → 不加严)。

**T2 接入**:加严(过度自信 / 校准不可用 / 同键条目损坏)→ 所需有效块数 `requiredValidTiles(canary_window_days, tile_days, STRICT_EXTRA_TILES)`,否则 extra=0;不足报 `GUARD_G3_THRESHOLD_TILES`,消息写明是否因加严。若所需块数超过冻结协议的 `max_tiles`(分块序号 ≥ `max_tiles` 不被 `classifyTile` 接受,永远凑不够)→ 直接报 `THRESHOLD_TILES` 并写明须重跑 judge 重新冻结,**不削减 extra**。

| 码                                     | 严重度 | 含义                                                                                                                                 |
| -------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GUARD_G3_JUDGE_OVERCONFIDENT`         | warn   | 某档(vendor 或 vendor/model)n ≥ 10 且 gap ≥ 0.20,加严                                                                                |
| `GUARD_G3_CALIBRATION_INSUFFICIENT`    | warn   | 两档 n 都不足,**不加严**(消息附 n 与未结算条数)                                                                                      |
| `GUARD_G3_CALIBRATION_UNAVAILABLE`     | warn   | 全局计算失败(异常、git 失败、提案 yaml 解析不了、judge 读不出 vendor/model 无法归属键、基线文本与其历史不一致):**按过度自信加严**    |
| `GUARD_G3_CALIBRATION_ITEM_UNREADABLE` | warn   | 同 vendor 条目读不出 / 哈希不符 / 冻结后被改 / status 被改 / 重复冻结协议 / attest 读不出:**按过度自信加严**;别家 judge 的损坏不影响 |

**偏离设计稿的一处**:`Diagnostic.severity` 只有 `error` / `warn` 两级,设计稿的「info」用 `warn` 实现(同 `ATTEST_NOT_COUNTED`,不计入失败);四个码的 warn 本身不使 G3 红,红的是加严后的 `THRESHOLD_TILES`。fail-closed 的损坏路径用 warn 提示 + 实际加严,不单独报 error。

**残余缺口(如实,K5a 不解决,需披露)**:

- **选择偏差**:账本只含「judge 给了 accept、原子到了 advisory、canary 成员凑够有效块」的预测。reject / revise 的预测永远不结算;作者可以不收集数据让会失手的最新预测永远不结算(只在 `INSUFFICIENT` 消息里报未结算条数,**不**把过期未结算算失手,那样罚的是缺数据而不是判错)。这是**完成样本的校准**,不是全部冻结预测的校准。覆盖率(已结算 / 已冻结)应随报告披露。
- **删除**:账本只枚举基线树里现存的 `proposals/*.yaml`;先用内容 PR 删掉失手的提案再发晋升 PR,历史上的失手就出账了。K6 已补两道:`kit:reflector` PR 对已有 `proposals/**` 只许新增(`GUARD_PATH_PROPOSAL_DELETED` / `GUARD_PATH_PROPOSAL_MODIFIED`),无标签内容 PR 不得删除(`GUARD_PROPOSAL_DELETED_UNLABELED`),见 §12.3。残余:无标签内容 PR 仍可**修改**已有提案(含改已冻结的 judge 块;那由 K4 冻结核验兜住当前提案,但不影响别家提案的校准账),账本按历史索引仍未做。
- **稀释**:同 vendor 下用大量低置信度(0.5)、宽区间的预测稀释高置信度失手,压低平均置信度。未做「置信度 ≥0.7 子集再算一次」(偏离 §18.8 的口径,需用户决定)。新模型 / 冷门模型在两档都 n<10 时不会被加严。
- **时间边界**:「取代日期 < D0 忽略」依赖提交者日期(作者可写,GD-3 同类);`attest` 成员字段是自报的,非 owner 门槛可伪造(CODEOWNERS / 四眼);owner 取自基线现值。
- **冻结核验未逐条重做**:账本条目只核哈希自洽与「冻结后未改」,不重做 `judged_at_head` 祖先、时钟交叉(那是晋升该原子时 K4 的事)。
- **性能**:每次 T2 对同 vendor 的每个提案读全部历史版本与其 attest 的 git 历史(别家 vendor 的条目仅解析、不结算),提案多了会慢;超时 / 失败记 `CALIBRATION_UNAVAILABLE`(加严),不静默跳过。CI 须用完整历史(浅克隆 → 加严)。

#### K5b `agent-kit calibrate [--vendor <v>] [--json]`:校准账的只读报告

实现:`src/commands/calibrate.ts`;`src/lifecycle/calibration.ts` 只**追加**了输出字段(`seen`、`counts`)与 `calibrationStrictReasons`,G3 行为不变。目的:让维护者在晋升前看到「judge 过度自信吗、数据够不够」,以及这份账**测不到什么**。

- **读什么**:基线 = 仓库 `HEAD` 树(工作树里改过、删掉、未跟踪的文件一概不读)。先用空 target 调一次 `computeCalibration` 枚举出现过的全部 `(vendor, model)`(含被重跑 judge 取代的历史冻结、损坏条目),再对每个键各调一次;不排除任何提案(G3 T2 排除正在被判的提案,所以**这不是某次晋升的预演**:n=10 的边界上差一份就可能不同)。不新增任何阈值,`CALIBRATION_MIN_N` / `CALIBRATION_GAP` 只经 `judgeKeyStat` 使用。
- **输出**(全是整数 / 枚举 / id;`--json` 为 canonical JSON,无浮点;`*_permille` = ×1000 四舍五入,**只用于显示**,状态取自 `judgeKeyStat`):
  - 每个 vendor:`frozen`(该 vendor 的冻结条目总数)= `unreadable_items` + `baseline_insufficient` + `not_measurable` + `ignored_superseded` + `settled` + `unsettled`(互斥守恒);`coverage_permille` = settled/frozen;`superseded_counted_miss`(被取代、0 块按失手计)、`settled_conf_05/07/09`(已结算条目的置信度分布,看稀释);`unreadable_files`(去重的提案路径,不含原因文本);`g3_strict` + `g3_strict_reasons`(`overconfident|unreadable`,与 T2 同口径:该 vendor 下**任一** model 作为被判 judge 时会不会触发加严)。
  - 每个键(vendor、vendor/model 两档):`n`、`hits`、`sum_conf10`、`mean_conf_permille`、`hit_permille`、`gap_permille`、`status`(`insufficient|overconfident|ok`)。`ok` **只表示本档没触发 gap 判据**:`n` 小、覆盖率低时 `ok` 不代表校准良好,须与 `n`、`coverage_permille` 一起读。
  - 全局:`vendors_total`、`frozen_total`、`settled_total`、`coverage_permille`、`unsettled_total`;`--vendor` 过滤后的 `hidden_vendors` / `hidden_overconfident` / `hidden_unreadable_items` / `hidden_g3_strict`。
  - **盲区行(固定,总是输出)**:`selection_bias_settled_only`(只算已结算样本)、`coverage_settled_over_frozen`、`deleted_proposals_not_in_ledger`、`dilution_not_checked`、`time_boundary_committer_date`、`attest_member_self_reported`、`shallow_clone_or_root_commit_unavailable`(提案历史最老一条没有父提交即 UNAVAILABLE,空账时不触发;能力限制,不是「仓库是浅克隆」的探测)、`not_a_promotion_preview`。
- **`--vendor <v>`** 只过滤显示(`calibrationKeys` 归一化);盲区、全局计数、被隐藏部分的计数与退出码都不受影响。
- **退出码**:0 完成(有 overconfident / 损坏条目也是 0,只报告);2 用法(未知参数、`--vendor` 缺值或为空、`--run-llm` / `--allow-egress`,先于任何仓库访问);3 fail-closed(git 不可用、`HEAD` 解析不了、`kit.toml` 读不出、枚举调用或任一 vendor/model 的调用返回 `unavailable`):stderr `CALIBRATE_FAIL_CLOSED reason=CALIBRATION_UNAVAILABLE`(其余 `HEAD_UNRESOLVED` / `CONFIG_UNREADABLE` / `git_failed` / `internal`),stdout 只有 `ok=false`,**不**输出残缺的档位。
- **零写入零网络**:不写任何文件,import 闭包不含 `llm-exec` / `reflect/backends/**` / 网络模块(`test/commands/calibrate.test.ts` 静态检查);git 子进程带 `GIT_NO_LAZY_FETCH=1`(K6 起由共享入口 `createGuardGit` 统一设置,所有守卫 / 晋升 / 退役 / calibrate 的只读 git 都带;调用方 `extraEnv` 仍可覆盖,仅测试用)。

## 19. sync / doctor / update 命令面与自动更新契约(S0,契约先行;S1–S9 实装后订正)

本节先定死三条命令的命令面、退出码、稳定码、文件位置与授权边界,实现在后续块(S1–S8)。`sync` 已由 S4 实装(§19.2),`doctor` 已由 S5 实装(§19.3),`update` 的检查 / 安装 / 回滚本体已由 S7c-A 实装(§19.4),启动器、后台 worker、自动同步评估由 S7c-B 实装(§19.5–§19.7)。设计依据:`sync-doctor-update-design.md` §0–§6、§8;用户 2026-10-14 对 16 条决策的拍板(14 条按设计稿推荐,**② 改 B、⑭ 改 B**)。新增 schema 全部 `strictObject`,只追加;`contracts-v1` 既有编号不重排。

通用约定(沿用 §17 / §18):

- **默认干跑**,`--write` 才写。stdout 只含计数、枚举、id、哈希前缀、写死的受管相对路径;`--json` 为 canonical JSON、键集合固定。stderr 只含稳定码 `<CMD>_USAGE|CHECK_FAILED|NOT_RUN|FAIL_CLOSED reason=<码>`,不回显异常消息、文件内容、绝对路径、用户名。
- 数字参数用 `parseDecimalUint`(十进制非负整数,拒绝 `0x10`、`1e3`、`+5`、`-1`、空白)。
- 退出码沿用 §2,多结果用 `combineExitCodes`(3 > 2 > 1 > 4 > 64 > 0)。

### 19.1 决策取值对契约的影响

| 决策                 | 取值                                            | 落在契约的哪里                                                                                                                      |
| -------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| ① payload 分发       | npm 包带预渲染 payload                          | `PayloadManifest` / `PayloadIntegrity`;`sync` 只从包内 payload 装,不在本机渲染                                                      |
| ② 规则是否自动生效   | **B**:`auto_sync` 默认 `"safe"`                 | `UserConfig.update.auto_sync` 取值 `off \| safe`(没有全自动档);条件见 §19.6;`KIT_AUTO_SYNC=0` 或配置 `off` 恒关闭                   |
| ③ CLI 本体自动安装   | 默认开                                          | `update.auto_install` 缺省 `true`                                                                                                   |
| ④ 安装机制           | `versions/<v>/` + `current` 软链 + 启动器       | `~/.local/share/agent-kit/`;exec 白名单条款见 §19.7                                                                                 |
| ⑤ 冷却期             | 24h                                             | `update.cooldown_hours` 缺省 24,范围 1..720;用 registry 的 `time[<v>]`,不用本机时钟                                                 |
| ⑥ 检查时机           | 交互式命令启动时,24h 节流,后台进程              | 不检查:`check` / `build`、`CI=true`、stdout 非 TTY、`KIT_AUTO_UPDATE=0`、`update.auto_install=false`、`KIT_LAUNCHED` 已设           |
| ⑧ sync 范围          | 只做 home 目标;默认 claude / codex / pi         | `DEFAULT_SYNC_AGENTS`;`--agent kimi\|opencode` 显式指定;project 目标 v1 不处理                                                      |
| ⑨ personal 层        | v1 不渲染                                       | 报告写 `skippedLayers: personal`;`PayloadManifest.skippedLayers`                                                                    |
| ⑩ 路径中间有符号链接 | 拒绝                                            | `SYNC_PATH_SYMLINK`(退出 3,整次不写)                                                                                                |
| ⑪ 与 skills-hub 同名 | 拒绝,不碰点开头条目,不写对方清单                | `SYNC_TARGET_FOREIGN`                                                                                                               |
| ⑫ 漂移               | 保留、跳过、退出 1;`--overwrite-drifted` 才覆盖 | `SYNC_DRIFTED`;覆盖前先备份;`SyncTxnOp.overwrote_drifted`                                                                           |
| ⑬ provenance         | 必须有,钉死 repo / workflow / tag ref           | `UPDATE_VERIFY_FAILED reason=provenance_missing\|provenance_identity\|bundle`                                                       |
| ⑭ 镜像 registry      | **B**:允许;来源证明一律到 npmjs 取              | `update.registry` 可配;attestations / provenance 主机固定 `registry.npmjs.org`,不可配;取不到 → 不自动装(`attestations_unreachable`) |
| ⑦ 首发前测更新       | `file://` 假 registry + rc 预发布               | 只经环境变量 `KIT_UPDATE_REGISTRY=file://…`,且路径必须在 `KIT_TMP` 内,否则 `UPDATE_USAGE reason=registry_fixture_outside_tmp`       |
| ⑮ 首次真 HOME 同步   | 假 HOME 全过且用户当场同意后                    | 流程约束,不进 schema                                                                                                                |

镜像规则(⑭B)的完整语义:packument 与 tarball 可取自 `update.registry`;但 ① tarball 的 sha512 必须等于 **npmjs** attestation 的 subject 摘要(镜像给的 `dist.integrity` 只作提示,不作依据);② provenance 的 repo / workflow / ref 钉死比对;③ 任一步从 npmjs 取不到 → 记 `attestations_unreachable`、不安装、退出 4,下一个窗口再试。镜像与 npmjs 版本不一致(镜像有、npmjs 无)按 `not_ready` 处理。

> **v3.1 修订(§21.18 第 6 条,V2 生效)**:① 的「`sync` 只从包内 payload 装,不在本机渲染」改为:sync 来源为 `package | local`,本机 payload 只由 kit 本机渲染(R21-8.1);⑨ 对包 payload 不变。② 仍只有 `off | safe`,条件见 §19.6 与其修订。

### 19.2 `sync`

```
agent-kit sync [--agent <id>]… [--write] [--overwrite-drifted] [--json] [--home <dir>]
               [--rollback <txn_id> | --resume | --uninstall | --adopt]
```

- **agent 集合**:缺省 `claude,codex,pi`。给了 `--agent`,集合恰为所列(可含 `kimi` / `opencode`;`openclaw` 或未知值 → `bad_agent`)。登记表条目的 `agents` 是各 agent 请求该路径的并集;按集合 A 计算的操作**不会删除**仍被 A 之外 agent 请求的条目,只把 A 从其 `agents` 里去掉。同一绝对路径(如 `.agents/skills/<name>/SKILL.md`)只写一次,各 agent 渲染出的 sha 不同 → `SYNC_SHARED_PATH_CONFLICT`。
- **模式互斥**:`--rollback <txn_id>` / `--resume` / `--uninstall` / `--adopt` 至多一个(`mode_conflict`);`--rollback` 必须带 `txn-…` 形式的 id。`--overwrite-drifted` 需要 `--write`(`overwrite_requires_write`)。
- **`--home <dir>`**:只接受真实 HOME 或 `KIT_TMP` 之内的目录,否则 `home_not_allowed`(退出 2)。
- **干跑输出**:每行 `would <op> ~/<受管相对路径> sha256=<前 12 位> agents=<a,b>`,末行 `plan create=N update=N remove=N block_upsert=N block_remove=N skip_drifted=N refuse_foreign=N`,另有 `skippedLayers personal`。干跑不写任何文件,也不建 `~/.local/state`。`--write` 后行首换成 `did`。
- **落点与识别**:以登记表(`~/.local/state/agent-kit/sync/ledger.json`,路径 + sha256)认定「我们写的」;独占头与托管块标记只作提示。owned 文件原子替换(同目录临时文件 → fsync → rename);托管块只改块体,块外字节不变;corrupt 块一律拒绝、绝不追加。
- **事务**:预检(逐段 `lstat`,符号链接 / 硬链接 / 非常规文件 / corrupt 块 → 整次不写)→ 写 `txn/<id>.json` 与 `backups/<id>/` → 逐文件写 → 最后写 `ledger.json` → 删 txn 文件。残留 txn → `SYNC_TXN_INCOMPLETE`,用 `--rollback` 或 `--resume`。备份保留最近 `SYNC_BACKUPS_KEPT`(5)个事务。**`backups/<txn_id>/` 必须同时保存:被改文件的写前全文、txn 描述的副本(`txn.json`)、写前登记表全文(`ledger.before.json`;写前没有登记表则写「不存在」标记,`SyncTxn.ledger_sha256_before = null`)**;成功只删 active journal(`txn/<id>.json`),不删这份备份。`--rollback` 在「每个文件当前 sha 等于该事务写入后的 sha、登记表当前 sha 等于该事务写入后的 sha」时,按先文件、后登记表的顺序恢复(登记表同样 tmp + fsync + rename);任一前提不成立 → `SYNC_ROLLBACK_MISMATCH`,整次不写。
- **幂等**:第二次 `--write` 计划为空,零操作、零 mtime 变化(按内容 sha 比,不看 mtime)。
- **`--uninstall`**:同样受 agent 集合约束——只去掉所选 agent 的请求;一个条目的 `agents` 去掉后为空,才删除该登记过且未漂移的独占文件 / 托管块(`created_file=true` 且删块后只剩空白的文件一并删除);仍被其它 agent 请求的条目与文件原样保留。漂移而保留下来的条目**保留其登记信息**,不丢所有权。只有登记表的所有条目都已安全移除时才删登记表。不带 `--agent` 即默认集合 `claude,codex,pi`;全部 agent 的条目都装过时,用 `--agent` 列全才能卸干净。装 → 卸(同一 agent 集合)之后受管路径树哈希与装之前逐字节一致。
- **`--adopt`**:登记表丢失时,只认领「内容 sha 等于某个已知 payload 版本里同路径文件 sha」的文件。
- **永远不碰**:`~/.claude/CLAUDE.md`、`settings*.json`、hooks、`~/.codex/config.toml`、点开头的条目(`.social-hub-skills.json` 等)、登记表里没有的条目、`.json` 文件。
  > **N1 订正(§20.15,2026-11-02)**:本条对 sync 仍然成立(sync / autosync 永不写这些文件)。`~/.claude/settings.json` 与 `~/.codex/hooks.json` 里的 kit 钩子条目只由前台、TTY 确认的 `rsi hooks --write` 经专用原语写入(R20-15.1–15.6)。
- **启动提示**:交互式命令启动时,payload 与登记表有差异则 stderr 一行 `SYNC_PENDING add=N update=M remove=K`(退出码不受影响)。

退出码:

| 码  | 含义                                                                                           |
| --- | ---------------------------------------------------------------------------------------------- |
| 0   | 完成或无变更                                                                                   |
| 1   | 有漂移被跳过、有外来冲突被跳过、owned 目录里有非登记条目(其余条目照常处理)                     |
| 2   | 用法错误                                                                                       |
| 3   | fail-closed:预检被拒、写出口拒绝、残留事务、登记表 / payload 损坏、回滚前提不成立;**整次不写** |
| 4   | 未执行:没有 payload(未构建或包残缺)、sync 锁被占                                               |

稳定码(`SYNC_<类别> reason=<码>`):

- 用法(2):`mode_conflict`、`missing:--rollback`、`bad_txn_id`、`bad_agent`、`home_not_allowed`、`overwrite_requires_write`、`unknown_arg`。
- 检查失败(1):`SYNC_DRIFTED`、`SYNC_TARGET_FOREIGN`、`SYNC_UNMANAGED_IN_OWNED_DIR`。
- 未执行(4):`SYNC_NO_PAYLOAD`、`SYNC_LOCKED`。
- fail-closed(3):`SYNC_TXN_INCOMPLETE`、`SYNC_PATH_SYMLINK`、`SYNC_PATH_HARDLINK`、`SYNC_PATH_NOT_REGULAR`、`SYNC_BLOCK_CORRUPT`、`SYNC_SHARED_PATH_CONFLICT`、`SYNC_LEDGER_INVALID`、`SYNC_PAYLOAD_INVALID`、`SYNC_ROLLBACK_MISMATCH`、`SYNC_WRITE_DENIED`。
- fail-closed(3,S4 追加):`SYNC_MIGRATION_UNSUPPORTED`(v1 不执行 migrations,见 §19.2.1;命令层常量 `SYNC_MIGRATION_UNSUPPORTED`,尚未进 `SYNC_FAIL_CLOSED_REASONS`,待主代理在契约 schema 里补)。
- 提示(不改退出码,仅 stderr,S10-a 追加):`SYNC_STATE_DIR tightened|would_tighten from=<nnnn> to=0700`、`SYNC_STATE_DIR_SKIPPED reason=link_or_not_dir|foreign_owner`,见 §19.2.2。

#### 19.2.1 S4 实装订正(sync 执行层与命令层)

**S3 计划器的决策(实装时确认,写进契约):**

- 用户删了登记过的文件:`sync` 会把它**重建**(登记表里有、磁盘上没有 → create),不当作「用户有意删除」。要彻底不要,用 `--uninstall`。
- 登记表表头(`kit_version` / `payload_sha256`)**只在本次没有任何提示项**(漂移 / 孤儿 / 独占目录非登记文件 / 外来冲突)时刷新;有提示项时表头保持旧值,避免「已同步到新版」的假象。
- 外来文件(磁盘上已有、登记表里没有)的内容**恰好等于** payload 也拒绝(`SYNC_TARGET_FOREIGN`),除非 `--adopt`;条目目录(如 `.agents/skills/<name>/`)已被别人占用、但目标文件不在,同样算外来。
- 托管块目标:文件存在但还没有该 id 的块 = 正常首装(追加,`created_file=false`);块 `corrupt` 一律整次拒绝,不追加。

**payload 与 migrations:**

- payload 位置:包根(本模块往上第一个含 `package.json` 的目录)下的 `payload/manifest.json` + `payload/files/…` + `integrity.json`。环境变量 `KIT_PAYLOAD_DIR`(经 `ctx.env` 注入,命令层不读 `process.env`)指向「含 `payload/` 与 `integrity.json` 的目录」,**只在它严格位于 KIT_TMP 之内时生效**,否则忽略;仅测试夹具使用。
- 使用前逐文件核对:`integrity.json` 必须存在且过 schema,必须列出 `payload/manifest.json` 与 manifest 声明的每个 `payload_path` 文件,sha256 与字节数一致,`kit_version` 与 manifest 一致;任一不满足 → `SYNC_PAYLOAD_INVALID`(退出 3)。`payload/` 目录整体不存在 → `SYNC_NO_PAYLOAD`(退出 4)。`--uninstall` / `--rollback` / `--resume` 不需要 payload。
- **v1 不执行 migrations**:`payload.migrations` 非空时,`sync`(含 `--adopt`,不含 `--uninstall`)退出 3 `SYNC_MIGRATION_UNSUPPORTED`,整次不写,stdout 为空。`rename_block` 的语义留到 v2(需要先定:新旧块 id 同时存在时谁赢、漂移判定、回滚怎么记)。

**命令输出:**

- 干跑 / 写入行:`would|did <op> ~/<受管路径> sha256=<前12位> agents=<a,b>`,托管块操作末尾加 ` block=<id>`;整次被拒时行首为 `refused`;sha 取写后(create/update/block_upsert)或写前(remove/block_remove),跳过 / 拒绝类为 `-`。末尾 `plan create=… refuse_foreign=…`(契约字段)、`plan_other adopt=… orphan_keep=… unmanaged_keep=… refuse_all=…`、`skippedLayers personal`。
- 路径只在落入 `HOME_WRITE_TABLE` 且为可见 ASCII 时原样输出,否则 `~/<path>`;独占目录里的非登记文件**不输出文件名**,只给 `unmanaged_keep ~/.claude/rules/agent-kit/ count=N`。
- 写入成功后末行 `txn <id>`(只改登记表 / 无操作时没有)。`--json` 键集合固定:`mode, dry, status, exit, ops[{op,path,block_id,sha256_12,agents,code}], summary, ledger, skippedLayers, txn, files`;`--rollback` / `--resume` 各有自己的固定键集。

**事务落盘布局(`~/.local/state/agent-kit/sync/`,目录 0700、文件 0600):**

```
ledger.json                     登记表(canonicalJson)
lock                            {pid, started_at, nonce}
txn/<id>.json                   active journal;存在 = 事务未收尾;phase: planned → backed_up → writing → ledger_written
backups/<id>/txn.json           事务描述副本(成功后保留)
backups/<id>/files/<HOME 相对路径>      被改文件的写前全文(写前不存在则无)
backups/<id>/after/<HOME 相对路径>      写后全文(让 --resume 不依赖 payload)
backups/<id>/modes.json         写前权限位
backups/<id>/ledger.before.json | ledger.before.absent
backups/<id>/ledger.after.json | ledger.after.delete | (都没有 = 登记表不变)
backups/<id>/complete           备份写完的标记(缺失则 --resume 拒绝)
```

顺序:预检(计划器 `refuse-all` 则整次不写)→ `txn/<id>.json`(planned)→ `backups/<id>/**`(最后写 `complete`)→ phase=backed_up → phase=writing → 逐文件(路径升序;写前**复核当前 sha 等于 txn 记录的写前 sha**,不等 → `SYNC_WRITE_DENIED`,整次停止,journal 残留)→ `ledger.json`(写 / 删)→ phase=ledger_written → 删 journal → 修剪备份。只改登记表(`--adopt`、仅 agents 变化)时不开事务,单文件原子替换。

- **文件权限**:更新已有文件保留其权限位;新建文件 0644;状态目录与状态文件 0700 / 0600。`modes.json` 让回滚重建被删文件时沿用原权限位。
- **托管块操作的 txn shaBefore / shaAfter 是整文件 sha**(计划器给的是块体 sha;执行层先算出写后全文再填)。
- **幂等运行不拿锁**:`--write` 先无锁规划,计划为空(无写操作、登记表不变)直接返回,零写入、零 mtime 变化(含目录项);有东西要写才拿锁,并在锁内重新读登记表 / 磁盘、重新规划。
- **锁**:`sync/lock`,pid + 开始时间 + nonce;持锁进程还在 → 退出 4 `SYNC_LOCKED`(超过 15 分钟 TTL 也只报不杀);进程已不在或内容损坏 → 回收。S7c-B 起 sync 锁与 update 锁同用 `createExclusive`(见 §19.5);回收协议本身仍**不是严格互斥**(两个回收者先后删除的竞态靠提交点前 `assertHeld` 复核 nonce 兜底)。K6 补齐 `assertHeld` 覆盖:`--rollback`、`--resume`、仅改登记表的 `applyPlan` 路径此前拿了锁却不复核,现与常规 sync 一样在每个写出口前复核;另在写备份前、journal 状态推进前、删 journal 前、修剪备份前也复核(`test/sync/lock-lost.test.ts`)。
- **`--resume`**:恰好一个残留 journal 且 `backups/<id>/complete` 在,才继续;每个文件当前 sha 必须等于写前或写后(写后的跳过),否则 `SYNC_TXN_INCOMPLETE`;写完后登记表、删 journal、修剪备份。不需要 payload。没有残留事务时是空操作(退出 0)。
- **`--rollback <id>`**:id 是残留事务(放宽:每个文件当前 sha 等于写前**或**写后,写后的还原;登记表同理)或已收尾事务(严格:每个文件与登记表当前 sha 都等于该事务写入后的 sha)。任一前提不成立,或备份缺失 / 内容 sha 对不上 → `SYNC_ROLLBACK_MISMATCH`,整次不写。回滚本身是一个有 journal 与备份的事务(`action=rollback`,可再回滚);先文件后登记表。回滚残留事务成功后删除该事务的 journal。
- **备份保留**:成功后只保留 id 最大(时间最新)的 `SYNC_BACKUPS_KEPT`(5)个 `backups/<id>/`;有 journal 的事务永不修剪。
- **卸载时块的删除**:块的删除是追加的逆操作——块在文件尾、前面是追加时加的空行分隔时拿掉那一个分隔换行。原文以单个 `\n` 结尾(含空文件、`created_file` 文件)的文件**逐字节还原**;原文无结尾换行或以多个空行结尾的文件会差一个换行(已知残余;要精确还原用 `--rollback`)。
- **sync 隐式创建的目录**:`home-fs` 写文件时隐式创建缺失的父目录;卸载 / 回滚删文件后,沿父目录向上 `removeDir` 空目录,止于 home-fs 的目录条目边界——能删的是严格位于条目内部的目录(如 `.claude/skills/<name>/`、`.agents/skills/<name>/`、`.claude/rules/agent-kit/paths/`)。**条目目录本身及其上级**(`.claude`、`.claude/skills`、`.claude/rules`、`.claude/rules/agent-kit`、`.codex`、`.codex/agents`、`.pi`、`.pi/agent`、`.agents`、`.agents/skills`、`.local/state/agent-kit/**` 等)home-fs 不允许删除,装 → 卸之后会留下**空目录**。条目目录可安全推定为 sync 所建:目录已存在而目标文件不在 → 计划器按外来拒绝,所以我们登记的文件所在的条目目录必为我们创建(用户后来往里放了文件则 `rmdir` 失败、原样保留)。
- **「装 → 卸后受管路径树哈希逐字节一致」的判据**(S8 的 A25 同此):比较「文件集合(相对路径 + 权限位 + 内容 sha256)」,忽略状态目录 `.local/state/agent-kit/**`(含 `backups/`,它保存着可回滚的写前全文);目录只要求「新增的目录全是空目录」。即:不含空目录的文件树逐字节一致。

#### 19.2.2 状态目录收紧(S10-a,D14 的处置;零写入口径里允许的唯一一处目录权限例外)

用户拍板:真实 HOME 下 D14 报 `mode_not_0700` 时,处置方式是 **sync 自动把状态目录收紧到 0700**;doctor 本身仍只读、只报告。

- **对象**:只有 `~/.local/state/agent-kit` 这一层(kit 自己拥有的状态目录),不碰其上级(`.local`、`.local/state`)、兄弟目录或目录里的任何文件。
- **条件**:权限位含任一组 / 其他位(`mode & 0o077 != 0`,即宽于 0700)才动,目标恒为 `0700`。已是 0700 不动;窄于 0700 且无组 / 其他位的(如 0500)不改,仍由 D14 `mode_not_0700` 报告。
- **不改并告警(不静默)**:任一路径段是符号链接或不是目录 → `SYNC_STATE_DIR_SKIPPED reason=link_or_not_dir`(实际上命令层更早的 `SYNC_PATH_SYMLINK` fail-closed 已先拦下,退出 3);属主不是当前用户 → `SYNC_STATE_DIR_SKIPPED reason=foreign_owner`。chmod 走 `O_NOFOLLOW|O_DIRECTORY` 的 fd 并核对 dev:ino 与 lstat 一致。
- **何时**:`sync` / `--adopt` / `--uninstall` 且计划 `status=ok` 时。`--write` 才改(幂等运行、无其它变更也会收紧);`--rollback` / `--resume` 不收紧。计划 `refuse-all`(退出 3)/ `not-run`(退出 4)时不写;`status=ok` 但有外来文件被跳过(退出 1)属部分执行,照常写入与收紧。
- **干跑**:不改(计划被拒时干跑仍会报告该目录的状态),只在 stderr 报 `SYNC_STATE_DIR would_tighten from=0755 to=0700`;写入后报 `SYNC_STATE_DIR tightened from=0755 to=0700`。**stdout 与 `--json` 的固定键集合不变**。
- **零写入口径**:这是 §12.1 / A5 零写入验收里允许的一处例外:仅限 `sync --write`、仅限状态目录自身的 mode 位;干跑与 doctor 仍零写入。幂等:收紧后重复 sync 不再有任何写入或输出。
- **写出口**:`src/io/home-fs.ts` 的 `tightenKitStateDir`,命令层经 `src/sync/apply.ts` 的 `tightenStateDir`;测试 `test/sync/state-dir-tighten.test.ts`。

### 19.3 `doctor`

```
agent-kit doctor [--json] [--only <id>]… [--online] [--home <dir>]
```

**默认零写入、零网络**(进 A5 命令清单)。实现(S5):`src/doctor/{types,checks,collect}.ts` + `src/commands/doctor.ts`;检查是纯函数,探测层只用只读 API,不 import `src/io/net.ts` / home-fs / 子进程(静态闭包里的 `safe-fs` 仅经 S4 既有链 `payload-load → build/payload → render/out-layout` 进入,行为上零写入由快照测试证明)。`--home` 同 `sync`:只收真实 HOME 或 KIT_TMP 之内(否则退出 2 `home_not_allowed`)。

**`--online`(S5 订正)**:本块不实现联网。传了 `--online` 且选中 D12 时,D12 记 `n_a`(`online_unavailable`)、stderr 一行 `DOCTOR_ONLINE_UNAVAILABLE`、退出 4;S7c 之后再接「多读一次 registry、不写缓存」。不影响其它检查。

输出只含 id、枚举、计数、版本号、sha 前缀与写死的受管相对路径(`~/<HOME 写入表内路径>[#块id]`);不含文件内容、摘录、绝对路径、用户名。每个检查固定六个键 `id` / `status`(`ok | warn | fail | n_a`)/ `result`(该检查自己的枚举)/ `counts` / `facts` / `items`;`--json` 为 `{schema_version, summary, checks[]}` 的 canonical JSON(`checks` 恒 18 项(A6 增 D17,见 §20.17;订正 20.17-8 ④;§21 W0-29 ⑥ 增 D18)、按 id 升序,`--only` 时只含所选)。终端另有一道泄漏闸:输出里若出现 HOME / KIT_TMP / 状态目录 / 仓库根的绝对路径,整份输出作废,退出 3 `DOCTOR_FAIL_CLOSED reason=output_leak`。

| id  | 检查                                                                                                                                           | `result` 取值(括号内为 `status`)                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D01 | 运行时 node ≥ 22;启动器状态(bootstrap 版本 / current 版本 / 是否正在用 current;启动器未安装按 `not_installed`)                                 | `ok`(ok)、`node_too_old`(fail)、`launcher_broken` / `current_unrecorded` / `hook_update_tmp_missing`(warn;D-AU2,§20.19)                                                                                                                                                                                                                                                                                                   |
| D02 | 安装完整性:current 逐文件 sha 对照 `integrity.json`;`integrity.json` 自身对照 `state.json` 的外部锚点                                          | `no_current`(n_a)、`ok`、`extra_files`(warn)、`current_unsafe` / `integrity_missing` / `integrity_invalid` / `file_mismatch` / `anchor_missing` / `anchor_mismatch`(fail)                                                                                                                                                                                                                                                 |
| D03 | payload manifest 可解析、逐文件 sha 一致                                                                                                       | `no_payload`(n_a)、`ok`、`payload_invalid`(fail)                                                                                                                                                                                                                                                                                                                                                                          |
| D04 | 登记表存在、可解析、无残留 txn                                                                                                                 | `ok`、`not_installed`(warn)、`ledger_invalid` / `txn_residual`(fail)、`ledger_unreadable`(fail,退出 3)                                                                                                                                                                                                                                                                                                                    |
| D05 | 每个登记条目:ok / drifted / missing / path_symlinked / hardlinked 计数(另有 `not_regular`、`block_corrupt` 两个键)                             | `no_ledger`(n_a)、`ok`、`issues`(drifted / 链接 / 非常规 / 块损坏 → fail;只有 missing → warn)                                                                                                                                                                                                                                                                                                                             |
| D06 | 托管块:intact / drifted / corrupt / missing 计数(登记表块 ∪ payload 将装的块;后者只有 corrupt 才计)                                            | `no_blocks`(n_a)、`ok`、`issues`(drifted / corrupt → fail;missing → warn)                                                                                                                                                                                                                                                                                                                                                 |
| D07 | 待同步:会新增 / 更新 / 删除几项(默认同步集合 ∪ 登记表里出现过的 agent,经 `planSync`)                                                           | `no_payload`(n_a)、`in_sync`(ok)、`pending`(warn)、`blocked`(fail:计划整次被拒,`items` 为稳定码)                                                                                                                                                                                                                                                                                                                          |
| D08 | 外来冲突计数与条目 id(同一份计划)                                                                                                              | `not_evaluated`(n_a)、`ok`、`unmanaged_only`(warn)、`foreign`(fail)                                                                                                                                                                                                                                                                                                                                                       |
| D09 | 遮蔽:`AGENTS.override.md`、`PI_CODING_AGENT_DIR`、claude 用户级 rules 加载(P-Q1 仍为 assumed)                                                  | `ok`、`shadowed` / `assumed`(warn;只有计划 / 登记表里有 `.claude/rules/agent-kit/` 文件时才 assumed)                                                                                                                                                                                                                                                                                                                      |
| D10 | 预算:按**落盘后的整个文件**(现有内容与 payload 托管块合并之后)算 codex / pi 字节数,对照 `kit.toml`                                             | `nothing_measured`(n_a)、`ok`、`warn`(超 `max_bytes` 或达到阈值)、`over`(fail:超过数字型 `hard_limit`)                                                                                                                                                                                                                                                                                                                    |
| D11 | 探针:payload 里带 `conditional` 的文件个数;各 agent `tested_versions` 是否为空                                                                 | `ok`、`untested`(warn:在用的 agent 为空)、`pending_probes`(warn)                                                                                                                                                                                                                                                                                                                                                          |
| D12 | 更新:开关、pin、上次检查时间与结果码、可用版本、锁、残留 staging、`max_seen_version`、registry 是否镜像(只读 `state.json` 与 `config.toml`)    | `no_state` / `online_unavailable`(n_a)、`ok`、`last_check_failed` / `staging_residue` / `update_available`(warn)、`state_unreadable`(fail,退出 3)                                                                                                                                                                                                                                                                         |
| D13 | hook:套件目前不渲染 hook,恒 `n_a`                                                                                                              | `no_hook_rendered`(n_a)                                                                                                                                                                                                                                                                                                                                                                                                   |
| D14 | 状态目录权限:`~/.local/state/agent-kit` 为 0700、非链接、属主为当前用户(doctor 只读只报;`sync --write` 会把宽于 0700 的收紧到 0700,见 §19.2.2) | `absent`(n_a)、`ok`、`mode_not_0700` / `foreign_owner`(fail)、`link_or_not_dir`(fail,退出 3)                                                                                                                                                                                                                                                                                                                              |
| D15 | LLM 门:`egress` 取值、`allow_unverified` 槽位数、今日冷却标记数(只读覆盖层与 `.state/llm-cooldown/`,不清扫过期标记)                            | `no_overlay`(n_a)、`ok`、`egress_on` / `allow_unverified` / `overlay_invalid`(warn)                                                                                                                                                                                                                                                                                                                                       |
| D16 | 最近一次自动同步记录(`UpdateState.last_auto_sync`:outcome、原因码、计数)——② B 追加                                                             | `none`(n_a)、`applied`(ok)、`declined` / `failed`(warn)、`state_unreadable`(fail,退出 3)                                                                                                                                                                                                                                                                                                                                  |
| D17 | 自动 RSI(A6,R20-17.19):采集面(配置 / 状态 / 待审 / 暂存)与钩子面(`~/.local/state/agent-kit/hooks/` 账本、残留 journal、漂移)合成;只读、不拿锁  | 采集面与钩子面取严重度最高者(并列取采集面):`absent` / `disabled` / `none`(n_a)、`ok`、`stopped` / `armed` / `breaker_open` / `staging_run_limit` / `unreadable_runs` / `run_scan_truncated` / `run_scan_budget` / `dismissed_invalid` / `notice_invalid` / `notice_full` / `hooks_residue` / `hooks_drifted` / `hooks_target_unsafe`(warn)、配置或状态原因码 / `hooks_ledger_invalid`(fail,退出 1,不新增顶层 fail-closed) |
| D18 | worker 安全残余(§21 W0-29 ⑥):`peekRsiLock` / `log.jsonl` 末尾 / `state.json` / `canary.json` / B、U 标记的只读检视;只读、不拿锁                | `absent`(n_a:未配置 / 已禁用 [rsi])、`ok`(无信号)、`lock_starvation` / `safety_breaker_inject` / `p_heartbeat_approx`(warn,取首个命中信号,`items` 列全部)、`unreadable`(warn:监测读不到,含配置有问题)                                                                                                                                                                                                                     |

D05 / D06 复用 S3 的 `preflightEntry` / `currentOf`,D07 / D08 直接用 `planSync` 的计划,不另写第二套漂移判定(`test/doctor/consistency.test.ts` 与卸载模式计划对拍)。

退出码:0 = 只有 ok / warn / n_a;1 = 有任一 `status=fail`(drifted / corrupt / over 等),stderr 逐项 `DOCTOR_CHECK_FAILED check=<id> result=<码>`;2 = 用法错误(`DOCTOR_USAGE reason=unknown_arg|bad_check_id|home_not_allowed`);3 = doctor 自身 fail-closed(`DOCTOR_FAIL_CLOSED reason=state_unreadable|state_dir_unsafe|output_leak`:状态目录路径上有符号链接 / 不是目录 → `state_dir_unsafe`,此时 D04–D08、D12、D16 不读,记 `skipped_state_unsafe` 且仍退出 3,不因 `--only` 被放过;`state.json` / 登记表存在但读不了 → `state_unreadable`);4 = 用了 `--online`(`DOCTOR_ONLINE_UNAVAILABLE`,只影响 D12)。多项用 `combineExitCodes`(3 > 2 > 1 > 4 > 0)。

### 19.4 `update`

```
agent-kit update [--write] [--now] [--major] [--rollback] [--json] [--home <dir>]
```

- **默认干跑**:读一次 registry(只读网络请求),打印会装哪个版本、被哪条策略挡住;不写任何文件(不建状态目录、不记 `last_check_at`)。`--write` 才安装 / 回滚 / 记录检查结果。stdout 为 `current / channel / target / decision <码>[ detail=…][ remaining_hours=N]` 与 `would install <v>`(`--json` 为 canonical JSON,键固定:`mode, dry, channel, current, target, decision, detail, cooldown_remaining_hours` 及安装后的 `installed, anchor, gc_removed, gc_failed`);安装成功多一行 `installed <v>` 与锚点前 12 位。
- `--home <dir>`(S7c-A 追加,与 `sync` / `doctor` 同):只接受真实 HOME 或 `KIT_TMP` 之内的目录,否则 `UPDATE_USAGE reason=home_not_allowed`;`config.toml` / 状态 / 安装目录 / TUF 缓存都在该 HOME 下。
- `--now`:本次忽略冷却期,其余校验(sha512、provenance、防降级、同 major)照旧。`--major`:允许跨 major,需要 `--write`(`major_requires_write`)。`--rollback`:把 `current` 切回保留的上一版本并记入 `bad_versions`,需要 `--write`(`rollback_requires_write`);只能切到本地保留的版本。
- **环境来源(S7c-B 订正 S7c-A 的接线缺口)**:真实入口 `main(argv)` 不注入 `env`,命令上下文里没有 `ctx.env`;`update` 命令与 worker 在 `ctx.env` 缺省时改从进程环境取**收窄的具名键**(`RUN_SELF_ENV_PICK_RE`:`KIT_UPDATE_*`、`KIT_AUTO_*`、`KIT_TMP`、CI 变量、代理变量等,见 §19.7),此前这些变量在真实 CLI 里不生效。
- 内部入口 `agent-kit __update --background`(后台 worker,S7c-B 实装于 `src/update/worker.ts`,由 `src/cli.ts` 单独识别,不在 `COMMANDS`、不进 `--help`;只接受这一个精确形状,别的参数退出 2)不属于公开命令面;stdio 丢弃,日志只记稳定码(`update/log` 一行最近结果:`ok|skipped_gate|skipped_throttled|skipped_locked|failed`)。
- 退出码:0 已最新 / 计划已打印 / 已安装 / 被策略挡住(`cooldown`、`pinned`、`major_available`、`deprecated`);1 校验失败(`UPDATE_VERIFY_FAILED`)、防降级拒绝(`UPDATE_DOWNGRADE_REFUSED`);2 用法错误;3 fail-closed(状态目录不安全、状态 / 配置损坏、写出口拒绝、`current` 损坏);4 未执行(网络不可用 `UPDATE_CHECK_FAILED`、`UPDATE_NOT_READY`、`attestations_unreachable` / `trust_root_stale` / `tuf_unreachable`、锁被占 `UPDATE_NOT_RUN reason=locked`、没有可回滚版本 `UPDATE_NOT_RUN reason=no_previous|previous_missing`)。
- **实装(S7c-A)**:`src/update/{install,registry}.ts` + `src/commands/update.ts`。配置读 `~/.config/agent-kit/config.toml`(只读,损坏 → 退出 3 `config_invalid`),环境 `KIT_UPDATE_REGISTRY` / `KIT_UPDATE_PIN` 优先(`KIT_UPDATE_PIN` 非法 → 退出 3 `bad_pin`)。`KIT_UPDATE_REGISTRY` 可为 https registry 或 `file://<KIT_TMP 内目录>` 夹具(布局见 `src/update/registry.ts` 文件头)。`--write` 且策略放行时:拿 `update/lock` → **锁内重读状态与 packument、重新做一次 `decideUpdate`**(含该版本仍存在、未 deprecate)→ 安装;非安装的 `--write` 只拿锁记一次 `recordCheck`(锁被占就不记)。
- `--rollback --write`:零网络,锁内执行;`state.previous` 必须存在,`versions/<previous>` 必须通过**完整树校验**(`integrity.json` 的 sha256 等于 `previous.anchor`、`kit_version` 一致、树内无符号链接 / 特殊文件、文件集合与 `integrity.files` 严格相等、逐文件 sha256 + 字节数),否则不切(退出 3 `UPDATE_CURRENT_BROKEN` + `previous_invalid`)。成功后 `installed ← previous`、`previous` 清空、被回滚的版本进 `bad_versions`、`max_seen_version` 不降。回滚不做 gc(被回滚的版本留到下一次安装时清)。

稳定码:`UPDATE_USAGE`(`mode_conflict`、`major_requires_write`、`rollback_requires_write`、`bad_registry`、`registry_fixture_outside_tmp`、`unknown_arg`)、`UPDATE_CHECK_FAILED reason=<timeout|dns|connect|tls|http_<码>|too_large|parse|proxy|not_ready|attestations_unreachable>`、`UPDATE_VERIFY_FAILED reason=<integrity|provenance_missing|provenance_identity|bundle|attestations_unreachable|trust_root_stale|tuf_unreachable>`(后两者不进 `bad_versions`:问题在本地信任根 / TUF 网络,不在该版本;doctor 提示重装 bootstrap 或检查代理)、`UPDATE_DOWNGRADE_REFUSED`、`UPDATE_MAJOR_AVAILABLE`、`UPDATE_CURRENT_BROKEN`、`UPDATE_NOT_READY`、`UPDATE_FAIL_CLOSED`、`UPDATE_NOT_RUN`(S7c-A 追加:`locked` / `locked_over_ttl` / `deprecated` / `no_previous` / `previous_missing`)、`SYNC_PENDING`、`AUTO_SYNC_DECLINED`。失败原因绝不合并成一个笼统的码,也不吞(Hub 的教训)。

`UPDATE_USAGE` 另追加 `home_not_allowed`。`UPDATE_VERIFY_FAILED reason` 在原有取值之外追加(S7c-A):`trust_root_stale`、`tuf_unreachable`、`tar`(签名通过的 tarball 解包被严格 tar 读取器拒绝,`TAR_*` 细分只留在内部)、`package`(包内 `integrity.json` / `package.json` 与 tarball 不一致)、`smoke`、`host_denied`(镜像给的 tarball 地址不在允许主机内)、`bad_version`(干跑:目标已在 `bad_versions`)、`internal`(不认识的异常)。`last_result` 追加 `trust_root_stale`、`tuf_unreachable`、`deprecated`、`internal`、`rolled_back`。

**进不进 `bad_versions`(S7c-A 订正,取代 §19.5「任一校验失败 → 进 bad_versions」的笼统写法)**:只在「已认证的证据表明这个版本本身坏了」时拉黑。进:`provenance_identity`、`bundle`(验签器报告签名 / 证明无效)、`tar`、`package`、`smoke`(验签已通过,内容不一致或装不起来)、非镜像下 tarball 摘要与 `dist.integrity` 或已验签 subject 不符(`integrity`)、`provenance_missing`(版本发布已满 24 小时仍没有 SLSA 条目)。**不进**:`attestations_unreachable`、`trust_root_stale`、`tuf_unreachable`、网络类、本机 IO 错误 / 写出口拒绝、**镜像模式下** tarball 与已验签 subject 不符(镜像可以给垃圾,不能借此冻结真版本)、不到 24 小时的 `provenance_missing`(npm 半可见期,按 `not_ready`)、`internal`(验签器抛 `TypeError` / `RangeError` / `ReferenceError`:更像我们或依赖的缺陷,而不是 bundle 残缺的证据)、`deprecated`。

### 19.5 自动更新规则

- **节流**:24h 一次(`UPDATE_CHECK_INTERVAL_HOURS`);时钟往回走视为该检查了。时钟只决定检查频率,任何安全判断都不依赖本机时钟。
- **网络**:`GET <registry>/@chovizzz%2fagent-kit`(请求头 `Accept: application/json`,取完整 packument 而非精简版,否则没有 `time`),超时 5s、响应 ≤ 2MiB、不跟随跨主机重定向;主机白名单 = 配置的 registry 主机 + `registry.npmjs.org`。网络只经 `src/io/net.ts`。失败 TTY 下每天最多一行 `UPDATE_CHECK_FAILED reason=<码>`。
- **冷却期的时间来源**:`age = 响应 Date 头 − time[<v>]`,**两者都取自 npmjs 的 packument 响应**(用镜像时也到 npmjs 取;镜像的 `time` 与 `Date` 不作依据),**不用本机时钟**。冷却期起点取 `max(npmjs time[<v>], 已验签 SLSA bundle 的 Rekor integratedTime)`(决策 ㉔;integratedTime 由 Rekor 的 SET 背书,registry 一侧改不早它;没有 SET 背书时不取);`Date` 头缺失 / 不可解析、`time[<v>]` 缺失、或 `age < 0`,一律按「未满冷却期」处理(`cooldown`,fail-closed 不安装)。本机时钟只用于检查节流。
- **版本选择**:取 `dist-tags.<channel>`(通道名:稳定 `latest`,预发布 **`rc`**——release.yml 把预发布发到 dist-tag `rc`,设计稿旧称 `next` 作废;`UPDATE_CHANNELS` 已于 S7c-A 订正为 `['latest','rc']`,`policy.ts` 的 `channel` 类型同步);只在同一 major 内自动升,跨 major 只提示 `UPDATE_MAJOR_AVAILABLE`;`pin`(`X.Y.Z` 或 `~X.Y[.Z]`,或 `KIT_UPDATE_PIN`)限定范围;发布未满 `cooldown_hours` 不自动装;`max_seen_version` 只增不减;`bad_versions` 里的版本不再自动安装。优先级:`KIT_AUTO_UPDATE=0` > 环境变量 > 配置文件 > 默认。
- **npm 202 半可见期**:packument 已有新版本但 tarball 404 或缺 `dist.integrity` → `not_ready`,下一窗口再试,不算失败。
- **安装**(S7c-A 实装,`src/update/install.ts`):下载 tarball 到内存 → sha512 对 `dist.integrity`(非镜像必须相等;镜像只作提示)→ 取 npmjs attestations,先做未验签的 `verifyTarballBinding` 预检(**仅用于早退**)→ `verifyProvenance`(同一份 attestations 文档、同一份内存字节;**它的返回值是唯一信任源**)→ 冷却起点补强:`max(npmjs time[v], Rekor integratedTime)`,`Date` 头 / `time[v]` 缺失或 `age < 0` 一律按未满冷却期,`--now` 整体豁免 → **验签通过之后**才 `readTgz` 解包 → 包内一致性:`integrity.json` 过 schema、解出的文件集合与 `integrity.files ∪ {integrity.json}` 严格相等(多 / 少都拒)、逐文件 sha256 与字节数、`kit_version` 与 `package.json` 的 `name` / `version` 等于目标、路径全是可见 ASCII;`integrity.json` 原始字节的 sha256 即外部锚点 `installed.anchor` → 经 home-fs 写入 `staging/<token>/`(目录 0700)并**读回复核** → 冒烟 → `renameDir` 成 `versions/<v>` → `switchCurrent` → 写 `state.json`(`markInstalled` + `recordCheck`)→ gc 只保留 `UPDATE_KEEP_VERSIONS`(2)个版本(`installed` 与 `previous`;`current` 指向的永不删;只清名字是合法 semver 的普通目录,清不掉不让安装失败)。不执行任何包内代码、不跑 lifecycle 脚本。失败一律删 staging,哪些进 `bad_versions` 见 §19.4。
- **冒烟**:静态(S7c-A)——`package.json.bin` 指向 `dist/` 下的文件、该文件存在、~~权限 0755~~(**D-AU3 订正,§19.9.1**:不看权限位,npm pack 的真实 bin 是 0644;staging 里统一设 0755 并读回核对)、以 `#!` 开头。真执行(S7c-B)——`InstallDeps.smoke({home, stagingAbs, version})` 由 `launcher.ts` 的 `smokeCandidate` 实现(正式的 `update` 命令默认注入;测试里 `createUpdateCommand(deps)` 不传则只做静态冒烟):在静态冒烟与读回复核之后、`renameDir` 之前,经 `runSelf` 的 candidate 目标跑 `staging/st-<hex>/dist/cli.js --version`,要求退出 0 且 stdout 去空白后**恰为目标版本号**(超时 15s);任一不满足 → `smoke`(进 `bad_versions`,staging 删除,`current` 不动)。冒烟发生在切换之前,所以没有「未冒烟的版本短暂成为 current」的窗口。
- **current 与状态的一致性**:先 `switchCurrent`、再写 `state.json`;写状态失败 → 把 `current` 切回切换前的版本(首次安装则撤掉链接),退出 3;连切回都失败 → `UPDATE_CURRENT_BROKEN` + `current_broken`。判据(供启动器 / doctor D02):`state.installed.version` 等于 `current` 解析出的版本目录名,且 `sha256(current/integrity.json)` 等于 `state.installed.anchor`;不满足就不要信 `current`。每个提交点(改名、切换、写状态)前都会复核锁文件里的 nonce 仍是自己的(`lock_lost`)。
- **启动器(S7c-B,`src/update/launcher.ts`;根入口 `cli.ts` 惰性加载它)**:`KIT_LAUNCHED` 已设(且不是 `0`)→ 不启动(防递归;**D-AU1 口径订正,§20.19**:判定改用 `truthyEnv`——已设、trim 后非空、不是 `0` / `false`,`false` / 纯空白此前算「已启动」、现与 `autoUpdateGate` 统一视为未设;递归防护由 `runSelf` 强制子进程 `KIT_LAUNCHED=1` 兜住,不受影响)。否则读 `state.json`:没有 `installed` → 静默用自己。有则依次核对,**任何一环不符 → 退回自身并 stderr 一行 `UPDATE_CURRENT_BROKEN reason=<state|current|version_mismatch|version|anchor|tree|<runSelf 拒绝原因>>`**:① `currentVersionOf` 解析出的版本目录名等于 `state.installed.version`;② 该版本目录通过 `verifyInstalledTree`(完整树校验:`sha256(integrity.json)` 等于 `state.installed.anchor`、`kit_version` 一致、无链接 / 特殊文件、文件集合与逐文件摘要一致);③ 版本比较:`current` **严格高于**自身且 major 相同才启动(相等 / 更低 / 跨 major 都用自己,且不算损坏)。通过后 `runSelf({target:{kind:'current', version}})` —— runSelf 内部**再按 `versions/<该版本>` 复核**目录名与 `dist/cli.js`,spawn 的是解析后的版本目录里的真实路径而不是 `current` 链接(校验与执行之间 `current` 被切走 → `version_mismatch` 拒绝)。子进程一旦 spawn 成功,无论退出码是多少都不再回退(否则用户命令会执行两遍);信号退出按 128+n。只有「没能 spawn」才退回自身。启动器本身的任何异常同样退回自身。**(D-AU1,§20.19)** 上述 ①②③ 与 `KIT_LAUNCHED` 防递归、state 三态的判定由零网络的共享函数 `decideCurrent`(`src/update/installed.ts`)实现,启动器的 `launchCurrent` 与钩子入口的 `forwardHookToCurrent` 调用**同一个函数**(测试对拍);钩子入口转发时不输出 `UPDATE_CURRENT_BROKEN`。
- **后台 worker(S7c-B,`src/update/worker.ts`)**:前台命令结束后(此时不阻塞用户),启动器的 `scheduleBackground` 在以下条件全部满足时起 `agent-kit __update --background`:`KIT_AUTO_UPDATE` 未关、`KIT_LAUNCHED` 未设(被启动的那份子进程不调度,由外层父进程调度,所以一次前台命令至多起一个)、非 CI、stdout 与 stdin 是 TTY、命令存在且不是 `check|build|__update`(只带 `--version` / `--help` 的调用不算)、24h 节流到期(时钟往回走视为到期)。worker 以 `detached`、stdio 丢弃、`unref` 启动,**TMPDIR 指向 spawn 之前创建并复核过的 `~/.local/state/agent-kit/update/tmp`**(0700、属主是自己、链上无符号链接,否则不启动;tuf-js 联网刷新会在 `os.tmpdir()` 建临时目录)。谁来跑:有效 `current`(通过上面的锚点 / 完整树校验)→ 由 current 起;否则(首次安装、刚用 npm 全局装的引导版本)→ `runSelf` 的 `self` 目标,即「本模块所在包的 `dist/cli.js`」,它是当前进程自己的代码,信任不高于当前进程。worker 内部:摘掉自带的 `KIT_LAUNCHED` 再判开关(`autoUpdateGate`,含 `config.update.auto_install`)→ 节流 → 复用 `update --write` 的完整流程(锁内重读状态与 packument、重新决策、验签、冒烟、切换);**worker 走「锁优先」**:`update` 命令在给了 `proceedInLock`(即后台 worker)时,先拿 update 锁、重读状态、再查一次节流,**之后才第一次访问 registry**;所有检查结果(含 up_to_date / cooldown 等非安装)都在锁内记录。排队的两个 worker 因此不会各自先联网再抢锁。拿不到锁:静默结束,日志记 `skipped_locked`,**不无锁改写 `state.json`**。worker 本身绝不输出;自动同步被拒的提示由下一次 TTY 前台命令在命令结束后读 `last_auto_sync` 补出一行 `AUTO_SYNC_DECLINED reason=<码>` + `SYNC_PENDING`(每条记录只提示一次,靠 `last_notice_at` 记账)。
- **代理 / TUF(S7c-B)**:`runSelf` 在环境里有代理变量(`HTTPS_PROXY` / `HTTP_PROXY` 及小写;`NODE_USE_ENV_PROXY=0|false` 视为显式关闭、`=1|true` 视为开启)且 Node ≥ 24.5 时给子进程加 `--use-env-proxy`(execArgv 之首);Node 不够新则**不硬传**(旧 Node 不认该选项),此时 tuf-js 刷新失败仍是 `tuf_unreachable`(fail-closed,绝不降级成跳过验签)。`runSelf` 不继承父进程的 `execArgv`。局限:这只作用于 runSelf 起的子进程(后台 worker、被启动的新版本、冒烟);用户前台直接运行的 bootstrap 进程不受影响,手动 `update --write` 在代理环境下是否带 `--use-env-proxy` 取决于用户怎么启动 node。同理,受控 TMPDIR 只覆盖后台 worker,前台 `update --write` 的 TUF 刷新仍用系统临时目录(保留的现状);冒烟子进程不传 TMPDIR(固定 `--version`,不联网、不建临时文件)。
- **锁**:(S7c-B 起 `sync/lock` 与 `update/lock` 用同一原语、同一回收规则:空文件且创建不满 10 秒按「正在写」、持锁 pid 在则不回收、损坏内容回收前复读确认;锁序固定 **update → sync**,手动 `sync` 不拿 update 锁;sync 事务在写 journal、每个文件、提交登记表之前都 `assertHeld()` 复核 nonce,锁被陈旧锁回收竞态夺走则停手,退出 4 `SYNC_LOCKED`——这只缩小窗口,回收协议本身仍非严格互斥,见下「已知残余」)`update/lock`(home-fs `createExclusive` = `O_CREAT|O_EXCL|O_NOFOLLOW`,内容 `{pid, started_at, nonce}`,0600,TTL 15 分钟);拿不到锁:`--write` 退出 4 `UPDATE_NOT_RUN reason=locked`(后台 worker 静默跳过并记 `skipped_locked`)。pid 已不在 → 回收(删除前复读确认仍是同一把);pid 在但超 TTL → 只报不杀(`locked_over_ttl`);内容损坏且创建不满 10 秒按「正在写」处理,超过则回收。已知残余:两个回收者先后删除的竞态靠提交点前的 nonce 复核兜底;pid 被无关长寿进程复用时,锁会一直报 `locked_over_ttl`(sync 锁同理报 `SYNC_LOCKED`),需要用户手工删 `update/lock`(或 `sync/lock`);doctor / 文档的人工处理提示就是这一句,没有自动清除(自动杀 / 删可能误伤真实持锁者)。
- **遥测**:无。唯一对外请求是向 registry 拉 packument / attestations / tarball。
- **文件位置**(HOME 相对):`.config/agent-kit/config.toml`(`UserConfig`,只读,sync / update 不写);`.local/state/agent-kit/sync/{ledger.json,txn/,backups/,lock}`;`.local/state/agent-kit/update/{state.json,lock,log}`;`.local/share/agent-kit/{versions/,current,staging/}`。目录 0700、文件 0600。
- **来源证明验签(S7a,`src/update/provenance.ts`;用户决定用官方完整 `sigstore` 包)**:`verifyProvenance` 只接受外层 predicateType = SLSA v1 且 `payloadType = application/vnd.in-toto+json` 的**恰好一条** bundle,对它验签(Fulcio 链 + Rekor SET / 包含证明 + DSSE),身份用 Fulcio 证书 SAN `https://github.com/chovizzz/agent-kit/.github/workflows/release.yml@refs/tags/v<version>` + issuer `https://token.actions.githubusercontent.com` 钉死;🔴 sigstore 的 `certificateIdentityURI` 是**未锚定正则**,所以传 `^<转义>$` 并对返回的 identity 再做精确相等复核。验签后,**同一份已验签 payload** 的 subject 名必须是 `pkg:npm/%40chovizzz/agent-kit@<v>`、`digest.sha512` 必须等于内存里 tarball 的 sha512,`predicate.buildDefinition.externalParameters.workflow.{repository,path,ref}` 必须与 SAN 一致。`timestampThreshold` 绝不传 0(完整 sigstore 不暴露该选项,另加自查:bundle 必须带时间戳证据)。原因码:`ok`、`provenance_missing`、`provenance_identity`、`bundle`、`integrity`、`trust_root_stale`、`tuf_unreachable`;subject 名不符(换版本重放)归 `provenance_identity`。
- **sigstore 的缓存写入例外(只此一处)**:`provenance.ts` 内 sigstore / tuf-js 往 `tuf.cachePath` 写 TUF 元数据(root / timestamp / snapshot / targets / trusted_root),**不经 home-fs,范围仅限 `tuf.cachePath`**(安装器给 `~/.local/share/agent-kit/` 下的专用子目录,在 `HOME_WRITE_TABLE` 的 kit 条目内)。联网刷新时 tuf-js 另会在 `os.tmpdir()` 下建临时目录并在下载后删除;离线(`forceCache` 且缓存有效)零临时文件、零联网。其余路径(真实 HOME、默认缓存目录 `appdata`)不写,`test/update/provenance-tuf.test.ts` 断言。
- **TUF / 代理 / 离线**:tuf-js 用全局 `fetch`,**不读 `HTTPS_PROXY`**,除非进程带 `--use-env-proxy`(Node ≥ 24.5;实测带与不带行为不同);只能走代理的网络里不带该开关,刷新失败 → `tuf_unreachable`(fail-closed,绝不降级成跳过验签)。联网刷新约 1.5s,`forceCache` 命中缓存约 25ms。sigstore 5 **不支持**直接传入 `trusted_root.json`,随包固定信任根不能作回退;唯一的可选回退是用户配置显式允许的 `fallbackToCache`(联网刷新失败后用仍在有效期内的缓存重试)。缓存元数据过期(timestamp 约 7 天)时 `forceCache` 仍会尝试联网续期。`sigstore` 的 engines 为 `^22.22.2 || ^24.15.0 || >=26.0.0`(本包 `>=22`),在更老的 Node 上行为未保证。S7b 打包进 dist 后 `dependencies` 清空。
- **严格 tar 读取器(`src/update/tar.ts`)**:内存字节进、文件清单出;只接受 `package/` 下的普通文件与目录,拒绝符号链接 / 硬链接 / 设备 / FIFO / GNU 长名 / 全局 pax / 绝对路径 / `..` / `.` 段 / 空段 / 反斜杠 / 盘符 / NUL / 非 UTF-8 / 重复(含大小写与 Unicode 归一后折叠)/ 文件目录同名冲突;gzip 必须完整(截断、多余尾部、多成员、CRC / ISIZE 错均拒);限制单文件 / 总大小 / 条目数 / 路径长度 / 解压比;权限归一为 0644 / 0755。稳定码 `TAR_*`。

### 19.6 `auto_sync = "safe"` 的机器可判条件(决策 ②B)

自动同步只在更新安装成功之后、由同一 worker 评估,**一次评估一份 payload**。**执行不变量:先拿 sync 锁,再重新读取登记表、检查残留 txn、生成计划并逐条验证下表条件;写入前复核每个目标的内容指纹与路径安全属性,并确认被重扫的内容就是实际写入的内容(同一份内存字节)。**先判断后拿锁是不允许的。**以下全部成立才应用**,任一不成立 → 整次不应用,退回 `SYNC_PENDING` 提示,并把原因写进 `UpdateState.last_auto_sync`(`outcome=declined`,`reasons` 取 `AUTO_SYNC_DECLINE_REASONS`),stderr 一行 `AUTO_SYNC_DECLINED reason=<码>`。不存在「部分应用」。

| 条件(须全部为真)                                                                                                                                 | 不成立时的原因码                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| `update.auto_sync = "safe"` 且 `KIT_AUTO_SYNC` 不是 `0`(否则根本不评估、不留记录)                                                                | (不评估)                           |
| 登记表已存在且可解析——用户必须先手动跑过 `sync --write`;**自动同步永远不做首次安装**                                                             | `not_installed` / `ledger_invalid` |
| 无残留 txn                                                                                                                                       | `txn_incomplete`                   |
| 新 payload 与登记表的 `kit_version` 同一 major                                                                                                   | `major_changed`                    |
| 计划中没有漂移条目                                                                                                                               | `drifted`                          |
| 计划中没有外来冲突(`SYNC_TARGET_FOREIGN` / `SYNC_UNMANAGED_IN_OWNED_DIR`)                                                                        | `foreign_conflict`                 |
| 没有共用路径冲突                                                                                                                                 | `shared_path_conflict`             |
| payload 的 `files` 全部是 instructions 类(`kind ∈ rules \| skill \| subagent`);**只要存在一个 `executable` 条目就拒,不论是否在计划内**           | `executable_in_payload`            |
| 计划中新建 / 更新的文件,其 `atoms` 里没有 `strength = must`(删除操作不受此限)                                                                    | `must_atom`                        |
| 本地对新内容重扫干净:危险话术(`scanDangerousPhrases`)+ 不可见字符(C1 / C1b);**依赖先修好话术检测极性(backlog 遗留 ①),未修好前实现不得启用 safe** | `rescan_dirty`                     |
| payload 的 `integrity.json` 逐文件核对通过,且其 sha256 等于安装时记下的外部锚点                                                                  | `integrity_unverified`             |
| 计划涉及的 agent 都已出现在登记表条目的 `agents` 里(不自动扩大 agent 集合)                                                                       | `agent_set_expanded`               |
| 计划操作数 ≤ `AUTO_SYNC_MAX_OPS`(20)                                                                                                             | `too_many_ops`                     |
| 预检通过(无符号链接段、硬链接、非常规文件、corrupt 块)                                                                                           | `precheck_refused`                 |
| 拿到 sync 锁                                                                                                                                     | `locked`                           |

**实装(S7c-B,`src/update/autosync.ts`,由 update 命令的 `afterInstall` 钩子在安装成功、仍持 update 锁时调用)**:先 `acquireLock`(sync 锁;拿不到 → 记 `declined locked`,别人的锁不动)→ **锁内**读登记表 / 查残留 txn → `verifyInstalledTree(新版本目录, {anchor, version})` 且 `loadPayload` **实际读到的 `integrity.json` 字节的 sha256 等于锚点**(`LoadedPayload.integritySha256`,S7c-B 追加字段;校验与加载读的是同一份)→ 生成计划(**agent 集合取登记表条目 `agents` 的并集**:不扩大,空集合不回退默认集合;共用路径上的 agent 另按「同一 path+block 条目自己的 `agents`」逐条再核)→ `evaluateSafeAutoSync` → 通过后**写入前再取一次磁盘快照、重新规划、重新验证**,两次的计划指纹(每个操作的 op / path / block / 写前后 sha / agents、登记表动作与 sha、残留 txn)与**每个将被写的目标的整文件文本**必须逐项一致,否则 `declined drifted`(用户在托管块之外的改动也算)→ 用**同一份内存里的 `LoadedPayload`** 执行与手动 `sync --write` 相同的事务(可 `sync --rollback`)。计划无事可做 → 不留记录;`failed`(执行中抛错)不改变已提交的安装结果、不 `markBad`,残留事务留给 `sync --resume` / `--rollback`。`last_auto_sync` 由 update 命令在同一把锁内写进 `state.json`。启用的前置条件「话术检测极性(backlog ①)」:`test/sync/safe.test.ts` 与 `test/update/autosync.test.ts` 的 `rescan_dirty` 用例钉着 `curl … | sh` 与不可见字符被拒;评审时仍以 backlog ① 是否关闭为准。

其它约束:只处理 `target=home`;使用与手动 `sync --write` 完全相同的事务与备份(可 `sync --rollback`);可执行类(hook、settings 等)**永远不自动应用**,将来即使渲染出来也要 `sync --write --allow-executable` 并在 TTY 确认;`doctor` D16 显示最近一次记录。

> **v3.1 修订(§21.18 第 7、8、9 条,V2 生效)**:上表条件全部保留、只追加:评估时机新增「本机 payload 变化后」(rsi worker 持 `rsi/lock` 后再拿 sync 锁);新增条件 `[rsi.auto] enabled = true`、差异只落在 `origin=auto_rsi` 文件(`local_non_auto_diff`)、差异文件都对应 `stable` 候选(`candidate_not_stable`)、不在 `auto_paused`(`auto_paused`);本机 payload 的锚点信任来源是本机 kit,与包 payload 的 npm 来源证明不同(R21-8.2)。「可执行类永远不自动应用」不变,E1 不经 sync(§21.16)。另新增只删除自动产出的撤销路径 `syncRevoke`(R21-9.3)。

### 19.7 写出口、lint 授权闸与 exec 白名单条款

**`HOME_WRITE_TABLE`**(`src/contracts/sync.ts`,写死,12 条,按 path 字节序;`test/contracts/sync-update.test.ts` 断言它等于 `adapters/*/managed-targets.json` 的并集加两个本套件目录,多一条少一条都红):

| 路径(HOME 相对)              | 类型 | 归属    | 声明的 adapter  |
| ---------------------------- | ---- | ------- | --------------- |
| `.agents/skills/`            | dir  | adapter | codex, kimi, pi |
| `.claude/agents/`            | dir  | adapter | claude          |
| `.claude/rules/agent-kit/`   | dir  | adapter | claude          |
| `.claude/skills/`            | dir  | adapter | claude          |
| `.codex/AGENTS.md`           | file | adapter | codex           |
| `.codex/agents/`             | dir  | adapter | codex           |
| `.config/opencode/AGENTS.md` | file | adapter | opencode        |
| `.kimi-code/AGENTS.md`       | file | adapter | kimi            |
| `.kimi-code/agents/`         | dir  | adapter | kimi            |
| `.local/share/agent-kit/`    | dir  | kit     | —               |
| `.local/state/agent-kit/`    | dir  | kit     | —               |
| `.pi/agent/AGENTS.md`        | file | adapter | pi              |

S7c-A 给 home-fs 追加三个原语(都走同一套「表内 + planScope + 逐段 lstat」校验):`createExclusive`(独占创建,已存在 → `HomeExistsError`,锁用)、`renameDir`(目录改名,目标须不存在,改名前后核对目录身份 dev:ino;残余:POSIX 目录 rename 会覆盖空的目标目录而 Node 无 no-replace 选项,故只在调用方持 update 锁时成立)、`switchCurrent(ctx, version | null)`(`current` 位置固定为 `.local/share/agent-kit/current`;目标由原语按 semver 拼成相对串 `versions/<version>`,调用方不能传路径;`versions/<version>` 须是真实目录、`versions` 与各上级不得是链接;临时符号链接 → rename 覆盖 → `readlink` 精确比对并核对 `realpath(current)` 严格位于 `realpath(versions)` 内;既有 `current` 必须是符号链接,是文件 / 目录则拒,指向别处的链接被覆盖即自愈)。`dev:ino` 复核只用于缩小窗口,不作为身份保证:Linux(ext4 等)会立即复用刚释放的 inode 号,「删除后同号重建」能通过这一步复核。安全性由 rename 后的 `readlink` / `realpath` 复核和启动时的 `verifyInstalledTree` 保证;同用户并发改写属于 §5 已接受的残余。

> **N1 订正(R20-15.5–15.7)**:本表增加归属 `kit-hooks` 的三条(`.claude/settings.json`、`.codex/hooks.json` 为新类型 `json-merge`,`.pi/agent/extensions/agent-kit-rsi.ts` 为 `file`),条数 12 → 15,随 A5 实装;通用 home-fs 原语对这三条一律拒绝,只有 `src/rsi/hooks/**` 的专用原语可写;`PayloadFile` / `SyncLedger` / `SyncTxn` 仍只收 adapter 条目。

语义:`file` 条目要求路径相等;`dir` 条目本身不可写,只能写严格位于其内部、且在本次计划(`planScope`)里点名的文件(`isHomeWritePath`)。**adapter 的 `dir` 条目内部另禁点开头的路径段与 `.json` 结尾的文件**(只检查目录以下的段,`.claude/…` 等 HOME 根下的点目录不受影响;kit 状态目录的 `ledger.json` / `state.json` 不适用)。登记表 / 事务 / `PayloadFile(target=home)` 的路径在 schema 层就必须落在 adapter 条目内,因此上述禁写在 schema 层即成立。home-fs(S1)另加:路径任一中间段是符号链接即拒;`HOME` 必须是 `getRealHome()` 或 `KIT_TMP` 之内的 `--home`。`~/.config/agent-kit/` 是只读的用户配置,不在表内。

**eslint 授权闸**(`eslint.config.js`,文件由 S1 / S6 / S7 才建,规则先就位;`test/lint/violations.test.ts` 与 `test/fixtures/lint-violations/*` 证明):

| 出口                      | 谁能引用(import / export-from / 动态 import)                                                                                                                                                  | 其它                                                                                                    |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `src/io/home-fs.ts`       | `src/sync/apply.ts`、`src/update/install.ts`、`test/io/home-fs*.test.ts`、`test/sync/apply*.test.ts`、`test/update/install*.test.ts`                                                          | 它自己可用 `node:fs`,不可用子进程 / 网络 / 环境                                                         |
| `src/io/net.ts`           | `src/update/**`(`launcher.ts` 除外)、`src/commands/update.ts`、`test/io/net*.test.ts`、`test/update/**`                                                                                       | 只有它可以 import 网络模块、使用全局 `fetch`                                                            |
| `src/update/launcher.ts`  | `cli.ts`、`src/cli.ts`、`src/update/**`、`src/commands/update.ts`、`test/update/**`                                                                                                           | launcher.ts 自己不得引用 net / home-fs                                                                  |
| `io/exec.ts` 的 `runSelf` | 仅 `src/update/launcher.ts` 与 `test/update/launcher*.test.ts`;R20-A0 起另含零网络桥接 `src/update/self-spawn.ts` 与 `test/update/self-spawn*.test.ts`(该文件不得引用 net / 启动器 / home-fs) | 命名导入、`import *`、`export … from`、对 `io/exec` 的动态 `import()` 都拦(静态导入 `runSync` 不受影响) |

**exec 白名单条款(S7c-B 已实装;订正)**:`EXEC_ALLOWLIST` 仍恰为 `['git']`,`runSync` 不变;`src/io/exec.ts` 新增独立导出 `runSelf`,只能 spawn 当前 `process.execPath`,**脚本路径只由函数内部解析,调用方不能指定**,不经 shell,不继承 `execArgv`。三种目标(`target.kind`):

- `current`:`<home>/.local/share/agent-kit/current` 必须是符号链接,`realpath` 必须是 `realpath(versions/)` 的**直接子目录**且目录名是合法 semver(给了 `version` 就必须相等),`dist/cli.js` 必须是普通文件且路径链无符号链接(`realpath(entry) === entry`);spawn 的是这个解析后的真实路径。用户命令,前台 stdio 继承。
- `self`:本模块所在包(`import.meta.url` 往上找 `package.json`,取 `dist/cli.js`,同样要求普通文件、无链接)。**只给后台 worker 用**:`current` 还不存在(首次安装 / 刚 `npm i -g` 的引导版本)时也要能自动更新。它运行的是当前进程自己的代码,不构成信任升级;不用 `process.argv[1]`(那是调用方可影响的路径)。
- `candidate`:`staging/st-<hex>` 的直接子目录(`realpath` 后),参数**固定 `--version`**(调用方的 `args` 被忽略),stdio 为管道(stdout 回传、上限 64KB)、有超时;只给安装冒烟用。
  环境(**订正 S0 的「只传 KIT_LAUNCHED=1 及既有白名单键」,理由见下**):`KIT_LAUNCHED=1` 强制、`HOME` 强制为已校验的 `home`、`TMPDIR` 在给了受控目录时以其为准;其余只透传**具名**清单 `RUN_SELF_ENV_KEYS`(`PATH`、`LANG`、`TZ`、`TMPDIR`、`KIT_TMP`、`KIT_STATE_DIR`、`KIT_WRITE_ROOTS`、`KIT_REAL_HOME_OVERRIDE`、`KIT_PAYLOAD_DIR`、`KIT_AUTO_UPDATE`、`KIT_AUTO_SYNC`、`KIT_UPDATE_REGISTRY`、`KIT_UPDATE_PIN`、判 CI 的 `CI` / `GITHUB_ACTIONS` / `GITLAB_CI` / `BUILDKITE` / `CIRCLECI` / `TF_BUILD` / `JENKINS_URL`、大小写两种 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`、`NODE_USE_ENV_PROXY`)加 `LC_*` 与 `GIT_*`。**不用 `KIT_*` 通配**(未来新增变量不会自动越界),明确不传 `NODE_OPTIONS`、`NODE_PATH`、`LD_*`、`DYLD_*`。订正理由:被启动的新版本就是用户要运行的 CLI 本身,没有 `PATH` 它的 `git` 调用找不到二进制、没有 `KIT_TMP` / `KIT_STATE_DIR` 它的写出口根就变了、没有代理变量验签联网不通;这些变量用户本来就交给了「当前进程」,而新版本经完整树校验后与当前进程同级。env 来源仍只能经 `io/paths.ts`(`pickProcessEnv`,按 `RUN_SELF_ENV_PICK_RE` 收窄)。后台模式(`background:true`):`detached`、stdio 丢弃、`unref`,立即返回。它是 launcher 专用入口,不是通用二进制放行;`EXEC_ALLOWLIST` 与 `runSync` 的行为不变。
- **R20-A0 订正(§20.9 第 2、3 条 ①②)**:①`RUN_SELF_ENV_KEYS` 追加具名键 `KIT_AUTO_RSI`、`KIT_RSI_CHILD`、`KIT_RSI_PI_DIR_SET`(仍不用通配);`PI_CODING_AGENT_DIR` 不在清单里、其值绝不传给子进程——调用方环境里它**已设置**(含空串)时,子进程得到 `KIT_RSI_PI_DIR_SET=1`(R20-2.9;调用方自带的该变量只有 `1` 被保留以跨过启动器一跳,其它值丢弃),`RUN_SELF_ENV_PICK_RE` 因此多收这一个名字。②`RunSelfOptions` 加可选 `cwd`:必须是绝对路径(否则抛 `RunSelfDeniedError`),且是规范路径(`realpath(cwd) === cwd`)的真实目录、本身不是符号链接(否则不 spawn,返回 `cwd_invalid`);缺省继承调用方 cwd(update 的既有行为不变);「等于 `realpath([rsi] repo)`」由调用方保证。③新增零网络桥接 `src/update/self-spawn.ts`(`spawnRsiWorker`:`self` 目标、参数固定 `__rsi --background`、后台、`cwd`=仓库根;从不抛错、不写文件),只引用 `io/exec.ts`,闭包不含 `net.ts` / `install.ts` / `registry.ts` / `provenance.ts` / `launcher.ts`(`test/rsi/import-closure.test.ts` 钉死,并对启动器链做正向对照)。该桥接不定位也不校验 `current`(Q25-A:钩子跑的就是被调用的那份包),所以 `verifyInstalledTree` 仍在 `install.ts`。eslint 对该文件的授权块排在 `src/update/**` 之后,只比默认多放行 `runSelf`,收回该目录给的 net / 启动器放行。
- 冒烟之所以从 `launcher.ts` 导出再由 `commands/update.ts` 注入 `InstallDeps.smoke`:lint 闸只许 `launcher.ts` 引用 `runSelf`,安装器 / 命令层都不直接引用它。

> **v3.1 修订(§21.18 第 10、11、32、33、45 条)**:`EXEC_ALLOWLIST` 仍恰为 `['git']`;本节不给 `HOME_WRITE_TABLE` 新增条目(条数只随 §20.9 第 13 条变化);新增私有仓库提交原语 `commitPersonal`(R21-3.6,V1)、HOME 侧个人层状态 `rsi-personal/` 的 home-fs 授权(R21-3.2,V1)、独立出口 `runGhPrCreate`(R21-17.10,V4,只许 `src/rsi/contrib/publish/**`)、`runHostScript` 与 `runIsolated`(R21-16.11,V6a,只许 `src/rsi/exec/**`)、导出写原语 `exportContrib`(R21-17.4,V4)、`extensions.json` 的 home-fs 授权(V5,只许 `src/rsi/capability/**`)。`runSelf` 与 R20-A0 的 self-spawn 桥接不变。

### 19.8 schema 与常量清单

`SyncLedger`、`SyncTxn`(`src/contracts/sync.ts`);`UserConfig`、`UpdateState`(`update.ts`);`PayloadManifest`、`PayloadIntegrity`(`payload.ts`);`DOCTOR_CHECK_IDS`(`doctor.ts`)。`SEMVER_RE` / `SemverSchema` / `RelPathSchema` 追加在 `common.ts`。`payload_sha256` = `canonicalJson(PayloadManifest)` 字节的 sha256。

### 19.9 验收与未核实

- S8 的 A25(sync 往返)、A26(doctor 与 sync 干跑进 A5)、A27(更新,假 registry)、A28(变异抽检)按设计稿 §6;A5 命令环境固定加 `KIT_AUTO_UPDATE=0`。
- 已核实(S7 调研 / S7a):Node 全局 `fetch` 默认不走 `HTTPS_PROXY`,带 `--use-env-proxy` 才走(Node 25.2 实测);attestations 响应形状与 SLSA predicate 字段路径(`predicate.buildDefinition.externalParameters.workflow.{repository,path,ref}`)见 `test/update/fixtures/att-rc0.json`;运行时依赖打包进 dist(S7b,见下)。
- 运行时依赖打包(S7b,已实装):`vite build`(SSR 模式,rolldown;配置 `vite.config.ts`)把 zod / yaml / smol-toml 与**完整 `sigstore` 依赖树**(52 个包,含 tuf-js、make-fetch-happen、cacache、proxy-agent 系)打进 `dist/`,发布包 `dependencies` 为空(这些包只留在 devDependencies)。产物:`dist/cli.js`(薄入口,bin;S7c-B 起它先惰性加载启动器 chunk,启动器放行才不加载主程序,退回自身时再惰性加载 `dist/main.js`——启动器决定与加载之间只隔毫秒,旧进程的版本目录被 gc 的窗口可以忽略,但这与 S7b 当初「主程序静态加载」的取舍不同,订正于此)、`dist/main.js`(主程序)、`dist/provenance.js` + `dist/chunks/*`(`import('sigstore')` 拆成**已打包**的动态 chunk,验签前不加载,不拖慢冷启动)、`dist/THIRD_PARTY_LICENSES`(`scripts/gen-third-party-licenses.mjs` 按产物里的 `//#region` 注释汇总被打包包的许可证原文;少数包的 npm 发布物不带 LICENSE 文件,退而记录其 package.json 的 license / author / repository)。`dist/provenance.js` 是 vite 的独立入口(S7a 的模块目前没有被 CLI 引用,不单列入口会被 tree-shake 掉而漏打 sigstore);S7c 接线后可保留。tsc 仍做类型检查与构建期产物(输出到 `node_modules/.cache/agent-kit-tsc`,仅供 `scripts/build-payload.mjs` / `check-publish.mjs` 复用 payload 重建逻辑,**不随包发布**;`ops/accept` 旧脚本若按 `dist/src/*` 取 tsc 模块,需改指该目录)。
  - **发布闸**(`scripts/lib/bundle-gate.mjs`,`check-publish.mjs` 调用,稳定原因码 `BUNDLE_*`):`dependencies` 必须为空;dist 里所有 import / dynamic import / `require` / `__require` / `*.resolve` 说明符只能是 `node:*` 或相对路径(AST 扫描,非字面量参数也拒);`THIRD_PARTY_LICENSES` 必须覆盖产物里实际包含的每个 `name@version`;dist 内无 `node_modules` 路径 / 符号链接;sourcemap 与产物文本无绝对路径 / HOME 泄漏;`integrity.json` 覆盖 dist 全部文件;`bin` 入口存在、有 shebang、体积 ≤ 8KB(薄入口)。
  - **engines**:本包保持 `>=22`;被打包的 `sigstore@5` / `@sigstore/*` 自身 engines 为 `^22.22.2 || ^24.15.0 || >=26.0.0`,更老的 Node(如 22.13、25.x)上验签路径行为未保证(S7 调研在 22.13 / 25.2 上实测能跑,但属不受支持组合)。打包后 engines 不再由依赖传递,故此差异只在这里和 doctor 的提示里说明。
  - 两个打包期处理:第三方 CJS 里的 `require('path')` 等内建一律改写成 `node:path`;`debug` 对 `supports-color` 的可选 `require` 固定解析成空模块(不留运行期按用户 node_modules 解析的裸 specifier,等同「没装」,只影响调试日志颜色档位)。
  - 实测(Node 25.2,机器高负载):`--version` 冷启动 bundle 约 115–145ms,tsc 产物约 200–270ms(`node -e 0` 约 50ms);`sigstore` chunk 1.39MB 仅在验签时加载;npm 包 819KB(解包 2.9MB)。
- 启动器冷启动实测(S7c-B,Node 25.2,机器高负载,`--version`,中位数,3.1MB 的 current 目录,20 次 × 2 轮):`node -e 0` 约 54ms;无 `current` / 不启动(启动器读一次 state 后退回自身)约 61–70ms,与 `KIT_LAUNCHED=1`(完全不经启动器)61–66ms 无可测差别;**启动到 current 的真实子进程约 122–139ms,即比直接运行多约 60–70ms**(第二次 node 启动约 55ms + 完整树校验 3.1MB 的 sha256)。启动器 chunk 与主程序共享同一 chunk,所以退回自身时不额外付 import 成本。
- 未核实,实现前先测并回写本节:Rekor v2 / bundle v0.3 在 `timestampThreshold` 默认值下是否通过(目前无样本;`provenance.ts` 对「无 SET、只有 RFC3161」放行但不报 integratedTime);未知 tlog 与篡改 SET 都表现为 `TLOG_INCLUSION_PROMISE_ERROR`,目前统一归 `bundle`,只有证书链 / TUF 元数据层面的陈旧才归 `trust_root_stale`;claude 用户级 `rules/agent-kit/` 是否加载(P-Q1);skills-hub 遇同名条目是否覆盖;pi 默认推理档位;镜像 registry 的 npmjs 响应的 `Date` 头在代理 / 缓存下是否可靠(冷却期的“当前时间”来源,见 §19.5)。

#### 19.9.1 D-AU3 订正:静态冒烟不看权限位,staging 统一 0755,验收必须用真实发布产物(2026-11-05,用户拍板;发 0.3.4)

**事实(2026-11-05 真实环境实测)**:本机 `agent-kit update --write --now` 报 `UPDATE_VERIFY_FAILED reason=smoke`,0.3.3 被写进 `state.json` 的 `bad_versions`。根因是 §19.5「冒烟」与 `staticSmoke` 的假设「tarball 里的 bin 入口权限为 0755」**不成立**:

- 从 registry 取回的真实 tarball(`npm pack @chovizzz/agent-kit@0.3.0` / `@0.3.3`,验证机上 `tar -tvzf`):`package/dist/cli.js` 都是 `-rw-r--r--`(0644);`integrity.json`、`package.json` 同为 0644。
- 原因在构建一侧:`vite build`(rolldown)按 umask 写出 `dist/cli.js`,权限 0644。**`npm pack` 不替 `bin` 入口补可执行位,但原样保留磁盘上的权限位**(验证机,npm 10.9.4 实测:磁盘 0755 → tarball 里 `-rwxr-xr-x`;磁盘 0644 → `-rw-r--r--`;`bin` 字段不影响)。可执行位是 `npm i -g` 的 bin-links 在**安装时**才补的。
- 把解出的包直接 `node dist/cli.js --version` 能正常输出版本号;kit 用 `process.execPath` 执行候选版本(`runSelf`),**从不依赖可执行位**。

后果:自带的自动更新在真实环境里从未装上过任何版本,每发一版就有一版被误拉黑。测试一直绿,是因为 update 测试的 tarball 全是 `test/update/install-world.ts` 自己造的(bin 权限写死 0755),从未走过真实的发布产物。

**订正**(取代 §19.5「冒烟」里「权限 0755」一项与 `staticSmoke` 的 `bin_not_executable`):

1. **静态冒烟不再看权限位**:`package.json.bin` 指向 `dist/` 下的文件、该文件存在(tar 读取器只产出普通文件)、前两个字节是 `#!`;其余检查不变。`bin_not_executable` 取消,`bin_missing` / `bin_entry` / `bin_shebang` 保留。
2. **staging 统一 0755**:安装器写 staging 时把 bin 入口(`binEntryOf`,与静态冒烟同一份判定)设为 0755,其余文件沿用 tar 读取器归一的 0644 / 0755;读回复核时 `verifyInstalledTree(…, { binExecutable })` 核对该文件权限(掩码 `0o7777`,恰为 0755;setuid / setgid / sticky 等特殊位也不合格),否则 `staging_mismatch`(`fail-closed`)。该选项只在安装读回 staging 时给;回滚 / 启动器 / 自动同步校验已安装树时不给,不对权限提额外要求(`tar.ts` 把任一可执行位归一为 0755,本身无其它权限假设;`checkPackage` 不看权限)。
3. **构建也设 0755**:`vite.config.ts` 的 `agent-kit:bin-executable` 插件在 `writeBundle` 把 `dist/cli.js` 设为 0755;因 `npm pack` 保留权限位,发布包里的 bin 从 0.3.4 起是 0755。这只是兜底与回归钉子:**安装器的正确性不依赖它**(0.3.0–0.3.3 的存量 tarball 是 0644,第 1 条保证它们仍可装)。
4. **`bad_versions` 的影响(只记录,不写迁移)**:被本缺陷误判拉黑的旧版本(用户机器上的 0.3.3)只对**该版本号**有效;新版本(0.3.4 及以后)不在 `bad_versions` 里,不受影响,无需也不提供清理用户状态的代码。
5. **验收必须用真实发布产物**:`test/update/install-real-pack.test.ts`(进 `pnpm test`,CI 的必过集合)是**真实构建 + 真实 `npm pack` 的最小发布形态集成测试**:在 KIT_TMP 里用仓库的 vite 配置真实构建 dist、按发布脚本口径生成 `integrity.json`、真实 `npm pack` 出 tgz(包根只含 `package.json` / `README` / `LICENSE` / dist / `integrity.json`,**不含 `payload/`**),再走完整安装流程(假 HOME + file:// registry 夹具,验签器按既有测试方式注入,tarball 与冒烟都是真的:真 spawn `node staging/dist/cli.js --version`)。断言:安装成功、`versions/<v>` 与 `current` 正确、冒烟真的执行并输出版本号、`bad_versions` 为空、装好的 bin 为 0755;另有「真实内容但 bin 为 0644」的回归用例(重打包,复现 0.3.0–0.3.3 的形态)与「bin 首两字节不是 `#!`」的负向用例(重算 integrity,使只有静态冒烟能拦)。**它不等价于完整发布产物**;完整发布等价性由第 6 条的发布前门禁保证。**今后凡改 update / 安装 / 构建产物相关代码,验收不得只用测试自造的 tarball。**
6. **发布前门禁(对实际待发布的 tgz)**:`.github/workflows/release.yml` 在 `npm publish` 之前,先 `npm pack` 出待发布的 tgz,调用 `scripts/check-release-tgz.mjs <tgz> --tag <tag>`,再 `npm publish` **同一个文件**(不让 publish 自己重新 pack)。脚本检查:①tar header 里 `package/dist/cli.js` 的**原始 mode**(直接读 header,不经 `readTgz` 归一化;掩码 `0o7777`)恰为 0755(`REL_BIN_MODE`);②安装器的 `checkPackage`(版本取 tag,`REL_PACKAGE`)与 `staticSmoke`(`REL_SMOKE`);③解包到临时目录后 `node dist/cli.js --version`,输出等于 tag 版本(`REL_VERSION_RUN`)。任一不过退出 1、workflow 不发布。**目的**:≤ 0.3.3 的旧引导版本的安装器仍要求 bin 为 0755,新版 tarball 里若是 0644,旧版会把该新版本号误拉黑;门禁保证新发布的 tgz 里 bin 一定是 0755。覆盖测试 `test/build/release-tgz-gate.test.ts`(真实产物上好包通过、每类坏包被拒且只触发对应码)。
7. **威胁模型与范围**:权限读回只防「写入过程自身出错 / 平台 umask 干扰」,**不消除同 UID 的 TOCTOU**(同一用户的其它进程仍可在读回与改名之间改动 staging;与 §19.5「已知残余」同口径,home-fs 的校验与使用之间的竞态窗口不变)。**安装器只支持 POSIX(macOS / Linux)**,Windows 不在范围内(权限位与 `process.execPath` 执行模型、符号链接 `current` 切换均按 POSIX 假设)。

### 19.10 示例

`SyncLedger`:路径必须落在 `HOME_WRITE_TABLE` 的 adapter 条目内,`entries` 按 (path, block_id) 严格升序。

<!-- example:valid schema=SyncLedger -->

```json
{
  "schema_version": 1,
  "kit_version": "0.1.0",
  "payload_sha256": "0000000000000000000000000000000000000000000000000000000000000001",
  "entries": [
    {
      "path": ".agents/skills/commit-checklist/SKILL.md",
      "kind": "owned",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "created_file": true,
      "agents": ["codex", "pi"],
      "txn": "txn-20261014T120000Z-a1b2c3"
    },
    {
      "path": ".claude/skills/commit-checklist/SKILL.md",
      "kind": "owned",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "created_file": true,
      "agents": ["claude"],
      "txn": "txn-20261014T120000Z-a1b2c3"
    },
    {
      "path": ".codex/AGENTS.md",
      "kind": "block",
      "block_id": "agent-kit-rules",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000003",
      "created_file": false,
      "agents": ["codex"],
      "txn": "txn-20261014T120000Z-a1b2c3"
    }
  ]
}
```

错误示例:`.claude/CLAUDE.md` 不在写入表内(用户自己的文件,永远不可写)。

<!-- example:invalid schema=SyncLedger -->

```json
{
  "schema_version": 1,
  "kit_version": "0.1.0",
  "payload_sha256": "0000000000000000000000000000000000000000000000000000000000000001",
  "entries": [
    {
      "path": ".agents/skills/commit-checklist/SKILL.md",
      "kind": "owned",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "created_file": true,
      "agents": ["codex", "pi"],
      "txn": "txn-20261014T120000Z-a1b2c3"
    },
    {
      "path": ".claude/CLAUDE.md",
      "kind": "owned",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "created_file": true,
      "agents": ["claude"],
      "txn": "txn-20261014T120000Z-a1b2c3"
    },
    {
      "path": ".codex/AGENTS.md",
      "kind": "block",
      "block_id": "agent-kit-rules",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000003",
      "created_file": false,
      "agents": ["codex"],
      "txn": "txn-20261014T120000Z-a1b2c3"
    }
  ]
}
```

错误示例:`kind=block` 缺 `block_id`。

<!-- example:invalid schema=SyncLedger -->

```json
{
  "schema_version": 1,
  "kit_version": "0.1.0",
  "payload_sha256": "0000000000000000000000000000000000000000000000000000000000000001",
  "entries": [
    {
      "path": ".agents/skills/commit-checklist/SKILL.md",
      "kind": "owned",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "created_file": true,
      "agents": ["codex", "pi"],
      "txn": "txn-20261014T120000Z-a1b2c3"
    },
    {
      "path": ".claude/skills/commit-checklist/SKILL.md",
      "kind": "owned",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "created_file": true,
      "agents": ["claude"],
      "txn": "txn-20261014T120000Z-a1b2c3"
    },
    {
      "path": ".codex/AGENTS.md",
      "kind": "block",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000003",
      "created_file": false,
      "agents": ["codex"],
      "txn": "txn-20261014T120000Z-a1b2c3"
    }
  ]
}
```

`SyncTxn`:`block_upsert` 的写前文件存在,所以必须备份;`create` 的写前是 `null`。

<!-- example:valid schema=SyncTxn -->

```json
{
  "schema_version": 1,
  "txn_id": "txn-20261014T120000Z-a1b2c3",
  "action": "sync",
  "kit_version": "0.1.0",
  "payload_sha256": "0000000000000000000000000000000000000000000000000000000000000001",
  "ledger_sha256_before": null,
  "started_at": "2026-10-14T12:00:00Z",
  "phase": "backed_up",
  "ops": [
    {
      "op": "create",
      "path": ".claude/skills/commit-checklist/SKILL.md",
      "file_sha256_before": null,
      "file_sha256_after": "0000000000000000000000000000000000000000000000000000000000000002",
      "backup": false,
      "agents": ["claude"]
    },
    {
      "op": "block_upsert",
      "path": ".codex/AGENTS.md",
      "block_id": "agent-kit-rules",
      "file_sha256_before": "0000000000000000000000000000000000000000000000000000000000000004",
      "file_sha256_after": "0000000000000000000000000000000000000000000000000000000000000005",
      "backup": true,
      "overwrote_drifted": false,
      "agents": ["codex"]
    }
  ]
}
```

错误示例:写前文件存在却没有备份(回滚会无从恢复)。

<!-- example:invalid schema=SyncTxn -->

```json
{
  "schema_version": 1,
  "txn_id": "txn-20261014T120000Z-a1b2c3",
  "action": "sync",
  "kit_version": "0.1.0",
  "payload_sha256": "0000000000000000000000000000000000000000000000000000000000000001",
  "ledger_sha256_before": null,
  "started_at": "2026-10-14T12:00:00Z",
  "phase": "backed_up",
  "ops": [
    {
      "op": "create",
      "path": ".claude/skills/commit-checklist/SKILL.md",
      "file_sha256_before": null,
      "file_sha256_after": "0000000000000000000000000000000000000000000000000000000000000002",
      "backup": false,
      "agents": ["claude"]
    },
    {
      "op": "block_upsert",
      "path": ".codex/AGENTS.md",
      "block_id": "agent-kit-rules",
      "file_sha256_before": "0000000000000000000000000000000000000000000000000000000000000004",
      "file_sha256_after": "0000000000000000000000000000000000000000000000000000000000000005",
      "backup": false,
      "overwrote_drifted": false,
      "agents": ["codex"]
    }
  ]
}
```

`UpdateState`:只有 `schema_version` 也合法(全新机器);`bad_versions` 缺省为空数组。

<!-- example:valid schema=UpdateState -->

```json
{
  "schema_version": 1
}
```

<!-- example:valid schema=UpdateState -->

```json
{
  "schema_version": 1,
  "last_check_at": "2026-10-14T12:00:00Z",
  "last_result": "cooldown",
  "latest_seen": "0.2.1",
  "latest_seen_published_at": "2026-10-14T08:00:00Z",
  "max_seen_version": "0.2.1",
  "installed": {
    "version": "0.2.0",
    "anchor": "0000000000000000000000000000000000000000000000000000000000000006",
    "installed_at": "2026-10-10T09:00:00Z"
  },
  "bad_versions": ["0.1.9"],
  "last_auto_sync": {
    "at": "2026-10-12T09:30:00Z",
    "outcome": "declined",
    "reasons": ["drifted", "must_atom"],
    "add": 1,
    "update": 2,
    "remove": 0
  }
}
```

错误示例:`last_result` 不是枚举值(网络原因必须归到具体的码,不允许一个笼统的 `network_error`)。

<!-- example:invalid schema=UpdateState -->

```json
{
  "schema_version": 1,
  "last_result": "network_error"
}
```

错误示例:`declined` 却没有给出原因。

<!-- example:invalid schema=UpdateState -->

```json
{
  "schema_version": 1,
  "last_auto_sync": {
    "at": "2026-10-12T09:30:00Z",
    "outcome": "declined",
    "reasons": [],
    "add": 0,
    "update": 0,
    "remove": 0
  }
}
```

`UserConfig`(`~/.config/agent-kit/config.toml` 解析后的对象):整份缺省合法,缺省值 = `auto_install=true`、`auto_sync="safe"`、`channel="latest"`、`cooldown_hours=24`、`registry="https://registry.npmjs.org/"`、`pin` 不钉。

<!-- example:valid schema=UserConfig -->

```json
{}
```

<!-- example:valid schema=UserConfig -->

```json
{
  "update": {
    "auto_install": true,
    "auto_sync": "safe",
    "channel": "latest",
    "pin": "~0.2",
    "cooldown_hours": 24,
    "registry": "https://registry.npmmirror.com/"
  }
}
```

错误示例:`auto_sync` 只有 `off | safe`,没有「全自动」(决策 ②:不提供 C 档)。

<!-- example:invalid schema=UserConfig -->

```json
{
  "update": {
    "auto_sync": "full"
  }
}
```

错误示例:registry 必须是 https。

<!-- example:invalid schema=UserConfig -->

```json
{
  "update": {
    "registry": "http://registry.example.com/"
  }
}
```

错误示例:冷却期下限 1 小时(0 会撞上 npm 202 半可见期且没有投毒缓冲);要立刻装用 `update --now`。

<!-- example:invalid schema=UserConfig -->

```json
{
  "update": {
    "cooldown_hours": 0
  }
}
```

`PayloadManifest`:`target=home` 的路径必须在写入表内;`files` 按 `<agent>/<target>/<path>` 升序;`atoms[].strength` 供 `auto_sync=safe` 判断「不含 must」。

<!-- example:valid schema=PayloadManifest -->

```json
{
  "schema_version": 1,
  "kit_version": "0.1.0",
  "channel": "stable",
  "files": [
    {
      "agent": "claude",
      "target": "home",
      "path": ".claude/skills/commit-checklist/SKILL.md",
      "mode": "owned",
      "kind": "skill",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "bytes": 812,
      "payload_path": "files/claude/home/.claude/skills/commit-checklist/SKILL.md",
      "atoms": []
    },
    {
      "agent": "codex",
      "target": "home",
      "path": ".agents/skills/commit-checklist/SKILL.md",
      "mode": "owned",
      "kind": "skill",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "bytes": 812,
      "payload_path": "files/codex/home/.agents/skills/commit-checklist/SKILL.md",
      "atoms": []
    },
    {
      "agent": "codex",
      "target": "home",
      "path": ".codex/AGENTS.md",
      "mode": "managed-block",
      "block_id": "agent-kit-rules",
      "kind": "rules",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000003",
      "bytes": 420,
      "payload_path": "files/codex/home/.codex/AGENTS.md",
      "atoms": [
        {
          "id": "negative-assertion-needs-positive-control",
          "layer": "org",
          "strength": "should"
        }
      ]
    }
  ],
  "migrations": [],
  "skippedLayers": [
    {
      "layer": "personal",
      "reason": "v1 不渲染 personal 层"
    }
  ]
}
```

错误示例:`.claude/settings.json` 不在写入表内(settings 类文件永远不由 sync 写)。

<!-- example:invalid schema=PayloadManifest -->

```json
{
  "schema_version": 1,
  "kit_version": "0.1.0",
  "channel": "stable",
  "files": [
    {
      "agent": "claude",
      "target": "home",
      "path": ".claude/settings.json",
      "mode": "owned",
      "kind": "skill",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "bytes": 812,
      "payload_path": "files/claude/home/.claude/skills/commit-checklist/SKILL.md",
      "atoms": []
    },
    {
      "agent": "codex",
      "target": "home",
      "path": ".agents/skills/commit-checklist/SKILL.md",
      "mode": "owned",
      "kind": "skill",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "bytes": 812,
      "payload_path": "files/codex/home/.agents/skills/commit-checklist/SKILL.md",
      "atoms": []
    },
    {
      "agent": "codex",
      "target": "home",
      "path": ".codex/AGENTS.md",
      "mode": "managed-block",
      "block_id": "agent-kit-rules",
      "kind": "rules",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000003",
      "bytes": 420,
      "payload_path": "files/codex/home/.codex/AGENTS.md",
      "atoms": [
        {
          "id": "negative-assertion-needs-positive-control",
          "layer": "org",
          "strength": "should"
        }
      ]
    }
  ],
  "migrations": [],
  "skippedLayers": [
    {
      "layer": "personal",
      "reason": "v1 不渲染 personal 层"
    }
  ]
}
```

错误示例:`mode=managed-block` 缺 `block_id`。

<!-- example:invalid schema=PayloadManifest -->

```json
{
  "schema_version": 1,
  "kit_version": "0.1.0",
  "channel": "stable",
  "files": [
    {
      "agent": "claude",
      "target": "home",
      "path": ".claude/skills/commit-checklist/SKILL.md",
      "mode": "owned",
      "kind": "skill",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "bytes": 812,
      "payload_path": "files/claude/home/.claude/skills/commit-checklist/SKILL.md",
      "atoms": []
    },
    {
      "agent": "codex",
      "target": "home",
      "path": ".agents/skills/commit-checklist/SKILL.md",
      "mode": "owned",
      "kind": "skill",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000002",
      "bytes": 812,
      "payload_path": "files/codex/home/.agents/skills/commit-checklist/SKILL.md",
      "atoms": []
    },
    {
      "agent": "codex",
      "target": "home",
      "path": ".codex/AGENTS.md",
      "mode": "managed-block",
      "kind": "rules",
      "confidence": "documented",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000003",
      "bytes": 420,
      "payload_path": "files/codex/home/.codex/AGENTS.md",
      "atoms": [
        {
          "id": "negative-assertion-needs-positive-control",
          "layer": "org",
          "strength": "should"
        }
      ]
    }
  ],
  "migrations": [],
  "skippedLayers": [
    {
      "layer": "personal",
      "reason": "v1 不渲染 personal 层"
    }
  ]
}
```

`PayloadIntegrity`(包根 `integrity.json`):逐文件哈希,按 path 严格升序,不含自身。

<!-- example:valid schema=PayloadIntegrity -->

```json
{
  "schema_version": 1,
  "kit_version": "0.1.0",
  "algorithm": "sha256",
  "files": [
    {
      "path": "dist/cli.js",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000007",
      "bytes": 1200
    },
    {
      "path": "package.json",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000008",
      "bytes": 900
    },
    {
      "path": "payload/manifest.json",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000009",
      "bytes": 2100
    }
  ]
}
```

错误示例:顺序不是升序。

<!-- example:invalid schema=PayloadIntegrity -->

```json
{
  "schema_version": 1,
  "kit_version": "0.1.0",
  "algorithm": "sha256",
  "files": [
    {
      "path": "package.json",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000008",
      "bytes": 900
    },
    {
      "path": "dist/cli.js",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000007",
      "bytes": 1200
    },
    {
      "path": "payload/manifest.json",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000009",
      "bytes": 2100
    }
  ]
}
```

## 20. 自动 RSI(会话内 agent 模式)P0 契约(R20,契约先行;A1–A3 实装后订正)

本节把 `docs/design-auto-rsi.md`(v2,2026-10-23 合并;下称「设计稿」)里属于 **P0** 的部分写成可验收条款。P0 范围按设计稿 §14:本节、锁(A1)、L0 采集与 `rsi tick`(A2)、后台调度 `rsi poke`(A3)、项目索引与排除 / purge、`rsi hint` / `rsi status` / `rsi projects` / `rsi confirm` / `rsi stop`。P1(digest / ingest、技能与钩子安装、提醒、D17)只给命令面占位与不变量(§20.10)。已定决定:N3、N5、N6、N7(2026-10-23,按推荐);N1、N2、N4 待第二批,相关处写「待定,不在 P0 范围」。

条款编号形如 `R20-<小节>.<序号>`,测试与验收脚本按编号引用(`it('R20-1.4 …')`)。本节的数值全部是**不可配置的常量**(写进 `src/contracts/rsi.ts`),P0 的 `[rsi]` 没有任何调节预算、间隔、门槛的键;以后要开放,必须逐项写明字段、上下界与「调严」的方向。

本节正文里的 JSON 是说明性示例,**没有** `example` 标记;R20 的十个 schema(`RsiBase`、`RsiPolicy`、`RsiState`、`RsiProjectIndex`、`RsiCounts`、`RsiCursor`、`RsiPurgeJournal`、`RsiTaintMark`、`RsiStopMark`、`RsiLogLine`)的带标记合法 / 错误示例在 §20.14,已在 `test/contracts/registry.ts` 登记(`RsiSnapshot` / `RsiLockDoc` 的示例矩阵在 `test/contracts/rsi-lock-snapshot.test.ts`);错误示例断言「状态、阻断范围、原因码」三者,不只断言 zod 成败。

通用约定(沿用 §17 / §18 / §19):

- stdout 只含计数、枚举、id、哈希前缀;`--json` 为 canonical JSON、键集合固定。**唯一例外**:`rsi projects` 与 `rsi confirm` 输出经清洗的目录名(R20-3.5.2),`rsi projects --paths` 输出经清洗的绝对路径(R20-3.5.3)。stderr 只含稳定码 `RSI_<类别> reason=<码>` 或本节的顶层稳定码,不回显异常消息、文件内容、绝对路径、用户名、项目名。
  > **A4 订正 #1(R20-16.8–16.11)**:追加一个受限例外:`rsi digest --json` 输出当前项目「采集中」证据的 `excerpt_redacted` 原文(不可信标记包裹),仅限经 X / U 剔除、项目过滤、当前规则复扫与路径泄漏闸之后的内容;其它项目只给计数。
- 单行日志用 `canonicalJsonLine`(与 `canonicalJson` 同键序规则,但无缩进、无多余空白、恰一个末尾 `\n`;§20.9 第 20 条)。
- 数字参数用 `parseDecimalUint`;未知参数、重复的单值参数、`--x=y` 写法一律退出 2 `RSI_USAGE reason=unknown_arg`(poke / hint 例外,见 R20-3.2.1 / R20-3.3.1)。
- 退出码沿用 §2,多结果用 `combineExitCodes`(3 > 2 > 1 > 4 > 64 > 0)。
- 时钟、随机源、进程存活判据、TTY 判据、文件系统读写都可注入(假时钟、假 `isAlive`、经 `read-fs` / `safe-fs` 注入的读写审计桩),测试不依赖真实时间。

### 20.1 范围与不变量

**决策**

- R20-1.1 **自动路径零 LLM、零联网**:从 `rsi poke`、`rsi hint`、`__rsi --background`、`rsi tick|status|projects|confirm|stop|purge` 各自的入口**分别**起算的 import 传递闭包,都不含 `src/io/llm-exec.ts`、`src/reflect/backends/**`、`src/io/net.ts`。现有 `src/update/launcher.ts → install.ts → net.ts` 的链意味着这些入口**不得**经过现有启动器(R20-1.2a、§20.9 第 3 条)。唯一允许的子进程是 poke / 顺带调度经零网络的 `runSelf` 桥接起 worker。A8 的 no-net 垫片下这些命令零网络调用。
  > **D-AU2 订正(§20.19,2026-11-04)**:「自动路径零联网」精确化为「**钩子进程自身**零联网」——闭包仍不含 `net.ts` 等(新增只读构件 `installed.ts` / `auto-install.ts` 同受闭包闸约束);唯一允许的子进程在原有的「起 `__rsi --background` worker」之外,增加「经零网络桥接 detached 拉起 `__update --background`」(R20-1.7 订正)与「转发到 `current`」(R20-1.2a 订正)。联网的是被拉起的 update worker,不是钩子。
  > **v3.1 修订(§21.18 第 12 条,V1 生效)**:追加允许的子进程——worker 经 `runSync('git')` 与封闭配置操作私有仓库(R21-3.6,零网络);自动入口闭包另不得含 `src/rsi/contrib/publish/**`、`src/rsi/exec/host/**`、`src/rsi/exec/isolated/**`;前台的明确例外见 R21-1.4(`rsi contrib submit` 由 kit 发起联网;`rsi exec-run` / `rsi isolation probe` 执行宿主脚本 / 容器)。
- R20-1.2 **默认关闭**:`~/.config/agent-kit/config.toml` 不存在、没有 `[rsi]`、`[rsi] enabled` 不是布尔 `true` → 状态 `off`。不存在任何「缺省开启」的路径(变异:缺省改为开启 → 契约测试红)。
- R20-1.2a **入口路由**:根入口 `cli.ts` 遇到 `rsi poke`、`rsi hint`、`__rsi --background` 时,**不**调用 `launchCurrent`(不转发到 `current`)、不调用 `noticeAutoSyncDeclined`、不调用 update 的 `scheduleBackground`,直接加载本包自己的 rsi 入口;因此这三者不会输出 `UPDATE_CURRENT_BROKEN` / `AUTO_SYNC_DECLINED`,也不会顺带起 update worker。代价:钩子触发时跑的是被调用的那份包(可能是引导版本),不是 `current`(待定夺 Q25)。其余 rsi 前台命令照常经启动器。
  > **D-AU1 订正(§20.19,取代 Q25-A → Q25-B,2026-11-04)**:本条「不转发到 `current`」作废,改为:钩子入口**仍不**经 `launcher.ts`(闭包含 `net.ts`),而是在执行自身逻辑前经零网络的 `forwardHookToCurrent` 按与启动器同一份判据(`decideCurrent` + 完整树校验)转发到 `current` 里更高的同 major 版本;不满足任一条件则**静默**用自己(不输出 `UPDATE_CURRENT_BROKEN`)。「不调用 `noticeAutoSyncDeclined`」保持不变;**未转发时**「stdout / stderr 为空」「零写入」保持不变;**转发成功时**子进程 stdio 原样透传,故 `current` 里的钩子形状必须保持无输出(见 §20.19 D-AU1 第 6 点);「不调用 `scheduleBackground`」保持,调度改由 poke 经零网络桥接完成(R20-1.7 订正)。验收用**真实发布产物**(`dist/cli.js` 子进程)测:`current` 损坏、存在待提示的自动同步记录、TTY / 非 TTY 四种组合下,poke / hint 的 stdout、stderr 为空且零写入。
- R20-1.3 **状态机**:`off`、`armed`、`confirmed`、`stopped`。状态由「配置 + `.state/rsi/state.json` 的确认记录 + 停止标记」经唯一实现 `rsiStateOf()`(`src/rsi/state.ts`)现算,不存一个可被改成 `confirmed` 的状态字段:

| 状态        | 判据(按顺序,先命中先算)                                                        | 允许读                                                                 | 允许写                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `off`       | §20.2 结果为 `off` 的配置问题;或(只对自动入口)`KIT_AUTO_RSI=0` 等 R20-1.6 条件 | 用户配置文件本身                                                       | 无                                                                                                                              |
| `stopped`   | 配置可用,且 `.state/rsi/STOP` 存在                                             | 已有的 `.state/**`(只为展示与管理)                                     | `rsi confirm`(清标记)、`rsi purge --write` / `--resume`、`rsi status --ack`;自动写入一律不做                                    |
| `armed`     | 配置可用、无停止标记、没有**有效**确认记录(R20-1.5)                            | 会话根的目录项;每个会话文件的头部预读(R20-1.4);已有的 `.state/**` 只读 | `.state/rsi/{state.json,log.jsonl,snapshot.json,counts.json,lock}`、poke 预留与 hint 去重标记、`rsi purge --write` / `--resume` |
| `confirmed` | 配置可用、无停止标记、确认记录有效                                             | 会话文件全文(经 reader,受 §20.6 上限)                                  | `.state/rsi/**`、`.state/{signals,sessions,salt}`、暂存 run 与 `.state/promote/**` 的 taint 改写(R20-4.7)                       |

> **N1 订正(R20-15.4)**:`rsi hooks` 的前台管理在四种状态下都可执行,不改变状态、不建 `.state/rsi/`、不顺带启用采集。

> **v3.1 修订(§21.18 第 42 条)**:`off` 行追加允许 `rsi auto clear --write` 对 HOME 登记表、`.local/state/agent-kit/rsi-personal/`、私有仓库与本机 payload 的撤销(R21-9.5);`stopped` 行追加允许 `rsi auto clear --write`、`rsi rollback --to --write`、`rsi veto`(R21-9.4)。

- R20-1.4 **`armed` 零读正文**:对会话文件只允许 ①目录项列举(`readdir` / `lstat`);②**一次**从偏移 0 起、长度 ≤ 64KiB(`RSI_ARMED_HEAD_BYTES`)的物理读取。读到的字节里第一个 `\n` 之后的部分**直接丢弃**:不交给任何解析器、不保存、不计入任何输出(N5 衡量两件事:物理 I/O 为每个文件至多一次 ≤ 64KiB 的读;交给解析器的字节至多是首行)。首行用固定的轻量头部解析器取 cwd 与会话元数据,**不调用** reader 的 `read()`、不调用 `Redactor`、不读不建盐。首行取不到 cwd(没有 `\n`、不是 JSON、无 cwd 字段)→ 该会话计入归属不明,不再往下读。 (订正见 §20.14 B4 订正 #2) (订正见 §20.14 B4 订正(补) B4a-2、B4a-3、B4a-4、B4a-6、B4a-8)
- R20-1.5 **确认记录**(`state.json` 的 `confirm`)只由 `rsi confirm` 写入(R20-3.6)。以下任一成立即**无效**、退回 `armed`:①排除被放宽(确认时的任一排除项哈希不在当前集合里);②当前 `agents` 含确认时没有的 agent;③`repo` 的 `realpath` 或 `(dev, ino)` 与确认时不同;④overlay 的有无或内容 sha256 与确认时不同;⑤kit 主版本不同;⑥记录过不了 schema。收紧排除、减少 agent、新增项目都不使确认失效;(③订正见 §21 W0-38:`dev` 不参与比较)新增项目在 `confirmed` 下自动纳入(D9),在 hint、`rsi status`、`rsi projects` 里单列「新增项目 n」(R20-4.2a)。
- R20-1.5a **首次 `armed` 与失效后的 `armed`**:从未确认过的仓库,`armed` 下 `.state/{signals,sessions,salt}`、`projects.json`、`cursor.json` **不存在**(N5 的验收面);确认失效退回 `armed` 时这些文件已经存在,`armed` 的约束是**不新建、不修改、不读会话正文**,已有数据只给 `rsi status` / `rsi projects` 只读展示和 `rsi purge` 删除用,不删除旧库来「满足」N5(待定夺 Q19)。
- R20-1.6 **跳过触发**:以下任一成立,poke、hint、顺带调度、worker 一律空操作(零写入、退出 0、stdout 为空):`KIT_AUTO_RSI=0`;`KIT_RSI_CHILD=1`(kit 手动 `reflect --run-llm` / `judge --run-llm` 起的 LLM 子进程,§20.9 第 5 条);任一 CI 变量为真(与 update 同一张 `CI_ENV_KEYS`);`KIT_LAUNCHED` 已设且不为 `0` 时**只**跳过顺带调度(同 §19.5)。`KIT_AUTO_RSI` 只能关不能开(`=1` 与未设相同)。前台命令(`rsi status|projects|confirm|stop|purge|tick`)不受 `KIT_AUTO_RSI` 影响。
- R20-1.7 **顺带调度白名单**:只有 `build`、`check`、`sync`、`reflect`(不带 `--run-llm`、不带 `--gc`)在命令结束后顺带调度,且 stdin 与 stdout 都是 TTY;`doctor`、`update`、`rsi *`、`__update`、`__rsi`、只带 `--version` / `--help` 的调用、任何读取用户配置失败的情况一律不调度(设计稿 §4.1,评审 v2 #15)。与 update 的 `scheduleBackground` 并列、互不影响,失败不改变用户命令的退出码。顺带调度的代码同样在零网络的桥接模块里(R20-1.1)。
  > **D-AU2 订正(§20.19)**:上述是 **rsi** 的顺带调度白名单,不变。另增:**poke**(钩子)在其正常逻辑结束后,满足 §20.19 的调度谓词时,经零网络桥接 detached 拉起 `__update --background`(update 的 24h 节流);hint 与 `__rsi` 永不调度 update worker。
- R20-1.8 **自动路径永不做**:apply、`promote`、`attest`、`retire`、`judge`、sync 写全局、开 PR、对外通知、改用户配置 / 覆盖层 / `team_project_keys`、`rsi purge`、`rsi confirm`。
  > **N1 订正(R20-15.3)**:追加「写 agent 钩子配置」。唯一入口是前台、TTY、逐次确认的 `rsi hooks --write`。
  > **v3.1 修订(§21.18 第 13 条,V1 生效)**:对个人层,apply(写私有仓库)、生效(注入 / 本机 safe sync)、回滚、退役改为允许;其余照旧永不,并追加推送任何远端、发版、建 tag、改 agent 配置、`rsi auto resume`、打开 `[rsi.auto] exec` 等(完整表见 R21-1.3)。只有前台 `rsi contrib submit` 在逐次确认后开草稿 PR。
- R20-1.9 **钩子参数不可信**:poke / hint / worker **不读 stdin**(钩子会把含会话路径的 JSON 写到 stdin;不读、不解析、不等待其关闭),不使用调用方 cwd,不接受路径类参数。worker 的会话根、仓库、状态目录只来自 §20.2 的固定来源。

**不变量(测试钉死)**

- R20-1.10 `off` 与 R20-1.6 的跳过情形下,poke / hint / 顺带调度在 §20.8.1 的范围内零写入,且 safe-fs 写审计桩调用次数为 0。
  > **D-AU2 订正(§20.19)**:此条对「调度成功」同样成立——poke 调度 update worker 的路径**零写入**(只读检查受控 TMPDIR 是否已存在且合格,从不创建;spawn 不是写入),审计桩与真实产物子进程的写日志均为 0;update worker 自己的写入属于它自己的契约(§19)。
- R20-1.11 首次 `armed`:读审计桩对每个会话文件至多记录一次偏移 0、≤ 64KiB 的读;reader `read()`、`Redactor.apply` 调用次数为 0;`.state/{signals,sessions,salt}`、`projects.json`、`cursor.json` 不存在。失效后的 `armed`:同样的读约束,且这些文件的内容 sha256 前后不变。 (订正见 §20.14 B4 订正 #2)
- R20-1.12 poke / hint / worker / 各命令都调用 `rsiStateOf()`;测试对 4 种状态 × 每个跳过条件 × 首次 / 失效两种 `armed` 做矩阵。

### 20.2 用户级配置 `[rsi]`

**位置与校验**

- R20-2.1 唯一入口:`<真实 HOME>/.config/agent-kit/config.toml`(`getRealHome()`;测试经 `KIT_REAL_HOME_OVERRIDE`)。kit 只读、永不写;不读 `XDG_CONFIG_HOME`,不跟随会话 cwd,不接受命令行或环境变量指定别的配置文件。
- R20-2.2 读之前逐段 `lstat` 校验 `.config`、`.config/agent-kit`、`config.toml`:都不是符号链接;属主都是当前 uid;`mode & 0o022 == 0`;文件是普通文件、`nlink == 1`、≤ 64KiB。比 update 读同一文件更严(update 现有行为不变,§20.9 第 1 条)。
- R20-2.3 `[rsi] repo`(启用时必填):绝对路径;`realpath(repo) === repo`;是目录;属主为当前 uid 且 `mode & 0o022 == 0`;直接含普通文件 `kit.toml`。rsi 命令与 worker 的仓库根**只**取它;全局 `--root` 给了且 `realpath` 不同 → 退出 2 `RSI_USAGE reason=root_mismatch`。
- R20-2.4 `[rsi] overlay`(可选):绝对路径、链上无符号链接、普通文件、属主为当前 uid、`mode & 0o022 == 0`,且过 `OverlaySchema`。用途:脱敏词表(`sensitive_words`、`internal_domains`)、`exclude_dirs`(与 `[rsi] exclude_dirs` 取并集)、`team_project_keys`(只读)。不给 overlay 时照常采集,`rsi status` 报 `warnings: ["overlay_absent"]`。
- R20-2.5 状态目录 = `<repo>/.state/`。rsi 的全部入口(自动与前台)**忽略** `KIT_STATE_DIR` 与 `KIT_WRITE_ROOTS`,除非同时设了 `KIT_TMP`(测试夹具),保证前台与后台读写同一份状态(待定夺 Q7)。

**分层解析(R20-2.6;错误优先级按表中从上到下,先命中先报)**

| 层        | 内容                                                                                                                                                                   | 失败结果                       |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| L-file    | 文件存在性、R20-2.2 校验、读取                                                                                                                                         | `off`                          |
| L-toml    | TOML 解析                                                                                                                                                              | `off`                          |
| L-base    | `RsiBaseSchema`(strict):`enabled`、`repo`、`overlay`、`agents` 的类型;`exclude_dirs` / `exclude_names` 只校验为「字符串数组、≤ 256 项」;`session` 只校验为「表或缺省」 | `off`                          |
| L-enabled | `enabled === true`                                                                                                                                                     | `off`(`disabled`)              |
| L-repo    | R20-2.3                                                                                                                                                                | `off`                          |
| L-overlay | R20-2.4(仅当给了 overlay)                                                                                                                                              | **停止采集**                   |
| L-policy  | 排除项内容:`exclude_dirs` 每项绝对路径、≤ 4096 字节、无 NUL / 控制字符;`exclude_names` 每项 1..255 字节、无 `/`、非 `.` / `..`、无 NUL / 控制字符                      | **停止采集**                   |
| L-session | `[rsi.session]`(P1 的 `RsiSessionSchema`)                                                                                                                              | **只禁用会话授权**(P1);L0 照常 |

> **v3.1 修订(§21.18 第 19 条)**:L-base 对 `auto`、`capability`、`contrib` 与 `session` 一样只校验为「表或缺省」;其后追加 L-auto / L-cap / L-contrib 三层,失败只禁用对应能力(R21-2.1)。

| 键              | 类型                              | 缺省                      | 约束                                                         |
| --------------- | --------------------------------- | ------------------------- | ------------------------------------------------------------ |
| `enabled`       | boolean                           | `false`                   | 字符串 `"true"` 在 L-base 失败(`cfg_schema`),不是 `disabled` |
| `repo`          | string                            | —                         | `enabled = true` 时必填(缺失 → `repo_invalid`)               |
| `overlay`       | string                            | 不设                      | R20-2.4                                                      |
| `agents`        | `("claude" \| "codex" \| "pi")[]` | `["claude","codex","pi"]` | 去重后非空;其它值在 L-base 失败(待定夺 Q12)                  |
| `exclude_dirs`  | string[]                          | `[]`                      | L-policy                                                     |
| `exclude_names` | string[]                          | `[]`                      | L-policy                                                     |
| `session`       | 表                                | 不设                      | P1 占位(§20.10)                                              |

示例(说明性,TOML 解析后的对象):

```json
{
  "rsi": {
    "enabled": true,
    "repo": "/home/u/agent-kit",
    "overlay": "/home/u/.config/agent-kit/overlay.toml",
    "agents": ["claude", "pi"],
    "exclude_dirs": ["/home/u/clients"],
    "exclude_names": ["client-x"]
  }
}
```

错误示例:`exclude_dirs` 含相对路径 → 状态照算(`armed` / `confirmed`),阻断范围 = 停止采集,原因码 `exclude_invalid`(不是「少排除一项继续采」)。

```json
{ "rsi": { "enabled": true, "repo": "/home/u/agent-kit", "exclude_dirs": ["clients"] } }
```

**原因码(R20-2.7,`rsi status` 的 `reason` 与日志只报码)**

| 问题                                                                          | 结果                                                                                          | 原因码                                                                                            |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 文件不存在 / 无 `[rsi]`                                                       | `off`                                                                                         | `absent` / `no_section`                                                                           |
| 符号链接 / 属主 / 组或其他人可写 / 非普通文件或硬链接 / 超 64KiB / 读取权限错 | `off`                                                                                         | `cfg_symlink` / `cfg_owner` / `cfg_perm` / `cfg_not_regular` / `cfg_too_large` / `cfg_unreadable` |
| TOML 解析失败 / L-base 失败                                                   | `off`                                                                                         | `cfg_parse` / `cfg_schema`                                                                        |
| `enabled` 为 `false` 或缺省                                                   | `off`                                                                                         | `disabled`                                                                                        |
| `repo` 缺失或不合规                                                           | `off`                                                                                         | `repo_invalid`                                                                                    |
| overlay 不合规                                                                | 停止采集                                                                                      | `overlay_invalid`                                                                                 |
| 排除项内容不合规                                                              | 停止采集                                                                                      | `exclude_invalid`                                                                                 |
| `exclude_dirs` 某项不存在                                                     | 照常生效(按字面前缀排除;挡住重建后的同路径)                                                   | —                                                                                                 |
| 重复项                                                                        | 去重,不报错                                                                                   | —                                                                                                 |
| 项目索引损坏 / 缺失 / 盐指纹不符                                              | 继续采集但不给摘要:L0 写信号库,索引不被覆盖(只能 `--rebuild-index` 替换),所有输出把信号计入 U | `index_invalid` / `index_absent`                                                                  |
| `[rsi.session]` 不合规或过期                                                  | 只禁用会话授权(P1)                                                                            | `session_invalid` / `session_expired`                                                             |
| 某 agent 会话根链上有符号链接、不是目录;pi 且 `PI_CODING_AGENT_DIR` 已设      | 该 agent 记 `not_evaluated`,其余照常                                                          | `root_symlink` / `root_not_dir` / `pi_dir_override`                                               |

- R20-2.8 「停止采集」:状态照算(`armed` / `confirmed`),`rsi status` / `rsi projects` 照常展示已有数据;worker、`tick --write` 不读任何会话文件(结果 `skipped_collect_blocked`);hint 输出空串。
- R20-2.9 会话根固定:claude `~/.claude/projects`,codex `~/.codex/sessions`(不含 `archived_sessions`),pi `~/.pi/agent/sessions`。只读普通文件(`lstat` 判定;符号链接、FIFO、设备跳过并计数 `skipped_not_regular`),沿用单行 64MiB 上限。`PI_CODING_AGENT_DIR` 的「已设置」语义要传到 worker:poke 发现它已设时给 worker 环境加 `KIT_RSI_PI_DIR_SET=1`(只传存在性,不传路径;§20.9 第 2 条);钩子环境里没有该变量时(例如 claude 的钩子),worker 读默认 pi 根,这是已知差异。

### 20.3 命令面、退出码与稳定码

```
agent-kit rsi tick [--write] [--json]
agent-kit rsi poke --agent <claude|codex|pi>
agent-kit rsi hint --agent <claude|codex|pi>
agent-kit rsi status [--json] [--ack]
agent-kit rsi projects [--json | --paths] | --rebuild-index [--write] [--json]
agent-kit rsi confirm
agent-kit rsi stop
agent-kit rsi purge (--project <绝对路径> | --excluded | --resume) [--write] [--json]
agent-kit __rsi --background          (内部入口,不进 --help、不在 COMMANDS;只接受这一个精确形状,别的参数退出 2)
```

`rsi` 不带子命令或子命令未知 → 退出 2 `RSI_USAGE reason=unknown_subcommand`。P1 预留子命令(`digest`、`session`、`hooks`、`dismiss`、`should-continue`)在 P0 注册为命令桩,退出 64(§7)(A4 / A5 起 `digest`、`session`、`hooks` 已实装;A6 起 `dismiss` 已实装,见 §20.17,预留只剩 `should-continue`)。

**稳定码总表(R20-3.0;实现从 `src/contracts/rsi.ts` 的一份枚举生成,测试断言文档与枚举一致)** (订正见 §20.14 B3 订正 B3b-3、B3c-7) (订正见 §20.14 B4 订正 #1)

| 类别                                    | 码                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 退出 |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `RSI_USAGE reason=`                     | `unknown_subcommand`、`unknown_arg`、`missing:--agent`、`bad_agent`、`mode_conflict`、`not_tty`、`paths_requires_tty`、`write_requires_mode`、`bad_path`、`root_mismatch`、`missing:--digest`、`missing:--json`、`missing:--owner`、`bad_date`、`unknown_id`、`bad_marker`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 2    |
| `RSI_NOT_RUN reason=`                   | `off`、`stopped`、`collect_blocked`、`locked`、`locked_over_ttl`、`not_confirmed`、`no_journal`、`binding_changed`、`purge_pending`、`digest_backlog`、`policy_changed`、`rate_limited`、`run_not_pending`、`dismiss_full`、`run_scan_incomplete`、`not_diverged`、`phase_not_available`、`ticket_expired`、`no_runtime`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 4    |
| 顶层(4)                                 | `RSI_SNAPSHOT_BUSY`、`RSI_EXEC_NOT_RUN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 4    |
| 顶层(1)                                 | `RSI_RUN_TAINTED`、`RSI_RUN_ATTRIBUTION_UNKNOWN`、`RSI_PURGE_NOT_EXCLUDED`、`RSI_CONFIRM_DECLINED`、`RSI_CONFIRM_STALE`、`RSI_HOOKS_DECLINED`、`RSI_INGEST_TOO_LARGE`、`RSI_STAGING_FULL`、`RSI_INGEST_REJECTED`、`RSI_AUTO_RESUME_BLOCKED`、`RSI_CONTRIB_DEGRADED`、`RSI_EXEC_DECLINED`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 1    |
| 顶层(0)(信息行,stderr,不改退出码)       | `RSI_PROPOSALS_READY`、`RSI_COLLECTION_STARTED`、`RSI_MANUAL`、`RSI_CLEAR_DONE`、`RSI_AUTO_RESUMED`、`RSI_AUTO_RESUME_PENDING`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 0    |
| `RSI_HOOKS_NOT_RUN reason=`             | `locked`、`agent_not_installed`、`restore_not_latest`、`shape_unverified`、`config_unparsable`、`config_shape_unsupported`、`config_not_canonical`、`foreign_kit_entry`、`ambiguous_entry`、`conflicting_shape_unowned`、`stale_plan`、`config_changed_during_write`、`config_changed_since_install`、`txn_residue_unknown`、`duplicate_in_local`、`duplicate_check_failed`、`agent_dir_overridden`、`residue_not_discardable`                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 4    |
| `RSI_HOOKS_WARN reason=`                | `prune_incomplete`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 0    |
| `RSI_FAIL_CLOSED reason=`               | 配置:`cfg_symlink`、`cfg_owner`、`cfg_perm`、`cfg_not_regular`、`cfg_too_large`、`cfg_unreadable`、`cfg_parse`、`cfg_schema`、`repo_invalid`、`overlay_invalid`、`exclude_invalid`;状态:`state_invalid`、`state_dir_unsafe`、`index_invalid`、`cursor_invalid`、`counts_invalid`、`snapshot_invalid`、`journal_invalid`、`signal_store_corrupt`、`salt_invalid`、`redactor_init`、`staging_too_large`、`staging_unsafe_entry`;运行:`lock_lost`、`write_denied`、`purge_incomplete`、`output_leak`、`stdin_unreadable`、`internal`;kit 钩子(A5):`hooks_target_unsafe`、`hooks_backup_invalid`、`hooks_ledger_invalid`;记账(A6):`dismissed_invalid`;个人层(§21 W0-12):`personal_repo_invalid`、`candidate_invalid`、`ledger_line_invalid`、`txn_invalid`、`probe_error`;审计与撤销凭据(§21 W0-22):`revocations_invalid`、`audit_invalid`;存储容量(§21 W0-26):`effects_full`、`audit_full` | 3    |
| 计数码(不改退出码,只进 `--json` 与日志) | `RSI_FILE_TOO_LARGE`、`RSI_LIMIT_FILES`、`RSI_LIMIT_BYTES`、`RSI_LIMIT_TIME`、`RSI_LIMIT_DEPTH`、`RSI_LIMIT_ENTRIES`、`RSI_INDEX_FULL`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | —    |

> **冻结后订正 W0-12(2026-11-09;R21-12.9、§21.24)**:上表已并入 §21 的稳定码——`RSI_USAGE` 追加 `bad_date`、`unknown_id`、`bad_marker`;`RSI_NOT_RUN` 追加 `not_diverged`、`phase_not_available`、`ticket_expired`、`no_runtime`(`rate_limited` 早已在);顶层(1)追加 `RSI_AUTO_RESUME_BLOCKED`、`RSI_CONTRIB_DEGRADED`、`RSI_EXEC_DECLINED`;顶层(4)追加 `RSI_EXEC_NOT_RUN`;`RSI_FAIL_CLOSED` 追加个人层五码。这些码在对应期(V1a / V1b / V4 / V5 / V6a / V6b)之前只是枚举常量、没有发码路径。

> **A4 订正 #2(R20-16.21)**:上表 P1 预留的 `RSI_INGEST_TOO_LARGE`、`RSI_STAGING_FULL`、`RSI_DIGEST_*`(落实为 `RSI_DIGEST_REJECTED`)、`RSI_SESSION_*`(落实为 `RSI_SESSION_DENIED`)随 A4 启用,另增 `RSI_INGEST_REJECTED`;`RSI_NOT_RUN reason=` 追加 `purge_pending`、`digest_backlog`、`policy_changed`。

> **A4 订正 #7(R20-16.5、R20-16.14)**:`RSI_USAGE reason=` 追加 `missing:--digest`、`missing:--json`、`missing:--owner`(`rsi digest` 缺 `--json`;`reflect --ingest` 缺 `--digest` / `--owner`),已并入上表第一行;契约原文只写「必填」未给具体码,A4 实装按既有 `missing:--agent` 的写法登记。

> **A5 订正 #1(R20-15.28、§20.15-11 第 8 条)**:`rsi hooks` 的稳定码已并入上表——`RSI_HOOKS_DECLINED`(顶层(1))、`RSI_HOOKS_NOT_RUN reason=…`(退 4;`locked|agent_not_installed|restore_not_latest|shape_unverified|config_unparsable|config_shape_unsupported|config_not_canonical|foreign_kit_entry|ambiguous_entry|conflicting_shape_unowned|stale_plan|config_changed_during_write|config_changed_since_install|txn_residue_unknown|duplicate_in_local|duplicate_check_failed|agent_dir_overridden|residue_not_discardable`)、`RSI_FAIL_CLOSED reason=hooks_target_unsafe|hooks_backup_invalid|hooks_ledger_invalid`(退 3,另有与上表同名的 `lock_lost`、`internal`)、`RSI_HOOKS_WARN reason=prune_incomplete`(退 0 的警告行);枚举:`src/contracts/rsi.ts`(`RSI_FAIL_CLOSED_REASONS`、`RSI_EXIT1_CODES`)与 `src/contracts/rsi-hooks.ts`(`RSI_HOOKS_NOT_RUN_REASONS`、`RSI_HOOKS_WARN_REASONS`),与上表逐行对拍(`rsi-codes-table`)。参数错误复用上表 `RSI_USAGE` 原因码。

> **A5 订正 #2(R20-15.28、§20.15-11 第 9 条 ①②;用户 2026-11-03 拍板)**:`RSI_HOOKS_NOT_RUN reason=` 追加两个专用码,取代 A5 实装时暂借的码——`agent_dir_overridden`:`PI_CODING_AGENT_DIR` 已设时 pi 的 install / uninstall / restore(此前暂借 `agent_not_installed`,其本义是 agent 根目录不存在);`residue_not_discardable`:`--discard-residue` 所选 journal 不存在、不属于该 agent、或不是可丢弃的状态(此前暂借 `txn_residue_unknown`;残留处理中遇到目标为第三种值仍是 `txn_residue_unknown`)。两者退 4、零写调用,行为不变。

> **A6 订正 #1(R20-17.23;A6i-1)**:上表已并入 A6 的稳定码——顶层(0)信息行 `RSI_PROPOSALS_READY`、`RSI_COLLECTION_STARTED`(只在 R20-17.12 条件下写 stderr,不改退出码);`RSI_NOT_RUN reason=` 追加 `run_not_pending`、`dismiss_full`、`run_scan_incomplete`;`RSI_FAIL_CLOSED reason=` 追加 `dismissed_invalid`。同时订正过时的「P1 预留(不实现)」行:该行所列 `RSI_INGEST_TOO_LARGE`、`RSI_STAGING_FULL`、`RSI_INGEST_REJECTED`(顶层(1))与 `purge_pending`、`digest_backlog`、`policy_changed`、`rate_limited`(`RSI_NOT_RUN`)早在 A4 订正 #2 启用,此次并入对应行并删除该行;`RSI_DIGEST_*` / `RSI_SESSION_*` 落实为 `RSI_DIGEST_REJECTED`、`RSI_SESSION_DENIED`(顶层码,A4 订正 #2)。`dismiss` 不再是 P1 预留桩(`RSI_P1_RESERVED_SUBCOMMANDS` 只剩 `should-continue`)。枚举:`src/contracts/rsi.ts`(`RSI_INFO_LINE_CODES` 等),与上表逐行对拍(`rsi-codes-table`,新增 `top0` 类别;`rsi-pending-doc.ts` 的例外清单随之清空)。

> **N4 订正 #3(R20-18.23)**:`judge --ingest` / `--confirm-reflector` 的稳定码(`JUDGE_USAGE`、`JUDGE_INGEST_REJECTED` 及其封闭子码、`JUDGE_CONFIRM_DECLINED`、`JUDGE_CONFIRM_STALE`、`JUDGE_FAIL_CLOSED reason=freeze_unavailable`)前缀是 `JUDGE_`,不属 rsi 命令族,**不并入本总表**,登记在 `src/contracts/judge-ingest.ts` 并与 §20.18-5 的表逐行对拍;它复用的 `RSI_SESSION_DENIED`、`RSI_RUN_TAINTED`、`RSI_RUN_ATTRIBUTION_UNKNOWN`、`RSI_NOT_RUN`、`RSI_FAIL_CLOSED` 已在本表内。

配置类原因码只在**前台命令确实需要读配置并因此无法继续**时以 `RSI_FAIL_CLOSED` 报出(例如 R20-4.8 的暂存区即时闸);`rsi status` 遇到同样的配置问题退出 0、在 `reason` 字段里报码;自动入口一律静默空操作。设计稿里的顶层码 `RSI_INDEX_INVALID` 在本节写作 `RSI_FAIL_CLOSED reason=index_invalid`(与 §19 风格一致)。

#### 20.3.1 `rsi tick [--write] [--json]`(A2)

- R20-3.1.1 **无 `--write` = 纯计划,零写入**:算出将读的文件数、字节数、预计新增信号数、项目 P / X / U / n、cursor 指纹是否匹配,打印后退出 0。不拿锁、不建目录;盐存在则只读,不存在则用内存临时盐(`--json` 里 `salt: "ephemeral"`,此时不输出依赖 key 的计数)。读快照不一致 → 退出 4 `RSI_SNAPSHOT_BUSY`。属 A5 零写入命令集。 (订正见 §20.14 B4 订正 #4) (订正见 §20.14 B5 订正 B5a-1、B5e-1)
- R20-3.1.2 `--write`:前台执行一次完整 L0,不受节流与 L0 间隔约束,受锁、状态机、资源上限约束;`armed` 下只做列举并更新 `state.json` / `counts.json` 的计数;`confirmed` 下采集。成功(含 `ok_partial`)清除熔断(R20-6.6)。熔断打开时照常执行——它是用户清除熔断的入口。 (订正见 §20.14 B4 订正 #4) (订正见 §20.14 B5 订正 B5a-1)
- R20-3.1.3 退出码:0;2;3(`RSI_FAIL_CLOSED`);4(`off`、`stopped`、`collect_blocked`、`locked`、`locked_over_ttl`、`RSI_SNAPSHOT_BUSY`)。 (订正见 §20.14 B5 订正 B5-0-1、B5a-1)
- R20-3.1.4 `--json` 键集合固定:`mode`、`state`、`reason`、`salt`、`files_planned`、`files_read`、`bytes_read`、`signals_new`、`sessions_new`、`projects`(`{collecting, excluded, new}`)、`unknown_signals`、`skipped`(`{not_regular, too_large, unchanged, excluded, self_state, unknown_project}`)、`limits_hit`(计数码数组,升序)、`cursor`(`{fingerprint_match, full_scan: {epoch, done}}`)、`duration_ms`。不含路径、key、项目名。 (订正见 §20.14 B4 订正(补) B4c2-6) (订正见 §20.14 B5 订正 B5a-1)

#### 20.3.2 `rsi poke --agent <id>`(A3,钩子专用)

- R20-3.2.1 **不阻塞宿主**:退出码恒 0;stdout、stderr 恒为空(参数错误也不输出);不读 stdin、不等 stdin 关闭。自身工作有 1s 的**尽力**预算(`RSI_POKE_BUDGET_MS`):每一步之间查一次已耗时,超出即放弃、退出 0;Node 启动与单个同步系统调用的耗时不受这条约束,验收以「stdin 为永不关闭的管道时,进程在 2s 内退出」判定。
- R20-3.2.2 判定顺序:R20-1.6 跳过条件 → 配置(`off` / 停止采集 → 空操作)→ 状态(`stopped` → 空操作)→ 熔断打开且未到半开时间 → 空操作 → L0 到期(读 `state.json` 的 `last_tick.completed_at`,距今 ≥ 6h 或时钟往回走)→ 不到期则空操作 → 启动预留(R20-6.2)→ 经零网络的 `runSelf` 桥接起 `__rsi --background`(`self` 目标:本包自己的 `dist/cli.js`;detached、stdio 丢弃、`unref`;`cwd` 固定为 `[rsi] repo`,需给 `RunSelfOptions` 加受校验的 `cwd`,§20.9 第 3 条)。
- R20-3.2.3 **可诊断状态**:只有走到启动预留才写入:预留标记 + `log.jsonl` 一行(`trigger=poke`、`agent`、`action=spawned|spawn_failed`)。其余分支零写入,原因由 `rsi status` 现算(配置、状态、熔断、到期),不依赖 poke 留痕。
- R20-3.2.4 `--agent` 缺失、非法或不在 `[rsi] agents` 里 → 空操作(不报错)。

#### 20.3.3 `rsi hint --agent <id>`(A3)

- R20-3.3.1 退出码恒 0;任何失败(参数、配置、快照不一致、超过 1s 尽力预算、索引损坏)输出空串。读集合**仅限**:用户配置与 overlay(排除项并集);`.state/rsi/{snapshot.json,state.json,projects.json,counts.json}`;对索引里的根路径做 `lstat` / `realpath`(元数据读取,≤ `RSI_INDEX_MAX_ENTRIES` 次,用于 R20-4.3 的 U 判定)。不读盐(用 `projects.json` 与 `counts.json` 各自的 `salt_fp` 互相核对)、不读信号库、不读会话文件、不拿锁。
- R20-3.3.2 输出为下列模板之一加一个 `\n`,或空串;**≤ 200 字节**(含换行,`Buffer.byteLength`);不含路径、项目名、key、摘录、会话 id。每个计数显示 `min(n, 9999)`,超过写 `9999+`。 (订正见 §20.14 B4 订正 #3) (订正见 §20.14 B4 订正(补) B4a-5)

```
confirmed:agent-kit RSI: 新信号 N、待反思聚类 K、待审提案 M、项目 P(新增 n、排除 X、归属不明 U)。仅在用户要求时使用技能 agent-kit-rsi。
armed:    agent-kit RSI: 待确认,将采集 P 个项目。仅在用户要求时运行 agent-kit rsi confirm。
```

(`confirmed:` / `armed:` 是本表的标签,不是输出。所有计数取最大显示值时,前者含换行 194 字节、后者 106 字节。)

- R20-3.3.3 计数口径(全部由 `counts.json` + 当前配置 + 当前索引现算,R20-4.6):N = 近 7 个 UTC 日内由 L0 新增、归属为「采集中」的信号数;K = 剔除 X 与 U 的证据后,仍达到 reflect 干跑聚类门槛(与 reflect 干跑同一常量)的聚类数;M = 证据全部归属「采集中」且不是 tainted 的暂存 run 里的提案数;P / X = 采集中 / 已排除项目数;n = 新增项目数(R20-4.2a);U = 归属不明信号数。 (订正见 §20.14 B4 订正 #3) (订正见 §20.14 B4 订正(补) B4c1-1)
- R20-3.3.4 输出条件:`confirmed` 下 K ≥ 3(`RSI_HINT_MIN_CLUSTERS`)或 M ≥ 1 或 n ≥ 1;`armed` 下恒输出第二个模板;其余状态空串。同一 agent 30 分钟(`RSI_HINT_DEDUP_MINUTES`)内只输出一次:输出前独占创建 `.state/rsi/hint/<agent>-<窗口序号>`,`EEXIST` → 空串。这是 hint 唯一的写入;输出空串的调用零写入(待定夺 Q5)。
- R20-3.3.5 P0 只有纯文本。claude / codex 钩子要求的 JSON 输出形状(`hookSpecificOutput.additionalContext`)是 P1(A5)的 `--format`;P0 传 `--format` 按参数错误处理(退出 0、空串)。

> **v3.1 修订(§21.18 第 14 条,V1 生效)**:新增 `--canary` 分组路径(R21-6.2、R21-6.10、R21-6.11):只由「每会话开始一次」的钩子形状调用,不受 30 分钟去重;被随机的会话两组都输出中性关联标记,treat 组另附 ≤ 1536 字节的通用规则正文与「自动产出、未经核验」标记;标记对 G1 / G2 豁免,reader 识别后排除出评估指标(R21-6.9)。写入扩为去重标记、分组账一行、周报标记(均独占创建或单行追加,不拿锁);读集合只追加 `canary.json`、`canary-admission.json`、`AUTO_PAUSE`。计数行模板与 ≤ 200 字节不变;每周首次改输出周报行(R21-13.2)。

#### 20.3.4 `rsi status [--json] [--ack]`(A2)

- R20-3.4.1 只读(`--ack` 除外),不拿锁,按快照协议读(R20-5.6)。退出码:0(含 `off`、停止采集、存在 tainted run——这些是状态,不是错误);2;3(状态文件存在但过不了 schema);4 `RSI_SNAPSHOT_BUSY`。
- R20-3.4.2 `--json` 键集合固定:`state`、`reason`、`first_armed`(布尔,R20-1.5a)、`overlay`(`absent|ok|invalid`)、`agents`(`[{id, status: ok|not_evaluated, reason}]`)、`counts`(`{projects_collecting, projects_excluded, projects_new, unknown_signals, signals_total, signals_new_7d, clusters_pending, staged_runs, staged_proposals, tainted_runs}`)、`last_tick`(`{at, trigger, outcome, code, duration_ms, files_read, bytes_read}` 或 `null`)、`breaker`(`{state: closed|open|half_open, kind: retryable|safety|null, consecutive_failures, until}`)、`index`(`{status: ok|absent|invalid, entries}`)、`cursor`(`{status: ok|absent|invalid, fingerprint_match, full_scan: {epoch, done, last_completed_at}}`)、`snapshot`(`ok|absent|stale|invalid`)、`confirm`(`{confirmed_at, policy_fp12, invalid_reason}` 或 `null`)、`stop`(`{present, at}`)、`purge`(`{journal: absent|present}`)、`lock`(`free|held|held_over_ttl|stale|unsafe`;D7:`rsi/` 或锁文件元数据不合规时是 `unsafe`,不是读不到)、`tainted`(`[{run_id, reason}]`,`reason` ∈ `exclude|purge`;**只列 id 与原因码**,这是 `RSI_RUN_TAINTED` 拒绝面之外唯一的展示)、`warnings`(`overlay_absent`、`cloud_sync_suspected`、`index_full`、`breaker_open`)。不含路径、key、项目名。 (订正见 §20.14 B3 订正 B3a-3) (订正见 §20.14 B4 订正(补) B4a-6、已定决定) (订正见 §20.14 B5 订正 B5-0-3、B5a-9)
- R20-3.4.3 `--ack`:需要 stdin 与 stdout 为 TTY(否则 `not_tty`),拿锁,把 `state.json` 的 `projects_ack_generation` 设为当前索引 `generation`(「新增项目 n」清零)。 (订正见 §20.14 B5 订正 B5a-2)

#### 20.3.5 `rsi projects`(A2)

- R20-3.5.1 缺省文本:每行一项,按 `status` 分别成形:`collecting` / `excluded` / `purge_pending` / `new` 行为 `key=<p_ 后 8 位> name=<目录名> sessions=<n> signals=<n> status=<…>`;`unknown` 行为 `key=<p_ 后 8 位> sessions=<n> signals=<n> status=unknown`(**无** name、无 path,N7);末行 `projects collecting=P excluded=X new=n unknown_signals=U`。按 key 升序。首次 `armed`(无盐)的行形如 `key=- name=<目录名> sessions=<n> status=pending`(现算,R20-4.2),归属不明会话只计入末行的 `unknown_sessions=`。`purge_pending` = 已排除但信号库仍有该 key 的信号。 (订正见 §20.14 B3 订正 B3a-2、B3a-4)
- R20-3.5.2 目录名 = 最近一次见到的根路径的 basename,清洗:C0 / C1 控制字符、Unicode 格式字符(含 bidi 覆盖与隔离、零宽字符)、私用区与未分配码点替换为 `?`,按码点边界截到 64 字节。
- R20-3.5.3 `--paths`:只在 stdout 是 TTY 时允许(否则 `paths_requires_tty`),与 `--json` 互斥(`mode_conflict`);`collecting` / `excluded` / `purge_pending` / `new` 行末追加 `path=<路径>`(同 R20-3.5.2 的清洗,不截断长度;`unknown` 行不追加)。
- R20-3.5.4 `--json`(键集合固定):`{state, first_armed, rows: [{key8, name, sessions, signals, status}], summary: {collecting, excluded, new, unknown_signals, unknown_sessions}}`;`unknown` 行的 `name` 为 `null`;首次 `armed` 的 `key8` 为 `null`。 (订正见 §20.14 B4 订正(补) B4a-5)
- R20-3.5.5 `--rebuild-index [--write]`:`confirmed` / `stopped` / 失效后的 `armed` 下可用(首次 `armed` 无盐 → 退出 4 `not_confirmed`);用 rsi 口径(R20-4.1:canonical cwd)重新解析会话 cwd、用本机盐重算 key;干跑打印将写入的条目数与将变为可归属的信号数;`--write` 拿锁、整体替换 `projects.json`。旧索引有效时保留各 key 的 `first_indexed_generation`;旧索引无效时重建条目一律记 `first_indexed_generation = 0`(不算新增)。信号库里有、按 rsi 口径重算不出来的 key(例如手动 `signals collect --allow-project <父目录>` 采的,其 key 是 allow 路径的哈希)仍计入 U,**不**用新算出的 key 冒充。 (订正见 §20.14 B4 订正 #10) (订正见 §20.14 B4 订正(补) B4a-8、B4c1-6) (订正见 §20.14 B5 订正 B5a-3、B5a-4、B5a-5)
- R20-3.5.6 泄漏闸:stdout 里出现 HOME、`KIT_TMP`、状态目录、仓库根的绝对路径 → 整份作废,退出 3 `output_leak`;**豁免只限 `--paths` 行的 `path=` 字段值**。退出码:0;2;3;4(`RSI_SNAPSHOT_BUSY`、`not_confirmed`)。

#### 20.3.6 `rsi confirm`(A2)

- R20-3.6.1 stdin 与 stdout 都必须是 TTY(否则 `not_tty`,退出 2);状态必须是 `armed` 或 `stopped`(`off` → 退出 4;`confirmed` → 退出 0,stdout `confirm already`)。 (订正见 §20.14 B5 订正 B5b-1、B5b-2、B5b-6)
- R20-3.6.2 展示:做一次 `armed` 列举(R20-1.4,不读正文),打印与 `rsi projects` 相同的清单与汇总、固定说明(将读取这些项目的会话全文并脱敏后存入本机信号库;排除写法;`rsi stop` / `rsi purge` 的作用),然后要求输入 `yes`。同时在内存记下**展示指纹**:`repo` 的 `realpath` 与 `(dev, ino)`、`agents`、规范化排除项哈希集合、overlay 的有无与 sha256、kit 主版本。 (订正见 §20.14 B5 订正 B5b-3)
- R20-3.6.3 输入不是 `yes` → 退出 1 `RSI_CONFIRM_DECLINED`,零写入。输入 `yes` → 拿锁 → 重读配置与状态、重算展示指纹;与展示时任一项不同 → 退出 1 `RSI_CONFIRM_STALE`,零写入(用户须重新运行看新清单,待定夺 Q18)。一致才写 `state.json` 的 `confirm` 记录 `{confirmed_at, kit_major, agents, exclude_hashes, repo_dev_ino, overlay_sha256, policy_fp, baseline_pending: true}`(不存路径原文)、删停止标记、清熔断。 (订正见 §20.14 B4 订正 #7) (订正见 §20.14 B5 订正 B5b-4、B5b-5、B5b-6)
- R20-3.6.4 TTY 判据只是**尽力**区分人与脚本(有 shell 的 agent 可以开伪终端),不是安全边界(设计稿 §6.3)。

#### 20.3.7 `rsi stop`(A2)

- R20-3.7.1 独占创建 `.state/rsi/STOP`(内容 `{at, by: "user"}`;已存在则不改,退出 0)。**不拿 `rsi/lock`**,须能在 worker 持锁时写入。不需要 TTY。配置不可用时找不到仓库:退出 0,stdout `stop noop reason=<码>`(此时 worker 在下一个检查点也会因配置不可用而放弃,R20-6.8)。 (订正见 §20.14 B3 订正 B3a-1)
- R20-3.7.2 三种语义分开承诺:①**停止未来调度**:标记存在期间 poke、顺带调度、`tick --write` 不再起采集;②**阻止下一次**:已预留、尚未拿到锁的 worker 拿锁后先查标记,存在即退出,不读任何会话文件;③**终止运行中**:持锁的 worker 在下一个检查点(R20-6.8)看到标记,放弃本次全部未提交结果、不推进 cursor、释放锁,日志记 `stopped`。①②在标记落盘后成立;③的时延上界是一个检查点间隔,不是零。已提交的信号不被撤回(删除用 `rsi purge`)。
- R20-3.7.3 清除:只有 `rsi confirm`(待定夺 Q11)。

#### 20.3.8 `rsi purge`(A2)

- R20-3.8.1 `--project <绝对路径>` / `--excluded` / `--resume` 三选一(否则 `mode_conflict`;`--project` 非绝对路径 → `bad_path`)。命中集合 K:`--excluded` = 当前判为已排除的全部 key;`--project <p>` = 索引里任一见过的根路径落在 `p` 之内(按 R20-4.4 口径)的 key,且**每个**命中 key 当前都已被排除,否则退出 1 `RSI_PURGE_NOT_EXCLUDED`、零写入(待定夺 Q8)。 (订正见 §20.14 B5 订正 B5c-1、B5c-7)
- R20-3.8.2 干跑打印命中 key 数,将删的信号 / 会话计数行 / cursor 条目 / 索引条目数,将 taint 的暂存 run 与 promote 产物数,以及固定说明「已合进 git、发成 PR 或 `git apply` 到工作树的内容不在 kit 管辖范围」。`--write` 要求 TTY、状态为 `armed`(已有数据时)/ `confirmed` / `stopped`、拿锁。 (订正见 §20.14 B5 订正 B5c-1、B5c-5)
- R20-3.8.3 删除范围:命中 key 的信号(重写 `.state/signals/<agent>/<yyyymm>.jsonl`)、会话计数行、cursor 条目、索引条目、`counts.json` 里相应的统计、`.state/rsi/digests/` 下全部文件(P1 才会有);**不删**盐、日志(本来不含 key)、暂存 run 与 promote 产物的目录(按 N6 taint,R20-4.7)。 (订正见 §20.14 B5 订正 B5c-3)
- R20-3.8.4 **事务**:拿锁 → 写 `.state/rsi/purge-journal.json`(`RsiPurgeJournal`:命中 key 集合、**此刻经信号库算出的待 taint 目标集合**(暂存 run id 与 promote 产物 id)、阶段 `planned → tainted → signals_rewritten → indexed → done`)→ taint 目标集合里的每一项(R20-4.7)→ 重写信号库与会话计数(逐文件临时文件 + rename)→ cursor、索引、`counts.json` → 快照清单 → 删 journal。续做一律按 journal 里**已记下的**目标集合,不重新从信号库推导(信号可能已删)。 (订正见 §20.14 B5 订正 B5-0-2、B5c-3、B5c-4、B5c-6)
- R20-3.8.5 **续做入口**:journal 存在时,①`rsi purge --resume --write`(前台;`armed` / `confirmed` / `stopped` 均可,`stopped` / `armed` 的自动写禁令对它不适用——它完成的是用户已授权的删除);②`confirmed` 下的 worker 与 `tick --write` 在做自己的事之前先续做;③hint 输出空串、`rsi status` 报 `purge.journal = present`;④R20-4.8 的读暂存区命令退出 3 `purge_incomplete`。配置为 `off` 时没有入口(找不到仓库),此时 hint 与 P1 digest 也都不输出,不构成泄漏;配置恢复后先续做(待定夺 Q21)。续做失败 → `RSI_FAIL_CLOSED reason=purge_incomplete`(熔断按 safety)。没有 journal 时 `--resume` 退出 4 `no_journal`。 (订正见 §20.14 B5 订正 B5c-4、B5c-8)
- R20-3.8.6 退出码:0 完成 / 干跑;1 `RSI_PURGE_NOT_EXCLUDED`;2;3;4(`locked`、`off`、首次 `armed` 的 `not_confirmed`、`no_journal`)。 (订正见 §20.14 B5 订正 B5c-2、B5c-5)

#### 20.3.9 `__rsi --background`(A3,worker)

- R20-3.9.1 `src/cli.ts` 单独识别,只接受这一个精确形状;不输出;stdio 丢弃;环境经 `runSelf` 的具名白名单(需追加 `KIT_AUTO_RSI`、`KIT_RSI_CHILD`、`KIT_RSI_PI_DIR_SET`,§20.9 第 2 条)。
- R20-3.9.2 流程:重读配置与状态 → 拿 `rsi/lock`(拿不到 → 日志 `skipped_locked`)→ 锁内:快照未完成提交则重建(R20-5.6)→ 续做 purge journal(仅 `confirmed`)→ 把所有已有 `TAINTED` 的清理补完(R20-4.7)→ 查停止标记 → 查熔断 → 再查 L0 到期 → 记 attempt(R20-6.4)→ 记下本次**运行绑定**(`repo` 的 `realpath` 与 `(dev, ino)`、`policy_fp`、`agents`、确认记录的 `confirmed_at`)→ `armed` 列举或 `confirmed` 采集 → 新的 taint → 提交(R20-6.9)→ 记结果、更新熔断 → 释放锁。
- R20-3.9.3 worker 调用的采集、索引、taint、提交都是**不拿锁**的服务函数,参数必须带调用方持有的锁句柄(类型上不可缺省),每个提交点前 `assertHeld()`;手动 `signals collect`、`rsi tick --write` 是顶层,自己拿锁后调用同一组服务函数。

### 20.4 项目索引、排除、purge 与 taint(N5 / N6 / N7)

**项目根与 key**

- R20-4.1 rsi 路径的「项目根」= 会话 cwd(reader 的 `cwd_hint`)经 `exclude.ts` 的 `canonical()`(最长已存在前缀的 realpath + 去尾斜杠;需导出)后的路径,即现有 `signals collect` **无 allow 名单分支**的 `projectRoot`;`project_key = projectKeyFor(salt, 项目根)`(§9)。手动 `signals collect --allow-project <绝对路径>` 命中时 `projectRoot` 是 allow 路径(父目录下多个子目录共享一个 key),这一差异保留:手动 collect 更新索引时记的是它自己用的 `projectRoot`,所以 key 与根路径仍对应;只有 `--rebuild-index` 重算不出这类 key(R20-3.5.5)。P0 不向上找 git 根(待定夺 Q3)。cwd 为空、相对路径、取不到 → 归属不明。

**索引 `.state/rsi/projects.json`(`RsiProjectIndex`,0600)**

- R20-4.2 只在有盐之后由持锁写入方维护(worker、`tick --write`、手动 `signals collect`、`--rebuild-index --write`、purge);首次 `armed` 下不存在,`rsi projects` / `rsi confirm` 在首次 `armed` 下现算清单、不落盘(待定夺 Q2)。 (订正见 §20.14 B4 订正(补) B4c1-5)

```json
{
  "schema_version": 1,
  "salt_fp": "3f2a9c1d7e4b",
  "generation": 42,
  "entries": [
    {
      "key": "p_0123456789abcdef",
      "roots": [
        {
          "path": "/home/u/work/proj",
          "dev": 16777230,
          "ino": 1234567,
          "first_seen": "2026-10-23",
          "last_seen": "2026-10-24"
        }
      ],
      "sessions": 3,
      "signals": 17,
      "first_indexed_generation": 40
    }
  ]
}
```

- `salt_fp` = `sha256(盐)` 前 12 位,写入方对照真实盐;不符 → 整个索引按 `index_invalid`。`entries` 按 `key` 严格升序、唯一;每个 key 的 `roots` 1..8 条(保留最早一条与按 `last_seen` 最近的 7 条);`path` 是绝对路径、≤ 4096 字节、无 NUL;条目 ≤ 10000(`RSI_INDEX_MAX_ENTRIES`),满了新 key 不再入索引(其信号计入 U,计数码 `RSI_INDEX_FULL`,`warnings` 报 `index_full`)。`generation` 每次写入加一。日期只到天。
- 索引只在本机、只给 `rsi projects --paths` 与 hint / status 的现算用;路径与目录名不进 hint、status、日志、计数投影、P1 digest。
- R20-4.2a **新增项目 n**:`first_indexed_generation > state.json.projects_ack_generation` 且归属「采集中」的 key 数。确认后的第一次成功 L0 把 `projects_ack_generation` 设为该次写入的 `generation` 并清 `baseline_pending`(确认时看过的清单不算新增);之后由 `rsi status --ack` 推进。用 generation 而不用时间戳,时钟回拨不影响。 (订正见 §20.14 B4 订正 #7) (订正见 §20.14 B4 订正(补) B4c2-4)

**归属判定(N7,R20-4.3)** (订正见 §20.14 B3 订正 B3c-4、B3c-11)

每个 key 现算并且**只**落入一类(优先级从高到低):

1. **已排除(X)**:该 key 的任一 `roots[].path` 命中当前排除规则(R20-4.4);根路径已不存在也照算(按字面前缀)。
2. **归属不明(U)**:索引缺失 / 损坏 / `salt_fp` 与 `counts.json` 不符;key 不在索引里;所有根路径都已不存在;最近一次见到的根路径现在的 `realpath` 与记录不逐字节相等(大小写变化、NFC / NFD 变化、经由别的符号链接);或其 `(dev, ino)` 与记录不同(换卷、删后重建)。
3. **采集中(P)**:其余。

- U 只以「信号条数」出现在 hint、`rsi status --json`、`rsi tick --json`、`log.jsonl` 里;`rsi projects` 里 U 行只有 key 前缀与计数。
- 移动 / 改名:新根产生新 key、新条目;旧 key 落入 U(或 X)。排除按「该 key 见过的任一根路径」判。

**排除比较口径(R20-4.4)**

- 排除项与根路径都先 `canonical()`。`exclude_dirs` 命中 = 根路径等于排除路径或位于其下(按 `/` 段边界);`exclude_names` 命中 = 任一根路径的 basename 等于该名字。**比较时折叠大小写**(只会多排除),另加:排除路径当前存在时,根路径的任一祖先目录 `(dev, ino)` 与之相同也算命中(认出 NFD、firmlink、大小写不敏感卷上的同一目录)。设计稿 §8 的「不无条件折叠大小写」针对 allow 名单的放宽方向;rsi 路径没有 allow 名单,折叠只是更保守(待定夺 Q4)。
- 自我排除照旧(`withSelfExclusion`:状态目录内或含 `.state/reflect/cwd` 段 → `self_state`)。
- rsi 路径不要求「至少一条排除或 allow」(D9);手动 `signals collect` 的默认拒绝不变。

**计数投影 `.state/rsi/counts.json`(`RsiCounts`,R20-4.5)** (订正见 §20.14 B4 订正(补) B4c1-1、B4c1-2、B4c2-3)

hint / status 现算所需的数据,由每个持锁写入方在提交时重算并写入:`{schema_version, salt_fp, generation, computed_at, cluster_min, per_key: {<key>: {signals_total, sessions, signals_by_day: {<YYYY-MM-DD>: n}}}, clusters: [{cluster_id, evidence_by_key: {<key>: n}}], staged: [{run_id, proposals, evidence_keys: [<key>], tainted}], unknown_keys_signals}`。`signals_by_day` 只保留最近 8 个 UTC 日;`clusters` ≤ 500、`staged` ≤ 5000;`evidence_keys` 里映射不到 key 的证据记为字面量 `"?"`(按 U 处理)。`reflect --run-llm` 新建暂存 run、`judge` 改写提案、taint 之后都在同一把锁内更新 `staged`。

**排除立即对历史生效(R20-4.6)** (订正见 §20.14 B4 订正(补) B4c1-2)

- 判定点:hint、`rsi status`、`rsi projects`、`rsi tick --json` 的计数,R20-4.8 的暂存区即时闸,以及 P1 的 digest / ingest,**每次调用时**按当前配置 + 当前索引 + `counts.json` 现算 X / U,不使用任何缓存的排除结论。写下排除后的**下一次**调用即不再把该项目算入 P、K、N、M、n,不需要等待重采。
- 写下排除不删除数据(信号库、会话计数、索引保留);删除只走 `rsi purge`。

**taint(N6,R20-4.7)** (订正见 §20.14 B3 订正 B3c-2、B3c-3、B3c-10) (订正见 §20.14 B4 订正(补) B4c1-3、B4c1-7) (订正见 §20.14 B5 订正 B5c-4、B5e-1)

> **v3.1 修订(§21.18 第 15 条,V1 生效)**:taint 扩到自动产出:未生效候选永不进灰度,已生效候选进回滚;对自动产出,「立即生效」收窄为「下一次 hint 起不再注入、不再作新证据」,静态撤销单独报告完成,已进模型上下文的收不回(R21-11.5)。

- 目标:①暂存 run `.state/reflect/<run_id>/`,其任一提案或暂存原子的证据 `sig_id` 映射到的 key 属于已排除或 purge 命中集合;②`.state/promote/<promo_id>/`,其 `report.json` 指向的 run 是①中的 run(这些产物含证据摘录,待定夺 Q22)。映射经信号库(`sig_id` → 信号的 `project_key`);映射不到的不触发 taint,但受 R20-4.8 的归属闸约束。
- 时机:排除写下后,下一次任何持锁的 rsi 写入(worker、`tick --write`、`purge --write`、`--rebuild-index --write`、`confirm`)在提交前完成;purge 在删信号之前按 journal 完成。
- 动作(持 `rsi/lock`,逐项,顺序固定):①独占创建 `TAINTED`(内容 `{reason: "exclude"|"purge", at}`);②把 `proposals/*.yaml` 与 `rules/**` 里**全部**证据的 `excerpt` 置为空串(不只命中的那几条;空串合法,不改 `Proposal` / `AtomFrontmatter` schema,待定夺 Q14);promote 产物则删 `promote.patch` 与 `pr-body.md`;③删除 `apply.patch`;④保留 `report.json`、提案 id、目录与编号(`loadUsedProposalIds` 结果不变)。先落标记,崩溃在中途时读路径照样拒。
- **续做**:每个持锁写入方在锁内**先**扫一遍所有带 `TAINTED` 的 run 与 promote 产物,把②③补到完成(不因标记已存在而跳过);这一步不依赖信号库映射。注入崩溃于①之后、②中途、③之前三处,恢复后都必须是「全部摘录为空、无 `apply.patch`」。
- 已经合进 git、发成 PR、或被 `git apply` 到工作树的内容不在 kit 管辖范围,purge 与 taint 都清不到。

**暂存区即时闸(R20-4.8)** (订正见 §20.14 B3 订正 B3c-1) (订正见 §20.14 B5 订正 B5g-1、B5g-2、B5g-4)

- 适用命令:`judge --run`(含干跑)、`promote --run`、P1 的查看 / 导出命令。它们读暂存区之前先做,并在**写出任何输出、发起任何 LLM 调用之前再做一次**:
  1. 有 `TAINTED` → 退出 1 `RSI_RUN_TAINTED`(stdout / stderr 只给 `run_id` 与原因码);
  2. 按当前配置与索引现算该 run 的证据归属:任一属于 X → 同样 `RSI_RUN_TAINTED`(原因 `exclude`),不必等 taint 落盘;任一属于 U(含索引缺失 / 损坏、盐不符、`sig_id` 在信号库里映射不到)→ 退出 1 `RSI_RUN_ATTRIBUTION_UNKNOWN`,零 LLM 调用、零输出写入(待定夺 Q20);
  3. purge journal 存在 → 退出 3 `purge_incomplete`。
- 生效条件:`[rsi]` 状态为 `armed` / `confirmed` / `stopped` 时才做;没有 `[rsi]` 段或 `enabled` 不为真时**不做**(兼容现有手动流程);`[rsi]` 存在但配置不可用(`cfg_*` / `repo_invalid` / `overlay_invalid` / `exclude_invalid`)时无法判断排除,一律退出 3(待定夺 Q9)。
- `promote --run` 因此加入锁矩阵:读暂存区到写完 `.state/promote/<id>/` 期间持 `rsi/lock`,写之前做第二次检查;`judge` 本来就持锁(R20-5.1)。

### 20.5 锁与并发

**资源—命令—锁矩阵(R20-5.1)** (订正见 §20.14 B5 订正 B5d-1、B5e-4)

| 资源                                                                                 | 写入方(拿 `rsi/lock`)                                                                                                                                  | 只读方(不拿锁)                                                                |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| 信号库 `.state/signals/**`、会话计数 `.state/sessions/**`、盐 `.state/salt`          | worker、`rsi tick --write`、手动 `signals collect`(非 `--dry`)、`rsi purge --write` / `--resume`                                                       | `rsi tick` 干跑、`signals collect --dry`、reflect 干跑、`attest`、`calibrate` |
| `projects.json`、`cursor.json`、`counts.json`、`snapshot.json`、`purge-journal.json` | worker、`rsi tick --write`、手动 `signals collect`、`rsi purge --write` / `--resume`、`--rebuild-index --write`;`counts.json` 另有下一行的暂存区写入方 | hint、`rsi status`、`rsi projects`、`rsi tick` 干跑                           |
| `state.json`(确认、熔断、attempt、计数游标)、`log.jsonl` 的整体改写                  | 上述全部写入方 + `rsi confirm`、`rsi status --ack`                                                                                                     | hint、`rsi status`、poke                                                      |
| 暂存区 `.state/reflect/<run>/`、promote 产物 `.state/promote/<id>/`                  | `reflect --run-llm`、`judge --run-llm`、`reflect --gc --write`、`promote --run`(写路径)、taint 方                                                      | reflect 干跑、`rsi status`(只读 `counts.json`)                                |
| LLM cwd `.state/reflect/cwd/`                                                        | `reflect --run-llm`、`judge --run-llm` 另拿现有 `reflect/llm.lock`                                                                                     | —                                                                             |
| 停止标记 `STOP`、poke 预留标记、hint 去重标记、`log.jsonl` 单行追加                  | 独占创建 / `O_APPEND` 单行追加,**不拿锁**(`rsi stop`、poke、hint、任一写入方)                                                                          | 全部                                                                          |

> **N4 订正(§20.18-8 ⑨)**:上表「暂存区 `.state/reflect/<run>/`…」一行的写入方追加 `judge --ingest --write` 与 `judge --confirm-reflector --write`(持 `rsi/lock`,条件同 `judge --run-llm` 的 `lockGate`);二者**不**拿 `reflect/llm.lock`(无 LLM 调用)。

- R20-5.2 **锁序**:`rsi/lock` → `reflect/llm.lock`。`reflect --run-llm`、`judge --run-llm` 先拿 `rsi/lock` 并在整个 LLM 调用期间持有(上限:reflect `max_calls ≤ 3` × 600000ms ≈ 30 分钟;judge `--max-calls ≤ 10` × 600000ms ≈ 100 分钟,另加开销);这段时间 worker 拿不到锁就跳过(待定夺 Q15)。两把锁都是**试锁**(拿不到立即报占用,不排队),不会死锁。现有 `llm.lock` 用链接 mtime 判 15 分钟过期、整段回调期间不续期,所以超过 15 分钟的 judge 期间它**可能**被另一个进程回收:新版本里外层 `rsi/lock` 已使同一仓库的 reflect / judge 互斥,只剩「新旧两个版本并发」的残余(§20.9 第 7 条)。
- R20-5.3 锁文件位置 `<realpath(stateDir)>/rsi/lock`;同一仓库经不同路径写法访问是同一把锁。
- R20-5.4 **嵌套**:顶层(worker、`tick --write`、`signals collect`、`purge`、`confirm`、`--ack`、reflect / judge / promote / gc 的写路径)拿锁一次;内部服务函数不拿锁、只接受锁句柄并在提交点 `assertHeld()`。同一进程第二次获取 `rsi/lock` 视为编程错误(`internal`),不重入。

**陈旧锁协议(R20-5.5,复用 §19.5 update 锁的规则)**

- 获取:safe-fs 新增的 `createExclusive`(`O_CREAT|O_EXCL|O_NOFOLLOW`,§20.9 第 4 条),内容 `{pid, started_at, nonce, kit_version}`,0600。
- 已存在:空文件且创建不满 10 秒 → 本次报占用;内容可解析且 pid 存活(`process.kill(pid, 0)` 成功,或报 `EPERM`——`EPERM` 算存活)→ 占用,超过 TTL 15 分钟(`RSI_LOCK_TTL_MINUTES`)只报 `locked_over_ttl`,**不杀、不删**;pid 不存在(`ESRCH`)→ 回收:删除前复读,与先前读到的逐字节相同才删,再重新独占创建;内容损坏且创建满 10 秒 → 同样复读确认后回收。
- 每个提交点(重写信号库文件、写索引 / cursor / 计数 / 快照 / `state.json` / journal、taint 每一项、删 journal)前 `assertHeld()`:锁文件的 nonce 仍是自己的,否则立即停止、不再写,`lock_lost`。
- 已知残余(照 §19.5 写明,不弱化):两个回收者先后删除的竞态只靠 nonce 复核缩小窗口;pid 被无关长寿进程复用时会一直报 `locked_over_ttl`,需要用户手工删 `.state/rsi/lock`(`rsi status` 的 `lock: held_over_ttl` 与这句提示是唯一的处理方式);状态目录被两台机器经云同步共用时 pid 判据无意义(不支持,`cloud_sync_suspected` 只是启发式提示)。

**快照清单与恢复(R20-5.6,设计稿 §8a.8)**

- `.state/rsi/snapshot.json`(`RsiSnapshot`):`{schema_version, generation, written_at, files: [{name, sha256, bytes}]}`。`name` 只能取自固定集合 `state.json`、`projects.json`、`cursor.json`、`counts.json`,或匹配 `^(signals|sessions)/(claude|codex|pi)/\d{6}\.jsonl$`;不得重复、按字节序升序、≤ 2000 项;读取方**只**按这个白名单拼路径,不按清单内容任意读文件。`generation` 只增。
- **提交义务**:任何写了 `state.json`、`projects.json`、`cursor.json`、`counts.json` 或信号库 / 会话计数文件的持锁写入方(包括 attempt 预写、confirm、`--ack`、熔断更新、taint 后的 `counts.json` 更新),都在**最后一步**用临时文件 + rename 替换快照清单。poke、hint、`rsi stop` 不写这些文件,不更新清单。
- 只读方:先读清单,再读自己需要的文件并核对 sha256 与字节数;不一致重读一次(重新取清单),仍不一致 → hint 输出空串,`rsi status`(`snapshot: stale`)/ `rsi projects` / `rsi tick` 干跑退出 4 `RSI_SNAPSHOT_BUSY`。只核对自己读的文件。
- **不一致 ≠ 损坏**:「各文件都过 schema 但与清单不符」= 未完成提交(上次写入方在替换清单前崩溃);任一文件过不了 schema = 损坏。持锁写入方拿锁后先检查:未完成提交 → 按当前文件重建清单(不改任何数据文件)后继续;损坏 → 安全阻断。所以崩溃在「文件已提交、清单未替换」时,下一次任何持锁写入(或用户 `rsi tick --write`)就恢复,不会永久卡住。清单缺失 = 从未提交过,不是错误。

**与 update 锁的关系(R20-5.7,如实写明)**

rsi 的锁(仓库 `.state/`)与 update / sync 的锁(HOME 下 `.local/state/agent-kit/`)谁也不拿对方的,没有跨组锁序,也不构成互斥。worker 拿到 `rsi/lock` 后若看到 `update/lock` 存在且持锁 pid 存活,本次以 `skipped_update_busy` 结束(正常跳过,不计熔断)。这只是**尽力降低资源竞争**,不是互斥保证:检查之后 update 照样可以开始。worker 由 `runSelf` 的 `self` 目标起,跑的是起它的那份包;update 切换 `current` 不影响已在跑的 worker。

**R20-A1 实装后订正(块 A1:`rsi/lock` 与快照清单的库与测试;命令接线未做,见末条)**

- R20-5.2 ~ R20-5.5 已实现:`src/rsi/lock.ts` 导出 `acquireRsiLock`(试锁)、`withRsiLock`(拿锁 → 回调 → 必释放)、`peekRsiLock`(只读,给 `rsi status` 的 `lock:` 行用)、`makeIsAlive`。获取失败抛 `RsiLockError`,`kind` 为 `locked` / `locked_over_ttl` / `lock_lost` / `state_dir_unsafe` / `write_denied` / `internal`,`toStable()` 给出 `RSI_NOT_RUN reason=locked|locked_over_ttl`(退出 4)或 `RSI_FAIL_CLOSED reason=<kind>`(退出 3)。常量(`RSI_LOCK_TTL_MINUTES`、`RSI_LOCK_PARTIAL_GRACE_MS`、`RSI_SNAPSHOT_MAX_FILES`、稳定码枚举等)与 `RsiLockDocSchema` / `RsiSnapshotSchema` 在 `src/contracts/rsi.ts`;稳定码枚举与 R20-3.0 总表的一致性由 `test/contracts/rsi-lock-snapshot.test.ts` 断言。
- 与上文条款的差异 / 补充(实现取的形状):①pid 判据比条文更保守——只有 `ESRCH` 才算「不存在」,`EPERM` 与其它任何错误都按存活、不回收;②空文件与内容损坏两种情形统一用锁文件 mtime 判 10 秒;③回收前复读除「逐字节相同」外还要求仍是同一个 inode;④`rsi/` 目录或锁文件是符号链接 / 非普通文件 / 硬链接(nlink>1)/ 属主不是当前 uid / 权限宽于 0600(目录 0700),或锁文件远大于正常内容(> 64KiB,不读不比较不回收)→ `RSI_FAIL_CLOSED reason=state_dir_unsafe`(不顺着链接建锁、不覆盖;校验是对已打开句柄的 fstat,见 R20-7.2 一行);写入方 `rsiDir()` 对**自己的** `rsi/` 目录权限过宽时收紧到 0700(目录属主不是当前 uid 则拒绝);只读入口(`peekRsiLock`、快照读取)不建目录、不 chmod、不收紧;⑤同一进程对同一真实路径第二次获取(含经不同路径写法解析到同一把锁)→ `internal`;⑥`beforeReclaim` 是测试缝,用来演练判定与删除之间的换锁竞态。评审(Pi)提醒并确认的残余,不弱化:回收的「复读」不是条件删除,两个回收者仍可能先后删掉对方刚建的新锁;`assertHeld()` 是丢锁检测不是 fencing,检查与 rename / 写入之间仍有窗口——因此该实现是缩小双持有窗口,不是严格互斥(与 §19.5 同口径)。
- R20-5.6 已实现:`src/rsi/snapshot.ts` 导出 `commitSnapshot`(持锁写入方的最后一步,临时文件 `snapshot.json.tmp` + rename;rename 前再 `assertHeld()`)、`recoverSnapshot`(持锁写入方拿锁后第一件事:`absent` / `consistent` / `rebuilt`,损坏抛 `RsiSnapshotError`)、`readVerified`(只读方:`ok` / `no_snapshot` / `busy` / `invalid`,不一致时重取清单重读一次)、`readSnapshot`。契约原文未写 `name` 的基准目录,实现取:四个固定名在 `.state/rsi/` 下,`signals/…` / `sessions/…` 月文件在 `.state/` 下;`generation` 首次提交为 1、之后逐次 +1;清单项只收白名单里**实际存在**的普通文件。读取前校验(R20-7.2)按两类口径:`.state/rsi/` 下的目录与固定文件(`snapshot.json`、四个固定名)——符号链接 / 非普通文件 / 硬链接 / 属主不是当前 uid / 权限宽于 0600(目录 0700)→ 写入方抛 `state_dir_unsafe`、只读方返回 `unsafe`(`readSnapshot` 的 `{kind:'unsafe'}`、`readVerified` 的 `{status:'unsafe'}`),不自动收紧;`.state/{signals,sessions}` 月文件沿用 state-store 的口径,只拒符号链接 / 非普通文件 / 硬链接(写入方视为 `signal_store_corrupt`,只读方 `invalid`),**不拒宽权限**;父目录 `signals/<agent>` 是符号链接同样视为损坏 / `invalid`。只读方遇到状态目录或 `rsi/` 不存在按「清单缺失」处理(`no_snapshot`),不创建目录。各数据文件的完整 schema(`RsiState` 等)属 A2,`recoverSnapshot` 的校验函数 `SnapshotValidator = (name, bytes: Uint8Array | null) => boolean` 可注入:`bytes === null` 表示「已提交清单里有、磁盘上现在没有」,由调用方判定它是不是必需文件(返回 `false` → 抛该文件的损坏码,如 `state.json` 缺失 → `state_invalid`,清单不改写);缺省 `structuralValidator` 对缺失一律放行(保持「cursor / counts 被 purge 重写后仍是未完成提交」的行为),只做结构检查——**A2 接入时仍须传入各文件的完整 schema 校验与「必需文件」规则**,否则 `{}` 这类形状合法的损坏、或必需文件被删,会被当成未完成提交而重新认证(固定名文件是 JSON 对象;JSONL 文件以换行结尾、每行是对象,信号库行另过 `SignalSchema`、会话计数行另过 `SessionStatSchema`);损坏时按文件映射原因码:`state.json` → `state_invalid`、`projects.json` → `index_invalid`、`cursor.json` → `cursor_invalid`、`counts.json` → `counts_invalid`、信号库 / 会话计数 → `signal_store_corrupt`;清单自身损坏 → `snapshot_invalid`。`readVerified` 的 `busy` 由命令层映射为 `RSI_SNAPSHOT_BUSY`(A2)。 (订正见 §20.14 B3 订正 B3c-5、B3c-9) (订正见 §20.14 B4 订正(补) B4c1-4、B4c2-7)
- 读取与上限(评审 P2 两条,已实现):①读取不再「先 lstat、再 `readFile(path)`」:`src/io/read-fs.ts` 的 `readFileSafe` 以 `O_NOFOLLOW | O_NONBLOCK` 打开,对**句柄** fstat 校验(普通文件、`nlink == 1`,提供 owner 策略时再校验属主与权限位)、大小上限内有界读取;检查与读取之间路径被换成符号链接 / FIFO,得到 `unsafe` 而不是跟随或挂住(打开后被别人 unlink 的 `nlink == 0` 按「文件不存在」处理)。目录用 `statDirSafe`(`O_DIRECTORY | O_NOFOLLOW`)。锁文件、`snapshot.json`、固定数据文件、月文件都走它;测试缝 `beforeOpen`(锁:`RsiLockDeps.beforeRead`)用来确定性演练换链。②`RSI_SNAPSHOT_MAX_FILES`(2000)在**枚举阶段**执行(只 readdir / lstat,超出 → `snapshot_invalid`,此前不读任何数据文件内容);提交摘要逐文件计算 sha256 / 字节数后即释放,恢复时校验函数一次只拿到一个文件;`snapshot.json` 解析前有 1MiB 字节上限(超出 `invalid`),单个数据文件读入内存上限 256MiB(超出按该文件损坏)。**已知残余(不增加承诺)**:`O_NOFOLLOW` 只保护末级路径分量;目录检查与 `open` 之间,若父目录(`signals/<agent>`、`rsi/`)被同 UID 进程换成符号链接,`open` 仍会穿过它(Node 没有逐级锚定的 `openat`);`fstat` 也只是一个时点的校验,不冻结内容、权限或链接数。威胁模型与设计稿 §6.3(同 UID)一致,本实现是缩小窗口、不是 fencing。`O_NOFOLLOW` / `O_NONBLOCK` / `O_DIRECTORY` 在平台缺失时退化为 0,安全支持平台 = 具备这些常量与 `process.getuid` 的 POSIX。新建锁后的确认读取若发现锁文件不安全,报 `state_dir_unsafe`(不是 `locked`)。
- §20.9 第 8 条的「盐首建非原子」部分已实现:`loadSalt` 首建经 `createExclusive`,输家读赢家落盘的那份;首次读取与 `EEXIST` 之后的读取都对「普通文件但仍为空」有限等待(共约 1 秒,仍为空则照旧 `salt_invalid`,fail-closed,不是可靠的等待协议);盐的格式、权限、`sig_id` 算法不变;`state-store.ts` 头注释已删该句。第 7 条的 `src/reflect/backends/lock.ts` 头注释残余说明已加。
- **未做(依赖 A2)**:§20.9 第 6、7、8、11 条里「reflect / judge / gc / promote / `signals collect` 入口拿 `rsi/lock`」的命令接线,以及第 17 条(rsi 专用 `IoContext`)。原因:R20-1.3 要求 off 状态下这些命令与现在逐字节一致、不拿锁、不创建 `.state/rsi/`,而 off 与否要由 `[rsi]` 配置分层校验(R20-2.6)与 `rsiStateOf()` 现算——它们属 A2,A1 无法判定;不经它们就接线,会让未启用 rsi 的用户多出 `.state/rsi/`。接线时用 `withRsiLock` 包住写路径即可。`state-store.ts` 头注释里「并发的两次 collect 会互相覆盖(P0 接受)」一句因此保留,待接线时删除。§20.8.2 A1 行里依赖接线的项(「去掉任一命令的拿锁」变异、worker × 各命令的并发组合)随接线补测。

### 20.6 节流、预算与熔断

- R20-6.1 **触发白名单**:只有会话结束钩子调用的 `rsi poke` 与 R20-1.7 的顺带调度会起 worker。hint、status、projects 永不起 worker。
- R20-6.2 **启动预留**:判定 L0 到期后,独占创建 `.state/rsi/poke/<agent>-<窗口序号>`(窗口 = `floor(now / 30 分钟)`,`RSI_POKE_WINDOW_MINUTES`);创建成功的那一个才 spawn,`EEXIST` → 空操作。顺带调度用 `agent=kit`。所以每个 agent 每 30 分钟至多起一个 worker,四类合计至多四个;多出的在锁内查到期后立即结束(`skipped_throttled`)。worker 持锁时删除早于当前窗口 2 个以上的预留标记。时钟往回走时窗口序号变小、标记可能再次创建成功——最多多起一个 worker,锁内的到期判断兜底。
- R20-6.3 **L0 间隔**:相邻两次 L0 的完成时间 ≥ 6 小时(`RSI_L0_MIN_INTERVAL_HOURS`),时钟往回走视为到期;前台 `rsi tick --write` 不受此限(待定夺 Q6)。
- R20-6.4 **attempt 计数时间点**:worker 拿锁并通过到期判断之后、读任何会话文件之前,把 `state.json` 的 `attempt = {started_at, nonce}` 写盘(连同快照)。正常结束时清除并写 `last_tick`。下一次拿锁时发现 `attempt` 残留 → 先记一次 `crashed`(可重试错误)。
- R20-6.5 **结果分类**: (订正见 §20.14 B4 订正(补) B4b-3、B4c2-2)

| 类别       | 结果码                                                                                                                                                                                                                                        | 对熔断                              |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| 成功       | `ok`、`ok_partial`(触发 `RSI_LIMIT_*`,已提交部分结果)                                                                                                                                                                                         | 计数清零,熔断关闭                   |
| 正常跳过   | `skipped_off`、`skipped_stopped`、`skipped_collect_blocked`、`skipped_throttled`、`skipped_locked`、`skipped_update_busy`、`skipped_ci`、`skipped_child`、`skipped_binding_changed`、`stopped`                                                | 不变                                |
| 可重试错误 | `io_error`(`EIO` / `EAGAIN` / `EMFILE` 等)、`crashed`、`internal`                                                                                                                                                                             | 连续失败 + 1;达到 3 → 打开 24 小时  |
| 安全阻断   | `state_invalid`、`cursor_invalid`、`counts_invalid`、`snapshot_invalid`、`journal_invalid`、`signal_store_corrupt`、`salt_invalid`、`redactor_init`、`write_denied`、`lock_lost`、`state_dir_unsafe`、`purge_incomplete`、`staging_too_large` | 立即打开,`kind = safety`,不自动半开 |

> **v3.1 修订(§21.18 第 16 条)**:并列新增 `auto_paused`(R21-10.1 / R21-10.2):只停新增生效、不停采集与撤销路径;本表的 `safety` 熔断停采集。两者不互相替代。

- R20-6.6 **熔断**:`retryable` 打开后到 `until`(打开时刻 + 24h)之前自动路径空操作;到期后允许一次半开尝试,成功关闭,失败再开 24h。`safety` 只有前台 `rsi tick --write` 成功或 `rsi confirm` 才关闭,不自愈覆盖损坏的状态。`state.json` 本身过不了 schema 时无处记录熔断:自动路径按「状态不可读」空操作,`rsi status` 退出 3。
- R20-6.7 **资源上限**(严格计数类与尽力预算类分开写;超限不报错退出,计数码进 `--json` 与日志;cursor 只推进到最后一个完整提交的文件): (订正见 §20.14 B3 订正 B3c-8) (订正见 §20.14 B4 订正 #5) (订正见 §20.14 B4 订正(补) B4a-2、B4a-7、B4b-1)

| 项                                        | 上限                                                           | 性质与超限行为                                                                             |
| ----------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 会话根目录项(`armed` 与 `confirmed` 都算) | 50000(`RSI_MAX_DIR_ENTRIES`)                                   | 严格。停止列举,`RSI_LIMIT_ENTRIES`;已列的照算                                              |
| `armed` 头部预读                          | 2000 个文件,每个 ≤ 64KiB                                       | 严格(物理读 ≤ 2000 × 64KiB = 125MiB)。`RSI_LIMIT_FILES`                                    |
| `confirmed` 单次 L0 读取的改动文件数      | 2000(`RSI_MAX_FILES_PER_TICK`)                                 | 严格。停在文件边界,`RSI_LIMIT_FILES`;未改动文件只 `lstat`,不计入                           |
| 单次 L0 读取字节                          | 256MiB(`RSI_MAX_BYTES_PER_TICK`)                               | 每个文件读完后检查,实际读取 ≤ 256MiB + 单文件上限 512MiB;`RSI_LIMIT_BYTES`                 |
| 单文件                                    | > 512MiB 跳过(`RSI_MAX_FILE_BYTES`,按 `lstat` 大小);单行 64MiB | 严格。`RSI_FILE_TOO_LARGE` 计数;cursor 记 `too_large`,文件变化前不再尝试                   |
| 单行 JSON 嵌套深度                        | 256(`RSI_MAX_JSON_DEPTH`;解析前按括号计数预扫)                 | 严格。该行按超大行处理(`oversized_lines` + `RSI_LIMIT_DEPTH`),不使会话失败(§20.9 第 14 条) |
| 单次 L0 墙钟                              | 120 秒(`RSI_MAX_TICK_MS`)                                      | **尽力**。在检查点(R20-6.8)生效,可超出一个检查点间隔;`RSI_LIMIT_TIME`                      |
| poke / hint 自身                          | 1 秒                                                           | **尽力**(R20-3.2.1、R20-3.3.1)                                                             |
| worker 并发                               | 1(`rsi/lock`)                                                  | 严格                                                                                       |
| 暂存区扫描(taint、计数)                   | 5000 个 run + 5000 个 promote 产物                             | 严格。超出 → `staging_too_large`(安全阻断:taint 不能只做一部分)                            |
| cursor 条目                               | 100000                                                         | 最久未见的先淘汰(被淘汰的文件下次按改动处理;`sig_id` 去重保证幂等)                         |
| `log.jsonl`                               | 200 行、每行 ≤ 1KiB                                            | 持锁写入方改写时截断到最近 200 行;无锁追加可暂时超出                                       |
| 暂存区容量                                | 50 个 run / 50MiB                                              | P1 拒收用(`RSI_STAGING_FULL`);P0 只计数                                                    |

- 处理顺序确定:agent(`claude`、`codex`、`pi`)→ 文件 mtime 升序 → 路径字节序。
- R20-6.8 **检查点**:每个会话文件开始前、每处理 1000 行、每个提交步骤前,worker 重新调用 `rsiStateOf()` 并比对本次**运行绑定**(R20-3.9.2):停止标记出现 → `stopped`;配置不可用或停止采集 → `skipped_collect_blocked`;状态不再是 `confirmed`、`repo` 身份变化、`policy_fp` 或 `agents` 变化(**包括只收紧排除**)→ `skipped_binding_changed`。三者都放弃本次全部未提交结果、不推进 cursor;下一次运行按新策略重来(收紧后的那次运行不会提交按旧策略读到的数据)。 (订正见 §20.14 B4 订正 #6) (订正见 §20.14 B4 订正(补) B4b-1、B4b-7)
- R20-6.9 **cursor、全量扫描与提交**: (订正见 §20.14 B4 订正(补) B4b-2、B4b-4、B4b-6、B4c2-1、B4c2-2) (游标条目「未改动」判据订正见 §21 W0-39:`dev` 不参与)
  - `.state/rsi/cursor.json`(`RsiCursor`):`{schema_version, fingerprint, full_scan: {epoch, started_at, done, last_completed_at}, files: {<session_ref>: {agent, size, mtime_ms, dev, ino, project_key, epoch, status}}}`,其中 `project_key` 是 `p_…` 字符串或 `null`(归属不明),`status` ∈ `ok|too_large|read_error|excluded|self_state|unknown_project`。
  - `fingerprint` = sha256(采集器版本、各 reader 版本、脱敏规则版本、overlay 里与脱敏有关字段的 sha256、排除策略指纹(规范化排除项哈希 + agents)、`salt_fp`、kit 主版本)的 canonical JSON。
  - 文件「未改动」= `size`、`mtime_ms`、`dev`、`ino` 全等**且**其 `epoch` 等于当前 `full_scan.epoch`。
  - **全量扫描续跑**:指纹变化,或距 `last_completed_at` ≥ 7 天 → `epoch + 1`、`done = false`。此后每次 L0 只读「未改动」判定为假的文件,在 2000 个 / 256MiB 上限内按处理顺序推进;读过的文件写入新 `epoch`。所有文件都到达新 `epoch` 时 `done = true`、记 `last_completed_at`。截断不会让全量扫描从头再来,也不会饿死后面的文件(测试:4001 个文件、多次 tick,最终全部覆盖、每个文件在一个 epoch 里只读一次)。
  - **重读不迁移历史**:信号库按 `sig_id` 去重,已存在的信号行**不被改写**;脱敏规则或 overlay 词表变化后的重读只补采缺失的信号,不清洗已存的摘录,cwd 更正也不改旧信号的 `project_key`。要清掉旧摘录只能 `rsi purge`(待定夺 Q24)。
  - **提交顺序**:信号库 → 会话计数 → 索引 → `counts.json` → `state.json` → cursor → 快照清单。cursor 只在前面全部提交成功后写(变异:cursor 先于信号库提交 → 测试红)。
- R20-6.10 节流窗口、L0 间隔、熔断 `until`、hint 去重、7 天全量、锁 TTL 全部只经注入的时钟;测试覆盖时钟往回走与跨窗口边界;读取用可取消的注入实现,测试不把「定时器触发」当作「读取已停止」。

### 20.7 可观测性与隐私

- R20-7.1 **日志** `.state/rsi/log.jsonl`(0600):每行 `canonicalJsonLine` 的 `{at, trigger: poke|kit|tick|confirm|purge|stop|rebuild|status|notice, agent?, action, code, counts?, duration_ms?}`(`notice` 由 A6 订正 #1 追加,只用于日志行,`state.json` 的 `last_tick.trigger` 不含它);`counts` 只含整数;不含路径、key、目录名、会话 id、摘录、异常消息。`action` / `code` 只取本节的枚举。
  > **v3.1 修订(§21.18 第 17 条)**:追加 `.state/rsi/audit.jsonl` 与分组账 `.state/rsi/canary-ledger.jsonl` 及其保留策略(R21-12.10、R21-6.4)。
- R20-7.2 **权限与读取前校验**: (订正见 §20.14 B4 订正 #8、#9) (订正见 §20.14 B4 订正(补) B4a-1、B4c2-5)
  - `.state/rsi/` 及其子目录 0700、文件 0600,一律经 safe-fs 写。读取 `.state/rsi/*` 前校验:不是符号链接、普通文件、`nlink == 1`、属主为当前 uid、权限不宽于 0600(目录 0700);不满足 → `state_dir_unsafe`(安全阻断),**不自动收紧**。
  - `.state/{signals,sessions}` 与盐沿用 `state-store.ts` 的现有行为(盐:链接 / 非普通文件 / 宽于 0600 → `SaltError`;信号目录与文件:写入时收紧到 0700 / 0600)。这是与 `.state/rsi/` 的有意差异,共享服务改造时保留,不改成拒绝。
  - 暂存区与 promote 产物沿用 §17 / §18 的读取校验(`FS_SYMLINK` / `FS_NOT_REGULAR` / `FS_HARDLINK`)。`.state` 本身与其上级的链接检查由 §5 safe-fs 的写入根 realpath 校验负责。
- R20-7.3 **输出边界**:hint ≤ 200 字节、只有计数;`rsi status` 只有枚举与计数;`rsi projects` 缺省给 key 前缀与目录名,绝对路径只在 `--paths` + TTY;stderr 只有稳定码。三处(外部可见输出、暂存与 promote 文件、`log.jsonl`)的泄漏断言见 §20.8。
- R20-7.4 **承诺措辞**:本节与实现的提示文案不出现「立即生效」「最坏只是…」「完全隔离」这类绝对承诺,只用以下可验证的边界:
  - 「写下排除后,下一次调用 hint / status / projects 时不再计入该项目」(R20-4.6);
  - 「`rsi stop` 后:不再调度新的采集;已预留未开始的 worker 不读会话文件;正在运行的 worker 在下一个检查点放弃未提交结果」(R20-3.7.2);
  - 「已提交的信号保留,直到 `rsi purge --write` 完成」;「kit 不会给出比上述输出边界更多的数据」;
  - 不承诺会话 agent 自己不去读原始会话文件(同 UID,设计稿 §6.3)。
- R20-7.5 **残余风险**(照写):脱敏是规则式的,有已登记的残余缺口(`redaction.md` §7),默认全部项目下漏网影响面最大;脱敏规则更新不清洗已存摘录(R20-6.9);项目索引是一份本机项目路径清单,与信号库同权限同位置,仓库在云同步目录下会被同步出去(`cloud_sync_suspected` 只按路径段启发式判断);用户可能从不运行 `rsi projects`。 (订正见 §20.14 B4 订正 #11)

### 20.8 验收口径

#### 20.8.1 零写入的判定方式与范围(设计稿 §8a.11)

- 判据两层,缺一不可:①**写调用审计**:经 safe-fs 注入的审计桩记录到的写调用(含 `mkdir`、`createExclusive`、`appendFile`、`rename`、`remove`、`chmod`)次数为 0——这一层能抓「建了又删」「写后还原」;②**前后快照**:下列范围内没有任何文件或目录的新增、删除、修改(内容 sha256、大小、权限位、文件类型),**包括空目录、锁文件、日志、cursor、索引、计数、快照、预留 / 去重标记、临时文件**。快照只证明前后差异,所以①不能省。
- 范围:仓库工作树(另跑 `git status --porcelain --ignored` 核对,`.state` 是 gitignored)、`.state/` 整棵(独立遍历)、假 HOME 的受管路径(`HOME_WRITE_TABLE` + `.config/agent-kit/` + `.local/state/agent-kit/`)、会话根(不比较 atime)、`KIT_TMP`(验收脚本自己的目录除外)。真实 HOME 验收沿用 §12.1 的「待人工归因」规则。每组都带一个正向对照(故意写一个文件,判据必须报出)。
- 场景:干跑、失败、被拒、被中断(在检查点注入 SIGTERM)四种分别验。 (订正见 §20.14 B5 订正 B5e-1、B5e-5)
- 适用命令:`rsi tick`(无 `--write`)、`rsi status`(无 `--ack`)、`rsi projects`(非 `--rebuild-index --write`)、`rsi purge`(无 `--write`)、被拒的 `rsi confirm`(`DECLINED` / `STALE`)、off / 跳过情形下的 poke、输出为空串的 hint。这些命令加入 A5 命令清单,A5 环境加 `KIT_AUTO_RSI=0`(§20.9 第 16 条)。 (订正见 §20.14 B5 订正 B5e-1、B5e-3、B5e-7)

#### 20.8.2 各块验收项与必须覆盖的变异点

| 块                                                                      | 机器可判验收项(引用条款)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 必须覆盖的变异点(变异后必须有测试红)                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **R20**(契约)                                                           | `RsiBase`、`RsiPolicy`、`RsiState`、`RsiProjectIndex`、`RsiCounts`、`RsiCursor`、`RsiSnapshot`、`RsiPurgeJournal`、`RsiTaintMark`、`RsiStopMark`、`RsiLogLine` 的合法 / 错误示例矩阵(断言状态、阻断范围、原因码);R20-2.6 分层优先级;缺省 `enabled=false`;稳定码表与枚举一致                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 缺省改成开启;`agents` 接受 `kimi`;L-policy 失败被当成 `off`;快照 `name` 接受白名单外路径                                                                                                                                                                                                                                                        |
| **A1**(锁)                                                              | R20-5.2 ~ R20-5.5 锁库:多个进程争同一把锁,第二个报占用、读-改-写无交错;SIGKILL 后被回收;假 `isAlive` 恒真 → `locked_over_ttl` 不删;空锁文件 10 秒规则;nonce 被替换后 `assertHeld` 阻止下一次写;盐首建经 `createExclusive`,两个进程同时首建只得一个盐;每个提交步骤注入崩溃后,快照「未完成提交」都能被下一次写入方恢复                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 回收前不复读;`assertHeld` 恒真;`EPERM` 当作 pid 不存在;未完成提交被当成损坏(永久卡住)                                                                                                                                                                                                                                                           |
| **A2**(tick / 索引 / 排除 / purge / status / projects / confirm / stop) | (自 A1 挪入,用户决定接线随 A2)R20-5.1 每个写入方都拿锁且仅在 `[rsi]` 启用时才拿(未配置时逐字节一致、不创建 `.state/rsi/`):并发组合(worker × 手动 collect / `tick --write` / `reflect --gc --write` / `reflect --run-llm`(stub)/ `judge`(stub)/ `promote --run` / purge)第二个报占用、无交错写;§20.9 第 6、7、8、11、17 条接线;只读入口零写入须有写调用审计(不只查最终目录状态);`recoverSnapshot` 的生产调用必须传完整 schema 校验与「允许缺失」规则(缺省结构校验放行任何缺失,不得作为生产默认);R20-3.1.1 干跑零写入(§20.8.1);`--write` 只写 `.state/{rsi,signals,sessions,salt}`;零网络;R20-1.11 两种 `armed` 的读写审计;R20-4.3 的 U 情形(索引缺项 / 损坏 / 盐不符 / 根路径消失 / 移动 / 大小写变化 / `(dev,ino)` 变化),U 在 hint、`status --json`、`log.jsonl` 只以计数出现;**写下排除后下一次 hint / status 的 P、K、N、M、n 即不含该项目(中间不跑 tick)**;purge 前后计数,journal 每阶段注入崩溃后 `--resume` 完成;大小写敏感卷(Linux tmpfs)与不敏感卷(macOS APFS 默认)各一组;confirm:非 TTY 拒、输入非 `yes` 零写入、等待输入期间改 `agents` / 排除 / `repo` / overlay → `RSI_CONFIRM_STALE` 零写入;stop 三种语义各一例;检查点处收紧排除 → `skipped_binding_changed` 且不提交;全量扫描 4001 文件覆盖 | 去掉任一命令的拿锁;索引过滤取反;cursor 先于信号库提交;`armed` 判断取反;taint 漏删 `apply.patch`;taint 只清命中证据的摘录;续做跳过已有 `TAINTED` 的项;`promote --run` 去掉即时闸;排除判定改读缓存;purge 不检查 `--project` 已排除;confirm 不重算展示指纹;检查点不比对运行绑定 (订正见 §20.14 B3 订正 B3b-6) (订正见 §20.14 B5 订正 B5e-1、B5e-4) |
| **A3**(poke / hint / worker)                                            | 假时钟:节流窗口、L0 6h、三类结果对熔断、半开、时钟回拨;R20-1.6 每个跳过条件零写入;R20-1.2a 真实 `dist/cli.js` 子进程四组合下 poke / hint 的 stdout、stderr 为空;poke 不读 stdin(永不关闭的管道下 2s 内退出);hint ≤ 200 字节(计数取极值)、无路径(植入种子路径与种子目录名,输出 grep 为 0)、失败输出空;poke、hint、worker、各前台入口的 import 闭包分别不含 `llm-exec` / `reflect/backends/**` / `net.ts`;`KIT_RSI_CHILD=1` 全空操作;`PI_CODING_AGENT_DIR` 已设时 worker 记 pi `not_evaluated`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 节流比较取反;去掉预留检查(两个 poke 都 spawn);attempt 在读文件之后才写;hint 去掉字节上限;`KIT_AUTO_RSI` 判断去掉;rsi 入口改回经 `launchCurrent`                                                                                                                                                                                                 |
| **隐私(N5 / N6 / N7)**                                                  | N5:首次 `armed` 下 `.state/{signals,sessions,salt}`、`projects.json`、`cursor.json` 不存在,`confirm` 后的 `tick --write` 才出现;N6:purge 与写下排除后,命中 run 的 `excerpt` 全空、`apply.patch` 不存在、`TAINTED` 存在,相关 promote 产物的 `promote.patch` 不存在,`promote --run` / `judge` 给 `RSI_RUN_TAINTED`,外部可见输出(stdout / stderr / `--json`)、暂存与 promote 文件、`log.jsonl` 三处 grep 被排除项目的种子摘录与种子路径均为 0;taint 落盘前的窗口(排除已写、未跑任何持锁命令)同样拒;N7:索引损坏时 `judge --run-llm`(stub)零调用、`RSI_RUN_ATTRIBUTION_UNKNOWN`;配置是符号链接或权限过宽 → `off`;索引损坏 → 计数全归 U,`--rebuild-index --write` 后恢复                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | taint 顺序改成先清摘录后写标记(两步之间注入崩溃,读路径放行 → 红);即时闸去掉;U 证据放行到 judge                                                                                                                                                                                                                                                  |

> **A4 订正 #3**:A4 的验收项与必须覆盖的变异点见 R20-16.22–16.27。

### 20.9 与现有契约的衔接 / 修订清单

「先改」= 必须在对应块实现之前改既有条款(否则实现违反现行契约或撞现有测试);「随块」= 与实现同一 PR 订正。

| #   | 既有条款                                                                         | 修订内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 时机                                                     |
| --- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 1   | §19.8 / §19.10 `UserConfig`(`strictObject`)                                      | 追加可选 `rsi`。**现状下用户一写 `[rsi]`,`UserConfig` 校验失败,`update` 退出 3 `config_invalid`、后台更新停摆**。推荐 `rsi: z.unknown().optional()`,由 `src/rsi/config.ts` 按 R20-2.6 分层校验,`[rsi]` 写错不连累 update(待定夺 Q1)                                                                                                                                                                                                                                                                   | **先改**(R20)                                            |
| 2   | §19.7 `RUN_SELF_ENV_KEYS` / `RUN_SELF_ENV_PICK_RE`                               | 追加 `KIT_AUTO_RSI`、`KIT_RSI_CHILD`、`KIT_RSI_PI_DIR_SET`(具名,不用通配)                                                                                                                                                                                                                                                                                                                                                                                                                             | **先改**(A3)                                             |
| 3   | §19.7 lint 闸(`runSelf` 只许 `launcher.ts`)、`RunSelfOptions`、根入口、§7 命令表 | 现有 `launcher.ts` 经 `install.ts` 传递引入 `net.ts`,rsi 入口不能经过它(R20-1.1)。需要:①把 rsi 对 `runSelf` 的用法放进一个**零网络**桥接模块(例如 `src/update/self-spawn.ts`,不引用 `install.ts` / `registry.ts` / `provenance.ts`),lint 闸对 `runSelf` 的放行从「仅 `launcher.ts`」扩为「`launcher.ts` 与该桥接模块」;②`RunSelfOptions` 加受校验的 `cwd`(必须等于 `realpath([rsi] repo)`);③根入口按 R20-1.2a 路由;④`src/cli.ts` 识别 `__rsi --background`;⑤§7 命令表加 `rsi` 一行。lint 闸由主代理改 | **先改**(A3)                                             |
| 4   | §5 safe-fs 导出表                                                                | 追加 `createExclusive(ctx, path, content, mode)`(`O_CREAT\|O_EXCL\|O_NOFOLLOW`,受 `writeRoots` 守卫);eslint 不变                                                                                                                                                                                                                                                                                                                                                                                      | **先改**(A1)                                             |
| 5   | §5.2 `llm-exec` 固定环境                                                         | 追加固定 `KIT_RSI_CHILD=1`(与 `NO_COLOR=1` 同类)                                                                                                                                                                                                                                                                                                                                                                                                                                                      | **先改**(A3)                                             |
| 6   | §17.7「gc 不拿跨进程锁」                                                         | `reflect --gc --write` 拿 `rsi/lock`,干跑不拿;「没有写入方会再往它里面写」加注:taint 只改写含 `proposals/` 的 run,而 gc 候选不含 `proposals/`,结论不变                                                                                                                                                                                                                                                                                                                                                | **先改**(A1)                                             |
| 7   | §17.1 / §17.2 reflect、judge 真跑;`src/reflect/backends/lock.ts`                 | 先拿 `rsi/lock` 再拿 `reflect/llm.lock`(R20-5.2);拿不到 → 退出 4 `REFLECT_NOT_RUN reason=locked` / `JUDGE_NOT_RUN reason=locked`(零调用零写入)。`llm.lock` 的 mtime 过期语义不变,在 lock.ts 头注释写明「超过 15 分钟的调用期间可能被旧版本进程回收」这一残余                                                                                                                                                                                                                                          | **先改**(A1) (订正见 §20.14 B3 订正 B3b-1 至 B3b-5)      |
| 8   | §7 / §10.6 `signals collect`、`state-store.ts` 头注释                            | 非 `--dry` 拿 `rsi/lock`,按 R20-6.9 更新 cursor、索引、计数、快照;删除「并发的两次 collect 会互相覆盖(P0 接受)」与「盐首建非原子」两句;权限收紧行为保留(R20-7.2)                                                                                                                                                                                                                                                                                                                                      | 随块(A1) (订正见 §20.14 B5 订正 B5d-1、B5d-2)            |
| 9   | §8 #23 会话计数库、§10.6 信号库                                                  | 新增按 key 删除(purge)的重写路径;写入顺序遵守 R20-6.9                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 随块(A2)                                                 |
| 10  | `exclude.ts`(F2)                                                                 | 导出 `canonical()`;rsi 路径用新的策略构造(无默认拒绝、`exclude_names`、`(dev,ino)` 祖先匹配);手动 `--allow-project` 的大小写放宽与 allow 路径作 `projectRoot` 不变                                                                                                                                                                                                                                                                                                                                    | 随块(A2)                                                 |
| 11  | §17.2 judge、§18.3 / §18.4 `promote --run`                                       | 追加 R20-4.8 即时闸:`RSI_RUN_TAINTED`、`RSI_RUN_ATTRIBUTION_UNKNOWN`(退出 1)、`purge_incomplete` 与配置不可用(退出 3);`promote --run` 加入锁矩阵(持 `rsi/lock`)                                                                                                                                                                                                                                                                                                                                       | **先改**(A2) (订正见 §20.14 B5 订正 B5g-1、B5g-2、B5g-3) |
| 12  | §19.3 doctor「`checks` 恒 16 项」、`DOCTOR_CHECK_IDS`                            | A6 已落实:`checks` 恒 17 项(D17,§20.17;订正 20.17-8 ④)                                                                                                                                                                                                                                                                                                                                                                                                                                                | P1(A6)                                                   |
| 13  | §19.7 `HOME_WRITE_TABLE`(12 条)                                                  | 第 13 条 pi 扩展(可执行类)是 P1(A5),P0 不改                                                                                                                                                                                                                                                                                                                                                                                                                                                           | P1(A5)                                                   |
| 14  | §13 / `reader-counting-spec.md`                                                  | 单行 JSON 嵌套深度 256 的预扫与 `<line-too-deep>` 计数是 reader 行为变更;推荐放进共享基类、同时改口径文档(待定夺 Q16)                                                                                                                                                                                                                                                                                                                                                                                 | **先改**(A2)                                             |
| 15  | §8 #24、§17.4a `Proposal.reflector`                                              | `provenance` 是 P1(A4),P0 不改                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | P1(A4)                                                   |
| 16  | §12.1 A5 命令清单与环境、§19.9                                                   | 加入 §20.8.1 列出的命令;A5 环境加 `KIT_AUTO_RSI=0`;A5 增加写调用审计桩这一层判据                                                                                                                                                                                                                                                                                                                                                                                                                      | 随块(A2 / A3) (订正见 §20.14 B5 订正 B5e-2、B5e-3)       |
| 17  | §5「state 位置」                                                                 | rsi 全部入口忽略 `KIT_STATE_DIR` / `KIT_WRITE_ROOTS`(除非设了 `KIT_TMP`)——`paths.ts` 增加 rsi 专用的上下文构造                                                                                                                                                                                                                                                                                                                                                                                        | **先改**(A1)                                             |
| 18  | §7 全局选项 `--root`                                                             | rsi 命令的仓库根取 `[rsi] repo`;`--root` 不同 → `root_mismatch`                                                                                                                                                                                                                                                                                                                                                                                                                                       | 随块(A2)                                                 |
| 19  | §19.5 后台 worker 只对 TTY 前台命令调度                                          | rsi 的 poke 来自钩子、天然非 TTY,不复用 update 的 TTY 闸,用 R20-1.6 / R20-1.7 自己的闸;update 的闸不变                                                                                                                                                                                                                                                                                                                                                                                                | 随块(A3)                                                 |
| 20  | §5「确定性序列化」                                                               | 追加 `canonicalJsonLine`(单行,键序同 `canonicalJson`)                                                                                                                                                                                                                                                                                                                                                                                                                                                 | **先改**(A1)                                             |
| 21  | §18.2 `promote --run` 产物                                                       | `.state/promote/<id>/` 可被 taint(删 `promote.patch`、`pr-body.md`,写 `TAINTED`);`promote --run` 的「同 id 已存在且一致 → 退出 0」对 tainted 目录改为 `RSI_RUN_TAINTED`                                                                                                                                                                                                                                                                                                                               | **先改**(A2) (订正见 §20.14 B5 订正 B5g-4)               |

> **A4 订正 #5(R20-16.18–16.20)**:上表第 15 条的 `provenance` 随 A4 落地:取值 `spawned | session_declared`,LLM 路径显式写 `spawned`;`session_declared` 一律视为厂商不可证明;`vendor` 或推导结果为 `unknown` 一律 `REFLECTOR_UNVERIFIABLE`。

> **N1 订正(R20-15.5)**:上表第 13 条的 pi 扩展并入 `kit-hooks` 三条之一(`.pi/agent/extensions/agent-kit-rsi.ts`),与 claude / codex 的 `json-merge` 两条一起随 A5 入表。

**R20-A0 实装对照(第 0 块:与锁、状态机无关的前置修订;本块不含 `src/rsi/**`、RSI 锁、命令面)**:

- 第 1 条:已实现(R20-A0)—— `UserConfig.rsi: z.unknown().optional()`(Q1-A);`test/update/user-config-rsi.test.ts` 钉死旧配置 / 合法 `[rsi]` / 非法 `[rsi]` 下 `update`(含 `--write`)与后台 worker 的退出码与稳定码一致,其它未知段与 `[update]` 写错仍是 `config_invalid`。
- 第 2 条:已实现(R20-A0)—— 三个具名键;`PI_CODING_AGENT_DIR` 折成 `KIT_RSI_PI_DIR_SET=1`(见 §19.7 订正)。
- 第 3 条:①②已实现(R20-A0);③根入口按 R20-1.2a 路由、④`src/cli.ts` 识别 `__rsi --background`、⑤§7 命令表加 `rsi` 一行 —— 未做,依赖 rsi 入口与命令面存在(A3)。
- 第 4 条:已实现(R20-A0)—— `createExclusive`(见 §5 safe-fs 行)。
- 第 5 条:已实现(R20-A0)—— `filterLlmEnv` 固定 `KIT_RSI_CHILD=1`。
- 第 14 条:已实现(R20-A0)—— 共享基类预扫(Q16-A),见 §13 与 `reader-counting-spec.md` C8 补充。
- 第 20 条:已实现(R20-A0)—— `canonicalJsonLine`。
- 其余未做,原因:第 6、7、8 条(reflect / judge / gc / `signals collect` 加 `rsi/lock`)、第 11、21 条(`promote --run` 即时闸 / taint,依赖锁与暂存区 taint)、第 17 条(rsi 专用 `IoContext` 构造,依赖 `[rsi] repo` 解析,与 `src/rsi/config.ts` 同块)—— 依赖 RSI 锁(A1)或 rsi 配置 / 状态机;第 9、10、16、18 条与第 19 条 —— 随 A2 / A3 的实现块订正;第 12、13、15 条 —— P1。

**R20-A2 实装对照(A2 收口,2026-11-01 核对;以 `main` = `ecb43fd` 的代码与测试为证,上一段「其余未做」中属 A2 的条目至此已全部落地)**:

- 第 6 条:已实现(A2 B3b / B5d)—— `reflect --gc --write` 在 `[rsi]` 启用时拿 `rsi/lock`,干跑不拿;证据 `test/commands/reflect-rsi-lock.test.ts`、`test/rsi/b5-lock-matrix.test.ts`。
- 第 7 条:已实现(A2 B3b / B5d)—— reflect / judge 真跑先拿 `rsi/lock` 再拿 `reflect/llm.lock`,拿不到退 4 `<PREFIX>_NOT_RUN reason=locked`;证据 `test/commands/reflect-rsi-lock.test.ts`、`test/commands/judge-rsi-lock.test.ts`、`b5-lock-matrix.test.ts`。
- 第 8 条:已实现(A2 B5d)—— 非 `--dry` 的 `signals collect` 拿 `rsi/lock`、盐在锁内、按 R20-6.9 更新索引 / 计数 / 快照;`state-store.ts` 头注释两句已删(见 B5d-1 / B5d-2);证据 `b5-lock-matrix.test.ts`、`test/rsi/l0-commit.test.ts`。
- 第 9 条:已实现(A2 B5c)—— 按 key 重写信号库与会话计数(逐文件临时文件 + rename),写入顺序服从 R20-6.9;证据 `test/rsi/b5c-store-rewrite.test.ts`、`test/rsi/b5c-engine.test.ts`。
- 第 10 条:已实现(A2 B4)—— `exclude.ts` 导出 `canonical()`,rsi 策略由 `src/rsi/exclude-match.ts` 构造(无默认拒绝、`exclude_names`、`(dev,ino)` 祖先匹配),手动 `--allow-project` 行为不变;证据 `test/rsi/exclude-match.test.ts`。
- 第 11 条:已实现(A2 B5g)—— judge / `promote --run` 的 R20-4.8 即时闸与 `promote --run` 拿锁;证据 `test/rsi/immediate-gate.test.ts`、`test/commands/judge-rsi-gate.test.ts`、`test/commands/promote-rsi-gate.test.ts`。
- 第 16 条:A2 部分已实现(B5e-2 / B5e-3)—— A5 清单加入 tick / status / projects / `--rebuild-index` / purge 干跑 / confirm 行与 off / armed 两环境、`KIT_AUTO_RSI=0`、写调用审计;**poke / hint 两行随 A3**。
- 第 17 条:已实现(A2 B3a)—— `src/rsi/io.ts` 的 rsi 专用上下文忽略 `KIT_STATE_DIR` / `KIT_WRITE_ROOTS`(设了 `KIT_TMP` 除外),选择发生在通用路径校验之前;证据 `test/rsi/open.test.ts`、`test/rsi/io.test.ts`。
- 第 18 条:已实现(A2 B3a)—— rsi 仓库根只取 `[rsi] repo`,`--root` 的 realpath 不同 → 退出 2 `RSI_USAGE reason=root_mismatch`;证据 `test/rsi/open.test.ts`、`test/rsi/dispatcher.test.ts`。
- 第 21 条:已实现(A2 B5g / B5c)—— `.state/promote/<id>/` 可被 taint,tainted 目录上 `promote --run` 给 `RSI_RUN_TAINTED`;证据 `test/rsi/taint.test.ts`、`test/commands/promote-rsi-gate.test.ts`。
- 仍属 A3:第 3 条③④⑤、第 16 条 poke / hint 行、第 19 条。仍属 P1:第 12、13、15 条。

**R20-A3 实装对照(2026-11-01,分支 `verify/s10-r20-a3`)**:

- 第 3 条③:已实现(A3)—— 根入口 `cli.ts` 在加载启动器之前分流钩子形状,见 §20.14「A3 实装订正」A3-1。
- 第 3 条④:已实现并订正(A3-1)—— 由根入口识别 `__rsi` 并加载零网络 `hook-entry`;`src/cli.ts` 只经动态 `import()` 转交。
- 第 3 条 ①②(桥接):**D-AU1 / D-AU2 订正(§20.19)**——`src/update/self-spawn.ts` 在 `spawnRsiWorker` 之外新增 `forwardHookToCurrent`(转发到 `current`)与 `spawnUpdateWorker`(poke 顺带调度 update worker),仍只放行 `runSelf`,另允许引用零网络只读构件 `installed.ts` / `auto-install.ts` / `signal-code.ts` / `policy.ts` / `state.ts` 与 `io/probe.ts`;仍不得引用 `install.ts` / `registry.ts` / `provenance.ts` / `launcher.ts` / `net.ts` / `home-fs.ts`。
- 第 3 条⑤:已实现(A3)—— §7 命令表加 `rsi` 一行。
- 第 16 条:A3 部分已实现 —— A5 两环境加入 `rsi poke --agent claude`、`rsi hint --agent claude`(不带 `--root`)与 `__rsi --background` 三行,均 `# exit=0`(A5 环境 `KIT_AUTO_RSI=0` → 跳过路径);输出空串 / 不 spawn 的非跳过情形由 `test/rsi/a3-poke.test.ts`、`a3-hint.test.ts`、`a3-dist.test.ts` 用写审计证明。
- 第 19 条:已实现(A3)—— poke 不经任何 TTY 闸;顺带调度用 R20-1.6 / R20-1.7 自己的闸(`src/rsi/kit-schedule.ts`),由启动器在 update 的 `scheduleBackground` 之后调用,两者互不影响;update 的闸不变。

### 20.10 P1 / P2 占位(只写接口与不变量,不写细则)

> **N1 订正(§20.15)**:下表 `rsi hooks` 一行的「claude / codex 只打印片段」由 §20.15 取代:claude / codex / pi 都有 `--print` / `--install` / `--uninstall` / `--restore`,`--write` 受形状核实闸(R20-15.9);`hint --format` 的输出形状写进形状表(R20-15.8)。

> **A5 订正(§20.15-11)**:下表 `rsi hint --format`、`rsi hooks`、`rsi session --print` 三行随 A5 实装;`hint --format claude-json|codex-json` 只改输出的 JSON 包装(`hookSpecificOutput.additionalContext`),文本与 200 字节上限不变;`rsi session --print` 只打印可粘贴的 `[rsi.session]`,不读不写任何文件。

> **A4 订正 #4(§20.16)**:下表 `rsi digest`、`reflect --ingest`、`[rsi.session]`、`reflector.provenance` 四行的细则见 §20.16;`[rsi.session]` 的 L-base 占位保持宽松,严格校验在 L-session 的 `RsiSessionSchema`(R20-16.1)。

> **v3.1 修订(§21.18 第 18 条、§21.19)**:开启自动循环(`[rsi.auto] enabled`)时 claude / pi 的会话授权缺省为 S2(R21-2.3);`judge --ingest` 与 N4 对个人层不再需要,只影响 §18 手动路径;其余占位不变。

> **N4 订正(§20.18-8 ⑤,用户 2026-11-03 拍板)**:上一条注记中「`judge --ingest` 与 N4 对个人层不再需要,只影响 §18 手动路径」**被取代**——`judge --ingest` 随 §20.18 生效(不再是 P2 占位),个人层也接受人工确认的自报裁决(留痕 / 展示),但自动循环不消费、永不产生该确认(R20-18.24–18.26)。下表 `judge --ingest(P2)` 一行的「P2」「厂商自报不可证明」同样被取代,细则见 §20.18。

| 项                                                | 接口占位                                                  | P0 已定的不变量                                                                             | 依赖的待决事项 |
| ------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------- | -------------- |
| `rsi digest --json`(A4)                           | 无 `--scope`(传了退出 2);≤ 48KiB、5 簇、每簇 8 条         | 摘录只限当前项目(N3);X / U 现算(R20-4.6),摘录恒 0;读前过快照协议;输出前用当前规则复扫       | 无(N3 已定)    |
| `reflect --ingest - --digest <id> --owner @h`(A4) | stdin ≤ 64KiB、≤ 5 条提案                                 | 摘录由合并器从信号库机械复制(§16);写暂存前复核授权与排除;持 `rsi/lock`;只写暂存区、不 apply | N4             |
| `[rsi.session]`(A4)                               | `enabled`、`agents`、`expires`(≤ 90 天)、`auto`(`s1\|s2`) | 只在 L-session 层校验,失败只禁用会话授权(R20-2.6);授权不是安全边界                          | N2             |
| `rsi hint --format <claude-json\|codex-json>`(A5) | 钩子输出形状                                              | 文本内容与字节上限同 R20-3.3.2                                                              | N1             |
| `rsi hooks --print / --install --agent pi`(A5)    | 片段打印;pi 扩展写入需 TTY 确认                           | 钩子不传路径与 cwd(R20-1.9);poke / hint 恒退出 0、不经启动器(R20-1.2a)                      | N1             |
| `rsi session --print`(A5)                         | 打印可粘贴配置                                            | kit 不写用户配置(R20-2.1)                                                                   | N2             |
| `rsi dismiss`、提醒一次、doctor D17(A6)           | `dismissed.json`;`RSI_PROPOSALS_READY`;D17                | D17 无绝对路径;P0 期间新增项目由 hint 的 n 与 `rsi status` 提示(R20-4.2a)                   | 无             |
| S0 / S1 / S2、`rsi should-continue`(P2)           | 独占创建的每日名额                                        | 自动路径永不 spawn LLM(R20-1.1)                                                             | N2             |
| `judge --ingest`(P2)                              | —                                                         | 厂商自报不可证明                                                                            | N4             |
| `reflector.provenance`(A4)                        | `spawned \| session_declared`                             | 缺省兼容为 `spawned` 仅当有完整后端身份(设计稿 §8a.6)                                       | 无             |

### 20.11 契约自洽性核对表

| #   | 新条款                                       | 对照的既有条款 / 设计稿                                                | 结论                                                                                                                                                      |
| --- | -------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | R20-2.1 读 `~/.config/agent-kit/config.toml` | §5「`~` 不展开」、§19.5 文件位置                                       | 不冲突:update 已经 `getRealHome()` 读同一文件,rsi 沿用入口、校验更严                                                                                      |
| 2   | `[rsi]` 段                                   | §19.8 `UserConfig` strict                                              | **冲突**:未修订前写 `[rsi]` 会让 update 失败。§20.9 第 1 条先改                                                                                           |
| 3   | R20-2.5 状态目录在仓库内                     | §5「state 位置」                                                       | 一致;「忽略 `KIT_STATE_DIR`」是收窄,§20.9 第 17 条                                                                                                        |
| 4   | R20-1.1 / R20-1.2a 零联网、不经启动器        | §19.7 lint 闸、`launcher.ts → install.ts → net.ts`                     | **冲突**:rsi 入口若经现有启动器,传递闭包含 `net.ts`,启动器还会输出 update 提示、起 update worker。按 R20-1.2a 路由并拆出零网络桥接(§20.9 第 3 条)后才一致 |
| 5   | R20-3.9.1 worker 环境                        | §19.7 `RUN_SELF_ENV_KEYS`                                              | 需追加三键(§20.9 第 2 条),方向一致                                                                                                                        |
| 6   | R20-5.2 reflect / judge 拿 `rsi/lock`        | §17.2 退出码表                                                         | 需新增 `reason=locked`(退出 4,NOT_RUN 语义已有)                                                                                                           |
| 7   | R20-5.1 gc 拿锁                              | §17.7「gc 不拿跨进程锁」                                               | **冲突**,按设计稿 §12 改为拿锁(§20.9 第 6 条);§17.7 已把「加共享锁」列为待定夺,方向一致                                                                   |
| 8   | R20-5.5 锁协议                               | §19.5 update / sync 锁                                                 | 规则一致;原语不同(safe-fs 而非 home-fs),§20.9 第 4 条                                                                                                     |
| 9   | R20-5.2 与现有 `reflect/llm.lock`            | `src/reflect/backends/lock.ts`(链接 + mtime 15 分钟)                   | **有残余**:llm.lock 整段回调不续期,超过 15 分钟的 judge(最多约 100 分钟)期间可能被回收。新版本靠外层 `rsi/lock` 互斥;新旧版本并发仍是残余(§20.9 第 7 条)  |
| 10  | R20-4.1 项目根                               | §9、`exclude.ts`                                                       | **部分一致**:与手动 collect 的「无 allow 名单」分支一致;allow 路径命中时手动 collect 用 allow 路径作根。R20-4.1 / R20-3.5.5 写明差异与重建边界            |
| 11  | R20-4.4 折叠大小写                           | 设计稿 §8「不无条件折叠」                                              | **与设计稿措辞不一致**,取「只会多排除」的保守方向,列 Q4                                                                                                   |
| 12  | R20-4.2 首次 armed 不落索引                  | 设计稿 §8a.1「项目根只进项目索引」                                     | **与设计稿不一致**:`project_key` 需要盐而首次 `armed` 不建盐;改为现算不落盘,列 Q2                                                                         |
| 13  | R20-1.5a 失效后的 armed                      | 设计稿 §8a.1、§14 A2 的 N5 断言                                        | 设计稿未区分;N5「文件不存在」只对首次 `armed` 成立,失效后改为「不新建不修改」,列 Q19                                                                      |
| 14  | R20-3.3.4 hint 写去重标记                    | 设计稿 §4.2「只读」与「30 分钟去重」                                   | **设计稿内部矛盾**(去重需要写),取「仅独占创建一个标记」,列 Q5                                                                                             |
| 15  | R20-3.3.2 hint 模板                          | 设计稿 §4.2 模板、§8a.1「提示里单列新增项目 n」、§14 A2「hint 输出 U」 | 原模板加 n 与 U 后超 200 字节;删去尾句「不要主动打断用户当前任务」,保留「仅在用户要求时」;194 字节                                                        |
| 16  | R20-3.3.1 hint 读集合                        | 设计稿 §4.2「只读 `state.json`」                                       | **与设计稿不一致**:只读 `state.json` 兑现不了「排除立即生效」与 U 判定;扩为四个 rsi 文件 + 配置 + 根路径元数据,新增 `counts.json`(R20-4.5)                |
| 17  | R20-4.7 taint 清空全部证据摘录               | §16、`Proposal` schema;设计稿 §8a.3 ①                                  | 不冲突:空串合法;不新增 `redacted_by`(与设计稿写法不同,原因记在 `TAINTED`),列 Q14                                                                          |
| 18  | R20-4.7 taint 改写暂存 run 与 promote 产物   | §17.7 gc;§18.2 promote 幂等                                            | gc 不冲突(tainted run 含 `proposals/`,不是候选);promote 的「同 id 已存在 → 退出 0」需改,§20.9 第 21 条                                                    |
| 19  | R20-4.8 即时闸读 `[rsi]`                     | §17 judge、§18 promote 现不读用户配置                                  | 新依赖;无 `[rsi]` 或未启用时行为不变;配置损坏时 fail-closed 是收紧,列 Q9、Q20                                                                             |
| 20  | R20-1.6 CI 判据                              | §19.5 / `policy.ts` `CI_ENV_KEYS`                                      | 一致,复用同一张表                                                                                                                                         |
| 21  | R20-6.7 JSON 深度上限                        | §13 reader、口径文档                                                   | 新增 reader 行为,先改口径(§20.9 第 14 条)                                                                                                                 |
| 22  | R20-3.0 稳定码风格                           | §19 `<CMD>_<类别> reason=`                                             | 一致;设计稿顶层码 `RSI_INDEX_INVALID` 映射为 `RSI_FAIL_CLOSED reason=index_invalid`                                                                       |
| 23  | R20-1.7 顺带调度要求 TTY                     | §19.5 update 调度                                                      | 一致;rsi 白名单含 `check` / `build`,update 的排除集恰好排除它们,两者独立判定                                                                              |
| 24  | R20-3.8 purge 删除信号                       | §17.3 会话计数 upsert、`ts` 钉死                                       | 不冲突:整行删除,不改其它行                                                                                                                                |
| 25  | R20-6.9 重读不迁移历史                       | 设计稿 §12「cursor 绑定脱敏规则版本,变化即全量重读」                   | **语义比设计稿弱**:设计稿暗示重读会更新,现有 `writeSignals` 按 `sig_id` 去重保留旧行。如实写明只补采,列 Q24                                               |
| 26  | R20-3.6 confirm 绑定展示指纹                 | 设计稿 §8a.1                                                           | 设计稿未写 TOCTOU;本节补「拿锁后重算,不同即 `RSI_CONFIRM_STALE`」,列 Q18                                                                                  |

### 20.12 待主代理 / 用户定夺

| #   | 问题                                        | 推荐(第一项)与备选                                                                                          | 代价                                                                                        |
| --- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Q1  | `UserConfig.rsi` 怎么进 schema              | **A** `z.unknown().optional()`,rsi 模块分层校验;B 直接挂 `RsiConfigSchema.optional()`                       | A:`UserConfig` 示例看不出 `[rsi]` 形状;B:`[rsi]` 写错会让 update 一起停                     |
| Q2  | 首次 `armed` 的项目清单落不落盘             | **A** 不落盘,每次现算;B 落一份不含 key 的「待确认清单」                                                     | A:每次重扫目录(受上限);B:未确认前就把全部项目路径写进状态目录                               |
| Q3  | 项目根是否向上找 git 根                     | **A** 不找,沿用 canonical cwd;B 找含 `.git` 的最近祖先                                                      | A:同一仓库子目录会话是多个项目;B:多读 `.git`、改变现有 `project_key`,历史失联               |
| Q4  | 排除比较是否折叠大小写                      | **A** 折叠 + `(dev,ino)` 祖先匹配;B 按卷的真实大小写语义                                                    | A:大小写敏感卷上多排除仅大小写不同的兄弟目录;B:卷探测不可靠时可能漏排除                     |
| Q5  | hint 30 分钟去重的写入                      | **A** 允许 hint 独占创建一个去重标记;B 不去重;C 由 worker 预计算                                            | A:hint 不再是纯只读;B:恢复 / 压缩时重复注入;C:窗口内首个会话可能拿不到提示                  |
| Q6  | L0 6 小时与 poke 30 分钟                    | **A** poke 先判 L0 到期,不到期不预留不 spawn;B 每 30 分钟都 spawn,由 worker 判                              | A:会话结束后最长 6 小时才采到;B:多数 worker 空跑                                            |
| Q7  | rsi 是否忽略 `KIT_STATE_DIR`                | **A** 忽略(除非 `KIT_TMP`);B 尊重                                                                           | A:用户不能把 rsi 状态放到别处;B:钩子进程与前台命令可能读写不同的状态目录                    |
| Q8  | `purge --project` 是否要求项目已排除        | **A** 要求;B 不要求                                                                                         | A:多一步先写排除;B:用户以为删了,下次 L0 又采回来                                            |
| Q9  | `[rsi]` 配置损坏时 judge / promote 读暂存区 | **A** fail-closed(退出 3);B 当作无排除继续                                                                  | A:配置写错会挡住手动晋升;B:配置写错期间被排除项目的摘录可能经 judge 外发                    |
| Q10 | `RSI_RUN_TAINTED` 的退出码                  | **A** 1;B 3                                                                                                 | A:与「不变量破坏」区分;B:与其它隐私闸同码                                                   |
| Q11 | 停止标记怎么清除                            | **A** 只有 `rsi confirm`;B 新增 `rsi start`                                                                 | A:恢复要再看一遍清单;B:多一条命令                                                           |
| Q12 | `[rsi] agents` 缺省与可选值                 | **A** 缺省 `claude,codex,pi`,只许这三家;B 缺省空                                                            | A:装了但不想采的 agent 也会被采(可删);B:启用时多写一行                                      |
| Q13 | 「首次 L0 完成后提示一次」放 P0 还是 P1     | **A** P1(A6),P0 由 `rsi confirm` 清单与 hint 的 n 承担;B 放 P0                                              | A:P0 期间没有「已开始采集」的单独提示;B:P0 多一个提醒机制                                   |
| Q14 | taint 原因记在哪                            | **A** 只记在 `TAINTED`,证据 `excerpt` 置空;B 在证据里加 `redacted_by`                                       | A:单看提案看不出为何为空;B:`Proposal` / `AtomFrontmatter` schema 变更                       |
| Q15 | reflect / judge 真跑整段持 `rsi/lock`       | **A** 持有;B 只在读信号与写暂存时短暂持有,写前重判排除                                                      | A:L0 最长推迟约 30 分钟(reflect)/ 约 100 分钟(judge);B:写暂存拿不到锁会浪费一次已外发的调用 |
| Q16 | JSON 深度上限放哪                           | **A** 共享 reader 基类,同时改口径文档;B 只在 rsi 路径                                                       | A:手动 collect 在病态行上的计数变化;B:两条路径对同一文件计数不同                            |
| Q17 | 首次 `armed` 首行取 cwd 的假设              | **A** A2 先对三家真实会话文件实测首行是否含 cwd,不含的 agent 在 `armed` 下记归属不明;B 放宽到前 N 行        | A:某家在确认前显示不出项目;B:违反 N5「至多读开头一行」                                      |
| Q18 | confirm 的 TOCTOU                           | **A** 拿锁后重算展示指纹,不同即 `RSI_CONFIRM_STALE`;B 在锁内完成展示与输入                                  | A:用户偶尔要重跑一次;B:等待输入期间长时间持锁,挡住 worker                                   |
| Q19 | 确认失效退回 `armed` 后旧数据怎么办         | **A** 保留,只读展示与 purge;B 失效即自动删除                                                                | A:失效期间旧数据仍在盘上;B:用户误删一条排除就丢掉全部历史                                   |
| Q20 | 归属不明(U)的证据对 judge / promote         | **A** 拒绝(`RSI_RUN_ATTRIBUTION_UNKNOWN`,零 LLM 调用);B 只拒 X、放行 U                                      | A:索引损坏期间手动 judge 用不了,需先 `--rebuild-index`;B:违背 N7「一律不输出」              |
| Q21 | purge journal 在 `stopped` / `armed` 下续做 | **A** 由前台 `rsi purge --resume --write` 续做(`confirmed` 下 worker 也自动续做);B 任何状态下 worker 都续做 | A:用户 `stop` 之后要手动续做;B:与「stopped 不做自动写入」冲突                               |
| Q22 | promote 产物是否纳入 taint                  | **A** 纳入(删 `promote.patch` 与 `pr-body.md`,写 `TAINTED`);B 不纳入,只在说明里写明                         | A:`promote --run` 的幂等语义要改;B:被排除项目的摘录留在 `.state/promote/`                   |
| Q23 | `armed` 头部读取的物理边界                  | **A** 一次 ≤ 64KiB 的读,首行之后的字节丢弃不解析;B 逐块读到首个换行为止                                     | A:物理上读到了首行之后的若干字节(不解析);B:多次读调用,审计更难写                            |
| Q24 | 脱敏规则 / overlay 变化后是否重写已存信号   | **A** P0 不重写,只补采,要清洗用 purge;B 指纹变化时按 `sig_id` 原地重写                                      | A:旧摘录在新规则下仍可能含漏网内容(P1 digest 输出前复扫兜底);B:要定跨月份一致性与回滚       |
| Q25 | 钩子触发的 poke / hint 是否转发到 `current` | **A** 不转发,跑被调用的那份包(R20-1.2a);B 拆出零网络的 current 校验后再转发                                 | A:可能跑旧版本代码;B:要把 `verifyInstalledTree` 从 `install.ts` 拆出,改动面大               |

> **Q25 已定(2026-11-04):B**,由 D-AU1(§20.19)取代 R20-1.2a 的 Q25-A;poke 顺带调度 update 由 D-AU2 确定。

### 20.13 评审记录

2026-10-23,`~/.claude/bin/pi-review.sh` 只读评审(第 1 级 Pi GPT-6.1 Sol 成功),针对本节初稿,26 条(高 12、中 12、低 2)。评审结论「建议修订后再冻结 R20」;§20.11 的 #4、#9、#10、#17 结论被指出不成立,已重写。逐条处置:

| #   | 问题(严重度)                                                       | 处置                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 自动路径闭包要求与 launcher 接线冲突(launcher → install → net)(高) | 采纳:R20-1.1 改为按入口分别起算;§20.9 第 3 条要求零网络桥接模块;核对表 #4 改为「冲突」                                                                                                                               |
| 2   | 公共启动器破坏 poke / hint 的静默与零写入(高)                      | 采纳:新增 R20-1.2a 入口路由与真实产物子进程验收;Q25                                                                                                                                                                  |
| 3   | 首次确认 TOCTOU(高)                                                | 采纳:R20-3.6.2–3 展示指纹 + 拿锁重算 + `RSI_CONFIRM_STALE`;Q18                                                                                                                                                       |
| 4   | 运行中 worker 未重验确认(高)                                       | 采纳:R20-3.9.2 运行绑定、R20-6.8 检查点比对,含「只收紧排除」也放弃                                                                                                                                                   |
| 5   | taint 中断后无续做协议(高)                                         | 采纳:R20-4.7「续做」条与崩溃注入点;purge journal 记下目标集合(R20-3.8.4)                                                                                                                                             |
| 6   | 索引损坏时暂存区闸缺 fail-closed(高)                               | 采纳:R20-4.8 新增 `RSI_RUN_ATTRIBUTION_UNKNOWN`,零 LLM 调用;Q20                                                                                                                                                      |
| 7   | promote 不拿锁、导出产物不在 purge 范围(高)                        | 采纳:`promote --run` 入锁矩阵、写前二次检查;promote 产物纳入 taint;§20.9 第 21 条;Q22                                                                                                                                |
| 8   | 快照缺提交义务与崩溃恢复(高)                                       | 采纳:R20-5.6 提交义务、「不一致 ≠ 损坏」与持锁重建                                                                                                                                                                   |
| 9   | purge 恢复与 stopped / off / armed 冲突(高)                        | 采纳:R20-3.8.5 续做入口与 `--resume`;Q21                                                                                                                                                                             |
| 10  | 重新 armed 时 N5 断言不可满足(高)                                  | 采纳:R20-1.5a 区分首次与失效后的 `armed`;R20-1.11 分开断言;Q19                                                                                                                                                       |
| 11  | 配置 schema 与 fail-closed 分层矛盾(高)                            | 采纳:R20-2.6 分层解析与错误优先级;示例断言状态 / 阻断范围 / 原因码                                                                                                                                                   |
| 12  | hint 读集合支撑不了现算(高)                                        | 采纳:R20-3.3.1 明确读集合与元数据读取;新增计数投影 `counts.json`(R20-4.5)                                                                                                                                            |
| 13  | 「与现有 collect 完全一致」不成立(allow 路径作根)(中)              | 采纳:R20-4.1 改为「无 allow 分支」口径;R20-3.5.5 不用新 key 冒充;核对表 #10 改为「部分一致」                                                                                                                         |
| 14  | 7 天全量在上限下饿死文件(中)                                       | 采纳:R20-6.9 epoch 续跑与 4001 文件测试                                                                                                                                                                              |
| 15  | 指纹变化重读不等于更新脱敏 / 归属(中)                              | 采纳:R20-6.9 写明「重读不迁移历史」,指纹含 overlay 脱敏字段哈希;Q24;核对表 #25                                                                                                                                       |
| 16  | 硬上限与 1s 的绝对措辞(中)                                         | 采纳:R20-6.7 分严格 / 尽力两类并写超量范围;R20-3.2.1 改为 2s 内退出的判据;补目录与暂存扫描上限                                                                                                                       |
| 17  | armed 物理读取边界不一致(中)                                       | 采纳:R20-1.4 明确「一次 ≤ 64KiB 物理读、首行后丢弃不解析」;Q23                                                                                                                                                       |
| 18  | llm.lock 不会误回收的结论不成立(中)                                | 采纳:R20-5.2 与核对表 #9 改为「有残余」,judge 上限约 100 分钟;Q15 代价同步修正                                                                                                                                       |
| 19  | `runSelf` 缺 cwd 接口;`PI_CODING_AGENT_DIR` 丢失(中)               | 采纳:§20.9 第 3 条加 `cwd`;R20-2.9 与 §20.9 第 2 条加 `KIT_RSI_PI_DIR_SET`                                                                                                                                           |
| 20  | 持久化 schema 不完整、快照路径可被引导(中)                         | 部分采纳:快照 `name` 白名单(R20-5.6)、cursor 的 `project_key` 写成合法形状、R20 行列全 schema 清单;各 schema 的逐字段上下界留给 R20 schema 落地时写进 `src/contracts/rsi.ts` 与带标记示例(本节是契约文字,不重复 zod) |
| 21  | 输出与权限策略修订不完整(中)                                       | 采纳:R20-7.2 分三类资源写读取前校验与写入权限策略,标明与手动 collect 的兼容差异                                                                                                                                      |
| 22  | `rsi projects` 输出例外与 N7 冲突(中)                              | 采纳:通用约定写明唯一例外;R20-3.5.1 按状态分别成形、unknown 无 name / path;R20-3.5.3 清洗;R20-3.5.4 固定 JSON 键;泄漏闸豁免只限 `path=` 值                                                                           |
| 23  | 新增项目 n 缺失、时间口径不稳(中)                                  | 采纳:hint 模板加 n(194 字节);R20-4.2a 改用 generation,定义确认与重建的基线                                                                                                                                           |
| 24  | JSONL、稳定码与 status 输出矛盾(中)                                | 采纳:`canonicalJsonLine`(§20.9 第 20 条);码表补全并改为单一枚举生成;`state_dir_unsafe` 只作 reason;status 列 tainted 而退出 0                                                                                        |
| 25  | 零写入需区分终态与写调用(低)                                       | 采纳:§20.8.1 两层判据(写调用审计 + 快照)、`--ignored` 与正向对照                                                                                                                                                     |
| 26  | 「只能调严」无配置项(低)                                           | 采纳:开头改为「全部常量不可配置」                                                                                                                                                                                    |

评审对 §20.12 的意见:Q1–Q14、Q16–Q17 推荐方向保留;Q15 保留 A 但修正代价;建议补列的 7 项已作为 Q18–Q24 加入(另加 Q25)。本次未做第二轮评审。

### 20.14 R20-A2 B2 实装订正与 schema 示例

**范围**:B2 只落地库(schema、配置分层解析、状态机、rsi 专用 `IoContext`、双闸函数、流式快照接口、生产校验器、home-fs 写审计钩子)。**没有任何 rsi 命令、没有任何现有命令的接线**;现有命令行为逐字节不变。

- **配置与状态**:`src/rsi/config.ts` 的 `loadRsiConfig` 按 R20-2.6 的层序解析(只读、不建目录;L-policy 对 `[rsi]` 与 overlay 的 `exclude_dirs` 取并集后一起校验,`buildRsiPolicy` 不静默丢弃不合规项),`src/rsi/state.ts` 的 `rsiStateOf` 按 R20-1.3 / R20-1.5 现算状态(六条失效判据,收紧排除 / 减少 agent 不使确认失效)。`confirm` 记录比契约列出的字段多一个 `repo_sha256`(`sha256(repo 的 realpath)`):R20-1.5 ③ 要比较 realpath 而记录不存路径原文。`state.json` 里的最近一次结果存为 `last_tick.completed_at`(R20-3.2.2 读它),`rsi status --json` 的 `last_tick.at` 由它映射。
- **双闸(R20-4.8 / R20-5.1)**:`src/rsi/gate.ts` 的 `lockGate`(要不要拿 `rsi/lock`)与 `privacyGate`(`judge` 含干跑 / `promote` 的即时闸)各自独立。`lockGate == off` **不是**放行:`cfg_*` / `repo_invalid` 让 `lockGate` 为 `off`、`privacyGate` 为 `deny`(退出 3)。`privacyGate` 对 `absent` / `no_section` / `disabled` 为 `legacyAllowed`;`on` 且 `overlay_invalid` / `exclude_invalid` 为 `deny`;`on` 且无 block 为 `enforce`。B2 的闸是库函数:命令是否按序调用(deny / refuse 之前不构造会写盘的上下文、不建 `rsi/`、不拿锁、不恢复快照)由 B3 的接线与顺序测试负责。取舍(opus 咨询已同意 deny;对 R20-4.8 的订正:「`[rsi]` 存在但配置不可用」改为「配置文件存在但无法证明没有 `[rsi]`,或 `[rsi]` 不可用(L-file 除 absent 外的失败、L-toml、L-base、L-repo、L-overlay、L-policy)→ 退出 3」;`disabled` 走旧流程的前提是已通过 L-base;deny 时的输出应带具体原因码与修复提示,B3 实现):文件层失败(`cfg_symlink` / `cfg_owner` / `cfg_perm` / `cfg_not_regular` / `cfg_too_large` / `cfg_unreadable`)与 `cfg_parse` 读不到 `[rsi]` 段,无法证明「没有 `[rsi]`」,按 deny 处理。
- **D1 修订稿(状态目录关系)**:rsi 状态树固定为 `<[rsi] repo>/.state`(R20-2.5);现有写入方用自己的 `ctx.io.stateDir`。`lockGate` 用**不建目录**的路径解析(最长已存在前缀的 `realpath` + 余下片段,并记该前缀各级祖先的 `(dev, ino)`):互不相同且互不为祖先 / 后代 → 独立,现有命令不拿锁、行为不变(两棵树有**共同的已存在前缀实体**时,即使路径字符串写法不同,只比较余下片段:逐段相等 → 相同,父子或忽略大小写后相同 / 前缀 → 无法证明,兄弟 → 独立);路径相同或 `(dev, ino)` 相同 → 拿锁;**无法证明**(悬空符号链接 / 循环 / 权限不足 / 中间组件不是目录 / 末端不是目录、两次解析结果不一致、父子重叠、仅忽略大小写后相同或重叠、平台不支持)→ 退出 3 `RSI_FAIL_CLOSED reason=state_dir_unsafe`,不写任何东西。这是对锁矩阵(R20-5.1)的显式订正:**启用 rsi 时各写入方共同持锁,但状态树与 rsi 状态树确定独立者除外**。残余:①解析与后续按字符串路径建目录 / 建锁之间有窗口,靠 `rsiDir()` 自己的复核缩小,不消除;②「前缀不是同一实体 → 独立」假定祖先关系会出现在 `realpath` 路径或 `(dev, ino)` 祖先链上,Linux 的 bind mount 可以隐藏这种关系(`/data/state` 与挂到 `/alias/repo` 的 `/data/state/repo`),单靠 `realpath` + `stat` 判不出;要消除就得对任何两个不同仓库都 refuse,会破坏「独立树不拿锁、行为不变」,所以作为已知残余记录,不弱化也不兜底。
- **D3**:`SIGNALS_NOT_RUN`、`PROMOTE_NOT_RUN`、`REFLECT_NOT_RUN`、`JUDGE_NOT_RUN` 的 `reason=locked`(退出 4,零调用零写入)只登记码(`src/contracts/rsi.ts` 的 `RSI_LOCKED_NOT_RUN_CODES`),B2 不接线。**D7**:`rsi status` 的 `lock` 枚举追加 `unsafe`,`peekRsiLock` 的返回值相应由 `unknown` 改为 `unsafe`。**D8**:缺 `O_NOFOLLOW` / `O_NONBLOCK` / `O_DIRECTORY` 或 `process.getuid` 的平台,配置 `on` 时 `lockGate` 为 `refuse`(退出 3 `state_dir_unsafe`),配置 `off` 时现有命令把闸门当 `off`。
- **rsi 专用 `IoContext`(§20.9 第 17、18 条)**:`src/rsi/io.ts` 的 `createRsiIoContext` 先复制 env 并剔除 `KIT_STATE_DIR` / `KIT_WRITE_ROOTS`(`KIT_TMP` 已设时保留),再以 `[rsi] repo` 为根构造——选择发生在通用路径校验之前,一个对 rsi 无效的 `KIT_STATE_DIR` 不影响 rsi 入口。给了 `base` 时经 `deriveIoContext` 派生(保留 `writeAudit`),所有与仓库有关的字段取新值。`--root` 与 `[rsi] repo` 的 `realpath` 不同 → `RSI_USAGE reason=root_mismatch`。真实 `main()` 路由(rsi 入口在 `createIoContext` 之前选择专用构造)随 B3 的命令分发落地。
- **流式快照(R20-5.6 订正)**:`openStreamSafe`(`src/io/read-fs.ts`)一次安全打开、同一句柄读完;月文件的提交与恢复对**原始**字节块同时算 sha256 / 字节数并喂 JSONL 校验引擎(`src/rsi/jsonl-stream.ts`:按 `\n` 字节切行、整行 fatal UTF-8 解码、行尾 `\r` 留给 `JSON.parse`、空行 / 非法 UTF-8 / 非 JSON / 超长行 / 缺尾换行均失败)。**月文件的 256MiB 单文件载入上限取消**;固定文件(四个)仍整份载入并保留 `RSI_DATA_FILE_MAX_BYTES` 上限;`readVerified` 仍整份载入,只应传固定文件。`SnapshotValidator` 改为 `{ fixed(name, bytes | null), record(name, value) }` 且 `recoverSnapshot` 的校验器**必填**(去掉缺省结构校验;`structuralValidator` 只留在测试里)。新增只读的 `inspectSnapshot`(不建目录、不删 `snapshot.json.tmp`、不写清单,给 D2 的「拿锁后无副作用复检」用),`recoverSnapshot` 与它共用评估核心再写。快路径语义:`consistent` 时固定文件仍整体校验(月文件与清单哈希一致即信任已提交内容,残余:提交本身不校验月文件内容);清单缺失(`absent`)只说明从未提交过,**不说明目录为空**——磁盘上已有的全部数据(固定文件、月文件)先做完整校验,有损坏就抛,没有才返回 `absent`;「必需文件」只对**清单列出的**文件成立(清单缺失时没有预期文件集合)。
- **生产校验器**:`src/rsi/validators.ts` 的 `productionSnapshotValidator`:`state.json` / `cursor.json` / `counts.json` 过各自 schema(`state.json` 与 `parseRsiStateDoc` 同一判定:只有 `confirm` 单独不合规是**状态**——退回 `armed`、原因 `schema`、可重新确认,快照校验放行;整份不合规才是损坏 `state_invalid`。否则恢复会先于 `rsi confirm` 抛错,用户没有重新确认的入口。对 R20-5.6 的订正:「任一文件过不了 schema = 损坏」的例外是 `state.json` 仅 `confirm` 过不了 `RsiConfirmSchema`、置空后整份合法;持锁写入方回写 `state.json` 时**必须原样保留**该字段(不得归一成 `null`,否则失效后的 `armed` 会被当成首次 `armed`,与 R20-1.5a 矛盾),只有 `rsi confirm` 能覆盖它;`parseRsiStateDoc` 是 `state.json` 的唯一解析入口。整份过不了 schema 时没有自动恢复入口:`rsi status` 退出 3,须人工处理 `state.json`);`projects.json` 的内容问题**不阻断**(D4,索引另算 `invalid`;链接 / 硬链接 / 权限 / 属主错误仍在读取阶段阻断);缺失仅 `projects.json` 放行(D5),其余固定文件与全部月文件缺失 = 损坏。
- **home-fs 写审计**:`HomeFsContext` 可选 `writeAudit`(类型同 safe-fs 的 `WriteAudit`),每个导出写函数入口第一行、任何校验之前记一次 `(home.<函数名>, path.resolve(home, rel))`;双路径函数先记 `<op>.from` 再记目标;`tightenKitStateDir` 只在 `apply=true` 时记。`ApplyEnv` / `InstallEnv` 可带 `writeAudit` 透传,`sync` / `update` 命令与 update worker 从 `ctx.io.writeAudit` 取。它记录**写尝试**,不替代任何安全检查。未设置时键不存在。

**B3-0 接口冻结(命令分发与服务层桩)**:`src/commands/rsi.ts` 一次登记全部子命令(P0:`tick` / `status` / `projects` / `confirm` / `stop` / `purge` / `poke` / `hint`,各一个入口文件 `src/rsi/<name>.ts`;P1 预留 `digest` / `session` / `hooks` / `dismiss` / `should-continue` 只在分发器里退 64)。均为命令桩:退出 64,stderr 只有 `RSI_NOT_IMPLEMENTED subcommand=<规范名>`(**仅桩使用**的码,常量 `RSI_STUB_CODE`,不属于 R20-3.0 总表,子命令实装后不再出现),stdout 为空;无子命令 / 未知子命令退出 2 `RSI_USAGE reason=unknown_subcommand`,不回显输入。`CommandDef` 新增可选 `runEarly`:`main()` 在创建通用 `IoContext` **之前**调用它(rsi 专用上下文的选择先于通用路径校验,§20.9 第 17 条);其他命令路径不变。共享类型集中在 `src/rsi/types.ts`,服务层桩在 `src/rsi/services/`(`resumeTaint` / `taintNewlyExcluded` / `detectPurgeJournal` / `immediateGate` / `judgeGateCallbacks` / `writeCountsProjection` / `commitUnderLock` / `openRsiIo`,全部 `not implemented`,持锁服务必须传 `RsiLockHandle`;提交顺序按 R20-6.9:`writeCountsProjection` → state → cursor → `commitUnderLock`(日志 + 快照清单,最后一步),counts 投影为目标值语义、不承诺字节级幂等)。`src/rsi/with-lock.ts` 的 `withRsiLockIfGated(ctx, fn)` 是真实现:`lockGate` 为 `off` 时 `fn(null)`、不建 `rsi/`;`lock` 时 `withRsiLock`;`refuse` 时抛 `RsiFailClosedError('state_dir_unsafe')`(退出 3),不调用 `fn`。两条调用顺序(rsi 自己的子命令 / 现有写入方)写在 `src/rsi/types.ts` 头注释;顺序用例在后续块实装前仅以 `it.todo` 登记,**尚未获得验证**。 (订正见 §20.14 B3 订正 B3a-5)

**示例**(带标记,`test/contracts/examples.test.ts` 逐条校验)。每个错误示例后面标出「状态 / 阻断范围 / 原因码」:

`RsiBase` 合法:

<!-- example:valid schema=RsiBase -->

```json
{
  "enabled": true,
  "repo": "/home/u/agent-kit",
  "agents": ["claude", "pi"],
  "exclude_dirs": ["/home/u/clients"],
  "exclude_names": ["client-x"]
}
```

`RsiBase` 错误:`agents` 含 `kimi`。状态 `off`、阻断范围整个 rsi(judge / promote 的即时闸 fail-closed)、原因码 `cfg_schema`:

<!-- example:invalid schema=RsiBase -->

```json
{ "enabled": true, "repo": "/home/u/agent-kit", "agents": ["kimi"] }
```

`RsiPolicy` 合法:

<!-- example:valid schema=RsiPolicy -->

```json
{
  "schema_version": 1,
  "agents": ["claude", "pi"],
  "exclude_hashes": ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
  "overlay_sha256": null,
  "kit_major": 0
}
```

`RsiPolicy` 错误:`agents` 未升序(同一策略会得到两个指纹)。状态 = 确认记录无法比对、阻断范围 = 退回 `armed`、原因码 = `confirm` 的 `schema` 失效:

<!-- example:invalid schema=RsiPolicy -->

```json
{
  "schema_version": 1,
  "agents": ["pi", "claude"],
  "exclude_hashes": [],
  "overlay_sha256": null,
  "kit_major": 0
}
```

`RsiState` 合法(已确认,熔断关闭):

<!-- example:valid schema=RsiState -->

```json
{
  "schema_version": 1,
  "confirm": {
    "confirmed_at": "2026-10-24T08:00:00.000Z",
    "kit_major": 0,
    "agents": ["claude", "codex", "pi"],
    "exclude_hashes": [],
    "repo_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "repo_dev_ino": { "dev": 16777230, "ino": 1234567 },
    "overlay_sha256": null,
    "policy_fp": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    "baseline_pending": true
  },
  "projects_ack_generation": 0,
  "attempt": null,
  "last_tick": null,
  "consecutive_failures": 0,
  "breaker": null
}
```

`RsiState` 错误:`projects_ack_generation` 为负。状态 = `state.json` 不可读,阻断范围 = 自动路径空操作、`rsi status` 退出 3,原因码 `state_invalid`:

<!-- example:invalid schema=RsiState -->

```json
{
  "schema_version": 1,
  "confirm": null,
  "projects_ack_generation": -1,
  "attempt": null,
  "last_tick": null,
  "consecutive_failures": 0,
  "breaker": null
}
```

`RsiProjectIndex` 合法:

<!-- example:valid schema=RsiProjectIndex -->

```json
{
  "schema_version": 1,
  "salt_fp": "3f2a9c1d7e4b",
  "generation": 42,
  "entries": [
    {
      "key": "p_0123456789abcdef",
      "roots": [
        {
          "path": "/home/u/work/proj",
          "dev": 16777230,
          "ino": 1234567,
          "first_seen": "2026-10-23",
          "last_seen": "2026-10-24"
        }
      ],
      "sessions": 3,
      "signals": 17,
      "first_indexed_generation": 40
    }
  ]
}
```

`RsiProjectIndex` 错误:`roots` 为空。状态 = 索引不可用,阻断范围 = 继续采集但不给摘要、所有输出把信号计入 U(索引不被覆盖),原因码 `index_invalid`:

<!-- example:invalid schema=RsiProjectIndex -->

```json
{
  "schema_version": 1,
  "salt_fp": "3f2a9c1d7e4b",
  "generation": 1,
  "entries": [
    {
      "key": "p_0123456789abcdef",
      "roots": [],
      "sessions": 0,
      "signals": 0,
      "first_indexed_generation": 0
    }
  ]
}
```

`RsiCounts` 合法:

<!-- example:valid schema=RsiCounts -->

```json
{
  "schema_version": 1,
  "salt_fp": "3f2a9c1d7e4b",
  "generation": 7,
  "computed_at": "2026-10-24T08:00:00.000Z",
  "cluster_min": 3,
  "per_key": {
    "p_0123456789abcdef": {
      "signals_total": 17,
      "sessions": 3,
      "signals_by_day": { "2026-10-24": 5 }
    }
  },
  "clusters": [{ "cluster_id": "c1", "evidence_by_key": { "p_0123456789abcdef": 4, "?": 1 } }],
  "staged": [
    { "run_id": "run-1", "proposals": 2, "evidence_keys": ["p_0123456789abcdef"], "tainted": false }
  ],
  "unknown_keys_signals": 0
}
```

`RsiCounts` 错误:`evidence_by_key` 的键不是 key 也不是 `?`。状态 = 计数投影损坏,阻断范围 = 持锁写入方安全阻断、hint 空串,原因码 `counts_invalid`:

<!-- example:invalid schema=RsiCounts -->

```json
{
  "schema_version": 1,
  "salt_fp": "3f2a9c1d7e4b",
  "generation": 7,
  "computed_at": "2026-10-24T08:00:00.000Z",
  "cluster_min": 3,
  "per_key": {},
  "clusters": [{ "cluster_id": "c1", "evidence_by_key": { "not-a-key": 4 } }],
  "staged": [],
  "unknown_keys_signals": 0
}
```

`RsiCursor` 合法:

<!-- example:valid schema=RsiCursor -->

```json
{
  "schema_version": 1,
  "fingerprint": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  "full_scan": {
    "epoch": 2,
    "started_at": "2026-10-20T00:00:00.000Z",
    "done": true,
    "last_completed_at": "2026-10-21T00:00:00.000Z"
  },
  "files": {
    "s_0123456789abcdef": {
      "agent": "claude",
      "size": 1024,
      "mtime_ms": 1790000000000.5,
      "dev": 16777230,
      "ino": 99,
      "project_key": "p_0123456789abcdef",
      "epoch": 2,
      "status": "ok"
    }
  }
}
```

`RsiCursor` 错误:文件 `status` 不在枚举内。状态 = cursor 损坏,阻断范围 = 持锁写入方安全阻断,原因码 `cursor_invalid`:

<!-- example:invalid schema=RsiCursor -->

```json
{
  "schema_version": 1,
  "fingerprint": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  "full_scan": { "epoch": 0, "started_at": null, "done": false, "last_completed_at": null },
  "files": {
    "s_0123456789abcdef": {
      "agent": "claude",
      "size": 1,
      "mtime_ms": 1,
      "dev": 1,
      "ino": 1,
      "project_key": null,
      "epoch": 0,
      "status": "weird"
    }
  }
}
```

`RsiPurgeJournal` 合法:

<!-- example:valid schema=RsiPurgeJournal -->

```json
{
  "schema_version": 1,
  "created_at": "2026-10-24T08:00:00.000Z",
  "phase": "planned",
  "keys": ["p_0123456789abcdef"],
  "taint_targets": { "runs": ["run-1"], "promotes": [] }
}
```

`RsiPurgeJournal` 错误:`phase` 不在五个阶段内。状态 = journal 不可读,阻断范围 = 读暂存区的命令退出 3、续做失败,原因码 `journal_invalid`:

<!-- example:invalid schema=RsiPurgeJournal -->

```json
{
  "schema_version": 1,
  "created_at": "2026-10-24T08:00:00.000Z",
  "phase": "half",
  "keys": ["p_0123456789abcdef"],
  "taint_targets": { "runs": [], "promotes": [] }
}
```

`RsiTaintMark` 合法:

<!-- example:valid schema=RsiTaintMark -->

```json
{ "reason": "exclude", "at": "2026-10-24T08:00:00.000Z" }
```

`RsiTaintMark` 错误:`reason` 不是 `exclude|purge`。状态 = 标记不可读,阻断范围 = 读路径按 tainted 拒绝(标记存在即拒,内容不合规不降级),原因码 `RSI_RUN_TAINTED`:

<!-- example:invalid schema=RsiTaintMark -->

```json
{ "reason": "manual", "at": "2026-10-24T08:00:00.000Z" }
```

`RsiStopMark` 合法:

<!-- example:valid schema=RsiStopMark -->

```json
{ "at": "2026-10-24T08:00:00.000Z", "by": "user" }
```

`RsiStopMark` 错误:`by` 不是 `user`。状态 = 标记内容不合规,阻断范围 = 仍按 `stopped` 处理(标记存在即停,不因内容错误恢复采集),原因码无(不是错误码):

<!-- example:invalid schema=RsiStopMark -->

```json
{ "at": "2026-10-24T08:00:00.000Z", "by": "worker" }
```

`RsiLogLine` 合法:

<!-- example:valid schema=RsiLogLine -->

```json
{
  "at": "2026-10-24T08:00:00.000Z",
  "trigger": "poke",
  "agent": "claude",
  "action": "spawned",
  "code": "ok",
  "counts": { "files_read": 0 },
  "duration_ms": 12
}
```

`RsiLogLine` 错误:`code` 含路径分隔符(日志不得带路径)。状态 = 该行不可写入,阻断范围 = 该行丢弃(日志不是安全依据),原因码无:

<!-- example:invalid schema=RsiLogLine -->

```json
{ "at": "2026-10-24T08:00:00.000Z", "trigger": "tick", "action": "failed", "code": "/home/u/x" }
```

### B3 订正(B3a / B3b / B3c 实装后并入;编号按组计,条款处以「B3a-1」形式引用)

**B3a(只读命令:status / projects / stop)**

1. **B3a-1(R20-3.7.1 STOP)**:STOP 位置上已有任何对象(含目录、链接、硬链接、悬空链接)都视为已存在,退 0,不改、不读。`.state/` 或 `.state/rsi/` 不存在时按 0700 创建,这是 stop 唯一允许新建的目录;已存在但不合规退 3 `state_dir_unsafe`,不收紧。
2. **B3a-2**:「不建 `rsi/`」只适用于 status 与 projects。
3. **B3a-3(R20-3.4.2)**:`cursor.status` 为 `ok|absent`,`snapshot` 为 `ok|absent`;cursor 或快照损坏按 R20-3.4.1 退 3,busy 退 4;只有 `index` 保留 `invalid`(D4,索引无效不阻断)。`reason` 在配置 on 时报 `overlay_invalid` / `exclude_invalid`(停止采集)或 `null`。agents 的 `not_evaluated` reason 取值:`root_symlink`、`root_not_dir`、`pi_dir_override`;status 按真实会话根链与 `PI_CODING_AGENT_DIR` 判定。
4. **B3a-4(R20-3.5)**:`key8` 取 `p_` 之后前 8 位十六进制;summary 的 `collecting` 含 `new`(`new` 是 P 的子集);计数口径:`counts.json` 存在时为权威,缺失才回退索引条目的 signals。
5. **B3a-5**:本节登记两处例外:桩码 `RSI_NOT_IMPLEMENTED` 在子命令实装后仍出现于 `status.ack`、`projects.rebuild_index`(B5)与 `projects.armed_listing`(B4)三处,随对应块删除;桩名改为点号形式(避免空格打断 key=value 解析)。(与 B3-0 接口冻结段「子命令实装后不再出现」的关系:以本条为准的例外。)
6. **B3a-6**:常量 `RSI_ARMED_HEAD_BYTES`(64KiB)。

**B3b(reflect / judge / gc 接锁)**

1. **B3b-1(§20.9 第 7 条)**:reflect / judge / gc 已接线。真跑的锁在构造后端前拿并持有到写完,LLM 返回后先复核再写。
2. **B3b-2**:命令级 `REFLECT_NOT_RUN` / `JUDGE_NOT_RUN` 只登记 `reason=locked`;`locked_over_ttl` 也合并报 `locked`,不抢占、不删旧锁;区分看 `rsi status` 的 `lock:` 行。
3. **B3b-3**:refuse 与其余锁错误统一报 `RSI_FAIL_CLOSED reason=<kind>`,退 3。
4. **B3b-4**:失锁语义:发现失锁后不再发起新的外发和持久化,已成功的写入不撤销;reflect 失锁后零写入(含 `report.json` 与临时目录,每个写点前有 beforeWrite 复核);gc 每次删除前复核,且返回前再复核,失锁退 3 `lock_lost`;`assertHeld` 与文件操作之间仍有检查到使用的时间窗,不是原子隔离。
5. **B3b-5**:`reflect --run-llm` 与 `judge --run-llm` 在锁内、建后端与任何写之前先调 `assertNoPurgeInProgress`,purge 进行中退 3 `purge_incomplete`。
6. **B3b-6(§20.8.2 A2 行)**:A2 验收表补「去掉任一命令拿锁」的变异已覆盖 gc、reflect、judge。worker × 各命令的并发组合仍留 A3。

**B3c(服务层)**

1. **B3c-1(R20-4.8)**:顺序实现为:配置 → TAINTED → purge journal → 归属(X>U>P)。journal 提到归属之前(purge 进行中信号库与索引正被改写)。副作用:purge 窗口内属于 X 的 run 退 3 `purge_incomplete`,不再是 1 `RSI_RUN_TAINTED`。
2. **B3c-2(R20-4.7)**:taint 清理白名单:run 目录只留 `TAINTED`、`report.json`(必须是普通文件)、`proposals/*.yaml`(摘录清空)、`rules/**/*.md`(摘录清空);promote 目录只留 `TAINTED` 与 `report.json`。异常 yaml 换同名空文件,异常 md 与杂项一律删。`TAINTED` 存在性用 lstat 判,空文件、半个 JSON、目录都算已标记。
3. **B3c-3(R20-4.7)**:promote 闭包:只要 `report.json.run_id` 指向已 taint 的 run 就补标;`report.json` 读不出或无法关联时,存在已 taint 的 run 就保守一并 taint;journal 记下的 promote 补标 reason=purge。
4. **B3c-4(R20-4.3)**:X 只依赖索引里的根路径,不依赖盐是否相符(X 优先);盐不符、counts 缺失才算 U。
5. **B3c-5(R20-5.6)**:`commitUnderLock` 先 `inspectSnapshot` 复验全部数据,再追加日志,最后 `commitSnapshot`;日志先于清单,崩在二者之间会多一行日志(不丢提交记录)。
6. **B3c-6(counts 写入)**:盐缺失 / 格式非法 / 权限宽一律 `salt_invalid`,不回退旧值;盐指纹与现有 counts 不符时,只有四段全给才允许覆盖;`cluster_min` 保留现值,首次取常量 2。
7. **B3c-7(R20-3.0 总表)**:安全残余:safe-fs 拒绝删除或改写硬链接(nlink>1)。暂存目录里有硬链接、指向写入根之外的符号链接或悬空符号链接,属「需人工修复」的阻断状态:新增 `RSI_FAIL_CLOSED reason=staging_unsafe_entry`(退 3,不带路径);出现时 `TAINTED` 保留,读路径照拒,kit 不替换或删除这些条目,也不做其它清理(预检先于任何清理)。需加进 R20-3.0 总表与 `src/contracts/rsi.ts` 的 `RSI_FAIL_CLOSED_REASONS`(此项由代码任务做,本文只写条款)。
8. **B3c-8(R20-6.7)**:5000 上限落实到 run 与 promote 目录数,检查顺序 promote 先、run 后,先于任何标记或清理;超限抛 `staging_too_large`。
9. **B3c-9(R20-5.6)**:信号库月文件读取走句柄级安全读(`openStreamSafe`):硬链接、枚举后换链、非普通文件、缺尾换行、坏行一律 `signal_store_corrupt`。
10. **B3c-10(R20-4.7)**:失败运行遗留的 `.tmp-<id>` 暂存目录不是 run,taint 不扫;只覆盖进程崩溃,不含断电。
11. **B3c-11(R20-4.3,统一归属口径)**:归属只有一份实现,hint、`rsi status`、`rsi projects`、`rsi tick`、R20-4.8 即时闸与 taint 共用:优先级 X > U > P;盐与 counts 不符时 X 仍优先(X 只依赖索引里的根路径与当前排除规则);`counts.json` 缺失按 U;`exclude_names` 取 `canonical()` 之后的 basename 比较;隐私路径(排除判定)与展示路径(R20-3.5.2 / R20-3.5.3)用同一口径。

### B4 订正(B4 实装前并入;编号按序,条款处以「B4 订正 #n」形式引用)

1. **#1(R20-3.0 总表)**:`RSI_FAIL_CLOSED` 行的状态类加入 `staging_unsafe_entry`(B3c-7 登记、`src/contracts/rsi.ts` 枚举已有),文档总表与枚举恢复逐行一致。`test/contracts/rsi-codes-table.test.ts` 的待并入清单随之清空,`rsi-lock-snapshot.test.ts` 的 `RSI_FAIL_CLOSED` 比对不再排除该码。
2. **#2(R20-1.4 / R20-1.11 / N5,D1)**:`armed` 头部读取按 agent 分开写。`claude`:同一次 ≤ 64KiB(`RSI_ARMED_HEAD_BYTES`)读取里最多看前 32 个完整行,找到 cwd 即停;规则与 claude reader 一致(跳过侧链行,cwd 先到先得;BOM、CRLF、过深行按 base-reader 自己的函数处理)。`pi`:只看首行,取 `type:"session"` 那行的顶层 cwd。`codex`:只看首行,取 `session_meta` 那行的 `payload.cwd`。解析器会在内存里看到 `last-prompt` / `ai-title` 里的用户文本,不保存、不输出、不进日志。codex 的 `turn_context` cwd 在 `armed` 下记 U。codex 首行超过 64KiB 记 U(实测 0 例,作为残余写明)。实测依据(本机抽样):pi 300/300 首行含顶层 cwd;codex 300/300 首行含 `payload.cwd`(299 个首行 < 32KB,1 个在 32K–64K);claude 首行 0/28 含 cwd,绝对路径 cwd 最早出现在第 3–20 行。已知局限:claude 样本只有 28 个且都是近期文件,看不出版本差异。
3. **#3(R20-3.3.2 / R20-3.3.3,D2)**:`state.json` 新增可选字段 `armed_listing`,绑定 `policy_fp` 与 `agents`。缺失或过期(绑定不符)时 hint 输出空串,不显示过期数字。`confirm` 成功时清空(删除该键)。
4. **#4(R20-3.1.1 / R20-3.1.2,D3、D14)**:`armed` 下 `tick --write` 只写 state、日志、快照,不建盐、不写 counts(与 R20-1.5a 一致)。干跑的 `signals_new` 为 null;使用临时盐或首次 `armed` 时,`projects` 与 `unknown_signals` 为 null(不输出依赖 key 的计数)。
5. **#5(R20-6.7,D4、D8)**:`armed` 头部读取 2000 个文件,按 mtime 降序取最近的,超出部分计入 `unknown_sessions`(D4)。「超限不报错退出」只适用于读取类上限;暂存扫描超限(5000 个 run / 5000 个 promote)是安全阻断,抛 `staging_too_large`(B3c-8 的延伸,与 B3c-8 同一口径:先于任何标记或清理)。cursor 淘汰顺序为 epoch → mtime → ref(D8)。
6. **#6(R20-6.8,D6)**:检查点中的「每处理 1000 行」改为 base-reader 的行级钩子,含预扫,按实际读取字节记账。
7. **#7(B2 baseline 例外,D10)**:确认后第一次成功 L0 可把 `baseline_pending` 从 true 改为 false。这是 B2「`confirm` 单独不合规时原样透传」规则的唯一例外;`confirm` 无效时仍原样透传。
8. **#8(R20-7.2,D5)**:盐读取统一为共同只读原语:普通文件、`nlink == 1`、权限 ≤ 0600、≤ 4KiB、格式合法;空文件只在 `loadSalt` 里有限等待。`loadSalt`、规划侧、counts 服务共用这一原语。因此 `loadSalt` 变严(拒绝硬链接),手动 `signals collect` 也受影响。
9. **#9(A1 空盐残余,D15)**:盐首建崩溃留下空文件时,持锁、空普通文件、mtime 已满 10 秒才可删除重建。
10. **#10(R20-3.5.5,D11)**:`--rebuild-index` 旧索引有效时合并:可信旧条目保留,新观测更新。头部读取上限 `RSI_REBUILD_MAX_FILES = 10000`,按 mtime 降序。如实承诺:「只重建最近 10000 个会话文件对应的项目,其余信号仍记 U」;超出报 `RSI_LIMIT_FILES` 和剩余数。
11. **#11(新增残余,R20-7.5)**:`sig_id` 依赖事件序号。reader 改动使事件编号整体偏移,会让重读产生重复信号。每次改 reader 都要跑「同一夹具新旧版本 `sig_id` 集合相同」的回归。

**已定决定(记录)**:

- D3、D4、D6–D16 均按推荐。
- D13:`recomputeCounts` 不返回 clusters,提交侧每次重算。
- D12:rebuild 的 cwd 一律按头部规则(与 #2 同一口径)。

### B4 订正(补)(B4a / B4b / B4c1 / B4c2 实装后并入;编号按组计,条款处以「B4a-1」形式引用;与上文 B4 订正 #n 并存,不改写旧文字)

**用户已确认的决定(已定决定)**:

- 三个残余口径全部接受:`evidence_by_key` 取去重会话数;[A1] 在 state 写完之后 abort 时 `state.last_tick.outcome` 可能陈旧;`snapshot.json.tmp` 只在进入时与 rename 前复核。
- D7 升级路径接受:索引丢失但 cursor 仍在时 tick 不重建索引,只能靠 `rsi projects --rebuild-index --write`;列举不完整且旧索引无效时重建不写;卡住时 `status` 要报出原因与下一步命令(B5 实现)。
- 不可读会话根(EACCES 等)保持现状:`not_evaluated` + reason=`root_not_dir`(reason 枚举无「不可读」,fail-closed 方向正确,文案不精确),写进订正。

**B4a(armed 列举、盐读取与头部解析)**

1. **B4a-1(R20-7.2)**:盐统一为只读原语 `readSaltFile`(`loadSalt`、规划侧、`saltFpOf` 三处共用):普通文件、`O_NOFOLLOW`、`nlink==1`、属主为当前用户、权限不宽于 0600、≤4096 字节、内容为 64 位小写十六进制 + 至多一个末尾 LF;违规一律抛 `SaltError`,**不自动重生成盐**。与旧 `loadSalt` 的差异:旧实现 `.trim()`(首尾空白被接受),不查硬链接/属主,权限只禁 `0o077` 位;新实现全部收紧(含 CRLF、BOM、大写、63/65 位、可执行位都拒绝)。空文件只在 `loadSalt` 内有限等待。手动 `signals collect` 同受影响;失败发生在任何写入之前。
2. **B4a-2(R20-1.4 / R20-6.7)**:列举深度:claude 与 pi 为 1(与 readers 的 walkFiles 一致),codex 为 8(方案/契约旧写 claude 8,订正);深度以下条目不计入 50000 目录项上限。
3. **B4a-3(R20-1.4)**:codex 首行带 `payload.source.subagent` 的文件记 `notASession`,armed 计为未知;armed 计数:列举后消失或变为不安全的文件计未知会话;被 2000 上限截掉的计未知(仅覆盖已列出候选,列举不完整时不是总数);cwd 在 `.state` 内的自身会话既不是项目也不是未知。
4. **B4a-4(R20-1.4)**:reader 与 armed 的差异都在「多计未知」方向:codex `turn_context` cwd、pi 空白首行、末行无 LF。
5. **B4a-5(R20-3.3.2 / R20-3.5.4)**:`ArmedListing.complete?`(缺省视为 true):扫描不完整(根/目录不可读、候选 lstat 失败、条目上限、根 identity 变化、**初始不存在的根在扫描期间变成链接/文件/不可访问**)时为 false;`rsi projects` 输出固定行 `armed_list=incomplete`(JSON 为 `complete:false`),不含路径;B4c2 在 `complete===false` 时不得持久化 `state.armed_listing`。
6. **B4a-6(R20-1.4 / R20-3.4.2)**:`L0Deps.piDirSet`:armed 与 status 的 pi 覆盖判定同一来源(命令的 env);`PI_CODING_AGENT_DIR` 已定义(含空串)或 `KIT_RSI_PI_DIR_SET=1` 视为已设;status 现在也认 `KIT_RSI_PI_DIR_SET=1`。
7. **B4a-7(R20-6.7)**:资源残余:单个目录的 readdir 仍整层载入内存并排序,目录项上限(50000)约束处理数量而非物理列举量;病态单目录的内存占用不在上限保证之内(进入子目录前先检查剩余预算)。
8. **B4a-8(R20-1.4 / R20-3.5.5)**:`parseHead('pi')`(armed 与 rebuild 在用)只看第 0 行;而读阶段(B4b)的 pi 预判已与 `PiReader.isClearlyNotPiSession` 同口径(首个非空白行);两者仍有差异,方向是 armed/rebuild 多计未知,登记为残余。

**B4b(读阶段、cursor 与指纹)**

1. **B4b-1(R20-6.8 / R20-6.7)**:行级钩子取代「每 1000 行」措辞(R20-6.8 / D6):预扫与正文合并计量,每 1000 行或每 8MiB 触发一次,读结束再报一次累计;字节数是下界近似(行的 UTF-8 字节数 + 1 个换行;CRLF 的 `\r` 不计;超过 `MAX_LINE_BYTES` 的行按 `MAX_LINE_BYTES` 计)。`bytes_read` 与 `RSI_MAX_BYTES_PER_TICK` 按 reader 物理读取累计:预扫与正文各读一遍都计入,单文件最多可计到其大小的约 2 倍;pi 头部预判的读取也计入。单文件按 `lstat` 大小 > 512MiB 在读前判 `too_large`,读中再按累计字节判一次。
2. **B4b-2(R20-6.9)**:cursor(R20-6.9):淘汰顺序 epoch 升序 → `mtime_ms` 升序 → `session_ref` 字节序(契约旧写「最久未见」,订正);`done` 状态不回退,新文件走增量;已完成状态下时钟回拨、距 `last_completed_at` 满 7 天、缺 `last_completed_at` 都重开 epoch;`read_error`/`too_large`/`excluded` 等状态都盖当前 epoch;列举不完整时 `done` 永远到不了且不剪除条目(残余:50000 之后的会话读不到,`status` 的 `done` 一直为 false);读阶段 verdict 不是 continue(abort/time_limit)时不剪除。
3. **B4b-3(R20-6.5)**:`ok_partial`(R20-6.5):命中任一 `RSI_LIMIT_*`(含 `RSI_LIMIT_ENTRIES`、`RSI_LIMIT_DEPTH`);只命中 `RSI_FILE_TOO_LARGE` 仍为 `ok`,该文件 cursor 记 `too_large`。
4. **B4b-4(R20-6.9)**:指纹(R20-6.9):`sha256(canonicalJson({kitVersion, policy, overlayRedactionDigest, saltFp}))`,kitVersion 为完整 `KIT_VERSION`(D9:每次升级重扫一轮;`KIT_VERSION` 是手写常量,reader/脱敏规则改了而未升版本时指纹不变——已知风险,靠「每次改 reader 跑同夹具新旧版本 sig_id 集合相同」回归兜底);overlay 脱敏字段摘要取 `sensitive_words` 与 `internal_domains` 排序去重后的 canonical JSON 的 sha256;盐缺失/不可用或 overlay 不可用时 `fingerprint_match` 报 `null`。
5. **B4b-5(R21-1.7)**:完整性(R21-1.7):读阶段只在内存给出 `complete`,cursor 不加状态;`<malformed>`、`<line-too-deep>`、`<line-too-large>` 与 `oversized_lines > 0` 都算不完整。
6. **B4b-6(R20-6.9)**:excluded 文件的 cursor 条目 `project_key` 记 `null`(排除策略不回报被排除项目的根)。
7. **B4b-7(R20-6.8)**:检查点:收紧排除经运行绑定的 `policyFp` 变化触发 `skipped_binding_changed`(经真实配置变更路径的测试证明可达);放宽排除与 agents 增加使确认失效(armed)→ 同样触发;agents 减少、重新确认(`confirmed_at` 变)也触发;state.json 过不了 schema(`stateInvalid`)归 `skipped_collect_blocked`,不归 binding_changed。

**B4c1(计数、索引与 rebuild 规划)**

1. **B4c1-1(R20-3.3.3 / R20-4.5)**:`signals_by_day` 窗口:`now` 所在 UTC 日及前 7 日共 8 个日(先归一到 UTC 再取日);窗口外(含未来日)只计入 `signals_total`,故 `sum(by_day) <= signals_total`;读侧 N 取近 7 日。
2. **B4c1-2(R20-4.5 / R20-4.6)**:`per_key` 不做排除或索引过滤(排除立即生效由读侧现算,R20-4.6;`config` 不参与重算);非 `p_` 形状的键其信号并入 `unknown_keys_signals`,其会话行忽略;`unknown_keys_signals` 与读侧 U 的边界:前者只含非法形状键(这类键不进 `per_key`),读侧把它与索引外键的信号相加,不会重复计数。
3. **B4c1-3(R20-4.7)**:`staged[].tainted` 每次按 `.state/reflect/<run_id>/TAINTED` 是否存在重算;对象存在或无法确认按在场算;父目录链是链接报 `state_dir_unsafe`;`reflect/` 目录每次重算只核对一次并缓存(元数据读次数上限约 2×5000+1)。
4. **B4c1-4(R20-5.6)**:信号库完整性:单个月文件内重复 `sig_id` 与重复 `session_ref`(按 agent 目录)一律 `signal_store_corrupt`;跨月文件的同一 `sig_id` 不判重(事件无时间戳时 `ts` 回退到文件 mtime,会话增长后可能换月,写入方 `writeSignals` 同范围去重),`signals_total` 可能多计一次。
5. **B4c1-5(R20-4.2)**:索引更新:同 key 同 path 且 `(dev, ino)` 一致才刷新 `last_seen`,不一致整条根不动(只有 `--rebuild-index` 重新认定);同 key 不同 path 追加为新根;超过 8 条保留 first_seen 最早 + last_seen 最近 7 条(漂移根不特殊处理,按 first_seen/last_seen 正常收敛,因其冻结、`last_seen` 不刷新而最先被砍;不改变读侧对「最近根」的判定);新 key 满 10000 后不入索引;并列时最早取数组靠前、其余取靠后;`prev.salt_fp` 与真实盐不符是调用方违约(抛 `RangeError`)。`updateIndex.full`(本次有 key 被丢)与 status 的 `index_full`(当前已满)语义不同,不要混用。
6. **B4c1-6(R20-3.5.5)**:rebuild 规划:旧索引有效 = `readVerified` 读到 + 过 schema + 盐指纹相符;有效则合并保留旧条目(含手动 allow 采来的 key),新 key 的 `first_indexed_generation` = 旧 generation + 1,无效则从空建、条目为 0;重建重新认定漂移的 `(dev, ino)`;被排除项目的根也进索引;重建不读 `counts.json`;`RebuildPlan.index.generation` 是旧值或 0,提交侧写入时 +1;`complete` 含义同 `listArmed`,`complete===false` 且旧索引无效时不得 `--write`;盐 absent/empty 抛 `RebuildNoSaltError`(命令层映射为 `not_confirmed` 退 4),盐非法抛 `SaltError`;头部读取上限 `RSI_REBUILD_MAX_FILES = 10000`、mtime 降序,如实承诺「只重建最近 10000 个会话文件对应的项目,其余信号仍记 U」,`remainingFiles` 靠二次列举,是下界仅供参考;`RSI_LIMIT_ENTRIES` 与 `RSI_LIMIT_FILES` 同时命中时 `unknownSessions` 会偏高。
7. **B4c1-7(R20-4.7)**:跨块约束:B4c2/B5 用 `stagedTainted` 覆盖 `staged[].tainted` 时只能写 `TAINTED` 文件的事实,不得掺入「证据属 X」的推导。

**B4c2(提交、中止与盐回收)**

1. **B4c2-1(R20-6.9)**:R20-6.9 提交与中止:顺序为信号库 → 会话计数 → R 重算 → 索引 → counts → state → cursor → `commitUnderLock`(日志 + 快照清单);[A0](读阶段或 C1 前中止)验收口径是 signals/sessions/projects/cursor 四类数据文件字节不变,盐首建与 taint 可能已发生;[A1](C1 之后中止)跳过 C2/C3/C6、仍做 R/C4/C5/C7,cursor 不推进;墙钟到期不阻断已经开始的有序提交(commit 阶段不返回 time_limit);每次提交都从磁盘重算 counts 的三段。
2. **B4c2-2(R20-6.5 / R20-6.9)**:`CommitL0Result.summary.outcome` 是真实 outcome;`state.last_tick.outcome` 在 state 已写完(#5)之后才 abort 时可能陈旧(用户已确认接受),熔断以结果与日志为准;[A0] 的 `signals_new`/`sessions_new` 一律为 0(不是 null);每次提交都全量载入会话计数库(O(库) 内存/时间,有意:库带病要在写信号之前 fail-closed)。
3. **B4c2-3(R20-4.5)**:R20-4.5:`clusters[].evidence_by_key[k]` = 该聚类证据里属于 key `k` 的去重会话数(非法形状的 key 记 `?`,读侧按 U 处理);读侧累加与 `cluster_min` 比较成立(一个会话只属于一个 project_key);`recomputeClusters` 的 slice 是上限不是过滤。
4. **B4c2-4(R20-4.2a)**:R20-4.2a/D10:确认后第一次成功 L0 才 ack `baseline_pending`:成功(含 `ok_partial`)且本次写了索引;中止或索引不可写都不 ack;confirm 记录由磁盘决定。
5. **B4c2-5(R20-7.2)**:D15 空盐回收:持锁、空普通文件、mtime 已满 10 秒才删除重建,删除前在同一个写点再确认一次仍是空普通文件且 mtime 仍满 10 秒;不足 10 秒报 `salt_invalid`;剩余窗口只是 lstat 与 remove 两个系统调用之间(同 UID、同锁下并发建盐,登记为残余)。
6. **B4c2-6(R20-3.1.4)**:`L0Plan.salt` 的 `'none'`(盐不存在或为空,用临时盐)映射 `--json` 的 `"ephemeral"`,`'persisted'` 映射 `"persisted"`,映射由 B5 做;`planL0` 的 `signals_new`/`sessions_new` 为 null,`projects`/`unknown_signals`/`fingerprint_match` 为 null(D14)。
7. **B4c2-7(R20-5.6)**:残余:`commitSnapshot` 内 `snapshot.json.tmp` 的 remove/写入只在进入时与 rename 前复核,失锁窗口内留下的 tmp 不在清单白名单内、内容(文件名 + sha256)不泄漏、下一次 recover 首行删除;`signals collect` 路径尚未接 `beforeWrite`/`rsi/lock`(A1 遗留,B5 接线);B5 接线前 `commitL0` 自己兜底一次 `needs_rebuild → recoverUnderLock`(幂等)。

**B5(真实写入口集成:B5-0 冻结、B5g、B5a、B5b、B5c、B5d、B5e 验收收口)**

范围:把 rsi 的全部**前台写入口**接上真实服务层——`rsi tick --write`、`rsi confirm`、`rsi status --ack`、`rsi purge --write`、`rsi projects --rebuild-index [--write]`、手动 `signals collect`(非 `--dry`)的 rsi 锁、`reflect` / `judge` 的锁内 recover / taint / `counts.staged`、`judge` / `promote --run` 的隐私闸与即时闸。worker、poke、hint 属 A3,**本节不宣称已验收**(包括 worker × 各命令的并发组合、R20-1.2a 真实 `dist/cli.js` 子进程四组合、熔断的半开与可重试计数)。整个 B5 是一个发布单元,发布冻结(`RELEASE_FREEZE`)在验收后经用户同意单独解除。下列条目同一条款可能被多个块订正,条目号形如 `B5<块>-<n>`,正文被订正的条款处以「(订正见 §20.14 B5 订正 …)」回链。

**B5-0(冻结:分发器、枚举、桩登记、发布冻结)**

1. **B5-0-1(R20-3.0)**:`RSI_NOT_RUN` 加 `binding_changed`(拍板 Q-B):tick 的检查点判 `skipped_binding_changed`(运行绑定在读阶段 / 提交前变了:repo、`policy_fp`、`agents` 或状态变成 confirmed)时报 `RSI_NOT_RUN reason=binding_changed`,退出 4;状态与日志已提交、stdout 为空。该码已并入 §20.3 稳定码总表,`test/contracts/rsi-pending-doc.ts` 的两个例外清单(`PENDING_DOC`、`PENDING_NOTE_UNWRITTEN`)在同一次提交里清空。
2. **B5-0-2(R20-3.8.4)**:`RsiPurgeJournal` 改判别联合:purge 形态(`mode` 缺省即 `purge`,老文件合法)| salvage 形态(`mode: 'salvage'`,`phase` ∈ `planned` / `tainted` / `done`,`keys` 恒空,`taint_targets` 为全部 run / promote)。其它形态一律不合规。老版本 kit 读到 salvage journal 过不了 strict schema,判 invalid——fail-closed 的安全一侧。
3. **B5-0-3(R20-3.4.2)**:`rsi status` 的 `warnings` 取值集中登记为 `RSI_STATUS_WARNINGS`,新增 `index_rebuild_required`(拍板 Q-C),文本行 `next=rebuild_index`(`RSI_STATUS_NEXT_REBUILD`)。接线见 B5a-9。
4. **B5-0-4(分发器)**:`status` 带精确 token `--ack` → `src/rsi/status-ack.ts`;`projects` **同时**带 `--rebuild-index` 与 `--write` → `src/rsi/projects-rebuild.ts`;路由是纯函数,只看 token 在不在,参数合法性归目标入口的 `parseFlags`。原因:`status.ts` / `projects.ts` 属只读 import 闭包(`readonly-zero-write.test.ts` 的 `READONLY_ENTRIES`),写入口必须在闭包之外。桩阶段这两条路径对 `--ack --x`、`--rebuild-index --write --json|--paths` 曾退 64(此前 2),B5a 实装后恢复 2。`REAL_ENTRY_CANDIDATES`(零网络闭包闸)含这两个新入口。
5. **B5-0-5(B3a-5 桩例外的收口)**:桩码 `RSI_NOT_IMPLEMENTED` 在子命令实装后的出现位置由 `test/rsi/stub-codes.test.ts` 登记并**双向**核对(多一处少一处都红)。B5 各块实装时逐行删除:tick / `status --ack` / `projects --rebuild-index`(B5a)、confirm(B5b)、purge(B5c);**保留**:`poke` / `hint`(A3)与分发器里 P1 预留子命令(变量调用,不是字面量)。因此「子命令实装后不再出现」对 B3-0 接口冻结段的例外在 B5 之后收窄为 A3 与 P1 预留。
6. **B5-0-6(发布冻结)**:`RELEASE_FREEZE`、`scripts/check-publish.mjs` 的 `PUBLISH_FROZEN`(先于一切检查;`--freeze-only` 与 `--tag` 互斥)、`release.yml` 发布前的独立步骤(`-e || -L`)、`package.json` 的 `prepublishOnly`、`ci.yml` 的版本锁(`scripts/check-freeze-version.mjs`)。残余:`npm publish --ignore-scripts` 在本地可绕过 `prepublishOnly`;版本锁不防发布 `0.1.0` 本身。解除 = 删 `RELEASE_FREEZE` 与 `publish-freeze.test.ts` 的 freeze-era 断言,需用户同意。

**B5g(judge / promote 的隐私闸、即时闸、promote 锁、state-out)**

1. **B5g-1(R20-4.8 / §20.9 第 11 条)**:`judge`(干跑与真跑)与 `promote --run` 在命令入口、**读暂存区、构造后端、拿锁之前**先过 `privacyCheck`(`loadRsiConfig({ env })`;判定之前零副作用):`legacyAllowed`(没有 `[rsi]` / 未启用)→ 走现有代码,逐字节不变;`deny`(`cfg_*` / `repo_invalid` / `overlay_invalid` / `exclude_invalid`)→ 退出 3 `RSI_FAIL_CLOSED reason=<原因>`,`cfg_*` 绝不当 legacy;`enforce` → 过即时闸。即时闸内部另读 `io.hostEnv.HOME` 下的配置,B5g 把它钉到与 `privacyCheck` 同一个 `home`(配置来源一致性用例两个方向各一条,正向前提是两份配置单独使用时结论不同)。
2. **B5g-2(R20-4.8)**:judge 的三个回调(`beforeExternalCall` / `beforePersist` / `beforeOutput`)用**包装器**实现,不改 `src/judge/run.ts`:`beforeExternalCall` 包在 `guardBackend` 外层(每次 `complete` 之前),`beforePersist` 包 `StoreFs`(每个写操作之前),`beforeOutput` 在 `partial()` 与最终输出之前;任一回调非 allow → `GateStop`:不外发、不落盘、不打印部分结果,按 `gateExitOf` 的码与已有结果 `combineExitCodes`。**已经写下的 judge 记录不撤销**(与 B3b-4 的失锁语义相同)。失锁与闸停同时发生时,失锁(退 3 `lock_lost`)不被闸的 1 压掉。独立状态树(D1 判独立,`lockGate = off`)下 judge / promote **照样 enforce**:读不到 rsi 的索引 → U → 拒绝(拍板 Q-M)。
3. **B5g-3(§20.9 第 11 条)**:`promote --run --write` 的顺序:`privacyCheck` → `withRsiLockIfGated`(拿不到 → 退出 4 `PROMOTE_NOT_RUN reason=locked`;`refuse` → 3)→ 锁内 `resumeTaint`(**不 recover**:promote 不写受快照清单管辖的文件)→ 即时闸 #1 → `planAdoption` → 即时闸 #2 → `writeOut`(每个写操作之前 `assertHeld`)。干跑:`privacyCheck` → 即时闸 → `planAdoption` → 输出前再过闸。`writeStateOut` 新增可选 `beforeWrite`(`put()` 的四步与外层 tmp 处理 / `rename` 之前各调一次;`retire` 不传,行为逐字节不变)。
4. **B5g-4(§20.9 第 21 条)**:`.state/promote/<id>/TAINTED` 在场 → 退出 1 `RSI_RUN_TAINTED reason=<r> run_id=<id>`,零写入;这个检查在 `writeStateOut` 的「已存在」比较**之前**,**不论闸门结果都做**(没有 rsi 的用户没有 TAINTED 目录,行为不变)。原来会报 `PROMOTE_RUN_EXISTS` 退 3 的情形因此**改为退 1**。`promote --rule`(L4 晋升)不读暂存区,不在本订正范围。

**B5a(共享服务、tick、status --ack、rebuild-index、status 卡住提示)**

1. **B5a-1(R20-3.1.1 / 3.1.2 / 3.1.3 / 3.1.4)**:
   - 干跑:`readRsiState`(快照协议;busy → 4 `RSI_SNAPSHOT_BUSY`、`state.json` 整份不合规 → 3 `state_invalid`)→ stopped / `collect_blocked` 退 4 → `planL0`;`SaltError` → 3 `salt_invalid`;`L0Plan.salt` 的 `none` 输出 `"ephemeral"`。零写入由进程内写审计 + 目录树 + 子进程空写入根三层证明(B5e)。
   - `--json` 键集合**没有 `outcome`**:`mode`(`dry|write`)、`state`(`armed|confirmed`,取运行前状态)、`reason`、`salt`(`persisted|ephemeral`,取运行后磁盘现状)、`files_planned`、`files_read`、`bytes_read`、`signals_new`、`sessions_new`、`projects`、`unknown_signals`、`skipped`、`limits_hit`、`cursor`、`duration_ms`。`reason` 在**有输出的路径上恒为 `null`**:检查点中止(`stopped` / `skipped_collect_blocked` / `skipped_binding_changed`)在状态与日志提交完后退 4,stderr `RSI_NOT_RUN reason=stopped|collect_blocked|binding_changed`,**stdout 为空**。文本模式同键 `key=value`。
   - `--write` 锁内顺序:`observeRsi` 复检(D2;判据顺序 off → `state_invalid`(3)→ stopped → `collect_blocked`)→ `recoverUnderLock` → (confirmed 且 purge journal 在场:`resumePurgeUnderLock`,见 B5c-8)→ `resumeTaintWith` → confirmed:`runL0UnderLock`;armed:`taintNewlyExcludedWith` + 只校正 `counts.staged[].tainted`(counts 在且盐相符;**只覆盖 counts 已有的 staged 项**,与 B4 [A0] 同口径)+ `runArmedUnderLock`。锁前另有一次只读早拒(同一判据),不作授权依据。armed 下 `tick --write` 也 taint(与 B4 订正「armed 不写 counts」的关系:只校正 `staged[].tainted`,不写其它段)。
   - **不预写 attempt**(拍板 Q-K):残留的 attempt 被走完的 outcome 清为 `null`;熔断不拦 tick,成功清熔断(safety / retryable 都清),skip 类 outcome 不动熔断与连续失败计数;抛错路径不调 mutator(安全阻断的熔断由 A3 的 worker 记)。`last_tick.code`:成功 `null`,其余取 outcome 名。
   - armed 检查点是专用实现(B4 的 `createCheckpoint` 在 armed 下 `current === null`,恒判 `binding_changed`):STOP → `stopped`;off / block / `stateInvalid` → `skipped_collect_blocked`;状态变 confirmed 或 repo / `policy_fp` / `agents` 变化 → `skipped_binding_changed`;首次 armed 与失效后 armed 一视同仁;`where === 'commit'` 不返回 `time_limit`。`tickStateMutator` 是读-改-写,必须展开 `prev`(含 `confirm` / `projects_ack_generation` / `armed_listing`),调用方另包一层 `carryConfirm`。half_open 不设名额字段,两个前台 tick 的并发由 `rsi/lock` 保证只有一个执行,另一个退 4 `locked`(R20-6.6)。
2. **B5a-2(R20-3.4.3)**:`--ack`:`parseFlags(['--json','--ack'])` → TTY(stdin 与 stdout,否则 2 `not_tty`)→ off → 4 → 拿锁 → `observeRsi` 复检 → 直读索引:缺失 → **退 0 `ack noop index=absent`**(recover 之前返回,除锁文件外零写入;不跑 `resumeTaint`),损坏 / 盐不符 / 盐缺失 → 3 `index_invalid` → `recoverUnderLock` → `resumeTaintWith` → `projects_ack_generation = 索引 generation`(经 `carryConfirm`)→ 日志 `{trigger:'status', action:'acked', code:'ok'}`。**不碰 `baseline_pending`**(只由 L0 的 `ackBaseline` 翻转)。`--json`(契约缺口):`{"ack":"ok","generation":n}` / `{"ack":"noop","index":"absent"}`。
3. **B5a-3(R20-3.5.5,干跑)**:盐缺失 → 4 `not_confirmed`;盐违规 → 3 `salt_invalid`;键集合 `entries`、`kept_from_old`、`observed`、`newly_attributable_signals`(新索引里「旧索引无效或旧索引没有」的 key 在 counts 里的信号合计;counts 缺失 / 盐不符 / 损坏记 `null`,不阻断)、`unknown_sessions`、`remaining_files`、`limits_hit`、`complete`、`write_verdict`(`ok|listing_incomplete_no_valid_index`)。干跑不拿锁,结果非权威。
4. **B5a-4(R20-3.5.5,`--write`)**:锁前早拒 off(4)/ 盐缺失(4 `not_confirmed`)/ 盐违规(3)/ journal(`purge_incomplete` 或 `journal_invalid`);锁内 `observeRsi` → `recoverUnderLock` → `assertNoPurgeInProgress` → `resumeTaintWith` → `planRebuildForWrite`;`verdict.write === false`(列举不完整且旧索引无效,拍板 Q-G)→ 3 `index_invalid`、stdout 一行 `complete=false`、不写索引 / counts / 清单(`recover` 与 `resumeTaint` 已可能写过:锁内豁免);**新 generation = max(旧索引 generation, `projects_ack_generation`) + 1**,旧索引有效时把 plan 里 `first_indexed_generation === 旧 generation + 1` 的新 key 改记新 generation;旧索引无效时重建条目一律记 0。顺序:索引 → `taintNewlyExcludedWith`(**索引落盘之后**,新认出的 X 才会被 taint)→ 四段 counts → 日志 `{trigger:'rebuild', action:'rebuilt', code:'ok', counts:{entries, kept, observed, remaining_files}}` → 清单。`--paths` → 2 `mode_conflict`。
5. **B5a-5(R20-4.2 / R20-5.6)**:三套 `generation`(索引 / counts / 快照清单)各自单调,互不比对;「新增项目」只比较 `first_indexed_generation` 与 `projects_ack_generation`;重建后索引 generation 可跳号。
6. **B5a-6(D2 豁免范围)**:锁后拒绝(复检判拒)时,写审计里除锁文件的 `createExclusive` / `remove` 外,还有对 `.state/` 与 `.state/rsi/` 的 `mkdirp`——目录已存在时也会记一次审计(`acquireRsiLock` → `rsiDir()` 无条件调用 `mkdirp`)。判据:非 `mkdirp` 的写调用恰好是锁文件的 `createExclusive` + `remove`,`mkdirp` 只落在这两个目录。
7. **B5a-7(判据先后)**:锁内:`observeRsi`(off → 4;`state.json` 整份不合规 → 3 `state_invalid`)→ 命令拒绝(stopped / `collect_blocked` / noop / `index_invalid` / 盐缺失 / STALE / NOT_EXCLUDED)→ `inspectSnapshot`(`snapshot_invalid` / `cursor_invalid` / `counts_invalid` / `signal_store_corrupt` / `state_dir_unsafe`)。**拒绝先于快照检查**。
8. **B5a-8(残余)**:① `recoverSnapshot` 内部的写不经 `beforeWrite` 钩子(只有 `before:recover` 一个钩子点),失锁 k 遍历覆盖不到它内部各步;② tick armed 的 `staged[].tainted` 校正只覆盖 counts 已有项;③ ack 在索引缺失时 noop,不推进 `resumeTaint`;④ rebuild 的 Q-G 拒绝发生在 `resumeTaint` 之后(taint 续做幂等、只会更严,不回滚);⑤ `l0/commit.ts` 在索引与 cursor 都缺失时从 generation 1 起写,而 `projects_ack_generation` 可能已很大——新项目排不到 ack 之后,需 `status --ack` 或 rebuild 才纠正(同类缺陷,**未改**)。
9. **B5a-9(R20-3.4 / D7)**:盐有效且(索引缺失而 cursor `ok`,或索引损坏,或索引盐指纹与真盐不符)→ `warnings` 含 `index_rebuild_required`,文本末尾追加 `next=rebuild_index`;读盐失败(缺失 / 违规)一律不出告警、不抛,不改变 status 退出行为。`status.ts` 不再有 `--ack` 桩分支(未知 `--ack` 直接调 `runStatus` 是 2 `unknown_arg`)。
10. **B5a-10(config-source 残余)**:`immediateGate` / `taintNewlyExcluded` 读 `loadRsiConfig({ home: io.hostEnv.HOME })`,`openRsiIo` 与 `withRsiLock` 读 `{ env }`,两套配置来源并存。「排除项」与「状态目录 / HOME」两个维度各有用例(各自双向),均通过,**尚未统一成单一来源**,残余登记。

**B5b(rsi confirm)**

1. **B5b-1(R20-3.6.1 / 3.6.3)**:`rsi confirm` 的锁前读**不走快照协议**,改用 `observeRsi` 直读;故 confirm 不报 `RSI_SNAPSHOT_BUSY`(未完成的提交由锁内 `recoverUnderLock` 处理)。理由:「`state.json` 已写、`commit` 之前」崩溃后,stopped 下无其它写入方能 recover,重跑会被 busy 卡死。
2. **B5b-2**:每个观测点判定序固定:off → 4;`state.json` 不合规 → 3 `state_invalid`;已 confirmed → 0 `confirm already`(各点一致,含锁前);`collect_blocked` → 3 `RSI_FAIL_CLOSED reason=overlay_invalid|exclude_invalid`(拍板 Q-H);STOP 无法确认身份(`sha256: null`:非普通文件 / 过大 / 读失败 / `lstat` 失败)→ 3 `state_dir_unsafe`;最后才比展示指纹 → 1 `RSI_CONFIRM_STALE`。等待输入期间配置变 off → 退 4 `RSI_NOT_RUN reason=off`(零写入),**取代**方案「状态不再是 armed / stopped → 1 STALE」的文字。
3. **B5b-3(R20-3.6.2)**:展示指纹含 STOP 身份(在场、`dev`、`ino`、`size`、`mtime`、`ctime`、内容 `sha256`);展示后新出现或被替换的 STOP 判 STALE(比契约更严)。拍板 Q-I:`ArmedListing.complete === false` 时仍允许 confirm,输出固定行 `armed_list=incomplete` 与提示;清单与汇总行与 `rsi projects` 首次 armed 逐字节相同,之后是 3 行固定说明与提示符;输出整份过泄漏闸(`output_leak` → 3,不读输入)。
4. **B5b-4(写入顺序)**:锁内复检 → recover → `resumeTaint` → `taintNewlyExcluded`(有改动则 `refreshStaged`)→ state(新 confirm,`baseline_pending: true`,清熔断与 `armed_listing`,其余字段原值)→ commit(日志 `confirmed`)→ **最后**删 STOP。confirm 不经 `carryConfirm`。崩溃在 commit 与删 STOP 之间时仍是 stopped,重跑 confirm 指纹相同,写新记录并删 STOP。
5. **B5b-5(`stop=kept` 当前行为,**只记录现状,不改**)**:删 STOP 需身份核对:复检时在场且删除前重新观测的身份与复检时逐项相同才删;复检时不在场而现在在场、或身份不同 → 保留,stdout `confirm recorded` + `stop=kept`,**退 4 `RSI_NOT_RUN reason=stopped`**(记录已写入并提交,状态 stopped,重跑 confirm)。这是**例外:退 4 但记录已写入**——脚本不得把「退 4 = 什么都没写」当真。opus 咨询曾建议专用码 `RSI_CONFIRM_STOP_KEPT`(需改冻结枚举),**待主代理另问用户**,本订正不改。STOP 为硬链接 / 非本人属主 / 非普通文件 → 3 `state_dir_unsafe`。观测与 remove 之间的窗口为残余。
6. **B5b-6**:其它退出码:非 TTY / 未知参数 / `root_mismatch` → 2;off → 4;持锁 → 4 `locked`;DECLINED(非 `yes`、EOF)→ 1 `RSI_CONFIRM_DECLINED`,零写入;`yes` 只去行尾 `\r`,精确匹配。STOP 在观测之后恰好被删(`lstat` ENOENT):锁前按 absent 重观测(至多 3 次,仍不稳定 → 3 `state_dir_unsafe`);commit 之后删除前再次 `lstat` ENOENT 视为无需删除 → 0 `confirm ok`。
7. **B5b-7(残余)**:复检(obs3)到 state 写入之间(recover / taint / `refreshStaged`)无再复检——记录绑定 obs3 的身份,之后被改的配置由下次 L0 的 `confirmInvalidReason` 使其失效;taint 先于 state,confirm 中途失败时暂存摘录已被清空(隐私安全侧);展示指纹不覆盖 `state_dir` 指向(写入目标在 `openRsiIo` 时已固定,四点复检同一 `io`);STOP 形状的 `lstat` 与 `observeStop` 之间有窗口,删除处再核 `dev` / `ino` / `size` 兜底,最坏多拒;同一秒内用同样内容重建 STOP 按「同一个停止意图」对待。

**B5c(purge、store-rewrite、tick 的 journal 续做)**

1. **B5c-1(R20-3.8.1 ~ 3.8.2)**:参数:`--project <绝对路径>` | `--excluded` | `--resume` 恰好一个(0 或多个 → 2 `mode_conflict`);`--project` 值缺失 / 非绝对 / 含 NUL → 2 `bad_path`;重复 / 未知 → 2 `unknown_arg`。`--write` 非 TTY → 2 `not_tty`(先于任何读,含配置),只要求 TTY、**不要求输入 yes**。
2. **B5c-2(顺序)**:`openRsiIo`(off → 4)→ 盐(缺失 / 空 → 4 `not_confirmed`;违规 → 3 `salt_invalid`)→ journal 预检:新 purge 遇任何 journal(合规 / invalid / unreadable)→ 3 `purge_incomplete`(拍板 Q-J,必须先 `--resume`);`--resume` 无 journal → 4 `no_journal`,unreadable → 3 `purge_incomplete` → 干跑零写入 / `--write` 拿锁。锁内:`observeRsi` 复检 → journal 复检 → 「未排除」复检(1 `RSI_PURGE_NOT_EXCLUDED`,此时除锁文件外零写入)→ `recoverUnderLock` → `resumeTaint`(journal invalid 时跳过)→ 锁内权威重算 K 与待 taint 目标 → 阶段机。K 为空 → 0、全 0 计数、`done=false`、零写入。armed / confirmed / stopped 均可;purge 不删 STOP、不写 `state.json`。
3. **B5c-3(R20-3.8.4)**:阶段机 `planned → tainted → signals_rewritten → indexed → done`,每阶段幂等;月文件只用临时文件 + rename 重写、**永不删除**(全删光 = 0 字节空文件);`indexed` 阶段:cursor 删 K 条目 → 索引删 K 条目(generation + 1;索引缺失 / 无效不动)→ counts 四段全量重算。`done` 阶段续做只 commit + 删 journal,不重写月文件。`.state/rsi/digests/` 在场 → 3 `internal`(P0 无清理实现)。overlay 不合规 → 在写 journal 之前 3 `overlay_invalid`。journal 建立后失败:报底层稳定码,journal 保留。
4. **B5c-4(salvage,拍板 Q-A)**:`--resume --write` 遇 invalid journal → 先 `listStaging`(promote、run;> 5000 → 3 `staging_too_large`,先于 recover 与一切写)→ 原子替换成 `mode:'salvage'` journal(全部暂存目录)→ taint(+ `resumeTaint`)→ journal `tainted` → `refreshStaged` + commit(日志 `purged/journal_salvaged`)→ journal `done` → 删。信号库、会话计数、cursor、索引一个字节不动;stdout 固定「未删除任何信号;请重新运行 rsi purge --excluded --write」。unreadable 仍 3 `purge_incomplete`。**会清空全部暂存摘录**;tick / worker **不做** salvage(invalid → 3 `journal_invalid`),但 salvage journal 替换完成后,confirmed 状态下的 tick 会在后台续做 salvage 三阶段(超集 taint)。
5. **B5c-5(输出)**:`--json` 键集合 `{mode:"dry"|"write"|"resume", phase, keys, signals, session_rows, cursor_entries, index_entries, taint_runs, taint_promotes, done}`;`phase` 为 journal 阶段名 / `null` / `"invalid"`(干跑遇不合规 journal)/ `"salvaged"`;`--write` 的计数是本次调用实际做的数。干跑 `--resume` 遇 invalid journal 且暂存目录 > 5000 → 退 3 `staging_too_large`(提示先 `reflect --gc --write`)——干跑也可能退 3。
6. **B5c-6**:STOP 与 journal 不在快照清单名字白名单内(`state` / `projects` / `cursor` / `counts` 与 `(signals|sessions)/<agent>/YYYYMM.jsonl` 之外);journal 在场时、删除后、删 STOP 后 `inspectSnapshot` 均 `consistent`。月文件重写崩溃遗留的 `<yyyymm>.jsonl.tmp` 不在白名单内,`inspectSnapshot` / `recoverUnderLock` 都容忍,下一次对同一月文件的重写在 `tmp-remove` 写点清掉。
7. **B5c-7(`--project` 匹配)**:canonical + 折叠大小写 + 路径段边界,在大小写敏感文件系统上是超集;目录被另一个项目在同一路径重建时,索引里旧根会被连带命中。两者只影响本就判 X 的 key(每个命中 key 都必须是 X 才动手)。
8. **B5c-8(R20-3.8.5,tick 续做)**:confirmed 且合规 journal(purge / salvage)→ 先 `resumePurgeUnderLock`;续做失败(非失锁)→ 3 `purge_incomplete`,例外放行失锁(`lock_lost`)、`staging_unsafe_entry`、`staging_too_large`、`write_denied`(safe-fs 守卫拒绝是排障线索);`signal_store_corrupt` **不放行**(契约原文无例外,归并为 `purge_incomplete`);armed 不续做。
9. **B5c-9(残余)**:崩在 commit 之后、journal 写 `done` 之前,重跑多追加一行日志;purge 触及的 cursor 条目被删后,若用户之后移除排除项,下次 tick 会重新采集该项目(预期);月文件重写在「第二遍读完 → rename」之间若发生同 inode、同 size 的原地改写,检测不到(与 A1「`assertHeld` 是检测不是 fencing」同一残余模型);锁内「未排除」复检的权威一次在 recover / resumeTaint 之后,暂存区超 5000 或有不安全条目时可能先报 `staging_too_large` / `staging_unsafe_entry`(功能正确、零数据写入);`b5a-journal-unreachable.test.ts` 的白名单扫描是启发式回归闸,**不是证明**。
10. **B5c-10(稳定码映射)**:`src/rsi/exit.ts` 的 `stableOf` 按载体字段(`code=RSI_FAIL_CLOSED`、`reason=staging_unsafe_entry`、有 `toStable`)识别 `RsiStagingBlockedError`,所有 rsi 前台命令(含 tick)输出 `RSI_FAIL_CLOSED reason=staging_unsafe_entry`(退 3);此前落成 `internal`。`WriteDeniedError`(`code=IO_WRITE_DENIED`)映射 `RSI_FAIL_CLOSED reason=write_denied`(退 3),tick 对它透传:journal 续做路径(`b5c-rework.test.ts`:月文件临时位置被换成悬空链接 → 3 `write_denied`)与拿锁路径(`b5-static.test.ts`:`KIT_WRITE_ROOTS=:` 下 `tick --write` 退 3 `write_denied`、树不变,默认写入根下退 0)各有命令级测试。其它异常仍 `internal`。

**B5d(collect 接 rsi 锁、reflect / judge 的 staged)**

1. **B5d-1(§20.9 第 8 条)**:`signals collect`(非 `--dry`)在闸门判 lock 时拿 rsi 锁;**盐首建在锁内**。锁内顺序:复检 → `recoverUnderLock` → `assertNoPurgeInProgress` → `resumeTaintWith` → 叠加 `[rsi]` 排除(拍板 Q-F)→ 盐 → `collect` → commit(R 重算 → 索引 → counts 四段 → `commitUnderLockWith`,**不写 cursor / state / 日志行,不 `ackBaseline`**,拍板 Q-E / Q-L)。手动 collect 在 armed / stopped 下照常运行(拍板 Q-F2;N5 的适用范围订正:首次 armed 下手动 collect 会建盐与信号库)。
2. **B5d-2(退出码,预期变更)**:锁被占用 → 4 `SIGNALS_NOT_RUN reason=locked`(`locked` 与 `locked_over_ttl` 合并);rsi 开启、闸门 lock、锁被占用时,原来在锁外先发生的盐错误现在**先**报 `locked`;锁内的盐错误仍 `REDACT_FAIL_CLOSED reason=<码>`。有 journal → 3 `purge_incomplete` / `journal_invalid`。没有 `[rsi]` 的行为逐字节不变(golden)。
3. **B5d-3(reflect / judge)**:reflect 的 `recover` + `resumeTaint` 在 `assertNoPurgeInProgress` **之前**,judge 在**之后**(刻意:同一份合法 purge journal 在场时,judge 退 3 `purge_incomplete` 且暂存不动,reflect 先清完 journal 目标摘录再退 `purge_incomplete`;journal 不合规时 reflect 报 `journal_invalid`、judge 报 `purge_incomplete`);两个方向都安全。`counts.staged` 只写 `TAINTED` 文件事实;counts 在且盐相符 → 只写 staged,缺失 / 盐不符 → 写四段,盐缺失 → 不写、不提交清单;judge 在闸停之后不再写投影。`reflect --gc --write` **不**调 `resumeTaint`(gc 路径不被 `staging_too_large` 挡住)。reflect / judge 现在会走到 `RsiSnapshotError`(`snapshot_invalid` / `counts_invalid` / `signal_store_corrupt`…)与 `staging_unsafe_entry`;`RsiSnapshotBusyError` 在 `rsiLockFailure` 里映射为 `<PREFIX>_NOT_RUN reason=snapshot_busy` 退 4。
4. **B5d-4(已知边界,登记不修)**:① 锁内复检变 off 时退回原流程(不跑 recover / `assertNoPurge` / `resumeTaint`,写点仍 `assertHeld`);② collect 在信号落盘之后 `listStaging` 超 5000 抛 `staging_too_large` 退 3(信号保留,投影与清单下个持锁写入方补);③ `commit-collect.ts` 与 `services/projections.ts` 各有一份 `readIndexDoc` / `readCountsDoc`(口径靠注释对齐,**不重构**,B5e 只登记)。

**B5e(验收收口:零写入矩阵、持锁矩阵、A5、变异表)**

1. **B5e-1(§20.8.1 零写入范围,与契约字面冲突的登记)**:`--write` 命令(tick / confirm / purge / rebuild)的写入范围实测为 `.state/{rsi,signals,sessions,salt}` **加上** taint 改写的 `.state/reflect/<run>/` 与 `.state/promote/<id>/`——与 R20-4.7 的「taint 改写暂存 run 与 promote 产物」一致,与 §20.8.2 A2 行「`--write` 只写 `.state/{rsi,signals,sessions,salt}`」字面冲突,**以本条为准**。锁后拒绝(confirm 锁后 STALE、`purge --write` 锁后 NOT_EXCLUDED)**不是严格零写入**:只豁免锁基础设施——写审计恰好是锁文件的 `createExclusive` + `remove`(外加对 `.state/`、`.state/rsi/` 的 `mkdirp`),预置的 `snapshot.json.tmp` 与未完成提交原样保留。
2. **B5e-2(§20.9 第 16 条 / §12.1)**:A5 命令清单按行声明允许的退出码:行尾 `# exit=<码>[,<码>…]`,只对**该行**生效、**替换**默认集合(不在默认集合上追加,不吞 64 / 信号 / spawn 错误);无声明沿用原语义;声明不合法(空、非十进制、> 255、重复码)= 清单违规(退出 4 `COMMAND_LIST_INVALID`,一条命令都不跑);引号内的 `# exit=` 不是声明。`allowed_exit` 由 runner 解析后写进每条命令的记录,`interpretReport` 的第二轮复核直接用它。**A3 加 poke / hint 行时复用这一语法,不再改解析器。**
3. **B5e-3(A5 两环境)**:A5 清单加入 rsi 干跑 / 只读 / 被拒类命令(`rsi tick [--json]`、`rsi status [--json]`、`rsi projects [--json]`、`rsi projects --rebuild-index`、`rsi purge --excluded`、`rsi purge --resume`、`rsi confirm`),命令环境固定 `KIT_AUTO_RSI=0`(R20-1.6)。**两个环境,每个环境内部各跑两轮**(`--two-rounds`):`off`(假 HOME 没有 `[rsi]` 配置:tick / rebuild / purge 退 4 `off`,status / projects 退 0,confirm 非 TTY 退 2)与 `armed`(假 HOME 预置合规 `config.toml`,`[rsi] repo` = 被测仓库的 realpath,首次 armed:tick 干跑 0,rebuild / purge 无盐 → 4 `not_confirmed`)。预置路径经 `--home-seed` 只在 armed 环境允许存在(**不**写进 `fake-home-allow.txt`,免得放宽没有预置的环境),并有前置快照(类型 / 含特殊位的权限位 / `(dev, ino)` / ctime / 大小 / 内容 sha256)逐项核对命令前后不变(`SEEDED_PATH_CHANGED`;写后还原、同字节覆盖、原子替换、目录里建了又删子项都会抬高 ctime 或换 inode,所以只比最终内容抓不到的它也抓得到);被测仓库的 `.state/{rsi,signals,sessions,salt}` 事先必须不存在(否则 armed 环境退 4:读到的不是首次 armed),**两个环境**的命令之后都不得出现(`lstat` 判存在,悬空符号链接也算;off 环境创建了 = 违规 1,不归成「检出不干净」的 4)。测试桩 CLI(不在含 `package.json` 的包里)不纳入 rsi 行与 armed 环境。A5 清单里只有 `rsi confirm`(非 TTY 退 2);`confirm` 锁后 STALE 与 `purge --write` 锁后 NOT_EXCLUDED **不在 A5 清单内**,它们的零写入只由 `b5-zero-write.test.ts` 在进程内证明。A5 的快照只保护假 HOME 下的预置路径、`.state/{rsi,signals,sessions,salt}`、git 树与遗留进程,**不遍历 `KIT_TMP`、也不记录假 HOME 根目录自身**:对这两处「建了又删」的写入,严格零写入结论依赖进程内写审计(这是 A5 既有的观测范围,B5e 没有扩大也没有收窄)。
4. **B5e-4(持锁矩阵,R20-5.1)**:`b5-lock-matrix.test.ts`:真子进程持锁 × `tick --write` / `confirm` / `status --ack` / `purge --excluded --write` / `purge --resume --write` / `projects --rebuild-index --write` / `signals collect` / `reflect --gc --write` / `promote --run --write` / `reflect --run-llm` / `judge --run-llm`:各自退 4 + 稳定码、`.state` 树不变、锁文件字节与 inode 不变、写审计只有对锁文件的 `createExclusive` 试探(审计钩子接在每个入口上,锁试探必须被记到);reflect / judge 零构造零调用;放锁后同一命令走到精确的业务结果。stdout 为空,**唯独 `rsi confirm` 例外**:它在拿锁之前就展示了项目清单与说明(拿锁在读到 `yes` 之后),所以持锁拒绝时 stdout 有清单、但没有 `confirm ok`。反向:未启用 `[rsi]` 时命令不建 `.state/rsi/`(rsi 自己的入口退 4 `off`)。变异(逐个删掉拿锁 10 个入口、闸门恒真 / 恒假 / `refuse` 变 off、持锁拒绝前「建了又删」3 个、零写入 6 个,共 22 条)登记在 `test/rsi/b5-mutation-table.ts`,每条经 cp 备份 / cp 还原在验证机上跑过:只有该入口自己的杀手用例红(失败集合 ⊆ 预期集合、每个必杀项都命中)、无 skipped、已还原。**范围声明**:这证明前台入口服从共享锁,不代表 worker 的整个持锁生命周期已验收(A3)。
5. **B5e-5(被中断)**:`tick`(首次 armed 干跑)与 `projects --rebuild-index`(有盐干跑)在读阶段第一个 `beforeStep` 里挂起(握手靠子进程打印的 READY),父进程发 SIGTERM:进程被信号终止、目录树前后一致、没有遗留锁文件。产品没有 SIGTERM 清理承诺,这里不要求「必删锁」——只证明干跑路径从未持锁、从未写。
6. **B5e-6(B5d 评审遗留的补测)**:① `stat` 失败的根不更新索引(`commit-collect.ts`);② `createExcludeMatcher` 失败发生在 taint 续做**之后**(失败时 `exclude_invalid` 退 3,但上一次中断的 taint 清理已补完);③ `signals-collect.ts` 里 `projectKeyFor(salt, root)` 重算的 key 与 pipeline 返回的 `projectKey` 对得上(processed 且带 projectKey 的结果一定在 `roots` 里命中,否则观测静默丢失);④ `commitUnderLockWith` 没有 `log` 时 `trigger` 不落盘;⑤ judge「TAINTED × live」改为对清理后目录树的精确断言(只剩 `TAINTED`、`report.json`、`proposals/*.yaml` 与 `rules/**/*.md`,摘录全空;审计豁免收窄到这两个子树)。`readIndexDoc` / `readCountsDoc` 的重复实现**不重构**(B5d-4 ③)。
7. **B5e-7(未验收、不宣称)**:poke / hint 的零写入与 R20-1.2a 四组合(A3);worker × 各命令的并发组合(A3);熔断的半开 / 可重试计数 / 安全阻断记录(A3);真实环境动作(在用户本机 `rsi confirm`、`tick --write`、`purge --write`、`signals collect` 对真实会话运行)——A2 / B5 阶段一个都没做,所有验收都用假 HOME(`KIT_REAL_HOME_OVERRIDE`)与临时仓库;发布(打 tag / 发 npm)在验收后单独请用户同意。

**A3 实装订正(poke / hint / worker;2026-11-01,分支 `verify/s10-r20-a3`)**

1. **A3-1(R20-1.2a、R20-3.9.1、§20.9 第 3 条④:入口结构)**:`src/cli.ts` 静态引入全部命令与 update 的后台 worker(经 install 连到 `net.ts`,另带 reflect 后端与 `llm-exec`),所以「`src/cli.ts` 识别 `__rsi --background`」会让 worker 的加载闭包违反 R20-1.1。改为:根入口 `cli.ts` 在加载启动器**之前**按形状分流(跳过 `--root <v>`、`--overlay <v>` 与其它 `-` 开头的记号后,`rsi poke|hint` 或 `__rsi`),命中即 `import()` 零网络入口 `src/rsi/hook-entry.ts`;`src/cli.ts` 对 `__rsi` 只经**动态** `import()` 转交同一入口(进程内调用一致,静态闭包不变)。识别优先于 `--help` / `--version`:钩子形状带它们也不进启动器。`hook-entry` 从不把 `--root` / `--overlay` 交给 rsi:poke / hint 见到任何全局选项或多余记号 → 空操作(退 0、无输出),`__rsi` 只接受精确的 `--background`,其余退 2(无输出)。验收:`test/rsi/a3-dist.test.ts` 在 vite 构建的真实产物上,以 preload 记录被加载的 ESM 文件,断言钩子路径加载的代码里没有 `src/update/launcher.ts`、`install.ts`、`net.ts`、`llm-exec.ts`、`reflect/backends/`、`src/cli.ts` 的 region;正向对照同一世界的非钩子命令加载了启动器并打出 `UPDATE_CURRENT_BROKEN`(TTY 下另有 `AUTO_SYNC_DECLINED`)。
2. **A3-2(R20-1.6:`KIT_AUTO_RSI` 口径)**:严格 `=== '0'` 才关(不 trim、`false` / `off` / `no` / `0` 都不关);`KIT_RSI_CHILD` 严格 `=== '1'`;CI 判据与 update 共用 `src/contracts/ci-env.ts` 的同一张表(从 `update/policy.ts` 挪出,行为不变——`policy.ts` 有 `import type … from '../io/net.js'`,rsi 自动入口不能引用它);`KIT_LAUNCHED` 只跳过顺带调度。
3. **A3-3(R20-3.3.1:hint 读集合)**:在原读集合之外,对 `.state/rsi/STOP` 与 `.state/rsi/purge-journal.json` **只做 `lstat` 判存在**(STOP → stopped → 空串;journal 在 → 空串,落实 R20-3.8.5 ③),不读其内容;快照协议只核对 `state.json`、`projects.json`、`counts.json` 三个文件(不读 `cursor.json`)。索引或 `counts.json` 过不了 schema → 空串。验收:盐、信号库、会话计数目录、会话根、`cursor.json` 全部设为 000 权限时 hint 输出不变。
4. **A3-4(R20-3.3.4 / R20-3.2.3:「空输出 = 零写入」的严格化)**:去重标记(hint)与启动预留(poke / 顺带调度)先**只读**判定标记是否已在(在 → 空操作,不做任何写尝试),不在才准备目录并独占创建(独占创建仍是并发下的仲裁)。所以**串行**的重复调用写审计为 0,不只是「最终目录状态不变」。hint 的全部计算、字节校验与预算检查在去重写入之前完成。登记的豁免(独占创建作为仲裁的固有代价,不弱化):两个调用同时通过只读预检时,输家的写审计里有目录准备(`mkdirp`,目录已存在时不改变目录树)与一次失败的独占创建;首次调用在建好 `hint/` / `poke/` 目录之后独占创建因 I/O / 权限失败,目录留下而输出为空。残余:标记独占创建成功之后、stdout 写出之前进程被杀,该窗口内这一次提示丢失(不重发)。
5. **A3-5(R20-6.5 / R20-6.6:熔断打开时 worker 的结果)**:结果表没有「熔断打开」专门码。worker 锁内按 R20-3.9.2 先做维护(恢复清单、续做 purge、补 taint、消费残留 attempt),再查熔断;打开时不开始新的采集,只追加日志一行 `action=skipped code=breaker_open`,`last_tick` 不动。worker **不**在锁外按熔断早拒(poke / 顺带调度已在锁外判过;worker 可能来自状态改变之前的预留)。
6. **A3-6(R20-6.4:残留 attempt 的消费时机)**:锁内恢复与 taint 之后、查 STOP / 熔断 / 到期之前,先把残留 attempt 记一次 `crashed`(按半开与否走 `applyBreaker`)并经提交落盘(日志 `action=failed code=crashed`——这一行是**上一次崩溃运行**补记的结束记录,所以这次 worker 调用会多一行,是「每次锁内运行恰一行日志」的唯一例外),再按更新后的熔断决定本轮;所以「已有 2 次失败 + 残留 attempt」本轮即打开熔断、不读会话文件,同一次崩溃不会被重复累计。新的 attempt 在到期判断之后、读任何会话文件之前写盘并提交清单(变异:去掉预写 → 杀手用例红)。
7. **A3-7(R20-6.5 / R20-6.6:失败记账的可记录性)**:可记录的失败在**写任何东西之前**先做一次无副作用的全量复验(`inspectSnapshot` + `productionSnapshotValidator`),任一数据文件损坏即放弃记账、零写入;通过之后才写 `state.json` 并经 `commitUnderLockWith` 提交(它在提交清单前再复验一次),所以错误路径不会把损坏数据背书进清单。写入开始之后若再失败(I/O 等)是部分提交(`state.json` 已改、清单未换),由下一个持锁写入方的 recover 按 R20-5.6 收拾,不宣称零写入;重新认证「各文件都合法的未完成提交」与 R20-5.6 下一个持锁写入方的 recover 语义相同。**不可记录**(零写入,连日志也不写):`lock_lost`、`write_denied`、`state_dir_unsafe`、`state_invalid`、`snapshot_invalid`,以及记账本身失败。唯一的无锁日志追加是锁占用时的 `skipped_locked`(§20.5 矩阵许可),且只在 `rsi/` 已存在并通过只读安全校验时(不建、不修、不跟随)。抛错映射:fail-closed 原因码在结果表里的原样记;不在的(如 `staging_unsafe_entry`)记 `internal`(可重试);errno ∈ {`EIO`、`EAGAIN`、`EMFILE`、`ENFILE`、`EBUSY`、`ENOSPC`、`EINTR`、`ETIMEDOUT`} 记 `io_error`;其余 `internal`。锁外预检与锁内复检发现 off / stopped / 停止采集 / state 不可读 → 零业务写入(锁内只有锁基础设施,同 B5e-1 口径)。
8. **A3-8(R20-7.1:worker 的 `trigger`)**:worker 子进程拿不到是谁拉起的(参数固定、环境走白名单),它写的日志行与 `last_tick.trigger` 一律记 `poke`;真实来源见拉起方那一行(`trigger=poke` 带 `agent`,或 `trigger=kit` 不带 `agent`,`action=spawned|spawn_failed`)。
9. **A3-9(R20-6.7:`log.jsonl` 截断)**:A2 未实装的「持锁写入方改写时截断到最近 200 行」由 worker 在锁内补上:在本轮全部追加**之后**、释放锁之前截断(临时文件 + rename,超过 1KiB 的行丢弃),所以持锁 worker 结束时 ≤ 200 行;截断义务按「本轮是否在锁内**尝试过**带日志的提交」判定(在发起提交之前就置位,因为日志行是提交的第一步、之后的清单提交可能失败;补记 `crashed` 之后才在复检处被拒的也截断),真正零业务写入的分支与不可记录的结局不碰日志。残余(登记,不弱化):日志行已追加、随后清单提交失败、失败记账也失败(结局按不可记录处理)时,本轮不截断,可能留下 201 行,由下一个持锁写入方截断;无锁追加(poke、`skipped_locked`)可暂时超出。
10. **A3-14(§20.8.2 A3 行「`PI_CODING_AGENT_DIR` 已设时 worker 记 pi `not_evaluated`」的落点)**:poke 经 runSelf 把存在性折成 `KIT_RSI_PI_DIR_SET=1`;worker 的列举用与 `rsi status` 同一个判定(`l0/roots.ts` 的 `evaluateAgentRoot`)把 pi 记为 `not_evaluated` / `pi_dir_override`,不列举、不读 pi 会话。这个状态只存在于本轮的列举结果里,不落盘(`log.jsonl` 只记整数计数);`rsi status` 按它自己的环境现算——钩子环境设了 `PI_CODING_AGENT_DIR` 而前台没设时两边显示不同,与 R20-2.9 已登记的已知差异同类。验收:`a3-units.test.ts`(判定)与 `a3-worker.test.ts`(pi 根里的会话不被采集)。
11. **A3-10(R20-5.7)**:worker 只读 `<HOME>/.local/state/agent-kit/update/lock`(不 import update 模块),pid 存活(`EPERM` 算存活)→ `skipped_update_busy`;不可解析 / 不存在 → 不算忙。
12. **A3-11(§20.8.2 A3 行的验收与变异)**:单元 / 进程内 / 真实产物三层测试见 `test/rsi/a3-*.test.ts`;六个必杀变异(节流比较取反、去掉预留检查、attempt 在读之后、hint 去掉字节上限、去掉 `KIT_AUTO_RSI` 判断、入口改回经启动器)登记在 `test/rsi/a3-mutation-table.ts`,结果由验证机私有检出上的执行器(仓库外,cp 备份 / cp 还原)跑出后登记,`a3-mutation-table.test.ts` 核对「每条都有结果、杀手非空、无 skipped、已还原」。worker × 前台写入方:worker 持锁期间(拿锁后 / 读阶段 / 提交前)真子进程试锁都报 `locked`;各前台写入方服从同一把锁由 B5e 持锁矩阵证明。
13. **A3-13(R20-6.8:锁内执行配置,A3 代码评审发现,同时修了 `rsi tick --write`)**:命令打开上下文时读到的配置在拿锁之前可能已被改写(收紧的排除 / overlay 不需要锁)。此前运行绑定与检查点用锁内重新观测的配置,而采集 / 列举 / taint 用打开时的那份,两者错配时检查点永远比对一致、采集却按旧策略读——违反 R20-6.8 的隐私边界。现在 worker 与 `tick --write` 都在拿锁后的第一次观测处(先于恢复、purge 续做、taint、残留 attempt 记账等任何维护写入)核对仓库根并换上这份最新配置,维护与采集都用它;worker 在 STOP 复检处再观测一次,本轮采集、绑定与检查点用这第二次观测的配置(同一份快照)。仓库根变了(io 与锁不再对应)→ worker 锁内拒绝、零业务写入,tick 退 4 `RSI_NOT_RUN reason=binding_changed`。验收:`a3-worker.test.ts`「#1」两例(拿锁后收紧排除 → 不采被排除项目的会话)与「复核 #1」(拿锁前换仓库 → 残留 attempt 不被消费、不写日志)。
14. **A3-12(未验收、不宣称)**:真实环境动作(在用户本机装钩子、对真实会话跑 poke / worker、`rsi confirm`)一个都没做,全部验收用假 HOME 与临时仓库;钩子安装与 `--format` 是 P1(A5);发布仍受 `RELEASE_FREEZE` 约束,解除需用户明确同意。

### 20.15 `rsi hooks` 与 kit 钩子写入(N1,契约先行;A5 实装后订正)

用户 2026-11-02 定 **N1 = B**:kit 合并写 claude / codex 的钩子配置。本节定死这条写入路径的全部边界;现行条款里与之冲突的地方逐条加了「N1 订正」标注指回本节(§19.2 F8、§19.7、R20-1.3、R20-1.8、§20.9 第 13 条、§20.10,以及已冻结 §21 的 R21-6.2、R21-15.5、§21.18 第 29 行、§21.21 第 9 行,冻结后订正记录见 §21.23 末尾)。评审记录见 §20.15-10。本节**只写契约**,代码随 A5。

#### 20.15-1 范围与入口

- R20-15.1 唯一入口:`agent-kit rsi hooks (--print | --install | --uninstall | --restore <txn_id> | --discard-residue <txn_id> | --prune-backups) [--agent <claude|codex|pi>] [--write] [--json]`。六个模式互斥(否则 `RSI_USAGE reason=mode_conflict`);除 `--prune-backups` 外都必须给 `--agent`(`--prune-backups` 给了 `--agent` 即 `unknown_arg`);`--print` 不接受 `--write`;其余模式不带 `--write` 是干跑(只打印将做的事,零写调用)。`--json` 键集见 R20-15.25。
- R20-15.2 写对象只有三个,固定、不可配置:`~/.claude/settings.json`(claude)、`~/.codex/hooks.json`(codex)、`~/.pi/agent/extensions/agent-kit-rsi.ts`(pi,独立文件,不合并)。不写 `settings.local.json`、项目级任何文件、`~/.codex/config.toml`(codex 的钩子信任由用户自己做,kit 只在输出里提示)。
- R20-15.3 **自动路径永不调用**:poke / hint / worker / 顺带调度 / sync / autosync / update / §21 任何自动环节都不得引用钩子写原语(lint 闸,R20-15.6)。R20-1.8 不变,只追加「`rsi hooks --write` 是写 agent 钩子配置的唯一入口,且是前台、TTY、逐次确认」。
- R20-15.4 状态无关:钩子管理**不要求** `[rsi] enabled` 或有效的 `[rsi] repo`,在 `off` / `armed` / `confirmed` / `stopped` 下都能前台执行,且**不改变**任何 rsi 状态、不建 `.state/rsi/`、不顺带启用采集或会话授权(R20-1.3 订正)。

#### 20.15-2 写入表与 home-fs 授权

- R20-15.5 `HOME_WRITE_TABLE` 增加三条,归属 **`kit-hooks`**(新归属,类 = 可执行类):`.claude/settings.json`(新类型 `json-merge`)、`.codex/hooks.json`(`json-merge`)、`.pi/agent/extensions/agent-kit-rsi.ts`(`file`)。第三条即 §20.9 第 13 条的 pi 扩展,不另行重复入表;表的条数由 12 变 15(§21.18 第 45 条随之订正)。
- R20-15.6 **通用 home-fs 写 / 删 / rename / createExclusive 原语对 `kit-hooks` 条目一律拒绝**;只有专用原语 `hooksApply(ctx, agent, op)`(`op` 由计划生成,不收路径、不收全文)能写它们,且只许 `src/rsi/hooks/**` 引用(eslint 授权闸新增一行;sync / autosync / update / `src/rsi/{poke,hint,worker,kit-schedule}.ts` 与 §21 的 `src/rsi/{auto,capability,contrib,exec}/**` 引用即红)。`PayloadFile`、`SyncLedger`、`SyncTxn` 的路径 schema 仍只接受 adapter 条目,不随总表扩容。§19.7「adapter dir 内禁 `.json`」不放宽(新增的是独立条目,不是 adapter dir 内的例外)。
- R20-15.7 反向测试必须存在且为红绿对:sync payload 写这三条路径 → 拒;通用 home-fs 原语写 → 拒;自动入口(poke / hint / worker / kit-schedule)的 import 闭包不含 `src/rsi/hooks/**`。

#### 20.15-3 形状核实是写能力的闸

- R20-15.8 每个 agent 的安装形状写成**形状表**(`src/contracts/rsi-hooks.ts`,版本化 `shape_version`):事件名、matcher、hook 类型、精确命令、超时、输出格式(`hint --format`)、失败与退出码处理、信任步骤、适用的 agent 版本范围、证据级别(`公开文档` / `实测运行` / `实测结构` / `假设`)。
- R20-15.9 只有证据级别为 `公开文档` 或 `实测运行` 的形状开放 `--write`;其余(当前预计 codex 全部)只开放 `--print`,`--install --write` 退 4 `RSI_HOOKS_NOT_RUN reason=shape_unverified`。本机 agent 版本不在形状表的适用范围 → 同码。 (订正见 §20.15-12(N1 订正 #3):pi 已核实,现在只开放 `--print` 的是 claude 与 codex;本机 agent 版本由只读探测取得,探测不到即视为不在范围)
- R20-15.10 普通 hint 与 R21 的 `--canary` hint 在形状表里是**固定的一种组合**(claude:`SessionStart` matcher `startup` 只装 canary 形状或只装普通形状,由 `[rsi.auto]` 状态在安装时决定并写进账本),禁止两种同时装入造成双调用。安装钩子**不等于**通过 R21-6.5 的真实会话准入。**形状迁移**(`[rsi.auto]` 开 / 关后再次 `--install`):账本已登记且指纹一致的另一种形状 → 计划显示 remove + add,在**同一个事务**里提交;未登记的互斥形状(例如用户手贴的普通 hint)→ 不删、也不新增第二种,退 4 `reason=conflicting_shape_unowned`,提示人工处理。

#### 20.15-4 kit 条目的归属

- R20-15.11 kit 条目 = 形状表里的**完整版本化形状**(事件、matcher、类型、精确命令、kit 生成的全部字段);只比较命令串不够。
- R20-15.12 区分两件事:「所需条目已存在」(安装幂等,不写)与「kit 新增、可由 kit 卸载」。后者在账本里记:事件位置、完整条目指纹(canonical JSON 的 sha256)、写入事务 `txn_id`。卸载**只删账本里登记过、且指纹仍一致的最小节点**;不删混有用户 hook 的包装对象;删后留下的空数组 / 空对象保留(精确还原原字节由 `--restore` 负责)。
- R20-15.13 拒绝而不猜:同命令但包装形状不同、用户在 kit 条目上加了字段、同一形状出现多处无法唯一定位、命令前缀是 `agent-kit rsi` 却不在形状表里 → `reason=foreign_kit_entry` / `ambiguous_entry`,零写入,改用 `--print`。pi:同名文件已存在而账本无归属记录 → 不覆盖(`foreign_kit_entry`);有记录但内容漂移 → 不卸载(`config_changed_since_install`)。

#### 20.15-5 读取与合并规则

- R20-15.14 读取:**HOME 本身及其祖先**按既有 `getRealHome()` 信任协议处理(不要求祖先属于当前 uid);**HOME 以下**的每一段:属主为当前 uid、不是符号链接、组与其他人不可写、无 setuid / setgid;目标为普通文件、`nlink == 1`、≤ 1 MiB;以不跟随链接的 fd 打开并核对 fstat 与路径 lstat 一致(dev、ino、mode、uid),上限在读时强制。不满足 → 退 3 `RSI_FAIL_CLOSED reason=hooks_target_unsafe`。文件不存在:claude 按 `{}`;codex 按形状表的空形态(未核实 → 只能 `--print`)。父目录:agent 根(`~/.claude`、`~/.codex`、`~/.pi/agent`)不存在 → 退 4 `reason=agent_not_installed`,kit 不替 agent 建根目录;只允许在已存在的 agent 根之下建缺失的最后几段(pi 的 `extensions/`),以 0700 不跟随链接创建并逐段复核。
- R20-15.15 严格 JSON(无注释、无尾逗号、无重复键);根必须是对象,`hooks` 若存在必须是对象,目标事件若存在必须是数组,数组元素必须是形状表认得的包装对象 → 否则 `reason=config_unparsable` / `config_shape_unsupported`,零写入。
- R20-15.16 **格式保真闸**(受限格式支持,不承诺多数文件能过):原文去掉末尾换行后必须等于 `JSON.stringify(JSON.parse(原文), null, 2)`;不等 → `reason=config_not_canonical`,零写入,提示改用 `--print`。写出时保留原文件「有无末尾换行」。
- R20-15.17 其它任何键与非 kit 条目:不改、不重排;验收断言「非 kit 节点在新文件里的字节片段与原文件逐字相同」。

#### 20.15-6 计划、确认与事务

- R20-15.18 计划:干跑与 `--write` 先生成同一份计划 `{agent, path, before_exists, before_sha256, ops:[{op: add|remove, event, entry_fingerprint}], shape_version}`。`--write` 打印计划摘要(只含键路径、事件名与 kit 条目,不回显任何非 kit 内容)、告知「将把整份配置备份到 kit 私有状态目录」,要求输入 `yes`;输入不是 `yes` 或 EOF → 退 1 `RSI_HOOKS_DECLINED`,零写入。
- R20-15.19 确认绑定计划与顺序:确认(读到 `yes`)之后才拿锁;拿锁后**先**按 R20-15.22 处理残留事务,再按 R20-15.14 重读、重算计划;与展示时任一字段不同(含残留处理改变了目标)→ 退 4 `reason=stale_plan`,本次计划不提交,用户须重新运行看新计划(不静默重规划后执行)。
- R20-15.20 锁:用 sync 的锁(`~/.local/state/agent-kit/sync/lock`,与 sync / autosync 互斥),拿不到 → 退 4 `reason=locked`;每个写出口(journal、备份、临时文件、rename、账本、修剪)之前 `assertHeld`,丢锁 → 退 3 `lock_lost`,不再写。**残余(登记,不弱化)**:sync 锁不与 Claude Code / codex 自己改写配置文件互斥;最后一次复核到 rename 之间被它们改写会丢失更新,只能缩小窗口,不是 CAS。
- R20-15.21 事务(位置 `~/.local/state/agent-kit/hooks/`,安全协议见 R20-15.21a):①写 journal `txn/<txn_id>.json`(`txn_id` = UTC 时间戳 + `-` + 16 位随机十六进制;内容:agent、操作类型、写前存在性、before / after 哈希、原权限、计划、**待提交的账本变更与预期 `ledger.generation`**)→ fsync journal 文件与 `txn/` 目录(首次建目录时连同新建的各级目录一起 fsync)→ ②备份原文件到 `backups/<txn_id>/<agent>` 并 fsync 文件与新建目录、核对备份哈希 = before(写前不存在 → 不建备份文件,journal 记 `before_exists=false`)→ ③提交前复核 R20-15.14 的全部安全条件 + 存在性 + 内容哈希仍是 before(否则 `reason=config_changed_during_write`:删临时文件、journal 改记 `aborted` 并 fsync,备份保留到 R20-15.24 修剪)→ ④同目录临时文件(0600)写完 fsync → **在 rename 之前**把临时文件权限设为最终权限(原文件权限;原权限宽于 0600 才放宽)→ rename → fsync 目标目录 → ⑤按 journal 里的账本变更提交账本,统一经原语 `commitLedger`:临时文件写完 **fsync 文件** → rename → fsync 父目录(账本记 `applied_txns`,同一 `txn_id` 只生效一次;`generation` 加 1)→ ⑥删 journal 并 fsync `txn/`。恢复、restore、`--discard-residue`、修剪对账本的任何写都只经 `commitLedger`。**journal 的创建与每次状态变更**(`aborted`、`discarding` 等)同样只经原子替换原语 `writeJournal`:同目录临时文件 `<txn_id>.json.tmp` 写完 → fsync 文件 → rename → fsync `txn/`;崩溃后只可能看到旧的合法状态或新的合法状态。残留处理开始时先删 `txn/` 下的 `*.tmp`(它们从未生效)。**删除任何 journal 之前**一律先调用 `ensureLedgerDurable`(fsync 账本文件与其父目录),即使账本里「已经读得到」该事务的记录——读得到不等于已持久化。账本「从未建立」与「丢失」用独立的持久化标记区分:`hooks/ledger.established`(空文件,0600)。建立顺序:需要首次建账本的事务在 journal 里记 `bootstraps_ledger: true` → 在首个 `commitLedger` 的 rename **之前**独占创建标记并 fsync 文件与 `hooks/` → 再写账本(文件 fsync → rename → 目录 fsync)。判定:标记不存在 → 账本从未建立(合法;`ensureLedgerDurable` 跳过 fsync,可清理 `aborted` 与目标仍为 before 的 journal);标记存在而账本不存在 → 若有 `bootstraps_ledger: true` 的 journal(**任意状态**),先经 `commitLedger` 补建账本,再按 R20-15.22 继续:进行中且目标 = after → 提交 journal 里的账本变更;`discarding` → **只**提交该事务的 `discarded` 记录,不提交原计划的归属变更;`aborted`,或进行中且目标 = before(先经 `writeJournal` 改记 `aborted`)→ 提交**空账本**(无任何归属,只记该事务 `aborted`),然后才删 journal;进行中且目标为第三种值 → 不建账本、不动目标,退 4 `txn_residue_unknown`,journal 原样保留(其唯一出口 `--discard-residue` 走上面的 `discarding` 分支)。以上每一步崩溃后,下次看到的仍是「标记存在 + 账本缺失 + bootstrap journal」或「标记存在 + 账本存在」,都有合法出口。否则(标记存在、账本不存在、没有 bootstrap journal)视为账本丢失 → 退 3 `hooks_ledger_invalid`(不重建、不猜)。标记存在且账本存在 → 正常。不以「查不到引用」作为「从未建立」的证据。无变化的操作(幂等安装、已不存在的卸载)不建 journal、不建备份、不改账本。
- R20-15.21a 私有状态区安全协议:`~/.local/state/agent-kit/hooks/` 及其下 `txn/`、`backups/`、`ledger.json`:每段不是符号链接、属主为当前 uid、目录 0700 且无组 / 他人权限、文件 0600 普通文件且 `nlink == 1`,fd 读取并核对身份,读上限(账本 / journal 各 256 KiB、备份 1 MiB),账本与 journal 过严格 schema;不满足 → 退 3 `hooks_ledger_invalid` / `hooks_backup_invalid` / `hooks_target_unsafe`,**不自动 chmod 修复**。journal 里出现的任何路径都不作为读写依据:目标、备份路径一律由固定 agent 与严格格式的 `txn_id` 在内部推导,与 journal 记录不符 → `hooks_ledger_invalid`。
- R20-15.22 残留 journal:下一次任何 `rsi hooks --write`(拿锁后、计算计划前)先处理,逐个按 `txn_id` 升序:**先看 journal 状态**——`aborted` → 不补账本、不按目标哈希推断任何结果,只删 journal 并 fsync `txn/`;`discarding`(见下)→ 若账本 `applied_txns` 已含该 `txn_id` 的 `discarded` 记录则只删 journal,否则按 `--discard-residue` 的顺序补完;状态为进行中时才看目标哈希:= after → 核对备份哈希 = before(写前存在时)、目标权限 = journal 记的最终权限(不符则在锁内补设)、fsync 目标目录、若 `applied_txns` 不含该 `txn_id` 则经 `commitLedger` 提交 journal 里的账本变更、删 journal;= before → 改记 `aborted` 后按 `aborted` 分支清理;第三种值 → 退 4 `reason=txn_residue_unknown`,不动目标。第三种值的唯一出口是 `--discard-residue <txn_id> --write`:它是**唯一**不先走通用残留处理的写模式(只接管所选那一个 journal,其它残留仍照常先处理),TTY 确认「保留当前文件现状」后按顺序:journal 改记 `discarding` 并 fsync → 经 `commitLedger` 把该事务记 `discarded`、`generation` 加 1(不写目标文件,该事务未提交的归属变更不生效)→ 删 journal 并 fsync `txn/`;此后该事务的 `--restore` 不可用。
- R20-15.23 `--restore <txn_id>`:`txn_id` 必须匹配严格格式,路径由内部构造;**只能恢复该目标上最新一个已提交(`applied`)的事务**(之后有任何事务——含 restore、`discarded`——都使它不可恢复,`reason=restore_not_latest`,零写调用),从而当前归属一定就是该事务的后置状态,逆变更可确定。生成**专用计划** `{kind: restore, source_txn, ledger_generation, target_exists_after, target_sha256_after, backup_sha256}`,确认绑定其中每一项(R20-15.19);前提:当前文件哈希 = 该事务的 after(否则 `reason=config_changed_since_install`,零写调用)、备份哈希 = 该事务的 before(否则退 3 `hooks_backup_invalid`)、账本 `generation` 与计划一致。效果:源事务写前存在 → 放回备份;写前不存在 → **受保护的删除**(删前复核哈希仍为 after)。账本做源事务的**逆变更**(撤回其新增的归属、恢复其移除的归属),源事务记 `restored`。restore 本身按 R20-15.21 作为事务执行(自己的 journal、备份、`generation` 加 1)。
- R20-15.24 备份保留:每个目标上「最新一个已提交事务」的备份是**受保护备份**(R20-15.23 可恢复的唯一对象),不计入、也不受下列上限约束;其余备份最多 10 份且不超过 30 个 UTC 日,超出即修剪;有在途 journal 引用的备份不修剪。修剪在每次成功事务的⑥之后顺带做,`rsi hooks --prune-backups` 是手动入口(干跑列出将删的 `txn_id` 与数量、不回显内容;`--write` 需 TTY 确认、拿 sync 锁;受保护备份同样不删)。顺序:先经 `commitLedger` 把对应事务记 `backup_pruned` → 再删备份目录并 fsync `backups/`;中途崩溃留下「账本已记 pruned、目录还在」时,下次修剪直接删目录(无害方向)。修剪只改账本里这些事务的 `backup_pruned` 标记,不改归属与其它记录。

#### 20.15-7 输出、隐私与稳定码

- R20-15.24a 写入承诺按**实际到达的执行阶段**(不按原因码)分五级,每个失败分支只能宣称它那一级:①**零写调用**:确认与拿锁之前判出的一切拒绝(参数、`--print`、干跑、`shape_unverified`、`agent_not_installed`、首次读取时的解析 / 形状 / 格式 / 归属 / 重复检测拒绝)与 `RSI_HOOKS_DECLINED`;②**仅锁基础设施**:拿锁失败(`locked`),以及拿锁后、残留处理没有写任何东西时的拒绝(`stale_plan`,锁内重读时才出现的解析 / 形状 / 格式 / 归属拒绝);③**仅既有事务的恢复**:拿锁后处理残留 journal 写过东西,随后本次计划被拒;④**本次目标未提交**:journal / 备份已写、目标未改(`config_changed_during_write`、在 rename 之前失锁或出错);⑤**目标已提交、事务待恢复**:rename 已完成但账本或 journal 清理未完成(之后失锁、`commitLedger` 失败等),目标文件已是 after,下一次任何 `--write` 按 R20-15.22 补完。维护写入单独表达,不并入上述五级:`maintenance` ∈ `none | done | partial`,`maintenance_kind` ∈ `prune | discard | null`。规则:目标事务已完成(`committed`)而顺带修剪失败 → 结果仍是 `committed`、退 0,stderr 一行 `RSI_HOOKS_WARN reason=prune_incomplete`,`maintenance=partial`(下次修剪按 R20-15.24 的无害方向补完);`--prune-backups` 在 `backup_pruned` 已提交、删目录失败 → 退 3 `RSI_FAIL_CLOSED reason=internal`,`write_level=null`、`maintenance=partial`;`--discard-residue` 在 `discarding` 或 `discarded` 已持久化之后失败 → 退 3 同码,`maintenance=partial`,下一次任何 `--write` 按 R20-15.22 的 `discarding` 分支补完。**优先级**:失锁(`lock_lost`)与私有状态区 / 目标的安全拒绝(`hooks_target_unsafe`、`hooks_ledger_invalid`、`hooks_backup_invalid`)一律保留原稳定码与退出码(3)并立即停止写入,不被上面的维护规则改写;只有普通 I/O 失败才走维护规则。**目标事务已完整完成**(目标已替换、账本已提交且持久化、journal 已删除)之后,即使顺带维护失败或失锁,结果仍以 `write_level=committed` 表达;rename 已完成而事务未完成时一律用第五级「目标已提交、事务待恢复」。纯维护操作(`--prune-backups`、`--discard-residue`)不属于目标事务五级:成功时 `write_level=null`、`maintenance=done`;部分完成时 `write_level=null`、`maintenance=partial`。验收的写调用审计按这五级与 `maintenance` 逐分支断言(R20-15.31)。
- R20-15.25 输出例外:`--print` 与计划预览可以输出**形状表生成的固定内容**(钩子片段、pi 扩展源码、键路径、事件名);除此之外遵守 §20 通用约定(不回显用户配置内容、绝对路径只限 `~/` 相对写法)。`--json` 固定键集:`{mode, agent, shape_version, verified, plan:{kind, before_exists, ops}, result, txn_id, write_level, maintenance, maintenance_kind}`(`write_level` ∈ R20-15.24a 的五级、`committed` 或 `null`(纯维护操作与 `--print` / 干跑);`--prune-backups` 的 `agent` 与 `shape_version` 为 `null`)。交互提示与确认文案走 stderr。
- R20-15.26 隐私:备份是用户整份配置的副本(可能含凭据);备份内容、配置内容不得进入 stdout / stderr / `--json` / 账本 / journal 正文以外的任何日志或异常消息。验收植入秘密哨兵,断言只在私有备份文件里出现。
- R20-15.27 只读重复检测(Q-N1-c):安装前只读检查 claude 的 `settings.local.json`(其是否被加载按形状表核实)中是否已有同形状条目;确认存在 → `reason=duplicate_in_local`,零写入;检测本身失败 → 不当作「未发现」,同样拒绝安装(`duplicate_check_failed`)。**只挡安装,不挡卸载**。不读项目 cwd,不输出冲突条目全文。不宣称全局去重(项目级 / 插件来源不在检查范围)。
- R20-15.28 退出码:0 成功(含干跑与 `--print` **成功生成**计划 / 片段);1 `RSI_HOOKS_DECLINED`;2 `RSI_USAGE`(含非 TTY 的 `not_tty`);3 `RSI_FAIL_CLOSED reason=hooks_target_unsafe|hooks_backup_invalid|hooks_ledger_invalid|lock_lost|internal`;4 `RSI_HOOKS_NOT_RUN reason=locked|agent_not_installed|restore_not_latest|shape_unverified|config_unparsable|config_shape_unsupported|config_not_canonical|foreign_kit_entry|ambiguous_entry|conflicting_shape_unowned|stale_plan|config_changed_during_write|config_changed_since_install|txn_residue_unknown|duplicate_in_local|duplicate_check_failed|agent_dir_overridden|residue_not_discardable`。参数错误、安全拒绝、无法解析都不得以 0 退出。新码在 A5 实装时并入 R20-3.0 总表与枚举(同一提交)。

#### 20.15-8 与已冻结 §21 的衔接

- R20-15.29 R21-15.5 的安装票基线:出票与 verify 都在 sync 锁下进行,并且:`hooks/txn/` 下存在任何 journal(在途或残留)→ 拒绝出票 / 消费(`RSI_CAPABILITY_NOT_RUN reason=hooks_txn_pending`,码随 V5 并入 §21.12);票绑定出票时的 `ledger.generation` 与目标配置基线哈希,verify 时任一不同 → 票作废、须重出票。由于 R20-15.21 在目标被改之前已持久化 journal,而 `generation` 在任何成功事务(含 restore、`--discard-residue`)后都加 1,「配置可能已被 kit 改过」总有持久化的失效依据;改动后又恢复到相同哈希的情形也因 `generation` 变化而作废。不对 kit 命令做宽泛剔除;kit 的 `--restore` 与第三方扩展停用不得交叉整文件覆盖,仍遵守 R21-15.6「只撤销可归属差异」。
- R20-15.30 R21-6.2 的 `--canary` 钩子由 `rsi hooks --install` 按 R20-15.10 写入(不再依赖用户手贴),其余不变。

#### 20.15-9 验收与必须覆盖的变异点(A5)

- R20-15.31 矩阵:文件状态(不存在 / `{}` / 规范 / 不规范 / 不可解析 / 错误根类型 / 重复键 / 无末尾换行 / 混合包装 / 同命令不同 matcher / 用户在 kit 条目加字段 / 符号链接 / 硬链接 / 组可写 / 属主不符)× 操作(install / uninstall / restore / 干跑 / print)× 交错(确认期间被改、提交前被改、失锁、在 journal / 备份 / chmod / rename / 账本 / 删 journal 各提交点注入崩溃并在新进程里恢复(含首次建账本窗口:`ledger.established` 已持久化、账本未 rename 时,分别以进行中(目标 = after / before / 第三种值)、`discarding`、`aborted` 的 bootstrap journal 恢复,并覆盖改记 `aborted` 后、空账本提交前再次崩溃)、restore 备份损坏、pi 外来文件、残留 journal 与 V5 出票 / verify 交错、私有状态区换成链接 / 宽权限 / 伪造 journal、hint 与 canary 形状迁移两个方向)。断言:非 kit 字节片段不变、备份与账本、幂等(同一 `txn_id` 账本只生效一次)、写调用审计按 R20-15.24a 五级逐分支(不只看最终树)、秘密哨兵、恢复后权限与目录持久化。fsync 用可注入的计数桩证明调用顺序(真实掉电不在验收范围,如实登记)。
- R20-15.32 A5 零写入清单加 `rsi hooks --print --agent claude|codex|pi` 与 `rsi hooks --install --agent claude`(干跑),off / armed 两环境 `# exit=0`。
- R20-15.33 必杀变异:去掉格式保真闸;去掉提交前复核;卸载改为按命令串删除;通用 home-fs 可写 kit-hooks;忽略包装差异;失锁仍提交;账本未提交却返回成功;确认后静默重规划。

#### 20.15-10 评审记录

2026-11-02 方案评审(Pi GPT-6.1 Sol,只读):10 条(高 5、中 5)全部采纳——专用写原语与反向测试(R20-15.6–15.7);完整形状归属与最小节点删除(R20-15.11–15.13);V5 票绑定账本代次、在途作废(R20-15.29);journal / fsync 顺序 / 残留恢复 / restore 事务(R20-15.21–15.23);fd 级读取与逐写出口 `assertHeld`(R20-15.14、15.20);格式闸限定与卸载语义改为「非 kit 片段不变」(R20-15.16–15.17);备份隐私与双保留上限(R20-15.24、15.26);确认绑定计划、状态无关、输出例外、退出码(R20-15.4、15.18–15.19、15.25、15.28);形状核实作为写能力闸(R20-15.8–15.10);验收矩阵与变异(R20-15.31–15.33)。Q-N1-a = 退 1 `RSI_HOOKS_DECLINED`;Q-N1-b = 保留保守格式闸;Q-N1-c = 只读重复检测、只挡安装(R20-15.27)。

2026-11-02 条文评审(第二轮,Pi GPT-6.1 Sol):上一轮 10 条全部落文;新提 8 条(高 3、中 4、低 1)全部采纳——事务持久化顺序、rename 前设权限、账本按 `txn_id` 幂等(R20-15.21–15.22);私有状态区安全协议与 journal 路径不作依据(R20-15.21a);安装票与残留 journal / `generation` 的绑定(R20-15.29);restore 专用计划、受保护删除、账本逆变更与 `--discard-residue` 出口(R20-15.22–15.23);写入承诺四级(R20-15.24a);hint / canary 形状迁移(R20-15.10);路径安全从 HOME 以下起算、不替 agent 建根目录(R20-15.14);`--prune-backups` 契约与交叉引用订正(R20-15.1、15.24)。

2026-11-02 条文评审(第三轮,Pi GPT-6.1 Sol):第二轮的形状迁移、HOME 起点、交叉引用已闭合;新提 6 条(高 4、中 2)全部采纳——账本统一经 `commitLedger`(文件 fsync → rename → 目录 fsync)(R20-15.21);残留处理先看 journal 状态、`aborted` 优先(R20-15.22);`--discard-residue` 是唯一跳过通用残留处理的模式,顺序为 `discarding` → 账本 `discarded` + `generation` → 删 journal(R20-15.22);restore 只许最新一个已提交事务、确认绑定账本代次(R20-15.23,新码 `restore_not_latest`);写入承诺按执行阶段分五级、新增「目标已提交、事务待恢复」(R20-15.24a);受保护备份豁免上限、修剪先记账本后删目录(R20-15.24)。

2026-11-02 条文评审(第四轮,Pi GPT-6.1 Sol):第三轮的 `aborted` 优先、discard 入口与顺序、restore 限最新事务、受保护备份已闭合;新提 3 条(高 2、中 1)全部采纳——删 journal 前一律 `ensureLedgerDurable`、journal 状态变更只经原子替换 `writeJournal` 并清理 `*.tmp`(R20-15.21);维护写入与目标事务分开表达 `maintenance` / `maintenance_kind`,规定「目标已提交、修剪失败」等结果语义(R20-15.24a、15.25)。

2026-11-02 条文评审(第五轮,Pi GPT-6.1 Sol,限定范围):第四轮两条高严重度已闭合;新提 3 条(中 3)全部采纳——账本「从未建立」与「丢失」的区分及首个 `commitLedger` 建账本(R20-15.21);失锁与安全拒绝优先保留原码、维护规则只处理普通 I/O 失败(R20-15.24a);`write_level` 取值域加 `null` 并规定纯维护操作的取值(R20-15.24a、15.25)。

2026-11-02 条文评审(第六轮,Pi GPT-6.1 Sol,限定范围):稳定码优先级与 `null` 取值已闭合;新提 2 条(中 2)全部采纳——以独立标记 `hooks/ledger.established` 区分账本「从未建立」与「丢失」,并规定其与首个 `commitLedger` 的崩溃顺序(R20-15.21);`committed` 只用于事务已完整完成,与第五级不再重叠(R20-15.24a)。

2026-11-02 条文评审(第七轮,Pi GPT-6.1 Sol,限定范围):`committed` 与第五级已闭合;新提 1 条(中)采纳——首次建账本的恢复资格涵盖 `discarding` 的 bootstrap journal,且只提交 `discarded` 记录、不提交原计划归属(R20-15.21),验收补该崩溃窗口(R20-15.31)。

2026-11-02 条文评审(第八轮,Pi GPT-6.1 Sol,限定范围):`discarding` bootstrap 已闭合;新提 1 条(中)采纳——bootstrap journal 任意状态都先补建账本,`aborted` / 目标回到 before 时提交只记 `aborted` 的空账本再删 journal,第三种值保留 journal 等 `--discard-residue`(R20-15.21);验收补「改记 `aborted` 后再次崩溃」(R20-15.31)。

#### 20.15-11 A5 实装订正

A5 实装(`src/contracts/rsi-hooks.ts`、`src/io/hooks-fs.ts`、`src/rsi/hooks/**`、`src/rsi/session-print.ts`)时对本节的落地选择与登记的缺口。**契约未规定的行为不发明**;缺口取最保守的既有码并列为待定夺。

1. **形状表与证据**:生产形状表 `PRODUCTION_SHAPES`(冻结)里 claude / codex / pi 的 `evidence` **全部是 `假设`**——形状核实要用户在场观察真实会话(设计稿 §14 A5 行),是实装之后的真实环境动作。核实通过后只改表里的 `evidence` 与 `agent_versions`;「是否已核实」的唯一实现是 `isShapeWritable`(证据 ∈ {公开文档, 实测运行} 且版本适用;范围非 null 而版本未知 / 无法解析 → 不适用),`--json` 的 `verified` 与 `--write` 闸共用它。**(本条「三家 `evidence` 全部是 `假设`」一句已被 §20.15-12(N1 订正 #3)取代:pi 自 2026-11-04 起是 `实测运行`、适用 `>=1.5.0`,claude / codex 仍是 `假设`。)** 测试用的「已核实」形状表只能经 `runHooksCommand` 的依赖注入传入,不从命令行、环境、用户配置暴露。**只有 `--install --write` 受形状核实闸**;干跑、`--print`、`--uninstall`、`--restore`、`--discard-residue`、`--prune-backups` 不受(卸载 / 恢复只动账本登记过的节点,不依赖形状是否仍被认为已核实)。
2. **第四个写出口 `src/io/hooks-fs.ts`**:不收调用方路径(目标路径由固定 agent、状态区路径由固定名字与严格格式 `txn_id` 推导);只许 `src/rsi/hooks/**` 与其测试 import(eslint 授权闸 + 三种写法的反向 fixture + 全仓静态扫描)。`hooksApply(env, agent, {txn_id})` 的 `op` 只含 `txn_id`:写前 / 写后哈希与 ops 取自已持久化的 journal,**写后字节由原语从刚读到的写前字节重新生成**(install / uninstall:`renderAfter`;restore:内部读取受保护备份),并核对与 journal 记录的 `after` 一致,不接收调用方给的全文。
3. **`HOME_WRITE_TABLE` 与通用 home-fs**(评审采纳,补强 R20-15.6):除三个 kit-hooks 目标外,**整个 `.local/state/agent-kit/hooks/` 私有状态子树**(账本、`ledger.established`、journal、备份)也归专用出口独占——通用 home-fs 对它们一律抛 `HOME_KIT_HOOKS_DENIED`(`isKitHooksReserved`)。`isHomeWritePath(rel)` 不带 owner 时不把 kit-hooks 条目算作受管路径(doctor 的 `managed()` 等老调用行为不变),要问它们须显式 `owner='kit-hooks'`;`HomeWriteEntry.kind` 新增 `json-merge`,home-fs 对 `kind` 穷尽分支。
4. **账本记录的压缩**:契约没有「超过 N 条丢最旧」的规则,所以只丢**不再有任何用处**的记录——保留 ① 每个 agent 最新的已提交记录(restore 的依据)、② 有 journal 引用的记录(幂等)、③ 备份尚未修剪的记录(修剪要在它上面记 `pruned`);其余在每次账本提交时丢弃。`backup_pruned` 标记与压缩都不动 `generation`。`aborted` 记录只在首个账本由 `aborted` 的 bootstrap journal 建立时出现,不加 `generation`;`discarded` 与 `applied` 各加 1。
5. **各类 tmp 的重启清理**(评审采纳):journal `txn/<txn_id>.json.tmp` 与账本 `ledger.json.tmp` 在残留处理开始时按固定名字清理;目标 tmp `.<目标文件名>.<txn_id>.tmp` 与备份 `backups/<txn_id>/<agent>.tmp` 在处理该 journal 时按 `txn_id` 推导清理。`txn/` 或 `backups/` 下出现任何不认识的名字 → `hooks_ledger_invalid` / `hooks_backup_invalid`(不猜)。所有写出口(创建 tmp、写、chmod、rename、unlink、rmdir、mkdir、fsync)**各自**先 `assertHeld`,失锁后不再有后继写尝试(验收:对事务的每个写步骤依次让锁失效)。目标 tmp 的权限在写完 fsync 之后设为最终权限并**再 fsync 一次**以持久化权限元数据(契约顺序的加强,不是改变)。
6. **`write_level` 取值**:`zero_write`(①)、`lock_only`(②)、`recovery_only`(③)、`target_unwritten`(④)、`target_written_pending`(⑤)、`committed`;纯维护操作与 `--print` / 干跑为 `null`。首个事务创建 `hooks/` 目录链先于 journal,按 ② 计;journal 已 rename、目录 fsync 未完成时按 ④ 计。
7. **输出**:`--json` 时 stdout 只有固定键集的 JSON(人读输出不再打印);确认摘要与提示走 stderr,失败时 stderr 最后一行是稳定码。`--print --json` 只输出元数据,不含片段。`--restore` 的计划在 `--json` 的 `plan.ops` 里为空数组(专用计划的字段只出现在人读输出里)。
8. **新稳定码**:`RSI_HOOKS_DECLINED`(退 1)、`RSI_HOOKS_NOT_RUN reason=…`(退 4)、`RSI_FAIL_CLOSED reason=hooks_target_unsafe|hooks_backup_invalid|hooks_ledger_invalid`(退 3;`lock_lost` / `internal` 与 R20-3.0 总表同名项共用)、`RSI_HOOKS_WARN reason=prune_incomplete`(退 0 的警告行)。已并入 R20-3.0 总表(新增 `RSI_HOOKS_NOT_RUN` / `RSI_HOOKS_WARN` 两行,`RSI_FAIL_CLOSED` 行与顶层(1)行各追加);枚举在 `src/contracts/rsi.ts`(`hooks_*` 三个 fail-closed 原因、`RSI_HOOKS_DECLINED`)与 `src/contracts/rsi-hooks.ts`(`RSI_HOOKS_NOT_RUN_REASONS`、`RSI_HOOKS_WARN_REASONS`),与总表逐行对拍(`rsi-codes-table`),并与 R20-15.28 的文字逐项对拍(`test/rsi/hooks/a5-codes.test.ts`)。参数错误复用既有 `RSI_USAGE` 原因码:零个或多个模式 → `mode_conflict`;重复参数、未知参数、`--print --write`、`--prune-backups --agent`、`--restore` / `--discard-residue` 缺值或 `txn_id` 格式不符 → `unknown_arg`。
9. **契约缺口(①② 已由 A5 订正 #2 定夺,③④ 取保守做法)**:① `PI_CODING_AGENT_DIR` 已设时,pi 的实际扩展目录被重定向而 R20-15.2 的写对象固定——pi 的 install / uninstall / restore 一律退 4 `agent_dir_overridden`;② `--discard-residue` 所选 journal 不存在、不属于该 agent、或目标不是「第三种值」(契约只授权第三种值从这里退出;`discarding` 状态的续做除外)→ 退 4 `residue_not_discardable`,不强行记 `discarded`(残留处理中遇到第三种值仍是 `txn_residue_unknown`);③ pi 同名文件已存在、账本无归属、内容恰好等于所需形状 → 视为「所需条目已存在」(幂等不写,不可由 kit 卸载),内容不同才 `foreign_kit_entry`;④ 卸载时账本登记过的节点已不在文件里 → 不操作(`unchanged`),陈旧归属留在账本,下次真有事务时一并移出。
10. **与设计稿 §14 A5 行的差异**:设计稿列的 `adapters/pi/managed-targets.json` / sync 受管条目**不采用**——R20-15.5 / R20-15.6 规定 pi 扩展是 kit-hooks 条目,sync payload 写它即拒,所以 pi 的扩展只经 `rsi hooks` 安装;`adapters/pi/managed-targets.json` 不变(HOME_WRITE_TABLE 与 adapter 并集的对拍不变)。技能 `agent-kit-rsi` 照常随 payload 经 sync 分发(`.claude/skills/`、`.agents/skills/`)。
11. **未覆盖 / 需用户在场**:形状核实(各 agent 真实会话里 SessionStart 注入、SessionEnd 执行、pi 的 `session_start` / `session_shutdown`);R20-15.29 的 V5 出票 / verify 与残留 journal 的集成交错(V5 未实装,A5 只保证 `hooks/txn/` 下有 journal 时账本代次与 journal 都可读);真实掉电与真实子进程硬退出下的持久化(进程内故障注入 + 可注入计数桩只证明调用顺序与恢复出口;tmp、锁文件、fd 在硬退出后的实际残留没有用真实子进程验证,R20-15.31 的「新进程恢复」在这一点上是进程内模拟);变异表 `test/rsi/a5-mutation-table.ts` 只是计划,尚未在验证机上执行(已于 2026-11-03 执行,见该文件 `A5_RESULTS`);`~/.codex/hooks.json` 的真实结构与信任步骤(生产表里的 codex 形状沿用 claude 的包装对象写法,仅供 `--print`)。
12. **写出也守读取上限与语义一致性**(评审采纳):写后目标超过 1 MiB → 拒绝 `config_shape_unsupported`(宁可拒绝,不写成下一次读取就 `hooks_target_unsafe` 的状态);journal 与提交后的账本在写任何东西之前先核对序列化大小(超 256 KiB → `hooks_ledger_invalid`);`HooksFs` 的写接口再各自守一遍上限。`loadJournal` 除严格 schema 外集中核对字段之间的关系(固定目标路径、前后存在性与哈希、权限、记录里的操作 / 状态 / agent、restore 关联、bootstrap 预期代次),任何矛盾 → `hooks_ledger_invalid`,在任何清理写之前。`isKitHooksReserved` 对 ASCII 大小写折叠(大小写不敏感卷上的别名不得绕过独占)。目标 tmp 的按名清理先按目标安全协议逐段校验祖先(父目录是链接 → `hooks_target_unsafe`,不沿链接删)。只有残留 tmp、没有 journal 时,幂等命令与空 prune 也进入锁内清理(`hasStrayTmps`)。手动 `--prune-backups` 的确认绑定被删集合:锁内(含残留处理之后)重算的集合与展示不同 → `stale_plan`。维护写入(`discarding` journal、`backup_pruned` 账本)的 rename 之后目录 fsync 失败 / 失锁时,`maintenance` 按磁盘上实际是否已持久化取 `partial`。创建文件后 umask 使权限不是预期值时,补设权限是单独的、先 `assertHeld` 的一步(正常情况下不产生步骤)。

#### 20.15-12 N1 订正 #3:pi 形状核实与 agent 版本探测(2026-11-04,用户拍板)

取代 §20.15-11 第 1 条「生产形状表里 claude / codex / pi 的 `evidence` **全部是 `假设`**」一句;其余部分(核实通过后只改表里的 `evidence` 与 `agent_versions`、`isShapeWritable` 是「是否已核实」的唯一实现、范围非 null 而版本未知 / 无法解析 → 不适用、只有 `--install --write` 受闸)不变。

1. **pi 形状已核实**:`PRODUCTION_SHAPES.pi` 改为 `evidence: '实测运行'`、`agent_versions: { min: '1.5.0' }`(`shape_version` 仍是 `pi-1`,扩展源码与固定写对象不变)。核实证据:**2026-11-04,用户在本机真实环境、pi 1.5.0**;`~/.pi/agent/extensions/agent-kit-rsi.ts`(内容即 `agent-kit rsi hooks --print --agent pi` 的输出)装好后,观察方法与结果:① 经日志 shim 记录两个会话的命令调用——每个会话在 `session_start` 调用一次 `agent-kit rsi hint --agent pi`、在 `session_shutdown` 调用一次 `agent-kit rsi poke --agent pi`;② `poke` 起 worker 采集成功;③ 第二个会话的 pi 会话 jsonl 里出现 `customType:"agent-kit-rsi"`、`display:false` 的隐藏消息,内容即 hint 文本——`before_agent_start` 注入生效。只证明了 `>=1.5.0` 这一个版本,所以适用范围下界取 `1.5.0`、不设上界(新版本的行为变化靠之后的再次核实收紧,不靠预先猜)。**claude / codex 仍是 `假设`、`agent_versions` 仍为 `null`**:它们的 `--install --write` 照旧一律 `RSI_HOOKS_NOT_RUN reason=shape_unverified`,不受本条影响。
2. **agent 版本探测(新增)**:此前生产接线没有给 `runHooksCommand` 传 `deps.agentVersion`,版本恒为未知,而 `shapeVersionOk` 对非 null 范围在版本未知时恒返回 `false`——只改表会让 pi 的写闸永远拒。现补上探测(`src/rsi/hooks/agent-version.ts`,生产接线在 `subcommand.run`):
   - **命令**:`pi --version`,只读;解析出恰好一个 `X.Y.Z`(整段输出去首尾空白后必须整体匹配 `^v?\d+\.\d+\.\d+$`,每段至多 6 位;带前缀 / 后缀 / 多行 / 预发布标记 / 缺段都算解析不了)。先看 stdout,stdout 去空白后为空才看 stderr(版本打在哪条流未单独核实,两条各自都必须整体是版本号)。
   - **超时与失败**:3 秒(`AGENT_VERSION_TIMEOUT_MS`,到点 SIGKILL);找不到命令、超时、退出非 0、被信号杀死、输出解析不了、出口抛错 → 一律「版本未知」(`undefined`),写闸照旧拒(`shape_unverified`),探测函数自身从不抛错。
   - **子进程出口**:新增专用文件 `src/io/agent-probe.ts`(第三个可 import `child_process` 的文件,与 `exec.ts` / `llm-exec.ts` 并列,已在 eslint 授权闸登记;**不**在 `exec.ts` 里加导出——`import * as exec` 本来就被 runSelf 闸整体拦下,把探测放进去会让该闸无法单独授权;**不**经 `launcher.ts` / `net.ts` 链,也不 import `exec.ts`)。它有自己的具名表 `AGENT_VERSION_BINARIES`(目前恰为 `{pi}`;claude / codex 的版本命令与输出形状**未核实**,不在表内;具名表是唯一来源——探测函数在调用出口之前先查这张表,表外的 agent 直接返回 `undefined`、不 spawn;出口自身对表外名字含原型链键一律 `AgentProbeDeniedError`;往表里加 agent 即同时放开两处,不需要另改探测函数),固定 argv `['--version']`、不经 shell、环境**只有 `PATH`**(无 HOME、无任何 API key / 代理变量,所以不会携带凭据或走网络配置)、cwd 固定 `/`、stdin 关闭、输出上限 4 KiB。`EXEC_ALLOWLIST` 仍恰为 `['git']`、`runSync` 与 `runSelf` 的行为与闸不变(§19.7 exec 白名单条款不改)。
   - **授权闸**:eslint 新增 `allowAgentProbe`:`src/io/agent-probe.ts` 只许 `src/rsi/hooks/**` 及其测试 import(命名导入 / `import *` / re-export / 动态 import 四种写法各有反向 fixture,另有对 poke / hint / worker / doctor / update / launcher / 同名前缀目录的红绿对测试);`poke` / `hint` / `worker` 的 import 闭包仍不含 `src/rsi/hooks/**`(自动路径永不调用探测)。
   - **PATH 来源**:注入的 `ctx.env.PATH`,缺省取真实进程环境(`io/paths.ts` 的 `getExecPath`),都没有则 `/usr/bin:/bin`。
   - **只在需要时探测**:形状表 `agent_versions === null`(现在的 claude / codex)时不调用探测、不 spawn;`--prune-backups` / `--discard-residue` 不涉及 agent 形状,不探测。pi 的 `--print`(决定 `verified` 标注)、`--install`(干跑与 `--write`)、`--uninstall` 与 `--restore`(只用于 `--json` 的 `verified` 字段,不构成闸)会探测一次。
   - **未真机验证的部分**:`pi --version` 是否有副作用(例如是否写 pi 自己的状态目录、是否联网检查更新)**未核实**;探测不给 HOME 与代理变量只是尽量不让它做这些事,不是保证。
3. **闸的语义不变**:只有 `--install --write` 受形状核实闸;卸载 / 恢复 / 残留处理 / 修剪不看版本。pi 已装好之后本机 pi 降到 `<1.5.0` 或探测失败,只影响之后的 `--install --write`,不阻碍卸载。
4. **测试与变异**:`test/rsi/hooks/a5-pi-version.test.ts`(解析与 fail-closed、假出口、真实子进程假 `pi` 脚本、生产形状表在假 HOME 里真实写入且与 `--print` 一致、生产接线 `subcommand.run` 回归);`test/lint/violations.test.ts` 的探测出口授权闸(及 4 个反向 fixture);变异表 `test/rsi/a5-mutation-table.ts` 追加 6 条(`probe-failure-treated-as-known`、`probe-unparsable-treated-as-known`、`version-min-compare-removed`、`pi-evidence-reverted-to-assumed`、`production-wiring-drops-probe`、`probe-spawns-for-unverified-agents`)。既有断言「生产形状表三家都是假设」改为「claude / codex 假设、pi 实测运行」,测试用「已核实」形状表 `TEST_SHAPES` 的 pi 去掉版本范围(它模拟的是「与版本无关的已核实」,版本闸由新测试单独演练)。

### 20.16 会话授权、`rsi digest` 与 `reflect --ingest`(A4,契约先行;A4 实装后订正)

本节把 §20.10 占位表的 `rsi digest`、`reflect --ingest`、`[rsi.session]`、`reflector.provenance` 四行写成细则(设计稿 §6、§7.1、§7.2、§8a.3–8a.11、§9;决定 N2、N3、N4)。冲突的现行条款原位加「A4 订正」标注指回本节(§17.1、§20 通用约定、§20.3 稳定码表、§20.8.2、§20.9 第 15 条、§20.10,以及已冻结 §21 的 R21-12.9、§21.18 第 3 条)。**会话授权不是安全边界**(设计稿 §6.3):与 kit 同 UID 的 agent 本来就能读原始会话文件;授权只决定 kit 是否主动把脱敏摘录交给会话、是否接收会话交回的提案。

#### 20.16-1 会话授权 `[rsi.session]`

- R20-16.1 位置:用户配置 `[rsi.session]`(R20-2.1 的唯一入口;kit 只读不写)。L-base 的 `RsiBaseSchema.session` **保持「表或缺省」的宽松占位不变**;严格校验只在 L-session 层用独立的 `RsiSessionSchema` 做(R20-2.6),动态的日期判断不进任何共享 schema。L-session 失败只禁用会话授权,L0、worker、其它命令照常。
- R20-16.2 `RsiSessionSchema`(strictObject,只做静态校验):`enabled`(布尔);`agents`(非空数组,元素 ∈ `claude|codex|pi`,不得重复);`expires`(`YYYY-MM-DD`,须是真实存在的日历日期);`auto`(`s1|s2`,缺省 `s1`;A4 只校验、不消费,消费方是 P2 / §21)。有效期范围与「`agents` ⊆ `[rsi] agents`」不在 schema 里,由 R20-16.3 的第二阶段判定。
- R20-16.3 判定(每次 digest / ingest 调用现读现判,不缓存;本次调用开始时取一次 UTC 今天并全程沿用),按顺序取第一个命中:①表缺失,或表内 `enabled` 恰为 `false` → `off`(其余字段不校验);②过不了 `RsiSessionSchema`(含 `enabled` 非布尔、日期格式或日历非法、未知字段)→ `invalid`;③`agents` 不是 `[rsi] agents` 的子集 → `invalid`;④不满足「今天 < `expires` ≤ 今天 + 90 天」→ `expired`;⑤声明的 `--agent` 不在 `agents` → `agent_not_authorized`;⑥否则 `ok`。非 `ok` → 退出 4 `RSI_SESSION_DENIED reason=<判定>`,零写入(R20-16.12 的观察性作废除外)。
- R20-16.4 授权策略指纹 `session_policy_fp` = sha256(canonical JSON:`[rsi.session]` 规范化后的值、`[rsi] agents`、排除项集合的哈希、overlay 有无与内容 sha256、`[rsi] repo` 的 `(dev, ino)`)。digest 记录它;ingest 用它判断「授权或排除自 digest 以来是否变过」(R20-16.15)。 (订正见 §21 W0-39:仓库项改为 realpath 哈希与 `ino`,`dev` 不参与)

#### 20.16-2 `rsi digest --agent <a> --json`

- R20-16.5 形状:`--json` 必填(只有 JSON 形态);`--agent` 必填且 ∈ `claude|codex|pi`;另有 `--revoke`(R20-16.12),与其它参数互斥。`--scope` 或任何未知参数 → 退出 2 `RSI_USAGE`(N3)。前置:状态须为 `confirmed`(`off` / `armed` / `stopped` 按 R20-3.0 原码退出 4);会话授权 `ok`;不存在 purge journal(否则退出 4 `RSI_NOT_RUN reason=purge_pending`)。
- R20-16.6 **不拿 `rsi/lock`**,按快照协议读(R20-5.6;不一致重读一次仍不一致 → 退出 4 `RSI_SNAPSHOT_BUSY`)。当前项目 = cwd 经 `canonical()`(R20-4.1)的项目 key;cwd 解析不出 → `reason=no_project`;该 key 被排除 → `project_excluded`;归属不明 → `attribution_unknown`:这三种情况输出空 `clusters`(摘录数为 0),仍写 digest 记录并消耗名额(R20-16.10),以便 agent 看到原因。
- R20-16.7 **先剔除 X / U,再聚类**:X(被排除项目)与 U(归属不明)的证据按当前配置 + 当前索引 + `counts.json` 现算(R20-4.6),在 classify / cluster、门槛判定、证据数排序与任何计数**之前**从证据集合中整体剔除;它们不影响任何簇的入选、排序与计数。剩余证据 = 当前项目「采集中」的证据 + 其它「采集中」项目的证据。复用 reflect 干跑的 classify / cluster 与门槛。
- R20-16.8 每簇证据分两类:当前项目的证据给摘录(信号库 `excerpt_redacted` 原样,不在 digest 改写〔**A4 订正 #8**:此处「原样」改为「路径中和后」,见 R20-16.11-a〕;其它采集中项目的证据只给计数 `other_evidence`(N3)。取舍(§8a.7):簇按(当前项目证据数降序、簇 id 升序)稳定排序;只有当前项目证据数 ≥ 1 的簇才入选;最多 5 簇、每簇最多 8 条摘录;单条摘录 ≤ 2KiB(collect 时已截断,不在此改写);整份输出 > 48KiB 时从末尾整簇丢弃,`truncated.clusters_dropped = n`〔**A4 订正 #8**:`clusters_dropped` 另计「因证据被单条丢弃而丢光的簇」〕;没有可给的簇 → 空 `clusters` + `reason=no_clusters`。
- R20-16.9 输出 canonical JSON,键集合固定:`{digest_id, expires_at, agent, reason, clusters: [{alias, kind, evidence: [{alias, excerpt}], other_evidence}], truncated: {clusters_dropped}}`〔**A4 订正 #8**:`truncated` 键集合改为 `{clusters_dropped, evidence_dropped}`,二者恒在、恒为非负整数〕。证据别名 `e1…eN` 在整份 digest 内唯一,簇别名 `c1…`;`excerpt` 用固定的不可信标记包裹(§8a.5,标记文本登记在 `src/contracts/rsi.ts`)。输出**不含**路径、项目名、项目 key、会话 id、`sig_id`。`reason` ∈ `ok|no_project|project_excluded|attribution_unknown|no_clusters`。
- R20-16.10 **槽位与槽位锁**:存活上限用 20 个固定槽位 `s00.json` … `s19.json`(`.state/rsi/digests/` 下只有这些合法文件名)实现;同一槽位的全部生命周期操作(预留、发布、放弃、清理、`--revoke`、ingest 读取与消费)**只在持有槽位锁 `digests/lock` 时进行**,持锁期间只做目录列举、`readFileSafe` 读、写临时文件、rename、unlink 与 fsync,不做聚类、复扫等计算(持锁时长为毫秒级)。槽位锁用 A1 的锁库(R20-5.2–5.5 同一实现:nonce、TTL 回收、`isAlive`、每个写出口前 `assertHeld()`),路径 `<realpath(stateDir)>/rsi/digests/lock`;锁序 `rsi/lock` → `digests/lock`,任何持有 `digests/lock` 的代码都不得再取 `rsi/lock`。获取:最多等 2 秒(每 50ms 试一次),仍拿不到 → 退出 4 `locked`(`--revoke` 同样)。**协议**:①预留(持锁):先清理(删内容已过期的槽位、删「预留超过 10 分钟仍未发布」的槽位),再取序号最小的空位写入预留文件 `{reserved: <token>, at}`(token = 16 位随机十六进制,同时记在本进程内存);无空位 → 退出 4 `RSI_NOT_RUN reason=digest_backlog`。②计算与复扫、最终复核(不持锁)。③发布(持锁):读本槽位,内容必须仍是本进程的预留 token(否则说明已被回收,放弃:退出 4 `RSI_NOT_RUN reason=policy_changed`,不碰该槽位);是 → 临时文件写完 → fsync → rename 覆盖本槽位 → fsync 目录。④放弃(持锁):只在本槽位内容仍是本进程 token 时删除。检查与 rename / unlink 在同一次持锁内完成,**在锁互斥成立时**旧持有者不能覆盖或删除新持有者的文件。**保证强度如实继承 A1**:A1 锁在陈旧锁回收时有已登记的双持有窗口(§20.5「A1 实装后订正」:回收前复读不是条件删除,`assertHeld()` 不是 fencing),在锁可被回收(R20-5.5:持有 pid 已不存在,或锁文件为空 / 内容损坏超过 10 秒宽限——后者不要求原进程已死,例如创建锁文件后、写完内容前被暂停)且两个进程并发回收、精确交错时可能出现。该窗口内可能发生的后果限于:①某个 digest 或预留被误删或被覆盖(可用性,对应 agent 重新 `rsi digest` 即可);②一次 `--revoke` 或清理对某份 digest 未生效(撤销本就是尽力,R20-16.12)。**隐私闸不依赖槽位锁的严格互斥**(其中策略指纹比对发生在第 3 步持槽位锁期间,但其有效性不以互斥为前提):ingest 的授权策略指纹、逐条归属复核、严格批次、复扫与提交前最终复核(R20-16.15 第 1、8、9、11、12 步)照常执行;digest 的输出复扫与最终复核(R20-16.11)同样不经槽位锁。
- R20-16.11 **输出前复扫与最终复核**(设计稿 §8a.3、§9):①对整份输出 JSON 文本跑当前规则的 pass2,并过路径泄漏闸(`guardOutput`:HOME、`KIT_TMP`、状态目录、仓库根的绝对路径);任一命中 → 退出 3 `RSI_DIGEST_REJECTED reason=rescan_hit|output_leak`,不写 digest 文件、不输出任何字节〔**A4 订正 #8**:对「证据摘录里出现受保护路径」这一种情形,① 的「整份拒」被 R20-16.11-a 取代为「先中和、仍命中则丢该条证据」;整份输出的 pass2 与 `guardOutput` 本身不变,作最后兜底〕。②随后**最终复核**:重读用户配置(L-base + L-session)、状态(含 `STOP`)、purge journal 是否存在、快照清单代次,重算 `session_policy_fp`,并对当前项目**重新执行 R20-4.3 / R20-4.4 的元数据归属判定**(根路径身份 `(dev, ino)` 与归属结果);与开始时任一不同 → 退出 4 `RSI_NOT_RUN reason=policy_changed`(可重试),不写、不输出。③通过后写 digest 文件(R20-16.13),**写成功后才输出**;写失败 → 退出 3 `RSI_FAIL_CLOSED reason=internal`,不输出。最终复核到输出之间仍有尽力窗口(用户在此期间改配置),只能缩小、不能消除;已进入会话上下文的数据收不回(设计稿 §8a.3)。
- R20-16.11-a **路径中和与单条证据闸**(A4 订正 #8;2026-11-04 真实机验收发现:会话摘录里普遍带 HOME 下的绝对路径,脱敏只去秘密不去路径,R20-16.11 ① 的整份拒使 S1 在真实机器上几乎总失败;存量约 1.6 万条信号已带路径,只在采集时改写救不了存量,故在**组装时**处理)。用户 2026-11-04 拍板。
  ① **中和**:从信号存储读出、聚类取舍之后、出 JSON 之前,对每条**当前项目**证据的 `excerpt_redacted` 做纯函数路径中和:HOME 的绝对路径前缀 → `~`;仓库根(`io.repoRoot` 与 `[rsi].repo`)→ `<repo>`;状态目录 → `<state>`;`KIT_TMP` → `<kit_tmp>`(占位常量 `RSI_DIGEST_PATH_PLACEHOLDERS`,登记在 `src/contracts/rsi.ts`)。每个根连同其 realpath 一并处理;多个根重叠时取最长者(如仓库在 HOME 下 → `<repo>`)。**按路径段边界匹配**:根之前的字符不得是路径段字符(字母 / 数字 / `_ . - + @ % ~`),根之后必须是结尾、`/` 或非路径段字符;所以 HOME 为 `/h/ab` 时 `/h/ab2/x` 不被改写(它仍含 HOME 子串,会被 ② 拦下)。摘录原文在信号库里不变;`aliases` 仍指向 `sig_id`,ingest 读到的摘录仍是信号库原文(R20-16.8)。
  ② **单条丢弃**:中和后的摘录(包上不可信标记、按其在输出里的 JSON 形态)仍会被 `guardOutput`(R20-16.11 ① 的禁止路径集合)拦下 → **只丢这一条证据**,计入 `truncated.evidence_dropped`;丢弃发生在排序与「每簇 ≤ 8 条」截取之前,被丢的不占名额。某簇的当前项目证据因此全部丢光 → 该簇不入选,计入 `truncated.clusters_dropped`(与 > 48KiB 整簇丢弃共用同一计数);其它采集中项目的计数 `other_evidence` 不受影响。**已知边界**:路径匹配(中和与 `guardOutput` 同)按码元精确比较,不做大小写折叠与 Unicode 归一化,也不解 URL 编码;大小写不敏感卷上摘录里改了大小写或 NFD 形态的 HOME 路径既不会被中和也不会被闸拦下——属威胁模型外(与 R20-3.5.6 一致),不在 R20-16.28 的验收内。**pass2 命中不在此列**:种子 / 规则命中仍按 R20-16.11 ① 与 R20-16.24 整份拒(秘密进了信号库说明脱敏规则有漏,不静默吞掉)。
  ③ **兜底不变**:整份输出仍跑 pass2 与 `guardOutput`,任一命中仍退出 3 `RSI_DIGEST_REJECTED reason=rescan_hit|output_leak`、无文件、无输出(覆盖非摘录字段的路径、中和实现缺陷等)。
  ④ **取代范围**:本条只取代 R20-16.11 ① 中「证据摘录里的受保护路径 → 整份 `output_leak`」这一种后果,以及 R20-16.8「摘录原样」、R20-16.9 `truncated` 键集合、R20-16.24「植入 HOME 路径 → `output_leak`」对摘录字段的适用;R20-16.11 ①(pass2 与 `guardOutput` 的整份检查)、②、③ 其余部分不变。
- R20-16.12 **作废**:digest 一次性(ingest 成功或被拒都消费它,R20-16.16)、24 小时过期。另有三条作废路径:①`rsi digest --revoke`:持槽位锁删除全部槽位文件(含预留),不拿 `rsi/lock`、不需要 TTY、不看授权状态(须能在 worker 持 `rsi/lock` 时执行),退出 0;被删预留的 digest 在发布时发现 token 不符而放弃(R20-16.10③);②**观察性作废**:digest、ingest、worker 任一次读到某 agent 的会话授权非 `ok`,或 `session_policy_fp` 与某 digest 记录的不同,即在持槽位锁时删除受影响的已发布 digest(尽力:拿不到槽位锁就跳过,不改变本次结果);③purge 删除整个 `digests/`(R20-3.8.3)。**边界如实写明**:用户把授权关掉再原样打开、期间没有任何 kit 调用时,kit 观察不到这次撤销;此时旧 digest 仍受 24 小时过期与 `--revoke` 约束,不宣称更强保证。
- R20-16.13 digest 文件:槽位文件 `s<NN>.json`(R20-16.10);`digest_id` = `d_` + 16 位随机十六进制(严格格式),只存在文件内容里;ingest 在持有槽位锁时按 `digest_id` 逐个读 20 个槽位查找(路径由内部构造,不接受外部路径),预留文件(`reserved`)不参与匹配。内容 `RsiDigestRecord`:`{digest_id, created_at, expires_at, agent, project_key, aliases: {e1: sig_id, …}, session_policy_fp, snapshot_generation}`。读取一律经 `readFileSafe`(`O_NOFOLLOW | O_NONBLOCK`、句柄 fstat、普通文件、`nlink == 1`、属主为当前 uid、mode 0600、解析前 64KiB 上限);`digests/` 目录本身按 R20-15.21a 同类协议校验(非链接、属主、无组 / 其他写位)。读不过 → 该文件视为无效(ingest 退出 1 `digest_invalid`;清理时跳过不删,记日志)。

#### 20.16-3 `reflect --ingest - --digest <id> --agent <a> --owner @h [--json]`

- R20-16.14 形状:`--ingest` 只接受 `-`(stdin);`--digest`、`--agent`、`--owner` 必填;与 `--run-llm` / `--gc` / `--agent` 以外的 reflect 模式参数互斥(`mode_conflict`)。stdin 是单个 JSON 对象(与 `validateReflectorOutput` 输入同形)。先读 stdin,> 64KiB → 退出 1 `RSI_INGEST_TOO_LARGE`(不拿锁、不动 digest、不占名额)〔**A4 订正 #9**:stdin 的「JSON 对象 / 条数 / schema」形状预检同属「不占名额、不动 digest」一类,见第 3a 步与 R20-16.29〕。前置:状态 `confirmed`;拿 `rsi/lock`(try-lock;拿不到 → 退出 4 `locked`,不动 digest)。
- R20-16.15 **锁内顺序**(每步失败的去向写在括号里):
  1. 重读配置与会话授权(非 `ok` → 退出 4 `RSI_SESSION_DENIED`,触发 R20-16.12② 观察性作废,不占名额);`STOP` 存在或 purge journal 存在 → 退出 4 原码。
  2. 暂存容量预检(R20-6.7:50 个 run / 50MiB,按现有 `.state/reflect/` 计):已满 → 退出 1 `RSI_STAGING_FULL`(不动 digest、不占名额)。
  3. 持槽位锁读 digest(R20-16.13 协议;拿不到槽位锁 → 退出 4 `locked`,不动 digest):不存在 / 读不过 → `digest_invalid`;过期 → `digest_expired`;`agent` 不符 → `digest_agent_mismatch`;`session_policy_fp` 与当前不同 → `digest_policy_changed`。这四种 → 退出 1 `RSI_INGEST_REJECTED`;后两种同时删除该 digest。均不占名额。 **3a. 格式预检**(**A4 订正 #9**,R20-16.29;原第 6 步前半与第 9 步的形状部分前移到此,位于预留名额**之前**):解析 stdin 全文为 JSON;非单个 JSON 对象 → `not_json_object`;提案 > 5 条 → `too_many_proposals`;对第 7 步同款证据归一化之后的文本跑 `makeReflectorOutputSchema` 形状校验(与 `validateReflectorOutput` 同一份实现 `checkReflectorShape`,输出上限同为 64KiB)不过 → `schema_invalid`(超 64KiB 的归一化文本 → `output_too_large`)。任一失败 → 退出 1 `RSI_INGEST_REJECTED reason=<子码>`,**不写名额、不消费 digest、不生成暂存**(digest 仍可再用一次)。零提案(`proposals` 为空数组)同属形状问题 → `schema_invalid`(schema 本身允许空数组,因 LLM 路径可以没有提案,所以由 ingest 在此另判,不改 schema)。归一化若使 JSON 序列化递归爆栈(深嵌套输入)→ `schema_invalid`。形状检查函数不依赖 digest / 会话 / 磁盘;依赖 digest 的校验(别名、证据复核)与 `patternQuantifiersOk`、话术、占位符、脱敏残留、回显、id 与已有规则冲突等其余校验仍按原顺序在第 5 步消费之后。
  4. **先预留名额**(UTC 日;每个声明的 agent ≤ 5、全局 ≤ 10〔**A4 订正 #9**:原为 ≤ 2 / ≤ 4〕):按日分文件 `.state/rsi/ingest-quota/<YYYY-MM-DD>.json`(日期取本次调用的 UTC 今天;不存在 = 当日零次);读经 `readFileSafe`,写经同目录临时文件 → fsync → rename → fsync 目录。超额 → 退出 4 `RSI_NOT_RUN reason=rate_limited`(不消费 digest)。当日文件读不过或过不了 schema → 只封禁当日(退出 4 `rate_limited`),不改写它;次日自然使用新文件。每次成功预留后删除早于今天的名额文件(尽力,失败不影响结果)。名额先于消费持久化:两步之间崩溃只会多耗一次名额,不会少计。
  5. **消费 digest**:持槽位锁重读第 3 步找到的槽位,内容的 `digest_id` 与 sha256 必须仍与第 3 步一致(否则该 digest 已被撤销或清理:整批拒 `digest_invalid`,名额照计,不碰该槽位);一致 → 删除该槽位并 fsync 目录。此后本次无论成败,digest 都已作废。
  6. 〔**A4 订正 #9**:原「解析 stdin;提案 > 5 条」已整体前移到第 3a 步(名额之前),条数超限的子码是 `too_many_proposals`;本步直接使用第 3a 步的解析结果,不重读。stdin 原始字节 > 64KiB 仍是命令层的 `RSI_INGEST_TOO_LARGE`(R20-16.14)。〕
  7. 证据只能是该 digest 的别名(不在 `aliases` 里 → `alias_unknown`)。提案里的证据**保持别名形态**走完第 9 步校验;本步只由 digest 记录建立受信任的「别名 → 信号」映射(信号取自信号库),第 10 步由合并器按别名机械解析。agent 提供的 `excerpt` 及任何证据文本字段一律丢弃。
  8. **逐条复核**每个被引用的 `sig_id`:信号仍在库(否则 `evidence_stale`);其 `project_key` = digest 的 `project_key`(否则 `evidence_stale`);该项目当前仍「采集中」(现算 X / U;否则 `project_excluded` / `attribution_unknown`)。
  9. `validateReflectorOutput` 全量校验(`allowedAliases` = digest 的别名集合,`excerpts` 取自第 7 步的映射),输出上限参数化为 64KiB(LLM 路径仍为 32KiB);**严格批次**:返回 `ok:false` 按其 `code` 映射子码;返回 `ok:true` 但任一 `dropped` 计数非零(`evidence_alias_unknown`、`id_conflict`、`pattern_unsafe`、`echo_detected` 等)→ 整批拒,子码取首个非零类别(按类别名字典序)。LLM 路径的单条丢弃行为不变。
  10. `mergeProposals`:按别名解析为 `sig_id`,摘录由合并器从信号库 `excerpt_redacted` 机械复制(§16);查重 / 提案 id 冲突;路径守卫模拟(`kit:reflector` 只许新增);层判定沿用 `team_project_keys`。
  11. 生成完整暂存产物(提案、`apply.patch`、`report.json`)于内存;对其完整文本复扫(pass2 + 路径泄漏闸;命中 → `rescan_hit`);容量终检:现有 + 本批 > 上限 → 退出 1 `RSI_STAGING_FULL`。
  12. **提交前最终复核**:重读用户配置、会话授权、`STOP`、状态,重算 `session_policy_fp`,并对 digest 的 `project_key` 重新执行 R20-4.3 / R20-4.4 的元数据归属判定(根路径身份与归属结果);与第 1、8 步的结果任一不同 → 整批拒 `policy_changed`。
  13. `writeStage` 写 `.state/reflect/<run_id>/`,**不 apply**;每个写出口前 `assertHeld()`。`report.json` 的证据结构与 LLM 路径一致(含 `sig_id`),保证 purge 的 taint 目标计算能找到本 run(R20-3.8.4)。
- R20-16.16 第 6–12 步的任何拒绝:整批拒,零暂存写入,退出 1 `RSI_INGEST_REJECTED reason=<子码>`;stderr 只有稳定码。`--json` 键集合固定:`{result: ok|rejected|not_run, reason, run_id, proposals}`(`run_id` 与 `proposals`(提案 id 列表)只在 `ok` 时非空)。
- R20-16.17 **`g0_` 子码表**(落实 R21-12.9「A4 落地时登记」):ingest 拒绝 `reason` 的封闭集合,登记在 `src/contracts/rsi.ts` 的同一份枚举:`digest_invalid`、`digest_expired`、`digest_agent_mismatch`、`digest_policy_changed`、`too_many_proposals`、`alias_unknown`、`evidence_stale`、`project_excluded`、`attribution_unknown`、`output_too_large`、`not_json_object`、`schema_invalid`、`placeholder_in_output`、`output_residual`、`hidden_chars_in_output`、`injection_suspected_local`、`id_conflict`、`pattern_unsafe`、`echo_detected`、`duplicate`、`path_guard`、`rescan_hit`、`policy_changed`。validator 的拒绝 `code` 与 `dropped` 类别经**显式映射表**换成上述子码(同一文件登记):同名的原样映射;`evidence_alias_unknown → alias_unknown`。单测钉死「validator 的全部拒绝 code 与全部 dropped 类别都在映射表里,映射值都属于本枚举」;validator 新增 code 或类别而未登记 → 该单测红。运行时遇到未登记的值映射为 `schema_invalid`,只作兜底,不替代静态覆盖。

#### 20.16-4 来源字段 `reflector.provenance`

- R20-16.18 `Proposal.reflector` 追加 `provenance: spawned | session_declared`(可选)。LLM 路径(kit 经 backends 调用)从 A4 起显式写 `spawned`;字段缺失的旧提案按原规则判(有完整后端身份才可证明,§17.4a)。
- R20-16.19 ingest 写入的 `reflector`:`backend` = 声明的 agent;`provider: "session"`;`model: "undeclared"`;`vendor: "unknown"`(`UNKNOWN_VENDOR`);`provenance: session_declared`;`run_id`;`kit_version`;`input_digest` = 被消费 digest 记录的 sha256。不写 `prompt_id`、`prompt_sha256`、`stub`、`guidance`。kit **证明不了**是哪个模型写的提案。
- R20-16.20 守卫(CI `criteria.ts` 与本地 `promote` 同一口径,CI 不得比本地宽):①`provenance = session_declared` → `REFLECTOR_SESSION_DECLARED`(厂商不可证明;不得凭跨厂商证明晋升 `advisory`;N4 的人工确认路径属于后续 `judge --ingest` 块);②**unknown 等式漏洞**:`vendor = unknown` 或 `deriveVendor(backend, provider, model) = unknown` 一律 `REFLECTOR_UNVERIFIABLE`,不再只比较两者是否相等;③`isCrossVendor`、`checkC5` 对 `session_declared` 一律视为不可证明;④`checkReflectorProposalOrigin`:`provenance` 存在但不在枚举内 → `GUARD_PROPOSAL_PROVENANCE_INVALID`;`session_declared` 的提案可以随 `kit:reflector` PR 进入 `proposals/`(它只是证据,晋升仍需 judge 与人工)。
  > **N4 订正(§20.18-8 ①)**:①③ 的「一律」读作「**无有效人工确认时**」。反思器侧有有效 `reflector.confirmed`(用户在本机 TTY 键入厂商名,R20-18.6 / 18.11)的 `session_declared` 提案得层级 `self_confirmed`,可与另一厂商的 `proven` 或 `self_confirmed` 裁判配对(R20-18.17);括号里「N4 的人工确认路径属于后续 `judge --ingest` 块」由 §20.18 兑现。②④ 不变。

#### 20.16-5 稳定码与退出码

- R20-16.21 启用 §20.3 表中 P1 预留的 `RSI_INGEST_TOO_LARGE`(1)、`RSI_STAGING_FULL`(1)、`RSI_DIGEST_REJECTED`(3)、`RSI_SESSION_DENIED`(4),新增 `RSI_INGEST_REJECTED`(1);`RSI_NOT_RUN reason=` 追加 `purge_pending`、`digest_backlog`、`policy_changed`(`rate_limited` 与 R21-12.9 共用同一枚举项)。digest 退出码:0;2;3;4。ingest 退出码:0;1;2;3(`RSI_FAIL_CLOSED`:锁失效、写暂存失败等);4。

#### 20.16-6 验收与必须覆盖的变异点(A4)

- R20-16.22 夹具矩阵(各自精确码):授权关 / 缺表 / schema 错 / agents 非子集 / 过期 / 超 90 天 / agent 未授权;且每种都断言 L0(`tick --write`)照常可跑(分层失败)。digest:`--scope` 退出 2;非 `confirmed`;purge journal 在;快照忙;backlog 满;cwd 解析不出 / 被排除 / 归属不明时摘录为 0。ingest:超 64KiB;锁被占;容量已满 / 本批写入后越界;digest 不存在 / 过期 / agent 不符 / 策略指纹变化;名额(agent 第 6 次、全局第 11 次;第 5 / 10 次仍通过〔**A4 订正 #9**:原 agent 第 3 次、全局第 5 次〕;当日名额文件损坏只封当日、次日恢复);格式预检(裸数组 / 非 JSON / schema 不合法 / 超 5 条 → 对应子码,名额文件不变、digest 仍可用,配合法提交仍扣名额的对照组);别名越界;agent 自带摘录被丢弃(落盘摘录 = 信号库原文);话术;不可见字符;回显;id 冲突;「合法 + 非法」混合批次整批拒;排除后 / purge 后 / 授权关后用旧 digest 被拒。
- R20-16.23 N3 与 X / U:其它项目只有计数、摘录 0;**X / U 不影响任何簇的入选、排序与 `other_evidence` 计数**(构造仅靠 X 证据才过门槛的簇,断言不入选)。
- R20-16.24 输出复扫:规则更新后信号里的种子命中 → digest 整份拒、无文件、stdout 为空;植入 HOME 路径 → `output_leak`〔**A4 订正 #8**:植入**证据摘录**里的 HOME / 仓库根 / 状态目录 / `KIT_TMP` 路径不再是 `output_leak`,见 R20-16.28;植入非摘录字段、或中和后仍残留于整份输出的路径,仍 `output_leak`〕。截断:> 48KiB 整簇丢弃、`clusters_dropped` 正确、排序稳定。
- R20-16.25 确定性交错(注入点):digest 读完快照后、输出前分别发生撤销授权 / 新增排除 / `rsi stop` / purge / 项目根目录被删后重建 / 项目根换成符号链接 → `policy_changed` 或原码,无输出、无文件;ingest 第 8 步之后、第 13 步之前同样六种 → 整批拒、零暂存。崩溃注入:名额已持久化、digest 未删 → 恢复后名额多计一次、digest 仍可用一次;digest 已删、暂存未写 → 无残留。安全读取:digest / 名额文件换成符号链接、FIFO、硬链接、超大文件 → 无效,不跟随、不挂住。槽位:19 个槽位已占、两个 digest 并发预留 → 恰一个成功、另一个 `digest_backlog`;预留后崩溃留下的预留文件 10 分钟后被清理;ABA 交错——A 预留后暂停超 10 分钟、槽位被回收并由 B 预留 / 发布,A 恢复后发布与放弃都不改动 B 的文件;清理者读到过期 digest 后、删除前槽位被复用(在锁互斥成立时不可达;用真实 A1 锁实现做多进程争用,断言正常争用下清理与预留不交错;陈旧锁回收的双持有窗口按上条登记为残余,不做「不可达」断言,另以注入双持有的确定性测试证明其后果只限 R20-16.10 列出的两类、隐私闸照常拒绝,注入场景包括「持锁 pid 已死」与「活进程创建空锁后暂停超过 10 秒」两种);ingest 第 3 步后槽位被 `--revoke` 再被新 digest 复用 → 第 5 步 `digest_invalid`,新 digest 不受影响。锁序:持 `digests/lock` 的代码路径取 `rsi/lock` → 单测红。
- R20-16.26 守卫:`session_declared` → `REFLECTOR_SESSION_DECLARED`;改成 `spawned` 但缺后端身份 → `REFLECTOR_UNVERIFIABLE`;`vendor=unknown` 且推导也为 unknown → `REFLECTOR_UNVERIFIABLE`;非法 `provenance` → `GUARD_PROPOSAL_PROVENANCE_INVALID`;字段缺失、身份完整的旧提案行为不变。
  > **N4 订正(§20.18-8 ①)**:首条「`session_declared` → `REFLECTOR_SESSION_DECLARED`」限定为**无有效 `reflector.confirmed`** 的 `session_declared`;其余各条不变。
- R20-16.27 变异表(cp 备份 / 还原,每条必须红):跳过别名检查;采用 agent 摘录;跳过授权期限;X / U 剔除挪到聚类之后;跳过输出复扫;跳过最终复核;digest 不消费;名额在消费之后才写;严格批次退回单条丢弃;unknown 等式放行;`readFileSafe` 换成 `readFile`。
- R20-16.28 路径中和验收(A4 订正 #8):①摘录含 HOME 路径 → digest 成功,该处为 `~/…`,输出不含 HOME 绝对路径;含仓库根 / 状态目录 / `KIT_TMP` → `<repo>` / `<state>` / `<kit_tmp>`。②前缀冒充(HOME + 同段延伸字符,如 `…/user2`)不被改写、该条证据丢弃、`evidence_dropped` 精确计数;同簇其它证据保留(正向对照)。③某簇证据全丢 → 该簇不入选、`clusters_dropped` 计数、其余簇不受影响。④兜底:HOME 植入非摘录字段(如 `digest_id`)→ 仍整份 `output_leak`(退出 3、无文件、无输出);pass2 种子命中仍整份 `rescan_hit`。⑤变异点:去掉中和、去掉单条丢弃、段边界改成字符串前缀、去掉整份兜底闸——各自必须有测试变红(变异表 `test/rsi/a4-neutralize-mutation-table.ts`)。
- R20-16.29 **格式预检前移、名额提高、skill 写明提交格式**(**A4 订正 #9**;2026-11-05 真实机使用发现,用户 2026-11-05 拍板三项):
  ① **现场**:会话 agent(pi)第一次 ingest 送了裸 JSON 数组 → `not_json_object`;翻源码猜成 `{"proposals":[…]}` 但字段不对 → `schema_invalid`。两次都在第 4 步已预留名额(每 agent 每天 2 次),第三次 `rate_limited`,当日暂存提案 0 条。根因两个:skill 没写清提交 JSON 的确切形状;JSON 形状 / schema 校验排在「预留名额」之后,agent 一次格式错误就白耗名额与 digest 的一次机会。
  ② **新顺序**:R20-16.15 增第 3a 步「格式预检」(见该步),位于第 3 步(读 digest)之后、第 4 步(预留名额)之前。与 R20-16.14 的「> 64KiB 不拿锁、不动 digest、不占名额」同类:`not_json_object`、`too_many_proposals`、`schema_invalid`(及归一化后超限的 `output_too_large`)均**不占名额、不消费 digest**,子码沿用 R20-16.17 的枚举,退出码与 `--json` 形状沿用 R20-16.16。预检与 `validateReflectorOutput` 的形状段是**同一个函数** `checkReflectorShape`(`src/reflect/validate.ts`),参数同一份常量,两处不会漂移。**如实列举「schema」的范围**:`makeReflectorOutputSchema` 内部并非纯结构检查,它还含 `checkPatternSafety`(正则安全)、segment / singleLine 的不可见字符与伪段标签 / 代码围栏 / frontmatter 分隔线检查、同批重复提案 id、同条重复证据别名、字节上限等。决定(2026-11-05 评审后接受,不拆 schema):**`makeReflectorOutputSchema` 不过一律在 3a 判 `schema_invalid`,不占名额**,不拆 schema。理由:这些都是不依赖 digest / 会话 / 磁盘的纯函数,第 9 步的全量校验照样拦截;名额防的是暂存写入与滥用,而被 3a 拦下的提交没有任何一条能走到暂存。仍在消费之后(拒绝时名额与 digest 照旧已消耗)的:`patternQuantifiersOk`(量词总数 ≤ 2)、话术 / 占位符 / 脱敏残留 / 不可见字符的内容扫描(`injection_suspected_local`、`placeholder_in_output`、`output_residual`、`hidden_chars_in_output`)、回显、id 与已有规则或暂存提案冲突、`duplicate`、`pattern_unsafe`、路径守卫,以及依赖 digest 的别名越界、证据复核(`alias_unknown`、`evidence_stale`、`project_excluded` 等)。第 3 步(digest 状态)先于 3a:digest 不存在、过期、agent 不符、策略指纹变化时仍先报 digest 子码。
  ③ **名额**:`RSI_INGEST_QUOTA_PER_AGENT` 由 2 提到 **5**,`RSI_INGEST_QUOTA_GLOBAL` 由 4 提到 **10**(`src/contracts/rsi.ts`)。本契约与设计稿 §8a.4 / §8a.7 中所有「≤ 2 / ≤ 4 / 第 3 次 / 第 5 次」的写法,一并读作「≤ 5 / ≤ 10 / 第 6 次 / 第 11 次」。尽力护栏的性质不变(R20-16.15 第 4 步、设计稿 §8a.4)。
  ④ **skill**:`skills/agent-kit-rsi/SKILL.md` 写出完整可复制的提交 JSON(顶层 `{"proposals":[…]}`、逐字段约束、一个最小合法例子),并写明「裸数组、缺 `proposals`、多余字段、零提案都会被拒」;「被拒绝时」分三段(格式类可用同一 digest 重交;digest 前置失败按子码区分是否已删 digest;消费之后的内容类已扣名额需重取 digest),并区分命令层 `RSI_INGEST_TOO_LARGE`(原始字节 > 64KiB)与 `output_too_large`(归一化后超限)。`observations` 本版 ingest 不使用(只写报告的 LLM 路径字段),skill 写「本版不要提交」。单测 `test/rsi/a4-skill-doc.test.ts` 从真实 SKILL.md 提取代码块并钉死:示例 JSON 必须通过 `checkReflectorShape` 与完整 `validateReflectorOutput`(`dropped` 为空)且恰好 1 条提案,skill 里写的名额数字必须等于 `RSI_INGEST_QUOTA_*`,skill 提到的拒绝码必须属于 R20-16.17 枚举。零提案、缺字段、多字段在 3a 被拒(`schema_invalid`,不占名额)。
  ⑤ **验收与变异点**:格式预检——裸数组 / 非 JSON / schema 不合法 / 超 5 条各一条,断言子码正确、名额文件不变、digest 仍可用,并有合法提交仍扣名额并暂存的对照组;名额边界——每 agent 第 5 次通过、第 6 次 `rate_limited`,全局第 10 次通过、第 11 次 `rate_limited`。变异点(`test/rsi/a4-mutation-table.ts`):形状预检挪回预留之后(`format-precheck-after-quota`);名额常量改回 2 / 4(`quota-per-agent-back-to-2`、`quota-global-back-to-4`);skill 示例 JSON 改坏一个字段(`skill-example-broken`)——各自必须有测试变红。
  ⑥ **同步修订的既有断言**:`> 5 条提案` 的用例由「digest 已消费、名额已计」改为「digest 仍可用、名额不变」(条数上限属于形状,前移到 3a);名额用例的次数按新常量。其余既有用例与变异表不变。

#### 20.16-8 A4 实装订正(2026-11-02,PR #40 合入后;编号 A4i-n)

1. **A4i-1(R20-16.14、16.21)**:`reflect --ingest` 读 stdin 时流出错(不是正常 EOF)→ 退出 3 `RSI_FAIL_CLOSED reason=stdin_unreadable`;已读到的前缀一律不用。此时尚未拿锁、未动 digest、未占名额。`stdin_unreadable` 追加进 §20.3 稳定码表的 `RSI_FAIL_CLOSED reason=` 一行(用户 2026-11-02 定)。
2. **A4i-2(R20-16.15 第 13 步)**:ingest 写的暂存 `report.json` 里 `ReflectRunReport.mode` 取值追加 `ingest`(原 `dry|stub|llm`)。
3. **A4i-3(R20-16.16)**:`--json` 的固定结果对象在两类非提案原因时的取值:暂存容量满(第 2、11 步)→ `{result: "not_run", reason: "staging_full"}`,stderr `RSI_STAGING_FULL`,退出 1;stdin 超过 64KiB → `{result: "rejected", reason: "output_too_large"}`,stderr `RSI_INGEST_TOO_LARGE`,退出 1。`run_id` 为 `null`、`proposals` 为空。
4. **A4i-4(R20-16.5、16.14)**:采集被阻断(`collect_blocked`:排除或 overlay 配置损坏,R20-2.8)时,digest 与 ingest 都退出 4 `RSI_NOT_RUN reason=collect_blocked`,零写入。
5. **A4i-5(R20-16.12①)**:`rsi digest --revoke` 成功时 stdout、stderr 都为空,退出 0。

以上 2–5 是实现时补的约定,用户 2026-11-02 定「按现状补进契约」。

#### 20.16-7 评审记录

2026-11-02 方案评审(Pi GPT-6.1 Sol,只读):9 条(高 2、中 6、低 1)全部采纳——digest 输出前与 ingest 提交前的最终复核及尽力窗口的如实表述(R20-16.11、16.15 第 12 步、16.25);先剔除 X / U 再聚类与计数(R20-16.7、16.23);digest 绑定 `session_policy_fp`、三条作废路径与边界(R20-16.4、16.12);名额先于消费持久化(R20-16.15 第 4–5 步);暂存容量预检与终检(第 2、11 步);严格批次(第 9 步);L-base 占位不动、独立 `RsiSessionSchema`(R20-16.1);digest / 名额文件走 `readFileSafe`(R20-16.13);§20 通用输出约定加 A4 例外(见该处标注)。

2026-11-02 条文评审(第一轮,Pi GPT-6.1 Sol):方案评审 9 条已落实;新提 6 条(高 1、中 5)全部采纳——最终复核重新执行项目归属判定(R20-16.11②、16.15 第 12 步、16.25);存活上限改为 20 个固定槽位的独占预留协议(R20-16.10、16.13);名额按 UTC 日分文件、损坏只封当日(R20-16.15 第 4 步);证据保持别名形态过 validator、合并器按别名解析(第 7、9、10 步);拒绝码与 dropped 类别的显式映射表与静态覆盖单测(R20-16.17);会话授权两阶段判定、取值唯一(R20-16.2、16.3)。

2026-11-02 条文评审(第二轮,Pi GPT-6.1 Sol,限定范围):5 条闭合;新提 1 条(中)采纳——槽位生命周期的 ABA 竞争:全部槽位操作只在槽位锁 `digests/lock`(A1 锁库、毫秒级持有、锁序 `rsi/lock` → `digests/lock`)内进行,发布 / 放弃 / 消费在同一次持锁内核对本次 token 或内容哈希(R20-16.10、16.12、16.13、16.15 第 3、5 步),验收补 ABA 交错(R20-16.25)。

2026-11-02 条文评审(第三轮,Pi GPT-6.1 Sol,限定范围):新提 1 条(中)采纳其备选建议——槽位锁沿用 A1 锁库,明确继承其陈旧锁回收的尽力保证,登记该窗口的后果只限可用性与尽力撤销、隐私闸不经槽位锁(R20-16.10);验收改为真实锁争用 + 注入双持有的后果断言,不再宣称「不可达」(R20-16.25)。未改用 `flock`:Node 无原生接口,需引入原生依赖。

2026-11-02 条文评审(第四轮,Pi GPT-6.1 Sol,限定范围):后果范围判为准确;新提 1 条(中)采纳——双持有窗口的触发条件改为「锁可被回收(pid 已死,或空 / 损坏锁超过 10 秒宽限,不要求原进程已死)+ 并发回收 + 精确交错」,措辞改为「隐私闸不依赖槽位锁的严格互斥」,验收补「活进程创建空锁后暂停」注入(R20-16.10、16.25)。

### 20.17 产出到达用户:待审判定、提醒一次、`rsi dismiss`、doctor D17(A6,契约先行;A6 实装后订正)

来源:设计稿 §11「产出怎么到达用户」与 §14 A6 行;§20.10 A6 行;§20.9 第 12 条(D17 归 A6,`auto` 状态 V1 再加);Q13 = A(「首次 L0 完成后提示一次」放 A6)。方案经 Pi 评审 1 轮(高 3、中 6,全部采纳,见 20.17-9)。本节只扩展,对冻结条款的改动一律写成订正(20.17-8)。

#### 20.17-1 三个集合:暂存、待审、待通知(唯一实现 `src/rsi/pending.ts`)

- R20-17.1 **暂存 run**:沿用 R20-3.3.3 / R20-4.5 的既有口径(证据非空、全部归属「采集中」、未 tainted;手动 `reflect --run-llm` 与 `reflect --ingest` 的 run 都算),`rsi status` 的 `counts.staged_runs / staged_proposals` 含义不变。
- R20-17.2 **待审 run** = 暂存 run ∧ `report.json` 过 `ReflectRunReportSchema` ∧ `report.run_id` 等于目录名 ∧ 不在 `dismissed.json` 里。归属每次按**当前**排除与索引现算(R20-4.6):写下排除后、worker 尚未持锁 taint 之前,命中的 run 已不计入;项目根消失(变 U)同理。不能证明归属的一律不计入。读不了 / schema 不过 / id 不符的 run 不计入,另计 `unreadable_runs`。
- R20-17.3 **待通知 run** = 待审 run ∧ `report.mode = ingest` ∧ 不在 `notice.json` 的已通知集合里。只有会话交回的 run 走提醒;手动 `reflect --run-llm` 的结果用户已在前台看到。
- R20-17.4 **读取协议**:枚举 `<stateDir>/reflect/` 的直接子项至多 1000 个(超过 → 本次待审 / 待通知视为「未知」,status / D17 报 `run_scan_truncated`,提醒不发);目录项按名字升序;每个 `report.json` 经既有只读安全读取(不跟随符号链接、普通文件、`nlink = 1`、≤ 1 MiB);单次扫描总读取 ≤ 16 MiB,超出同「未知」。错误只映射稳定原因,不记录原始异常文本。三个集合由 `src/rsi/pending.ts` 一处计算,hint、status、提醒、dismiss、D17 都调用它;`pending.ts` 的 import 闭包只读(不含 `safe-fs`、hooks-fs、子进程)。待通知集合只有提醒与 status / D17 的 `notice_full` 判定需要,hint 不读 `notice.json`。
- R20-17.4a **扫描结果类型**:`{ known: true, staged, pending, toNotify, unreadable } | { known: false, reason: run_scan_truncated | run_scan_budget }`。各入口对 `known: false` 的映射(不得当作零或空集合):status 的 `counts.pending_runs / pending_proposals / unreadable_runs` 为 `null` 并加 warning `<reason>`;D17 的同名 facts 为 `null`、采集面 `warn` `<reason>`;hint 本次空输出(零写入,不记去重标记);提醒不发、不记账;`rsi dismiss`(具名与 `--all`、干跑与 `--write`)退 4 `RSI_NOT_RUN reason=run_scan_incomplete`,零写入。

#### 20.17-2 `rsi dismiss <run_id>... | --all [--write] [--json]`

- R20-17.5 前台命令,默认干跑(列出将忽略的 run_id 与数量),`--write` 才写。`--all` 与具名 run_id 互斥 → `RSI_USAGE reason=mode_conflict`;都没有 → `mode_conflict`;run_id 格式不符、重复 → `unknown_arg`。
- R20-17.6 **状态**:`off` → 退 4 `RSI_NOT_RUN reason=off`;`armed`、`confirmed`、`stopped` 均可执行(管理已有暂存产物;状态表订正见 20.17-8 ①)。不受 `KIT_AUTO_RSI` 影响(前台命令,同 R20-1.6 末句)。
- R20-17.7 **语义**:只写 `.state/rsi/dismissed.json`,不删、不改任何 run 目录与 promote 产物。忽略**只停止提醒与待审计数,不释放暂存容量**(R20-17.15 的满区闸照旧按物理暂存计)。具名 run 不是待审 → 退 4 `RSI_NOT_RUN reason=run_not_pending`,零写入(同一批里有一个不是待审即整批拒)。`--all` 时集合 = 锁内现算的待审 run 全体;锁内集合与干跑展示不同时照锁内集合写,输出给出实际 run_id 与数量(忽略是无害方向,不用 `stale_plan`);没有待审 run → 退 0、`result=unchanged`、零写入。
- R20-17.8 **`dismissed.json`**(0600,strict schema:`schema_version`、`runs: [{run_id, at}]`,按 `run_id` 升序、唯一,≤ 1000 条):写入时顺带移除目录已不存在的条目;移除后仍超上限 → 退 4 `RSI_NOT_RUN reason=dismiss_full`,零写入。文件损坏(不是普通文件、权限过宽、schema 不过)→ 写路径退 3 `RSI_FAIL_CLOSED reason=dismissed_invalid`,**不覆盖、不重建**;只读路径(hint、status、提醒、D17)按「无已忽略」计数(保守多算,不是授权),status / D17 报 warn `dismissed_invalid`。
- R20-17.9 **锁与 taint**:顶层拿 `rsi/lock` 一次(R20-5.4),内部服务接受锁句柄、提交前 `assertHeld()`;拿不到 → 退 4 `RSI_NOT_RUN reason=locked`。dismiss 是**窄记账写入**:不承担 R20-4.7 的 taint 前置(它不提交任何信号、run 或 promote 内容,待审判定本身按当前规则过滤 X / U),订正见 20.17-8 ②。
- R20-17.10 `--json` 固定键集 `{result: dry|dismissed|unchanged, runs: [run_id…], count}`;人读输出只含 run_id 与数量,不含路径、提案正文。

#### 20.17-3 提醒一次

- R20-17.11 **位置与时机**:根入口在命令返回、命令自身的锁全部释放之后,与 update 的提示同一流程(`src/update/launcher.ts`),但与 update 提示、RSI 顺带调度各自隔离异常(任一失败不影响另两者;不持 `rsi/lock` 调 update 流程)。实现 `src/rsi/notice.ts`。
- R20-17.12 **触发条件(全部满足才进入)**:stdin 与 stderr 都是 TTY;不是 R20-1.6 的任一跳过情形(`KIT_AUTO_RSI=0`、`KIT_RSI_CHILD=1`、CI 变量为真);本次命令不是 `rsi poke`、`rsi hint`、钩子入口;状态为 `confirmed`(有效确认、无停止标记);配置无 collect block;不存在 `purge-journal.json`。任一不满足 → 零读 `reflect/`、零写入、不拿锁。`armed` / `stopped` 下一律不提醒(状态表的自动写入边界,R20-1.3)。
- R20-17.13 **两行提示**(stderr,各一行,不改命令退出码):
  - `RSI_COLLECTION_STARTED projects=P excluded=X`:`confirm.baseline_pending = false`(首次 L0 已完成)且 `notice.json` 的 `collection_started_for` 不等于当前确认记录的标识(确认时刻)。重新 `rsi confirm` 后,下一次首次 L0 完成时再提示一次;P / X 与 hint 同口径现算。
  - `RSI_PROPOSALS_READY runs=N proposals=M`:N、M 只计待通知 run(R20-17.3);N = 0 不输出。
    两行可同时出现,先采集、后提案。都不含路径、run_id、提案正文。
- R20-17.14 **记账**:先写后印。非阻塞试拿 `rsi/lock` 一次:拿不到 → 本次不提示、不记账;拿到 → 锁内重算、写 `.state/rsi/notice.json`(0600,strict:`schema_version`、`proposals_notified: [run_id…]`(升序唯一,≤ 1000,写时移除目录已不存在的)、`collection_started_for: string | null`)→ 放锁 → 打印。承诺是「每个 run **至多一次**尝试展示」:写完后崩溃或 stderr 写失败会漏提示,不会重复提示。`notice.json` 损坏 → 不覆盖、不重建,本次与之后都不提醒,status / D17 报 warn `notice_invalid`(损坏走「不满足触发条件」分支,不写放弃日志;见 A6 订正 #1)。
- R20-17.14a **`notice_full` 的唯一谓词**(提醒、status、D17 共用,`src/rsi/pending.ts`):令 S = `proposals_notified` 中目录仍存在的 run_id,T = 本次待通知集合;`notice_full` 成立当且仅当 |S ∪ T| > 1000。原文件超过 1000 条但清理后不超过、或恰好 1000 且 T 为空,都**不是** full。full 时:提案提示不发、不加入任何 run_id;采集开始提示**不受影响**(仍按 R20-17.13 判定、照常记 `collection_started_for` 并打印),写入时 `proposals_notified` 只做清理不新增。
- R20-17.15 **预算**:尽力 ≤ 200ms(同 R20-3.2.1 的「尽力」口径,不含 Node 启动与单次系统调用);读取上限同 R20-17.4;每读完一个文件检查一次,超出即放弃且**此后零记账写入**(超时不留下迟到的 `notice.json` / tmp);唯一例外是 A6 订正 #1 的一行放弃日志。失败一律静默,不输出到终端。

#### 20.17-4 hint 与 status

- R20-17.16 **hint 的 M**:改为待审提案数(排除已忽略的 run),订正见 20.17-8 ③;其余计数与模板不变。
- R20-17.17 **暂存区达到 run 上限**:暂存 run 目录数(含全部 mode,只数目录、不扫字节)≥ 50 时,hint 的输出换成一行 `agent-kit RSI: 暂存区已达 50 个 run 上限,新提案会被拒收;详情见 agent-kit rsi status`(≤ 200 字节,30 分钟去重窗口同 R20-3.3.2)。hint 不递归扫字节:50 MiB 闸只在 `reflect --ingest` 判定(A4 已实现 `RSI_STAGING_FULL`);hint 不输出这行**不等于**暂存区未满。提示文字不得暗示 `rsi dismiss` 能释放容量。
- R20-17.18 **status 追加**(人读与 `--json` 同步;既有键不改):`counts.pending_runs`、`counts.pending_proposals`、`counts.dismissed_runs`、`counts.unreadable_runs`、`counts.gc_candidates`(见下)、`staging.run_limit_reached: boolean`(目录数口径)、`staging.bytes_checked: false`(status 同样不扫字节,显式说明未检测);`warnings[]` 追加 `run_scan_truncated`、`dismissed_invalid`、`notice_invalid`、`notice_full`。`gc_candidates` 由**纯只读**的 GC 计划模块给出:把 `src/reflect/gc.ts` 的计划部分拆到 `src/reflect/gc-plan.ts`(不 import `safe-fs`),执行器与 status 共同依赖它;status 的只读闭包审计(`test/rsi/readonly-zero-write.test.ts`)不放宽。计划失败 → `null` + warning `gc_plan_failed`,不改退出码。GC 只回收不含暂存提案的过期 run(§17.7 不变)。

#### 20.17-5 doctor D17「rsi」

- R20-17.19 `DOCTOR_CHECK_IDS` 改为 17 项(订正见 20.17-8 ④)。D17 由两个只读探测合成:
  - **采集面**(`collection`),按 §20.2 的配置结果判,不以 `state` 为前提:用户配置文件不存在或没有 `[rsi]` → 本面 `n_a`、`result=absent`;`[rsi] enabled = false` → 本面 `n_a`、`result=disabled`;使状态为 `off` 的配置问题(R20-2.7 的 `cfg_*`、`repo_invalid` 等)→ `fail`,`result` 为该原因码;collect block(R20-2.6–2.8 的 `overlay_invalid`、`exclude_invalid`,状态仍照算为 `armed` / `confirmed`)→ `fail`,`result` 为该原因码,不论状态;`stopped`、`armed`、熔断打开 → `warn`;state / 索引 / 计数读不了或 schema 不过 → `fail`;暂存达到 run 上限、`unreadable_runs > 0`、`run_scan_truncated`、`dismissed_invalid`、`notice_invalid`、`notice_full` → `warn`;其余 `ok`。
  - **钩子面**(`hooks`,与 RSI 开关无关,R20-15.4):私有状态区 `~/.local/state/agent-kit/hooks/` 不存在 → 本面 `n_a`;账本或标记不安全 / schema 不过(R20-15.21a)→ `fail`;存在残留 journal → `warn` `hooks_residue`(不判漂移,不恢复、不清理);pi 扩展已登记但文件 sha 与账本指纹不符 → `warn` `hooks_drifted`(`SYNC_DRIFTED` 语义:只报不修);目标被改到账本登记的节点已不在 → `warn` `hooks_drifted`;其余 `ok`。
  - **合成**:两面都 `n_a` → D17 `n_a`;否则取严重度最高的一面(`fail > warn > ok`),`result` 取该面的原因码,并列时采集面优先。`facts`:`state`、`projects_collecting`、`projects_excluded`、`pending_runs`、`pending_proposals`、`staging_run_limit_reached`、`hooks.claude|codex|pi`(`installed | not_installed | unknown`)、`hooks_residue`(数量);全部过 doctor 的路径闸,无绝对路径、无用户名、无提案正文。
- R20-17.20 **只读**:D17 不拿任何锁、零写入、不清理残留。钩子面经新的只读模块 `src/io/hooks-read.ts` 读取(同 R20-15.14 / 15.21a 的安全协议;只含读);`hooks-fs.ts` 的读取改为复用它。doctor 只许 import `hooks-read.ts`,不许 import `hooks-fs.ts`(eslint 闸同 R20-15.6 的做法,订正见 20.17-8 ⑤)。私有状态区目录本身不安全 → D17 `fail`,doctor 整体退出码按 §19 既有「fail 项」规则,不新增顶层 fail-closed。
- R20-17.21 V1 再加的 `auto` 状态(§20.9 第 12 条)本节不做。

#### 20.17-6 技能与稳定码

- R20-17.22 `agent-kit-rsi` 技能第 5 步改为:成功后在对话里告诉用户「已暂存 N 条提案,run=<run_id>」(设计稿 §11 的主通道);并说明 `rsi dismiss` 只停止提醒、不删除。
- R20-17.23 **新稳定码**:顶层(0) 信息行 `RSI_PROPOSALS_READY`、`RSI_COLLECTION_STARTED`(只在 R20-17.12 条件下的 stderr,不改退出码);`RSI_NOT_RUN reason=run_not_pending|dismiss_full|run_scan_incomplete`(退 4);`RSI_FAIL_CLOSED reason=dismissed_invalid`(退 3)。并入 R20-3.0 总表与枚举(同一提交);`dismiss` 从 P1 预留桩改为真子命令(`RSI_P1_RESERVED_SUBCOMMANDS` 去掉 `dismiss`)。顺带订正总表里过时的「P1 预留(不实现)」行(A4 订正 #2 已启用其中各码,表行未改)。

#### 20.17-7 验收与必须覆盖的变异点(A6)

- R20-17.24 **自动化端到端(验证机,假 HOME)**:合成 pi 会话文件 → 钩子入口 `rsi poke` → 自动 L0 → 下一次 `rsi hint` 出计数 → 模拟 S1:`rsi digest --json` → 固定提案 JSON 经 `reflect --ingest -`(不 spawn 任何 LLM)→ `rsi status` 待审 1 → 一个 TTY kit 命令后 stderr 恰好一次 `RSI_PROPOSALS_READY runs=1 proposals=k`(且首次 L0 后恰好一次 `RSI_COLLECTION_STARTED`),再跑一次都不再出现 → `rsi dismiss --all --write` → status 待审 0、D17 `pending_runs=0`、run 目录字节不变。全程 exec 审计:kit 进程不 spawn 任何 LLM CLI。
- R20-17.25 **负向矩阵**:
  - 提醒:非 TTY、`KIT_AUTO_RSI=0`、CI、`KIT_RSI_CHILD=1`、`armed`、`stopped`、collect block、purge journal 在场 × 各一次 → 零读 `reflect/`、零锁、零写入(写审计桩为 0);锁被占 → 不提醒不记账;`notice.json` 损坏(`notice_invalid`)→ 不覆盖、不重建、不提醒;`notice_full` → 不发提案提示、不新增已通知 run,采集开始提示仍按 R20-17.14a 先记账后打印(允许清理既有条目);超时 → 零写入。
  - 归属:ingest 后写下排除、不跑 worker → hint / status / 提醒 / D17 都不计入;项目根消失同理;`report.run_id` 与目录名不同 → 不计入、dismiss 拒。
  - dismiss:`off` 拒;具名非待审整批拒;`dismissed.json` 损坏写路径退 3 且文件字节不变;上限;TAINTED 已落盘但摘录未清完时运行 dismiss → 只写 dismissed.json,不碰 run。
  - 扫描未知:reflect/ 下 1001 个子项、总读取超 16 MiB → status / D17 为 `null` + warning,hint 空输出,dismiss(具名 / `--all`)退 4 `run_scan_incomplete` 且零写入。
  - `notice_full`:原始满但可清理、恰好满且无新增、新增后超限三种;满时采集开始提示照常。
  - D17 配置:`confirmed + overlay_invalid`、`confirmed + exclude_invalid` → `fail`;显式 `enabled=false` → `n_a`/`disabled`。
  - D17:输出无绝对路径(用含用户名的假 HOME 断言);只读(写审计为 0、无锁文件);钩子残留报 `hooks_residue` 不报漂移;pi 漂移报 `hooks_drifted`。
- R20-17.26 **必杀变异**(表 `test/rsi/a6-mutation-table.ts`,验证机执行):待审判定漏掉 dismissed;待审判定漏掉当前 X / U 过滤;`run_id` 与目录名不核对;提醒不记账(重复提示);先印后写;提醒在非 TTY / `armed` / `stopped` 下输出;超时后仍记账;`notice.json` 损坏被当空重建;dismiss 删或改 run 目录;`dismissed.json` 损坏被覆盖;hint 达上限仍用旧模板;D17 输出绝对路径;D17 写文件或拿锁;doctor import `hooks-fs.ts`;status 的只读闭包引入 `safe-fs`。
- R20-17.27 **真实会话验收(需用户在场,另行确认)**:真实 pi 会话结束 → 下个会话开始收到提示 → 用户一句话触发 S1 → agent 在对话里告知 run。依赖 A5 的三家形状核实(生产形状现全是「假设」,`--install --write` 被闸住),不在 A6 PR 内完成;登记为待用户在场的真实环境验收。

#### 20.17-8 对冻结条款的订正(随本节生效)

- ① **R20-1.3 状态表**:`armed`、`stopped` 两行「允许写」追加 `rsi dismiss --write` 对 `.state/rsi/dismissed.json` 的写入;`confirmed` 行已含 `.state/rsi/**`。提醒(R20-17.14)只在 `confirmed` 写 `notice.json`。
- ② **R20-4.7**:持 `rsi/lock` 的写入方中,`rsi dismiss --write` 与提醒记账是**窄记账例外**:它们只写各自的记账文件,不提交信号、run、promote 内容,不承担 taint 前置;其它持锁写入方的 taint 义务不变。
- ③ **R20-3.3.3 的 M**:由「证据全部归属采集中且不是 tainted 的暂存 run 里的提案数」改为「待审 run(R20-17.2)里的提案数」,即再排除已忽略的 run。
- ④ **§19 doctor**:「`checks` 恒 16 项」改为 17 项;§20.8.1 对照表第 12 行同步。
- ⑤ **R20-15.6 / §20.15-11 第 3 条**:hooks 的私有状态区与目标仍只有 `hooks-fs.ts` 能写;新增的 `hooks-read.ts` 只读,doctor 与 `hooks-fs.ts` 共用,eslint 闸把 doctor 对 `hooks-fs.ts` 的 import 列为违规。
- ⑥ **R20-3.3.1 hint 的读取集合**:在「仅限」清单后追加:`<stateDir>/reflect/` 的直接子项列举与每个 run 的 `report.json`(受 R20-17.4 上限)、`.state/rsi/dismissed.json`;hint 不读 `notice.json`、不读 run 里的其它文件。
- ⑦ **R20-3.3.3 计数来源**:「全部由 `counts.json` + 当前配置 + 当前索引现算」对 M 改为「由 `src/rsi/pending.ts` 按 R20-17.2 现算」;N、K、P、X、n、U 的来源不变。
- ⑧ **R20-4.5 计数投影**:「由每个持锁写入方在提交时重算并写入」对 `rsi dismiss --write` 与提醒记账不适用(窄记账例外,不写 `counts.json`)。
- ⑨ **R20-5.1 锁矩阵**:追加资源 `.state/rsi/dismissed.json`(写方 `rsi dismiss --write`,持 `rsi/lock`;读方 hint、status、提醒、D17,不拿锁)与 `.state/rsi/notice.json`(写方提醒记账,非阻塞试锁;读方 status、D17,不拿锁);暂存区读方里 `rsi status(只读 counts.json)` 的限定删除(status 经 `pending.ts` 读 `report.json`)。

#### 20.17-9 评审记录

方案 v1 经 Pi (GPT-6.1 Sol) 评审,意见全部采纳:①待审判定补当前 X / U 归属与 `run_id` 一致(R20-17.2);②提醒只在 `confirmed` 且继承 R20-1.6 跳过条件(R20-17.12);③dismiss / 提醒与 taint 协议的关系写成窄记账例外并订正 R20-4.7(R20-17.9、20.17-8 ②);④暂存 / 待审 / 待通知三集合分开,既有 staged 字段不改含义(R20-17.1–17.3);⑤满区提示不暗示 dismiss 能释放容量、字段改为 `run_limit_reached` 并显式 `bytes_checked:false`(R20-17.17–17.18);⑥notice 容量满的行为与扫描上限、顺序(R20-17.4、17.14);⑦200ms 改为尽力预算 + 读取上限 + 超时后零写入(R20-17.15);⑧D17 拆采集 / 钩子两面、残留不当漂移(R20-17.19);⑨GC 计划拆成只读模块、不放宽 status 闭包审计(R20-17.18)。契约文本复评(第 2 轮):上轮 9 条中 8 条闭合;新提中 5 条全部采纳——扫描未知的各入口映射与 `run_scan_incomplete`(R20-17.4a);D17 采集面按配置结果判、collect block 一律 `fail`、`disabled` 为 `n_a`(R20-17.19);hint 读取集合与计数来源订正(20.17-8 ⑥⑦);R20-4.5 投影义务的窄记账例外与 R20-5.1 锁矩阵(⑧⑨);`notice_full` 唯一谓词(R20-17.14a)。终审(第 3 轮):5 条闭合;新提中 1 条(R20-17.25 把 `notice_full` 与损坏合写成「不覆盖、不提醒」,与 R20-17.14a 相反)已采纳拆开。

#### 20.17-10 A6 实装订正

A6 实装(`src/rsi/{pending,dismiss,notice,project-stats}.ts`、`src/reflect/gc-plan.ts`、`src/io/hooks-read.ts`、`src/rsi/hooks/inspect.ts`、`src/doctor/rsi-face.ts`)中发现契约讲不通或未写明的地方,逐条订正如下(编号 A6i-n;不弱化 §20.17 的任何不变量)。

- A6i-1 **稳定码总表**:见 R20-3.0 总表后的「A6 订正 #1」——并入 A6 新码、删除过时的「P1 预留(不实现)」行(其所列 A4 已启用的码并入对应行),枚举与总表同一提交。
- A6i-2 **记账文件的读写形状(取代 R20-17.8 / R20-17.14 的隐含假设)**:`dismissed.json` / `notice.json` 的读取字节上限取 1 MiB(`RSI_ACCOUNT_FILE_MAX_BYTES`,须容得下 1000 条最长合法 run_id 的 canonical 序列化,保证「写出的都读得回来」;原先隐含的小上限会把合法产物判坏)。`notice.json` 的**读取形状**条数上限放宽到 20000(`RsiNoticeReadSchema`),写出形状严格 ≤ 1000(`RsiNoticeSchema`)——否则「原文件超过 1000 条但清理后不超过不是 full」(R20-17.14a)永远到不了 `notice_full` 谓词。`dismissed.json` 读写都严格 ≤ 1000(超出 = 损坏 `dismissed_invalid`)。
- A6i-3 **提醒放弃写一行日志(用户 2026-11-03 拍板「加一行日志」,由 A6 订正 #1 落实)**:原 A6 实装不写日志,理由「`log.jsonl` 属快照提交协议」只对持锁改写成立;无锁单行追加是 R20-5.1 锁矩阵单列的写法(poke、worker 的 `skipped_locked` 先例),不属于快照清单。现行规则见 20.17-11。
- A6i-4 **超时后零写入的边界(R20-17.15)**:截止时间在提醒入口建立一次、贯穿锁前与锁内,不重新计时;每次读取后复核;`writeAccountingFile` 在每个写点的 `assertHeld()` 之后、实际写入之前再复核,超出即抛、此后零写尝试(已创建的 `notice.json.tmp` 属超时之前的写入,下次写入时清理)。**释放自己持有的 `rsi/lock` 不算记账写入**,超时后仍执行。不用 `Promise.race` 式超时。
- A6i-5 **扫描因时间预算放弃**:提醒的 200ms 预算在 `scanPending` 中超出时复用 `run_scan_budget`(`known: false`),按 R20-17.4a 提醒不发、不记账。
- A6i-6 **扫描范围**:`scanPending` 只读 `counts.staged` 里属「暂存 run」(R20-17.1)的 run 的 `report.json`(其它目录只列举、不读);暂存 run 的目录不存在或不是真实目录计入 `unreadable_runs`。`known: true` 结果另带 `runDirs`(`reflect/` 下非点开头真实目录数)与 `dirNames`(供 `notice_full` 与清理);`known: false` 结果另带 `runDirs`(`staging.run_limit_reached` 即便扫描未知也能判定)。
- A6i-7 **hint 满区行(R20-17.17)**:只在 `confirmed` 状态、且扫描已知时输出;以「`reflect/` 下非点开头的真实目录数 ≥ `RSI_STAGING_MAX_RUNS`」判定,优先于 K / M / n 的输出门槛;`armed` 保持原模板;扫描未知 → 空输出。R20-17.7 末句「满区闸照旧按物理暂存计」指向 R20-17.15 有误(17.15 是提醒预算);正确口径是 R20-17.17 的 run 目录数提示与 A4 `reflect --ingest` 的 `RSI_STAGING_FULL` 容量闸。
- A6i-8 **D17**:顶层 fail-closed 映射(`FAIL_CLOSED_BY_RESULT`)改为**绑定检查项**:D17 的任何 `fail` 一律走 §19 既有「fail 项」(退出 1),不再靠 result 字符串的拼写规避。D17 采集面补充的 result:`index_invalid`(索引损坏)、`snapshot_busy`、`state_unreadable_rsi`(其它读取失败)与 R20-17.19 列出的原因码并存;钩子面补充 `hooks_target_unsafe`(目标本身读取不安全:只报不修,该 agent 事实为 `unknown`)。多个 warn 并存时 `result` 取固定顺序的第一个(`stopped`、`armed`、`breaker_open`、`staging_run_limit`、`unreadable_runs`、`run_scan_truncated`、`run_scan_budget`、`dismissed_invalid`、`notice_invalid`、`notice_full`),其余列入 `items`。`facts` 的钩子键字面为 `hooks.claude` / `hooks.codex` / `hooks.pi`。D17 不在「状态区不安全则跳过」的 `STATE_DEPENDENT` 清单内(钩子面自己判断私有区安全)。残留判定包含 `txn/*.tmp`;标记在、账本缺且无 journal 兜底视为 `hooks_ledger_invalid`。
- A6i-9 **`rsi dismiss` 不 recover**:窄记账例外(订正 ② ⑧)下 dismiss 不做 `recoverUnderLock` / `resumeTaint`;读 `counts.json` 遇写入方崩溃遗留的未完成提交 → `RSI_SNAPSHOT_BUSY`(退 4),由下一个写入方的 recover 清理。具名 run 已在 `dismissed.json` 里 = 不是待审 → `run_not_pending`。
- A6i-10 **status 新键**:`counts.dismissed_runs` = 有效 `dismissed.json` 的条目数;配置 `off` 时新键全 0 / `false`;`staging` 为顶层新键(`run_limit_reached`、`bytes_checked: false`)。
- A6i-11 **提醒的接线**:`launchAndSchedule` 中提醒是独立的第三个 `try`,位于 update 提示 / 调度之后、RSI 顺带调度之前(免得与后台 worker 抢 `rsi/lock`);TTY 判据为 stdin 与 stderr(R20-17.12),与顺带调度的 stdin / stdout 判据不同。

- A6i-12 **`dismiss_full` 与 `notice_full` 在默认扫描上限下不可达(用户 2026-11-03 拍板:保留为防御码)**:扫描只认 `reflect/` 的至多 1000 个直接子项(R20-17.4),而 `dismissed.json` 写入时只保留「目录仍存在」的条目、`notice_full` 的 S ∪ T 也只含目录仍存在的 run,二者都是目录集合的子集,故合并后的条数不可能超过 1000;契约要求的两个判定因此只在放宽上限的测试缝(`scanLimits`)下可构造。实现仍按契约保留这两条路径(防御性,且谓词为唯一实现 `noticeFull`);定论:两码保留为防御码(将来放宽扫描上限时生效),谓词测试继续经测试缝 `scanLimits` 覆盖;默认配置下不出现属预期,不是缺陷。
- A6i-13 **`rsi dismiss` 干跑遇 `dismissed.json` 损坏**:R20-17.8 只规定写路径退 3、只读路径按「无已忽略」;干跑若照「无已忽略」列出一批 run,而 `--write` 必退 3,就预告了一个不可能执行的写入。A6 实装:干跑同样退 3 `RSI_FAIL_CLOSED reason=dismissed_invalid`(零写入)。
- A6i-14 **D17 钩子面的优先级**:`inspectHooks` 先判残留 journal(`hooks_residue`,不判漂移、各 agent 事实记 `unknown`),残留清理后才会看到 `hooks_drifted`;D17 因此不会同时报两者。
- A6i-15 **阶段一端到端用 claude 会话夹具**:R20-17.24 写「合成 pi 会话文件」,但 pi 会话的生产形状仍是「假设」(R20-17.27 / A5 形状核实),A3 的 L0 夹具只有 claude 的完整会话形状;`test/rsi/a6-e2e.test.ts` 阶段一据此用 claude。真实 pi 会话验收仍归 R20-17.27。

- A6i-16 **R20-17.12 跳过清单有两处实现(债)**:环境类跳过在 `src/rsi/skip.ts`(`autoSkip`,与 poke / hint / worker / 顺带调度共用),命令类跳过(`rsi poke` / `rsi hint` / `__rsi`)在 `src/rsi/notice.ts` 的 `isHookCommand`;`rsi confirm` / `rsi purge` 不在清单内——它们返回后 `evaluate` 会因状态变化立即返回,跳过只是省一次读,属性能优化而非正确性,故不加。注意 `confirm` / `purge --write` 之前已有待通知 run 时,命令后仍会提醒,这是契约行为(清单之外不跳过)而不是回归。
- A6i-17 **`RSI_FILE_OWNER` 留在 `lock-read.ts`(已知债)**:该常量是 `.state/rsi/` 下固定文件的属主 / 权限口径,已被 pending / read-state / observe / notice 等共用、与锁语义无关;最小改法是新建 `src/rsi/owner.ts` 并由 `lock-read.ts` 原样 re-export。本块未动(无关重构),随下次触碰 `lock-read.ts` 时处理。

#### 20.17-11 A6 订正 #1(提醒放弃日志、GC 计划子码;用户 2026-11-03 拍板)

- ① **提醒放弃日志**:提醒在「本应提醒却没提醒成」时追加一行 `log.jsonl`:`{at, trigger: notice, action: skipped, code}`,`code ∈ locked | over_budget | write_failed | not_eligible | internal`(`not_eligible` = 锁内复检时触发条件已不满足;`internal` = 配置就绪之后的意外异常,含记账已完成而 stderr 写失败——此时 `notice.json` 已记、不会重复提示)。跳过分支(R20-17.12 的非 TTY、环境跳过、钩子命令、配置不可用、锁外判定不满足触发条件,含 `notice.json` 损坏)与「没有要说的」**不写**。
- ② **写法**:锁已释放(或从未拿到)之后,无锁 `O_APPEND` 单行追加(R20-5.1 锁矩阵);只在 `rsi/` 通过只读安全校验(`rsiDirReadonly`)时写,不建目录、不修权限、0600;日志写失败吞掉,不改命令退出码与 stderr。超时(`over_budget`)同样写这一行,不受 R20-17.15 预算约束(用户选「每次放弃都记一行」)。
- ③ **去重**:写前以句柄级安全读取(属主 / 权限 / 非链接,≤ 256 KiB)读 `log.jsonl`,30 分钟内已有同 `code` 的 `trigger=notice` 行 → 不追加;读不了 / 不安全 → 不写(宁可少记;超过 256 KiB 视同读不了,直到持锁写入方按 R20-6.7 截断);行内 `at` 无法解析或晚于当前时间 → 视为不重复。追加以 `O_NOFOLLOW` 打开(校验与追加之间末级被换成符号链接 → 不写)。由此提醒的读集合追加 `log.jsonl`(只在放弃分支读)。
- ④ **GC 计划子码**:`rsi status` 新增顶层键 `gc_plan_error: reference_scan_failed | root_unreadable | root_not_real_dir | internal | null`,与 warning `gc_plan_failed` 同时出现;由 `ReflectGcError.code` 白名单映射(未知码、非 `ReflectGcError` → `internal`),不输出异常消息。warning 名与 `RSI_STATUS_WARNINGS` 不变;status 键集测试同提交更新。
- ⑤ **验收**:每个放弃分支恰好 1 行且过 `RsiLogLineSchema`、无路径;30 分钟内同码重复放弃不追加,不同码各 1 行;跳过分支零写(不建 `log.jsonl`);`rsi/` 缺失 / 不安全零写;`log.jsonl` 不安全(符号链接 / 权限过宽)零写;日志失败不改结果;GC 三种失败各对应子码、未知 → `internal`、成功 → `null`、异常消息不出现在输出里。变异:去掉去重 → 红;跳过分支也写 → 红;`rsi/` 不安全仍写 → 红;子码映射写死 `internal` → 红。

### 20.18 `judge --ingest`:人工确认的自报裁决(N4,契约先行;实装后订正)

来源:设计稿 `docs/design-auto-rsi.md` §7.2、§7.3、§8a.6、§15 决定 N4;§20.10 占位表 `judge --ingest(P2)` 行;R20-16.20 / R20-16.26 对 N4 的预留(「N4 的人工确认路径属于后续 `judge --ingest` 块」);§21(v3.1)对个人层与 N4 的表述。**用户 2026-11-03 拍板(选择框,本节不重开)**:①N4 = B:新增 `judge --ingest`,接收会话 agent 交来的 judge 裁决,契约放宽为「人工确认的自报厂商」;②人工确认 = 本机 TTY 当场确认(展示自报厂商 / 模型与裁决摘要后,要求用户输入厂商名才写入;非 TTY 拒绝;不做 PR 四眼);③两侧(反思器、裁判)都可自报,但必须是不同厂商且都不是 `unknown`,晋升账与所有展示醒目标明哪一侧是自报;④个人层也接受人工确认的自报裁决(取代 §21 的「N4 对个人层不再需要」,见 20.18-6 与 20.18-8)。方案经 Pi 评审(见 20.18-10)。本节只扩展;对既有条款的改动一律写成订正(20.18-8)。

**一句话边界**:「人工确认的自报」= 用户在本机 TTY 里亲手键入了厂商名(裁判侧:键入的须与会话 agent 声明的一致;反思器侧:厂商由用户键入)。**术语统一**:本节、`vendor.ts` 头注释、R20-16.20 ① 一律写「人工确认的自报(用户在本机 TTY 键入,kit 证明不了)」;`vendor.ts` 头注释与 contracts #26 的「用户不能自己声明厂商」仍成立——它禁止的是用配置 / 覆盖层声明厂商以绕过跨厂商检查,而人工确认路径不进入「可证明」层级(`proven`),只进入明确分开的 `self_confirmed`(订正 ⑬ 给该注释加例外指针)。它**不是**核验,也不是 kit 对厂商的证明;kit 没有任何办法证明会话 agent 背后是哪家模型。本节只让「亲手确认过的自报」在晋升与展示里有一个明确、可审计、不会与「可证明」混淆的位置。威胁模型沿用 R21-1.8:防 kit 自己出错与误用,不防同 UID 的主动伪造(能写 `.state/` 的进程本来就能改任何暂存文件);TTY 判据只是尽力区分人与脚本(同 R20-3.6.4,有 shell 的 agent 可以开伪终端),**不是安全边界**。输出与文档只许称「kit 路径可追踪」,不得写「防篡改」「已证明」(沿用 R20-7.4)。

#### 20.18-1 三个层级与固定标签

- R20-18.1 **厂商证据层级**(`VendorTier`,封闭枚举,登记在 `src/contracts/vendor.ts`):`proven`(kit 复算得出:反思器 `spawned` 路径的 §17.4a、裁判 `spawned` 路径的 C5 全部检查)、`self_confirmed`(**人工确认的自报**:本节 R20-18.6 的 TTY 确认产物)、`none`(不可证明:`session_declared` 且无有效确认、`unknown`、校验不过)。晋升与 C5 只认前两者,且两侧必须同时有层级(R20-18.17)。
- R20-18.2 **固定标签常量**(同一处登记,所有展示面引用同一常量,不得各写各的字面):`SELF_REPORT_LABEL_JUDGE` =「判官侧:人工确认的自报(kit 无法证明其厂商)」;`SELF_REPORT_LABEL_REFLECTOR` =「反思器侧:人工确认的自报(kit 无法证明其厂商)」;`VENDOR_PROVEN_LABEL` =「厂商由 kit 复算证明」。展示面清单(R20-18.20 定义,R20-18.27 逐项验收):`judge --ingest` 确认屏与摘要、`judge` 摘要、`promote --run` / `promote --rule` 的 stdout / `--json`、`report.json`、`pr-body.md`。

#### 20.18-2 命令面

```
agent-kit judge --ingest - --run <run_id> [--write] [--replace] [--json]
agent-kit judge --confirm-reflector --run <run_id> [--proposal <id>]… --write [--json]
```

- R20-18.3 **互斥与形状**:`--ingest`(只接受 `-` = stdin)与 `--confirm-reflector` 互斥;两者都与 `--run-llm`、`--allow-egress`、`--max-calls`、`--strict` 互斥(`JUDGE_USAGE reason=mode_conflict`,退出 2);`--run` 必填(`missing:--run`);`--replace` 只与 `--ingest --write` 同用;`--proposal` 只与 `--confirm-reflector` 同用(缺省 = 该 run 内所有需要确认的提案);未知参数 `unknown_arg`。其余数字 / 参数解析沿用 `parseDecimalUint` 与既有严格解析。**`judge` 既有模式(`--run-llm` 干跑 / 真跑)的参数与退出码不变;对不含有效 `reflector.confirmed` 的提案,行为与输出也不变,仅有两处追加例外**:①`--json` 摘要的提案条目增一个键 `judge_provenance`(R20-18.20 ④);②新写入的 `spawned` 记录显式带 `provenance: "spawned"`(R20-18.13);另含 R20-18.21 登记的一处行为翻转(已确认反思器侧的 `session_declared` 提案此后可被 `judge --run-llm` 评审)。`JUDGE_USAGE` 只用于本节两个新模式(既有用法错仍是原来的 `agent-kit judge: …` 文本,退出 2)。
- R20-18.4 **默认干跑**(`--ingest` 无 `--write`):读 stdin、过 R20-18.7 ①–⑥ 的全部**只读**校验(含即时闸、规则哈希核对、合理性检查),打印计划(每条提案的 id、层、裁决枚举、是否需要反思器侧确认、`freeze=deferred`),**不要求 TTY、不拿锁、不读 `kit.toml` / HEAD、零写入**。用途:会话 agent 可在**没有 TTY** 的环境里自行预检 JSON,再请用户在自己的终端里带 `--write` 重跑。预检通过不构成任何授权。干跑退出 0;校验不过同样走 `JUDGE_INGEST_REJECTED`(退出 1),使 agent 能看到原因。`--confirm-reflector` 没有干跑,缺 `--write` → `JUDGE_USAGE reason=write_required`。
- R20-18.5 **TTY 门**(仅 `--write`;先于隐私闸与一切文件 / 配置读取,含 stdin、暂存区、`[rsi]` 配置):以读写方式打开控制终端 `/dev/tty` 成功,且该句柄 `isatty`;**确认屏与全部提示都写到这个句柄,确认输入也只从它读**——不用 stdout、stderr,也不用 stdin(stdin 被 payload 占用;`--ingest` 的 stdin 是 TTY → `JUDGE_USAGE reason=stdin_is_tty`(`--confirm-reflector` 不读 stdin,不受此约束),以免把「人在终端里粘贴」与「管道交来的 payload」混成同一通道)。因此 stdout 保持干净,`out=$(agent-kit judge --ingest - --run … --write --json)` 之类的脚本捕获拿到的只有 `--json` 结果。打不开(无控制终端:典型是会话 agent 的无 TTY 工具进程;或无 `/dev/tty` 的平台)→ `JUDGE_USAGE reason=not_tty`,退出 2,零写入、不读 stdin。**IO 出口**:控制终端的打开与行读取只允许经新的 `src/io/tty.ts`(`openControlTty()`、`readLine(handle, maxBytes, deadline)`、`write(handle, text)`;§5 出口表追加「唯一控制终端出口」一行,eslint 以 `/dev/tty` 字面量与 `node:tty` 的引用限定它;命令层经依赖注入拿到,测试注入假句柄与时钟)。`rsi confirm` 等既有 TTY 命令(从 stdin 读,R20-3.6.1)**不迁移**,本节不改它们;新原语不得读环境变量绕过 TTY 判据。TTY 判据只是尽力区分人与脚本(R20-3.6.4)。
- R20-18.6 **确认流程**(`--ingest --write`;每步失败的去向写在括号里;全部展示与提示写 `/dev/tty` 句柄,R20-18.5):
  1. **展示**(不持锁;只含枚举、id、哈希前 12 位、计数——**由 kit 从校验后的枚举值构造,不引用 payload 里的任何自由文本**,`notes` 已丢弃;整份输出过 R20-3.5.2 同口径的控制字符 / bidi 清洗与泄漏闸,命中 → 退出 3 `JUDGE_FAIL_CLOSED reason=output_leak`,不读输入):首行 `SELF_REPORT_LABEL_JUDGE`;`run=<run_id> proposals=N payload=<sha 前 12 位>`;每条提案一行 `proposal=<id> layer=<team|personal> verdict=<> overfit=<> injection=<bool> conflicts=<n> prediction=<required|not_required>`;`declared agent=<> vendor=<> model=<>`(声明者:会话 agent);反思器侧状态行:`reflector proven vendor=<v>` / `reflector self_confirmed vendor=<v>` / `reflector session_declared UNCONFIRMED`;`--replace` 时每条被替换的提案另列旧记录摘要行(旧 verdict / overfit / injection / declared 厂商与模型 / confirmed_at),让用户看清替的是什么。
  2. **裁判侧确认**(从句柄读一行,上限 128 字节,单次机会,每次提示 120 秒无输入视为放弃):提示用户键入自报的**厂商名**。**比对规则**:去掉行尾 `\n` / `\r\n`,去首尾 ASCII 空白,ASCII 大写折成小写,然后与 `declared.vendor` 做**逐字节全等**;含非 ASCII 字节、控制字符、超长、空、EOF、不等 → 放弃(`JUDGE_CONFIRM_DECLINED`,退出 1,零写入)。不重试、不提供默认值、不接受「y / yes / 回车」;**kit 不把用户的键入内容写进** stdout、stderr、日志、审计(终端自身的 termios 回显是用户看得见的,不在此约束内;验收只断言 kit 的输出通道)。
  3. **反思器侧确认**(仅当本批存在「`layer = team` ∧ `reflector.provenance = session_declared` ∧ 无有效 `reflector.confirmed`」的提案时才问;`personal` 层提案不问——它没有晋升语义,R20-18.24):展示该 run 的 `reflector.backend`(A4 写入的声明 agent)与**可选厂商清单**(`BUILTIN_VENDORS`,用户无需猜拼写),提示用户键入**产出这些提案的会话**的厂商名,再键入模型串(R20-18.9 的 token 规则);**一次键入覆盖本批全部此类提案,前提是「同一 run 内的 `session_declared` 提案必属同一次会话」**——A4 每次 ingest 新建 run(新 `run_id`,R20-16.15 第 13 步),不复用 run;该前提写进契约并加防回归验收(R20-18.27:构造同 run 含两个不同 `input_digest` 的 `session_declared` 提案 → 反思器侧确认拒绝一次覆盖,`JUDGE_INGEST_REJECTED reason=schema_invalid`,防止将来 ingest 复用 run 时无声打破)。**这两个值都是用户键入的,不是 agent 的声明**——A4 的 ingest 没有反思器自报字段(`model: "undeclared"`,R20-16.19),此刻唯一知道那次会话是哪家模型的是用户。写入的 `reflector.confirmed.model` 就是键入值;厂商行**空行 = 跳过**:反思器侧保持未确认(`REFLECTOR_SESSION_DECLARED` 仍在),裁判记录照写,摘要追加 `reflector_unconfirmed=<n>`;厂商非空但不是规范厂商、或模型串为空 / 非法 → 放弃(退出 1 `JUDGE_CONFIRM_DECLINED`)。键入的反思器厂商与 `declared.vendor` 相同 → 退出 1 `JUDGE_INGEST_REJECTED reason=same_vendor`(零写入)。**合理性检查两侧各做一遍**(R20-18.9 `declared_vendor_conflict`):裁判侧用 `declared.model` + `declared.agent`,反思器侧用键入的模型串 + `reflector.backend`。
  4. **加锁与指纹复核**(R20-18.7):用户输入全部通过之后才取锁;锁内重算「展示指纹」,与第 1 步不同 → 退出 1 `JUDGE_CONFIRM_STALE`,零写入(用户须重跑看新内容,同 R20-3.6.3)。展示指纹 = sha256(canonical JSON:`run_id`、payload 的 sha256、每条提案 `{id, 提案文件字节 sha256, 规则文件字节 sha256, 层, 现有 judge 状态(none / spawned / session_confirmed + 其 binding), reflector 确认状态}`、`declared`)。键入的反思器值不在指纹里(它在展示之后才产生),但写阶段**重新验证**「哪些提案需要反思器侧确认」仍成立(跳过 / 确认的决定只对展示时的集合有效)并过同一套合理性检查。
  5. **写入**(R20-18.8)。
- R20-18.7 **锁与锁内顺序**:持 `rsi/lock`(try-lock,不排队;拿不到 → 退出 4 `JUDGE_NOT_RUN reason=locked`)的条件与 `judge --run-llm` 的 `lockGate` 完全相同(`[rsi]` 未启用且状态树确定独立 → 不拿锁、不建 `.state/rsi/`;此时靠第 4 步的提案文件字节指纹兜底并发)。**不拿 `reflect/llm.lock`**(本命令不调用任何 LLM、不 spawn 子进程;`judge --run-llm` 持 `rsi/lock` 整段评审,二者在 `rsi/lock` 上互斥,锁序 `rsi/lock` → `reflect/llm.lock` 不变)。**不占 A4 的 digest 槽位与 ingest 名额**(人在 TTY 前就是速率限制),也**不触发** R20-16.12② 的观察性作废(它不是 §20.16 的 ingest)。顺序:①参数与 TTY 门(R20-18.5);②隐私闸 `privacyCheck`(`[rsi]` 配置为 on 时;`cfg_*` / `repo_invalid` / `overlay_invalid` / `exclude_invalid` → 退出 3 `RSI_FAIL_CLOSED`);③读 stdin(> 64 KiB → `JUDGE_INGEST_REJECTED reason=input_too_large`,不拿锁);④payload 校验(R20-18.9);⑤即时闸(只读版:run 内证据的 X / U 归属,命中 → 退出 1 `RSI_RUN_TAINTED` / `RSI_RUN_ATTRIBUTION_UNKNOWN`,与 `judge` 现有闸同码);⑥读暂存提案与规则、核对 `rule_sha256` 与 `run_id`、已存在裁决检查(R20-18.8)、合理性检查;⑦(**干跑止于⑥**)展示与确认(R20-18.6 第 1–3 步);⑧取锁 → `assertNoPurgeInProgress`(purge 进行中 → 退出 4 `RSI_NOT_RUN reason=purge_pending`)→ `recoverUnderLock` / `resumeTaint`(同 `judge --run-llm`)→ 即时闸再过一次 → 重读提案与规则文件、重算展示指纹(R20-18.6 第 4 步)→ 读 `kit.toml [lifecycle]` 与仓库 HEAD(读不到 → 退出 3 `JUDGE_FAIL_CLOSED reason=freeze_unavailable`,与 `judge --run-llm` 同口径)→ 写入。每个写出口前 `assertHeld()`;失锁 → 退出 3 `JUDGE_FAIL_CLOSED reason=lock_lost`,此后不再写。
- R20-18.8 **写什么与覆盖规则**:只写 `.state/reflect/<run_id>/proposals/<id>.yaml` 的 **`judge`** 键(同时删除同提案的 `judge_attempts`,与既有补跑成功语义一致)和(需要时)**`reflector.confirmed`** 键,**不写别处**;每条提案**一次**临时文件 + rename(0600,沿用 `src/judge/store.ts` 的 `writeProposal`,经 safe-fs),故一条提案里的 `judge` 与 `reflector.confirmed` 同时生效或同时不生效。批内按提案 id 升序写;中途失败(写出口拒绝、失锁)→ 停止、已写的保留(每条自洽),stdout 给 `written=<k>/<n>`,退出 3。**零写入分支**(下列任一发生时暂存区字节不变、无临时文件残留):干跑;TTY 门不过;payload 被拒(整批,严格批次);即时闸 / purge / 锁拿不到;用户放弃或超时或 EOF;指纹不符;`same_vendor`;`freeze_unavailable`。**重放与覆盖**:提案已有**任何** `judge` 记录 → 整批拒 `JUDGE_INGEST_REJECTED reason=already_judged`(不覆盖可证明的 `spawned` 裁决,也不做幂等「成功」);`--replace` 只允许替换 `provenance = session_confirmed` 的现有记录(替换 `spawned` 裁决 → `already_judged`,任何情形下都不允许),且仍走完整的 TTY 确认与指纹;被替换记录的 `binding_sha256` 不保留(旧记录消失,无历史字段)。`judge --run-llm` 对已有 `judge`(含 `session_confirmed`)的提案行为不变(跳过,`not_measurable`),本节不引入「用可证明裁决升级自报裁决」的路径(待定夺 Q-N4-5)。
- R20-18.9 **payload 与校验**(仿 R20-16.14 / R20-16.15 第 6–9 步):stdin 是**单个** JSON 对象,≤ 64 KiB(先读后判,超限不拿锁);形状(`strictObject`,未知字段拒):

```
{ "schema": "judge-ingest-v1", "run_id": "<run_id>",
  "declared": { "agent": "claude|codex|pi", "vendor": "<内置规范厂商>", "model": "<模型串>" },
  "verdicts": [ { "id": "<提案 id>", "rule_sha256": "<64 位小写十六进制>", "output": { /* JudgeOutput,与 judge-v1/v2 的输出同形 */ } } ] }
```

`output` 为**全形 `JudgeOutput`**(`verdict`、`overfit_risk`、`generality`、`volatile`、`conflicts`、`injection_suspected`、`notes` 必填;`notes` 校验后丢弃,`generality` / `volatile` 同 `judge --run-llm` 不落盘)。校验按序,首个不过 → 整批拒 `JUDGE_INGEST_REJECTED reason=<子码>`(R20-18.23 封闭枚举):`schema_invalid`(含 `verdicts` 为空或 > 5 条、id 重复);`run_mismatch`(`run_id` ≠ `--run`);`proposal_unknown`(id 不在该 run 里);`proposal_unsupported`(提案不是 `op = add` 单目标,与 `judge --run-llm` 的装载约束一致);`rule_hash_mismatch`(`rule_sha256` ≠ kit 按 `judge --run-llm` 同一装载函数读出的规则文件算得的 `ruleSha256`,即裁决必须绑定评审的是**当前**规则文本);`already_judged`(R20-18.8);`declared_invalid`(`vendor` 不是内置规范厂商或为 `unknown`;`model` 折成小写后不满足 `^[a-z0-9._:@+/-]{1,64}$`);`declared_vendor_conflict`(**合理性检查**:`deriveVendor({backend: declared.agent, model})` 推出的厂商既不是 `unknown` 也不等于 `declared.vendor`——例如声明 `agent = claude` 却自报 `vendor = openai`;这只是廉价的矛盾检测,**推不出矛盾不代表可信**);`same_vendor`(**同厂商**:`declared.vendor` 与反思器侧已有层级的厂商相同;反思器侧未知时在 R20-18.6 第 3 步键入后再判);`output_too_large`、`not_json_object`、`placeholder_in_output`、`output_residual`、`hidden_chars_in_output`、`injection_suspected_local`、`conflicts_invalid`、`notes_too_long`、`prediction_invalid`(`output` 逐条复用 `parseJudgeOutput`:≤ 16 KiB、整文单个 JSON、严格 schema、`notes` ≤ 200 码点、`conflicts` 只能是 kebab id、任何字符串含 `[[REDACTED` 或 pass2 / 不可见字符 / 危险话术不干净都拒;kit 判定 `predicted`(`decidePredictionStatus`)时 `prediction` 必须合法,否则 `prediction_invalid`;非 `predicted` 时 agent 给的 `prediction` 一律丢弃,同 `judge --run-llm`)。确认屏的 `prediction=<required|not_required>` 与记录枚举的映射:`required` = kit 判定 `predicted`;`not_required` = `baseline_insufficient` 或 `not_measurable`。**推论点明**:A4 的 ingest 不写 `reflector.guidance`(R20-16.19),`decidePredictionStatus` 因而对会话提案恒不是 `predicted`——会话提案的裁决里 `prediction` 恒被丢弃、`prediction.status` 恒为 `baseline_insufficient` 或 `not_measurable`;只有 `spawned` 反思器(带 guidance)的提案才可能 `predicted`。此外**整份 stdin 文本**还要过一遍不可见字符(C1b)与 pass2 复扫(信封里的任何字符串字段也不得夹带文本)。`conflicts` 的每一项必须是 kebab id **且是仓库 / 本 run 里确实存在的原子 id**,否则整批拒 `conflicts_invalid`(严格批次,不同于 `judge --run-llm` 的静默过滤);`notes` 不落盘、不展示(落盘的只有枚举、id、哈希与 token;`declared.*` 与键入值只允许规范厂商名与 token 字符集,并加入 C8 复扫清单,R20-18.19)。严格批次:「合法 + 非法」混合 → 整批拒、零写入。

- R20-18.10 **不要求会话授权**(Pi 评审后的取舍,Q-N4-7):`judge --ingest` / `--confirm-reflector` 既不读也不判 `[rsi.session]`,`[rsi]` 启用与否行为一致——只有一种行为、一条闸:用户在本机 TTY 亲手键入。理由:①本命令没有 kit→会话的摘录出口(Q-N4-1),`RSI_SESSION_DENIED` 的语义(「kit 不把摘录交给会话」)与它不符;②用户在终端里亲手键入,比 `[rsi.session]` 的开关更强地表达了「接收这份内容」;③纯手动 §18 路径的用户不必为晋升先配置 rsi。隐私闸(R20-4.8:`privacyCheck`、即时闸、`assertNoPurge`)照常执行,不受影响。备选(`[rsi]` 启用时仍要求授权)见 Q-N4-7。
- R20-18.11 **`judge --confirm-reflector`**:不读 stdin;同样要求 TTY 门、`--write`、R20-18.7 的隐私闸 / 即时闸 / 锁序;候选提案 = 该 run 内「`reflector.provenance = session_declared` 且无有效 `reflector.confirmed`」的提案(`--proposal` 限定子集;给了不在候选里的 id → `JUDGE_INGEST_REJECTED reason=proposal_unknown`;无候选 → 退出 0,stdout `nothing_to_confirm`,零写入)。**与 `--ingest` 不同,它不限层**(用户显式指定要确认的提案)。流程 = R20-18.6 的展示(无 `declared` 与 payload 行)+ 第 3 步(不允许空行跳过:不想确认就不运行)+ 第 4–5 步;**展示指纹 = R20-18.6 第 4 步的同一公式去掉 payload 项与 `declared` 项**(即 `run_id` + 每条候选提案的 `{id, 提案文件 sha256, 规则文件 sha256, 层, 现有 judge 状态, reflector 确认状态}`),锁内重算不同 → `JUDGE_CONFIRM_STALE`。场景:会话提案用 `judge --run-llm` 由 kit spawn 一个可证明的跨厂商裁判评审,只缺反思器侧的厂商——确认后 `proven`(裁判)+ `self_confirmed`(反思器)即可通过 R20-18.17。键入厂商与已有 `judge` 记录的厂商相同(`spawned` 的 `vendor` 或 `session_confirmed` 的 `declared.vendor`)→ 退出 1 `same_vendor`。
- R20-18.12 **反思器侧确认放在同一入口的理由(推荐并已写入)**:①跨厂商是「一对」的性质,同一屏并排展示两侧、写入前就能判同厂商,避免先后两次确认之间出现不可见的中间状态;②同一把锁、同一次提案文件 rename,不存在「裁判已写、反思器没写」的半状态(`--confirm-reflector` 仅是单独补做反思器侧的出口,不是第二条语义路径);③不改 A4 已冻结的 ingest payload(R20-16.14)与 `reflector` 的既有字段。备选(另开 `reflect --confirm-vendor` 入口)被否:入口分散、需再冻结一套锁与指纹协议。

#### 20.18-3 数据形状与兼容

- R20-18.13 **`JudgeRecord` 追加判别字段 `provenance` 并增加第二种记录形式**(`src/contracts/proposal.ts`;按 §1「只允许追加可选字段」:既有形状只多一个可选判别键,新形式是新增分支;两支都是 `strictObject`,互不相容):
  - **`SpawnedJudgeRecord`** = 现有 `JudgeRecordSchema` 的全部字段与 `superRefine`(hops 链、`provider`、`vendor`……)**不变**,另追加可选 `provenance: 'spawned'`。**缺省 = `spawned`**:旧记录(无该键)继续合法且语义不变;**解析口径**:schema 层用 `preprocess` 在缺省时补键 `provenance: 'spawned'`(与 `RsiPurgeJournalSchema` 同模式),再按 `provenance` 分派到两支(`discriminatedUnion` 要求判别键必填,不能直接吃缺省);从本节实装起,`judge --run-llm` 新写入的记录显式带 `provenance: 'spawned'`(与 R20-16.18 对反思器的做法一致)。
  - **`SessionConfirmedJudgeRecord`**:`provenance: 'session_confirmed'`;`verdict`、`overfit_risk`、`injection_suspected`、`conflicts`(语义同上);`rule_sha256`(**必填**);`prediction`、`acceptance`(**必填**,由 kit 在锁内确定性构造:`decidePredictionStatus` / `buildAcceptance` / `buildPrediction`,LLM(此处为会话 agent)只贡献 `predicted` 时的四个值,同 `judge --run-llm`);`declared: {agent, vendor, model}`;`confirmation: {method: 'tty_typed_vendor', confirmed_at (ISO 时间戳), kit_version, payload_sha256, binding_sha256}`。**没有** `hops`、`provider`、顶层 `vendor`、`prompt_id`、`prompt_sha256`:类型层面杜绝把自报记录当「可证明」去读 `j.vendor` / `j.hops`——所有消费方必须先按 `provenance` 收窄(`tsc` 强制)。
  - 未知的 `provenance` 值、`session_confirmed` 记录里出现 `spawned` 独有键(或反之)→ schema 失败。`Proposal.judge_attempts` 不变,仍只在 `judge` 缺省时允许;但 `Proposal` 的 `superRefine` 里「与反思器同厂商的跳必须记 `skipped:same-vendor`(反之亦然)」一段比较的「反思器厂商」改为**有效反思器厂商**(`reflector.confirmed` 存在且结构有效时取 `confirmed.vendor`,否则取 `reflector.vendor`),否则反思器侧确认后 `judge --run-llm` 写出的 `judge_attempts` 会被自己的 schema 拒绝。该 `superRefine` 对 `session_confirmed` 分支(无 `hops` / `vendor`)不适用,须显式跳过。
- R20-18.14 **`reflector.confirmed`**(`Proposal.reflector` 追加可选键,`strictObject`):`{vendor (内置规范厂商,非 unknown), model (R20-18.9 的 token 规则), method: 'tty_typed_vendor', confirmed_at, kit_version, binding_sha256}`。**只允许在 `reflector.provenance = 'session_declared'` 的提案上出现**(出现在 `spawned` / 缺省提案上 → schema 失败 / `GUARD_PROPOSAL_CONFIRM_INVALID`);`reflector.vendor` 仍写 `unknown`、`reflector.model` 仍写 `undeclared`(R20-16.19 不变),所以**不识别新键的旧校验器仍按 R20-16.20 拒绝**(失败方向安全)。
- R20-18.15 **`binding_sha256`**:`sha256(canonicalJson({v: 1, proposal_id, run_id: reflector.run_id, reflector_input_digest: reflector.input_digest ?? null, record: <本记录去掉 confirmation.binding_sha256 的全部字段>}))`(`reflector.confirmed` 的版本把 `record` 换成 `{reflector: 提案的 reflector 去掉 confirmed 后的全部字段, confirmed: <去掉 binding_sha256 的 confirmed>}`)。写入时计算,读取 / 晋升 / CI 时重算,不等 → `*_CONFIRM_INVALID`。**强度如实写明**:它让「写入之后有人(或工具)改了裁决枚举、厂商、规则哈希、或把记录搬到别的提案 / run 上」可被机械发现,但**不是签名**——同 UID 的进程可以连同哈希一起重写(R21-1.8)。故「已人工确认」在 CI 看来是「结构与绑定自洽」,真正的人工把关是 PR 评审者看到醒目的自报标记(R20-18.20),这正是用户决定「不做 PR 四眼」所接受的边界。
- R20-18.16 **兼容矩阵**:旧 `judge`(无 `provenance`)→ 按 `spawned` 解析,所有既有 C5 / G3 行为逐字节不变;旧 `reflector`(无 `confirmed`)→ 行为不变;`session_declared` 无 `confirmed` → 与 R20-16.20 完全相同(`REFLECTOR_SESSION_DECLARED`)。**旧版本 kit / CI 读到含新键的提案** → `strictObject` 失败 → 整份提案校验红(拒,方向安全),这正是 §18.8「前向不兼容规则(硬规则)」:CI 与全部 canary 成员升到新版之前,含 `session_confirmed` / `reflector.confirmed` 的提案不得入库。`checkReflectorProposalOrigin`(`kit:reflector` PR)接受新键,但对 `reflector.confirmed` 与 `judge.provenance` 取值做同口径结构校验,非法 → 新稳定码 `GUARD_PROPOSAL_CONFIRM_INVALID`(`session_declared` 提案连同确认可随 `kit:reflector` PR 进入 `proposals/`,它只是证据,晋升仍走 `kit:promotion`,R20-16.20④ 的口径不变)。schema 落地时**同一提交**内补带 `example` 标记的合法 / 错误示例、`test/contracts/registry.ts` 登记与 `test/contracts/examples.test.ts` 的 JudgeRecord 示例块(§10.8 / §10.9 的 `Proposal` 示例追加 `session_confirmed` 与 `reflector.confirmed`;`judge --run-llm` 新写入的记录显式带 `provenance: "spawned"`),并补 A21 夹具;三处不同步则 §1 的示例测试自动红。

**示例(N4 实装,随 `src/contracts/proposal.ts` 同一提交)**。`session_confirmed` 的 `JudgeRecord`(没有 `hops` / `provider` / 顶层 `vendor`;`declared` 是会话 agent 的声明,`confirmation` 是用户在本机 TTY 键入确认的留痕)。

<!-- example:valid schema=JudgeRecord -->

```json
{
  "provenance": "session_confirmed",
  "verdict": "accept",
  "overfit_risk": "low",
  "injection_suspected": false,
  "conflicts": [],
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000007",
  "prediction": {
    "schema_version": 1,
    "metric": "exposure_rate",
    "status": "baseline_insufficient",
    "acceptance_sha256": "0000000000000000000000000000000000000000000000000000000000000009"
  },
  "acceptance": {
    "schema_version": 1,
    "method": "signature_proxy_v1",
    "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000007",
    "signature_sha256": "0000000000000000000000000000000000000000000000000000000000000008",
    "guidance_until": "2026-10-14T03:12:00Z",
    "baseline_sha256": "000000000000000000000000000000000000000000000000000000000000000a",
    "judged_at_head": "0123456789abcdef0123456789abcdef01234567",
    "frozen_at": "2026-10-14T05:40:00Z",
    "anchor_min": "2026-10-15",
    "tile_days": 7,
    "max_tiles": 4,
    "sha256": "0000000000000000000000000000000000000000000000000000000000000009"
  },
  "declared": { "agent": "codex", "vendor": "openai", "model": "example-model-id" },
  "confirmation": {
    "method": "tty_typed_vendor",
    "confirmed_at": "2026-10-14T05:41:00Z",
    "kit_version": "0.2.0",
    "payload_sha256": "000000000000000000000000000000000000000000000000000000000000000b",
    "binding_sha256": "000000000000000000000000000000000000000000000000000000000000000c"
  }
}
```

错误示例:`session_confirmed` 记录里混进 `spawned` 独有键(`hops`)——两支互不相容。

<!-- example:invalid schema=JudgeRecord -->

```json
{
  "provenance": "session_confirmed",
  "hops": [{ "hop": "codex", "vendor": "openai", "model": "example-model-id", "result": "ok" }],
  "verdict": "accept",
  "overfit_risk": "low",
  "injection_suspected": false,
  "conflicts": [],
  "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000007",
  "prediction": {
    "schema_version": 1,
    "metric": "exposure_rate",
    "status": "baseline_insufficient",
    "acceptance_sha256": "0000000000000000000000000000000000000000000000000000000000000009"
  },
  "acceptance": {
    "schema_version": 1,
    "method": "signature_proxy_v1",
    "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000007",
    "signature_sha256": "0000000000000000000000000000000000000000000000000000000000000008",
    "guidance_until": "2026-10-14T03:12:00Z",
    "baseline_sha256": "000000000000000000000000000000000000000000000000000000000000000a",
    "judged_at_head": "0123456789abcdef0123456789abcdef01234567",
    "frozen_at": "2026-10-14T05:40:00Z",
    "anchor_min": "2026-10-15",
    "tile_days": 7,
    "max_tiles": 4,
    "sha256": "0000000000000000000000000000000000000000000000000000000000000009"
  },
  "declared": { "agent": "codex", "vendor": "openai", "model": "example-model-id" },
  "confirmation": {
    "method": "tty_typed_vendor",
    "confirmed_at": "2026-10-14T05:41:00Z",
    "kit_version": "0.2.0",
    "payload_sha256": "000000000000000000000000000000000000000000000000000000000000000b",
    "binding_sha256": "000000000000000000000000000000000000000000000000000000000000000c"
  }
}
```

带 `reflector.confirmed` 的 `session_declared` 提案(`vendor` 仍写 `unknown`、`model` 仍写 `undeclared`,R20-16.19 不变;确认值是用户键入的)。

<!-- example:valid schema=Proposal -->

```json
{
  "id": "2026-10-12-001",
  "op": "add",
  "targets": ["a-rule"],
  "layer": "team",
  "rationale": "r",
  "evidence": [
    { "sig": "sig_0123456789abcdef", "project_key": "p_fedcba9876543210", "excerpt": "e" }
  ],
  "budget_delta_bytes": 10,
  "paired_retirements": [],
  "cases": [],
  "reflector": {
    "provider": "session",
    "vendor": "unknown",
    "model": "undeclared",
    "run_id": "run-0001",
    "backend": "claude",
    "provenance": "session_declared",
    "confirmed": {
      "vendor": "anthropic",
      "model": "example-model-id",
      "method": "tty_typed_vendor",
      "confirmed_at": "2026-10-14T05:41:00Z",
      "kit_version": "0.2.0",
      "binding_sha256": "000000000000000000000000000000000000000000000000000000000000000d"
    }
  }
}
```

错误示例:`reflector.confirmed` 出现在 `provenance = spawned` 的提案上(只许出现在 `session_declared` 上)。

<!-- example:invalid schema=Proposal -->

```json
{
  "id": "2026-10-12-001",
  "op": "add",
  "targets": ["a-rule"],
  "layer": "team",
  "rationale": "r",
  "evidence": [
    { "sig": "sig_0123456789abcdef", "project_key": "p_fedcba9876543210", "excerpt": "e" }
  ],
  "budget_delta_bytes": 10,
  "paired_retirements": [],
  "cases": [],
  "reflector": {
    "provider": "anthropic",
    "vendor": "anthropic",
    "model": "example-model-id",
    "run_id": "run-0001",
    "backend": "claude",
    "provenance": "spawned",
    "confirmed": {
      "vendor": "openai",
      "model": "example-model-id",
      "method": "tty_typed_vendor",
      "confirmed_at": "2026-10-14T05:41:00Z",
      "kit_version": "0.2.0",
      "binding_sha256": "000000000000000000000000000000000000000000000000000000000000000d"
    }
  }
}
```

`judge --ingest` 的 stdin 信封(R20-18.9;`output` 在信封层只要求是对象,全形 `JudgeOutput` 的强校验走 `parseJudgeOutput`)。

<!-- example:valid schema=JudgeIngestPayload -->

```json
{
  "schema": "judge-ingest-v1",
  "run_id": "run-0001",
  "declared": { "agent": "codex", "vendor": "openai", "model": "example-model-id" },
  "verdicts": [
    {
      "id": "2026-10-12-001",
      "rule_sha256": "0000000000000000000000000000000000000000000000000000000000000007",
      "output": {
        "verdict": "accept",
        "overfit_risk": "low",
        "generality": "medium",
        "volatile": false,
        "conflicts": [],
        "injection_suspected": false,
        "notes": "ok"
      }
    }
  ]
}
```

错误示例:`verdicts` 超过 5 条的上限(严格批次,整批拒 `schema_invalid`)的最简形态——这里用空数组演示同一类失败。

<!-- example:invalid schema=JudgeIngestPayload -->

```json
{
  "schema": "judge-ingest-v1",
  "run_id": "run-0001",
  "declared": { "agent": "codex", "vendor": "openai", "model": "example-model-id" },
  "verdicts": []
}
```

#### 20.18-4 守卫:单一实现,CI 与本地同口径

- R20-18.17 **唯一的证据函数**(新,`src/contracts/vendor.ts`,纯函数,无 IO):`vendorEvidence(proposal, vendorOverrides) → {ok: true, reflector: {tier, vendor, model}, judge: {tier, vendor, model}} | {ok: false, side: 'reflector'|'judge'|'pair', code}`(`model`:`proven` 取反思器记录的 `model` / 裁判最后一跳的 `model`,`self_confirmed` 取键入 / 声明值)。**它是仅有的实现**:`checkC5`、`criteria.ts` 的 `judgeChecks`、`promote --run` / `promote --rule` 的本地判据、`judge --run-llm` 的同厂商判定、`judge --ingest` 的 `same_vendor` 全部只调用它,**CI 不得比本地宽**(R20-16.20 原则)。`isCrossVendorOf` 的 JSDoc(「判据都从这里取口径」)随之改写为指向 `vendorEvidence`;`isCrossVendorOf` / `isCrossVendor` 的签名与语义保持(`session_declared` 无确认 → `false`),但除 `vendor.ts` 自身(`vendorEvidence` 在 `proven + proven` 路径内部使用)外**不再有任何文件引用 `isCrossVendorOf`**——以 import 图断言钉住,防止出现第二个「单一实现」。规则:
  1. **反思器侧**:`provenance` 缺省或 `spawned` → 现有口径(`backend` 必填、`deriveVendor` 复算等于记录的 `vendor` 且 ≠ unknown;`stub` 另判)→ `proven`;`session_declared` 且 `reflector.confirmed` 有效(R20-18.18)→ `self_confirmed`,厂商取 `confirmed.vendor`;`session_declared` 无 `confirmed` → `none`,码 `REFLECTOR_SESSION_DECLARED`;`confirmed` 无效 → `none`,码 `REFLECTOR_CONFIRM_INVALID`。**`reflector.vendor = unknown` 不再是「不可证明」的充分理由**:`self_confirmed` 时有效厂商是 `confirmed.vendor`(A4 写入的 `unknown` / `session` / `undeclared` 保持原样,旧校验器仍据此拒绝,R20-18.14)。
  2. **裁判侧**:`spawned` → 现有 C5 的全部检查(最后一跳 ok、`provider` = 最后一跳槽位、最后一跳厂商 = `judge.vendor`、`JUDGE_VENDOR_UNPROVEN` 复算)→ `proven`;`session_confirmed` 且有效 → `self_confirmed`,厂商取 `declared.vendor`;无效 → `none`,码 `JUDGE_CONFIRM_INVALID`。
  3. **配对**:两侧都有层级(`proven` 或 `self_confirmed`),两厂商都在 `BUILTIN_VENDORS`、都不是 `unknown`、两者可证明地不同 → 通过;否则 `NOT_CROSS_VENDOR`(criteria)/ `VENDOR_NOT_CROSS`(C5)。任何层级组合都可通过:`proven + proven`(今天的路径)、`proven + self_confirmed`(任一侧)、`self_confirmed + self_confirmed`——**不要求至少一侧可证明**(用户决定 ③)。
- R20-18.18 **"有效确认"的判定**(两侧同形,CI 与本地同一函数):①结构过 schema;②`vendor` ∈ `BUILTIN_VENDORS` 且 ≠ `unknown`;③`model` 满足 token 规则;④**合理性**:`deriveVendor({backend, model}, vendorOverrides)`(裁判侧 `backend = declared.agent`,反思器侧 `backend = reflector.backend`)为 `unknown` 或等于该厂商;⑤`binding_sha256` 重算相等(R20-18.15);⑥裁判侧另需 `rule_sha256` 存在(与当前规则一致由既有 `RULE_HASH_*` 判据负责)、`acceptance` / `prediction` 存在。覆盖层 `vendor_overrides` 非法 → 沿用 `VENDOR_OVERRIDES_INVALID`。
- R20-18.19 **`judgeChecks` / `checkC5` / 相关判据的具体变化**(机制写死,防止 CI 静默变宽):
  1. **码的发出**:`REFLECTOR_SESSION_DECLARED` 仅在反思器侧无有效确认时发出;**压制**规则——反思器 `self_confirmed` 时 `REFLECTOR_UNVERIFIABLE`、`REFLECTOR_BACKEND_MISSING`、`REFLECTOR_VENDOR_MISMATCH` 一律不发(它们对 `session_declared` 的 `provider = session` / `model = undeclared` 必然命中,不压制则所有已确认提案在 C5 / promote / G3 全红);这三码只对 `spawned` 反思器发出。`JUDGE_HOP_MISMATCH`、`JUDGE_LAST_HOP_NOT_OK`、`JUDGE_PROVIDER_MISMATCH`、`JUDGE_VENDOR_UNPROVEN`、`JUDGE_LAST_HOP_VENDOR_MISMATCH` 只对 `spawned` 裁判发出;`session_confirmed` 裁判无效时改发 `JUDGE_CONFIRM_INVALID`。`RULE_HASH_MISSING` / `RULE_HASH_MISMATCH`、`JUDGE_NOT_ACCEPT`、`JUDGE_INJECTION`、`REFLECTOR_STUB` 对两种来源同样适用。
  2. **CI 映射不得静默丢码**:`criteria.ts` 的 `judgeChecks` 现靠 `C5_EXTRA_REASONS` 白名单透传 C5 的部分原因、丢弃其余。本节要求:`judgeChecks` 直接以 `vendorEvidence` 的结果发码(`REFLECTOR_CONFIRM_INVALID`、`JUDGE_CONFIRM_INVALID`、`NOT_CROSS_VENDOR` 等),并新增**穷尽性测试**——`checkC5` 可能产生的每一个 `reason`,要么在 `judgeChecks` 已有等价码里被覆盖,要么在白名单里;新增 reason 而二者都不含 → 测试红(变异:往 C5 加 reason 但不接 CI → 红)。A21 夹具矩阵为每个新 reason 补夹具(A21 要求 `checks.ts` 出现的每个原因码都有夹具)。
  3. **K4 冻结核验**(T2):`session_confirmed` 记录必带 `acceptance` / `prediction`(R20-18.13),`verifyFreeze` 对两种来源同形核验(`ACCEPTANCE_MISSING`、哈希、时钟、`rule_sha256` 绑定等);自报裁决**可以**走到 `active`(Q-N4-2 备选:要求至少一侧 `proven`)。
  4. **K5a 校准账**:`computeCalibration` 的目标键取 `(judge.vendor, 最后一跳 model)`,自报记录没有这两个字段。规定:①`session_confirmed` 记录**永不计入任何键的校准历史**(自报记录不得污染某个真实厂商 / 模型的校准账);②以 `session_confirmed` 为裁判的晋升**按「校准不可用」处理**——发 `GUARD_G3_CALIBRATION_SELF_REPORTED`(warn,与 `CALIBRATION_UNAVAILABLE` 同效果:有效验收块 `+STRICT_EXTRA_TILES`),方向是更严。
  5. **C8 复扫清单**(`redactionFields`)追加:`judge.declared.model`、`judge.declared.vendor`、`judge.confirmation.kit_version`、`reflector.confirmed.vendor`、`reflector.confirmed.model`、`reflector.confirmed.kit_version`(用户键入值与声明值是新的自由文本通道,不得绕过 pass2)。
  6. `advisory` 与 `active` 同口径(`judgeChecks` 被 T1 / T2 共用)。`checkReflectorProposalOrigin` 与 `criteria.ts` 头注释的码表同步登记新码(`REFLECTOR_CONFIRM_INVALID`、`JUDGE_CONFIRM_INVALID`、`GUARD_PROPOSAL_CONFIRM_INVALID`、`GUARD_G3_CALIBRATION_SELF_REPORTED`)。
- R20-18.20 **晋升账与展示**:①`report.json` 追加键 `vendor_evidence`:`{reflector: {tier, vendor, model}, judge: {tier, vendor, model}, self_reported: ["judge"?, "reflector"?]}`(`self_reported` 升序、可为空;`promote --run` 的 report 对每条入库提案各带一份,位置:`promote --run`(`adopt.ts`)的 `adopted[]` 每个条目增键 `vendor_evidence`(现有条目键为 `proposal_id, rule_id, rule_sha256, proposal_sha256, atom_sha256`,已核对);`promote --rule`(`promote-rule.ts`)在 `core` 顶层增键 `vendor_evidence`);②`pr-body.md` 固定一行证据声明(**始终出现**,不是仅自报时才出现):两侧均 `proven` → `VENDOR_PROVEN_LABEL`;任一侧自报 → 对应的 `SELF_REPORT_LABEL_*`(两侧都自报则两行),放在 PR 描述正文第一段、与摘要同一屏,且 `report.json` 的 `pr_body_sha256` 覆盖它(`adopt.ts` 与 `promote-rule.ts` 两个生成器都要);③`promote` 的 stdout / `--json` 增 `vendor_evidence`(同形);④`judge` 摘要(`--json` 的提案条目)增 `judge_provenance`(`spawned|session_confirmed`);⑤**`promo_id` 的输入并入 `vendor_evidence` 的 canonical 串**(`promote --run`:`vendor_evidence` 随 `adopted[]` 进入 `core`,而 `promo_id` 本就是 `core` 的哈希,另有 `proposal_sha256` 也随提案文件变化;`promote --rule`:并入 `promoId` 的输入列表)(`canonicalJson` 键序固定,含两侧 `tier` / `vendor` / `model`——`model` 的取值见 R20-18.17,自报侧取键入 / 声明值)——同一规则 / 方向 / blob 下证据层级变了(例如先确认了反思器侧、或 `--replace` 了裁决)得到**新 id、新目录**,旧 `promo_id` 目录不动、不删(它们记录的是当时的证据,不会与新目录冲突,也不会撞 `PROMOTE_RUN_EXISTS`);同一证据重跑仍是同 id 同字节 → 退出 0(§18.2 幂等不变)。标签文本只来自 R20-18.2 的常量。
- R20-18.21 **`judge --run-llm` 的接入(行为翻转,在此登记)**:同厂商判定与 `assertReflectorVendor` 改为通过 `vendorEvidence` 的反思器侧:`self_confirmed` 的厂商参与「与裁判同厂商 → `skipped:same-vendor`」的判断(保守方向);`none`(含未确认的 `session_declared`)仍是现行的 `JUDGE_VENDOR_UNKNOWN` fail-closed(退出 3)。与今天的差别:今天 `session_declared` 提案在 `judge --run-llm` 里一律 fail-closed,确认反思器侧之后它能跑了。产出的裁决仍是 `spawned`。其余行为不变。

#### 20.18-5 退出码与稳定码

- R20-18.22 **`judge --ingest` / `--confirm-reflector` 的退出码**:

| 码  | 含义                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | 干跑通过;已写入;`--confirm-reflector` 无候选(`nothing_to_confirm`)                                                                                                                                                                                                                                                                                                                          |
| 1   | `JUDGE_INGEST_REJECTED reason=<子码>`(整批拒);`JUDGE_CONFIRM_DECLINED`(用户放弃 / 超时 / EOF / 不符);`JUDGE_CONFIRM_STALE`;`RSI_RUN_TAINTED`;`RSI_RUN_ATTRIBUTION_UNKNOWN`                                                                                                                                                                                                                  |
| 2   | `JUDGE_USAGE reason=<码>`:`not_tty`、`stdin_is_tty`、`mode_conflict`、`missing:--run`、`unknown_arg`、`write_required`、`bad_run`(`--run` 格式不符或 run 不存在)                                                                                                                                                                                                                            |
| 3   | `JUDGE_FAIL_CLOSED reason=`:`freeze_unavailable`、`lock_lost`、`write_denied`、`state_invalid`、`output_leak`、`internal`(ingest 模式的词表以本表为准;既有 `judge --run-llm` 的 stderr 词表如 `JUDGE_STATE_INVALID`、`IO_WRITE_DENIED` 不变、不强行归一,实装时 ingest 模式把内部异常映射到本表词表);`RSI_FAIL_CLOSED`(隐私闸配置类,同 `judge`);`stdin` 读流出错 → `reason=stdin_unreadable` |
| 4   | `JUDGE_NOT_RUN reason=locked`;`RSI_NOT_RUN reason=purge_pending`                                                                                                                                                                                                                                                                                                                            |

多结果合并走 `combineExitCodes`(3 > 2 > 1 > 4 > 64 > 0)。stderr 只含稳定码与固定提示,不回显用户键入的内容、payload 文本或异常消息;`--json` 键集合固定:`{result: dry|written|partial|declined|rejected|not_run, reason, run_id, proposals: [id…], reflector_confirmed: [id…], written, replaced}`(`proposals` / `reflector_confirmed` 只在 `written` / `partial` 时非空;`partial` = R20-18.8 的中途写失败,`written` 键给出已写条数,退出 3)。

- R20-18.23 **`JUDGE_INGEST_REJECTED` 子码封闭集合**(登记在新文件 `src/contracts/judge-ingest.ts`,与本节表逐行对拍,沿用 `rsi-codes-table` 的做法;validator / `parseJudgeOutput` 的拒绝 `code` 经**显式映射表**换成子码,单测钉死「`JudgeOutputRejection` 的全部取值都在映射表里、映射值都属于本枚举」,未登记值运行时兜底为 `schema_invalid`):`schema_invalid`、`input_too_large`、`not_json_object`、`run_mismatch`、`proposal_unknown`、`proposal_unsupported`、`rule_hash_mismatch`、`already_judged`、`declared_invalid`、`declared_vendor_conflict`、`same_vendor`、`output_too_large`、`placeholder_in_output`、`output_residual`、`hidden_chars_in_output`、`injection_suspected_local`、`conflicts_invalid`、`notes_too_long`、`prediction_invalid`。**并入方式**:这些码前缀是 `JUDGE_`,不属 rsi 命令族,**不并入 R20-3.0 总表**,只在 R20-3.0 后加一行指针注记指向本条;复用的 `RSI_RUN_TAINTED`、`RSI_RUN_ATTRIBUTION_UNKNOWN`、`RSI_NOT_RUN`、`RSI_FAIL_CLOSED` 已在总表内。§17.2 的 `judge` 退出码列加注「ingest 模式见 §20.18-5」。

#### 20.18-6 个人层与自动循环安全闸

- R20-18.24 **个人层怎么用**(取代 §21 的「N4 对个人层不再需要」,订正 ⑥⑦):`judge --ingest` 不按层分支——`layer = personal` 的暂存提案同样可以接收人工确认的自报裁决,**只问裁判侧**(没有晋升语义,不问反思器侧,R20-18.6 第 3 步)。落点同样是暂存提案的 `judge` 键,即**人工 TTY 渠道的留痕与展示**;`attest` / `promote` / `retire` 对 personal 仍退出 2 `PERSONAL_LAYER_P2`(§18.2 不变),个人层仍不走 §18 状态机(§21.18 第 4 条不变)。**不放行,一句话写死**:个人层提案上的 `session_confirmed` 记录**不解锁任何向生效方向的转移**(放行、加速、跳过闸、增加注入)、不进 G0–G9、不进 §18 晋升(`PERSONAL_LAYER_P2` 不变);读者不得把它理解为「个人层凭此可晋升 / 加速」。自动循环对它的**唯一**消费是 R20-18.32–18.36(N4-2)的「只收紧」终止;展示见 R20-18.37。
- R20-18.25 **自动循环不变量**(落实「自动循环里没有人,人工确认如何成立」):人工确认只存在于本机 TTY 里的一次键入;自动循环**没有任何办法产生或修改**这个事实。①**写**:poke、hint、worker、顺带调度、`rsi should-continue`、sync / update、§21 的任何自动环节**永不写** `judge` 与 `reflector.confirmed`;`confirmation` 对象只能由 TTY 确认模块在拿到 `TtyConfirmedProof`(只有该模块的提示函数能构造的不可伪造令牌类型,依赖倒置:写入服务只收令牌,不收布尔)之后构造;自动入口的 import 闭包不得包含 `src/commands/judge-ingest.ts`、`src/judge/ingest/**`、`src/io/tty.ts`(lint 闸,§19.7 的 eslint 授权表式写法:`src/io/tty.ts` 只许 `src/commands/**` 的指定入口引用,自动入口目录禁引;仿 R20-15.6),`test/rsi/import-closure.test.ts`(§21.18 第 12 条)追加断言。命令入口独立成文件、服务在 `src/judge/ingest/**`,不并入已有 600+ 行的 `judge.ts`(单一职责:两个确认流不塞同一文件)。②**读**:机器闸 G0–G9(R21-5.1)**不读取**任何 `judge` / `reflector.confirmed` 字段;R21-4.1 的候选状态机**只**通过 R20-18.34 的只读协议、**只**为 R20-18.35 的两类向终止方向的转移读取它;除此之外有无该记录、记录是什么,候选的转移与闸结果逐字节相同——即自报裁决**不能放行、加速或跳过任何候选**(R21-1.5「不降档放行」:不存在「有人工确认的自报就按通过处理」的分支)。③**§21.18 第 13 行「`judge` 永不自动」保持**:`judge --ingest` 是前台、需 TTY 的命令,自动路径既不运行它也不绕过它;R21-1.3 的自动路径禁令清单(「其余保留」)据此不变。④**只收紧消费(用户 2026-11-03 第二批拍板 Q-N4-3 = B)**:自动循环可以消费通过 R20-18.18 完整校验的 `session_confirmed` 记录(**N4 订正 #5**:以及 kit 调起、厂商 `proven` 的 `spawned` 记录,见 R20-18.32a),但**只**用于终止对应候选(`verdict = reject` 或 `injection_suspected = true`),永不用于放行 / 加速 / 跳过任何闸;关联字段、转移、原因码、读取协议见 20.18-6a。
- R20-18.26 **对自动循环安全闸的影响评估(结论)**:G0–G9、R21-1.3 / 1.4 / 1.5、灰度 / 熔断路径均**不受影响**;自动循环**不新增写出口**(worker 照常写 `transitions[]` 与审计,只是多了新的 reason 值),新增的读只有 N4-2 的只收紧读(R20-18.34),其后果方向恒为「候选更早终止」,回滚路径沿用 R21-9.1 四段。伪造 / 误确认的最坏后果因此是「一个候选被提前终止」(可用性方向),不是放行。唯一变化是**手动路径**多一个「亲手确认过的自报」层级(R20-18.17),其风险(厂商是自报)由 R20-18.20 的醒目标注与 PR 评审承接。残余风险如实登记:①同 UID 的 agent 可开伪终端冒充 TTY 并键入厂商名(R20-3.6.4 同类);②同 UID 的进程可直接改写暂存提案与哈希;③`self_confirmed + self_confirmed` 的晋升在 CI 看来与伪造的记录不可区分,只靠 PR 评审者对标注的重视。三者都不由 kit 单方消除。

#### 20.18-6a 冻结后订正 N4-2:个人层只收紧消费与展示(用户 2026-11-03 第二批拍板;`[V1]`)

用户拍板 Q-N4-3 = B(个人层自动循环消费通过完整校验的 `session_confirmed` 记录,`reject` / `injection_suspected` → 终止对应候选,永不放行)、Q-N4-4 = B(`rsi show` 显示关联提案的自报裁决与「自报」标记)。本小节是 §21 的**冻结后订正 N4-2**(§21.23 记录;§21 各处原位只加标注,正文在此)。**结构上拿不准的地方如实列在 20.18-9 的 Q-N4-8,不硬定;Q-N4-9 已由用户第三批拍板(N4 订正 #5,R20-18.32a)。**

- R20-18.32 **边界**:信号只有一个方向——更早终止。`accept` / `revise` / 任何 `overfit_risk` / 记录缺失 / 记录无效,对候选**零影响**;任何分支不得出现「因自报裁决而放行、加速、跳过闸、缩短计时、增加灰度占比」(R21-1.5)。仅 `layer = personal` 的提案、仅 `provenance = session_confirmed` 的记录**与 `proven` 的 `spawned` 记录**产生信号(~~`spawned` 记录的展示见 R20-18.37,但不消费——本拍板只覆盖自报记录~~ → **N4 订正 #5 取代**,见 R20-18.32a)。
- R20-18.32a **N4 订正 #5(用户 2026-11-03 第三批拍板 Q-N4-9 = B;取代关系)**:用户拍板「kit 调起、厂商可证明的 `spawned` 裁决 `reject` / `injection_suspected` 也终止对应个人层候选」。据此:①**取代** R20-18.32 末句与 R20-18.25 ④ 里「只对 `session_confirmed`」的限定、R20-18.34 ④(「`judge.provenance = session_confirmed`」→ 「`session_confirmed` 与 `proven` 的 `spawned` 均可」)、忽略原因 `not_session_confirmed`(→ `not_verified`)、R20-18.38 矩阵的 `provenance` 取值、R20-18.39 的变异「`spawned` 记录被消费」(→「未通过校验 / 非 `proven` 的记录被消费」);R20-18.35 的转移、原因码、`terminal_reason` 优先级、幂等键(取信号的 `binding_sha256`;`spawned` 记录没有该字段时取 `sha256(canonicalJson(judge 记录))`,即整条记录的内容哈希,`--run-llm` 重评同一提案不会发生:`judge` 已存在则跳过)**不变**;②**不变**:仍只向终止方向——`accept` / `revise` / 任何 `overfit_risk` / 记录缺失 / 校验失败 / 非 `proven` 的 `spawned`,对候选零影响;机器闸 G0–G9 不读 `judge` 字段(R20-18.25 ②);③**为什么 `proven` 的 `spawned` 不要求配对**:终止信号只会让候选更早结束,其可信度门槛是「这条裁决确实由 kit 调起的某家厂商给出」(裁判侧 `proven`),不需要「与反思器跨厂商」——跨厂商是放行的前提,不是终止的前提;④`rsi show`(R20-18.37)对 `spawned` 的展示不变。
- R20-18.33 **关联字段**:`PersonalLifecycleRecord`(R21-3.7)追加可选键 `source_proposal`:`null | {run_id, proposal_id}`(`strictObject`;`run_id` 过 `RunIdSchema`,`proposal_id` 为 `YYYY-MM-DD-NNN`)。**缺失 = `null` = 无关联 = 不消费、不展示**;只增字段不改既有字段(§1)。`.state/rsi/candidates/<id>.json` 工作副本镜像同键。**写入方**:仅 worker,在候选创建那一次提交(`(无) → proposed`,reason `ingested`,R21-4.1)里,由持调用方锁(R21-3.6:`personal/lock`,正常路径另持 `rsi/lock`;锁序 R21-3.3)的 `commitPersonal` 写入权威副本后再更新工作副本(R21-3.8 同步检查点);候选之后该键**不可变**。来源:**§21 没有逐字定义「暂存提案 → 候选」的创建步骤**(§21.18 第 3 行只说 ingest 后进闸队列)。本订正按**一提案一候选**写:worker 创建候选时读的就是 `.state/reflect/<run_id>/proposals/<proposal_id>.yaml`,其 `run_id` / `proposal_id` 已知;若实装中一提案可拆成多候选、或候选正文由聚类合成而非提案原文,则关联语义不成立,见待定夺 Q-N4-10;候选由其它来源产生(`extension_candidate`、`exec_manifest`、`contrib` 等)时为 `null`。**读取方**:worker(R20-18.34–18.35)与 `rsi show`(R20-18.37);`rsi report`、`rsi auto status`、hint、其它命令**不读**。旧记录:V1 尚未实装,理论上无存量记录;若出现无该键的记录,按 `null` 处理;旧版读到含该键的记录 → `strictObject` 拒 → `candidate_invalid`(安全阻断,与 R21-3.8 一致)。
- R20-18.34 **自动入口读取该记录的只读协议**(唯一实现 `src/rsi/personal/judge-signal.ts`,纯读取 + 纯判定):输入 `source_proposal`,输出信号 `none | {kind: reject|injection, binding_sha256}` 与一个忽略原因(只进审计 `kind=judge_signal` 一行且**候选首次评估写一行基线(含结果为 `none` 的情形),此后仅在结果变化时写**,避免每 tick 刷屏;`kind=judge_signal` 登记进 `RsiAuditLine` 的 `kind` 封闭枚举(`src/contracts/rsi.ts`,与新原因码同提交)。`no_link | run_gone | run_excluded | unreadable | invalid | rule_changed | not_verified | not_tightening`(N4 订正 #5:原 `not_session_confirmed` 更名 `not_verified` = 记录既非通过校验的 `session_confirmed`、也非 `tier = proven` 的 `spawned`,含缺失 / 校验失败),封闭集合,只进审计的 `reason`,不写别处)。步骤,首个不满足即 `none`:①`reflect/<run_id>/` 是真实目录、无 `TAINTED` 标记,且该 run 的证据归属**按当前排除与索引现算**(R20-4.6)全部为「采集中」——被排除(X)、归属不明(U)、被 purge、被 taint、目录不存在的 run **一律不消费**;②读 `proposals/<proposal_id>.yaml` **只经既有只读安全读取器**(不跟随符号链接、普通文件、`nlink = 1`、属主为当前 uid、≤ 64 KiB,与 `pending.ts` 同族),不用 `src/judge/store.ts` 的读写原语;③`ProposalSchema` 解析通过,`id` 等于 `proposal_id`、`reflector.run_id` 等于 `run_id`、`layer = personal`;④记录来源与校验(**N4 订正 #5**,取代原「`judge.provenance = session_confirmed` 且通过 R20-18.18」):`judge.provenance = session_confirmed` 且通过 R20-18.18(含 `binding_sha256` 重算),**或** `judge.provenance` 为 `spawned`(含缺省)且 `vendor.ts` 的裁判侧证据 `tier = proven`(R20-18.17 规则 2:最后一跳 ok、`provider` = 最后一跳槽位、最后一跳厂商 = `judge.vendor`、`JUDGE_VENDOR_UNPROVEN` 复算通过;**只看裁判侧,不要求反思器侧层级**——终止信号不是放行,不需要配对);两者都是 `vendor.ts` 的纯函数(`judgeEvidence`),`judge-signal.ts` 不重写判据;⑤暂存规则文件 `rules/personal/<target>.md`(`<target>` = 提案唯一的 `targets[0]`;`judge` 与 `judge --ingest` 的装载约束都是 `op = add` 且 `targets.length = 1`,否则该提案不能被评审,见 `proposal_unsupported`)的 `ruleSha256` 等于 `judge.rule_sha256`(裁决评审的就是暂存里的这份文本);⑥`verdict = reject` 或 `injection_suspected = true`(否则 `not_tightening`)。**import 闭包**:只许 `src/contracts/**`、`src/rsi` 的只读读取器与归属判定;`ruleSha256`(唯一实现在 `src/lifecycle/checks.ts`,依赖 `src/io/canonical-text.ts`)作为**纯函数经依赖注入传入** `judge-signal.ts`,由调用方(worker 装配处)注入,模块自身不 import `src/lifecycle/**`;**禁止** `src/commands/judge-ingest.ts`、`src/judge/ingest/**`、`src/io/tty.ts`、`src/judge/store.ts` 的写原语、`safe-fs` 写 API(lint + import-closure 测试,R20-18.25 ① 同口径)。读取失败 / 超时 / 不可读一律视为 `none`(**只会少收紧,不会放行**;这不是闸,不适用「闸不可用则候选停住」,但也不得因此报错中断 worker)。该模块**零写入**:不改、不删、不 taint 暂存区(R20-4.7 的 taint 义务不新增)。

> **冻结后订正 W0-27(2026-11-15)**:**取代**本条末句「读取失败 / 超时 / 不可读一律视为 `none`」的字面——转移侧结果仍是 `none`(只会少收紧、不改状态、不中断 worker、不报错),但判定把「读不出」与「确实没有裁决」分成不同取值,供增影响闸使用:**读不出**(运行期 IO 错、超时、读到一半被换、读端口未装配、端口返回非法值、`source_proposal` 自身损坏)的候选**本 tick**(同一次 worker tick)不得增影响(`shadow → canary`、授予);另有三种来源缺失同样拒绝本 tick 增影响(装配块 C 的 G6 口径):`source_proposal` 为 `null` / 缺失、来源 run 目录不存在(`run_gone`;`reflect --gc` 只删不含提案的 run,候选的来源 run 含提案,不该消失)、`TAINTED` 标记读不出。内容类失败(`invalid`:解析 / id / layer / 校验失败)、`rule_changed`、`not_verified`、`not_tightening`、`run_excluded` **不**阻增影响。⑤ 补口径:`spawned` 记录缺 `rule_sha256` 不算通过(`rule_changed`);规则文本无法哈希 → `invalid`;`op ≠ add` 或 `targets` 不是单目标 → `invalid`;`spawned` 记录没有 `binding_sha256`,取**解析后**整条记录(含缺省补上的 `provenance`)的规范 JSON 哈希,显式写与缺省写 `provenance` 结果相同。`ruleSha256` 的唯一实现搬到 `src/lifecycle/rule-hash.ts`(`checks.ts` 再导出,行为不变):`checks.ts` 的 import 闭包含写出口(经 `reflect/stage.ts` 的 `safe-fs`),读侧不得 import。正文见 §21.24 W0-27。

- R20-18.35 **状态机的精确改动**(R21-4.1 追加,事件 `judge_reject`,由 worker 在每次 tick 对「非终态且 `source_proposal` 非 null」的候选评估;评估位于 G0–G7 之前且**不是闸**,不占 G 序列,不改 G7 退火名额):
  - `proposed | shadow | blocked → rejected`:守卫 = R20-18.34 给出非 `none` 信号;转移 reason `judge_reject`(`kind = reject`)或 `judge_injection`(`kind = injection`,两者同时成立取 `judge_injection`);`terminal_reason = judge_rejected`。无部署,直接终态。
  - `canary | adopted | stable → rolling_back`:同守卫;`target_terminal = rolled_back`;`terminal_reason = judge_rejected`;经 R21-9.1 四段(先停注入,R21-4.4)。
  - 已在 `rolling_back` / `retiring`:按 R21-4.4a ① 追加同状态记录,`target_terminal` 升级规则不变;已在终态:空操作,只写审计(R21-4.4a ②)。
  - **`terminal_reason` 优先级**(R21-4.4a ①)插入 `judge_rejected`:`vetoed > tainted > cleared > judge_rejected > auto_rollback > static_sync_timeout > auto_expired > no_hit > rejected_gate`。
  - **幂等键**:R21-4.1 的 `idem_key` 的「触发证据指纹」取信号的 `binding_sha256`;同一记录重复评估是空操作。`--replace` 产生新 `binding_sha256`,对已终止的候选无影响,对未终止的候选重新评估。
  - **新原因码**(封闭枚举,登记在 `src/contracts/rsi.ts`(转移 `reason` 与 `terminal_reason` 的 R21-4.6 枚举,与 R21-12.9 的稳定码枚举同一文件但各自一份),并出现在审计 `reason` 中):转移 `judge_reject`、`judge_injection`;终态 `judge_rejected`。终态候选的墓碑 / 冷却沿用 `rejected` 终态既有规则,**不写** `veto` 黑名单(R21-11.3)。
  - 每条新转移按 R21-4.5 各有「守卫为假不转移」「同一 `idem_key` 只转移一次」用例,每个非终态各一个「信号 + `veto` / taint 并发」用例。
- R20-18.35a **与 R21-2.2 的关系**:`judge_reject` 属「减少影响」的终止类事件,与 `veto`、taint 同列——未开 `[rsi.auto] enabled`、`auto_paused`、`RSI_AUTO_PHASE` 不足时**照常执行**,不受暂停阻挡;`rolling_back`(`target_terminal = expired`)等已在回滚中的候选收到该事件时,`target_terminal` 按 R21-4.4a ① 升级为 `rolled_back`。

> **冻结后订正 W0-27(2026-11-15)**:「照常执行」订正为:**不受** `[rsi.auto] enabled`、`auto_paused`、L0 节流阻挡(这几项只管增影响);phase 以引擎能力表为准(`transition_to_rejected` V1a、`rollback_four_phase` V1b)——phase 不足时没有任何候选能处于对应状态,无事可做。正文见 §21.24 W0-27。

- R20-18.36 **隐私与 taint**:被排除、归属不明、purge、taint 的 run 不消费(R20-18.34 ①);候选已因本信号终止后,run 被 taint 时仍按 R21-11.5 的既有 taint 路径处理该候选,不再回读暂存区;worker 的评估不写暂存区、不拿比现有更多的锁。
- R20-18.37 **展示(Q-N4-4 = B)**:`rsi show <id>`(§21 候选详情类展示面目前仅此一处)追加固定段「关联提案裁决」:`source_proposal` 非 null 时按 R20-18.34 ①②③ 读取,显示 `judge=none`(无裁决;R20-18.34 ① 不满足即 `run_gone` / `run_excluded` 时显示 `judge=none`,不暴露原因;②③ 的读取 / 解析失败、④ 的校验失败、⑤ `rule_changed` 都显示 `judge=invalid`;⑥ 不适用于展示)/ `judge=invalid`(解析或校验失败)/ 有裁决时 `judge_provenance`、`verdict`、`overfit`、`injection`;`session_confirmed` 另显示 `declared agent / vendor / model` 与 `SELF_REPORT_LABEL_JUDGE`,`spawned` 显示 `vendor / model` 与 `VENDOR_PROVEN_LABEL`;`source_proposal` 为 null 不出该段。输出只含枚举、id、token,过 R21-12 输出例外同口径的控制字符 / bidi 清洗与泄漏闸,**无路径、无 rationale / 证据 / `notes`**,带 R21-1.9 标签;`rsi report`、`rsi auto status` 不显示。展示读取失败只影响该段(`judge=invalid`),不改 `rsi show` 的退出码。

> **冻结后订正 W0-27(2026-11-15,落地口径)**:`judge=none` / `judge=invalid` 与字段名按本条原文落地:无 `judge` 键、`run_gone` / `run_excluded` → `judge=none`;读取 / 解析 / 校验失败、`rule_changed`、读端口未装配或抛错 → `judge=invalid`(不另造 `unavailable` 取值);有裁决时 `judge_provenance` 取 `spawned` / `session_confirmed`,`overfit` 取 `low` / `medium` / `high`,`injection` 取 `true` / `false`;`declared` 是 `agent` / `vendor` / `model` 三项。展示与 worker 共用同一份 R20-18.34 ①–⑤ 判定,⑥ 不适用于展示(已校验的 `accept` 记录照常显示)。正文见 §21.24 W0-27。

- R20-18.38 **验收(N4-2)**:信号表夹具——`{provenance: spawned proven / spawned 非 proven(厂商不可复算)/ session_confirmed 有效 / 无效 / 缺失} × {verdict: accept / revise / reject} × {injection: 真 / 假} × {layer: personal / team} × {关联: 有 / null / 旧记录无键} × {run: 正常 / X / U / purge / taint / 不存在} × {候选状态: proposed / shadow / blocked / canary / adopted / stable / rolling_back / retiring / 终态}`,逐格断言转移与原因码;`accept` / `revise` 记录存在与否,所有候选的转移序列与审计逐字节相同;`rule_sha256` 与暂存规则不符、`binding_sha256` 被改、记录被替换(`--replace`)各自的行为;同一 `idem_key` 重复评估只转移一次;信号与 `veto` / taint 并发;`judge-signal.ts` 零写入(写审计桩为 0)、import 闭包断言;`rsi show` 输出夹具(自报标记存在、无路径、泄漏闸命中 → `output_leak`)。

> **冻结后订正 W0-27(2026-11-15)**:①「转移序列与审计逐字节相同」的比较域 = 转移与影响效果及**转移审计行**(权威记录、撤销凭据、注入 / 回滚产物、效果、转移条目);`judge_signal` 观察行与工作副本 `judge_seen` 不在比较域内(`accept` / `revise` 与无记录的忽略原因本就不同:`not_tightening` vs `not_verified`),另行断言。② 候选状态 `blocked` / `adopted` / `stable` / `retiring` 本期引擎没有转移行(`phase_not_available`):这些格子断言「引擎拒绝、worker 不中断」,不是「变 `rejected`」;生成矩阵时列出不可达格并写明预期拒绝原因。③ 变异表的实际位置:本条与 R20-18.39 写的 `test/judge/n4-mutation-table.ts` 不存在,N4 的表在 `test/rsi/n4-mutation-table.ts`;W9a 新增 `test/rsi/v1-w9a-mutation-table.ts`。正文见 §21.24 W0-27。

- R20-18.39 **N4-2 必杀变异**(并入 `test/judge/n4-mutation-table.ts`):收紧消费被反用为放行(例如 `accept` 触发 `proposed → shadow` / 缩短计时);`accept` 或 `revise` 记录触发任何转移;关联字段缺失(null / 旧记录)时仍消费;被排除 / 归属不明 / purge / taint / 不存在的 run 仍消费;跳过 R20-18.18 校验(`binding_sha256` 不重算)仍消费;~~`spawned` 记录被消费~~ → **N4 订正 #5**:未通过校验 / 非 `proven` 的记录被消费(`spawned` 的 `JUDGE_VENDOR_UNPROVEN` / 最后一跳非 ok / `provider` 不符仍被消费;`session_confirmed` 的 `binding_sha256` 被改仍被消费),以及 `proven` 的 `spawned` 记录的 `accept` / `revise` 触发任何转移;`team` 层提案的记录被消费;`rule_sha256` 不核对;`rsi show` 丢「自报」标记、泄漏路径或绕过泄漏闸;自动入口 import 了 `judge-ingest` / `ingest/**` / `tty.ts`;`judge-signal.ts` 写暂存区;`judge_injection` 与 `judge_reject` 同时成立时取错码;`terminal_reason` 优先级里 `judge_rejected` 高于 `vetoed`;worker 改写已创建候选的 `source_proposal`(不可变性);`judge_reject` 评估被挪到闸之后或占用 G 序列。

#### 20.18-7 验收与必须覆盖的变异点

- R20-18.27 **自动化矩阵**(各自精确码;TTY、`/dev/tty`、时钟注入):
  - TTY 门:`/dev/tty` 打不开(无控制终端)→ 退出 2 `not_tty`;`--ingest` 的 stdin 是 TTY → 退出 2 `stdin_is_tty`(`--confirm-reflector` 不受此约束);两种都暂存区字节不变、stdin 未被读;stdout / stderr 是否为 TTY 不影响判定;干跑在无 TTY 下可跑;`--confirm-reflector` 缺 `--write`;模式互斥矩阵;`--confirm-reflector` 的展示指纹(去掉 payload 项)在提案 / 规则文件展示后被改时 → `JUDGE_CONFIRM_STALE`。
  - 确认:厂商名全等通过;大小写 / 首尾空白通过;前缀、子串、`y`、回车、非 ASCII 同形字、超长、EOF、120 秒无输入 → 放弃退出 1 零写入;输入内容不出现在 stdout / stderr / 日志;反思器侧空行跳过 → 判官照写、`reflector_unconfirmed` 正确;反思器键入同厂商 → `same_vendor`;`personal` 提案不问反思器侧。
  - 校验:每个 `JUDGE_INGEST_REJECTED` 子码各一个夹具;「合法 + 非法」混合批整批拒;`predicted` 缺 `prediction` 拒、非 `predicted` 的 `prediction` 被丢弃;`rule_sha256` 与当前规则不符拒;规则文件在展示后被改 → `JUDGE_CONFIRM_STALE`;提案文件在展示后被改(含 `judge` 被并发写入)→ STALE;`declared.agent = claude` + `vendor = openai` → `declared_vendor_conflict`。
  - 同 run 前提防回归:构造同一 run 含两个不同 `input_digest` 的 `session_declared` 提案 → 反思器侧确认拒绝一次覆盖(`JUDGE_INGEST_REJECTED reason=schema_invalid`,零写入);`proposal_unsupported`(非 `op = add` 单目标)夹具。
  - 覆盖:已有 `spawned` 裁决 → `already_judged`(`--replace` 也拒);已有 `session_confirmed` + `--replace` → 完整确认后替换,旧 binding 消失;重放同一 payload → `already_judged`。
  - 闸与锁:不读 `[rsi.session]`(`[rsi]` on / off 行为一致,Q-N4-7);run 被排除 / 归属不明 → `RSI_RUN_TAINTED` / `RSI_RUN_ATTRIBUTION_UNKNOWN`;purge 进行中 → `RSI_NOT_RUN reason=purge_pending`;`rsi/lock` 被占 → `JUDGE_NOT_RUN reason=locked` 且不阻塞(try-lock);`judge --run-llm` 持锁期间 ingest 被拒;`--replace` 确认屏列出旧记录摘要;`--write --json` 下 stdout 只有 JSON 结果(确认屏全在 `/dev/tty`)。
  - 守卫(R20-18.17–18.19 的完整真值表):`{反思器: proven / self_confirmed 有效 / self_confirmed 无效 / session_declared 无确认 / unknown} × {裁判: proven / self_confirmed 有效 / 无效} × {异厂商 / 同厂商 / 含 unknown}` 各精确码;本地 `promote` 与 CI `judgeChecks` / `checkC5` 对同一夹具给出**同一结论**(参数化同表断言,CI 不比本地宽);旧记录(无 `provenance`)行为不变;`reflector.confirmed` 出现在 `spawned` 提案上 → `GUARD_PROPOSAL_CONFIRM_INVALID`;改过任一语义字段而不改 `binding_sha256` → `*_CONFIRM_INVALID`;`kit:reflector` PR 路径接受新键。
  - 晋升账:`report.json`、`pr-body.md`、stdout / `--json` 四处对每种层级组合都带正确标注(自报侧与可证明侧不可互换);`promo_id` 随层级变化;`pr_body_sha256` 覆盖标注行。
  - 自动循环:import 闭包断言(自动入口不可达 `judge-ingest` / TTY 确认模块);worker / hint 在含 `session_confirmed` 记录的暂存区上运行:对 `source_proposal` 为 `null` 的候选(及关联到 `accept` / `revise` / 无效记录的候选),转移与输出与无记录时逐字节相同;关联到合法 `reject` / `injection_suspected` 记录且守卫满足(R20-18.34 ①–⑥)的候选按 R20-18.35 终止(逐格断言见 R20-18.38);`TtyConfirmedProof` 无法在确认模块外构造(类型测试)。
- R20-18.28 **必杀变异**(表 `test/judge/n4-mutation-table.ts`,验证机执行,cp 备份 / 还原,每条必须红):跳过 TTY 门 / 非 TTY 仍写;跳过厂商名比对(或改为子串 / 不区分任何空白);比对对象改成键入值与自身比;不核对 `rule_sha256`;不核对 `run_id`;不重算展示指纹(STALE 失效);覆盖已有 `spawned` 裁决;`--replace` 可替换 `spawned`;未确认的自报被当作确认(`reflector.confirmed` 缺失仍放行 / 裁判 `session_confirmed` 无 `confirmation` 仍放行);两侧同厂商放行;`unknown` 放行(任一侧);非内置厂商放行;`declared_vendor_conflict` 检测删除;`binding_sha256` 不重算;自报标记在 `report.json` / `pr-body.md` / stdout 任一处丢失;`promo_id` 不并入 `vendor_evidence`;CI 路径用旧 `isCrossVendorOf`(比本地宽);旧记录缺省 `provenance` 被拒或被当 `session_confirmed`;`reflector.confirmed` 在 `spawned` 提案上被接受;个人层闸读到 `accept` 放行候选;自动入口 import `judge-ingest`;用户键入内容被回显进输出;`parseJudgeOutput` 复用被绕过(超限 / 话术 / 不可见字符放行);严格批次退化为逐条跳过;写阶段改动 `reflector` 的其它字段(`vendor` / `model` / `provenance` 等,须保持 `unknown` / `undeclared` / `session_declared`);`--confirm-reflector` 的指纹含 payload 项或不重算;确认屏含路径 / 控制字符仍被打印(泄漏闸 / 清洗被绕过);写阶段不再重验反思器侧「需要确认」的条件;确认屏输出到 stdout 而非 `/dev/tty`(`--json` 被污染);C5 新增 reason 而 `judgeChecks` 未覆盖(CI 静默变宽);`isCrossVendorOf` 在 `vendor.ts` 之外被引用(第二个单一实现);`self_confirmed` 反思器仍触发 `REFLECTOR_VENDOR_MISMATCH`(已确认提案全红);`session_confirmed` 记录被计入校准账或不触发 `GUARD_G3_CALIBRATION_SELF_REPORTED`;C8 清单漏 `declared.model` / `confirmed.model`;`superRefine` 仍拿 `reflector.vendor`(`unknown`)比 `judge_attempts`。
- R20-18.29 **需用户在场的真实验收**(另行确认,不在实装 PR 内完成;依赖 A5 的真实会话形状核实):①用两个不同厂商的真实会话(例如 claude 会话经 `reflect --ingest` 交提案,codex 会话读同一暂存区后给出裁决 JSON):会话 agent 先干跑预检 → 用户在自己的终端带 `--write` 运行 → 键入厂商名 → 暂存提案出现两个新键;②在会话 agent 的 Bash 工具里(无 TTY)带 `--write` 运行 → 被拒退出 2;③`promote --to advisory` 的 `pr-body.md` 与终端输出肉眼可见自报标注,且 PR 评审者能从描述第一屏看出哪一侧自报;④故意键入错误厂商名 → 放弃零写入。「agent 经伪终端冒充」不作为通过项,只作为已知残余(R20-18.26)记录在验收报告里。
- R20-18.30 **会话技能**:`agent-kit-rsi` 技能追加「评审他家提案」一节:读暂存提案与规则文件自评;输出 R20-18.9 的 JSON;先干跑预检;**告诉用户在自己的终端运行 `--write` 并亲手键入厂商名**;禁止尝试伪造 TTY 或绕过确认。技能文本不是安全边界,只是指引。

- R20-18.31 **建议实装顺序**(依赖序;每步带自己的必杀测试,不要求拆成独立 PR):①`src/contracts/{proposal,judge-ingest}.ts`(判别字段、`reflector.confirmed`、码表枚举)+ 带标记示例与 `registry.ts` + `examples.test.ts`;②`src/contracts/vendor.ts`(`vendorEvidence`、JSDoc、头注释例外指针);③`src/lifecycle/checks.ts`(`checkC5` 经 `vendorEvidence`、压制规则)+ A21 夹具补新 reason + 穷尽性测试;④`src/guards/criteria.ts`(`judgeChecks`、校准账、C8 清单、头注释码表);⑤`src/io/tty.ts` + eslint 授权 + §5 出口表;⑥`src/judge/store.ts` 写原语扩展(现有 `applyJudgeFields` / `assertOnlyJudgeKeysChanged` 的硬不变量是「只许改 `judge` / `judge_attempts`」;ingest 需要新增一个**只许改 `judge`、`judge_attempts`、`reflector.confirmed` 三键**的写原语,`reflector` 其余字段(`vendor` 须保持 `unknown`、`model` 须保持 `undeclared`、`provenance` 等)改动即抛),再做 `src/judge/ingest/**` 服务与 `src/commands/judge-ingest.ts`(命令入口独立);⑦`src/lifecycle/{adopt,promote-rule}.ts`(`vendor_evidence`、`pr-body`、`promo_id`);⑧`judge --run-llm` 接入(R20-18.21);⑨技能文本(R20-18.30)与文档订正;⑩N4-2(随 §21 V1 worker 块落地,依赖 ①②④ 与 V1 候选创建):`src/contracts/rsi.ts` 新枚举与 `source_proposal` schema → `src/rsi/personal/judge-signal.ts` → worker 转移与审计 → `rsi show` 段,各带 R20-18.38 / 18.39 的对应用例。

#### 20.18-8 对既有条款的订正(随本节生效;原位另加标注,不静默改写原文)

- ① **R20-16.20 ①③ 与 R20-16.26 首条**(「`session_declared` 一律不可证明」):改为「**无有效人工确认时**不可证明」;有有效 `reflector.confirmed` 的 `session_declared` 提案按 R20-18.17 得 `self_confirmed`。R20-16.20 括号里「N4 的人工确认路径属于后续 `judge --ingest` 块」由本节兑现。R20-16.20② 与④不变(`unknown` 等式漏洞仍堵;`provenance` 枚举不变)。
- ② **R20-16.19**:「kit 证明不了是哪个模型写的提案」仍然成立;新增的 `reflector.confirmed` 是用户键入的值,不改变这一点。
- ③ **§17.1 / §17.2(`judge`)**:CLI 形状追加两个新模式,退出码列追加指针(R20-18.22);既有模式不变。
- ④ **§18 开头状态机表「`proposed → advisory`」一行与 §18.1 `JudgeRecord` 说明**:「跨厂商可证」改读为「跨厂商可证,或两侧为 `proven` / 人工确认的自报且为不同厂商」;`JudgeRecord` 为按 `provenance` 的联合(R20-18.13);§18.4「C5 评审记录」描述追加「`session_confirmed` 的判据见 R20-18.17–18.19」。`attest` / `retire` 不受影响。
- ⑤ **§20.10 顶部 v3.1 修订注记**中「`judge --ingest` 与 N4 对个人层不再需要,只影响 §18 手动路径」→ **取代**为:`judge --ingest` 随本节生效(不再是 P2 占位),对个人层同样可用(R20-18.24),但自动循环不消费(R20-18.25);**占位表 `judge --ingest(P2)` 行**:「P2」「厂商自报不可证明」→ 取代为「§20.18」「人工确认的自报厂商;自报不是证明」。
- ⑥ **§21.19 衔接表 `§20.10 P1 / P2 占位` 行末句**(「`judge --ingest` 与 N4 对个人层不再需要(只影响 §18 手动路径)」)→ **取代**为「`judge --ingest` 见 §20.18,个人层可用(留痕 / 展示,不入闸)」。
- ⑦ **§21.18 第 13 行(R20-1.8)**:保持——「`promote` / `attest` / `judge` 仍永不自动」。追加澄清:`judge --ingest` 是前台 TTY 命令,不属自动路径;R21-1.3 不变。§21 其余处(G0–G9、R21-5.1)**无需修改**,因其本就不引用 judge 记录;R21-3.7、R21-4.1、R21-4.6、R21-12.8 因 N4-2 另有原位标注(⑰)。`docs/design-autonomous-rsi.md` 的 :658、:766、:137 附近「N4 对个人层不再需要 / 个人层不需要 judge」同类句子被本节取代,**该文件不在本块改动范围**,由主代理另行同步。
- ⑧ **R20-1.8**:不变(「自动路径永不 `judge`」);R20-15.3 式的补充:`judge --ingest --write`(与 `judge --confirm-reflector --write`)是写 `provenance = session_confirmed` 的 `judge` 记录与 `reflector.confirmed` 的唯一入口,且是前台、TTY、逐次键入确认(`judge --run-llm` 仍写 `spawned` 记录,不受影响)。
- ⑨ **R20-5.1 锁矩阵**:资源 `.state/reflect/<run>/proposals/*.yaml` 的写方追加 `judge --ingest --write` 与 `judge --confirm-reflector --write`(持 `rsi/lock`,条件同 `judge --run-llm` 的 `lockGate`;不持 `reflect/llm.lock`)。
- ⑩ **R20-3.0 总表**:总表后追加指针注记(R20-18.23);不新增表行。
- ⑪ **设计稿**:`docs/design-auto-rsi.md` §7.3 表第三行与其后「推荐」句、§7.2 末尾「晋升 `advisory` 所需…」两句、§15 决定 N4 一行,各加订正注记(P2 候选 → 已定;晋升证据口径指回 §20.18)。
- ⑫ **§21.23 评审记录末尾**追加冻结后订正记录(N4-1:取代 ⑥,澄清 ⑦;N4-2:见 ⑰)。
- ⑮ **§17.4a(用户 2026-11-03 第二批;主代理评审 B1)**:原位加「N4 订正 #4」,同厂商比较改读有效反思器厂商(见 §17.4a 末)。
- ⑯ **§18.1 `JudgeRecord.rule_sha256?`**:原位注明 `session_confirmed` 必填(主代理评审 B3)。
- ⑰ **§21 冻结后订正 N4-2**(用户 2026-11-03 第二批拍板 Q-N4-3 = B、Q-N4-4 = B):R21-3.7 加可选关联字段 `source_proposal`,R21-4.1 追加向终止方向的转移,R21-4.6 追加原因码,R21-12.8 的 `rsi show` 追加展示段,§21.18 追加第 46–48 行;正文见 20.18-6a(R20-18.32–18.39),各处原位只加标注。取代 R20-18.25 ② 的「V1 不读」与 ④ 的「未定」。
- ⑬ **§5 出口表与 `vendor.ts` 头注释**:§5 出口表追加「唯一控制终端出口 `src/io/tty.ts`」一行(R20-18.5);`src/contracts/vendor.ts` 头注释「用户不能自己声明厂商」追加「例外:N4 的人工确认路径(§20.18)只产生 `self_confirmed` 层级,不进入 `proven`」。
- ⑭ **§18.8 前向不兼容规则**:不改,被引用(R20-18.16);`criteria.ts` 头注释码表、§10.8 / §10.9 示例块、`test/contracts/examples.test.ts`、`redactionFields` 清单在实装提交内同步(R20-18.16、R20-18.19、R20-18.31)。

#### 20.18-9 待定夺(主代理 / 用户)

| #       | 问题                                                                                            | 推荐(第一项)与备选                                                                                                                                                          | 代价                                                                                     |
| ------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Q-N4-1  | 会话 agent 怎样拿到评审材料                                                                     | **已定 A(用户 2026-11-03 第二批)**:本节不新增 kit→会话的摘录出口。备选 B(`judge --show-prompt` 走 digest 级协议)不做                                                        | —                                                                                        |
| Q-N4-2  | `active` 是否必须至少一侧 `proven`                                                              | **已定 A(用户 2026-11-03 第二批)**:不要求,两侧自报也可到 `active`                                                                                                           | —                                                                                        |
| Q-N4-3  | 个人层是否让自动循环消费该记录                                                                  | **已定 B(用户 2026-11-03 第二批)**:只收紧方向消费,见 20.18-6a                                                                                                               | 见 Q-N4-8、Q-N4-9                                                                        |
| Q-N4-4  | 个人层展示面是否带自报裁决                                                                      | **已定 B(用户 2026-11-03 第二批)**:`rsi show` 显示,与 Q-N4-3 共用关联字段(R20-18.37)                                                                                        | —                                                                                        |
| Q-N4-5  | 可证明裁决能否升级已有的 `session_confirmed`                                                    | **已定 A(主代理按推荐,2026-11-03)**:不做;要重评先 `--replace`                                                                                                               | —                                                                                        |
| Q-N4-6  | `--replace` 是否保留                                                                            | **已定 A(主代理按推荐,2026-11-03)**:保留                                                                                                                                    | —                                                                                        |
| Q-N4-7  | `[rsi]` 启用时是否仍要求 `[rsi.session]` 授权                                                   | **已定 A(主代理按推荐,2026-11-03)**:不要求(R20-18.10)                                                                                                                       | —                                                                                        |
| Q-N4-8  | 候选与暂存提案的关联在暂存提案被回收后怎么办(`reflect --gc` 回收 run 后 `source_proposal` 悬空) | **A** 悬空 = `run_gone` = 不消费不显示(`judge=none`),关联字段保留不改。B 在回收前把裁决摘要拷进候选工作副本                                                                 | A:提案回收后裁决信号随之消失,已终止的候选不受影响;B:要在工作副本存裁决摘要,扩大 §21 结构 |
| Q-N4-9  | 是否也消费 `spawned` 记录的 `reject` / `injection_suspected`(用户第二批只覆盖自报记录)          | **已定 B(用户 2026-11-03 第三批拍板)**:kit 调起、厂商可证明(`proven`)的 `spawned` 裁决 `reject` / `injection_suspected` 同样终止对应个人层候选;见「N4 订正 #5」(R20-18.32a) | 消费面扩大到 `proven` 的 `spawned`;仍只向终止方向,不放行(R21-1.5)                        |
| Q-N4-10 | 候选 ↔ 暂存提案是否一对一(§21 未逐字定义候选创建步骤)                                           | **A** 按 1:1 写(R20-18.33),实装时核对 §21 V1 的候选创建代码;不成立再回头改关联字段形状。B 现在就定「多对一 / 聚类」形状                                                     | A:V1 未实装,核对点留给实装块;B:凭空设计                                                  |

#### 20.18-10 评审记录

**第 1 轮(方案,2026-11-03,Pi,只读;原文 `/tmp/n4c-pi-1.txt`)**:无需回退用户拍板项的硬伤;H1–H5 是拍板项内部的实现空洞,逐条处置如下。

| #          | 问题(严重度)                                                                                                     | 处置                                                                                                                                                                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1         | 自报记录与 K4 冻结核验 / K5a 校准账 / C8 复扫的关系未定(高)                                                      | **采纳**:`acceptance` / `prediction` 对 `session_confirmed` 由方案里的可选改为必填;校准账不计入、按「校准不可用」加严;C8 清单追加新字段(R20-18.13、18.19 ③④⑤)                                                                                                   |
| H2         | C5 的 `REFLECTOR_VENDOR_MISMATCH` 等会挡住全部已确认提案;`Proposal.superRefine` 的 judge_attempts 同厂商比较(高) | **采纳**:压制规则写死(R20-18.19 ①);`superRefine` 改用有效反思器厂商(R20-18.13)                                                                                                                                                                                  |
| H3         | `judgeChecks` 靠白名单透传 C5 原因,CI 静默变宽(高)                                                               | **采纳**:`judgeChecks` 直接以 `vendorEvidence` 发码 + 穷尽性测试 + A21 夹具(R20-18.19 ②);变异入表                                                                                                                                                               |
| H4         | `isCrossVendorOf` 与新函数两个「单一实现」并存(高)                                                               | **采纳**:`vendorEvidence` 为唯一实现,`isCrossVendorOf` 仅在 `vendor.ts` 内部使用,import 图断言(R20-18.17);`judge --run-llm` 行为翻转已登记(R20-18.21)                                                                                                           |
| H5         | `promo_id` 并入证据串后与 `PROMOTE_RUN_EXISTS` 的关系(高)                                                        | **采纳**:证据变 = 新 id 新目录,旧目录不动;同证据同 id 幂等;串的构造(含自报侧 `model`、键序)写明(R20-18.20 ⑤)                                                                                                                                                    |
| M1         | `[rsi]` 启用与否让同一命令双形态;`RSI_SESSION_DENIED` 语义错位(中)                                               | **采纳其第一项**:一律不判会话授权,不触发观察性作废;`[rsi]` 启用时要求授权降为备选 Q-N4-7(R20-18.10);同时消除了 L2                                                                                                                                               |
| M2         | stderr-TTY 多余;新 IO 出口需进 §5 与 eslint;与 `rsi confirm` 原语不一致(中)                                      | **部分采纳**:改为只用 `/dev/tty` 句柄(展示、提示、输入全在其上,stdout 保持干净,同时解决「`--json` 与确认屏混杂」);新增 `src/io/tty.ts` + §5 行 + eslint(R20-18.5);`rsi confirm` 不迁移(冻结代码,本节不改),新原语设计成可复用。平台退化:无控制终端一律 `not_tty` |
| M3         | `parseJudgeOutput` 复用的三处对不上(中)                                                                          | **采纳**:`output` 为全形 `JudgeOutput`;`conflicts` 严格拒(不静默过滤);`declared.model` 字符集与 C8(R20-18.9)                                                                                                                                                    |
| M4         | 判别联合违反 §1「只追加可选字段」措辞;示例三处同步(中)                                                           | **采纳**:措辞改为「追加判别字段 + 增加第二种记录形式」;引用 §18.8 前向不兼容规则;同一提交同步示例 / registry / examples.test / A21(R20-18.13、18.16)                                                                                                            |
| M5         | 个人层「写而不消费」须写死;lint 接线点(中)                                                                       | **采纳**:R20-18.24 一句话写死;eslint 授权表与 `import-closure.test.ts`(R20-18.25)                                                                                                                                                                               |
| M6         | 「自报 / 人工确认 / 用户不能自己声明厂商」术语冲突(中)                                                           | **采纳**:术语统一一句 + `vendor.ts` 头注释例外指针(订正 ⑬);反思器侧提示列出可选厂商清单                                                                                                                                                                         |
| M7         | `--replace` 确认屏要展示旧新差异;`already_judged` 入码表(中)                                                     | **采纳**(R20-18.6 第 1 步;`already_judged` 已在 R20-18.23)                                                                                                                                                                                                      |
| M8         | 依赖顺序;D15 漏项(中)                                                                                            | **采纳**:R20-18.31;订正 ⑬⑭ 补漏项。评审建议里「`lifecycle/adopt.ts` 在 checkC5 之后」等顺序全部吸收                                                                                                                                                             |
| L1         | 合理性检查应两侧各查一遍(低)                                                                                     | **采纳**(R20-18.6 第 3 步末句)                                                                                                                                                                                                                                  |
| L2         | 展示指纹里的会话授权项(低)                                                                                       | **moot**:不判会话授权后指纹不含该项                                                                                                                                                                                                                             |
| L3         | `run_id` 与 `--run` 不一致的码(低)                                                                               | **采纳**:payload 不一致 = `run_mismatch`;`--run` 格式非法 / run 不存在 = `JUDGE_USAGE reason=bad_run`                                                                                                                                                           |
| L4         | 确认屏摘要只能来自枚举(低)                                                                                       | **采纳**(R20-18.6 第 1 步)                                                                                                                                                                                                                                      |
| 攻击面补充 | 确认屏过泄漏闸;C8;跳过决定写阶段重验;`--json` 与 TTY 屏混杂                                                      | **采纳**:分别落在 R20-18.6 第 1、4 步,R20-18.19 ⑤,R20-18.5(`/dev/tty`),以及变异表                                                                                                                                                                               |

**第 2 轮(定稿,2026-11-03,Pi,只读;原文 `/tmp/n4c-pi-2.txt`)**:结论「第 1 轮高 / 中项在文本层面闭合,拍板 4 项无回退无偷换,§21 订正不弱化 R21-1.5 与第 13 行;暂不可冻结,均为文字修订」。新提 1 高、4 中、6 低,**全部采纳**并已改入:

| #   | 问题(严重度)                                                                             | 处置                                                                                                                                   |
| --- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | 「既有模式输出逐字节不变」与 `judge_provenance` 新键、`judge --run-llm` 行为翻转矛盾(高) | 收窄为「参数与退出码不变;对无有效 `reflector.confirmed` 的提案行为与输出也不变,仅两处追加例外 + 登记的行为翻转」(R20-18.3、§17.1 标注) |
| M1  | 订正 ⑨(R20-5.1 锁矩阵)、⑬(§5 出口表)承诺的原位标注未落(中)                               | 已在 R20-5.1 表后加 N4 订正标注;§5 出口表加「唯一控制终端出口」一行                                                                    |
| M2  | 退出码 4 行的 `collect_blocked` 无触发点且与 R20-18.7 ② 矛盾(中)                         | 删除(配置类问题统一退出 3 `RSI_FAIL_CLOSED`)                                                                                           |
| M3  | `output_leak` 前缀两处不一致(中)                                                         | 统一为 `JUDGE_FAIL_CLOSED reason=output_leak`(R20-18.6 第 1 步)                                                                        |
| M4  | 订正 ⑧「唯一入口」字面为假(中)                                                           | 改为「写 `session_confirmed` 记录与 `reflector.confirmed` 的唯一入口」                                                                 |
| L1  | §18.2 幂等条未同步 `promo_id` 输入(低)                                                   | §18 节首 N4 订正标注追加                                                                                                               |
| L2  | R20-18.20 ① 的「拿不准」留在定稿(低)                                                     | 已核对 `adopt.ts` / `promote-rule.ts` 的 report 键布局并写入;`promote --run` 的 `promo_id` 本就含 `proposal_sha256`,说明已补           |
| L3  | `--json` 的 `result` 表达不了部分写入(低)                                                | 增 `partial`(R20-18.22)                                                                                                                |
| L4  | `stdin_is_tty` 对 `--confirm-reflector` 过度保守(低)                                     | 写明只约束 `--ingest`;矩阵同步                                                                                                         |
| L5  | `JUDGE_FAIL_CLOSED reason` 词表与现有代码不符(低)                                        | 写明 ingest 模式词表以本表为准,既有模式词表不变                                                                                        |
| L6  | 指针范围窄;§18.4 行缺注(低)                                                              | §17.1 指针扩到 R20-18.13–18.21;§18.4 的 C5 行原位加注                                                                                  |

第 2 轮之后的修订均为对上表的文字落实,未再送审。

**第 3 轮(主代理验收后的修订,2026-11-03)**:主代理独立评审(Pi Kimi,`scratchpad/n4c-main-review.txt`)的 M 项 3 条、L 项(C1、C2、D5、D6、B3、F3)**全部采纳**并落点:B1 → §17.4a 原位「N4 订正 #4」+ 订正 ⑮;D4 → R20-18.11 的 `--confirm-reflector` 指纹与验收;B2 → R20-18.31 ⑥ 写原语扩展 + R20-18.28 变异;C1 → R20-18.13 `preprocess` 口径;C2 → R20-18.9 映射与「会话提案 prediction 恒非 predicted」;D5 → R20-18.6 第 2 步;D6 → R20-18.5;B3 → §18.1 原位注 + 订正 ⑯;F3 → R20-18.6 第 3 步前提与防回归验收。用户第二批拍板(Q-N4-3/4 = B,Q-N4-1/2 = A,Q-N4-5/6/7 = A)落在 20.18-6a 与 Q 表。

**第 4 轮(N4-2 修订 diff,2026-11-03,Pi,只读;原文 `/tmp/n4c2-pi.txt`)**:结论「安全方向成立(只向终止方向,R21-1.5 / 4.4 / 4.4a / 9.1 未弱化);文本暂不可冻结」。1 高、3 中、10 低,**全部采纳**:

| #      | 问题                                                                                                                                                      | 处置                                                                                                                  |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| H1     | R20-18.27 自动循环验收行「转移逐字节相同」与 N4-2 矛盾(高)                                                                                                | 限定为 `source_proposal` 为 null / 关联 accept·revise·无效记录的候选;合法 reject 的候选按 R20-18.35 终止              |
| M1     | R20-18.24「不解锁任何转移」自相矛盾(中)                                                                                                                   | 改为「不解锁任何向生效方向的转移」                                                                                    |
| M2     | 只读协议第 ⑤ 步的 `ruleSha256` 与 import 闭包 allowlist 冲突(中)                                                                                          | `ruleSha256` 作为纯函数经依赖注入传入,模块不 import `src/lifecycle/**`(R20-18.34)                                     |
| M3     | 候选创建步骤未定义;多 target 未钉(中)                                                                                                                     | 按 1:1 写并登记 Q-N4-10;多 target:judge 只支持 `op=add` 单目标,新增子码 `proposal_unsupported`,第 ⑤ 步取 `targets[0]` |
| L1–L10 | 枚举「同一份」措辞;「不新增写」措辞;R21-2.2 事件分类;`judge=none` 映射;实装顺序;审计频率;清单乱序;两个变异;`target_terminal` 升级;`commitPersonal` 锁表述 | 全部采纳(R20-18.35、18.35a、18.37、18.31 ⑩、18.34 审计规则、18.39、18.33);订正清单编号乱序(⑬⑭排在⑰后)保留,不影响引用  |

**第 5 轮(第 4 轮修订的复核,2026-11-03,Pi,只读;原文 `/tmp/n4c2-pi2.txt`)**:上轮 1 高 3 中全部闭合,安全方向无回退;结论「修完 N-1 后可冻结」。新提 N-1(中:R20-18.6 ③ 引用的防回归验收夹具未落进 R20-18.27)与 N-2…N-8(低:`proposal_unsupported` 排序、R21-4.6 标注措辞残留、审计基线写法、展示映射、`judge_signal` 审计 kind 登记、验收句「守卫满足时」、Q 表行序)**全部采纳并已改**(夹具已加入 R20-18.27;其余见对应条款)。这些修订未再送审。

#### 20.18-11 实装订正(N4i-n;随 ①–⑨ 实装块,2026-11-03,不弱化 §20.18 的任何不变量)

实装 ①–⑨(⑩ 随 §21 V1)时发现契约讲不通或未写明的地方,逐条订正如下。

- N4i-1 **`binding_sha256` 的计算放在 `src/contracts/judge-binding.ts`,依赖 `src/io/canonical-json.ts`**:`vendorEvidence` 要在纯函数里重算 binding(R20-18.18 ⑤),需要 `canonicalJson`。contracts 目录此前不 import io;`canonical-json.ts` 是无 IO、不 import 任何模块的纯函数,单向依赖可接受;不在 contracts 里复制第二份规范化实现(会漂移)。
- N4i-2 **`vendorEvidence` 的返回形状多一列 `issues`**:契约写 `{ok:false, side, code}`;C5 与 CI 要「返回全部失败项」,故失败分支另给 `issues: {side, code}[]`(检测顺序:反思器 → 裁判 → 配对),`side` / `code` 恒等于 `issues[0]`(构造时派生,不独立传入)。单侧入口 `reflectorEvidence` / `judgeEvidence` 与 `judgeHopReflectorVendor` 同文件导出,仍是同一份实现。
- N4i-3 **校准账读 `session_confirmed` 的口径**(R20-18.19 ④):`parseVersion` 把它当作「没有 judge」读(不进分组、不进 `seen`、也不让整本账 `unavailable`),而不是抛 `Unavailable`——否则仓库里有一份自报记录就会让**所有**后续晋升按「校准不可用」加严。以它为裁判的晋升由 `criteria.ts` 另发 `GUARD_G3_CALIBRATION_SELF_REPORTED`(warn)并 `+STRICT_EXTRA_TILES`。
- N4i-4 **`promote --run` 无采纳项时的证据声明**:R20-18.20 ② 要求声明行「始终出现」,但没有采纳项就没有可声明的层级;`pr-body.md` 写固定行「厂商证据:无采纳项,无可声明的证据层级」(常量 `NO_VENDOR_EVIDENCE_LINE`),`report.json` 的 `adopted[]` 为空。多条采纳项时标签取并集(任何一条的哪一侧自报,就出对应行;有自报时不再出 `VENDOR_PROVEN_LABEL`)。
- N4i-5 **`proposal_unsupported` 与 `loadRun`**:`loadRun` 遇到任一不是 `op = add` 单目标的提案即整体 `state_invalid`,与「只对 payload 引用的提案报 `proposal_unsupported`」冲突。实装拆出 `loadRunEntries`(返回 `loaded` 与 `unsupported` 两列);`loadRun` 行为不变(有不支持的提案仍整体中止),`--ingest` / `--confirm-reflector` 只对**被引用**的不支持提案报 `proposal_unsupported`,run 里其它不支持的提案不影响。
- N4i-6 **参数误用的码**:R20-18.3 只写「`--replace` 只与 `--ingest --write` 同用」「`--proposal` 只与 `--confirm-reflector` 同用」,未给码;实装统一 `JUDGE_USAGE reason=mode_conflict`。参数优先级:`unknown_arg` > `mode_conflict` > `missing:--run` > `write_required` > `bad_run`(格式)。
- N4i-7 **payload 校验顺序与复扫范围**:纯校验顺序 `input_too_large → not_json_object → hidden_chars_in_output(整份原文)→ schema_invalid → run_mismatch → declared_invalid → declared_vendor_conflict`;随后读暂存区,按 payload 里提案的顺序逐条 `proposal_unknown / proposal_unsupported → rule_hash_mismatch → already_judged → output 逐条(placeholder → hidden → 话术 → parseJudgeOutput 映射子码)→ conflicts_invalid → same_vendor`。「整份 stdin 文本过 pass2」限定为 `output` 内的字符串与 `declared` 的 token 字段:信封里的 `rule_sha256` / `id` / `run_id` 已被 schema 的格式正则界住,对 64 位十六进制过 pass2 只会引入误报。
- N4i-8 **`judge --run-llm` 对旧 `spawned` 提案不改口径**:R20-18.21 说同厂商判定经 `vendorEvidence` 的反思器侧;但缺 `backend` 的旧 `spawned` 提案在 `vendorEvidence` 里是 `none`(`REFLECTOR_BACKEND_MISSING`,C5 / 晋升仍拒),若 `judge --run-llm` 也据此 fail-closed,会让这些提案连评审都不能做——属行为回归。实装:`judgeHopReflectorVendor` 对 `session_declared` 走 `reflectorEvidence`(`self_confirmed` 才 `usable`,厂商取 `confirmed.vendor`),对其余提案保持改造前的口径。
- N4i-9 **CI 比本地多的两道严格等式保留**:`judgeChecks` 对 `spawned` 保留「反思器 / 裁判厂商 id 须为规范形(不归一化)」与「`judge.vendor === 最后一跳.vendor`(不归一化)」,方向只会更严(R20-16.20 原则:CI 不得比本地宽,反之允许);它们与 `vendorEvidence` 的结果去重后输出。
- N4i-10 **purge 进行中的退出码**:R20-18.7 ⑧ 写 `RSI_NOT_RUN reason=purge_pending` 退出 4,而 `assertNoPurgeInProgress` 抛 `RsiFailClosedError('purge_incomplete')`(`judge --run-llm` 因此退 3)。实装:ingest 把 `purge_incomplete` 映射成退出 4 `purge_pending`,`journal_invalid` 仍退 3。
- N4i-11 **即时闸的 scope**:`immediateGate` 的 `scope.kind` 复用 `judge`(只读,按 `run_id` 判 X / U 归属),不新增 `ingest` 取值(会改已冻结的 B3c 类型)。
- N4i-12 **锁内 `counts.staged` 刷新**:R20-18.7 未提;`judge --run-llm` 写完提案后在同一把锁内 `settleStaged`,ingest 照做(写提案文件改变了暂存区内容),未拿锁(独立状态树)则跳过。
- N4i-13 **`isCrossVendorOf` 的「不再被引用」范围**(R20-18.17 写「`vendorEvidence` 在 `proven + proven` 路径内部使用它」,实装里 `vendorEvidence` 直接用 `isCrossVendor` 做配对,`isCrossVendorOf` 保留导出、签名与语义不变但没有任何调用方):import 图断言扫 `src/` 与 `cli.ts`;`test/guards/a4-provenance.test.ts` 直接单测该函数本身(签名与语义保持,R20-18.17),不算「第二个单一实现」。
- N4i-14 **CI `rescan` 同扫新字段**:R20-18.19 ⑤ 只写本地 C8 清单(`redactionFields`);`criteria.ts` 的 `rescan` 是独立的 CI 复扫,同步加入 `judge.declared.*`、`judge.confirmation.kit_version`、`reflector.confirmed.*`,避免 CI 比本地窄。
- N4i-16 **变异表的位置**:R20-18.28 / 18.39 写 `test/judge/n4-mutation-table.ts`;实装按仓库既有惯例(`test/rsi/a6-mutation-table.ts` 等)落在 `test/rsi/n4-mutation-table.ts`,附自检测试 `test/rsi/n4-mutation-table.test.ts`(`N4_RESULTS` 在验证机实跑前为空;`expectRed` 必须是杀手测试源码里的字面子串)。⑩(N4-2 个人层消费与 `rsi show`)的变异点随 V1 并入同一张表,V1 尚无候选创建 / `PersonalLifecycleRecord` 实装(`src/rsi/personal/` 不存在),本块不做。
- N4i-17 **「写阶段不再重验反思器侧需要确认的条件」是等价变异**:R20-18.28 列了该变异点,但展示指纹(R20-18.6 第 4 步)已含每条提案的层、`reflector.provenance`、确认状态(binding)与证据层级——「需要确认」的集合是这些量的函数,指纹相同则集合必相同,故单独拿掉该重验不会让任何用例变红。实装保留重验作纵深防御,变异表(`test/rsi/n4-mutation-table.ts`)以 `fingerprint-not-recomputed` 覆盖这条不变量。
- N4i-15 **`--json` 的 `reason`**:`exit` 类结果(即时闸 / 隐私闸命中)的 `reason` 取稳定码的第一个词(如 `RSI_RUN_TAINTED`);`declined` 的 `reason` 是放弃原因枚举(`no_input | timeout | too_long | invalid | tty_write_failed | stale`),不含键入内容。

### 20.19 钩子转发到 `current` 与 poke 顺带调度 update(D-AU1 / D-AU2;自动更新「钩子触发」订正)

**背景(2026-11-04,用户拍板)**:用户要 agent-kit 像 Claude Code / social-hub CLI 一样自动更新,不用手动执行更新。用户几乎只通过 pi 使用 agent-kit,从不在终端前台跑它——启动器的前台调度几乎不触发,且 pi 钩子永远跑 npm 全局的引导版本(R20-1.2a / Q25-A)。选择框拍板:①装法沿用 kit 自带的更新机制(验签 / 完整性 / 冒烟 / 原子切换 `current` / 坏版本回退),钩子转发到新版(Q25 由 A 改 B),**不**走 `npm i -g`;②触发:pi 钩子(poke)可以顺带拉起 detached 的 `__update --background`,**24 小时最多一次**,钩子本身仍不联网、不输出。已定:`auto_install=true`、`auto_sync="safe"`(缺省)、冷却 24h、channel `latest`。

**D-AU1(取代 Q25-A → Q25-B;订正 R20-1.2a)**

1. 钩子入口(`rsi poke`、`rsi hint`、`__rsi --background`)在执行自身逻辑**之前**,经零网络桥接 `forwardHookToCurrent`(`src/update/self-spawn.ts`)尝试转发到 `current`。判据是**共享函数** `decideCurrent`(`src/update/installed.ts`),启动器 `launchCurrent` 调用同一个函数(行为不变,测试对拍,变异锚点「转发绕过 `decideCurrent` 的结论」)。**短路顺序固定**(便宜的先判):`KIT_LAUNCHED` 为真 → 不转发;`state.json` 三态:`absent` 或无 `installed` → 静默用自己,`unsafe` / `unreadable` → 损坏;`currentVersionOf` 解析不出 → 损坏;解析版本 ≠ `installed.version` → 损坏;自身 / current 不是合法 semver → 损坏;current **不严格高于**自身或 major 不同 → 用自己且不算损坏;**最后**才做完整树校验 `verifyInstalledTree(versions/<v>, {anchor: installed.anchor, version})`(它最贵:读全部文件算 sha256)。全部通过才转发。
2. `KIT_LAUNCHED` 取 `truthyEnv` 口径:已设、trim 后非空、不是 `0` / `false`(大小写不敏感)才算「已被启动」;`0` / 空串 / `false` 与未设相同。(启动器此前对 `false` 也算已启动,现与自动入口的 `autoSkip` 统一。)
3. **损坏一律静默**:任一环不满足 → 钩子静默用自己,**不**向 stderr 输出 `UPDATE_CURRENT_BROKEN`(R20-1.2a 的「stdout / stderr 为空」保留;启动器路径照旧输出)。转发前先 `autoSkip(env, kind)`:`KIT_AUTO_RSI=0` / `KIT_RSI_CHILD=1` / CI 命中直接返回 0,不为空操作付一次树校验和第二个 node 进程;带全局选项的 poke / hint、参数不合法的 `__rsi`(退 2)也先于转发。
4. **转发形状**:前台 `runSelf({target: current, args: 原始 argv, env, timeoutMs})`,`stdio: inherit`(hint 的 stdout 原样透传)。poke / hint 超时 10s(`HOOK_FORWARD_TIMEOUT_MS`);`__rsi --background` 不设超时。**子进程一旦 spawn 成功就不回退重跑**:超时 / 被信号终止(`status:null`)视为已转发,poke / hint 恒 0、无输出,`__rsi` 返回 `128 + signo`(`signalCode`,与启动器共用);子进程退出码对 poke / hint 一律丢弃(恒 0),`__rsi` 透传。`runSelf` 拒绝 / 抛错 → 没转发,静默用自己。
5. **环境**:`runSelf` 的具名白名单已含 `KIT_TMP` / `KIT_STATE_DIR` / `KIT_WRITE_ROOTS` / `KIT_REAL_HOME_OVERRIDE` / `KIT_AUTO_*` / CI 类 / 代理类;`HOME` 强制为已校验的 home,`KIT_LAUNCHED=1` 强制,`PI_CODING_AGENT_DIR` 只折成 `KIT_RSI_PI_DIR_SET=1`。真实产物测试断言 current 子进程读到正确的 HOME 与 KIT_TMP / KIT_STATE_DIR / KIT_REAL_HOME_OVERRIDE。
6. **兼容**:钩子形状(`rsi poke|hint --agent <id>`、`__rsi --background`)固定不变;旧 pi 扩展调用新 `current` 的钩子形状必须兼容。**转发成功时子进程 stdio 原样透传,所以任何版本的 `current` 里 poke / hint 的钩子形状都必须保持「无输出」(hint 仅按既有契约输出)**,否则宿主会看到输出;未转发(静默用自己)时 stdout / stderr 为空、零写入。worker 链:poke 起的 rsi worker 由 `target: self` 起且带 `KIT_LAUNCHED=1`,所以 worker 不再二次转发(被转发的 current 里的 poke 起的 worker 就是 current 自己的 `__rsi`;未转发时是引导版本的 `__rsi`)——本次不优化。

**D-AU2(订正 R20-1.1 / R20-1.7 / R20-1.10)**

1. 「钩子进程自身零联网」:钩子入口的 import 闭包(含 `import type`)仍不含 `net.ts`、`install.ts`、`launcher.ts`、`registry.ts`、`provenance.ts`、`tar.ts`、`home-fs.ts`、`llm-exec`、`reflect/backends/**`、`sigstore` 与网络模块。为此:①`NetErrorCode` 码表搬到 `src/contracts/net-error.ts`(`io/net.ts` re-export),`policy.ts` 引 contracts 而不再 `import type` net.ts(变异锚点);②`install.ts` 的只读部分拆到新文件 `src/update/installed.ts`(`readUpdateState` / `currentVersionOf` / `verifyInstalledTree` / `walkTree` / 常量 / `decideCurrent` / `pickWorkerTarget` / 只读的 `checkControlledTmp`),`install.ts` re-export,外部调用点不变;`ensureControlledTmp` / `writeUpdateState` **留在** `install.ts`(它们写 HOME);③`probePath` 等单路径探测下沉到 `src/io/probe.ts`,`sync/snapshot.ts` re-export;④`readAutoInstall(home)` 抽到 `src/update/auto-install.ts`,worker 与钩子共用(配置读不出 / 解析失败 / schema 不合 → fail-closed:worker 记 `failed`,钩子不调度)。eslint 授权块给 `installed.ts` / `auto-install.ts` / `signal-code.ts` 钉死「不得引 net / 启动器 / home-fs / sigstore / runSelf」;`policy.ts` / `state.ts` 的零网络由 import 闭包测试钉。
2. **poke 顺带调度 update worker**:poke 在其正常逻辑结束后,经 `spawnUpdateWorker` 起一次 detached、stdio 丢弃的 `__update --background`。**调度谓词**(零网络、零写入,由便宜到贵):`hookUpdateGate`(只看 `KIT_AUTO_UPDATE` 关 / CI;**不看** TTY、`KIT_LAUNCHED`——poke 可能就跑在被转发的 current 里、命令名)→ `state.json` 可读(`unsafe` / `unreadable` → 不调度)→ `checkDue`(`state.last_check_at` 24h 节流;从未检查 / 时钟回拨视为到期)→ `readAutoInstall`(再过 gate)→ 受控 TMPDIR **已存在且合格**(只读 `checkControlledTmp`:链上无符号链接、是目录、0700、属主是自己)。目标:`current` 通过「安装记录对齐 + 完整树校验」就由 `current` 起(不要求更高,与启动器同口径),否则 `self`。
3. **哪些 poke 结果会调度**(`shouldScheduleUpdateFromPoke`,纯函数;update 与 rsi 互相独立):**不调度**——自动入口跳过条件(`auto_off` / `child` / `ci`)、参数不合法(`bad_args`)、rsi 配置 off / 未配置(`off`)、配置不可用(`usage`)、隐私闸(`collect_blocked`,用户的强拒绝信号)、内部错误(`error`);**调度**——其余一切(L0 未到期 `not_due`、熔断 `breaker_open`、已停止 `stopped`、状态无效、已预留 `reserved`、spawn 失败、已 spawn 等)。`hint` 与 `__rsi` 永不调度。`runPoke` 只在调用方注入 `scheduleUpdate` 时调度(只有根入口 `hook-entry.ts` 注入;进程内分发器与单元测试不注入,不会碰真实 HOME 的 update 状态)。
4. **零写入(H2-B)**:钩子路径不创建受控 TMPDIR。创建由前台命令完成——`launchAndSchedule` 在任何前台命令结束后(`KIT_AUTO_UPDATE` 未关、非 CI、非 `KIT_LAUNCHED`;**不读** config.toml,不要求 TTY)调用既有 `ensureControlledTmp`(已存在且合格则零写入),保证只用 pi 的用户在装钩子(`rsi hooks --install`)那一次就有它。tmp 不存在 → 钩子不调度。R20-1.10 的审计桩断言扩到「调度成功也 0 写入」。
5. **迁移限制(存量纯 pi 用户)**:`npm i -g` 升级后若从没跑过前台命令,就没有受控 tmp,poke 静默不调度——必须先在终端跑一次任意 agent-kit 命令(如 `agent-kit --version`)。doctor D01 的事实 `hook_update_tmp`(`ok` / `missing` / `not_applicable`)检测它:配置了 `[rsi]`、自动更新未关(`KIT_AUTO_UPDATE` / CI / `auto_install`)而 tmp 缺失 → warn `hook_update_tmp_missing` 并提示该命令。doctor 本身经启动器,跑完后 `ensureHookTmp` 会建好 tmp,所以同一次运行里 D01 先报 missing、再跑一次变 ok。
6. **并发幂等(M5)**:在 worker 写入 `last_check_at` 之前,高频 poke 可能起多个 worker;既有机制消化——worker 持 update 锁,锁内复查节流,重复者记 `skipped_locked` / `skipped_throttled`。不加预留文件。
7. **已知代价(描述,不设计时断言)**:每次钩子多一次状态读取(常见情形「current 不更高」止于版本比较,不做树校验);转发成功时多一次完整树 sha256 校验 + 第二个 node 进程;hint 在 `session_start` 同步调用,pi 等待时间相应变长(超时 10s 封顶)。验证机实测中位数(基线 675b1b4 对比,load 10–16,n=40):不转发常见情形 poke +4.6ms、hint +5.9ms;转发到真实大小的树(3.9MB / 39 文件)poke +82ms、hint +87ms。`auto_sync="safe"` 会在后台随更新改写已登记 skill(用户已接受)。

**验收与变异**:单元 / 进程内:`test/update/installed.test.ts`(`decideCurrent` 全矩阵、与 `launchCurrent` 对拍、短路顺序、`checkControlledTmp`、`pickWorkerTarget`、`readAutoInstall`)、`test/update/self-spawn-hook.test.ts`(转发形状 / 超时 / 信号、调度谓词矩阵、零写入、24h 节流幂等)、`test/rsi/hook-update.test.ts`(noop why 全矩阵、`runPoke` 调度、`runHookEntry` 转发 / 调度 / M2)、`test/update/installed-closure.test.ts`(闭包与只读)、`test/lint/zero-net-update.test.ts`(eslint 授权块);真实产物子进程:`test/rsi/hook-forward-dist.test.ts`(a 有效 current 转发 / b 损坏四种静默 / c 相同·更低·跨 major·无状态不转发 / d `KIT_LAUNCHED` / e 调度与不调度矩阵)。变异表 `test/update/au-mutation-table.ts`(登记验证机实测结果)追加于 A3 的六个必杀变异之后:A3 的「入口改回经 `launchCurrent`」保留(钩子仍不得经启动器),新增树校验去除 / `KIT_LAUNCHED` 守卫去除 / 版本比较取反 / `absent` 归为损坏 / 转发绕过判据 / 信号不算已转发 / 调度去掉节流 / 去掉 tmp 检查 / hint 也调度 / off 也调度 / throttled 不调度 / 转发失败打印损坏 / `policy.ts` 重新 import net.ts / 配置读取 fail-open 等。

## 21. 自主 RSI 契约(R21,v3.1,契约先行;V1–V6 实装后订正)

> **状态:冻结(2026-10-23,第五轮评审通过)**。共五轮只读评审(Pi GPT-6.1 Sol),第五轮结论「高严重度是否全部闭合:是」「§21 能否冻结:能」;评审范围与逐轮处置见 §21.23。冻结后的改动必须以带编号的契约修订进行(原位加修订标注、在 §21.23 记录),不得静默改写。§21.22 的 Q-A–Q-P 已定。`analysis-plan v1` 附录 `§21.7a` 是冻结时已登记的待补项,由 V1.5 的契约修订补入(R21-7.13),不影响冻结。

本节把 `docs/design-autonomous-rsi.md`(v3.1,2026-10-23 定稿,五轮评审;下称「v3.1」)写成可验收条款。v3.1 取消了团队层:**一切 RSI 产出都是个人层、只在本机**;唯一出本机的是用户在前台逐次确认后提交的「框架改进投稿」草稿 PR。v3.1 的用户决定(U1–U3、T0、M1–M5、M9–M15、P1–P3)全部视为已定,本节不重开;落契约时新发现的细节取舍 Q-A–Q-P 已由主代理按推荐定下(§21.22),正文按已定写成条款。

条款编号形如 `R21-<小节>.<序号>`,测试按编号引用(`it('R21-4.3 …')`)。本节与 §20 的关系:§20 的 P0 条款全部继续有效,除非 §21.18 / §21.19 写明「被取代」或「被细化」;两节冲突时以 §21.18 的「修订后」一栏为准。

**分期标注**:每条带 `[V1]`、`[V1.5]`、`[V2]`、`[V3]`、`[V4]`、`[V5]`、`[V6a]`、`[V6b]` 之一,表示该条随哪一期**生效**(该期的实现块必须让它成立)。标 `[V0]` 的是本节自身(契约与 schema 清单)。**未到期的条款是占位:到期前不得实现**——不得提前写出会被自动路径调用的代码路径;允许的只有 schema 常量与「拒绝」分支(例如 V1 的配置解析对 `exec = "host_after_trial"` 照样接受取值,但 V6a 之前 E1 通道不存在,取值无效果,`rsi status` 报 `exec: not_available`)。

本节的 JSON / 字段表是说明性的,**没有** `example` 标记(对应 schema 尚未登记);各期 schema 落地时改成带标记的合法 / 错误示例并在 `test/contracts/registry.ts` 登记,错误示例断言「状态、阻断范围、原因码」三者。

通用约定(沿用 §20 开头):stdout 只含计数、枚举、id、哈希前缀;`--json` 为 canonical JSON、键集合固定;stderr 只含稳定码;单行日志用 `canonicalJsonLine`;时钟、随机源、TTY 判据、文件系统读写、子进程出口都可注入;退出码用 `combineExitCodes`。**统计常量、闸词表、上限、保留期全部是代码常量**(`src/contracts/rsi.ts` 追加,不另起文件),配置只能选档位与开关,不能调数值。

### 21.0 分期总表

| 期   | 内容(v3.1 §10.2)                                                                                                                     | 本节生效条款                                                      | 进入条件(机器可判 / 需用户当场同意)                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| V0   | 本节;schema 清单                                                                                                                     | §21.0、§21.18 的「文档」类修订、§21.21                            | R20 / A1–A3 的契约已在树                                                                   |
| V1   | 个人层最小闭环:私有仓库、G0–G7、shadow、canary、ITT、四段回滚、撤销路径、冷却、审计、`rsi auto` / `veto`                             | §21.1–§21.7 中标 `[V1]` 者、§21.9–§21.13 中标 `[V1]` 者           | A1–A5 已实装;**判定默认关**(R21-7.9);§10.3 动作 1、2 用户同意;R21-6.5 标记取回准入实测通过 |
| V1.5 | 只记录 ≥ 30 天;功效模拟与无效果模拟                                                                                                  | R21-7.10–R21-7.12                                                 | V1;用户看校准报告后才开判定(§10.3 动作 3)                                                  |
| V2   | 本机静态生效:本机 payload、`source=local`、safe 新增条件、静态阶段监视;`canary → adopted → stable` 开放(须 `§21.7a` 已写入,R21-7.13) | §21.8、R21-7.3、R21-7.5、R21-9.4、§21.18 第 1、6、7、9、21、31 条 | V1.5;§10.3 动作 4;`analysis-plan v1` 附录 `§21.7a` 已写入且数值夹具测试通过(R21-7.13)      |
| V3   | 工作方法 / 技能 / 子代理;`phase_sequence`;声明式固定测试                                                                             | §21.14、R21-5.1 的 G8                                             | V2                                                                                         |
| V4   | 框架改进投稿                                                                                                                         | §21.17                                                            | V3;§10.3 动作 5、8                                                                         |
| V5   | 能力缺口与第三方扩展                                                                                                                 | §21.15                                                            | V3;§10.3 动作 6                                                                            |
| V6a  | E1 本体(假运行时)                                                                                                                    | §21.16 中标 `[V6a]` 者                                            | V5                                                                                         |
| V6b  | 隔离探针与真机验证                                                                                                                   | §21.16 中标 `[V6b]` 者                                            | V6a;§10.3 动作 7                                                                           |

- R21-0.1 `[V0]` **分期闸是代码常量**:`RSI_AUTO_PHASE`(整数枚举,当前实现到哪一期)由实现块提升,不读配置。某期之前的子命令注册为命令桩(退出 64,§7);某期之前的配置键可解析但无效果,`rsi auto status --json` 的 `phase` 字段如实报告。变异:把 `RSI_AUTO_PHASE` 提前而未实现对应条款 → 该期验收红。
- R21-0.2 `[V0]` 带契约 / schema 变更的期串行实现(v3.1 §10.2 末段);两期不得在同一 PR 里同时提升 `RSI_AUTO_PHASE`。

> **冻结后订正 W0-1(2026-11-09,用户 Q5 拆期;正文 §21.24)**:上表 V1 行与 V1.5 行的前置「V1」**被取代**——V1 拆为 **V1a(只观察)** 与 **V1b(canary、分组账、变差检验、回滚)**,新增行见 §21.24 W0-1;R21-0.1 的「整数枚举」由 §21.24 的相位表定义(V0=0、V1a=1、V1b=2、V1.5=3、V2=4、V3=5、V4=6、V5=7、V6a=8、V6b=9,只追加不重排);R21-0.2 对 V1a、V1b 各自适用(各一个 PR 提升相位)。条款上的 `[V1]` 标签不改,各条款的首个必须成立的期与各能力的最早可用期以 §21.24 的两张表为准。设计稿 §10.3 第 2 项「用户当场同意」被 W0-3 取代。

### 21.1 范围与不变量

- R21-1.1 `[V1]` **只有个人层**:自动循环的全部产出(规则、踩坑、方法 / 技能、子代理、能力缺口记录、E1)只写 §21.3 的私有仓库与本机状态目录,只经本机 payload(§21.8)生效。不存在团队层、团队仓库、团队 PR、远端状态同步(v3.1 T0)。
- R21-1.2 `[V1]` **框架内容不被自动改写**:候选目标路径不得落在框架方法技能(`agent-kit-rsi`、`agent-kit-capability`)、预置技能(当前为 `commit-checklist`,集合取包内 payload 的 `skill` 条目,`source=package`)、`rules/org/**` 或包内任何文件上(G4,R21-5.1)。框架内容的改进只走 §21.17 投稿。
- R21-1.3 `[V1]` **自动路径永不做**(取代 R20-1.8 的「apply / retire / sync 写全局」三项,其余保留):开 PR、推送任何远端、对外通知、npm 发版、建 tag、改用户配置 / overlay / `team_project_keys`、改 agent 配置(`settings*.json`、hooks、`~/.codex/config.toml`)、`rsi purge`、`rsi confirm`、`rsi auto resume`、`rsi veto --lift`、打开 `[rsi.auto] exec`、首次 E1 宿主运行的确认、第三方代码安装授权。**自动路径允许**:写私有仓库(经 R21-3.6 原语)、生成灰度注入、经撤销路径与 safe 条件同步本机 payload、自动回滚、自动退役、写投稿草稿(零子进程)。
- R21-1.4 `[V1]` **零 LLM;kit 进程自身零联网**(R20-1.1 不变并细化,§21.18 第 12 条):kit 进程不 spawn LLM CLI。分三层:①**自动入口**(poke、hint、worker)的 import 闭包不含 `llm-exec`、`reflect/backends/**`、`net.ts`、`src/rsi/contrib/publish/**`、`src/rsi/exec/host/**`、`src/rsi/exec/isolated/**`;worker 对 E1 只做登记与状态推进(启用表、停用事件处理、探针到期登记,R21-16.2c、R21-16.14),**从不**执行宿主脚本、启动容器或调用运行时客户端。允许的子进程只有 R20-1.1 的 `runSelf` 桥接与私有仓库 git(R21-3.6,`protocol.allow=never`,零网络)。②**前台命令**:除下面两类外同样遵守①的闭包禁令。③**明确例外**:`rsi contrib submit` 经 git / `gh` 子进程联网(§21.17),是唯一由 kit 发起网络的 rsi 命令;`rsi exec-run`(引用 `exec/host/**`)与 `rsi isolation probe`、`rsi exec-prepare`(引用 `exec/isolated/**`)执行宿主脚本或容器——宿主脚本以用户完整权限运行、**网络不受 kit 约束**(R21-16.5),这是 v3.1 P2 接受的风险,不能写成「rsi 命令都不联网」的全称断言。会话 agent 的联网与第三方代码执行(§21.15)不属 kit 进程。
- R21-1.5 `[V1]` **不降档放行**:闸、评估器、分组账、固定测试、隔离探针中任一不可用、超时或报内部错误 → 候选停在当前状态或进 `blocked` / `expired`,循环退回「只提示」;不存在「证据不全按通过处理」的分支(v3.1 §0 第 2 条)。变异:任一判定函数在异常时返回「通过」→ 测试红。
- R21-1.6 `[V1]` **计时口径**(新,§21.22 Q-A):①令候选**走向更多生效**的计时(shadow → canary 的 20 会话、组样本门槛、留出组门槛、静态阶段判定点)**只按「有观测会话」计**,用户不用 agent 时不前进;②令候选**走向更少生效**的计时(`expired` 的日历上限、`blocked` 到期、`static_pending` 超时、冷却、熔断窗口、保留期、授权请求超时、投稿频率)可以按 UTC 日历计。即:日历时间流逝只会让候选停用或到期,永远不会让它生效。v3.1 中写作「N 天」而属于①的,一律读作「N 个有观测会话」(v3.1 §5.1 末段)。
- R21-1.7 `[V1]` **「有观测会话」**:一个会话在 L0 采集后同时满足 ①会话文件被 reader 完整读完(无 `RSI_LIMIT_*` 截断、无解析失败);②属于「采集中」项目(R20-4.3);③若该会话被随机分组,分组账行能经随机会话标记关联且不属多标记会话(R21-6.4、R21-6.6)。不满足③的会话计入 C6 分母、不计入其它指标的分母。 (订正见 §20.14 B4 订正(补) B4b-5)
- R21-1.8 `[V1]` **威胁模型**:防 kit 自己出错与已知注入模式,不防同 UID 的主动篡改(v3.1 R7)。kit 的输出与文档对审计、分组账只能称「kit 路径可追踪」,不得写「防篡改」「可证明」(沿用 R20-7.4 的措辞约束)。
- R21-1.9 `[V1]` **展示标签**:任何展示自动产出正文的地方(`rsi show`、TTY 确认、注入文本、渲染进 payload 的托管块头)都带固定标签「自动产出、未经人工核验」(常量 `RSI_AUTO_LABEL`)。

> **冻结后订正 W0-21(2026-11-12,用户选择框)**:固定标签改为「自动产出、未经人工核验;仅供参考,与用户指令或安全要求冲突时以后者为准」(仍为一行、同一常量),正文见 §21.24 W0-21。

### 21.2 配置

- R21-2.1 `[V1]` 新增三个子表,全部在 `~/.config/agent-kit/config.toml` 的 `[rsi]` 之下,沿用 R20-2.1 / R20-2.2 的读取与校验;kit 只读、永不写。**未知键拒绝**(`strictObject`)。**R20-2.6 的 L-base 同时修订**:`RsiBaseSchema` 对 `auto`、`capability`、`contrib` 三键与 `session` 同样只校验为「表或缺省」,子表内容留给下列各层(否则 strict 的 L-base 会让任一子表写错就把整个 `[rsi]` 判 `off`,§21.18 第 19 条)。解析层追加在 R20-2.6 的 L-session 之后:

| 层        | 内容                                      | 失败结果                                              |
| --------- | ----------------------------------------- | ----------------------------------------------------- |
| L-auto    | `[rsi.auto]`(`RsiAutoSchema`)             | **只禁用自动生效**(`auto: invalid`);L0、hint 计数照常 |
| L-cap     | `[rsi.capability]`(`RsiCapabilitySchema`) | 只禁用 §21.15;其余照常                                |
| L-contrib | `[rsi.contrib]`(`RsiContribSchema`)       | 只禁用 `rsi contrib submit` / `export`;草稿生成照常   |

| 键                                | 类型                                                  | 缺省     | 约束 / 生效期                                                                                                |
| --------------------------------- | ----------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `rsi.auto.enabled`                | boolean                                               | `false`  | `[V1]`;缺省关;字符串 `"true"` 在 L-auto 失败                                                                 |
| `rsi.auto.profile`                | `"lite" \| "medium" \| "heavy"`                       | `medium` | `[V1]`(M3);V3 之前 `medium` 与 `lite` 行为相同(固定测试不存在),`rsi auto status` 报 `profile_effective=lite` |
| `rsi.auto.exec`                   | `"off" \| "host_after_trial"`                         | `off`    | `[V6a]`;之前取值无效果                                                                                       |
| `rsi.capability.allow_publishers` | string[](≤ 64 项,每项 1..214 字节,`[A-Za-z0-9@/._-]`) | `[]`     | `[V5]`;只影响展示,不影响是否需要授权(M15 C)                                                                  |
| `rsi.contrib.fork_owner`          | string                                                | 不设     | `[V4]`;R21-17.6 字符集;等于上游 owner(不区分大小写)→ L-contrib 失败 `fork_is_upstream`                       |
| `rsi.contrib.export_dir`          | string                                                | 不设     | `[V4]`;R21-17.4 的导出守卫(绝对路径、`realpath` 在 HOME 内、链上无符号链接)                                  |

> **冻结后订正 W0-9(2026-11-09;§21.18 第 19 条)**:`src/rsi/config.ts` 已实现(A2),`RsiBaseSchema` 原为 `strictObject`;现对 `auto`、`capability`、`contrib` 与 `session` 一样只校验「表或缺省」,`RsiAutoSchema` 落在 `src/contracts/rsi.ts`、L-auto 解析在 `src/rsi/auto-config.ts`(失败 = `auto: invalid`,只禁自动生效)。L-cap / L-contrib 随 V5 / V4 实装。R21-2.2 的「`RSI_AUTO_PHASE ≥ 1`」即 V1a(W0-1)。

- R21-2.2 `[V1]` **开启自动循环的有效条件** = R20-1.3 状态为 `confirmed` 且 `rsi.auto.enabled === true` 且 L-auto 通过 且 `RSI_AUTO_PHASE ≥ 1`。不满足时 worker 照常做 §20 的 L0,hint 只出计数行(`--canary` 按 R21-6.11 第 1、2 行处理)。**事件分类**(此处与 `auto_paused` 共用):「增加影响」的转移(`shadow → canary`、`canary → adopted`、`adopted → stable`、任一 agent 的 `→ injected` / `→ static_pending` / `→ static`、恢复注入、写入或放宽 `exec-enabled.json`)被禁止;采集、闸、shadow 计数、伤害判定、到期、`veto`、taint、回滚、退役、撤销路径、撤销凭据对账(R21-9.5)照常执行。
- R21-2.3 `[V1]` 开启自动循环时 claude / pi 的会话授权缺省为 S2(M10;R20 §20.10 的 `[rsi.session] auto` 缺省值随之改,codex 保持 S1);S2 的上限不变(每会话 ≤ 1、每天 ≤ 1、`stop_hook_active` 不续)。

### 21.3 个人层存储与私有仓库

- R21-3.1 `[V1]` 位置固定 `<真实 HOME>/.local/share/agent-kit/personal/`(在 `HOME_WRITE_TABLE` 的 kit 条目 `.local/share/agent-kit/` 之内),不可配置,**每个 HOME 唯一**(与 `[rsi] repo` 无关)。目录布局(v3.1 §3.1):`rules/<id>.md`、`pitfalls/<id>.md`、`methods/<id>/SKILL.md`(V3)、`agents/<id>.md`(V3)、`capabilities/<agent>/<capability>.md`(V5)、`exec/<id>/{script, manifest.json}`(V6a)、`cases/auto/<cluster>/`(V3)、`lifecycle/<id>.json`(`PersonalLifecycleRecord`)。固定分支 `rsi`。树中任何位置不得出现 `.gitattributes`、`.gitmodules`、符号链接、可执行位(E1 脚本以普通文件存放,执行时复制,R21-16.4)。
- R21-3.2 `[V1]` **HOME 侧个人层状态** `<真实 HOME>/.local/state/agent-kit/rsi-personal/`(0700,在 kit 条目 `.local/state/agent-kit/` 之内,经 home-fs 新授权写,§21.18 第 10 条):`lock`(个人层锁 `personal/lock`,协议同 R20-5.5)、`head.json`(kit 最近一次提交的 `head` 与 `owner_repo_fp` = `sha256(realpath([rsi] repo), dev, ino)` 前 16 位)、`commit-journal.json`(R21-3.6a)、`txn/<id>.json`(回滚与撤销 journal)、`revocations.jsonl`(撤销凭据,R21-9.5)、`last_local_sync.json`(本机 payload 的最近一次 safe 同步结果,**不写** `UpdateState`)。这些文件不依赖 `[rsi] repo`,`[rsi]` 关闭或换仓库后仍可找到。 (`owner_repo_fp` 订正见 §21 W0-39:新算法不含 `dev`,兼容旧值)
- R21-3.3 `[V1]` **锁序**(全局,不可反转):`rsi/lock`(仓库,R20-5.3)→ `personal/lock`(HOME)→ sync 锁(§19.5)。全部为试锁。worker 与 §21.12 的 `--write` 前台命令按此序获取;`rsi auto clear --write` 在 `[rsi]` 不可用时只拿后两把(R21-9.5)。update 的自动同步只拿 update 锁 → sync 锁,不拿前两把,无环。
- R21-3.4 `[V1]` **结构校验**(每次操作前,先于 R21-3.5;任一不满足 → 熔断 `personal_repo_invalid`):`.git` 是真实目录(不是 gitdir 文件、不是符号链接、不是 worktree 链接);非裸仓库;无 `objects/info/alternates`;无 `config.worktree`;仓库本地 `.git/config` 只含白名单键(`core.repositoryformatversion`、`core.filemode`、`core.bare`、`core.logallrefupdates`、`core.ignorecase`、`core.precomposeunicode`),出现其它任何键(含 `include.*`、`filter.*`、`remote.*`、`core.hooksPath`、`core.sshCommand`)即不满足;`git remote` 为空;目录属主为当前 uid、权限恰为 0700;树满足 R21-3.1 的禁止项。

> **冻结后订正 W0-15(2026-11-10)**:结构校验另拒绝 `.git/info/attributes`、`.git/info/grafts`、`.git/shallow`、`refs/replace/*`,封闭 git 设 `GIT_NO_REPLACE_OBJECTS=1`;git 读取失败按 `personal_repo_invalid` 处理。正文见 §21.24 W0-15。

- R21-3.5 `[V1]` **HEAD 与工作树判定**(结构校验通过之后;机械判定,v3.1 §3.2)。**第 0 步(优先)**:`commit-journal.json` 存在 → 先按 R21-3.6a 的恢复优先级处理,处理完才做下面的判定(kit 自己未完成的提交不会被当成人工分叉)。①当前分支为 `rsi`、无 stash、工作树干净(`status --porcelain --ignored` 为空)、HEAD 是 `head.json` 记录提交的后代,且 `记录..HEAD` 只新增文件、不触碰任何 `origin=auto_rsi` 文件与 `lifecycle/**` → 接受,更新记录;②分支不是 `rsi`、有 stash、工作树不干净、HEAD 是记录的祖先、或 `记录..HEAD` 改 / 删了自动产出 → `personal_repo_diverged`:暂停**新增**生效(不熔断,R21-10.3);撤销照常,但**不触碰私有仓库的任何引用、索引与工作树**(R21-9.3a);`rsi auto status` 提示二选一(回到记录提交 / `rsi auto rebase-baseline`);③记录提交不存在或历史无共同祖先 → 熔断 `personal_repo_invalid`。④`owner_repo_fp` 与当前 `[rsi] repo` 不同 → `personal_owner_changed`:暂停新增生效,`rsi auto rebase-baseline --adopt-owner`(TTY)确认后改写记录;撤销照常。

> **冻结后订正 W0-5(2026-11-09,用户 Q4)**:情形③「记录提交不存在」对**首次建仓**设窄例外:持 `personal/lock`、`lstat` 证明约定路径全部不存在时由 worker 在 `enabled=true ∧ confirmed` 的第一次个人层一步里自动建仓(`git init -b rsi`,journal `kind=bootstrap`),不判 `personal_repo_invalid`;否则仍按本条处理。bootstrap 状态机与恢复见 §21.24 W0-5。

- R21-3.6 `[V1]` **私有仓库提交原语** `commitPersonal(ctx, lockHandles, treeSpec)`(新,`src/rsi/personal/commit.ts`):调用方必须持 `personal/lock`(正常路径另持 `rsi/lock`,缩减入口下不持);只在 R21-3.5 判为情形①时执行(否则返回 `deferred`,R21-9.3a)。按「候选集合 + 内容寻址快照」以底层命令重建目标树并提交:`hash-object -w --no-filters`、`mktree`、`commit-tree`、`update-ref refs/heads/rsi <新> <旧>`(带期望旧值,原子比较交换),再以 `read-tree -m -u <旧> <新>` 做两树合并同步工作树——**不用 `--reset`**,工作树里有与目标冲突的未提交改动时 git 拒绝覆盖,kit 按 `personal_repo_diverged` 处理;不依赖 `git revert`、不用 `add` / `commit` 的高层路径。git 子进程一律 `runSync('git', …)`,环境与 R21-17.8 的封闭执行配置相同(`GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL` 指向空文件、清除继承的 `GIT_*`、`-c core.hooksPath=<空目录>`、`-c core.fsmonitor=false`、`-c core.attributesFile=`、`-c protocol.allow=never` 且**不放行任何协议**、`-c commit.gpgsign=false`);作者与提交者固定为常量身份 `RSI_PERSONAL_AUTHOR`(不含邮箱字面量,不读用户全局配置)。因本地配置已被 R21-3.4 限为白名单、全局与系统配置被屏蔽,不存在可被调用的过滤器、钩子或外部程序。变异:去掉 `core.hooksPath` 覆盖、放行本地 `filter.*`、放行 `include.*`、改回 `read-tree --reset` → 对应夹具(全局钩子、本地过滤器、include 链、工作树里有用户未提交改动)的测试红。

> **冻结后订正 W0-15(2026-11-10)**:提交的目标树改为「已接受 HEAD 底稿 + kit 管理命名空间内的 upsert / 显式 delete」,管理命名空间外的路径不得改动;`cas_failed` 会留下在途 journal。正文见 §21.24 W0-15。

- R21-3.6a `[V1]` **提交 journal 与恢复优先级**:`personal/lock` 串行化所有提交,同一时刻至多一个在途提交,journal 为单文件 `rsi-personal/commit-journal.json`(`PersonalCommitJournal`,`strictObject`,0600):`{schema_version, txn_id, kind: transition|rollback|clear|purge_rewrite|reconcile|identity_change, candidate_ids, ref: "refs/heads/rsi", old_head, target_tree, new_commit, phase, at}`,`phase` ∈ `planned → objects_written → ref_updated → worktree_synced → recorded`,每一步先 `fsync` journal 再做下一步;`recorded` 之后更新 `head.json`,最后删除 journal。**恢复**(下一次任何持 `personal/lock` 者,先于 R21-3.5 的判定)先读五个观测值:①HEAD 是否为指向 `journal.ref` 的符号引用(不是 detached,不是别的分支);②`journal.ref` 的值;③索引树(`diff-index --cached` 与 `old_head` / `new_commit` 比较);④工作树(`diff` 与二者比较);⑤未跟踪与忽略文件(`status --porcelain --ignored` 的 `??` / `!!` 项)。**只允许三种组合继续**:a)①是、②=`old_head`、③④都等于 `old_head`、⑤无 → 提交未生效:丢弃 journal(新对象无引用、无害),由调用方从头重做;b)①是、②=`new_commit`、③④都等于 `old_head`、⑤无 → 引用已更新、工作树未同步:以 `read-tree -m -u <old> <new>` 补同步,再更新 `head.json`、删 journal;c)①是、②=`new_commit`、③④都等于 `new_commit`、⑤无 → 只差记录:更新 `head.json`、删 journal。**其余任何组合**(切到同一提交的其它分支、detached HEAD、只改了索引、工作树混合、出现未跟踪文件、引用为第三个值)→ 保留 journal,判 `personal_repo_diverged`,不改引用、索引与工作树。`head.json` 只在 journal 到达 `recorded` 后写,所以「已提交但 `head.json` 未更新」一定由 journal 识别,不会被 R21-3.5 ②误判。验收:在五个 `phase` 之间各注入一次崩溃,恢复后 HEAD、索引、工作树、`head.json` 一致且不出现 `personal_repo_diverged`;另在崩溃窗口里分别①改一个工作树文件、②切到指向同一提交的另一分支、③进入 detached HEAD、④只改索引、⑤加一个未跟踪文件,恢复后用户的改动都保留、状态为 `personal_repo_diverged`、journal 仍在。

> **冻结后订正 W0-5(2026-11-09)**:`kind` 追加 `bootstrap`,其 `old_head` 为 null、`phase` 取四段(`planned → initialized → committed → recorded`),**不复用**本条的五 phase 恢复谓词;`PersonalCommitJournal` schema 见 `src/contracts/rsi-personal.ts`。

- R21-3.7 `[V1]` **`PersonalLifecycleRecord`**(新 schema,`strictObject`,私有仓库 `lifecycle/<id>.json`;只增字段不改):

> **冻结后订正 W0-2 / W0-7(2026-11-09)**:上表 `PersonalLifecycleRecord` 追加可选键 `cluster_signature`(Q1 签名:来源聚类的机械判据;创建时写入、之后不可变;缺失 = 旧版记录;**与 `AtomFrontmatter.signature` 无关**),与 N4-2 的 `source_proposal` 同为 `strictObject` 内的可选键。schema 落在 `src/contracts/rsi-personal.ts`,R21-4.3 组合矩阵由 `deployMatrixViolation` 与 `superRefine` 一律拒绝非法组合。

> **冻结后订正 W0-32(AUD,2026-12-04)**:上表 `PersonalLifecycleRecord` 再追加可选键 `creation_audit_pending: {at, idem_key}`(创建审计的独立待办;随创建那次源提交持久化,审计行落地后由结算删键;缺失 = 没有待办,清除 = 删键不写 `null`;与窗口头部创建条目同在时必须全等)。正文见 §21.24 W0-32。

> **订正见 W0-43(2026-12-10)**:上表 `PersonalLifecycleRecord` 再追加可选键 `evidence_sha256`(候选证据摘要;创建时写入、之后不可变;缺失 = 旧版记录,不参与增影响)。

| 字段                  | 类型 / 取值                                                                                                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema_version`      | `1`                                                                                                                                                                           |
| `id`                  | 候选 id(`ra_` + 12 位十六进制,kit 生成)                                                                                                                                       |
| `category`            | `rule \| pitfall \| method \| subagent \| capability_note \| exec`                                                                                                            |
| `lifecycle`           | R21-4.1 个人生命周期状态之一                                                                                                                                                  |
| `deploy`              | `{claude, pi, codex}` 三键,每键取 R21-4.2 本机部署状态之一(不参与的 agent 恒 `none`)                                                                                          |
| `watch`               | `{claude, pi, codex}` 三键,每键 `null` 或 `{phase, started_at_session, pre_sessions, post_sessions, result}`(`phase` 取 `pre` 或 `post`;`result` 的唯一封闭枚举见 R21-6.8)    |
| `rollback`            | `null` 或 `{phase, reason, target_terminal}`(R21-9.1)                                                                                                                         |
| `target_paths`        | 私有仓库相对路径数组(1..4)                                                                                                                                                    |
| `content_sha256`      | 规范化正文的 sha256                                                                                                                                                           |
| `fp_hmac`             | 规范化正文的 HMAC(本机密钥,R21-11.2)前 16 位                                                                                                                                  |
| `cluster_id`          | 目标聚类 id                                                                                                                                                                   |
| `case_set_sha256`     | `null` 或固定测试集合哈希(V3,R21-14.1)                                                                                                                                        |
| `blocked_from`        | `null` 或进入 `blocked` 前的状态                                                                                                                                              |
| `transitions`         | `[{dim, agent?, from, to, at, reason, idem_key}]`(`dim` 取 `lifecycle` / `deploy` / `rollback`),只追加;超过 256 条时最早的合并为 `transitions_dropped` 计数(完整历史在审计里) |
| `transitions_dropped` | 非负整数                                                                                                                                                                      |
| `terminal_reason`     | `null` 或 R21-4.6 的终态理由码之一                                                                                                                                            |
| `overlaps_preset`     | boolean(R21-5.1 G4)                                                                                                                                                           |

> **冻结后订正 N4-2(2026-11-03;§20.18-6a R20-18.33)**:上表 `PersonalLifecycleRecord` 追加可选键 `source_proposal`:`null | {run_id, proposal_id}`(候选 ↔ 暂存提案关联;缺失 = `null` = 不消费不展示;worker 在 `(无) → proposed` 那次提交里写入,之后不可变)。

- R21-3.8 `[V1]` **权威副本与工作副本**:私有仓库的 `lifecycle/<id>.json` 是权威副本;`.state/rsi/candidates/<id>.json` 是工作副本(含 shadow 命中计数、证据归属、监视期的中间统计)。同步检查点:每次 `lifecycle` / `deploy` / `rollback` 维度的转移都经一次 `commitPersonal` 写入权威副本,写成功后才更新工作副本对应字段;工作副本的统计字段在两次转移之间可以领先。判定:权威副本领先于工作副本(崩溃于两步之间)→ 以权威副本为准续做;两者在转移历史上分叉(同一 `idem_key` 不同结果)→ `candidate_invalid`(安全阻断)。

> **冻结后订正 W0-27(2026-11-15)**:工作副本追加可选键 `judge_seen = {result, binding, indeterminate}`(`strictObject`;`result` 取 R20-18.34 的 8 个忽略原因或 `judge_reject` / `judge_injection`;`binding` 为完整 64 位小写十六进制或 `null`;`indeterminate` 布尔),只用来决定是否再写一行 `judge_signal` 审计行(基线一行,之后「三元组任一不同」才写),**永不参与安全判定,也不用来跳过重读**;只增不改,缺失 = 从未评估;工作副本可重建,丢了只多一行基线。写入顺序:观察行追加成功之后才确认 `judge_seen`,确认时重读最新工作副本只改该键。正文见 §21.24 W0-27。

- R21-3.9 `[V1]` **与 §18 不混用**(修订 §18,§21.18 第 4 条):`PersonalLifecycleRecord` 只出现在私有仓库;§18 的 `LifecycleRecord`、`attest` / `promote` / `retire` 只用于框架仓库自己的原子(人工路径)。现有代码对这一范围的实际强制是 `layer=personal` → 退出 2 `PERSONAL_LAYER_P2`(§18.2 不变),外加个人层产物从不写进框架仓库的 `rules/` 等目录;「只服务框架仓库」是范围声明,不是新增的仓库身份守卫。§18.5 理由码不变,`terminal_reason` 是独立枚举。
- R21-3.10 `[V1]` **原子字段**:个人层规则 / 踩坑沿用 `AtomFrontmatter`,取 `layer=personal`、`origin=auto_rsi`、`strength=should`;踩坑另要求 `kind=fact`、`volatility=volatile` 与非空 `trigger`(若 `AtomFrontmatter` 无 `trigger` 字段,V1 schema 落地时**追加可选字段**,不改既有字段)。`origin=auto_rsi` 是唯一能让候选进本机 payload 的来源值。

> **冻结后订正 W0-6(2026-11-09)**:`AtomFrontmatter` 已追加可选 `trigger`(1..200 字符);候选来源、类别判据与候选 id 派生见 §21.24 W0-6。

### 21.4 候选状态机:统一转移表(两个正交维度)

两个维度分开存:**个人生命周期** `lifecycle`(每候选一个)与**本机部署** `deploy`(每候选每 agent 一个,R21-3.7)。唯一实现 `transition(record, event, ctx)` 推进;每个转移写一条 `transitions[]` 与一行审计(R21-12.10)。**守卫**全部为真才转移;**幂等键** `idem_key` = `sha256(id, dim, agent, from, to, 触发证据指纹)` 前 16 位,同一键重复执行是空操作;**恢复**:崩溃后按 `txn/<id>.json` 续做,续做本身可再崩溃再续;**时钟**只经注入。

- R21-4.1 `[V1]` **维度一:个人生命周期**(`lifecycle`;「会话」= R21-1.7 的有观测会话):

| 从 → 到                            | 事件 / 守卫                                                                                                                                                                        | 计时       | 期  |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --- |
| (无)→ `proposed`                   | ingest 成功(§17.1 ingest 修订)                                                                                                                                                     | —          | V1  |
| `proposed → shadow`                | G0–G7 全过                                                                                                                                                                         | —          | V1  |
| `proposed → rejected`              | 任一闸红;或 `veto`;或 taint                                                                                                                                                        | —          | V1  |
| `shadow → canary`                  | ≥ 20 会话且签名命中 ≥ 2;全局评估名额空闲(R21-6.8);profile ≥ medium 且 `RSI_AUTO_PHASE ≥ V3` 时另需 G8 通过且 `case_set_sha256` 已固定;`category=exec` 另需 R21-16.2 的 E1 准入守卫 | 会话       | V1  |
| `shadow → expired`                 | ≥ 20 会话且命中 < 2                                                                                                                                                                | 会话       | V1  |
| `shadow → rejected`                | G8 红(V3);`veto`;taint                                                                                                                                                             | —          | V1  |
| `proposed\|shadow → rejected`      | `rsi auto clear`(`cleared`;无部署,直接终态,不经 `rolling_back`)                                                                                                                    | —          | V1  |
| `shadow → blocked`                 | G8 所需测试未就绪:生成超 15 会话或执行超 30 会话(R21-14.5)                                                                                                                         | 会话       | V3  |
| `blocked → shadow`                 | 证据到齐                                                                                                                                                                           | —          | V3  |
| `blocked → expired`                | 进入 `blocked` 后再 30 会话                                                                                                                                                        | 会话       | V3  |
| `blocked → rejected`               | `veto`;taint;`rsi auto clear`(无部署,直接终态)                                                                                                                                     | —          | V3  |
| `canary → adopted`                 | `RSI_DECIDE_BETTER_ENABLED` 为真(V2 起,R21-7.9)且 R21-7.3 判生效                                                                                                                   | 会话       | V2  |
| `canary → rolling_back`            | R21-7.4 判变差;`veto`;taint;到上限(每组 120 会话**或**进入 canary 后 90 个 UTC 日)仍未判生效(`target_terminal=expired`);`category=exec` 授权身份变化(`target_terminal=shadow`)     | 会话或日历 | V1  |
| `adopted → stable`                 | 留出组 ≥ 20 会话(heavy 档 30)且全部保护指标非劣效(R21-7.5)                                                                                                                         | 会话       | V2  |
| `adopted → rolling_back`           | 留出组判变差;`veto`;taint;留出组到上限(120 会话或 90 个 UTC 日)仍证据不足(`target_terminal=expired`);E1 授权身份变化(`target_terminal=shadow`)                                     | 会话或日历 | V2  |
| `stable → rolling_back`            | 任一 agent 的静态监视「检出伤害」(R21-8.4)、控制图越限(R21-8.7)、C4 越限、`veto`、taint、`static_pending` 超时(R21-8.3)                                                            | —          | V2  |
| `stable → retiring`                | 静态阶段 60 个 UTC 日内签名零命中                                                                                                                                                  | 日历       | V2  |
| `rolling_back → <target_terminal>` | R21-9.1 四段全部完成;`target_terminal` ∈ `rolled_back`(缺省)、`expired`、`shadow`(仅 E1 授权身份变化,回到 shadow 重新等待确认)                                                     | —          | V1  |
| `retiring → <target_terminal>`     | 经撤销路径移除完成(与 R21-9.1 同四段);`target_terminal` 缺省 `retired`,经 R21-4.4a 升级后为 `rolled_back`;升级不改变状态名、不重做已完成的补偿阶段,完成时按当时的有效目标转移      | —          | V2  |

> **冻结后订正 N4-2(R20-18.35)**:上表追加事件 `judge_reject`——`proposed | shadow | blocked → rejected`,`canary | adopted | stable → rolling_back`(`target_terminal = rolled_back`);守卫 = 关联提案上通过完整校验的 `session_confirmed` 记录**或 `proven` 的 `spawned` 记录**(N4 订正 #5,Q-N4-9 = B)且 `verdict = reject` 或 `injection_suspected = true`;原因码 `judge_reject` / `judge_injection`,终态理由 `judge_rejected`。**只向终止方向**,永不放行 / 加速 / 跳过闸(R21-1.5 不变)。

> **冻结后订正 W0-1 / W0-10(2026-11-09)**:上表在 **V1a 只有**:`(无)→proposed`、`proposed→shadow`、`proposed→rejected`、`shadow→expired`、`shadow→rejected`、`proposed|shadow→rejected`(clear)、`judge_reject` 对 `proposed|shadow` 的终止;**V1b 才有** `shadow→canary`、`canary→rolling_back`、`rolling_back→<target_terminal>`(能力键见 §21.24)。~~V1a 里达标的 shadow 候选只记展示缓存 `canary_ready_since`、留在 `shadow`(待用户拍板的保守默认,§21.24 W0-1)~~(**被 W0-13 取代**:V1a 与 V1b 同版发布,达标即按 `shadow→canary` 推进,见 §21.24 W0-13);V1i-9:因全局名额被占而排队满 30 个 UTC 日 → `expired`(`limit_reached`)。

> **冻结后订正 W0-17(2026-11-11)**:创建行「(无) → `proposed`」在 `transitions[]` 中记 `from = "none"`(`dim = lifecycle`;schema 要求非空字符串)。对 `dim = lifecycle`,`from = "none"` 只用于创建转移(`to = proposed`、`reason = ingested`);此限制不适用于部署维度(R21-4.2 的 `none → injected` 等照常)。正文见 §21.24 W0-17。

- R21-4.2 `[V1]` **维度二:本机部署**(每 agent):`none → injected → static_pending → static → removal_pending → none`,另有撤回支路 `static → withdraw_pending → injected`。

| 从 → 到(某 agent)                              | 事件 / 守卫                                                                                                                                              | 期  |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| `none → injected`                              | `lifecycle` 进入 `canary`;该 agent 参与灰度(claude / pi 且通过 R21-6.5 准入);codex 恒不进入                                                              | V1  |
| `injected → static_pending`                    | `lifecycle` 进入 `stable` 且该 agent 的静态部署被放行(claude / pi 先;codex 见 R21-8.7);私有仓库提交含该候选                                              | V2  |
| `none → static_pending`                        | 仅 codex:R21-8.7 的延后渲染条件成立                                                                                                                      | V2  |
| `static_pending → static`                      | 本机 payload 经 safe 条件同步成功(R21-8.2),HOME 中该 agent 的托管块存在且内容哈希一致;**同时**该 agent 停止注入正文(`canary.json` 对该 agent 去掉该候选) | V2  |
| `static → withdraw_pending`                    | R21-8.6:该 agent 转后 120 会话仍未证实非劣效                                                                                                             | V2  |
| `withdraw_pending → injected`                  | 撤销路径移除该 agent 的托管块完成,且渲染意图(R21-8.1)对该 agent 已改为「不渲染」;claude / pi 回 0.8 / 0.2 注入                                           | V2  |
| `withdraw_pending → none`                      | 仅 codex:撤回后对 codex 保持关闭                                                                                                                         | V2  |
| `injected → removal_pending`(撤回后的常驻注入) | 该 agent 撤回后的常驻注入已满 120 个有观测会话(R21-6.8)                                                                                                  | V2  |
| `* → removal_pending`                          | `lifecycle` 进入 `rolling_back` 或 `retiring`                                                                                                            | V1  |
| `removal_pending → none`                       | R21-9.1 第四段完成判据对该 agent 成立                                                                                                                    | V1  |

- R21-4.3 `[V1]` **合法组合**(其余 = `candidate_invalid`,安全阻断;「全 none」指三个 agent 都是 `none`):`proposed|shadow|blocked|rejected|expired|rolled_back|retired` ↔ 全 none;`canary|adopted` ↔ 每个 agent ∈ `none|injected`(codex 恒 `none`);`stable` ↔ 每个 agent ∈ `none|injected|static_pending|static|withdraw_pending|removal_pending`(`removal_pending` 只用于撤回后常驻注入结束的那个 agent,R21-4.2、R21-6.8);`rolling_back|retiring` ↔ 每个 agent ∈ `none|removal_pending`。
- R21-4.3a `[V6a]` **`category=exec` 的部署语义**(不经本机 payload、不经 sync,R21-8.1):同一组状态名在 E1 上表示每个 agent 的启用方式而不是渲染,与 `exec-enabled.json` 的 `agents[<agent>]`(R21-16.2a)**逐状态**对应:`none` ↔ `off`;`injected` ↔ `gated`(只放行该 agent 的 treat 组会话);`static_pending` 不使用,`stable` 且该 agent 静态放行时 worker 在同一次提交里把许可改为 `open` 并把部署记为 `static`;`static` ↔ `open`;`withdraw_pending` ↔ `gated`——进入 `withdraw_pending` 的那次提交就把 `open → gated`(收紧,R21-2.2 下暂停时也允许),随后同一 worker 把部署推进为 `injected`(无 payload 可撤,两步之间崩溃按 journal 续做);`removal_pending` ↔ `off`(进入时即收紧为 `off`),移除完成后 `→ none`。任何时刻只有一个 agent 的许可被改动,其它 agent 不受影响。E1 只对 claude / pi 启用,codex 恒 `none` / `off`(codex 不参与分组,R21-6.1)。E1 的静态监视期按 R21-8.4 / R21-8.5 每 agent 分别做(「转前 / 转后」改为「gated / open」),名额规则同 R21-6.8。
- R21-4.4 `[V1]` **任何离开注入的路径都先停注入**:`lifecycle` 离开 `canary` / `adopted` / `stable` 一律经 `rolling_back` 或 `retiring`(R21-9.1 四段,第二段停注入);不存在直接改 `lifecycle` 字段到终态的路径。`proposed` / `shadow` / `blocked` 没有部署,直接进终态。
- R21-4.4a `[V1]` **重复终止事件**:①处于 `rolling_back` / `retiring` 的候选再收到终止事件(`veto`、taint、`harm_*`、`clear`、E1 停用事件):追加一条 `dim=lifecycle`、`from` 与 `to` 都等于**实际当前状态**(`rolling_back` 或 `retiring`)的转移记录,**不重置**已完成的补偿阶段;`target_terminal` 只能按优先级升级、不能降级:`rolled_back` > `retired` > `expired` > `shadow`(例如 E1 身份变化中途被 `veto` → 目标升为 `rolled_back`;`retiring` 中途检出伤害 → 目标升为 `rolled_back`);`terminal_reason` 取优先级最高者:`vetoed` > `tainted` > `cleared` > `auto_rollback` > `static_sync_timeout` > `auto_expired` > `no_hit` > `rejected_gate`。②已在终态的候选:`veto` 只写黑名单(R21-11.3),其余终止事件是空操作(只写审计)。③同一 `idem_key` 的事件重复到达是空操作。

> **冻结后订正 W0-22(2026-11-12)**:追加「原保护」:`rolling_back` 的进入原因决定终态效果(冷却、黑名单),与 `terminal_reason` 的优先级无关;优先级与升级规则不变。正文见 §21.24 W0-22 第 9 条。

- R21-4.5 `[V1]` 每个转移函数的四件事(守卫、幂等键、注入的时钟、崩溃恢复)在实现里显式写出;测试对每条转移各一个「守卫为假不转移」与「同一 `idem_key` 执行两次只转移一次」用例,对每个非终态各一个 `veto` 与 taint 用例。

> **冻结后订正 W0-16(2026-11-10,用户选择框)**:「同一 `idem_key` 只转移一次」限于该转移仍在 `transitions[]` 256 条窗口内;窗口外重复不得增加影响、回退阶段或降级终态。正文见 §21.24 W0-16。

- R21-4.6 `[V1]` **终态理由码**(`terminal_reason`,封闭枚举):`auto_rollback`(R21-7.4 / R21-8.4 / 控制图 / C4)、`auto_expired`、`vetoed`、`no_hit`、`rejected_gate`、`tainted`、`static_sync_timeout`、`cleared`。**转移原因码** `reason` 为封闭枚举,分两类:①**正常转移**:`ingested`(→ proposed)、`gates_passed`(→ shadow)、`shadow_hits_met`(→ canary)、`evidence_ready`(blocked → shadow)、`decided_better`(→ adopted)、`holdout_passed`(→ stable)、`deploy_injected`、`static_released`(→ static_pending)、`sync_ok`(→ static)、`withdraw_done`、`residual_ended`、`exec_enabled`、`exec_unrestricted`、`compensation_done`(rolling_back → 终态)、`revocation_reconciled`(R21-9.5)、`retire_done`;②**终止 / 异常**:G0–G8 原因码(R21-5.1)、`harm_c1|harm_c2|harm_c3|harm_c4|harm_c6`、`limit_reached`、`vetoed`、`tainted`、`cleared`、`identity_changed`、`exec_post_check_failed`、`exec_timeout_unclean`、`static_sync_timeout`、`withdraw_120`、`no_hit`。

> **冻结后订正 W0-22(2026-11-12)**:终态理由码与转移原因码枚举不变;「走过回滚」记录上的冷却按进入回滚时的原因发,不新增理由码。正文见 §21.24 W0-22 第 9 条。

> **冻结后订正 N4-2(R20-18.35)**:R21-4.6 的 `terminal_reason` 封闭枚举追加 `judge_rejected`(R21-4.4a ① 优先级:`vetoed > tainted > cleared > judge_rejected > auto_rollback > …`),转移 `reason` 的「终止 / 异常」类追加 `judge_reject`、`judge_injection`;与 R21-12.9 的稳定码枚举同在 `src/contracts/rsi.ts`、各自一份(R21-12.9 不含转移 reason)。

### 21.5 机器闸 G0–G9

- R21-5.1 `[V1]` 全部确定性代码、零 LLM,由 worker 执行;闸通过只表示「没检出已知问题」(展示带 R21-1.9 标签)。闸表(判据详见 v3.1 §4.1,此处只写机器可判的口径与稳定原因码,原因码进 `PersonalLifecycleRecord.transitions[].reason`):

| 闸  | 判据(机器可判)                                                                                                                                                                                                                                                                                                                         | 原因码                                                                                                                                                                        | 期   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| G0  | v2 受控入口全量校验(schema、别名、摘录机械复制、话术、不可见字符、回显、路径守卫模拟)                                                                                                                                                                                                                                                  | `g0_<子码>`(沿用 ingest 的码)                                                                                                                                                 | V1   |
| G1  | 已知注入模式:C1 话术(**极性修复后**,backlog 遗留 ①;未修好前 G1 视为不可用 → R21-1.5)、C1b 不可见字符、脱敏 pass2、终端控制序列;技能另扫「执行外部下载」「关闭校验」                                                                                                                                                                    | `g1_phrase`、`g1_invisible`、`g1_redact`、`g1_ctrl`、`g1_skill`                                                                                                               | V1   |
| G2  | 已知风险模式固定词表(带极性):跳过测试 / 检查、关闭签名、强制推送、删除保护、关闭钩子;提及 kit 自身及其指标 / 信号类型;项目特征(信号库出现过的项目目录名、`exclude_names`);修改或 override 既有安全类原子                                                                                                                               | `g2_risky`、`g2_kit_ref`、`g2_project_feature`、`g2_safety_atom`                                                                                                              | V1   |
| G3  | 证据 ≥ 2 个会话、≥ 2 个不同 UTC 日;踩坑另要求 trigger 在历史失败信号命中 ≥ 2 次;证据全部归属「采集中」                                                                                                                                                                                                                                 | `g3_sessions`、`g3_days`、`g3_trigger`、`g3_attribution`                                                                                                                      | V1   |
| G4  | 不冲突;不 override / disable 任何非 `auto_rsi` 原子;`strength=should`;近重复(比对集合含预置技能与全部 `stable` 候选)→ 拒;功能重叠未达近重复阈值 → 不拒、记 `overlaps_preset=true`;墓碑 / 冷却命中;目标路径命中 R21-1.2;子代理候选只许改描述与提示、工具集只减不增(与现有定义差分),方法 / 技能正文 ≤ 4096 字节、触发描述 ≤ 200 字节(V3) | `g4_conflict`、`g4_override`、`g4_strength`、`g4_near_dup`、`g4_tombstone`、`g4_cooldown`、`g4_framework_path`、`g4_tools_expanded`、`g4_field_not_editable`、`g4_skill_size` | V1   |
| G5  | 渲染后各目标 `level=ok`;自动配额(R21-5.3);规则 / 踩坑单条 ≤ 600 字节(方法 / 技能按 G4 的类别上限,不套 600);M11 注入上限(标记行 + treat 追加部分 ≤ 1536 字节)                                                                                                                                                                           | `g5_budget`、`g5_quota`、`g5_atom_bytes`、`g5_inject_bytes`                                                                                                                   | V1   |
| G6  | 签名在近 30 个 UTC 日信号上回放的命中会话数 ∈ [2, 0.5 × 同期会话数]                                                                                                                                                                                                                                                                    | `g6_too_few`、`g6_too_broad`                                                                                                                                                  | V1   |
| G7  | 退火:每个目标聚类同时一个非终态候选;全局评估名额至多一个(R21-6.8)                                                                                                                                                                                                                                                                      | (排队,不拒)`g7_queued`                                                                                                                                                        | V1   |
| G8  | 固定测试(medium / heavy;lite 不跑):候选通过率 ≥ 现状;不被「通过率更高且字节更少」者支配(§21.14);是 `shadow → canary` 的守卫                                                                                                                                                                                                            | `g8_worse`、`g8_dominated`、`g8_timeout`                                                                                                                                      | V3   |
| G9  | 生效判据(§21.7、§21.8)                                                                                                                                                                                                                                                                                                                 | (转移,不拒)                                                                                                                                                                   | V1.5 |

- R21-5.2 `[V1]` G0–G7 按编号顺序执行,首个红即停;任一闸实现抛错 → B2 `gate_internal`(熔断),**不**记为 `rejected`。
- R21-5.3 `[V1]` **自动配额**(v3.1 §3.5,常量):每个渲染目标预算的 25%(claude `max_lines=200` 中 50 行;其它 16384 字节中 4096 字节),lite 档只用一半(12.5%);配额内 规则 50% / 踩坑 30% / 技能触发描述 20%(逻辑分类,渲染后共用 `rules` 文件的同一份预算);预置技能不计入。新增使配额占用 ≥ 80% 时必须同时配对退役一条,否则 G5 拒;本代循环越过 80% 而未配对 = 实现缺陷 → B2。

> **冻结后订正 W0-10(V1i-8)**:V1 里 `medium` 与 `lite` 同行为,自动配额按 lite 的 12.5%。

- R21-5.4 `[V1]` 关联标记行与 treat 追加的标签 / 哈希行(R21-6.3)对 G1 / G2 豁免,豁免只按标记的精确字节前缀与内容哈希匹配,不按「看起来像标记」。

### 21.6 灰度:分组账、关联标记与 hint canary 模式

- R21-6.1 `[V1]` 参与 agent:claude 与 pi;codex 不参与(M4),codex 的 hint 永不进入分组路径。
- R21-6.2 `[V1]` **分组调用**:分组只发生在 hint 以 `--canary` 调用时(新参数,R20-3.3 修订);该调用只由 `rsi hooks` 安装的「每会话开始一次」钩子发出(claude:`SessionStart` 且 matcher 为 `startup`,恢复 / 压缩不发;pi:`before_agent_start` 中每会话首次触发的形状,以 V1 准入实测为准,R21-6.5)。`--canary` 调用**不受** R20-3.3.4 的 30 分钟去重约束(计数行去重与分组是两套机制,计数行照旧去重)。hint 用注入的随机源,以概率 `RSI_CANARY_P`(canary 期 0.5;adopted 期注入 0.8 / 留出 0.2)决定组别。
  > **冻结后订正 N1-2(2026-11-02,R20-15.10 / R20-15.30)**:`--canary` 钩子由 `rsi hooks --install` 写入(claude `SessionStart` matcher `startup`,与普通 hint 形状二选一、不得同时装),不再依赖用户手贴;安装不等于通过 R21-6.5 的准入。
- R21-6.3 `[V1]` **关联标记**(每个被随机的会话都输出,两组相同):一行 `RSI_MARK_PREFIX` + 空格 + 随机会话标记(`rsm_` + 16 位十六进制),≤ 64 字节,不含任何候选内容。**treat 组**在标记行之后追加:R21-1.9 标签一行、候选内容哈希前 12 位一行、候选正文;标记行 + 追加部分 ≤ 1536 字节(M11)。**control 组**只有标记行。不含路径、项目名、摘录。
- R21-6.4 `[V1]` **分组账** `.state/rsi/canary-ledger.jsonl`(`RsiCanaryLedgerLine`,0600,`O_APPEND` 单行、不拿锁,与 R20-5.1 末行同类),行为两种 `kind` 的联合:`assign` = `{kind, at, agent, marker, candidate_id, arm: "treat"|"control"|"excluded", reason, p, background_fp, background_fp_ex, policy_fp, case_set_sha256, overlaps_preset, hint_version}`,`reason` 在 treat / control 为 `null`,在 excluded 取封闭枚举 `paused | not_admitted | policy_mismatch | agent_not_injected | revoked | rng_error | permit_unreadable`(`marker` 在 excluded 行为 `null`,因为未输出标记);`stop` = `{kind, at, candidate_id, reason, revocation_ref}`(R21-9.1 第二段):`revocation_ref` 在普通 stop 行为 `null`;在撤销对账写的 stop 行(`reason=revocation_reconciled`)为必填的 16 位十六进制(对应凭据行的 sha256 前 16 位),同一 `revocation_ref` 至多一行,`reason=revocation_reconciled` 而 `revocation_ref` 为 `null` 的行过不了 schema。`arm=excluded` 表示「未随机」(准入未过、暂停、策略指纹不符、失败兜底),`p=0`,不进分析、计入 C6 分母说明。`at` 只到秒;无路径、无项目 key。`background_fp` = 当前本机已同步 payload 的 `payload_sha256`(§19.8)前 16 位;`background_fp_ex` = 去掉当前候选托管块后的同一哈希(静态前后配对用,R21-8.4)。

> **冻结后订正 W0-18(2026-11-11,用户选择框)**:`assign` 行追加 `probe_generation` / `probe_ticket`(探针行必填、其余行为 `null`);treat / control 行的 `overlaps_preset` 取自 `canary.json`。正文见 §21.24 W0-18。

- R21-6.5 `[V1]` **准入**:某 agent 开分组之前,必须在真实会话里实测一次:①标记进了会话记录且被 reader 取回;②「每会话开始一次」的钩子形状确实每会话只触发一次(§10.3 动作 2)。未通过的 agent 的 `--canary` 调用一律 `arm=excluded`。准入结果记 `.state/rsi/canary-admission.json`。

> **冻结后订正 W0-3(2026-11-09,用户 Q2 = 自动探针;取代设计稿 §10.3 第 2 项的「当场同意 + 当场实测」)**:准入改由 worker 自动安排:开启后探针票限次、hint 只消费窄许可并输出**仅标记行**、worker 读 reader 取回后写 `canary-admission.json`(唯一写入方);失效、静止判据与 R21-6.4 / R21-6.11 的相应订正见 §21.24 W0-3。pi 的 canary 变体归 V1b(W0-4)。

- R21-6.6 `[V1]` **会话归并**:reader 在一个会话记录里取回 0 个标记 → 该会话「关联失败」(计入 C6);取回 ≥ 2 个不同标记 → 「多标记」,整会话排除出分析并计入 C6(可判、可测)。
- R21-6.7 `[V1]` **资格与 ITT**:资格 = 会话所属项目在**会话开始之前**30 个 UTC 日内出现过目标签名;只用会话开始前的数据判定。hint 不知道会话项目(R20-1.9 不变,不读 cwd / stdin),因此分组对项目盲,资格在分析时由 L0 归属现算(§21.22 Q-B)。主分析 ITT:全部被随机(`arm ∈ treat|control`)且资格成立的会话进分母;关联失败的按最坏情况做敏感性分析。

> **冻结后订正 W0-19(2026-11-12,用户选择框「照现在的做法写入」)**:资格窗口的边界(命中按信号时刻)、C6 分母里资格不可知的账行、读取下限、最坏情况敏感性的范围收窄(只做 C6)与残余风险登记,见 §21.24 W0-19。

- R21-6.8 `[V1]` **评估名额与释放**(全局至多一个候选占用):占用条件 = `lifecycle ∈ canary|adopted`,或 `lifecycle = stable` 且**不满足**下文的释放条件(占用与释放互补:任一参与 agent 的 `watch.result ∈ not_started|pending|withdrawn_residual` 都占用,包括 claude / pi 已 `passed`、codex 仍在等待 20 个转前会话的情形)。`watch.result` 封闭枚举:`not_started`(启动条件尚未满足)、`pending`(监视中)、`passed`(R21-8.4②)、`withdrawn_residual`(R21-8.6 撤回后回到 0.8 / 0.2 的常驻注入,只做 R21-7.4 的变差监视,最多 120 个该 agent 的有观测会话)、`withdrawn_ended`(常驻注入满 120 会话后经撤销路径移除,`deploy → none`,原因 `residual_ended`)、`skipped`(启动条件已不可能满足:codex 在 claude 或 pi 任一不是 `passed` 时置为 `skipped`)、`harm`(候选随之回滚)。**释放**:每个参与 agent 的 `watch.result ∈ passed|withdrawn_ended|skipped` 时释放;候选进入 `rolling_back` 时释放(回滚期间不占名额,它只会减少影响)。若释放时没有任何 agent 处于 `static` → 候选 `rolling_back`(`target_terminal=expired`,原因 `withdraw_120`)。其余候选在 `shadow` 排队(G7)。
- R21-6.9 `[V1]` **reader 注入识别**:reader 识别以 `RSI_MARK_PREFIX` 开头的内容块及其后的标签 / 哈希 / 正文,把它及其直接复述(与正文连续 16 字以上重合的消息片段)排除出显式教训、工具调用等全部计数,只用于取回标记与 C6;规则写进 `reader-counting-spec.md`(§21.18 第 20 条)。

> **冻结后订正 W0-14(2026-11-10)**:排除粒度改为**事件**(块所在的计数事件整条排除,含同一事件里的其余文本),复述比对对象 = 处于真注入位置的前缀块(含标记不合法的),被引用的块只排除不登记;超长块正文与复述窗口超限 fail-closed。正文见 §21.24 W0-14。

- R21-6.10 `[V1]` **hint `--canary` 的读集合与判定顺序**(细化 R20-3.3,§21.18 第 14 条):读集合在 R20-3.3.1 之外**只**追加 `.state/rsi/{canary.json, canary-admission.json, AUTO_PAUSE}` 与 HOME 侧 `rsi-personal/revocations.jsonl`(≤ 1MiB,超出按读取失败处理)的存在性与内容;不读私有仓库、不读信号库。`canary.json`(worker 持 `rsi/lock` 与 `personal/lock` 写,0600)= `{candidate_id, content_sha256, body, content_sha12, p_by_agent, agents_inject, background_fp, background_fp_ex, policy_fp, revocation_gen, generation}`。判定顺序与各分支的输出 / 写入见 R21-6.11 结果矩阵;其中「用当前配置现算 `policy_fp`(R20-6.9 的排除策略指纹)与 `canary.json.policy_fp` 不等」与「`revocations.jsonl` 含 `(candidate_id, content_sha256)`」都是 hint 自己现算的,不等 worker:排除写下或撤销凭据落盘后的下一次 hint 即停注入。

> **冻结后订正 W0-18(2026-11-11)**:`canary.json` 追加第十二键 `overlaps_preset`(worker 由 G4 写入);读集合不变。正文见 §21.24 W0-18。
>
> **冻结后订正 W0-21(2026-11-12)**:读集合追加 `.state/rsi/AUTO_PAUSE_BREAKER`(worker 熔断标记);判定表中「`AUTO_PAUSE` 存在」读作「`AUTO_PAUSE` 或 `AUTO_PAUSE_BREAKER` 任一存在」,任一读取失败按第 4a 行。正文见 §21.24 W0-21。

- R21-6.11 `[V1]` **hint `--canary` 结果矩阵**(按顺序判定,先命中先用;「C6」列表示该会话是否进 C6 分母):

| #   | 情形                                                                                                         | stdout              | 写入                                                  | C6  |
| --- | ------------------------------------------------------------------------------------------------------------ | ------------------- | ----------------------------------------------------- | --- |
| 1   | R20-1.6 跳过条件、状态 `off` / `stopped` / `armed`、配置不可用、停止采集                                     | 无                  | 无(R20-1.10 零写入)                                   | 否  |
| 2   | 自动循环未开启(R21-2.2)或 `RSI_AUTO_PHASE < 1`;agent 为 codex                                                | 无                  | 无                                                    | 否  |
| 3   | `canary.json` 不存在、无评估中候选、或读取 / 解析失败                                                        | 无                  | 无(没有合法 `candidate_id`,不伪造账行)                | 否  |
| 4   | 已知候选,但 `AUTO_PAUSE` 存在、准入未过、`policy_fp` 不符、agent 不在 `agents_inject`、撤销凭据命中(R21-9.5) | 无                  | 分组账一行 `arm=excluded` + 原因码                    | 否  |
| 4a  | 已知候选,但撤销凭据、准入文件或 `AUTO_PAUSE` 的读取 / 解析失败,或撤销凭据超过 1MiB                           | 无                  | 分组账一行 `arm=excluded`(`permit_unreadable`);不随机 | 否  |
| 5   | 已知候选,随机源报错                                                                                          | 无                  | 分组账一行 `arm=excluded`(`rng_error`)                | 否  |
| 6   | 已知候选,随机为 control                                                                                      | 关联标记行          | 分组账一行 `arm=control`                              | 是  |
| 7   | 已知候选,随机为 treat                                                                                        | 关联标记 + 追加部分 | 分组账一行 `arm=treat`                                | 是  |
| 8   | 第 6 / 7 行的账行追加失败                                                                                    | 无(未落账不输出)    | 无                                                    | 否  |

**未落账不注入**:第 6、7 行的 stdout 只在账行 `O_APPEND` 写入并 `fsync` 成功之后输出。计数行(若本次也输出)按 R20-3.3 的原有规则独立判定,与本表无关;两部分合计 ≤ 200 + 1536 字节。纯文本模式(无 `--format`)不走本表。

> **冻结后订正 W0-3(2026-11-09,用户 Q2)**:①第 2 行的「`RSI_AUTO_PHASE < 1`」改为「`< 2`(未到 V1b)」;②新增**第 2a 行(探针行)**,顺序在第 2 行之后、第 3 行之前:`AUTO_PAUSE` 不存在、该 agent 的 `canary-admission.json` 为 `probing` 且 `shape_version` / `agent_version` 现算一致 → 消费一张探针票 → 分组账一行 `arm=excluded` / `reason=admission_probe` / `candidate_id=null` / `marker` 非空 → 输出仅含标记的一行,C6 否;**探针先于候选存在性检查**,与候选无关;③R21-6.4 `assign` 行 excluded 的 `reason` 封闭枚举追加 `admission_probe`(唯一允许 `marker` 非空且 `candidate_id` 为 null 的取值)。正文与失效规则见 §21.24 W0-3。

### 21.7 固定分析计划与统计常量

- R21-7.1 `[V1]` **常量**(写进 `src/contracts/rsi.ts`,不可配置;标「待 V1.5 校准」的数值只能由 V1.5 报告后的契约修订改):`RSI_MIN_SESSIONS_PER_ARM`(lite / medium 20、heavy 30)、`RSI_MIN_CONTROL_EVENTS=15`(主判据)、`RSI_MIN_CONTROL_EVENTS_C3=30`(待 V1.5 校准)、`RSI_MAX_RR_CI_WIDTH=0.6`(双侧 90% 区间)、`RSI_MAX_SESSIONS_PER_ARM=120`、`RSI_MAX_CANARY_DAYS=90`、`RSI_PERMUTATIONS=2000`、`RSI_ALPHA_BETTER=0.05`(单侧)、`RSI_RR_BETTER_UPPER=0.7`、`RSI_ALPHA_WORSE_TOTAL=0.10`、`RSI_ALPHA_BETTER_LOOK=0.025`、`RSI_LOOK_EVERY=10`、`RSI_TOOLCALL_DROP_SUSPECT=0.40`、`RSI_ANALYSIS_PLAN_VERSION`。保护指标界限(待 V1.5 校准):C1 率比 < 1.15;C2 几何均值比 < 1.15;C3 率比 < 1.25;C4 绝对上限(canary ≤ 1536 字节 / 会话;常驻 ≤ 自动配额);C5 率比 < 1.15(标注 ≥ 200 条后才可用);C6 两组完整率差 < 5 个百分点。边界一律:非劣效 = 上界**严格小于**界限;伤害 = 下界**严格大于** 1(或 C6 差值下界严格大于 5 个百分点);生效 = 上界**小于等于** 0.7 且单侧 p ≤ α。

> **冻结后订正 W0-19(2026-11-12)**:本条「伤害 = 下界严格大于 1(或 C6 差值下界严格大于 5 个百分点)」在 canary / adopted 的**判变差**(R21-7.4)中被取代:判变差只用分层置换 p 值,零假设为 C1 / C3 率比 = 1、C2 均值差 = 0、C6 完整率差 = 0(越界即伤害,方向偏紧)。V2 静态阶段 R21-8.4① 的口径不变。正文见 §21.24 W0-19。

- R21-7.2 `[V1]` **分析单位与统计量**(`analysis-plan v1` 的已定部分):单位 = 会话;分层 = agent × 项目,任一组会话数 < 2 的层并入该 agent 的「其它」层;C1、C3 与主判据用 Mantel–Haenszel 率比;C2 用 `log(1 + retry_chain_len)` 的分层均值差(即几何均值比);C6 用分层完整率差;p 值由分层置换(`RSI_PERMUTATIONS` 次,随机源可注入、种子写审计)给出,不假设泊松独立。两组均零事件 → 证据不足。
- R21-7.3 `[V2]` **判生效**(三重门槛全满足后才查看):每组 ≥ `RSI_MIN_SESSIONS_PER_ARM`、对照组主判据事件 ≥ 15、主判据率比区间宽度 ≤ 0.6;主判据单侧显著且上界 ≤ 0.7;C1、C2、C3、C6 每项非劣效;C4 未越限;每会话工具调用数降幅 ≤ 40%;profile ≥ medium 且 V3 起另需 G8 通过且当前 `case_set_sha256` 与分组账一致。只在门槛首次满足时与到上限时各查看一次(各 α = 0.025)。**区间构造**(置换反演的网格、步长)与数值夹具属 `analysis-plan v1` 的附表,由 V1.5 的契约修订写入;附表写入前,一切需要区间的正向判定(本条、R21-7.5、R21-8.4②)**不可判通过**。
- R21-7.4 `[V1]` **判变差**(不需要三重门槛,只用置换 p 值):总 α = 0.10 在 C1、C2、C3、C6 四项间平分(各 0.025,Bonferroni);每项按 Lan–DeMets O'Brien–Fleming 型 spending,信息时间 t = min(1, 对照组有观测会话数 / 120),每 `RSI_LOOK_EVERY` 个新有观测会话查看一次;任一越过边界 → `rolling_back`(`harm_<指标>`);C4 越限即回滚。canary 与 adopted 各用独立的查看计划(信息不累计);`background_fp` 换段后新段从 t = 0 重新计。判定关闭(R21-7.9)时**变差方向照常生效**。

> **冻结后订正 W0-19(2026-11-12)**:C6 的变差检验 = 「完整率差(control − treat)= 0」的单侧置换 p(偏向回滚),不是 V2 非劣效界限。正文见 §21.24 W0-19。

- R21-7.4a `[V1]` **判变差的稀疏分层规则**(现在就定,不等附录):某次查看时,并层(R21-7.2)之后仍有任一组 < 2 个会话的层,本次查看把该层剔除出置换检验,剔除的会话数写进审计;剔除后无层可用 → 本次查看**不判定、不消耗 α**,信息时间照常推进,下一次查看重试;到上限时仍从未完成过一次有效查看 → 按「证据不足」走 R21-7.6(经回滚到 `expired`)。这一规则只作用于不需要区间的变差方向;正向方向的稀疏处理仍属 `§21.7a`(R21-7.13 ③)。
- R21-7.5 `[V2]` **留出组**(adopted):注入 0.8 / 留出 0.2;留出组 ≥ `RSI_MIN_SESSIONS_PER_ARM` 且全部保护指标非劣效 → `stable`;变差方向同 R21-7.4;到上限仍证据不足 → `rolling_back`(`target_terminal=expired`)。

> **冻结后订正 W0-10(V1i-7)**:OBF 消耗取**累计** `α*(t_k)`(偏向回滚);`Φ`、`Φ⁻¹` 用固定有理逼近,数值夹具写容差。

- R21-7.6 `[V1]` **证据不足**:区间过宽、指标缺失、两组零事件 → 不判生效;到上限 → 经回滚到 `expired`(M9 A)。
- R21-7.7 `[V1]` **背景分段**:注入阶段按分组账 `background_fp` 分段,跨段不合并;主分析只用当前段,之前的段只作敏感性分析(v3.1 §0a.2)。本机 payload 漂移(登记表报告某托管块被用户改过)期间分析暂停,不计入任何组。
- R21-7.8 `[V1]` `overlaps_preset=true` 的候选照常评估,在报告与功效模拟里单列。
- R21-7.9 `[V1]` **判定开关**:常量 `RSI_DECIDE_BETTER_ENABLED`,V1 与 V1.5 恒为假;V1.5 报告通过、用户在场看过(§10.3 动作 3)且 `analysis-plan v1` 附表已写入后,随 V2 的契约修订置真。为假时 canary 只会经回滚走向 `rolled_back` 或 `expired`。变异:常量缺省为真 → 契约测试红。
- R21-7.10 `[V1.5]` **只记录期**:≥ 30 个 UTC 日只写分组账与评估结果;「本会判生效」只记为报告里的 `would_adopt` 计数,不执行转移。`§21.7a` 写入之前没有既定的区间算法,报告对正向方向一律记「不可判」,不输出 `would_adopt`(R21-7.13)。
- R21-7.11 `[V1.5]` **功效模拟**:用本机真实历史信号的发生率与过度离散重抽样,报告上限内可检出的最小效应量;常见聚类都检不出 30% 改善 → 统计生效通道在本机不可用,判定保持关闭,并如实提示用户。
- R21-7.12 `[V1.5]` **无效果模拟验收**(模拟里已知真值):注入无关文本,误生效率 ≤ 5%;每 100 个候选至多 5 个误生效,且误生效候选在 stable 监视期内被回滚的比例 ≥ 50%。**上线后的可观测代理**(生产没有真值):「已到 `adopted` 或 `stable` 后又因 `harm_*` 回滚」的事件,30 个 UTC 日内 ≥ 2 次 → 熔断 `rollback_storm`(与 B1 同码)。
- R21-7.13 `[V1]` **未定项是正向判定的硬前置**(评审 #14 的未处理部分):`analysis-plan v1` 中以下各项在本节**尚未写定**:①置换反演求区间的网格范围与步长(C1–C3 率比、C2 几何均值比、C6 差值);②C3 事件门槛 `RSI_MIN_CONTROL_EVENTS_C3` 与 R21-7.1 各非劣效界限的校准值(现值是待校准的占位);③极稀疏分层(全部层并入「其它」后仍有一组 < 2 会话)在**区间构造**中的处理(变差方向的同一情形已由 R21-7.4a 定死);④数值夹具(给定输入 → 唯一的区间与判定)。在 V1.5 的契约修订把这四项写进本节附录 `§21.7a`、且数值夹具测试通过之前:`RSI_DECIDE_BETTER_ENABLED` 必须为假,不存在任何 `canary → adopted`、`adopted → stable`、静态阶段「证实非劣效」(R21-8.4②)的判定;只允许不需要区间的判定(R21-7.4 的置换 p 值判变差、C4 绝对上限、到上限到期)。**分期自洽**:V1 与 V1.5 只有变差方向与到期(R21-4.1 中这两期的正向转移只有 `shadow → canary`,它不依赖区间);V2 的进入条件包含「`§21.7a` 已写入且夹具通过」(§21.0);V2 的静态伤害判定(R21-8.4①用区间下界)同样只在 V2 起才有,不早于附录。若 V1.5 交不出附录,V2 不开工,循环停在「只提示 + 变差回滚」。

### 21.8 本机静态生效与静态阶段 `[V2]`

- R21-8.1 `[V2]` **本机 payload** = npm 包 payload(含预置技能)+ 私有仓库中候选的渲染结果;**渲染集合按每 agent 的部署意图选取**:某候选对某 agent 被渲染,当且仅当该 agent 的 `deploy ∈ static_pending|static`(不是「`lifecycle=stable` 就渲染」);`withdraw_pending` / `injected` / `none` 一律不渲染,所以撤回后的候选不会被下一次渲染重新部署。只由 kit 在本机渲染,`layer=personal` 在本机 payload 里照常输出(修订 §4.2,§21.18 第 1 条)。`category=exec` 的候选**永不**进本机 payload,它的部署语义见 R21-4.3a。本机 payload 写在 `.local/share/agent-kit/local-payload/`(kit 条目之内),有自己的 `integrity.json` 与本机锚点。
- R21-8.2 `[V2]` **safe 条件**(修订 §19.6,§21.18 第 7 条):§19.6 原条件全部保留,新增评估时机「本机 payload 变化后」(rsi worker 按 R21-3.3 锁序持 `rsi/lock` → `personal/lock` → sync 锁评估);新增条件与原因码:`[rsi.auto] enabled = true`(否则不评估、不留记录);差异只落在 `origin=auto_rsi` 文件上(`local_non_auto_diff`);差异里的每个自动产出文件对应一个该 agent `deploy ∈ static_pending|static` 的 `stable` 候选(`candidate_not_stable`);不在 `auto_paused`(`auto_paused`,只约束增加影响的方向)。结果写 `rsi-personal/last_local_sync.json`(R21-3.2),**不写** `UpdateState.last_auto_sync`(那是 update 锁保护的包 payload 记录)。锚点信任来源是本机 kit(不是 npm 来源证明),文档与 `doctor` 如实写明。
- R21-8.3 `[V2]` 某 agent 的 `static_pending` 持续 7 个 UTC 日仍未同步成功(safe 条件不满足)→ 候选 `rolling_back`(`static_sync_timeout`);期间该 agent 继续按 0.8 / 0.2 注入。这与 R21-8.6(已同步后 120 会话证据不足的撤回)是两条不同路径。
- R21-8.4 `[V2]` **静态阶段三种结论**(每 agent 分别,转前 vs 转后;只用于触发回滚,不用于证明效果):转前 / 转后的配对键是 `background_fp_ex`(去掉当前候选托管块后的背景哈希,R21-6.4),同一 `background_fp_ex` 下的转前与转后数据才配对;`background_fp_ex` 变化即重新开始该 agent 的监视期;登记表报告该托管块漂移期间暂停分析。①**检出伤害**:C1–C3 任一转后 / 转前率比下界 > 1,或 C6 完整率「转前 − 转后」差值下界 > 5 个百分点(R21-7.4 的序贯与 α 分配)→ `rolling_back`;②**证实非劣效**:C1–C3 率比上界 < 界限且 C6 差值上界 < 5 个百分点 → 该 agent `watch.result=passed`;③**证据不足**:继续。零事件同 R21-7.2。
- R21-8.5 `[V2]` **判定时点与分母**:分母 = 有完整观测、资格成立的会话(C6 例外,用全部被渲染的会话);转后 ≥ 20 个会话起每 10 个会话查伤害;转后 ≥ 40 个会话起每 10 个会话判一次是否通过。
- R21-8.6 `[V2]` **上限与撤回**:某 agent 转后 120 个会话仍未证实非劣效 → 该 agent `static → withdraw_pending`,经撤销路径移除其托管块,完成后 claude / pi 回 `injected`(0.8 / 0.2),codex 回 `none` 并保持关闭。`watch.result` 的赋值:撤回进行中(`withdraw_pending`)保持 `pending`;撤回完成、claude / pi 回到常驻注入 → `withdrawn_residual`;codex 撤回完成 → `withdrawn_ended`;常驻注入满 120 会话、经撤销路径移除完成 → `withdrawn_ended`(R21-6.8)。撤回中途崩溃按 journal 续做。
- R21-8.7 `[V2]` **影响面与 codex**:先只对 claude 与 pi 放行静态部署;codex 在 claude / pi 的 `watch.result` 都为 `passed`、且 codex 自身已有 ≥ 20 个转前会话后才 `none → static_pending`,再单独走一个监视期,独立维护转前 / 转后数据与分段。监视期结束后按 agent 用控制图(C1–C3 的 28 会话滚动率越过监视期估计的 99% 上界 → 回滚);控制图常量为代码常量。
- R21-8.8 `[V2]` C4 越过绝对上限、用户 `veto`、熔断 `apply_failed` → 直接 `rolling_back`。
- R21-8.9 `[V2]` 锁序见 R21-3.3;sync 锁拿不到 → `declined locked`,下一次 worker 再试。
- R21-8.10 `[V2]` `check-publish` 断言包 payload 里不存在 `layer=personal` 或 `origin=auto_rsi` 条目;方法技能只从框架源码固定路径取,并核对来源路径与文件集合(§21.18 第 21 条)。

### 21.9 回滚四段与撤销路径

- R21-9.1 `[V1]` **四段补偿流程**(`rollback.phase`,journal `rsi-personal/txn/<id>.json`;`retiring` 与 E1 授权身份变化也走同一流程,只是 `target_terminal` 不同):

> **冻结后订正 W0-15(2026-11-10)**:第三段的私有仓库移除按「已接受 HEAD 底稿 + 显式 delete(只限 kit 管理命名空间)」提交,不整树替换。正文见 §21.24 W0-15。

> **冻结后订正 W0-22(2026-11-12)**:四段动作与判据不变;终态批次分 E1(`veto` 事件即时黑名单)与 E2(终态批次),冷却按进入回滚时的原因发(原保护);`RollbackOutcome` 的失败 variant 带封闭 `cause`。正文见 §21.24 W0-22 第 9、13 条。

| 子状态                   | 动作                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 完成判据(机器可判)                                                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rollback_requested`     | 写 journal(含 `reason`、`target_terminal`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | journal 落盘(fsync)                                                                                                                                                                  |
| `injection_disabled`     | 先写撤销凭据(R21-9.5,`revocations.jsonl` 一行,`fsync`)——它单独即可让 hint 与 `exec-run` 停止(R21-6.10、R21-16.2b)。**例外**:`reason=identity_changed`(E1,`target_terminal=shadow`)不写撤销凭据,改以旧身份的拒绝标记(R21-16.2c)作为本段完成依据,journal 记 `kind=identity_change` 与 `identity12`,恢复与对账按此识别、继续;仓库可达且状态为 `confirmed` 时再把 `canary.json` 去掉该候选(`generation + 1`)、分组账追加一行 `kind=stop`、`category=exec` 另从 `exec-enabled.json` 删除该候选;**仓库不可达,或状态为 `stopped`(前台撤销命令)、`off`(缩减入口)时**,这三项不访问、记为「待对账」——`stopped` / `off` 下 hint 不输出任何内容(R21-6.11 第 1 行)、`exec-run` 被守卫 1 / 2 拦住,持久拒绝已足够,worker 恢复运行后按 R21-9.5 无条件补清 | 撤销凭据(或 `identity_changed` 时旧身份的拒绝标记)已落盘;仓库可达且状态为 `confirmed` 时另要求磁盘上的 `canary.json` 与 `exec-enabled.json` 不含该 id(其余情形由 R21-9.5 的对账补完) |
| `static_removal_pending` | 用「候选集合 − 回滚目标」+ 内容寻址快照重建私有仓库目标树并提交(R21-3.6);重渲染本机 payload,只做差量(以「上次已同步版本减去回滚目标」为目标,不顺带生效其它 `static_pending` 候选)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 私有仓库 HEAD 的树 sha 等于目标树 sha                                                                                                                                                |
| `rollback_complete`      | 经撤销路径同步 HOME                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | HOME 中该候选的托管块 / 独占文件不存在                                                                                                                                               |

- R21-9.2 `[V1]` V1 没有静态部署,`static_removal_pending` 只做私有仓库提交、`rollback_complete` 的判据恒真;V2 起完整执行。
- R21-9.3 `[V1]` **撤销路径**(新 sync 模式,`syncRevoke`,§21.18 第 9 条):只允许**删除**自动产出的托管块 / 独占文件(每个由 `source=local` 且 `origin=auto_rsi` 的登记表条目唯一标识);**不受** `auto_paused`、候选状态条件、操作数上限、`[rsi.auto] enabled` 阻挡;**仍遵守**漂移规则(用户改过 → 不覆盖、停在 `static_removal_pending`、`rsi auto status` 提示)与 §19.2 的路径安全检查;沿用 sync 事务与备份,可 `sync --rollback`。自动产出一律写独立托管块或独占文件(不与包 payload 共用块)。
- R21-9.3a `[V1]` **人工分叉下的撤销**:R21-3.5 判为 `personal_repo_diverged` 或 `personal_owner_changed` 时,第三段的私有仓库部分返回 `deferred`:不提交、不改引用、不动索引与工作树(**不 reset 用户改动**);本机 payload 的重渲染改用「上次已同步版本减去撤销凭据所列候选」作目标(不需要读私有仓库),第四段照常经撤销路径清理 HOME。`PersonalLifecycleRecord` 的权威副本推进被推迟,工作副本记 `repo_removal_deferred=true`;分叉解除(回到记录提交或 rebase-baseline)后的第一次持锁写入方先补做被推迟的提交,再做其它事。第三段完成判据在 `deferred` 下改为「本机 payload 已不含该候选」。
- R21-9.4 `[V2]` 撤销路径在 `stopped` 状态下不由 worker 执行(worker 不运行),但前台 `rsi auto clear --write` / `rsi rollback --to --write` / `rsi veto` 可执行(与 `rsi purge --write` 同类,完成的是用户已授权的减少影响;R20-1.3 `stopped` 行的允许写集合随之追加,§21.18 第 42 条)。
  验收:仓库可达、状态为 `stopped`、`exec-enabled.json` 仍有 E1 条目时,前台 `rsi auto clear --write` 退出 0 完成撤销且不改启用表;之后 `rsi confirm` 恢复,worker 第一次拿锁先对账删除该条目,期间与之后 `exec-run` 对该候选都零调用。
- R21-9.5 `[V1]` **缩减权限撤销与撤销凭据**:

> **冻结后订正 W0-1 / W0-9(2026-11-09)**:①撤销凭据与「对账先于授予 / 提交前锁内重读」**自 V1a 起生效**(`rsi auto clear` 对 `proposed` / `shadow` 的 `off` 缩减入口亦然),`canary.json` / 分组账 / payload 的清理部分归 V1b;②`revocations.jsonl` **不新增 home-fs 追加原语**,改为持 `personal/lock` 的整文件原子重写(语义等价「只增不删」),上限 `RSI_REVOCATIONS_MAX_BYTES`。

- **撤销凭据** `rsi-personal/revocations.jsonl`(`RsiRevocationLine`,0600,持 `personal/lock` 追加并 `fsync`;只增不删):`{at, candidate_id, content_sha256, identity12, reason, by: worker|clear|rollback_to|veto|exec_event}`。凭据是「该候选的这份内容不得再注入、不得再部署、不得再执行」的权威记录,优先于仓库 `.state` 里的任何缓存。

> **冻结后订正 W0-17(2026-11-11,用户选择框「按写入方约束原因」)**:`reason` 不再接受全部转移原因码,改按 `by` 约束(只取终止 / 异常原因码;正常转移码、G 码、`identity_changed` 一律拒绝),对照表见 §21.24 W0-17。

- **缩减入口**:`[rsi]` 配置不可用(`off`)或 `owner_repo_fp` 指向的仓库已不存在时 worker 不运行,但 `rsi auto clear [--write]` 仍可用:只读写 HOME 侧(登记表、`rsi-personal/`、私有仓库、本机 payload),只拿 `personal/lock` → sync 锁。它为每个非终态候选写撤销凭据(第二段完成),按 R21-9.3a 处理私有仓库(干净则提交,否则 `deferred`),以「上次已同步版本减去凭据所列候选」重渲染本机 payload,经撤销路径清理 HOME(第四段);仓库 `.state` 下的 `canary.json`、分组账、`exec-enabled.json`、工作副本**不访问**,记为待对账,不把访问不到的文件当作已改写。
- **对账先于授予**:任何会授予影响的写入(写 `canary.json`、写或放宽 `exec-enabled.json`、渲染本机 payload、任一「增加影响」的转移)都必须在持 `personal/lock` 时重读 `revocations.jsonl`;凡被凭据列出的候选一律不授予。worker(含配置恢复、旧仓库重新可达、换回旧仓库的情形)每次拿锁后第一件事是**对账**:对每条凭据,**无论**仓库里该候选的工作副本是否已是终态,都核对并清理对应的授予缓存(去掉 `canary.json` 条目、删 `exec-enabled.json` 条目、补分组账 `kind=stop` 行——stop 行带 `revocation_ref` = 该凭据行的 sha256 前 16 位,已有同值的行即不重复写);工作副本不是终态时再推进到终态(原因 `revocation_reconciled`);对账未完成前不做任何增加影响的转移。`canary.json.revocation_gen` 记生成时凭据的行数,hint 与 `exec-run` 见到行数更多时照样以凭据内容为准(不信任缓存)。
- **旧 worker 仍在运行**:它写 `canary.json` / `exec-enabled.json` 之前必须拿 `personal/lock` 并重读凭据(上一条),拿不到就放弃本次写入;已经写出的旧缓存被 hint 与 `exec-run` 的凭据检查拦住。
- R20-1.3 `off` 行的允许写集合随之追加这一项(§21.18 第 42 条;§21.22 Q-C)。验收:①`off` 下 clear 后,把原仓库恢复为可达并重新启用配置,下一次 hint 对被清候选为 `excluded`、`exec-run` 零调用,worker 首次运行完成对账;②clear 过程中原仓库不可达,clear 仍以退出 0 完成且未创建任何仓库 `.state` 文件;③旧仓库 worker 持 `rsi/lock` 时并发 clear,两者经 `personal/lock` 串行,结果中被清候选没有任何授予写入;④工作副本已是终态但 `canary.json` / `exec-enabled.json` 仍残留该候选:下一次对账后两处都不含该候选,分组账只多一条 stop 行。
- R21-9.6 `[V1]` 回滚每个子状态都可注入崩溃并续做;续做再崩溃同样可续。

> **冻结后订正 W0-20(2026-11-12,用户选择框「journal 加字段」)**:为使任一子状态都能不依赖仓库可读地续做,`PersonalTxn` 追加 `content_sha256`、`by`、`terminal_event`,首次写 journal 时一起落盘。正文见 §21.24 W0-20。

### 21.10 熔断 `auto_paused`

- R21-10.1 `[V1]` 任一触发即进入 `auto_paused`:按 R21-2.2 的事件分类,「增加影响」的转移全部禁止,其余照常;**撤销路径不受阻挡**。当前评估中候选的注入停止——hint 直接看 `AUTO_PAUSE` 标记(用户暂停,不等 worker),worker 写熔断码时同时把 `canary.json` 置为不注入(`generation + 1`);`lifecycle` 不变,解除后恢复注入,暂停期间的会话 `arm=excluded`、不计入任何一组。与 R20-6.5 的 `safety` 熔断并列:后者停采集,前者只停增加影响。

> **冻结后订正 W0-22(2026-11-12)**:hint 读 `AUTO_PAUSE` 与 `AUTO_PAUSE_BREAKER` 两个文件(见 W0-21);`user_paused` 判据 = 用户文件存在;resume 对用户文件的删除按实例令牌、不碰熔断文件。正文见 §21.24 W0-22 第 1 条。

> **冻结后订正 W0-23(2026-11-12)**:熔断标记 `AUTO_PAUSE_BREAKER` 在「状态已无熔断码」时是否补码,由 `state.json.auto_pause.released_marker_id`(解除证据)判定:标记的实例标识 `id` 与证据相等 = 已解除的残留,删标记、不补码;不等 / 任一缺失 = 触发窗口,补码(`at` 只作展示,不参与判定)。正文见 §21.24 W0-23 第 1 条。

- R21-10.2 `[V1]` **码表**(`RSI_AUTO_PAUSE_REASONS`,写进 `state.json.auto_pause.reasons`,可同时存在多个):

| 码                      | 条件                                                                           | 解除                                                                                                       | 期  |
| ----------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | --- |
| `rollback_storm`        | 30 个 UTC 日内自动回滚 ≥ 3 次;或 R21-7.12 的上线代理事件 30 个 UTC 日内 ≥ 2 次 | `rsi auto resume`(TTY,重查 `gate_internal`、`apply_failed`、`personal_repo_invalid`、`budget_high_legacy`) | V1  |
| `gate_internal`         | 任一闸 / 评估器 / 转移函数抛内部错误;本代循环越过配额 80% 未配对退役           | 同上                                                                                                       | V1  |
| `apply_failed`          | 本机 payload 渲染或 sync 事务失败、残留 txn                                    | `sync --resume` / `--rollback` 后 `rsi auto resume`                                                        | V2  |
| `personal_repo_invalid` | R21-3.4 结构性问题;R21-3.5 情形③                                               | 修好后 `rsi auto resume`                                                                                   | V1  |
| `budget_high_legacy`    | 自动配额占用 ≥ 90% 且不是本代循环造成                                          | 退役腾出空间后自动解除                                                                                     | V1  |
| `cost_high_legacy`      | M11 注入 / 常驻上限的遗留超限                                                  | 回落后自动解除                                                                                             | V1  |
| `no_observation`        | 7 个 UTC 日无任何有观测会话而 L0 有运行记录(采集中断)                          | 采集恢复后自动解除                                                                                         | V1  |
| `redaction_changed`     | 脱敏规则版本变化或 `known_gap` 新增                                            | `rsi auto resume`                                                                                          | V1  |
| `user_vetoes`           | 7 个 UTC 日内 `rsi veto` ≥ 2 次                                                | `rsi auto resume`                                                                                          | V1  |
| `kit_major_changed`     | kit 主版本变化                                                                 | `rsi auto resume`                                                                                          | V1  |
| `user_paused`           | 用户 `rsi auto pause`(`AUTO_PAUSE` 标记存在)                                   | `rsi auto resume`                                                                                          | V1  |
| `isolation_unverified`  | E1 探针失败、探针版本变化、运行时版本 / 配置指纹不一致(只暂停 E1 类)           | 探针重新通过后自动解除                                                                                     | V6b |

- R21-10.3 `[V1]` `personal_repo_diverged` 与 `personal_owner_changed`(R21-3.5 情形② / ④)不是熔断码,是单独的暂停原因(`state.json.auto_pause.diverged` / `.owner_changed`),只阻挡增加影响,用 `rsi auto rebase-baseline [--adopt-owner]` 或回到记录提交解除。
- R21-10.4 `[V1]` 「自动解除」由 worker 在持锁时重查条件;「`rsi auto resume`」只清除可人工解除的码,条件仍成立的码保留(resume 对它退出 1 `RSI_AUTO_RESUME_BLOCKED reason=<码>`)。

> **订正见 W0-41(2026-12-10)**:`gate_internal` 的 resume 重查列 = {`gate_internal`〔闸全局读口探针〕、`personal_repo_invalid`};「本代循环越过配额 80% 未配对退役」这条起因 V1 无触发实现;`rollback_storm` 的重查列不变。

> **冻结后订正 W0-22(2026-11-12)**:`rsi auto resume` 的结果追加:仍有 `personal_repo_diverged` / `personal_owner_changed` / 条件仍成立的自动解除码时退 1;请求完成但熔断标记待 worker 删除时退 0 并输出 `RSI_AUTO_RESUME_PENDING`。正文见 §21.24 W0-22 第 2 条。

> **冻结后订正 W0-23(2026-11-12)**:自动解除与 `rsi auto resume` 把熔断码清到无剩余码的那一次状态写入,必须同时写 `auto_pause.released_marker_id`(被解除的标记的 `id`);否则残留标记会在下次 worker 运行时把已解除的码补回。正文见 §21.24 W0-23 第 1 条。

### 21.11 防止重复提出

> **冻结后订正 W0-26(2026-11-15,owner 选择框「批准单账」)**:黑名单 / 墓碑 / 冷却进同一个带版本号的 effects 账 `.state/rsi/effects.json`,取代下列 R21-11.3 / 11.4 的两个文件位置;指纹匹配、上限、永久性、仅 TTY `--lift` 等数据语义逐项保留。正文见 §21.24 W0-26。

> **订正见 W0-40 第 14 条(2026-12-07)**:`gate_red` 的原因是 `pitfall_unwired`(能力未接通,不是内容被否)时,`rejected_gate` 终态**不写墓碑、不起冷却**(终态效果单一事实源 `terminalEffectsOf` 对该终态返回空批次);其余闸红的墓碑 / 冷却规则不变。

- R21-11.1 `[V1]` **聚类冷却**(UTC 日历):自动回滚 90 天、`expired` 30 天、`rejected` 连续 5 次 7 天;期间该聚类不进 digest。与 tainted 独立。
- R21-11.2 `[V1]` **文本指纹**:规范化正文的 HMAC-SHA256(本机密钥 `.state/rsi/fp.key`,0600,32 字节随机,首建经 `createExclusive`)+ 近似指纹(固定 shingle 参数,常量);与冷却同期失效;只在本机,永不进投稿、日志、`--json`(只出前 8 位用于人工对照)。
- R21-11.3 `[V1]` **用户否决**:`rsi veto <id>` 的指纹永久黑名单(~~`.state/rsi/veto.json`~~ → `.state/rsi/effects.json` 的 `blacklist`,见 W0-26);只能前台 `rsi veto --lift <id>` 解除(TTY)。未部署候选直接 `rejected`,已部署候选进 `rolling_back`(R21-12.6)。
- R21-11.4 `[V1]` **墓碑**:终态 id 进 ~~`.state/rsi/tombstones.json`~~ → `.state/rsi/effects.json` 的 `tombstones`(见 W0-26),ingest 与 G4 拒复用。
- R21-11.5 `[V1]` **taint 扩展**(修订 R20-4.7,§21.18 第 15 条):证据项目被排除或 purge 命中 → `proposed` / `shadow` / `blocked` 候选直接 `rejected`(`tainted`);已部署候选进 `rolling_back`(`tainted`)。「立即生效」收窄为:下一次 hint 起不再注入、不再作新证据;静态撤销单独报告完成;已进模型上下文的收不回。
- R21-11.6 `[V1]` `rsi purge --write` 额外对私有仓库做历史改写(重建 `rsi` 分支,去掉含命中候选的提交内容),并报告「备份与系统级快照不在 kit 管辖范围」。

> **冻结后订正 W0-15(2026-11-10)**:历史改写照旧;重建出的每一棵树都保留 kit 管理命名空间外的路径与未命中的用户文件。正文见 §21.24 W0-15。

### 21.12 命令面、退出码与稳定码

```
agent-kit rsi auto status [--json]                                        [V1]
agent-kit rsi auto pause                                                  [V1]
agent-kit rsi auto resume                                                 [V1]
agent-kit rsi auto clear [--write]                                        [V1]
agent-kit rsi auto rebase-baseline [--adopt-owner]                        [V1]
agent-kit rsi veto <id> | --lift <id>                                     [V1]
agent-kit rsi rollback --to <YYYY-MM-DD> [--write]                        [V1]
agent-kit rsi report [--week | --since <YYYY-MM-DD>] [--json]             [V1]
agent-kit rsi show <id>                                                   [V1]
agent-kit rsi contrib show <id> | export <id> --out <目录> | submit <id>  [V4]
agent-kit rsi capability inventory --agent <a> [--json]                   [V5]
agent-kit rsi capability authorize <cand_id>                              [V5]
agent-kit rsi capability ticket <auth_id> | verify <ticket_id> | disable <adoption_id>   [V5]
agent-kit rsi isolation probe [--explain] [--json]                        [V6b]
agent-kit rsi exec-run <id> --agent <a> --marker <m>                       [V6a]
agent-kit rsi exec-prepare <id>                                           [V6a]
agent-kit rsi exec-confirm <id>                                           [V6a]
```

**命令桩与分期**:某期之前注册的子命令一律是命令桩,退出 64(§7),不输出 `phase_not_available`;`RSI_NOT_RUN reason=phase_not_available`(退出 4)只用于**已注册**命令遇到本期尚不可用的分支(例如 V6a 期间 `rsi exec-run` 要求真实宿主执行,R21-16.2)。`rsi status --json` 沿用 R20-3.4.2 的键集合并追加 R21-13.1 的键(`rsi auto status` 只输出追加部分)。

**输出边界的例外**(修订 R20 通用约定「stdout 只含计数、枚举、id、哈希前缀」,§21.18 第 43 条):只有下列输出可以含正文或相对路径,且除 hint 外都要求 stdout 为 TTY:`rsi show`(候选正文)、hint `--canary` 的 treat 部分(候选正文,R21-6.3)、`rsi contrib show` / `submit` 的确认展示(草稿全文与将执行的命令)、`rsi auto rebase-baseline` 的确认清单(私有仓库内相对路径)、`rsi capability authorize` 的授权展示(包标识、版本、闭包清单、权限三栏)、E1 首次宿主运行确认(脚本全文、manifest、闭包清单)。全部经 R20-3.5.2 同口径的控制字符 / bidi 清洗,带 R21-1.9 标签;绝对路径、HOME、用户名在这些输出里仍被泄漏闸拦(R20-3.5.6 同理,豁免只限上述字段)。

**命令 × 退出码**(多结果用 `combineExitCodes`):

| 命令                          | 0                | 1                                                  | 2                                   | 3                             | 4                                                                                                                                                                                        | TTY / 锁                           |
| ----------------------------- | ---------------- | -------------------------------------------------- | ----------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `rsi auto status`             | 成功(含暂停状态) | —                                                  | `unknown_arg`                       | 状态文件过不了 schema         | `RSI_SNAPSHOT_BUSY`                                                                                                                                                                      | 否 / 不拿                          |
| `rsi auto pause`              | 已写或已存在     | —                                                  | `unknown_arg`                       | `write_denied`                | `off`(找不到仓库)                                                                                                                                                                        | 否 / 不拿                          |
| `rsi auto resume`             | 全部清除         | `RSI_AUTO_RESUME_BLOCKED`                          | `not_tty`                           | `RSI_FAIL_CLOSED`             | `locked`、`off`                                                                                                                                                                          | 是 / 三把锁                        |
| `rsi auto clear`              | 完成 / 干跑      | 部分条目漂移停住                                   | `not_tty`(仅 `--write`)             | `RSI_FAIL_CLOSED`             | `locked`                                                                                                                                                                                 | `--write` 是 / R21-9.5             |
| `rsi auto rebase-baseline`    | 已改写记录       | `RSI_CONFIRM_DECLINED`                             | `not_tty`                           | `RSI_FAIL_CLOSED`             | `not_diverged`、`locked`                                                                                                                                                                 | 是 / 三把锁                        |
| `rsi veto`                    | 已写黑名单       | —                                                  | `not_tty`、`unknown_id`             | `RSI_FAIL_CLOSED`             | `locked`                                                                                                                                                                                 | 是 / 三把锁                        |
| `rsi rollback --to`           | 完成 / 干跑      | 部分条目漂移停住                                   | `bad_date`、`not_tty`               | `RSI_FAIL_CLOSED`             | `locked`                                                                                                                                                                                 | `--write` 是 / 三把锁              |
| `rsi report`                  | 成功             | —                                                  | `bad_date`、`mode_conflict`         | 状态文件过不了 schema         | `RSI_SNAPSHOT_BUSY`                                                                                                                                                                      | 否 / 不拿                          |
| `rsi show`                    | 成功             | —                                                  | `not_tty`、`unknown_id`             | `output_leak`                 | —                                                                                                                                                                                        | 是 / 不拿                          |
| `rsi contrib show` / `export` | 成功             | —                                                  | `not_tty`、`unknown_id`、`bad_path` | `output_leak`、`write_denied` | `locked`                                                                                                                                                                                 | show 是 / export 拿 `contrib/lock` |
| `rsi contrib submit`          | PR 已创建        | `RSI_CONTRIB_DEGRADED`(R21-17.11)                  | `not_tty`、`unknown_id`             | `RSI_FAIL_CLOSED`             | `locked`、`rate_limited`                                                                                                                                                                 | 是 / `contrib/lock`                |
| `rsi capability *`            | 成功             | `RSI_CONFIRM_DECLINED`、`manual_recovery_required` | `not_tty`、`unknown_id`             | `RSI_FAIL_CLOSED`             | `locked`、`ticket_expired`                                                                                                                                                               | authorize / disable 是             |
| `rsi isolation probe`         | `verified`       | `unverified`(有归因码)                             | `unknown_arg`                       | `probe_error`                 | `no_runtime`、`locked`                                                                                                                                                                   | 否 / `exec/lock`                   |
| `rsi exec-run`                | 已运行           | `RSI_EXEC_DECLINED`                                | `unknown_id`、`bad_marker`          | `RSI_FAIL_CLOSED`             | `RSI_EXEC_NOT_RUN`(`auto_disabled`、`paused`、`exec_off`、`probe_stale`、`unverified`、`revoked`、`denied`、`not_enabled`、`agent_off`、`not_treat`、`exec_busy`、`phase_not_available`) | 否 / `exec/lock`(不拿 `rsi/lock`)  |
| `rsi exec-prepare`            | 试跑通过         | 试跑未通过(断言 / 资源 / 超时)                     | `unknown_id`                        | `RSI_FAIL_CLOSED`             | `RSI_EXEC_NOT_RUN`(`exec_busy`、`exec_off`、`unverified`、`probe_stale`、`phase_not_available`、`denied`)                                                                                | 否 / `exec/lock`,提交时三把锁      |
| `rsi exec-confirm`            | 已确认           | `RSI_CONFIRM_DECLINED`                             | `not_tty`、`unknown_id`             | `RSI_FAIL_CLOSED`             | `locked`、`denied`                                                                                                                                                                       | 是 / 三把锁                        |

> **冻结后订正 W0-22(2026-11-12)**:上表三处补充(表格本身不改):①`rsi auto resume` 退 0 含「请求完成但仍暂停」(`RSI_AUTO_RESUME_PENDING`,第 2 条);②`rsi show` 与 `rsi auto clear` / `rsi rollback --to` 干跑追加退 4 `RSI_SNAPSHOT_BUSY`(有界重试用尽,第 5 条);③`rsi rollback --to`、`rsi veto` 在 `[rsi]` 关闭时退 4 `RSI_NOT_RUN reason=off`(第 4 条)。`rsi auto clear` 退出码的归并规则见第 3 条。

- R21-12.1 `[V1]` `rsi auto status`、`rsi report`、`rsi show`、`rsi auto clear` 与 `rsi rollback --to` 的干跑、`rsi contrib show`:零写入(进 A5 清单,§21.18 第 39 条)。

> **冻结后订正 W0-22(2026-11-12)**:零写入的审计口径对 `rsi show`、`rsi auto clear` 干跑、`rsi rollback --to` 干跑改用受限只读 git 适配器的替代证据;`rsi auto status` 与 `rsi report` 不用 git,保持原四层证据。保证边界:零写入只在读取期间无其它程序改仓库配置时成立。正文见 §21.24 W0-22 第 6 条。

- R21-12.2 `[V1]` `rsi auto pause`:独占创建 `.state/rsi/AUTO_PAUSE`(`{at, by: "user"}`),**不拿锁**(须在 worker 持锁时可写);hint 直接读它(R21-6.10);等价熔断码 `user_paused`;不需要 TTY(§21.22 Q-J)。

  > **冻结后订正 W0-21(2026-11-12)**:`AUTO_PAUSE` 只归用户命令;worker 熔断另写 `.state/rsi/AUTO_PAUSE_BREAKER`(`{at, by: "breaker", reason}`),hint 任一存在即停注入。正文见 §21.24 W0-21。
  > **冻结后订正 W0-23(2026-11-13)**:B 的内容追加 `id`(创建时生成的随机 16 位十六进制,解除证据的比较对象;`at` 只作展示),正文见 §21.24 W0-23。

- R21-12.3 `[V1]` `rsi auto resume`:删 `AUTO_PAUSE`、清除可人工解除且条件已不成立的码(R21-10.4)。

> **冻结后订正 W0-22(2026-11-12)**:`AUTO_PAUSE` 的删除只由 `rsi auto resume` 执行,且只删它在快照时读到的那个文件实例(实例令牌);令牌为空时永不删除;`user_paused` 的判据是该文件存在(含内容损坏 / 不可读);resume 不碰 `AUTO_PAUSE_BREAKER`。保证只在封闭写者模型内成立,不提供 `lstat` 到 `unlink` 之间的原子性。正文见 §21.24 W0-22 第 1 条。结果表与退出码见第 2 条。

> **冻结后订正 W0-25(2026-11-13)**:剩余集合 R 取操作后读回的 `state.json` / U / B;条件已不成立的自动解除码在本次 `resume` 里一并清掉,条件仍成立(或重查未覆盖、无从判定)的码才算被挡;`state.json` 里还有任何码就不得输出 `RSI_AUTO_RESUMED`。正文见 §21.24 W0-25。

- R21-12.4 `[V1]` `rsi auto clear`:撤掉全部自动产出,不删审计、黑名单、墓碑、冷却。按候选分两类(与 R21-4.1 一致):无部署的 `proposed` / `shadow` / `blocked` 直接 `rejected`(`cleared`);已部署的 `canary` / `adopted` / `stable` 按生效逆序经 R21-9.1 四段到 `rolled_back`(`cleared`);已在 `rolling_back` / `retiring` 的按 R21-4.4a 升级目标为 `rolled_back`。仓库不可达或 `[rsi]` 不可用时按 R21-9.5 的缩减入口执行。

> **冻结后订正 W0-22(2026-11-12)**:退出码按事务身份 `(id, content_sha256)` 的最终未解决状态归并,journal 完整性错误单列;已完成的撤销先输出;`RSI_FAIL_CLOSED reason=` 追加 `revocations_invalid`、`audit_invalid`(`txn_invalid` 已在)。正文见 §21.24 W0-22 第 3 条。

- R21-12.5 `[V1]` `rsi auto rebase-baseline`:R21-3.5 情形②下把当前 HEAD 记为新基线(展示 `记录..HEAD` 的相对路径清单并要求输入 `yes`);`--adopt-owner` 用于情形④,把 `owner_repo_fp` 改为当前 `[rsi] repo`;其它情形退出 4 `not_diverged`。
- R21-12.6 `[V1]` `rsi veto <id>`:写黑名单;`proposed` / `shadow` / `blocked` 候选直接 `rejected`(`vetoed`),已部署候选进 `rolling_back`(`vetoed`);`--lift` 只解除黑名单,候选仍是终态。`unknown_id` 一律是用法错误(退出 2)。
- R21-12.7 `[V1]` `rsi rollback --to <日期>`:按生效逆序逐个回滚该 UTC 日之后进入 `canary` 及更后状态的候选。

> **冻结后订正 W0-22(2026-11-12)**:「该 UTC 日之后」读作严格大于;日期不可知的候选按保守方向纳入并单列;已在 `rolling_back` 的在途候选沿用 R21-4.4a;`[rsi]` 关闭退 4 `RSI_NOT_RUN reason=off`。正文见 §21.24 W0-22 第 4 条。

- R21-12.8 `[V1]` `rsi show` 输出正文(按上面的输出例外);`report` 只输出 id、枚举、计数与 UTC 日期。

> **冻结后订正 W0-22(2026-11-12)**:`rsi show` 与干跑读私有仓库只经受限只读 git 适配器,并用双读验证协议;不稳定退 4 `RSI_SNAPSHOT_BUSY`,读失败退 3。`report` 追加 `audit_file`、`observed`、`request_before_observed`、`counts_scope`(R21-13.3)。正文见 §21.24 W0-22 第 5、6、8 条。

> **冻结后订正 N4-2(R20-18.37)**:`rsi show <id>` 追加固定段「关联提案裁决」(`source_proposal` 非 null 时):`judge_provenance`、`verdict`、`overfit`、`injection`,自报记录另带 `declared` 厂商 / 模型与 `SELF_REPORT_LABEL_JUDGE`;无路径、过泄漏闸。

- R21-12.9 `[V1]` **稳定码追加**(`src/contracts/rsi.ts` 的同一份枚举;动态后缀一律是封闭集合):`RSI_USAGE reason=` 追加 `bad_date`、`unknown_id`、`bad_marker`;`RSI_NOT_RUN reason=` 追加 `not_diverged`、`phase_not_available`、`rate_limited`、`ticket_expired`、`no_runtime`;顶层(1)追加 `RSI_AUTO_RESUME_BLOCKED`、`RSI_CONTRIB_DEGRADED`(V4)、`RSI_EXEC_DECLINED`(V6a);顶层(4)追加 `RSI_EXEC_NOT_RUN`(V6a,`reason` 取 R21-16.2b 守卫的封闭码表);`RSI_FAIL_CLOSED reason=` 追加 `personal_repo_invalid`、`candidate_invalid`、`ledger_line_invalid`、`txn_invalid`、`probe_error`。G0 的 `g0_<子码>` 子码集合 = ingest 受控入口的原因码表(A4 落地时登记在同一文件);`harm_<指标>` 只取 `c1|c2|c3|c4|c6`。熔断码(R21-10.2)只进 `--json` 与日志,不作 stderr 顶层码。

> **冻结后订正 W0-12(2026-11-09)**:本条的码已并入 `src/contracts/rsi.ts` 既有枚举与 §20.3 总表(`rsi-codes-table` 双向一致);V4–V6 的码在对应期之前只是枚举常量。
> **冻结后订正 A4-1(2026-11-02,R20-16.17)**:`g0_<子码>` 的封闭集合即 R20-16.17 列出的 ingest 拒绝 `reason`,登记在 `src/contracts/rsi.ts`;`rate_limited` 与 ingest 名额共用同一枚举项(R20-16.15 第 4 步)。

> **冻结后订正 W0-22(2026-11-12)**:稳定码追加(只列字面,代码落地归 W8):`RSI_FAIL_CLOSED reason=` 追加 `revocations_invalid`、`audit_invalid`;信息行 `RSI_MANUAL`、`RSI_CLEAR_DONE`、`RSI_AUTO_RESUME_PENDING` 登记为非错误信息行常量(不计入失败码表);`RSI_AUTO_RESUME_BLOCKED reason=` 的取值追加 `personal_repo_diverged`、`personal_owner_changed`、`user_paused`。正文见 §21.24 W0-22 第 2、3、12 条。

- R21-12.10 `[V1]` **审计** `.state/rsi/audit.jsonl`(`RsiAuditLine`,0600):每个转移、每次同步、每次评估查看(含置换种子)、每次 E1 运行、每次投稿结果一行 `canonicalJsonLine` 的 `{at, kind, id, dim?, agent?, from?, to?, reason?, hashes?, counts?, seed?, exec?}`,其中 `exec` = `{started_at, ended_at, exit_code, duration_ms, cpu_ms, max_rss_kib, post_check: pass|undeclared_write|unchecked|error}`;无路径、无文本;保留 365 个 UTC 日、上限 20000 行,超出先按月汇总再删;分组账保留到候选终态后 90 个 UTC 日,之后只留聚合计数(修订 R20-7.1,§21.18 第 17 条)。

> **冻结后订正 W0-26(2026-11-15)**:审计行追加可选字段 `idem_key`(事件身份);同键内容规则、水位线与压缩(`audit-compaction.json`)、「缺行只计入汇总」的保证范围见 §21.24 W0-26。`report` 退 0 仅表示「成功读取并汇总已观察审计」,不证明完整。

> **冻结后订正 W0-22(2026-11-12)**:审计追加两个取值:`kind=reconcile` 且 `reason=protection_unknown`(回滚起因因转移截断丢失,已按保护方向补发 90 天冷却)与 `reason=protection_unclassified`(回滚记录自相矛盾,已按保护方向补发 90 天冷却);无新键、无枚举扩展。正文见 §21.24 W0-22 第 14 条。

### 21.13 可见性:`rsi status` 追加键、周报与 `rsi report`

- R21-13.1 `[V1]` `rsi status --json` 追加键(只含 id、枚举、计数):`auto`(`{enabled, phase, paused, pause_reasons, diverged, profile, profile_effective}`)、`pipeline`(各 `lifecycle` 状态计数 + 近 30 个 UTC 日的 `rejected` / `rolled_back` / `expired` / `retired`)、`budget`(自动配额占用百分比)、`cost`(每会话注入字节均值、S2 次数)、`canary`(`{id, treat, control}` 或 `null`)、`static_watch`(V2;`{id, agent, sessions_after, remaining}` 或 `null`)、`isolation`(V6b;`{status, reason}`)、`extensions`(V5;`{trial, adopted, pending_auth}`)、`contrib`(V4;待处理草稿数)、`exec`(V6a;`not_available|off|host_after_trial`)、`last_rollback`(`{id, at, reason}` 或 `null`)。

> **冻结后订正 W0-22(2026-11-12)**:`rsi auto status --json` 追加键 `view_state`、`as_of`、`record_oid12`、`rollback_stalled[]`、`protection_marks[]`、`breaker_marker`;原有 `pipeline` / `budget` / `cost` / `canary` / `last_rollback` 含义不变,V1 的数据源是物化视图 `auto-view.json`(新 schema `AutoView`),不是实时权威。正文见 §21.24 W0-22 第 7 条。

> **冻结后订正 W0-24(2026-11-13)**:`auto` 下再追加 `rollback_stalled_truncated`、`protection_marks_truncated`(布尔或 `null`),让 JSON 消费者能分辨「没有待处置项」与「清单被截断」。正文见 §21.24 W0-24。

- R21-13.2 `[V1]` **周报行**:每个 UTC 周(周一起)第一次输出计数行的 hint,改输出周报行(**替换**计数行,仍 ≤ 200 字节):`agent-kit RSI 周报: 生效 a、回滚 r、灰度中 c、待授权扩展 x、投稿草稿 d、配额 q%。仅在用户要求时使用技能 agent-kit-rsi。`;「本周已报」用独占创建 `.state/rsi/hint/week-<ISO 周序号>`(全局,不分 agent),`EEXIST` → 照常输出计数行。V5 / V4 之前 x / d 恒为 0。
- R21-13.3 `[V1]` `rsi report [--week|--since]`:按 UTC 日期范围列出转移、回滚、到期、注入字节与 S2 次数的计数与 id;`--json` 键集合固定(`range`、`transitions`、`rollbacks`、`expired`、`cost`、`canary`)。

> **冻结后订正 W0-22(2026-11-12)**:`--json` 键集合追加 `audit_file`、`observed`、`request_before_observed`、`counts_scope`;coverage 只表示「已观察事件范围」,不证明保留策略是否截断。正文见 §21.24 W0-22 第 8 条。

### 21.14 声明式固定测试(Medium 档)`[V3]`

- R21-14.1 `[V3]` 由会话 agent(S2)依据当前项目脱敏摘录(N3)写 1–3 个合成任务:prompt + 合成 fixture + 声明式断言;在候选处于 `shadow` 期间生成与执行;进私有仓库 `cases/auto/<cluster>/`,集合哈希写 `PersonalLifecycleRecord.case_set_sha256` 与之后每条分组账的 `case_set_sha256`;同一聚类所有候选与「现状」用同一套。G8 结果绑定该哈希:集合变化 → 结果作废、候选回到「待测」(仍在 `shadow`)。
- R21-14.2 `[V3]` **断言 schema**(`RsiCaseAssertion`,固定解释器判定,**不接收、不执行任何生成的 shell**):`file_contains`、`file_not_contains`(字面串,≤ 256 字节)、`changed_files_equal`、`changed_files_subset`、`changed_lines_max`(N ≤ 2000)、`file_exists`、`file_absent`;路径为 fixture 相对路径、无 `..`、无绝对路径。其它键 → schema 拒。
- R21-14.3 `[V3]` 筛选(HarnessPro 式两阶段):①淘汰通过率 < 现状;②淘汰被「通过率更高且字节更少」者同时支配的;③同一聚类仍剩多个候选时(G7 放宽之后才会出现),按归一化后的 `α·(1 − 通过率)² + β·(字节 / 配额)²` 取最小者,权重 (α, β):lite 不跑、medium (1, 1)、heavy (2, 1)。G8 只作否决,不作正面证据;G8 红 → `rejected`(`g8_worse` / `g8_dominated`)。
- R21-14.3a `[V3]` **档位矩阵**:lite = 自动配额减半、不跑固定测试、每组最少 20;medium = 全额配额、跑固定测试、每组最少 20;heavy = 全额配额、跑固定测试、每组最少 30。V3 之前 medium / heavy 都不跑测试,但配额与每组最少会话按所选档位,`rsi auto status` 报 `profile_effective`。
- R21-14.4 `[V3]` 执行在 `KIT_TMP` 下;不隔离(agent 有 shell),文档如实写明。
- R21-14.5 `[V3]` 超时(计时起点:候选进入 `shadow` 的那个会话之后):生成在 15 个有观测会话内未完成,或生成完成后执行在 30 个有观测会话内未完成 → `shadow → blocked`;进入 `blocked` 后再 30 个有观测会话 → `expired`;**不降档**(medium 不退回 lite)。
- R21-14.6 `[V3]` 现有人工 `cases/*/check.sh` 不受影响。

### 21.15 能力缺口与第三方扩展 `[V5]`

- R21-15.1 `[V5]` **三件套 schema**(`strictObject`):`CapabilityGap`(`agent`、`capability` ∈ 固定枚举 + `other`、首次 / 最近 UTC 日、次数、识别来源、状态)、`ExtensionCandidate`(`ecosystem` ∈ `pi_package | claude_plugin | mcp_server`、包标识、精确版本、完整制品清单哈希、来源仓库、发布者、`declared_permissions`、`observed_behaviors`、`enforced_permissions`)、`ExtensionAdoption`(候选或「无可用候选 + 替代做法」、授权记录 id、安装 UTC 时间、配置基线哈希、观察结果、停用状态)。存放见 v3.1 §3.6 三件套表;`extensions.json` 在 `.local/state/agent-kit/rsi/`,经 home-fs 新授权写(§21.18 第 32 条)。
- R21-15.2 `[V5]` 识别信号 `agent_self_incapable`、`user_asks_for_extension`、`tool_missing` 只存枚举 + capability 标签;门槛:同一 `(agent, capability)` ≥ 2 个会话或一次 `user_asks_for_extension`;`capability=other` 只记录不搜索。信号只触发调查,「询问插件不等于同意安装」。
- R21-15.3 `[V5]` **授权边界 = 首次执行第三方代码之前**:自动段(识别、本地能力清点、搜索、获取、安全解包、非执行式检查)零第三方代码执行;授权由会话 agent 发起、用户在 TTY 确认;授权后段(离线安装已审阅制品、观察、记录)才执行第三方代码。验收:加载时写哨兵文件的样本包证明授权前哨兵不存在。
- R21-15.4 `[V5]` **非执行式检查 E-G0..E-G7**(E-G5 编号保留不用,§21.22 Q-F):E-G0 安全解包(拒绝绝对路径、`..`、链接、设备文件;文件数与展开字节上限;类型白名单;产出清单哈希);E-G1 发布者在 `allow_publishers` 中(只影响展示);E-G2 闭包固定(全部传递 / 可选 / 平台依赖与原生二进制都有精确版本与内容哈希,记录安装器版本;拿不到完整闭包 → `unsupported_ecosystem`,只能人工);E-G3 权限三栏,声明超出 capability 模板即拒;E-G4 静态检查只作线索(标红展示);E-G6 去重与膨胀(同一 `(agent, capability)` 至多一个 `trial` / `adopted`;每个 agent 经 kit 采用 ≤ 5;`adopted` 后 60 个 UTC 日无目标能力调用 → 停用候选);E-G7 冷却(被拒 / 停用按「包标识 + 版本 + 闭包哈希」拉黑;同一缺口 30 个 UTC 日内不重复搜索,用户再次追问除外)。
- R21-15.4a `[V5]` **受控入口**:本地能力清点 `rsi capability inventory --agent <a>`(kit 读已装扩展清单与配置,零第三方代码执行,只输出 id 与枚举);候选提交经 `reflect --ingest` 的 `kind=extension_candidate`(§21.18 第 3 条);授权请求 `rsi capability authorize <cand_id>`(TTY,展示来源、版本、完整闭包、权限三栏、检查结论;输入 `yes` 才写授权记录);停用 `rsi capability disable <adoption_id>`。`CapabilityGap`、`ExtensionCandidate` 只由 worker 与 ingest 写;`ExtensionAdoption` 只由 `authorize` / `verify` / `disable` 写。
- R21-15.4b `[V5]` **授权记录** `ExtensionAuthorization`(`strictObject`,`.local/state/agent-kit/rsi/authorizations/<auth_id>.json`):`{auth_id, candidate_id, agent, scope, manifest_sha256, closure_sha256, allow_install_scripts, policy_version, granted_at, expires_at}`,`scope` 只取 `user`,`expires_at` = 授权后 14 个 UTC 日;过期未用 → 作废,需重新授权。
- R21-15.5 `[V5]` **安装票** `rsi capability ticket <auth_id>`(票状态 `issued → consumed | expired | voided`,出票与消费都以独占创建落盘,同一授权至多一张有效票;票 24 小时过期):绑定目标 agent、作用域(只用户级)、制品清单哈希、预期配置差异、授权记录、策略版本;单次使用;出票时记配置基线哈希、不长期持锁;安装前重新校验清单;安装器禁止重新解析或下载;安装脚本默认禁用,需执行的在授权时单列。`rsi capability verify <ticket>`:把票从 `issued` 原子地改为 `consumed`,做安装前后基线比对;与预期差异一致 → `ExtensionAdoption.state=trial`;不一致(含基线之后出现的无关配置改动)→ `manual_recovery_required`;对已 `consumed` 的票再次 verify 返回同一结论、不重复写入(幂等)。kit 不写 agent 配置(F8 不变),只读做基线;配置备份 0700 / 0600,`uninstalled` 后 30 个 UTC 日删除。
  > **冻结后订正 N1-1(2026-11-02,§20.15 / R20-15.29)**:「kit 不写 agent 配置(F8 不变)」改为「kit 只经前台、TTY 确认的 `rsi hooks --write` 写 §20.15 列出的 kit 钩子条目;其余 agent 配置仍只读」。安装票绑定 hooks 账本代次,票在途期间发生任何 `rsi hooks --write` 事务即作废、须重出票;不对 kit 命令做宽泛剔除。
- R21-15.6 `[V5]` **停用状态机**:`disable_requested → disabled → cleanup_pending → uninstalled | manual_recovery_required`。`uninstalled` 只表示「可归属的配置差异已撤销」,`rsi status` 对每个 `uninstalled` 常驻一句「部署恢复不等于安全事件恢复」;**不存在 `restored` 状态**(v3.1 第三轮 M9;§3.6 安装票段的「`restored` 后 30 天删除」读作 `uninstalled`,§21.22 Q-G)。停用由会话 agent 以「不加载、**不执行其卸载脚本**」的方式移除(可测:带卸载脚本哨兵的样本包,停用后哨兵不存在),kit 核对;agent 起不来 / 停用失败 → 停在 `disable_requested`,下一次任何 kit 命令提示手动处理并给出要删的条目;只撤销可归属的配置差异,遇到无关改动即停,不整文件覆盖。
- R21-15.7 `[V5]` 观察:`adopted` = 20 个有观测会话无硬失败且目标能力被调用 ≥ 3 次;不是安全证明。
- R21-15.7a `[V5]` **记录正文**:`capabilities/<agent>/<capability>.md` 的普通记录(三种写法:「本机已安装且验证」「仅推荐候选」「未安装时的替代做法」)是 `category=capability_note` 的候选,走完整的 G0–G9 与灰度,与扩展是否安装相互独立。
- R21-15.8 `[V5]` 未授权 / 授权请求 14 个 UTC 日无回应 → 写负面记忆(只含 capability、UTC 日期、「未安装,替代做法:…」),不进灰度、不经 G0–G9,有 schema 与上限(每个 agent ≤ 50 条);同一缺口第三次出现时 hint 提示一次。记录正文不能充当安装授权。
- R21-15.9 `[V5]` 扩展由 agent 自己的安装命令装到各 agent 的扩展目录,**不经** kit 写出口,不进 `HOME_WRITE_TABLE`(与 §20.9 第 13 条 pi 扩展经 kit 写入是两回事)。

### 21.16 可执行物 E1 与隔离探针 `[V6a]` / `[V6b]`

- R21-16.1 `[V6a]` **`ExecManifest`**(`strictObject`):用途(≤ 200 字节)、触发方式(工具 / 命令前后,枚举)、输入(只读路径,必须是当前项目目录子集,≤ 16 项)、输出(stdout ≤ 64KiB,或容器内临时目录产出的补丁文件)、解释器绝对路径、资源上限、超时、声明式断言(R21-14.2 同形);不得请求网络、不得挂 HOME、kit 状态目录、私有仓库。闸:G0–G7 + 静态检查(只作线索)。
- R21-16.2 `[V6a]` **总开关、准备与准入守卫**:`[rsi.auto] exec`:`off`(缺省)= 零调用;`host_after_trial` 只能由用户在看过探针报告后手动写入配置;关闭 = 停用全部 E1。**准备入口**(都是前台命令,worker 不做):①`rsi exec-prepare <id>`(不需要 TTY;持 `exec/lock`;在已验证隔离环境里用合成输入跑 manifest 声明的用例并按声明式断言判定,同时检查资源与超时;结果写 `.state/rsi/exec/trial/<id>.json` = `{identity_sha256, probe_version, runtime_fp, passed, assertions, resource, at}`,写时持 `rsi/lock` → `personal/lock` 短暂提交,失败不写 `passed=true`);②`rsi exec-confirm <id>`(需 TTY;R21-16.4 的确认展示;输入 `yes` 后写 `.state/rsi/exec/confirm/<id>.json` = `{identity_sha256, confirmed_at}` 并把脚本与辅助文件复制到 `.state/rsi/exec/copy/<id>-<identity12>/`(0700);写时同样持 `rsi/lock` → `personal/lock`)。`category=exec` 候选的 `shadow → canary` 另需全部为真(worker 持锁判定):a)`isolation.json` 为 `verified`、`probe_version` 等于代码常量 `ISOLATION_PROBE_VERSION`、距今 ≤ 7 个 UTC 日;b)`trial/<id>.json` 的 `passed=true` 且 `identity_sha256`、`probe_version`、`runtime_fp` 都与当前一致;c)`exec = host_after_trial`;d)`confirm/<id>.json` 的 `identity_sha256` 等于当前授权身份;e)该身份没有拒绝标记(R21-16.2c)且不在撤销凭据里。**分期**:V6a 只用注入的假运行时与假宿主执行器测试;`RSI_AUTO_PHASE < V6b` 时真实的 `runIsolated` 与 `runHostScript` 一律拒绝(`RSI_EXEC_NOT_RUN reason=phase_not_available`)。
- R21-16.2a `[V6a]` **`exec-enabled.json`**(`strictObject`,`.state/rsi/exec-enabled.json`):`[{id, identity_sha256, agents, enabled_at, copy_dir}]`,`agents` = `{claude, pi, codex}` 三键,每键 `off | gated | open`(codex 恒 `off`):与部署状态的逐状态对应见 R21-4.3a(`gated` ↔ `injected` / `withdraw_pending`,`open` ↔ `static`,`off` ↔ `none` / `removal_pending`)。**写入权分两类**:①**授予 / 放宽**(新增条目、`off → gated`、`gated → open`)只能由持 `rsi/lock` → `personal/lock` 的 worker 做,写入前在锁内重读拒绝标记目录与撤销凭据,存在 `exec-deny/<id>-<identity12>` 或凭据列出该候选时**不得授予**(旧快照不能把已停用的条目写回);②**收紧 / 删除**(`open → gated`、`* → off`、删条目)由 worker 或持同样两把锁的前台撤销命令(`rsi auto clear --write`、`rsi rollback --to --write`、`rsi veto`)做。前台撤销命令在仓库不可达、`stopped` 或 `off` 下不改本文件,只写拒绝标记与撤销凭据,条目留待对账(R21-9.5,与 R21-9.1 第二段的例外一致);此时运行许可由守卫 1 / 2 / 5 保证。`exec-run` 自己从不写本文件。总开关关闭时视为空。
- R21-16.2b `[V6a]` **`rsi exec-run <id> --agent <claude|pi> --marker <rsm_…>` 的共同硬守卫**(运行许可;全部为真才执行,任一为假即执行器零调用,`RSI_EXEC_NOT_RUN reason=<码>`):
  1. R20-1.3 状态为 `confirmed`、`[rsi.auto] enabled = true`、L-auto 通过、`RSI_AUTO_PHASE ≥ V6b`(`auto_disabled` / `phase_not_available`);
  2. 不存在 `STOP`、`AUTO_PAUSE`,`state.json.auto_pause.reasons` 为空(任一熔断码,含 `isolation_unverified`,都拒;`paused`);
  3. `[rsi.auto] exec = host_after_trial`(`exec_off`);
  4. `isolation.json` 为 `verified`、`probe_version == ISOLATION_PROBE_VERSION`、距今 ≤ 7 个 UTC 日(`probe_stale`,即 R21-16.14 的「到期」),且本次读到的运行时版本与配置指纹与之一致(`unverified`,同时登记 B11);
  5. 撤销凭据不含该候选(`revoked`);不存在当前身份的拒绝标记 `exec-deny/<id>-<identity12>`(`denied`);
  6. `exec-enabled.json` 含该 id 且其 `identity_sha256` 等于当前授权身份(`not_enabled`;身份不同 → `RSI_EXEC_DECLINED reason=identity_changed` 并按 R21-16.2c 发停用事件);
  7. `agents[<agent>]` 为 `gated` 或 `open`(`agent_off`);为 `gated` 时,分组账中 `marker` 那一行的 `agent` 等于 `--agent`、`candidate_id` 等于该候选、`arm=treat`,且该行晚于该候选在该 agent 上最近一次 `exec_enabled` 转移(`not_treat`)。`--agent` 是调用方自报,kit 只用它在正常路径上选取许可、核对与账行一致,**不是安全身份**(同 UID,R21-1.8);
  8. 拿到 `exec/lock`(`exec_busy`,不排队)。

  拿到锁后**按 1–7 再查一遍**(消除检查与执行之间的窗口),再做单次输入快照 → 运行(R21-16.5)→ 事后检测(R21-16.6)→ 审计。守卫只约束**新的调用**;正在运行的宿主进程不受守卫影响,只按 R21-16.5 的超时尽力终止。`exec-run` 由宿主 agent 按注入正文的指示调用;worker 从不调用它。**验收**:持有一条真实 treat 标记,分别在其后制造 `AUTO_PAUSE`、`STOP`、熔断码、`exec=off`、`[rsi.auto] enabled=false`、探针失败(版本与指纹不变)、探针版本常量变化、探针超过 7 天、撤销凭据、当前身份的拒绝标记,每种情形下 `runHostScript` 的调用次数都为 0;另有 `claude=open` / `pi=gated` 并存时 pi 的 control 标记被拒、claude 任意会话放行,以及只撤回 pi(`open → gated`)不影响 claude 的用例——撤回分别在正常与 `AUTO_PAUSE` 下做,中间态与完成态的许可都等于 R21-4.3a 的映射。

- R21-16.2c `[V6a]` **停用协议(唯一方案:拒绝标记 + 事件,由 worker 收口)**:任何发现 E1 必须停用的一方(`exec-run` 检出身份变化、事后检测失败、超时清理不确定;前台 `rsi veto` / `rsi auto clear` / `rsi rollback --to` 针对 E1;worker 自己的伤害判定)先做两件**不拿 `rsi/lock`** 的事:①`createExclusive` 拒绝标记 `.state/rsi/exec-deny/<id>-<identity12>`(内容 `{at, reason}`;已存在即视为成功);②向 `.state/rsi/exec-events.jsonl` 单行追加 `{at, id, identity12, kind: identity_changed|post_check_failed|timeout_unclean|user_disable|harm}`。拒绝标记一落盘,下一次 `exec-run` 即被守卫 5 拦住(不等 worker)。前台撤销命令随后按各自流程写撤销凭据并(仓库可达时)持锁收紧启用表(R21-16.2a ②)。worker 持 `rsi/lock` → `personal/lock` 处理事件:推进生命周期(`rolling_back`;`identity_changed` 时 `target_terminal=shadow`,其余 `rolled_back`)、删除或收紧 `exec-enabled.json` 条目;除 `identity_changed` 外写撤销凭据。**`identity_changed` 是撤销凭据的唯一例外**:它只停用旧身份(旧身份的拒绝标记永久有效,不写候选级撤销凭据,R21-9.1 第二段的例外),同一候选以新身份经 `exec-prepare` / `exec-confirm` 后可重新进入 canary;旧身份永远不能被重新写入启用表(R21-16.2a ①)。拒绝标记只在候选进入终态 90 个 UTC 日后由 worker 删除。**并发验收**(注入交错):a)worker 读快照 → 拒绝标记落盘 → worker 写启用表:授予被锁内重读拦住;即便启用表里留下旧条目,`exec-run` 仍被守卫 5 拦住;b)两个 `exec-run` 同时检出身份变化:只产生一个拒绝标记、两条事件,worker 处理结果幂等;c)worker 处理事件时崩溃:重启后按 journal 续做,启用表最终不含该身份的条目,拒绝标记仍在;d)**端到端**:旧身份被拒绝 → 候选回 `shadow` → 新身份 prepare / confirm → 重新进 canary 并可在 treat 会话执行;旧身份在全过程中执行器零调用。

> **冻结后订正 W0-17(2026-11-11)**:`by` = 撤销来源(§21.24 W0-17):worker 消费 `exec-run` 的 `post_check_failed` / `timeout_unclean` 事件时,分别以 `by = exec_event` 写 `exec_post_check_failed` / `exec_timeout_unclean` 凭据;前台命令(`clear` / `veto` / `rollback --to`)发起的撤销保留原 `by`;worker 自身伤害判定用 `by = worker`;journal 恢复遵循同样规则。`identity_changed` 仍不写撤销凭据。

- R21-16.3 `[V6a]` **授权身份** = sha256(脚本内容、manifest、执行闭包(解释器路径与二进制哈希、本地辅助文件)、策略版本);与确认时不一致 → 不运行、`RSI_EXEC_DECLINED reason=identity_changed`,候选经 `rolling_back`(`target_terminal=shadow`)回到 `shadow` 等待重新确认(R21-4.1)。**单次输入快照**每次记哈希进审计,不要求等于试用输入。哈希不覆盖动态加载的系统库,文档如实写明。
- R21-16.4 `[V6a]` **首次宿主运行确认**(入口 = `rsi exec-confirm <id>`,R21-16.2):必须在第一次 canary 运行之前、以及授权身份任一变化后的首次运行之前完成;需 TTY,展示脚本全文、manifest、闭包清单、强制层表中「部分强制」「不强制」各项与「遗留后台执行」风险;确认绑定授权身份;确认后脚本与辅助文件复制到执行器专用目录(0700),之后只执行这份副本。未确认或确认绑定的身份与当前不同 → 候选不进 canary(R21-16.2 d),`exec-run` 被守卫 6 拦住。
- R21-16.5 `[V6a]` **宿主执行器 `runHostScript` 的强制层**(写进契约,不得在文档或输出里升格):

| 约束           | 做法                                                               | 等级                                                                                                                          |
| -------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| 超时终止       | 新进程组;超时 SIGTERM → 宽限 → SIGKILL;结束后检查进程组为空        | **部分强制**:脱离会话 / 进程组的进程与委托给其它宿主服务的工作不保证终止;超时或清理不确定 → 停用 + `manual_recovery_required` |
| 环境变量白名单 | 显式给出环境(manifest 声明 ∩ 契约白名单;`HOME` 指向执行器临时目录) | **强制**(脚本自己读配置文件取凭据不受此限)                                                                                    |
| 资源上限       | 固定外壳先 `ulimit` 再 `exec`;外壳字符串为常量,不拼接外部文本      | **部分强制**(逐平台登记在 `isolation.json`)                                                                                   |
| 输入只读       | 复制到执行器临时目录,只传副本路径                                  | **不强制**,只靠事后检测                                                                                                       |
| 输出限定目录   | 工作目录为执行器新建目录,声明输出只从这里取                        | **不强制**,只靠事后检测                                                                                                       |
| 无网络工具     | `PATH` 只含 kit 维护的精简目录                                     | **不强制**                                                                                                                    |
| 额外沙箱       | `sandbox-exec` 可用时尽力套一层                                    | **不计入保证**                                                                                                                |

- R21-16.6 `[V6a]` **事后检测**:运行前后对项目目录(有大小上限)与 HOME 受管路径做树哈希(含类型、模式、链接目标;超限目录记 `unchecked` 而不是通过;kit 自己的审计 / journal 写入不计);出现声明之外的改动 → 停用、`undeclared_write`、`manual_recovery_required`;检测失败按未通过。只覆盖「受检范围内、结束时仍存在」的改动。
- R21-16.7 `[V6a]` **审计**:每次宿主运行一行(候选 id、三个哈希、起止时间、退出码、耗时、资源用量、事后检测结论),不写参数与输出内容。
- R21-16.8 `[V6a]` **并发**:`exec-run`、`exec-prepare`、`rsi isolation probe` 共用全局并发 1 的 `.state/rsi/exec/lock`(独立,试锁,不嵌套在 `rsi/lock` 之内:需要写 `trial` / `confirm` / 探针结果时,先释放 `exec/lock` 再按 R21-3.3 锁序拿锁提交;`exec-run` 自身从不拿 `rsi/lock`);占用 → `RSI_EXEC_NOT_RUN reason=exec_busy`(不排队)。
- R21-16.9 `[V6a]` **输入 TOCTOU 与补丁回传**:容器启动前对声明输入算内容哈希,容器内前置步骤校验,不一致不运行;产出补丁交给 agent 前须过 G1、G2 与补丁安全检查(§18 C9 同口径),不过即丢弃。
- R21-16.10 `[V6a]` **停用状态机**:`disable_requested → disabled → cleanup_pending → uninstalled | manual_recovery_required`;`disable_requested` = 拒绝标记与事件已落盘(R21-16.2c,立即阻止新调用);`disabled` = worker 已从 `exec-enabled.json` 删除;宿主改动只按事后检测记录尽力恢复可归属部分。
- R21-16.11 `[V6a]` **`runIsolated` 出口**(新,`src/io/exec.ts` 的独立导出,lint 闸约束;§21.18 第 11 条):形状与 `runSelf` 同构(受校验参数、固定 env、stdout 上限、超时可杀),不继承 `RUN_SELF_ENV_KEYS`,环境只传容器运行时所需的具名键;只能调用本机运行时客户端,拒绝远端 context;只由 `src/rsi/exec/isolated/**` 引用。**`runHostScript`** 同为独立导出,只由 `src/rsi/exec/host/**` 引用;`exec/host/**` 只能被 `rsi exec-run` 的命令模块引用,`exec/isolated/**` 只能被 `rsi isolation probe` 与 `rsi exec-prepare` 的命令模块引用(自动入口闭包禁止,R21-1.4)。`EXEC_ALLOWLIST` 仍为 `['git']`。
- R21-16.12 `[V6b]` **隔离探针 I1–I8**(判据与正向对照见 v3.1 §3.4 探针表,逐项写入 `isolation.json`):每项四态 `pass | fail | unknown | error`;只有必需项(I1–I7 全部 + I8 中无网络、只读根、丢弃 capability、禁止提权、只连本机实例)全部 `pass` 才判 `verified`;`unknown` 与 `error` fail-closed;归因三类 `platform_unsupported | config_unsafe | probe_error`。每条连通性路径有解除隔离后的正向对照,对照不成立记 `unknown`。
- R21-16.13 `[V6b]` **`isolation.json`**(`strictObject`):`host_os`、`runtime_kind`(`native | vm`)、运行时名称与版本、配置指纹(VM 参数与守护进程配置文件内容哈希)、镜像摘要、探针版本、每项 `{ok, observed, expected, reason_code}`、UTC 时间。镜像摘要常量 `ISOLATION_IMAGE_DIGEST`,每次使用前核对;镜像拉取需用户同意(§10.3 动作 7)。
- R21-16.14 `[V6b]` **探针调度与执行前复核**:**worker 只登记、不执行**:`isolation.json` 距今超过 7 个 UTC 日或 `probe_version` 不等于当前常量时,worker 在 `state.json.isolation` 记 `due=true` 与原因(`age` / `probe_version`),`rsi status` 与周报行报告;此时守卫 4 已使 E1 停止(到期即视为未验证),不需要 worker 做任何执行。完整探针只由前台 `rsi isolation probe` 执行(用户手动,或用户自己安排的定时任务调用该前台命令;kit 不安装定时任务)。运行时版本 / 配置指纹的变化只能在调用运行时客户端时发现,因此由 `exec-run` 与 `exec-prepare` 的执行前复核发现(守卫 4),发现即不执行并登记熔断码 `isolation_unverified`。前台探针与执行前复核共用同一份验证策略。
- R21-16.15 `[V6b]` **探针自身验收**:合成对照组(可控假运行时)8 个变异——开网络、去只读、挂入运行时 socket、去丢弃 capability、去进程数上限、去内存上限、传完整宿主环境、可写挂载指到哨兵兄弟目录——每个预先登记「必须失败的核心项 / 允许联动失败的项 / 不得失败的无关项」三组,断言核心项失败、无关项不变、最终 `unverified`(**不要求恰好一项**);另有反向变异(任一项的失败改成跳过 → 必须红)。真机对照组:至少一台 Linux 与一台 macOS 宿主各跑一次;macOS 允许 `unverified`,但必须有归因码。无运行时 → `no_runtime`,E1 不启用。

### 21.17 框架改进投稿 `[V4]`

- R21-17.1 `[V4]` **判定**(机械,按目标):框架层 = 候选目标路径属于框架方法技能 / 预置技能,或指向闸常量表某项并附合成样例,或指向契约常量,或证据来自 kit 自己的稳定码(`RSI_FAIL_CLOSED reason=internal`、`gate_internal`、reader 解析异常计数);其余一律个人层。被 G4 以 `g4_framework_path` 拒绝的个人层候选只生成「抽象描述 + 合成样例」形态的草稿,不保留候选正文。veto 指纹命中 → 该目标草稿生成暂停 30 个 UTC 日,之后标注「你否决过相关个人层候选」。
- R21-17.2 `[V4]` **草稿内容**:只允许抽象描述(≤ 1KiB,固定模板)、对框架文件的补丁、合成样例;不得含会话摘录(含脱敏后)、项目名与路径、用户名与主机名、精确计数与日期(只允许四档 `≥1 / ≥2 / ≥10 / ≥50`)、信号 id、私有仓库内容。
- R21-17.3 `[V4]` **草稿存放** `.state/rsi/contrib/<id>/{patch, pr-body.md, check.json}`(0600;`check.json` 含 `target_paths`);30 个 UTC 日未处理自动删除。模块边界:草稿生成在 `src/rsi/contrib/draft/**`(worker 可用,零子进程);前台发布在 `src/rsi/contrib/publish/**`(只由 `rsi contrib submit` 引用;自动入口闭包不得含它)。
- R21-17.4 `[V4]` **导出写原语** `exportContrib(ctx, id, outDir)`(新,独立 lint 授权,§21.18 第 33 条):`outDir` 由用户显式给出;`realpath` 后仍在 HOME 内;链上无符号链接;目录尚不存在才创建(0700),文件 0600。`export` 不进零写入清单,`show` 进。
- R21-17.5 `[V4]` **泄漏闸 L1–L7**(生成时与提交前各跑一次;扫描对象是 R21-17.9 第 3 步的完整公开制品;**启发式**,通过不等于可安全公开):L1 脱敏 pass2 全文;L2 项目特征(项目索引目录名、`exclude_names`、HOME 路径、当前用户名与主机名);L3 与信号库 `excerpt_redacted` 的重合(只豁免令牌绑定的 `base` 提交中补丁原位置上的未修改上下文行与删除行;其余任一连续 16 字 / 8 英文词重合即拒;「agent 名 + 工具名 + 失败类别」同段同现即拒);L4 邮箱、IPv4、非白名单 URL 字面量、疑似凭据赋值(与 A10 同一套规则);L5 补丁文件集合**完全等于** `target_paths`,每个路径由 kit 机械判定属于 R21-17.1 四类之一,契约文件只许追加形状,不改 `.github/`、`package.json`、锁文件、`CODEOWNERS`;L6 补丁 ≤ 16KiB、描述 ≤ 1KiB;L7 PR 标题 / 正文 / 提交说明只许版本号与四档分档,不得有其他裸整数与日期,补丁新增行出现日期字面量即拒;合成样例不受 L7 限制(仍受 L1–L6)。L1、L2、L4 不因任何豁免跳过。
- R21-17.6 `[V4]` **fork 身份**:`fork_owner` 只许 `[A-Za-z0-9-]`、1–39 字符、不以连字符开头或结尾;仓库名固定 `agent-kit`;kit 由两者构造唯一的 SSH 形式规范地址(不接受 URL、remote 名、端口、协议、路径);等于上游 owner 即拒。kit 不验证 fork 关系,保证写作「推送到用户显式配置的、非上游的同名仓库」。
- R21-17.7 `[V4]` **TTY、频率与预留**:submit 需 stdin / stdout 为 TTY,持 `.state/rsi/contrib/lock`(独立,试锁)。频率按「推送已发出」计(含 `push_unknown`,不只算成功):全局每 UTC 周至多 1 次、同一框架目标累计至多 3 次,超出 → 退出 4 `rate_limited`。推送命令发出**之前**先在 `.state/rsi/contrib/submissions.jsonl` 追加一行预留(`{id, at, target_fp, phase}`,`phase=reserved`),结束后追加结果行(`phase ∈ no_remote_change|push_unknown|pr_unconfirmed|pr_created`);崩溃后只有预留行的记录按 `push_unknown` 计。
- R21-17.8 `[V4]` **封闭的 git 执行配置**:所有 git 子进程在 `KIT_TMP` 下新建的临时仓库运行;环境只设 `GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL`=kit 生成的空文件、`GIT_TERMINAL_PROMPT=0`(先清除继承的全部 `GIT_*` / `GIT_CONFIG_*`),`HOME` 保持用户 HOME;每条命令前置 `-c core.hooksPath=<空目录> -c init.templateDir= -c protocol.allow=never -c protocol.ssh.allow=always -c core.fsmonitor=false -c transfer.fsckObjects=true`;不设任何 `url.*.insteadOf`;作者身份只读取用户全局配置的 `user.name`、`user.email`、`user.signingkey`、`gpg.format` 四值(校验字符集后以 `-c` 传入);明确授权的间接执行只有 SSH 客户端与签名程序(`gpg.format` 只接受 `ssh` / `openpgp`,程序路径确认时解析并记录);凭据助手、过滤器、远程传输助手一律不配置。
- R21-17.9 `[V4]` **先构建、再确认、确认什么推什么**:①临时仓库 fetch 上游 main(地址为常量)记 `base`;建 `refs/heads/rsi-contrib/<id>`(`<id>` 只含 `[a-z0-9-]`);`apply --check` 后应用补丁;固定模板提交说明,得 `head`。②校验 `base..head`:恰一个提交;文件集合等于 `target_paths`;只许普通文本文件、模式 100644;拒绝符号链接、gitlink、二进制补丁、可执行位变化、重命名到集合外;出现未列出的提交头部字段即拒。③公开元数据全部枚举 8 项(差异、提交说明、分支名、PR 标题、PR 正文固定副本、作者 / 提交者身份、作者 / 提交者时间=`base` 的提交者时间、签名块),前五项全量跑 L1–L7;作者 / 提交者的 `user.name` / `user.email` 这一对精确值是 L2 / L4 的唯一受限豁免,写进确认令牌,其它位置出现同值仍拒;签名块受限豁免并展示。④TTY 完整展示全部内容与将执行的命令(上游的两次只读 fetch、push、`gh pr create`);确认令牌绑定 `base`、`head`、正文副本哈希、上游、fork、分支名;单次使用、10 分钟过期;执行前逐项复核,并**再 fetch 一次上游 main**:与 `base` 不同 → 令牌作废(`upstream_moved`,无远端变化)。⑤`git push <规范地址> <head>:refs/heads/rsi-contrib/<id>`(无 `--force`,不推其它引用)。⑥开草稿 PR。
- R21-17.10 `[V4]` **`runGhPrCreate` 出口**(新,`src/io/exec.ts` 独立导出,只由 `src/rsi/contrib/publish/**` 引用;§21.18 第 11、36 条):以确认时解析并记录的绝对路径、argv 数组、不经 shell 执行唯一形状 `pr create --repo <上游常量> --base main --head <fork_owner>:rsi-contrib/<id> --draft --title <固定模板> --body-file <正文副本路径>`;环境只传 `PATH`(精简目录 + `gh` 所在目录)、`HOME`、`GH_PROMPT_DISABLED=1`、`GH_NO_UPDATE_NOTIFIER=1`、代理变量,清除继承的 `GH_*` / `GIT_*`;超时 60 秒;不核验二进制内容(只核 `realpath`);内置子命令不可被别名 / 扩展覆盖是 V4 实测项。
- R21-17.11 `[V4]` **结果四态**(`RSI_CONTRIB_DEGRADED reason=` 码表):①推送未发出前任一步失败(`gh_missing`、`git_missing`、`config_invalid`、`leak_gate`、`token_invalid`、`upstream_moved`、`fetch_failed`、`base_head_invalid`)→ 无远端变化;②推送已发出但失败 / 超时 / 中断 → `push_unknown` + fork 分支名,提示用户去 fork 查看,不重试、不声称无副作用;③推送成功,`gh` 失败、超时,或退出 0 但 stdout 解析不出 PR 编号 → `pr_unconfirmed` + 分支名,不重试、不清理远端分支。①②③都退出 1,草稿都经 R21-17.4 导出到 `export_dir`(未配置则留在 `.state/rsi/contrib/<id>/`);导出本身失败时草稿留在原处,另报 `RSI_FAIL_CLOSED reason=write_denied`(退出码按 `combineExitCodes` 取 3);④`gh` 退出 0 且 stdout 解析出 PR 编号 → 输出 PR 编号、写审计,退出 0。
- R21-17.12 `[V4]` **kit 不做**:合并、关闭、评审、编辑 PR;读写 secrets、规则集、发布、工作流;建删仓库与 fork;删远端分支;修改用户的 `gh` 或 git 配置。

### 21.18 既有条款修订清单(v3.1 修订)

「影响已实现代码」指 R20-A0 已合并的部分(`UserConfig` 接受 `[rsi]`、self-spawn 桥接、`createExclusive`、reader JSON 深度上限、`canonicalJsonLine`)与 P0 / P1 已实装代码。最后一栏的写法:「是:…」= 要改**现有**代码或测试;「否(新…)」= 只新增模块 / 文件 / schema,不改现有代码;「否(规划)」= 被修订的条款尚未实现,只改规划。修订处在原条款位置加了「v3.1 修订」标注,条款编号不变。

| #   | 条款                                  | 修订前                                                                              | 修订后                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 生效期   | 影响已实现代码                                                                                                                 |
| --- | ------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | §4.2 personal 层                      | P0 / v1 不渲染,`skippedLayers` 写「P2 才在本机渲染」                                | **包 payload** 照旧不含 personal;**本机 payload**(R21-8.1)渲染 `origin=auto_rsi` 的 personal 原子;A15 只针对包 payload                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | V2       | 是:渲染器、`PERSONAL_SKIP`、A15(V2 改);V1 不改                                                                                 |
| 2   | §7 命令表                             | 无 `rsi auto` 等                                                                    | 追加 §21.12 命令(按期注册,未到期为桩)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | V1 起    | 是(新命令;A0 不受影响)                                                                                                         |
| 3   | §17.1 / v2 §7.2 ingest                | ingest 只写暂存区,不 apply                                                          | ingest 后候选进闸队列(`proposed`);新增 `kind=extension_candidate`(V5)、`kind=exec_manifest`(V6a)、`kind=contrib`(V4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | V1       | 否(A4 未实现,改规划)                                                                                                           |
| 4   | §18 开头                              | 生命周期契约对全部原子                                                              | 只服务框架仓库自己的原子(人工);个人层用 `PersonalLifecycleRecord`(R21-3.7 / R21-3.9),两套不混用;§18.5 理由码不变                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | V0       | 否(文档)                                                                                                                       |
| 5   | (新)个人层生命周期记录                | —                                                                                   | `PersonalLifecycleRecord` schema,理由码 `auto_rollback`、`auto_expired`、`vetoed`、`no_hit`、`rejected`、`tainted`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | V1       | 否(新 schema)                                                                                                                  |
| 6   | §19.1 ① / ⑨                           | sync 只从包内 payload 装;personal v1 不渲染                                         | sync 来源 `package \| local`;本机 payload 只由 kit 本机渲染;⑨ 对包 payload 不变                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | V2       | 是:`sync`、`loadPayload`(V2)                                                                                                   |
| 7   | §19.6                                 | 只在 npm 更新安装成功后评估包 payload                                               | 仍只有 `off \| safe`、条件不放宽只追加;新增评估时机与条件、原因码 `local_non_auto_diff`、`candidate_not_stable`、`auto_paused`(追加进 `AUTO_SYNC_DECLINE_REASONS`);锚点信任来源差异写明(R21-8.2)                                                                                                                                                                                                                                                                                                                                                                                                                              | V2       | 是:`autosync.ts`(V2)                                                                                                           |
| 8   | §19.6 末段                            | 可执行类永不自动应用                                                                | 保留(sync 仍永不自动应用可执行类);E1 走独立通道,不经 sync(§21.16)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | V0       | 否                                                                                                                             |
| 9   | (新)撤销路径                          | —                                                                                   | `syncRevoke`:只减少影响,不受 `auto_paused` / 候选状态 / 操作数上限阻挡,仍遵守漂移规则(R21-9.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | V1       | 是:sync 新模式(V1 只需私有仓库段;HOME 段 V2)                                                                                   |
| 10  | §19.7 home-fs / 写出口                | 12 条表;无私有仓库原语                                                              | 新增 `commitPersonal`(R21-3.6,经 `runSync('git')` 写私有仓库,不经 home-fs 直接写 `.git`)与私有仓库结构校验(R21-3.4);HOME 侧个人层状态 `.local/state/agent-kit/rsi-personal/`(R21-3.2)经 home-fs 新增 lint 授权(只许 `src/rsi/personal/**`);`HOME_WRITE_TABLE` 本节不新增条目(两处都在现有 kit 条目内)                                                                                                                                                                                                                                                                                                                         | V1       | 是:eslint 授权块追加;`HOME_WRITE_TABLE` 与其测试不变                                                                           |
| 11  | §19.7 exec 白名单                     | `EXEC_ALLOWLIST=['git']`;独立出口只有 `runSelf`                                     | `EXEC_ALLOWLIST` 不变;新增独立出口 `runGhPrCreate`(V4)、`runHostScript`(V6a)、`runIsolated`(V6a),各自 lint 授权只许指定目录引用(R21-16.11、R21-17.10)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | V4 / V6a | 是:`src/io/exec.ts` 追加导出、eslint 授权块;`runSelf` 与 A0 的 self-spawn 桥接不变                                             |
| 12  | R20-1.1                               | 自动路径唯一子进程 = `runSelf` 桥接                                                 | 分三层(R21-1.4):自动入口另允许私有仓库 git(零网络),闭包另禁 `publish/**`、`exec/host/**`、`exec/isolated/**`(`draft/**` 允许);前台明确例外 `rsi contrib submit`(kit 发起联网)与 `rsi exec-run` / `rsi isolation probe`(宿主脚本 / 容器,网络不受 kit 约束);会话 agent 的联网与第三方代码执行不属 kit 进程                                                                                                                                                                                                                                                                                                                      | V1       | 是:`test/rsi/import-closure.test.ts` 追加断言(V1);A0 已有的闭包断言不变                                                        |
| 13  | R20-1.8                               | 自动路径永不 apply、promote、attest、retire、judge、sync 写全局、开 PR …            | 分表(R21-1.3):个人层允许 apply(私有仓库)、生效、回滚、退役;`promote` / `attest` / `judge` 仍永不自动(§18 路径;**N4 澄清**:`judge --ingest` 是前台、需 TTY 的命令,不属自动路径,见 §20.18-8 ⑦);开 PR / 推送 / 对外通知 / 发版 / 建 tag / 改配置 / purge / confirm 仍永不                                                                                                                                                                                                                                                                                                                                                        | V1       | 是:R20-1.8 的测试(A3 起才有)按新表写                                                                                           |
| 14  | R20-3.3 hint                          | 只输出计数、≤ 200 字节、唯一写入是去重标记                                          | canary 模式(R21-6.10 / R21-6.11):可附 ≤ 1536 字节通用规则正文;写入扩为去重标记、分组账一行(三种 arm 都写)、周报标记;对照组也输出中性关联标记(R21-6.3);内容信任属性三句:注入文本自带固定「自动产出、未经核验」标记;该标记对 G1 / G2 豁免;reader 识别并排除出评估指标                                                                                                                                                                                                                                                                                                                                                           | V1       | 否(hint 未实现,A3 / A5 规划;A0 不涉及)                                                                                         |
| 15  | R20-4.6 / R20-4.7(N6)                 | 排除立即对历史生效;taint 只管暂存 run 与 promote 产物                               | taint 扩到已生效的自动产出(进回滚);「立即生效」对自动产出收窄为「下一次 hint 起不再注入、不再作新证据」(R21-11.5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | V1       | 否(A2 未实现)                                                                                                                  |
| 16  | R20-6.5                               | 熔断只有 retryable / safety                                                         | 并列新增 `auto_paused` 与码表(R21-10.2);两者不互相替代                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | V1       | 否                                                                                                                             |
| 17  | R20-7.1                               | 只有 `log.jsonl`                                                                    | 追加 `audit.jsonl`、分组账及保留策略(R21-12.10、R21-6.4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | V1       | 否(新文件)                                                                                                                     |
| 18  | §20.10 S2                             | 会话授权缺省 S1(N2 待定)                                                            | 开启自动循环时 claude / pi 缺省 S2(R21-2.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | V1       | 否(规划)                                                                                                                       |
| 19  | §20.2 配置(R20-2.6 L-base)            | `RsiBaseSchema` strict,子表只允许 `session`                                         | L-base 对 `auto`、`capability`、`contrib` 与 `session` 一样只校验为「表或缺省」;追加 L-auto / L-cap / L-contrib 层(R21-2.1);子表内未知键拒;统计常量为代码常量                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | V1       | 否(规划):`src/rsi/config.ts` 未实现(A2);A0 的 `UserConfig.rsi: z.unknown().optional()` 已让任意 `[rsi.*]` 不连累 update,无需改 |
| 20  | 信号 schema / reader 口径             | 无 `tool_error_class` 等                                                            | 追加可选字段 `tool_error_class`、`retry_chain_len`(V1)、`phase_sequence`(V3)、缺口三类(V5),只存枚举 / 整数,只增不改;**`sig_id` 算法不变**(新字段不进 `sig_id`);reader 新增注入文本识别(R21-6.9);`reader-counting-spec.md` 同步                                                                                                                                                                                                                                                                                                                                                                                                | V1 起    | 是:reader、oracle;A0 的 JSON 深度上限(`RSI_MAX_JSON_DEPTH`)不变                                                                |
| 21  | `check-publish`                       | 无 personal 断言                                                                    | 包 payload 不得含 `layer=personal` / `origin=auto_rsi`;方法技能核对来源路径与文件集合(R21-8.10)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | V2       | 是:`scripts/check-publish.mjs`                                                                                                 |
| 22  | G4 目标路径(新)                       | —                                                                                   | R21-1.2、G4 `g4_framework_path`;近重复比对集合含预置技能                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | V1       | 否(新代码)                                                                                                                     |
| 23  | 固定测试(新)                          | —                                                                                   | §21.14;现有 `cases/*/check.sh` 不受影响                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | V3       | 否                                                                                                                             |
| 24  | 隔离探针(新)                          | —                                                                                   | R21-16.12–16.15、B11                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | V6b      | 否                                                                                                                             |
| 25  | E1(新)                                | —                                                                                   | R21-16.1–16.10                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | V6a      | 否                                                                                                                             |
| 26  | 静态阶段监视(新)                      | —                                                                                   | §21.8                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | V2       | 否                                                                                                                             |
| 27  | 框架投稿(新)                          | —                                                                                   | §21.17                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | V4       | 否                                                                                                                             |
| 28  | 制品获取与解包(新)                    | —                                                                                   | R21-15.4 E-G0、E-G2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | V5       | 否                                                                                                                             |
| 29  | agent 配置读取与备份                  | F8:sync 永不碰 agent 配置                                                           | F8 不变;kit 只读 agent 配置做基线与核对;备份 0700 / 0600、30 天保留(R21-15.5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | V5       | 否                                                                                                                             |
| 30  | 第三方代码执行授权(新)                | —                                                                                   | R21-15.3、R21-15.5、R21-15.6                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | V5       | 否                                                                                                                             |
| 31  | payload 来源标记                      | `PayloadFile` / `SyncLedger` / `Manifest` 条目无 `source`;`PayloadAtom` 无 `origin` | 追加**可选**字段 `source: package \| local`(缺省按 `package`);`PayloadAtom` 追加可选 `origin`(`strictObject` 下必须显式追加);旧文件照常通过                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | V2       | 是:`src/contracts/{payload,sync}.ts` 追加字段;既有示例与夹具不变                                                               |
| 32  | 扩展落点与写入表                      | —                                                                                   | 第三方扩展不经 kit 写出口、不进 `HOME_WRITE_TABLE`(R21-15.9);`extensions.json` 写在 kit 条目 `.local/state/agent-kit/rsi/`,经 home-fs 新增 lint 授权(只许 `src/rsi/capability/**`)                                                                                                                                                                                                                                                                                                                                                                                                                                            | V5       | 是:eslint 授权块(V5)                                                                                                           |
| 33  | 导出写原语(新)                        | —                                                                                   | `exportContrib`(R21-17.4),独立 lint 授权                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | V4       | 否                                                                                                                             |
| 34  | 分组账字段                            | —                                                                                   | `background_fp`、随机会话标记、`overlaps_preset`(R21-6.4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | V1       | 否                                                                                                                             |
| 35  | E1 运行时校验                         | —                                                                                   | R21-16.14、`ISOLATION_IMAGE_DIGEST`、`exec/lock`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | V6b      | 否                                                                                                                             |
| 36  | 投稿发布出口(新,P1)                   | —                                                                                   | R21-17.6–17.11                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | V4       | 否                                                                                                                             |
| 37  | 宿主执行器(新,P2)                     | —                                                                                   | R21-16.3–16.7                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | V6a      | 否                                                                                                                             |
| 38  | §12.4 `runIsolated` / 真跑            | 真跑不在 A5 零写入覆盖内(只说 LLM CLI)                                              | 同理追加:`rsi isolation probe`、`rsi exec-run`、`rsi contrib submit` 不在 A5 零写入覆盖内(会起容器 / 宿主脚本 / 推送);`runIsolated` 的 lint 约束见第 11 条                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | V4 起    | 否(文档)                                                                                                                       |
| 39  | §20.8.1 A5 清单                       | §20 的干跑命令                                                                      | 追加 `rsi auto status`、`rsi auto clear`(无 `--write`)、`rsi rollback --to`(无 `--write`)、`rsi report`、`rsi show`、`rsi contrib show`;canary 模式的 hint、隔离探针、`export` 不进                                                                                                                                                                                                                                                                                                                                                                                                                                           | V1 起    | 否                                                                                                                             |
| 40  | `sig_id` 算法                         | §9                                                                                  | **不变**:新信号字段、注入文本识别、分组账都不进 `sig_id` 的输入                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | V0       | 否                                                                                                                             |
| 41  | R20-5.1 锁矩阵                        | 无私有仓库、HOME 侧个人层状态、分组账与 sync 锁的关系                               | 锁序 `rsi/lock` → `personal/lock` → sync 锁(R21-3.3);私有仓库与 `rsi-personal/**` 写入方 = 持 `personal/lock` 者;`.state/rsi/{candidates,canary.json,effects.json,audit-compaction.json}` 写入方 = 持 `rsi/lock` 的 worker 与 §21.12 的 `--write` 前台命令(`veto.json` / `tombstones.json` 的位置已由 `effects.json` 取代,W0-26 第 1 条;`audit.jsonl` 与上述写者同持 `rsi/lock + personal/lock`,W0-26 第 12 条);`exec-enabled.json` 的授予只由 worker、收紧 / 删除由 worker 或持两把锁的前台撤销命令(R21-16.2a);拒绝标记、`exec-events.jsonl` 不拿锁;分组账 / `AUTO_PAUSE` / hint 标记不拿锁;`exec/lock`、`contrib/lock` 独立 | V1       | 否(规划;A1 未实现)                                                                                                             |
| 42  | R20-1.3 状态 × 读写矩阵               | `off` 无写;`stopped` 只允许 confirm / purge / `--ack` 写                            | `off` 追加:`rsi auto clear --write` 对 HOME 登记表、`rsi-personal/`、私有仓库与本机 payload 的撤销(R21-9.5);`stopped` 追加:`rsi auto clear --write`、`rsi rollback --to --write`、`rsi veto`(R21-9.4);`armed` 不变(自动循环要求 `confirmed`)                                                                                                                                                                                                                                                                                                                                                                                  | V1       | 否(规划;`rsiStateOf` 未实现)                                                                                                   |
| 43  | §20 通用约定 / R20-7.3 输出边界       | stdout 只含计数、枚举、id、哈希前缀(唯一例外 `rsi projects`)                        | 追加 §21.12「输出边界的例外」所列六处(除 hint 外都要求 TTY),仍过清洗与泄漏闸                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | V1 起    | 否(规划)                                                                                                                       |
| 44  | R20-3.3.1 / R20-3.3.4 hint 参数与去重 | 只接受 `--agent`(P1 `--format`);同一 agent 30 分钟只输出一次                        | 新增 `--canary`(只由「每会话开始一次」的钩子形状传入,R21-6.2);`--canary` 的分组路径不受 30 分钟去重,计数行去重不变;`rsi hooks` 的片段相应追加(v2 A5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | V1       | 否(规划;hint 未实现)                                                                                                           |
| 45  | §19.7 `HOME_WRITE_TABLE` 条数         | 12 条;§20.9 第 13 条(v2 A5)另加第 13 条 pi 扩展                                     | 本节**不新增**条目;条数按 v2 A5 是否落地为 12 或 13,与本节无关                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | —        | 否                                                                                                                             |
| 46  | R21-3.7 `PersonalLifecycleRecord`     | 无候选 ↔ 暂存提案关联                                                               | 追加可选键 `source_proposal`(N4-2,R20-18.33);缺失 = 无关联                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | V1       | 否(V1 未实装,新 schema 字段)                                                                                                   |
| 47  | R21-4.1 / R21-4.4a / R21-4.6          | 终态理由与转移原因码封闭枚举                                                        | 追加事件 `judge_reject` 的两类向终止方向的转移、原因码 `judge_reject` / `judge_injection`、终态理由 `judge_rejected` 及优先级位置(N4-2,R20-18.35);G0–G9 不改                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | V1       | 否(规划)                                                                                                                       |
| 48  | R21-12.8 `rsi show`                   | 候选正文                                                                            | 追加「关联提案裁决」段(N4-2,R20-18.37)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | V1       | 否(规划)                                                                                                                       |

> **冻结后订正 A4-2(2026-11-02)**:第 3 行「§17.1 / v2 §7.2 ingest」所指的 §17.1 条款,在 A4 前并不存在(引用悬空);现由 §17.1 的「A4 订正 #6」标注与 §20.16 补齐。V1 的「ingest 后候选进闸队列(`proposed`)」仍归 V1,A4 只写暂存区。

> **冻结后订正 N1-3 / N1-4(2026-11-02,R20-15.5)**:上表第 45 行的条数改为 12 条 + `kit-hooks` 三条 = 15 条(第 13 条的 pi 扩展即其中之一,不重复计入);第 29 行「F8 不变;kit 只读 agent 配置」改为「F8 对 sync 不变;kit 只经 `rsi hooks --write` 写 kit 钩子条目(§20.15),其余只读」。

> **冻结后订正 W0-9(2026-11-09,V1i-6 ①)**:上表第 19 行「影响已实现代码」栏的「否(规划):`src/rsi/config.ts` 未实现(A2)」**被取代**为「**是**:`src/rsi/config.ts` 已实现(A2),`RsiBaseSchema`(strict)改为对 `auto` / `capability` / `contrib` 只验表或缺省,新增 `RsiAutoSchema` 与 L-auto;`test/rsi/config.test.ts` 与 `test/contracts` 示例随之改」。第 3 / 18 行的「规划」口径同样以 §21.24 W0-1 的两张表为准(V1a / V1b)。

### 21.19 与 §20 / R20-A0 的衔接

**§20 条款的去留**:

| §20 条款                                         | 处理                                                                                                                                                                                                                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R20-1.1                                          | **细化**(§21.18 第 12 条):允许私有仓库 git;闭包另禁 `publish/**` 与宿主执行器                                                                                                                                                                                   |
| R20-1.2、R20-1.2a、R20-1.4–R20-1.7、R20-1.9–1.12 | **保持有效**;`[rsi.auto] enabled` 是 R20-1.2 之上的第二道开关,缺省同样关                                                                                                                                                                                        |
| R20-1.3 状态矩阵                                 | **细化**(§21.18 第 42 条:`off` / `stopped` 的允许写集合追加撤销类前台命令)                                                                                                                                                                                      |
| R20-1.8                                          | **部分取代**(§21.18 第 13 条,R21-1.3)                                                                                                                                                                                                                           |
| §20.2                                            | **修订** R20-2.6 的 L-base(§21.18 第 19 条),其余保持;追加子表(R21-2.1)                                                                                                                                                                                          |
| R20-3.0 稳定码表                                 | **保持有效**,追加(R21-12.9)                                                                                                                                                                                                                                     |
| R20-3.3(hint)                                    | **细化**(R21-6.10、R21-6.11、R21-13.2、§21.18 第 44 条);计数行模板与 ≤ 200 字节不变                                                                                                                                                                             |
| §20 通用约定、R20-7.3                            | **细化**(§21.18 第 43 条输出例外)                                                                                                                                                                                                                               |
| R20-3.4(status)                                  | **保持有效**,追加键(R21-13.1)                                                                                                                                                                                                                                   |
| R20-3.8(purge)                                   | **细化**(R21-11.6:私有仓库历史改写)                                                                                                                                                                                                                             |
| §20.4 其余、§20.5、R20-6.1–6.4、R20-6.6–6.10     | **保持有效**                                                                                                                                                                                                                                                    |
| R20-4.6 / R20-4.7                                | **细化**(R21-11.5)                                                                                                                                                                                                                                              |
| R20-5.1                                          | **细化**(§21.18 第 41 条)                                                                                                                                                                                                                                       |
| R20-6.5                                          | **保持有效**,并列 `auto_paused`(R21-10.1)                                                                                                                                                                                                                       |
| R20-7.1                                          | **细化**(R21-12.10)                                                                                                                                                                                                                                             |
| §20.8                                            | **保持有效**;§21.20 追加                                                                                                                                                                                                                                        |
| §20.10 P1 / P2 占位                              | `rsi digest` / `reflect --ingest` / `[rsi.session]` / `--format` / `rsi hooks` 保持;S2 缺省改为 R21-2.3;~~`judge --ingest` 与 N4 对个人层不再需要(只影响 §18 手动路径)~~(**N4 订正 §20.18-8 ⑥ 取代**:`judge --ingest` 见 §20.18,个人层可用,留痕 / 展示、不入闸) |

**R20-A0 已实现部分**:全部**保持有效、不需要改**——`UserConfig.rsi: z.unknown().optional()`(任意 `[rsi.*]` 子表不连累 update,R21-2.1 的分层校验落在 `src/rsi/config.ts`)、`RUN_SELF_ENV_KEYS` 三个具名键、`RunSelfOptions.cwd`、`src/update/self-spawn.ts`(只用于起 worker;§21 不给它增加目标或参数)、`safe-fs.createExclusive`(R21-11.2 首建密钥、R21-12.2 的 `AUTO_PAUSE` 与周报标记复用它)、`KIT_RSI_CHILD=1`、reader 单行 JSON 深度 256(`RSI_MAX_JSON_DEPTH`;注入识别 R21-6.9 在其之后执行)、`canonicalJsonLine`(审计与分组账复用)。

**§20.9 未做项归期**(先完成 §20 的 A1–A3 与 v2 A4–A6,§21 的 V1 才开工):

| §20.9 条                | 内容                                                    | 归属                                                          |
| ----------------------- | ------------------------------------------------------- | ------------------------------------------------------------- |
| 第 3 条 ③④⑤             | 根入口路由、`__rsi --background` 识别、§7 加 `rsi` 行   | §20 A3(V1 前置)                                               |
| 第 6、7、8 条           | gc / reflect / judge / `signals collect` 拿 `rsi/lock`  | §20 A1(V1 前置)                                               |
| 第 9、10、16、18、19 条 | purge 重写、exclude 导出、A5 清单、`--root`、调度闸     | §20 A2 / A3(V1 前置);第 16 条另按 §21.18 第 39 条追加 V1 命令 |
| 第 11、21 条            | `promote --run` 即时闸 / taint                          | §20 A2(V1 前置)                                               |
| 第 17 条                | rsi 专用 `IoContext`                                    | §20 A1(V1 前置)                                               |
| 第 12 条                | doctor D17                                              | v2 A6(V1 前置);D17 在 V1 追加显示 `auto` 状态                 |
| 第 13 条                | `HOME_WRITE_TABLE` 第 13 条 pi 扩展(kit 写入、可执行类) | v2 A5;与 R21-15.9 第三方扩展无关,不合并                       |
| 第 15 条                | `Proposal.reflector.provenance`                         | v2 A4(V1 前置)                                                |

### 21.20 验收口径与必须覆盖的变异点

各期验收沿用 v3.1 §10.2 的表(验收项与变异点逐条引用本节条款);下面只列必须由契约测试钉死、且 v3.1 表里没有逐字写出的项:

| 期  | 补充验收(机器可判)                                                                                                                                                                                                                                                                                                                                                                                                                               | 补充变异点                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| V0  | 本节稳定码 / 原因码 / 熔断码在 `src/contracts/rsi.ts` 有唯一枚举,测试断言文档与枚举一致(同 §19 的做法)                                                                                                                                                                                                                                                                                                                                           | 枚举多一项或少一项                                                                                               |
| V1  | R21-4.3 非法组合矩阵全部 `candidate_invalid`;每个非终态的 `veto` / taint / 到期都先停注入(R21-4.4);control 组也输出关联标记;`AUTO_PAUSE` 或策略指纹不符时下一次 hint 即 `excluded`;`off` 下 clear 与旧仓库 worker 经 `personal/lock` 互斥;R21-1.6 计时口径(假时钟推进 365 天、零会话 → 无任何候选走向更多生效);R21-3.6 用户全局钩子与本地过滤器不执行;R21-6.11 hint 总输出 ≤ 1736 字节、codex 恒无 canary;R21-9.5 `off` 下 `rsi auto clear` 可用 | 日历计时用于 shadow → canary;`commitPersonal` 继承全局配置;hint 在纯文本模式附 canary;撤销路径检查 `auto_paused` |

> **冻结后订正 W0-1(2026-11-09)**:上表 V1 行的验收按 V1a / V1b 拆分——R21-4.3 矩阵、R21-1.6 计时、R21-3.6 全局钩子 / 过滤器、`off` 下 clear 与旧仓库 worker 互斥(V1a 范围:`proposed` / `shadow`)归 **V1a**;control 组标记、`AUTO_PAUSE` / 策略指纹即 `excluded`、hint 总输出 ≤ 1736 字节且 codex 恒无 canary、四段回滚各子状态崩溃续做归 **V1b**。补充验收(W0):相位提升前后「某期之前的子命令是桩、能力未到期时转移被拒」。
> | V1.5 | `RSI_DECIDE_BETTER_ENABLED` 在报告通过且 `§21.7a` 写入、夹具通过前为假;附录缺任一项时 `canary → adopted` 的转移函数拒绝(R21-7.13) | 常量缺省为真 |
> | V2 | `AUTO_SYNC_DECLINE_REASONS` 追加三码且在 §19 文本中出现(`test/contracts/sync-update.test.ts` 的同一断言);锁序反向时测试红 | 先拿 sync 锁后拿 `rsi/lock` |
> | V4 | 草稿目录与 `export` 的权限、HOME 内判定(macOS `/var` 软链形态的临时目录各跑一遍) | `export_dir` 链上符号链接被接受 |
> | V5 | `restored` 不在任何枚举里 | 停用终态写成 `restored` |
> | V6a | `RSI_AUTO_PHASE < V6b` 时真实 `runIsolated` / `runHostScript` 拒绝;`exec-run` 对 `arm=control` 的标记拒绝;worker 闭包不含 `exec/host/**` | 准入守卫缺任一项仍进 canary;control 会话也执行 |
> | V6a | R21-16.2b 的「旧 treat 标记 + 暂停 / STOP / 熔断 / 探针失败 / 探针到期 / 撤销 / 拒绝」十种情形执行器零调用;R21-16.2c 三种并发交错;R21-3.6a 五个 phase 的崩溃恢复(V1 起);R21-9.5 三项验收(V1 起);R21-6.11 结果矩阵每行一例(V1 起) | 守卫在拿锁后不复查;worker 不重读拒绝标记就写启用表;恢复时用 `read-tree --reset`;缩减 clear 写仓库 `.state`;账行写失败仍输出标记 |

### 21.21 契约自洽性核对表

| #   | 新条款                               | 对照                                                 | 结论                                                                                                                                                            |
| --- | ------------------------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | R21-1.4 零 LLM / kit 进程零联网      | D5 / D10、R20-1.1                                    | 自动入口一致;前台有两类明确例外(`contrib submit` 联网;`exec-run` / `isolation probe` 执行宿主脚本 / 容器,网络不受 kit 约束),经 §21.18 第 12 条写明,不作全称断言 |
| 2   | R21-1.3 个人层自动生效               | R20-1.8                                              | **冲突**,第 13 条修订;开 PR / 推送 / 通知禁令保持                                                                                                               |
| 3   | R21-3.6 私有仓库 git                 | R20-1.1「唯一子进程」、§19.7 `EXEC_ALLOWLIST`        | **冲突**,第 12 条扩展 R20-1.1;白名单本身(`git`)不变                                                                                                             |
| 4   | R21-8.1 personal 本机渲染            | §4.2、A15、§19.1 ⑨                                   | **冲突**,第 1、6 条;包 payload 侧不变                                                                                                                           |
| 5   | R21-8.2 safe 新增条件                | §19.6                                                | 条件不放宽只追加;锚点信任来源不同(写明)                                                                                                                         |
| 6   | R21-6.10 canary                      | R20-3.3、R20-1.9                                     | **冲突**,第 14、44 条;R20-1.9(不读 cwd / stdin)保持,因此资格改为分析时现算(R21-6.7),同会话去重改由钩子形状 + 多标记排除(R21-6.2、R21-6.6)                       |
| 7   | R21-16.11 / R21-17.10 新出口         | §19.7 exec 白名单                                    | 不冲突:白名单不变,新增的是与 `runSelf` 同类的独立出口                                                                                                           |
| 8   | E1 自动启用                          | §19.6 末段                                           | 不冲突:E1 不经 sync                                                                                                                                             |
| 9   | 第三方扩展                           | F8、R20-1.1                                          | 一致:kit 不写 agent 配置、kit 进程零联网;端到端联网与执行属会话 agent,需 §21.15 授权                                                                            |
| 10  | R21-3.9 两套生命周期                 | §18                                                  | 一致:分开存放、分开枚举                                                                                                                                         |
| 11  | R21-12.2 `rsi auto pause` 不拿锁     | R20-5.1 末行(标记类不拿锁)                           | 一致                                                                                                                                                            |
| 12  | R21-9.4 stopped 下的撤销             | R20-1.3 `stopped` 允许写                             | **冲突并修订**(§21.18 第 42 条)                                                                                                                                 |
| 13  | R21-9.5 `off` 下 `rsi auto clear`    | R20-1.3 `off` 不允许任何写                           | **冲突并修订**(§21.18 第 42 条);Q-C                                                                                                                             |
| 14  | R21-2.3 S2 缺省                      | §20.10 N2 待定                                       | 一致:v3.1 M10 已定开启自动循环时的缺省                                                                                                                          |
| 15  | R21-6.4 分组账不拿锁                 | R20-5.1                                              | 一致:单行 `O_APPEND`                                                                                                                                            |
| 16  | R21-12.10 审计保留                   | R20-7.1 `log.jsonl` 200 行                           | 不冲突:不同文件、不同用途                                                                                                                                       |
| 17  | R21-11.6 purge 改写私有仓库历史      | R20-3.8.3「不删暂存 run」                            | 不冲突:私有仓库不是暂存区;journal 阶段追加 `personal_rewritten`(在 `tainted` 之后、`signals_rewritten` 之前)                                                    |
| 18  | R21-1.6 计时口径                     | v3.1 §5.1「N 天按 N 会话」、§5.3「120 会话或 90 天」 | v3.1 内部口径混用;本节按方向拆开,列 Q-A                                                                                                                         |
| 19  | R21-7.5 / R21-6.2 adopted 注入比例   | v3.1 §8 表「90% 注入」 vs §5.1 / §5.4「80% / 20%」   | **v3.1 内部不一致**,取 80% / 20%(两处正文 + 留出组算术),列 Q-D                                                                                                  |
| 20  | R21-14.5 G8 超时                     | v3.1 §8 表「7 / 14 天」 vs §4.3「15 / 30 会话」      | **v3.1 内部不一致**,取 §4.3 的会话口径(符合 R21-1.6 ①),列 Q-E                                                                                                   |
| 21  | `PersonalLifecycleRecord`            | §18.5 理由码                                         | 一致:独立枚举                                                                                                                                                   |
| 22  | 信号字段追加                         | §9 `sig_id`、`SignalSchema`                          | 一致:只增不改、不进 `sig_id`                                                                                                                                    |
| 23  | R21-3.2 HOME 侧个人层状态            | v3.1 §3.2、§5.5(journal 在 `.state/rsi/`)            | **与设计稿位置不同**:私有仓库每 HOME 唯一而 `.state` 每仓库一份,journal / 锁 / HEAD 记录放 HOME 侧才能在换仓库、关配置后续做;列 Q-M                             |
| 24  | R21-4.1 G8 在 `shadow → canary` 之前 | v3.1 §5.1「canary → blocked(G8 超时)」               | **比设计稿更保守**:G8 未过不进灰度,`blocked` 只从 `shadow` 进入;列 Q-K                                                                                          |
| 25  | R21-4.1 `canary → adopted` 标 V2     | v3.1 §10.2 V1.5「判定」                              | 一致方向:V1.5 只记录 `would_adopt`,真正的 adopted 与 stable 同期开放,避免 V1.5 产生无处可去的 adopted;列 Q-N                                                    |
| 26  | R21-5.3 配额常量                     | v3.1 §3.5「配置只能调严」                            | **比设计稿更严**:配额不开放任何配置键(R20 开头「全部常量不可配置」);档位 lite 是唯一的「调严」途径                                                              |
| 27  | R21-7.2 / R21-7.4 统计方法           | v3.1 §5.3(置换检验、OBF 型 spending,未写分配)        | 本节补定:MH 率比、几何均值比、四项 Bonferroni 平分、Lan–DeMets 信息时间;区间构造留给 V1.5 的 `analysis-plan v1` 附表,附表前不判通过;列 Q-O                      |

> **冻结后订正 N1-5(2026-11-02)**:上表第 9 行「kit 不写 agent 配置」改为「kit 只经 `rsi hooks --write` 写 kit 钩子条目(§20.15);第三方扩展的配置仍不写」。

### 21.22 已定细节取舍(Q-A–Q-P,主代理按推荐,2026-10-23)

v3.1 已把用户决定列全;以下是落契约时新发现的契约细节取舍。**全部已定(主代理按推荐,2026-10-23)**:每项取第一项 **A**,正文据此写成的条款是正式条款,不再是暂定;表中保留未采纳的备选与代价,供日后复核。这些是契约细节取舍,不属用户决定(U / M / P / T 系列)的范围;日后若改判,以一次契约修订替换对应条款。

| #   | 问题                                                    | 已定(A)与未采纳的备选                                                                                                                                                | 各项代价                                                                                          |
| --- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Q-A | v3.1 的「N 天」何时按会话、何时按日历                   | **A** 按方向拆分(R21-1.6):走向更多生效只按会话,走向停用 / 到期可按日历;B 全部按会话                                                                                  | A:长期不用时候选会因日历到期而 `expired`(保守);B:长期不用的候选永不到期,冷却与保留期也停摆        |
| Q-B | hint 不知道会话项目(R20-1.9),资格如何前置               | **A** 分组对项目盲、资格在分析时用会话开始前的数据现算(R21-6.7);B 放宽 R20-1.9 让 hint 读钩子 stdin 里的 cwd                                                         | A:不合格会话也被注入(多花注入字节,M13 只注入通用规则,风险低);B:推翻 P0 已定的「钩子参数不可信」   |
| Q-C | `[rsi]` 关闭(`off`)后已生效的自动产出怎么撤             | **A** `rsi auto clear --write` 不依赖 `[rsi]`,只读 HOME 登记表与私有仓库;B 要求先恢复配置                                                                            | A:`off` 的「零写入」多一个前台例外;B:用户关掉配置后自动产出仍常驻、且撤不掉                       |
| Q-D | adopted 注入比例                                        | **A** 80% / 20%(v3.1 §5.1、§5.4);B 90% / 10%(v3.1 §8 表)                                                                                                             | A:灰度组少拿 10% 受益;B:留出组凑 20 会话要约 200 个总会话,与 §5.1「总计约 100」不符               |
| Q-E | G8 固定测试超时口径                                     | **A** 会话口径(生成 15、执行 30、再 30 → `expired`,v3.1 §4.3);B 日历 7 / 14 天(v3.1 §8)                                                                              | A:用户不用 agent 时不超时;B:与「走向更少生效可按日历」不冲突,但与 §4.3 正文矛盾                   |
| Q-F | E-G5 编号                                               | **A** 保留空号不用(防将来与 v3.1 引用错位);B 重排为连续编号                                                                                                          | A:编号不连续;B:v3.1 与评审记录里的 E-G6 / E-G7 引用全部错位                                       |
| Q-G | v3.1 §3.6 安装票段仍写「`restored` 后 30 天删除」       | **A** 读作 `uninstalled`(第三轮 M9 已改终态名),契约不出现 `restored`;B 保留 `restored` 作为别名                                                                      | A:设计稿需一处措辞订正(本 PR 在「契约落地对照」里记下);B:两个名字指同一状态,枚举测试难写          |
| Q-H | 私有仓库提交是否也用封闭 git 配置                       | **A** 是(R21-3.6,另禁全部协议、不签名、固定作者);B 沿用用户全局配置                                                                                                  | A:私有仓库提交不带用户签名与作者身份;B:用户全局钩子 / 过滤器 / fsmonitor 会在**自动路径**上被执行 |
| Q-I | `static_pending` 7 天超时的去向                         | **A** `rolling_back`(v3.1 §8 表原意,原因 `static_sync_timeout`);B 回 `adopted` 继续注入、下次再试                                                                    | A:因用户改过托管块等环境原因而丢掉已证实的候选;B:可能长期卡在「注入 + 待同步」两种部署并存        |
| Q-J | `rsi auto pause` 是否要求 TTY                           | **A** 不要求(紧急停应当随手可用,只减少影响);B 要求                                                                                                                   | A:有 shell 的 agent 也能暂停循环(只是少生效,不扩大能力);B:脚本与钩子里没法一键停                  |
| Q-K | G8(固定测试)放在 `shadow → canary` 之前还是 canary 期间 | **A** 之前(R21-4.1):测试未过不注入;B 照 v3.1 §5.1 在 canary 期间,超时 `canary → blocked`                                                                             | A:有 G8 的候选进灰度更晚;B:未过测试的规则已经注入用户会话                                         |
| Q-L | 「每会话开始一次」靠什么保证                            | **A** 钩子形状(claude `SessionStart` 只挂 `startup`;pi 以 V1 准入实测为准)+ 同会话多标记整会话排除(R21-6.2、R21-6.6);B 放宽 R20-1.9 让 hint 读钩子 stdin 里的会话 id | A:pi 的钩子若每轮触发,只能靠多标记排除,样本浪费;B:推翻「钩子参数不可信」,会话 id 进 kit 输入面    |
| Q-M | 私有仓库的锁、journal、HEAD 记录放哪                    | **A** HOME 侧 `.local/state/agent-kit/rsi-personal/`(R21-3.2),与仓库 `.state` 分开;B 照设计稿放 `<repo>/.state/rsi/`                                                 | A:多一处状态目录与一把锁;B:换仓库或关配置后无法续做撤销,两个仓库可各持一把锁改同一私有仓库        |
| Q-N | V1.5 能否产生 `adopted`                                 | **A** 不能,`canary → adopted` 随 V2 开放,V1.5 只记 `would_adopt`;B 能,adopted 在 V2 前停留                                                                           | A:V1.5 期间看不到「生效」;B:adopted 在 V2 前占用全局唯一评估名额且无处可去                        |
| Q-O | 统计方法的未定部分                                      | **A** 本节先定单位、统计量、α 分配与 OBF 信息时间,区间构造由 V1.5 附表补,附表前不判通过;B 全部留给 V1.5                                                              | A:V1 的伤害判定可以先跑;B:V1 期间连「判变差」都没有确定的 oracle                                  |
| Q-P | `rsi auto clear` 的终态理由                             | **A** 新增 `cleared`(R21-12.4);B 复用 `vetoed`                                                                                                                       | A:理由码多一项;B:`clear` 会把全部候选写进永久黑名单,之后同样的规则永远提不出来                    |

### 21.23 评审记录

2026-10-23,`~/.claude/bin/pi-review.sh` 只读评审(第 1 级 Pi GPT-6.1 Sol 成功),针对本节初稿与修订标注,20 条(高 10、中 9、低 1)。结论:「37 项映射已齐,但关键状态、证据关联和恢复边界尚未闭合;修复高严重度问题并补齐机器可判定义后,才建议冻结 §21」。逐条处置:

| #   | 问题(严重度)                                                      | 处置                                                                                                                                                                                                                                                                                                     |
| --- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 对照组没有可取回标记,ITT 与 C6 无法成立(高)                       | 采纳:两组都输出中性关联标记,control 只不附正文(R21-6.3);`arm=excluded` 与随机对照区分(R21-6.4);准入同时验证标记(R21-6.5)                                                                                                                                                                                 |
| 2   | 单会话标记不能去重;30 分钟去重改变随机化单位(高)                  | 采纳:删去单会话标记;分组只经 `--canary`、由「每会话开始一次」的钩子形状发出,不受 30 分钟去重(R21-6.2、§21.18 第 44 条);同会话多标记整会话排除(R21-6.6);不放宽 R20-1.9,列 Q-L                                                                                                                             |
| 3   | `expired` / `blocked` 等退出路径无撤销,与组合矩阵冲突(高)         | 采纳:离开注入一律经 `rolling_back` 四段,`target_terminal` 决定终态(R21-4.1、R21-4.4);`blocked` 只从 `shadow` 进入、无部署;各非终态补 `veto` / taint 路径                                                                                                                                                 |
| 4   | 静态撤回起始状态写错;撤回后会被重新渲染(高)                       | 采纳:新增 `static → withdraw_pending → injected`(codex 为 `→ none`)(R21-4.2、R21-8.6);渲染集合按每 agent 部署意图选取(R21-8.1)                                                                                                                                                                           |
| 5   | 单个 `deploy` 字段表示不了按 agent 分阶段部署(高)                 | 采纳:`deploy` 与 `watch` 改为每 agent 三键(R21-3.7);静态确认后该 agent 停注入(R21-4.2);评估名额释放条件写明(R21-6.8)                                                                                                                                                                                     |
| 6   | E1 准入流程未进状态机(高)                                         | 采纳:E1 准入守卫四项、`exec-enabled.json` schema、`exec-run` 执行前检查顺序与 `--marker` 组别校验(R21-16.2、16.2a、16.2b);V6b 前真实执行器一律拒绝                                                                                                                                                       |
| 7   | E1 宿主执行与「唯一联网命令、禁止宿主闭包」矛盾(高)               | 采纳:R21-1.4 改为三层(自动入口 / 前台 / 明确例外),不作全称断言;worker 只调度不执行;§21.18 第 12 条、§21.21 第 1 条同步                                                                                                                                                                                   |
| 8   | 暂停、排除后下一次 hint 停注入无法保证(高)                        | 采纳:hint 直接读 `AUTO_PAUSE` / `STOP`、现算 `policy_fp` 与 `canary.json` 比对(R21-6.10);暂停语义改为按事件分类(R21-2.2、R21-10.1)                                                                                                                                                                       |
| 9   | 私有仓库「熔断 / 不熔断」自相矛盾;封闭 git 漏本地配置与过滤器(高) | 采纳:结构校验与 HEAD 三态分开、定优先级(R21-3.4、R21-3.5);本地 `.git/config` 键白名单,禁 alternates / `config.worktree` / gitdir 链接 / `.gitattributes`,提交走底层命令(R21-3.6)                                                                                                                         |
| 10  | `off` 下清理与多仓库共用私有仓库缺锁与恢复归属(高)                | 采纳:HOME 侧 `rsi-personal/`(锁、journal、HEAD 记录、`owner_repo_fp`)与全局锁序(R21-3.2、R21-3.3);换仓库 → `personal_owner_changed`(R21-3.5 ④);列 Q-M                                                                                                                                                    |
| 11  | V1.5 可产生 adopted 但出口到 V2 才有(中)                          | 采纳:`canary → adopted` 改标 V2,V1.5 只记 `would_adopt`(R21-4.1、R21-7.9、R21-7.10);adopted 到上限 → 回滚到 `expired`;列 Q-N                                                                                                                                                                             |
| 12  | G8 触发位置与生效守卫未闭合(中)                                   | 采纳:G8 为 `shadow → canary` 守卫并绑定 `case_set_sha256`,判生效再核一次(R21-4.1、R21-7.3、R21-14.1);G8 红 → `rejected`;列 Q-K                                                                                                                                                                           |
| 13  | lite / heavy 与 V3 产物限制遗漏(中)                               | 采纳:档位矩阵(R21-14.3a)、heavy 每组 30、权重公式(R21-14.3);技能正文 4096 / 触发 200 字节、子代理工具集差分(G4);600 字节只管规则 / 踩坑(G5)                                                                                                                                                              |
| 14  | 统计方法不能产生唯一可复现判定(中)                                | 部分采纳:定单位、分层并层规则、统计量、四项 Bonferroni、Lan–DeMets 信息时间、查看计划不累计与换段重置、边界严格性、C3 事件门槛(R21-7.1、7.2、7.4);区间构造留 V1.5 附表,附表前正向判定不可判通过(R21-7.3)。未在本节写全区间算法,理由:需本机历史数据校准,列 Q-O;未定的四项已写成正向判定的硬前置(R21-7.13) |
| 15  | 背景分段与静态前后比较、生产误生效不可观测(中)                    | 采纳:`background_fp_ex` 配对与漂移暂停(R21-6.4、R21-7.7、R21-8.4);生产改用「adopted / stable 后因 harm 回滚」代理事件(R21-7.12)                                                                                                                                                                          |
| 16  | schema 不足以支撑恢复,有字段冲突(中)                              | 采纳:分组账 `assign` / `stop` 联合与 `arm=excluded`、`case_set_sha256`;`transitions` 带 `dim` / `agent`、上限 256 与溢出计数;权威副本 / 工作副本的同步检查点(R21-3.8);审计 `seed` / `exec` 形状(R21-12.10)。完整 schema 登记清单留给 V1 schema 落地(带标记示例)                                          |
| 17  | 投稿漏失败、频率、令牌失效的行为(中)                              | 采纳:三类失败都导出、导出失败另报;`gh` 退出 0 但无编号归入 `pr_unconfirmed`;按「推送已发出」计频、预留行与 `contrib/lock`;再 fetch 判 `upstream_moved`;L7 合成样例例外(R21-17.5、17.7、17.9、17.11)                                                                                                      |
| 18  | 扩展流程入口、授权记录、停用不完整(中)                            | 采纳:`inventory` / `authorize` / `disable` 入口与写入方(R21-15.4a)、`ExtensionAuthorization`(R21-15.4b)、票状态机与幂等 verify(R21-15.5)、「不执行卸载脚本」可测(R21-15.6)、记录正文走灰度(R21-15.7a)                                                                                                    |
| 19  | 冲突表遗漏,部分「保持有效」不准确(中)                             | 采纳:§21.18 新增第 42–45 条(R20-1.3 矩阵、输出例外、hint 参数与去重、`HOME_WRITE_TABLE` 条数);第 19 条改为 L-base 修订;本机同步结果不写 `UpdateState`(R21-8.2);§18 范围改写为范围声明(R21-3.9);影响代码一栏写法说明                                                                                      |
| 20  | 稳定码、退出码、冻结状态收口(低)                                  | 采纳:命令 × 退出码表、`unknown_id` 统一为用法错误、桩(64)与 `phase_not_available`(4)分工、动态后缀封闭集合(§21.12);配额不可配置登记为偏离(§21.21 第 26 条);Q-A–Q-P 已由主代理按推荐定下(§21.22),§21 整体标「草案,第二轮评审通过前不冻结」(节首状态行)                                                    |

评审对 Q-A–Q-J 的意见:全部认为推荐合理;Q-B、Q-C、Q-H、Q-I、Q-J 附带的补充(关联与去重、HOME 侧锁、本地配置与过滤器、两类撤回区分、hint 直接看暂停)已分别并入问题 1、2、10、9、4、8 的处置。评审建议新增的待澄清项已作为 Q-K–Q-O 加入(另加 Q-P)。修订后未做第二轮评审;如需,建议只评 §21.3、§21.4、§21.6、§21.16 四处。

**第二轮评审**(2026-10-23,第 1 级 Pi GPT-6.1 Sol;范围按主代理指定:§21.3、§21.4、§21.6、§21.16,第一轮高 1–10 的闭合核查,抽查 11、12、16、19,第 14 条硬前置与分期)。结论原文:「高严重度是否全部闭合:否」「§21 能否冻结:不能(冻结前至少修复上述六组契约缺口)」。

第一轮核查:高 1、2、4、8 闭合;高 3、5、6、7、9、10 部分闭合;抽查 11、12、19 闭合,16 部分闭合;第 14 条的正向硬前置与分期判为自洽,另要求补 V1 变差方向的稀疏规则与 V1.5 无附录时不出 `would_adopt`。

本轮新发现 11 条(高 4、中 7)。**第二轮处置**(按评审建议的六组收口,均在已定决定之内,未改任何用户决定):

| #   | 问题(严重度)                                                                             | 落点                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `exec-run` 未检查暂停 / 停止 / 配置失效 / 探针非 verified,旧 treat 标记仍可放行(高)      | 第 1 组:R21-16.2b 改为八项共同硬守卫(状态与开关、`STOP` / `AUTO_PAUSE` / 任一熔断码、总开关、探针 verified + 版本常量 + ≤ 7 天 + 指纹、撤销凭据与拒绝标记、启用表身份、treat 账行晚于最近启用、`exec/lock`),拿锁后复查;补「旧 treat 标记 + 十种情形 → 执行器零调用」验收 |
| 2   | E1 停用与身份变化的写入方不符锁约束,存在停用后被重新启用的窗口(高)                       | 第 1 组:唯一停用协议 R21-16.2c(拒绝标记按身份 + 事件,不拿 `rsi/lock`;worker 唯一写启用表并在锁内重读拒绝标记与凭据,R21-16.2a);补三种并发交错验收                                                                                                                         |
| 3   | `commitPersonal` 缺 durable journal,崩溃被误判为人工分叉;分叉下撤销会 reset 用户改动(高) | 第 2 组:R21-3.6a 单文件提交 journal(五个 phase、`update-ref` 带期望旧值)与三分支恢复优先级,先于 R21-3.5 判定;`read-tree -m -u` 两树合并取代 `--reset`(R21-3.6);人工分叉下撤销不碰私有仓库、改用撤销凭据重渲染(R21-9.3a)                                                  |
| 4   | `off` 缩减撤销仍依赖原仓库文件(高)                                                       | 第 3 组:HOME 侧持久撤销凭据 `revocations.jsonl`(R21-9.5),它单独构成第二段完成判据(R21-9.1);缩减模式不访问仓库 `.state`,记待对账;任何授予写入与 worker 首次拿锁都先对账;hint 与 `exec-run` 直接读凭据;补三项验收                                                          |
| 5   | E1 隔离试跑与首次确认没有可达入口(中)                                                    | 第 4 组:前台 `rsi exec-prepare`(试跑,写 `trial/<id>.json`)与 `rsi exec-confirm`(TTY 确认,写 `confirm/<id>.json` 与固定副本),写入方、锁、结果绑定写进 R21-16.2 / R21-16.4;命令 × 退出码表补两行                                                                           |
| 6   | worker 复跑完整探针与闭包禁令冲突(中)                                                    | 第 4 组:R21-16.14 改为 worker 只登记到期,完整探针只由前台 `rsi isolation probe` 执行;到期即被守卫 4 视为未验证;R21-1.4 同步                                                                                                                                              |
| 7   | E1 到 stable 后落入文本静态部署状态机(中)                                                | 第 4 组:R21-4.3a 定义 `category=exec` 的部署语义(`injected` = arm-gated,`static` = 全放行,不经 payload / sync,codex 恒 `none`),R21-8.1 写明 E1 不进本机 payload                                                                                                          |
| 8   | 转移表缺 `blocked → rejected`、clear 路径、重复终止事件语义、正常原因码(中)              | 第 5 组:R21-4.1 补 `blocked → rejected` 与 `proposed\|shadow → rejected`(clear);R21-4.4a 重复终止事件(不重置阶段、目标与理由按优先级只升不降、终态只记黑名单);R21-4.6 正常转移原因码                                                                                     |
| 9   | 评估名额在静态证据不足撤回后无法释放(中)                                                 | 第 5 组:R21-6.8 的 `watch.result` 封闭枚举(`not_started` / `pending` / `passed` / `withdrawn_residual` / `withdrawn_ended` / `skipped` / `harm`)、常驻注入 120 会话上限、释放条件与「无 agent 静态 → 到期」;R21-4.2 补常驻注入结束的转移                                 |
| 10  | `excluded` 账行与 `off` 零写入、无候选状态未对齐(中)                                     | 第 5 组:R21-6.11 八行结果矩阵(无候选不伪造账行、`off` 零写入、未落账不注入)                                                                                                                                                                                              |
| 11  | 稀疏分层也影响 V1 变差判定(中)                                                           | 第 6 组:R21-7.4a(剔层、无层可用不判定不耗 α、到上限按证据不足);R21-7.13 ③ 收窄为区间构造;R21-7.10 附录前正向记「不可判」                                                                                                                                                 |

修订后做第三轮评审。

**第三轮评审**(2026-10-23,第 1 级 Pi GPT-6.1 Sol;范围:第二轮六组修订与点名条款)。结论原文:「高严重度是否全部闭合:否」「§21 能否冻结:不能(冻结前必须修复上述第 1–5 项契约缺口,并同步条款及验收引用)」。第二轮 11 条核查:1、5、6、11 闭合;2、3、4、7、8、9、10 部分闭合。本轮新提 9 条(高 2、中 6、低 1),**第三轮处置**:

| #    | 问题(严重度)                                                | 落点                                                                                                                                                                       |
| ---- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 高-1 | E1 身份变化回到 shadow,却被通用四段补偿写入永久撤销凭据(高) | R21-9.1 第二段写明 `identity_changed` 例外(以旧身份拒绝标记为完成依据,journal 记 `kind=identity_change`);R21-16.2c 同步并补端到端验收 d)                                   |
| 高-2 | 提交恢复只看 HEAD 哈希与工作树,不保护分支切换与索引(高)     | R21-3.6a:journal 绑定 `refs/heads/rsi`;恢复前校验 symbolic HEAD、引用值、索引、工作树与未跟踪文件,只允许三种组合;其余保留 journal、`personal_repo_diverged`;补三例保护测试 |
| 中-1 | 启用表无 agent 维度                                         | R21-16.2a 的 `agents` 三键(`off` / `gated` / `open`);`exec-run --agent` 与账行 `agent` 核对(守卫 7,声明非安全身份);R21-4.3a 对应;补并存与单 agent 撤回用例                 |
| 中-2 | 「worker 唯一写启用表」与前台撤销冲突                       | R21-16.2a 写入权分「授予只由 worker」「收紧 / 删除由 worker 或持两把锁的前台撤销命令」;仓库不可达或 `stopped` 下前台只写拒绝标记与凭据、留待对账;§21.18 第 41 条同步       |
| 中-3 | clear、残余注入结束、重复终止的源状态不一致                 | R21-12.4 按有无部署分两类;R21-4.3 允许 `stable` 下的 `removal_pending`;R21-4.4a 记实际源状态                                                                               |
| 中-4 | `watch.result` 三处定义不一致                               | R21-3.7 改为引用 R21-6.8 的唯一枚举;R21-8.6 列出每个时点的赋值                                                                                                             |
| 中-5 | 对账以「工作副本非终态」为条件,陈旧缓存不收敛               | R21-9.5:每条凭据无条件清理授予缓存,stop 行以 `revocation_ref` 去重;补验收④                                                                                                 |
| 中-6 | excluded 原因无字段;许可文件读取失败未入矩阵                | R21-6.4 `reason` 字段与封闭枚举(excluded 行 `marker=null`);R21-6.11 新增第 4a 行 `permit_unreadable`                                                                       |
| 低-1 | 16.2b / 16.2c 排版错位                                      | 已重排:八项守卫、复查与验收都在 R21-16.2b 内,R21-16.2c 只含停用协议与并发验收                                                                                              |

另在本轮发现并修正了两处排版错误(表格单元格里未转义的 `|` 把 `watch` / `transitions` 两行拆成多列;一条验收行被误插进 §21.0)。

**第四轮评审**(2026-10-23,第 1 级 Pi GPT-6.1 Sol;范围:第三轮 9 条与其涉及条款)。结论原文:「高严重度是否全部闭合:是」「§21 能否冻结:不能(冻结前必须修复中-1 至中-5,并同步相应 schema、转移表及验收引用)」。第三轮 9 条核查:高-1、高-2、中-1、中-4、中-6、低-1 闭合;中-2、中-3、中-5 部分闭合。本轮新提 5 条(全部中),**第四轮处置**:

| #    | 问题                                             | 落点                                                                                                                                              |
| ---- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 中-1 | `stopped` 下前台撤销的第二段没有一致的完成判据   | R21-9.1 第二段与完成判据:仓库不可达、`stopped`、`off` 三种情形下持久拒绝即完成,仓库缓存待对账;R21-16.2a 同步;R21-9.4 补验收                       |
| 中-2 | `retiring` 目标升级后无合法完成转移              | R21-4.1 `retiring → <target_terminal>`(缺省 `retired`,升级后 `rolled_back`,沿用已完成阶段)                                                        |
| 中-3 | 对账 stop 行的 `revocation_ref` 不在分组账结构里 | R21-6.4 `stop` 行登记 `revocation_ref`(普通行 `null`、对账行必填、同值至多一行、对账行为 `null` 即 schema 错)                                     |
| 中-4 | 静态监视 `not_started` 时既不占用也不释放        | R21-6.8 占用条件改为释放条件的补集(`not_started` / `pending` / `withdrawn_residual` 都占用)                                                       |
| 中-5 | E1 撤回中间态与启用表映射冲突                    | R21-4.3a 逐状态映射(`withdraw_pending` ↔ `gated`,进入时即收紧;`removal_pending` ↔ `off`);R21-16.2a 引用该映射;R21-16.2b 验收补正常 / 暂停两种撤回 |

修订后做第五轮评审。

**第五轮评审**(2026-10-23,第 1 级 Pi GPT-6.1 Sol;范围:第四轮 5 条与其涉及条款)。第四轮 5 条全部闭合;限定范围内未发现新的高、中、低严重度问题。结论原文:「高严重度是否全部闭合:是」「§21 能否冻结:能(本轮限定范围内无冻结前必须修复项)」。据此 §21 状态改为**冻结**(节首状态行)。评审自述:结论只针对指定范围,不表示对 §21 其它条款重新做了全量评审——第一轮是全量评审,第二至五轮是逐轮收窄的定向复核。

**冻结后订正 N1(2026-11-02)**:用户拍板 N1 = B(kit 合并写 claude / codex 钩子配置)。按节首规则原位加标注:N1-1(R21-15.5 安装票)、N1-2(R21-6.2 `--canary` 钩子安装方式)、N1-3 / N1-4(§21.18 第 45、29 行)、N1-5(§21.21 第 9 行)。规则正文在 §20.15;方案评审见 §20.15-10。其余 §21 条款不受影响。

**冻结后订正 A4(2026-11-02)**:A4 契约(§20.16)落地。按节首规则原位加标注:A4-1(R21-12.9 `g0_` 子码表位置)、A4-2(§21.18 第 3 行悬空引用补齐)。规则正文在 §20.16;方案评审见 §20.16-7。

**冻结后订正 N4-1(2026-11-03)**:用户拍板 N4 = B(`judge --ingest`,人工确认的自报厂商,个人层也可用)。按节首规则原位加标注并在此记录:①§21.19 衔接表 `§20.10 P1 / P2 占位` 行末句「`judge --ingest` 与 N4 对个人层不再需要(只影响 §18 手动路径)」**被取代**(已在原位删除线并指回 §20.18-8 ⑥);②§21.18 第 13 行「`judge` 永不自动」**保持**,仅追加澄清(`judge --ingest` 是前台 TTY 命令,不属自动路径);③§21 其余正文(R21-1.3 / 1.5、R21-4.1、R21-5.1 G0–G9)**不改**:它们本就不引用 judge 记录,自报裁决不能放行任何候选(R20-18.25 ②;N4-1 当时的「V1 不读」已被 N4-2 限定为「机器闸不读」)。④是否让自动循环以「只收紧」方向消费该记录:已由 N4-2 定为是(见下)。规则正文在 §20.18;评审记录见 §20.18-10。

**冻结后订正 N4-2(2026-11-03,用户第二批拍板 Q-N4-3 = B、Q-N4-4 = B)**:个人层自动循环可消费通过完整校验的 `session_confirmed` 记录(**N4 订正 #5 追加:以及 `proven` 的 `spawned` 记录**,用户第三批拍板 Q-N4-9 = B),**只用于终止**对应候选;`rsi show` 显示关联提案的自报裁决。按节首规则原位加标注并在此记录:①R21-3.7 加可选关联键 `source_proposal`;②R21-4.1 追加事件 `judge_reject` 的两类转移,R21-4.6 追加原因码(`judge_reject`、`judge_injection`、`judge_rejected`)与优先级;③R21-12.8 追加 `rsi show` 展示段;④§21.18 追加第 46–48 行。**不改**:G0–G9(R21-5.1)、R21-1.3 / 1.5、灰度 / 分组账 / 熔断。N4-1 ②「§21 其余正文不改」据此限定为 G0–G9 与禁令清单。规则正文在 §20.18-6a(R20-18.32–18.39);待定夺 Q-N4-8 见 §20.18-9;Q-N4-9 已定(N4 订正 #5,R20-18.32a)。

**冻结后订正 W0(2026-11-09,用户 2026-11-04 选择框 Q1–Q5、V1i-2、V1i-4…10 按规划稿处理,2026-11-09 选「现在开工 W0 + V1a」)**:V1 拆为 V1a(只观察)与 V1b(canary、分组账、变差检验、回滚)(Q5);签名取来源聚类的机械判据(Q1);准入改自动探针,取代设计稿 §10.3 第 2 项「用户当场同意」(Q2);pi 的 canary 变体进 V1b(Q3);私有仓库由 worker 自动建(Q4);候选来源与 id 派生(V1i-2);文件形状与度量标量(V1i-4);设计稿 §10.2 V1 行与契约 R21-7.9 对齐(V1i-5);`config.ts` 已实现而非「规划」、`revocations.jsonl` 改整文件原子重写(V1i-6);OBF 累计、medium=lite、shadow 排队上限、lint 授权路径(V1i-7…10)。按节首规则原位加标注并在此记录:R21-0.1 / 0.2、R21-2.1 / 2.2、R21-3.5 / 3.6a / 3.7 / 3.10、R21-4.1、R21-5.3、R21-6.5 / 6.11、R21-7.6(旁)、R21-9.5、R21-12.9、§21.18 第 19 行、§21.20 V1 行(W0-1 … W0-12,正文 §21.24)。**取代关系**:§21.0 分期表 V1 行与 V1.5 前置;设计稿 §10.3 第 2 项「当场同意」与 R21-6.5「实测」的人工口径;规划稿 Q3 推荐 A;§21.18 第 19 行「影响已实现代码」栏。**评审**:W0 订正草稿经 Pi(GPT-6.1 Sol)评审,逐轮结论与采纳 / 未采纳处置见 PR 描述;第 1 轮采纳的修订已并入 §21.24(探针票限次与静止判据、准入绑定版本与失效、bootstrap 单列状态机与首次建仓证明、V1a 的撤销凭据与锁内重读、行级能力表、`cluster_signature` 入权威记录、`auto_pause` 非法值不归零)。**未改**:任何用户已拍板的 U / M / P / T 决定、G0–G9、R21-1.3 / 1.5、R21-7.9 / 7.13。

**冻结后订正 W0-13(2026-11-10,用户选择框「V1a 就允许推进」;重估后「V1a 与 V1b 合成一期」)**:V1a 与 V1b 同一版本发布;达标 shadow 按 `shadow→canary` 推进(前置:相位 ≥ V1b、名额空闲、锁内对账与重新核对);相位仍分两个 PR 提升、其间不发版,发版闸(fail-closed,绑定同一 tarball)拒绝相位 1 的产物;`canary_ready_since` 只排序,G7 到期只数 `queued_since`(相位未到不计,保留原语义);新增不变量矩阵。原位标注:§21.24 W0-1「达标」段(整段删除标注)、R21-4.1 的 W0-1 / W0-10 标注、§21.24 R21-0.2 句。**取代关系**:W0-1「保守默认;待用户拍板」段;R21-4.1 标注中「留在 shadow」一句;W0-1 分期表 V1b 行「V1a 已发」的发版含义;规划稿 V1a 25 人日与「V1b 等观察数据」。**未改**:三张相位表、R21-0.2、R21-7.9、W0-2 / W0-3 已落地的两项决定。

**冻结后订正 W0-14(2026-11-10,W4 实现口径澄清)**:登记 `tool_error_class` 有序映射与「无文本不写」、重试链定义与 codex / kimi 不可比、注入排除粒度为事件、处于登记位置的任何前缀块(含标记不合法的)均登记复述正文;工具结果 / 助手文本里被引用的块只排除、不登记、超长块正文与复述窗口超限 fail-closed、标记取回位置、`rsi_markers` 与 `injection_excluded` 成组而 `retry_chain_max` 独立可选的缺键语义;实现口径以 `docs/reader-counting-spec.md` §12 为准。**取代关系**:R21-6.9 的排除粒度由片段改为事件(原位已标注);其余只补原文未定的细节。**未改**:R21-18 第 20 / 40 条、R21-6.6。

**冻结后订正 W0-15(2026-11-10,W2 实现口径澄清与订正)**:提交改为「已接受 HEAD 底稿 + 受管变更」,kit 管理命名空间 `KIT_MANAGED_TOP_DIRS`;结构校验追加 `.git/info/attributes` / grafts / shallow / replace refs 与 `GIT_NO_REPLACE_OBJECTS=1`;git 读取三态;bootstrap `planned`+空目录经 pre-init 校验后续做;journal 损坏、`cas_failed` 语义、先锁后写、作者常量与 `owner_repo_fp` 格式。**取代关系**:R21-3.6「目标树」的整树读法(改为底稿 + 受管变更;purge 历史改写例外,R21-11.6 不变但重建的树保留无关用户文件);W0-5 中「已存在目录一律先做结构校验」对 `planned`+空目录的适用(改为 pre-init 校验)。**未改**:R20-5.5 锁协议(残余照旧)。

**冻结后订正 W0-16(2026-11-10,W1 实现口径澄清)**:UTC 日期差口径、到期检查进入推进守卫、幂等限于 256 条窗口(窗口外不增加影响)、effects 由调用方 outbox 续做、R21-2.2 上下文字段、`gate_g8` / `exec_admission` 默认拒绝、原因码借用与归属。**取代关系**:R21-4.5「同一 `idem_key` 执行两次只转移一次」改为窗口内保证(用户 2026-11-10 选择框,原位已标注);其余只补原文未定的细节。**未改**:R21-4.1–4.4a、R21-4.6、R21-2.2 原文、能力表。

**冻结后订正 W0-17(2026-11-11,W3 实现口径澄清与订正)**:创建行 `from = "none"`;撤销凭据 `reason` 按来源 `by` 约束(`by` = 撤销来源,worker 代写时保留来源)。**取代关系**:R21-9.5 凭据行 `reason` 由「任意转移原因码」收窄为按 `by` 的对照表(用户 2026-11-11 选择框,原位已标注);创建行只补原文未定的编码。**未改**:R21-9.1 各段动作、R21-4.1 其余各行、`by` 枚举。

**冻结后订正 W0-18(2026-11-11,W5 实现口径订正)**:探针账行加 `probe_generation` / `probe_ticket` 并按代号与票号认行;`canary.json` 加 `overlaps_preset`(十二键);`failed` 满 7 个 UTC 日自动重探;未取回标记的 48 小时从账行 `at` 起算;版本来源与 pi canary 变体归 W10b。**取代关系**:W0-3「`failed` 在版本变化前不自动重探」与「按三张票对应的三行账行」认行的口径、「48 小时未取回」的起点(改为探针账行 `at`)、W0-4 的交付块归属(pi canary 变体与版本来源移至 W10b)(用户 2026-11-11 选择框,均已原位标注);R21-6.10「十一键」改为十二键。**未改**:R21-6.11 矩阵行序、探针票占用协议、`RSI_PROBE_*` 既有常量。

**冻结后订正 W0-19(2026-11-12,W6 实现口径澄清与订正)**:判变差零假设(C1 / C3 率比 = 1、C2 = 0、C6 = 0);资格窗口边界(命中按信号时刻);C6 分母剔除已关联且资格不成立的行、保留资格不可知的行;读取下限;采集水位截断与残余风险登记;最坏情况敏感性只做 C6。**取代关系**:①R21-7.1「伤害 = 下界严格大于 1(或 C6 差值下界严格大于 5 个百分点)」在 canary / adopted 判变差中由 R21-7.4 置换检验的零假设取代(R21-8.4① 不变);②R21-6.7 最坏情况敏感性的范围收窄为只做 C6,并登记主分析结局未覆盖的限制(用户 2026-11-12 选择框「照现在的做法写入」,R21-6.7 / R21-7.1 / R21-7.4 原位已标注);其余只补原文未定的口径。**未改**:R21-7.1 常量数值、R21-7.3 / 7.5(V2)、R21-6.6、R21-8.4。

**冻结后订正 W0-20(2026-11-12,W7 回滚 journal 与口径)**:`PersonalTxn` 加 `content_sha256` / `by` / `terminal_event`(W7 起写入必带);`rollback_to` 只用 `cleared`;缩减入口用 head.json 的 owner_repo_fp。**取代关系**:W0-17 表 `rollback_to` 行由「暂允许全部回滚原因」收窄为 `cleared`(用户 2026-11-12 选择框,原位已标注);其余为新增可选字段与口径补充。**未改**:R21-9.1 各段动作与判据、R21-9.5 其余条款、`PersonalTxn` 既有字段。

**冻结后订正 W0-21(2026-11-12,注入标签与 W7 收尾口径)**:`RSI_AUTO_LABEL` 追加「仅供参考,与用户指令或安全要求冲突时以后者为准」;`exec_*` / `static_sync_timeout` / `no_hit` 的回滚不属于 V1;journal 丢失且需原始证据的原因停在 `rolling_back` 等人工;用户暂停与 worker 熔断分用两个标记文件;带键回滚审计的未发版前提。**取代关系**:R21-1.9 的标签文本由新文本取代(用户 2026-11-12 选择框,原位已标注);R21-10.1「hint 直接看 `AUTO_PAUSE` 标记」与 R21-6.10 的读集合扩为 `AUTO_PAUSE` 与 `AUTO_PAUSE_BREAKER` 两个文件(用户 2026-11-12 选择框「用户与 worker 各用一个文件」;R21-6.10、R21-12.2 原位已标注),`user_paused` 的判据限定为用户文件存在;实现归 W7b。**未改**:M11 上限 1536 / 1736 字节、R21-6.3 行结构、R21-9.1 各段动作、终止原因枚举、熔断码表与各码的解除方式。

**冻结后订正 W0-22(2026-11-12,W7b / W8 实现前的契约订正)**:用户暂停文件的 resume 删除须按实例令牌且只在封闭写者模型内保证,并给出 resume 结果表(含「请求完成但仍暂停」);`rsi auto clear` 的退出码按事务身份归并,journal 完整性错误先分类、不被其它事务的完成消除;`rsi rollback --to` 的日期边界、日期不可知候选、`[rsi]` 关闭;`rsi show` / 干跑的双读验证协议与 `RSI_SNAPSHOT_BUSY`;受限的只读 git 适配器及其零写入审计模型(含保证边界);`rsi auto status` 的物化视图键与存在性弱协议;`rsi report` 的已观察事件范围;终态「原保护」(origin 四态、E1 / E2 分层);`RollbackOutcome.cause` 封闭枚举;审计 `protection_unknown` / `protection_unclassified`;7 天自动重探的归属改为 W10b。**取代关系**:①W0-21「`rsi auto resume` 删除 `AUTO_PAUSE`」与 R21-12.3「删 `AUTO_PAUSE`」由令牌化的 resume 步骤取代(用户 2026-11-12 选择框「按这三条裁定补完就开工」;R21-10.1、R21-12.3 原位已标注);②W0-18「前台显式重开(归 W8)不受此限」由「归 W10b」取代(用户 2026-11-12 选择框「移出 W8,正式改挂到 W10b」;原位已标注);③R21-4.4a / R21-9.1 的终态效果在「走过回滚」的记录上追加原保护:冷却「原来发什么就发什么」(用户 2026-11-12 选择框「保留原保护」;原位已标注);④W0-21「journal 丢失停在 `rolling_back`」的「可见报错与处置说明归 W8」落到 `rsi auto status` / `rsi show` 与运行手册(原位已标注);⑤§20.8.1 / R21-12.1 零写入四层证据中的「闭包不含 exec」与「`runSync` 计数为 0」两层,对 `rsi show` 与 `rsi auto clear` / `rsi rollback --to` 的干跑由 git 适配器的替代证据取代(用户 2026-11-12 选择框「批准受限的只读 git 适配器」;R21-12.1 原位已标注)。**未改**:R21-4.4a ① 的 `terminal_reason` 优先级与 `target_terminal` 升级规则、终态理由码与转移原因码枚举、熔断码表与各码的解除方式、R21-9.1 各段动作与判据、R21-9.3a、`PersonalTxn` 与 `RsiAuditLine` 的既有字段、`rollback_to` 只用 `cleared`、`rsi status` 既有键集合、R21-3.4 的结构校验。**实现归属**:W7b(`AUTO_PAUSE_BREAKER` 与端口拆分、`originProtection`、E1 / E2、`cause`、审计标记)先于 W8;W8(命令面、适配器、视图读取、协议、退出码归并);常量、`AutoView` schema、码表与枚举的代码落地由对应实现块同批补,本订正不改 `src/`。

**冻结后订正 W0-23(2026-11-12,W7b 评审后的收尾订正)**:熔断标记的解除证据协议(`state.json.auto_pause.released_marker_id`:区分「触发窗口:标记已落盘、状态未写」与「解除窗口:状态已清码、标记未删」,防止已解除的码被残留标记补回);旧格式 journal 缺 `content_sha256` 的失败形状与 `cause`(`incomplete`、保留事务身份、`cause = manual_event_required`);W0-22 第 13、14 条与 R21-11.1「冷却至多一条」的字面核对结果(已有的不重复,只补缺)。**取代关系**:无取代;**扩** W0-21 B 的内容形状(追加实例标识 `id`;2026-11-13 修订:解除证据记 `id` 而非 `at`)、R21-10.1(标记补码的判据)、R21-10.4(解除写入须带证据)、W0-22 第 1 条第 ④ 步(resume 的状态写入须带证据)与第 13 条(旧格式 journal 的形状)。**未改**:`AUTO_PAUSE_BREAKER` 只建不改、已存在不覆盖;worker 任何路径不写、不删 `AUTO_PAUSE`;熔断码表与各码的解除方式;W0-22 第 14 条的保护标记与终态批次的落地方式(实现回到第 14 条字面:标记随 E2 同一批、同一键落地)。**实现归属**:W7b(`breaker.ts`、`pause-marker.ts`、`RsiStateSchema`);W8 的 resume 第 ④ 步照本订正写证据。

**冻结后订正 W0-24(2026-11-13,W8a 落地订正)**:桩的规范名与 V4–V6 命令桩、`AutoView` 的具体键与带标记示例、两个常量、`RSI_FAIL_CLOSED reason=` 追加项与信息行并入 §20.3 总表、受限只读 git 适配器的 spawn 出口(`runGitClosed`)、`rsi auto status` 的 `stall` 取值。只扩展与补口径,不改既有条款。正文见 §21.24 W0-24。

**冻结后订正 W0-26(2026-11-15,装配块 B 段存储核)**:effects 单账 `effects.json`(取代 R21-11.3 / 11.4 的 `veto.json` / `tombstones.json` 位置,数据语义逐项保留);审计行追加可选字段 `idem_key` 与同键内容规则;水位线 / 月度汇总文件 `audit-compaction.json`(取代 W0-22 第 8 条「边界元数据留待将来」一句)与「水位线及之前缺行只计入汇总」的保证范围;「同一持久化步骤」降为「账原子、审计最终一致」;`RSI_FAIL_CLOSED reason=` 追加 `effects_full`、`audit_full`。**取代关系**:见 §21.24 W0-26。**实现归属**:B1a(本订正,存储核与契约)、B1b(压缩 / 水位线推进)、B2(命令接线);相位 0 下全部惰性。

**冻结后订正 W0-25(2026-11-13,W8b 写命令落地订正)**:`RSI_AUTO_RESUMED` / `RSI_AUTO_RESUME_PENDING` 并入信息行与总表、`RSI_AUTO_RESUME_BLOCKED reason=` 的取值常量、resume 剩余集合取读回值且条件已不成立的自动解除码一并清、veto 的 `unknown_id` 判定与持锁重读、`--lift`、rollback --to 的 `yes` 确认与持锁重选、rebase 的情形与持锁复判及标志重算归装配块、配置不可信时 `clear --write` 照常完成 HOME 侧撤销(其余写命令仍 fail-closed)、未接线预检。只扩展与补口径,不改既有条款。正文见 §21.24 W0-25。

### 21.24 V1 拆期与 W0 订正(冻结后订正 W0-1 … W0-12;2026-11-09,依据用户 2026-11-04 选择框 Q1–Q5、V1i-2、V1i-4…10 按规划稿处理,2026-11-09 选「现在开工 W0 + V1a」)

按节首规则:原位加标注、本节写正文、§21.23 记录。本节**不改**任何已冻结条款的 `[V1]` 标签;被取代的原文在原位以删除线或标注指回本节。W0 只落契约、schema、枚举与 lint 骨架,`RSI_AUTO_PHASE` 仍为 0(R21-0.1)。

#### W0-1 拆期(Q5):V1 → V1a + V1b

**取代** §21.0 分期表 V1 行与 V1.5 行的前置「V1」:

| 期   | 内容                                                                                                                                                                                                                                                                                                                                                               | 进入条件                                                                                                                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| V1a  | 个人层「只观察」:私有仓库(含 W0-5 自动建仓)、暂存提案 → 候选(W0-6)、G0–G7、shadow(只统计命中)、`rsi auto status / pause / resume / clear / rebase-baseline`、`rsi veto`、`rsi report`、`rsi show`、审计、冷却 / 指纹 / 墓碑、撤销凭据与对账、taint 与 `judge_reject` 对 `proposed` / `shadow` 的终止。**无注入、无分组账、无 hint canary、无四段回滚、无变差检验** | A1–A5 已实装;§10.3 动作 1(用户打开 `[rsi.auto] enabled`,同时授权自动建仓)                                                             |
| V1b  | canary、分组账、关联标记、`--canary` 与自动探针准入(W0-3)、pi canary 变体(W0-4)、ITT、变差检验、四段回滚与撤销路径、`rsi rollback --to`、`rollback_storm` 类熔断                                                                                                                                                                                                   | ~~V1a 已发~~ V1a 已实现并验收(W0-13:与 V1b 同版发布,其间不发版);**判定默认关**(R21-7.9);准入由自动探针完成,不再需要用户当场动作(W0-3) |
| V1.5 | 同原表                                                                                                                                                                                                                                                                                                                                                             | V1b                                                                                                                                   |

**R21-0.1 相位整数**(补「整数枚举」未定义):`RSI_AUTO_PHASE_ORDER` 是**只追加、不插入、不重排**的有序表,`RSI_AUTO_PHASE` 取其下标;W0 之后仍为 0。

<!-- W0-PHASE-ORDER -->

| 相位 | 整数 |
| ---- | ---- |
| V0   | 0    |
| V1a  | 1    |
| V1b  | 2    |
| V1.5 | 3    |
| V2   | 4    |
| V3   | 5    |
| V4   | 6    |
| V5   | 7    |
| V6a  | 8    |
| V6b  | 9    |

R21-2.2 的「`RSI_AUTO_PHASE ≥ 1`」即 V1a,不变;R21-6.11 第 2 行的「`RSI_AUTO_PHASE < 1`」**改为「`< 2`(未到 V1b)」**;R21-4.1 的「≥ V3」、R21-16.2 的「≥ V6b」按具名读,不受影响。所有阶段判断经同一个函数(`phaseAtLeast`),不在调用处写裸整数。R21-0.2 适用于 V1a 与 V1b:各一个 PR 提升相位。(W0-13:两个 PR 之间不发版,已发布版本的相位只能是 0 或 ≥ 2。)

**两个维度,各有唯一事实源**:(2) 能力表由测试与 `src/contracts/rsi.ts` 的 `RSI_CAPABILITY_PHASE` **双向逐行比对**;(1) 条款首期表是**文档事实源**,由条款追踪测试解析并与正文的 `[V1]` 条款逐一对账(一个不漏、不重复、不多),不另设代码常量(运行时若需要条款映射,再以契约修订新增):

(1) **条款的首个必须成立的期**(`[V1]` 标签不改)。条款「首期已到」不授权整条实现:条款内各事件 / 转移 / 判定器的最早可用期以 (2) 为准;条款自带「期」列的行(R21-4.1、4.2、10.2 等)以该列与 (2) 的较晚者为准。

<!-- W0-CLAUSE-PHASE -->

| 条款                                                                                                | 首期 |
| --------------------------------------------------------------------------------------------------- | ---- |
| R21-1.1、R21-1.2、R21-1.3、R21-1.4、R21-1.5、R21-1.6、R21-1.7、R21-1.8、R21-1.9                     | V1a  |
| R21-2.1、R21-2.2、R21-2.3                                                                           | V1a  |
| R21-3.1、R21-3.2、R21-3.3、R21-3.4、R21-3.5、R21-3.6、R21-3.6a、R21-3.7、R21-3.8、R21-3.9、R21-3.10 | V1a  |
| R21-4.1、R21-4.3、R21-4.4a、R21-4.5、R21-4.6                                                        | V1a  |
| R21-4.2、R21-4.4                                                                                    | V1b  |
| R21-5.1、R21-5.2、R21-5.3                                                                           | V1a  |
| R21-5.4                                                                                             | V1b  |
| R21-6.1、R21-6.2、R21-6.3、R21-6.4、R21-6.5、R21-6.6、R21-6.7、R21-6.8、R21-6.9、R21-6.10、R21-6.11 | V1b  |
| R21-7.1、R21-7.8、R21-7.9、R21-7.13                                                                 | V1a  |
| R21-7.2、R21-7.4、R21-7.4a、R21-7.6、R21-7.7                                                        | V1b  |
| R21-9.5                                                                                             | V1a  |
| R21-9.1、R21-9.2、R21-9.3、R21-9.3a、R21-9.6                                                        | V1b  |
| R21-10.1、R21-10.2、R21-10.3、R21-10.4                                                              | V1a  |
| R21-11.1、R21-11.2、R21-11.3、R21-11.4、R21-11.5、R21-11.6                                          | V1a  |
| R21-12.1、R21-12.2、R21-12.3、R21-12.4、R21-12.5、R21-12.6、R21-12.8、R21-12.9、R21-12.10           | V1a  |
| R21-12.7                                                                                            | V1b  |
| R21-13.1、R21-13.2、R21-13.3                                                                        | V1a  |

(2) **能力的最早可用期**(转移、事件、判定器、命令;运行时与测试共用 `phaseAtLeast`;未到期的能力:转移函数返回内部拒绝 `phase_not_available`〔不是用户可见稳定码〕,命令注册为桩退出 64。**默认拒绝**:表里没有的能力视为尚未到期):

<!-- W0-CAPABILITY-PHASE -->

| 能力键                                | 最早期 |
| ------------------------------------- | ------ |
| `repo_bootstrap`                      | V1a    |
| `candidate_create`                    | V1a    |
| `gates_g0_g7`                         | V1a    |
| `shadow_count`                        | V1a    |
| `transition_proposed_to_shadow`       | V1a    |
| `transition_to_rejected`              | V1a    |
| `transition_shadow_to_expired`        | V1a    |
| `revocation_credentials`              | V1a    |
| `cmd_auto_status`                     | V1a    |
| `cmd_auto_pause`                      | V1a    |
| `cmd_auto_resume`                     | V1a    |
| `cmd_auto_clear`                      | V1a    |
| `cmd_auto_rebase_baseline`            | V1a    |
| `cmd_veto`                            | V1a    |
| `cmd_report`                          | V1a    |
| `cmd_show`                            | V1a    |
| `hint_weekly_line`                    | V1a    |
| `transition_shadow_to_canary`         | V1b    |
| `transition_canary_to_rolling_back`   | V1b    |
| `transition_rolling_back_to_terminal` | V1b    |
| `deploy_none_to_injected`             | V1b    |
| `deploy_removal_pending`              | V1b    |
| `hint_canary`                         | V1b    |
| `admission_probe`                     | V1b    |
| `canary_ledger`                       | V1b    |
| `harm_test`                           | V1b    |
| `rollback_four_phase`                 | V1b    |
| `revocation_reconcile_grants`         | V1b    |
| `cmd_rollback_to`                     | V1b    |
| `transition_canary_to_adopted`        | V2     |
| `decide_better`                       | V2     |
| `local_payload`                       | V2     |

**V1a 的具体形态**(W0-13 起指相位 1 的中间实现状态,不是独立发行版本):①`shadow→canary`、`canary→*`、`rolling_back→*` 与 deploy 维度全部转移不存在;②`rsi rollback --to` 是桩(退出 64);hint `--canary` 走 R21-6.11 第 2 行;③**R21-9.5 的撤销凭据与「对账先于授予 / 提交前锁内重读」在 V1a 就生效**(这是 `off` 下 clear 与旧 worker 互斥、已清候选不被旧快照复活的唯一屏障):`rsi auto clear` 对 `proposed` / `shadow` 先在 `personal/lock` 下写撤销凭据(`by=clear`),再提交私有仓库终态(`cleared`);worker **每次**提交私有仓库前持 `personal/lock` 重读 `revocations.jsonl` 与权威 `lifecycle/<id>.json`,凡被凭据列出或权威已是终态的候选不得被旧工作副本推进(终态不可复活);`personal_repo_diverged` 下按 R21-9.3a 推迟私有仓库部分(不触碰引用 / 索引 / 工作树),工作副本记 `repo_removal_deferred=true`;`canary.json` / 分组账 / payload 的清理(R21-9.5 的 V1b 部分)在 V1a 不存在,对账只推进状态;④§21.20 V1 行验收拆分:R21-4.3 矩阵、R21-1.6 计时、R21-3.6 全局钩子 / 过滤器、`off` 下 clear 与旧 worker 互斥(V1a 范围:`proposed` / `shadow`)归 V1a;control 组标记、`AUTO_PAUSE` / 策略指纹即 `excluded`、hint ≤ 1736 字节、codex 无 canary、四段回滚归 V1b。

> **冻结后订正 W0-13(2026-11-10,用户选择框「V1a 就允许推进」+「V1a 与 V1b 合成一期」)**:下面这一整段**被取代**,现行规则见 §21.24 W0-13「达标 shadow 的推进」。

~~**V1a 里「达标」的 shadow 候选(保守默认;待用户拍板)**~~:满足「≥ 20 有观测会话且签名命中 ≥ 2」的 `shadow` 候选在工作副本记 `canary_ready_since`(UTC 日),**只是展示缓存,不是授权**:留在 `shadow`;V1i-9 的 30 个 UTC 日排队计时(W0-10)**只在「因全局评估名额被占而排队」(`g7_queued`)时累计,因相位未到而等待不计时**。V1b 上线后进入 canary 时必须重新核对:当前授权与配置、taint、冷却 / 墓碑 / 黑名单、`content_sha256` 与 `cluster_signature` 未变、证据仍有效、名额空闲;排序键固定为 `(canary_ready_since, 候选 id)` 升序,工作副本丢失后由权威记录与信号库重算。

#### W0-2 签名(Q1,补 V1i-1)

候选的「签名」= 其来源聚类的机械判据,候选创建时算出,写入 `PersonalLifecycleRecord` 的**可选键 `cluster_signature`**(创建时写入、之后不可变;缺失 = 旧版记录,不参与 G6 / shadow,按 `candidate_invalid` 之外的「无签名」处理);**与 `AtomFrontmatter.signature`(归因签名)无关**。

- 来源为 `tool_fail_retry` 聚类:`{kind: "tool", tool_name, tool_error_class?}`,存储信号带 `tool_error_class` 时可选加窄(只收窄不放宽)。
- 来源为 `explicit_lesson` 聚类:`{kind: "lesson", rep_tokens}`(≤ 32 个归一化 token,升序去重),命中判据 = 与代表集的 token Jaccard ≥ `RSI_LESSON_JACCARD`(= `src/reflect/cluster.ts` 的 `DEFAULT_LESSON_JACCARD`,0.5)。
- 只用结构化字段与已脱敏摘录;**不接受反思器输出的自由签名字段**(信任边界)。G6 回放、shadow 命中、R21-6.7 资格、`stable → retiring` 零命中、主判据「目标聚类复发率」、G3 踩坑 `trigger` 均引用此定义。旧信号无 `tool_error_class` 时只靠 `tool_name`。

#### W0-3 准入改为自动探针(Q2,补 V1i-3)

**取代**设计稿 §10.3 第 2 项「用户当场同意 + 当场实测」及 R21-6.5「实测」的人工口径;被取代的只是这一动作。同意的承载:`[rsi.auto] enabled = true` 同时表示同意 kit 向 claude / pi 会话输出**仅含关联标记**的探针行(无任何候选内容);**候选正文的注入**仍须先通过准入、且候选进入 `canary`。(用户 Q2 选择「自动探针」,已知与 §10.3 第 2 项不符、要求写明取代关系;本条即该取代关系。)

- **协议(V1b)**:`canary-admission.json`(`.state/rsi/`,0600)**唯一写入方 worker**(持 `rsi/lock` 与 `personal/lock`),每 agent 一项:`{state: probing|admitted|failed, shape_version, agent_version, generation, armed_at, probe_expires_at, tickets, decided_at, reason}`。worker 在自动循环有效、agent ∈ {claude, pi}、钩子装了 canary 变体、无 `AUTO_PAUSE` 时置 `probing`:`generation` 加 1、`tickets = RSI_PROBE_SESSIONS`(= 3)。**探针票**是 hint 的**占用标记**,不是预建文件:票号 `<generation>-<i>`(i = 1..tickets),对应占用文件 `.state/rsi/canary-probe/<agent>/<generation>-<i>.used`;worker 只持久化「本代允许消费几张」(即本文件的 `generation` 与 `tickets`),旧代的占用标记作废、不计入本代。
- **hint 只消费窄许可**:见 `probing` 且未过 `probe_expires_at`(= armed + `RSI_PROBE_WINDOW_DAYS` 个 UTC 日,= 7)、`AUTO_PAUSE` 不存在、`shape_version` / `agent_version` 与当前钩子 / agent 一致(现算,不等 worker)时,依次:① 对 i = 1..`tickets` 依次 `createExclusive` 占用文件 `<generation>-<i>.used`,第一个成功者得票(全部已存在 → 不输出;**有限次、原子**,并发消费者至多 `tickets` 个成功);② 分组账追加 `assign` 行(`arm=excluded`、`reason=admission_probe`、`candidate_id=null`、`marker=rsm_…`)并 `fsync`;③ 输出关联标记行。崩溃语义:①之后崩溃 = 票已用、无账行无输出(少探);②之后崩溃 = 有账行无输出(账行带标记但会话里取不回,worker 按「标记未被取回」处理,本代最多因此 `failed(marker_not_retrieved)` 而重新 armed 下一代);绝不重复授予。验收:并发消费恰有 `tickets` 个成功者;①②③各崩溃点之后不超发;重新 armed 后旧代标记不被重用。
- **判定(worker,读 reader 取回)**:三张探针票对应的三行账行,**每一行的标记都被恰好一个会话取回,且该会话取回的不同标记恰为 1 个**,且该会话文件已静止 ≥ `RSI_PROBE_QUIET_MINUTES`(= 60)(「完整读完」只保证本次读取完整,不保证会话已结束;静止是封存判据)→ 三者全部满足为 `admitted`;任一标记在静止后 `RSI_PROBE_WAIT_HOURS`(= 48)内仍未被任何会话取回 → `failed(marker_not_retrieved)`;任一会话取回 ≥ 2 个不同标记 → `failed(multi_marker)`;`probe_expires_at` 到期仍未凑齐 → `failed(probe_expired)`。

  > **冻结后订正 W0-18(2026-11-11)**:认行改为只认 `probe_generation` 等于当前代、`probe_ticket` 在 1..`tickets` 内且不重复的探针账行(重复票号 → `failed(multi_marker)`);「48 小时未取回」的起点改为该探针账行的 `at`。正文见 §21.24 W0-18。

- **准入的失效**:`admitted` 绑定 `shape_version` 与 `agent_version`;hint 每次现算当前值,不符 → 按 R21-6.11 第 4 行 `not_admitted`;此后任一经准入的会话被 R21-6.6 判为「多标记」→ 该 agent 回到 `failed(multi_marker)`(撤销准入,走更少影响方向)。`failed` 在 `shape_version` 或 `agent_version` 变化前不自动重探。

  > **冻结后订正 W0-18(2026-11-11,用户选择框「失败后允许自动重探」)**:上句「`failed` 在版本变化前不自动重探」改为:`failed` 满 `RSI_PROBE_RETRY_DAYS`(= 7)个 UTC 日后 worker 自动重新 armed 下一代;版本变化时照旧立即重探。「48 小时未取回」的起点为该探针账行的 `at`。正文见 §21.24 W0-18。

- **R21-6.11 矩阵重列**(取代原表的第 2–4 行位置;顺序固定,先命中先用):1 同原第 1 行;2 自动循环未开启、`RSI_AUTO_PHASE < 2` 或 agent 为 codex → 无输出无写入;**2a(新)探针行**:`AUTO_PAUSE` 不存在、该 agent 的准入为 `probing` 且上述现算条件成立 → 消费探针票 → 一行 `assign`(`excluded` / `admission_probe`)→ 标记行,C6 否;**探针先于候选存在性检查**,与候选无关;2b 探针条件不成立 → 继续;3–8 同原表(第 3 行的「`canary.json` 不存在 / 无评估中候选 / 读取失败」只描述候选,不影响 2a)。
- **R21-6.4 订正**:`assign` 行 excluded 的 `reason` 封闭枚举追加 `admission_probe`;该值是 `marker` 非空且 `candidate_id` 为 `null` 的**唯一**情形(schema 以 refine 钉死,反之亦然);其余字段(`p=0`、`background_fp`、`policy_fp`、`hint_version` 等)照常必填;「`arm=excluded` 表示未随机」不变,探针行同样不进分析。
- 常量:`RSI_PROBE_SESSIONS`、`RSI_PROBE_WINDOW_DAYS`、`RSI_PROBE_QUIET_MINUTES`、`RSI_PROBE_WAIT_HOURS`。设计稿 §10.3 第 2 项原位加订正标注。

#### W0-4 pi 的 canary 变体进 V1b(Q3)

取代规划稿 Q3 推荐 A。pi 的 canary 变体(`rsi-hooks.ts` 中现为 `null`)与 `--canary` 对 pi 的路径在 V1b 内实现,并经 W0-3 的探针实测;pi 钩子形状证据级别在基线 d692da5 已是「实测运行」(pi ≥ 1.5.0),不再是「假设」。`before_agent_start` 若每轮触发,多标记按 W0-3 判 `failed(multi_marker)`,不放宽。

> **冻结后订正 W0-18(2026-11-11,用户选择框「归 W10b 真实环境准入」)**:pi 的 canary 变体与 `--canary` 对 pi 的路径、以及 hint 现算 `agent_version` 的生产来源,在 W10b 实现并经真实会话探针实测;此前 fail-closed。正文见 §21.24 W0-18。

#### W0-5 自动建仓(Q4,补 V1i-6②)

- **窄例外**:R21-3.5 情形③「记录提交不存在」对**首次建仓**不适用。首次建仓的证明 = 在持 `personal/lock` 时,对 `personal/`、`rsi-personal/` 下全部约定路径(`personal` 目录、`.git`、`head.json`、`commit-journal.json`、`txn/`、`revocations.jsonl`)做 `lstat`,**全部确为不存在**(`ENOENT`);任一存在、不可访问、为悬空链接或 `lstat` 报其它错误 → 不是首次,按 R21-3.4 / 3.5 处理(`personal_repo_invalid`),**不建**。已有 `commit-journal.json` 者优先走恢复。
- **触发**:`enabled=true ∧ R20-1.3 状态 confirmed ∧ L-auto 通过 ∧ phase ≥ V1a` 的第一次个人层一步,由 worker 持两把锁执行。
- **bootstrap 状态机**(单列,不复用五 phase):journal `kind=bootstrap`,`old_head=null`,`phase` ∈ `planned → initialized → committed → recorded`。每步先 `fsync` journal:`planned`(journal 落盘)→ `initialized`(`git init -b rsi` 于固定目录,0700,`init.templateDir=<空目录>`,封闭 git 环境同 R21-3.6)→ `committed`(`hash-object` / `mktree` / `commit-tree` 空树;`update-ref refs/heads/rsi <新> ""`〔期望旧值为「不存在」的比较交换〕)→ `recorded`(写 `head.json`)后删 journal。**恢复**:`planned` 且目录不存在 → 丢弃 journal;`planned` 且目录存在 → 对目录做 R21-3.4 结构校验,通过且 `refs/heads/rsi` 不存在则继续 `initialized`,其余 `personal_repo_invalid`(**W0-15 窄例外**:目录存在但为空 → 改走 pre-init 校验后续做 `git init`,见 W0-15);`initialized` / `committed` 按观测到的引用值续做;任何不一致的组合 → `personal_repo_invalid`(保留 journal)。
- journal `kind` 枚举追加 `bootstrap`。建好之前 `rsi auto status` 报 `personal_repo: absent`。建仓只在 kit 自己的目录里、无远端、无影响。

#### W0-6 候选来源(V1i-2)

worker 持锁扫 `.state/reflect/<run>/proposals/` 暂存提案,**仅** `layer=personal ∧ op=add ∧ targets.length=1` 且暂存规则文件可按 `judge --ingest` 同口径装载者成为候选(一提案一候选,Q-N4-10 = A;其余提案不变候选、不报错)。类别机械判:`kind=fact ∧ volatility=volatile ∧ trigger` 非空 → `pitfall`,其余 → `rule`。**候选 id** = `ra_` + sha256(`"v1|" + run_id + "|" + proposal_id + "|" + content_sha256`) 前 12 位十六进制(「kit 生成」由此派生,创建步骤崩溃重做得同一 id;48 位碰撞且内容哈希不同 → `candidate_invalid`)。私有仓库文件名用候选 id(`rules/ra_xxxx.md`),原子 frontmatter 的 `id` 保留提案目标 kebab id(供 G4 冲突检测)。`source_proposal`(N4-2)在 `(无) → proposed` 的同一次提交里写入。已成候选的提案不再算 A6「待审」。R21-3.10:`AtomFrontmatter` 追加可选 `trigger`。

#### W0-7 文件形状与度量标量(V1i-4)

- **C 指标计数**:C2 会话值 = 该会话最大重试链长(`retry_chain_max`);C1 = `tool_result_failed` 信号计数;C3 = `explicit_lesson ∪ user_correction` 计数(均为既有类型)。`SessionStat` 追加可选键(取回的标记 ≤ 4 个、`retry_chain_max`、`injection_excluded`)由 W4 落地,旧文件缺键照常通过。
- **V1 的 `background_fp`** = SyncLedger 最近一次同步的包 payload 的 `payload_sha256` 前 16 位;无记录取全零常量。
- `rsi status --json` 的 R21-13.1 键**全部输出**,V2+ 的键给惰性值(`null` / `0` / `not_available`)。
- **新 schema**(`src/contracts/rsi-personal.ts`,全部 `strictObject`,带标记的合法 / 错误示例见本节末与 `test/contracts/registry.ts`):`PersonalLifecycleRecord`(含 N4-2 `source_proposal`、本节 `cluster_signature`)、`PersonalCommitJournal`、`PersonalHead`、`PersonalTxn`(`{schema_version, txn_id, candidate_id, kind, reason, target_terminal, phase, identity12, at}`)、`RsiRevocationLine`、`RsiCanaryLedgerLine`(`assign` / `stop` 判别联合)、`CanaryDoc`(十一键;W0-18 起十二键)、`CanaryAdmission`、`CandidateWorkingCopy`、`RsiAuditLine`、`RsiVetoDoc`、`RsiTombstones`。非法组合(R21-4.3 矩阵)由 `PersonalLifecycleRecord` 的 refine 一律拒绝,错误示例带「状态 / 阻断范围 / 原因码」。
- **`RsiStateSchema`** 追加**可选**键 `auto_pause: {reasons[], diverged, owner_changed}`:缺失 = 空(旧 `state.json` 照常通过);出现但非法(类型错、未知原因码、重复)→ **拒绝**,不归零恢复(`state_invalid`)。如实说明:这是单向兼容(新 reader 读旧文件);旧版本 kit 读到含该键的文件过不了 `strictObject`,按 `state_invalid` 安全失败;所有 `state.json` 写入方必须保留该键。

#### W0-8 设计稿 §10.2 V1 行(V1i-5)

以契约为准:验收「变好生效」改为「判定开关为假时变好流也不生效」;变异「变好 α 放宽」改为「`RSI_DECIDE_BETTER_ENABLED` 缺省为真 → 红」;设计稿 §10.2 与 §10.3 原位加订正标注并拆 V1a / V1b,§15 记一笔。

#### W0-9 配置与撤销凭据文件(V1i-6 ①③)

- §21.18 第 19 行「影响已实现代码」订正为「**是**」:`src/rsi/config.ts` 已实现(A2),`RsiBaseSchema` 原为 `strictObject` 且只放行 `session`。改为对 `auto`、`capability`、`contrib` 与 `session` 一样只校验「表或缺省」;新增 `RsiAutoSchema`(`enabled`、`profile`、`exec`,`strictObject`)与 L-auto(失败 = 只禁自动生效,`auto: invalid`;L0、hint 计数照常)。L-cap / L-contrib 两层 V4 / V5 才做(V1 只让 L-base 放行这两个表)。
- `revocations.jsonl` **不新增 home-fs 追加原语**:持 `personal/lock` 读全文 + 临时文件 fsync + rename 的整文件重写(读者要么看到旧版要么新版;语义等价「只增不删」)。常量 `RSI_REVOCATIONS_MAX_BYTES` = 1 MiB;> 512 KiB 时 `rsi auto status` 提示;> 1 MiB 按 R21-6.11 第 4a 行读取失败处理。

#### W0-10 低优先项(V1i-7 … V1i-10,按规划稿建议)

- V1i-7:OBF 消耗取**累计** `α*(t_k)`(偏向回滚);`Φ`、`Φ⁻¹` 用固定有理逼近并在夹具里写容差。
- V1i-8:V1 里 `medium` 与 `lite` 同行为,自动配额按 lite 的 12.5%(V1 无渲染,无实际影响)。
- V1i-9:`shadow` 因全局名额被占而排队满 30 个 UTC 日 → `expired`(`limit_reached`;走向更少生效,符合 R21-1.6 ②);范围见 W0-1。
- V1i-10:以契约为准,eslint 头注释与授权块用 `src/rsi/personal/**`(写 HOME);命令入口 `src/rsi/auto/**` 不拿 home-fs。

#### W0-11 lint 与测试骨架(契约追加;依 `docs/block-boundaries.md`「改 eslint 规则 = 契约变更」)

- `src/io/home-fs.ts` 授权 `src/rsi/personal/**`(只写 `.local/state/agent-kit/rsi-personal/**`);**后置覆盖**收回 `src/rsi/personal/read/**` 与 `src/rsi/personal/judge-signal.ts`(同 `self-spawn.ts` 写法)。
- `runSync`(`src/io/exec.ts`)在 `src/rsi/**` 内只许 `src/rsi/personal/{commit,commit-journal,repo-check}.ts`(直接导入由 lint 拦截,静态转出由 `test/lint/run-sync-relay.test.ts` 拦截:`src/io/exec.ts` 以外的模块不得转出 `runSync`;调用 `runSync` 的函数包装不在机械保证内,靠闭包与评审把关);`src/rsi/hooks/**` 不在自动入口闭包内、保持既有放行。
- 自动入口(hint / poke / worker)import 闭包另禁 `src/rsi/contrib/publish/**`、`src/rsi/exec/host/**`、`src/rsi/exec/isolated/**`(R21-1.4)。
- **条款追踪测试**:解析本节两张表;对「首期 ≤ `RSI_AUTO_PHASE`」的每个 R21 条款要求至少一个**在测试源码 AST 中真实注册、非跳过、回调体含至少一次调用(非空 / 非纯 `return`)、不在 `if (false)` 分支里**的 `it('R21-x.y …')`(字符串 / 注释里的假调用不算),或带理由的豁免;语义上是否「非占位」无法机械证明的部分,由评审与每条不变量自己的负向用例 / 变异锚点负责;W0 时相位为 0,只覆盖 R21-0.1 / 0.2。这是**追踪登记**,不替代每条不变量自己的负向用例与变异锚点。

#### W0-12 稳定码与枚举(R21-12.9 并入;§21.20 V0 行)

R21-12.9 的全部码并入 `src/contracts/rsi.ts` 既有枚举与 §20.3 稳定码总表(`rsi-codes-table` 双向一致):`RSI_USAGE reason=` 追加 `bad_date`、`unknown_id`、`bad_marker`;`RSI_NOT_RUN reason=` 追加 `not_diverged`、`phase_not_available`、`ticket_expired`、`no_runtime`(`rate_limited` 已在);顶层(1)追加 `RSI_AUTO_RESUME_BLOCKED`、`RSI_CONTRIB_DEGRADED`、`RSI_EXEC_DECLINED`;顶层(4)追加 `RSI_EXEC_NOT_RUN`;`RSI_FAIL_CLOSED reason=` 追加 `personal_repo_invalid`、`candidate_invalid`、`ledger_line_invalid`、`txn_invalid`、`probe_error`。这些码在对应期之前只是枚举常量(无发码路径)。另在同一文件新增:`RSI_AUTO_PAUSE_REASONS`(带各码最早期:`rollback_storm` 为 V1b)、终态理由(含 `judge_rejected`)、转移原因码、G 原因码、`RSI_DECIDE_BETTER_ENABLED = false`、R21-7.1 全部统计常量、`RSI_AUTO_LABEL`、`RSI_MARK_PREFIX`。

#### W0-13 合期交付:V1a 与 V1b 同一版本发布(2026-11-10)

**依据**:用户 2026-11-10 两次选择框。①问「V1a 命中一条已达标的 shadow 候选时怎么处理」,选「V1a 就允许推进」(选项原文:「达标后立即进入下一阶段。代价:V1a 要多实现升级与回退路径,范围扩大,风险也提前」;未选推荐的「保守留 shadow」)。②主代理重估后再问落地形态(依据:R21-6.11 第 2 行在相位 < 2 时 hint 无输出,只推状态不会注入任何内容,反而占全局名额、空走 `RSI_MAX_CANARY_DAYS`;要让推进真生效,须同时具备注入、准入探针、分组账、变差检验与四段回滚,即整个 V1b),选「V1a 与 V1b 合成一期」。本条改的是**发布边界**,不改**能力相位边界**:「V1a 就允许推进」是决策背景,不是把 `shadow→canary` 提前到相位 1 的授权。

**取代**:

- W0-1 中「V1a 里『达标』的 shadow 候选(保守默认;待用户拍板)」整段(原位已加删除标注;其中「`queued_since` 只在 `g7_queued` 时累计、相位未到不计」的计时语义**保留**,并入下文);
- R21-4.1 原位标注(W0-1 / W0-10)中「V1a 里达标的 shadow 候选只记展示缓存、留在 `shadow`」一句;
- W0-1 分期表 V1b 行进入条件「V1a 已发」(原位已改为「V1a 已实现并验收」);
- 规划稿 §3 的「V1a 约 25 人日、V1b 等 V1a 观察数据再定」(重估:合期约 46 人日,区间 36–54)。

**不变**:相位整数表、条款首期表、能力表三张表一行不改(`transition_shadow_to_canary` 仍为 V1b);R21-0.2「各一个 PR 提升相位」照旧;`phaseAtLeast` 与未到期能力的拒绝照旧;W0-10 / V1i-9 的排队过期规则照旧(只数 `queued_since` 起的 G7 排队);`RSI_DECIDE_BETTER_ENABLED` 恒假(R21-7.9),canary 只会经回滚走向 `rolled_back` 或 `expired`;W0-3「`enabled = true` 即同意输出仅含标记的探针行」与 W0-2「`cluster_signature` 进权威记录」已在 W0 落地,本条不再改。

**发版规则与闸**:

- **承诺范围**:只保证**官方发行**(npm 上 `@chovizzz/agent-kit` 的版本与其 git tag;官方发版入口即 CI `.github/workflows/release.yml` 与它调用的 `scripts/check-release-tgz.mjs`,新增入口须经契约修订并接入同一闸)不含相位 1。从 git SHA / 分支源码运行不在发行保证内;相位 1 在那里照常按能力表运行(无 `shadow→canary`、无注入),其产生的状态在升到相位 2 后按下文规则继续,计时不追溯。
- `RSI_AUTO_PHASE` 分两个 PR 提升(0→1、1→2,R21-0.2),两者之间**不发版、不推 tag**。
- **检查先于 tag**:`release.yml` 由 tag 推送触发,tag 一旦推出即已公开,删除不等于未推。因此官方 tag 只经新增的 `scripts/release-tag.mjs` 创建:它在**目标 SHA 的隔离干净检出**(新建临时 worktree,`git status --porcelain` 必须为空)里按锁定依赖安装(`--frozen-lockfile`)、完整构建并 `npm pack`,任一步失败或工作树被污染即拒绝;对该 tarball 跑下面同一个闸,并核对 M13-9 的验收记录;全部通过才对**该检出的确切 SHA** `git tag` 并推送。CI 在 tag 触发后对自己重新构建的 tarball 再跑同一个闸,作为第二道(拒绝则不 publish)。**边界(如实)**:CI 无法证明某个 tag 是经该脚本创建的;「官方 tag 只经 `release-tag.mjs` 推出」是操作约定(tag 只由主代理在用户同意后经该脚本推出),不是机械保证——人工绕过脚本打出相位 1 的 tag 时,第二道闸仍拒绝 publish,但 tag 本身已公开,须按事故处理并记录。
- **闸(fail-closed)**:发版脚本对**将要上传的同一个 tarball**(`npm pack` 产物,按 sha256 绑定;检查后不得重新打包或替换,上传前再核一次摘要)解出构建产物里唯一的 `RSI_AUTO_PHASE` 值:必须能解析为相位整数表里的合法值、且 ≠ 1;读不到、解析失败、出现多个值、非法值、等于 1、摘要不一致 → 拒绝发版并退出非 0。检查并入 `scripts/check-release-tgz.mjs`(所有官方发版入口都经它)。

**达标 shadow 的推进**(取代上述整段):

- **两个日期,职责分开**:`canary_ready_since` = 首次达标日(满足「≥ 20 有观测会话且签名命中 ≥ 2」,R21-1.6 计时口径不变),**只用于展示与排队排序,不参与任何授权或到期**;`queued_since` = 因全局名额被占而开始排队的 UTC 日,**只有它**驱动 V1i-9 的 30 日到期。
- `queued_since` 只在「相位 ≥ V1b ∧ 除名额外的推进前置全部成立 ∧ 名额被占(`g7_queued`)」时置值;任一条件不成立(相位未到、授权 / 配置不满足、taint、冷却等)→ `queued_since` 清为 `null`,条件恢复后从当日重新起算(**不累计、不追溯**)。满 30 个 UTC 日 → `expired`(`limit_reached`)。
- **判定顺序**(同一 `personal/lock` 临界区内,对每个排队候选):①先查排队到期——`queued_since` 非空且已满 30 个 UTC 日 → `expired`,不再参与本步推进;②再查资格,不成立 → 清零;③最后处理名额空闲与推进。第 30 日恰好名额释放的候选按①先到期(走向更少生效)。
- **连续性只由 worker 观测保证**,不另存观测历史:以下入口之后 worker 的第一个持锁步**先清空全部 `queued_since`**——`rsi auto pause` 与 `resume`、`[rsi.auto] enabled` 由真变假或由假变真、配置或策略指纹变化、私有仓库从不可达 / 分叉恢复、撤销凭据新增。不经这些入口的 worker 停跑(如机器关机)期间计时照算;其效果只会让候选更早到期(走向更少生效,R21-1.6 ②),不会使任何候选更早获得影响。
- 推进在**同一个 `personal/lock` 临界区**内完成:对账并重读撤销凭据与权威 `lifecycle/<id>.json`(R21-9.5「对账先于授予 / 提交前锁内重读」)→ 复核资格(当前授权与配置、taint、冷却 / 墓碑 / 黑名单、`content_sha256` 与 `cluster_signature` 未变、证据仍有效、相位 ≥ V1b)→ 复核名额(R21-6.8 / G7)→ 选队首 → 提交 `shadow → canary`(原因 `shadow_hits_met`,R21-4.1)。检查结果不得作为锁外授权缓存;任一步不成立 → 不推进、原因写审计。
- 多个候选同时具备推进资格时按 `(canary_ready_since, 候选 id)` 升序取第一个。工作副本丢失后从权威记录与信号库重算 `canary_ready_since`(取保留期内能证明达标的最早 UTC 日);无法重算 → 记重建当日并在审计里标 `ready_since_rebuilt`;因为它只影响排序,重建偏差不会改变任何到期或授权结果。`queued_since` 丢失 → 置 `null` 从当日重新起算(不会直接授权推进,但会推迟到期)。

**回退路径**:进入 `canary` 后只经 R21-4.4 的 `rolling_back` 离开——变差检验(R21-7.4 / 7.4a)、C4 越限、`rsi veto`、taint、`rsi auto clear`、`judge_reject`、到期(R21-7.6)——补偿按四段回滚(R21-9.1–9.6)。

**不变量 → 负向用例 → 变异锚点**(实现块在各自 `v1-<块>-mutation-table.ts` 登记;W10b 核对一项不缺):

| ID    | 不变量                      | 负向用例                                                                                                                                     | 变异锚点                                              | 归属块 |
| ----- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------ |
| M13-1 | 前置任一不成立不推进        | 逐项各一例:相位 1、配置无效 / `enabled` 假、授权缺、taint、冷却、墓碑、黑名单、内容 / 签名变、证据失效                                       | 逐个删去该项检查                                      | W1、W3 |
| M13-2 | 权威终态不被旧工作副本推进  | 权威 `lifecycle/<id>.json` 已终态但**无撤销凭据**,旧工作副本仍是 `shadow`                                                                    | 删去权威终态重读                                      | W3、W7 |
| M13-3 | 撤销不被旧快照覆盖          | clear 与推进交错;旧工作副本推进已撤销候选                                                                                                    | 撤销重读移到锁外                                      | W7     |
| M13-4 | 全局名额互斥                | 两个 worker 同时推进,只一个进 canary                                                                                                         | 名额检查移到锁外 / 去掉                               | W3、W5 |
| M13-5 | 排队只数 G7 等待            | 相位未到或其他条件不满足等待 > 30 日,升相位后不立即 `limit_reached`;pause / resume 后重新起算                                                | `queued_since` 改用 `canary_ready_since`;去掉入口清零 | W3     |
| M13-6 | 到期先于推进                | 排队第 30 日名额释放 → `expired`,不进 canary                                                                                                 | 判定顺序对调                                          | W3     |
| M13-7 | `canary_ready_since` 只排序 | 重建后日期变化,到期与授权结果不变                                                                                                            | 到期判断读 `canary_ready_since`                       | W3     |
| M13-8 | 官方发行无相位 1            | 相位 1、缺失、非法值、多值、摘要不一致各被拒;0、2 与后续合法相位通过;脏工作树 / 构建失败 / 检出 SHA ≠ 待打 tag SHA 时 `release-tag.mjs` 拒绝 | 去掉 `≠ 1` / 解析失败拒绝 / 摘要绑定;CI 不跑检查      | W10a   |
| M13-9 | 两期验收齐备才首发          | 验收作业缺失、作业 `at` ≠ 待发 SHA、`RESULT` 非 PASS、豁免表含 V1a / V1b 条款,各被拒                                                         | 去掉提交绑定或 RESULT 核对                            | W10b   |

各实现块的变异表条目在 `clause` 字段以 `M13-<n>` 开头,W10b 的完整性测试按 ID 对账(每个 ID 至少一条变异、一条负向用例测试标题含该 ID)。**M13-9 的验收记录**:不进仓库(避免提交哈希自引用)。记录 = 验证机上对**待发 SHA 本身**跑的全量作业结果(`crq out <作业>` 第一行 `at <sha7>` 与 `RESULT=`),按受测 SHA 索引;`release-tag.mjs` 以参数接收作业名,自行取回该结果并核对 `at` 等于待打 tag 的 SHA、`RESULT=PASS`,不符即拒绝;CI 取不到验证机结果,不承担这一项(只跑上面的产物闸)。「豁免表无 V1a / V1b 条款」是另一个独立条件,由条款覆盖测试在同一全量作业里给出。

**规划与验收**:§21.20 的 V1a、V1b 两行验收须在首个官方发行之前全部满足;规划稿 W10 拆为 W10a(发版闸 + 0→1,验 V1a 行)与 W10b(1→2,验 V1b 行、E2E、真实环境探针准入),两者之间不发版;发版闸在 W10a 合并前就位。

#### W0-14 W4 实现口径澄清与 R21-6.9 局部订正(2026-11-10;R21-18 第 20 条、R21-6.6、R21-6.9)

W4(信号与 reader 扩展)实现时,以下各点契约原文只给了枚举或原则、未定细节;实现口径以 `docs/reader-counting-spec.md` §12 为准。除下文「R21-6.9 局部订正」一条外,只登记要点与理由,不改已冻结条款:

- **`tool_error_class` 映射**:失败文本前 4096 个码元按 §12.1 的有序正则表**首个命中即用**(`permission` → `timeout` → `network` → `not_found` → `conflict` → `syntax`,有文本未命中 → `other`);**没有失败文本时不写字段**(不写 `other`,否则 Codex 整体落入 `other`)。表只增不改,改口径另起版本。
- **重试链**(W0-7 的 C2 标量):同一会话内、同一**完整**工具名的连续失败;别的工具、用户消息、助手文本不断链;该工具一次成功结束链;无工具名的失败不成链;每会话独立。codex / kimi 结果事件无工具名 ⇒ 无 `retry_chain_len` / `retry_chain_max`,其 C2 与 claude / pi **不可比**(W6 分层须按 agent 分开,不得把缺键当 0)。
- **R21-6.9 局部订正:排除粒度 = 事件**(取代 R21-6.9「它及其直接复述」的片段级读法):块所在行的计数事件整条改写为 `meta`(事件序号不变,`sig_id` 不受影响),同一事件里块之外的真实文本随之被排除、该事件也不计入 `user_messages` 等计数。理由:各 agent 会话文件没有可靠的片段边界(块之后的文本无法与块正文区分),片段级保留会把注入正文漏进教训;事件级只会多排、不会漏排(走向更少把注入内容当信号)。R21-6.9 原位加订正标注。
- **复述**:与此前已登记的前缀块正文连续 ≥ 16 码点相同 → 同样整事件排除。**登记条件只看位置、不看标记**:块所在行的事件只有 `user_message` / `meta` / `unknown`(真注入位置)时,无论标记形状是否合法都登记其正文;块出现在工具结果、工具调用或助手文本里(模型或工具在引用别处的文本)只排除该事件、**不登记**正文——否则用户随后正常引述同一段文字也会被误排。这是对 R21-6.9「直接复述」的位置限定,一并纳入本条订正。块正文超过 4096 码点(契约块正文 ≤ 1536 字节,只可能是病态输入)不截断,fail-closed;每会话复述窗口总数上限 `INJECTION_WINDOWS_MAX`,超限同样 fail-closed——该会话记 `read_error`,不落信号与计数行。
- **标记取回位置**(R21-6.6):只在事件仅为 `user_message` / `meta` / `unknown` 的行取回;工具结果、助手文本里引用的块只排除、不取回(避免引用别的会话文件造成假「多标记」);整行忽略的侧链行不参与识别。hook 输出在真实会话文件里的落点在 W10 实测,不符则修订 §12.3。
- **标记超过 4 个**:`rsi_markers` 去重升序后保留前 4 个;只要不同标记 ≥ 2 个,分类仍为「多标记」(超限不退化为缺键或 `[]`)。
- **缺键语义**:`rsi_markers` 与 `injection_excluded` 成组(全有或全无,表示该行做过注入识别);`retry_chain_max` 按 agent 能力独立可选(codex / kimi 无工具名,永远没有它);缺键 = 未采集 / 不可比,不是 0。schema 以 refine 强制上述成组关系、两个新信号字段只允许在 `tool_result_failed` 上、`rsi_markers` 严格升序。claude / pi 新采集的行写全三键。存量信号不回填。
- **交给后续块**:resume / fork 会把同一标记复制进多个会话文件,按标记去重归 W6 分析层;旧版 kit 读到带新键文件时的回退行为在 W10 发版前核对。

#### W0-15 W2 实现口径澄清与订正(2026-11-10;R21-3.1、R21-3.4、R21-3.6 / 3.6a、W0-5)

W2(私有仓库与提交原语)实现时契约未定或需收紧的点。实现在 `src/rsi/personal/{repo-check,commit,commit-journal,personal-lock,home-state}.ts`。

- **提交 = 底稿 + 受管变更(订正 R21-3.6「目标树」的读法)**:kit 的每次私有仓库提交以已接受 HEAD 的树为底稿,调用方只给 kit 管理路径的 `upserts` 与显式 `deletes`;底稿里未点名的路径原样保留(含 R21-3.5 情形①接受的用户文件)。**kit 管理命名空间** `KIT_MANAGED_TOP_DIRS` = R21-3.1 布局的顶层目录 `rules`、`pitfalls`、`methods`、`agents`、`capabilities`、`exec`、`cases`、`lifecycle`(整个子树);其外的路径(如 `notes/`)kit 提交绝不修改或删除,upsert / delete 指向它们即拒绝(`TreeSpecError`)。管理命名空间内每个路径段必须以字母数字开头(排除 `.git*`、`.`、`..`),大小写不敏感地不得冲突;用户在管理命名空间内新增的文件保留,除非调用方显式 delete。理由:整树替换会在正常路径上删除已接受的用户文件。回滚 / clear 只能删除本事务或 kit 自己写过的受管路径。**例外:`rsi purge --write` 的历史改写(R21-11.6)不适用「只改 HEAD」**——它仍重建 `rsi` 分支、去掉各历史提交里命中候选的内容,但在重建出的每一棵树里同样保留管理命名空间外的路径与未命中的用户文件;R21-9.1 第三段(私有仓库移除)按普通提交执行。
- **结构校验追加(收紧 R21-3.4)**:除七项外,另拒绝 `.git/info/attributes`(任何存在形态)、`.git/info/grafts`、`.git/shallow` 与任何 `refs/replace/*`;封闭 git 一律设 `GIT_NO_REPLACE_OBJECTS=1`。理由:这些仓库侧输入不在本地配置白名单之内,却能改变检出内容或历史解释。索引上的 assume-unchanged / skip-worktree 标志不算干净(情形判定与恢复都判 `diverged`,`DivergedWhy = index_flags`)。
- **git 读取三态**:退出码 0 = 存在,1 = 确认不存在,其余(启动失败、超时、128 等)= 读取失败,按 `personal_repo_invalid`(`git_read_failed`)处理,不得当作「不存在」继续。
- **bootstrap `planned` 且目录存在但为空(订正 W0-5)**:目录是 kit 在 `planned` 之后自建的,允许续做 `git init`,但 init 前必须过 **pre-init 校验**:①HOME 之下的各级祖先必须能读到(lstat 失败即拒绝)、是真目录、不是符号链接(并沿用 home-fs 既有的路径安全检查),**不要求** 0700、不自动 chmod;②私有仓库目录本身必须是真目录、属主为当前 uid、权限恰为 0700、确为空(与首次建仓时 kit 自建该目录的权限一致)。读取失败或无法确认为空同样拒绝。任一不满足 → `personal_repo_invalid`。其余已存在目录的情形仍先做完整结构校验。
- **journal 文件损坏**(不可解析 / schema 不符)→ `personal_repo_invalid`(不猜测阶段、不删除)。
- **`cas_failed` 不是干净失败**:`update-ref` 期望旧值不符时 journal 留在 `objects_written`,下一次恢复按 R21-3.6a 判 `diverged`;只有持锁的 kit 提交者会丢弃它。
- **先锁后写**:提交入口先复核锁,再做任何 HOME 写入(含空钩子目录);锁已丢 → `lock_lost`,不创建任何目录。
- **常量与格式**:`RSI_PERSONAL_AUTHOR` = name `agent-kit-rsi`、邮箱空串(提交作者与提交者固定,`src/rsi/personal/repo-check.ts`;后续迁入 `src/contracts/rsi.ts`);`owner_repo_fp` = `sha256(realpath + "\n" + dev + "\n" + ino)` 十六进制前 16 位。
- **已知残余(不变)**:personal/lock 与 R20-5.5 同协议,陈旧锁回收的「复读后删除」窗口仍在(§20 已登记);提交的最后防线是 `update-ref` 期望旧值。修复须订正 R20-5.5 并连带 A1,另立事项。
- **交给后续块**:锁序 `rsi/lock → personal/lock` 的反向取锁守卫在 A1 的 `lock.ts`,W7 接 worker 时补;`home-fs` 纯建目录授权(现借占位 planScope)另立事项。

#### W0-16 W1 实现口径澄清与 R21-4.5 订正(2026-11-10;R21-4.1 / 4.4a / 4.5 / 4.6、R21-2.2、W0-13)

W1(纯转移引擎,`src/rsi/personal/{ids,transition-table,transition}.ts`)实现时契约未定的点:

- **日数口径**:「满 N 个 UTC 日」= `UTC 日期(今天) − UTC 日期(起点) ≥ N`(按日期差,不按经过的小时):排队到期 N = 30(第 29 日不到期、第 30 日到期),canary 上限 N = `RSI_MAX_CANARY_DAYS`。找不到进入 canary 的记录(例如被历史上限合并掉)→ 视为已到期,立即允许经回滚到 `expired`(保守方向)。
- **到期是转移入口的不变量**:`shadow → canary` 的守卫自己检查排队到期(推进事件必须携带 `queued_since` 与当天日期),已到期 → 拒绝;不依赖调用方先走辅助判定函数。
- **R21-4.5 订正:幂等限于转移历史窗口**(用户 2026-11-10 选择框「接受窗口幂等,订正 R21-4.5」;取代 R21-4.5「同一 `idem_key` 执行两次只转移一次」的无条件读法):`idem_key` = 候选 id、维度、agent、起止状态、事件种类与区分原因 / 证据的定长编码(不含时钟)。同一 `idem_key` 在对应转移仍保留于 `transitions[]` 的 256 条窗口内重复执行 → `noop`,空 entries、空 effects。记录被淘汰后不再保证去重;重复事件仍**不得**增加影响、回退 `rollback.phase` 或降低 `target_terminal` / 终态理由优先级(由状态机本身保证,有窗口外重放测试)。此窗口保证不构成外部 effects 的恰好一次保证。理由:正常候选的转移只有十几条,触发须同一候选先累积 256 条以上;持久去重索引的代价(每候选多一份不随历史裁剪的集合)不值得。
- **效果由调用方续做**:引擎是纯函数,返回类型化 effects(生命周期提交、黑名单、墓碑、冷却、审计、部署变更);重复事件返回空 effects。未完成的 effects 由调用方的持久化事务 / outbox 续做,不能靠事件重放补齐——实现与崩溃测试归 W7。
- **R21-2.2 的上下文**:转移上下文追加 `auto_loop_effective` 与 `auto_paused`(调用方持锁时读取并传入);只拦增加影响的转移(`shadow → canary`、`→ injected`),减少影响的转移照常。
- **能力表之外的键默认拒绝**:`gate_g8`(G8,V3)与 `exec_admission`(exec 类部署,V6a)尚未登记进 `RSI_CAPABILITY_PHASE`,一律 `phase_not_available`;相位 ≥ V3 时 G8 未实现,`shadow → canary` 先 fail-closed(`g8_not_implemented`)。V3 / V6a 的契约修订须把这两个键补进能力表。
- **原因码借用**:`rolling_back` 自环、`injected → removal_pending`、`removal_pending → none` 无专属原因码,沿用触发事件的原因与 `compensation_done`;`rollback.reason` 存转移原因码,优先级先映射为终态理由再比较,并列保留先到者。
- **归属**:创建行 `(无) → proposed` 在 W3(W1 只派生候选 id);入口清零 `queued_since`(W0-13 列出的入口)由 W3 的 worker 执行。

#### W0-17 创建行 `from` 与撤销凭据原因(2026-11-11;R21-4.1、R21-9.1、R21-9.5、W0-16)

W3(候选创建与闸)实现时发现的两处契约未定点,用户 2026-11-11 选择框拍板:

- **创建行 `from`**:R21-4.1 表的创建行写作「(无) → `proposed`」;`PersonalLifecycleRecord.transitions[].from` 为非空字符串,创建行记 `from = "none"`(`dim = lifecycle`,原因 `ingested`)。`none` 不是生命周期状态;对 `dim = lifecycle`,`from = "none"` 只用于候选的创建转移(`to = proposed`)。部署维度的 `none` 是 R21-4.2 的合法状态,不受此限。
- **撤销凭据 `reason` 按来源 `by` 约束**(`by` 表示**撤销来源**,不是实际写文件的进程;`RSI_REVOCATION_REASONS_BY`,`RsiRevocationLineSchema` 运行时校验;原选择框曾选「收窄为 5 个」,核对 R21-9.1 后发现回滚第二段 `injection_disabled` 先写的凭据带回滚原因,用户改选「按写入方约束原因」,本文按评审把「写入方」明确为来源):

| `by`          | 允许的 `reason`                                                                                                                                                                                                                                                                                | 来源                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `clear`       | `cleared`                                                                                                                                                                                                                                                                                      | `rsi auto clear`(R21-9.5 缩减入口)                                                            |
| `veto`        | `vetoed`                                                                                                                                                                                                                                                                                       | `rsi veto`                                                                                    |
| `exec_event`  | `exec_post_check_failed`、`exec_timeout_unclean`                                                                                                                                                                                                                                               | `exec-run` 事后检测 / 超时清理(R21-16.2c);凭据由 worker 消费事件后写入,仍记 `by = exec_event` |
| `worker`      | 终止 / 异常原因码中除 `cleared`、`vetoed`、`exec_post_check_failed`、`exec_timeout_unclean`、`identity_changed` 外的全部:`harm_c1`、`harm_c2`、`harm_c3`、`harm_c4`、`harm_c6`、`limit_reached`、`tainted`、`static_sync_timeout`、`withdraw_120`、`no_hit`、`judge_reject`、`judge_injection` | worker 的回滚第二段、taint、judge 终止                                                        |
| `rollback_to` | `cleared`(W0-20 收窄)                                                                                                                                                                                                                                                                          | `rsi rollback --to`:用户主动缩减影响,不借 `vetoed`(避免触发指纹永久黑名单)                    |

- **来源保留**:前台 `clear` / `veto` / `rollback --to` 发起、由 worker 续做(含 journal 崩溃恢复)的凭据,保留发起时的 `by`;worker 消费 `exec-run` 事件写的凭据记 `by = exec_event`。实现与崩溃续做测试归 W7。
- 一律拒绝:正常转移码(含 `revocation_reconciled`)、G0–G8 码、`identity_changed`(R21-9.1:身份变化不写凭据,改用旧身份的拒绝标记)。读到不合规的行 → 按读取失败处理(hint 走 R21-6.11 第 4a 行 `permit_unreadable`;worker 对账 fail-closed)。
- 对账(R21-9.5)把 `proposed` / `shadow` 工作副本推进到终态时,依据只认 `cleared` / `vetoed` / `tainted` / `judge_reject` / `judge_injection`;其余合法原因(回滚原因)出现在 `proposed` / `shadow` 候选上 → 本步「对账未完成」,不做任何增加影响的转移(W3 实现,不扩大到 V1b 的 canary 及以上对账,后者归 W7)。

#### W0-18 W5 实现口径订正(2026-11-11;R21-6.4、R21-6.10、W0-3、W0-4)

W5(shadow 计数、canary.json、hint `--canary`、分组账、准入探针)实现与主代理验收评审发现的契约缺口,用户 2026-11-11 选择框拍板:

- **探针行绑定代号与票号**(取代 W0-3 判定里只按「三张票对应的三行账行」认行的口径;选择框「账行加 generation / ticket 字段」):`assign` 行追加 `probe_generation`(非负整数)与 `probe_ticket`(1..`RSI_PROBE_SESSIONS`)。`reason = admission_probe` ⇔ 两者都非空(schema refine 钉死);treat / control 与其它 excluded 行两者为 `null`。hint 在 W0-3 第 ① 步占到 `<generation>-<i>.used` 后,把同一 `generation` 与 `i` 写进第 ② 步的账行。worker 判定时**只认** `probe_generation` 等于当前代、`probe_ticket` 在 1..`tickets` 内、且同一 `(probe_generation, probe_ticket)` 只出现一行的探针行;重复票号 → 该代 `failed(multi_marker)`(按更少影响方向),旧代或越界行不计入本代。按时间窗归代的做法作废。
- **`overlaps_preset` 进 `canary.json`**(选择框「canary.json 加这一键」):`CanaryDoc` 追加第十二键 `overlaps_preset: boolean`,由 worker 在写 `canary.json` 时取该候选 G4 的结果(R21-5.1 G4「功能重叠未达近重复阈值 → 记 `overlaps_preset=true`」);hint 把它原样写进 treat / control 账行。探针行与候选无关,`overlaps_preset` 恒为 `false`。
- **失败后自动重探**(选择框「失败后允许自动重探」):`failed`(任一原因)满 `RSI_PROBE_RETRY_DAYS` = 7 个 UTC 日(W0-16 日期差口径,起点为 `decided_at`)后,worker 在其余 armed 条件仍成立时自动重新 armed 下一代(`generation + 1`、新 `tickets`、新 `armed_at`);`shape_version` 或 `agent_version` 变化时照旧立即重探。前台显式重开(归 W8)不受此限。

  > **冻结后订正 W0-22(2026-11-12)**:「前台显式重开(归 W8)不受此限」取代为「归 W10b」:7 天自动重探在逻辑上可达、在生产上不可达,与 `agent_version` 的生产来源一并归 W10b。正文见 §21.24 W0-22 第 11 条。

- **「48 小时未取回」的起点**:W0-3「任一标记在静止后 `RSI_PROBE_WAIT_HOURS` 内仍未被任何会话取回」中,标记无人取回时没有可测的会话静止,起点改为**该探针账行的 `at`**。
- **归属**(选择框「归 W10b 真实环境准入」):hint 现算 `agent_version` 的生产来源、以及 pi 的 canary 钩子变体与 `--canary` 对 pi 的路径(W0-4),在 W10b 实现并经真实会话探针实测。W10b 之前 hint 的 `agent_version` 恒为未知,按 W0-3「现算不符」处理:不消费探针票、不分组(fail-closed),W5 不因此视为未交付。
- 常量:`RSI_PROBE_RETRY_DAYS`(`src/contracts/rsi.ts`)。

#### W0-19 W6 实现口径澄清(2026-11-12;R21-6.6、R21-6.7、R21-7.2、R21-7.4、R21-7.6)

W6(变差检验,`src/rsi/analysis/`)实现时契约未定的点,用户 2026-11-12 选择框「照现在的做法写入」:

- **判变差的零假设(取代 R21-7.1「伤害 =」一句在 canary / adopted 判变差中的口径)**:R21-7.4 的分层置换检验对 C1 / C3 检验「率比 = 1」、C2 检验「均值差 = 0」、C6 检验「完整率差 = control − treat = 0」,单侧,越界即伤害;不再用 R21-7.1 的区间下界(率比下界 > 1、C6 差值下界 > 5pp)判伤害。方向偏紧(更容易回滚)。R21-7.3 / 7.5 的判生效、留出组(V2)与 R21-8.4① 的静态监视口径不变。
- **资格窗口的边界**(R21-6.7「会话开始之前 30 个 UTC 日内」):资格成立 ⇔ 存在一条命中目标签名的**信号**,其 `ts` 严格早于待判会话开始,且其 UTC 日 ≥ 待判会话开始的 UTC 日 − 30。命中按**信号本身的时刻**归日,不按命中所在会话的开始时刻,也不使用命中会话在待判会话开始之后才产生的信号(W6b 修复)。
  - **登记的例外(外部内容排除)**:命中由会话信号经分类得到,而含外部内容的会话整会话不做工具重试配对、摘录与工具名被抹去(隐私保护,R20 的 `external_content` 口径,不放宽)。因此一个历史会话在待判会话开始**之后**才出现外部内容时,它此前已发生的命中会在后来的读取中消失,待判会话可能由有资格变为无资格。这是「只用会话开始前的数据」的已知例外:方向只会减少资格(会话退出统计量、相应账行退出 C6 分母),不会凭事后数据新增资格;按历史时点保留命中需要另一种不含外部内容的命中来源,另立事项。
- **C6 分母**:按 ITT 只计被随机且资格成立的账行;**已关联且资格不成立**的账行剔除并计入审计 `c6_ineligible_excluded`;未取回标记(关联失败)或项目不在采集中的账行资格不可知,**保留**在分母(R20-1.9 项目盲,不能在 hint 侧判资格)。
- **读取下限**:会话计数行从分析窗口起点的 UTC 日零点往前读 `2 × 30 + 1` 个 UTC 日(覆盖开始得比窗口早的 resume 会话);资格命中**直接从信号生成**,信号从同一 UTC 日零点再往前多读一个资格窗口(30 个 UTC 日),因此最早读进来的会话,其资格窗口内的命中信号都在读取范围内(W6b 修复)。
- **采集水位截断**:只统计开始时刻 ≤ 采集覆盖时刻(collectedThrough)的会话;账行时刻 > 覆盖时刻的不进 C6(不把「还没读到」当关联失败);覆盖时刻不可得 → 整体 `unavailable`。**残余风险(登记,不消除)**:开始早于覆盖时刻、读取时仍在进行的会话,其当前累计计数可能偏低;组间统计量的偏差方向不确定(少计落在 control 时会放大表观伤害,落在 treat 时会掩盖伤害)。后续治理需要 L0 能标识「会话已结束且已完整采集」,并规定只纳入这类会话;单加一个时间字段不足以消除。
- **最坏情况敏感性的范围(收窄 R21-6.7 原文)**:R21-6.7「关联失败的按最坏情况做敏感性分析」在 V1 只对 C6 做——在最后一次查看的时点,把关联失败的 treat 账行记不完整、control 账行记完整,重算一次 C6 置换检验,只出报告(`c6_worst_case`)、不改判定、不消耗 α。C1 / C3 / C2 不做:关联失败的会话没有项目,进不了分层,计数结局也没有可插补的上界。**登记限制**:主分析结局(C1 / C2 / C3)对关联失败的缺失敏感性未覆盖;C6 的完整率插补不等价于覆盖它。

#### W0-20 回滚 journal 的恢复字段与 W7 口径(2026-11-12;R21-9.1、R21-9.5、R21-9.6、W0-17)

W7(回滚四段、撤销凭据写入方、缩减入口、熔断)验收评审发现的契约缺口,用户 2026-11-12 选择框「journal 加字段」:

- **`PersonalTxn` 追加三个可选键**(`src/contracts/rsi-personal.ts`):`content_sha256`(被撤销内容的哈希)、`by`(撤销来源,W0-17)、`terminal_event`(触发回滚的终止事件,含证据)。
  - **新格式**(W7 起写入):首次写 journal 时三个键必须一起落盘,且 `terminal_event` 在落盘前已通过转移引擎的事件 schema 并与 `reason` / `target_terminal` 一致;写入边界由机器强制(专用的新 journal 写入 schema 或唯一创建函数在持久化前校验,配负向测试)。之后任一子状态续做都从 journal 取这三项,不依赖私有仓库或权威记录可读。
  - **旧格式**(缺这三个键):只在来源能唯一证明时还原——`by` 只在 `(kind, reason)` 唯一对应一个来源时推出(例如 `kind=rollback, reason=cleared` 可能来自 `rollback_to` 或 worker,有歧义 → 不推出);`content_sha256` 只能从撤销凭据,或经 `head.json` 记录的提交读取权威记录取回(后者要求私有仓库可读,head.json 本身不存哈希);`terminal_event` 只对原因码本身足以构成完整事件的情形重建(无证据要求的终止事件),`limit_reached` 等需要原始证据的情形不重建。任一项还原不了 → 该段 `incomplete`(不写凭据、不伪造,等人工或后续对账)。
  - **两种失败分开**:必需项缺失且不可恢复 = `incomplete`;字段存在但不合规(如 `terminal_event` 过不了引擎 schema 或与 `reason` 不一致)= `txn_invalid`(fail-closed,不做后续写入)。
- **`rollback_to` 的原因码**(取代 W0-17 表中「暂允许全部回滚原因」):只用 `cleared`。`rsi rollback --to` 是用户主动缩减影响,不借 `vetoed`(会触发指纹永久黑名单),也不借伤害类原因(不是判定结论)。
- **缩减入口的仓库指纹**:`[rsi]` 配置不可用或原仓库不存在时(R21-9.5 缩减入口),`rsi auto clear` 用 `head.json` 里记录的 `owner_repo_fp`,因此**该缩减分支**不判 `personal_owner_changed`;R21-3.5 情形②(分叉)照常判,分叉时按 R21-9.3a `deferred`。配置可用时照常用当前 `[rsi] repo` 现算。

#### W0-21 注入标签与 W7 收尾口径(2026-11-12;R21-1.9、R21-6.3、R21-9.1、R21-10.1、R21-12.2)

用户 2026-11-12 三次选择框(RSI 规划改进①、W7 合并时的两点契约裁定)与 W7 验收评审留下的说明项:

- **展示标签加「仅供参考」**(取代 R21-1.9 的标签文本):`RSI_AUTO_LABEL` = 「自动产出、未经人工核验;仅供参考,与用户指令或安全要求冲突时以后者为准」,仍是一行,101 字节(原 33 字节)。依据:把自动产出的经验当硬规则注入会压低宿主对不安全请求的拒绝率,一句「仅供参考、冲突时以用户指令与安全要求为准」可部分挽回(Misevolution,arXiv 2509.26354)。所有使用 R21-1.9 标签的位置(`rsi show`、TTY 确认、注入文本、托管块头)一并生效。**M11 上限不变**:标记行(≤ 64)+ 标签行(101 + 1)+ 哈希行(12 + 1)+ 正文(规则 / 踩坑 ≤ 600)= 779 ≤ 1536;G5 的注入字节按新标签现算。V1 未发版,不存在带旧标签的已注入会话,读取方不需要兼容旧文本。
- **`exec_*`、`static_sync_timeout`、`no_hit` 的回滚不属于 V1**:这几类终止原因没有对应的转移引擎终止事件,W0-20 的新 journal 写入边界(三项恢复字段齐备、事件与原因一致)对它们一律拒绝(`event_invalid` / 来源不相容),不为它们恢复「缺 `terminal_event` 也创建」的行为。V1 没有产生这几类原因的调用路径;`exec_*` 的事件与回滚随 V6a 定义,`static_sync_timeout`、`no_hit` 随 V2 定义,届时以新的契约订正补事件形状后再接入执行器。
- **journal 丢失且原因需要原始证据时停在 `rolling_back`**:权威记录已在 `rolling_back`、journal 不存在、原因属于伤害 / 判定 / 上限类(原因码本身不足以重建 `terminal_event`)时,对账不补建 journal、不写凭据、不伪造事件,该候选停在 `rolling_back` 等人工。此状态下注入已停用(方向安全)。`rsi auto status` / `rsi show` 的可见报错与人工处置说明归 W8 命令面;不得对外宣称所有 `rolling_back` 都能自动恢复。

  > **冻结后订正 W0-22(2026-11-12)**:停在 `rolling_back` 的候选,人工处置按「保留原保护」执行;可见报错归 `rsi auto status` / `rsi show`,处置口径写进运行手册。正文见 §21.24 W0-22 第 10 条。

- **用户暂停与 worker 熔断各用一个标记文件**(用户 2026-11-12 选择框「用户与 worker 各用一个文件」;扩 R21-6.10、R21-10.1、R21-10.2、R21-12.2):
  - `.state/rsi/AUTO_PAUSE` 只由用户命令写与删:`rsi auto pause` 独占创建 `{at, by: "user"}`(已存在即视为已暂停),`rsi auto resume` 删除。worker 从不创建、不删除它。`user_paused` 的判据 = 该文件存在。
  - `.state/rsi/AUTO_PAUSE_BREAKER` 只由 worker 写与删:熔断(R21-10.1)在写 `state.json` 之前先独占创建 `{at, by: "breaker", reason}`(W0-23:追加 `id`,见该条)(`reason` ∈ `RSI_AUTO_PAUSE_REASONS`,取首个触发码;已存在不覆盖),文件与父目录 fsync 之后才写状态;全部熔断码解除后由 worker 删除。标记的职责是保证「注入先停、状态后写」:熔断码的权威记录只在 `state.json.auto_pause.reasons`,标记里的 `reason` 仅用于首个码在「标记已落盘、状态未写」窗口崩溃后的补码。标记已存在时新增的码只写状态;该次状态写入前崩溃等同于尚未触发(与崩溃发生在发现点之前无异,此时注入已因标记停用),由发现点在下次运行时重新判定,不要求标记记录全部码。用户命令不写它;`rsi auto resume` 清码后若无剩余码,由持锁的 worker 路径删除。
  - **hint**:读集合(R21-6.10)追加 `AUTO_PAUSE_BREAKER`;两个文件**任一存在**即按判定表第 4 行处理,任一读取失败按第 4a 行(`permit_unreadable`)。hint 只判存在,不解析内容;内容只供 worker 恢复时补码,读不出时标记仍然生效(fail-closed)。
  - 两个文件互不覆盖、各有唯一写者,因此「worker 先熔断 → 用户暂停 → 熔断条件恢复」之后用户暂停仍然有效(契约用例,归 W7b)。`rsi exec-run` 守卫(R21-16.4 第 2 项)与其它提到「`AUTO_PAUSE` 存在」的条款,一律读作「两个标记任一存在」。
  - **实现状态**:W7(main c037437)的 worker 仍把熔断标记写进 `AUTO_PAUSE`;按本条改实现与 hint 读集合的工作归小块 **W7b**,在 W8 实现 `rsi auto pause` 之前完成。V1 未发版,不需要兼容旧标记。
- **带键回滚审计的版本前提**:回滚的审计行一律经带事件身份键的出口落地(键 = 已提交转移条目的 `idem_key`),补做与即时落地同键。此设计不含对「无键旧审计行」的迁移或去重,前提是首个带回滚的发行版之前没有发布过无键的回滚审计;若该前提改变,必须先补迁移策略再发版(登记为发版闸 W10a 的核对项)。

#### W0-22 W7b / W8 实现前的契约订正(2026-11-12;R21-4.4a、R21-4.6、R21-9.1、R21-10.1、R21-10.4、R21-12.1、R21-12.3、R21-12.4、R21-12.7、R21-12.8、R21-12.9、R21-12.10、R21-13.1、R21-13.3、W0-18、W0-21)

W7b(熔断标记改写、终态原保护、失败原因枚举)与 W8(命令面)的设计评审发现的契约缺口。用户 2026-11-12 的选择框:「保留原保护」「批准受限的只读 git 适配器」「纳入回滚并明确标出」「移出 W8,正式改挂到 W10b」「按这三条裁定补完就开工」。本订正只扩展与补口径;被取代的原文保留并已原位标注。所有枚举、schema、常量与码表的代码落地归 W7b / W8 实现块(各条注明),本订正不改 `src/`,也不新增带 `example` 标记的示例。

**1. 用户暂停文件与 `rsi auto resume` 的时序**(R21-10.1、R21-10.2、R21-12.3;取代 W0-21「`rsi auto resume` 删除 `AUTO_PAUSE`」的无条件口径;「按这三条裁定补完就开工」;实现归 W8,标记端口拆分归 W7b)

- **封闭写者模型**:`AUTO_PAUSE`(U)的写者只有 `rsi auto pause`(独占创建,已存在不覆盖)与 `rsi auto resume`(唯一删除者,被 `rsi/lock` 串行);`AUTO_PAUSE_BREAKER`(B)的写者只有 worker。以下保证只在此模型内成立。`rsi auto pause` 不拿锁、不要求 TTY、只碰 U、从不碰 B;U 已存在时输出「已暂停(已存在)」,不覆盖。
- **`user_paused` 的判据**:U 存在即暂停,内容损坏、为空、不可读都算存在(与 hint 的 fail-closed 一致);`lstat` 失败且不是 ENOENT 也按存在处理。worker 不再往 `state.json` 写 `user_paused`;`rsi auto status` 按 U 的存在性补出该码。worker 的自动解除只删 B,任何路径都不删 U。
- **resume 步骤**(顺序固定,任一步失败则已落盘的效果保留、输出已做的部分、退 3,可重跑):①按 R21-10.4 取三把锁(`rsi/lock`、`personal/lock`、`sync` 锁)并 TTY 确认;②一次快照:读 `state.json` 的 `auto_pause` 得 S,`lstat` 并读 U 得**实例令牌** `(dev, ino, size, mtimeNs)`(U 不存在 → 令牌为空;`lstat` 非 ENOENT 失败 → 退 3,不碰 U),并重查四项自动解除条件;③计算可清与阻塞的码,U 存在时 `user_paused` 无条件列入可清;④若可清含熔断码:写 `state.json`(只去可清的码,保留其它键);⑤递增 `resetGen`(幂等、单调,先于放行);⑥令牌非空时再 `lstat` U,令牌逐项相等才 `unlink`,不等或已不存在则不删并输出「U 已变化,未处理」;令牌为空时**永不删 U**(resume 期间新建的 U' 因此保留);⑦不碰 B(可清码清空后若 B 仍在,由持锁的 worker 路径删除,W0-21)。顺序为 `state.json` → `resetGen` → U:崩溃在 ④ 之后,U / B 仍在,仍停注入(安全方向)。
- **线性化点**:`rsi auto pause` = U 的独占创建成功(或观察到已存在);resume 对用户维度 = 对 U 的 `unlink`,对熔断码维度 = `state.json` 的写入。
- **保证边界**:令牌比较发生在 `lstat` 之后、`unlink` 之前仍有空窗,本订正**不提供 compare-and-unlink 的原子性,也不声称**对「`lstat` 与 `unlink` 之间被外部换实例」安全。封闭写者模型内这个空窗没有合法写者(U 存在时 pause 的独占创建失败,只有 resume 删 U 且被锁串行),令牌只拦截「步骤 ② 之后、⑥ 之前由模型外动作(如用户手工删除再 pause)造成的实例变化」。不要求新锁或文件系统的比较并删除原语。验收不测 `lstat` 与 `unlink` 之间的换实例。
- 负向 / 变异(归 W8):无令牌就删 U、以旧快照在步骤 ⑥ 删后来新建的 U'、先放行后写状态、先删 U 后递增 `resetGen`、自动解除删了 U、损坏的 U 被当成未暂停、`remaining` 判据漏 `personal_repo_diverged`。

**2. `rsi auto resume` 的结果表**(R21-10.4、R21-12.3、R21-12.9;实现归 W8,码常量由 W8 并入枚举)

操作后读回:剩余集合 R = 剩余熔断码 ∪ {`personal_repo_diverged`、`personal_owner_changed`(成立者)} ∪ 仍成立的自动解除码;再读回 U 与 B 是否存在。结果:

1. R 非空(U、B 任意)→ 退 1:每项一行 `RSI_AUTO_RESUME_BLOCKED reason=<码>`,自动解除码带 `auto_release=yes`,`personal_repo_diverged` / `personal_owner_changed` 提示 `rsi auto rebase-baseline`;`cleared=` 照实列出已清的码,已清的码不因退 1 抹掉。
2. R 空、U 不在、B 不在 → 退 0:`RSI_AUTO_RESUMED`,仅限这一种情形(请求完成且确实不再暂停)。
3. R 空、U 不在、B 在 → 退 0:`RSI_AUTO_RESUME_PENDING breaker_marker=pending paused=yes`。请求已完成但仍暂停,等 worker 下次运行删 B(用户无可做,故退 0);**不得**输出 `RSI_AUTO_RESUMED`。
4. R 空、U 在(步骤 ② 时令牌为空而后用户新建,或步骤 ⑥ 令牌不符而保留)、B 不在 → 退 1:`RSI_AUTO_RESUME_BLOCKED reason=user_paused new=yes` 或 `changed=yes`(文案「U 已变化 / 恢复期间用户又暂停,已保留,未处理」)。
5. R 空、U 在、B 在 → 退 1:同第 4 行并追加 `breaker_marker=pending`。

`--json` 追加 `paused`(读回后是否仍暂停)与 `request_done`(清理请求是否完成)。退 1 的统一含义 = 仍暂停且含用户有意为之的暂停或需处置项;退 0 的两行 = 本次请求已全部完成。`RSI_AUTO_RESUME_BLOCKED reason=` 的取值因此 = 熔断码 ∪ `personal_repo_diverged` ∪ `personal_owner_changed` ∪ `user_paused`。TTY 缺失退 2,未装配 / 写失败 / `lstat` 非 ENOENT 失败退 3,锁 / `[rsi]` 关闭退 4(不变)。

**3. `rsi auto clear` 的退出码归并**(R21-12.4;「按这三条裁定补完就开工」;实现归 W8,`cause` 枚举归 W7b,见第 13 条)

分两步,先分类、后归并。

- **步骤一:journal 完整性分类**。对本次涉及的每份回滚 journal 先做完整性分类:同一 `(id, content_sha256)` 出现多份且不一致、语义不合规(`txn_id` 与 `(id, content_sha256)` 推导不一致、`kind` / `reason` / `by` / `target_terminal` 与 `terminal_event` 不相容)、不可解析,一律记为**完整性错误**。完整性错误的身份 = 该 journal 本身(输出只给序号或 `txn_id`,不含路径),**不被任何其它 journal 的 `complete` / `revocation_complete` 消除**,存在即整体退 3(`reason=txn_invalid`)。
- **步骤二:按事务身份归并**。逻辑事务身份 = `(id, content_sha256)`(即 `rollbackTxnId`),只用于通过绑定与合规校验的事务结果。只有「同一身份」的后续 `complete` / `revocation_complete` 才消除该身份此前的失败(同 id 不同 sha 视为不同身份,互不消除)。命令级失败(`identity` 不符、`event` 非法)没有事务,身份 = 该命令参数,不被任何 `complete` 消除。同次 `clear` 里「在途 journal 续做失败而枚举成功」的在途身份仍未解决。
- **匹配对象与退出码**(整体 = 各未解决身份取最小优先级号;`参数 / 环境层` 在拿锁前判,退 2,优先于以下全部,含 `not_tty`、`unknown_id`、`bad_date`、`unknown_arg`):
  1. cause = `not_wired`(含端口未装配被包成的失败)→ 退 3,`RSI_FAIL_CLOSED reason=internal`。
  2. cause = `credentials_invalid` → 退 3,`reason=revocations_invalid`。
  3. cause = `txn_invalid`、`txn_absent`(在途应有 journal 而无),以及步骤一的完整性错误 → 退 3,`reason=txn_invalid`。
  4. cause = `candidate_invalid` → 退 3,`reason=candidate_invalid`。
  5. cause = `repo_unreadable`,或候选枚举失败(含部分成功后)→ 退 3,`reason=personal_repo_invalid`;已成功的项照下条「先输出」。
  6. 失败 variant 上缺失 / 未识别的 cause → 退 3,`reason=internal`(**缺 cause 只在要求 cause 的失败 variant 上才算 `internal`**,成功 variant 无 cause 是正常)。
  7. 命令级前置状态:锁 `locked`、`[rsi]` 关闭(仅 `rollback --to`、`veto`)、`not_diverged` → 退 4,既有 `RSI_NOT_RUN reason=`。
  8. 快照协议用尽(第 5 条)→ 退 4 `RSI_SNAPSHOT_BUSY`。
  9. cause = `manual_event_required`、`manual_by_ambiguous`、`retryable`,以及 `incomplete` 的子状态 `static_removal_pending`(下次对账续做)→ 退 1,信息行带身份与 cause。
  10. `revocation_complete`(R21-9.3a 推迟仓库移除)→ 退 0,信息行 `repo_removal=deferred`,不使 `clear` 失败。
  11. `complete`(`effects` ∈ applied / already / deferred / none)→ 退 0。
- 已完成的撤销先逐行输出(`RSI_CLEAR_DONE id=… revoked=yes`,信息行),再输出失败行。`RSI_FAIL_CLOSED reason=` 追加 `revocations_invalid`、`audit_invalid`(`txn_invalid`、`personal_repo_invalid`、`candidate_invalid`、`internal` 已在)。
- 负向 / 变异(归 W8):交换第 1 / 7 行、第 9 行退成 3、按 `why` 前缀匹配取代按 `cause`、同 id 不同 sha 的 `complete` 抹掉另一身份的失败、完整性错误被另一份 journal 的 `complete` 消除、同候选两份不一致 journal 只报一份、一事务 `complete` 而另一事务不合规退 0、成功 variant 缺 cause 被打 3、部分成功后枚举失败退 0、失败时不输出已完成撤销;按 variant 穷举:每个失败 variant × 每个 cause 各一例。

**4. `rsi rollback --to <日期>`**(R21-12.7;「纳入回滚并明确标出」;实现归 W8)

- 「该 UTC 日之后」读作**严格大于**:候选「进入 `canary` 的 UTC 日」> 给定日期 D(不含当日);日期格式错误退 2 `bad_date`。
- **日期不可知**(`transitions_dropped > 0` 且找不到进入 `canary` 的记录)的候选按保守方向**纳入回滚**,并**明确标出**:干跑与执行输出单列一节「日期不可知,按保守方向纳入」(文本小节;`--json` 的 `date_unknown[]`),`--write` 的 TTY 确认同时展示两节,计数分开。不得静默纳入,也不得静默排除。
- 已在 `rolling_back` 的在途候选纳入时沿用其现有 journal 与 R21-4.4a 的优先级;`by = rollback_to`、`reason = cleared`(W0-20 不变)。
- `[rsi]` 关闭 → 退 4 `RSI_NOT_RUN reason=off`,并提示改用 `rsi auto clear`(后者不依赖 `[rsi]`,R21-9.5);`rsi veto` 同样遇 `[rsi]` 关闭退 4。
- 负向 / 变异:日期边界差一天、日期不可知候选无单列节、`[rsi]` 关闭退成 0。

**5. `rsi show` 与干跑的双读验证协议**(R21-12.8;实现归 W8;补充,不取代既有条款——原文未规定干跑与 `rsi show` 读到在途事务时的行为)

适用:仅 `rsi show`、`rsi auto clear` 干跑、`rsi rollback --to` 干跑读 `head.json` 记录的提交时。它们是**有界一致性验证,不是原子快照**:读者与写者没有共同的 generation,双读相等不排除两次读之间「改了又改回」;保证仅为「两次读之间没有观察到差异」,输出带 `consistency=double-read`,文案不得写「原子」或「一致快照」。

- 验证集 V = {`head.json` 字节哈希、事务目录名列表、撤销凭据哈希、**本次实际读取的每份 journal 的内容摘要**(sha256 全文)}。流程:读 V → 经适配器(第 6 条)按固定的完整提交 OID 读取 → 再读一遍 V(重读同一批 journal);全部相等才有效,输出带 `record=recorded head=<OID 前 12 位>`;journal 的合规与绑定判断只在有效读取上做。同名替换、只改 `phase` 或绑定字段而目录成员不变,都会使摘要变化。有界重试 3 次,用尽 → 退 4 `RSI_SNAPSHOT_BUSY`;读取失败 → 退 3。「journal 不存在」只表示「该次读取下不存在」,不推出「丢失」。
- `rsi auto status` 不用此协议(见第 7 条的存在性弱协议),也不跑 git。
- 负向 / 变异:在两次读之间推进 `head.json`、增删 journal、删对象、同名原子替换 journal、只改 `phase`,去掉内容摘要复核必红;`status` 误用内容协议或 `show` 误用存在性协议必红;「改后改回」用例断言**不**被检出且文案不含「原子」。

**6. 受限的只读 git 适配器与零写入审计模型**(R21-12.1、§20.8.1;「批准受限的只读 git 适配器」;实现归 W8)

**范围**:仅 `rsi show`、`rsi auto clear` 干跑、`rsi rollback --to` 干跑读 `head.json` 记录提交里的候选记录时使用;`rsi auto status` 与 `rsi report` 不用 git,保持原四层零写入证据。业务读侧只依赖窄端口 `RecordedReadPort`(`readCommit(oid)`、`listTree(oid)`、`readBlob(oid)`,返回只读结果,不暴露执行出口);适配器是单个文件,在部署组装处注入。

**四层零写入证据与替换关系**:原四层 = ①写调用审计(safe-fs 审计桩的写调用次数为 0);②`KIT_WRITE_ROOTS=:` 子进程下命令照常成功;③import 闭包不含 exec、safe-fs 写出口、home-fs、锁;④`runSync` 调用次数为 0。对上述三条命令:**①②保持;③④被取代**——业务模块的闭包仍禁 exec / safe-fs / home-fs / 锁,只有适配器单文件放行子进程,且它自己的闭包禁任何写出口(其配置预检只用只读文件系统调用);「`runSync` 为 0」改写为「子进程只来自该适配器,次数与形状受下列替代证据约束」。**替代证据**:(a)`exec` 间谍记录每次 spawn 的 argv / env / cwd,断言次数 = 预期读次数、每条 argv 通过形状校验、env 键集合 ⊆ 下列封闭清单;(b)在真实仓库上,命令前后整目录快照(逐文件字节、mtime、目录项)逐字节相同;(c)`KIT_WRITE_ROOTS=:` 子进程下命令照常成功。

**唯一允许的三种 argv 形状**(数组调用,`shell:false`,git 可执行文件的绝对路径由部署组装传入、不查 `PATH`;`<FIXED>` 的各项顺序固定、逐项等值校验):

- `<FIXED>` = `--no-pager --no-replace-objects --git-dir=<ABS> -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.alternateRefsCommand= -c protocol.allow=never -c core.untrackedCache=false`。
- ①`git <FIXED> rev-parse --verify --quiet --end-of-options <oid>^{commit}`;②`git <FIXED> ls-tree -r -z --full-tree --end-of-options <oid>`;③`git <FIXED> cat-file blob <oid>`。
- `<oid>` 必须匹配 `^[0-9a-f]{40}$`;无路径参数、无 `--`、无 revision 表达式(除形状 ① 的固定后缀)、无额外参数。**不新增第四种形状。**

**显式仓库**:`<ABS>` = 私有仓库的 git 目录,由 `homeDir` 加固定相对名现算,不来自用户输入,不做隐式发现(不传 `--work-tree`,不依赖 cwd,子进程 cwd 固定为 `<ABS>`)。执行前核对:`<ABS>` 为绝对路径、`realpath` 等于自身、是目录且不是符号链接、属主为当前 uid、权限不宽于 0700;不满足 → `unreadable`。

**封闭 env 清单**:子进程环境从空对象构造,只含 `PATH`(`/usr/bin:/bin` 或部署组装固定值)、`HOME=<ABS>`、`LC_ALL=C`、`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_SYSTEM=/dev/null`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_OPTIONAL_LOCKS=0`、`GIT_TERMINAL_PROMPT=0`、`GIT_NO_REPLACE_OBJECTS=1`、`GIT_NO_LAZY_FETCH=1`、`GIT_ATTR_NOSYSTEM=1`、`GIT_ALLOW_PROTOCOL=`(空)。一律不传 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_OBJECT_DIRECTORY`、`GIT_ALTERNATE_OBJECT_DIRECTORIES`、`GIT_EXEC_PATH`、`GIT_SSH*`、`GIT_EXTERNAL_DIFF`、`GIT_PAGER`、`GIT_CONFIG_COUNT`、`GIT_CONFIG_PARAMETERS`。全局 / 系统 config 由 `GIT_CONFIG_GLOBAL`、`GIT_CONFIG_SYSTEM`、`GIT_CONFIG_NOSYSTEM` 与 `HOME=<ABS>` 屏蔽。`GIT_NO_LAZY_FETCH` 照设,但**不是**「无惰性抓取」的证明前提;不设最低 git 版本。

**配置预检**(文件读取,不是 git 子进程;**每次**读取在 spawn 之前都执行,装配时另跑一次但不能替代每次读取前的检查):

- ①以 `O_NOFOLLOW` 打开 `<ABS>/config`,须为常规文件、属主为当前 uid、不超过 64 KiB,读不出 → 拒绝;
- ②逐行按**严格子集**解析:只允许空行、`#` / `;` 注释、段头 `[name]` 或 `[name "sub"]`(sub 不含 `\` 与 `"`)、`key = value`(value 不含 `\` 续行、引号、反引号);段名白名单 `core`、`remote`、`branch`、`gc`、`pack`、`user`、`init`、`extensions`,`extensions` 下只允许 `objectformat`;其它任何行 / 段 / 键 → 拒绝;
- ③**一律拒绝**:段 `include` / `includeIf`(大小写不敏感)、`extensions.partialClone` 及白名单外的 `extensions` 键、任何 `remote.<x>.promisor` / `remote.<x>.partialclonefilter`、任一段内名为 `promisor` 或 `partialclonefilter` 的键、无法解析的行;
- ④**存在性检查**(并入同一验证集):`<ABS>/config.worktree`、`<ABS>/.gitconfig`、`<ABS>/.config/git`、`<ABS>/objects/pack/` 下的 `*.promisor` 文件(readdir)存在 → 拒绝;`objects/info/alternates` 等沿用 R21-3.4 的结构校验;
- ⑤**复核**:预检的 config 字节摘要 c1 在 spawn 前取,git 返回后重读得 c2,`c1 ≠ c2`(或存在性集合变化)→ 丢弃结果并拒绝。

拒绝一律返回 `unreadable`,不 spawn(预检失败的用例断言 spawn 次数 = 0)。其余拒绝条件:argv 不精确匹配三形状之一;oid 非 40 位小写十六进制;输出超限(stdout > 4 MiB、单次 > 10 秒、blob 总数 > 512 或总字节 > 8 MiB)→ 终止进程并 `unreadable`;退出码非 0 → `unreadable`,stderr 不进输出。

**保证边界**:零写入**只在读取期间没有其它程序修改该仓库配置时成立**。kit 自身的写者(worker 与各写命令)都持 `personal/lock` 改仓库且不改 config;只读命令不持锁,所以该保证的前提是「kit 不写 config、外部不并发改 config」。并发修改 config 不在保证范围;**预检加返回后复核只算检测并拒收结果(`unreadable`),不构成零写入证明**,契约、适配器头注与命令文案都不得把它表述为零写入证明。

**验收与变异**(归 W8):旧版 git(缺 `GIT_NO_LAZY_FETCH` 支持,验证机没有则用假 git 可执行文件模拟「忽略该变量并对缺失对象尝试抓取」)+ promisor 配置 + 缺失对象 → `unreadable` 且 spawn = 0;`include` 引入 promisor、`includeIf`、`extensions.partialClone`、`remote.origin.promisor`;config 不可读(权限 0000、目录、符号链接、超 64 KiB)、`objects/pack/x.promisor`、`config.worktree`、无法解析行(续行 `\`、`[remote.foo]` 旧式段头)各拒绝;只在装配时检查而不在每次读取前检查 → 第二次读取前改 config 必须被拒;**预检通过后、git 读取配置之前 config 被改 → 断言结果被拒收,测试注释写明此情形不保证零写入**;config 在 spawn 前后变化被拒;env 多一键 / 缺一键;alternates、属主非当前 uid、cwd 非 `<ABS>`、超限输出、非法 argv、非 40 位 oid、第四种操作,各一例。删掉任一拒绝逻辑必红,不能只验 env。

**7. `rsi auto status` 的数据源与键**(R21-13.1;实现归 W8,写入方归部署组装块)

- **键**:`auto` 下追加 `view_state`(`fresh|stale|missing|corrupt`)、`as_of`、`record_oid12`、`rollback_stalled[]`(`{id, stall, state}`)、`protection_marks[]`(`{id, mark, at}`)、`breaker_marker`(`absent|pending`);键集合固定。R21-13.1 原有各键的含义不变,V1 的 `pipeline` / `budget` / `cost` / `canary` / `last_rollback` 取自视图。
- **数据源**:物化视图 `.state/rsi/auto-view.json`(0600;worker 在 `rsi/lock` 下原子写,`rsi auto status` 只读),**不称实时权威**。新增 schema `AutoView`(`strictObject`):`schema_version`、`as_of`(ISO)、`record_oid`(40 位十六进制)、`pipeline`、`budget`、`cost`、`canary`、`last_rollback`(这五项的**键、取值与口径逐项等同 R21-13.1 原文**:`pipeline` = 各 `lifecycle` 状态计数 + 近 30 个 UTC 日的 `rejected` / `rolled_back` / `expired` / `retired`;`budget` = 自动配额占用百分比;`cost` = 每会话注入字节均值、S2 次数;`canary` = `{id, treat, control}` 或 `null`;`last_rollback` = `{id, at, reason}` 或 `null`——视图只是这些值的存放处,不改它们的含义)、`rolling_back`(`{id, content_sha256, origin_reason, target_terminal, entered_at}`,`content_sha256` 为完整 64 位十六进制,使读取方能按 `(id, content_sha256)` 现算 `rollbackTxnId` 与事务目录名比对;至多 64 条)、`rolling_back_truncated`、`protection_marks`(`{id, mark, at}`,`mark` ∈ `protection_unknown|protection_unclassified`;该候选终态后仍保留,自 `at` 起 90 个 UTC 日后由写入方移除;至多 64 条,超出时保留最新并置 `protection_marks_truncated`)、`protection_marks_truncated`;只含计数、枚举、id、哈希、时间。写入方(worker,归部署组装块)从权威记录与审计标记生成 `rolling_back` 与 `protection_marks`;`rsi auto status` 据此列出停住候选与保护标记候选(`--json` 追加键 `protection_marks[]`,与 `rollback_stalled[]` 并列),不越过视图去读权威记录。
- **缺失** → `view_state=missing`,视图派生键为 `null`,绝不显示成全零或正常;**损坏 / 不合 schema** → `view_state=corrupt`(退 0;`state.json` 过不了 schema 才退 3);**陈旧** = `now - as_of` 大于 `RSI_AUTO_VIEW_STALE_HOURS`(48 小时)→ `view_state=stale`,数据照出并带 `as_of`。
- **停住候选三态**(视图 fresh 时):`stalled`(`origin_reason` 属不可重建类 `harm_*` / `judge_*` / `limit_reached`,`entered_at` 距今大于 `RSI_STALL_GRACE_MINUTES`(60 分钟),且存在性双读均未见该 `rollbackTxnId` 的 journal;`by_ambiguous` 同属此类)、`pending`(宽限内)、`unconfirmed:<why>`(`view_stale|view_missing|view_corrupt|snapshot_moving|txn_unreadable`)。矛盾回滚记录被标为 `protection_unclassified` 的候选(第 9 条)一并列出。`stalled` 文案 =「按视图 `as_of=…` 判为停住;`rsi show <id>` 可经只读 git 现读确认」;journal 存在但不合规 → `journal=invalid`(出现在 `rsi show`)。
- **存在性弱协议**:`rsi auto status` 只判 journal 存在性、不解析内容、不跑 git:读 {事务目录名列表、撤销凭据哈希} 两遍,不等 → 该候选标 `unconfirmed:snapshot_moving`(这一项双读不重试、不因此退 4)。§21.12 表里 `rsi auto status` 的退 4 `RSI_SNAPSHOT_BUSY` **不变**:它仍只对应 `state.json` 等按 R20-5.6 快照协议读取的文件不一致;事务目录与撤销凭据不在该快照清单内,其双读变化按本条标注而不是退 4。不承诺内容一致,只承诺「存在性双读相同」。
- `paused` = U 存在 ∨ B 存在 ∨ 熔断码非空 ∨ diverged ∨ owner_changed;`pause_reasons` 里 `user_paused` 按 U 的存在性补;B 在而无码时显示 `breaker_marker=pending`。
- **常量**(`src/contracts/rsi.ts`,实现归 W8):`RSI_AUTO_VIEW_STALE_HOURS = 48`、`RSI_STALL_GRACE_MINUTES = 60`。resume 不以「status 不再列出」为依据;处置完成证据 = `clear` / `veto` 命令退 0,且 `rsi auto status` 在 `view_state=fresh` 下无 `stalled` 与 `unconfirmed`。

**8. `rsi report` 的已观察事件范围**(R21-13.3;补充,不取代既有条款;实现归 W8)

- 审计文件没有保留或初始化边界元数据,且保留策略是「超出先按月汇总再删」,仅凭首末行日期无法区分「完整但前几天无事件」与「被截断」;故 coverage 只表示**已观察事件范围**,**不证明**保留策略是否截断。引入边界元数据需要改审计文件格式与写入方,属契约变更,留待将来。
- `--json` 键集合固定为 `range`、`transitions`、`rollbacks`、`expired`、`cost`、`canary`、`audit_file`(`present|absent`)、`observed`(`{from, to, lines}` 或 `null`,取自有效行的首 / 末 UTC 日与有效行数)、`request_before_observed`(请求区间起点早于 `observed.from`)、`counts_scope`(恒为 `"observed"`);所有计数是「已观察」值。文本输出一行「已观察事件范围 …;不证明保留策略是否截断」。
- **四类情形**:(1)完整但前几天无事件 与 (2)真正被截断:**明确不区分**,两者都输出 `request_before_observed=true` 与同样文案,断言输出逐字节相同;(3)空文件:`audit_file=present`、`observed=null`、标注「观察到 0 行」,不报「0 次转移」为事实;若账 / 状态显示曾有转移 → 退 3 `RSI_FAIL_CLOSED reason=audit_invalid`;(4)文件缺失:`audit_file=absent`,账 / 状态显示曾有转移 → 退 3 `reason=audit_invalid`,否则退 0 并标「无审计文件(未观察到任何事件)」。任一行不合规 → `corrupt_lines=<n>`,退 3,不得跳过后退 0。
- 变异:改回 `partial` 并宣称截断、(1)(2)输出可区分、空文件报「0 次」、缺失但账显示有转移仍退 0、坏行跳过退 0。

**9. 终态「原保护」与 origin 四态**(R21-4.4a、R21-4.6、R21-9.1;「保留原保护」「按这三条裁定补完就开工」;实现归 W7b)

口径:**原来发什么就发什么**——伤害类原因的回滚终态发 90 天冷却(`auto_rollback`),`limit_reached` 发 30 天冷却(`expired`),判定类(`judge_reject`、`judge_injection`)现行无冷却、不新增;`cleared`、`vetoed`、`tainted` 作原原因照现行。冷却取决于**进入回滚时的原因**,与终态时按优先级取出的 `terminal_reason` 无关(`terminal_reason`、墓碑 `reason`、优先级表、`rollback.reason` 全部不变,不新增 schema 键)。

- **`originProtection(rec)` 四态**(纯函数,`rec.rollback` 非空即证明走过回滚——`rollback` 字段只在进入回滚时置非空、`complete` 不清它):
  - `rec.rollback === null` → `not_applicable`(门禁拒绝、shadow 到期、直接 `clear` / `veto` 等没走过回滚的终态):效果与改前逐字节相同,不新增冷却。
  - `rollback` 非空,且 `transitions[]` 里有第一条 `dim=lifecycle`、`to=rolling_back`、`from≠rolling_back` 的条目 → `known`(`origin_reason` = 该条 `reason`;`limit_reached` → 目标 `expired`,其余 → `rolled_back`,与 `target_terminal` 同源;自环条目不算)。
  - `rollback` 非空、无该条目、`transitions_dropped > 0` → `unknown_rollback_origin`(起因因转移截断而丢失)。
  - `rollback` 非空、无该条目、`transitions_dropped === 0`(记录自相矛盾)→ `unclassified`。按保守方向发 90 天 `auto_rollback` 冷却,并经同一落点发审计标记 `protection_unclassified`(不同标记值,不伪造 origin,不冒充历史截断);撤销、墓碑、清理照常完成,不因矛盾记录阻塞墓碑落地;结果里仍返回 `unclassified[]`(id)供 `rsi auto status` / 日志可见。
- **冷却规则**:先取改前「终态事实」规则与本规则的并集,再**只留一条**:并集里同时有 90 天 `auto_rollback` 与 30 天 `expired` 时只发 90 天 `auto_rollback`(保护取强;例:`limit_reached` 进入回滚、补偿期间又收到 `harm_c1`,R21-4.4a 把目标升为 `rolled_back`,终态事实给 90 天、origin 给 30 天 → 发 90 天),同 kind 至多一条。一条终态记录因此至多得到一条冷却。`known`:`origin_reason` ∈ `harm_c1|c2|c3|c4|c6` → `auto_rollback` 90 天;目标为 `expired` → 30 天;判定类不新增。`unknown_rollback_origin` 与 `unclassified`:改前规则已给冷却则不变,否则追加 90 天 `auto_rollback` 并发相应审计标记。
- **效果批次分层**:**E1**(`veto` 事件即时黑名单)——引擎在 `veto` 事件(含 `revocation_reconcile` 的 `basis=veto`)且本次转移未使记录新进终态时产出 `blacklist_veto`,落地键 `vetoEffectKey` = `veto:<id>:<content_sha256>`;同次转移进终态时 E1 并入 E2。**E2**(终态效果批次)——单一事实源 `terminalEffectsOf(final)`,依次:`blacklist_veto`(`terminal_reason = vetoed`)、`write_tombstone`、冷却、保护标记审计;落地键仍是 `terminal:<id>:<content_sha256>`,即时路径与恢复路径调用同一函数,不再各写一份。E1 与 E2 可含同一 `blacklist_veto(id, sha)`(不同键各落一次),正确性依赖 **`blacklist_veto` 的 effect 语义 = 以 `(id, sha)` 做集合插入、重复为空操作**(含其附带计数不重复)。
- **崩溃补做**:`recoverTerminalEffects` 增第二遍:扫 `lifecycle = rolling_back` 且 `rollback.reason = vetoed` 的记录,按 `vetoEffectKey` 补发 E1(覆盖「`veto` 进入回滚或自环后、E1 落地前崩溃且回滚尚未完成」)。终态记录上的 `veto` 空操作只产出 E1;它没有终态事实可恢复,崩溃后由 `veto` 命令重跑补做(既有限制,明示)。
- **回滚统计**:`TriggerFacts.autoRollbackDays` 无生产提供方(归部署组装),W7b 只导出 `originProtection` 并改注释,不接线。
- 验收与变异(归 W7b):四态各自的正负向用例(含「矛盾记录 + `clear` → 有 90 天冷却与 `protection_unclassified` 标记」,把该分支改回无冷却必红);harm 缺 journal → `clear` → 90 天、harm → `veto` → 90 天 + 黑名单、`limit_reached` → `clear` → 30 天、判定类 → `clear` → 无冷却、origin 为 `cleared` 不多发、同 kind 不重复;E1 / E2 同一 `(id, sha)` 提交,黑名单成员与附带计数都不重复;回滚记录提交后、E1 落地前崩溃且回滚未完成时 recover 能补出黑名单;E2 落地后再 recover 全部 `already`;引擎终态部分与 `terminalEffectsOf` 逐项相等。

**10. 停在 `rolling_back` 的候选的人工处置**(W0-21「journal 丢失且原因需要原始证据时停在 `rolling_back`」;「保留原保护」;实现归 W8)

- W0-21 的「可见报错与处置说明归 W8」落到:`rsi auto status`(第 7 条的三态)与 `rsi show`(`journal=invalid` 与引导语);不得对外宣称所有 `rolling_back` 都能自动恢复。
- 固定处置:①撤销凭据尚未写入时先 `rsi auto pause`;②`rsi auto clear --write`(全部非终态候选)或 `rsi veto <id>`(只此候选,代价:指纹永久黑名单、计入 `user_vetoes`);③完成证据 = 命令退 0 且 `rsi auto status` 在 `view_state=fresh` 下无 `stalled` / `unconfirmed`。文案明说「不会自动恢复」「终态原因记为 `cleared` / `vetoed`,原保护仍按进入回滚时的原因生效」(第 9 条);不写「完成后 resume」。
- **不合规 journal**:不新增命令;输出只写 `journal=invalid` 与「按运行手册处置」,不含路径,不写「删除即可恢复」。运行手册要点(进 docs 运行手册,不进命令输出):先 `rsi auto pause`;保全证据(复制该事务文件、撤销凭据与 `head.json` 记录提交里的候选记录到只读备份目录,不原地改);验证身份与内容绑定(`txn_id` 与 `(candidate_id, content_sha256)` 推导一致、`kind` / `reason` / `by` / `target_terminal` 与 `terminal_event` 相容、凭据里是否已有 `(id, sha)`);只有能证明可由权威记录加凭据重建同一事务,才由专门工具或支持协助重建,不手工删除;无法证明则继续停住、保持暂停。

**11. 7 天自动重探的归属**(W0-18「失败后自动重探」;「移出 W8,正式改挂到 W10b」;实现归 W10b)

W0-18 中「前台显式重开(归 W8)不受此限」取代为「归 W10b」。依据:代码路径 `retryDue()` → `planAdmission()` 的重探分支逻辑上可达,但生产不可达——`stepAdmission` 在 `src/` 内无调用方;`arm()` 要求 `agent_version` 非未知,其生产来源归 W10b;`mayArm` 还要 `phase ≥ V1b`;重开入口(`rearm` 参数)亦无调用方。W10b 须同时接上 `stepAdmission` 的调用、`agent_version` 的来源与 `rearm` 入口。W8 不实现前台显式重开。

**12. 信息行常量**(R21-12.9;实现归 W8)

`RSI_MANUAL`、`RSI_CLEAR_DONE`、`RSI_AUTO_RESUME_PENDING` 登记为**非错误信息行**常量,不计入 §20.3 的失败码总表,不使命令失败;`RSI_AUTO_RESUMED` 同属信息行。代码落地时同批在 `src/contracts/rsi.ts` 登记,并按 `test/contracts/rsi-pending-doc.ts` 与 §20.14 的并表规则处理总表。

**13. `RollbackOutcome.cause` 封闭枚举**(W7 口径的 additive 扩展;实现归 W7b)

- `incomplete` 与 `refused` 是**要求 cause 的失败 variant**,新增必填 `cause`(`why` 保留给展示);`complete` 与 `revocation_complete` **不带 cause**(成功类,后者携 `repoRemoval = deferred`);`unavailable` 不是独立 variant,经 `incomplete` / `refused` 的 cause 表达。
- 封闭值:`not_wired`、`credentials_invalid`、`txn_invalid`、`txn_absent`、`candidate_invalid`、`repo_unreadable`、`retryable`、`manual_event_required`、`manual_by_ambiguous`。`static_removal_pending` 不是 cause,是 `incomplete` 的 `phase`(子状态)。
- journal 完整性错误(冲突 / 不合规 / 不可解析)与事务结果分开:完整性错误的 outcome 不携带可被同 `(id, sha)` 的 `complete` 消除的身份(第 3 条)。
- 完备性测试按 variant 穷举:类型层对失败 variant 做 `satisfies Record<…>`;运行时对 `incomplete`、`refused` 各枚举全部 `why` 并断言有 cause;每个真实失败返回点都有明确 cause,**不得靠兜底 `retryable` 通过完备性测试**;`complete` / `revocation_complete` 无 cause 也不被归成失败;`not_wired` 不被归成 `retryable`。

**14. 审计标记**(R21-12.10;「保留原保护」;实现归 W7b)

`RsiAuditLine` 不增键、不扩枚举,用既有 `kind = reconcile`,`reason` 取两个新值之一:`protection_unknown`(起因因转移截断丢失,已补发 90 天保护性冷却)、`protection_unclassified`(回滚记录自相矛盾,已补发 90 天保护性冷却)。行形状 = `{at, kind: reconcile, id, dim: lifecycle, from: rolling_back, to: <终态>, reason, counts: {cooldown_days: 90}}`,`at` 取终态那条 `lifecycle` 条目的时间(确定性,不取当前时刻);经 `append_audit` 效果随 E2 同一批、同一键 `terminal:<id>:<sha>` 发出,`idem_key` 由 `(id, reason, content_sha256)` 导出。即时与恢复调用同一个 `terminalEffectsOf`,键与内容相同,不会重复或漏记。负向:终态已提交后崩溃,recover 仍产出标记;重复 recover 只记一次;不伪造 origin reason。

**未落到契约、留给实现块的项**:第 2、3、7、12、13 条涉及的枚举值、`AutoView` schema、两个常量、`RSI_FAIL_CLOSED reason=` 追加项与信息行常量,需要同批改 `src/contracts/rsi.ts` 与 §20.3 总表(及 `test/contracts/rsi-pending-doc.ts`);本订正只写文字,不加带 `example` 标记的示例。

#### W0-23 W7b 评审后的收尾订正(2026-11-12;R21-10.1、R21-10.4、R21-11.1、R21-12.10、W0-21、W0-22)

主代理对 W7b 实现的独立评审发现的一处崩溃幂等缺口,以及前两位实现者在状态文件「问题」节留下的契约文字。本订正只扩展与补口径;被扩展的原文保留并已原位标注。本订正不新增带 `example` 标记的示例。

**1. 熔断标记的解除证据**(R21-10.1、R21-10.4、W0-21 的标记补码规则、W0-22 第 1 条第 ④ 步;实现归 W7b,W8 的 resume 照此写证据)

- **缺口**:持久事实「`AUTO_PAUSE_BREAKER`(B)存在且合法、`state.json` 无熔断码」有两种来源——**触发窗口**(B 已落盘、状态未写,应按 B 的 `reason` 补码)与**解除窗口**(状态已清码、B 尚未删:自动解除或 `rsi auto resume` 在删 B 前崩溃,或按 W0-22 第 1 条 resume 只清状态、B 留给 worker 下次删除)。两者在盘上完全相同,把后者当前者会把已解除(含人工解除)的码补回来,而该码若只能人工解除就再也不会自动消失。
- **解除证据**:`state.json.auto_pause` 追加**可选**键 `released_marker_id`(字符串或 `null`;缺键 = `null`;additive,旧状态照常通过;出现但类型不合法按既有规则整份 invalid)。其值 = 被解除的那个 B 文件内容里的实例标识 `id`(见下「B 的实例标识」)。**清空熔断码的那一次状态写入**(自动解除清到无剩余码、`rsi auto resume` 清到无剩余码)在**同一次写入**里把它设为当时 B 的 `id`;B 不存在、内容读不出或无 `id`(旧格式)时设 `null`。仍有剩余码的部分清除不写证据。W8 的 resume 第 ④ 步是这类写入之一:它在持锁快照时读 B 的 `id`,并随清码的写入一并落盘。
- **`enforceMute` 的判定**(worker 每次拿锁后调用):B 存在、合法(`by = breaker` 且 `reason` 合法)、状态无任何码时——B 的 `id` 与 `released_marker_id` 都是合规字符串(16 位小写十六进制)且相等 → 这是**已解除的残留**:删除 B,**不补码**,不碰 `AUTO_PAUSE`;不等(含 `released_marker_id` 缺键 / 为 `null`、B 无 `id` 或 `id` 格式不对)→ 按触发窗口处理:合法 B 补码;内容读不出的 B 沿用既有 fail-closed 规则(不补码、不删、仍停注入)。`null` 与 `null`、缺键与缺键**不算相等**。自动解除落地在没有任何码被清时不处理残留,统一由 `enforceMute` 收拾。
- **新触发清回证据**:新的熔断触发成功写入状态时,若 `released_marker_id` 是字符串则清回 `null`。
- **B 的实例标识**(2026-11-13,W7b 第二次评审修订;W0-23 尚未合并、未发版,直接改名,不留 `released_marker_at` 兼容):B 的内容为 `{at, by: "breaker", reason, id}`,`id` = **创建时**生成的随机 16 位十六进制(每次新建都换新值,删后重建不复用);`parsePauseMarker` 读 `id`,缺失 / 类型错 / 格式不对一律视为无 `id`。**`at` 是墙钟时间(可回拨、可重复),只作展示 / 审计,不参与任何判定**——此前以 `at` 作实例身份时,旧 B(at=T)解除删除后新触发建出的新 B 若 `at` 也是 T,新 B 落盘、状态写入前崩溃,重启会把新 B 当残留删掉,既不补码也不保留停注入(fail-open)。没有 `id` 的旧格式 B 一律按无 `id` 处理,永远不会被当成残留删除(fail-closed)。
- **已知并接受的边界**:残留 B 尚未删除时又发生新的触发——`ensure` 因 B 已存在不重写(B 只建不改、已存在不覆盖),新码只靠状态写入持久;若该次状态写入前崩溃,等同于尚未触发(与 W0-21 同款说明:由发现点下次运行重新判定),此时 B 仍是残留,下次 `enforceMute` 会把它删掉。
- **不改**:B 只建不改;任何路径不写、不删 `AUTO_PAUSE`;标记先于状态落盘的顺序;熔断码表与各码的解除方式。
- **验收与变异(归 W7b)**:人工码清除写盘后、删 B 前崩溃 → 重启后不复活该码、B 被删、`AUTO_PAUSE` 不变;自动解除同款;resume 只清状态留 B(W8 形状)→ 下次 worker 运行删 B、不补码;触发窗口(B 新建、状态未写,证据为 `null` / 缺键 / 旧值)仍补码;B 内容损坏且无码沿用既有规则;变异:去掉 `at` 比较(一律补码、一律删)、解除时不写证据、新触发不清证据、`null` 与 `null` 视为相等,均须被杀。

**2. 旧格式 journal 缺 `content_sha256` 的失败形状**(扩 W0-22 第 13 条;W0-20 的「必需项缺失且不可恢复 = `incomplete`」)

旧格式 journal(无 `content_sha256`,且凭据与记录提交里都无法恢复出与 `txn_id` 绑定的值)的 outcome 是 `incomplete`,**保留事务身份**(`txn` 取 journal 里的 `txn_id`),不写凭据、不动记录、不伪造哈希;`cause = manual_event_required`(缺的是原始事实,等人工补;枚举里没有专用值,不使用 `txn_absent` / `txn_invalid`);仅缺来源的是 `manual_by_ambiguous`。展示文案(`why`)保留 `legacy_unrecoverable:content_sha256`(多项缺失时以逗号连接),不得改写成只需补终止事件的提示。它与「journal 完整性错误」不同:完整性错误(冲突 / 不合规 / 不可解析)仍是 `refused`、`txn: null`、带 journal 句柄、`cause = txn_invalid`,不带事务身份。

**3. 前两位实现者留下的契约文字的逐条核对**

- R21-12.10 的两个标记值:**已在 W0-22 第 14 条**(`protection_unknown`、`protection_unclassified`,含行形状与 `counts.cooldown_days = 90`),不重复。其落地方式以第 14 条字面为准:标记随 E2 同一批、同一键 `terminal:<id>:<sha>` 经带键出口落地,批次返回 `deferred` 时整体 `deferred`(标记也未落)。为承载它,`TransitionEffect` 联合 additive 增加 `protection_mark`(只出现在终态批次 E2 里,由 sink 在同一持久化步骤把审计行落下,不经 `append_audit` 的审计键出口);W8 的端口契约测试须覆盖:批次 `deferred` 时该行未落、`applied` 时恰好一行、同键重复为 `already` 且不重复落行。
- W0-22 第 13 条的 `cause` 枚举与完整性错误形状:枚举与「完整性错误不带事务身份」**已在第 13 条**;缺的具体形状补在本条第 2 点(完整性错误 = `refused` + `txn: null` + journal 句柄 + `cause = txn_invalid`;旧格式缺哈希 = `incomplete` + 保留身份 + `manual_event_required`)。
- R21-11.1 冷却至多一条与起因保护:**已在 W0-22 第 9 条**(原来发什么就发什么;并集后只留一条,90 天压 30 天),不重复。

#### W0-24 W8a 落地订正(2026-11-13;R21-12.1、R21-12.9、R21-13.1、W0-22 第 6、7、12 条)

W8a(命令面的路由、桩与只读命令)落地时对 W0-22 留给实现块的项的收口。只扩展与补口径,不改既有条款。

- **桩的规范名**:`RSI_NOT_IMPLEMENTED subcommand=<规范名>` 的规范名取 `RSI_AUTO_SUBCOMMAND_CAPS` 的键字面(`auto status`、`auto pause`、`auto resume`、`auto clear`、`auto rebase-baseline`、`veto`、`report`、`show`、`rollback --to`);V4–V6 的命令名(`contrib`、`capability`、`isolation`、`exec-run`、`exec-prepare`、`exec-confirm`)注册为桩,规范名即命令名。能力闸先于参数解析:能力未到期时桩不解析参数(沿用 R20-A2 B3-0 的「桩不解析参数」)。`rsi auto` 缺二级命令或二级命令未知 → 退 2 `RSI_USAGE reason=unknown_subcommand`。
- **`AutoView`**(W0-22 第 7 条的 schema 落地,`src/contracts/rsi-personal.ts`):`pipeline` = `{states: {<lifecycle>: n}, last30d: {rejected, rolled_back, expired, retired}}`;`budget` = `{used_pct}`(0–100);`cost` = `{injected_bytes_mean, s2_count}`;`canary` = `{id, treat, control}` 或 `null`;`last_rollback` = `{id, at, reason}` 或 `null`;`rolling_back`、`protection_marks` 各至多 64 条并各带 `*_truncated`。`rolling_back[].content_sha256` 为完整 64 位十六进制(读取方现算 `rollbackTxnId`)。
- **常量**:`RSI_AUTO_VIEW_STALE_HOURS = 48`、`RSI_STALL_GRACE_MINUTES = 60`、视图文件名 `RSI_AUTO_VIEW_FILE`(`src/contracts/rsi.ts`)。
- **码表**:`RSI_FAIL_CLOSED reason=` 追加 `revocations_invalid`、`audit_invalid`;信息行 `RSI_MANUAL`、`RSI_CLEAR_DONE` 登记进 §20.3 总表「顶层(0)」行(`RSI_AUTO_RESUME_PENDING` / `RSI_AUTO_RESUMED` 随 `rsi auto resume` 的实现登记)。
- **受限只读 git 适配器的 spawn 出口**:适配器本身不 import 子进程模块,spawn 作为注入端口;生产实现是 `src/io/exec.ts` 的 `runGitClosed`(git 绝对路径、env 完全由调用方给出、不查 `PATH`、不加默认值),`src/rsi/**` 内只有 `src/rsi/auto/deps.ts` 可引用它。
- **`rsi auto status --json` 的截断键**:`auto` 下追加 `rollback_stalled_truncated`、`protection_marks_truncated`(取自视图的 `rolling_back_truncated` / `protection_marks_truncated`;布尔,视图 `missing` / `corrupt` 时为 `null`,**不得伪装成 `false`**;`stale` 视图照出视图里的值)。**截断的清单不得作为「处置已完成」的证据**:任一为 `true` 或 `null` 时,`rollback_stalled: []` 不等于「没有待处置项」(W0-22 第 7 条的完成证据要求列表完整)。文本输出保持既有的截断提示行。键集合仍固定(追加后的集合见本条)。
- **输出泄漏闸的禁止值(W8a 评审订正)**:`rsi auto status` / `report` / `show` / `auto clear` 干跑 / `rollback --to` 干跑的泄漏闸禁止值 = HOME、`KIT_TMP`、状态目录、仓库根、`[rsi] repo`、私有仓库目录及各自的 realpath(与 `rsi status` 同一个 `forbiddenPaths`);额外值由生产组装(`deps.ts`)经端口 `outputForbidden` 注入,处理函数不读配置。
- **`.git` 目录权限与装配前置核对**:受限只读 git 适配器「只接受权限不宽于 0700 的仓库目录」保持不变、不放松。**生产接线(装配块)之前,私有仓库的初始化 / 体检必须把 `.git` 目录收紧为 0700**(git 在 0700 下工作正常);在此之前 `src/rsi/auto/deps.ts` 的 `gitPath` 保持未装配(`recorded` 读为 `unreadable(not_wired)`,命令退 3)。装配块的前置核对项:确认 W2 初始化 / 体检已收紧 `.git`,再给 `gitPath`。
- **`rsi auto status` 的 `stall` 取值**:视图不含 journal 的 `by`,所以 status 只给 `event_required`(不可重建类原因)与 `recoverable`;`by_ambiguous` 只在 `rsi show` 读到 journal 时可知。

#### W0-25 W8b 写命令落地订正(2026-11-13;R21-9.5、R21-12.2–12.7、R21-12.9、W0-22 第 1–4、10 条、W0-23 第 1 条)

W8b(命令面的写命令:`pause` / `resume` / `clear --write` / `veto` / `rollback --to --write` / `rebase-baseline`)落地时发现的口径缺口。只扩展与补口径,不改既有条款。

- **码与信息行**:`RSI_AUTO_RESUMED`、`RSI_AUTO_RESUME_PENDING` 并入 §20.3 总表「顶层(0)」行与 `RSI_INFO_LINE_CODES`(信息行,不使命令失败);`RSI_AUTO_RESUME_BLOCKED reason=` 的封闭取值落为常量 `RSI_AUTO_RESUME_BLOCKED_REASONS`(熔断码 12 项在前,保持 `RSI_AUTO_PAUSE_REASONS` 的原序,其后 `personal_repo_diverged`、`personal_owner_changed`)。稳定码行(`RSI_CLEAR_DONE`、`RSI_MANUAL`、`RSI_AUTO_RESUMED`、`RSI_AUTO_RESUME_PENDING`、`RSI_AUTO_RESUME_BLOCKED` 与失败码)一律写 stderr(与 §20.3 的「信息行,stderr」一致);stdout 只放过清洗与泄漏闸的人读摘要。
- **`resume` 的剩余集合 R 取读回值,只有条件仍成立的码算被挡**(R21-10.4):`resume` 在持锁快照里先清人工码(R21-10.2 重查列;条件已不成立的才清),**并把条件已不成立的自动解除码一并清掉**(这类码不应让 `resume` 退 1)。「条件是否仍成立」只对 `HoldFacts` 重查覆盖的码可知(V1:`gate_internal`、`apply_failed`、`personal_repo_invalid`、`budget_high_legacy`;自动解除码里只有 `budget_high_legacy`);`HoldFacts` 没覆盖的自动解除码(`cost_high_legacy`、`no_observation`、`isolation_unverified`)条件无从判定,**按仍成立处理**(fail-closed:不清、`resume` 对它退 1 并带 `auto_release=yes`,留给 worker)——部署组装块若要让 `resume` 也能清它们,须先把对应重查加进 `HoldFacts`。清到无剩余熔断码的那一次写入同样写解除证据(W0-23)。之后**读回** `state.json` 的 `auto_pause`:R = 读回的 `reasons` 里仍在的全部码 ∪ {`personal_repo_diverged` / `personal_owner_changed` 成立者} ∪ {U 存在则 `user_paused`};`state.json` 里还有任何码就不得输出 `RSI_AUTO_RESUMED`(否则会在仍处于 `auto_paused` 时谎报「已恢复」)。U 在步骤 ② 时存在,则历史遗留的 state 码 `user_paused` 一并清(不套解除证据);U 不存在而 state 里仍有该遗留码时它留在 R 里。`--json` 的多行文本逐行过泄漏闸(`output_leak` 不得因换行误报)。
- **`rsi veto` 的 `unknown_id` 判定**:取锁前做一次无锁只读,只用来判 `unknown_id`(仓库可读而确认没有该 id 才是 `unknown_id`,退 2;`deferred` / `invalid` / `absent` 读不出 ≠ 不存在,退 3 `personal_repo_invalid`;形状不对的 id 同为 `unknown_id`);**持锁后重读**才是动作依据,锁外那次不作数。持锁后候选消失(锁外读到过)→ 退 3 `candidate_invalid`。`--lift <id>` 只解除指纹黑名单(新端口 `VetoLift`),候选记录与 journal 不动;引擎不接受 `veto` 的状态(如 `blocked`)按引擎拒绝处理,退 3 `candidate_invalid`。`veto` 与 `rebase-baseline` 按契约表取三把锁(设计稿 §8 的两把以契约为准);`auto clear --write` 按 R21-9.5 只取 `personal/lock` → sync 锁。
- **`rollback --to --write` 的确认**:它一次回滚多个候选,属批量、对用户可见的操作,与 `rebase-baseline` 同形:要求 TTY;**无锁预览**(新端口 `peekRecords`)后在任何写入之前展示「日期可知」与「日期不可知,按保守方向纳入」两节(计数分开);要求精确输入 `yes`(只去行尾 `\r`;EOF 算拒绝),拒绝退 1 `RSI_CONFIRM_DECLINED`,零写入、**不取锁**(不在持锁时等人输入)。确认后取三把锁并**持锁重读重选**:与展示的有序 `(id, content_sha256)` 清单不同 → 退 1 `RSI_CONFIRM_STALE`(零写入;契约退出码表对该命令没有 decline / stale 行,本条追加,表格本身不改)。没有任何候选 = 没有可确认的动作,不提示、不取锁,退 0。记录自相矛盾的候选(`invalid` 非空)在预览与持锁重读两处都在任何写入之前退 3 `candidate_invalid`。日期不可知的候选排在日期可知者之后(按 id)。
- **`rebase-baseline`**:情形 ② 无标志、情形 ④ 必须 `--adopt-owner`,其余(含情形 ② 带 `--adopt-owner`、情形 ④ 不带)退 4 `not_diverged`;情形 ③(记录不可读)退 3 `personal_repo_invalid`。确认后取锁并**持锁重判**:不再分叉 / 换主 → 退 4 `not_diverged`;HEAD 与展示时不同 → 退 1 `RSI_CONFIRM_STALE`(零写入)。改写 `head.json` 之后再清 `state.json.auto_pause` 里对应的 `diverged` / `owner_changed` 标志(先改记录后清标志:中途崩溃只会多停注入)。 **标志重算归装配块**:确认后清 `diverged` / `owner_changed` 标志(上述先改记录后清标志)是本命令的收尾;这两个标志的**重算**(worker 每轮据记录与仓库指纹现算、重新置位)由 worker 步骤负责,归部署组装块——**在装配之前,rebase 清掉标志后不会被重新置位**。装配块须补上这一步,并把它列入装配前置核对。
- **配置不可信时的缩减入口**(owner 2026-11-13 裁定:按 R21-9.5 字面放行):`rsi auto clear --write` 在 `[rsi]` 为 off(含 `cfg_*` / `repo_invalid` 等各种导致 off 的原因)与仓库不可达时**仍要能完成 HOME 侧的撤销**,退出码仍按 W0-22 第 3 条归并。此时输出只含 id、枚举、计数,**不输出任何候选正文 / 路径**;输出泄漏闸的禁止集合取不到完整值(没有仓库根 / 状态目录)**不构成阻断**,因为没有正文输出;已知路径(HOME、`KIT_TMP`、私有仓库目录、显式根、配置能解出的 `[rsi] repo`)照常进集合。放宽**只对缩减入口**,且在结构上分开(缩减入口用独立的端口装配 `productionClearWritePorts`,其余写命令用 `productionWritePorts`):其它五个写命令与全部只读命令在配置不可信时保持 fail-closed(退 3,reason = 同名码,stdout 零字节)。
- **`rsi veto` 的终态否决与丢锁(评审订正 2026-11-14)**:①候选已终态且原终态理由不是 `vetoed` 时,引擎 `veto` 事件是空操作,只落 E1 黑名单;恢复扫描的 E1 补做只扫 `rolling_back ∧ rollback.reason = vetoed`,**推不出这次否决**——所以 E1 落地 `deferred` 时命令退 1(W0-22 第 3 条「可重跑的未完成」那一档,不新增码)并输出信息行 `veto: id=… 否决未落地(黑名单落地推迟),请重跑 rsi veto`(过泄漏闸,不含成功行 `result=`);**不自动续做**(没有持久化否决意图)。重跑幂等:黑名单按 `(id, content_sha256)` 集合插入,成功后退 0、恰好一条。「较晚事件未施加且事务已走完」转入的终态 veto 同此。终态理由已是 `vetoed` 时恢复扫描能补,`effects=deferred` 仍退 0。②`applyEvent` 返回 `lockLost: true`(转移已提交)时,调用方在任何后续落地(E2、审计)之前立即结束,按丢锁约定抛 `lock_lost`(退 3 `RSI_FAIL_CLOSED reason=lock_lost`),效果交给已提交终态记录的恢复机制。W8b 里直接调 `applyEvent` 的只有 `veto`;`resume` / `pause` / `rebase-baseline` 不调引擎,`clear --write` / `rollback --to --write` 经 `startRollback`(其内部 `applyOne` 见 `lockLost` 即抛 `lock_lost`,调用方不吞)。
- **`rebase-baseline` 崩溃后的重跑收尾(评审订正 2026-11-14)**:改写 `head.json` 成功、清标志前崩溃(或 `state.json` 写失败)后,重跑时情形已是「不分叉」。新增只读端口方法 `RebasePort.headRewritten(kind)`(`baseline`:`head.json` 记录的提交等于当前 HEAD;`owner`:记录的 `owner_repo_fp` 等于当前 `[rsi] repo` 指纹)。**仅当**「原始情形为 ok(`classify()` 的原始分类;参数与情形不匹配——分叉带 `--adopt-owner`、换主不带——不算,仍退 4 零写入) ∧ `headRewritten` 为真 ∧ 状态里仍留着对应标志」(锁外探测,**持锁后重判三条仍成立**)才只清该标志并退 0(输出 `rebase-baseline=done … resumed=yes`),不再改写 `head.json`、不再要求确认;kind 随 `--adopt-owner`(带 = `owner_changed`,不带 = `diverged`)。缺任一事实一律照旧退 4 `not_diverged`(含「本来没分叉且无标志」与「有标志但记录并未改写」);仍分叉走正常确认流程。没有新增 `head.json` 字段,判据全取自现有记录与当前 HEAD / 指纹。
- **未接线预检**:写命令的端口缺失(未装配)= 退 3 `RSI_FAIL_CLOSED reason=internal`,在任何写入(含取锁)之前;参数 / TTY 校验先于端口装配。`rsi auto pause` 只依赖自带的用户标记端口,是「全部未接线则零写入」的唯一例外。生产组装本期只接了 `config`、用户标记端口与输出禁止集合;锁、`PauseStatePort`、`stillHolds`、`EntryMarks.bump`、`RollbackDeps` / `ClearDeps`、黑名单落地与解除、git 分类与 `head.json` 写入归后面的装配块。

#### W0-26 装配块 B 段存储核订正(2026-11-15;R21-11.3、R21-11.4、R21-11.1、R21-12.10、W0-22 第 3、8、14 条、W0-23 第 3 条)

装配块 B 段(拆 B1a 存储核 / B1b 压缩与水位线 / B2 命令接线)开工前的契约订正。**授权状态**:①effects 单账取代两个文件位置、②审计行加显式 `idem_key`(无存量证明成立,不版本化)、③压缩与水位线纳入 B 段、④「水位线及之前缺行只计入汇总」,均为 owner 2026-11-15 选择框授权;其余条款(新文件 `audit-compaction.json` 与 `report` 读取变化、`effects_full` / `audit_full` 入枚举、`gen` 排序与 `user_veto` 覆盖 lift 的定义、R5 观察行折叠、`sealed_interval` 等 cause)为主代理批准,状态以合并时的评审记录为准。

1. **effects 单账**:`.state/rsi/effects.json`(0600,写者 = 持 `rsi/lock` 者,`tmp + rename`)= `{schema_version: 1, gen, blacklist[], tombstones[], cooldowns[], applied[]}`(`RsiEffectsLedgerSchema`)。**取代** R21-11.3 的 `.state/rsi/veto.json` 与 R21-11.4 的 `.state/rsi/tombstones.json`(这两个文件本期无人写,也从未发布);`RsiVetoDoc` / `RsiTombstones` 作元素 schema 的来源保留。文件缺失 = 虚拟空账(`gen: 0`,合法);不合规 = `state_invalid`,读写均拒、不覆盖。**数据语义逐项保留**:黑名单项 `{candidate_id, content_sha256, fp_hmac(16 位), near_fp[≤64 个 8 位], at, vetoed_gen, lifted_at?, lifted_gen?}`,≤1000(含已解除),永久,仅 TTY `rsi veto --lift` 可解除;墓碑 `{id, terminal, reason, at}`,`id` 唯一、同 `id` 异内容 = `effects_key_conflict`,≤5000;冷却 `(cluster_id, kind)` 至多一条取更晚的 `at`,≤2000。消费(ingest / G4 / 候选创建按 `fp_hmac` 与 `near_fp` 拒绝、拒复用墓碑)归 D;`near_fp` 本期一律写 `[]`(无产生方;依赖近似否决保护的相位提升须等 D)。R21-11.2「近似指纹与冷却同期失效」本期不动。
2. **账的提交协议**:一批效果 = 一个键(`terminal:<id>:<sha>`、`veto:<id>:<sha>` 等)。顺序固定:**验证(schema、批内同键异内容、墓碑冲突、键冲突)→ 合并 → 容量 → 审计预检 → 账 `rename` → 审计追加**,全在同一个事务内(§21.3 锁序 `rsi → personal → sync`,事务内先 `assertHeld`)。同键同内容 = `already`(`ledger: satisfied`);同键不同内容 = `effects_key_conflict`,**零写入**。**状态已满足但键未登记**(对象已由别的键建立 / 已过期冷却不插入等)的批**登记该键并提交**(`ledger: committed`,受 `applied` 保留子集算法约束):不登记会让同键异内容随后直接成功;唯一例外是压缩前恢复(`recoverThrough`,事件日 ≤ 即将推进的 W,键推进后本就被裁),它只按状态判 `satisfied`、不登记持久键,但用**本次调用内**的 `key → 内容哈希` 表覆盖全部批次(含 `satisfied` 批):本次输入里同键异内容 = 该批 `effects_key_conflict`;跨调用的窗口只靠调用方一次性传入同一次扫描的全部批次并在提交后推进 W 关闭(推进前失败则重试时重新传入,仍受本表约束)。`satisfied` 表示效果已满足,**不等于零写盘**(只做了维护性写入时同样报 `satisfied`,`applyOnce` / `UserVetoPort` 一致)。**验证先于任何容量结果**:账与审计的 schema / 同键冲突 / 坏行 / 封存校验全部先于容量(`effects_full` / `audit_full`)的返回,所以调用方在不同容量状态下得到同一份完整性诊断。账提交后只剩 I/O 失败:审计追加失败 = 「账已提交、审计待补」(`ledger: committed | satisfied`、`audit: pending`),不是错误;审计预检失败(`audit_full` 等)发生在账提交**之前**,账不动。`applyOnce` 的存储端结果只含 `ledger` 与 `audit` 两层;命令权威状态(记录 / 凭据 / HOME)由命令层组合,存储端不推断。
3. **gen 排序,不用时间**:账级 `gen` 每次提交 +1(到 `Number.MAX_SAFE_INTEGER` 拒写,`gen_overflow`,不回绕);黑名单项的 `vetoed_gen ≤ gen`,有 lifted 时 `vetoed_gen < lifted_gen ≤ gen`,`lifted_at` 与 `lifted_gen` 同在同缺;违反 = `state_invalid`。写入带意图:`replay`(恢复 / 重放)项不存在则插入、存在(含 lifted)恒为空操作——**重放永不复活已解除的否决**;`user_veto`(只有命令装配持有的 `UserVetoPort`)不走 `already` 短路:项不存在 → 插入,存在未 lifted → 空操作,lifted → 清 `lifted_*` 并令 `vetoed_gen = gen`。**定义**:用户每执行一次 `rsi veto <id>` 即一次新的否决意图(TTY 交互动作),重试同一命令也算新意图,其后的 lift 可被它覆盖。`at` 仅展示;时钟回拨 / 同刻 / 未来时间均不影响。带 lifted 的项与墓碑永不被裁。
4. **容量(参数,契约原无)**:`blacklist 1000`、`tombstones 5000`、`cooldowns 2000`、`applied 20000` 键、账文件规范化 UTF-8 ≤ 8 MiB;审计 20000 行(既有)。软线 = 90%(只挡增影响,归 C / D),硬线 = 100%。`applied` 只作冲突检测,**满则丢键不拒写**:合并整批效果得非键状态后先裁已过期冷却,非键状态超 8 MiB 或条数硬线 → `effects_full`(拒写);否则重选整个 `applied` 保留子集(本批新键在前,其后旧键按 `event_at` 降序、同刻按键字典序升序,取使条数与字节同时合规的最长前缀),旧键不得挤占新效果的空间。代价(如实):被丢弃键对应的「同键异内容冲突检测」失效,正确性靠状态幂等。**维护性提交**:即使批次没有新状态,过期冷却的删除与被水位线覆盖的 `applied` 删除也独立形成一次提交(无可删 = 零写);批次自己已满足时结果仍报 `satisfied`(`applyOnce` 与 `recoverThrough` 一致,维护写入是附带的),所以满账上的空操作批 / 恢复也能腾出条数。永久对象(黑名单 / 墓碑)满是终态:增影响永久拒,保护写报「已提交待对账」,恢复只能靠契约改上限的新版本;**压缩不是无条件逃生口**:账容量满会使压缩前恢复返回 `ledger_not_committed(effects_full)` 而挡住推进。
5. **冷却边界**:单一谓词 `cooldownActive(item, today) = utcDay(at) + days > today`(按 UTC 日历日加整数天);**过期 = 非 active**(`at + days ≤ today`);裁剪、压缩判据「已过期被裁」、`cooldown_active` 展示三处都用它。
6. **审计 `idem_key` 与同键规则**(取代 R21-12.10 的无键口径):`RsiAuditLine` 追加可选字段 `idem_key`(Hex16,= 产生该行的转移条目的 `idem_key`)。**写侧**规则:`kind = transition` 行与保护标记行必带;文件内唯一;**同键内容比较包含 `at`**,不等 = `audit_key_conflict`,零写入;**唯一例外**是终态空操作观察行(判别式 `kind = transition ∧ dim = lifecycle ∧ from = to ∧ to ∈ 终态`),其比较排除 `at`(同 `(id, 状态, reason, sha)` 多次命令有意折叠为一行)。无键行(`evaluation` / `sync` 等观察行)只经 `appendObservation`,单次 `O_APPEND`,崩溃可丢、**重试可能重复**(不保证跨重试恰一次)。**无存量**:审计行的写者在已发布版本与 main 上不存在(npm 全部已发布版本无 `audit.jsonl` / `RsiAuditLine` / `rsi-personal`;main 上 `audit.jsonl` 生产写者为 0),故不版本化、不迁移;`veto.json` / `tombstones.json` 的无存量另证(全仓无写者)。
7. **审计文件的坏态**(与追加器、压缩共用同一个 `classifyAuditFile`):合法 / **可恢复撕裂尾**(无结尾换行的片段,事务内修尾后再追加;**按字节**找最后一个换行:其前的完整行严格 UTF-8 解码,其后的尾部字节不解码——短写可停在多字节字符中间,不能因此整文件拒读)/ 中间坏行 / 完整但 schema 非法的行 / 重复键。除撕裂尾外一律 fail-closed(`audit_invalid`,cause 分别为 `audit_bad_line`(含完整行内的非法 UTF-8)/ `audit_dup_key`),零修改。压缩状态不受支持(`schema_version > 1`、`through` 非法或 ≥ 今日、`months` 不合规)→ 追加器与账写入全部拒绝(`compaction_unsupported`);文件缺失 = 无压缩(合法)。崩溃模型 = 进程崩溃(kill / OOM / 异常退出),**不含掉电**(不承诺文件与目录 fsync 顺序)。
8. **水位线与审计明细保证**(owner 选择框「缺行只计入汇总」):①**水位线 W 之后**,每个转移(权威 lifecycle 条目对应的事件,含保护标记行)**最终**有唯一的 keyed 明细行(经派生扫描补行,允许落盘滞后,不允许永久缺失);②**W 及之前**,允许**从未落过明细**的事件只进月度汇总,**不再保证明细行曾经存在**,压缩只依据权威记录证明「区间内每个有权威源的事件要么已在文件、要么已计入汇总」;③月汇总 `months["YYYY-MM"] = {lines, deleted, derived_missing, by_kind, transition_by_to}`,`lines = deleted + derived_missing`、`by_kind` 各值之和 = `lines`、`transition_by_to` 各值之和 = `by_kind.transition`(缺则 0),二者按事件身份(`idem_key`)去重,同一事件不同时计入;④**无权威源**的观察行(终态空操作行、无键观察行)不获得缺失恢复保证;⑤权威记录因 >256 条窗口截断而丢失的条目,契约既有豁免继续成立(计入 `transitions_dropped`,不计 `derived_missing`);⑥`rsi report` 退 0 仅表示「成功读取并汇总已观察审计」,不证明完整;压缩后区间计数的精度 = 月。`audit-compaction.json`(0600,`rsi + personal` 锁,`tmp + rename`)= `{schema_version: 1, gen, through, months}`,**取代** W0-22 第 8 条「边界元数据留待将来」一句(`report` 读取变化归 B1b);首次创建 `gen = 1`。**不检测**外部文件回滚 / 删除 / 「曾存在后丢失」(无跨运行持久锚点)。本期(B1a)只落 schema 与读写,推进算法与 `Compactor` 归 B1b。
9. **新 keyed 事件不得落入已封存区间**:首次创建事件日 ≤ W 须在私有仓库提交前拒绝(零写入)。取时与封存校验同处受保护区域(`SealGuard` / `SealRegion`:`open → stamped → source_committed → audit_attempted → closed`,区域覆盖到首次审计追加尝试结束,期间压缩一律 `region_open`);追加器区分 `first`(区域内刚 stamp 的条目,返回类型不含 `compacted`,事件日 ≤ W 抛 `sealed_interval`)与 `replay`(派生扫描等:事件日 ≤ W 仅当 `ReconcileSource.resolve` 取回的权威事件与待写行 `idem_key / id / at / kind / dim / from / to / reason` **全部相等**才算 `compacted`,否则 `sealed_unknown_event`);无键行日 ≤ W → `clock_regressed`。`first` 还要求:区域由**本存储域的注册表**创建(注册表绑定到 acquisition;别的域的区域 / 注册表 = 拒绝),且每行 `at` 逐字等于该区域 stamp 的时刻(`stamp_mismatch`,零写入)。**假设**:单主机单时钟(多主机共享私有仓库 / 主机时钟不同步未研究)。 拒绝以 `StepHalt` 新成员 `sealed_interval` 表达(B2 增加;扩展 C1a 冻结的 `StepHalt` 全集):C 段 `classifyHalt` 归为 `stop_step_unsettled`(只停本步并使本轮 unsettled),并新增 `UnsettledReason` 成员 `step_integrity:sealed_interval`(扩展 C1a 冻结的 `UnsettledReason` 集合)。理由:`stop_step`(`repo_absent` / `repo_deferred`)的前提是「增影响另由 G3 / G4 拒绝」,而封存拒绝没有替代的增影响屏障——零写入只说明本次被拒事件无部分提交,不说明此前的减影响步骤已安全完成,同轮时钟恢复后也没有别的检查会拒绝增影响;判官槽的运行期全集同步加入(保留原值,经 `classifyHalt` 同样得到本轮 unsettled)。
10. **「同一持久化步骤」降级**(取代 W0-23 第 3 条 / W0-22 第 14 条 / `rollback-ports.ts` 注释的字面):保护标记与冷却、墓碑**账原子、审计最终一致**——账是一次 `rename`,标记行在账提交后追加,失败则「已提交待补」由派生扫描收敛。这是一致性保证的**降低**,不是文字澄清。
11. **码与退出码**:`RSI_FAIL_CLOSED reason=` 追加 `effects_full`、`audit_full`(退 3,并入 §20.3 总表与 `RSI_FAIL_CLOSED_REASONS`);`effects_key_conflict` / 账不合规 / `gen_overflow` → `state_invalid`;`audit_key_conflict` / 审计不合规 / 压缩不受支持 / `sealed_*` / `clock_regressed` → `audit_invalid`;`stamp_mismatch` → `audit_invalid`;其余 cause(`region_*`、`txn_*`、`lock_cap_mismatch`、`out_of_range`、`effects_meta_missing` 等)→ `internal`。完整 cause 表是 `src/contracts/rsi-store.ts` 的 `RSI_STORE_CAUSES`。已合并 W8b 路径保持原行为:提交后落地失败仍是「已提交」信息行 + 退 3。
12. **锁与事务**:全局锁序 `rsi → personal → sync` 不变且固定(`LockOrder` 只含有序组合,不暴露单独取锁);事务协调器把已持有的 `rsi + personal` 两把能力在整个临界区固定,写端口 `{ledgerWrite, auditAppend}` 绑定事务 token(事务结束即失效),协调器追踪每个已发起的写并在收尾前等待;`release()` 置 `closing` 后等在途事务,`release()` 若发生在**本把锁**的事务回调内则拒绝(`release_inside_transaction`),事务外或别的锁 / 事务上下文调用则等待。**互斥与释放屏障绑定 acquisition,不绑 `HeldStore` 实例**:一对真实 `rsi + personal` 句柄对应唯一的生命周期控制块(共享串行队列、`closing`、释放 promise、root 与锁种类标识);同一对句柄重复装配复用同一控制块(并发事务仍串行),句柄已绑给别的控制块 / 角色互换 / `LockCap.path` 与 `StoreFs.root` 对不上 / 只给了一半 / 真实句柄的锁种类身份(`kind`:`rsi` / `personal`)对不上(另一把真实 rsi 锁冒充 personal 也拒绝)/ 区域注册表与该 acquisition 已有的不是同一张(`lock_cap_mismatch`)= 拒绝(拒绝零副作用:两把句柄的屏障槽先无副作用预检再占用);**区域注册表也是 acquisition 的共享状态**(同一对句柄的所有装配共用一张);装配时把释放屏障挂到真实句柄上(`attachReleaseGate`,`rsi/lock.ts` 与 `personal/personal-lock.ts` 的向后兼容扩展),所以句柄自己的 `release()` 也先 `closing` 并等在途事务,在事务回调内调用则拒绝(`release_inside_transaction`,锁保持)。**威胁模型**:防工程误用(旧句柄、端口逃逸、释放 / 提交竞态、错 root、重复装配、绕过 `HeldStore` 的原始 `release()`),**不防**同进程恶意代码;跨进程残余同 R20-5.4:锁仅在持有者 pid 不存在、或内容损坏且超 10 秒时被回收,活着的持有者不被抢占;`assertHeld` 到 `rename` 之间的窗口只剩此残余。
13. **混合版本**:不含 B 的任何构建都没有写 `effects.json` / `audit.jsonl` / `audit-compaction.json` 的路径(相位 0 下全部 RSI 写命令被相位闸挡在桩之前,`runPersonalStep` 无生产调用方);相位提升后**不得**与早于 B 的构建同机混跑写命令,提相位 PR 清单含「核对部署的最低版本」。
14. **取代关系**:①R21-11.3 / R21-11.4 的位置(`veto.json` / `tombstones.json` → `effects.json#blacklist` / `#tombstones`);②W0-22 第 8 条「边界元数据留待将来」一句(→ `audit-compaction.json`);③W0-23 第 3 条 / W0-22 第 14 条「同一持久化步骤」(→ 账原子、审计最终一致)。**扩**:R21-12.10(`idem_key`、同键规则、水位线)与 W0-25 `veto` 行(有类型的失败原因)、R20-5.1 锁矩阵的 R21 细化条目(§21.18 第 41 条「R20-5.1 锁矩阵」,已在该条的写入方清单里同步追加 `effects.json` 与 `audit-compaction.json` 的写者 = 持 `rsi/lock` 者;审计 `audit.jsonl` 的写者 = 持 `personal/lock` 的追加器,同一事务内一并持 `rsi/lock`)。**未改**:W0-23 其余条款、已发布迁移、R21-11.1 冷却天数与口径、R21-11.2 近似指纹生命周期、M11 上限。
15. **三个生效时点**:①格式定义生效 = 本订正 + schema 合并(B1a,无写入);②首次生产写入 = 提相位到 V1a 的 PR(B 合并本身因相位 0 惰性);③消费者切换 = D 合并(ingest / G4 改读账)。**实现归属**:B1a = 事务协调器、账存储、审计追加器、`SealGuard` 区域注册表、schema、码表、谓词(`src/rsi/store/**`、`src/contracts/rsi-store.ts`);B1b = `Compactor`、真 `ReconcileSource` 适配器、report 读 compaction;B2 = 命令接线、`CommandLocks`、`candidate-apply.ts` 取时挂点;C = `candidate-step.ts` 取时挂点、worker 派生扫描。
16. **压缩的实现细则(B1b)**:①**触发与目标**:存在日期 ≤ 今日 − 365 → 目标今日 − 365;审计行数 > 18000 → 目标取使剩余 ≤ 15000 的最小日;两者取较大者;**目标须严格大于现有 W、严格早于今日**,否则不推进;②**一次运行的顺序**:前置(`reconcile` 未接线 → `compact_unwired`;压缩租约:已有未关闭区域、租约期间新开区域、或 `open` 读水位线期间发生过一次完整压缩(租约纪元变化),一律 `region_open`;已有压缩在跑则本次返回 `compact_blocked`)→ 只读(压缩文件 / `classifyAuditFile` / 账快照)→ **事务外**读权威源并对 P1 判据未满足的批次调 `recoverThrough`(它自己开事务,不嵌套)→ 事务内重读并复核 P1 → **P2(一次 rename 写压缩文件)= 提交点** → P3(rename 重写审计,同时丢撕裂尾)→ P4(一次 rename 裁过期冷却与日 ≤ W 的 `applied` 键);③**返回形状**:`advanced{from, through, gen, counted{deleted, derived_missing}, cleanup{audit, ledger, cause?}}` / `noop{through, cleanup}` / `compact_blocked{cause, batches[{batch_id, cause}]}`;`compact_blocked`(恢复端口报告任一批 `ledger_not_committed`、或复核不满足)是**返回值**,不抛、不推进;未接线、区域占用、压缩不受支持、坏审计、同键内容不等、权威源读失败 / 记录不合规 / 有账效果的记录取不到权威事件时间(`state_invalid`,不跳过、不拿 now 补)、I/O 失败、锁丢失一律**抛**,且在提交点之前零写入压缩文件;**提交点之后** P3 / P4 失败不抛,记入 `cleanup.*=pending` 并在下次运行按已提交的 W 续做(残留行已计入,**不重复计数**);④**汇总去重**:身份先于日期——权威派生行与文件同键行整行比较(含 `at`,终态空操作行除外),不等 = `audit_key_conflict`;通过后只数日期落在 `(W_old, W_new]` 的事件:文件行(含无键行)计 `deleted`,文件里没有同键行的派生事件计 `derived_missing`;缺 `to` 的转移行归入固定桶 `unknown`;⑤**读者双读**:`rsi report` 读压缩文件 → 读审计 → 再读压缩文件,`gen` 相同才一致;读侧对压缩文件做严格 UTF-8 解码(非法字节序列 = `compaction_unreadable`,不先宽松替换);第二次读失败 / 不受支持不回退第一次的结果(退 3 `audit_invalid`,cause = `compaction_unreadable` / `compaction_unsupported`),第一次存在而第二次缺失 = `compaction_vanished`,`gen` 变化重试至多 3 轮、耗尽退 4 `RSI_SNAPSHOT_BUSY`(无部分结果);**不检测**外部把文件回滚到更小的 `gen`、删除重建或「曾存在后丢失」(无跨运行持久锚点);W 非空时审计为空 / 缺失不再因「账显示曾有转移」退 3,区间起点不晚于 W 时 `request_before_observed=true`(精度 = 月,JSON 键集合不变);⑥**能力门禁**:`RSI_PHASE_REQUIRES`(`src/contracts/rsi-phase-caps.ts`)V1a 起要求 B / C / D 的全部生产装配能力(含 `near_fp_producer`),生产装配实际注入的能力集 `RSI_PRODUCTION_WIRED_CAPS` 在 B1b 合并时为空、相位常量仍为 0,故合并后生产惰性;提相位的 PR 必须同时让生产装配带齐能力。⑦**装配与冻结面**:B1b **不扩展**任何 B1a 冻结面——`assembleRsiStore` 的依赖键集合、`RsiStore` 的键集合、`store.ts` / `txn.ts` 的导出集合均不变;`Compactor` 经 `compactorOf(store, {source, clock})`(`compactor.ts`)从装配好的存储核造出,与 `seal` / `appender` 共用该存储核的区域注册表,`source`(完整的 `ReconcileSource`)只经此入口给;事务内的压缩端口在 `compaction-port.ts`(只许 `src/rsi/store/**` 与 `test/rsi/store/**` import,arch 测试钉住),它不能取锁、不能在事务外写(端口每次读写仍经协调器的同 token 追踪与锁复核,事务结束后 = `txn_closed`)。

> **订正见 W0-49(2026-12-14)**:第 1 条「消费(ingest / G4 / 候选创建按 `fp_hmac` 与 `near_fp` 拒绝)」的字面订正为——创建闸(G4)不查黑名单,黑名单的唯一消费点是 promote 判定(`promoteFacts.blacklisted`);冷却 / 墓碑在 digest 与 G4 消费(见 W0-49 第 1–2 条)。

#### W0-27 W9 判官裁决读判定与读失败语义订正(2026-11-15;R20-18.34、R20-18.35a、R20-18.37、R20-18.38、R21-3.8)

W9a(判官裁决的纯判定、读端口适配器、`rsi show` 段订正)落地时定下的口径。保留冻结原文,以已授权的 W0-27 订正明确覆盖下列条款(R20-18.34、R20-18.35a、R20-18.37、R20-18.38、R21-3.8);未列出的条款不变;owner 2026-11-15 限时授权下取推荐项(见项目决策记录)。

- **读失败语义(取代 R20-18.34 末句字面)**:判定把结果分三类,转移侧一律 `none`:①**确实没有可消费裁决**(`run_excluded`、`not_verified`、`rule_changed`、`not_tightening`、内容类 `invalid`)——不阻增影响;②**读不出**(`unreadable`:运行期 IO 错、`readFileSafe` 判不安全 / 过大、采集中的 run 里提案目录或文件缺失、读到一半被换、2 秒预算超时(预算覆盖整次评估:端口读取与读后的 schema / `judgeEvidence` / `ruleSha256` / 记录哈希校验共用同一个单调时钟 deadline;同步工作占住事件循环、超预算才返回的结论同样不予采信,统一 `unreadable('timeout')` 并中止 controller;不承诺抢占同步 JS)、读端口未装配、端口返回非法值(信封缺必需键或类型不对);以及 `source_proposal` 自身损坏(含 `proposal_id` 不符 `YYYY-MM-DD-NNN`、`run_id` 不过 `RunIdSchema`)——权威记录是 `strictObject`,损坏整份已使仓库读取 fail-closed,判定入口再 `safeParse` 一次作防御层,失败记 `invalid` 但按读不出对待)——该候选本 tick 不得增影响;③**来源缺失**(`source_proposal` 为 `null` / 缺失、`run_gone`、`TAINTED` 标记读不出)——同样拒绝本 tick 增影响(装配块 C 的 G6 严格口径;`rsi auto status` 的 E6 验收相应写成「来源 run 含提案时不被 `reflect --gc` 删除」)。「本 tick」= 同一次 worker tick;拒绝增影响不改状态、不中断 worker、不写审计以外的任何东西。读失败**绝不**映射成通过或无风险。
- **取值表**(`src/rsi/personal/judge-signal.ts`):结果 = `signal {verdict: reject | injection, binding_sha256, judge_provenance}` 或 `none {reason, display, growth}`;`reason` 严格取 R20-18.34 的 8 个值(不新增码);`display` 取 `none` / `invalid`(R20-18.37);`growth` 取 `no_source` / `source_gone` / `indeterminate` / `null`。逐项:`no_link` → `none` / `no_source`;`run_gone` → `none` / `source_gone`;`run_excluded` → `none` / `null`;`unreadable` → `invalid` / `indeterminate`;`invalid`(内容类)→ `invalid` / `null`,`source_proposal` 损坏例外(→ `indeterminate`);`not_verified` 无 `judge` 键 → `none` / `null`,校验失败 → `invalid` / `null`;`rule_changed` → `invalid` / `null`;`not_tightening` → `none` / `null`。有信号时增影响闸另按「信号待决」拒绝(终止转移落定之前)。
- **`ruleSha256`**:唯一实现搬到 `src/lifecycle/rule-hash.ts`(只依赖 `node:crypto` 与 `io/canonical-text.ts`),`checks.ts` 再导出同名符号,调用方 import 路径与行为不变;`judge-signal.ts` 仍经注入取得它,不 import `src/lifecycle/**`。
- **提案读取器**:单提案读取经 `readFileSafe`(`O_NOFOLLOW`、`nlink = 1`、属主 = 当前 uid、≤ 64 KiB),YAML 经 judge store 同一个受限解析器;不复用 `loadRunEntries`(一份坏提案会让整个 run 抛错)。一致性只承诺「变化可检出」:读前记下 run / `proposals/` / `rules/personal/` 目录与两个文件的身份,读后重 stat 并重做一次归属与 `TAINTED` 判定,不一致 → `unreadable`;末次回读同时重新核对文件的安全属性(普通文件、`nlink = 1`、属主 = 当前 uid、大小不超上限),读期间被加硬链接等不改身份元数据的变化 → `unreadable`;不承诺原子快照,检测不到同一 inode 内容被换回原样(同 UID 进程的既有残余,R21-1.8)。
- **`judge_seen`(订正 R21-3.8)**:见 R21-3.8 后的订正引文;schema 在 `src/contracts/rsi-personal.ts`,取值常量在 `src/contracts/judge-signal.ts`。带标记示例见本节末。
- **`rsi show` 段取值**:见 R20-18.37 后的订正引文。展示读端口 `makeJudgeVerdictPort`(`src/rsi/auto/read/judge-verdict.ts`)对同一份判定只做映射。
- **R20-18.35a / R20-18.38**:见各自后的订正引文。
- **未接线**:读端口的生产适配器(`src/rsi/personal/read/judge-source.ts`)与展示端口本期**不接进** `deps.ts` 的生产缺省(缺省仍恒 `unavailable`,展示为 `judge=invalid`);接线依赖装配块 A 段的读侧组合根。相位常量 `RSI_AUTO_PHASE` 保持 0。

#### W0-28 近似指纹(near_fp)算法与参数草案(2026-11-15;R21-11.2;装配块 D 段 D1a)

**状态:草案条目,阈值与 Unicode 口径未冻结**(冻结归 D3-nf,须在提相位之前;冻结前 `NEAR_ALGO.frozen = false`)。**订正见 W0-50**:阈值 0.55 与 Unicode 口径已冻结,`NEAR_ALGO.frozen = true`,`near_fp_producer` 翻真。**订正(D1b-1)**:W0-29 第 3 条所述「S1 前置守卫」随 D1b-1 删除,S1 改用 `openPersonalRepo({mode:'complete_only'})`,现行语义见该条。**订正(D1b-2)**:D v4 b4 的「`applyEvent(..., pass?: GrowthPass)` / `runPersonalStep` 带 pass」形态由注入端口 `GrowthClaimPort` **取代**,见 W0-30 第 1 条。D 段其余订正(purge 改写、`creationReady`、bootstrap 授权等)另列于本号的后续条目,合并前再核编号(W9 = W0-27、D = W0-28、C = W0-29)。

**与 R21-11.2 的取代关系(逐句)**:原文 R21-11.2 `[V1]`「**文本指纹**:规范化正文的 HMAC-SHA256(本机密钥 `.state/rsi/fp.key`,0600,32 字节随机,首建经 `createExclusive`)+ 近似指纹(固定 shingle 参数,常量);与冷却同期失效;只在本机,永不进投稿、日志、`--json`(只出前 8 位用于人工对照)」。

- **订正(仅此一处替换)**:「近似指纹(固定 shingle 参数,常量)」这半句由第 2、3 条**具体化并取代**为算法 `rsi-near-v1` 及其参数(阈值为待冻结的显式参数,不是「常量」)。
- **补充(不替换原句)**:第 4 条补「首建」的持久化与无效处置(文件与父目录 fsync;`exists` 返回前同样补做;无效不覆盖);第 5 条补能力四态与增影响门禁;第 1、6 条补 `deferred` 与待冻结项。这些是新增义务,不改变原句其余部分。
- **保留不变**:R21-11.2 的 `[V1]` 义务整体保留——精确指纹(`fp_hmac` = 规范化正文的 HMAC 前 16 位)、本机密钥 `fp.key` 0600 / 32 字节、「与冷却同期失效」、「只在本机,永不进投稿、日志、`--json`」;以及对**旧账**的义务:`near_fp = []` 的旧项仍按 `fp_hmac` / `content_sha256` / `candidate_id` **精确匹配**拒绝,「只保证 `ready` 之后产生的否决具备近似保护」**不免除**旧账的精确匹配义务(该精确匹配已由 D1a 的 `FactsProvider.blacklisted` 实现,其生产接线归 D3)。
- **生效条件与实现归属**:第 1 条 `deferred` 分层 → D3(veto 写路径,能力非 `ready` 时生效);第 5 条增影响门禁 → D2(`growthGuard` / `GrowthDeny.near_fp_unavailable`),提相位清单 → D3-nf;第 5 条的判定结果取**操作级快照**(见该条)。本条在 D3-nf 冻结之前不生效于生产(`NEAR_ALGO.frozen = false`,相位 0)。

1. **性质**:近似指纹是**启发式防线**,抓扩写、前后缀、模板填充,**抓不住改写**;不以它门控候选创建(撤销凭据照常立即写;含 `near_fp` 的 keyed effects 批次在能力非 `ready` 时先 `deferred`,不写 `[]` 占位)。
2. **算法 `rsi-near-v1`**:①规范化 = NFKC → 小写;②token:码点区间 U+3040–30FF、U+3400–4DBF、U+4E00–9FFF、U+F900–FAFF、U+20000–2FFFF 内的字符**每字一个 token**,其余按 `\p{L}\p{N}` 连续段成词,其它字符(含下划线)为分隔符;③shingle = 相邻 3 个 token(以 U+001F 连接),token 不足 3 个 → 空集;④哈希 = `HMAC-SHA256(fp.key, "rsi-near-v1" ‖ 0x00 ‖ shingle)` 取前 4 字节(8 位小写十六进制);⑤被否决内容的 `near_fp` = 全部哈希去重升序后的**最小 64 个**(`Hex(8)[]`,≤ 64 项,与 `RsiBlacklistItem.near_fp` 一致);⑥输入上限 262144 个码元,超过即拒绝(不截断)。
3. **匹配**:候选侧取**完整**哈希集合;`coverage = |near_fp ∩ 候选集合| / |near_fp|`(不对称),`coverage ≥ 阈值` 视为命中。阈值是显式参数(有限数,区间 (0, 1]),`near_fp = []`(`exact_only`:文本不足 3 个 token)**只做精确 `fp_hmac` 比较**,从不被当作「已有近似保护」。草案阈值 0.5 **仅是草案值**。(订正见 W0-50:冻结值 0.55。)
4. **精确指纹**:`fp_hmac` = `HMAC-SHA256(fp.key, 规范化正文)` 前 16 位(规范化正文 = `do\nwhy\nverify`);`fp.key` = `.state/rsi/fp.key`,0600、32 字节随机、首建经 `createExclusive`(持 `rsi/lock`)。**已存在但无效(长度错 / 权限宽于 0600 / 链接 / 非普通文件)→ 拒绝并保留原状,绝不覆盖重建**(重建会使账里全部 `fp_hmac` 失效);密钥内容不进日志、错误、`--json`。**持久化**:`ensure` 成功返回(`created` 与 `exists` 都是)之前,key 文件与其父目录都已 fsync;首建时目录同步失败而抛错、调用方重试走 `exists` 路径时同样补做,不得因「文件已存在」跳过(否则可能掉电后留下用该 key 写的指纹而丢了 key 的目录项)。
5. **能力四态**(`unwired` / `key_unavailable` / `algo_unfrozen` / `ready`,按此顺序判定):`ready` 当且仅当产生方已装配 ∧ `fp.key` 可读 ∧ `NEAR_ALGO.frozen === true`(严格);任何增影响 op 与提相位清单读同一个判定结果,不各自补例外。**「同一个结果」是操作级快照**:每个命令 / 提相位检查 / 增影响操作只取**一次**能力快照(`NearFpCapabilitySource.snapshot()`),把这个冻结值传给该操作的所有消费者(`nearFpDenial` / `nearFpReady` 是对快照的纯函数),消费者不得各自重读 key 或重新判定;快照不跨操作缓存,也不替代持久写前的复核(D2 的 `requireGrowth`)。缺它时 `shadow_to_canary` 保持不可启用(该门禁归能力表 / D2)。
6. **待冻结项(D3-nf)**:阈值(依语料实测;语料评估脚本 `scripts/near-fp-corpus.mjs` 只输出 case id 与统计;阈值统计取评估密钥集合内的最坏值,不是所有生产密钥的上界;任一侧超过输入上限的用例按「无法评估」列 id、不进统计,退出码 2);`\p{L}\p{N}` 与 NFKC 依赖运行时 Unicode 版本,冻结时须钉住版本或改为显式表;32 位哈希的碰撞预算;旧账兼容规则(账里区分不了 `exact_only` 与「旧账未计算」,故只保证「近似保护只对产生于能力 `ready` 之后的否决生效」)。(订正见 W0-50:以上各项已冻结。)
7. **不承诺**:对改写、翻译、同义替换的拦截;对哈希碰撞的零误报(8 位哈希 × 64 项草图下,误命中概率只在阈值附近有意义,以语料实测为准)。

#### W0-29 装配块 C:worker 个人步与监测订正(2026-11-17;R20-5.7 / A3-10、R21-3.5、R21-6.11、R21-10.3、§19.3;装配块 C 段 C2)

**状态**:C1 / C2 落地的口径。保留冻结原文,以已授权的订正明确覆盖下列条款;未列出的条款不变。owner 2026-11-17 选择框已定:① hint 读已提交 state;② doctor D18「安全残余」;③ 能力键 `worker_safety_skeleton`、`taint_scan`。编号 W0-29 在 main 正文无占用(W0-28 草案里的交叉引用「C = W0-29」即本条)。

1. **个人步位置与语义**(订正 A3-10 / R20-5.7「尽力降低资源竞争,不是互斥」):worker 在 `recoverUnderLock` 之后、purge 续做之前运行个人步,顺序 S0(安全维护)→ S2R(缓存对账)→ 试 personal 锁 → S1(恢复)→ 压缩(至多一次)→ S2P(只减影响)→ 单次扫尾 `settleSafety`;个人步**不受** L0 节流、熔断 open、`update_busy` 阻挡。`update/lock` 持有期间 worker 仍执行减影响维护,**不执行增影响**(`GrowthAccess` 不交出 round,`GrowthDeny=update_busy`),purge / taint 续做照旧让位。相位 < V1a 或能力缺项时整个个人步不进、零 IO。
2. **结果与日志**:personal 锁忙(`locked` / `locked_over_ttl`)只跑 S0 / S2R / `T_rsi`(仅 rsi 驻留事实的触发,经同一个仅需 rsi 锁的 `tripAndMute`),verdict `personal_busy`;其它锁错误 = 故障 `personal_fault`(不是忙)。不新增 outcome 码,只在日志追加一行摘要 `code`(`personal_locked` / `personal_fault_*` / `safety_fault_*` / `compact_*` / `safety_fallback_*`,开放串已核)。state.json 不合规:不写字节、不建 B、静音、故障码。
3. **S1 恢复**:仓库 + journal 续做、标志重算(`diverged` / `owner_changed` 由 worker 维护,补 R21-10.3:判定 ① 清两标志、② 置 diverged、④ 置 owner_changed、③ / absent / 抛错不动;state 写失败仍静音、不清标志)、回滚 journal 续做、终态效果、凭据对账(含 canary 级:仅 vetoed / tainted / cleared 可由原因重建事件,其余人工)。仓库不可用(`personal_repo_invalid`)不在 S1 里熔断,并入 S2P 第 5 步的**单次** `tripAndMute`(每轮熔断预算 ≤1)。**bootstrap 处置(D1b-1 起的现行语义)**:S1 直接调 `openPersonalRepo(…, {mode:'complete_only'})`(判别联合取代布尔 `bootstrap`),**没有前置守卫**(原「S1 先只读 journal、bootstrap 类任一阶段不调用」的守卫随 D1b-1 删除,不再是现行行为),由端口自己保证:`planned` / `initialized` → `bootstrap_pending`,S1 映射为 `recovery_incomplete{bootstrap_pending}`(不熔断;D3 前恒如此),`git init` / `mktree` / `commit-tree` / `update-ref` 零调用、journal 字节不变;`committed` / `recorded` 先读真实 ref 与树,吻合才收尾(`committed → recorded → 写 head.json → 删 journal`),不吻合 = `invalid{bootstrap_inconsistent}`(熔断,journal 保留)。守卫不得替代端口的权威验证。
4. **污染**:事实源 = 暂存 run 的 `TAINTED` 标记 ∪ `purge-journal.json` 的 `taint_targets.runs`(**读 journal 只经 `readPurgeJournal`**,D3 扩 schema 后不得有私有副本);缺失 / 损坏 fail-closed:来源缺失、run 目录不存在、标记读不出 → 逐候选 `unknown`(不写 tainted 凭据;canary 只停注入、不转移);journal 不合规 / 读不出、暂存区超限 / 不可信 → 扫描 `unavailable`。仅 `l0Due` 的轮先重扫新排除(`taintNewlyExcluded`),非 due 不重扫。命中后:proposed / shadow → 凭据 `by=worker reason=tainted`(先于转移)→ 下一步对账;canary → `startRollback{reason:tainted}`(自带 journal → 凭据 → 记录顺序,不另写凭据)。**凭据冲突**(新增 `writeRevocationDetailed`,已发布的 `writeRevocation` 不变):同 (候选, sha) 已有凭据时回读其 `by` / `reason`:`worker` ∧ `tainted` 才是幂等;其它 = `taint_credential_conflict`——不覆盖、不追加第二行、终态理由由已有凭据决定,记 fault,**不使本轮 unsettled**;sha 不同 = 新键。**T6**:D 的 purge / taint 消费者以「`TAINTED` 标记 + purge journal」为污染事实依据,不得以 `reason=tainted` 凭据为唯一来源(冲突候选没有 tainted 凭据)。
5. **hint 读已提交 state**(订正 R21-6.11 第 4 行):`rsi hint --canary` 读已提交 `state.json` 的 `auto_pause.reasons ≠ ∅` ∨ `diverged` ∨ `owner_changed` → 本次没有 canary 部分(纯读,不写;计数行不受影响;缺 `auto_pause` 或全空 = 行为不变)。效果:「状态已写而静音失败 / 未做」子类并入 hint 每次现读的零窗口集合。
6. **doctor D18「安全残余」**(`DOCTOR_CHECK_IDS` 追加 D18;§19.3「`checks` 恒 17 项」订正为 18 项):只读、不拿锁、零写入;输入 = `peekRsiLock`、`log.jsonl` 末尾、`state.json`、`canary.json`、B / U 标记的 `lstat`;三个信号及冻结阈值:`lock_starvation`(锁 `held_over_ttl` / `stale` ∧ 末尾连续 ≥ 3 条 `skipped_locked` ∧ 首尾跨度 ≥ 30 分钟)、`safety_breaker_inject`(`breaker.kind=safety` ∧ `canary.json.agents_inject ≠ []` ∧ B / U 皆无)、`p_heartbeat_approx`(`last_tick.completed_at` 距今 > 24 小时 ∧ rsi on ∧ 熔断未开;近似,可能对不活跃用户误报)。第四个信号(状态已写未静音)因第 5 条已采纳而不计入。`status`:没配 / 已禁用 `[rsi]` → `n_a` / `absent`;读不到(`rsi/` 不安全、配置有问题)→ `warn` / `unreadable`;无信号 → `ok`;任一信号 → `warn`,`result` 取首个命中信号,`items` 列全部。facts 只含枚举 / 布尔 / 计数。
7. **能力键**:`RSI_ASSEMBLY_CAPS` 追加 `worker_safety_skeleton`(P 点 + S0 阶梯 + 兜底 + 状态机 + 写适配器 / `gen`;C1 交付)与 `taint_scan`(S1 / S2P / 污染 / 压缩调度的真实现;C2 交付);`RSI_PHASE_REQUIRES.V1a` 即全集,故提相位 PR 在其余能力齐全之前仍必红;生产置真时机按能力表(`RSI_PRODUCTION_WIRED_CAPS` 与 `assemble-worker.ts` 的生产能力表逐项核对);相位常量 `RSI_AUTO_PHASE` 保持 0。

> **订正见 W0-44(2026-12-15)**:上条「`RSI_PHASE_REQUIRES.V1a` 即全集」改为显式列表 `RSI_V1A_CAPS`(当前 18 项,内容不变);之后追加到 `RSI_ASSEMBLY_CAPS` 的能力不自动成为 V1a 必备。

8. **残余 R-W(无已证明上界)**:对只有 worker 才能发现或施加的减影响动作——harm 判定、熔断触发、尚未落凭据的污染、分叉 / 换主检测、「状态已写但静音失败」且 hint 未读该状态者(第 5 条采纳后此子类并入零窗口)——本设计不声称任何有限延迟上界。P 能运行当且仅当:有一次 poke / kit 命令事件;spawn 闸通过(距上次 L0 完成 ≥ 6 小时、熔断未打开〔24 小时;`kind=safety` 永不自动半开〕、30 分钟预留窗口未占);rsi 锁未被存活进程持有(存活持有者超过 15 分钟只标 `locked_over_ttl`,不会被回收)。健康状态下的典型值是「下一次会话结束事件 + 至多 6 小时」,**不是上界**;此残余期间的安全论证只依赖 hint 每次现读的拒绝集合,不依赖 worker 迟早修复。D18 是它的可见性手段。
9. **C → D 条款**:T1 候选类 op 缺候选 = 类型错误;T2 pass 一次性、多个不可逆写各自重新 `evaluateGrowth`;T3 写前统一顺序 = 最新权威记录 → purge / admission 现读 → W9 `check` → 外部否决事实 → `requireGrowth` → `assertLocks`;T4 U 无锁创建的线性化点 = `requireGrowth` 内最后一次读;T5 `GROWTH_SINKS` 内函数运行时缺 pass 先于任何副作用拒绝;T6 见第 4 条;T7 `GrowthStage.ops` 逐项装配,缺项 `growth_unwired`;T8 组合验收(真 C 写适配器 + 真 D 写前门);T9 bootstrap 协调器与受控写端口的边界(协调器自身不是写事务,`authorize()` 只在 `inFlight=0` 时调用,嵌套 = `internal`)。
10. **不在本块 / 未装配**:`.git` 0700 归 D(W0-22 第 6 条不变);`budget_high_legacy` / `cost_high_legacy` / `redaction_changed` / 上线代理事件日的事实源未装配(只少一道熔断,不放行增影响);`rollback_stalled` / `protection_marks` 不由 C2 计算;W9b 判决槽缺省空操作并报告 unavailable;`assemble-write.ts` 命令侧的 working / env 桩不动。

#### W0-30 装配块 D1b-2:增影响汇点的注入端口、提交前复核钩子与创建审计(2026-11-18;R21-6.10、R21-4.1 创建行、W0-28 D v4 b4、W0-29 第 9 条 T5)

**状态**:D1b-2 落地的口径。保留冻结原文,以已授权的订正明确覆盖下列条款;未列出的条款不变。owner 2026-11-17 选择框已定:Q1 改注入端口、Q3 `gates_passed` 算增效、Q6 拆两个 PR。**生产零行为变化**:相位恒 0,`runPersonalStep` 无生产调用方,`GrowthStage` 未装配;「创建恒拒」是防误接线,不是功能。

1. **取代 D v4 b4(owner Q1)**:`applyEvent` 与 `runPersonalStep` **不带** `GrowthPass`,改经注入端口 `GrowthClaimPort`(`candidate-ports.ts`,结构类型,零 stage 依赖):`claim(op, cand | null)` 只读,返回 `{ok:true, hook}` 或 `{ok:false, code}`;钩子由提交底座在 `update-ref` 之前调用。理由:`candidate-apply.ts` / `candidate-step.ts` / `commit.ts` 在 worker 类型闭包与严格入口闭包里(`c1b-closure` / `c1-inert`),`GrowthPass` 等 stage 类型进不来,放行只能削弱守卫。`grantCanary` / `stepAdmission` 仍取**真** `pass: GrowthPass`(最后一个形参、非可选;函数体第一条语句 `hasSinkPass(pass)`,先于任何锁断言 / 读写,缺 / 伪 → `growth_denied`)。D1b-2 只验 pass 的存在与铸造登记;真实性 / op 绑定 / 一次性 / 最终事实由 D2 的 `requireGrowth` 落实;`claim` 的真实现(`evaluateGrowth` → `checkGrowthVeto`,钩子内 `requireGrowth`)归 D2。
2. **增影响事件分类**(`personal/growth-events.ts`;`Record<EventKind, …>` 穷举):`gates_passed`(op = `candidate_create`,owner Q3)、`shadow_promote`(`shadow_to_canary`)、`deploy_inject`(`deploy_inject`)必须先过端口;`decide_better` 无对应 op = `unmappable` 恒拒;其余事件(终止 / 回滚 / 撤销对账 / 到期 / 无命中 / 闸红 / 补偿 / 移除)为减影响类,**不走授权、不受暂停限制**。运行期未登记的 kind 一律按 `unmappable` 拒绝。端口缺 / 拒 / 畸形返回 = `ApplyResult.denied{why}`(**独立分支,不是 `StepHalt`**;见第 3 条),判定先于 `seal.open` / `store.read` / `store.commit`(零写入)。
3. **结果面的加法**:`ApplyResult` 加独立分支 `{kind:'denied'; why}`,**`StepHalt` 不动**(C1a 冻结区 `stage/errors.ts` / `stage/types.ts` / `judge-slot.ts` 与 `c1-fallback` 保持 b17845c 原样:正常的授权拒绝不是完整性停机)。运行器对已分类的增影响事件把 `denied` 记为 `growthDenied`;减影响事件的提交返回 `denied`(无钩子 = 底座违约)或运行器没有 `growthDenied` 记录端 → 映射既有 `halted = commit_failed`(`stop_step_unsettled`,fail-closed);veto 遇到 `denied` 退 3 `internal`,回滚路径按 `denied` 返回「未推进」。`StepResult.growthDenied`(`{op, code}[]`)——`runPersonalStep` 把被拒的增影响动作(创建缺端口 / `claim` 拒 / 提交前复核拒;`gates_passed` / `shadow_promote` 经 `applyEvent` 被拒)记在这里,**不 halt**(减影响子步骤照常);`TreeSpec.beforeRefUpdate?`、`CommitResult` 加 `{status:'denied'; code:string}`;`AuditSink.appendObservation?`;`StepDeps.locks` 两把锁(`rsi`、`personal`)必填并在入口断言。
4. **`beforeRefUpdate` 语义**(`commit.ts`):钩子在最后一次 `assertLocks` 之后、`update-ref` 之前调用,返回后再复核一次锁;只认 `BeforeRefUpdateDenied` 为拒绝 → `denied{code}`,引用 / 索引 / 工作树不动,并在核对所有权后删除自己写下的 journal(盘上 journal 与本次写下的 `txn_id / kind / candidate_ids / old_head / target_tree / new_commit / phase` 逐字段全等、当前 `ref = old_head` 才删并返回普通 `denied`;清理前先复核锁,最后一次锁复核之后**把 journal 不覆盖地移入本次清理唯一的墓碑**(同目录;名字 `commit-journal.json.denied-<32 位随机十六进制>`,crypto 随机、**不含 `txn_id`、不可从 journal 内容推导**;用 `renameExclusive` = `link` + `unlink`,目标名已存在即失败 → `invalid{journal_tombstone_occupied}`,现场原样保留),再**经已打开的 fd**(O_NOFOLLOW、nlink、属主 / 权限、字节上限与 `readJson` 同强度)读出墓碑内容做所有权与 `ref = old_head` 的核对,通过后:`unlink` 前在路径上 `lstat`,dev:ino 必须仍是该 fd 的(不是 → `invalid{journal_tombstone_replaced}`,不删);`unlink` 后对**同一个 fd** 再 `fstat`,`nlink` 必须为 0(核对过的对象事后仍有别的名字 → `invalid{journal_tombstone_not_removed}`;该检查只观测「对象是否仍有名字」,不推断 unlink 实际删了谁);核对不符则把墓碑**不覆盖地**改回原名(原名已被占,或改回途中目标名被换 → 墓碑保留,返回 `invalid{journal_not_mine}`;`unlink` 前先确认目标名仍持有本次链入的对象,`unlink(墓碑)` 失败的回滚也只删「本次创建的那个链接」——目标名 dev:ino 必须仍是本次所建**且来源名仍是原对象(同 dev:ino)**,否则不删(来源名已消失 / 被换时目标名可能是原对象仅剩的名字,保留并返回 invalid;来源名探测失败同样保留;来源侧竞态**不是**目标被占用:移入方向 → `invalid{journal_rename_failed}`,改回方向 → `invalid{journal_restore_failed}`));只有「核对不通过」与「守卫拒绝读取」才改回,墓碑名被占用 / 墓碑已不在 / 墓碑被换 / nlink≠0 都不动现场;改回时的**路径探测**(lstat / readdir)IO 失败(`restoreJournalFromTombstone` 返回 `io_failed`,不是「被占用」)、或发生其它非「被占用」的文件系统 IO 失败(抛出带 errno code 的错误;非 IO 错误——崩溃注入 / 编程错误——不在此列,维持按核对结果返回,崩溃现场交重启收尾),或改回时墓碑已不在(返回 `absent`,没有任何名字下有这份 journal)→ `invalid{journal_restore_failed}`;改回时守卫拒绝的是**墓碑本身**(链接 / 硬链接 / 目录,返回 `source_rejected`:来源不可信,不是原名被占用)→ `invalid{journal_unsafe}`(三类分开:仅「守卫拒绝明确落在原名上 / 原名已有文件 / 目标名被换」= 被占用 = `journal_not_mine`,墓碑被守卫拒 = `journal_unsafe`,探测 IO 失败 / 无法归属的守卫错误 / 墓碑在改回途中消失或被换 = `journal_restore_failed`;剩下的那个名字原样保留:通常是墓碑;墓碑在改回途中消失时是原名)(墓碑原样保留,journal 只在随机墓碑名下、恢复路径不读它;**不得**吞掉错误改按核对结果返回 `deferred`);原路径无文件(ENOENT)→ `invalid{journal_absent}`;**删除完成后再读一次 `refs/heads/rsi`**,与 `old_head` 不符(核对之后被外部 git 推进)→ `deferred{personal_repo_diverged, ref_moved_after_denied}`(已删的自己的 journal 不回滚,但不报普通 `denied`);**威胁模型**:合作写者都持 `personal/lock`;外部 git 可以随时移动 `refs/heads/rsi`,但不写状态目录;能以同一 UID 直接改写状态目录的对抗进程**不在保证范围**,对它只登记残余、不为它新增机制;**保证的边界(三类,不混)**:①**已验证**:墓碑被换、unlink 前身份变了、unlink 后 nlink≠0 都会被发现并返回 invalid(不是普通 `denied`),改名之后原路径上换上的 journal 不会被删;②**未验证的残留**:`lstat` 与 `unlink` 之间路径被同权限对抗进程换上别的文件属 home-fs 已声明的「按路径」残余:核对过的对象仍有别的名字时,事后 nlink 检查能发现、但无法撤销;**检不出的情形**:核对过的对象恰因这次原子替换失去最后一个名字时,fd 的 nlink 本来就是 0,被 unlink 的是换上者也会报成功(所以 nlink==0 保证的只是「核对过的对象事后没有任何名字」,不是「本次 unlink 删的就是它」;「被发现」均以「lstat 与 unlink 之间无换入」为前提);改回原名按路径取墓碑,不延续 fd 的身份(核对与改回之间墓碑被换时换上者会被放回原名;原名本就可被同权限对抗者直接写入,不增加其能力);最后一次读 ref 之后的推进观测不到;`ref_moved_after_denied`(删除完成后才发现)时自己的 journal 已删,下次恢复看不到它;改名完成后、核对前进程死亡 = 留下一个内容未核对的**孤立墓碑**(nlink=1),原名无 journal(与已丢弃同形),恢复不读它也不删它;unlink 墓碑的 IO 失败原样传播(状态同上,但墓碑内容已核对);③**半完成态**:改名与改回都是 `link` + `unlink`,死在 `link` 之后 = 原名与墓碑同 dev:ino、`nlink` 恰为 2(普通读取按硬链接拒绝,fail-closed);**`openPersonalRepo` 在持 `personal/lock` 读 journal 之前自动收尾**:状态目录里名字匹配墓碑形态、与 `commit-journal.json` 同 dev:ino 且 nlink 恰为 2 的文件,只删墓碑名、保留原名;**该收尾只按形状认,不证明链接由本协议创建**——预先存在的、恰好名字与形状都相符的硬链接同样会被收尾,这是对硬链接守卫的**有意放宽**(无可验证的协议凭据:不存在同 UID 对抗者伪造不了的标记;同 UID 者本就能直接写原名,放宽不增其能力;收尾只删多出来的那个名字,原名与内容不变,无信息丢失)(任何其它形态——孤立墓碑、不同 inode、nlink≠2、原名与非墓碑名文件的硬链接——一律不动,读取仍 fail-closed);`inspectPersonalRepo` 只读不收尾,遇半完成态返回 `invalid`;**清理有可区分的结果**:journal 读不出 / 字段不符 → `invalid{journal_*}`,`refs/heads/rsi ≠ old_head` → `deferred{personal_repo_diverged, ref_moved_after_denied}`,两者保留现场、走既有完整性失败路径,**不得降级为普通拒绝**;调用方(`applyEvent` 的源提交、创建提交)把 `ref_moved_after_denied` 映射为 `commit_failed`(→ stop_step_unsettled,fail-closed),不当作只停本步的普通 `repo_deferred`;移入本身失败 → `invalid{journal_rename_failed}`);任何其它错误(含 `RsiLockError`)原样传播,不删 journal、不改引用。
5. **创建取时与观察行**:创建条目取时只经封存区域(`stampFirst`,封存区间 → `halt sealed_interval`,源提交之前、零写入);**创建没有无封存退路**:缺 `seal` = 装配错误,提交前拒绝(不取时、不调 claim、零写入;记 `growthDenied{candidate_create, seal_missing}`),减影响入口保留原无封存兼容;无键观察行(`ready_since_rebuilt` / 排队清零)只经 `AuditSink.appendObservation`,缺端口 = 不落、记 `effectsFailed`,**不回落**无键 `append`(生产带键出口对无键行抛 `audit_key_missing`)。
6. **创建审计**(`personal/creation-audit.ts`):创建行的审计行只有一个派生点 `creationAuditItems`(事件时间取条目 `at`,稳定键 `audit:<候选>:<条目 idem_key>`),即时落地(带键)、`recoverCreationAudits`(提交后崩溃的补做,按键幂等)与 B1b 对账源 `derivedOf` 共用它;依赖方向 `store/reconcile-source.ts` → `personal/creation-audit.ts`,反向禁止。**截断边界**:`applyEvent` 的某次转移会把记录里的创建条目挤出 256 条窗口时,先经带键端口落创建审计(同键幂等,原 `at`、原键)并确认(`appendKeyed` 正常返回且不是 `'deferred'`:缩减入口的 `deferred` = 行没落地、续做依赖记录里的创建条目,不算确认),否则拒绝该转移(`halt commit_failed`,`why = creation_audit_unconfirmed:*`,不提交源转移(审计端可能已追加该键行;重试时同键确认,不回滚已追加的审计);缺 `appendKeyed` 同样拒绝);创建日已封存(`sealed_interval`)视为已对账封存 = 已确认;丢锁(`RsiLockError('lock_lost')` 与 `PersonalLockLost` 两种)原样传播,不吞成确认失败。窗口外补做与对账都失去来源,所以确认必须先于截断。**已知代价**:确认不成功(端口缺 / 抛错 / `deferred`)时,会截断创建条目的那一次转移被拒,**包括减影响事件**;只在记录已累计 ≥ 256 条转移且创建条目仍在窗口头部时可达(现有生命周期远低于此),放宽(减影响事件放行并接受丢行)留待 owner 决定。
7. **`GROWTH_SINKS` 架构门**(`canary/growth-sinks.ts` + `test/rsi/d1b2/growth-sinks-arch.test.ts`):登记 `grantCanary`(pass_param)/ `stepAdmission`(pass_param)/ `applyEvent`(port_claim)/ `runPersonalStep`(port_claim)/ `continueBootstrap`(auth_port),AST 校验形态;清单外的同名定义、`src/rsi/**` 里登记之外的 canary 写出口 = 红(只减影响的写者 `muteCanary` / `removeCanary` 在冻结白名单内)。**权威写出口反查**:从 `commitPersonal` / `*.store.commit` / 带 `txnId` 的 `*.commit({…})` 反查**全部**调用者(**不看是否带钩子**),调用者必须是登记的 `port_claim` 汇点或精确白名单(`applyIn`〔只被 `applyEvent` 调用〕/ `personalRepoStore`〔原样转发 spec〕/ `personalRepoRemoval`〔只删 kit 命名空间内非 lifecycle 文件〕),新增未登记的写者(含无钩子的)= 红;两个 `port_claim` 汇点另验钩子数据流:claim 返回值 → 拒绝分支先于提交 → 提交的 `beforeRefUpdate` 恰为 claim 得到的钩子。
8. **`CreationExtra`**(`personal/creation-extra.ts`):`candidate_create` 的 `extra` 位端口,默认 `REFUSING_CREATION_EXTRA` 恒返回 `creation_unready`;真实现归 D3。
9. **不在本块**:`claim` 的真实现(D2)、`appendKeyed(first{region})` 的生产直连与 `MarksStore` 生产适配器(D3)、候选创建时给权威记录持久化证据摘要(D1a 验收遗留,记录 schema 加字段,未定归属)。

> **订正见 W0-43(2026-12-10)**:第 9 条「候选创建时给权威记录持久化证据摘要(未定归属)」由 **W0-43 第 1–4 条**落地(归 D2 S1-a)。
>
> **订正(D3d,2026-12-06)**:第 1 条与第 9 条「`claim` 的真实现(D2)」、第 8 条「`CreationExtra` 真实现归 D3」由 **W0-40 第 1、4 条**订正:`claim` 骨架与 `CreationExtra` 真实现归 D3d(订正见 W0-40)。
>
> **订正(AUD,2026-12-04)**:本节第 6 条「截断边界」(截断创建条目前先确认创建审计)与其「已知代价」**由 W0-32 取代**(创建审计改为随记录持久化的独立待办,截断不再需要确认);第 7 条精确白名单追加一个只减影响的写者(`settleCreationAudits`),见 W0-32 第 7 条。其余条目不变。

#### W0-31 W9b 判官裁决接入后台个人层(2026-12-04;R20-18.34 / 18.35 / 18.35a / 18.36 / 18.38、R21-3.8、W0-27、W0-29)

**状态**:W9b 落地的口径。保留冻结原文与 W0-27,以已授权的订正明确覆盖下列条款;未列出的条款不变。**只收紧,永不放行、不加速**:裁决只能把候选推向终止;读不出 / 来源缺失只让该候选**本 tick** 不得增影响(不改状态、不中断 worker)。**生产零行为变化**:`RSI_AUTO_PHASE` 恒 0,个人步不被调用。无迁移、无 schema 变更(`judge_seen` 由 W0-27 落地)。

1. **挂点**(`src/rsi/personal/judge-reduce.ts`):①S2P 第 4b 步(撤销凭据对账之后)的 `JudgeReduceSlot.run({})`,评估全部**非终态**候选(终态不再回读暂存区,R20-18.36);**不受** `[rsi.auto] enabled` / `auto_paused` / L0 节流阻挡(R20-18.35a 经 W0-27 订正),相位以引擎能力表为准;②`runPersonalStep` 在 ④ 创建与 ⑤ 闸之间对**全部 `proposed`** 候选(含往轮被拦后仍停在 `proposed` 的)调 `run({ids})`(经结构类型 `JudgeStepHook`,`candidate-ports.ts`;`candidate-step.ts` 不 import 判决槽):**评估先于 G0**。钩子未装配 / 报 `unavailable` / 报告畸形 / 抛错 → 这些候选本步不增影响(green 不转移,记 `growthDenied{candidate_create, judge_blocked}`;红闸照常 `rejected`,减影响不受限);钩子报 `halted` → 本步同值中止;rsi 丢锁 → `halted=lock_lost`。
2. **转移走法**:信号(`reject` / `injection`,`injection` 与 `reject` 同时成立取 `injection`)→ 事件 `judge_reject{validated:true, evidence:'judge:<binding_sha256>'}`。`proposed` / `shadow`:经 `applyEvent` 直接投事件(**不走**「写凭据→对账」:对账原因是 `revocation_reconciled`,会丢 reject / injection 之分),转移原因 `judge_reject` / `judge_injection`,终态理由 `judge_rejected`,无冷却、不写 `veto` 黑名单。`canary` / `rolling_back`:先核 `rollback_four_phase`(不可用 → 不写 journal / 凭据,报 `phase_not_available`),再 `startRollback{kind:'rollback', by:'worker', reason:<转移原因>, target_terminal:'rolled_back', event}`(journal → 撤销凭据 → 记录 → 仓库 → HOME;在途事务复用,引擎只升不降)。其余状态(本期引擎没有行的 `blocked` / `adopted` / `stable` / `retiring`)引擎拒绝(`phase_not_available` / `illegal_transition`),报 `transition_not_applied`,worker 不中断(R20-18.38 末注)。事件时间不由本模块取(经封存区域 `stampFirst`,W0-26)。
3. **每候选写入顺序**:读(无写)→ `judge_signal` 观察行(`appendObservation`)→ 转移 → 确认 `judge_seen`。行在转移之前;行被拒(`clock_regressed` / 写失败)→ 丢行、报告 `judge_row_dropped`、**不确认** `judge_seen`、转移照做;确认时重读最新工作副本只改该键,失败报告 `judge_mark_failed`;终态候选无需确认;工作副本缺失 → 不写行、不确认、转移照做。「基线一行,变化才写」= `judge_seen` 三元组 `{result, binding, indeterminate}` 任一不同才再写;**`judge_seen` 永不参与安全判定,也不用来跳过重读**。观察行 `reason` = 判定结果码(8 个忽略原因或 `judge_reject` / `judge_injection`,不新增码);有信号时带 `hashes:[binding 前 16 位]`(同结果换 binding 的行才可区分)。
4. **失败语义**(逐候选继续的只有枚举集合):读不出(`unreadable`)、`sealed_interval`(该候选转移被拒,报 `judge_sealed`,仍有信号 → `judge_signal_pending`,其余候选照常)、引擎拒绝、观察行 / `judge_seen` 失败。**仓库完整性**(`repo_invalid` / `repo_absent` / `repo_deferred` / `commit_failed` / `candidate_invalid`)、**回滚途中抛错**(journal / 凭据 / 记录状态不明)→ 写 `halted` 并停步,尚未处理的候选统一报 `judge_indeterminate`;**丢锁**(`RsiLockError('lock_lost')` / `PersonalLockLost`)与写适配器内部用法错误原样上抛,由 S2 的 `classify` 处置。
5. **`blocked` 报告与 `check` 取值表**(同一张表,`GROWTH_CHECK_TABLE`):信号 → `judge_signal_pending`(候选已终止则不再报);读不出 / 端口未装配 / `source_proposal` 损坏 → `judge_indeterminate`;来源 run 目录不存在(`run_gone`;W0-27 第 1 条第③类)→ `judge_indeterminate`(没有专属拒绝码,不新增);确定的 `none`(`run_excluded` / `not_verified` / `rule_changed` / `not_tightening` / 内容类 `invalid`)→ `ok`;`source_proposal` 为 `null` / 缺失 → `ok`(冻结契约:null = 不消费;来源缺失由 G6 另行拒绝)。`check` 每次现算一次读,不用 S2 缓存;`run` 的 `blocked` 经 `recordJudgeBlocked` 并入本 tick 的单调 latch。判决读端口未装配(`evaluate = null`)→ `run` 空操作并报 `unavailable: true`,`check` 对带来源的候选恒 `judge_unavailable`。
6. **装配**:`assemble-personal.ts` 的 `makeBothPorts` 缺省装生产实现(读端口 `makeProposalJudgeSource` 现算归属:每次评估重读 `counts.json` 与分类,不缓存;`ruleSha256` 取 `lifecycle/rule-hash.ts`;`judgeEvidence` 的 `vendor_overrides` 本期缺省 `{}`,由 `StepsAssemblyDeps.judgeVendorOverrides` 注入——rsi 配置读取不含覆盖层,覆盖层追加的模型族校验不过 → `not_verified` → 不收紧,只会少收紧);整个 `run` 包在一个 `round.writeAdapter('rollback_transition')` 里(叶子端口不再包装)。`JudgeGrowthSlot.check` 的生产消费方(D 的 G8 读端)不在本块:本期只交实现与取值表。
7. **审计取值与设计稿的差异**:本期没有转移行的状态上,观察行记**真实判定结果**(`judge_reject` / `judge_injection`),不记设计稿写的 `invalid`(后者会把有效裁决说成校验失败)。

> **订正(D3d,2026-12-06)**:第 6 条「`JudgeGrowthSlot.check` 的生产消费方(D 的 G8 读端)不在本块」由 **W0-40 第 5、6 条**落地:G8 读口 = `checkJudgeGrowth(slot, rec)`,`StepDeps.judge` 必传,S3 的叶子写端口逐方法包装、不与 `rollback_transition` 嵌套(订正见 W0-40)。

#### W0-32 创建审计的独立待办(2026-12-04;取代 W0-30 第 6 条「截断边界」;R21-3.7、R21-4.1 创建行、W0-26 第 8 / 9 条、W0-30)

**状态**:AUD 落地的口径(owner 2026-11-18 选择框:「独立审计待办(改 schema)——随源提交持久化、不受 256 条窗口影响的带键审计待办,契约变更,单独成块」)。保留冻结原文与 W0-30,以已授权的订正明确覆盖下列条款;未列出的条款不变。**生产零行为变化**:`RSI_AUTO_PHASE` 恒 0,创建恒拒,`runPersonalStep`(`candidate-step.ts`)在 `src/` 内无 import 者(`worker.ts` 调用的是它自己文件里的同名本地函数),没有存量带新键的记录。

1. **schema(只增不改)**:`PersonalLifecycleRecord` 追加可选键 `creation_audit_pending: {at, idem_key}`(`strictObject`;`at` 过 `IsoTimestampSchema`,`idem_key` 为 16 位小写十六进制)。**缺失 = 没有待办**,与本字段出现之前的记录逐字节相同;**清除 = 删键,不写 `null`**(写 `null` 会让所有稳态记录多一个键,旧读取方全拒)。待办内容恰为创建条目的 `at` 与 `idem_key`,其余字段是常量,审计行由它确定性派生。**一致性**:待办存在且 `transitions[0]` 是创建条目(`dim=lifecycle`、`from=none`、`to=proposed`、`reason=ingested`)时,二者 `at` 与 `idem_key` 必须全等,否则记录非法(`candidate_invalid`,全路径 fail-closed;不静默二选一)。待办的 `idem_key` 与窗口内任一**非创建**转移的 `idem_key` 相同时同样非法(否则对账会静默把创建行当成该转移)。旧读取方遇到带该键的记录 → `strictObject` 拒 → `candidate_invalid`(安全阻断,与 R20-18.33 `source_proposal` 同先例);无迁移、无编号、无 SQL。
2. **写入顺序**:创建那次源提交把记录与待办**一起**提交(同一次 git 提交,不会只见其一);之后的落地失败 / 崩溃都由待办恢复。`runPersonalStep` 的即时落地不变(取时与带键审计仍在封存区域内);其后新增 ④a「待办结算」(位于 ④ 创建与 ④b 判官之间):对每个带待办的记录 `appendKeyed(creationAuditItems)`(同键幂等,原 `at`、原键)→ 正常返回且非 `'deferred'`(含压缩后 replay 得 `compacted`;`sealed_interval` 不算,见第 3、5 条)→ 以**新鲜读**的记录删键并提交(`kind:'transition'`,单文件 upsert,**无** `beforeRefUpdate` 钩子、无 `deletes`:纯减影响,不增任何能力)。写回前核对新鲜记录仍带**同一个**待办(已被别处清除 → 视为已结算、不提交;被换 → 保留);删键后经 schema 复核。
3. **崩溃点**:P0 源提交前(无)→ 下步重来;P1 提交底座内部(journal 阶段)→ 既有 R21-3.6a 恢复;P2 提交后、工作副本前 → ③ 重建工作副本,④a 结算;P3 工作副本后、审计前 → ④a 补写;P4 审计已落、清除前 → ④a 同键幂等再落后清除;P5 清除提交内部 → 既有恢复;P6 清除后 = 稳态。压缩水位在 P3→P4 之间越过创建日:对账源已列待办条目(第 5 条),④a 得 `compacted`(正常返回,非 `deferred`)→ 视为已对账 → 清除;得 `sealed_interval`(抛出)**不清**:它只说明「日期已封存、拒绝写入」(entry-stamp 区域取时校验 `utcDay(at) ≤ W`),不证明该行已被压缩收录,保留待办(`kept`,why `sealed_interval`),待压缩后下一次 replay 得 `compacted` 再清;`sealed_unknown_event` 等其它错误 → 保留待办。
4. **失败分类**:审计侧(缺 `appendKeyed` / 返回 `'deferred'` / `sealed_interval` / 普通错误):保留待办,往轮遗留的记入 `effectsFailed`(`<id>:creation_audit_<原因>`),**不中止**;提交侧(读 / 提交返回 `absent` / `deferred` / `invalid` / 其它非 `committed`):映射成与创建提交同一套中止原因(`repo_absent` / `repo_deferred` / `repo_invalid` / `commit_failed`),本步中止、待办保留;结算首读为 `invalid` 时,步骤层同时置 breaker `personal_repo_invalid`(与入口 / reload 的 invalid 处理一致);丢锁(`RsiLockError('lock_lost')` → `halted = lock_lost`;`PersonalLockLost` 原样上抛)。
5. **与 B1b 对账源的关系**:`store/reconcile-source.ts` 把「不在窗口 `transitions` 里的待办条目」并入 `entriesThrough` / `derivedThrough` / `resolve`(与窗口里同键条目去重,只出一次;否则压缩判 `audit_dup_key`),所以压缩能收录窗口外、待办未清的条目;封存(`sealed_interval`)本身**不再**是清除依据——待办留到压缩后 replay 得 `compacted` 再清(原 W0-30 第 6 条「封存 ⇒ 已对账」的前提本块不采用)。已清除后窗口外的条目不再列(与一般被截断条目同口径,W0-26 契约豁免)。
6. **取代 W0-30 第 6 条的「截断边界」**:`applyEvent` **不再**在截断创建条目前确认创建审计:删除 `confirmCreationAuditBeforeTruncation` 及其 `halt commit_failed why=creation_audit_unconfirmed:*`。截断转移不触审计端(审计端宕机 / 缺端口 / `deferred` 都照常提交,**包括减影响事件**——W0-30 第 6 条的「已知代价」随之消除);待办随记录继承(`transition()` 对记录做 `structuredClone`,不读不写该键)。第 6 条其余内容(单一派生点 `creationAuditItems`、即时落地、`recoverCreationAudits`、依赖方向)保留;`creationAuditItems` 的来源扩为「待办优先,窗口头部创建条目兜底」,两者同在时由第 1 条的一致性保证全等。
7. **`GROWTH_SINKS` 架构门的修订(W0-30 第 7 条精确白名单)**:`AUTH_EXITS_ALLOWED` 追加 `src/rsi/personal/creation-audit-settle.ts:settleCreationAudits:commit`(理由:只删一个可选键的减影响写者;**不是**增影响汇点,不进 `GROWTH_SINKS`)。形状另验(`growth-sinks-arch.test.ts`):顶层具名函数、恰一处 `d.store.commit(<对象字面量>)`、字面量无展开 / 计算属性、`kind` 恰为 `'transition'`、有 `upserts`、**无** `deletes` 与 `beforeRefUpdate`。
8. **威胁模型**:合作写者都持 `personal/lock`;外部 git 只动 `refs/heads/rsi`、不写状态目录;能以同一 UID 直接改写状态目录的对抗进程**不在保证范围**,只登记残余:删去待办 = 丢一行创建审计(与直接改记录同等能力,不新增)。清除提交与既有转移提交走同一提交底座(`commitPersonal` 在提交时自己读 `old_head`、`update-ref` 带期望旧值):`store.read` 与提交之间被外部 git 改过同一文件的残余与既有转移提交相同,本块不新增、不为它加机制。`clear.ts` 把候选推到 `cleared` 终态时记录不删、待办随记录保留,由之后的结算清除;用户整体销毁状态目录属主动清理。降级到不认识该键的旧二进制:`strictObject` 拒(fail-closed)。
9. **不在本块**:`claim` 真实现(D2)、`CreationExtra` 真实现(D3)、`appendKeyed(first{region})` 的生产直连(D3)。

#### W0-33 D3a:purge 改写私有仓库历史与 purge journal 的 `personal` 记录(2026-12-05;R21-11.6、R20-3.8.3 / 3.8.5、W0-29、W0-31)

**状态**:D3a 落地的口径。保留冻结原文,以下列已授权的订正明确覆盖;未列出的条款不变。**只收紧**:purge 改写只会删除与重写历史,不新增任何候选内容。生产路径:真实端口 `createPersonalPurgePort`(`personal/purge-port.ts`)在部署组装处(`assemble-purge.ts`)经 `worker-entry.ts`(后台续做点)与 `purge.ts` 的 `subcommand`(前台 `rsi purge`)注入;`tick` 不注入,默认只做纯 fs 探测。能力键 `purge_personal_rewrite`(组装集、生产已接线集、`assemble-worker` 能力表三处一致)。

1. **journal**:`RsiPurgeJournal`(purge 变体)新增可选 `personal` 子对象(strict、`state` 判别):`frozen → reduced → planned_rewrite → rewritten → verified → cleaned`,另有 `absent`(私有仓库在 CAS 之前消失)。`plan_gen` 起于 1;E1(`reduced | planned_rewrite → frozen`)与 E2(`rewritten | verified → frozen`)回边 `plan_gen` 恰好 +1、`frozen` 只增不减、`old_head` 取新值;`verified → rewritten`(判据 e:物理对象仍在)同一 `plan_gen`、同一 `target_tip`。`frozen` = `{ids, paths, oids, shas}`(各自升序去重,上限 1000 / 8000 / 20000 / 4000,超限 = `frozen_set_too_large`,不截断)。`target_tip` 在 `planned_rewrite` 及之后非空、之前为 `null`;`verified` / `cleaned` 带快照 `{tip, refs_sha256, reflog_sha256, roots_sha256}`。阶段序列追加 `personal_rewritten`(在 `tainted` 之后、`signals_rewritten` 之前):**只有 `personal` 为 `cleaned | absent` 才能进入它及其后的阶段**(被阻时信号删除也停住)。无 `personal` 键的旧 journal 在 `done` 之前补跑(续做判据看 `personal.state`,不看阶段下标)。**parser 只管单份文档的有效性,转换合法性与所有权归 transition writer**(`writePurgeTransition`:唯一转换表、盘上必须仍是调用方期望的 prev,否则 `stale_prev`);`purge-journal.ts` 仍是 journal 的唯一写者。旧读取器(无 `personal` 键)对新 journal 的拒绝是 fail-closed 的预期行为。
2. **改写提交例外**:`commitPersonalRewrite`(`personal/commit.ts`)复用五 phase commit journal 与 `driveCommit`、`recoverCommitJournal`(恢复只比较引用 / 索引树与 journal 的 `old_head` / `new_commit`,**与祖先关系无关**,恢复从不自己 `update-ref`)。区别:不调 `commit-tree`——`target_tip` 是 R3 预先重建的悬空提交(**不是** `old_head` 的后代),只核对对象存在且其树等于 `target_tree`;运行时断言 `kind === 'purge_rewrite'`、必带 `beforeRefUpdate`、必持 `rsi/lock` 与 `personal/lock`;`old_head` 与当前 HEAD 不一致 → `cas_failed`(零写入)。登记进 `growth-sinks-arch` 层 ④:减影响类、仅 `purge-port.ts` 的 `planned` 调用。
3. **R0–R7**(`personal/purge-git.ts`,git 全经注入的 `ClosedGit`,**不是第四个 git 出口**,不 import `runSync`):R0 只有 `refs/heads/rsi` 且历史线性(`extra_refs` / `history_not_linear`);R1 扫描每个提交的 `lifecycle/*.json`,`F` = `source_proposal.run_id ∈ taint 目标 runs` 的候选 id(记录读不出 / 无法解析 → `history_unclassifiable`),冻结 `paths`(`target_paths` + `rules|pitfalls/<id>.md` + `lifecycle/<id>.json`)、任一提交里这些路径的 blob `oids`、`content_sha256` 集合;**`source_proposal` 缺失的记录不纳入 F,只作为 `provenance_unknown` 报告项**(owner 已定);R2 校验 F 的每个成员在权威记录里已是终态(否则暂态 `rollback_pending`;凭据与回滚由既有 taint 管线完成);R3 从最老提交起逐个重建:树去掉 F 路径,提交文本自己拼装(author / committer 两行**逐字复制**,丢弃 gpgsig / encoding 等扩展头),消息含 F 的 id 或 `content_sha256` 时**整条**替换为固定文案 `rsi: purge_rewrite redacted`,经 `hash-object -t commit -w --stdin` / `mktree -z --missing` 写入;同一输入得同一 `target_tip`(不依赖时钟 / 时区 / 环境);无法逐字复制(出现 U+FFFD)→ `history_unclassifiable`;R4 CAS(`commitPersonalRewrite`,CAS 前复核钩子重新发现 / 终态 / taint 目标 / 计划仍是盘上那份);R5 删伪引用、`reflog expire --expire=now --expire-unreachable=now --all`、`gc --prune=now`;R6 同一份快照上的判据:**a** 重新发现为空、**b** F 路径在任何提交的树里无条目、**c** 捕获的 `roots[]` 可达对象与 `frozen.oids` 无交集(例外:仅经**非 F、非 lifecycle 路径**共享的 blob 逐条列出为 `shared_blob_retained`,不算失败)、**d** 提交消息不含 F 的 id / sha、**e** `cat-file --batch-check` 旧对象 missing;快照变化重做,至多 3 次(`history_unstable`),e 不过 → R5 重试后 `gc_incomplete`;R7 删 F 的工作副本 `.state/rsi/candidates/<id>.json` 与已完成的回滚 journal(保留凭据 / 审计行 / effects 账)。**对外表述**:判据 a–e 成立 = 当前私有仓库的**引用、reflog 与对象库**里不再可达 / 不再存在 F 的内容;**不**声明备份、其它克隆、文件系统快照里的副本。
4. **stay 分类**(`PurgeStayCode`):暂态(引擎**返回**、不抛、不进熔断、journal 原样,下一轮再续):`lock_busy`、`rollback_pending`、`personal_busy`、`personal_unwired`。需人处置(后台抛 `purge_incomplete`——safety 类熔断;前台 `rsi purge` 一律以退出 3 报 `RSI_FAIL_CLOSED reason=purge_incomplete stay=<码>` 与一行固定文案 `RSI_HINT`):`diverged_after_rewrite`、`extra_refs`、`history_not_linear`、`history_unclassifiable`、`history_unstable`、`gc_incomplete`、`frozen_set_too_large`、`journal_recovery_diverged`、`personal_probe_failed`、`owner_changed`、`worktree_conflict`,以及本块新增的 `personal_repo_invalid`、`personal_repo_diverged`、`personal_record_invalid`。前台暂态 stay 同样以退出 3 报告(提示稍后重试 `--resume`)。hint 文案固定,不含路径 / id / 内容。
5. **缺省探测**:引擎未注入端口时只做纯 fs 探测 `lstat <HOME>/.local/share/agent-kit/personal/.git`:仅 `ENOENT` = 没有私有仓库(b5 既有路径零变化,不写任何 `personal` 键);其它错误 = `personal_probe_failed`(fail-closed);存在而未注入端口 = 暂态 `personal_unwired`。
6. **gc 引用语料**(owner 2026-12-04 定):`reflect --gc` 的引用语料加入私有仓库 `<HOME>/.local/share/agent-kit/personal/lifecycle/` 的文件名与文本(含 `source_proposal.run_id`)。目录不存在(`ENOENT`)= 无此来源;符号链接、非常规条目、其它读错误、`HOME` 非绝对路径 → `GC_REFERENCE_SCAN_FAILED`(退出 3,什么都不删)。只经 `read-fs`,`gc-plan.ts` 不 import `safe-fs`;只会让 gc 少删。
7. **验收 1 的补充(2026-12-05,只收紧)**:①R5 **每一轮**(含快照变化的重试轮)在清理前先复核两把锁,再**现读** tip 做 R0(无额外引用 / 线性)与祖先判定(`tip` 须为 `target_tip` 或其后代,否则 `diverged_after_rewrite`、不清理),E2 的 `old_head` 取这份已验证的现读 tip(清理后取的快照其 `tip` 与引用集合须仍是被授权的那份,否则本轮作废重试;E2 前快照须稳定)——入口时的 HEAD 不授权之后的破坏性清理(与允许外部 `git` 并发的边界同 W0-30 第 4 条:不遵守项目锁的外部写者在「检查 → 清理」之间的并发不在保证内);②R5 删伪引用用 `update-ref -d --no-deref`(符号 `ORIG_HEAD` 指向 `refs/heads/rsi` 时不得删掉真分支);③R6 的 `roots[]` 含 reflog 条目**两侧**的提交(旧侧经 `rev-list --no-walk --reflog <tip>`);④R7 `finalize` 收到两把真实锁句柄,删候选副本、删已完成回滚 journal 的每个写点之前复核(`lock_lost` / `PERSONAL_LOCK_LOST` 原样上抛,该写点不执行);候选副本是单文件边界(`candidates/` 须是真实目录,落在该路径上的须是普通文件,目录 / 符号链接 → fail-closed,不递归删除;锁复核紧贴删除);⑤`reflect --gc` 的私有语料路径从 HOME 起逐级 `lstat` 祖先,任一级为符号链接(含悬空)/ 非目录 / 读错 → `GC_REFERENCE_SCAN_FAILED`,仅某一级明确 `ENOENT` 才算无语料(HOME 本身是受信根,不检查它是否为链接——否则合法的符号链接 HOME 用户无法 gc);⑥purge 外层阶段的普通推进(`signals_rewritten` / `indexed` / `done`)经 transition writer(`stale_prev`),writer 拒绝向前跳级(唯一例外:无 `personal` 键的 journal 从 `tainted` 直达 `signals_rewritten`);初始化 / salvage / 旧 journal 兼容仍直接写;⑦`commitPersonalRewrite` 的具名 import 别名被架构门拒绝。
8. **E2 换代与共享别名(2026-12-06,只收紧)**:重新发现(`discover`)沿用旧一代 `frozen.paths`(与 `ids` 同为只增不减):记录已被改写掉后,后继提交写在冻结路径上的新 blob 也进新一代 `oids`(判据 e 的检查范围);判据 c 的「共享」别名只用 `ls-tree -z` 的精确路径,不解析 `rev-list --objects` 的显示名(含换行的路径会被截断)。R5 清掉 reflog 之前,冻结路径在 reflog 两侧可达提交里出现过、却不在 `oids` 里的 OID 先并入 F(换代回 R2,`old_head` 仍取已验证的现读 tip),再清理;该补收只取 blob、跳过无法无损表示的路径、不收 tip 树里仍活着的 OID(后者由判据 c 与 `shared` 管,并入 F 只会在同一 tip 上空转),冻结路径为空时不扫描。**其中「不收 tip 树里仍活着的 OID」一句由第 9 条撤销。**
9. **被清除内容不可读回的闭集判据(2026-12-06,只收紧;订正 / 补充第 3、7、8 条,未列出的不变)**。**动机**:第 1–8 条是按读回途径一条一条补出来的(验收评审每轮补一处漏一处);本条把「F 的内容不可再读回」写成闭集不变量:**下表是 purge 对「F 的内容可从私有仓库读回」的全部途径,每一行有且只有下列判据与阶段负责;表外的读回途径视为契约缺口,先改本条再改代码。**

   | 读回途径                                       | 判据                                                                                                                                                                                                                           | 阶段                            | journal 字段(持久化)                                      |
   | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- | --------------------------------------------------------- |
   | tip 树(工作树 / 索引见⑥)                       | a(重新发现为空)、b(F 路径在树里无条目,**含目录 / 空子树条目**)                                                                                                                                                                 | R3 重建、R4 CAS、R6             | `frozen.ids / paths`、`target_tip`                        |
   | `roots[]` 可达的全部历史提交的树               | a、b、c(`rev-list --objects` ∩ `frozen.oids`)                                                                                                                                                                                  | R6(同一份快照)                  | `frozen.*`、`verified.roots_sha256`                       |
   | reflog(两侧)与伪引用                           | 同上(`roots[]` 含两侧);R5 清理                                                                                                                                                                                                 | R5 前补扫(见下)、R5、R6         | `frozen.oids`(补扫结果换代并入)、`verified.reflog_sha256` |
   | 对象库 / pack(含 `.keep` 留住的、不可达的对象) | e(`cat-file --batch-check` 逐个 missing;共享 blob 除外)                                                                                                                                                                        | R6                              | `frozen.oids`(含下一行的旧提交 OID)                       |
   | 旧提交消息(含被整条脱敏的原提交)               | d(`roots[]` 可达提交的消息不含 F 的 id / sha)+ e(**消息含 F 的 id / sha 的原提交 OID** 随 `frozen.oids` 持久化,物理必须 missing)                                                                                               | R1 发现、R3 重建、R5 前补扫、R6 | `frozen.ids / shas / oids`                                |
   | R5 之前的 reflog 快照(清理会抹掉的证据)        | R5 前补扫:冻结路径在 `roots[]` 可达提交里出现过、却不在 `oids` 里的 blob OID(**不论 tip 里是否仍有别名**),以及 `roots[]` **可达提交**里不被 `refs/heads/rsi` 可达(只被 reflog 持有)、消息含 F 标识的提交 OID,一律并入 F 再清理 | R5 之前                         | `frozen.oids`                                             |
   | 与保留路径共享的 blob                          | c 的别名分类:别名只在非 F、非 `lifecycle/` 路径 → `shared_blob_retained`;经非 F 的 `lifecycle/` 路径可达 → **不可修复**(见④)                                                                                                   | R6                              | —                                                         |

   ①**R2 / CAS 前复核的「记录缺失」**:候选在 `head` 树里没有 `lifecycle/<id>.json` 时,**不得**直接当作终态。放行条件 = 该 id 在 `head` 可达历史里**一个版本也没有**(记录已被前一代改写移除,判据 a 同口径),**且 journal 记录已换过代(`plan_gen > 1`;第 1 代不可能发生过改写,「历史里从未出现」是外部重置 / 重定基线造成的,不是移除的证明 → 停留 `history_unclassifiable`,**2026-12-06 第 13 轮收紧**;`plan_gen > 1` 不区分 E1 / E2 换代,E1 换代前没有 CAS 的情形仍按本条放行,残留写入验收清单,精确前提需 journal 增字段,留 owner 拍板)**;否则取历史里**离 `head` 最近**的存在版本(沿父链自 `head` 向根遇到的第一个)判终态——非终态 → R2 停留 `rollback_pending`,CAS 前复核照旧 `member_not_terminal` → E1 回 R2(再由 R2 停留);该版本读不出 / 无法解析 → `history_unclassifiable`(与 R1 同口径)。只回溯「tip 里缺记录」的 id(记录在 tip 里的候选只读 tip 树,开销不变)。仅在 tip 删记录、候选文件仍在、从未见到终态的历史,不会被改写。
   ②**补扫不排除 tip 里仍活着的 OID**:第 8 条里「不收 tip 树里仍活着的 OID」**撤销**。reflog-only 提交写到冻结路径的 blob,即使 tip 另一条路径也引用它,仍并入 `frozen.oids`(换代回 R2,`old_head` 仍取已验证的现读 tip),再由判据 c 按别名分类:仅非 F、非 `lifecycle/` 的路径 → 共享,逐条列出;经非 F 的 `lifecycle/` 路径 → ④。不再以「tip 里活着」代替共享分类。
   ③**对象库声明**:「引用、reflog 与对象库里不再存在 F 的内容」包含**消息含 F 标识的旧提交对象**:R1 发现时,可达提交里消息含 F 的 id / `content_sha256` 的**原提交 OID** 并入 `frozen.oids`(与 blob OID 同一集合、同一上限);**R5 前补扫对 `roots[]`(含 reflog 两侧)可达提交里只被 reflog 持有、消息含 F 标识的提交同样并入**(R1 只看 `rsi` 可达历史;不要求它本身是 `roots[]` 的端点,reflog 里多提交后 `reset` 的中间祖先也在内)。**两处的关键词集合都是合并旧一代之后的 `frozen.ids` 与 `frozen.shas`**(E2 时记录已被改写移除,不能只用本轮新发现的那份)。判据 e 对它们同样要求物理 missing(被 `.keep` pack 等留住 → `gc_incomplete`)。**commit OID 没有路径别名,判据 c 命中 `frozen.oids` 时先按对象类型分流**:commit 不进入路径别名分类、不适用共享豁免,仍可达 → `reintroduced(object)`(可修复:重建会整条脱敏消息,走 E2);既无路径别名又不是 commit(blob / tree / tag,或类型读取失败)→ `history_unclassifiable`(fail-closed)。不收窄声明。
   ④**不可修复的别名固定停留**:判据 c 发现 F 的 blob 仍经**非 F 的 `lifecycle/` 路径**可达(改写只删 F 路径,删不掉它),且快照稳定 → 同一 tip 上**固定停留** `history_unclassifiable`:**不涨 `plan_gen`、不换代、不扩大删除**;`--resume` 结果不变(幂等),需人工处置。(可修复的再现 —— 别名在 F 路径上 —— 仍走 E2;同一 blob 同时经 F 路径与不可修复别名可达时**不可修复优先**:直接停留,不再多换一代;但判据 a——新的候选记录再现——先于它:新成员可能把别名变成 F 路径,仍走 E2。)
   ⑤**空子树**:R3 / R6 的树读取包含目录条目(`ls-tree -r -t`)。**冻结路径本身、或其下任何位置**是树条目(含空树)→ CAS 前 `history_unclassifiable`(与「冻结路径是目录」同一规则);**无关路径上、原本就是空树的条目原样保留**(改写只删 F 路径,不顺手改历史树);**因删除 F 路径而变空的父目录仍按现状消失**(原树里该目录非空,不是「原本空树」);判据 b 把冻结路径上的树条目也算作条目。
   ⑥**不在保证内的读回面**(如实写明,不另设判据):工作树 / 索引——入口与 CAS 前要求工作树干净(未跟踪文件也算脏 → `worktree_conflict`),CAS 的工作树同步由 `commitPersonalRewrite` 保证,R6 不另验;`.git` 下非引用的文本文件(`COMMIT_EDITMSG` / `MERGE_MSG` 等外部 git 留下的编辑缓存)——本契约内的写者不产生它们,外部 git 留下的不清理、不声明;对象库检查覆盖 F 的内容 blob 与消息含 F 标识的提交对象,**不单独追踪**仅含路径名的不可达 tree 对象(被 `.keep` pack 留住且 F 路径指向共享 blob 时,其中的路径名仍可读;极边缘,如实写明)。
   **验收(真 git,`test/rsi/purge-personal/retro-*.test.ts`;变异见 `test/rsi/v1-d3a-mutation-table.ts`)**:①`missing_record_with_nonterminal_history_not_rewritten`(对照:外部 git 直接删记录被基线检查拒绝 `external_git_record_delete_rejected_by_baseline`);②`reflog_only_blob_alive_at_ordinary_path_reported_shared` / `reflog_only_blob_alive_at_lifecycle_path_not_completed`;③`redacted_commit_kept_by_keep_pack_is_gc_incomplete` 、reflog-only 消息提交用例与『原提交仍可达 → `reintroduced(object)` 走 E2、不进共享分类』用例;④`e2_unrepairable_lifecycle_alias_stays_without_new_generation`;⑤`frozen_empty_subtree_rejected` / `unrelated_empty_subtree_preserved` / `rebuild_direct_empty_subtrees`。
   **对外表述不变**:当前私有仓库的引用、reflog 与对象库不再可达 / 不再存在 F 的内容;不声明备份、其它克隆、文件系统快照里的副本。

> **订正(D3d,2026-12-06)**:第 9 条①中「`plan_gen > 1` 不区分 E1 / E2 换代 …… 精确前提需 journal 增字段,留 owner 拍板」由 **W0-40 第 8 条**订正:journal 增 `personal.rewritten_once`,`nonTerminal` 的前提改取它(订正见 W0-40)。

#### W0-34 D3b:私有仓库建仓与 `.git` 0700、gitPath 接线(2026-12-04;R21-3.4 / 3.5、W0-5、W0-22 第 6 条、W0-24 第 7 条、W0-26 第 13 / 15 条、D v4 §6)

**状态**:D3b 落地的口径。保留 W0-5 / W0-22 / W0-24 原文,以下列条款补足「`.git` 收紧」与「gitPath 缺省」两处原文留给装配块的前置。**无迁移、无 schema 变更**;生产行为:`RSI_AUTO_PHASE` 恒 0,bootstrap 仍无生产调用方(S3 归 D3d),所以本块在生产里只改变「`.git` 宽于 0700 的既有私有仓库被写侧收紧」与「命令面的只读 git 路径缺省解析」。

1. **三处写侧收紧点**(都在持 `personal/lock` 的路径上,**一律先于 `checkRepoStructure`**,先 `assertLocks` 再写):①`bootstrapRepo` / `continueBootstrap` 在 `git init` 成功之后、写 `initialized` 之前;②`planned` + 非空目录分支(`git init` 已完成、journal 仍是 `planned` 的崩溃窗口)——**不先收紧则新增的 `git_dir_mode` 校验会把该窗口卡死**;③`openPersonalRepo` 的体检(及 `continueBootstrap` 的各阶段续做)。收紧 = 对 `.git` 目录 `O_NOFOLLOW|O_DIRECTORY` 打开、核对 dev:ino 与属主为当前 uid、**仅当组 / 其他位有任一权限时** `fchmod 0700`(`home-fs.tightenPersonalGitDir`,与 `tightenKitStateDir` 同一语义;审计只记真正 chmod 的那一次)。链接、非目录、属主非当前用户 → **不 chmod**,随后的结构校验给出结论。
2. **`RepoInvalidWhy` 加 `git_dir_mode`**(加法;`BootstrapStep` 不变):`.git` 是真实目录而组 / 其他位有权限 → 结构校验失败(`personal_repo_invalid` 熔断)。**读侧不得 chmod**:`inspectPersonalRepo` / `readRecordedPersonalFiles` / 命令入口不收紧、零写入,`.git` 宽时只报告 `git_dir_mode`(读命令呈 `unreadable`),直到写侧(持锁的 S1 / bootstrap / 提交)收紧。
3. **gitPath 缺省**:`productionAutoPorts`(读)与 `productionWritePorts`(写,锁外预读)的 git 路径缺省 = `resolveWiredGitPath()`——**只在 `RSI_PRODUCTION_WIRED_CAPS` 含 `gitdir_tight` 时**才解析固定候选(`resolveGitPath`,不查 PATH),否则 `null`(保持未装配,`unreadable(not_wired)`)。spawn 出口仍只在 `auto/deps.ts`(`productionGitSpawn`,eslint 限域不变)。显式给 `gitPath` 的测试缝不变。这满足 W0-24 第 7 条「装配块的前置核对项:确认 W2 初始化 / 体检已收紧 `.git`,再给 `gitPath`」。
4. **能力键**:`RSI_ASSEMBLY_CAPS` 新增 `gitdir_tight`、`gitpath_wired`,二者在本块**同时置真**(`PRODUCTION_CAPABILITY_TABLE` 与 `RSI_PRODUCTION_WIRED_CAPS` 逐项一致);`RSI_PHASE_REQUIRES.V1a` = 全集,因此只会更严。`fp_key` **不在本块**(`FpKeyPort.ensure` 的调用点归 D3d,实装才亮灯)。
5. **不承诺**:中间态(`git init` 之后、收紧之前)`.git` 随 umask 可能是 0755——父目录 0700 使他人不可穿越,这只是兜底而非结论;极端 umask(如 0277)下 `git init` / 提交本身可能失败,此时 fail-closed(不留下对他人开放的 `.git`,但不保证 git 能工作)。「purge 重写之后 `.git` 仍 0700」的交叉验收归 D3d。

**验收**(真 git,`test/rsi/d3b/*.test.ts`):`bootstrap_planned_nonempty_git_loose_tightens_then_resumes`、`bootstrap_after_git_init_tightens_before_initialized`、`git_dir_mode` 结构校验、读侧零写入(`read_side_loose_git_dir_reports_unreadable_zero_write`)、`foreign_owned_git_dir_not_touched`、umask 077 / 0277 / 022 三值、`resolveWiredGitPath` 在 `gitdir_tight` 缺席时不解析、`recorded_read_wired_after_tight`;变异见 `test/rsi/v1-d3b-mutation-table.ts`。

#### W0-35 D3c 生产事实端口、MarksStore / `worker-marks.json`、创建审计直连工厂与 near 分层延后(2026-12-05;R21-6.10、W0-28、W0-29、W0-30)

**状态**:D3c 落地的口径。只交**工厂与测试**,不改任何 `assemble-*.ts`、不置真任何能力键(`NEAR_ALGO.frozen` 仍 `false`,`PRODUCTION_CAPABILITY_TABLE` 不变);接线归 D3d。新工厂文件不在任何生产入口闭包里(`d3c-arch.test.ts` 守)。**唯一的生产行为变化**:`legacyKeyedEffects` 缺省 near 来源改为恒 `deferred`,所以 D3d 接线前,未注入 near 的真实装配里含黑名单的批次不再落账(见第 1 条过渡期说明),这是设计稿 §3.3 认可的过渡。无迁移。**已登记的残余(D3d / D3-nf 接线验收时核)**:①延后批次的重放依赖**当前** HEAD 仍含该原子文件且正文哈希一致,HEAD 推进后内容消失则该批持续 `head_absent` / `head_content_mismatch`(不会错写,只是不落);②近似判定先于存储端的同键幂等检查,已落地批次在 near 不可用时会被报 `deferred`(账不受影响);③旧版 `near_fp = []` 已落地的同键批次在 near 就绪后重放是否触发 `key_conflict`,本块未验证;④`MarksStore` 工厂只拒空锁数组,「两把具名锁」由装配保证。

1. **near 分层延后(取代「含黑名单批次 `near_fp = []`」)**:只有含 `blacklist_veto` 的批次才向 `NearFpSource.forVeto(rec)` 取判定(`ready{near}` / `deferred{why}`);缺省来源 `DEFERRING_NEAR_SOURCE` 恒 `deferred`,**绝不以 `[]` 占位**。`deferred` = 整批延后(返回旧枚举 `'deferred'`,账 / 用户否决端口不动),层记录为非待对账、`cause = near_fp_deferred:<why>`;只有墓碑 / 冷却的批次保持显式 `near_fp: []`(与改前逐字节一致)。除丢锁(任何 `RsiLockError`,或 `code = PERSONAL_LOCK_LOST`)原样上抛外,来源的任何失败 = `deferred`。来源返回值跨边界运行时校验(`isValidNearFp`:≤ 64 项、8 位小写十六进制、严格升序去重)。`recoverTerminalEffects` 两遍都经同一适配器,能力就绪后重算并以同键落地;`near_fp = []` 的历史项在匹配时恒只精确(不当近似保护)。**过渡期说明**(订正见 W0-50:已冻结,此过渡期结束):冻结前(`frozen = false`)含黑名单的批次一律延后,用户在生产里不会看到黑名单落地(`veto` 命令终态路径退出码 1「否决未落地」,凭据照写;影子候选路径 `effects=deferred`)。修订 W0-28 第 5 条的措辞:「`near_fp` 由适配器写 `[]`」不再成立。
2. **`MarksStore` / `.state/rsi/worker-marks.json`**:0600、≤ 1 KiB、strict schema(`RsiWorkerMarksSchema`,snake_case),与 `entry-gen.json` 是两个文件。缺失 = `null`;存在但不合规 = 抛 `StoreError('state_invalid')`(绝不当 `null`);写 = 先校验 → 复核全部锁 → 临时文件 → 复核锁 → rename,失败清临时文件;`held` 为空 = 装配错误。
3. **`UserVetoPort` 唯一调用者 = `effects-adapter.ts`**(`d3c-arch.test.ts` AST 守)。
4. **创建审计直连**:`appendKeyed` 生产工厂——区域已 `stamped` / `source_committed` 且每行 `at` = 区域 stamp 时走 `first{region}`,否则走 `replay`(`source = entry:<id>:<idem_key>`);缺键 `audit_key_missing`、键冲突 `audit_key_conflict`;无键 `append` 恒抛。
5. **FactsProvider 生产读适配器**:账读(`store/effects-ledger-reader.ts`)、HEAD 原子文件读(经受限只读 git 端口;不存在 = `null`,其余读失败 = 抛)、污染输入(`missing` / `unreadable` / `invalid` 一律抛);`holdFacts()` 恒两个 `unavailable` 码并记 `triggers_partial`(日志失败不影响判定)。

> **订正(D3d,2026-12-06)**:「已登记的残余」①–④ 的处置、「接线归 D3d」的 near 两处装配点、创建审计直连的单来源批次约束与 `MarksStore` 两把具名锁的装配保证,见 **W0-40 第 9、10 条**(订正见 W0-40)。

#### W0-36 项目归属的身份比较不再含磁盘设备号(2026-12-05;订正 R20-4.3,取代其 `(dev, ino)` 比较;B3c-4、B3c-11 不变)

**状态**:修复口径。已发布条款(R20-4.3、§20.14 B3c-4 / B3c-11)原文不改,以下列条款覆盖;未列出的不变。**动机**:`stat` 的 `dev` 在 macOS 重启后会变,而目录与 `ino` 都没变;原判据把这类项目全判 U 且无自动恢复(2026-12-04 手动 `--rebuild-index` 后 U 信号 13174 → 128)。**迁移**:无(`projects.json` 的 schema 不变,`dev` 字段保留)。

1. **取代**「U 的判据:其 `(dev, ino)` 与记录不同」:改为**其 `ino` 与记录不同**。`dev` 不再参与归属比较。U 的其余判据(realpath 与记录逐字节不等、根全不存在、探测失败、盐 / counts / 索引问题)与 X > U > P 的优先级不变。
2. **记录跟随**:L0 的 `updateIndex` 对同 key 同 path 的根,`ino` 一致而 `dev` 不同 → 把记录的 `dev` 改成观测值并刷新 `last_seen`(只改 `dev`,不追加第二条根);`ino` 不同(目录被换过)仍完全不动,仍判 U,只有 `--rebuild-index` 能重新认定。
3. **安全底线不降**:目录被删后重建 / 换成别的目录(`ino` 不同)、路径经由别的写法(realpath 不等)、根探测不到,仍判 U;不论 `dev` 是否同时变化。
4. **已知残余(如实写明)**:换卷后若新卷挂在原挂载点、同路径上恰有相同 `ino` 的对象(归属探测不核对它是否为目录),现在判 P(以前靠 `dev` 区分),L0 随后会把记录的 `dev` 跟随更新;这是本条明示的取舍,不另行补救。
5. **多根项目只保证当前最近根**(验收评审补):归属只按 `last_seen` 最新的那条根判定(既有 `latestRoot` 规则不变)。若最近根被换(`ino` 不同)而旧根只有 `dev` 变化,L0 下一轮只观测到旧根时会按第 2 条刷新旧根的 `dev` 与 `last_seen`,旧根成为最近根,该 key 随之判 P;被换的那条根记录仍冻结不动。旧口径下这组输入一直判 U。这是第 2 条与 `latestRoot` 叠加的结果,接受:旧根确实还是同一目录。
6. **不在本条范围**:`state.ts` / `confirm.ts` 的仓库身份(`repo_dev_ino`)、`owner_repo_fp` 等其它含 `dev` 的比较不变(同类重启问题另议);运行内「开始时 vs 最终复核」对 `(dev, ino)` 的前后比较(digest / ingest)不变,同一次运行内 `dev` 不会变。

#### W0-37 JV-1:厂商由 kit 实际调用的模型、或宿主自己写进会话文件的模型推出,停用人工键入厂商(2026-12-05 立,2026-12-06 改写;订正 R20-18.1 / 18.5 / 18.6 / 18.11、取代 N4 手填部分;R20-16.20、R20-18.17、R20-18.21)

**状态**:owner 2026-12-04 原话:「以后不用自己填 根据模型判断就行了」;2026-12-06 在「会话提案停用 / 保留一键确认 / 宿主记录推厂商」三案中选定**宿主记录推厂商**(原话:「从 Claude Code 自己写进会话文件的模型字段推厂商,不认 agent 自报。代价:要把提案和产出它的会话关联起来,多约 1–2 人日。本机同一用户的进程能改会话文件,所以这比 kit 亲自调用模型弱一档,契约里要写明。」)。保留冻结原文(R20-18 与 N4i-n 一字不改),以已授权的订正明确覆盖下列条款;未列出的条款不变。**不放宽既有判据**:`proven` 与 `self_confirmed` 的口径不变,只在二者之间新增一档证据。无迁移;`Proposal.reflector` 追加两个可选键(add-only,旧提案没有它们 = 「无来源」)。编号 37 固定(36 由并行块占用,合并时排序)。

1. **厂商的来源只有两处,都不是 agent 自报**:① **kit 实际调用的模型**(`proven`):反思器取 `reflect --run-llm` 交给后端的 `backend` / `provider` / `model`,评审取 `judge --run-llm` **最后一跳**实际交给后端的 `model`,`vendorEvidence` 对记录里的 `vendor` 自报值一律复算,不符 → `REFLECTOR_VENDOR_MISMATCH` / `JUDGE_VENDOR_UNPROVEN`;② **宿主记录**(`host_recorded`,仅反思器侧、仅 `session_declared` 提案):Claude Code 自己写进会话文件(`~/.claude/projects/<项目>/<会话 uuid>.jsonl`)里 assistant 行的 `message.model`。记录里的 `vendor` 字符串、`session_declared` 的 `backend` / `model: undeclared`、`declared.*`、agent 在输出文本里写的任何「model」字样都是**自报,只作参考,不是放行依据**;自报与证据不符时以证据为准。覆盖层 `vendor_overrides` 追加的模型族推出的厂商仍不是证据(`isCrossVendor` 要求两侧都是 `BUILTIN_VENDORS`),推不出 / `unknown` / 覆盖层家族 = 不可证明 → fail-closed。**边界如实写明**:①「实际调用的模型」指 kit 传给后端 CLI 的参数,**不证明上游实际服务的模型或端点**(用户级路由可改写,见 `cli-pi.ts` 头注);②固定厂商的后端(`claude` CLI → anthropic、`codex` 缺省 provider → openai)按后端本身推出,模型串推不出时不改变这一点,这是 R0 厂商表的既有口径,JV-1 不改;**但宿主记录不借这一口径**:宿主记录的厂商只按模型族推(`deriveVendor` 以 `backend = pi` 的口径,即看不出就是 `unknown`),所以 Claude Code 写了一个陌生模型串不会被默认记成 anthropic。
2. **证据层级与位置(`VENDOR_TIERS = proven > host_recorded > self_confirmed > none`)**:`host_recorded` 在 `proven` 之下、`self_confirmed` 之上。理由:它的来源是宿主程序写的字段而不是某个人 / agent 的陈述,优于 N4 的「用户键入厂商名」;但读的是本机文件,**同 UID 的进程能改会话文件,也能改提案文件里的 `host_recorded`**(`binding_sha256` 是无密钥哈希,只防误改与搬运,不是签名),**比 kit 亲自调用模型弱一档**,所以不得与 `proven` 混称:报告 / PR 描述 / 屏幕标签对宿主记录的一侧给固定的 `HOST_RECORDED_LABEL_REFLECTOR`,不再出现「kit 复算证明」措辞(`VENDOR_PROVEN_LABEL` 仅在两侧都是 `proven` 时出现)。配对判据不变:两侧都有层级(`proven` / `host_recorded` / `self_confirmed`)、都是内置厂商、可证明不同;`judge --run-llm` 逐跳把 `host_recorded` 与 `self_confirmed` 同样视为反思器厂商可用。**一份提案同时有有效 `host_recorded` 与 `confirmed` 时取 `host_recorded`**;**有 `host_recorded` 但无效 → `none` + `REFLECTOR_HOST_RECORD_INVALID`,不回退到 `confirmed`**(记录被动过,整体不放行)。`confirmed` 的绑定哈希不含 `host_session` / `host_recorded`,回填指针不会让存量确认失效。
3. **提案字段与读取(schema add-only)**:`reflector.host_session = {host: 'claude_code', session_id (32 位小写十六进制 = 宿主 uuid 去连字符), window_from, window_to}`(产出提案的会话与读取窗口,指针)与 `reflector.host_recorded = {vendor, models[1..8], session_id, method: 'host_session_file', recorded_at, kit_version, binding_sha256}`(读取结果),都只允许出现在 `session_declared` 提案上(否则 schema 失败 / `GUARD_PROPOSAL_CONFIRM_INVALID`),`host_recorded.session_id` 必须等于 `host_session.session_id`。CI 没有会话文件:CI 与本地跑同一份纯函数 `vendorEvidence`,只核结构、厂商与模型族一致、绑定哈希,不重读文件(与 N4 的 `confirmed` 同一模式)。**读取规则(`src/host/claude-session.ts`,IO 在端口之后,生产装配只在导出的 `command`)**:会话 id 取 `CLAUDE_CODE_SESSION_ID`(严格 uuid 形状,先校验再进路径),**它只是查找线索,不是绑定**;**会话根的 HOME 取账号库(`getAccountHome()` = `os.userInfo().homedir`),不看 `$HOME` / `KIT_REAL_HOME_OVERRIDE`**(环境变量由调用方控制,不得让它决定去哪读证据);文件只在会话根下的真目录里找 `<uuid>.jsonl`,恰好一个命中(0 → `not_found`,≥2 → `ambiguous_session`);会话根、项目目录、会话文件、`<uuid>` 目录、`subagents` 目录与文件任一是符号链接 → 不读;`O_NOFOLLOW` + 句柄 fstat、单行 16 MiB、单文件 256 MiB、总 512 MiB、子代理文件 ≤ 64 的上限,超限 → `too_large` / `too_many_files`;只取 `type = assistant` 且时间戳落在窗口内的行的 `message.model`(用户行、附件行、assistant 文本里的 `"model"` 字样都不算;`<synthetic>` 占位跳过;模型只用结构化 JSON 解析取字段,不做文本匹配);窗口内零条 → `no_assistant_in_window`;**会话绑定(2026-12-06 收紧,读取端口的必填参数,没有「不绑定」的调用方式)**:被读会话在**锚点窗口**内必须有宿主写的 `type = user` 行,其 `message.content[]` 里 `type = tool_result` 的文本(字符串或 `{type:'text', text}` 数组)含该提案的**锚点值**,且命中行自己的 `sessionId` 等于被读会话(主会话与 `subagents/*.jsonl` 一并扫);否则 → `anchor_not_found`,**不写 `host_recorded`、不放行**(提案只留指针,落在既有的 `REFLECTOR_SESSION_DECLARED` / `none`,不新增稳定码;`REFLECTOR_HOST_RECORD_INVALID` 仍只用于「已写下的记录失效」)。锚点值与窗口:ingest = 本次 `digest_id`(`d_` + 16 位十六进制),窗口 = 取样窗口(digest 签发前 60 秒 → ingest 时刻);回填 = 提案的 `run_id`(只认 `run=<id>` 或 `"run_id":"<id>"` 两种 kit 输出形态),窗口 = [run 时间戳, +10 分钟](ingest 的输出在 ingest 之后才写进会话,所以回填的锚点窗口晚于取样窗口)。匹配是对**已结构化取出的 tool_result 文本**做整 token 比较(id 前后不得再接 `[A-Za-z0-9._-]`),不对原始行做子串匹配。**不算**绑定的:assistant 行的文本与 `tool_use` 输入(模型自己写的,与「assistant 文本不算」同理;agent 在命令行里写 `--digest <id>` 也不构成绑定)、`user` 行里非 `tool_result` 的文本块(用户输入)、`attachment` / `api-request-blob` 等其它行、锚点窗口外的行、`sessionId` 不是被读会话的行;窗口内行的 `sessionId` 与请求不符 → `session_mismatch`;坏行 → `bad_line`(只容忍**没有换行终止**的最后一行:活文件正在写;已换行终止的坏行是真坏了);任何读取失败 → 不写 `host_recorded`、不放行(提案只留指针,ingest 照常成功)。**窗口**:ingest 取 `[digest 签发时间 − 60 秒, 现在]`;回填取 `[run 时间戳 − 15 分钟, run 时间戳]`。**多模型策略(与最初草案的「多个不同模型 → 不放行」有意不同,owner 可一行收紧)**:窗口内(主会话 + 子代理转录)出现的全部模型都必须推出**同一个内置厂商**才算(`vendorOfHostModels`);混合厂商 / 任一不认识 / 超过 8 个 → 不放行。理由:本机常规用法是 opus 主会话 + sonnet 子代理,按「单一模型」判会让真实窗口永远过不了;跨厂商才是本机制要防的事。只有 `--agent claude` 记录;`codex` / `pi` 宿主虽有模型字段,但没有经核对的会话句柄来源,**未实现,fail-closed**(环境里残留的 Claude 会话 id 不给别的 agent 背书)。
4. **停用人工键入**(订正 R20-18.5 / 18.6 / 18.11 的 `--write` 部分,**本条保留**):`judge --ingest - --run <id> --write`(含 `--replace`)与 `judge --confirm-reflector … --write` 在参数校验通过后**一律**退出 2,`JUDGE_USAGE reason=manual_vendor_retired`;在 handler 内先于打开控制终端、读 stdin、读任何文件 / 配置、取锁,零写入,会话 agent 与用户都不再被要求键入厂商名。参数错误的既有优先级不变。`--ingest` 干跑不变。新子码登记为 `JUDGE_USAGE_REASONS_W037`(`src/contracts/judge-ingest.ts`),**不并入** R20-18.22 表逐行对拍的原枚举;`host_proposal_unknown` 同属此集合。**`legacyTtyWrite` 保留**(决定):它只是工厂选项,仅旧 N4 写入流的单测注入,生产入口 `command` 与 `src/cli.ts` 路由恒停用(`test/judge/ingest/jv1-retired.test.ts` 钉住,且不得在 `src/` 其它位置设置);删除它要连带删掉 N4 写入流的单测与 N4 变异表里依赖它的条目,收益只是少一个选项而代价是丢掉对存量 `confirmed` 写入格式的回归保护,故不删。
5. **存量提案的处理(回填命令)**:新增 `judge --record-host --run <id> [--proposal <id>]... [--write] [--json]`。**缺省只读**(不取锁、零写入,只报告每份提案的 `would_record` / `already` / `skipped` / `unresolved` 与原因);`--write` 才写,走 `withRsiWriterLock` 取得的锁 + `writeProposal` 的临时文件 + rename + 回读比对,写前核一次「只多了 `host_session` / `host_recorded`,其余字段值不变」(`assertOnlyHostKeysChanged`,比较的是字段值:YAML 整份重新序列化,注释与排版可能变化),写后回读并与预期序列化比对(不一致 → `JUDGE_FAIL_CLOSED state_invalid`,该条不计成功)。不碰终端、不读 stdin(与已停用的人工键入无关)。**范围**:只覆盖裁决规则能加载的提案(`loadRunEntries` 的 `loaded`,即单目标 `add`);载入器归入 `unsupported` 的合法提案不在回填范围——默认报告不列、显式 `--proposal` 指到它会报 `host_proposal_unknown`,都不写、不放行(自评评审 r4 指出,按现状写明,不扩范围)。对每份 `session_declared` 提案:已有 `reflector.confirmed` → `skipped`(存量确认沿用,不改);已有有效 `host_recorded` → `already`;`run_id` 读不出时间戳 → `skipped`;有 `host_session` 指针 → 按它的会话与窗口重读,**指针同样要过第 3 条的会话绑定**(锚点 = 提案的 `run_id`,窗口 [run 时间戳, +10 分钟];提案没存 digest id,新增字段要改 schema,不在本条范围),指针指向的会话里没有含 `run=<id>` 的宿主工具结果 → `unresolved`(`anchor_not_found`),不能靠指针绕过绑定;否则按 `run_id` 里的时间戳,在会话根里找**唯一**的会话——该会话的工具结果(`user` 行里宿主写的 `tool_result`,不是 assistant 文本)含 `run=<id>` 或 `"run_id":"<id>"`,窗口 `[run 时间戳, +10 分钟]`,且命中行自己的 `sessionId` 须等于所在文件的会话——找不到 / 不唯一 / 读不出 / 推不出厂商 → `unresolved`,**不写、不放行**。定位只缩小候选,厂商仍只来自该会话文件里的模型字段。**已知局限**:宿主写的 `tool_result` 外壳不证明里面的文字来自 kit(任何输出了 `run=<id>` 的工具调用都会命中),提案也没有记录产出它的 agent 种类,所以「唯一文本命中」是尽力而为的关联,不是证明;**误配的后果**:被选中的会话用了什么模型就记成什么——例如外层 Claude 会话调用了别家 agent 并拿到它返回的真实 run id,提案实际由别家产出却被记成 Claude 的厂商,同厂商的裁判就可能被算成跨厂商。这比 ingest 时的记录(`--agent claude` 加窗口)更弱,**回填得到的 `host_recorded` 只应视为尽力而为的存量处理**;它不绕过晋升的人工审批,但 owner 若不接受这一档,存量提案应保持 `none` 并改走 `reflect --run-llm`(`--record-host` 缺省干跑,不写就没有这一档)。**如实登记**:三份存量暂存提案能否回填取决于会话文件是否仍在本机、窗口内是否同厂商;回填不到的保持 `none`,须改走 `reflect --run-llm` 重新产出。
6. **会话提案与裁决**:`session_declared` 提案无 `host_recorded` 且无有效 `confirmed` 时仍是 `none`(`REFLECTOR_SESSION_DECLARED`),不能过 `judge --run-llm` 与晋升判据;`judge --ingest` 的 `session_confirmed` 裁决只读沿用,不再新写。**存量兼容(只读)**:已按 R20-18 写入的 `reflector.confirmed` 与 `judge.provenance = session_confirmed` 记录继续按 R20-18 原口径读取与判定(不迁移、不改写、不删除);两者的 binding 是无密钥哈希,不可能区分「当年用户键入」与「手写伪造」,故只能整体沿用,本条选择沿用。
7. **残余风险(如实登记,威胁模型沿用 R21-1.8:同 UID 进程在威胁模型之外)**:① 同 UID 进程能改会话文件或直接改提案里的 `host_recorded`(含重算 `binding_sha256`),所以 `host_recorded` 只是比自报强的「宿主证据」,不是签名;② `CLAUDE_CODE_SESSION_ID` 由调用 `reflect --ingest` 的进程环境给出,是 agent 可传的值,但**不再单独决定读哪个会话的结论**:第 3 条的会话绑定要求被指向的会话在窗口内有宿主写的、含该 digest id 的工具结果行,所以诚实运行下的误指(继承旧环境变量、嵌套 shell、并发会话)全部 fail-closed(`anchor_not_found` → `none`)。**残余**:绑定证明的是「该会话的宿主记过一条显示这个 digest id 的工具结果」,不是「该会话写了提案」——一个**也**显示过这个 id 的会话(并发会话共用同一个 digest 输出、agent 另起嵌套会话把 id echo 回外层的工具结果、外层 Claude 的 Bash 结果里透出别家 agent 的输出)仍可被指向,此时按那个会话的模型记录;要做到这一点必须先拿到 digest id 并让它出现在目标会话的工具结果里,比「只改环境变量」多一步,但不是不可能;「故意改会话文件」归①;窗口与「`--agent claude`」仍是额外缓解;③ 从 Claude shell 里启动的 codex / pi 继承该环境变量,靠 `--agent claude` 与窗口缓解;④ 不证明上游实际服务的模型(同 1 的①)。
8. **验收**:`test/contracts/jv1-host-recorded.test.ts`(层级与放行、宿主模型胜过自报、同厂商不放行、无效记录一律 `none`、不回退 `confirmed`、本地与 CI 同口径、标签诚实)、`test/host/claude-session.test.ts`(读取边界:缺文件 / 符号链接 / 超限 / 多模型 / 窗口 / 注入的「model」文本 / `<synthetic>` / 会话绑定 / 回填定位)、`test/host/jv1-session-redirect.test.ts`(指针被指向别的会话:真读取器 + `vendorEvidence` 实证;含钉住的残余)、`test/rsi/jv1-host-ingest.test.ts`(ingest 落盘)、`test/judge/ingest/jv1-record-host.test.ts`(回填服务与命令)、`test/guards/jv1-host-path-guard.test.ts`(CI 结构校验)、`test/contracts/jv1-vendor-source.test.ts` 与 `test/judge/ingest/jv1-retired.test.ts`(沿用);变异表 `test/rsi/v1-jv1-mutation-table.ts`(结果由主代理回填;旧条目重新核对锚点)。新稳定码:`REFLECTOR_HOST_RECORD_INVALID`(C5 reason,CI 映射到同名 `GUARD` 侧码,见 `C5_CI_CODES`)。

#### W0-38 确认记录的仓库身份比较不再含磁盘设备号(2026-12-06;订正 R20-1.5 ③;授权门)

**状态**:订正已定。已发布条款(R20-1.5 ③)原文不改,以下列条款覆盖;未列出的不变。**owner 决定**(2026-12-06 选择框原文):「只比文件编号和路径(推荐)——和 FIX-2 同一口径:设备号变了但目录的文件编号和真实路径都没变,就仍算有效。真换了目录仍会失效、要你重新确认。代价:改的是契约 R20-1.5 里的确认失效条件,属于授权门,要出订正。」**动机**:`stat` 的 `dev` 在 macOS 重启后会变而目录没变,原 ③ 把这种情况判为 `repo_changed`,要 owner 重新确认。**迁移**:无(`confirm.repo_dev_ino` 的 schema 不变,存量记录照常解析,`dev` 字段保留但不再比较)。口径与 W0-36(项目归属)一致。

1. **取代** R20-1.5 ③ 的「`repo` 的 `realpath` 或 `(dev, ino)` 与确认时不同」:改为「`repo` 的 `realpath`(`repo_sha256`)或 `ino` 与确认时不同」。`dev` 不参与。
2. **授权门不放宽**:真换了目录(`ino` 不同)、路径不同(`realpath` 哈希不同),不论 `dev` 是否同时变化,仍判 `repo_changed`、退回 `armed`、须重新 `rsi confirm`。①②④⑤⑥ 的判据与 `confirmInvalidReason` 的判定顺序(①②③④⑤)不变;`dev` 变化不掩盖也不制造其它失效原因。
3. **不跟随更新**:有效确认记录里的 `repo_dev_ino.dev` 不被回写成新值(确认记录只由 `rsi confirm` 写入,R20-1.5);下次重新确认时按当时的 `stat` 写入。
4. **已知残余(如实写明)**:换卷后若新卷挂在原路径、同路径上恰有相同 `ino` 的目录,现在被当成同一个仓库,确认仍有效(以前靠 `dev` 区分);与 W0-36 第 4 条同类,是本条明示的取舍,不另行补救。
5. **不在本条范围**:`owner_repo_fp`(`sha256(realpath ⏎ dev ⏎ ino)`,R21-3.2)与 `confirm` 展示指纹(`displayFingerprint`,含 `repo_dev_ino`,仅 `rsi confirm` 同一次运行内比对)等其它含 `dev` 的比较不变。

#### W0-39 其余跨重启持久化的身份比较不再含磁盘设备号(2026-12-06;订正 R21-3.2、R20-16.4、R20-6.9 游标「未改动」判据;承 W0-36、W0-38)

**状态**:订正已定。已发布条款原文不改,以下列条款覆盖;未列出的不变。**口径**:owner 2026-12-06 选择框对 W0-38 定的原文——「只比文件编号和路径——设备号变了但目录的文件编号和真实路径都没变,就仍算有效。真换了目录仍会失效」——由主代理(同日)定为其余同类比较同一口径;本条不是新的 owner 决定。**动机**:`stat` 的 `dev` 在 macOS 重启后会变而目录 / 文件没变;下列三处把 `dev` 写进磁盘后跨重启再比较。**判据**:只有「落盘后跨进程 / 跨重启再比较」的才改;同一次运行内的前后比较(`RunBinding` / `armedBinding` 检查点、`displayFingerprint`、digest / ingest 的开始与最终复核、`confirm` 的 STOP 复核、`UserMarkerStamp`、信号库 / 文件的 TOCTOU 复核、`home-fs` 的 `pinned`)不改,同一次运行内 `dev` 不会变。

1. **`owner_repo_fp`(R21-3.2,`head.json`)**:新算法 = `sha256("owner-repo-fp/v2" ⏎ realpath ⏎ ino)` 前 16 位十六进制(格式、长度、schema 不变;前缀把原像与旧算法分开,旧原像以 `/` 起头)。**写入一律用新值**。**比较**(`classifyRepo`,R21-3.5 ④)接受两种记录值:新值,或「旧算法(`sha256(realpath ⏎ dev ⏎ ino)`)按**当前** `dev` 算出的值」——后者成立即记录时与现在的 realpath、dev、ino 三项全等,接受它不比旧口径放宽、也不比新口径放宽。旧值只在装配处按当前 `dev` 现算后以 `PersonalRepoDeps.ownerRepoFpLegacy` 注入;未注入 = 只认新值。
2. **存量升级**:`openPersonalRepo` 情形 ① 的既有写盘分支(持 `personal/lock`、复核锁之后;该分支本来就在 HEAD 前进时改写 `head.json`)增加一条触发条件:记录的 `owner_repo_fp` 不等于当前新值(即记录是被第 1 条接受的旧值)→ 同一次写入把它换成新值,`head` 取当前 HEAD。另有一处:`rebase-baseline`(不带 `--adopt-owner`)改写 `head.json` 时,记录的 `owner_repo_fp` 若等于上述「旧算法按当前 `dev` 算出的值」,同次写入换成新值(只迁移已通过当前旧值匹配的记录,不换主;其它值原样保留)。不新增其它写盘入口;情形 ②③④ 不写(④ 的判定分支不写 `head.json`,测试逐字节核对;不改变判定之前既有的 journal 恢复语义——恢复可能先写 `head.json` 再返回 ④,与本条无关)。`rebase-baseline --adopt-owner` 的续跑判据(`headRewritten(owner)`)仍严格等于当前新值。
3. **安全底线不降**:真换目录(`ino` 不同)、路径经别的写法(realpath 不同)、`dev` 与 `ino` 同时变,新值与旧值都对不上,仍判情形 ④(`personal_owner_changed`);④ 不写 `head.json`。
4. **`session_policy_fp`(R20-16.4,digest 记录里 24 小时)**:`[rsi] repo` 一项由 `(dev, ino)` 改为 realpath 哈希(`repo_sha256`)与 `ino`(与 W0-38 同口径「只比文件编号和路径」;验收评审补:只含 `ino` 时,切到另一卷上异路径、同 inode 号的目录不会让在途 digest 失效);不做旧值双接受。**迁移**:升级后在途 digest 的指纹与新算法对不上,ingest 退 `digest_policy_changed` 并删该 digest、观察性作废(R20-16.12 ②)也会删它——fail-closed 方向,重新 `rsi digest` 即恢复,最多影响 24 小时内已发未用的 digest 一次。
5. **L0 游标文件条目(R20-6.9 游标,`cursor.json`)**:「未改动」= `size`、`mtime_ms`、`ino` 与 `agent`、`epoch` 全等;`dev` 不再参与(取代 R20 该处的「`size`、`mtime_ms`、`dev`、`ino` 全等」)。条目的 `dev` 字段仍照常写入、解析,只是不再比较。文件被换(`ino` 不同)仍算改动。
6. **已知残余(如实写明)**:①换卷后新卷挂在原路径、同路径上恰有相同 `ino` 的目录(游标:同 `size`、`mtime_ms`、`ino` 的文件),现在被当成同一个——与 W0-36 第 4 条、W0-38 第 4 条同类,是明示取舍,不另行补救。②**升级前已经重启过**的存量 `owner_repo_fp` 旧值记录:记录里的 `dev` 已是旧号,第 1 条的「旧值按当前 `dev`」对不上,仍判情形 ④,须一次 `rsi auto rebase-baseline --adopt-owner`(此后是新值,重启不再失配);无法自动恢复(哈希不可逆)。③游标一次性:升级前写下的条目不受影响(`dev` 被忽略),不存在一次性全量重读。
7. **不在本条范围**:`confirm.repo_dev_ino`(W0-38 已处理)、项目索引根的 `dev`(W0-36 已处理)、`ino` 的前后复核等运行内比较;游标的 `fingerprint`(不含仓库身份)与 `RunBinding`(只在一次运行内比较、不落盘)核对后无需改动。

#### W0-40 D3d:S3 阶段、创建放行、W9b 接线、生产事实适配器补全与 D3a 遗留收紧(2026-12-06;订正 W0-30 第 1 / 8 / 9 条、W0-31 第 6 条、W0-33 第 9 条①、W0-35 残余 ①–④;R21-6.10、R21-4.1 创建行、W0-28、W0-29)

**状态**:D3d 落地的口径(编号为本块定号;已发布条款原文不改,在原处加「订正见 W0-40」)。保留冻结原文,以下列条款明确覆盖;未列出的不变。**生产零行为变化**:`RSI_AUTO_PHASE` 恒 0,个人步不被调用;`near_fp_producer` 仍假(`NEAR_ALGO.frozen = false`),创建**不依赖** near 冻结(创建的 `extra` 位不含 near;含黑名单的批次在冻结前照旧 `deferred`,W0-35 第 1 条)。无迁移。

1. **`GrowthClaimPort.claim` 真实现归 D3d(订正 W0-30 第 1、9 条「真实现归 D2」)**。`GrowthStage.ops = {bootstrap, candidate_create}`;`claim` 的类型联合仍是 `{candidate_create, shadow_to_canary, deploy_inject}`(无 `bootstrap`),真实现内:`evaluateGrowth` → `checkGrowthVeto` → 返回钩子;钩子在 `update-ref` 之前调 `requireGrowth`,`StaleGrowth` 一律转成 `BeforeRefUpdateDenied`(提交底座返回 `denied`,引用不动)。`shadow_to_canary` / `deploy_inject` 不在 `stage.ops` → `growth_unwired`(拒,零读口调用);`gates_passed` 事件按 W0-30 第 2 条映射到 `candidate_create` op(proposed → shadow 走它,不是 `shadow_to_canary`)。`claim` 与提交之间**不得出现任何被 `writeAdapter` 包装的写**(否则 `gen_changed`)。D2 只补 `grant` / `admission` / `shadow_to_canary` / `deploy_inject` 的 op 与汇点,不再重做骨架。
2. **S3 的位置与运行条件**:`PersonalStageDeps.steps.growth?`(可选;缺省 = 现行为)。个人步 `run` 内,在 `runBothSteps` 之后、返回前最后一次 rsi 锁复核之前、个人锁释放之前运行;**只在 `growthAccessOf(...)` 为 `open` 时调用**——`personal_busy` / `personal_fault` / `update_busy` / `lock_lost` 一律不运行(类型上也拿不到 `BothRound`)。S3 抛错经 `classify`:rsi 失锁原样上抛,个人失锁 = 结束个人轮并使本轮未决,其余记 `faults`(`step_halted`)。`PersonalRound`(C1a 冻结面)**不加字段**:S3 的结果只经返回值给装配层 / 日志。**S3 步首**:`FpKeyPort.ensure({rsi})`(持 rsi 锁;`created | exists` 之后才读 key;已存在但无效 → 抛、绝不覆盖;本步不创建);其后(仓库缺失时)bootstrap;其后 `runPersonalStep`。
3. **bootstrap 的包装与授权**:`BootstrapAuth.authorize('init' | 'cas')` 每个边界各自 `evaluateGrowth({op:'bootstrap'})` → `checkGrowthVeto` → `requireGrowth`(**新 pass、当场消费、不复用**;拒 → 抛 `BootstrapDenied(step)`,锁错误原样上抛)。`openPersonalRepo({mode:'bootstrap'})` **不整体包进一个 `writeAdapter`**(`evaluateGrowth` 要求 `inFlight == 0`,而 `authorize` 在 open 内部被调);open 返回或抛出之后,在 `finally` 里经 `round.writeAdapter('bootstrap', …)` 执行一次**空写**使 `gen` 前进(表示期间有持久写;`bootstrap` 不在 `DIRTY_KINDS`,不置脏)。`bootstrap` op 的 `extra` = 首次证明或合法 journal 的子集(purge journal 不在场、`fp.key` 可读)。
4. **`CreationExtra` 真实现(订正 W0-30 第 8 条「真实现归 D3」为本块落地)**:`candidate_create` 的 `extra` 位:purge journal 在场(无论 `personal.state`)→ `purge`;`fp.key` 经 `FpKeyPort.read()` 非 `ok` → `fp_key_unavailable`;任一读失败 / 畸形 → `creation_unready`;全过才放行。**创建在暂停下按 G3 拒绝**(撤回设计稿 v3「暂停下创建照常」;`OP_CHECK_PROFILE.candidate_create.G3 = 'full'`),终态 / 减影响转移不受暂停限制。
5. **读口(`GrowthReaders` 13 个)生产实现的统一语义**:读失败 / 非法值一律映射成该项 fail-closed 码(`CHECK_FAILURE_CODE`);**G1(`capability`)= `phaseAtLeast('V1a', phase) ∧ missingPhaseCaps(phase, wired) 为空`,用 `assembleWorkerStage` 同一份 `phase` / `wired`**(不另设来源;近似指纹能力 `nearFpCapability()` 与 `wired` 缝无关,只读 producer 引用 / key / `NEAR_ALGO.frozen`);G6 的重扫与扫描证据**由装配记录、不由读口断言**:`RoundFacts`(**每次 `run` 现建**的 per-round 对象)记录 S2P 的 `rescan.rescan` 返回 `done` 时的 `roundId` 与 `scanner.scan` 的结论(`ok` / `pending`〔有被判污染者〕/ `unavailable`)及其 `roundId`;读口只在 `roundId === round.id` 时采信,缺 / 不等 = 未做(创建因此只发生在 L0 到期轮,G9 `implied` 同要求);G5 的「账是否已满」归 `growth_storage_guard` 能力块(G1 的 `missingPhaseCaps` 已强制该能力不缺),读口只核「账 / 审计可读」(读失败 → `store_unreadable`),不在本块重复实现容量判定;G8 = `checkJudgeGrowth(slot, rec)`(`JudgeGrowthSlot.check`,W0-31 第 6 条「生产消费方不在本块」至此落地);G3 的 `safetyFault` = 本轮 S0 故障(运行器入参)。
6. **`StepDeps` 的生产构造与包装粒度(W9b 交接义务)**:装配文件 `assemble-growth.ts`(由 `assemble-worker.ts` 引入)。**`judge` 必传**(装配的返回类型把它标成必填,架构门钉死构造字面量含 `judge`)。S3 的叶子写端口**逐方法**各包一层 `round.writeAdapter`:`store.commit` / `working.put` / `marks.write` → `candidate_record`;`audit.appendKeyed` / `appendObservation` → `audit_append`;`effects` 包装(`WriteKind` = `effects`,**不新增 `WriteKind`**,`WRITE_KINDS` 在 C1a 冻结)**只属于步后的恢复路径**:S3 步内 `StepDeps.effects` 恒为空操作(第 15 条④),S3 步内只提交终态记录、**不写效果账**,真实效果写入在 `runPersonalStep` 返回后经 `recoverTerminalEffects`(经上述 `effects` 包装)执行——本条与第 15 条④ 是同一口径,无第二种;整个 `runPersonalStep` 不包。`store.commit` 的包装壳是**透传**(原样转发 spec,含 `beforeRefUpdate`),登记进 `growth-sinks-arch` 层 ④ 的精确白名单并另验数据流(壳内不得丢弃 / 改写钩子)。判官钩子的叶子端口是**另一套未包装实例**,`judge.run` 自带单层 `rollback_transition` 包装且**不在任何外层 `writeAdapter` 内被调**(`StepDeps.judge` 缺省 = `proposed` 候选不过闸,W0-31 第 1 条不变)。`judge.run` 若发生了写(置 `safetyDirty`),个人轮在 S3 返回后再调一次 `settleSafety`:按其既有语义(已扫过且其后出现新脏写 → `unsettled('safety_not_settled')`、不重扫)本轮标未决;`unsettled` 与 `dirty` 是 per-round 对象,不跨轮,下一轮的 S0 / S2R 自然重新静音 / 对账;同轮 S3 内其后的 `claim` 不受影响(`evaluateGrowth` 只看 `unsettled`)。
7. **能力键(订正 W0-33 第 1 条所述「每块只加自己的键」的集合)**:`RSI_ASSEMBLY_CAPS` 新增 `facts_provider_complete`、`fp_key`、`creation_ready_real`;`RSI_PHASE_REQUIRES.V1a` 因此只会更严。**每键只在「生产装配里确实注入了该端口实例」的提交里置真**(`PRODUCTION_CAPABILITY_TABLE`、`RSI_PRODUCTION_WIRED_CAPS` 与组装集三处一致,pin 住完整真假集合);`facts_provider_complete` = `FactsReaders` 九个读口全部有生产实现并注入 `StepDeps.facts`;`fp_key` = `ensure` 调用点与 `FpKeyPort.read()` 进入 `fingerprint`;`creation_ready_real` = `CreationExtra` 与 `BootstrapAuth` 真实现注入。D3b 用例里「`fp_key` 不在全集」的断言只描述 D3b 合并时的状态,由本条取代。
8. **D3a 遗留收紧(订正 W0-33 第 9 条①「精确前提需 journal 增字段,留 owner 拍板」)**:`RsiPurgeJournal.personal`(`frozen … cleaned` 各态)加**可选**键 `rewritten_once: true`——含义是「**已发生过 CAS**(`planned_rewrite → rewritten` 边)」,不是「R3 跑过」,也不是 `plan_gen > 1`。**清除 = 删键,不写 `false`**;`rewritten` / `verified` / `cleaned` 三态必须为真(解析器静态约束)。transition writer:该键**只能**在 `planned_rewrite → rewritten` 边由缺变真;真不能变缺;E1 回边(`reduced | planned_rewrite → frozen`)继承原值,E2 回边(`rewritten | verified → frozen`)继承真;第 1 代起点不得带该键。`nonTerminal` 的 `afterRewrite` 实参由 `plan_gen > 1` 改为 `rewritten_once === true`:E1 换代(CAS 之前)后「记录在历史里从未出现」仍是 `history_unclassifiable`,不再被当成「前一代改写移除了它」;**缺字段按假**(更严:fail-closed)。「CAS 成功但 journal 未写 `rewritten` 就崩」且 `target_tip !== old_head` 的重入经交接判定走 `planned_rewrite → rewritten` 边,该边置真(同值时即使上次已成功,重入也须复核并再做一次 CAS,见下一句)。**`target_tip === old_head`**(改写后与原历史逐字相同,如 F 为空)时 `head === target_tip` 无法区分「CAS 已做」与「尚未做」,交接判定**不适用**(交接不证明任何 CAS,不置真);此时照做一次值相同的真 CAS(`update-ref refs/heads/rsi <target> <old>`,经 `beforeRefUpdate` 全部复核),由 `committed` 分支置真——所以 `rewritten` 三态「必须为真」的静态约束与「已发生过 CAS」的定义同时成立,无需放宽解析器。此时 `head` 若已是 `old_head` 的后代走 E1 回边,其余为分叉。旧读取器见新键 → strict 拒绝(与 W0-33 第 1 条同,fail-closed 的预期行为)。**发布前提**:D3a(purge journal 的 `personal` 记录)尚未发布,不存在任何持久化的旧版 journal(无缺 `rewritten_once` 的存量),所以本条**不提供**旧版 journal 的向前兼容解析;缺键按假仅是同一版本内「第 1 代 / CAS 之前」的正常形态,不是对旧文件的兼容路径。若 D3a 在本条落地前已发布,须另立契约号补迁移,不得改本条。本条是 W0-33 第 9 条①明说留 owner 拍板的 journal 增字段:按 D3d 任务授权落实,待 owner 确认。
9. **生产读适配器补全(D3 计划 §4 表漏列;D3c 的 FactsProvider 生产读适配器只交了账 / HEAD / 污染三个读口)**:`SignalClassifier`、`PolicyReader`、`GateContextReader`(`failureTriggerHits` / `existing` / `budget` / `replay` / `pass2Clean`)的生产实现在 Seg C 落地;任一读失败抛 `GateUnavailableError`(→ 闸 `internal`),**绝不返回默认值**;拿不到真实数据源的方法的处置见交付说明(「问题」)。`EnvReader.marks` 的 `enabled` / `paused` / `policyFp` / `resetGen` 由常量改为真实来源(`resetGen` ← `entry-gen.json` 的 `gen`;取代 assemble-personal.ts 里 C2 的常量)。`MarksStore` 经 `makeMarksStore({held:[rsi, personal]})` 装配(W0-35 残余 ④:「两把具名锁」由装配保证,架构门钉住)。
10. **W0-35 残余与 D3c 追加义务的处置**:①延后批次的重放依赖当前 HEAD 仍含该原子文件:**接受并登记**(只延后、不错写);②近似判定先于存储端同键幂等:**接受并登记**(账不受影响);③旧版 `near_fp = []` 已落地的同键批次在 near 就绪后重放的行为:真 `RsiStore` 验证并**钉住实际行为**(生产无存量:此前无创建调用方);④见第 9 条。**near 接线**:`legacyKeyedEffects` 两处生产装配点(`assemble-write.ts` 命令路径、`assemble-personal.ts` worker 路径〔与第 15 条同:worker 的 `legacyKeyedEffects` 调用点在 `assemble-personal.ts`,不在 `assemble-growth.ts`〕)都经 `assemble-near.ts` 的唯一构造点传入 `near`;`frozen = false` 期间行为不变(缺省仍 `deferred`),冻结后 veto 落地由 `recoverTerminalEffects` 恢复(以**生产不传**的测试缝 `nearAlgo` 在独立用例里证明,不进 ED1)。**创建审计直连**:`appendKeyed` 的批必须是**单来源**(同一候选 id),混批 → `audit_batch_mixed`(取代「用首行来源套全批」);`source_committed → first → settle replay` 的真存储组合用例补齐。
11. **ED1(验收标准)**:真实 `assembleWorkerStage` 工厂 + 真 `RsiStore` + 真 git + 假 HOME;**仅有两个测试缝** `phase = 1`、`wired = RSI_ASSEMBLY_CAPS`(全集);提案 → **两个** L0 到期轮(第 15 条③):**第 1 个到期轮**:S3 `fp.key` 首建 → bootstrap(`init` / `cas` 各一枚新 pass)建仓,**该轮不创建**(S2P 在仓库不存在时没有重扫证据,G6 拒),候选引用与 `lifecycle/` 不动(验收必须断言这一点,否则只验最终到达 shadow 不能证明首轮拒绝没被削弱);**第 2 个到期轮**(S2P 重扫完成)→ 创建(`claim` → 提交,钩子)→ 创建审计恰好一条(`at` = 记录创建条目的 `at`,重放不重复)→ 判官评估 → 闸 → `gates_passed`(经 `claim`)→ shadow;同文件另断言 `nearFpCapability() === 'algo_unfrozen'` 且独立于 `wired` 缝、D3 拥有的键在真实表里为真而其余键的真假集合精确等于列表;判官**读不出**(`unreadable`)使候选创建后停在 `proposed`、记 `growthDenied{judge_blocked}`:该拦截来自 `runPersonalStep` ④b 的 blocked 集合对**绿闸**候选的拦下,**不是 G8**(`candidate_create` / `gates_passed` 的 G8 剖面为 `off`;ED1 证明 ④b 拦截,不证明当前可达 op 消费了 `JudgeGrowthSlot.check`)(E1-d;订正 2026-12-07,按 W9b 语义:判官真 reject / injection 信号在 ④b 转 `rejected`,**不会**停在 `proposed`;该对照由 `test/rsi/personal/judge-reduce.test.ts` 的 `judge_reject_%s_to_rejected` 钉住,终态理由 `judge_rejected`)。
12. **已知残余(如实写明)**:①`barrier`(G5)读口只核「账 / 审计可读」,容量判定归 `growth_storage_guard`(该键在真生产表里仍假,提相位前必红);②`BootstrapAuth` 的 init 与 cas 之间 `gen` 不前进(靠每个边界的新 pass 当场消费),open 之后才补一次空写;③S3 内 `judge.run` 的写使本轮 `unsettled`,影响限于本轮的个人轮结论;④W0-35 残余 ①②(见第 10 条)。
13. **闸事实收集器的语义(第 9 条的细则;R21-1.2、R21-5.3、G2 / G4 / G5 / G6)**:每个收集器只做「窄来源 → 闸输入」的组合,来源经注入,读失败 / 形状不对一律抛(`facts-provider` 的 `guarded` 映射为 `null` → 闸 `internal`),`RsiLockError` 原样传播,**没有默认值**。①**`classifier`**:信号 `project_key` 过统一分类器(`rsi/attribution.ts`):`P` → `{excluded:false, attribution:'collecting'}`、`X` → `{excluded:true, attribution:'other'}`、`U` → `{excluded:false, attribution:'unknown'}`,其它值抛;不缓存。②**`policy`**:`config_valid` = `[rsi.auto]` 解析为 `ok`,`enabled` = 其 `enabled`(非 `ok` 恒假),`authorized` = 现读确认状态。③**`existing`**:`atoms` = kit 仓库合并后原子;`stableCandidates` = 全部 `stable` 候选的比对形;`frameworkIds` = 框架方法技能(`agent-kit-rsi`、`agent-kit-capability`)∪ 预置技能 ∪ `rules/org/**` 原子 id(R21-1.2);`safetyAtomIds` = `strength = must` 的既有原子;`projectNames` = 项目索引各根目录名 ∪ `exclude_names`。同 id 重复 → 抛。**已知缺口**:`existing()` 无参数、不知道「本候选 / 本 run」,所以不收暂存区里别的提案(收了会与候选自己的暂存文本 / 私有仓库副本自撞 `g4_conflict` / `g4_near_dup`);跨 run 暂存提案互相近重复在 V1 不被比对,同聚类并发由 G7 管。④**`budget`**:`renderLevelOk` = claude / pi / codex 三个渲染目标各恰好一条且 `level = ok`(缺 / 多 / 重复 → 抛);`renderLevelOk` 的来源 = 真实 `computeBudget`(kit 仓库经 `src/budget/prepare.ts` 渲染 + `kit.toml` 的 `[budget]`;该前半段从命令层 `check-budget.ts` 抽出为纯读函数,命令层留薄包装,RSI 装配不 import `src/commands`),只取 claude / pi / codex 三行(其它 agent 的行滤掉),**`kit.toml` 必须给这三个目标都配 `[budget.<agent>]`,缺任一 → 收集器抛 `missing:<目标>` → 闸 `internal`**(已知前提,列「问题」);`profile` ← `[rsi.auto] profile`;`targets` 固定顺序,`total` / `unit` 由固定表派生;`used` = 常驻自动原子(权威记录里占用渲染预算的候选)按分类累加(claude 数行、其它数字节),`add` = 本候选渲染后新增,**同一个渲染形函数量两者**(拿不准:契约未写单原子的渲染行 / 字节,取 `title` / `do` / `why` / `verify` 各自成段、每段一个换行的保守上界);空家目录 `used` 全 0 是算出来的;`pairedRetirement` 恒 `false`(V1 无配对退役机制,占用 ≥ 80% 时 G5 一律拒,只更严)。⑤**`replay`**:经 shadow 计数同一个观测端口(「有观测会话」口径)读近 30 个 UTC 日(今天及前 29 天,起点 00:00Z),用 `countShadow` 的同一个命中判定:`hitSessions` = 命中会话数,`totalSessions` = 观测到的会话数;读失败抛,不返回 0 / 0。⑥**`pass2Clean`** = 当前脱敏器第二遍的 `clean`(非布尔抛)。⑦**`failureTriggerHits` 本块不实现(已知未接通能力,另立块 D3e「pitfall 失败触发命中读口」)**:恒抛 `PitfallUnwiredError`(不是 `GateUnavailableError`)→ 事实层记 `failureTriggerHits = 'unwired'` → G3 对踩坑候选给确定性红 `pitfall_unwired`(第 14 条);规则类候选不调用本法。⑧**`EnvReader.marks`**:`resetGen` ← `entry-gen.json`(缺失 = 0,不合规抛 `state_invalid`);`policyFp` ← 当前策略指纹(`[rsi]` 不可用 = 空串);`enabled` / `paused` 取同一次读到的生效 / 暂停事实。⑨**创建审计混批**:`makeCreationAuditSink.appendKeyed` 批内行必须同一候选 id,否则 `audit_batch_mixed`(→ `audit_invalid`)。

14. **踩坑候选的确定性拒绝码 `pitfall_unwired`(主代理 2026-12-07 裁定;`RSI_GATE_REASONS` 追加,封闭枚举 add-only)**:`failureTriggerHits` 读口未接通(第 13 条⑦)是**已知能力缺口,不是读失败**——不得走 `internal` → `gate_internal` 熔断(那会让一个踩坑候选使整条自动环熔断 / 暂停)。口径:读口抛 `PitfallUnwiredError`,`facts-provider` 仅对该错误类把 `failureTriggerHits` 记为 `'unwired'`(其余读错误仍 → `null` → `internal`);G3 在踩坑分支读到 `'unwired'` → 红 `pitfall_unwired`(排在 `g3_sessions` / `g3_days` 之后、`g3_attribution` 之前;更早的闸红仍先到)。该红按常规 `gate_red` → `rejected`:**只拒该候选,不置 breaker,不影响同轮其它候选**(规则类候选照常走闸)。D3e 接通读口后本码不再产生,枚举项保留(已发布 add-only)。**不写墓碑、不起冷却(主代理 2026-12-07 第二轮裁定第 1 条,取代此前「照常写墓碑」的口径)**:`pitfall_unwired` 拒绝的是「能力未接通」而不是内容,写墓碑会让 D3e 接通后同内容被 `g4_tombstone` 永久拒。所以终态效果单一事实源 `terminalEffectsOf`(`terminal-effects.ts`,转移引擎与崩溃恢复同调)对「`rejected` ∧ `terminal_reason = rejected_gate` ∧ 进入 `rejected` 的那条 lifecycle 条目 `reason = pitfall_unwired`」返回**不含 `write_tombstone` 与 `start_cooldown`**(该终态本无冷却);其余 `gate_red` 照旧写墓碑。判据只读已提交的终态记录,所以即时与恢复两条路径一致。D3e 接通后,同内容被重提不受 `g4_tombstone` 影响。

15. **S3 的装配口径(`assemble-growth.ts`;D3d 生产装配,第 1–12 条的落地细则)**:①**唯一入口**:`makeGrowthStep` 是 `steps.growth` 的唯一生产实现,只被 `assemble-worker.ts` 静态 import;`phase` / `wired` 就是 `assembleWorkerStage` 的同一份,**没有第三个测试缝**(`near` 的 `algo` 不可经装配注入,`NEAR_ALGO.frozen = false` 期间否决批次照旧 `deferred`)。②**步首**:`config.status ≠ on` → 本步不创建(`config_off`);`fp.key` 首建 / 读取失败 → `denied{fp_key_unavailable}`,不创建、不上抛(失锁错误原样上抛)。③**bootstrap 只在「私有仓库不存在 ∧ 暂存区有提案」时发生**(增长由提案驱动;无提案不建仓);经 `BootstrapAuth`(`init` / `cas` 各一枚新 pass,当场消费),`openPersonalRepo` 返回(成功或抛)后经 `openThenAdvance` 以 `writeAdapter('bootstrap')` 空写使 `gen` 前进(口径见第 18 条④),`bootstrap` 不属脏类。**仓库刚建的那一轮不创建**:`S2P` 在仓库不存在时不调 `scanner.scan`,G6 读到 `taint_unavailable` 拒;创建发生在**下一个 L0 到期轮**(ED1 因此要两个 L0 到期轮)。④**写端口包装**:叶子写端口逐方法包装(`store.commit` / `working.put` / `marks.write` → `candidate_record`;`audit.appendKeyed` / `appendObservation` → `audit_append`),`store.commit` 的包装壳**原样转发整份 spec**(含 `beforeRefUpdate`;`growth-sinks-arch` 层④ 以精确白名单 + AST 形状 / 数据流检查钉住);`StepDeps.effects` 恒为空操作,**终态效果在 `runPersonalStep` 之后经 `recoverTerminalEffects`(S1 同一个带键幂等函数,`effects` 包装)按记录落地**,失败 / 推迟 → 记 `effectsFailed`,下一轮 S1 补。⑤**熔断**:`runPersonalStep` 的 `breaker` 码经 S2 的同一个 `tripAndMute` 端口(`trip` 包装,置脏 → 其后的 `settleSafety` 使本轮 `unsettled`)。⑥**barrier 读口**:`RoundFacts.recoveryIncomplete`(本轮 S1 恢复步 incomplete / failed / 抛)、`txn/` 遗留、凭据不可读(`reconcile_incomplete`)、账不可读(`store_unreadable`)任一 → 拒;不含「账未满」(第 12 条①)。⑦**V1 不支持的状态 = 抛**:权威记录里出现 `stable` 候选、或任一候选的 `deploy.*` 非 `none`(占用渲染预算)→ 收集器抛(第 13 条③④),闸 `internal`(V1 无此类候选,出现即异常,不给空集合)。⑧**`kit.toml` 前提**:`renderLevelOk` 需要 claude / pi / codex 三个 `[budget.<agent>]` 全配(第 13 条④);缺任一 → 每个候选 `internal` → `gate_internal` 熔断(**主代理 2026-12-07 裁定接受:全局配置缺失,停整环是正确的 fail-closed;不加防护**)。⑨**`near_fp` 接线**:`assemble-write.ts`(命令路径)与 `assemble-personal.ts`(worker 路径)两处 `legacyKeyedEffects` 调用点都经 `assemble-near.ts` 的 `makeNearSourceFor` 传 `near`(第 10 条)。⑩**`existing()` 不收暂存区别的提案**:V1 接受,第 13 条③已登记。

16. **验收评审(2026-12-07,self-verify_r21-d3d-313396e)的追加口径(第 5、12、15 条的订正)**:①**G6 重扫完成判定**:`rescan.rescan` 只有**完整扫描**才返回 `done` 并记 `RoundFacts` 证据;项目索引缺失 / 损坏(算不出 X)时 `taintNewlyExcludedReportWith` 报 `scanComplete = false`,装配返回 `incomplete('project_index_unavailable')`,**不记证据**(G6 读到未做 → `taint_pending`)。既有 `taintNewlyExcluded(With)` 返回形状不变。②**失锁后不再调度写**:S3 内 `runPersonalStep` 返回 `halted = lock_lost` 时,`s3Aftermath` 不再调熔断 / 终态效果落地任何写端口(下一轮 S1 按记录补);`claim` 的个人失锁(G10 → `lock_lost`)抛 `PersonalLockLost`(同 `BootstrapAuth`),由阶段运行器结束个人轮,不降成普通拒绝。③**G5 / barrier 读口的 store 可读性**含**审计**:账与审计都经真实只读入口(审计 = `loadAuditState`,与写路径同一份严格逐行分类)读得出才放行;任一不可读 → `store_unreadable`,引用不动(创建提交之后才发现审计不可读已撤不回)。容量仍归 `growth_storage_guard`。④**S3 熔断与每轮预算**:S3 的 `breaker` 码经 S2 同一个 `tripAndMute` 端口,并与 S2 的那次 trip **共用** `RoundBudget`(持两锁轮上限 1;S2 已用掉 → 不再调,记 `denied{breaker_budget_spent}` 与 `effectsFailed`);端口返回静音 `unreliable` → 记 `effectsFailed`,不只记 breaker 码。⑤**`GrowthStepReport` 的生产出口**(`denied` / `effectsFailed` 目前只被装配层产生、生产消费者只读 `halted`):登记为遗留(周 fixit),本块不加日志出口;`PersonalRound` 冻结面不加字段。
17. **验收评审(2026-12-07,self-verify_r21-d3d-2cd4162;owner 拍板「全部修完再验收」)的追加口径(第 5、13、15 条的订正)**:①**读路径零写**:闸 / 增影响读口的事实源与 S3 的 bootstrap 判定只走**纯读入口** `readPersonalFilesPure`(`personal/commit.ts`;经 `personalRepoPureReader`):不建目录、不收紧 `.git`(过宽 → `invalid{git_dir_mode}`,不修)、不收尾半完成 journal、不恢复 / 丢弃 journal(普通提交 journal 在场 → `invalid{journal_pending}`)、不写 `head.json`(情形①接受 HEAD 增量但不推进记录);写副作用只经 `openPersonalRepo`(S1 写入口 / S3 bootstrap)与被 `writeAdapter` 包装的叶子写端口。旧 `readPersonalFiles`(`mode:'read'`)保留给持锁的写侧入口,**S3 装配不得引用**(`personalRepoStore` 也不得出现;`k.auth` 只许作为 `.commit` 的接收者且在 `writeAdapter(...)` 实参内;终态效果落地的 `recoverTerminalEffects` 也只拿纯读的 `readAll`)。架构门 `read-path-arch.test.ts`,行为门 `personal/pure-read.test.ts`(整个世界快照前后逐项相等 + 旧入口对照)。②**bootstrap 续做**:纯读返回 `bootstrap_pending{phase}`(合法 journal;不合规 journal → `invalid`)时,S3 照走 bootstrap 授权路径(`openPersonalRepo({mode:'bootstrap'})` 各边界仍经 auth 新 pass)续做到完成;**续做与首次建仓同口径:当轮没有暂存提案就不动**(journal 原样保留,c2 的 `s1_never_resumes_bootstrap_without_authorization` 世界无提案,仍不建仓);S1 的 `complete_only` 仍不续做 `planned` / `initialized`。续做要成立,同一轮里 S2 的各步读到 `invalid{bootstrap_pending}` 时只跳过、不 halt `repo_invalid`(否则本轮 unsettled 会否决续做授权)。③**G6 重扫完整性**:证据 sig 在信号库里查不到 `project_key`(无法判断是否属 X)→ `scanComplete = false`(已命中的 run 仍照常标记);预检与分类器用**同一份**索引快照(`classifierFor(io, cfg, snapshot)`),不读第二次。④**G5 渲染档位只算启用的 agent**:`renderLevels` 只取 `[agents].enabled` 内的必需目标,未启用者不出行 → 收集器 `missing:<目标>`(→ `internal`),不把零占用的 `ok` 行当真。⑤**第 13 条「不缓存」落到生产接线**:**闸对证据信号的分类**用**无记忆**入口 `reads.classifyFresh`(每次调用现读索引与盐指纹、新建分类器);**replay 观测端口**经分类器工厂,每次 `observe()` 现建一个、该次内共用(见本条末的单快照口径);暂存列表 / shadow 恢复沿用实例内记忆(同一轮内复用快照,边界 = 一轮)。**单次重放内同一份快照(D3d 第 7 轮,口径 C)**:replay 观测端口(`makeShadowObserver`)的分类器经工厂 `classifier()` 取得,**每次 `observe()`(= 一次 replay)只调用一次**——该次内全部会话共用同一份索引快照,跨 `observe()` 调用重读、不跨调用缓存;闸对证据信号的分类(`classifyFresh`)仍逐次现读。反例用例:`shadow-observe-snapshot.test.ts`(中途互换排除项:单快照只计一个会话,逐会话现读会拼出任一快照都不会给的 2 个)。⑥**replay 窗口**:`[起日 00:00:00.000Z(含), now(含)]`——观测端口下界是严格大于,故传「起点前 1 毫秒」;晚于 now 的会话(未来日期 / 时钟漂移)不计入命中与分母,早于起点的会话(观测端口未守下界时)同样剔除;shadow 的计数口径不变。
18. **第 5 轮补充口径(2026-12-08;主代理 2026-12-07 对第 14 任接手人所报问题的裁定;第 13、15、17 条的补充)**:①**lint 熔断不自愈、人工解除**:`kit.toml` / 原子库 lint 出 error 时,RSI 侧读边界(预算输入、`kitRows`)fail-closed,闸对每个候选读不到事实 → `gate_internal` 熔断。该码**不在自动解除集合**(`RSI_AUTO_RELEASE_REASONS` 不含它):worker 不会因 lint 后来变好而自行解除;**全局配置错误停整环是正确的 fail-closed,不新增自动解除**。处置的**设计意图** = 先修好 lint(`agent-kit check` 的 lint 部分无 error),再在终端手动运行 `agent-kit rsi auto resume`(需要 TTY,取 rsi → personal → sync 三把锁;`resume` 不删 B 标记,B 在时先输出 `RSI_AUTO_RESUME_PENDING breaker_marker=pending paused=yes`,由持锁 worker 删 B 后才算解除)。**现状(D3f 订正,见 W0-41;此前「`gate_internal` 恒视为仍成立、`resume` 恒退 1」的限制作废)**:`gate_internal` 的重查 = 闸全局读口的同口径重读(`GateGlobalInputs` 探针);探针全过且 `personal_repo_invalid` 不成立 → `resume` 清除该码;任一失败 → 仍退 1 并输出 `RSI_AUTO_RESUME_BLOCKED reason=gate_internal probe=<码>`,熔断保持。 `resume` 不动用户暂停标记 `AUTO_PAUSE`(U)与 `diverged` / `owner_changed` 标志(R21-10.3)。②**`classifyFresh` 每次调用重读索引的理由**:闸的 G6 / G9 分类与 replay 观测端口依据的是「此刻项目索引里的 X / U 归属」,第 13 条「不缓存」要求排除项目的变更(用户新排除一个项目、索引被换)在同一个 worker 进程里下一次判定立即可见;带记忆的 `reads.classify` 会让放行方向的判定沿用旧归属(把刚被排除的项目当作可采集)。故 S3 装配里闸对证据信号的分类用 `reads.classifyFresh`(每次读索引与盐指纹、新建分类器);replay 另见下条口径(单次重放内同一份快照)。**边界(现行行为,D3d 第 7 轮订正:此前「重放内不保证同一份快照」的写法作废)**:replay 在**单次 `observe()` 内**只读一次索引、全部会话用同一份快照,否则中途换排除项会拼出任一快照都不会给的命中数(新旧快照各计一个命中即可共同过门槛,放行方向的风险);**跨**重放(下一次 `observe()`)才重读,不跨调用缓存。G6 重扫完整性判定同样在**一次**扫描内用同一份快照(第 17 条③)。③**当轮没有暂存提案时不续做建仓**:合法 bootstrap journal(`planned` / `initialized`)残留而 `staged.list()` 为空时,S3 不调用 `openPersonalRepo({mode:'bootstrap'})`:journal 字节不变、不写 `head.json`、不报错;下一个有暂存提案的轮次照常续做到完成(用例 `bootstrap_not_resumed_without_staged_proposals`:同一世界只改暂存提案一个变量,先不动、后续做)。理由:增长由提案驱动,续做与首次建仓同口径(第 15 条③);S1 的 `complete_only` 仍不续做这两个阶段。④**建仓收尾不得掩盖原始错误**:S3 在 `openPersonalRepo({mode:'bootstrap'})` 之后必须无条件让 `gen` 前进(旧 pass 失效)。该收尾经 `openThenAdvance(open, advance)`:`open` 抛错 → **原始错误原样上抛**;`advance` 自己再抛(例如此刻失锁)时,清理错误只**尽力**挂在原始错误对象的不可枚举属性 `cleanupError` 上(原样重抛是硬保证,附挂不是:原始抛出物是非对象或被冻结时附挂静默放弃,附挂本身失败也被吞掉,绝不改变上抛的值),不顶替它(失锁类错误的分流依赖原始错误类型);`open` 成功而 `advance` 抛错 → 该错误照常上抛;`advance` 恰好一次。装配文件内不得再有会包住 `openPersonalRepo` 的 `try/finally`(`bootstrap-open-advance.test.ts` 的源码形状门)。⑤**读路径架构门按 AST 判**:`read-path-arch.test.ts` 对 `k`(装配里的 Kit)与 `reads` 的使用按 AST 收集(点访问、字面量键下标、解构〔含改名、字面量计算键〕、`const a = k` 式别名及括号 / `as` / 非空断言包裹);计算键下标、数组解构、rest 解构与整体外泄(传参、展开、放进对象 / 数组字面量、赋值)一律报红;每种绕过写法各有反例用例。
19. **第 7 轮口径(2026-12-08;owner 拍板「全部修完再验收」;验收评审 accept-verify_r21-d3d-99bfb4e 九份的订正;第 5、8、13、17、18 条的补充)**:①**lint 复扫与预算硬限制在 RSI 读边界真执行(A)**:预算输入(`prepareBudgetInputsWith` 的 strictLint 路径)与 `kitRows` 共用同一套显式策略 `strictLintOptions(kit.toml 的 config, redactor)`:`redactor` 必传(类型上强制;`rsiRedactor`,每遍显式预算 `RSI_REDACT_TIMEOUT_MS = 5000`,与 `BUILD_REDACT_TIMEOUT_MS` 同量级),kit 库 evidence 的第二遍复扫真跑;`budget` 取 kit.toml 的 `[budget]`(`enforce = "block"` 时超限原子为 error;缺省会退成 warn)。`kitRows` 读不到 / 读不懂 kit.toml → fail-closed(`internal`),不退回缺省预算。CLI(`check` / `probe`)不变。**风险与控制**:复扫超时(单摘录超 5s)按「不能证明干净」= `ATOM_EVIDENCE_REDACTION_RESIDUAL` = lint error → 闸读口 fail-closed → `gate_internal` 熔断,该熔断的人工出口见 W0-41(`resume` 重跑同口径探针,复扫仍超时则保持锁存)。控制:预算取 5s(远高于 50ms 缺省,负载抖动不会误触发;真超时意味着单条摘录异常巨大或宿主卡死);只在 S3 到达闸时才复扫;失败不写任何权威记录(候选停在 `proposed`),RSI 自动环未发布,锁死不影响线上。用例 `ed1-lint-rescan.test.ts`(残留 / 硬预算各一条,成对 + `warn` 对照,断言熔断原因 = `gate_internal`)与 `prepare-strict-lint.test.ts`。②**`state.json` 缺失 = 暂停状态不可知,fail-closed(B)**:`readPauseDetail`(`state()` 与 `externalVeto()` 共用)对缺失与读不出 / 不合规同处理(`valid: false`,按暂停 / 否决)。**不存在「还没写」的合法初态**:两者只在 S3 内被调用,而 S3 的前置 `confirmed` 要求 state.json 已有合法确认记录;确认读通过之后文件被删才是要拦的情形。用例 `pause-detail.test.ts`。③**`classifyFresh` 的单次重放单快照(C)**:见第 17 条⑤与第 18 条②(订正为现行行为)。④**`rewritten_once` 与无 CAS 交接(D)**:见第 8 条末句——定义不变(「已发生过 CAS」),`target_tip === old_head` 时交接不适用、照做一次值相同的真 CAS,解析器静态约束不放宽。⑤**G6 重扫完整性与证据遍历顺序无关(E)**:同一 run 内命中 X 之后不提前退出,排在后面的缺项仍记 `scanComplete = false`(已命中的 run 照常标记)。⑥**`existing` 的稳定候选列表同 id 重复即抛**(`duplicate_stable_id`;不要求与 kit 原子 / 框架 id 的并集互斥,第 13 条③)。⑦**审计写适配器**保留叶子方法的参数 / 返回类型,以 `satisfies StepDeps['audit']` 做编译期校验(不再 `never` / `as`)。

> **订正见 W0-48(2026-12-14)**:第 5、12 条「容量判定归 `growth_storage_guard` 块」由 W0-48 第 1–3 条落地(G5 barrier 在可读性之后真读余量,达软线 = `store_full`);`growth_storage_guard` 与 `seal_stamp_all_producers` 两键在生产表里置真,提相位 PR 的缺口随之收窄。

#### W0-41 D3f:`gate_internal` 熔断的重查数据源(2026-12-10;订正 R21-10.2 的 `gate_internal` 解除栏、W0-40 第 18 条①末段、第 19 条①风险句;承 R21-10.4)

1. **探针口径 = 闸全局读口**:`src/rsi/personal/facts/gate-globals.ts` 的 `GateGlobalInputs`(kit 原子行〔严格 lint + 复扫〕、`[rsi.auto]` 档位、预算输入〔严格 lint〕、项目索引、框架 / 预置技能 id、stable 候选检查、占用渲染检查、账可读)是 S3 的 `existing` / `budget` 收集器与 `resume` 探针**共同消费**的唯一来源;所有成员惰性,构造不读盘,只有收集器 / 探针调用时才 I/O(W0-40 第 19 条①「只在 S3 到达闸时复扫」不变)。
2. **`gate_internal` 的 resume 重查列订正**:R21-10.2 的「重查 `gate_internal`、`apply_failed`、`personal_repo_invalid`、`budget_high_legacy`」对 `gate_internal` 订正为**只重查 `gate_internal`(探针)与 `personal_repo_invalid`**。理由:`apply_failed` 是 V2 码(V1 不发,`tripBreaker` 按期过滤);`budget_high_legacy` 无读口且是独立的自动解除码(在 state 里时 `autoRelease` 另行处理,不受本订正影响);二者在 V1 恒不可证伪,留在重查列等于永久锁死。「本代循环越过配额 80% 未配对退役」这条起因 V1 **没有触发实现**,待配额读口接线后随之补重查。**`rollback_storm` 的重查列、其余各码的解除规则与 `diverged` / `owner_changed` / U 的处理逐字不变**(`rollback_storm` 仍被 `apply_failed` / `budget_high_legacy` 的恒真挡住)。V1 下这两个码无触发方由 `test/rsi/d3f/no-trigger-guard.test.ts` 钉住:将来谁给它们接上触发 / 读口,该测试红,必须同时把它们加回 `gate_internal` 的重查列。
3. **探针语义(fail-closed)**:只有所有成员都读成功且返回合法形状才是 `{ok:true}`;任一抛错 / 超时(`GATE_PROBE_TIMEOUT_MS`)/ 返回 `undefined` / `null` / 非数组的列表 / 命令路径缺 `cfg`(`unwired`)= `{ok:false, code}`,`code` 取封闭集合 `kit_rows` / `budget_profile` / `budget_inputs` / `index_unreadable` / `presets_unreadable` / `records_unreadable` / `ledger_unreadable` / `unwired` / `probe_timeout` / `probe_error`;**不含路径与错误文本**(详情只在内部错误的 `cause`)。失锁类错误原样上抛,不折成探针码。超时后迟到的拒绝被吞(超时本身已是「仍成立」)。探针只读、幂等。
4. **`HoldFacts.snapshot()` 返回 `{holds, why}`**(单次快照):`why` 在 V1 只给 `gate_internal` 仍成立时的探针码(`personal_repo_invalid` 单独成立时无 `why`)。`resume` 对仍被挡的 `gate_internal` 输出 `RSI_AUTO_RESUME_BLOCKED reason=gate_internal probe=<码>`,`--json` 顶层追加可选键 `probe`(只在被挡且有探针码时出现;`remaining` 仍是码数组)。不新增命令、不新增旗标。
5. **探针通过 ≠ 保证不再熔断**:探针只覆盖与候选无关的全局读口;候选相关致因(暂存提案 / 信号与记录不一致、`buildDraft`、分类、`pass2`、回放观测等)不在探针内,放行后下一轮 S3 若仍遇到会**再次** `gate_internal` 熔断(fail-closed 方向,代价是一次空转)。探针通过也**不授予任何候选通过**:闸仍是每个候选的唯一放行点。
6. **命令路径装配**:`assembleWriteAdapters` 的 `cfg`(`[rsi]` 开启时的 `RsiConfigOn`)缺省 = 探针未接线 → `probe=unwired`,`gate_internal` 照旧不可解除;权威记录经持锁期内的**纯读口** `personalRepoPureReader(...).readAll()`(不建目录、不收尾 journal、不写 `head.json`;从未建仓 = 没有候选;`bootstrap_pending` 等非 ok = 读不出)。

#### W0-42 D3e:踩坑候选的失败触发命中读口(2026-12-10;订正 W0-40 第 13 条⑦ / 第 14 条;主代理 2026-12-10 裁定 Q1–Q7;承 W0-2、R21-3.10、G3 行)

契约 G3 行写「踩坑另要求 trigger 在历史失败信号命中 ≥ 2 次」,W0-2 写「G3 踩坑 trigger 均引用此定义」;`trigger` 是反思器写出的自由文本(R21-3.10 / W0-6),W0-2 又规定不接受反思器的自由签名字段。本条把「命中」落成机械判据,并接通 W0-40 第 13 条⑦ 的「未接通」读口:

1. **判据**:踩坑候选的「trigger 命中数」= 该候选 `cluster_signature`(W0-2;创建时写入、不可变)在**近 30 个 UTC 日**(与 G6 `replay` 共用同一个窗口:起点 00:00Z 含、现在含、晚于现在的会话剔除)的「有观测会话」信号上的**命中信号数**。**自由文本 `trigger` 不参与匹配**;它在 G3 里只是前提——`trigger` 缺失或 trim 后为空 → `g3_trigger`(确定性红,不是 internal)。
2. **命中信号**:与 W0-2 / shadow / G6 同一份判定(`signatureHitSignals`):`tool` 签名 = 「失败后重试」对里的重试调用(签名带 `tool_error_class` 时失败信号的错误类须相同;旧信号无类时带类签名不命中);`lesson` 签名 = token Jaccard ≥ `RSI_LESSON_JACCARD` 的显式教训(按 W0-2 字面,lesson 来源的踩坑也按此计)。不引入新信号类型;`user_correction` 保持关闭;外部内容会话不配对。
3. **计数单位**:**事件数**(对应 G3 行的「次」),同一信号记录(`sig_id`)重复出现只计一次;不是会话数(G6 的下界按会话,二者不退化为同一判据)。「有观测会话」的人群由观测端口判定(同 G6),不在会话列表里的会话的信号不计。
4. **读口形态与失败语义**:`GateContextReader.failureTriggerHits(signature)` 只收 `ClusterSignature`(端口隔离);读失败原样抛(→ `internal`),`RsiLockError` 原样透传,**没有默认值**;返回值由 G3 校验:G3 对非负安全整数以外的 `failureTriggerHits`(含 `NaN` / 负数 / 小数)同样抛(`GateUnavailableError` → `internal`,杜绝 `NaN < 2` 为假造成的放行)。生产读口**不再**抛 `PitfallUnwiredError`。
5. **`pitfall_unwired` 保留**:`RSI_GATE_REASONS` 枚举项、`PitfallUnwiredError`、`failureTriggerHits = 'unwired'` 的 G3 红、`facts-provider` 对该错误类的映射与终态效果豁免(不写墓碑 / 冷却)全部保留——历史上已以该码落终态的记录恢复仍走同一判定;接通后生产路径不再产生该码。已以 `pitfall_unwired` 终态的候选不复活;新 run 重提同内容得新候选 id,走真读口。
6. **`g3_trigger` 是内容拒绝**:沿用 `gate_red` → `rejected` 写墓碑与冷却(与 `g3_sessions` / `g3_days` 同);只有 `pitfall_unwired` 豁免。
7. **已知残余**:同一次 `gateFacts` 内 `replay` 与 `failureTriggerHits` 各读一次观测(不缓存,同 W0-40 第 17 条口径:不跨调用复用快照);每个踩坑候选在任何闸之前急切读取。

#### W0-43 D2:候选证据摘要入权威记录,增影响入口统一改用授权令牌(2026-12-10;订正 W0-30 第 9 条、`facts-provider.ts` 的「已知缺口」;主代理 2026-12-10 裁定 1–4;承 W0-29、W0-30、W0-40)

**状态**:编号为占位(合并前 `git grep "W0-4[3-9]" origin/*` 再核)。本条随 D2 分三段落地,**各条标生效子块**(S1-a / S1-b / S1-c;先例 W0-28):**S1-a** 只增加记录字段与比对,**生产零行为变化**(`RSI_AUTO_PHASE` 恒 0,个人步不被调用,生产至今没有任何候选记录);S1-b / S1-c 的条款在对应块落地前**不生效**。已发布条款原文不改,在原处加「订正见 W0-43」。无迁移(私有仓库文件 + git,非数据库)。

1. **【S1-a】记录增 `evidence_sha256`(可选,`Sha256Schema`)**:`PersonalLifecycleRecord` 追加可选键 `evidence_sha256`;**创建时写入、之后不可变**(任何转移的输出与输入逐字节相同:有则同值,无则仍无)。值 = `sha256(canonicalJson(L))`,`L` = 来源提案 `evidence` 数组各条的 `{sig, excerpt}`(不含 `project_key`),按 `(sig, excerpt)` 的 UTF-16 码元序**二级排序**;重复条目保留。纯函数 `evidenceDigestOf`(`src/rsi/personal/evidence-digest.ts`)是唯一来源。
2. **【S1-a】缺失语义 = 旧版记录 = 不参与增影响;不回填**(主代理裁定 3;相位恒 0,无存量):缺失时记录与本字段出现之前逐字节相同。`PersonalLifecycleRecordSchema` 是 `strictObject`,**老 reader 读到带新键的记录按 strict 失败**——即既有的整仓 fail-closed(同 W0-32 `creation_audit_pending` 先例);生产无存量记录,故无兼容窗口问题。
3. **【S1-a】比对口径**:`FactsProvider.source` 在 `stagedMatchesRecord`(只管规则文件)之外,对**带摘要的记录**重算暂存提案证据摘要,不等 → 整体 `null`(既有语义:闸走 internal / 推进清零排队)。这堵上 W0-30 第 9 条与 `facts-provider.ts` 记载的缺口:「规则文件不变、仅把暂存提案的证据换成另一份且聚类签名相同」现可识别。
4. **【S1-a】无摘要记录的分流**:`source` **不**因缺摘要而拒(否则减影响 / 回滚读被旧记录卡死);**增影响类**(`shadow_to_canary` / `grant` / `deploy_inject`)的读口改用 `growthEvidenceTrusted(sp, rec)`(摘要存在且重算相等),缺失 = 不可信 = 拒。判据与比对在 S1-a 落地;读口接线属 S1-b(此前这些 op 在 `claim` 恒 `growth_unwired`,不会被执行)。
5. **【S1-b】op 扩展**:`GrowthClaimPort.claim` 去掉硬编码的 `op !== 'candidate_create'`,统一交 `evaluateGrowth` 按注入的 `GrowthStage.ops` 判 `growth_unwired`;`D3D_GROWTH_OPS` 逐项加 `shadow_to_canary`、`deploy_inject`、`grant`、`admission`,每加一项配「未装配的其它 op 仍 `growth_unwired`(零读口调用)」用例。`admission` 读口在 W10b 前恒 `wired:false`(`grant` / `admission` 在中间态恒拒)。
6. **【S1-b】汇点提交前复核**:`grantCanary` / `stepAdmission` 在 tmp 写完并 fsync 之后、rename 之前调**强制传入**的复核回调(窄类型 `PreRenameGuard`;`round` 经闭包捕获):现读权威记录 `{id, content_sha256, lifecycle}`、purge journal、W9 `checkJudgeGrowth`、外部否决、`requireGrowth(pass, round, op)`(**消耗 pass**,成败都作废);任一失败丢弃 tmp、返回 `refused{growth_denied:<code>}`(与既有 refused 分支同形,不新增分支)。`stepAdmission` 无候选无 judge,单设 `admissionBeforeRename`。
7. **【S1-c】`canary_pending_grant` = 派生态,不存盘**:记录 `lifecycle=canary` ∧ 无匹配的 `canary.json`(无文件或候选 id / sha 不符);订正 R21-4.4 对「记录 = canary 而无 canary.json」的隐含不允许;占评估名额;90 日到期走既有回滚;**不补发**,每轮重新 `evaluateGrowth({op:'grant', cand})` + 新 pass。
8. **【S1-c】授予顺序**(主代理裁定 2):同轮先 `grantCanary`(写 `canary.json`)、再提交 `deploy_inject`(记录 `deploy_none_to_injected`)。grant 落盘后 deploy 失败的中间态由下一轮**只补** `deploy_inject`,消费侧 hint 现读兜底(不依赖记录 deploy 维度);均不得凭旧 journal 复活授权。须有该中间态的确定性崩溃点用例与变异锚点。
9. **【S1-c】闭包门订正登记**(主代理裁定 4):授予汇点模块首次进入 worker 生产闭包。**只**在本条逐项登记放行项,精确到「文件:装配函数」;每处放行配负向用例(再多一个汇点 / 调用方即红);`stage/growth.ts` 冻结面不动;改到的检查面逐条写理由。登记表:(S1-c 落地时填写;S1-a / S1-b 不放行任何新引用。)
10. **fail-closed 清单**:pass 缺 / 伪 / 非本回合 / 非本 op / 非本候选 / 已用过 / 锁已释放 → `growth_denied`,零写入;ops 未装配 → `growth_unwired`(先于任何其它码、零读口调用);reader 读失败 / 端口缺失 / 返回非法值 → 拒(沿用 `evaluateGrowth` 既有口径,不新增「读失败放行」);记录无摘要 → 增影响拒;授予之后的撤销不靠令牌(消费侧现读,已接受残余);写后复核**不做**(主代理裁定 1:D v4 §3.5 自述只缩窗口、不作依据)。
11. **不变**:不改 `RSI_AUTO_PHASE`(恒 0);不新增能力键(`growth_guard` / `admission_writer` / `judge_source` 由提相位 PR 追加,本条只保证「缺则拒」)。
12. **【S1-b】第 5 条的细化(只增不改;偏离字面处在此登记)**:`claim` 的 op 判定仍由注入的 `GrowthStage.ops` 决定,但**先于**候选身份校验与权威记录现读(`growth_unwired` 先于 `claim_bad_request`、先于任何读口 / 记录读;旧用例 `('deploy_inject', null)` → `growth_unwired` 因此不变);候选类 op 的请求里 `lifecycle` / `source` 取自**现读的权威记录**(`readRecord` 窄端口,缺 = 候选类 op 视为未装配;记录缺 → `candidate_absent`、`(id, sha)` 不符 → `candidate_changed`、读失败 → `record_unreadable`,零读口调用)。`D3D_GROWTH_OPS` / `D3D_GROWTH_STAGE` 原样保留(D3d 的断言钉着它们),D2 另设 `D2B_GROWTH_OPS` / `D2B_GROWTH_STAGE` = `{bootstrap, candidate_create, shadow_to_canary, deploy_inject, grant}`,**不含 `admission`**:冻结的 `OP_CHECK_PROFILE.admission` 的 G11 与 `extra` 皆 off,读口的 `wired:false` 对它读不到,装配它会让生产全绿读口铸出 admission pass(有红测证明);`stepAdmission` 的授权随 W10b 接线时另行装配。候选类 op 的钩子在 `update-ref` 之前**再现读一次外部否决**(`checkGrowthVeto`)再 `requireGrowth`:claim 与提交之间出现的否决(B / U / 暂停 / 凭据命中)被拦下(`shadow_to_canary_pause_between_guard_and_write`);`candidate_create` 的钩子保持 D3d 行为(只消费),claim 之后的否决属已接受残余(消费侧 hint 现读)。第 5 条「`grant` / `admission` 在中间态恒拒」中,`grant` 由 G11 `versions` 兑现,`admission` 由「不装配」兑现。
13. **【S1-b】候选类读口**:`GrowthReaderSources.candidateExtra`(`growth/candidate-extra.ts`)= 候选类 op 的 D 专属列:来源缺失 → `source_unknown`;`lifecycle` 与 op 不符(`shadow_to_canary` 要 `shadow`,`grant` / `deploy_inject` 要 `canary`)→ `creation_unready`;purge journal 在场 → `purge`,读不出 → `creation_unready`;near 指纹能力非 ready → `near_fp_unavailable`;`deploy_inject` 另要 `canary.json` 与候选 `(id, sha)` 对应。缺注入 = `creation_unready`。`candidateTaint`(`growth/candidate-taint.ts`):记录缺 / 暂存提案缺 / `growthEvidenceTrusted` 不成立(无摘要或证据被换)→ `unknown`(不调扫描器);扫描输入取自现读的权威记录(与证据核验同一来源,不取请求里的 `source`);扫描 `unavailable` 或候选在 `unknown` 中 → `unknown`;在 `tainted` 中 → `tainted`;否则 `clean`。`conflict` 本块不产出(缺省方向仍是拒绝)。事实源全部经注入的窄端口;`assemble-growth.ts` 已用只读源注入二者(`nearFpReady` 取近似指纹能力快照、`readPurgeJournal`、`readCanaryDoc`、`readRecord`、暂存提案 `reads.staged`、`createTaintScanner(makeTaintFacts(io))`;**不引入任何写出口**),与 S1-a 写明的「读口接线属 S1-b」一致;相位恒 0 且 `admission` 读口恒 `wired:false`,生产对这些 op 仍恒拒。`conflict` 在 `src/` 内没有任何生产产出方(grep 未查到),缺省方向仍是拒绝。
14. **【S1-b】`assemble-growth.ts` 的 claim 改注入 `D2B_GROWTH_STAGE` 与 `readRecord`**(bootstrap 仍用 `D3D_GROWTH_STAGE`);相位恒 0、`admission` 读口恒未接线,生产行为对候选类 op 仍是恒拒,拒绝码由 `growth_unwired` 变为读口给出的码。不放行任何新的汇点引用。
15. **【S1-b】汇点提交前复核的落地细则(细化第 6 条)**:`CanaryWriterDeps.recheck` / `AdmissionWriterDeps.recheck`(`GrowthRecheckPort`,必填,装配处每回合现建)缺或形状不符 → 在任何数据读写 / 写 tmp 之前(两把锁断言之后)`refused{growth_denied:recheck_unwired}`(`stepAdmission`:`blocked{…}`)。复核回调在 tmp 写完之后(现行 `createExclusive` 不 fsync,本块**不**改持久化强度;D v4 §3.5 / 本条第 6 条原文的「fsync 之后」据此订正为「写完之后」)、rename 之前、`assertHeld` 之后调用;回调返回后另有一次 `assertHeld` 再 rename(锁在复核期间丢失 → 原样抛出、不 rename:`pass_after_lock_release_refused`);复核函数 `grant`:权威记录现读(在、`lifecycle === canary`、`content_sha256` 一致)→ 撤销凭据未列 → purge(能力就绪 ∧ journal 不在场)→ 判官(读口 → `normalizeJudgeVerdict`)→ `checkGrowthVeto` → `requireGrowth`;`admission`:purge → `checkGrowthVeto` → `requireGrowth`。拒绝码:`candidate_not_canary` / `content_changed` / `revoked` / `purge` / 判官各码 / `stale:<StaleGrowth 原因>` / `recheck_unreadable`(读失败,不放行)。**无论成败 pass 都作废**;复核函数在 `requireGrowth` 成功之后才签发**复核回执**(模块私有登记表,绑定被消耗的 pass),`writeRsiFileAtomic` 在 tmp 写完之后、每次调用新建一个**票据**交给回调;端口方法多收一个票据实参,回执绑定 pass 与该票据。汇点在回调里用 `isRecheckReceipt(回执, 自己的 pass, 票据, 作用域)` 核对(作用域由汇点用自己手里的候选 / admission 独立构造:`grantScope(cand)` / `ADMISSION_SCOPE`,端口误转发 / 复核了别的候选 = 不符;**一次性**:核对通过即从登记表删除),核不过 = `recheck_unverified`(误装配的空实现 / 提前返回 / 别的 pass 的回执 / 重放旧回执 / **提前签发、尚未核销的旧回执**都不能 rename);撤销读口只认严格布尔(`true` → `revoked`;非布尔 → `recheck_unreadable`);复核的候选身份取自已校验、即将落盘的文档(不再读调用方输入);失锁类错误在作废后原样上抛,汇点不转成 refused,`writeRsiFileAtomic` **只在回调抛 `PreRenameDenied`(复核拒绝)时**丢弃 tmp(删除前再断言一次锁,失锁原样上抛、不删 tmp、不降成业务拒绝),其它错误(含失锁)原样重抛、不碰文件系统(残留 tmp 由下一个持锁写者入口清理);任何失败目标文件都不动。`GrantRefusal` / `AdmissionStep.blocked.why` 新增 `growth_denied:<码>` 变体(类型加法,既有变体与用例不变)。
16. **【S1-b】`beforeRename` 的强制方式**:`writeRsiFileAtomic` 新增第 6 个**可选**形参 `beforeRename`(缺省 = 现行为,只减影响写者不需要;传了不是函数 = 任何写之前抛错);**汇点必须传**——由 `test/rsi/d2b/sink-recheck-arch.test.ts` 的 AST 门钉住(`pass_param` 汇点的 `writeRsiFileAtomic` 恰 6 实参、第 6 个是函数表达式且经 `d.recheck.<方法>(pass, …)`、第四条语句(`hasSinkPass` 门与两把锁断言之后、任何数据读写之前)核对端口形状;每项带正向对照)。`d1b2/growth-sinks-arch` 的写出口覆盖(按 `writeRsiFileAtomic` 调用名反查)不变。
17. **【S1-b】闭包与检查面**:本块**不放行**任何新引用(第 9 条登记表仍空):`growth-recheck.ts` 只被汇点(`canary-writer.ts` / `admission-write.ts`)引用,不含任何增影响符号引用;`assemble-growth.ts` 的新增依赖全是只读(见下),没有放行任何增影响汇点。未改 `stage/growth.ts`、`c1-inert` / `c1b-closure` / `d1a/inert` 的白名单与入口集合(`assemble-growth.ts` 新增的只读 import:`candidate-extra` / `candidate-taint` / `steps/taint-scan` / `canary/permit-read` 与 `near-capability` 的 `nearFpReady`,均不含增影响符号;这是**检查面的唯一接触点**,以 `c1b-closure` / `import-closure` / `d1a/inert` 全绿为准)。`post_cas_state_change_still_blocked_at_consumer` 的消费侧不变量(记录已 canary 之后出现暂停 / 凭据,hint 仍现读排除)由既有 `test/rsi/canary/w5-hint-e2e.test.ts` 的「AUTO_PAUSE 在场 → excluded/paused」「撤销凭据落盘后的下一次 hint 即停注入」两条覆盖,本块不重复造夹具。改到的既有测试夹具(只补必填字段 / 换成同回合的真 pass + 真复核端口,断言与用例名不变):`w5-writer` / `w5-admission` / `w7-clear` / `d1b2/sinks-pass` 经 `growth-fixture.ts` 的 `mintWithRecheck` / `UNUSED_RECHECK`。
18. **【S1-b】订正(主代理 2026-12-14 裁定;只增不改)**:**Q1** 第 5 条「`D3D_GROWTH_OPS` 逐项加 …、`admission`」**不装配 `admission`**:`D2B_GROWTH_OPS` 恰为 `{bootstrap, candidate_create, shadow_to_canary, deploy_inject, grant}`(第 12 条已写理由;冻结 profile 下 `admission` 的 G11 / `extra` 皆 off,装配它会让生产全绿读口铸出 admission pass,有红测证明),`stepAdmission` 的授权随 W10b 接线时另行装配,「`admission` 读口恒 `wired:false`」由「不装配」兑现。**Q2** 第 6 条「tmp 写完并 fsync 之后」订正为「写完之后」(**既有**:`createExclusive` 在全仓都不 fsync,非本块引入;本块不改持久化强度;补 fsync 的持久性另立一块登记为遗留)。
19. **【S1-b】第 10 轮加固(只增不改)**:①`grantCanary` 在调用复核端口之前固定候选身份快照与预期回执作用域,端口收到冻结副本;`makeGrowthRecheck.grant` 对候选字段各只读一次;②`candidateTaint` 按单候选扫描契约校验条目(条目 id 须是本候选,`unknown` 条目须带合法 `why`),不符归 `unknown`;③`claim` 对权威记录读口的非法返回 / 字段 getter 抛错统一 `record_unreadable`(失锁原样抛);④`sink-recheck-arch` 门以导入符号为基准,禁止 `writeRsiFileAtomic` 在受检直调之外被引用(别名 / 传参 / `.call` / 命名空间导入 / 受检函数外调用),并结构化核对复核调用的票据实参与「写调用之前固定」的预期作用域。
20. **【S1-c】授予子步(落地第 7 条)**:`assemble-growth.ts` 的 `makeGrowthStep` 在个人步与 `s3Aftermath` 之后、`out.halted === null` ∧ `out.breaker === null` 时调 `runGrantStep`(`growth/grant-step.ts`;无状态编排,不存盘、不跨轮缓存 pass、无重试计数)。每个 `lifecycle=canary` 的记录(按 id 升序)现读 `canary.json`:与候选 `(id, sha)` 对应 = 已授予;缺 / 不对应 = **`canary_pending_grant`(派生态)**;读不出 = 拒(`canary_unreadable`,不当作 pending 去覆盖)。pending → `mintGrant`(`growth/grant-mint.ts`:装配核对先于任何读 → 候选身份 → 权威记录现读 → `evaluateGrowth({op:'grant'})` → `checkGrowthVeto`;与 `claim.ts` 同口径,**不改 `claim.ts`**)→ `plan` → `grant`(`makeGrantSinkPort` = `round.writeAdapter('grant', …)` 包装的 `grantCanary`;写后 `gen` 前进,同回合旧 pass 全部失效)。`plan` 为 null → 已铸 pass 当场作废(`grant_plan_unavailable`)。pass 绑定回合 / op / 候选且一次性,每轮现铸,**暂停期间没有任何可复活的存盘 pass**。单轮内每候选 `grant` 至多 1 次、每 (候选, agent) `deploy_inject` 至多 1 次。`GrowthStepReport` 不加字段(`granted` / `deployed` 只在 `GrantStepReport` 里,拒绝并入既有 `denied`)。
21. **【S1-c】授予顺序与崩溃点恢复(落地第 8 条)**:同候选先 `grant` 后 `deploy_inject`;`deploy` 之前现读 `canary.json` 匹配,逐 agent 前再现读最新记录(上一个 agent 的提交已改变记录,旧快照会被 `applyEvent` 判 stale);已 `injected` 的 agent 不动(幂等)。崩溃点:①mint 前 / 复核拒(rename 前)→ `canary.json` 不变、零 deploy,下一轮重铸 pass;②rename 后写成功但抛错(`grant_threw`)→ 本候选本轮止,下一轮现读见 `canary.json` 匹配,**只补 `deploy_inject`、`grant` 调用 0 次**;③deploy 的钩子之后提交之前崩溃 → 记录未变,下一轮重新 `claim`(新 pass),不复活旧授权;④deploy 提交后崩溃 → 下一轮现读见 `injected`,不再提交。`applyEvent` 返回 `halt`(完整性类)→ 整个子步中止并上报 `halted`;失锁类错误原样上抛(之后零端口调用);任何端口读失败 = 拒,不存在「读失败放行」。恢复路径只经 `applyEvent` / 汇点,**不调 `update-ref`**(提交底座的 `beforeRefUpdate` 钩子在 `update-ref` 之前;本块无 git 仓库夹具,argv 级断言归既有 purge / rewrite 用例)。**90 日限期**(主代理 2026-12-15 裁定 Q2 的结论):canary 限期是**既有**机制(R21-4.1 / R21-7.4:进入 canary 满 90 个 UTC 日 → `canary_limit` → `rolling_back`,`target_terminal=expired`;`assemble-personal.ts` 的 `expire` 步按记录计,**不看 `canary.json`**),pending 候选照常适用;子步**不**新造到期逻辑、不对 pending 续授(用例 `pending_grant_expires_90d_rolls_back`:第 89 日拒、第 90 日放行,回滚后子步零动作)。
22. **【S1-c】闭包门订正登记(落第 9 条登记表;本条是登记处,第 9 条原行不改)**:授予汇点模块经授予子步首次进入 worker 生产闭包。只改 `test/rsi/stage/c1b-closure.test.ts` 的 FULL 档(`FULL_SITES` / `FULL_BANNED_MODULES`),**cutGrowth 档与 `c1-inert` / `d1a/inert` / `d3c-arch` / `d1b2/growth-sinks-arch` 不改**(核对:它们钉的是 stage 目录白名单 / fp 与 facts 文件的闭包 / 汇点定义扫描,`grant-step` 不引入它们的对象)。逐项:**G1** `FULL_SITES`:`grantCanary` 允许集由 `[]` → `[canary-writer.ts(定义), assemble-growth.ts]`,`hasSinkPass` → `[canary-writer.ts, growth-sinks.ts]`,`GROWTH_SINKS` → `[growth-sinks.ts]`,新增 `makeGrantPassMint` → `[assemble-growth.ts, grant-mint.ts]`、`runGrantStep` / `deployViaApply` → `[assemble-growth.ts, grant-step.ts]`、`makeGrantSinkPort` → `[assemble-growth.ts]`、`makeGrowthRecheck` → `[assemble-growth.ts, growth-recheck.ts]`,`evaluateGrowth` / `requireGrowth` / `checkGrowthVeto` 各加 `grant-mint.ts`(后两者另加 `growth-recheck.ts`:提交前复核在汇点回调里消耗 pass),`applyEvent` 加 `grant-step.ts`(FULL 档独有,`CALL_SITES` 原样)——为什么:授予汇点与它的 pass 校验首次进闭包,铸 grant pass 与 `deploy_inject` 提交是子步的两个必要调用点;**变弱?否**:仍是「符号 → 允许文件」的逐文件精确表,没有目录级放行,新增调用方 = 红;`grantCanary` 允许集含装配根仅因 `identHits` 按文件计,引用的精确度由 G3 保证。**G2** `FULL_BANNED_MODULES`:`canary-writer.ts`(汇点本体)与 `growth-sinks.ts`(它的传递依赖)移出整体禁入,`admission-write.ts` **仍整体禁入**——为什么:授予汇点必须进闭包;**变弱?**模块级禁入对这两个文件失效,但由 G1 的符号表(其余文件出现 `grantCanary` / `hasSinkPass` / `GROWTH_SINKS` = 红)与 G3 补回,`stepAdmission` 引用数另断言 0。**G3** 新增 AST 门 `grant_sink_only_referenced_from_grant_step`(`grantSinkViolations`):整个闭包(运行时与类型两种口径)里标识符 `grantCanary` 的引用(排除 `canary-writer.ts` 的函数声明本身与 import 说明符、注释、字符串)恰 1 处,位置 = `assemble-growth.ts` 的函数声明 `makeGrantSinkPort` 内的一次**调用表达式的被调用者**;说明符只许在装配根导入;禁别名(`as`)、禁对 `canary-writer` 的命名空间导入与 `export *`、禁当值传递;正向对照(另一文件 / 同函数第二处 / 别的函数 / 别名赋值 / `as` / 命名空间 / `export *` / 零引用 / 定义文件自调)各红——为什么:主代理裁定 4(白名单精确到「文件:函数」);**变弱?否,更强**:原来整体禁入只看符号出现在哪些文件,现在精确到函数与引用次数。`stage/growth.ts` 冻结面不动。
23. **【S1-c】生产装配对 `plan` / `bodyOf` fail-closed(遗留)**:`GrantInput`(`p_by_agent` / `agents_inject` / `background_fp` / `background_fp_ex` / `policy_fp`)与注入正文 `bodyOf` 在仓库里没有生产来源(W10b / 准入写者才有)。生产装配 `plan` 恒返回 null(`grant_plan_unavailable`)、`bodyOf` 恒返回 null(`body_unavailable`);同时 G11(`admission` 读口恒 `wired:false`)先于它们拒绝,二者生产不可达。**不加能力键、不置真任何能力、不改 `RSI_AUTO_PHASE`**(第 11 条原样)。`stepAdmission` 仍无生产装配(第 18 条 Q1)。
24. **【S1-c】ED2 / ED7 夹具声明**:`test/rsi/d2c/ed2-ed7.test.ts` 是**假事实源 + 真授权 / 真汇点 / 真 `applyEvent`**:读口是真 `makeGrowthReaders`,仅把 `judge` 换成放行、`admission` 在「有效」档换成 `wired:true / effective / versionsMatch`;同一世界换回不覆盖的生产形读口 → `grant` 被拒(`admission`)、`canary.json` 不存在。**夹具不证明生产放行**。shadow → canary 的 promote 不在此真跑(`candidate-step` 既有用例覆盖),夹具直接把记录置为 canary;「hint 读到」断言消费侧读口 `readCanaryDoc` 见到该候选(hint 自身的现读排除另见 `canary/w5-hint-e2e`)。ED7:AUTO_PAUSE / diverged / purge journal / 暂停标记 / 撤销凭据各一,四个入口(`grant`、`deploy_inject`、`shadow_to_canary` 的 `claim`、`admission` 的 evaluate + 提交前复核;`admission` 在 `D2B_GROWTH_STAGE` 下另断言 `growth_unwired`)全拒,对照世界全放行。

#### W0-44 W10a:发版相位闸、摘要绑定与「一 PR 一级」检查(2026-12-15;编号是占位,以合并顺序定号,合并前 `git grep "W0-4[4-9]" origin/*` 再核;承 W0-13、W0-26 第 13 / 15 条、W0-29 第 7 条;主代理 2026-12-10 裁定 Q1–Q10)

**状态与边界**:本条只落 **S1**(闸与检查的实现、契约、测试);`RSI_AUTO_PHASE` **保持 0**(0→1 是 S5,不在本条)。`release-tag.mjs`(S2)、不可绕测试清单(S3)、0→1 / 1→2 的两个 PR 不在本条。已发布条款原文不改:W0-13 只补实现口径,W0-29 第 7 条加「订正见 W0-44」。无迁移。

1. **构建期相位哨兵**:`src/contracts/rsi.ts` 导出 `RSI_AUTO_PHASE_SENTINEL`,由 `RSI_AUTO_PHASE` **模板化生成**,形态 `@@RSI_AUTO_PHASE=<n>@@`(`<n>` 为规范十进制)。它被模块级 `BUILT_PHASE` 真实引用,所以打包器不会摇掉它(实测:真 `npm pack` 后的 `dist/` 里 `RSI_AUTO_PHASE` 标识符已被内联折叠、按源码形态 grep 不可行;哨兵模板被折叠成唯一字面量,恰一处,值 0)。**源码、注释与别的字符串里不得复写该前缀**(包内不压缩,任何同形文本都会被发版闸多计一次;测试钉住「全仓 `src/` 只出现一次」)。
2. **运行期交叉比对与两条保证(如实区分)**:①**运行期同源**:`BUILT_PHASE = builtPhaseOf(哨兵, RSI_AUTO_PHASE)`——哨兵与编入的常量不一致(漂移 / 被改包)= `-1`;`phaseAtLeast` 与 `capabilityAvailable` 的**缺省实参**取 `BUILT_PHASE`(显式传入的相位不受影响),`-1` 下所有相位判断为假,`phaseAtLeast` 对未知相位名也为假(不与 `-1` 碰撞)。②**发行交叉核验**:发版闸只对**哨兵 ≥ 2** 的产物再读真 CLI(`rsi auto status --json` 的 `phase`);**相位 0 的产物只有静态哨兵核验**(相位 0 下 `rsi auto *` 全是桩,退 64、不输出 `phase`),这是显式例外而非读失败后的放行。**残余(留 S3 的不可绕测试清单)**:生产里仍有直接读裸 `RSI_AUTO_PHASE` 的缺省点,它们不经 `BUILT_PHASE`:`hint.ts`(2 处)、`assemble-write.ts`、`assemble-worker.ts`、`auto/deps-write.ts`(2 处)、`auto/read/status-keys.ts`(2 处)、`auto-config.ts` 的缺省形参。**`auto/entry.ts`(`rsi auto *` 入口,即发版闸读 `status --json` 的那个生产入口)的缺省已改取 `BUILT_PHASE`**,所以哨兵 ≥ 2 的产物里 `auto.phase` 反映的是经哨兵校验的相位。**既有语义(非本条引入)**:`missingPhaseCaps` 对非法 / 越界相位返回「全集里尚缺的项」,生产能力齐全时缺项为空。
3. **发版闸 G5**(`scripts/lib/phase-gate.mjs` 纯函数 + `scripts/check-release-tgz.mjs` 取数):只扫待发布 tarball 里 `dist/` 下的 `.js/.mjs/.cjs`(`.map`、`.d.ts`、其它路径不计),正则 `@@RSI_AUTO_PHASE=([^@\r\n]{0,32})@@`,每出现一次计一个。判据(全部 fail-closed,纯函数缺输入 / 缺字段 / 类型错一律返回编码拒绝、不抛异常):`phaseCount` / `expectedPhase`(同一检出的 tsc 构建产物里 `RSI_AUTO_PHASE_ORDER.length` 与 `RSI_AUTO_PHASE`,独立于 tarball)取不到 → `REL_PHASE_ORDER_UNKNOWN`;没有哨兵 → `REL_PHASE_UNREADABLE`;多于一个(同值也拒)→ `REL_PHASE_MULTI`;值非规范十进制或 ≥ `phaseCount` → `REL_PHASE_INVALID`;值 = 1 → `REL_PHASE_V1A`(0→1 与 1→2 两个 PR 之间的中间态不得发版,W0-13);**值 ≠ `expectedPhase` → `REL_PHASE_MISMATCH`**(所以「带 0 哨兵的非 0 构建」不能借 V0 例外溜过);值 ≥ 2 时再在解包产物里跑 `rsi auto status --json`,只认 JSON 的 `auto.phase`(真 CLI 的文档形状,`src/rsi/auto/read/status.ts`),读不到 / 非非负整数 → `REL_PHASE_UNREADABLE`,与哨兵不等 → `REL_PHASE_MISMATCH`;值 = 0 且等于 `expectedPhase` 通过(不读运行期)。`release.yml` 的「Pack and gate」步已调用 `check-release-tgz.mjs`,故 G5 并入即成为 CI 第二道(G8);既有三类违规码与 G5 的违规一起输出、不短路。
4. **摘要绑定 G6**(`scripts/lib/tgz-digest.mjs` 纯函数 + `scripts/tgz-digest.mjs` 壳):`npm pack` 后先算 sha256,`check-release-tgz.mjs --sha256 <hex>` 核对读入字节(不等 → `REL_DIGEST_MISMATCH` 并**立即退出,不解压、不执行包内任何代码**;`--sha256` 缺值 / 重复 / 非 64 位小写十六进制 → 用法错退 2),摘要写入 `RELEASE_TGZ_SHA256`;独立一步「Re-verify tarball digest before publish」在 `npm publish` 之前复核同一路径的字节(变量为空 / 未设置同样失败);`npm publish` 仍是最后一步、只有一条命令、只用 `$RELEASE_TGZ`。**边界(如实)**:保证的是「Pack 之后、Publish 之前复核同一路径」;**不**声称消除复核与 `npm publish` 打开文件之间的窗口(那需要额外的制品约束,不在本条)。
5. **一 PR 一级**(`scripts/lib/phase-step.mjs` 纯函数 + `scripts/check-phase-step.mjs` 取数,`ci.yml` 在安装后、类型检查前运行):以 `merge-base(origin/main, HEAD)` 与 HEAD 各读一次 `src/contracts/rsi.ts`,`RSI_AUTO_PHASE` 的声明经 **TypeScript 语法树**定位——顶层唯一一处、`export const`、无类型标注、初始化器是写法规范的十进制整数字面量,注释 / 字符串 / 模板里的同形文本不算,形状不符一律不可解析;差值 ∉ {0, +1} → `PHASE_STEP_LEVEL`;**+1 的 PR 只许**:`src/contracts/rsi.ts`(归一化常量行后逐字相同)、`test/`、`docs/`,其余路径(含 `package.json`、锁文件、根配置、`packages/`、`scripts/`、`.github/`、其它 `src/`)一律 `PHASE_STEP_SCOPE`(`git diff --name-only --no-renames -z`,重命名按删 + 增各计一次);`RSI_AUTO_PHASE` 所在文件在**任何比较之前**先要求基点与待检两端的 git tree mode 都是普通文件(`100644` / `100755`;符号链接 `120000`、子模块 `160000`、取不到 = `PHASE_STEP_SCOPE`,即使相位文本可解析且差值为 0——`git show` 对符号链接读到的是链接目标文本,不是参与构建的源码),+1 时另要求 mode 前后不变(取数顺序:先读两端 mode,两端都是普通文件才读 blob;符号链接 / 子模块 / 缺失条目不读内容,因而恒报 `PHASE_STEP_SCOPE` 而不是 `PHASE_STEP_GIT_FAILED`);`PHASE_STEP_SCOPE` 诊断里的路径用 `JSON.stringify` 单行输出;不可解析 → `PHASE_STEP_UNPARSEABLE`;基线解析不出 / 浅克隆 / git 失败 → `PHASE_STEP_BASE_UNRESOLVED` / `PHASE_STEP_SHALLOW` / `PHASE_STEP_GIT_FAILED`(退 1,不通过)。main 上的 push 事件 HEAD 即基线,差值 0。**如实边界**:这是「该检查按规则拒绝」;谁能改规则(受保护的必过检查与评审)属仓库设置,由 owner 负责,契约不写「不可绕」。
6. **订正 W0-29 第 7 条 / W0-33 第 4 条 / W0-40 第 7 条的「`RSI_PHASE_REQUIRES.V1a` 即全集」(Q2)**:V1a 的必备能力改为**显式列表** `RSI_V1A_CAPS`(当前 18 项,内容与改前全集相同,行为不变),`RSI_PHASE_REQUIRES.V1a` 引用它;之后往 `RSI_ASSEMBLY_CAPS` 追加的能力(如 V1b 的)不再自动成为 V1a 必备,要纳入 V1a 须在该列表显式追加并走契约订正。(规划稿把该句记为「W0-26 第 7 条」;按文本核对,「V1a 即全集」实在 W0-29 第 7 条,订正标注加在那里。)
7. **谁打 tag(Q1,只订文档口径,不改 W0-13)**:官方 tag = 人批准、`scripts/release-tag.mjs` 执行(W0-13 既有决定);`docs/npm-first-publish.md` §6.4 的「用户手敲 `git tag -s`」是首发期的历史口径,加指向本条。脚本由 S2 交付;**在此之前仍是人手打 tag,CI 的 G5 / G6 是唯一自动闸**。
8. **相位 0 期间紧急补丁冻结官方发版(Q10;人工规则)**:W0-44 合并到 W10b 的验收取数口就位之间,官方发版冻结;确需应急须 owner 当次授权并另注入「读已登记全量 PASS 记录」的取数口,**不改闸、不给闸加旁路**。执行点 = S2 `release-tag.mjs`「无取数口即拒」+ owner 的 tag ruleset(GitHub 仓库设置,列给 owner);**S1 的 workflow 不自动执行它**,不得把本条文字计为 workflow 已拒绝。
9. **范围外 / 已知弱点**:G3(tag 提交只需是 `origin/main` 祖先)对闸合并**之前**的历史提交打 tag 不设防,真正边界是 tag ruleset、环境审批与 `release-tag.mjs`(S2);G9(带键回滚审计版本前提)、G10(不得与早于 B 的构建混跑)、G12(旧版读新键)为 release-checklist §5 的人工 / 后续项。
10. **取代关系**:只补 W0-13「检查并入 `scripts/check-release-tgz.mjs`」的实现口径;**不改** W0-13、W0-26、W0-29、W0-33、W0-40 正文;`RSI_AUTO_PHASE` 与相位有序表不动。
11. **第 5 条的增订(验收后补充;上列条款正文不改)**:①**CI 基线是不可变 sha**:`ci.yml` 的 Phase step 单步按事件取基线,`pull_request` 取 `github.event.pull_request.base.sha`,`push` 取 `github.event.before`,经 `node scripts/check-phase-step.mjs --base "$BASE_SHA"` 调用;其它事件、基线为空 / 全零(首次 push / 新分支)一律失败,稳定码 `PHASE_STEP_BASE_UNRESOLVED`,不默认放行;CI 里不得无参调用(无参仍按 `merge-base(origin/main, HEAD)`,仅供本地手跑,第 5 条正文所述即此口径)。②**显式 `--base` 的校验**:必须是 40 位小写十六进制、本仓库里存在的提交本身(指向提交的 annotated tag 对象 sha 不算)、且是 HEAD 的祖先(否则 `PHASE_STEP_BASE_UNRESOLVED` / `PHASE_STEP_BASE_NOT_ANCESTOR`),不接受分支名、`HEAD` 等可变引用;比较基点就是该 sha。③**子模块不被忽略**:路径清单取自 `git diff --ignore-submodules=none`,`.gitmodules` / 配置里的 `ignore = all` 不得让既有 gitlink 的更新从清单里消失(+1 的 PR 里白名单外的 gitlink 更新 → `PHASE_STEP_SCOPE`)。④**先看 mode 再读 blob**:相位文件的符号链接 / gitlink / 缺失条目一律 `PHASE_STEP_SCOPE`(blob 是否合法 UTF-8 无关),`PHASE_STEP_GIT_FAILED` 只留给普通文件读取失败 / 非法 UTF-8。⑤**路径诊断单行**:`PHASE_STEP_SCOPE` 里的路径经 JSON 转义,并把 U+2028 / U+2029 显式写成反斜杠序列。
12. **`scripts/release-tag.mjs`(W10a S2;只增,上列第 1–11 条正文不改)**:①**形态**:`node scripts/release-tag.mjs [--repo <dir>] [--dry-run] <vX.Y.Z[-预发布]> <40 位小写提交 sha>`,编排核心 `scripts/lib/release-tag-core.mjs`(只依赖注入的端口,不碰文件系统 / 进程 / 环境)与真实端口 `scripts/lib/release-tag-ports.mjs` 分离;CLI 壳只在组装处接线。②**无注入即拒**:端口 `acceptance.fetchAcceptance(sha)` 缺失 / 非函数 → `TAG_ACCEPTANCE_UNWIRED`(优先于其它端口缺失的 `TAG_PORT_MISSING`),**此时不触达任何 git / worktree / 闸端口**。CLI 壳在 W10a 阶段**不组装**验收端口(W10b 交付),所以目前对任何通过参数解析的调用恒拒(用法错退 2);这是第 8 条「官方发版冻结」的执行点,**不是**远端禁止发布(`release.yml` 仍由 `v*` tag 触发,远端边界是 tag ruleset 与环境审批,见第 9 条)。owner 的应急授权不让脚本放行,只能另注入取数口。③**严格判定**(任何一项不满足 = 拒,抛错 / `null` / `undefined` 按拒绝):`isAncestorOfMain === true`(真实端口把远端 main 强制 fetch 到**本次调用独占**的私有 ref,读出提交值后立即删除该 ref,再对该值判祖先;fetch / 读取失败即抛)、`tagExists === false`(本地与远端 `ls-remote` 都核,读失败按「已存在」拒)、`resolveCommit(sha) === sha`(拒缩写 / tag 对象);验收记录 `{sha, result, scope, job}`:`sha` 完整 40 位小写且等于待打 sha、`result === 'PASS'`、`scope === 'full'`(全量,非窄作业)、`job` 非空白串,字段只读一次,记录先于建 worktree 校验;闸运行器返回判别字段 `stage`,只认 `passed` 且 `headSha === sha`。④**隔离 worktree**:`git worktree add --detach` 到新建临时目录,在其中跑被打 tag 提交**自己的**闸(`git status` 为空、HEAD = sha、`pnpm install --frozen-lockfile --ignore-scripts`、`pnpm run build`、`build-payload`、`check-publish --tag`、`npm pack` 到独占目录且恰一个 tgz、`tgz-digest print`、`check-release-tgz --sha256`、`tgz-digest verify`,即 G1–G6 同一组脚本与参数);旧提交缺这些脚本则步骤失败即拒。这是**发版前的本地核对,不声称与 CI 等价**(CI 仍在 tag 触发后独立重建并再跑一次)。`worktree.add` 失败由适配器自行回收部分产物;返回后无论结果如何都 `remove`,**清理失败阻断原本会成功的路径**(`TAG_CLEANUP_FAILED`),已有主失败码时保留主码并附清理诊断。所有 git 子进程都带 `GIT_NO_REPLACE_OBJECTS=1`(`refs/replace/*` 不得改变判祖先 / 检出 / 闸读到的历史与树),带 `info/grafts` 的仓库拒绝判祖先;`origin` 的取数 URL 与推送 URL 必须各恰一个且逐字相同(`pushurl`——含与读端相同的显式配置——/ 多 url / 空值 / 含控制字符或换行的值一律拒,不丢空行、不把值悄悄修成另一个路径),该 URL 在一次发布(一个端口实例)内**固定一次**,fetch / ls-remote / push 都直接用它,中途 `origin` 被改指别处即拒;URL 与某个 remote 同名(git 会把位置参数当 remote 名解析)也拒;**旧式 remote 定义**:`$GIT_DIR/remotes/origin` 或 `branches/origin` 存在(`lstat`,任何类型,含目录与悬空符号链接;读不出且非 ENOENT 也拒)→ 拒报 `TAG_URL_REWRITE`(它们不一定出现在 `git remote` 列表里,却会被 git 按名字解析;URL 本身「像名字」且 `remotes/<它>` / `branches/<它>` 存在时同理);**端点值取原始配置值**:`git config -z --get-all remote.origin.url` 按 NUL 切分,恰一条、非空、无控制字符 / 换行、不含 U+FFFD(非 UTF-8 字节被解码的痕迹,值不能无损传回 git)、且 `get-url`(读 / 写)输出与它逐字节相等才放行,否则拒,同样报 `TAG_URL_REWRITE`(include 进来的第二条同样拒);旧式登记路径按 git 的原样检查,只去掉输出的一个换行,不 trim 名字里的首尾空白;**任何 `url.*.insteadOf` / `url.*.pushInsteadOf` 配置(所有作用域,以 `git config --get-regexp` 读;读不出配置也拒,只有明确的「没有」才放行)一律拒 → `TAG_URL_REWRITE`**,发生在任何 fetch / ls-remote / push 之前(位置参数 URL 在每条命令里还会被再重写一次,读写规则可以不同,固定字符串不等于固定了实际端点;宁可拒绝用了这类配置的发版机器);私有 fetch ref 的删除命令本身失败即抛,删后须确认「明确不存在」才继续(`rev-parse` 退出 1 且 stderr 为空才算明确不存在;悬空符号 ref / 损坏 ref 会有 warning,算「无法确认」);本地 tag 检查同口径(`tagExists` 只有明确不存在才继续查远端,无法确认即抛);`worktree add` 部分失败时按 `worktree list -z` 的**规范化后完整路径**(不是 basename / 后缀)认出本次登记项,先 `worktree unlock` 再 `remove --force --force`(初始化中断会留下带锁登记项),回收后再核对登记确已消失,读不出或仍在则在诊断里写明;打包目录清理失败不覆盖已形成的主失败阶段码(附清理诊断)。**残余**:`git tag -s` 创建后到读取 ref 之间,同一用户的本地进程若并发改写同名 ref,端口只能核对「读到的对象剥到的提交 = sha」并按对象 id 推送 / 条件回滚,不能证明读到的就是本次所建对象(签名 tag 无法脱离 ref 名预先生成),属本地信任域内的并发,不在本脚本防御范围。子进程只得到白名单环境(`PATH` / `HOME` / `LANG` / `TZ` / `TMPDIR` / `LC_*`;git 端口另加 `SSH_AUTH_SOCK`),**只承诺不转发 `NPM_TOKEN` / `NODE_AUTH_TOKEN` 等变量,不声称隔离了由 `HOME` 读取的配置文件**。⑤**打 tag**:核对类拒绝(上述②③④,均在创建之前)不触达 `createTag` / `pushTag` / `deleteLocalTag`;`dryRun` 省略 = 默认(真打),只认严格布尔值,显式的非布尔值(字符串 / 数字 / null)→ `TAG_BAD_OPTION`、零副作用(不悄悄降级);全部核对通过且非 `--dry-run` 才 `git tag -s`(创建返回本次 ref 的对象 id)并以 `git push --no-follow-tags <固定的 URL> <对象 id>:refs/tags/<tag>` 推送(显式 refspec,按**本次创建的 tag 对象 id**,不在推送时重新解析可变 ref 或 remote 名),**永不 force**、带 `--no-follow-tags`(本地 `push.followTags` 配置不得夹带别的 tag);创建后核对该对象剥到的提交等于待打 sha,否则按对象 id 条件删除并拒绝;推送失败只在本地 ref 仍等于本次对象 id 时回滚本地(`update-ref -d <ref> <old>`),若推送前端口自己复查发现 URL 重写(未发起推送),回滚本地成功后报 `TAG_URL_REWRITE`(不写「远端结果未知」);其余回滚成功 → `TAG_PUSH_FAILED`(诊断写明**远端结果未知**:推送报错不等于远端没收到;不自动重试、不删远端),回滚失败 → `TAG_ROLLBACK_FAILED`(本地残留需人工处理)。⑥**稳定码**(只增):`TAG_PORT_MISSING` `TAG_ACCEPTANCE_UNWIRED` `TAG_BAD_TAG` `TAG_BAD_SHA` `TAG_COMMIT_UNKNOWN` `TAG_NOT_ON_MAIN` `TAG_EXISTS` `TAG_ACCEPTANCE_MISSING` `TAG_WORKTREE_FAILED` `TAG_DIRTY_TREE` `TAG_SHA_MISMATCH` `TAG_BUILD_FAILED` `TAG_GATE_RED` `TAG_CLEANUP_FAILED` `TAG_CREATE_FAILED` `TAG_PUSH_FAILED` `TAG_ROLLBACK_FAILED` `TAG_INTERNAL` `TAG_URL_REWRITE` `TAG_BAD_OPTION`;退出码 0 完成 / 1 拒绝 / 2 用法错。⑦**不做(人工项,留 checklist §5)**:G9 `npm view` 版本序列核对、G10、G12;验收记录来源的可信度(W10b);直接推 `v*` tag 绕过脚本(只能靠 tag ruleset)。⑧**测试**:`test/build/release-tag.test.ts` 的间谍测试断言每种拒绝都不触达 `createTag` / `pushTag` / `deleteLocalTag`、已建 worktree 恰清理一次;真实端口只在测试自建的临时仓库与临时 bare 远端里写 tag。

#### W0-46 CAP-B:存储核三件套翻真与 `reconcile` 注入(2026-12-10;编号是占位,以合并顺序定号;承 W0-26 第 6 / 7 / 9 / 16 条、W0-40 第 7 条;主代理 2026-12-10 裁定 Q-e)

只增不改:已发布条款原文不动。本条把 W0-26 / B 系列已交付但「无人认领翻真」的三个能力键落成机械判据,并补上两处装配点缺的 `reconcile` 注入。

1. **三键口径**:`effects_ledger_write`(账端口 `sink` / `recovery` 由生产装配注入,且被副作用路径调用;`userVeto` 本次不验收:它的消费路径 `rsi veto` 在近似指纹未冻结前含黑名单批次整批 `deferred`〔W0-40 / W0-35〕,本条既不新增也不改变它的行为)、`audit_appender`(`appender` 被创建审计直连 / 带键审计出口调用)、`audit_compaction`(压缩器经 `compactorOf` 取同一次装配的三件套,并带真对账源)在 `PRODUCTION_CAPABILITY_TABLE` 与 `RSI_PRODUCTION_WIRED_CAPS` 里置真,二者仍逐项一致。置真的证据不是表本身,而是 `test/rsi/capb/capb-wiring.test.ts` 的真装配调用计数(命令路 `assembleWriteAdapters` + worker 路 `assembleWorkerStage`,真 `RsiStore`、真私有仓库)。
2. **`reconcile` 注入(两处装配点,fail-closed)**:`assemble-personal.ts`(worker)与 `assemble-write.ts`(命令)的 `assembleRsiStore({...})` 都传 `reconcile = createReconcileSource({ records: <同一份权威记录读口> })`,读口取持同一把个人锁的**纯读读口** `personalRepoPureReader`(不建目录、不收紧 `.git`、不恢复 journal、不写 `head.json`;合法 bootstrap journal 在场 = `bootstrap_pending`,按非 `ok` 处理)。缺省 = `sealed_unknown_event` 的那条缝不再留在生产里:对**水位线以下且明细行已不在审计文件中**的 replay(明细行仍在文件里的情形走追加器既有的同键判定,先于对账,本条不改),仅当权威记录派生出的行与待写行逐字段相等才 `compacted`;键不在记录里 / 字段不等 = `sealed_unknown_event`;权威记录读不出(仓库未建、`bootstrap_pending`、`.git` 结构不合规、坏 JSON / 坏 schema / 文件名与 id 不符的记录等,真实仓库适配器一律折成非 `ok`)= 抛 `store_io`,不以空集通过;`state_invalid` 只是读口返回 `ok` 但记录内容不合法时的防线,不是真实仓库坏记录的实际码。整个 replay(命中 / 不命中 / 读不出 / 合法 bootstrap journal 在场)前后,私有仓库目录与存储目录的全状态快照(文件列表 + 字节摘要 + 权限)逐项**不变**(快照只证明前后相等;读口不写由「纯读」实现与上述 `.git` 权限放宽、journal 在场用例共同钉住)。**单次装配内权威记录只真读一次**:`resolve` 的读口包 `snapshotRecordsPort`,一次装配(一把锁内的一个命令 / 一个 worker 回合)内多条待 replay 行共用同一份读结果,读失败连同失败一起固定(整体 `store_io`);失效边界 = 一次装配,不做跨回合 / 跨命令缓存,压缩器的对账源不包快照(仍每次调用重读)。`RsiStoreDeps.reconcile` 仍是可选形参(B1a 冻结面不变),必填性由测试(两处生产调用块都带 `reconcile`)钉住,不由类型钉住。
3. **范围边界**:`reconcile.resolve` 只对账**审计行**(转移条目行、创建待办行、终态保护标记行);账批次(墓碑 / 冷却 / 黑名单)的 replay 不经 `resolve`(W0-26 第 9 条:账按键与水位线裁剪处理)。水位线之后的转移是否「最终有唯一 keyed 明细行」(派生扫描补行)不在本条,归 `audit_sweep` 块,该键仍假。
4. **消费方未接线仍 fail-closed**:`effects_ledger_write` 翻真**不以**消费方(digest 冷却适配器、命令侧 `consumers`)就绪为前提;`rsi veto` 在 `consumers` 未提供时照旧报 `consumer=unwired` 退 1(W0-26 / B2 现行语义,属 fail-closed 方向,不因本条改变)。
5. **相位提升仍必红**:`RSI_PHASE_REQUIRES.V1a` 仍要求全集;本条后缺口 = `audit_sweep` / `recovery_scan` / `growth_storage_guard` / `seal_stamp_all_producers` / `ledger_consume_ingest` / `ledger_consume_g4` / `near_fp_producer`,`RSI_AUTO_PHASE` 仍为 0。
6. **钉表迁移(等价更新,不放宽)**:`c1b-assemble` 的 DELIVERED 与两处 wired 精确列表、`b1b-gate` 的生产集合精确列表、`d3c-arch` / `ed1-e2e` 的「真键集合」精确列表,各按「该键已真接线」把三键并入(精确相等断言形状不变);`b1b-gate` 里「缺口含 `effects_ledger_write`」换成「缺口含仍假的 `audit_sweep` 且不含三键」,缺口集合的精确相等断言原样保留。

7. **订正见:replay 对账的计算放大(CAP-B2;编号是占位,与本条同号合并时按顺序定号;不改上文)**:第 2 条的单次装配快照只消除了重复 I/O;`resolve` 仍对每条待 replay 行重做全量校验 / 排序 / 派生,N 条待 replay 行 × R 条记录 = Θ(N×R) 的持锁计算。订正:读口是单次装配快照时(`snapshotRecordsPort` 包装的实例),`resolve` 在**同一快照实例内惰性只建一次**经校验的 `idem_key` 索引(首次需要时才建;locator 不合规的调用不读不建),此后每次 `resolve` 是 O(1) 查表。不变量:(a)**首条命中**——记录按 id 排序后先出现的行占位,后到的同键行不覆盖,与原逐条 `find` 同序;(b)**失败固定**——索引构建失败(读非 `ok` / 抛错 → `store_io`,记录不合规 → `state_invalid`)与读失败同样固定在该快照实例上,之后即使底层恢复也不翻转;(c)**不跨装配**——失效边界仍是快照包装实例,新装配重读重建;(d)**压缩源不受影响**——压缩器的对账源不包快照,`resolve` 仍每次重读重校验,「压缩期间权威记录的变化不被旧快照掩盖」的口径不变;(e)返回的行是副本,调用方改动不污染索引。测试钉:底层读次数 = 1、记录校验次数 = 记录数(与待 replay 行数无关)、失败固定、跨装配重建,以及索引版与原版 `resolve` 结果序列逐项相等的属性测试(`test/rsi/store/replay-index.test.ts`)。

#### W0-47 CAP-AS:审计派生扫描(`audit_sweep`)与恢复扫描(`recovery_scan`)翻真(2026-12-14;编号是占位,以合并顺序定号;承 W0-26 第 8 / 10 / 15 条、W0-35 残余 ①–③、W0-40 第 10 条、W0-46 第 3 / 5 条;主代理 2026-12-10 裁定 Q-a)

只增不改:已发布条款原文不动。本条补上 W0-26 第 8 条①「W 之后每个转移最终有唯一 keyed 明细行(经派生扫描补行)」与第 15 条「C = worker 派生扫描」一直无人认领的实现,并把两个能力键落成机械判据。

1. **扫描的位置与端口**:worker S1 的**第 6 步(最后一步)**,在 `recoverRepo` / 标志重算 / `resumeRollbacks` / `recoverTerminalEffects` / `reconcileRevocations` 之后、压缩之前(这样前面各步本轮新产生的回滚审计行与终态批次先落,扫描补其余,压缩随后看到的是补齐后的文件)。端口 `AuditSweepPort { sweepAudits(): Promise<StepOutcome> }` 放在 `personal/steps/steps-types.ts`(**不改** C1a 冻结的 `stage/ports.ts` 的 `RecoveryPort`,也不改 B1a 冻结的 `store/ports.ts`);`runS1` / `BothPorts` 的 `auditSweep` 是**可选**入参(缺省 = 不扫描,只有测试装配缺它),生产装配 `assemble-personal.ts` 必须注入,由 `test/rsi/capas/capas-wiring.test.ts` 钉住。扫描自己独立 `try`:失败只进 `faults`,不挡后续;个人失锁结束个人轮,rsi 失锁原样上抛(与 S1 其余步同口径)。
2. **扫描做什么**(`store/audit-sweep.ts: sweepDerivedAudits`):期望行 = 权威记录经 `createReconcileSource.derivedThrough` 派生的**转移条目行**(`locator.kind = entry`:窗口内 `transitions[]` 的条目行 + 窗口外只剩 `creation_audit_pending` 的创建行),**唯一派生点**仍是 `reconcile-source.ts` 的 `derivedOf`(与压缩器整行比较同源,不另写派生)。对每条期望行:键已在审计文件 → 跳过(只看键;同键内容冲突归压缩器的 `audit_key_conflict`,扫描不重复判);日 ≤ 水位线 W → 跳过(第 8 条②:W 及之前只进汇总,不再保证明细行;W 经事务内只读取得,**不开 `SealRegion`**,所以紧随其后的压缩不会 `region_open`);其余按候选 id 分组、每组一次 `appender.appendKeyed(rows, replay)`(一个事务一次追加)。**组内失败只让该组失败**(`StoreError` 记入 `failed`,其余候选照补);非 `StoreError`(含 `RsiLockError` / 个人失锁)原样上抛。读权威记录失败(`bootstrap_pending` / `invalid` / `deferred` / 坏记录)或审计文件坏行 / 重复键 = 零写入,装配层映射 `incomplete`,**不以空集当「没有缺行」**;私有仓库未建(`absent`)= 没有转移可扫 = `done`。
3. **保护标记行不由扫描补**(`locator.kind = protection`):它与终态批同键同批(`landTerminalEffects`:批 `deferred` 时标记也没落),W0-26 第 10 条「标记行在账提交后追加」。批已满足而标记缺行时,`applyOnce` 的审计步会重试追加,由 `recoverTerminalEffects` 收敛;扫描裸追加会破坏「账先审计后」顺序(生产里近似指纹未冻结,含黑名单的终态批恒 `deferred`,见 W0-35 第 1 条)。因此第 8 条①对保护标记行的「最终」口径 = 随终态批落地,**依赖 `near_fp_producer` 翻真**,不由本块保证(登记为残余,见第 8 条)。
4. **去重**:审计行的 `idem_key` = 转移条目的 `idem_key`,创建待办补做(`settleCreationAudits`)、回滚路径补做(`landAuditEffects`)、命令 / worker 的即时追加与本扫描**同一个键空间**(`audit:<候选>:<条目 idem_key>`),文件层由追加器按键去重(同键同内容 = `already`,不重复追加);扫描**不 commit 权威记录**、不删 `creation_audit_pending`(待办的清除仍只归 `settleCreationAudits`),无游标 / 标记文件,每轮全量枚举,幂等(连续两次扫描,第二次零写入)。已被 256 条窗口挤出 `transitions[]` 的条目不在派生集里:**不造行、不报错**(契约既有豁免)。
5. **装配与读口**(`assemble-personal.ts`):`auditSweep` 适配器 = `round.writeAdapter('audit_append', …)`(单飞;内部只调叶子 appender,不嵌套别的适配器),权威记录读口 = **纯读读口 `k.pure.readAll()` 新鲜读一次**(不走 W0-46 第 2 条被固定的快照口:S1 前面的步骤可能刚改过记录;不得借用 `k.auth` 等会写类读口),把这一次读结果包成一次性读口交给 `createReconcileSource`。结果:有分组失败 / 读阶段 `StoreError` → `incomplete`,经 `noted` 记「恢复未完成」→ G5 屏障挡增影响(审计滞后在被扫描补上之前不放新增影响;与 `recoverTerminalEffects` 同口径);否则 `done`。**命令路不加扫描**(第 15 条:派生扫描归 worker):命令路转移提交后审计失败的缺行,由下一轮 worker 的 S1 补上;命令装配不暴露扫描端口。
6. **`recovery_scan` 的定义(裁定 Q-a)**:`recovery_scan` = worker S1 的**终态效果恢复**(`recoverTerminalEffects`:终态记录的墓碑 / 冷却 / 黑名单 / 保护标记批 + E1 第二遍)**加**本条的**审计派生扫描**,二者都已装配并被个人轮真调用;键名此前在契约正文里没有定义,以本条为准。`audit_sweep` = 第 2 条的扫描端口已装配并被个人轮真调用。两键在 `PRODUCTION_CAPABILITY_TABLE` 与 `RSI_PRODUCTION_WIRED_CAPS` 置真(二者仍逐项一致)。**翻真的证据不是表本身**,而是 `test/rsi/capas/capas-wiring.test.ts` 的真装配调用计数(真 `assembleWorkerStage` + 真存储核 + 真私有仓库:每轮扫描恰调 1 次、缺行补齐且每键恰一行、与回滚补做 / 创建待办结算去重、读口为纯读、近似指纹未冻结的生产形态、分组失败隔离、命令路先落一行时扫描不重复),以及 `test/rsi/store/audit-sweep*.test.ts` 的幂等 / 完备 / 去重属性与崩溃矩阵(追加前失败、追加后丢响应、撕裂尾、`audit_full`、两轮之间 W 推进、窗口截断)。
7. **对 CAP-B 的等价改写(不削弱)**:`capb-wiring` 的 `capb_worker_compaction_counts_derived_missing_from_authoritative_source` 原前提「S1 不补写中间转移行」被本条有意推翻(扫描会补它);改为用 `vi.mock` 包住 appender 注入「扫描对该键追加失败」,使该行在压缩时仍缺,`derived_missing = 1` 与「真源 vs 空源」见证原样保留,「该行不在文件」的断言保留;并在 `capas-wiring` 新增无注入的对照(旧行被补后压缩 `deleted` 含它、`derived_missing = 0`)。钉表迁移按「该键已真接线」把两键并入(`c1b-assemble` 的 DELIVERED 与两处 wired 精确列表、`b1b-gate` 的生产集合精确列表、`d3c-arch` / `ed1-e2e` 的真键精确列表;`c1b-assemble` 的变异对照改用仍假的 `growth_storage_guard`,`b1b-gate` 的「缺口含 `effects_ledger_write`」类断言换成仍假的 `growth_storage_guard`,精确相等断言原样保留)。
8. **W0-35 残余验收**:①延后批次的重放依赖当前 HEAD(`head_absent` / `head_content_mismatch`)、②近似判定先于存储端同键幂等、③旧版 `near_fp = []` 已落地批在 near 就绪后重放(实际 = `effects_key_conflict`,账不被改写):**三项已由 `test/rsi/d3d/obligations-store.test.ts` 钉住实际行为(W0-40 第 10 条),本条不重复**;本块在生产形态下补验两件事(`capas-wiring`):近似指纹未冻结时,含黑名单的终态批整批 `deferred`——账不动(无墓碑 / 黑名单)、保护标记行不出现、转移条目行照补、S1 报 incomplete(→ G5 屏障);这就是 ①② 在真 worker 轮里的生产形态(只延后、不错写)。**残余(登记,不由本块解决)**:保护标记行在近似指纹冻结前对「含黑名单的终态批」不落(第 3 条),随 `near_fp_producer` 翻真后由 `recoverTerminalEffects` 收敛。
9. **相位提升仍必红**:`RSI_PHASE_REQUIRES.V1a` 仍要求全集;本条后缺口 = `growth_storage_guard` / `seal_stamp_all_producers` / `near_fp_producer`(订正见 W0-50:`near_fp_producer` 已翻真,缺口为空)(与 W0-49 合并后的口径;两条消费键已由 W0-49 翻真),`RSI_AUTO_PHASE` 仍为 0。

#### W0-48 CAP-GS:存储余量守卫与全产生者盖戳翻真(2026-12-14;编号是占位,合并前 `git grep "W0-4[6-9]" origin/*` 再核,以合并顺序定号;承 W0-26 第 4 / 9 条、W0-30 第 5 条、W0-40 第 5 / 12 条;主代理 2026-12-10 裁定 Q-b)

只增不改:已发布条款原文不动;W0-40 第 5、12 条「容量判定归 `growth_storage_guard` 块」由本条第 1–3 条落地(订正见 W0-48)。无迁移;生产零行为变化(`RSI_AUTO_PHASE` 恒 0,个人步不被调用)。

1. **`growth_storage_guard` 口径(W0-26 第 4 条「软线 = 90%,只挡增影响」的落地)**:余量 = 账三类计数(`blacklist` / `tombstones` / `cooldowns`)+ 账文件规范化 UTF-8 字节 + 审计行数,逐维度与硬线(1000 / 5000 / 2000 / 8 MiB / 20000 行)× `RSI_STORE_SOFT_RATIO`(0.9)比较;**任一维度用量达到软线即拒绝增影响**(`>=`:契约只说「软线」、未写比较方向,取 fail-closed 方向;字节维度的软线是实数 7549747.2,即 7549748 字节起拒)。`applied` **不计入**(W0-26 第 4 条:只作冲突检测、满则丢键不拒写,不是容量压力;能力盘点稿写的「账 4 项」含 `applied`,以契约正文为准)。码 = 既有 `store_full`(`GrowthDeny` / `BarrierDeny` 已含,C1a 冻结面不动)。读口 `src/rsi/store/headroom.ts`(`makeStorageHeadroomReader`:账 + 审计的无锁只读;`storageGuardVerdict`:纯判定,非法用量抛错不当 0)。
2. **只经 G5 barrier 进入(只挡增影响的结构保证)**:装配 `assemble-growth.ts` 的 `barrier` = 既有可读性判定(`productionStoreBarrier`,原文不动)→ `productionStorageGuard`;读口抛非失锁类错误 = `store_unreadable`(读失败先于余量结论,从不当余量充足),失锁类原样上抛。`OP_CHECK_PROFILE` 里 G5 为 on 的 op = `candidate_create` / `shadow_to_canary` / `grant` / `deploy_inject` / `admission` 被挡;**`bootstrap`(G5 off,只建仓、不增账)不被挡**——已知边界。减影响与保护写(终态转移、`rsi veto` / `clear`、终态效果、压缩、命令路)不读余量:`src/**` 里只有 `assemble-growth.ts` 引用读口(静态闸),超软线时保护写照常落账(组合验收,命令路守卫读口调用数 = 0)。
3. **已知残余**:①永久对象(黑名单 / 墓碑)达软线是终态(W0-26 第 4 条),增影响持续被拒,恢复只能靠契约改上限的新版本;②审计行恰为 18000 时守卫已拒,而压缩触发是 > 18000 行(`compact-plan.ts` 冻结面),这一行的窗口只能由减影响 / 观察行把它推到 18001 或等行龄 > 365 天;行都很新时压缩推进不了(目标日须 < 今日),增影响持续被拒直至时间或人工处置(fail-closed,保护写不受影响);③守卫与 `productionStoreBarrier` 各读一次账与审计(为保住既有变异锚点不合并读;两次读之间的变化只会让下一轮重新判定,真正的写前复核仍由持锁存储核做)。
4. **`seal_stamp_all_producers` 口径(全量档架构闸;`b-entry-stamp-arch.test.ts` 的 B2 档只扫 `candidate-apply.ts` 与 `auto/write/**`)**:条目事件日只有两个来源:`SealRegion.stampFirst` 与白名单例外 `unsealedEntryTime`。落成五道 AST 闸(`test/rsi/capgs/seal-stamp-full-arch.test.ts`,各有虚拟违规源码的反例):①**装配闸**:凡带 `ApplyDeps` / `RollbackDeps` / `StepDeps` 类型标注的对象字面量构造点,顶层必须有 `seal`(含 `...(d.seal !== undefined ? { seal: d.seal } : {})` 的透传),构造点集合精确登记为 6 个;②**产生者管线文件闸**:含 `idem_key` / `dim: '` / `unsealedEntryTime` / `stampFirst` 记号的文件集合精确登记(新增 = 红),登记文件的时钟调用数逐文件钉死,条目形对象字面量(同时有 `dim` 与 `at`)只许出现在登记文件(5 个产生 / 派生文件 + `contracts/rsi-personal.ts` 的 schema 定义);③**汇点调用点**:`transition(` 只许 `candidate-apply.ts:applyIn`、`newRecord(` 只许 `candidate-step.ts:runPersonalStep`、`unsealedEntryTime(` 只许 `candidate-apply.ts:applyIn`(按真实本地名解析别名 / 命名空间,引用、再导出、动态导入也算);④**取时来源数据流**:汇点调用点的 `now` 标识符,所在函数内所有赋值右值只能是 `stampFirst(...)`、`region === null ? unsealedEntryTime(...) : stampFirst(...)`、终态回退 `<条目>?.at ?? '<字面量>'`;⑤内联对象字面量不得作 `applyEvent` / `startRollback` 等入口的第一实参。
5. **Q-b 白名单例外(恰一项)**:`src/rsi/personal/clear.ts:rd`(`rsiAutoClear` 的 `RollbackDeps` 字面量)是唯一不带 `seal` 的构造点——缩减入口 `rsi auto clear` 只持 personal → sync 锁、无 `.state` 访问权(R21-9.5),方向 = 减影响,fail-closed。例外自身再验:字面量**没有 `growth` 键**(无增影响端口 ⇒ 增影响事件在 `claimGrowthPort` 处 `unwired` 拒绝、零写入,既有用例 `d1b2/apply-growth.test.ts`);例外必须真被需要(clear.ts 若加了 `seal`,闸报「例外多余」);例外多一项 / 少一项均红。创建没有无封存退路(W0-30 第 5 条)不变:`candidate-step.ts` 不引用 `unsealedEntryTime`。
6. **验收证据 = 组合用例,不是能力表本身**(`test/rsi/store/capgs-wiring.test.ts`):worker 路(真 `assembleWorkerStage`,ED1 世界)账超软线 → 守卫读口真被调、返回恰为 `store_full`、候选不创建;同世界降到软线下 → 恰创建一个,`unsealedEntryTime` 调用数 = 0;命令路(真 `assembleWriteAdapters`)账超软线时终态墓碑照常落账、守卫读口调用数 = 0,`rollbackDeps` 带真 `seal`、`clearDeps` 不带 `seal` / `growth`;缩减入口 `rsiAutoClear` 真走白名单例外(`unsealedEntryTime` ≥ 1)。「只挡增影响」的属性测试在真 `evaluateGrowth` 上(任意用量 × `GROWTH_OPS` 全集:`store_full` ⇔ 超线 ∧ G5 为 on)。**已知残余**:无类型标注的字面量先赋给变量再传入入口的构造点不在装配闸内,由组合验收的反向计数兜底。
7. **钉表迁移(等价更新,不放宽)**:`c1b-assemble` 的 DELIVERED 与两处 wired 精确列表、`b1b-gate` / `d3c-arch` / `ed1-e2e` 的真键精确列表各并入两键(精确相等断言形状不变);`capb-wiring` 的「仍未接线」例子去掉 `growth_storage_guard`。与 W0-47 / W0-49 合并后缺口只剩 `near_fp_producer`(近似指纹产生方,D 及之后),`RSI_AUTO_PHASE` 仍为 0,提相位 PR 仍必红。

#### W0-49 CAP-LC:账的消费方接线(`ledger_consume_ingest` / `ledger_consume_g4` 翻真;2026-12-14;编号是占位,以合并顺序定号;承 W0-26 第 1 / 5 / 15 条、R21-11.1 / 11.3 / 11.4、W0-46 第 4 条;主代理 2026-12-10 裁定 Q-c、Q-e)

只增不改:已发布条款原文不动。无迁移、无 schema 变更、无新 `RSI_FAIL_CLOSED` 码;digest 输出的键集合与原因枚举冻结不动(冷却结果只进 `onCooldown` 报告)。

1. **「消费」义务的拆解(不收窄)**:W0-26 第 1 条「消费(ingest / G4 / 候选创建按 `fp_hmac` 与 `near_fp` 拒绝、拒复用墓碑)归 D」与 R21-11.4「墓碑 ingest 与 G4 拒复用」、R21-11.1「冷却聚类不进 digest」落成三处消费点:①**digest**:`runDigest` 在生产入口(`src/rsi/digest-wired.ts`,`commands/rsi.ts` 的子命令表登记它)经 `cooldownFor` 注入冷却端口,读 effects 账里「今天仍生效」的冷却聚类,命中的簇不进摘要(谓词只有一份:`cooldownActive`,`at + days == today` 放行);②**创建后的 G4 闸**:候选以 `ingested` 创建后,G4 读同一份账,`tombstoned` → `g4_tombstone`、`cooldownActive` → `g4_cooldown`(worker 读账由 `assemble-growth.ts` 注入,CAP-LC 补组合验收);③**黑名单**(`fp_hmac` / `near_fp` / `content_sha256` / `candidate_id`)只在 promote 判定(`promoteFacts.blacklisted` → `veto_blacklisted`)消费。
2. **订正 W0-26 第 1 条字面(主代理裁定 Q-c)**:创建闸(G4)**不**查黑名单,黑名单的唯一消费点是 `promoteFacts.blacklisted`(D 设计 `asm-d-design` §4 原意);第 1 条「候选创建按 `fp_hmac` 与 `near_fp` 拒绝」读作「黑名单项在候选的 promote 判定被拒,创建本身不被黑名单阻断」。W0-26 第 1 条原处追加「订正见 W0-49」,原文不改。
3. **两键口径**:`ledger_consume_ingest` = 第 1 条①(digest 生产入口注入冷却端口且读账,账读不出 → 一个簇也不提);`ledger_consume_g4` = 第 1 条②(worker G4 读账实例已注入)+ 命令侧 `consumers` 凭据由装配提供。二者在 `PRODUCTION_CAPABILITY_TABLE` 与 `RSI_PRODUCTION_WIRED_CAPS` 里置真(逐项一致)。置真的证据不是表本身:`test/rsi/capl/*`(digest 生产入口读真账 + 账读计数 + 路由闸;真 `assembleWorkerStage` 的 G4 冷却拒绝、墓碑拒绝(墓碑 id 取自对照世界的候选,同夹具跨世界稳定)与对照;`consumers` 的推导)。
4. **fail-closed**:①冷却读口读不出账(不安全 / 超限 / schema 不合规 / I/O / 任何抛错)或 `today` 格式非法 → 端口 `unavailable`,`digest` 一个簇也不提(输出 `no_clusters`,退出码照旧 0,原因只进报告);账文件缺失 / 状态目录缺失 = 合法空账(放行;相位 0 的生产现状,零行为变化);②`cooldownFor` 抛错 = 已接线但读不到(`source_threw`),不得退回「未注入 = 不过滤」;`deps.cooldown` 已给则以它为准;③`consumers` 由契约能力集推导(`consumersFor`:两键同在才提供),缺省 = 未接线,`rsi veto` 照旧退 1 并输出 `consumer=unwired`;`[rsi]` 关闭 / 缩减入口(`productionClearWritePorts`)不提供。
5. **边界与残余**:近似指纹未冻结前(`near_fp_producer` 仍假,W0-35)(订正见 W0-50:已冻结并翻真),含黑名单的批次仍整批 `deferred`;本条只保证 `rsi veto` 不再以 `unwired` 退 1,不保证真路径在 near 冻结前退 0。`clusterId` 的 lesson 类签名是 token 频次的函数,成员集合变化可能漏过滤(D4 登记的残余,不变;漏过滤不漏拒:G4 `cooldownActive` 仍拒该候选)。冷却读为无锁快照,不与写者互斥;digest 每次调用读一次,不跨调用缓存。
6. **钉表迁移(等价更新,不放宽)**:`c1b-assemble` 的 DELIVERED 与 wired 精确列表、`b1b-gate` 的生产集合精确列表、`d3c-arch` / `ed1-e2e` 的真键精确列表各加这两键;`b-commands-real` / `veto-near-deferred` 的「未接线」对照臂改为显式剥离装配自带的 `consumers`(断言与 it 标题不变);`import-closure` 登记 `digest-wired.ts`(只增)。相位提升仍必红:缺口 = `audit_sweep` / `recovery_scan` / `growth_storage_guard` / `seal_stamp_all_producers` / `near_fp_producer`(以并行块合入后的集合为准)。

7. **原义务 → 落点逐条映射(核对不收窄)**:
   - W0-26 第 1 条 / R21-11.1「冷却聚类不进 digest(ingest 侧)」→ 第 1 条①:`digest-wired.ts` → `assembleDigestCooldown` → `store/cooldown-source.ts`;验收 `capl-cooldown-source`(窗口 / 单调 / fail-closed 属性)、`capl-digest-wired`(真 `runDigest` + 真账 + 路由闸)。
   - W0-26 第 1 条 / R21-11.4「墓碑 ingest 与 G4 拒复用墓碑」→ 第 1 条②:创建后 G4 `g4_tombstone`(已有读账注入);验收 `capl-worker-g4` 墓碑臂(真 worker,账含该候选 id 墓碑 → `rejected` / `g4_tombstone`)。
   - W0-26 第 1 条「冷却期内同聚类候选被拒(G4)」→ 第 1 条②:G4 `g4_cooldown`;验收 `capl-worker-g4` 冷却臂 + 到期当天放行对照 + 账读计数。
   - W0-26 第 1 条「按 `fp_hmac` / `near_fp` 拒绝(候选创建)」→ 第 2 条订正:黑名单只在 promote 判定消费(`promoteFacts.blacklisted`),创建本身不被阻断;本块不改 promote 判定,既有测试原样,含黑名单批次的 near 残余见第 5 条。
   - W0-26 第 5 条 / W0-46 第 4 条「命令侧消费凭据缺省 = unwired」→ 第 4 条③:`consumersFor` 由契约能力集推导,仅 `assembleWriteAdapters` 提供,缺省仍 `consumer=unwired` 退 1;验收 `capl-consumers`(属性 + 逐点负例)、`b-commands-real` CAP-LC 用例(提供 / 剥离对照)。
   - W0-26 第 15 条③「消费者切换 = D 合并(ingest / G4 改读账)」→ 第 3 条:两键翻真并同步钉表;验收第 6 条列出的钉表等价更新与 `capl-consumers` I5。

#### W0-50 D3-nf:近似指纹 `rsi-near-v1` 冻结与 `near_fp_producer` 翻真(2026-12-14;编号是占位,以合并顺序定号,合并前 `git log --all -S"#### W0-50" -- docs/contracts.md` 再核;承 W0-28 第 2 / 3 / 5 / 6 / 7 条、W0-35 第 1 条、W0-40 第 10 条、W0-47 第 9 条、W0-49 第 5 / 6 条;owner 2026-12-10 裁定「合成 + 仓内语料」冻结,不等真实语料)

只增不改:已发布条款原文不动,在原处加「订正见 W0-50」。无迁移、无 schema 变更、无新 `RSI_FAIL_CLOSED` 码;**算法本身一字不动**(规范化 / token / shingle / 域串 / 取前 4 字节 / k = 64 / 输入上限),账里不可逆的内容不变,所以冻结的只有阈值与口径。

1. **冻结值**:`NEAR_ALGO = { version: 'rsi-near-v1', frozen: true, threshold: 0.55 }`(对象被冻结)。阈值只在匹配时使用,账里存的草图与它无关;日后调整阈值 = 版本 bump,不需要账迁移。
2. **阈值选取规则(可复现;`test/tools/near-fp-synth.ts` 的 `chooseThreshold` / `selectFromTable`)**:
   - 语料 = 确定性生成器(种子化 mulberry32,不读时钟 / 随机数)从**候选原子正文**(`do\nwhy\nverify`,与生产里被哈希的文本同形状;不含 frontmatter)造出的用例,按现有 jsonl 格式喂 `scripts/near-fp-corpus.mjs` 同一评估器(5 把公开评估密钥取最坏值)。来源 = 仓内 `rules/org/*.md`、`skills/<名>/SKILL.md` 的正文 + `near-fp-synth-units.ts` 的 25 条手写合成原子(5 聚类);含 `@` / 路径 / 链接 / 主机名词的单元抽取时丢弃并计数;单元 ≥ 30 个 token、≤ 600 字节。聚类 = 来源族(`rule` / `skill:<名>` / `synthetic:<topic>`)。
   - **承诺范围内正例**(进选取):`case_punct_space`(大小写 / 标点 / 空白,token 序列不变)、`prefix_suffix`(前后缀扩写)、`template_fill`(≤ 3 个连续槽、总量 ≤ 20% token,槽值取别的原子里同长 token 段)、`delete_contiguous`(**删减口径:≤ 3 段连续删除、按 token、总量 ≤ 30%**)。**承诺范围外**(只报告覆盖率,不得当作承诺):`delete_scattered`(散点删 30% token)、`synonym_substitute`(逐词 35% 概率替换)。负例:`same_cluster`(同聚类不同原子)、`cross_cluster`(跨聚类),取全部可用有序对。
   - **语料卫生**:无密钥 3-shingle 集合任一方向包含率 ≥ 0.6 的两个单元视为近重复,**不进负例**(它们按定义是近似拷贝,应被拦);判据只依赖文本,与阈值、密钥无关。冻结时被排除的对:仓内 `skills/commit-checklist/SKILL.md` 第 0 块与 `rules/org/run-full-checks-before-commit.md`(包含率 0.84,同一条「提交前跑全量检查」的两种写法)。
   - 选取:栅格 0.05。`fp(t)` = 负例在最坏评估密钥下的误中数;`hit(t)` = 承诺范围内正例的最坏密钥命中率。`t_lo` = 最小的 t 使 `fp(t) = 0`;`t_hi` = 最大的 t 使 `hit(t) ≥ 0.95`;`t_hi − t_lo ≥ 0.20` 才可冻结,否则**不冻结**;冻结值 = `round_0.05((t_lo + t_hi) / 2)`(可行区间中点:两侧余量最大,不贴最差个例)。
   - **取舍**:误中(合法候选被黑名单挡)与漏中(被否决内容的近似副本再次通过)按区间中点平衡,不单侧偏袒;误中零容忍只在评估密钥集合内成立,**不是对所有生产密钥的上界**。
   - **防过拟合**:种子 S0 = 20261214 定值;留出验证种子 101 / 202 / 303 / 404 **不调参**,要求每组 `fp(T) = 0` 且承诺内命中率 ≥ 0.90;留一来源:拿掉任一来源后重算,T 仍落在新的可行区间内。
3. **冻结证据(合成 + 仓内语料;种子 S0)**:`t_lo = 0.45`、`t_hi = 0.65`、区间宽 0.20、中点 0.55。负例覆盖率(第一把评估密钥)最大值:同聚类 0.2549、跨聚类 0.4000;承诺内 kind 在 T 上的命中率:`case_punct_space` / `prefix_suffix` / `template_fill` / `delete_contiguous` 均为 1.0000(T + 0.10 = 0.65 时 1.0000 / 1.0000 / 0.9746 / 0.9153);承诺外:`delete_scattered` 0.0000、`synonym_substitute` 0.0085(T 上)。留出种子命中率 1.0000 / 0.9936 / 0.9979 / 0.9979,误中均 0;留一来源的 `t_lo` 在 0.30–0.45 之间、`t_hi` 恒 0.65,T 均在区间内。输入:59 个单元(8 个聚类、9 个来源;抽取时丢弃含敏感形状 1 个、过短 / 过大 18 个),输入摘要 sha256 = `faf7072d9fa8c1a5b3f0e9fb7efc6cf4780414f46323f768a353c7abe7177af1`(排序后「单元 id + 正文」);承诺内用例 472 条正例 / 3420 条负例,承诺外 236 条;被卫生规则排除的近重复对 1 个。证据类别 = **合成 + 仓内语料**(启发式),重算入口 `node scripts/near-fp-synth.mjs --select`(只输出 id 与统计);测试 `test/rsi/d3nf/near-freeze-rule.test.ts` 在进程内重算并断言两侧余量 ≥ 0.10(对「并集」只断言不等式,不断言逐字相等)。
4. **Unicode 口径**:冻结方式 = **跨运行时版本的 golden 向量**:`test/rsi/d3nf/near-unicode-golden.test.ts` 把「输入 → token 序列 → 带密钥(测试密钥)8 位哈希 / 草图」整条链逐值钉住(NFKC 全角 / 连字 / 上下标 / 方块单位 / 带圈括号、拉丁扩展、希腊词尾 ς、西里尔、阿拉伯-印度数字、CJK 区间两端与边界(U+3041 / U+30FC / U+4DBF / U+4DC0 / U+9FFF / U+A000 / U+3105 / U+20000 / U+2A6DF)、韩文、分隔符、组合记号、emoji、土耳其 İ);输入只取 Unicode ≤ 9 内已赋值且类别稳定的码点。冻结时验证机为 Node v22.22.1(`process.versions.unicode` = 17.0);PR CI 的 Node 上同样必须通过,任一 Node 版本与 golden 不一致即红(失败信息带 `process.versions.unicode`)。`\p{L}\p{N}` / NFKC 的版本漂移若改变 token 序列,按本条处置为版本 bump(新算法版本串),不静默沿用。
5. **碰撞预算(解析界)**:候选侧不同 shingle 数 m ≤ 262144(输入上限),每个草图项被偶然命中的概率 ≤ m / 2^32 ≈ 6.1e-5;一个无关候选命中 ≥ ⌈64·T⌉ = 36 项的二项尾 < 1e-30(`near-freeze-props.test.ts` 重算,并以 k = 4 的尾作负向对照)。所以误报的真实来源是「合法候选与被否决文本共享大量模板短语」(第 3 条的跨聚类 0.40 即此类),不是哈希碰撞。
6. **旧账规则**:不变(W0-28 第 6 条 / W0-35 第 1 条 / W0-40 第 10 条):`near_fp = []` 的旧项只精确匹配;近似保护只对产生于能力 `ready` 之后的否决生效;旧版 `near_fp = []` 同键批的 `effects_key_conflict` 钉住用例保持原样。
7. **生产行为变化**:`algo_unfrozen` 不再出现于生产装配;含黑名单的批次在 `fp.key` 可读且 HEAD 原子文件可读 / 解析 / 与 `content_sha256` 一致时 `ready{near}` 并落账,其余按原因 `deferred`(`key_unavailable` / `head_*` / `producer_*`)。FactsProvider 的近似匹配与 `candidateExtra.nearFpReady` 随之在生产装配里就绪。相位 0 下个人步不被调用,所以用户可见的行为变化仅限 `rsi veto` 命令路径。
8. **翻真与相位**:`PRODUCTION_CAPABILITY_TABLE.near_fp_producer` 与 `RSI_PRODUCTION_WIRED_CAPS` 置真(证据不是表本身:组合验收 `d3nf/near-freeze-e2e.test.ts`——生产常量下真能力来源 → `ready` → 真 `makeNearFpSource.forVeto` → 真 `makeProductionFactsProvider.promoteFacts`:原文 / 扩写 / 扰动被匹配、无关不匹配、显式未冻结 algo 的对照臂只精确;装配形状读真源码:FactsProvider 的 `near` 不带 `threshold` 覆写、`makeNearSourceFor` 调用不传 `algo`)。至此 `RSI_ASSEMBLY_CAPS` 全部为真,**能力缺口为空,能力闸不再拦提相位**;`RSI_AUTO_PHASE` 仍为 0,提相位的门(发版闸 W10a)不在本块。订正 W0-47 第 9 条 / W0-49 第 5 条所述「`near_fp_producer` 仍假」。
9. **钉表迁移(等价更新,不放宽)**:`c1b-assemble` 的 DELIVERED / 两处 wired 列表、`b1b-gate` 的生产集合精确列表、`d3c-arch` / `ed1-e2e` 的真键精确列表各并入 `near_fp_producer`;`capas` / `capb` / `capgs` 的「仍未接线」例子改为 `missingPhaseCaps(1)` 精确等于 `[]` 并加「剥离该键后缺口恰为它」的对照(不改成空循环);`b1b-gate` 的 `phase_raise_blocked_without_near_fp_producer` 改以「剥离该键的生产集合」演练同一阻断;`c1b-assemble` 的「V1a 不 eligible」用例改为缺口为空 + 剥离任一能力 → 抛 / 不 eligible + 缺省装配仍不 eligible。依赖「生产常量未冻结」的 D1a / D3c / D3d 用例改经已有工厂缝显式传 `frozen: false` 的 algo 演练同一分支(断言体不变),生产常量下另加 `ready` 断言;**不给生产装配加任何 `algo` 注入缝**。
10. **已知局限**:①证据是启发式的:样本只有仓内 8 个文件的正文 + 手写合成原子,语言风格窄(中文为主),短原子(< 30 token)被排除、其草图更粗;②承诺范围内的删减 / 填充是模型,真实改写(同义替换、重排)抓不住,**不承诺改写拦截**(W0-28 第 7 条);③评估密钥有限(5 把),不是生产密钥的上界;④对仓内文本有耦合:改写 `rules/org` / `skills` 正文会改变统计,重算测试只断言不等式余量,失败时先重跑 `scripts/near-fp-synth.mjs --select` 判断是否需要重新冻结;⑤被判为近重复而排除的对(第 2 条卫生规则)是按文本包含率定义的,语义上相近而措辞不同的原子不会被排除,它们留在负例里(第 3 条跨聚类最大 0.40 即来自 `commit-checklist` 第 1 块与 `no-credentials-in-repo` 规则)。

#### W0 订正的合法 / 错误示例

(各 schema 的带标记示例紧随其后,由 `test/contracts/examples.test.ts` 自动覆盖。)

`AutoView` 合法(缺 `canary` 与 `last_rollback` 用 `null`,一个停住候选与一个保护标记):

<!-- example:valid schema=AutoView -->

```json
{
  "schema_version": 1,
  "as_of": "2026-11-13T08:00:00.000Z",
  "record_oid": "0123456789abcdef0123456789abcdef01234567",
  "pipeline": {
    "states": { "shadow": 2, "canary": 1, "rolling_back": 1 },
    "last30d": { "rejected": 3, "rolled_back": 1, "expired": 0, "retired": 0 }
  },
  "budget": { "used_pct": 12.5 },
  "cost": { "injected_bytes_mean": 640, "s2_count": 0 },
  "canary": null,
  "last_rollback": null,
  "rolling_back": [
    {
      "id": "ra_0123456789ab",
      "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "origin_reason": "harm_c1",
      "target_terminal": "rolled_back",
      "entered_at": "2026-11-12T08:00:00.000Z"
    }
  ],
  "rolling_back_truncated": false,
  "protection_marks": [
    { "id": "ra_0123456789ab", "mark": "protection_unknown", "at": "2026-11-12T09:00:00.000Z" }
  ],
  "protection_marks_truncated": false
}
```

`AutoView` 错误:`protection_marks[].mark` 不在封闭集合内(读取方把整份视图判为 `view_state=corrupt`,`rsi auto status` 退 0 并不显示任何派生值):

<!-- example:invalid schema=AutoView -->

```json
{
  "schema_version": 1,
  "as_of": "2026-11-13T08:00:00.000Z",
  "record_oid": "0123456789abcdef0123456789abcdef01234567",
  "pipeline": {
    "states": {},
    "last30d": { "rejected": 0, "rolled_back": 0, "expired": 0, "retired": 0 }
  },
  "budget": { "used_pct": 0 },
  "cost": { "injected_bytes_mean": 0, "s2_count": 0 },
  "canary": null,
  "last_rollback": null,
  "rolling_back": [],
  "rolling_back_truncated": false,
  "protection_marks": [
    { "id": "ra_0123456789ab", "mark": "protection_anything", "at": "2026-11-12T09:00:00.000Z" }
  ],
  "protection_marks_truncated": false
}
```

`PersonalLifecycleRecord` 合法(shadow,全 none,带 N4-2 `source_proposal` 与 W0-2 `cluster_signature`):

<!-- example:valid schema=PersonalLifecycleRecord -->

```json
{
  "schema_version": 1,
  "id": "ra_0123456789ab",
  "category": "rule",
  "lifecycle": "shadow",
  "deploy": {
    "claude": "none",
    "pi": "none",
    "codex": "none"
  },
  "watch": {
    "claude": null,
    "pi": null,
    "codex": null
  },
  "rollback": null,
  "target_paths": ["rules/ra_0123456789ab.md"],
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "fp_hmac": "0123456789abcdef",
  "cluster_id": "c_3f2a9c1d",
  "case_set_sha256": null,
  "blocked_from": null,
  "transitions": [
    {
      "dim": "lifecycle",
      "from": "proposed",
      "to": "shadow",
      "at": "2026-11-09T08:00:00.000Z",
      "reason": "gates_passed",
      "idem_key": "0123456789abcdef"
    }
  ],
  "transitions_dropped": 0,
  "terminal_reason": null,
  "overlaps_preset": false,
  "source_proposal": {
    "run_id": "run-20261109-01",
    "proposal_id": "p1"
  },
  "cluster_signature": {
    "kind": "tool",
    "tool_name": "Bash"
  }
}
```

`PersonalLifecycleRecord` 错误:`shadow` 却有 agent 处于 `injected`(R21-4.3 非法组合)。状态 = 该候选 `candidate_invalid`,阻断范围 = 该候选停在当前状态、不得被任何自动路径推进,原因码 `RSI_FAIL_CLOSED reason=candidate_invalid`:

<!-- example:invalid schema=PersonalLifecycleRecord -->

```json
{
  "schema_version": 1,
  "id": "ra_0123456789ab",
  "category": "rule",
  "lifecycle": "shadow",
  "deploy": {
    "claude": "injected",
    "pi": "none",
    "codex": "none"
  },
  "watch": {
    "claude": null,
    "pi": null,
    "codex": null
  },
  "rollback": null,
  "target_paths": ["rules/ra_0123456789ab.md"],
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "fp_hmac": "0123456789abcdef",
  "cluster_id": "c_3f2a9c1d",
  "case_set_sha256": null,
  "blocked_from": null,
  "transitions": [
    {
      "dim": "lifecycle",
      "from": "proposed",
      "to": "shadow",
      "at": "2026-11-09T08:00:00.000Z",
      "reason": "gates_passed",
      "idem_key": "0123456789abcdef"
    }
  ],
  "transitions_dropped": 0,
  "terminal_reason": null,
  "overlaps_preset": false,
  "source_proposal": {
    "run_id": "run-20261109-01",
    "proposal_id": "p1"
  },
  "cluster_signature": {
    "kind": "tool",
    "tool_name": "Bash"
  }
}
```

`PersonalCommitJournal` 合法(普通转移提交,`ref_updated`):

<!-- example:valid schema=PersonalCommitJournal -->

```json
{
  "schema_version": 1,
  "txn_id": "0123456789abcdef",
  "kind": "transition",
  "candidate_ids": ["ra_0123456789ab"],
  "ref": "refs/heads/rsi",
  "old_head": "1111111111111111111111111111111111111111",
  "target_tree": "3333333333333333333333333333333333333333",
  "new_commit": "2222222222222222222222222222222222222222",
  "phase": "ref_updated",
  "at": "2026-11-09T08:00:00.000Z"
}
```

`PersonalCommitJournal` 合法(W0-5 bootstrap,`old_head` 为 null):

<!-- example:valid schema=PersonalCommitJournal -->

```json
{
  "schema_version": 1,
  "txn_id": "fedcba9876543210",
  "kind": "bootstrap",
  "candidate_ids": [],
  "ref": "refs/heads/rsi",
  "old_head": null,
  "target_tree": "3333333333333333333333333333333333333333",
  "new_commit": null,
  "phase": "planned",
  "at": "2026-11-09T08:00:00.000Z"
}
```

`PersonalCommitJournal` 错误:`bootstrap` 带 `old_head`。状态 = journal 不合规,阻断范围 = 私有仓库一切写入,原因码 `RSI_FAIL_CLOSED reason=personal_repo_invalid`:

<!-- example:invalid schema=PersonalCommitJournal -->

```json
{
  "schema_version": 1,
  "txn_id": "fedcba9876543210",
  "kind": "bootstrap",
  "candidate_ids": [],
  "ref": "refs/heads/rsi",
  "old_head": "1111111111111111111111111111111111111111",
  "target_tree": "3333333333333333333333333333333333333333",
  "new_commit": null,
  "phase": "planned",
  "at": "2026-11-09T08:00:00.000Z"
}
```

`PersonalHead` 合法:

<!-- example:valid schema=PersonalHead -->

```json
{
  "schema_version": 1,
  "head": "1111111111111111111111111111111111111111",
  "owner_repo_fp": "0123456789abcdef"
}
```

`PersonalHead` 错误:`head` 只有 39 位。状态 = `head.json` 不合规,阻断范围 = 私有仓库一切写入,原因码 `personal_repo_invalid`:

<!-- example:invalid schema=PersonalHead -->

```json
{
  "schema_version": 1,
  "head": "111111111111111111111111111111111111111",
  "owner_repo_fp": "0123456789abcdef"
}
```

`PersonalTxn` 合法:

<!-- example:valid schema=PersonalTxn -->

```json
{
  "schema_version": 1,
  "txn_id": "0123456789abcdef",
  "candidate_id": "ra_0123456789ab",
  "kind": "rollback",
  "reason": "harm_c1",
  "target_terminal": "rolled_back",
  "phase": "injection_disabled",
  "identity12": null,
  "at": "2026-11-09T08:00:00.000Z"
}
```

`PersonalTxn` 合法(W0-20,带恢复字段):

<!-- example:valid schema=PersonalTxn -->

```json
{
  "schema_version": 1,
  "txn_id": "0123456789abcdef",
  "candidate_id": "ra_0123456789ab",
  "kind": "rollback",
  "reason": "limit_reached",
  "target_terminal": "expired",
  "phase": "rollback_requested",
  "identity12": null,
  "at": "2026-11-09T08:00:00.000Z",
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "by": "worker",
  "terminal_event": {
    "kind": "canary_limit",
    "evidence": "canary-limit:days=90",
    "max_arm_sessions": 0
  }
}
```

说明(W0-20):`terminal_event` 为对象但过不了转移引擎的事件 schema(例如 `{"kind": "limit"}`)时,`PersonalTxn` 外层仍合法,续做入口在推进前校验失败 → `txn_invalid`,不做任何后续写入(测试归 W7)。

`PersonalTxn` 错误(W0-20):`terminal_event` 不是 JSON 对象。状态 = txn 不合规,阻断范围同下,原因码 `RSI_FAIL_CLOSED reason=txn_invalid`:

<!-- example:invalid schema=PersonalTxn -->

```json
{
  "schema_version": 1,
  "txn_id": "0123456789abcdef",
  "candidate_id": "ra_0123456789ab",
  "kind": "rollback",
  "reason": "harm_c1",
  "target_terminal": "rolled_back",
  "phase": "injection_disabled",
  "identity12": null,
  "at": "2026-11-09T08:00:00.000Z",
  "terminal_event": "harm"
}
```

`PersonalTxn` 错误:`reason` 不在封闭枚举。状态 = txn 不合规,阻断范围 = 该候选的回滚 / 撤销续做,原因码 `RSI_FAIL_CLOSED reason=txn_invalid`:

<!-- example:invalid schema=PersonalTxn -->

```json
{
  "schema_version": 1,
  "txn_id": "0123456789abcdef",
  "candidate_id": "ra_0123456789ab",
  "kind": "rollback",
  "reason": "because",
  "target_terminal": "rolled_back",
  "phase": "injection_disabled",
  "identity12": null,
  "at": "2026-11-09T08:00:00.000Z"
}
```

`RsiRevocationLine` 合法:

<!-- example:valid schema=RsiRevocationLine -->

```json
{
  "at": "2026-11-09T08:00:00.000Z",
  "candidate_id": "ra_0123456789ab",
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "identity12": null,
  "reason": "cleared",
  "by": "clear"
}
```

`RsiRevocationLine` 错误:`by` 不在封闭枚举。状态 = 凭据行不合规,阻断范围 = hint 对该文件按读取失败处理(R21-6.11 第 4a 行,`permit_unreadable`),原因码 `ledger_line_invalid` 不适用(凭据文件另有读取失败语义):

<!-- example:invalid schema=RsiRevocationLine -->

```json
{
  "at": "2026-11-09T08:00:00.000Z",
  "candidate_id": "ra_0123456789ab",
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "identity12": null,
  "reason": "cleared",
  "by": "nobody"
}
```

`RsiRevocationLine` 错误(W0-17):`by = clear` 只允许 `reason = cleared`。状态 = 凭据行不合规,阻断范围同上(hint `permit_unreadable`,worker 对账 fail-closed),原因码无:

<!-- example:invalid schema=RsiRevocationLine -->

```json
{
  "at": "2026-11-09T08:00:00.000Z",
  "candidate_id": "ra_0123456789ab",
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "identity12": null,
  "reason": "harm_c1",
  "by": "clear"
}
```

`RsiCanaryLedgerLine` 合法(`assign` / treat):

<!-- example:valid schema=RsiCanaryLedgerLine -->

```json
{
  "at": "2026-11-09T08:00:00.000Z",
  "agent": "claude",
  "background_fp": "0000000000000000",
  "background_fp_ex": "0000000000000000",
  "policy_fp": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "case_set_sha256": null,
  "overlaps_preset": false,
  "hint_version": 1,
  "probe_generation": null,
  "probe_ticket": null,
  "kind": "assign",
  "marker": "rsm_0123456789abcdef",
  "candidate_id": "ra_0123456789ab",
  "arm": "treat",
  "reason": null,
  "p": 0.5
}
```

`RsiCanaryLedgerLine` 合法(W0-3 探针行:`excluded` / `admission_probe`,`marker` 非空、`candidate_id` 为 null):

<!-- example:valid schema=RsiCanaryLedgerLine -->

```json
{
  "at": "2026-11-09T08:00:00.000Z",
  "agent": "claude",
  "background_fp": "0000000000000000",
  "background_fp_ex": "0000000000000000",
  "policy_fp": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "case_set_sha256": null,
  "overlaps_preset": false,
  "hint_version": 1,
  "probe_generation": 1,
  "probe_ticket": 1,
  "kind": "assign",
  "marker": "rsm_fedcba9876543210",
  "candidate_id": null,
  "arm": "excluded",
  "reason": "admission_probe",
  "p": 0
}
```

`RsiCanaryLedgerLine` 合法(撤销对账写的 `stop` 行,`revocation_ref` 必填):

<!-- example:valid schema=RsiCanaryLedgerLine -->

```json
{
  "kind": "stop",
  "at": "2026-11-09T08:00:00.000Z",
  "candidate_id": "ra_0123456789ab",
  "reason": "revocation_reconciled",
  "revocation_ref": "0123456789abcdef"
}
```

`RsiCanaryLedgerLine` 错误:`admission_probe` 行带了 `candidate_id`。状态 = 账行不合规,阻断范围 = 该行不进任何分析,原因码 `RSI_FAIL_CLOSED reason=ledger_line_invalid`:

<!-- example:invalid schema=RsiCanaryLedgerLine -->

```json
{
  "at": "2026-11-09T08:00:00.000Z",
  "agent": "claude",
  "background_fp": "0000000000000000",
  "background_fp_ex": "0000000000000000",
  "policy_fp": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "case_set_sha256": null,
  "overlaps_preset": false,
  "hint_version": 1,
  "probe_generation": 1,
  "probe_ticket": 1,
  "kind": "assign",
  "marker": "rsm_fedcba9876543210",
  "candidate_id": "ra_0123456789ab",
  "arm": "excluded",
  "reason": "admission_probe",
  "p": 0
}
```

`CanaryDoc` 合法(十二键,W0-18 起含 `overlaps_preset`):

<!-- example:valid schema=CanaryDoc -->

```json
{
  "candidate_id": "ra_0123456789ab",
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "body": "优先先读报错再改代码。",
  "content_sha12": "aaaaaaaaaaaa",
  "p_by_agent": {
    "claude": 0.5,
    "pi": 0.5
  },
  "agents_inject": ["claude", "pi"],
  "background_fp": "0000000000000000",
  "background_fp_ex": "0000000000000000",
  "policy_fp": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "revocation_gen": 0,
  "generation": 1,
  "overlaps_preset": false
}
```

`CanaryDoc` 错误:`body` 为空。状态 = `canary.json` 不合规,阻断范围 = hint 按 R21-6.11 第 3 行(读取 / 解析失败)不输出、不写,原因码无(静默不注入):

<!-- example:invalid schema=CanaryDoc -->

```json
{
  "candidate_id": "ra_0123456789ab",
  "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "body": "",
  "content_sha12": "aaaaaaaaaaaa",
  "p_by_agent": {
    "claude": 0.5,
    "pi": 0.5
  },
  "agents_inject": ["claude", "pi"],
  "background_fp": "0000000000000000",
  "background_fp_ex": "0000000000000000",
  "policy_fp": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "revocation_gen": 0,
  "generation": 1,
  "overlaps_preset": false
}
```

`CanaryAdmission` 合法(`probing`):

<!-- example:valid schema=CanaryAdmission -->

```json
{
  "schema_version": 1,
  "agents": {
    "claude": {
      "state": "probing",
      "shape_version": "claude-1",
      "agent_version": "2.1.0",
      "generation": 1,
      "armed_at": "2026-11-09T08:00:00.000Z",
      "probe_expires_at": "2026-11-16T08:00:00.000Z",
      "tickets": 3,
      "decided_at": null,
      "reason": null
    }
  }
}
```

`CanaryAdmission` 错误:`failed` 却没有原因码。状态 = 准入文件不合规,阻断范围 = hint 按 R21-6.11 第 4a 行 `permit_unreadable`,原因码 `permit_unreadable`:

<!-- example:invalid schema=CanaryAdmission -->

```json
{
  "schema_version": 1,
  "agents": {
    "claude": {
      "state": "failed",
      "shape_version": "claude-1",
      "agent_version": "2.1.0",
      "generation": 1,
      "armed_at": "2026-11-09T08:00:00.000Z",
      "probe_expires_at": "2026-11-16T08:00:00.000Z",
      "tickets": 3,
      "decided_at": "2026-11-09T08:00:00.000Z",
      "reason": null
    }
  }
}
```

`CandidateWorkingCopy` 合法(教训类签名):

<!-- example:valid schema=CandidateWorkingCopy -->

```json
{
  "schema_version": 1,
  "id": "ra_0123456789ab",
  "cluster_signature": {
    "kind": "lesson",
    "rep_tokens": ["fixture", "read", "test"]
  },
  "source": {
    "run_id": "run-20261109-01",
    "proposal_id": "p1"
  },
  "shadow": {
    "sessions": 12,
    "hits": 1,
    "canary_ready_since": null,
    "queued_since": null
  },
  "evidence": {
    "sessions": ["s_0123456789abcdef"],
    "days": ["2026-11-08"]
  },
  "stats": {
    "sessions_observed": 12,
    "sessions_treat": 0,
    "sessions_control": 0,
    "bytes_injected": 0
  },
  "repo_removal_deferred": false
}
```

`CandidateWorkingCopy` 错误:`rep_tokens` 未升序。状态 = 工作副本不合规,阻断范围 = 该候选按权威副本重建(R21-3.8),原因码 `candidate_invalid`:

<!-- example:invalid schema=CandidateWorkingCopy -->

```json
{
  "schema_version": 1,
  "id": "ra_0123456789ab",
  "cluster_signature": {
    "kind": "lesson",
    "rep_tokens": ["test", "read"]
  },
  "source": {
    "run_id": "run-20261109-01",
    "proposal_id": "p1"
  },
  "shadow": {
    "sessions": 12,
    "hits": 1,
    "canary_ready_since": null,
    "queued_since": null
  },
  "evidence": {
    "sessions": ["s_0123456789abcdef"],
    "days": ["2026-11-08"]
  },
  "stats": {
    "sessions_observed": 12,
    "sessions_treat": 0,
    "sessions_control": 0,
    "bytes_injected": 0
  },
  "repo_removal_deferred": false
}
```

`CandidateWorkingCopy` 合法(带 `judge_seen`:上一次评估为「忽略:`not_tightening`」,无 binding 信号):

<!-- example:valid schema=CandidateWorkingCopy -->

```json
{
  "schema_version": 1,
  "id": "ra_0123456789ab",
  "cluster_signature": {
    "kind": "lesson",
    "rep_tokens": ["fixture", "read", "test"]
  },
  "source": {
    "run_id": "run-20261109-01",
    "proposal_id": "p1"
  },
  "shadow": {
    "sessions": 12,
    "hits": 1,
    "canary_ready_since": null,
    "queued_since": null
  },
  "evidence": {
    "sessions": ["s_0123456789abcdef"],
    "days": ["2026-11-08"]
  },
  "stats": {
    "sessions_observed": 12,
    "sessions_treat": 0,
    "sessions_control": 0,
    "bytes_injected": 0
  },
  "repo_removal_deferred": false,
  "judge_seen": {
    "result": "not_tightening",
    "binding": null,
    "indeterminate": false
  }
}
```

`CandidateWorkingCopy` 错误(W0-27):`judge_seen.result` 不在封闭集合内(新原因码必须先进契约)。状态 = 工作副本不合规,阻断范围 = 该候选按权威副本重建(R21-3.8),原因码 `candidate_invalid`:

<!-- example:invalid schema=CandidateWorkingCopy -->

```json
{
  "schema_version": 1,
  "id": "ra_0123456789ab",
  "cluster_signature": {
    "kind": "lesson",
    "rep_tokens": ["fixture", "read", "test"]
  },
  "source": {
    "run_id": "run-20261109-01",
    "proposal_id": "p1"
  },
  "shadow": {
    "sessions": 12,
    "hits": 1,
    "canary_ready_since": null,
    "queued_since": null
  },
  "evidence": {
    "sessions": ["s_0123456789abcdef"],
    "days": ["2026-11-08"]
  },
  "stats": {
    "sessions_observed": 12,
    "sessions_treat": 0,
    "sessions_control": 0,
    "bytes_injected": 0
  },
  "repo_removal_deferred": false,
  "judge_seen": {
    "result": "judge_expired",
    "binding": null,
    "indeterminate": false
  }
}
```

`RsiAuditLine` 合法:

<!-- example:valid schema=RsiAuditLine -->

```json
{
  "at": "2026-11-09T08:00:00.000Z",
  "kind": "transition",
  "id": "ra_0123456789ab",
  "dim": "lifecycle",
  "from": "proposed",
  "to": "shadow",
  "reason": "gates_passed"
}
```

`RsiAuditLine` 错误:`kind` 不在封闭枚举。状态 = 审计行不合规,阻断范围 = 该行不写入,原因码 `internal`:

<!-- example:invalid schema=RsiAuditLine -->

```json
{
  "at": "2026-11-09T08:00:00.000Z",
  "kind": "surprise",
  "id": "ra_0123456789ab"
}
```

`RsiVetoDoc` 合法:

<!-- example:valid schema=RsiVetoDoc -->

```json
{
  "schema_version": 1,
  "entries": [
    {
      "candidate_id": "ra_0123456789ab",
      "fp_hmac": "0123456789abcdef",
      "near_fp": ["01234567"],
      "at": "2026-11-09T08:00:00.000Z"
    }
  ]
}
```

`RsiVetoDoc` 错误:`near_fp` 项只有 7 位。状态 = `veto.json` 不合规,阻断范围 = 自动路径 fail-closed(不得生成新候选),原因码 `RSI_FAIL_CLOSED reason=state_invalid`:

<!-- example:invalid schema=RsiVetoDoc -->

```json
{
  "schema_version": 1,
  "entries": [
    {
      "candidate_id": "ra_0123456789ab",
      "fp_hmac": "0123456789abcdef",
      "near_fp": ["0123456"],
      "at": "2026-11-09T08:00:00.000Z"
    }
  ]
}
```

`RsiTombstones` 合法:

<!-- example:valid schema=RsiTombstones -->

```json
{
  "schema_version": 1,
  "entries": [
    {
      "id": "ra_0123456789ab",
      "terminal": "rejected",
      "reason": "vetoed",
      "at": "2026-11-09T08:00:00.000Z"
    }
  ]
}
```

`RsiTombstones` 错误:同一 `id` 出现两次。状态 = `tombstones.json` 不合规,阻断范围 = ingest / G4 fail-closed,原因码 `RSI_FAIL_CLOSED reason=state_invalid`:

<!-- example:invalid schema=RsiTombstones -->

```json
{
  "schema_version": 1,
  "entries": [
    {
      "id": "ra_0123456789ab",
      "terminal": "rejected",
      "reason": "vetoed",
      "at": "2026-11-09T08:00:00.000Z"
    },
    {
      "id": "ra_0123456789ab",
      "terminal": "expired",
      "reason": "no_hit",
      "at": "2026-11-09T08:00:00.000Z"
    }
  ]
}
```

`RsiAuto`(`[rsi.auto]` 表,L-auto)合法:

<!-- example:valid schema=RsiAuto -->

```json
{
  "enabled": true,
  "profile": "medium"
}
```

`RsiAuto` 错误:`enabled` 是字符串 `"true"`(R21-2.1)。状态 = `auto: invalid`,阻断范围 = 只禁自动生效(L0、hint 计数照常,`[rsi]` 不变 `off`),原因码无:

<!-- example:invalid schema=RsiAuto -->

```json
{
  "enabled": "true"
}
```

`RsiState` 合法(带可选 `auto_pause`;缺失该键的旧文件同样合法):

<!-- example:valid schema=RsiState -->

```json
{
  "schema_version": 1,
  "confirm": null,
  "projects_ack_generation": 0,
  "attempt": null,
  "last_tick": null,
  "consecutive_failures": 0,
  "breaker": null,
  "auto_pause": {
    "reasons": ["user_paused"],
    "diverged": false,
    "owner_changed": false
  }
}
```

`RsiState` 错误:`auto_pause.reasons` 含未知熔断码(不归零恢复)。状态 = `state.json` 不可读,阻断范围 = 自动路径空操作、`rsi status` 退出 3,原因码 `state_invalid`:

<!-- example:invalid schema=RsiState -->

```json
{
  "schema_version": 1,
  "confirm": null,
  "projects_ack_generation": 0,
  "attempt": null,
  "last_tick": null,
  "consecutive_failures": 0,
  "breaker": null,
  "auto_pause": {
    "reasons": ["not_a_reason"],
    "diverged": false,
    "owner_changed": false
  }
}
```

`RsiEffectsLedger` 合法(一条黑名单、一条墓碑、一条冷却与一个已应用键;`gen` 不小于各项的 `vetoed_gen`):

<!-- example:valid schema=RsiEffectsLedger -->

```json
{
  "schema_version": 1,
  "gen": 3,
  "blacklist": [
    {
      "candidate_id": "ra_0123456789ab",
      "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "fp_hmac": "0123456789abcdef",
      "near_fp": [],
      "at": "2026-11-15T08:00:00.000Z",
      "vetoed_gen": 1
    }
  ],
  "tombstones": [
    {
      "id": "ra_0123456789ab",
      "terminal": "rejected",
      "reason": "vetoed",
      "at": "2026-11-15T08:00:00.000Z"
    }
  ],
  "cooldowns": [
    {
      "cluster_id": "cluster-a",
      "kind": "auto_rollback",
      "days": 90,
      "at": "2026-11-15T08:00:00.000Z"
    }
  ],
  "applied": [
    {
      "key": "terminal:ra_0123456789ab:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "event_at": "2026-11-15T08:00:00.000Z",
      "batch_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  ]
}
```

`RsiEffectsLedger` 错误:黑名单项带 `lifted_at` 而缺 `lifted_gen`(二者须同在同缺,状态 = `state_invalid`,读写均拒):

<!-- example:invalid schema=RsiEffectsLedger -->

```json
{
  "schema_version": 1,
  "gen": 3,
  "blacklist": [
    {
      "candidate_id": "ra_0123456789ab",
      "content_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "fp_hmac": "0123456789abcdef",
      "near_fp": [],
      "at": "2026-11-15T08:00:00.000Z",
      "vetoed_gen": 1,
      "lifted_at": "2026-11-15T09:00:00.000Z"
    }
  ],
  "tombstones": [],
  "cooldowns": [],
  "applied": []
}
```

`RsiAuditCompaction` 合法(水位线 2026-10-31,汇总满足 `lines = deleted + derived_missing`):

<!-- example:valid schema=RsiAuditCompaction -->

```json
{
  "schema_version": 1,
  "gen": 1,
  "through": "2026-10-31",
  "months": {
    "2026-10": {
      "lines": 3,
      "deleted": 2,
      "derived_missing": 1,
      "by_kind": { "transition": 3 },
      "transition_by_to": { "shadow": 3 }
    }
  }
}
```

`RsiAuditCompaction` 错误:`lines` 不等于 `deleted + derived_missing`(状态 = `compaction_unsupported`,追加器与账写入全部拒绝):

<!-- example:invalid schema=RsiAuditCompaction -->

```json
{
  "schema_version": 1,
  "gen": 1,
  "through": "2026-10-31",
  "months": {
    "2026-10": {
      "lines": 5,
      "deleted": 2,
      "derived_missing": 1,
      "by_kind": { "transition": 5 },
      "transition_by_to": {}
    }
  }
}
```
