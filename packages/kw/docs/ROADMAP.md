# kw 路线图与放行线（第 1–7 块）

上位：`DESIGN.md` §10。本文给每块的**放行线**（过线才算完成，不过线不得开下一块依赖它的部分）与 KW1 内部拆分。放行线里的数字门槛是**建议初值**，在该块契约评审时可调，但必须在开工前冻结（不得先看结果再调）。

通用规则：每块开工前有一份该块 CONTRACT 增补并评审一次；每块交付 diff 前评审一次；每条放行线都有可执行的测试或脚本，没有测试的放行线不算放行线；每条新不变量配负向用例与变异锚点；验证走验证机队列，按 `crq` 两段式。

## KW1 合成语料闭环（拆 1a / 1b）

范围：只跑合成语料、无网络、`local` 后端、fake 适配器；不接任何真模型。总放行线 = DESIGN §13 的 8 组用例全绿 + 对应变异全红（CONTRACT §13）。

### KW1a 快照闸 · 切块 · Verifier · fake · Merger（纯库，无 CLI build）

交付：
- 包骨架 `packages/kw`（工作区包；**接线**（根 `pnpm-workspace.yaml`、CI 过滤）由主代理另行决定，见 REVIEW-S1「问题」）、`ports/*` 类型、`KwError` 码表；
- `kw.yaml` 校验器（§1 全部字段与跨字段规则 X1–X8、一半配置十条）、`PathGuard`、`ApprovalGate.check`（纯判定；发送前核对的接线在 1b）；
- `FsPort`（Node 实现 + `RecordingFs`）、SourceReader（§3，含扫描脱敏、封存、`verifySnapshot`）、`GenerationAllocator`；
- 三种格式的严格解析器与 Chunker（§4）；
- EvidenceVerifier（§5：`bindEvidence`、`SupportJudge` 端口、`FakeSupportJudge`、签发 / `RecordAuthenticator`）；`CandidateSource` 的 fake 脚本实现（直接给候选，不经 ModelAdapter）；
- `computeLostSources` / `diffManifests` / `RejectedHint`（§8.4）与 Merger（§9）；
- `kw init`（§12.1）。

放行线（全部库级测试，不起进程外服务）：
1. 用例 T0.1–T0.3、T1.0–T1.6、T2.1–T2.4、T2.5 的 1a 部分、T2.6、T2.7、T3.1–T3.11、T4.1–T4.10、T5.1、T5.2（库级）、T5.3、T5.4 全绿；
2. 性质测试 PM1–PM14（每条 ≥ 1000 次运行，固定种子回归集）；判定表 R1–R9、H1 每行至少一个手写单例 + 一个负例；
3. 变异：§13.2 中标「1a」的全部锚点变异各使其用例变红；脚本基线绿 / 恰好替换一次 / `cmp` 还原；
4. 依赖闸（§14.2）测试绿：`merge/ render/ chunk/` 不 import `fs/net`；`adapters/*` 不 import `budget/approval`；
5. 断网断言：测试进程里 `net/http/https/dns/child_process` 被打桩为抛错，全套仍绿；
6. 配置校验：每个 `E_CONFIG*` / `E_PATH_*` / `E_FIXTURE_CONDITION` / `E_APPROVAL_MISSING` 码至少一个触发用例，退出码映射表测试；
7. `kw init`（`--fixture` 骨架**只承诺能通过校验**，可 `kw build` 的承诺到 1b；非 fixture 骨架因 TODO 被拒）、PathGuard 对工具仓库树 / git 树 / 权限的用例。

**1a → 1b 的接口边界（冻结线）**：1a 结束时下列类型 / 文件格式冻结，1b 只能**新增字段**（版本号 +1）不能改义（开闭）：

| 项 | 内容 | 1b 如何消费 |
|---|---|---|
| `ValidatedConfig`（含 `model.budget`、`storage.local`、`egress.approvals`） | 配置校验器输出 | BudgetGate / Publisher / Pipeline 读取 |
| `SealedSnapshot` + `Manifest`（`MANIFEST.json` schema，`kw_contract: 1`） | 快照目录 + 清单 | Pipeline 传递；Publisher 在存放端复核 |
| `Chunk`、`ChunkStatus`、`BuildReport`（计数：授权 / 拒收 / 切块 / 失败 / 缺口按 code） | 切块与统计 | Pipeline 汇总；§8.3 阈值判断在 1b 的 Pipeline |
| `Candidate`、`CandidateSource`、`ExtractResult` | 抽取端口 | 1b 提供 `ModelPipeline` 背后的 `CandidateSource` 实现，**接口不改** |
| `SupportJudge`、`JudgeResult`、`FakeSupportJudge` | 语义判定端口 | 1b 提供经 `ModelPipeline` 的实现（第 1 块仍是 fake 适配器） |
| `IssuedRecord`、`RecordAuthenticator` | 签发记录 | Merger 已在 1a；1b 不改 |
| `MergeInput`、`MergeResult`、`Fact`、`ValueRow`、`ContributionIndex`（`contrib.json` schema） | 合并输入输出 | Renderer 只读 `Fact[]`；Publisher 写 `contrib.json` |
| `GenerationAllocator` + `D/state/generation.json` 格式 | 代际 | Publisher 依赖其单调性 |
| `FsPort`、`KwError` 码表、退出码映射表 | 基础端口 | 全部 |

