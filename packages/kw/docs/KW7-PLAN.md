# KW7 拆块计划:团队分发

上位:`ROADMAP.md` KW7 放行线、`CONTRACT.md` §21(块契约,含已定事项、不变量、负例与 `M-DIST-*` 锚点)。本文件只管拆块、依赖、验证与顺序;规则以 §21 为准,两者冲突时先订正本文件。

## 1. 现状与缺口(设计时读代码所得)

| 现状 | 缺口 |
| --- | --- |
| `packages/kw/package.json` 为 `private`,无 `bin` / `files` / `publishConfig`,版本 `0.0.0`;隔离测试钉死了这一点 | 发布面字段(§21.1),隔离测试换成精确断言(§21.10) |
| `src/cli/bin.ts` 从包目录向上找第一个含 `.git` 的目录当 `ToolRepoRoot` | 装进使用者仓库的 `node_modules` 时会把使用者仓库当工具树(§21.4) |
| 入口没有 Node 版本检查,旧 Node 上以语法或运行时错误崩溃 | 独立入口 `bin/kw.mjs` 与确定退出码(§21.5) |
| 没有 `kw --version`;包版本与 `proto`、`kw_contract` 的对应关系没有成文 | 命令与对应表(§21.6) |
| ssh 远端要求 PATH 上有 `kw`,现有 sshd 测试用包装脚本 | 发布包装出来即可用,走通里远端用真安装(§21.9 C2) |
| 主包 `release.yml` 按 `v*` 触发,`dist-tag.yml` 包名写死主包 | kw 自己的发布与 dist-tag 工作流,tag 互斥(§21.2) |
| 没有安装说明 | `docs/INSTALL.md` 与走通脚本同源(§21.9) |

## 2. 块划分

规模是相对量(小 / 中 / 大)。子块合入**不等于**放行;放行按 §21.12。

| 块 | 内容 | 主要文件 | 依赖 | 规模 / 外部阻塞 |
| --- | --- | --- | --- | --- |
| 7-0 | 契约 §21、本文件、ROADMAP 一行指针;只改文档 | `docs/CONTRACT.md`(只增)、`docs/KW7-PLAN.md`、`docs/ROADMAP.md`(只增一行) | 无 | 小 / 无 |
| 7a | 可安装包形态:发布面字段、入口版本闸、`kw --version` 与对应表、安装形态 `ToolRepoRoot`、打包门禁(本机可跑,不发布)、隔离测试订正 | `package.json`、新 `bin/kw.mjs`、`src/cli/{bin,args,main}.ts`、`src/paths/guard.ts`、新 `src/util/compat.ts`、新 `scripts/pack-check.mjs`、新 `README.md` / `LICENSE` / `docs/INSTALL.md`(占位)、`test/isolation/main-package.test.ts`、新 `test/install/`、`test/paths/`、`test/cli/` 下对应用例 | 7-0;建议 6r2 合入后开工(`PROTO` 升号) | 中 / 无 |
| 7b | 安装说明与干净机器走通(local / ssh):INSTALL 正文、走通脚本、同源闸、不留密扫描 | `docs/INSTALL.md`、新 `test/install/{run.sh,walk.sh,Dockerfile.client,Dockerfile.remote,doc-walk-sync.test.ts,walk-scan.mjs}` | 7a;INSTALL「撤销与删除」节等 6r2 定稿 | 中 / 无 |
| 7c | kw 发布流程:发布与 dist-tag 工作流、发布前置脚本、工作流结构测试、发布清单 | 新 `.github/workflows/{kw-release,kw-dist-tag}.yml`、新 `packages/kw/scripts/check-kw-publish.mjs`、新 `docs/RELEASE.md`、新 `test/release/` | 7a(对 tgz 的检查);可与 7b 并行 | 中 / 无 |
| 7d | 技能与 MCP 的本机接入说明(INSTALL 一节),同源闸覆盖「注册 MCP」那一步 | `docs/INSTALL.md`、`test/install/` | 7b | 小 / 无 |
| 7e | 成员自备端点:审批与留存确认的说明、成员模板、键集合钉住 | `docs/INSTALL.md`、`docs/SETUP-gateway.md`(只加说明段,不加步骤号)、新 `examples/kw.member.example.yaml`、对应测试 | 7b | 小 / 无 |
| 7f | cloudflare 安装路径(第二次放行) | `docs/INSTALL.md`、`package.json` 的 `files`(若带 `worker/` 或 `SETUP-cloudflare.md`,先订正 §21.1 白名单与隔离测试)、走通脚本分支 | 6b3 合入且 cloudflare 进开门表;测试账号 | 小到中 / 测试账号 |
| 7g | 撤销 / 清除 / `status --remote` 的安装说明补齐,走通加 `kw remote-purge` 一步 | `docs/INSTALL.md`、`test/install/walk.sh` | 6r2、6r3 合入 | 小 / 无 |
| 7h | skills-hub 上架材料与上架 | 材料文件(不进发布包)、材料同源与扫描测试 | 7d;首版已发布(7i) | 小 / 上架动作执行前在状态页落「将要」 |
| 7i | 首发与放行记录:负责人打 `kw-v0.1.0-rc.0` → 工作流发布 → C4 → 发 `0.1.0` → 写放行记录(版本、tgz 摘要、走通作业) | 放行记录 | 7a–7e 合入;§21.2 第 5 条的环境与凭据前提已确认 | 小 / 负责人操作 |