1b **不得**回头改 1a 的判定逻辑；若 1b 发现 1a 契约缺陷：停下，走契约修订（改 CONTRACT + 版本号），不在 1b 代码里绕过。1a **不依赖** BudgetGate / Renderer / Publisher 的任何实现；1a 的 `CandidateSource` fake 不经预算（因此 1a 不声称任何预算性质）。

### KW1b BudgetGate · Renderer · Publisher · 题集（端到端 `kw build`）

交付：ModelAdapter 联合类型 + `FakeModelAdapter`（§6）、`ModelPipeline`（BudgetGate ∘ ApprovalGate ∘ Adapter，含**发送前**审批核对）、BudgetGate + `FileLedger` + `MemoryLedger`（§7）、Renderer + `Curator` fake（§10）、Publisher（local，§11）+ `RevisionAllocator` + `LocalPointerStore` + `ReleaseReader`、`Pipeline` 编排（§8）、`kw build`（含 `--estimate`、`--rebuild`）与 `kw status`（§12）、冻结合成题集与答题器 / 分类器（§13.4）。

放行线：
1. 用例 T2.5（端到端部分）、T5.2（两次构建端到端）、T6.1–T6.10、T7.1–T7.12（含 T7.11a/b）全绿；
2. 变异：§13.2 中标「1b」的全部锚点变异各使其用例变红；
3. 性质 / 随机测试：发布状态机的**任意故障注入序列**（STAGED / PREFIX / VERIFIED / intent / rename 各点随机失败 + 随机重启 + 随机交错发布者）后不变量成立：(a) `current` 要么不变要么指向完整且已校验的版本；(b) 已提交序列严格单调；(c) 版本目录内容永不被改；(d) 读者读到的版本在其生命周期内字节不变；
4. 账本随机测试：随机并发 reserve / settle / 崩溃 / 超时序列后，`charged` 合计 ≤ 各层上限，或存在 `denied` / 违规并否决发布；
5. 端到端：`kw init --fixture && kw build && kw status` 在合成语料上退出码 0 / 0 / 0；再次 `kw build --rebuild` 得到新修订且旧修订目录字节不变；预算上限调小后 `kw build` 退出码 4 且 `current` 不变；
6. 题集：合成题集过分项门槛，篡改注入负例变红（§13.4）；
7. 产物与隐私检查：对工具仓库树、日志、tmp 残留、stdout 用合成敏感标记扫描，零命中；
8. 全部退出码（§12）各有触发用例；`current` 在所有非 0 退出下不变（对每个非 0 用例断言），**唯一例外 `E_COMMIT_UNKNOWN`**（T6.10：断言 `inspect` 与 `current` 一致）。

**1b 完成 = KW1 完成。** 完成后主代理做一次全块验收（含 accept-pack 与全变异闸）。

## KW2 真适配器与限额

范围：`gateway`（OpenAI 兼容）、`claude-api`、`claude-cli`（实验）；真模型的语义支持判定；抽取缓存；估算与预算停机在真适配器上的落地。**仍不接真语料。**

放行线：
1. 适配器契约套件（对 fake 与每个真适配器**同一份**测试）：结果联合五种形状、`bound` 声明、`call_id` 幂等、`AbortSignal`；
2. 真适配器的传输层使用**本机录放桩**（HTTP 回放服务，不出网）覆盖：限流 / 5xx / 超时 / 策略拒绝 / 用量缺失 / 超额用量；BudgetGate 的 T7 系列在录放桩上复跑；
3. `ApprovalGate` 发送前核对在真传输层生效（桩侧断言，口径同 CONTRACT T7.11b）：批准 A 而配置 / 请求**直接改投 B**、过期、缺用途 → **零字节外发**（A、B 均零请求）；批准 A 的请求**先发到 A**，A 返回 3xx 指向 B → **不跟随，B 零请求、零字节**（A 已收到该请求是预期，不属「零外发」）；
4. 语义判定质量门槛（冻结的合成「真引文假结论」对集，建议 ≥ 40 对）：对不支持样本的召回 ≥ 0.9、对支持样本的误拒 ≤ 0.2；门槛与样本在测前冻结；fake 判定器通过**不**算本条；
5. 缓存：键 = 块文本 + 切块 / 提示词 / 契约版本 + 模型参数；只复用候选，证据按当前快照重绑；缓存命中不产生调用也不扣预算；缓存里**不存**原始请求体；
6. `claude-cli`：满足 DESIGN §5 全部条件才可标记为「可用于真语料验收」，否则保持实验（放行线只要求「实验标记正确 + 诱导读取测试存在」）；
7. `--estimate` 与真实用量的偏差报告（只报告，不设硬门槛）；预算停机在抽取阶段耗尽 → 不发布。

## KW3 查询入口（技能 `kw` + 本机 MCP）

放行线：
1. MCP 工具 `kw_index / kw_page / kw_search / kw_fact` 只接受逻辑 ID；路径穿越、URL、对象 key、未登记 ID、构建中版本一律失败（逐工具用例）；
2. 每次返回带 `release_id`，可显式固定；固定版本不可用时报错不换版；结果数 / 响应大小 / 速率限制用例；
3. 引文作为数据返回：含「指令式」文本的引文不改变工具行为（注入用例）；
4. 技能 `kw` 的 SKILL 文本与 `SKILL.md` 一致性测试（缺口提示回源、按快照时间判龄、查无页面提示「可能缺源」）；
5. stdio 不作多租户边界：文档与 `status` 输出写明；
6. 技能上架 skills-hub **不在本块**（第 7 块，且先问 owner）。

## KW4 评测框架

放行线：
1. 题集冻结机制（摘要锁、题集 / 标准答案 / 样本量 / 判分口径在运行前固定，运行时核对）；
2. 对照组（同模型同预算，grep + 读原文）；读入字数计量含索引、工具结果、回源；
3. 分项：正确率、引用支持率（独立重解析证据区间核对）、错误现行、应拒答却答、冲突漏报、关键事实丢弃、读入字数；
4. 门槛：错误现行 = 0、应拒答却答 ≤ 1、冲突漏报 ≤ 1，引用支持率与正确率门槛分别验收（数值在真题集冻结时定）；任一不满足即不过；
5. 在 KW1 合成题集与另一份独立合成题集上复跑，**负例**（篡改 wiki）必红。

## KW5 第一份真语料（使用方的真实项目）

前置（缺一不得开始）：
- 本块 CONTRACT 增补 + **再评审一轮**（owner 12-01 要求）；
- owner 确认所用模型端点的数据留存、日志与访问范围，并写入审批记录（确认人 + 日期）；
- 冻结真题集（来自真实问过的问题，标准答案带源）与判分口径；
- 白名单只含 owner 点名的类别 / 根目录 / glob。

放行线：
1. 先 `--estimate`，预算在项目负责人确认后再设定；
2. 对真语料产物目录、日志、缓存、错误输出用该语料的合成敏感标记 + 真实敏感词样本（只在本机、不入仓库）扫描，零泄露；
3. KW4 的全部分项门槛在真题集上通过；
4. 结果登记（模型、版本、日期、预算用量），产物不进工具仓库。

## KW6 远端存放（ssh 与 cloudflare）

各后端**各自**以对应测试单独放行。

放行线：
1. 发布协议一致性套件（对 local / ssh / cloudflare 同一份）：唯一版本前缀 + 清单核验 + 对单一 `current` 的条件更新（首次创建也带条件）；条件失败重读重比；旧快照拒绝；**禁止无条件写**；后端缺原语 → 单一协调提交者；
2. 故障用例：两个发布者交错、部分上传崩溃、提交响应丢失（客户端未知是否已提交 → 重读判定）、传输中 `current` 切换（ssh 先固定远端版本与清单）；
3. R2：条件写的实际接口契约在块契约里写明并以集成测试验证（拿不到所需原语则走协调提交者方案，并有测试）；
4. Worker：每次请求固定版本；**先鉴权再解析**；令牌限定项目与只读；无令牌 / 错项目 / 已撤销令牌 / 跨授权缓存 / 令牌经 URL 传入，逐工具失败；日志脱敏；私有结果禁共享缓存；Worker 只持发布产物只读权限，不接触快照 / 缓存 / 账本；
5. `kw setup cloudflare / gateway / ssh`：可重复执行、已存在资源跳过、失败时给手动步骤；令牌存钥匙串或环境变量，不落仓库；逐步配置文档含权限最小化、撤销令牌、删除资源；
6. 存放与导出各自单独审批（`purpose: storage / export`）；未审批不得调用。

## KW7 团队分发

放行线：安装说明在干净机器上从零走通（`kw init` → `kw setup …` → `kw build --estimate` → `kw build`）；版本发布流程（agent-kit 工作区包发布，遵守主包 RELEASE_FREEZE 的边界，不改主包）；团队网关访问与限额分配方案（owner 定）；登记 skills-hub **上架前问 owner**。

拆块、验证计划与偏离「KW6 → KW7」顺序的理由见 `KW7-PLAN.md`;块契约见 `CONTRACT.md` §21。

## 依赖与顺序

KW1a → KW1b → KW2 → KW3 / KW4（可并行：二者都直接依赖 KW1b 的 `ReleaseReader`；KW4 答题器不依赖 KW3 的 MCP 工具）→ KW5（依赖 KW2、KW4）→ KW6（依赖 KW1b 的发布状态机，与 KW5 可并行）→ KW7。偏离此顺序须写理由。