每块的不变量、负例与锚点见 §21.11 的「落点块」列;实现块不得改锚点名。所有 KW7 块的验证作业都加 M-DIST-MAIN-DIFF-EMPTY 那一步(§21.3)。

## 3. 验证计划

| 块 | 窄作业 |
| --- | --- |
| 7-0 | 无测试作业;公开扫描与 CI 核 |
| 7a | ① kw 的类型检查、lint、格式;② `test/install`、`test/paths`、`test/cli`、`test/isolation` 下的相关用例;③ 重型:Node 20 容器负例(C3);④ 本块变异脚本;⑤ 根包 `test/build/publish-freeze.test.ts` 照跑一次 |
| 7b | 重型:C1、C2 各一个作业,单步超时 3600 秒;同源闸是普通单测 |
| 7c | 工作流结构测试;门禁脚本对 7a 产出的 tgz 跑正例与各负例;`npm publish --dry-run <tgz>`(不需要凭据);根包 `publish-freeze.test.ts`、`release-workflow-order.test.ts` 照跑 |
| 7d / 7e | 单测;C2 换用成员模板跑一遍 |
| 7f | 有测试账号的验证机上跑 cloudflare 分支 |
| 7i | C4(registry 安装) |

工作流本身只能做结构测试与 dry-run,真实发布路径等负责人首次打 tag 才验证。

## 4. 顺序

7-0 →(6r2 合入)→ 7a → 7b ∥ 7c → 7d → 7e → 7i(负责人打 tag)→ 7h →(6b3、6r3 合入)7f / 7g。7c 不依赖 6r2:若 6r2 拖得久,可先写 7c 的工作流与门禁脚本,对 7a 的 tgz 的检查等 7a 合入后补跑。

**偏离 ROADMAP「KW6 → KW7」顺序的理由**:7-0、7a–7e 只依赖已开门的 local / ssh(§20.16)与 KW1–KW5 的命令,不动远端发布状态机与 cloudflare;cloudflare 与撤销清除的安装说明放在 7f / 7g,等对应 KW6 块合入后再做。7a 等 6r2,是为了避开 `PROTO` 升号与 `src/remote/*` 的合并冲突。

## 5. 未决

- 7c 是否在 `ci.yml` 加一个「kw 打包门禁 dry-run」的独立 job(每个 PR 证明能打包)。加的话只新增 job,不改 `ci.yml` 既有步骤(§21.3)。
  - 已定(M4,2026-12-23):加。7c 在 `ci.yml` 末尾新增 job `kw-pack-dry-run`,不进分支保护的必需检查。
- `bundleDependencies` 在 pnpm 工作区下能否直接打进实体文件,7a 开工先核(§21.1 第 2 条给了替代做法)。
- C5(macOS 隔离 `HOME`)不纳入放行证据;是否作为可选项另定。
