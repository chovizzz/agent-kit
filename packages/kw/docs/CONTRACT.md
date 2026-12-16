# kw 第 1 块实现契约（合成语料闭环）

状态：S1 设计契约，v1。范围：第 1 块（1a + 1b，见 ROADMAP）。上位文档：`DESIGN.md`（冲突以 DESIGN 为准，发现冲突须先回改文档，不得在代码里绕过）。

本文是**规范性**文本：「必须 / 禁止 / 应」按 RFC 2119 语义。每条「必须」都对应 §13 的一个失败用例或一个性质测试，没有对应用例的「必须」视为文档缺陷。

## 0. 通用约定

- 语言与运行时：TypeScript，Node >= 22，ESM。文本一律 UTF-8；**字节区间**一律指冻结文件的字节偏移，**半开区间 `[start, end)`**，从 0 起；文件开头的 UTF-8 BOM（EF BB BF）**计入偏移**，不剥离、不规范化。**不做 Unicode 规范化、不转换换行**（CRLF 保持原样）。「字」= Unicode 标量值（code point）。
- 时间：RFC 3339 UTC。**业务判定（代际、序号、预算日界）不依赖机器时钟排序**，只有预算日界与 `created_at` 展示用时钟，且日界取 `max(时钟日, 账本最后日)`（时钟回拨不倒退）。
- 哈希：sha256，小写 hex。「规范 JSON」= 键按 UTF-16 码元序排序、无多余空白、UTF-8 的 JSON；所有 id / 摘要都对规范 JSON 取 sha256。
- 错误：所有拒绝都抛带稳定 `code` 的 `KwError`（`code` 为 `E_*` 大写蛇形，见各节）；CLI 把 `code` 映射到退出码（§12）。**禁止**用字符串匹配 message 做逻辑。
- fail-closed：配置缺失、只给一半、未知键、类型不符、值越界，一律拒绝启动（退出码 2），不填默认值蒙混。
- 密钥：只经环境变量或钥匙串读取；配置里只能出现环境变量**名**（字段名以 `_env` 结尾）。配置中出现名为 `*key* / *token* / *secret* / *password*` 的字段且值是字面量即拒绝（`E_CONFIG_SECRET_LITERAL`）。**精确名豁免 `SECRET_NAME_EXEMPT`**（实现在 `src/config/validate.ts`，按字段名**逐字全等**匹配，与所在层级无关；名字含上述词只是巧合、值不是凭据）：结构字段 `key_column`、`key_pointer`、`duplicate_key`（§1.4：列名 / 指针 / 枚举值）与预算数量字段 `call_max_tokens`、`build_max_tokens`、`daily_max_tokens`、`max_output_tokens`（§1.6：LLM token 数量；不豁免它们则 BASE 配置自身会被拒）。豁免表是**封闭清单**，新增条目属契约修订；`*_env` 后缀的豁免规则不变。负例（1a 的 `validate.test` 配置用例，无独立 §13 编号）：清单之外的 `*token*` 字段（如名为 `max_tokens`、值为数字）仍拒；其余含上述词的字段名不在清单内一律仍拒。密钥不进 argv、不进日志、不进错误消息。
- **锁原语 `OwnedLock`**（账本、状态分配器、构建锁、发布锁共用；只支持本地文件系统，网络文件系统拒绝 `E_LOCK_FS`）：
  - 获取：先把 `{pid, host, nonce, ts}` 完整写入同目录私有临时文件并 `fsync`，再 `link(tmp, path)`（`EEXIST` = 被占用）——owner 内容**随锁文件原子出现**，不存在「锁已建而 owner 未写」的窗口；锁文件无法解析 owner（旧崩溃遗留 / 人工损坏）→ fail-closed 报 `E_LOCK_UNCLASSIFIED`，**不回收**，文档给人工删除步骤；`.reclaim` 互斥同样用此方式；失败则等待重试，总等待超时（账本 10s、发布 60s、构建锁 0s 即败）→ 获取失败。
  - **持有者复核（围栏）**：持有期间在每个会产生外部可见写入的步骤前（账本追加、`current` 提交）重读锁文件，`nonce` 必须仍是自己的，否则中止并 `E_LOCK_LOST`（不写入）。
  - **回收只在持有者已死时发生，绝不按锁龄偷锁**：同主机且 `pid` 不存在才算持有者已死；活着的持有者无论多久都不被回收（等待超时即失败，宁可 fail-closed）。pid 复用导致的「看起来还活着」同样 fail-closed，文档说明人工删除锁文件的步骤。
  - **回收互斥**：回收者先以 `mkdir(<lock>.reclaim)`（原子）取得回收互斥；持有互斥后**重读**锁文件，仅当 `nonce` 仍等于其判定为陈旧时读到的值才 `rename` 走，否则放弃回收（已有新持有者）；回收完成后 `rmdir` 互斥。回收互斥目录本身超过 60s 且创建者 pid 已死才可被清理（同样先取其上的 `mkdir` 竞争无限递归，故此处只允许「创建者 pid 已死」这一条件）。
  - 测试用屏障确定性覆盖：「两个回收者读到同一陈旧锁 A，其一回收并由继任者持新锁 B，另一回收者必须因 nonce 不符而放弃」与「活持有者超时不被偷」。
- 可替换性（LSP）：fake 实现与真实实现遵守同一份端口契约，包括错误语义与幂等性；fake **不得**比真实实现更宽松（例如 fake 判定器不得吞掉真实判定器会抛的错）。

---

## 1. kw.yaml schema

文件格式 YAML 1.2 core schema；**禁止**锚点 / 别名 / 合并键（`<<`）/ 自定义标签（`E_CONFIG_YAML_FEATURE`）；重复键拒绝；**未知键拒绝**（含拼写错误）。顶层必须是映射。缺省值由校验器**在内存中**补全，不回写文件。

类型记号：`str` 非空字符串；`int` 整数；`path` 字符串，`~` 展开，相对路径相对**配置文件所在目录**解析，最终必须是绝对路径；`dur` 形如 `30s / 10m / 24h`。表中「块」列 = 该字段在哪一块被消费；**非第 1 块消费的字段在第 1 块只做形状校验，不生效**，但出现「会使第 1 块无法安全运行」的取值时按 §1.7 拒绝。

### 1.1 顶层

| 键         | 类型                                                        | 必填 | 缺省               | 块  |
| ---------- | ----------------------------------------------------------- | ---- | ------------------ | --- |
| `version`  | `int`，只能为 `1`                                           | 是   | —                  | 1   |
| `project`  | map（§1.2）                                                 | 是   | —                  | 1   |
| `paths`    | map（§1.3）                                                 | 否   | 全缺省             | 1   |
| `sources`  | list<map>（§1.4），长度 1..64                               | 是   | —                  | 1   |
| `egress`   | map（§1.5）                                                 | 是   | —                  | 1   |
| `model`    | map（§1.6）                                                 | 是   | —                  | 1   |
| `storage`  | map（§1.8）                                                 | 否   | `{backend: local}` | 1   |
| `serve`    | map（§1.9）                                                 | 否   | 全缺省             | 3   |
| `lost_ack` | list<`{fact_id, block_id, release_id, by, on}`>（全部必填） | 否   | `[]`               | 1   | 人工解除墓碑（§8.4 (c)）；缺字段即 `E_CONFIG_HALF` |
| `eval`     | map（§1.10）                                                | 否   | 缺省不启用         | 4   |

### 1.2 `project`

| 键             | 类型                           | 必填 | 缺省   | 校验                                                     |
| -------------- | ------------------------------ | ---- | ------ | -------------------------------------------------------- |
| `name`         | str                            | 是   | —      | `^[a-z0-9][a-z0-9-]{0,62}$`；用作 `~/.kw/<name>/` 目录名 |
| `language`     | `zh` \| `en`                   | 否   | `zh`   | 影响否定/草案词表与页面文案                              |
| `corpus`       | `real` \| `fixture`            | 否   | `real` | `fixture` 的条件见 §1.7                                  |
| `entity_types` | map<str, EntityType>，1..32 项 | 是   | —      | 键 `^[a-z][a-z0-9_]{0,31}$`                              |

`EntityType`：

| 键              | 类型                      | 必填 | 缺省            | 校验                                                                                                         |
| --------------- | ------------------------- | ---- | --------------- | ------------------------------------------------------------------------------------------------------------ |
| `label`         | str                       | 否   | 同键名          | 页面展示名                                                                                                   |
| `key.pattern`   | str（正则源）             | 否   | `^\S.{0,119}$`  | 必须能编译、长度 ≤ 200、禁止回溯炸弹构造（用线性时间引擎或 `re2` 语义子集；编译后跑 1ms 预算探测，超时即拒） |
| `key.normalize` | `none` \| `trim_casefold` | 否   | `trim_casefold` | 实体键规范化（NFKC + 去首尾空白 + 折叠连续空白 + casefold）                                                  |
| `attributes`    | list<str>，1..64          | 是   | —               | 属性枚举，`^[a-z][a-z0-9_]{0,47}$`，不重复；**候选的属性不在枚举内即拒收**（`unknown_attribute`）            |

### 1.3 `paths`

| 键                 | 类型 | 缺省                   | 说明                                                                 |
| ------------------ | ---- | ---------------------- | -------------------------------------------------------------------- |
| `data_dir`         | path | `~/.kw/<project.name>` | 所有私有产物的根（§2）                                               |
| `allow_inside_git` | bool | `false`                | 为 `false` 时 `data_dir` 与所有输出目录不得位于**任何 git 工作树**内 |

规则（`PathGuard`，在**每次写入前**与加载配置时各检查一次）：

1. 解析方式：对目标路径取**最近的已存在祖先**做 `realpath`，再拼上不存在的尾部；任何一级是符号链接且指向树外 → 拒绝。
2. **工具仓库树**：`ToolRepoRoot` = 从 `kw` 包安装目录向上找到的第一个含 `.git` 的目录（npm 安装时不存在则为包目录自身）。任何输出目标（`data_dir`、`storage.local.root`、`kw init` 的配置输出、导出目标）的 `realpath` 位于 `ToolRepoRoot` 内 → `E_PATH_IN_TOOL_REPO`。**无豁免开关。**
3. `allow_inside_git=false` 时，输出目标位于**任何**含 `.git` 的祖先内 → `E_PATH_IN_GIT_TREE`。
4. `data_dir` 与任一 `sources[].root` 互相包含（祖先 / 后代 / 相等）→ `E_PATH_OVERLAP`（防止把产物当语料吃回去）。
5. 权限：创建 `data_dir` 及子目录时 mode `0700`，文件 `0600`；已存在目录权限更宽（组/其他可读）→ 拒绝（`E_PATH_PERMS`），不自动改。
6. **已有对象与自定义根同样受检**：每次**打开写入 / 追加**的文件（账本、journal、`current`、日志、状态文件）先 `lstat` 叶子：必须是常规文件、非符号链接、属主为当前用户、mode 不宽于 `0600`，否则 `E_PATH_LEAF`（不打开）；`storage.local.root` 与 `data_dir` 同等做目录权限检查（`0700`）与祖先检查（祖先目录不得对组/其他可写，否则 `E_PATH_PERMS`）；输出祖先在检查与使用之间被替换属于 §3.6 同级的残余窗口（只保证每次写入前复核，不保证无竞态）。
7. 例外：仓库内 `examples/` 与测试夹具**作为输入**（`sources[].root`）允许位于工具仓库树内（`corpus: fixture`，§1.7），**输出**永不允许。

### 1.4 `sources[]`

| 键                     | 类型                                    | 必填 | 缺省           | 校验                                                                                                                                                        |
| ---------------------- | --------------------------------------- | ---- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                   | str                                     | 是   | —              | `^[a-z0-9][a-z0-9_-]{0,31}$`，唯一                                                                                                                          |
| `category`             | str                                     | 是   | —              | `^[a-z][a-z0-9_]{0,31}$`；与 `egress.allow_categories` 比对                                                                                                 |
| `root`                 | path                                    | 是   | —              | 必须是已存在目录；不得是 `/`、家目录本身、文件系统根；不得与另一源 root 相等                                                                                |
| `include`              | list<glob>，1..32                       | 是   | —              | **必须显式**，无缺省（防止「全收」）；glob 语法见 §3.2                                                                                                      |
| `exclude`              | list<glob>                              | 否   | `[]`           | 命中即排除，优先于 include                                                                                                                                  |
| `format`               | `markdown` \| `text` \| `json` \| `csv` | 是   | —              | 一个源只一种格式                                                                                                                                            |
| `authority`            | int 0..100                              | 否   | `50`           | **权威等级由源配置（即路径）决定**，数值大者权威高                                                                                                          |
| `scope`                | 对象                                    | 否   | `{kind: none}` | `{kind: none}`（作用域 `*`）／`{kind: fixed, value: str}`／`{kind: path_segment, index: int>=0}`（取 root 相对路径的第 index 个目录组件，缺失即拒收该文件） |
| `follow_symlinks`      | `false`                                 | 否   | `false`        | **只接受字面量 `false`**；`true` → `E_CONFIG_SYMLINK`                                                                                                       |
| `max_file_bytes`       | int                                     | 否   | `1048576`      | 超过则该文件进 `skipped` 并计入失败阈值（`file_too_large`），不截断                                                                                         |
| `csv.delimiter`        | 单字符                                  | 否   | `,`            | 仅 `format: csv`；不得为 `"`、CR、LF                                                                                                                        |
| `csv.header`           | bool                                    | 否   | `true`         | `false` 时列只能用序号                                                                                                                                      |
| `csv.key_column`       | str \| int                              | 否   | 无             | 展示键列（名或 0 起序号）                                                                                                                                   |
| `json.records_pointer` | str（JSON Pointer）                     | 否   | `""`           | 指向记录数组；`""` 且根为数组 → 根数组元素为记录；根为对象且未配置 → 整个对象为单条记录                                                                     |
| `json.key_pointer`     | str                                     | 否   | 无             | 相对记录的展示键指针                                                                                                                                        |
| `duplicate_key`        | `reject` \| `disambiguate`              | 否   | `reject`       | 同一文件内展示键重复的处理（§4.5）                                                                                                                          |

`csv.*` / `json.*` 出现在其他 `format` 的源上 → 拒绝。

### 1.5 `egress`（含审批记录）

| 键                  | 类型                                                         | 必填         | 缺省              | 校验                                                                                        |
| ------------------- | ------------------------------------------------------------ | ------------ | ----------------- | ------------------------------------------------------------------------------------------- |
| `allow_categories`  | list<str>                                                    | 是（可为空） | —                 | 空 = 无任何类别可出境；每个类别必须出现在某个 `sources[].category`                          |
| `statement_types`   | list，取自 `status / decision / reason / pitfall / location` | 否           | 五类全开          | 候选的 `statement_type` 不在此列 → 拒收                                                     |
| `scan.builtin`      | bool                                                         | 否           | `true`            | 内置密钥规则（常见云厂商 / token 前缀 / PEM 块 / `Authorization` 请求头），规则表随契约版本 |
| `scan.entropy`      | `{enabled: bool, min_len: int, bits_per_char: number}`       | 否           | `{true, 24, 4.0}` | 高熵串                                                                                      |
| `scan.custom_terms` | list<str>                                                    | 否           | `[]`              | 字面量敏感词（大小写不敏感）                                                                |
| `scan.custom_regex` | list<str>                                                    | 否           | `[]`              | 同 §1.2 正则限制                                                                            |
| `scan.on_hit`       | `redact` \| `block`                                          | 否           | `redact`          | `block`：命中即整个文件拒绝（`scan_blocked`）                                               |
| `approvals`         | list<Approval>                                               | 否           | `[]`              | 见下；`corpus: real` 时发送前必须有覆盖项（§1.7）                                           |

`Approval`（**全部字段必填**，缺一即拒绝启动）：

| 键            | 类型                                                                                                                         | 说明                                                                                                 |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `id`          | str                                                                                                                          | 唯一                                                                                                 |
| `purpose`     | `extract` \| `verify` \| `curate` \| `storage` \| `export`                                                                   | 用途；`storage`/`export` 是**单独授权**，不被模型类用途覆盖                                          |
| `adapter`     | 枚举（`gateway`/`claude-api`/`claude-cli`/`fake`）；`purpose` 为 `storage`/`export` 时填后端名（`local`/`ssh`/`cloudflare`） | 绑定的适配器或后端                                                                                   |
| `endpoint`    | str                                                                                                                          | 规范化 origin（`scheme://host:port`，小写，缺省端口补全）；`local` 后端填 `file:`；`fake` 填 `none:` |
| `account`     | str                                                                                                                          | 账号 / 租户标识（非密钥）                                                                            |
| `categories`  | list<str>，非空                                                                                                              | 数据类别                                                                                             |
| `expires_at`  | RFC 3339                                                                                                                     | 必须在将来且距今 ≤ 366 天；过期即无效                                                                |
| `approved_by` | str                                                                                                                          | 确认人（留存确认人）                                                                                 |
| `approved_on` | 日期                                                                                                                         | 确认日期                                                                                             |

**审批核对（`ApprovalGate`，端口见 §14）**：`check(dest: Destination, categories, purpose, now)`，`Destination = {adapter, endpoint, account}`；通过当且仅当存在一条 Approval 同时满足：`purpose` 相等、`adapter` 相等、`endpoint` 相等（规范化后逐字）、`account` 相等、`categories ⊇ 请求类别`、`now < expires_at`。**调用时机两次**：(a) 构建开始前（对配置的目的地与全部将发送的类别）；(b) **每次实际发送前**（在 ModelAdapter 的传输层入口，用**实际将连接的 endpoint**——重定向后的最终 origin 也必须再核一次）。不符 → `E_APPROVAL_DESTINATION`，**在任何字节离开进程之前**抛出。审批只是记录，不证明供应商留存行为（文档与 `kw status` 输出都要写这句）。

### 1.6 `model`

| 键                                                   | 类型                                                | 必填                        | 缺省           | 块                 | 校验                                                                               |
| ---------------------------------------------------- | --------------------------------------------------- | --------------------------- | -------------- | ------------------ | ---------------------------------------------------------------------------------- |
| `adapter`                                            | `gateway` \| `claude-api` \| `claude-cli` \| `fake` | 否                          | `gateway`      | 1 仅 `fake` 可运行 | 第 1 块配置为其他值 → 退出码 3（`E_ADAPTER_UNAVAILABLE`），不是 2                  |
| `endpoint_env`                                       | str（环境变量名）                                   | `gateway`/`claude-api` 时是 | —              | 2                  | 只能是变量名                                                                       |
| `api_key_env`                                        | str                                                 | `gateway`/`claude-api` 时是 | —              | 2                  | 只能是变量名                                                                       |
| `models.extract` / `models.verify` / `models.curate` | str                                                 | 非 `fake` 时是              | —              | 2                  |                                                                                    |
| `params.temperature`                                 | number 0..1                                         | 否                          | `0`            | 2                  |                                                                                    |
| `params.max_output_tokens`                           | int                                                 | 否                          | `2048`         | 1                  | 每次调用的最大输出，**BudgetGate 预留值的一部分**，必须 ≤ `budget.call_max_tokens` |
| `timeout`                                            | dur                                                 | 否                          | `120s`         | 1                  | 单次调用超时（AbortSignal），也是并发占位的 `deadline`                             |
| `retry.max_attempts`                                 | int 1..5                                            | 否                          | `3`            | 1                  | 含首次；策略拒绝**不**重试                                                         |
| `failure.max_rate`                                   | number 0..1                                         | 否                          | `0.1`          | 1                  | 失败率阈值（§8.3）                                                                 |
| `failure.policy_stop_streak`                         | int                                                 | 否                          | `3`            | 1                  | 按块顺序连续策略拒绝 N 块即停                                                      |
| `budget`                                             | map                                                 | **是**                      | —              | 1                  | 见下                                                                               |
| `fake.script`                                        | path                                                | `adapter: fake` 时是        | —              | 1                  | 候选脚本（§6.5）                                                                   |
| `fake.judge_script`                                  | path                                                | 否                          | 无（全判支持） | 1                  | 判定脚本（§5.4）                                                                   |

`budget`（**四项缺一即拒绝**，`E_CONFIG_HALF`；`timezone`、`unit` 有缺省）：

| 键                 | 类型                     | 缺省     | 校验                                                                                                     |
| ------------------ | ------------------------ | -------- | -------------------------------------------------------------------------------------------------------- |
| `call_max_tokens`  | int ≥ 1                  | 必填     | 单次调用「输入上界 + 最大输出」上限                                                                      |
| `build_max_tokens` | int ≥ `call_max_tokens`  | 必填     | 单次构建总量上限                                                                                         |
| `daily_max_tokens` | int ≥ `build_max_tokens` | 必填     | 项目级每日上限                                                                                           |
| `max_concurrency`  | int 1..64                | 必填     | 并发在途调用上限                                                                                         |
| `timezone`         | IANA 时区名              | `UTC`    | 日界线：该时区 00:00（见 §7.5）                                                                          |
| `unit`             | `tokens`                 | `tokens` | 只支持 tokens；费用估算用 `price_per_mtok`（可选 `{input: number, output: number}`，仅打印，不参与限额） |

**无法给出可执行上界的适配器不得宣称支持硬预算**：适配器在注册时声明 `bound: 'enforced' | 'none'`；`none` 的适配器 `claims_hard_budget=false`，BudgetGate 对其只允许 `corpus: fixture`（实验用途），真语料 → `E_ADAPTER_NO_BOUND`。

### 1.7 跨字段规则（拒绝启动 / 拒绝构建）

| #   | 条件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 结果                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| X1  | **脚本与标记同走受限打开端口**：标记与 `fake.script` / `fake.judge_script` 都由 SourceReader 同级的 `openUnderRoot(root, rel)`（§3.3 同一算法：逐级 lstat、拒链接、读一次、身份复核）从已验证的 fixture root 下读取，校验与解析绑定同一份字节；叶子或父目录是外链 → `E_FIXTURE_CONDITION` 且外部对象未被读取（T0.3 含此二例）。`corpus: fixture` 且（`adapter != fake`；或任一 `sources.root` 下缺文件 `.kw-fixture`（内容恰为 `synthetic\n`）；或 root 不在工具仓库树内；或 `fake.script` / `fake.judge_script` 不位于**某个已通过标记检查的 fixture root 之内**） | 退出码 3，`E_FIXTURE_CONDITION`（夹具资格同时覆盖语料与脚本，脚本不得来自仓库外或真语料目录）                            |
| X2  | **第 1 块无条件拒绝 `corpus: real`**（含缺省值），**即使提供了完整的 fake 审批**也拒绝                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 退出码 3，`E_CORPUS_REAL_UNAVAILABLE`（真语料从第 2 块起经真适配器 + 审批；第 1 块唯一可运行形态是 `fixture` + `fake`）  |
| X3  | （第 2 块起生效）`corpus: real` 且 `egress.approvals` 中没有覆盖 `(purpose=extract,verify)`、所用适配器/端点/账号、全部 `allow_categories` 的有效审批                                                                                                                                                                                                                                                                                                                                                                                                               | 退出码 3，`E_APPROVAL_MISSING`；第 1 块里该检查对 `fixture` 不适用，但 `ApprovalGate` 的判定函数与负例在 1a 就实现并测试 |
| X4  | `claude-cli` 且 `corpus: real`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 退出码 3，`E_ADAPTER_EXPERIMENTAL`（第 2 块给出放行条件前不可用）                                                        |
| X5  | `storage.backend != local`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 第 1 块退出码 3，`E_BACKEND_UNAVAILABLE`（形状先校验，缺项则退出码 2）                                                   |
| X6  | `egress.allow_categories` 含某类别但无任何 `sources.category` 对应；或某源 `category` 不在 `allow_categories`（该源**不会被读取**，仅在 `kw status` 里提示 `source_not_allowed`，不是错误）                                                                                                                                                                                                                                                                                                                                                                         | 前者退出码 2                                                                                                             |
| X7  | `model.params.max_output_tokens > budget.call_max_tokens`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 退出码 2                                                                                                                 |
| X8  | `storage.local.root` 位于某个 `sources.root` 内或反之                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 退出码 2（同 PathGuard 4）                                                                                               |

**「一半配置」的逐对枚举**（均退出码 2，`E_CONFIG_HALF`，错误消息列出缺失的键路径，不列值）：

1. `model.budget` 四项缺任一（含整块缺失）。
2. `adapter` 为 `gateway`/`claude-api` 缺 `endpoint_env` / `api_key_env` / `models.*` 任一。
3. `adapter: fake` 缺 `fake.script`。
4. `sources[]` 有 `csv.*` 但 `format` 不是 csv（反向亦然）；`format: csv` 且 `csv.header=false` 却给了字符串型 `key_column`。
5. `storage.backend: ssh` 缺 `host` 或 `dir` 或 `approval_id`；`cloudflare` 缺 `account_id_env` / `bucket` / `worker_name` / `token_env` / `approval_id` 任一。
6. `Approval` 缺任一必填字段。
7. `egress.scan.entropy.enabled=true` 缺 `min_len` 或 `bits_per_char`（给了子表就必须给全）。
8. `eval` 出现但缺 `questions` 或 `thresholds` 任一。
9. `serve.remote` 出现但缺 `token_env` 或 `project_scope`。
10. `scope.kind=fixed` 缺 `value`；`path_segment` 缺 `index`。

### 1.8 `storage`

| 键                                                                                   | 类型                             | 必填                             | 缺省               | 块                                           |
| ------------------------------------------------------------------------------------ | -------------------------------- | -------------------------------- | ------------------ | -------------------------------------------- |
| `backend`                                                                            | `local` \| `ssh` \| `cloudflare` | 否                               | `local`            | 1（仅 local）                                |
| `local.root`                                                                         | path                             | 否                               | `<data_dir>/store` | 1                                            |
| `local.keep_releases`                                                                | int ≥ 1                          | 否                               | `5`                | 1（保留策略定义，第 1 块**不删除任何版本**） |
| `ssh.host` / `ssh.dir` / `ssh.approval_id`                                           | str                              | `backend: ssh` 时全部必填        | —                  | 6                                            |
| `cloudflare.account_id_env` / `bucket` / `worker_name` / `token_env` / `approval_id` | str                              | `backend: cloudflare` 时全部必填 | —                  | 6                                            |

`approval_id` 必须指向一条 `purpose: storage` 的审批。非本地后端**在没有该审批时不得被调用**（`ApprovalGate` 在 Publisher 前核一次）。

### 1.9 `serve`（第 3、6 块消费，第 1 块只校验形状）

`serve.skill: bool`（缺省 `true`）；`serve.mcp.stdio: bool`（缺省 `true`）；`serve.remote`（缺省无）`{token_env: str, project_scope: str}`；令牌值**只**从环境变量读。

### 1.10 `eval`（第 4 块消费；第 1 块的冻结合成题集走 §13.4 / ROADMAP 1b，不经此段）

`eval.questions: path`、`eval.baseline: grep`（缺省 `grep`）、`eval.thresholds`：`{answer_rate_min: number, wrong_current_max: 0, should_refuse_answered_max: 1, conflict_missed_max: 1, citation_support_min: number}`，所有门槛必填；`wrong_current_max` 只能为 `0`。

---

## 2. 数据产物清单

根：`D = paths.data_dir`（缺省 `~/.kw/<project>`），`S = storage.local.root`（缺省 `D/store`）。**所有产物位置都由 PathGuard（§1.3）约束**；写入前先校验，失败即停。

| 产物                       | 位置                                                                    | 内容                                                                           | 敏感度           | 去向 / 生命周期                                                                                               |
| -------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------- |
| 配置                       | `D/kw.yaml`（`kw init` 缺省）或 `--config`                              | 配置，仅环境变量名                                                             | 低               | 用户保管；不入工具仓库                                                                                        |
| 快照（冻结）               | `D/staged/<snapshot_id>/files/…` + `MANIFEST.json`                      | 脱敏后的语料副本、清单                                                         | **高**（语料）   | 构建后保留；`kw` 不自动同步；删除由使用者决定；封存后 mode `0400`/`0500`                                      |
| 快照脱敏映射（可选，私有） | `D/staged/<snapshot_id>/private/redaction-map.json`                     | 脱敏前位置映射                                                                 | **高**           | **永不进入 releases，永不被 Renderer 读取**；默认不生成（`scan.keep_map: false`，第 1 块不实现生成）          |
| 临时文件                   | `D/tmp/<build_id>/`                                                     | 复制 / 渲染中间物                                                              | 高               | 构建结束（成功或失败）清理；崩溃残留由下次启动清理（`kw status` 报残留数）                                    |
| 抽取缓存                   | `D/cache/extract/`                                                      | 候选缓存（第 2 块）                                                            | 高               | 第 1 块不创建；定义：只复用候选，证据每次按当前快照重绑                                                       |
| 构建日志                   | `D/logs/build-<build_id>.jsonl`                                         | 事件：阶段、计数、错误 `code`、块 id                                           | 中               | **不存原值、不存原始请求体、不存引文**；只存 id、计数、`code`、长度；保留 30 天（`kw status` 提示，不自动删） |
| 错误日志                   | 同上（`level: error`）                                                  | 同上                                                                           | 中               | 同上；异常消息经脱敏器过滤；**禁止**把请求 / 响应体写入                                                       |
| 用量账本                   | `D/ledger/usage.jsonl` + `D/ledger/ledger.lock`                         | 预留与结算（§7.4）                                                             | 低               | 追加式、项目级、跨构建与进程共享；永不截断                                                                    |
| 状态                       | `D/state/`                                                              | 代际分配器 `generation.json`、修订分配器 `revisions.json`、构建锁 `build.lock` | 低               | 永久                                                                                                          |
| 产物（发布）               | `S/releases/<release_id>/…`、`S/current`、`S/journal.jsonl`、`S/.lock`  | wiki 页面、`RELEASE.json`、`facts.json`、`contrib.json`                        | **高**（含引文） | 读者可读；备份 / 同步由使用者显式决定                                                                         |
| 导出                       | `kw export`（第 4+ 块）目标，**须单独授权**（`purpose: export` 的审批） | 页面包                                                                         | 高               | 第 1 块不实现；`export` 命令存在即返回 `E_REFUSED`（保留命令名）                                              |
| 题集与评测结果             | 项目自带；评测输出写 `D/eval/`                                          | 题集（冻结）、分数                                                             | 中               | 第 1 块仅合成题集（§13.4 / ROADMAP 1b）                                                                       |

禁止输出通道（任何一个出现合成敏感标记即视为违规，测试逐个扫）：工具仓库树、stdout / stderr（除非显式 `--print-page`）、日志、临时目录残留、未授权的网络出站（第 1 块进程级断网断言：测试里把 `net`/`http`/`https`/`dns`/`child_process` 打桩为抛错）。

`snapshot_id = "g" + generation(8 位零填充) + "-" + manifest_sha256[0:8]`；`release_id = snapshot_id + ".r" + revision(3 位零填充)`，首次构建修订号为 `000`（`g00000007-ab12cd34.r000`）。

---

## 3. SourceReader（授权打开与冻结）

### 3.1 职责与边界

SourceReader 只做：枚举 → 授权 → 安全打开 → 读一次 → 扫描脱敏 → 写冻结目录 → 封存清单。**不切块、不解析语义、不联网。** 依赖窄端口 `FsPort`（§14），所有文件系统动作经它，测试用 `RecordingFs` 记录每一次 `open/readdir/lstat` 以断言「未被打开」。

### 3.2 白名单匹配规则

一个文件 `f` 被授权，当且仅当存在源 `s` 满足**全部**：

1. **类别**：`s.category ∈ egress.allow_categories`；
2. **根**：`rel = f` 相对 `s.root` 的路径，**按路径组件**拆分后，`f` 的前 `n` 个组件等于 `s.root` 的全部组件（逐组件字符串全等；`/docs` 不匹配 `/docs-private`；不含 `.`、`..`、空组件；`rel` 非空）；
3. **glob**：`rel` 的组件序列匹配 `s.include` 中至少一项，且不匹配任何 `s.exclude`；
4. **常规文件**：`lstat` 为 regular file（不是目录、符号链接、FIFO、socket、设备）；`nlink` 不做要求（硬链接不在防御范围，见 §3.6）；
5. **大小**：`size ≤ s.max_file_bytes`（否则进 `skipped: file_too_large`）。

glob 语法（组件级，**不做字符串级匹配**）：组件内 `*` 匹配 0..n 个非 `/` 字符，`?` 匹配 1 个字符，`[...]` 字符类；独立组件 `**` 匹配 0..n 个整组件；**以 `.` 开头的组件只被显式以 `.` 开头的 glob 组件匹配**（`*` 不匹配点文件）；glob 不得含 `..`、绝对路径、空组件、`\`（拒绝配置）；匹配区分大小写（在大小写不敏感文件系统上，枚举到的名字即比较对象，不另行折叠）。多个源命中同一文件 → 配置错误 `E_SOURCE_OVERLAP`（拒绝启动；不按先后偷偷取一个）。

### 3.3 安全打开算法（`openAuthorized`）

Node 无 `openat`，故**不能**提供内核级「相对目录 fd」遍历。契约承诺的是：**逐级校验 + 打开后身份核对 + 读前拒绝**，并明确残余窗口（§3.6）。算法对每个候选文件 `f`（`s.root` 已在配置加载时 `realpath` 一次并记 `rootIdentity={dev,ino}`，此后**不再对子路径做 `realpath` 授权判断**）：

```
openAuthorized(s, relComponents[0..n-1]):
  cur = s.root; ids = [lstat(cur) as dir]            // 根必须是目录且 identity == rootIdentity
  for i in 0..n-2:                                    // 逐级目录
      cur = join(cur, comp[i])
      st = fs.lstat(cur)                              // lstat 不跟随
      if st.isSymbolicLink() -> throw E_SYMLINK
      if !st.isDirectory()  -> throw E_NOT_DIR
      ids.push(identity(st))
      // 打开目录句柄仅用于 readdir；用 O_DIRECTORY|O_NOFOLLOW
  leaf = join(cur, comp[n-1]); st = fs.lstat(leaf)
  if st.isSymbolicLink() -> E_SYMLINK; if !st.isFile() -> E_NOT_REGULAR   // FIFO 等绝不 open（open FIFO 会阻塞）
  fd = fs.open(leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)                  // 最后一级拒链接
  fst = fs.fstat(fd)
  require identity(fst) == identity(st) and fst.isFile() and fst.size == st.size  else close(fd) && E_RACE
  // 读前复核祖先：每一级重新 lstat，identity 必须等于 ids[i]，否则 close(fd)，**不读一个字节**，E_RACE
  read all bytes from fd (<= max_file_bytes+1; 超出 -> E_TOO_LARGE)
  // 读后再复核：fstat(fd).size/mtimeNs 不变，祖先 identity 不变，否则丢弃已读字节 -> E_RACE
  close(fd); return bytes
```

要点：

- **枚举只在授权根内进行**：`readdir` 只对「已通过逐级校验的根内目录」调用；不对根外任何目录 `readdir`/`open`。枚举结果先做 §3.2 的 2、3 条的**纯字符串（组件）**过滤，**通过过滤后才** `lstat`/`open`。因此「前缀相似目录」（`docs-private`）与 glob 外文件**从不被 `lstat` 以外的任何调用触及**（`lstat` 也只对已通过组件过滤者执行；被过滤者连 `lstat` 都没有）。
- **符号链接换父目录**：若在逐级 `lstat` 之前被换 → 该级 `E_SYMLINK`，其后一切动作都不发生（外部文件**未被 open**，测试可断言）。若换在「最后一次祖先 lstat」与 `open` 之间 → `open` 会发生（Node 的固有限制），但读前复核**在观察到身份变化时**必拒：此时**零字节被读入**，文件进 `E_RACE`，快照失败。**承诺的精确含义是「检测到身份变化则读前失败」**；若换入的父目录在复核前又被恢复，窗口内读入与否不被保证（属 §3.6 不防范围，T1.3 只证明替换持续到复核时的情形）。目录枚举经 `FsPort.opendir(path) → DirHandle`（§14.1；**端口没有按路径的 `readdir`**）：`opendir` 以 `O_DIRECTORY|O_NOFOLLOW` 语义打开，`DirHandle.identity` 供调用方与先前 `lstat` 的身份核对，`DirHandle.readdir()` 在该句柄上枚举并返回 `{name, kind}`（`kind` 为枚举当时报告的类型，不跟随链接）；Node 实现无句柄级枚举，故 `readdir` 前后各对路径 `lstat` 一次并与句柄身份比对，不一致 → `E_RACE`（句柄在任何失败路径上都必须关闭）（用例 1.3 断言「零读取 + 构建失败」，**不**声称此窗口内「未 open」）。
- 平台可提供原生辅助（Linux `openat2(RESOLVE_NO_SYMLINKS)`）收窄窗口，属后续增强，不改变本契约的可测承诺。
- 每个文件**读且仅读一次**：所得字节同时用于扫描、写冻结文件、计算摘要；**禁止**扫描后再次从源路径读取。

### 3.4 扫描、脱敏与冻结

对读到的字节 `B`（`B_sha = sha256(B)` 记入 manifest 的 `source_sha256`，**仅存私有清单，不进 releases**）：

1. **解码**：必须是合法 UTF-8（非法 → `file_invalid_utf8`，该文件拒收）。
2. **扫描**（内置 + 自定义规则）。**结构化文件的扫描对象包括字段值、JSON 成员名、CSV 表头名，**以及文件逻辑路径（文件名会进入清单与出处，命中 → 文件拒收 `path_sensitive`）；模型派生文本（候选的 `statement` / `value` / `scope` / `entity_key` / `attribute`，含 fake 脚本给出的）在**签发前**用同一扫描器检查，命中 → 候选拒收 `derived_text_sensitive`（语义支持不是敏感信息检查）；发布元数据白名单：只允许 manifest 中的逻辑路径、摘要、区间、权威、作用域，其余不发布**（它们会进入块文本与定位，不只是值）：成员名 / 表头名命中扫描规则 → 整个文件拒收（`structure_name_sensitive`），不做改名脱敏（改名会破坏键语义）。扫描器抛错或规则未能加载 → **整个快照失败**（`E_SCAN_FAILED`，退出码 6）。`on_hit=block` → 该文件拒收（`scan_blocked`）。
3. **脱敏**：
   - Markdown / text：命中区间替换为 `[REDACTED:<rule_id>]`；**多行命中**（如 PEM 块）替换为同样行数的占位行（每行一个 `[REDACTED:<rule_id>]`，换行符保留原样），以保持后续行相对结构；**不承诺原文件行号不变**（占位行只是尽力保持块内行数）。
   - JSON / CSV：**按字段**：先严格解析（§4.2–4.3，失败则文件拒收），对每个字段的**解码值**跑扫描；命中则整个字段值替换为占位文本，并按该格式**重新编码这一个字段**（JSON：字符串转义；CSV：必要时加引号并把 `"` 翻倍）后拼回原字节流的该字段原始区间；其余字节**原样不动**。重新解析脱敏产物必须得到相同的结构（记录数、列数、键集合）——否则整个文件拒收（`redaction_broke_structure`）。**禁止**对结构化文件做整文件正则改写。
   - 结果 `R`（冻结产物）。`frozen_sha256 = sha256(R)`。**之后所有字节区间、证据摘要都针对 `R`。**
4. **写入**：先写 `D/staged/<snapshot_id>.partial/`（每个文件 `O_CREAT|O_EXCL`，mode 0600），逐个 `fsync`；全部写完且清单生成后：写 `MANIFEST.json`，`fsync`；**在重命名之前**把文件改只读（0400）、目录改 0500（`.partial` 内完成权限设置，`fsync` 目录）；最后将目录**重命名**为 `D/staged/<snapshot_id>/` 并 `fsync` 父目录。**封存 = 该目录重命名完成**——最终名出现即意味着内容与权限都已就绪（不存在「已封存但权限未封」的中间态）。目录根只允许 `MANIFEST.json`、`files/`、`private/` 三项；`private/source-hashes.json` 的 sha256 记入 `MANIFEST.json` 的 `private_sha256` 字段并随 `verifySnapshot` 复核。重命名之前的任何失败（含同步中断、崩溃）留下 `*.partial/`：**没有 `MANIFEST.json` 位于最终名下，即「未封存」**，任何后续阶段拒绝使用（`E_SNAPSHOT_UNSEALED`）；`*.partial/` 由下次启动清理。
5. **代际**：`snapshot_id` 的 `generation` 在**创建 `.partial` 之前**由 `GenerationAllocator` 分配（§11.2）；分配了但快照失败 → 该代际号作废（允许出现空洞，不回收）。

### 3.5 manifest 格式（`MANIFEST.json`，规范 JSON）

```json
{
  "kw_contract": 1,
  "snapshot_id": "g00000007-ab12cd34",
  "generation": 7,
  "created_at": "2026-12-10T08:00:00Z",
  "project": "demo",
  "corpus": "fixture",
  "sources": [
    {
      "id": "docs",
      "category": "docs",
      "authority": 50,
      "format": "markdown",
      "scope_rule": { "kind": "none" }
    }
  ],
  "files": [
    {
      "path": "docs/a.md",
      "source_id": "docs",
      "frozen_sha256": "…",
      "bytes": 1234,
      "format": "markdown",
      "authority": 50,
      "scope": "*",
      "redactions": [{ "rule": "aws_key", "count": 1 }]
    }
  ],
  "private_sha256": "<private/source-hashes.json 的 sha256>",
  "skipped": [{ "path": "docs/big.md", "reason": "file_too_large" }],
  "rejected": [{ "path": "docs/bad.json", "reason": "json_duplicate_member" }],
  "manifest_sha256": "<sha256 of the canonical JSON of this object with snapshot_id and manifest_sha256 both omitted>"
}
```

- `files` 按 `path`（UTF-8 字节序）排序；`path` 为相对**逻辑根名**（`<source_id>/<rel>`）的 POSIX 路径。**不存源绝对路径、不存 `source_sha256`**（后者只在私有 `D/staged/<id>/private/source-hashes.json`，不进 releases，用于改名检测，§8.4）。
- **解析参数绑定（修订新增，1b 实现；1a 清单尚无此字段）**：`sources[]` 每项增加 `parse` 对象，记录该源在**封存时**生效的结构化解析参数，仅含适用于该源 `format` 的键：csv 源 `{delimiter, header, key_column?, duplicate_key}`，json 源 `{records_pointer, key_pointer?, duplicate_key}`（键名与 §1.4 一致；缺省值按解析后的实际值写入，不写「缺省」占位）；markdown / text 源不带 `parse`。`parse` 属 `sources[]` 内容，随 `manifest_sha256` 一起被覆盖。**Chunker、EvidenceVerifier 与 `--rebuild` 的结构化解析一律只读清单里的 `parse`，不读当前配置**——三处共用**单一具名 helper `parseParamsOf(manifest, sourceId)`**（`src/source/parse-params.ts`，变异锚点 M-REBUILD-PARSE 只落在这一个函数；调用方不得自行读配置里的同名参数）——因此「同一封存快照 + 同一字节」得到的 `record_index` / 实体键 / 定位恒定，不随配置漂移（§12.2）。这是对 `Manifest` 的只增不改（1a 的 `verifySnapshot` 对 `sources[]` 没有逐项形状检查，故无「放宽」可言；1b 在 `verifySnapshot` 里**新增** `sources[].parse` 的形状校验：存在时必须与该源 `format` 匹配、键集合恰好等于上述集合、类型正确，否则 `E_SNAPSHOT_MISMATCH`；**缺失**由下条 helper 在读取处拒绝，不在 `verifySnapshot` 里拒——1a 产物仍可被核对与只读使用）；缺 `parse` 的 json / csv 源（1a 产物）在 `--rebuild` 时拒绝 `E_SNAPSHOT_MISMATCH`。
- `snapshot_id` 中的 8 位 = `manifest_sha256[0:8]`，故 `manifest_sha256` 必须先于 `snapshot_id` 计算：**计算时 `snapshot_id` 字段置为 `"g<generation>-"`+占位**，最终 id 回填并**不**参与 `manifest_sha256`（`manifest_sha256` 覆盖除 `snapshot_id` 与自身外的全部字段）。
- **恰好核对**（`verifySnapshot(dir)`，在 Chunker 入口、Verifier 入口、Publisher 入口**各调一次**，Publisher 在存放端对 `releases/` 内的产物清单做同构核对）：目录内文件集合 == `files[].path` 集合（多一个、少一个都拒：`E_SNAPSHOT_EXTRA_FILE` / `E_SNAPSHOT_MISSING_FILE`）；每个文件 `sha256 == frozen_sha256`、`bytes` 相等；`manifest_sha256` 复算相等；目录内除 `MANIFEST.json`、`private/` 外不得有符号链接或非常规文件。任何不符 → `E_SNAPSHOT_MISMATCH`（退出码 6），**不降级、不自动修复**。
- **核对与使用绑定到同一份字节**：「入口各调一次」只能发现两阶段之间的持久篡改，不能证明「核对后另一次打开」读到同一份字节。因此 `SealedSnapshot` 只暴露 `readVerified(path): Promise<Uint8Array>`——**读取时**计算摘要并与清单比对，返回的缓冲区即是供解析 / 切块 / 签发使用的唯一字节来源（消费者不得自行 `open` 冻结文件）；缓冲区在流水线内以不可变视图传递。`verifySnapshot` 保留为封存后与各入口的整体核对。

- **信任边界**：清单对自身复算只证明内部自洽，**不防同权限进程把文件与清单一起重写**（写入 §3.6 不防范围）；跨阶段防护靠 (a) `snapshot_id` 内嵌 `manifest_sha256[0:8]` 与请求 id / 目录名 / 清单字段 / 代际逐项核对，(b) 发布时 journal 的 `done` 行绑定完整 `release_sha256`（§11.4），(c) `private/` 与任何额外目录或文件都落入 exact-set 规则（只允许 `private/source-hashes.json` 一个文件，空的额外目录也拒）。负例：`private/` 多文件、空额外目录、清单与内容一起替换（后者**只断言被 id 前缀 / 代际核对发现，不宣称防住同权限攻击者**）。

### 3.6 防御范围（必须写进用户文档与 `kw status --explain`）

防御：配置错误、白名单外文件被误收（含前缀相似目录、点文件、符号链接、特殊文件）、读到途中源文件被改（用 identity 与读前后复核检测）、扫描后字节被换（冻结目录整体核对）、封存后多文件 / 少文件 / 改文件。

**不防**：(a) 有权修改源目录树的**本机进程**在 §3.3 所述窗口内的恶意竞态（只保证「**读前复核观察到身份变化时**零字节读入并失败」，不保证「未 open」；复核前又被换回的瞬时竞态不在承诺内）；(b) **硬链接**（白名单内文件与白名单外文件互为硬链接，则读到的就是同一 inode，不检测）；(c) root 用户 / 内核级攻击；(d) 扫描器的漏报（扫描不替代审批）。

---

## 4. 切块与证据定位

输入只读 `D/staged/<snapshot_id>/files/**`（先 `verifySnapshot`）。所有解析器都是**自写的严格解析器，保留字节区间**，**禁止**用 `JSON.parse` / 通用 CSV 库作为证据定位来源（它们丢区间、吞重复成员）。解析器必须对全部输入**要么给出唯一解析，要么拒绝**，不得「尽力而为」。

### 4.1 通用类型

```ts
type Span = { start: number; end: number }; // 冻结文件字节区间，半开，UTF-8
type Chunk = {
  chunk_id: string; // sha256(snapshot_id + "\0" + file(逻辑路径) + "\0" + file_sha256 + "\0" + canonical(chunk_locator))[0:32]；含逻辑路径，故两个相同内容的文件各有各的块 id、各自的权威
  source_block_id: string; // 跨构建稳定：sha256(logical_path + "\0" + stable_key)[0:32]，见 §8.4
  file: string; // manifest 中的 path
  file_sha256: string;
  format: 'markdown' | 'text' | 'json' | 'csv';
  span: Span; // 块在冻结文件中的区间
  text: string; // 送给模型 / 判定器的块文本（结构化块为带表头上下文的规范呈现，见下）
  context: { headings?: string[]; header?: string[]; record_key?: string };
  partial?: boolean; // 单记录超长被按字段拆分
  fields?: FieldRef[]; // 结构化块包含的字段成员集合；候选字段不在其中 → bad_field（partial 块跨块字段必拒）
};
```

### 4.2 Markdown / text

- `text` 格式：整个文件视为一个无标题的 Markdown 文档。
- 标题识别：**仅 ATX 标题**（行首 0–3 个空格 + 1–6 个 `#` + 空格或行尾）；围栏代码块（``` 或 ~~~，同符号、长度 ≥ 开启围栏才闭合；未闭合则到文件末尾）内的 `#` 不是标题；Setext 标题**不识别**（按正文）；front matter 不特殊处理（按正文）。
- 块 = 一个标题（含）到下一个同级或更高级标题（不含）之间的内容，**子标题各自成块**（父块只含到第一个子标题前）；第一个标题前的内容为「前言块」（headings=[]）。`context.headings` = 祖先标题文本路径。
- **超长再切**（> 6000 字）：先按**空行分隔的段落**贪心打包（每个子块 ≤ 6000 字）；单个段落仍 > 6000 字则按行贪心；单行仍超长则在 code point 边界硬切（不切代理对；因 UTF-8 解码后是标量值，天然不切坏）。子块 `stable_key = headings路径 + "#" + 子块序号`。围栏代码块优先整体保留，超长才按行拆。
- **证据定位**：`{kind:'md', start, end}`，字节半开区间，为**引文在冻结文件中的区间**；`chunk.span` ⊇ 该区间（引文不得跨块）。

### 4.3 JSON

严格解析（RFC 8259 子集，自写）：

- 拒绝：重复成员名（按**解码后**的码元序列比较，`"a"` 与 `"a"` 视为重复 → `json_duplicate_member`）；注释、尾逗号、单引号、`NaN/Infinity`、前导零数字、控制字符未转义、孤立代理项 `\ud800`（`json_lone_surrogate`）、深度 > 64、根后有多余非空白内容；文件开头 BOM 允许（计入偏移）；数字不转换，保留原始文本。
- 记录划分：`records_pointer` 指向数组 → 每个元素一条记录；`""` 且根为数组同理；根为对象且未配置 → 整体为**单条记录**。记录元素必须是对象，否则 `json_record_not_object`（文件拒收）。
- **字段路径** = **RFC 6901 JSON Pointer**（相对记录根），指向**标量叶子**（string/number/boolean/null）；`null` 与空字符串不可作证据。数组元素用下标。
- **展示键** = `key_pointer` 的解码值（可被脱敏，不承担唯一性）。**记录唯一身份 = `record_index`（记录数组内 0 起序号）**。
- **证据定位**：`{kind:'json', record_index, pointer, value_span:{start,end}, dec:{start,end}}`。`value_span` = 该标量**原始 token**（含引号）的字节区间；`dec` = 引文在**解码值**中的 code point 半开区间；number/boolean 的解码值 = 原始文本。
- **块** = 若干相邻记录打包，每块 ≤ 6000 字（按 `text` 字数），`text` = 每条记录的规范呈现：`#<record_index> <key?>\n  <pointer>: <decoded value>` 每字段一行（字符串值内换行转义为 `\n` 字面量，仅用于呈现；**证据匹配用解码值而非呈现文本**）。单条记录 > 6000 字：按顶层字段分组拆成多个 `partial` 块，每块带记录定位 + 表头上下文，`stable_key = record 身份 + "#p" + 序号`。

### 4.4 CSV

严格解析（RFC 4180 子集，自写）：

- 编码 UTF-8（BOM 允许，计入偏移）；分隔符 `csv.delimiter`；行终止 `CRLF` 或 `LF`（**同一文件内混用 → 拒绝** `csv_mixed_eol`；裸 `CR` → 拒绝）；字段可用 `"` 引起，引号内可含分隔符、换行（**跨行字段合法**）、`""` 表示一个 `"`；**未加引号的字段中出现 `"` → 拒绝**；引号闭合后下一个字符必须是分隔符或行终止符；文件末尾缺行终止符允许；空文件 / 只有表头 → 无记录（不是错误）。
- 表头（`csv.header=true`，缺省）：第一行；**列名重复（逐字节全等）→ 拒绝** `csv_duplicate_header`；空列名拒绝；数据行字段数 ≠ 表头字段数 → 拒绝 `csv_ragged_row`。`csv.header=false`：列只用 0 起序号，第一行字段数定列数。
- **字段路径** = **列序号**（0 起）；展示用列名仅作上下文。**表头行字段不可作为证据命中**：`value_span` 只存在于数据记录字段。
- **记录身份 = `record_index`**（数据行 0 起序号，**不是文本行号**，跨行字段使行号失效）。
- **证据定位**：`{kind:'csv', record_index, column, value_span:{start,end}, dec:{start,end}}`；`value_span` 为字段**原始区间**（引号字段含两侧引号与翻倍的 `""`）；`dec` 为解码值内 code point 区间。
- 块：与 JSON 同样按记录打包，呈现为 `#<record_index> <key?>\n  <colname>[<col>]: <value>`；单条超长按列分组拆分。

### 4.5 重复业务键与键碰撞规则

- **展示键重复**（同一文件内两条记录 `key_pointer`/`key_column` 解码值相等，**按脱敏后的值比较**）：
  - `duplicate_key: reject`（缺省）→ **整个文件拒收**，`rejected: duplicate_business_key`，计入失败阈值；不出任何事实。
  - `duplicate_key: disambiguate` → 两条记录保留；其**实体键**取 `d:<file_id>:<规范化展示键>#<record_index>`（后缀由代码加，非模型）。
- **脱敏造成的键碰撞**：展示键的解码值含脱敏占位 `[REDACTED:` 时，实体键一律取 `r:<file_id>:#<record_index>`（不论 duplicate_key 设置），展示给读者的键文本为占位，**不得**依展示键反查记录。
- **实体键命名空间**（内部身份，防止与普通业务键相撞）：普通键 = `k:<规范化键>`（**跨文件共享**，这是跨文件合并同一实体的设计意图）；`d:` / `r:` 前缀的键**仅限所属文件**（`file_id = sha256(逻辑路径) 全 64 位 hex`），由代码生成，模型给出的键若以 `d:` / `r:` 开头 → 拒收 `reserved_key_prefix`。脱敏使原键丢失后，代码不尝试恢复等价关系（`r:` 键不会与任何其他键合并）。
- 无展示键配置：实体键由候选给出（经 `key.pattern` / `normalize`），记录身份仍由定位保证。
- **不变量 U1（恰好一处）**：任一被签发的证据，其 `locator` 在**冻结文件**中定位到**恰好一个**字段值（结构化）或**恰好一个**字节区间（md），且重解析该文件、按 locator 取回的解码值子串 == 引文。违反 → 不签发。

### 4.6 候选的定位声明（模型 → 代码）

候选只带 `chunk_id` 与（结构化）`field`：JSON 为 JSON Pointer、CSV 为列序号，**不带字节区间**；字节区间一律由代码在块内搜索后绑定（§5.2）。模型声明的区间（若有）被忽略并计数 `model_declared_span_ignored`。

---

## 5. EvidenceVerifier

### 5.1 输入输出

```ts
type FieldRef =
  // 结构化定位联合类型（md/text 不用）
  | { kind: 'json'; record_index: number; pointer: string }
  | { kind: 'csv'; record_index: number; column: number };
type Candidate = {
  chunk_id: string;
  field?: FieldRef; // 结构化必填（缺失 → bad_field）；与块的 format 必须同种
  quote: string; // 原文引文，逐字
  statement_type: 'status' | 'decision' | 'reason' | 'pitfall' | 'location';
  entity_type: string;
  entity_key: string; // 实体键候选，经 key.pattern / normalize
  attribute: string; // 必须 ∈ entity_types[type].attributes
  value: string; // 事实值（短文本）
  statement: string; // 一句陈述（供语义校验与渲染）
  scope?: string; // 缺省取源的 scope 规则
  effective_claimed?: boolean; // 候选声称引文明确表达该值已生效（由判定器 `effective` 字段核实）
  effective_date?: string; // YYYY-MM-DD
  supersedes?: { target_value: string; quote: string; field?: FieldRef }; // 取代引文可在同一块的另一字段，须自带 field；否则默认与主引文同域
};
```

### 5.2 逐字校验算法（确定性，`bindEvidence(candidate, chunk)`）

1. `chunk_id` 必须是**当前快照**中存在的块，否则拒收 `unknown_chunk`。
2. 取搜索域 `D`：
   - md/text：该块 `span` 内的冻结文件字节 → 解码字符串（块文本）；
   - json/csv：`field`（含 `record_index`）指定字段的**解码值**。`field` 缺失、种类与块不符、指向非标量 / 不存在字段 / 表头 / 不在该块包含的记录内 → 拒收 `bad_field`。
3. `quote` 长度（code point）必须 ∈ [`min_quote_chars`（缺省 4，写死为契约常量并版本化），**1000**]，且不得全是空白，否则拒收 `quote_length`。
4. 在 `D` 中**逐字**（code point 序列全等；**不做 Unicode 规范化、不折叠空白、不转换换行**）搜索 `quote` 的所有出现位置：0 次 → `quote_not_found`；**≥ 2 次 → `quote_ambiguous`（不猜，丢弃计数）**；恰 1 次 → 得到解码区间 `dec`。
5. md/text：把 `dec` 映射回**字节区间** `{start,end}`（经 UTF-8 编码长度累加；映射必须双向校验：取回字节区间解码 == quote）；json/csv：`value_span` 取自解析器保留的字段原始区间。**若引文出现在表头或键名而非值中，因搜索域是值，天然不命中**。
6. 对 `supersedes.quote` 做同样处理（域同一块 / 同一字段；若指向其他字段则必须带自己的 `field`，否则拒收 `supersede_locator`）；失败 → **只丢弃取代边**（主声明不受影响），计数 `supersede_edge_rejected`。
7. 校验 `entity_type ∈ project.entity_types`、`attribute` 枚举、`entity_key` 通过 `key.pattern`、`statement_type ∈ egress.statement_types`、`effective_date` 合法（缺省可无）；`value` 与 `statement` 长度 ≤ 400 字；失败 → 拒收对应 `code`。
8. 通过 → 产生 `BoundEvidence`（§5.3）。**模型输出里的路径、哈希、区间一律丢弃**，由代码重算。

每个拒收返回 `{status:'rejected', code, chunk_id}` 并计数；`code` 集合是封闭枚举（测试逐个覆盖）。**校验通过后不重读同一对象**（`BoundEvidence` 内嵌已取得的值，Merger 与 Renderer 只用它）。

### 5.3 证据身份

```ts
type EvidenceRef = {
  snapshot_id: string;
  file: string; // manifest path
  file_sha256: string; // 冻结文件摘要
  chunk_id: string;
  source_block_id: string;
  locator:
    | { kind: 'md'; start: number; end: number }
    | { kind: 'json'; record_index: number; pointer: string; value_span: Span; dec: Span }
    | { kind: 'csv'; record_index: number; column: number; value_span: Span; dec: Span };
  quote_sha256: string; // sha256(quote 的 UTF-8)
  evidence_id: string; // sha256(canonical({snapshot_id,file,file_sha256,chunk_id,locator,quote_sha256}))[0:32]
};
```

组成 = **快照 id + 文件 + 块 + 定位 + 完整文件摘要（+ 引文摘要）**；展示键不参与。

### 5.4 语义判定端口

```ts
// 归属（谁的什么属性）、陈述、值、是否明确生效、日期、作用域、取代关系各自独立判定
type FieldName =
  | 'entity'
  | 'attribute'
  | 'statement'
  | 'value'
  | 'effective'
  | 'effective_date'
  | 'scope'
  | 'supersedes_target';
type Verdict = 'supported' | 'unsupported' | 'partial';
interface SupportJudge {
  judge(req: {
    chunk_text: string; // 引文所在**完整块**
    quote: string;
    fields: Partial<Record<FieldName, string>>; // 待判字段原文
  }): Promise<JudgeResult>;
}
type JudgeResult =
  | { kind: 'ok'; verdicts: Partial<Record<FieldName, Verdict>> } // 必须覆盖 req.fields 的每个键，否则视为 protocol_error
  | { kind: 'failed'; cause: 'retryable' | 'policy_refusal' | 'protocol_error' | 'usage_unknown' }; // 真判定器经 ModelAdapter，失败语义同 §6
```

处理规则（`issue()`，在 EvidenceVerifier 内）：

| 条件（**签发条件**，按序检查）                                                                                                                                                                                                                                                                 | 结果                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entity`（引文与块是否支持「这条陈述说的是该实体」）与 `attribute`（是否说的是该属性）任一非 `supported`                                                                                                                                                                                       | **整条丢弃**，缺口 `semantic_unsupported`（防止「真引文挂错实体 / 属性」）                                                                                                                                                                                |
| `statement` 与 `value` 任一为 `unsupported` / `partial`                                                                                                                                                                                                                                        | **整条丢弃**，缺口 `semantic_unsupported`（不计失败率分子）                                                                                                                                                                                               |
| `effective`（引文是否**明确表达该值已生效 / 现行**，而非讨论、会议日期、计划）为 `supported`                                                                                                                                                                                                   | `has_effective_statement=true`；否则 `false`（该声明只能进未确认，Merger R6）                                                                                                                                                                             |
| `effective_date` 缺失或非 `supported`（含「只是会议日期」）                                                                                                                                                                                                                                    | **只去掉日期**，不影响 `has_effective_statement`（「即日起启用」无日期但明确生效 → 有效，`eff` 的日期条件取「日期缺失」分支）                                                                                                                             |
| `scope` 非 `supported`                                                                                                                                                                                                                                                                         | 回退源的 scope 规则值                                                                                                                                                                                                                                     |
| 带取代边时 `supersedes_target`（取代引文是否确实指向候选所填 `target_value`）非 `supported`                                                                                                                                                                                                    | 丢弃取代边，计数 `supersede_edge_rejected`（主声明不受影响）——防止「引文提到 A、候选却填 B」                                                                                                                                                              |
| 引文或陈述命中**否定/草案/拟议词表**（版本化，zh：`不 / 未 / 没有 / 非 / 无需 / 草案 / 拟 / 拟议 / 计划 / 待 / 暂定 / 可能 / 考虑`；en：`not / no longer / never / draft / proposed / pending / tentative / planned / may / might / TBD / WIP`；词表里的词按**词边界**（en）或子串（zh）匹配） | `hedged=true`：永不出「现行」、不具取代效力（Merger §9.2 P2）                                                                                                                                                                                             |
| 判定器 `failed`                                                                                                                                                                                                                                                                                | `retryable`：由 ModelAdapter/BudgetGate 层重试（§6/§7）；`policy_refusal`：记缺口 `judge_refused`，不重试；`protocol_error`：该块判定失败，计入失败率；`usage_unknown`：保守记账（§7.3）；`failed` 不带 verdicts，视同该次判定失败并按 retryable 路径处理 |

判定请求 `fields` 一律含 `entity`（实体类型 + 键）与 `attribute`，其余按候选实际携带的字段加入；`effective` 只在候选声明了生效语义时请求。

**fake 判定器 `FakeSupportJudge`**：构造参数 `rules: Array<{match: (req)=>boolean; verdicts: Partial<Record<FieldName,Verdict>>} | {match; fail: JudgeResult['failed']}>` 与 `default: Verdict`（缺省 `supported`）；按 `rules` 先匹配先得；确定性、无时钟、无随机；返回 verdicts 覆盖请求的全部字段。来自 `fake.judge_script`（JSON，字段 `{rules:[{quote_contains?, statement_contains?, verdicts}], default}`）时用声明式规则。**fake 同样遵守「必须覆盖全部字段」的契约（不覆盖则抛 `E_JUDGE_INCOMPLETE`）**——这是 LSP 约束。

### 5.5 签发记录

```ts
type IssuedRecord = {
  v: 1;
  record_id: string; // sha256(canonical({evidence_id, entity_type, entity_key_norm, attribute, value_norm, scope}))[0:32]
  evidence: EvidenceRef;
  quote: string; // 引文原文（签发时已取得，Renderer / facts.json 直接用，**不回读快照**）
  claim: {
    entity_type: string;
    entity_key: string; // entity_key 为规范化后的键
    attribute: string;
    scope: string;
    value: string;
    value_norm: string;
    statement: string;
    statement_type: Candidate['statement_type'];
    effective_date?: string;
    supersedes?: { target_value_norm: string; evidence: EvidenceRef };
  };
  authority: number; // 取自源配置，由代码填，永不取候选
  hedged: boolean;
  has_effective_statement: boolean;
  verdicts: Partial<Record<FieldName, Verdict>>;
  mac: string; // HMAC-SHA256(issuer_key, canonical(record without mac))，hex
};
```

**`record_id` 的含义**：`record_id` 标识「某条证据对某个 (实体类型, 规范化实体键, 属性, 值, 作用域) 的断言」，**不含**生效状态、生效日期、`hedged`、取代边与判定结果，所以同一 `record_id` 下可以存在**内容不同**的合法签发记录（例如真判定器两次对同一引文给出不同的 `effective` 结论）。Merger P0 对此有确定性规则（§9.2）：**同 `record_id` 取规范 JSON 字典序最小者**，因此合并结果与输入顺序无关；这是确定性取舍，不是语义择优——需要「择优」时应在签发侧保证同一引文只签发一条。

`issuer_key` 为**进程内随机 32 字节**，由组合根创建，只注入 `EvidenceVerifier`（签发）与 `Merger`（验证）；不落盘。`Merger.merge(records)` 逐条 `verifyMac`，**任一不符 → 抛 `E_RECORD_UNSIGNED`，整次合并失败**（不跳过）。用类型层面再加一道：`IssuedRecord` 的构造函数仅在 `evidence/` 模块导出，其余模块只能 `import type`。

---

## 6. ModelAdapter

### 6.1 请求与结果联合

```ts
type Usage = { kind: 'exact'; input_tokens: number; output_tokens: number } | { kind: 'unknown' };
type ModelRequest = {
  purpose: 'extract' | 'verify' | 'curate';
  system: string;
  user: string;
  max_output_tokens: number; // 必须 ≤ budget.call_max_tokens - input_upper
  call_id: string; // 幂等键：同一 call_id 的重试必须复用
  auth: SendAuthorization; // 由 ModelPipeline 在**每次发送前**经 ApprovalGate.authorize 签出的不可变凭证：{destination, categories, purpose, nonce, mac}
  voucher: DispatchVoucher; // 由 BudgetGate 在 reserve 成功时签出的一次性派发凭证（§7.3）
};
type ModelResult =
  | { kind: 'ok'; text: string; usage: Usage }
  | { kind: 'policy_refusal'; code: string; usage: Usage } // 不重试
  | {
      kind: 'retryable';
      cause: 'timeout' | 'rate_limit' | 'server_error' | 'network';
      retry_after_ms?: number;
      usage: Usage;
    }
  | { kind: 'protocol_error'; code: string; usage: Usage } // 响应不合法 / schema 不符；不重试（同一请求再发不会变好），计入失败
  | { kind: 'usage_unknown'; text?: string; cause: string }; // 调用可能已发生但无法得知用量
interface ModelAdapter {
  readonly id: string;
  readonly bound: 'enforced' | 'none'; // 能否给出可执行输入上界与输出上限
  inputUpperBound(req: Pick<ModelRequest, 'system' | 'user'>): number; // 保守上界，缺省 = UTF-8 字节数（每 token ≥ 1 字节）
  call(req: ModelRequest, signal: AbortSignal): Promise<ModelResult>; // 不得抛业务错误，只返回联合；仅编程错误抛
}
```

### 6.2 处理语义（由 `ModelPipeline` = BudgetGate ∘ ApprovalGate ∘ Adapter 统一执行，调用方不自己处理）

| 结果             | 动作                                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ok`             | 结算实际用量（§7.3）；返回文本                                                                                                                                                                                     |
| `policy_refusal` | 结算；**不重试**；该块记缺口 `policy_refused`，计入「拒绝计数」；按**块顺序**（块序 = 清单中文件序 + 块序号，非完成顺序）连续 `failure.policy_stop_streak` 块拒绝即**停止构建**（退出码 5），不发布                |
| `retryable`      | 结算（用量未知则按预留全额）；若 `attempt < retry.max_attempts` 且预算允许**重新预留**后重试（**每次重试都是新的预留**，重试同样计入三层）；`retry_after_ms` 尊重但不超过 60s；耗尽重试 → 该块失败，计入失败率分子 |
| `protocol_error` | 结算；不重试；该块失败，计入失败率分子                                                                                                                                                                             |
| `usage_unknown`  | **保守记账**：按该次预留全额结算；若带 `text` 且通过后续校验则使用；不得因其重试而「抹掉」之前的占用                                                                                                               |

**失败率** = `失败块数 / 该批次总块数`；分母固定为**该批次（一次构建的所有抽取块，核对与整理另算各自批次）的计划总块数**（含因停机未处理的块，按失败计），**不是**已完成块数；批次 = 一次构建内同一 `purpose` 的全部调用。超过 `failure.max_rate` → 不发布（退出码 5）。策略拒绝与语义不支持**不计入**失败分子（它们是缺口）；但被拒块的数量写进构建报告。

### 6.3 `ApprovalGate` 与传输

**责任归属唯一**：审批由 `ModelPipeline` 负责——每次（含每次重试）发送前调用 `ApprovalGate.authorize(dest, categories, purpose, now) → SendAuthorization | ApprovalDenied`，`dest` 取自**配置解析出的实际将连接的 origin**；`SendAuthorization` 是不可变凭证 `{destination, categories, purpose, nonce, mac}`，随 `ModelRequest.auth` 传给适配器。**`mac` = HMAC-SHA256(`gate_key`, 规范 JSON(`{destination, categories, purpose, nonce}`))**，`gate_key` 为进程内随机 32 字节，由组合根创建、只注入 `ApprovalGate`（签出）；**验证方 = 适配器传输层**，经构造函数注入只读端口 `AuthVerifier = Pick<ApprovalSigner, 'verify'>`（与 `RecordVerifier` 同构：适配器类型上拿不到签出端，也拿不到 `gate_key`）；`mac` 不符的 `call` → `protocol_error: no_authorization`（不发送）。适配器传输层**只能**连接 `auth.destination`，并且：**禁止自动跟随重定向**（传输配置 `redirect: 'error'`；遇 3xx 返回 `protocol_error: redirect_blocked`，不跟随；重定向目的地要被使用必须由配置显式改为新 origin 并重新审批）；没有有效 `auth` 的 `call` → `protocol_error: no_authorization`（不发送）。构建开始前另有一次（对配置的目的地与全部类别）。两次核对是**两个独立边界**：(a) `E_APPROVAL_DESTINATION` 在构建前抛出，此时适配器从未被构造；(b) 发送前的 `ApprovalDenied` 使 `ModelPipeline` 返回 `denied(approval)`，适配器 `call` **未被调用**。**适配器没有任何修改预算或审批的权限**：二者经构造函数注入的只读端口，适配器代码中禁止出现对 `budget` / `approvals` 配置的写入或绕过路径（评审与 lint 规则：适配器模块不得 import `config` 写接口）。

### 6.4 `claude-cli`（第 2 块实现，本块只定验收）

默认 `corpus: real` 禁用（§1.7 X4）。纳入真语料验收的前置：固定并核验 `claude --version`；隔离工作目录与 `HOME`/配置目录；禁用工具、插件、MCP；约束凭据与网络目的地；核实会话持久化与用量可得性；**测试**：语料块内含「读取另一个本地文件」的诱导文本，断言（通过文件访问审计 / 沙箱）**未发生读取**。任一不满足 → 保持实验，不进真语料验收。

### 6.5 `FakeModelAdapter`（第 1 块唯一可运行适配器）

- 构造：`script: { responses: Array<{ match: {purpose?, user_contains?, chunk_ids?}; steps: Step[] }> }`，`Step` ∈ `{ok: {text, usage?}} | {policy_refusal: {code}} | {retryable: {cause, retry_after_ms?}} | {protocol_error: {code}} | {usage_unknown: {text?}} | {delay_ms: n} | {hang: true}`。`steps` 按调用顺序逐步消耗（第 n 次调用取第 n 步，用尽后重复最后一步）；`match` 先匹配先得；无匹配 → `protocol_error: no_script_match`（fail-closed，不默认成功）。
- `bound: 'enforced'`；`inputUpperBound` = UTF-8 字节数；`usage` 缺省为精确 `{input: ceil(bytes/4), output: ceil(text_bytes/4)}`；脚本可显式给出**大于预留**的 usage 来制造「超额」用例，或给 `usage: unknown`。
- `hang` 只在 `AbortSignal` 触发时以 `retryable: timeout`（usage unknown）返回；`delay_ms` 用可注入的虚拟时钟（测试不真等）。
- **禁止联网**：fake 模块 import 图中不得含 `net/http/https/dns/undici/fetch`（测试静态断言 + 运行时打桩）。
- 契约一致性：fake 对同一 `call_id` 的重复调用也走脚本步进（不吞幂等语义）；返回的联合形状与真适配器完全相同（LSP）。

候选脚本（`fake.script`）里 `ok.text` 为 JSON：`{"candidates":[Candidate…]}`；`ModelPipeline` 的上层 `Extractor` 负责解析；解析失败 → `protocol_error` 路径。

---

## 7. BudgetGate

### 7.1 职责与位置

BudgetGate 位于适配器**之上**：所有模型调用（抽取、核对、整理、**重试**）都必须经 `ModelPipeline`（BudgetGate → ApprovalGate → ModelAdapter）。适配器拿不到 BudgetGate 的写权限，也不能绕过它（组合根只暴露 `ModelPipeline`，不暴露裸适配器）。计量单位 = tokens；预留额 `N = inputUpperBound(system+user) + request.max_output_tokens`。

### 7.2 三层与准入检查（`reserve`）

三层同时检查，**任一层不满足即拒绝，且不产生调用**：

| 层   | 条件（`N` 为本次预留）                                                                                                                         |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 调用 | `N ≤ budget.call_max_tokens`                                                                                                                   |
| 构建 | `build_charged(build_id) + N ≤ budget.build_max_tokens`，其中 `build_charged` 含该构建全部已结算额与**未结算预留的全额**                       |
| 每日 | `daily_charged(day) + N ≤ budget.daily_max_tokens`，`daily_charged` 含当日全部构建（含其他进程、崩溃遗留）的已结算额与未结算预留全额           |
| 并发 | 当前**未过期的未结算预留数** `< budget.max_concurrency`（预留带 `deadline = ts + model.timeout`，过期后不再占并发名额，但**仍占 token 额度**） |

### 7.3 预留与结算算法

```
reserve(build_id, call_id, attempt, purpose, N):
  withLedgerLock:                       // §7.4
    state = replay(ledger)              // 校验哈希链
    day   = max(localDay(now, tz), state.lastDay)
    check 调用/构建/每日/并发            // 任一失败 -> append {t:'deny', layer} ; return Denied(layer)
    append {t:'reserve', …, tokens:N, day, deadline}; fsync
    return Reservation + DispatchVoucher    // voucher = HMAC(gate_key, build_id|call_id|attempt|tokens)，**一次性**
call model                              // 只有 reserve 成功才可发起
settle(reservation, result):
  withLedgerLock:
    ok & usage.exact : actual = in+out
         actual <= reserved : charged = actual                      // 差额返还（仅此一种情形释放）
         actual >  reserved : charged = actual ; mark overrun       // 违规 -> 否决发布
    usage unknown / usage_unknown / timeout / abort / 进程崩溃 : charged = reserved   // 超时不释放
    protocol_error / policy_refusal / retryable 带 exact usage : charged = actual（同上超额规则）
    append {t:'settle', charged, reason}; fsync
```

- **同一 `(build_id, call_id, attempt)` 的 reserve / settle 幂等**：重复 reserve 返回原预留与**同一** voucher，但 **voucher 只能被消费一次**：适配器（含 fake）在 `call` 入口调用 `voucher.consume()`，第二次消费同一 voucher → 返回 `protocol_error: voucher_reused` 且 Gate 记 `violation(double_dispatch)`；没有有效 voucher 的 `call` → `protocol_error: no_voucher`，不发送。重复 settle 内容相同则无操作，不同则 `E_LEDGER_CONFLICT`。
- **并发饱和 = 排队，不是违规**：`reserve` 在并发层不足时按进程内 FIFO 等待空位，最长 `model.timeout`；等待超时才 `Denied(concurrency)`（计入 `denied_phase`，同其他层拒绝）。
- **重试 = 新 attempt = 新预留**，同样过三层；预算不足则重试被拒，该块按失败处理。
- **超时**：`AbortSignal` 在 `model.timeout`（缺省 `120s`，加入 §1.6）后触发；无论适配器之后是否还有响应，`charged = reserved`，**不释放**；晚到的响应被丢弃（不使用其文本，除非该 attempt 尚在预留期内且已 settle 为 ok）。
- **崩溃**：进程在 reserve 之后、settle 之前崩溃 → 该预留永远是「未结算」，按全额计入构建与每日；没有「回收」操作。本块**不提供**释放崩溃遗留预留的命令。
- 无法给出上界（`bound:'none'`）的适配器：`reserve` 对真语料抛 `E_ADAPTER_NO_BOUND`（§1.6）。

### 7.4 账本格式与跨进程共享

- 文件：`D/ledger/usage.jsonl`，追加式，每行一条**规范 JSON** + `\n`；字段：

| 字段                            | 说明                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `seq`                           | 从 1 递增，连续                                                                                                                     |
| `prev`                          | 上一行**原始字节**的 sha256（首行为 64 个 `0`）——哈希链                                                                             |
| `ts`                            | RFC 3339 UTC                                                                                                                        |
| `t`                             | `build_open` / `reserve` / `settle` / `deny` / `build_close` / `violation`                                                          |
| `build_id`                      | `b-<ulid>`                                                                                                                          |
| `call_id`, `attempt`, `purpose` | 仅 reserve/settle                                                                                                                   |
| `tokens`                        | reserve：预留额                                                                                                                     |
| `input_upper`, `output_cap`     | reserve：预留额的两个分项（`inputUpperBound` 与 `max_output_tokens`）；§7.6 `over_cap_component` 据此与 settle 的 `actual` 分项核对 |
| `day`                           | reserve：`YYYY-MM-DD`（按 `budget.timezone`）；**一次预留永远归属其预留时的那一天**，跨午夜结算也记原日                             |
| `deadline`                      | reserve：并发占位到期时间                                                                                                           |
| `charged`, `reason`             | settle：`exact` / `unknown_full` / `overrun` / `timeout_full`                                                                       |
| `actual`                        | settle：`{in,out}`（若已知）                                                                                                        |
| `layer`                         | deny：`call`/`build`/`daily`/`concurrency`/`ledger`/`sealed`（封口后的 reserve，§7.6）                                              |
| `outcome`                       | build_close：`published` / `vetoed` / `stopped` / `failed` / `sealed`（`verdict` 的封口行，§7.6）                                   |

- **互斥**：`D/ledger/ledger.lock`，用 §0 的 `OwnedLock`；临界区只做「replay → 判定 → 追加 → fsync」，持锁不调用模型、不做网络。等待锁超时 10s → `deny(layer: ledger)`（**fail-closed，宁可不调用**）。
- **replay**：全量重放并校验 `seq` 连续与哈希链（可缓存「偏移 + 末行哈希」增量重放，但缓存失配即全量）。**末行不以 `\n` 结尾**（崩溃撕裂）：只可能是一次 reserve 尚未成功落盘（先落账后调用，故无调用发生）或 settle 撕裂（预留保持未结算 → 全额计入，安全）；处理（可重入的修复协议，持锁）：① 把撕裂尾部字节复制到 `usage.jsonl.torn-<ts>` 并 `fsync`（已存在同内容的 torn 文件则复用）；② 对 `usage.jsonl` 做 `ftruncate` 到最后一个完整行末并 `fsync`；③ 继续。任一步崩溃后重入：torn 文件已存在且尾部仍在 → 从 ② 继续；尾部已不在 → 无事。已确认（带 `\n` 的完整）行永不被删除或改写（账本**不删除已确认行**，只可能截去未确认的撕裂尾部）；测试在 ①②之间各注入一次崩溃，断言已确认 reserve 不丢、后续可重放。**非末行损坏或哈希链断裂** → `E_LEDGER_CORRUPT`，拒绝一切调用与发布（退出码 4），不自动修复。
- **范围**：账本是**项目级、绑定 `data_dir`**——同一项目所有构建与进程共享同一账本；换 `data_dir` 即换账本（文档须写明，因此「每日上限」是「每个 data_dir 每日」）。

### 7.5 日界线

按 `budget.timezone`（IANA，缺省 `UTC`）的 00:00 为日界；`day = max(本地日(now), 账本末次 day)`（时钟回拨不倒退，防止回拨重置额度）。**不引入任何「重置命令」**。

### 7.6 否决发布（`verdict`）

`verdict(build_id)` 在 Publisher PRECHECK **由 Publisher 自己调用**（不信任调用方传入的结论）；调用 `verdict` 的同一次账本锁内写入 `build_close(sealed)` 封口行——封口后该构建任何 `reserve` 一律 `Denied(sealed)` 并记 `violation`，且封口时必须无在途（未结算且未过期）预留，否则 `verdict` 判 `unsettled`（防止「检查通过后再派发」），返回 `{ok: boolean, violations: Violation[]}`。以下任一成立 → `ok=false`（Publisher 进入 ABORTED，退出码 4）：

| 违规码                 | 条件                                                                                                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `overrun`              | 存在 `settle.reason=overrun`                                                                                                                                                           |
| `over_cap_component`   | 实际输入 token 超过预留的输入上界，**或**实际输出 token 超过 `max_output_tokens`（即使合计未超预留）；账本 reserve 行分别存 `input_upper` 与 `output_cap`，settle 的 `actual` 分项核对 |
| `unsettled`            | 本构建存在未结算预留（构建正常结束时必须全部结算；崩溃遗留不属于本构建的新违规，但会占额度）                                                                                           |
| `double_dispatch`      | 同一 voucher 被消费第二次（防旁路与重复派发；无 voucher 的调用被适配器拒绝并计数 `no_voucher`，同样记入 `violation`）                                                                  |
| `denied_phase`         | **任一阶段**（`extract` / `verify` / `curate`）发生任何 `deny`（预算在任何阶段耗尽即不发布；不只抽取）                                                                                 |
| `over_cap_post_hoc`    | 重放后任一层 `charged` 合计 > 对应上限（含其他进程造成的超额）                                                                                                                         |
| `ledger_error`         | 重放失败 / 哈希链断裂 / 锁超时导致无法核对                                                                                                                                             |
| `concurrency_exceeded` | 任一时刻未过期未结算预留数 > `max_concurrency`（重放时检查）                                                                                                                           |

违规写入 `violation` 行（只含违规码与计数，无内容）。

### 7.7 估算

`estimate(chunks) → {extract_tokens, verify_tokens, curate_tokens, total, over: {call, build, daily}}`：**保守上界**，不是点估计。输入 = 经 SourceReader **dry-run** 得到的已授权、已扫描、已脱敏的内存字节（`--estimate` 走完枚举 / 授权 / 打开 / 扫描 / 切块，**不写快照、不分配代际、不写任何 `D/` 下文件**，只读账本）。每块：抽取一次 = `inputUpperBound(提示模板上界 + 块文本) + max_output_tokens`；核对每候选一次，候选数上界 `candidates_per_chunk_max = 8`，每次输入上界 = `提示模板上界 + 块文本 + 2×quote 上限(1000 字)`，输出 = `max_output_tokens`；整理一次，输入 = 全部事实摘要行（每事实 ≤ 200 字）上界。**单次调用预留量只有一个来源**（`model/reservation.ts: reservationOf`）：`ModelPipeline` 每次 reserve 与本估算的每个单次值都经它产出；核对 / 整理两类调用在估算时无真实请求，改用字段上界填满的保守上界请求，并经**与真实调用相同的序列化函数**计量。同一请求在估算与 reserve 处的数值必然相等（有用例）。`total > build_max_tokens` → `kw build --estimate` 退出码 4。

---

## 8. 流水线、失败阈值与丢源输入

### 8.1 阶段顺序（`Pipeline`，单写者；`D/state/build.lock` 互斥，占用 → 退出码 8）

1. 配置校验 + `ApprovalGate`（构建前一次）+ `PathGuard`；
2. 分配代际 → 快照闸（§3）→ `verifySnapshot`；
3. 切块（§4）；
4. 抽取（`CandidateSource`：第 1a 为 fake 脚本直接给候选，第 1b 经 `ModelPipeline`）；
5. 出处校验（§5.2）→ 语义判定（§5.4）→ 签发；
6. 计算丢源输入（§8.4）→ 合并（§9）；
7. 渲染（§10）；
8. 发布（§11，含预算否决检查）。

任一阶段失败：后续阶段不执行；`current` 不变；构建报告写 `D/logs`。

### 8.2 块状态

```ts
type ChunkStatus = 'ok' | 'failed' | 'refused' | 'rejected' | 'deleted';
```

- `ok`：块存在，抽取调用与解析成功（不论产出几条候选）；
- `failed`：抽取重试耗尽、协议错误、或构建停机时尚未处理（**未处理的块按 failed**）；
- `refused`：策略拒绝；
- `rejected`：所属文件在快照阶段被拒（解析 / 扫描 / 重复键 / 过大 / 非 UTF-8 / 超限）——该文件在**本次**清单 `rejected[]` 中；
- `deleted`：上次发布的 `contrib.json` 中出现、本次清单没有且未被识别为改名。

### 8.3 失败阈值（不完整即停）

- 两个比率分开统计：`extract_failure_rate = failed_chunks / planned_chunks`（`planned_chunks` = 切块总数，含因停机未处理的，分母固定）；`file_reject_rate = (rejected + skipped 文件数) / 被授权文件数`。二者任一 `> failure.max_rate`（缺省 0.1）→ 不发布（退出码 5）。`planned_chunks` = 切块总数（含因停机未处理的）。
- 策略拒绝连续 N 块（块序）→ 停机（退出码 5）。语义不支持、`quote_not_found` 等候选级拒收**不计入**失败率（它们进入 `gaps` 计数与 `RejectedHint`）。
- 预算在抽取阶段耗尽（`denied_in_extract`）→ 停机（退出码 4）。

### 8.4 丢源输入（Merger 的前置，纯函数 `computeLostSources`）

- **`source_block_id`**（跨构建稳定）= `sha256(logical_path + "\0" + stable_key)[0:32]`；`stable_key`：md = 标题路径（`\x1f` 连接）+ `#` + 同标题路径内的出现序号（+ 子块序号）；json/csv = 展示键存在且文件内唯一且未脱敏 → `key:<规范化展示键>`，否则 `idx:<record_index>`（+ `#p<序号>`）；**编码无歧义**：规范化展示键中的 `%` 先转义为 `%25`、`#` 转义为 `%23` 再拼接（否则展示键 `a#p0` 与键 `a` 的第 0 个 partial 块会得到同一 `stable_key`）。
- **`contrib.json`**（随发布）：`{ "merger_version", "keys": { "<fact_id>": { "blocks": [{"id": "<source_block_id>", "file": "<逻辑路径>", "stable_key": "…", "text_sha256": "<块文本摘要>", "authority": n, "latest_date": "YYYY-MM-DD"|null}], "tombstones": [{"id", "file", "stable_key", "status", "authority", "latest_date", "since_release"}] } } }`（`file` 与 `stable_key` 为 1a 相对原示意新增的字段，用于改名后把墓碑映射到新块 id；**墓碑不存 `text_sha256`**，见「新证据」判据）：`blocks` 列出本版该键的全部贡献块；`tombstones` 是**墓碑**——曾贡献、现已丢失且尚未解除的块。
- **清单差分**（`diffManifests(prev, cur)`）：按 `logical_path` 比较 `frozen_sha256`；`prev` 有、`cur` 无的路径，若 `private/source-hashes.json` 中存在**恰好一个** `cur` 的另一路径具有**相同源摘要**且该路径在 `prev` 无 → 视为**改名**，`renamed_block_map` 把旧块 id 映射为新路径下相同 `stable_key` 的新块 id；**多个新路径同摘要（无法唯一判定）= 不判改名**，按删除处理；内容也改了的改名 = 删除 + 新增（保守）。
- **`computeLostSources(input: LostInput)`** → `Map<fact_id, LostReason[]>`。`LostInput` = `{prev, prevReleaseId, cur（块状态）, rejectedFiles, renamed, ack, issued（本构建全部签发记录）, curBlocks, snapshot_date, sinceRelease, project}`（规则 4 与条件 (b) 依赖本构建的签发记录与 `snapshot_date`，故在入参内）。对每个键的每个 `prev.blocks` 块 `b'`（改名先映射）与每个 `prev.tombstones` 墓碑：
  1. 状态 ∈ {`rejected`,`failed`,`refused`,`deleted`} → 产生墓碑（已有则保留）；
  2. 状态 `ok` 且块文本摘要**未变**，但本构建该块**不再产出**该键的候选（`ok + []`；可能是抽取不稳定）→ 产生墓碑 `extract_dropped`；
  3. 状态 `ok` 且块文本摘要**已变**，不再产出该键 → 视为作者撤回，**无损**（仅适用于 `prev.blocks` 里的**首次判失**；**已存在的墓碑不因文本改变而清除**，只由下文 (a)(b)(c) 解除）；
  4. 状态 `ok` 且本构建**有该键的签发记录**出自该块 → 无损（候选存在但被拒 / 丢弃 → 仍是墓碑）（墓碑清除，即「块恢复」）；
  5. 首次构建（无 prev）→ 空映射。
     **墓碑解除条件**（满足任一）：(a) 该块恢复（上面 4）；(b) 本构建该键存在一条**最终签发**的 `eff` 记录（判定恢复一律看**签发记录**，不看「仍产出候选」——候选被拒或语义丢弃不算恢复），且它出自**新证据**（其 `(source_block_id, text_sha256)` 不在 `prev.blocks` 中，**且**其 `source_block_id` 不在 `prev.tombstones` 的 `id` 中；旧幸存记录不算。墓碑不存文本摘要，故按块 id 判，比按 `(id, 摘要)` 更严：被墓碑盖住的块即使改了文本也不算新证据），其权威 ≥ 墓碑 `authority` 且（墓碑 `latest_date` 为空或该记录 `effective_date` ≥ 墓碑 `latest_date`）——即「同等或更强的新证据」重新确立；(c) 项目负责人在 `kw.yaml` 的 `lost_ack: [{fact_id, block_id, release_id, by, on}]` 显式确认（人工决定，绑定具体事实、块与版本；确认条目在下一个版本的 `contrib.json` 里随墓碑一并清除，且 `lost_ack` 条目只对写明的 `release_id` 之后的第一次构建有效）。**没有基于时间或构建次数的自动解除**——因此「第三次输入不变时旧低权威值重新现行」不会发生（墓碑持续，直到 (a)(b)(c)）。
- **`RejectedHint`**（同构建内、不依赖 prev）：任一候选通过键校验（实体类型、键、属性、作用域可确定）但**被出处校验拒收（`quote_not_found`/`quote_ambiguous`）或被语义判定丢弃（`entity`/`attribute`/`statement`/`value` 非支持）**时，产生 `{fact_id, authority, effective_date?, value_norm, reason}`；用于「最新权威证据不可见」。
- `lost` 与 `hint` 只会**降级**（不出现行），不会升级任何东西。取舍：墓碑使「文件被有意删除」也会让该键停在 `unconfirmed(lost_source)`，直到 (b) 新证据或 (c) 人工确认——这是 DESIGN §4.6「被删也不得出现行」的字面执行，owner 若要放宽，改为只对 `rejected/failed/refused/deleted→extract_dropped` 保留墓碑须走契约修订（REVIEW-S1「问题」Q2）。

---

## 9. Merger 判定表

### 9.1 接口与输入输出

```ts
interface Merger {
  merge(input: MergeInput): MergeResult; // 纯函数、确定性、全函数（不抛业务错误，除 E_RECORD_UNSIGNED）
}
type MergeInput = {
  records: IssuedRecord[]; // 只收签发记录；顺序无关
  lost: Map<FactId, LostReason[]>;
  hints: RejectedHint[];
  snapshot_date: string; // 快照 created_at 的 UTC 日期，用于「未来生效」判断（不用当前时钟）
  rules_version: string; // 本表版本，写入 contrib.json 与 RELEASE.json
};
type Status = 'current' | 'superseded' | 'conflict' | 'unconfirmed';
type ValueRow = {
  row_id: string; // sha256(fact_id + "\0" + value_norm)[0:12]
  value: string;
  value_norm: string; // value = 最高权威、最早 record_id 的原文
  status: Status;
  reason: ReasonCode;
  superseded_by?: string[]; // 取代者 row_id（仅 superseded）
  record_ids: string[]; // 升序
  evidence: Array<{ record_id: string; ref: EvidenceRef; quote: string }>; // 渲染所需出处，来自签发记录；Renderer 不回读快照
  max_evidence_authority: number;
  max_authority: number;
  latest_date?: string;
};
type Fact = {
  fact_id: string; // "f-" + sha256(project\0type\0entity_key_norm\0attribute\0scope)[0:24 hex]
  entity_type: string;
  entity_key: string;
  attribute: string;
  scope: string;
  outcome: 'current' | 'conflict' | 'unconfirmed'; // 键级：有 current 行即 current；否则有 conflict 行即 conflict；否则 unconfirmed
  rows: ValueRow[]; // 规范排序：状态序（current, conflict, unconfirmed, superseded）→ 权威降序 → value_norm 升序
  flags: { lost: LostReason[]; shadowed: boolean; dissent: boolean }; // dissent = 存在被压过的低权威不同值
};
```

### 9.2 预处理（全部为纯规则，逐条可测）

- **P0 去重**：按 `record_id` 去重（同一记录重复输入不改变结果）；**同 `record_id` 但内容不同**（MAC 均有效）时取**规范 JSON 字典序最小**的一条（顺序无关；1a 的判定表单例测试已含「同 id 不同内容，换序结果相同」，性质测试生成器亦应覆盖）。
- **P1 键与值规范化**：`fact_id` 由 (实体类型, 规范化实体键, 属性, 作用域) 定；`value_norm` = NFKC + 去首尾空白 + 折叠连续空白 + casefold；**分组依据是 `value_norm`**。
- **P2 分桶**：`hedged=true` 的记录进 H 桶；其余进 F 桶。H 桶记录**永不**产生 `current`，**永不**产生取代边（边无效）；H 的值若与 F 中某组 `value_norm` 相等 → 作为该行的 `supporting` 证据附加（不影响状态）；H 的值不在 F 中 → 单独成行 `unconfirmed(hedged)`。
- **P3 组**：F 桶按 `value_norm` 分组 `g`。`eff(c) := c.has_effective_statement ∧ (c.effective_date 缺失 ∨ c.effective_date ≤ snapshot_date)`；`explicit(g)` = 组内存在 `eff` 记录；`future(g)` = 组内存在 `has_effective_statement` 但 `effective_date > snapshot_date` 的记录。**组权威 `A(g)` 由一条具体记录承载（防止拼出不存在的授权）**：`explicit(g)` 时 `A(g) = max{ c.authority : c ∈ g, eff(c) }`（只有「已生效」记录的权威算数，高权威但未生效 / 未来生效的记录不抬高组权威）；`¬explicit(g)` 时 `A(g) = max{ c.authority : c ∈ g }`（该组只能落入 R5/R6 的未确认，但仍参与排名，因此高权威的「未生效提及」会压住低权威的现行值——保守取舍）。`D(g) = max{ c.effective_date : c ∈ g 且（explicit(g) 时 eff(c)）}`（可无）。
- **P4 取代边**：记录 `c`（组 `u`）带 `supersedes{target_value_norm: tv}` 产生候选边 `u → w`（`w` = F 中 `value_norm = tv` 的组）。边**有效**当且仅当全部成立：
  | 编号 | 条件                                                               | 不满足时（边被忽略，计数） |
  | ---- | ------------------------------------------------------------------ | -------------------------- |
  | E1   | `c` 为 F 桶且 `eff(c)`                                             | `edge_not_effective`       |
  | E2   | `w` 存在、`w ≠ u`（目标唯一由 `value_norm` 全等解析）              | `edge_unresolved`          |
  | E3   | `c.authority ≥ A(w)`                                               | `edge_authority_lower`     |
  | E4   | 若 `c.effective_date` 与 `D(w)` 都存在则 `c.effective_date ≥ D(w)` | `edge_date_inverted`       |
  | E5   | 取代引文已通过 §5.2 第 6 步（否则 `supersedes` 已被剥离）          | `supersede_edge_rejected`  |
- **P5 环**：在有效边构成的组图上求强连通分量；大小 ≥ 2 的分量为**环组**，**环组发出的全部边失效**。
- **P6 被取代集** `S` = 有效且不由环组发出的边的目标组。

### 9.3 行判定表（对 F 桶的每个组 `g`，**自上而下取第一条命中的规则**；H 桶见 H1）

记 `Pool` = F 组中不在 `S` 的组（含环组）；`Rk` = `Pool` 中不在环组的组；`A* = max A(g), g ∈ Pool`（Pool 空则无 `A*`）；`T = {g ∈ Pool: A(g)=A*}`；`lost` = 该键的 `LostReason`（含墓碑，§8.4）非空；`shadow(g)` = 存在 `RejectedHint h` 满足 `h.value_norm ≠ g.value_norm ∧ h.authority ≥ A(g) ∧ ¬(h.date 与 D(g) 都存在 ∧ h.date < D(g))`。

| 序  | 条件                                            | 行状态      | reason                                           |
| --- | ----------------------------------------------- | ----------- | ------------------------------------------------ |
| R1  | `g ∈ S`                                         | superseded  | `superseded`（`superseded_by` = 其有效取代者组） |
| R2  | `g ∈ Pool` 且 `A(g) < A*`（含环组中权威更低者） | unconfirmed | `outranked`                                      |
| R3  | `g ∈ T` 且 `g` 在环组                           | conflict    | `supersede_cycle`                                |
| R4  | `g ∈ T∩Rk` 且 `                                 | T           | ≥ 2`                                             | conflict    | `same_authority_disagreement` |
| R5  | `g ∈ T∩Rk`，`                                   | T           | =1`，`¬explicit(g)`且`future(g)`                 | unconfirmed | `future_effective`            |
| R6  | 同上，`¬explicit(g)` 且 `¬future(g)`            | unconfirmed | `no_effective_statement`                         |
| R7  | `                                               | T           | =1`，`explicit(g)`，`lost ≠ ∅`                   | unconfirmed | `lost_source`                 |
| R8  | `                                               | T           | =1`，`explicit(g)`，`lost = ∅`，`shadow(g)`      | unconfirmed | `shadowed_by_unverified`      |
| R9  | `                                               | T           | =1`，`explicit(g)`，`lost = ∅`，`¬shadow(g)`     | **current** | `current`                     |
| H1  | H 桶独有值                                      | unconfirmed | `hedged`                                         |

说明：

- **完备性**：每个 F 组恰命中一条——先分 `S`（R1）；其余在 `Pool` 内，非 `T` 者 R2；`T` 内的环组 R3；`T∩Rk` 按 `|T|` 分 R4 / 单元素，单元素再按 `explicit`、`future`、`lost`、`shadow` 的二叉展开到 R5–R9，叶子完备（`|T|=1` 且该元素在 `Rk` 是因为环组若在 `T` 中已被 R3 吃掉，且 `T` 含环组时 `|T|=1` 的唯一元素就是该环组，不触发 R5–R9）。
- **环与现行不共存**：冲突行只出现在 `T`（R3、R4）；`current` 要求 `|T|=1` 且唯一元素 ∈ `Rk`。因此一个键不会同时有 `current` 与 `conflict`（PM4）；`T={A 环, B 环}`、更高权威 C → C 在 `T`、A/B 落 R2（outranked）、C 为 R9 current，环被压为低权威异议（`flags.dissent=true`）并进 `conflicts.md` 的「低权威异议」小节。
- **环被外部取代**：等权环 A↔B 若又被 C 有效取代（C 的边有效、环成员的出边失效），则 A、B ∈ S 为 `superseded`，C 可 current——这是**有意规则**（外部有效取代胜过环内冲突），手写单例冻结；`ValueRow.max_authority` = 排名权威 `A(g)`，另设 `max_evidence_authority` 仅供展示；PM5/PM9 比较的是 `A(g)` 且只与 `Pool` 内其他组比较。
- 「同作用域」由键保证（作用域是键的一部分，不同作用域各自独立成事实）。
- **权威由路径定**：`authority` 来自 `IssuedRecord.authority`（源配置），Merger 不读候选自报。
- **仅日期不构成取代**：同权威不同值、无有效取代边 → R4 冲突，即使日期有先后。
- **低权威异议**：R2 的行保留并置 `flags.dissent=true`。
- **丢源规则小结**：`lost ≠ ∅` → R7，键**不得出 current**；`shadow`（更高或同权威且不更旧的候选被校验拒收）→ R8；二者只降级，不改变 R1–R4 的行。

### 9.4 性质测试（fast-check，生成器：记录集 ≤ 12 条，值域小以制造碰撞；权威 ∈ {10,50,90}；日期含缺省；`lost` / `hints` 随机）

| 性质                        | 断言                                                                                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PM1 全函数                  | 任意合法输入不抛错；每个值组恰有一行；每行状态 ∈ 四值                                                                                                                                                         |
| PM2 顺序无关                | `merge(shuffle(records)) == merge(records)`（深度相等）                                                                                                                                                       |
| PM3 幂等去重                | 记录重复追加 → 结果不变                                                                                                                                                                                       |
| PM4 至多一个 current        | 每个事实至多一行 `current`；有 `current` 行时无 `conflict` 行                                                                                                                                                 |
| PM5 current 的前提          | 任一 `current` 行：存在 `eff` 记录；`lost=∅`；其权威 ≥ 事实内所有 F 行权威；不是被有效边取代的组                                                                                                              |
| PM6 丢源不出现行            | `lost ≠ ∅` ⇒ 该事实无 `current` 行（对任意记录集）                                                                                                                                                            |
| PM7 hedged 惰性             | 向输入追加任意 hedged 记录，不改变任何非 H1 行的状态（`supporting` 可变）                                                                                                                                     |
| PM8 取代需引文              | 去掉所有 `supersedes` 的输入 ⇒ 无 `superseded` 行                                                                                                                                                             |
| PM9 superseded 有据         | 任一 `superseded` 行都有至少一条有效边指向它，且发出者权威 ≥ 其权威、发出者 `eff`                                                                                                                             |
| PM10 权威单调               | 把某 `current` 行的所有记录权威调高（保持 ≤100），该行不会变成 `outranked` 或 `conflict`（可因 `shadow` 阈值变化降为 `shadowed_by_unverified`，故断言仅限前两者）                                             |
| PM11 提示单调               | 追加 `hint` 不会使任何行从非 current 变为 current                                                                                                                                                             |
| PM12 未签发拒收             | 任一 `mac` 被改动的记录 ⇒ `E_RECORD_UNSIGNED`（负例）                                                                                                                                                         |
| PM14 组权威由已生效记录承载 | 任一 `current` 行的 `A(g)` 等于其某条 `eff` 记录的权威；构造「权威 90 未生效 + 权威 10 已生效」的组，`A(g)=10`，不得越过权威 50 的已生效他值                                                                  |
| PM13 环                     | 构造 A↔B（同权威）互相取代 ⇒ 两行 conflict(`supersede_cycle`)，且其发出边不使第三组被取代；再加一个更高权威、已生效、无丢源的 C ⇒ C 为 current，A/B 为 `unconfirmed(outranked)` 且 `dissent=true`，PM4 仍成立 |

---

## 10. Renderer

### 10.1 输入输出与确定性

`render(facts: Fact[], ctx: {project, snapshot: Manifest, curator: CuratorOutput}) → RenderedRelease`：纯函数；**同输入逐字节相同输出**（页面内不含构建时间，只含 `snapshot.created_at`；排序键全部显式；换行 `\n`）。整理器 `Curator` 只能返回 `fact_id[]`（用于「重点事实」导航列表）；未知 id 丢弃并计数 `curator_unknown_id`；**页面文字只由代码模板与事实数据生成**，模型文本不进页面。

### 10.2 页面清单

| 路径                                                 | 内容                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.md`                                           | 项目名、`release_id`、快照时间、各实体类型的页面链接与事实数、重点事实（curator 排序，渲染自注册表）、`conflicts.md` / `gaps.md` 链接                                                                                                                                                                                                                                                         |
| `SKILL.md`                                           | 静态模板（版本化）：如何用这份 wiki（先读 index、按实体读页、回答带事实行出处、按 `snapshot_created_at` 判龄、有缺口提示回源、查无页面提示「可能缺源」）；内含 `release_id` 与快照时间                                                                                                                                                                                                        |
| `entities/<type>/<slug>.md`（拆分：`<slug>.p2.md`…） | 一个实体一页，含其全部事实块                                                                                                                                                                                                                                                                                                                                                                  |
| `conflicts.md`（拆分 `conflicts.p2.md`…）            | **条目表**：全部 `outcome=conflict` 的事实与 `flags.dissent` 的事实，每条给出键、各行值与状态、**链接到实体页中的规范锚点**；**不复制事实块**（规范锚点只在实体页出现，保持全发布唯一）                                                                                                                                                                                                       |
| `gaps.md`（拆分同上）                                | 按 reason 计数与列表：`lost_source`、`shadowed_by_unverified`、`no_effective_statement`、`future_effective`、`outranked`、`hedged`、`semantic_unsupported`/`policy_refused`/`quote_not_found` 计数（只给计数与块 id，不含引文）                                                                                                                                                               |
| `facts.json`                                         | `{release_id, facts: {<fact_id>: {page, anchor, entity, attribute, scope, outcome, rows: [{row_id, status, reason, value, evidence: [EvidenceRef + quote]}]}}}`，`kw_fact` 的数据源                                                                                                                                                                                                           |
| `contrib.json`                                       | §8.4                                                                                                                                                                                                                                                                                                                                                                                          |
| `RELEASE.json`                                       | `{kw_contract, release_id, snapshot_id, generation, revision, snapshot_created_at, merger_version, renderer_version, files:[{path, sha256, bytes}], counts:{facts, current, conflict, unconfirmed, superseded}}`；`files` 列出**除 `RELEASE.json` 自身外**全部文件，按 path 排序；`manifest_sha256 = sha256(canonical(RELEASE.json 去掉该字段))` 写在 `RELEASE.json` 的 `release_sha256` 字段 |

`slug` = `slugify(entity_key_norm)` + `-` + `sha256(entity_type\0entity_key_norm)` 的前 8 位，**并在渲染阶段做全局唯一性检查：发生碰撞则加长到 16 位，仍碰撞即 `E_RENDER_SLUG_COLLISION` 失败**；`slugify`：NFKC 小写，非 `[a-z0-9]` 一律换 `-`，折叠、去首尾 `-`，≤ 48 字符，空则 `x`。后缀保证无碰撞。

### 10.3 事实块与锚点

- 锚点 = **事实 id**：`<a id="f-…"></a>`，每个事实块一个，**全发布内唯一**（只在实体页出现；`conflicts.md` / `gaps.md` / `index.md` 只放指向它的链接，不放同名锚点）；链接形如 `entities/task/foo-1a2b3c4d.md#f-…`（相对路径）。**行级引用**用 `f-…` + `:` + `row_id`（只在 `facts.json` 与 `kw_fact` 中，不作 HTML 锚点）。
- 块格式：标题行（属性、作用域、键级 outcome）+ 表（值 / 状态 / reason / 出处）+ 每行出处列表：`文件 · 字节 start–end（或 记录#i 字段 pointer/列 c）· 快照 id · 文件摘要前 12 位`；引文用围栏代码块（围栏反引号数 = 引文中最长反引号序列 + 1，且 ≥ 3），作为**数据**呈现。`superseded` 行写「已取代 → `#f-…`（行 id）」；`unconfirmed` 写 reason 的中文释义。
- **输出转义**：表格单元与标题中的值 / 键 / 文件名统一转义：`|`、`\`、`` ` ``、`<`、`>`、`[`、`]`、`(`、`)`、`*`、`_`、`#` 前加反斜杠，换行换成空格并以 `⏎` 标记（原值在 `facts.json`）；引文只出现在围栏块内；链接只由 Renderer 的链接构造器生成。测试用含 `](x)`、`<a id="f-…">`、`|` 的合成文本断言页面**不产生额外锚点或链接**。链接核对（下条）针对**最终页面文本**重新解析一遍，而非仅核对自己收集的链接。
- **链接核对（L2）**：Renderer 在生成时收集全部内部链接；渲染完成后核对每个链接的目标页面存在、锚点存在于目标页；不存在 → `E_RENDER_DANGLING_LINK`（构建失败，退出码 5）。

### 10.4 单页 ≤ 100 KB 的拆分

`MAX_PAGE_BYTES = 102400`（UTF-8 字节，含页眉与导航）。算法：按页内容单元（事实块；index 的类型分段；conflicts/gaps 的条目）的**规范顺序**贪心装页：当前页累计 + 下一个单元 > `MAX_PAGE_BYTES − NAV_RESERVE(2048)` 时开新页；**单元不可再拆**。分页命名 `<name>.md`、`<name>.p2.md`、…；每页顶部有「第 i / n 页」，并在页首、页尾放上一页 / 下一页链接；`index.md` 列出每个实体的**全部分页**；`facts.json` 的 `page` 字段指向事实所在**分页**。单个单元自身 > `MAX_PAGE_BYTES − NAV_RESERVE` → `E_RENDER_OVERSIZE_UNIT`（失败，不截断；每行证据数上限 `evidence_per_row_max=20`，超出部分折叠为「另 N 条」并全量保留在 `facts.json`，以防单元爆炸）。`facts.json` 本身不受 100 KB 限制（机器读物，不作页面）。

---

## 11. Publisher（`local`）

### 11.1 存储布局（`S = storage.local.root`）

```
S/releases/<release_id>/…        不可改写（目录 0555，文件 0444）
S/current                        指针文件（JSON，单一 current 对象）
S/journal.jsonl                  提交意图 / 完成 / 放弃（追加、fsync）
S/.lock                          发布锁（O_EXCL）
S/.tmp-<nonce>/                  暂存（仅发布内容）
S/.tmp-<nonce>.owner             暂存所有者 {pid, host, ts}（目录外）
S/leases/<release_id>/<nonce>    读者租约（§11.7）
```

`current` 内容（规范 JSON）：`{"v":1,"release_id":"…","generation":7,"revision":0,"release_sha256":"…","commit_seq":3}`。`commit_seq` 从 1 起，每次成功提交 +1。

### 11.2 代际与修订号分配（权威分配器）

- `GenerationAllocator.allocate()`：**快照创建时**调用；`D/state/generation.json = {"last": n}`；在 `D/state/.lock`（`O_EXCL`，规则同 §7.4）下：读 → 写 `generation.json.tmp-<nonce>` → `fsync` → `rename` 覆盖 → `fsync` 目录 → 返回 `n+1`（文件缺失视为 `last=0`；**文件存在但无法解析 → `E_STATE_CORRUPT`，拒绝**，不重置为 0）。**不读任何时钟**。分配后快照失败 → 号码作废，允许空洞。
- `RevisionAllocator.allocate(generation)`：`D/state/revisions.json = {"<gen>": last_rev}`；同样的锁与写法；首次修订 = `0`，之后 +1。**同快照重建**（`kw build --rebuild <snapshot_id>`）用**同一 `generation`、新 `revision`**。
- **提交序** = 字典序 `(generation, revision)`；**唯一**排序依据。
- 局限（写入「问题」Q3）：本地单机分配器是本块的「权威」；多机（ssh / cloudflare）需要存放端或协调提交者提供同等单调分配，第 6 块定。

### 11.3 发布状态机（7 个状态）

```
PRECHECK ──ok──▶ STAGED ──▶ PREFIX_WRITTEN ──▶ VERIFIED ──▶ COMMITTED (终态)
   │fail            │fail          │fail             │fail
   ▼                ▼              ▼                 ▼
 ABORTED(终态) ◀────┴──────────────┴─────────────────┘      (任一步骤失败；current 不动)
 REJECTED_STALE(终态)：PRECHECK / VERIFIED→提交时发现 (generation,revision) ≤ 已提交高水位
```

| 状态                                              | 动作                                                                                                                                                                                                                                                                                                  | 进入条件             | 失败去向                                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------- |
| `PRECHECK`                                        | ① `verifySnapshot(staged)`；② `budget.verdict(build_id).ok`；③ 构建报告无「不完整」标记（§8.3）；④ 渲染产物自洽（`RELEASE.json.files` 与待写文件集合**恰好相同**，摘要复算相等）；⑤ 链接核对通过；⑥ `ApprovalGate` 核 `storage` 用途（local 豁免，ssh/cloudflare 必核）；⑦ `repair()` 已完成（§11.5） | 入口                 | ABORTED（错误码见 §12）                                                                     |
| `STAGED`                                          | 在 `S/.tmp-<nonce>/` 写全部文件（`O_EXCL`、mode 0600、逐个 fsync、再 fsync 目录）；写 `.tmp-<nonce>.owner`                                                                                                                                                                                            | PRECHECK 通过        | ABORTED（清理 tmp）                                                                         |
| `PREFIX_WRITTEN`                                  | **持 `S/.lock`**：确认 `S/releases/<release_id>` **不存在**（存在即 `E_RELEASE_EXISTS`，**绝不覆盖**）；`rename(.tmp-<nonce>, releases/<release_id>)`；fsync `releases/`                                                                                                                              | STAGED 完成          | ABORTED                                                                                     |
| `VERIFIED`                                        | 从磁盘重读 `releases/<release_id>`：文件集合恰好等于 `RELEASE.json.files`、每个摘要相等、`release_sha256` 复算相等；通过后设只读（文件 0444 / 目录 0555）                                                                                                                                             | 前缀已落盘           | ABORTED，并把该目录 `rename` 为 `releases/.quarantine-<release_id>-<nonce>`（不再可被指向） |
| `COMMITTING`（`VERIFIED` 内的子步骤，不单列状态） | 条件更新 `current`（§11.4）                                                                                                                                                                                                                                                                           | VERIFIED             | STALE → REJECTED_STALE；CAS 重试耗尽 → ABORTED（`E_CAS_EXHAUSTED`）                         |
| `COMMITTED`                                       | `current` 回读等于 `next`；构建 `build_close(outcome=published)`                                                                                                                                                                                                                                      | 提交成功             | —                                                                                           |
| `ABORTED`                                         | `current` **不变**；tmp 清理；`build_close(outcome=vetoed                                                                                                                                                                                                                                             | failed)`             | 任一前置失败                                                                                | —   |
| `REJECTED_STALE`                                  | `current` 不变；已写入的 `releases/<release_id>` 保留（不可变、可核对）但**不被指向**，`kw status` 报为孤儿                                                                                                                                                                                           | `(gen,rev)` ≤ 高水位 | —                                                                                           |

状态总数 = 7（PRECHECK、STAGED、PREFIX_WRITTEN、VERIFIED、COMMITTED、ABORTED、REJECTED_STALE）。

### 11.4 条件更新 `current`（与后端无关的协议；local 的实现）

```ts
interface PointerStore {
  read(): Promise<Pointer | null>; // null = 从未提交；解析失败抛 E_STORE_CORRUPT
  compareAndSet(
    expect: { absent: true } | { commit_seq: number },
    next: Pointer,
  ): Promise<{ ok: true } | { ok: false; actual: Pointer | null }>;
  highWaterMark(): Promise<{ generation: number; revision: number } | null>; // 来自 journal 的 done 行与 current 的最大值
}
```

Publisher 的提交循环（最多 5 次）：

```
loop:
  cur = store.read(); hwm = store.highWaterMark()
  if hwm != null and key(next) <= key(hwm)  -> REJECTED_STALE
  if cur != null and key(next) <= key(cur)  -> REJECTED_STALE
  next.commit_seq = (cur?.commit_seq ?? 0) + 1
  r = store.compareAndSet(cur ? {commit_seq: cur.commit_seq} : {absent: true}, next)
  if r.ok -> COMMITTED
  else cur = r.actual; continue                // 重读重比：旧快照在此被拒
5 次仍失败 -> ABORTED(E_CAS_EXHAUSTED)
```

`LocalPointerStore.compareAndSet`（**持 `S/.lock`**）：① 重新读 `current`，与 `expect` 比较，不符返回 `{ok:false, actual}`；② 追加 journal `{"t":"intent","commit_seq":n,"release_id":…,"generation":…,"revision":…,"release_sha256":…}`（`done` / `abort` 同样携带完整元组） 并 fsync；③ 写 `S/current.tmp-<nonce>` 并 fsync；④ **期望 `absent`**：`link(tmp, current)`（目标已存在则 `EEXIST` → 视为条件失败，回滚 intent 为 `abort`）后 `unlink(tmp)`；**期望 `commit_seq`**：`rename(tmp, current)`（同一文件系统内原子）；⑤ fsync `S/` 目录；⑥ 追加 journal `{"t":"done",…}` 并 fsync。**禁止**任何不经 ①–⑥ 的 `current` 写入（无条件 `rename`/`writeFile` 是变异锚点 M-UNCOND-CURRENT）。
**线性化点** = 步骤 ④（`link` / `rename` 使新 `current` 可见）。线性化点**之前**的任何失败 → ABORTED 且 `current` 字节不变；**之后**的失败（⑤⑥、回读、`build_close`、返回途中）一律按 `committed_unconfirmed` 对外表达，**禁止**返回「失败且指针不变」。**原子前置条件**：`compareAndSet` 的参数含 `{expect, next, require_hwm_lt: key(next)}`，三者（期望指针、历史高水位、待提交版本已验证标记）在**同一次持锁临界区**内一起检查：`current` 与 `expect` 不符 → 条件失败；`key(next) ≤ max(current, journal.done 高水位)` → `REJECTED_STALE`；`expect = absent` 但 journal 中存在任何 `done`（历史提交）→ `E_STORE_CORRUPT`（指针缺失不得当首次创建）；`next` 指向的 `releases/<id>` 必须已通过 VERIFIED。Publisher 提交循环里的 `read()`/`highWaterMark()` 只是建议性预检。暂存目录的 `OWNER` 文件**不放进暂存目录内**，写在同级 `S/.tmp-<nonce>.owner`，因此不会污染 `RELEASE.json` 的「恰好文件集合」。

**1b 实现的端口补全（只增不改）**：`compareAndSet(expect, next, proof)` 增第三参数 `proof`（`verifyPrefix` 签发的 VERIFIED 证明，`release_id` / `release_sha256` 必须与 `next` 一致，否则 `E_INTERNAL`）；锁内 `REJECTED_STALE` 以抛 `E_STALE_REJECTED` 表达；线性化点之后的失败抛 `PostLinearizationError`，由 Publisher 经 `afterCommitPoint` 统一归为 `committed_unconfirmed`；`PublishRequest = {rendered, snapshotDir, buildId, incomplete, backend}`，`PublishOutcome = committed | committed_unconfirmed | rejected_stale | aborted{code}`（其余失败不抛，以 `aborted` + 错误码返回，退出码由码表映射）；Publisher PRECHECK 自己调用 `budget.verdict`（只依赖 `verdict` / `closeBuild` 两个窄动作）；新增码 `E_BUDGET_VETO`(4)、`E_BUILD_INCOMPLETE`(5)、`E_RENDER_INCONSISTENT`(5)、`E_PAGE_UNKNOWN`(7)、`E_FACT_UNKNOWN`(7)。`compareAndSet` 持锁后先执行与 `repair()` 相同的残局收拾（回收崩溃持有者后），再做原子前置条件检查。

**同文件系统要求**：`current.tmp-*` 与 `current` 同目录；`.tmp-<nonce>` 与 `releases/` 同一挂载点——启动时校验 `S` 下 `st_dev` 一致，不同则 `E_STORE_FS`（拒绝，不退化为拷贝）。

### 11.5 崩溃恢复：`inspect()`（只读）与 `repair()`（改写）分开

`inspect()` 只读磁盘并报告（`kw status` 只调它，**不持锁、不改任何东西**）；`repair()` 持 `S/.lock`，只在 `kw build` / 发布开头执行，做下表的修复动作。二者是两个端口方法，`status` 拿不到 `repair`。

| 崩溃点                                                                                                                                                         | 磁盘现场                                                                                                                                          | 恢复动作                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C0 STAGED 中                                                                                                                                                   | `S/.tmp-<nonce>/` 与其 `.tmp-<nonce>.owner`（**先于暂存目录创建**，用 link 原子出现）                                                             | 仅当 owner 可解析且 pid 已死 → 删除；owner 缺失 / 不可解析 / pid 活着 → **不删**（无年龄规则），`inspect` 报 `tmp_unclassified`                                                                                            |
| C1 PREFIX_WRITTEN 后、提交前                                                                                                                                   | `releases/<id>` 完整但未被 `current` 指向                                                                                                         | 保留；`kw status` 报 `orphan_releases`；不删除；下次构建用新修订号                                                                                                                                                         |
| C2 intent 已写，`current` 尚未换                                                                                                                               | journal 末条 `intent` 无 `done`，`current.release_id ≠ intent.release_id`                                                                         | 追加 `abort`；删除 `current.tmp-*`                                                                                                                                                                                         |
| C3 `current` 已换，`done` 未写                                                                                                                                 | journal 末条 `intent` 无 `done`，`current` 的 `{release_id, generation, revision, release_sha256, commit_seq}` **整组**等于 intent 记录的同名字段 | 追加 `done`；**任一字段不符 → `E_STORE_CORRUPT`**（不按 release_id 猜）                                                                                                                                                    |
| C4 `done` 之后                                                                                                                                                 | —                                                                                                                                                 | 无                                                                                                                                                                                                                         |
| C3' `current` 已换、`done` 未写，且**同一进程内**后续 I/O 失败（目录 fsync / 写 done / 回读 / `build_close`）                                                  | 线性化点已过                                                                                                                                      | **不得返回普通失败**：`PublishOutcome = {kind:'committed_unconfirmed', release_id}`，CLI 退出码 7 + 提示 `E_COMMIT_UNKNOWN`；重查后以 `current` 为准（`inspect` 显示 `current == candidate` 即已提交，`repair` 补 `done`） |
| C5 journal 末行撕裂                                                                                                                                            | 末行无 `\n`                                                                                                                                       | 撕裂行移到 `journal.jsonl.torn-<ts>`（它描述的动作必未完成或可由 current 反推：按 C2/C3 判定上一条 intent）                                                                                                                |
| X1 `current` 不可解析 / 与 journal 最后一条 `done` 的元组不一致且不是 C3 / 指向的版本缺失或清单不符 / `current` 的 `(generation,revision)` 小于 journal 高水位 | —                                                                                                                                                 | **不自动修复**，`E_STORE_CORRUPT`（退出码 7）；`status` 显示 `corrupt`                                                                                                                                                     |
| X2 `current` 缺失但 journal 有 `done`                                                                                                                          | 指针被删                                                                                                                                          | `E_STORE_CORRUPT`；**不当作首次创建**（高水位仍在，防回退）                                                                                                                                                                |

### 11.6 回退拒绝

提交序 `(generation, revision)` 必须**严格大于** `max(current, journal.done 高水位)`。因此：旧快照（小代际）晚完成 → 拒；同代际更低修订 → 拒（分配器单调，正常不会发生，仍须拒）；两个发布者交错（g8、g9 先后分配，g9 先提交，g8 后提交）→ g8 `REJECTED_STALE`。同快照重建（同代际、更高修订）允许提交，且**不覆盖**旧修订目录。

### 11.7 读者固定版本（`ReleaseReader`）

```ts
interface ReleaseReader {
  open(opts?: { release_id?: string }): Promise<ReleaseHandle>; // 缺省读一次 current；显式 id 不读 current
}
interface ReleaseHandle {
  readonly release_id: string;
  readonly snapshot_created_at: string;
  readPage(logical_id: string): Promise<{ text: string; release_id: string }>; // 逻辑 id 经 RELEASE.json 解析，禁止路径
  readFact(fact_id: string): Promise<FactRecord>;
  close(): Promise<void>;
}
```

- **读取资格**：`open()` 缺省取 `current`；显式 `release_id` 必须是**已提交历史**——journal 中存在该 release 的 `done` 行，或它就是 `current` 指向的版本（覆盖 C3：`current` 已换而 `done` 未写时以 `current` 为准）。`PREFIX_WRITTEN` 之后未提交的目录、`REJECTED_STALE` 孤儿、`.quarantine-*` 一律 `E_RELEASE_UNPUBLISHED`。
- **信任锚与读时完整性（修订新增）**：提交元组 `{release_id, generation, revision, release_sha256}`（来自 journal 的 `done` 行或 `current`）是信任锚。`open` 读 `RELEASE.json` 后须核对：其 `release_sha256` 字段与**自身复算值**相等，**且**与信任锚里的 `release_sha256` 相等（只自洽不够：页面与清单被一起重写后仍自洽，但与信任锚不符 → `E_RELEASE_TAMPERED`）；显式 `release_id` 取该版本 `done` 行的元组（C3：`done` 未写而它就是 `current` 指向的版本时，取 `current` 的元组）。`readPage` 与 `readFact` **都**只解析「刚按 `RELEASE.json.files` 摘要校验通过的那一份字节」（`readFact` 校验并解析 `facts.json`，不得跳过校验或另读一次）；打开之后单独改动 `facts.json` 再 `readFact` → `E_RELEASE_TAMPERED`，不返回任何事实。
- `open` 先写**租约**（`S/leases/<release_id>/<nonce>`，内容 `{pid, host, expires_at: now+10min}`），再读 `RELEASE.json` 并校验；之后**不再读 `current`**；每次 `readPage` 按 `RELEASE.json.files` 的摘要校验页面（不符 `E_RELEASE_TAMPERED`）；版本目录缺失 → `E_RELEASE_GONE`，**报错不换版**。租约每 60s 续期，`close` 删除。
- 留存规则（本块**不删除任何版本**，规则供后续 GC 实现与测试）：版本可被回收当且仅当：不是 `current`；不在最新 `keep_releases` 个之内；无未过期租约。
- 读者读到一半、`current` 被切换或同快照被重建：读者继续读已打开的版本，字节不变（版本目录不可改写 + 校验）。

---

## 12. CLI（第 1 块范围）

全局：`--config <path>`（缺省：环境变量 `KW_CONFIG`，再缺省 `./kw.yaml`；都没有 → 退出码 2）、`--json`（机器可读输出到 stdout；人读输出缺省）。**stdout 不输出语料内容**；错误只带 `code` 与键路径。

### 12.1 `kw init --name <project> [--out <path>] [--fixture] [--force]`

生成 `kw.yaml` 骨架（缺省 `~/.kw/<name>/kw.yaml`，经 PathGuard：写入工具仓库树 → 退出码 3）。不联网、不读语料。骨架含全部第 1 块字段与注释，非 fixture 骨架带 `TODO` 占位（`sources[].root: ""`），**故意无法通过校验**直到填写；`--fixture` 骨架指向 `examples/synthetic/`、`corpus: fixture`、`adapter: fake`，**可直接 `kw build`**。交互式逐项提问不在第 1 块（第 7 块）。

| 退出码 | 条件                                                          |
| ------ | ------------------------------------------------------------- |
| 0      | 已写入                                                        |
| 2      | 缺 `--name` / 名称不合规 / 目标已存在且无 `--force`           |
| 3      | `E_PATH_IN_TOOL_REPO` / `E_PATH_IN_GIT_TREE` / `E_PATH_PERMS` |

### 12.2 `kw build [--rebuild <snapshot_id>] [--estimate]`（第 1b；**只接 fake**）

执行 §8.1 全流程。`--estimate`：只做步骤 1 与 §7.7 估算，打印，退出 0（超预算 4）。`--rebuild`：复用已封存快照（先 `verifySnapshot`），分配新修订号；结构化解析参数取自清单 `sources[].parse`（§3.5），当前配置中同名参数与之不同时**仍按清单**解析，并在构建报告里计数 `parse_params_drift`（不静默、不拒绝；改参数要生效须重新冻结，得到新快照）。成功输出：`release_id`、事实计数（四状态）、缺口计数、用量（本构建 / 今日 / 上限）。

| 退出码 | 条件                                                                                                                                                                           |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0      | 已发布（`COMMITTED`）                                                                                                                                                          |
| 1      | 未预期内部错误（不发布）                                                                                                                                                       |
| 2      | 配置无效 / 一半配置 / 密钥字面量 / YAML 特性 / `E_SOURCE_OVERLAP` / `E_PATH_OVERLAP` / 参数错误                                                                                |
| 3      | 策略拒绝：审批缺失或目的地不符、夹具条件不满足、适配器 / 后端本块不可用、实验适配器、无上界适配器、PathGuard、权限、冻结题集摘要不符（`E_EVAL_QUESTIONS_DIGEST`）              |
| 4      | 预算：拒绝预留导致停机、否决发布（`E_BUDGET_VETO`）、账本损坏、`--estimate` 的构建/每日/单次调用任一上限超限                                                                   |
| 5      | 构建不完整：失败率超阈、策略拒绝连续停机、渲染失败（悬空链接 / 超大单元 / 产物自检不符 `E_RENDER_INCONSISTENT`）、构建报告带不完整标记（`E_BUILD_INCOMPLETE`）、文件拒收率超阈 |
| 6      | 完整性：快照未封存 / 清单不符 / 多文件 / 竞态 / 扫描失败                                                                                                                       |
| 7      | 发布：`E_COMMIT_UNKNOWN`、`REJECTED_STALE`、`E_STORE_CORRUPT`、`E_RELEASE_EXISTS`、`E_CAS_EXHAUSTED`、锁超时                                                                   |
| 8      | 另一个构建持有 `build.lock`                                                                                                                                                    |

**非 0 退出保证 `current` 未被改动，唯一例外是退出码 7 的 `E_COMMIT_UNKNOWN`（提交点已过、后续 I/O 失败，`current` 可能已指向新版；以 `kw status` 重查为准）**。

### 12.3 `kw status`

只读：配置有效性（含 `source_not_allowed` 提示）、当前 `release_id` / 快照 id / 代际 / 修订 / 快照时间、事实四状态计数、缺口计数、用量（今日 / 上限 / 最近构建）、**孤儿版本数、tmp 残留、journal 未决项、陈旧锁**、防御范围声明（§3.6）与审批声明（「登记是审批记录，不是对供应商留存的技术证明」）。`status` **不改任何东西**（只读 `recover` 的预检，不执行恢复）。

| 退出码 | 条件                         |
| ------ | ---------------------------- |
| 0      | 配置有效且存在有效 `current` |
| 2      | 配置无效                     |
| 7      | `E_STORE_CORRUPT`            |
| 9      | 配置有效，尚无任何已发布版本 |

`kw eval` / `kw export` 命令名保留，第 1 块执行即退出码 3（`E_REFUSED: not implemented in block 1`）。

---

## 13. 第 1 块必过失败用例（§13 的 8 组）

### 13.0 变异锚点机制

**等价变异防护**：每个锚点必须有一条**见证用例**——仅变异该锚点即变红，且输入不会被其他检查同样拦住（匹配器级单测 T1.0、对 `compareAndSet` 的两发布者读到同一旧指针后的确定性交错 T6.3、直接调用被变异函数的单元测试）。M-STALE-CHECK 与 M-UNCOND-CURRENT 各用独立见证（前者保留 CAS 只去掉序 / 高水位比较，后者保留比较只去掉 CAS）。判红必须是**业务断言失败**（报告具体失败用例名），编译错误 / 发现失败 / 沙箱错误不算红。T1.2 的断言基于 `RecordingFs` 记录的**请求路径 + 对象身份（dev/ino）+ 读字节数**，不是在日志里找字面字符串。

每个被「移除」的检查都实现在**一个具名函数**里，函数首行带注释 `// MUTATION-ANCHOR: <ID>`；变异脚本（bash，在临时副本上操作）把该函数体替换为放行版本（每个替换**恰好命中一次**，否则脚本失败），然后跑对应用例，**期望变红**；脚本先在未变异副本上跑基线（必须绿），结束用 `cmp` 还原核对。锚点 ID 与位置见 §13.2。用例按「块」列划入 1a / 1b。

### 13.1 用例表

「必须出现的失败」= 用例必须断言的**具体**结果（错误 `code`、计数、`current` 不变、`FsPort.open` 调用清单等）；不得只断言「抛了错」。

| 用例   | 组  | 输入                                                                                                                                                                 | 被移除的检查（变异 ID）                                                             | 必须出现的失败 / 断言                                                                                                                                                                                                                                                     | 块                                                                          |
| ------ | --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| T1.0   | 1   | 直接对 `matchAuthorized(path 列表)` 单测：`/c/docs-private/x.md`、`/c/docs/../x`、`/c/docs/.env`，不经枚举                                                           | M-WL-COMPONENT（见证输入：匹配器级，必经该检查）                                    | 前缀相似 / 点文件 / `..` 一律不授权                                                                                                                                                                                                                                       | 1a                                                                          |
| T1.1   | 1   | 根 `/c/docs`，同级有 `/c/docs-private/secret.md`，`include: ['**/*.md']`；根为 `docs`                                                                                | 按组件匹配改成字符串前缀（M-WL-COMPONENT）                                          | `RecordingFs` 记录中**没有**对 `docs-private` 下任何路径的 `lstat/open/readdir`；清单不含其文件；`secret.md` 内容的合成标记不出现在任何输出                                                                                                                               | 1a                                                                          |
| T1.2   | 1   | 枚举后、`lstat` 前，把 `docs/a/` 换成指向 `/outside` 的符号链接（用 `RecordingFs` 的钩子在 `readdir` 返回后触发）                                                    | 逐级 `lstat` 拒链接（M-WL-SYMLINK-DIR）                                             | 该文件 `E_SYMLINK`；记录中**没有**对 `/outside/**` 的 `open`；快照仍可封存（该文件进 `rejected`）                                                                                                                                                                         | 1a                                                                          |
| T1.3   | 1   | 钩子：**最后一次祖先 `lstat` 之后、`open` 之前**换父目录为外链                                                                                                       | 读前祖先身份复核（M-WL-RECHECK）                                                    | 文件 `E_RACE`；**读取字节数 = 0**（`RecordingFs.bytesRead`）；构建以退出码 6 失败；**不断言「未 open」**                                                                                                                                                                  | 1a                                                                          |
| T1.4   | 1   | 白名单内路径是符号链接文件 / FIFO / 目录名形如 `x.md`                                                                                                                | 常规文件检查（M-WL-REGULAR）                                                        | 符号链接 `E_SYMLINK`；FIFO / 目录从不 `open`（FIFO 否则会阻塞，测试带超时）；清单不含                                                                                                                                                                                     | 1a                                                                          |
| T0.1   | 1   | 已存在的 `usage.jsonl` 是符号链接 / 0644 / 非常规文件；`storage.local.root` 权限 0755 或祖先组可写                                                                   | PathGuard 叶子与根检查（M-PATH-LEAF）                                               | `E_PATH_LEAF` / `E_PATH_PERMS`，**该路径未被打开**（RecordingFs 断言）                                                                                                                                                                                                    | 1a                                                                          |
| T0.2   | 1   | JSON 成员名 / CSV 表头含合成敏感标记                                                                                                                                 | 结构名扫描（M-SCAN-NAMES）                                                          | 文件 `structure_name_sensitive` 拒收；标记不出现在任何输出                                                                                                                                                                                                                | 1a                                                                          |
| T0.3   | 1   | `corpus: real` + 完整 fake 审批；`corpus: fixture` 但 `fake.script` 在 fixture root 之外                                                                             | X1 / X2（M-CFG-FIXTURE）                                                            | `E_CORPUS_REAL_UNAVAILABLE` / `E_FIXTURE_CONDITION`，退出码 3                                                                                                                                                                                                             | 1a                                                                          |
| T1.5   | 1   | 类别不在 `allow_categories` 的源                                                                                                                                     | 类别交集（M-WL-CATEGORY）                                                           | 该源任何路径都未被 `readdir`/`open`；`status` 提示 `source_not_allowed`                                                                                                                                                                                                   | 1a                                                                          |
| T1.6   | 1   | 点文件 `.env`，`include: ['**/*']`                                                                                                                                   | 点文件规则（M-WL-DOTFILE）                                                          | 不被匹配，未被 `lstat` 以外的调用触及                                                                                                                                                                                                                                     | 1a                                                                          |
| T2.1   | 2   | 封存后改动 `staged/<id>/files/a.md` 的 1 字节，再调用切块                                                                                                            | 入口 `verifySnapshot`（M-SNAP-VERIFY）                                              | `E_SNAPSHOT_MISMATCH`，退出码 6，无切块输出；**v3 用例：扫描后替换字节**                                                                                                                                                                                                  | 1a                                                                          |
| T2.2   | 2   | 扫描后、写冻结前，源文件被替换为含另一内容（`RecordingFs` 钩子）；冻结用的字节必须仍是**已扫描的那份**（读一次）                                                     | 「读一次，扫描 / 冻结 / 摘要同一份字节」（M-SNAP-READONCE：改为第二次从源路径读取） | `staged` 中文件摘要 = 扫描时字节的摘要；换入内容不出现；或检测到 identity 变化 → `E_RACE`                                                                                                                                                                                 | 1a                                                                          |
| T2.3   | 2   | 封存后 `staged/<id>/files/` 多出 `extra.md`                                                                                                                          | 恰好核对：多文件（M-SNAP-EXTRA）                                                    | `E_SNAPSHOT_EXTRA_FILE`；Publisher 入口同样拒（1b 再验）                                                                                                                                                                                                                  | 1a                                                                          |
| T2.4   | 2   | 封存后少一个文件 / `MANIFEST.json` 摘要被篡改                                                                                                                        | 恰好核对（M-SNAP-VERIFY）                                                           | `E_SNAPSHOT_MISSING_FILE` / `E_SNAPSHOT_MISMATCH`                                                                                                                                                                                                                         | 1a                                                                          |
| T2.5   | 2   | 复制第 k 个文件后注入失败（同步中断），k 取首 / 中 / 末                                                                                                              | 封存即「最终名目录重命名」（M-SNAP-SEAL：改为边写边在最终名下建目录）               | 存在 `*.partial/`、**不存在**最终名目录与 `MANIFEST.json`；`Pipeline` 拒绝（`E_SNAPSHOT_UNSEALED`）；1b 追加断言（两步）：注入失败的那次 `build` 退出 1（非 `KwError`），`current` 不变；随后对该未封存快照 `--rebuild` 退出 6（`E_SNAPSHOT_UNSEALED`），`current` 仍不变 | 1a / 1b                                                                     |
| T2.6   | 2   | 扫描器抛错 / 规则文件损坏                                                                                                                                            | 扫描失败即停（M-SCAN-FAILCLOSED）                                                   | `E_SCAN_FAILED`，退出码 6，无任何冻结输出                                                                                                                                                                                                                                 | 1a                                                                          |
| T2.7   | 2   | 文件含合成密钥串（`AKIA…` 假值），`on_hit: redact`                                                                                                                   | 扫描脱敏（M-SCAN-REDACT）                                                           | 冻结文件中**不含**该串；`redactions[]` 计数 ≥ 1；日志与错误输出不含原值                                                                                                                                                                                                   | 1a                                                                          |
| T3.1   | 3   | CSV 两行展示键相同，`duplicate_key: reject`                                                                                                                          | 重复键规则（M-LOC-DUPKEY）                                                          | 文件 `rejected: duplicate_business_key`，**零事实**；`disambiguate` 时实体键带 `#<record_index>` 且两条证据区间不同                                                                                                                                                       | 1a                                                                          |
| T3.2   | 3   | JSON `{"a":1,"a":2}`                                                                                                                                                 | 重复成员检测（M-LOC-JSONDUP）                                                       | `json_duplicate_member`，文件拒收，零事实                                                                                                                                                                                                                                 | 1a                                                                          |
| T3.3   | 3   | 两条记录展示键各被脱敏成同一占位                                                                                                                                     | 脱敏键碰撞规则（M-LOC-REDKEY）                                                      | 实体键 = `r:<file_id>:#<record_index>`，二者不相等；每条证据 `locator` 不同；不出现把二者合并的事实                                                                                                                                                                       | 1a                                                                          |
| T3.4   | 3   | JSON 值原文为 4 个 `\uXXXX` 转义（解码为「中文测试」，含引号 token 共 26 字节），另一例含代理对转义（U+1F600）                                                       | 逐字校验对象 = 解码值（M-VER-DECODED）                                              | 引文 `中文测试` 通过，`value_span` 覆盖 26 字节 token，`dec` 区间为 4 个标量；字面转义文本拒收 `quote_not_found`；代理对样例的标量区间与字节区间分别断言                                                                                                                  | 1a                                                                          |
| T3.5   | 3   | CSV 字段 `"a ""b"" c"`，引文 `a "b" c` / 引文 `a ""b"" c`                                                                                                            | 同上                                                                                | 前者通过且 `value_span` 含翻倍引号；后者拒收                                                                                                                                                                                                                              | 1a                                                                          |
| T3.6   | 3   | CSV 跨行引号字段（含 CRLF 与 LF 各一）；其后记录的同名值                                                                                                             | 跨行解析与记录序号（M-LOC-MULTILINE：改用文本行号）                                 | `record_index` 以记录计、不以行计；引文跨行字段内通过；不会命中下一记录同值；`csv_mixed_eol` 拒绝混用文件                                                                                                                                                                 | 1a                                                                          |
| T3.7   | 3   | CSV 重复表头 `a,a`                                                                                                                                                   | 重复表头检测（M-LOC-DUPHEADER）                                                     | `csv_duplicate_header`，文件拒收                                                                                                                                                                                                                                          | 1a                                                                          |
| T3.8   | 3   | 引文恰等于表头名（`status`），而值中无此文本                                                                                                                         | 表头只作上下文（M-LOC-HEADER）                                                      | `quote_not_found`；不出事实                                                                                                                                                                                                                                               | 1a                                                                          |
| T3.9   | 3   | 同一字段值中引文出现两次                                                                                                                                             | 恰好一处（M-VER-UNIQUE）                                                            | `quote_ambiguous`，丢弃并计数                                                                                                                                                                                                                                             | 1a                                                                          |
| T3.10  | 3   | 结构化文件脱敏后再解析结构不同（构造脱敏器 bug 的 stub）                                                                                                             | 脱敏后结构复核（M-SCAN-STRUCT）                                                     | `redaction_broke_structure`，文件拒收                                                                                                                                                                                                                                     | 1a                                                                          |
| T3.11  | 3   | Markdown：引文跨两个块 / 引文只在围栏代码块里的伪标题行                                                                                                              | 块内定位（M-VER-INCHUNK）                                                           | `quote_not_found` / 伪标题不切块                                                                                                                                                                                                                                          | 1a                                                                          |
| T3.12  | 3   | （修订新增）封存含 CSV（`delimiter` / `header` / `key_column`）与 JSON（`records_pointer` / `key_pointer`）的快照；改动配置里这些参数、**不改任何字节**，`--rebuild` | 解析参数绑定（M-REBUILD-PARSE：用当前配置解析）                                     | 重建得到的每条 `locator` / `record_index` / 实体键与首次构建逐一相同；报告含 `parse_params_drift` 计数；缺 `parse` 的 1a 清单 `--rebuild` → `E_SNAPSHOT_MISMATCH`                                                                                                         | 1b                                                                          |
| T4.1   | 4   | fake 判定器对该候选判 `statement: unsupported`（引文真实存在、结论为假）                                                                                             | 语义判定步骤（M-JUDGE-SKIP：跳过判定）                                              | 候选**不**进入 `Merger` 输入（`Merger` 收到的记录集不含它）；缺口 `semantic_unsupported` +1；对应事实不出现                                                                                                                                                               | 1a                                                                          |
| T4.2   | 4   | 判定 `value: partial`                                                                                                                                                | 同上                                                                                | 整条丢弃；缺口计数 +1                                                                                                                                                                                                                                                     | 1a                                                                          |
| T4.3   | 4   | `effective` 判 `supported` 但 `effective_date: partial`                                                                                                              | 日期降级（M-JUDGE-DATE）                                                            | 只去掉日期，`has_effective_statement=true`，仍可 current（无其他阻断）；另一例 `effective: unsupported` ⇒ `unconfirmed(no_effective_statement)`（R6）                                                                                                                     | 1a                                                                          |
| T4.4   | 4   | 引文含「草案」/ `proposed`                                                                                                                                           | 否定/草案词表（M-HEDGE）                                                            | `hedged=true`；结果 `unconfirmed(hedged)`，且不使他值被取代                                                                                                                                                                                                               | 1a                                                                          |
| T4.5   | 4   | 给 `Merger` 一条被改动 `mac` 的记录 / 未经 Verifier 构造的记录                                                                                                       | 签发校验（M-MERGE-MAC）                                                             | `E_RECORD_UNSIGNED`，整次合并失败                                                                                                                                                                                                                                         | 1a                                                                          |
| T4.7   | 4   | 引文真实、值真实，但挂到另一个实体（fake 判定器 `entity: unsupported`）                                                                                              | 归属判定（M-JUDGE-ENTITY）                                                          | 整条丢弃 + `RejectedHint`；不出事实                                                                                                                                                                                                                                       | 1a                                                                          |
| T4.8   | 4   | 引文是会议日期，`effective: unsupported`                                                                                                                             | 生效判定（M-JUDGE-EFFECTIVE）                                                       | `has_effective_statement=false` → `unconfirmed(no_effective_statement)`                                                                                                                                                                                                   | 1a                                                                          |
| T4.9   | 4   | 「即日起启用」无日期、`effective: supported`                                                                                                                         | 日期与生效分离                                                                      | 记录 `eff`=true，可 current（无其他阻断时）                                                                                                                                                                                                                               | 1a                                                                          |
| T4.10  | 4   | 取代引文提到 A，候选 `target_value` 填 B（`supersedes_target: unsupported`）                                                                                         | 取代目标判定（M-JUDGE-SUPTARGET）                                                   | 取代边被丢弃，B 不变 `superseded`                                                                                                                                                                                                                                         | 1a                                                                          |
| T4.6   | 4   | fake 判定器返回缺字段的 verdicts                                                                                                                                     | 判定器契约（M-JUDGE-COVER）                                                         | `E_JUDGE_INCOMPLETE`；fake 与真判定器同样被拒（LSP）                                                                                                                                                                                                                      | 1a                                                                          |
| T5.1   | 5   | 高权威（90）源中的最新「生效」声明，其引文被改写使 `quote_not_found`；低权威（50）源有旧值且 explicit                                                                | 候选拒收提示（M-HINT：不产生 RejectedHint）                                         | 事实**不是** current：`unconfirmed(shadowed_by_unverified)`；**v3 用例：最新权威证据不可见**                                                                                                                                                                              | 1a                                                                          |
| T5.2   | 5   | 第一次构建发布 current；第二次构建中贡献块所在文件：(a) 被拒（重复键）(b) 被删 (c) 抽取失败 (d) 策略拒绝                                                             | 丢源输入（M-LOST：`computeLostSources` 返回空）                                     | 四种情形事实都**不是** current：`unconfirmed(lost_source)`；各自单独成例                                                                                                                                                                                                  | 1a（库级，用上一版 `contrib.json` 夹具）/ 1b（两次构建端到端）              |
| T5.3   | 5   | 贡献块所在文件改名（内容相同）                                                                                                                                       | 改名映射（M-RENAME）                                                                | **不**触发 lost：仍可为 current；若改名同时改了内容 → 视为删除 → `lost_source`                                                                                                                                                                                            | 1a                                                                          |
| T5.4   | 5   | 记录集随机 + 任意非空 `lost`                                                                                                                                         | （性质 PM6）                                                                        | 无 current 行                                                                                                                                                                                                                                                             | 1a                                                                          |
| T6.1   | 6   | 在 STAGED / PREFIX_WRITTEN / VERIFIED / 提交的 intent 后 / `rename` 前 各注入失败或杀进程                                                                            | 提交前「全部前置成功」（M-PUB-ORDER：先切 current 后核清单）                        | 每个点：`current` 字节与之前**完全相同**；恢复后（§11.5）状态符合表；退出码 7 或 6                                                                                                                                                                                        | 1b                                                                          |
| T6.2   | 6   | 先发布 (g5,r0)，再发布 (g4,r0)                                                                                                                                       | 回退拒绝（M-UNCOND-CURRENT / M-STALE-CHECK）                                        | `REJECTED_STALE`，`E_STALE_REJECTED`，`current` 仍为 g5；`releases/g4…` 存在但未被指向                                                                                                                                                                                    | 1b                                                                          |
| T6.3   | 6   | **CAS 独立见证**：g8、g9 都读到 current=g7；**g8 先提交**；之后 g9 用旧 `expect=g7` 提交（g9 > 高水位）                                                              | CAS（M-UNCOND-CURRENT）                                                             | 条件失败，`current` 仍为 g8、字节不动；删除 CAS 则 g9 被提前提交而变红。另：g9 先提交、g8 后到（期望正确但版本低于高水位）→ `REJECTED_STALE`（这条见证 M-STALE-CHECK，与 CAS 独立）；两个子进程版本断言提交序列严格单调                                                   | 1b                                                                          |
| T6.4   | 6   | 读者 `open` 版本 X 并读到一半；同快照重建发布 X.r1 并切 `current`；再读 X 其余页面                                                                                   | 版本目录不可改写 + 读者固定（M-READER-PIN：读者每次重读 `current`）                 | 读者后续每页**字节与摘要不变**，`release_id` 仍为 X；X 目录无任何文件被修改（逐文件摘要对比）；对已存在目录再发布同 id → `E_RELEASE_EXISTS`                                                                                                                               | 1b                                                                          |
| T6.5   | 6   | `current` 被删 / 被写坏                                                                                                                                              | 高水位与损坏拒绝（M-STORE-CORRUPT）                                                 | 发布 `E_STORE_CORRUPT`，退出码 7，**不当首次创建**；`status` 显示 corrupt                                                                                                                                                                                                 | 1b                                                                          |
| T6.6   | 6   | 崩溃点 C2 / C3 重启后                                                                                                                                                | `repair()`（M-RECOVER）                                                             | C2 → journal `abort`、`current` 不变；C3 → journal `done`、`current` 指向新版；二者之后均可继续发布                                                                                                                                                                       | 1b                                                                          |
| T6.7   | 6   | `current` 暂存文件与 `current` 不同挂载点（用 stub FsPort）                                                                                                          | 同文件系统检查（M-SAMEFS）                                                          | `E_STORE_FS`，拒绝，不降级拷贝                                                                                                                                                                                                                                            | 1b                                                                          |
| T6.9   | 6   | 显式 `open(release_id)`：(a) PREFIX_WRITTEN 后未提交的完整目录 (b) REJECTED_STALE 孤儿 (c) 已提交的历史修订                                                          | 读取资格（M-READ-ELIGIBLE）                                                         | (a)(b) `E_RELEASE_UNPUBLISHED`；(c) 成功                                                                                                                                                                                                                                  | 1b                                                                          |
| T6.10  | 6   | 在线性化点之后逐一注入 fsync 目录 / 写 done / 回读 / build_close 失败                                                                                                | 线性化点语义（M-COMMIT-UNKNOWN）                                                    | 返回 `committed_unconfirmed`，退出码 7 `E_COMMIT_UNKNOWN`；`inspect` 与 `current` 一致；**不得**返回「指针不变」                                                                                                                                                          | 1b                                                                          |
| T6.8   | 6   | 版本目录内被篡改一个页面后 `open` + `readPage`                                                                                                                       | 读时摘要校验（M-READ-VERIFY）                                                       | `E_RELEASE_TAMPERED`                                                                                                                                                                                                                                                      | 1b                                                                          |
| T6.11  | 6   | （修订新增）同时重写某已提交版本的页面与 `RELEASE.json`（含其 `release_sha256`，内部自洽）后 `open`                                                                  | 信任锚核对（M-READ-ANCHOR：只做自洽校验）                                           | `E_RELEASE_TAMPERED`；未重写的版本照常 `open`                                                                                                                                                                                                                             | 1b                                                                          |
| T6.12  | 6   | （修订新增）`open` 成功后单独改写 `facts.json`，再 `readFact`                                                                                                        | `readFact` 读时摘要校验（M-READ-FACT）                                              | `E_RELEASE_TAMPERED`，不返回事实；同一版本未改动时 `readFact` 的结果与 `facts.json` 解析值逐字段相等                                                                                                                                                                      | 1b                                                                          |
| T7.1   | 7   | `build_max=1000`，已用 0；两个并发调用各需 800                                                                                                                       | 原子预留（M-BUDGET-RESERVE：先调用后记账）                                          | **恰有一个**预留成功；另一个 `Denied(build)`；适配器调用次数 = 1；构建停机，退出码 4，不发布                                                                                                                                                                              | 1b                                                                          |
| T7.2   | 7   | fake 适配器 `hang` → 超时                                                                                                                                            | 超时不释放（M-BUDGET-TIMEOUT：超时时返还预留）                                      | 该预留 `charged = reserved`；紧接着同量级预留被拒；账本 `reason=timeout_full`                                                                                                                                                                                             | 1b                                                                          |
| T7.3   | 7   | `retryable` 连续 3 次，`max_attempts=3`，预算只够 2 次                                                                                                               | 重试计入（M-BUDGET-RETRY：重试复用首次预留）                                        | 第 3 次预留 `Denied`；该块失败；`denied` 在抽取阶段 → 否决发布；总计量 = 2 次预留                                                                                                                                                                                         | 1b                                                                          |
| T7.4   | 7   | fake 报告 usage 大于预留                                                                                                                                             | 超额检测（M-BUDGET-OVERRUN）                                                        | `settle.reason=overrun`；`verdict.violations ∋ overrun`；`kw build` 退出码 4，`current` 不变                                                                                                                                                                              | 1b                                                                          |
| T7.5   | 7   | 两个**进程**共享 `data_dir`，每日上限只够其一                                                                                                                        | 跨进程账本（M-LEDGER-LOCK：去掉锁）                                                 | 合计 `charged ≤ daily_max`；第二个进程的预留 `Denied(daily)`                                                                                                                                                                                                              | 1b                                                                          |
| T7.6   | 7   | 进程在 reserve 后 settle 前被杀；重启后再预留                                                                                                                        | 崩溃遗留全额计入（M-BUDGET-CRASH：按 0 计）                                         | 遗留预留仍占额度；`unsettled` 只在**其所属构建**判违规                                                                                                                                                                                                                    | 1b                                                                          |
| T7.7   | 7   | 跨午夜：预留于 23:59，结算于 00:01                                                                                                                                   | 日归属（M-BUDGET-DAY）                                                              | 额度记在 23:59 所属日；00:01 的新预留算新一天；时钟回拨不重置（`day = max`）                                                                                                                                                                                              | 1b                                                                          |
| T7.8   | 7   | `usage_unknown` / 适配器 `bound: none` + 真语料                                                                                                                      | 保守记账 / 无上界拒绝（M-BUDGET-UNKNOWN）                                           | 按预留全额；`E_ADAPTER_NO_BOUND`（退出码 3）                                                                                                                                                                                                                              | 1b                                                                          |
| T7.9   | 7   | (a) 持裸适配器、无 voucher 调用 (b) 同一 voucher 消费两次                                                                                                            | voucher 单次消费（M-BUDGET-BYPASS）                                                 | (a) `protocol_error: no_voucher`，未发送；(b) `voucher_reused` + `violation(double_dispatch)` → 否决发布                                                                                                                                                                  | 1b                                                                          |
| T7.10  | 7   | 账本哈希链被改 / 中间行损坏 / 撕裂末行                                                                                                                               | 账本校验（M-LEDGER-CHAIN）                                                          | 损坏 → `E_LEDGER_CORRUPT`、退出码 4、零调用；撕裂末行 → 按 §7.4 处理后继续                                                                                                                                                                                                | 1b                                                                          |
| T7.11a | 7   | 批准 A 后配置改投 B / 审批过期 / 缺用途                                                                                                                              | 构建前核对（M-APPROVAL-BUILD）                                                      | `E_APPROVAL_DESTINATION`，适配器**未被构造**                                                                                                                                                                                                                              | 1b                                                                          |
| T7.11b | 7   | (a) 构建前通过后目的地被改为 B；(b) 已批准的 A 返回 3xx 指向 B                                                                                                       | 发送前核对与禁重定向（M-APPROVAL-SEND）                                             | (a) `denied(approval)`，适配器未调用，零外发；(b) A 可收到请求，**B 收到零请求零字节**，适配器返回 `redirect_blocked`；(a)(b) 各有变异见证                                                                                                                                | 1b                                                                          |
| T7.12  | 7   | 核对 / 整理阶段（非抽取）预算被拒                                                                                                                                    | `denied_phase`（M-VERDICT-PHASE）                                                   | 否决发布，退出码 4                                                                                                                                                                                                                                                        | 1b                                                                          |
| T8     | 8   | 对以上每个 M-* 锚点各跑一次变异                                                                                                                                      | —                                                                                   | 每个变异使其对应用例（见 §13.2）**至少一个**变红；脚本基线绿、替换恰好一次、`cmp` 还原                                                                                                                                                                                    | 1a（M-WL/SNAP/LOC/VER/JUDGE/HEDGE/MERGE/HINT/LOST/RENAME/SCAN）/ 1b（其余） |

### 13.2 变异锚点索引（`§8` 七条 + 各组）

| §8 变异                                     | 锚点 ID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 位置（函数）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 变红用例                                                                                                       |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 关掉出处校验                                | M-VER-DECODED、M-VER-UNIQUE、M-VER-INCHUNK                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `evidence/bindEvidence`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | T3.4–3.6、T3.8、T3.9、T3.11                                                                                    |
| 关掉快照闸                                  | M-SNAP-VERIFY、M-SNAP-EXTRA、M-SNAP-SEAL、M-SNAP-READONCE                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `snapshot/verifySnapshot`、`snapshot/seal`、`snapshot/readOnce`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | T2.1–T2.5                                                                                                      |
| 合并器把「已取代」当现行                    | M-MERGE-SUPERSEDED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `merge/classifyRows`（R1 行）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 判定表单例 + PM5、PM9                                                                                          |
| 真引文假结论                                | M-JUDGE-SKIP、M-JUDGE-DATE、M-JUDGE-COVER                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `evidence/issue`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | T4.1–T4.3、T4.6                                                                                                |
| 丢源仍报现行                                | M-LOST、M-HINT、M-RENAME                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `merge/computeLostSources`、`merge/rejectedHints`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | T5.1–T5.4、PM6、PM11                                                                                           |
| 旧快照覆盖新版                              | M-UNCOND-CURRENT、M-STALE-CHECK                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 位置见下方「1b Publisher 锚点」行（同一 ID 只在那一行有位置）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | T6.2、T6.3                                                                                                     |
| 预算超限仍继续                              | M-BUDGET-RESERVE、-TIMEOUT、-RETRY、-OVERRUN、-CRASH、-DAY、-UNKNOWN、-BYPASS、M-LEDGER-LOCK、M-LEDGER-CHAIN                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `budget/BudgetGate.reserve`/`settle`/`verdict`、`budget/Ledger`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | T7.1–T7.10                                                                                                     |
| 白名单与隐私                                | M-WL-COMPONENT、-SYMLINK-DIR、-RECHECK、-REGULAR、-CATEGORY、-DOTFILE、M-SCAN-*、M-APPROVAL-SEND                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `source/matchAuthorized`、`source/openAuthorized`、`scan/*`、`approval/gate.ts: authorizeSend`（M-APPROVAL-SEND）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | T1.x、T2.6、T2.7、T7.11                                                                                        |
| 新增（评审后）                              | M-PATH-LEAF、M-SCAN-NAMES、M-CFG-FIXTURE、M-JUDGE-ENTITY、M-JUDGE-EFFECTIVE、M-JUDGE-SUPTARGET、M-APPROVAL-BUILD、M-VERDICT-PHASE（M-READ-ELIGIBLE、M-COMMIT-UNKNOWN 的位置在「1b Publisher 锚点」行）                                                                                                                                                                                                                                                                                                                                                                                               | `paths/guard`、`source/scan`、`config/validate`、`evidence/issue`、`approval/gate.ts: assertBuildApproval`（M-APPROVAL-BUILD）、`budget/gate.ts: deniedPhaseCount`（M-VERDICT-PHASE）                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | T0.1–T0.3、T4.7–T4.10、T6.9、T6.10、T7.11a、T7.12                                                              |
| 其余                                        | M-LOC-*、M-HEDGE、M-MERGE-MAC（Publisher 相关 ID 的位置见「1b Publisher 锚点」行）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 对应具名函数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | T3.x、T4.4、T4.5                                                                                               |
| 新增（1b 实现阶段，主代理 2026-12-10 拍板） | M-VETO-APPROVAL-PHASE、M-BUDGET-NOVOUCHER、M-REDIRECT-BLOCK、M-RENDER-LINKS、M-RENDER-PAGINATE                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `pipeline/pipeline.ts: vetoApprovalDenials`（verify / curate 阶段审批拒绝否决）、`adapters/dispatch.ts: checkDispatch`（无 voucher 的派发拒绝）、`adapters/transport`（重定向拦截）、`render/check.ts: checkLinks`、`render/renderer`（分页）                                                                                                                                                                                                                                                                                                                                                                                                              | 见各自单测（T7.x 旁证、`test/render/render.test.ts`、`test/adapters`）                                         |
| 1b Publisher 锚点（具名函数，一个一个）     | M-UNCOND-CURRENT、M-STALE-CHECK、M-STORE-CORRUPT、M-RECOVER、M-SAMEFS、M-COMMIT-UNKNOWN、M-PUB-ORDER、M-READ-ELIGIBLE、M-READ-VERIFY、M-READ-ANCHOR、M-READ-FACT、M-READER-PIN                                                                                                                                                                                                                                                                                                                                                                                                                       | `publish/store.ts: expectHolds`（CAS 期望比较，M-UNCOND-CURRENT）、`publish/order.ts: staleCheck`（commitLoop 预检与锁内复核共用，M-STALE-CHECK）、`publish/state.ts: assertConsistent`（repair 与 compareAndSet 锁内共用，M-STORE-CORRUPT）、`publish/recover.ts: resolveIntent`（M-RECOVER）、`publish/samefs.ts: assertSameFs`（M-SAMEFS）、`publish/commit.ts: afterCommitPoint`（M-COMMIT-UNKNOWN）、`publish/verify.ts: verifyPrefix`（M-PUB-ORDER）、`publish/reader.ts: isEligible`（M-READ-ELIGIBLE）、`verifyPageBytes`（M-READ-VERIFY）、`matchesAnchor`（M-READ-ANCHOR）、`verifyFactsBytes`（M-READ-FACT）、`pinnedReleaseId`（M-READER-PIN） | T6.1（篡改见证 M-PUB-ORDER）、T6.2、T6.3（`test/publish/store.test.ts`：CAS 见证与高水位见证分开）、T6.4–T6.12 |
| 新增（契约修订）                            | M-REBUILD-PARSE（M-READ-ANCHOR、M-READ-FACT 的位置在「1b Publisher 锚点」行）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `source/parse-params.ts: parseParamsOf`（Chunker / Verifier / `--rebuild` 共用）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | T6.11、T6.12、T3.12                                                                                            |
| 新增（KW1h 加固）                           | M-SETTLE-USAGE-VALID、M-FAKE-SCRIPT-DEEP、M-JUDGE-SCRIPT-KEYS、M-LEDGER-ROW-VALIDATE、M-LEDGER-NAN-GUARD、M-DECODE-IGNORE-BOM、M-TORN-BYTE-SPLIT、M-DISPATCH-VERIFIER-REQUIRED、M-AUTH-PURPOSE-BIND、M-AUTH-ADAPTER-BIND、M-DISPATCH-CONSUME-LAST、M-VOUCHER-ORIGIN、M-VOUCHER-CALLID、M-VERIFIER-NARROW、M-BYPASS-WIRE、M-APPROVAL-PRECHECK、M-SEAL-BEFORE-IDEMPOTENT、M-NOW-IN-LOCK、M-FIFO-HEAD-ONLY、M-VOUCHER-FOREIGN-SPENT、M-VOUCHER-RETIRE、M-READ-RACE-RETRY、M-PROOF-ISSUED、M-PROOF-BIND-DIR、M-C3-FSYNC-ORDER、M-X1-RECOMPUTE、M-FACT-SHAPE、M-CITE-DECODED、M-FIELD-CAPS、M-QUOTE-BYTES | 位置与变异法见 §15 各条与 `kw_1h.md` 锚点表；`budget/accounting.ts: settleCalc`、`adapters/fake.ts`、`evidence/judge.ts: parseJudgeScript`、`budget/ledger-row.ts: validateRow`、`budget/gate.ts`、`budget/ledger-core.ts: replayBytes`、`adapters/dispatch.ts: checkDispatch`、`budget/voucher.ts`、`approval/gate.ts`、`cli/compose.ts`、`model/pipeline.ts`、`fs/util.ts: readSmallFile`、`publish/{verify,store,recover,state}.ts`、`util/facts-shape.ts`、`eval/answerer.ts`、`evidence/bind.ts`                                                                                                                                                      | 见 §15 各条列出的见证测试；T7.5 现带交错握手（§15.7）                                                          |

### 13.3 v3 三条必过用例的位置

扫描后替换字节 = T2.1 + T2.2；最新权威证据不可见 = T5.1；同快照重建撞上正在读取的版本 = T6.4。

### 13.4 小型冻结合成题集（1b；验证计量与失败分类，不验证真模型）

- 合成语料 `examples/synthetic/`：9 个文件（md ×6、json ×2、csv ×1），含：一个明确现行值、一个被明确取代的值、一个同权威冲突、一个只有草案的值、一个无来源可答的空白点。语料文件与 `.kw-fixture` 标记入库。
- 题集 `examples/synthetic/questions.json`（**冻结**：文件摘要写入 `examples/synthetic/QUESTIONS.sha256`，测试先核对）：约 12 题，每题 `{id, question, expect: {kind: 'answer'|'refuse'|'conflict', fact_key?, value?}}`。
- **确定性「答题器」**（不是模型）：只经 `ReleaseReader` 从 wiki 取页 / 事实，按 `fact_key` 查表，按状态产出 `answer|refuse|conflict`；`BaselineReader` 对原文做固定 grep 并读文件。二者都通过**计数读取字符数**的包装器（含索引、工具结果、回源）。
- **失败分类函数** `classifyAnswer(expect, actual)`：`wrong_current`（答了现行但值不对）、`should_refuse_answered`、`conflict_missed`（应报冲突却给了单值）、`key_fact_dropped`（事实不在 wiki）、`citation_unsupported`（引用的证据区间重解析后不含声明值）；**必须有负例**：向 wiki 注入「现行=旧值」（篡改 `facts.json`）→ 分类出 `wrong_current` 且题集门槛判红。
- **契约外新增一类 `kind_mismatch`**（答案种类与期望种类不符，且不属于上列任一类的兜底；门槛 0，比契约的分项门槛更严）；`key_fact_dropped` 与 `citation_unsupported` 的门槛同为 0。
- **`fact_key` 约定**：`<entity_type>/<显示键>/<attribute>`（例 `task/Alpha/status`）；答题器按 `k:` + 规范化(显示键) 匹配 `facts.json` 中事实的 `entity.key`，取默认作用域；多个作用域时取 `fact_id` 最小者。
- 验收（本块）：合成题集全部通过分项门槛（`wrong_current=0`、`should_refuse_answered ≤ 1`、`conflict_missed ≤ 1`）；读入字数在合成语料上**如实记录**，不设「下降一个数量级」的硬门槛（语料太小，该判据留到第 4 块真题集）；篡改注入的负例必须红。

---

## 14. 组件端口（SOLID）

### 14.1 端口草案（TypeScript，类型即契约；实现类在 `src/<模块>/`，端口在 `src/ports/`）

```ts
// ---- 基础 ----
export type Result<T, E extends KwErrorCode> =
  { ok: true; value: T } | { ok: false; code: E; detail?: Record<string, string | number> };

// ---- 文件系统（SourceReader / Publisher 共用；测试用 RecordingFs）----
// 以 1a 已验收的 src/ports/fs.ts 为准。相对早期草案的差异：枚举只经 opendir 句柄（无按路径 readdir）；
// open 用语义化 OpenMode 而非数值 flags；新增 realpath / rmdir / chmod；StatLite 带对象类型与身份。
export type FsKind = 'file' | 'dir' | 'symlink' | 'fifo' | 'socket' | 'device' | 'other';
export interface StatLite {
  dev: string;
  ino: string;
  kind: FsKind;
  mode: number;
  uid: number;
  size: number;
  mtimeNs: bigint;
} // 身份 = dev:ino
export interface DirEntryLite {
  name: string;
  kind: FsKind;
} // readdir 当时报告的类型，不跟随链接
export interface DirHandle {
  readonly identity: string;
  readdir(): Promise<DirEntryLite[]>;
  close(): Promise<void>;
}
export type OpenMode = 'read' | 'create_excl'; // read = O_RDONLY|O_NOFOLLOW|O_NONBLOCK；create_excl = O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW
export interface FsPort {
  lstat(p: string): Promise<StatLite>; // 不跟随最后一级；不存在抛 FsNotFoundError
  realpath(p: string): Promise<string>;
  opendir(p: string): Promise<DirHandle>; // O_DIRECTORY|O_NOFOLLOW 语义；枚举只经句柄（§3.3）
  open(p: string, mode: OpenMode, perm?: number): Promise<number>;
  fstat(fd: number): Promise<StatLite>;
  read(fd: number, len: number): Promise<Uint8Array>; // 顺序读，EOF 返回空
  close(fd: number): Promise<void>;
  write(fd: number, data: Uint8Array): Promise<void>;
  fsync(fd: number): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  link(from: string, to: string): Promise<void>; // EEXIST 抛 FsExistsError
  unlink(p: string): Promise<void>;
  mkdir(p: string, mode: number): Promise<void>; // 已存在抛 FsExistsError
  rmdir(p: string): Promise<void>;
  chmod(p: string, mode: number): Promise<void>;
  fsyncDir(p: string): Promise<void>;
}
export interface Clock {
  now(): Date;
} // 可注入；业务排序不用

// ---- SourceReader ----
export interface SourceReader {
  freeze(cfg: ValidatedConfig, gen: number): Promise<SealedSnapshot>; // 枚举 → 授权 → 安全打开 → 扫描脱敏 → 封存
}
export function verifySnapshot(dir: string, fs: FsPort): Promise<Manifest>; // 抛 E_SNAPSHOT_*

// ---- Chunker（纯）----
export interface Chunker {
  chunk(snap: SealedSnapshot): AsyncIterable<Chunk | FileRejection>;
}

// ---- 抽取来源（1a：fake 脚本；1b：经 ModelPipeline）----
export interface CandidateSource {
  extract(chunk: Chunk): Promise<ExtractResult>;
}
export type ExtractResult =
  | { kind: 'ok'; candidates: Candidate[] }
  | { kind: 'refused' }
  | { kind: 'failed'; cause: 'retries_exhausted' | 'protocol_error' | 'budget_denied' };

// ---- EvidenceVerifier ----
export interface SupportJudge {
  judge(req: JudgeRequest): Promise<JudgeResult>;
}
export interface EvidenceVerifier {
  verify(c: Candidate, chunk: Chunk, snap: SealedSnapshot): Promise<VerifyOutcome>;
}
export type VerifyOutcome =
  | { kind: 'issued'; record: IssuedRecord }
  | { kind: 'rejected'; code: VerifierRejectCode; hint?: RejectedHint }
  | { kind: 'gap'; code: 'semantic_unsupported' | 'judge_refused'; hint?: RejectedHint };
export interface RecordAuthenticator {
  sign(r: Omit<IssuedRecord, 'mac'>): IssuedRecord;
  verify(r: IssuedRecord): boolean;
}
export type RecordSigner = Pick<RecordAuthenticator, 'sign'>; // EvidenceVerifier 的构造参数类型
export type RecordVerifier = Pick<RecordAuthenticator, 'verify'>; // Merger 的构造参数类型：类型层面拿不到 sign（接口隔离）

// ---- ModelAdapter / Gate ----
export interface ModelAdapter {
  /* §6.1 */
}
export type Purpose = 'extract' | 'verify' | 'curate' | 'storage' | 'export'; // §1.5
export type Destination = { adapter: string; endpoint: string; account: string }; // endpoint 比对前先规范化为 scheme://host:port
// §6.3，不可变
export type SendAuthorization = {
  destination: Destination;
  categories: string[];
  purpose: Purpose;
  nonce: string;
  mac: string;
};
export type ApprovalDenied = {
  kind: 'denied';
  layer: 'approval';
  code: 'E_APPROVAL_DESTINATION' | 'E_APPROVAL_MISSING';
};
export interface ApprovalGate {
  // 纯判定（1a 已实现：approval/check.ts）。用于构建前核对（§6.3 边界 (a)，由组合根 / Pipeline 在构建开始前调用）
  check(
    dest: Destination,
    categories: string[],
    purpose: Purpose,
    now: Date,
  ):
    | { ok: true; approval_id: string }
    | { ok: false; code: 'E_APPROVAL_DESTINATION' | 'E_APPROVAL_MISSING' };
  // 发送前签出凭证（§6.3 边界 (b)，只有 ModelPipeline 调用，每次发送含每次重试都调一次）。内部以 check 为准，通过才签出
  authorize(
    dest: Destination,
    categories: string[],
    purpose: Purpose,
    now: Date,
  ): SendAuthorization | ApprovalDenied;
}
export interface ApprovalSigner {
  verify(a: SendAuthorization): boolean;
} // 验证 auth.mac（§6.3）；签出端只在 ApprovalGate 内
export type AuthVerifier = Pick<ApprovalSigner, 'verify'>; // 适配器传输层的构造参数类型：拿不到签出端与 gate_key
export interface BudgetGate {
  reserve(r: ReserveRequest): Promise<Reservation | Denied>;
  settle(res: Reservation, outcome: ModelResult | { kind: 'aborted' }): Promise<void>;
  verdict(buildId: string): Promise<BudgetVerdict>;
  estimate(plan: CallPlan[]): Estimate;
}
// 调用方只给「未授权请求」：auth 与 voucher 由 Pipeline 内部分别经 ApprovalGate.authorize 与 BudgetGate.reserve 签出
// （每次尝试各一次；调用方不能自造，类型上也构造不出），再装配成完整 ModelRequest 交给适配器（§6.1 / §6.3 / §7.3）。
export type UnauthorizedModelRequest = Omit<ModelRequest, 'auth' | 'voucher'>;
export interface ModelPipeline {
  call(
    req: UnauthorizedModelRequest,
    ctx: { buildId: string; categories: string[] },
  ): Promise<
    | ModelResult
    | {
        kind: 'denied';
        layer: 'approval' | 'call' | 'build' | 'daily' | 'concurrency' | 'ledger' | 'sealed';
      }
  >;
}
// BudgetGate 内部端口（实现 FileLedger；测试用 MemoryLedger，须遵守同一哈希链、互斥与幂等语义）
export interface LedgerPort {
  withLock<T>(fn: (tx: LedgerTx) => Promise<T>): Promise<T>; // 锁超时抛 E_LEDGER_BUSY
}
export interface LedgerTx {
  replay(): LedgerState;
  append(entry: LedgerEntry): Promise<void>;
} // append 内含 fsync

// ---- Merger / Renderer（纯）----
export interface Merger {
  merge(input: MergeInput): MergeResult;
}
export interface Renderer {
  render(facts: Fact[], ctx: RenderContext): RenderedRelease;
}
export interface Curator {
  order(facts: FactSummary[]): Promise<string[]>;
} // 只返回 fact_id

// ---- Publisher / Reader ----
export interface Publisher {
  publish(req: PublishRequest): Promise<PublishOutcome>;
} // 状态机 §11.3
export interface PointerStore {
  /* §11.4 */
}
export interface GenerationAllocator {
  allocate(): Promise<number>;
}
export interface RevisionAllocator {
  allocate(generation: number): Promise<number>;
}
export interface ReleaseReader {
  /* §11.7 */
}
```

### 14.2 依赖方向（允许 → 禁止）

```
cli (组合根：唯一允许 new 具体实现、读环境变量与钥匙串的层)
 └─▶ pipeline (编排，只依赖 ports + 纯函数)
      ├─▶ ports/*  (只含类型与错误码，零运行时依赖)
      ├─▶ source ─▶ FsPort, scan(纯)
      ├─▶ chunk (纯) ─▶ parse/{md,json,csv}(纯)
      ├─▶ evidence ─▶ SupportJudge, RecordAuthenticator.sign
      ├─▶ merge (纯) ─▶ RecordAuthenticator.verify
      ├─▶ render (纯)
      ├─▶ budget ─▶ LedgerPort(FsPort 实现), Clock
      ├─▶ model ─▶ ModelAdapter, ApprovalGate, BudgetGate
      └─▶ publish ─▶ FsPort, PointerStore, allocators, BudgetGate.verdict
adapters/fake、adapters/gateway… ─▶ ports 的 ModelAdapter（不得 import budget / approval 的写接口 / config 写接口）
```

禁止规则（用 `eslint no-restricted-imports` 或依赖检查测试落成闸）：`merge/`、`render/`、`chunk/` 不得 import `node:fs`、`node:net`、`node:child_process`、`budget`、`publish`、`adapters`；`adapters/*` 不得 import `budget`、`approval`（只收注入的只读端口）；业务模块不得直接 import 驱动（`node:fs` 仅 `FsPort` 的 Node 实现与 `LedgerPort` 的文件实现可用）；`IssuedRecord` 的**构造**仅 `evidence/` 可见；只有 `cli/` 与测试可创建 `RecordAuthenticator` 的签发端。

### 14.3 SOLID 对照

- S：读（SourceReader）/ 切（Chunker）/ 核（Verifier）/ 判（Merger）/ 渲（Renderer）/ 发（Publisher）/ 记账（BudgetGate）/ 审批（ApprovalGate）各一职。
- O：契约版本化（`kw_contract`、`rules_version`、`renderer_version`、`merger_version`）；已发布 release 与账本行格式只增不改。
- L：`FakeModelAdapter` / `FakeSupportJudge` / `MemoryLedger` / `RecordingFs` 与真实实现同一契约（§5.4、§6.5、§14.1）。
- I：`Merger` 只持 `verify`；`ReleaseReader` 与 `Publisher` 分开；适配器拿不到预算与审批的写端口。
- D：业务依赖 `ports/*`；具体实现只在 `cli/` 组合根注入。

---

## 15. KW1h 加固订正（只增不改）

状态：KW1h（预算 / 审批 / 发布的 fail-closed 加固）新增。**本节只追加**：上文已发布条目的原文不改，需要改变语义之处以「订正见 KW1h §15.n」登记在此，实现与测试以本节为准。条目按被订正的章节组织；见证测试路径相对 `packages/kw/`。

### 15.1 §5.4 / §6.5 脚本是文件输入（信任边界）

- `FakeModelAdapter` 脚本与判定器脚本按**信任边界**校验：非法 JSON / 非 UTF-8 / 形状错误一律 `E_CONFIG{reason:'script_json'|'judge_script'}`。`fake` 脚本逐步深验：每步恰一种结果键；`ok.usage` 的 `input_tokens` / `output_tokens` 须为非负安全整数，`kind` 只能是 `exact | unknown`；`delay_ms` 为非负有限整数，**脚本含 `delay_ms` 而装配方没有注入 `sleep` → 构造即 `E_CONFIG`**（不再静默跳过延迟）。超额（正数大于预留）脚本仍合法（§6.5）。
- 判定器脚本 `rules[]`：键 ⊂ `{quote_contains, statement_contains, verdicts, fail, catch_all}`；**无匹配键的规则只允许出现在末位且显式 `catch_all:true`**，否则 `E_CONFIG`；`verdicts` 键 ∈ 字段集、值 ∈ `supported|unsupported|partial`；`fail` 与 `verdicts` 共存、空串匹配键均拒。
- **订正（相对 §5.4「缺字段 → E_JUDGE_INCOMPLETE」）**：脚本判定器**命中规则但 `verdicts` 缺少请求字段**时，缺的字段补 `unsupported`（fail-closed），不抛 `E_JUDGE_INCOMPLETE`（抛错会让缺字段的脚本变成崩构建的手段；`FakeSupportJudge` 新增 `opts.missingInRule`）。真判定器（`ModelSupportJudge`）缺字段仍按协议错误处理，不变。
- `AdapterFactory` 入参新增必填 `sleep`（CLI 工厂注入 `host.scheduler.sleep`，可被 abort 竞速）、`vouchers`、`onBypass`（见 §15.3）。
- 见证：`test/adapters/script-parse.test.ts`、`test/evidence/judge-script.test.ts`、`test/cli/script-wiring.test.ts`。锚点 M-FAKE-SCRIPT-DEEP、M-JUDGE-SCRIPT-KEYS。

### 15.2 §7.3 / §7.4 账本：数值闭环与字节层撕裂修复

- **settle 净化（§7.3）**：`settleCalc` 对 `exact` usage 要求 `input/output` 为非负安全整数且其和为安全整数；否则按 `unknown_full`（charged = 预留全额）结算。未知 `usage.kind`、缺失 usage 同。任何适配器都碰不到负 `charged` / `NaN`。
- **行校验（§7.4）**：新增 `validateRow`，**写入端（stampRow 之前）与重放端共用**：每个 `t` 的必填字段类型 / 枚举 / 非负安全整数；`tokens === input_upper + output_cap`；`day` 为真实 `YYYY-MM-DD`；`ts` 为 ISO 毫秒 UTC；`prev` 为 64 位十六进制；**额外未知字段一律拒**；settle 与其 reserve 一致（exact → `charged = in + out ≤ tokens`；overrun → `> tokens`；unknown_full / timeout_full → `= tokens`）；状态转移（重复 reserve、无 reserve 的 settle）。写入端非法条目 → `E_INTERNAL{reason:'ledger_entry_invalid'}` 且**不落盘**（不是 `E_LEDGER_CORRUPT`：错在调用方，账本无辜）；重放端非法 → `E_LEDGER_CORRUPT{reason:'row_<t>_<field>',seq}`。**影响**：不合规的旧账本（仅 1b 之前的合成夹具存在）升级后变 `E_LEDGER_CORRUPT`，即否决（fail-closed，符合 §7.4「非末行损坏」）。准入比较改为 `!(x <= max)` 即拒，NaN 不再豁免（第二道）。
- **撕裂修复（§7.4）**：账本与 journal 一律在**字节层**找最后一个 `0x0A` 切分（`util/bytes.ts splitComplete`），完整部分用 `fatal:true, ignoreBOM:true` 严格解码（BOM 保留为 U+FEFF → JSON 解析失败 → CORRUPT，不被吞），`goodBytes` 取字节偏移；撕裂尾部**备份原字节**，比对用字节相等；**复用已有备份前先 fsync 备份文件与其目录**（不假定上一轮已同步，C5）。`estimate.ts todayChargedReadOnly` 与账本共用同一重放函数。journal 尾部撕裂恰在多字节字符中间时走 C5，而不是报 `journal_utf8`。
- 见证：`test/budget/{settle-calc,ledger-row,ledger-torn-bytes}.test.ts`、`test/publish/journal-bytes.test.ts`。锚点 M-SETTLE-USAGE-VALID、M-LEDGER-ROW-VALIDATE、M-LEDGER-NAN-GUARD、M-DECODE-IGNORE-BOM、M-TORN-BYTE-SPLIT。

### 15.3 §6.3 / §7.3 派发：凭证来源与审批绑定

- **voucher 由 Gate 认领（补充 §7.3）**：适配器 `checkDispatch` 不再信 voucher 对象自带的 `consume`：认领端按**对象身份**（`WeakMap`）登记，核 `call_id`、`input_upper`、`output_cap`（请求内容受预留约束）；自造 / 克隆 / 别 Gate 签发的对象 → `protocol_error: no_voucher`；额度或 call_id 不符 → 新响应码 `protocol_error: voucher_mismatch`。`DispatchVoucher` 类型未改（仍含 `consume()`，与认领共享 used 标记）。
- **派发顺序（订正 §6.3 的叙述顺序）**：voucher 在场 → 校验 `auth`（`verify`）→ `auth.purpose === req.purpose` → `auth.destination.adapter === 适配器 id` → **最后**才认领 voucher。因此无授权 / 用错场合的调用**不烧掉**合法 voucher。校验端口缺失（`verifier` / `vouchers`）一律拒，无法构造出「不核对」的适配器（`FakeAdapterDeps` / `TransportAdapterDeps` 新增必填 `vouchers`）。
- **AuthVerifier 运行时隔离**：组合根传给适配器与 Merger 的是 `createAuthVerifier(gate)` 返回的**只含 `verify` 的冻结对象**（`'authorize' in v === false`）；`authorize` 返回值**深冻结**（`destination`、`categories`）；`verify` 先校验各字段形状再复算 mac。
- **bypass 接线**：`approveAndConstruct` 返回 `Approved.dispatch`，`vouchers` / `onBypass` 在 `wirePipeline` 建出 `BudgetGate` 后延迟绑定；绑定之前 `claim` 一律 `forged`。`double_dispatch` 只在 Gate 一处计数（compose 层不对 `voucher_reused` 重复计）。verdict 的 `pending` 以读取时的值落账，delete 改为减去已落账数。
- **Q7 订正（授权时点）**：审批在 `reserve` 之前仍做一次**纯 check 预检**（不签凭证；审批已不符 → 账本零预留，原有断言不变），**`reserve` 成功之后、实际发送之前再 `authorize`**（目的地 / 时钟取此刻）；晚拒 → **不发送**，该预留按全额结算（`unknown_full`），返回 `denied(approval)`，不重试。
- 见证：`test/adapters/dispatch-bind.test.ts`、`test/approval/auth-hardening.test.ts`、`test/model/late-authorize.test.ts`、`test/cli/dispatch-wiring.test.ts`。锚点 M-DISPATCH-VERIFIER-REQUIRED、M-AUTH-PURPOSE-BIND、M-AUTH-ADAPTER-BIND、M-DISPATCH-CONSUME-LAST、M-VOUCHER-ORIGIN、M-VOUCHER-CALLID、M-VERIFIER-NARROW、M-BYPASS-WIRE、M-APPROVAL-PRECHECK、M-BUDGET-NOVOUCHER。

### 15.4 §7.2 / §7.3 / §7.6 准入

- **封口先于幂等（订正 §7.3「重复 reserve 返回原预留」的次序）**：封口检查移到幂等命中**之前**；封口后同键 reserve 也是 `denied(sealed)` + deny + violation，不再返回 `reserved`。
- **已结算 / 他进程预留的凭证作废（Q2，不收窄为 CONFLICT）**：judge / extract / curate 的 `call_id` 由请求摘要导出，相同请求的合法重复会撞同一 `(call_id, attempt)`，故 §7.3 的「重复 reserve 返回原预留」**保持**；但对**已结算**或**重放所得（他进程）**的预留，返回的 voucher 是已作废的（认领即 `reused`，记 `double_dispatch`）；`settle` 之后（含晚拒授权那条）`retire` 对应凭证。
- **并发准入（§7.3「进程内 FIFO」落实）**：同一 Gate 实例内严格 FIFO「回合」——同一时刻只有队首准入，总时限从入队计；`now`（deadline / day / 活跃数共用）在**持锁回调内**读取；超时后最后核对 `tryOnce`，只把 `E_LEDGER_BUSY` 映射为 `denied(ledger)`，其余错误（含 `E_LEDGER_CORRUPT`）上抛，不再吞成 busy；`freed` 版本号补「判 busy 与登记等待之间的结算」丢通知。跨进程**不保证** FIFO。
- **closeBuild 语义（核查结论，不是缺陷）**：封口（verdict 的 `sealed`）与终态（`published | failed | vetoed | stopped`）是两类 `build_close` 行；封口后追加终态行合法，之后 reserve 仍 `denied(sealed)`；`closeBuild` 先于 verdict 时 verdict 不重复写封口行（违规只在返回值里）。见证 `test/budget/close-build.test.ts`。
- **adapter.call 迟到 reject（核查结论，不是缺陷）**：超时后 `Promise.race` 已给适配器 promise 挂处理器，迟到的 reject 不成为 `unhandledRejection`；预留按 `timeout_full` 结算，返回值不受影响。见证 `test/model/late-reject.test.ts`。
- 见证：`test/budget/admission.test.ts`。锚点 M-SEAL-BEFORE-IDEMPOTENT、M-NOW-IN-LOCK、M-FIFO-HEAD-ONLY、M-VOUCHER-FOREIGN-SPENT、M-VOUCHER-RETIRE。

### 15.5 §11 发布：读取竞态、证明绑定、恢复顺序

- **`readSmallFile` 有界重试（订正「并发替换立即失败」）**：无锁读者与写者的 `rename` 交错时，`lstat` 见旧 inode、`open` 见新 inode，旧实现抛 `identity_changed` 并被映射为 `E_STORE_CORRUPT{pointer_not_regular}`（真盘压力用例 10/10 复现）。现对 `identity_changed` 与「lstat 之后 open 报不存在」整体重做，**每轮仍 lstat + open + fstat，类型 / 身份闸不放宽**，上限 `READ_RACE_RETRIES = 8`，超限仍抛；目录等非常规对象仍立即失败。锁文件的 `readOwner` 同受益。
- **CAS 证明绑定（补充 §11.4「1b 端口补全」）**：`verifyPrefix` 签出的证明登记**私有元数据**（`dir / release_id / sha / generation / revision`，`WeakMap`）；`compareAndSet` 在**取锁前**核「签发过（否则 `E_INTERNAL{reason:'proof_unissued'}`）」与「绑本根 `releases/<id>` 且元组与 `next` 一致（否则 `proof_unbound`）」，**锁内对 `next` 的 `RELEASE.json` 复算一次**（`checkReleaseTuple`；缺失 / 不符 → `E_RELEASE_TAMPERED{reason:'cas_release_missing'|'cas_release_mismatch'}`），失败**不写 intent**。证明不绑定 `FsPort` 身份（由锁内复算兜底）；复算之后到 `rename` 之间被换属 §11.1 外部写入的残余窗口，不在防御范围。证明对象不跨进程：真进程 CAS 的子进程在子进程里自取证明。
- **C3 恢复顺序（订正 §11.4 ⑤⑥ 在恢复路径上的次序）**：`resolveIntent` 判 `done` 时**先 `fsyncDir(root)` 再追加 `done`**（与正常提交同序；`fsyncDir` 失败则不写 `done`）。fault-fs 的 trace 只证调用序，不证掉电后磁盘态。
- **X1 全量复算**：`checkReleaseTuple` 取代只比自报摘要的 `checkPointerRelease`：`parseReleaseJson` + `recomputeReleaseSha` + `release_id / generation / revision / release_sha256` 与指针一致，与 Reader 共用清单解析 / 摘要 / 元组（`release-json.ts sameReleaseTuple`）；journal 行非对象 → `E_STORE_CORRUPT{reason:'journal_row_shape'}`。
- **readFact 形状**：摘要正确 ≠ 类型正确；`facts.json` 须 `facts` 为非数组对象、每条记录形状完整，否则 `E_RELEASE_TAMPERED{reason:'fact_shape'}`；Reader 与评测答题器共用 `util/facts-shape.ts`。
- **租约**：续期串行；`close` 共用一个 Promise 并等在途续期、此后不再续期；续期失败清临时文件。
- 见证：`test/publish/{read-race,seg4-hardening,store,reader}.test.ts`、`test/publish/real-process.test.ts`（T6.3b）。锚点 M-READ-RACE-RETRY、M-PROOF-ISSUED、M-PROOF-BIND-DIR、M-C3-FSYNC-ORDER、M-X1-RECOMPUTE、M-FACT-SHAPE。

### 15.6 §5.2 / §7.7 / §13.4 估算与评测

- **§13.4 `citation_unsupported` 不收紧**：「区间含声明值」的子串语义不变；订正的是**域**：json / csv 的 `value_span` 是原始 token，答题器先按格式还原为解码值（复用 `parse/json.ts`、`parse/csv.ts`），再按 `dec`（解码值上的 code point 区间，须为 `0 ≤ start < end ≤ 长度` 的整数）取引文后核对；locator 形状不符（未知 `kind`、缺 `value_span`、区间越界）一律不成立。原实现在原始 token 上比对，会误拒含转义的真实解码值、误过转义序列文本。见证 `test/eval/answerer-citation.test.ts`；锚点 M-CITE-DECODED。
- **§5.2 绑定新增字段字节上限（新拒收码 `field_too_long`）**：判定请求 / 整理摘要里的字段按**序列化字节**（规范 JSON 字符串内容的 UTF-8 长度，含转义；控制字符 6 字节）设限：`entity_type ≤ 64`、绑定后实体键（含 `k:` 前缀）`≤ 256`、`attribute ≤ 64`、`scope`（含源规则值）`≤ 256` → 超限整条拒收 `field_too_long`；`value` / `statement` / 取代目标值 `≤ 1600`（超限分别 `value_invalid` / `statement_invalid` / 只丢弃取代边；原 400 code point 上限保留）；引文序列化 `≤ 4000`（超限 `quote_length`，原 1000 code point 上限保留）。合法字符（含控制字符）不被禁止，只受字节预算约束。`VERIFIER_REJECT_CODES` 增 `field_too_long`（封闭码表只增）。
- **§7.7 估算上界由此可证**：`worstCaseJudgeRequest` / `worstSummary` 与上表**同源常量**（`evidence/bind.ts MAX_*_BYTES`）：实体字段取 `64 + 1 + 256`，属性 64，引文取 `min(块文本序列化字节, 4000)`（json / csv 的引文是字段解码值，块文本里的呈现只会更长，故同样成立），其余同旧值。属性测试：随机字段（任意 UTF-16、控制字符、孤立代理项）按上限截取后构造的真实请求，发送字节不超过上界（`test/model/judge-bound.test.ts`）。ASCII 下与旧上界相比：实体 256→321、属性 256→64、引文口径改为序列化字节；§7.7 公式不变。**`--estimate` 是上限（ceiling），不是点估计**：649000 对 5876 的差距来自 §7.7 每块固定 8 次判定且每次按全字段填满、且不含重试；不新增 `expected_typical` 输出。锚点 M-FIELD-CAPS、M-QUOTE-BYTES。

### 15.7 §13 测试证明力

- **T7.5（真进程）现带交错握手**：子进程在**临界区内**（持锁、已重放旧状态、第一次追加之前）写 `inside-<id>` 并最长等 `waitMs` 看对方的文件；父进程等两个 `ready-*` 才放行。有锁：恰一个子进程在临界区里等满超时、另一个此时才进得来；去掉账本锁（M-LEDGER-LOCK）：两者同时在临界区内互相看见、无人超时，且各自按旧状态放行 → 「恰一个超时」与「合计 charged ≤ daily_max」都变红。T6.3 的「立即写 go」不能当 CAS 同读证据，只证最终序列。
- **原始 spawn 不进 `globalThis`**：`test/setup/real-spawn.ts` 以模块导出留存，只有 `test/helpers/real-process.ts` 与 `test/setup/offline.ts` 引用；`src/**` 引用 `test/**` 由隔离闸拒绝，隔离闸（`isolationViolationsOf`）现覆盖动态 `import()`、副作用 `import`、`require`、多行 `export … from`。这是 lint 级依赖门，不是运行时沙箱。
- **FaultFs `before` 钩子抛错**：包成 `FaultHookError`（保留 `cause`）、置 `dead`（该操作未执行）、登记到全局待查表，`test/setup/fault-hooks.ts` 的 `afterEach` 让该用例变红（业务代码 catch 吞掉也逃不掉）；`before` 只对变更类操作触发，读间隙注入需另设读钩子。
- 小项：e2e 事实表比较改 `toEqual`（多重集相等）；`props-p0` 的排列键用下标破平并断言是排列；`ledger-child` 改自然退出；`relPath` 回归用例固定共同前缀行为。

### 15.8 §10.3 链接核对 L2

- 重新解析最终页面时，内联链接按 `[文本](目标 [标题])` 解析：目标为 `<…>` 或不含空白 / `)` 的连续字符，可选标题 `"…"` / `'…'` / `(…)`（与目标间有空白）。**带标题的链接现在也参与核对**（旧正则遇空格整条丢失 = fail-open）。围栏内不参与；`esc()` 转义后的 `\[ \] \( \)` 不构成链接。
- **任何无法解析的 `](`（未闭合标题、缺右括号、无前导 `[`、标题后有多余内容）→ `E_RENDER_DANGLING_LINK{reason:'unparsable_link'}`**（fail-closed，退出码 5）。渲染器输出的页面里 `](` 只来自链接构造器（正文值经 `esc()` 转义），因此不会误伤。见证 `test/render/render.test.ts`；锚点 M-RENDER-LINKS。

### 15.9 已知未处理（交 fixit）

verdict 封口后到达的旁路上报（`double_dispatch` 等）仍无处落账；`E_BUDGET_VETO` 的 stderr 详情为空（违规明细只在账本）；评审第 4 份重要 4（无锁混读误报 CORRUPT 的只读路径有界重试）与重要 7（冲突页表格被空行打断、`slice(0,300)` 丢冲突值）按主代理裁定进 fixit，本块未做。

## 16. KW2 真适配器与限额（只增不改）

状态：KW2（真适配器、传输层、抽取缓存、语义判定质量门槛、估算偏差）新增。**本节只追加**：上文与 §15 的原文不改，需要订正之处以「订正见 §16.n」登记在此，实现与测试以本节为准。见证测试路径相对 `packages/kw/`。`kw_contract` 版本号是否 +1 由主代理决定（本节不改）。本节细则里凡写「落点：S2.x」的，在对应分段落地；分段未到的条目仍是契约，只是尚无实现。

### 16.1 放行条件订正（相对 §1.6 / §1.7 的 X1 / X4 / X2）

- **适配器可用性**：`gateway` / `claude-api` 自第 2 块起可运行；`claude-cli` 仍只在 `corpus: fixture` 下、以「实验」标记运行，落点 S2.6（此前 `E_ADAPTER_UNAVAILABLE`）；`claude-cli` + `corpus: real` 沿用 `E_ADAPTER_EXPERIMENTAL`（X4 在先）。
- **X1 订正**：第 1 块的「`corpus: fixture` 要求 `fake` 适配器」改为「**fixture 语料 + 非 fake 适配器 + 显式审批**」。`fake.script` / `judge_script` 的文件条件只对 `adapter: fake` 适用；`adapter != fake` 的 fixture 另须：全部 `sources[*].root` 在工具仓库树内且带 `.kw-fixture` 标记（沿用，`checkFixtureMarkers`）；`egress.approvals` **显式**覆盖 `extract / verify / curate` 三个用途（adapter、`model.account`、全部将发送的类别、未过期；缺 → `E_APPROVAL_MISSING`（一条审批都没有）/ `E_APPROVAL_DESTINATION`（有但不覆盖））。**内置夹具审批（`builtinFixtureApprovals`）不对非 fake 适配器生效**（该函数的 fake 条件写成契约，并有负例）。端点绑定在组合根解析出实际目的地后核对（§16.2），配置校验期没有环境变量可读，只做存在性预检。
- **X2 不变**：`corpus: real` 仍 `E_CORPUS_REAL_UNAVAILABLE`（含缺省值；真语料留给第 5 块）。校验顺序 X5 → X4 → 适配器可用 → X2 → X1 不变。
- **跨块订正说明**：§1.6 第 1 块「适配器 != fake → `E_ADAPTER_UNAVAILABLE`」对 `gateway` / `claude-api` 不再成立；原先对「无 account 的 gateway 配置」的该码期望，现为 `E_CONFIG_HALF`（缺 `model.account`）。`approveAndConstruct` 在 S2.3 之前对非 fake 仍抛 `E_ADAPTER_UNAVAILABLE`（工厂未构造）。

### 16.2 `model` 新增键与审批绑定（只增）

| 键        | 类型 | 必填                          | 说明                                                                                                                                                                 |
| --------- | ---- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account` | str  | `gateway` / `claude-api` 时是 | 审批 `account` 的唯一来源；非密标识，`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；缺 → `E_CONFIG_HALF`；对 `fake` / `claude-cli` 出现 → `E_CONFIG{reason:'not_for_adapter'}` |

- `endpoint_env` 的值 = **完整 URL**（`scheme://host[:port][/base_path]`，scheme 为 http / https）。
- **审批绑定 = origin + base_path（KW2 裁定 9，保守：同 origin 换路径须再审批）**。规范化只有一个函数 `util/endpoint.ts: normalizeEndpoint`，**审批比较、发送凭证的 MAC、线上请求路径、缓存键四处共用**：scheme / host 小写、补缺省端口、路径区分大小写、**去掉一个尾斜杠**、根路径等同无路径；输出 `scheme://host:port[/path]`。`Approval.endpoint` 与 `Destination.endpoint` 都用此形式比较（不增字段）；`SendAuthorization.destination.endpoint` 带 base_path 且被 MAC 覆盖。`normalizeOrigin`（只取 origin）保留，不用于审批比较。
- **有歧义的输入一律拒**（`normalizeEndpoint` 返回 null；配置里的审批端点 → `E_CONFIG{reason:'bad_origin'}`；运行时目的地 → 不匹配任何审批）：userinfo、query、fragment、百分号（含编码的点段）、反斜杠、双斜杠、点段（`.` / `..`）、非 ASCII、空白与控制字符、非 http(s)。`none:` / `file:` 原样（夹具，不可连接）。
- **回环**：只认解析后的 IP 字面量（严格点分十进制 `127.*`、`::1`）；`localhost`、缩写、十六进制 / 整数形式、IPv4 映射一律按**非回环**（`util/endpoint.ts: isLoopbackHost`）。
- **非回环 `http:` 一律拒**（`E_CONFIG{reason:'insecure_origin'}`，落点 S2.3），传输层再核一次（`TransportError insecure_origin`，S2.1）；回环 `http:` 只在 `corpus: fixture` 允许（录放桩用）。
- **代理**：传输层不读 `HTTP(S)_PROXY` / `NODE_USE_ENV_PROXY`；经代理即视为未批准目的地，故不支持（KW2 裁定 5）。
- **凭据**：`api_key_env` 变量名存在但**值缺失或空** → `E_ADAPTER_CREDENTIAL`（新码，退出码 3，只增码表），在适配器 / 传输构造前、构建开始前抛出；凭据值只存在于 `SecretSource` 闭包与传输层发包瞬间的请求头，**不进**日志、错误消息、账本、缓存、录放桩记录。

### 16.3 结果映射（两家共用判据，逐条 fail-closed：未列出的一律 `protocol_error`；落点 S2.2）

| 线上情形                                                          | `ModelResult`                                                                                                                          |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 2xx，体合法，`usage` 两项均为非负安全整数                         | `ok{usage:exact}`                                                                                                                      |
| 2xx，体合法，`usage` 缺失 / 非法                                  | `ok{usage:unknown}`（`text` 照常交付，结算按预留全额 = `unknown_full`）；不用 `usage_unknown` 种类                                     |
| 供应商声明的内容策略拒绝（只认结构化字段，不做子串判断）          | `policy_refusal{code, usage}`（不重试）                                                                                                |
| 输出被截断（`finish_reason: length` / `stop_reason: max_tokens`） | `protocol_error: truncated_output`（usage 同样严格校验：合法带 exact，非法 / 缺失 unknown → 结算全额；不重试）                         |
| 429                                                               | `retryable{rate_limit, retry_after_ms}`（`Retry-After` 仅接受非负整数秒，换算毫秒，管线再钳到 60s；其余形式不信，无 `retry_after_ms`） |
| 5xx（含 529）                                                     | `retryable{server_error}`                                                                                                              |
| 3xx                                                               | `protocol_error: redirect_blocked`（不重试；**不读 `Location`、不跟随**）                                                              |
| 401 / 403（非策略拒绝）、其他 4xx                                 | `protocol_error: http_<status>`（不重试）                                                                                              |
| 超时（AbortSignal）                                               | `retryable{timeout}`（连接已 `destroy`）                                                                                               |
| 连接 / TLS 错误                                                   | `retryable{network}`                                                                                                                   |
| 体超限、非 UTF-8、非 JSON、形状不符                               | `protocol_error`（`body_too_large` / `bad_encoding` / `bad_response`）                                                                 |

- 响应体上限 = `min(4 MiB, 8 × max_output_tokens + 64 KiB)` 字节，**流式累计**，超限即 `destroy`。
- 线上 `max_tokens` **恒等于** `req.max_output_tokens`（预留值的输出部分）。
- `call_id` 幂等：适配器**无状态**，不按 `call_id` 去重、不缓存结果（同 §6.5「重复调用也走脚本步进」）；`call_id` 原样放入 `x-kw-call-id` 头；同一 `call_id` 的两次 `call` = 两次线上请求。
- **传输端口**：`HttpTransport.post(endpoint, req, cred, signal)`：`endpoint` 取自 `req.auth.destination.endpoint`（唯一来源，传输层与适配器都不重读 env / 配置），传输层先 `splitEndpoint`、再把 base_path 拼在编解码给出的相对路径前；`cred` 与请求结构体分开，只在发包瞬间写入请求头。`TransportError.kind ∈ {network, aborted, body_too_large, insecure_origin, bad_request}`（`bad_request` = 端点或相对路径不可规范化，零连接）。Agent `keepAlive:false`、不读代理环境变量、不跟随重定向、abort → `destroy()`。

### 16.4 输入上界（落点 S2.2）

`inputUpperBound = utf8(system) + utf8(user) + WIRE_OVERHEAD_BYTES`，常量 **1024**（覆盖角色标记 / 对话模板开销；每 token ≥ 1 字节仍是依据；不开放配置）。契约套件断言「对任意 system / user，上界 ≥ 字节数 + 常量」；**并须有用例证明录放桩在其全部应答形态下，估算的输入上界 ≥ 线上实际发出的请求体字节数**（KW2 裁定 6）。供应商计量仍超预留 → 走既有 `overrun` → 否决发布（fail-closed），并在偏差报告里可见。

### 16.5 抽取缓存（落点 S2.4）

- 位置 `D/cache/extract/<key 前两位>/<key>.json`（受 PathGuard 约束，权限 0600，写入 = 临时文件 + 重命名）。
- **键** = `sha256(canonicalJson({kind:'extract', chunk_text_sha256, chunker_version, prompt_version, contract_version, adapter, model, temperature, max_output_tokens, destination_sha256}))`，其中 **`destination_sha256 = sha256(normalizeEndpoint(解析出的 endpoint))`**（origin + base_path 的哈希；KW2 裁定 7：换网关或换路径即失效，保守）。**不含**账号 / 凭据。
- **内容** = `{v:1, key, candidates: Candidate[], sha256}`：只存通过 `parseCandidates` 严格解析的候选；**不存**请求体（system / user）、响应原文、凭据、块全文。候选里的引文是语料子串，属高敏感（§2 已列）。
- **只缓存 `ok`**：`policy_refusal` / 失败 / 协议错误 / 用量未知的结果不写缓存。
- **读回 = 文件输入**：`sha256` 复核 + 重新过 `parseCandidates`；任何不符 = 未命中（计数 `cache_corrupt`），不抛、不信。
- **命中**：不经 `ModelPipeline`（零 reserve、零账本行、零 adapter 调用、零线上请求）；候选交给下游，**证据按当前快照重绑**（`bindEvidence` + 判定照常）。
- 威胁模型：不防有权写 `D/` 的本机进程（同 §3.6）；伪造候选仍要过重绑与语义判定。

### 16.6 语义判定质量门槛（放行线 4；落点 S2.5）

- **状态（KW2 裁定 4）**：本块标「**机制已验、真跑批待办**」；真网关与出境审批随第 5 块前的网关问题一并问 owner，**第 5 块前必须补**一份 `verifyQualityReport` 判 PASS 的真跑批报告。fake 判定器 / 回放桩来源的报告一律不算。
- 冻结对集（合成，测前冻结）`examples/synthetic/judge-quality/`：`pairs.json`（测试集 48 对：unsupported 28、supported 20）、`dev.json`（开发集 16 对，提示词调优只许用它）、`FREEZE.json = {pairs_sha256, dev_sha256, thresholds, judge_prompt_version, frozen_at}`、`PAIRS.sha256`；测试复算摘要；两集的块文本 / 引文不相交；**对集提交先于真判定提示词提交**（git 序为证）。
- 阈值（冻结）：对 unsupported 召回 ≥ 0.9；对 supported 误拒 ≤ 0.2。一对被判「不支持」= 该对任一被要求字段非 `supported`（`partial` 视同不支持）。
- 报告 `D/eval/judge-quality-<run>.json`：`{adapter, model, endpoint_kind:'remote'|'loopback', endpoint_origin_sha256, prompt_version, wire_version, pairs_sha256, n_unsupported, n_supported, missed, false_rejected, recall, false_reject, thresholds, tokens_charged, run_at, verdict}`；`verifyQualityReport` 判 PASS 当且仅当 `adapter ∈ {gateway, claude-api}`、`endpoint_kind === 'remote'`、摘要与计数与冻结一致、比率由 `missed` / `false_rejected` **重算**且过线。`endpoint_kind` 由组合根按解析出的 origin 写入，**自报字段不可独证**：验收另核该报告所在提交与网关登记。
- `kw eval-judge --config <path>`：真适配器经完整 `ModelPipeline`；对集发往真网关属出境，需 `egress.approvals` 显式覆盖；**缺 env / 缺审批 = 退出码 3，不是跳过**。

### 16.7 偏差报告（放行线 7；落点 S2.7）

`kw build` 结束写 `D/eval/estimate-deviation-<build_id>.json`：`{estimated:{extract,verify,curate,total}, actual:{…按用途的 charged}, ratio, overrun_count, unknown_count, cache_hits}`，只报告、无硬门槛（KW2 裁定 10：写 `D/eval/`）；stdout 打印一行摘要。抽取阶段预算耗尽 → 否决发布（既有 verdict 机制，`current` 不变）。

### 16.8 claude-cli（实验；落点 S2.6）

适配器标记 `experimental: true`，`kw status` 与构建摘要如实输出「实验，不得用于真语料验收」；`claude_cli_real_corpus_ready` 恒为 false，除非存在通过 `verifyCliAudit` 的审计证据文件（本块不产出）。隔离参数（固定并核验 `claude --version`、空工作目录、空 `HOME`、禁用工具 / 插件 / MCP、会话不持久化、并发缺省 1）经 `ProcessRunner` 端口组装；「诱导读取」测试用替身可执行文件，**只证明参数被传递，不证明真 CLI 不会读**。

### 16.9 离线闸的窄化例外（KW2 裁定 3）

- 禁止集不变。**文件级**例外只有两条：`adapters/http-transport.ts` → `node:http` / `node:https`；`adapters/cli-runner.ts` → `node:child_process`。键为相对 `src/` 的精确路径（子目录同名文件不继承），登记在 `test/helpers/deps.ts: NET_ALLOW`，依赖闸（`violationsOf`）与断网源码断言（`netImportHits`）共用。负例：别的文件引同样模块仍红；例外文件引例外之外的 net / tls / dns / 子进程仍红；例外文件仍受 `adapters/` 不得 import `budget` / `approval` 约束。
- 测试进程：vitest 两个 project——`offline`（默认，严格断网，排除 `test/net/**`）与 `net`（只含 `test/net/**`，`setup/loopback-net.ts`）。net project 在所有 TCP 出口汇合点（`net.Socket.prototype.connect`、`net.Server.prototype.listen`）加闸：只许回环 IP 字面量，其余抛 OFFLINE；dns / 子进程 / fetch 仍打桩。

### 16.10 新错误码与变异锚点（只增）

- 错误码：`E_ADAPTER_CREDENTIAL`（3）。
- 锚点（并入 §13.2「KW2」行）：M-CFG-FIXTURE-MARKER、M-CFG-EXPLICIT-APPROVAL（本段）；其余锚点随各分段登记（`kw_2.md` 锚点表）。

### 16.11 实现订正（S2.2 / S2.3；只增，不改 16.1–16.10）

- **16.4 输入上界的实现口径**：`inputUpperBound = jsonBytes(system) + jsonBytes(user) + jsonBytes(最长模型名) + 1024`，其中 `jsonBytes(s)` 是 `JSON.stringify(s)`（含引号与转义膨胀）的 UTF-8 字节数。它不小于 16.4 写的「utf8(system)+utf8(user)+1024」，并且对任意输入不小于线上请求体字节数（裁定 6：估算 ≥ 线上字节；转义膨胀与长模型名都计入；契约测试含控制字符 / 引号 / 代理对 / 300 字节模型名）。预留只会更保守（fail-closed）。
- **供应商编解码（S2.2）**：`wire_version` 依据官方文档（OpenAI Chat Completions；Anthropic Messages / stop reasons），2026-12 核对。拒绝只认结构化字段（gateway：`message.refusal` 非空串 / `finish_reason: content_filter`；claude-api：`stop_reason: refusal`）；`length` / `max_tokens` / `model_context_window_exceeded` → `truncated_output`；其余未列停止原因 → `unexpected_finish`；非 UTF-8 → `bad_encoding`；非 JSON（含 `NaN` 字面量）/ 形状不符 → `bad_response`。`Retry-After` 只对 429 有意义，仅接受 ≤ 86400 的非负十进制整数秒。
- **组合根装配（S2.3）**：端点变量缺失 / 不可规范化 → `E_CONFIG{reason:'bad_endpoint'}`；非回环 `http:`（及真语料下的回环 `http:`）→ `E_CONFIG{reason:'insecure_origin'}`；随后构建前审批核对（`E_APPROVAL_DESTINATION` / `E_APPROVAL_MISSING`）；随后 `api_key_env` 缺失 / 空 → `E_ADAPTER_CREDENTIAL`；以上任一失败时 transport 与适配器工厂均未被构造。`resolveDestination` 每次发送前从 env 现取，端点变量之后被删 / 改 → 审批不符 → `denied(approval)`，零外发。

### 16.12 抽取缓存实现订正（S2.4；只增，不改 16.1–16.11）

- **适用范围**：只在 `gateway` / `claude-api` 装配（组合根）；`fake` 不接缓存（其脚本步进与账本行数是既有用例的断言面）。`claude-cli` 随 S2.6 另定。
- **键的实现口径**：`extractCacheKey` 只取 16.5 列出的九项（块文本 sha256、`chunker_version`、`prompt_version`、`contract_version`、`adapter`、模型名、`temperature`、`max_output_tokens`、`destination_sha256`），逐项显式取值，多传字段（账号 / 凭据 / 端点原文）不进键。`chunker_version` 与 `contract_version` 取自 `util/versions.ts` 的常量（`contract_version` 在 S2.8 切到 2 时旧键自然失效）。键不含 `file` / `format` / 块 id（块 id 含快照号，每次快照都变）；因此命中候选里的 `field`（记录序号 / 指针）与引文**必须**由下游按当前块重绑，错位 → `bindEvidence` 拒绝（测试 C5.3 钉住）。
- **条目摘要**：`sha256 = sha256(canonicalJson({v:1, key, candidates}))`；条目 ≤ 1 MiB（读写同口径）。`candidates` **不含** `chunk_id`；读回时重过 `parseCandidates`（由它重盖当前块 id），并要求「解析结果（去掉 `chunk_id`）与存盘候选的规范 JSON 完全相等」——多余字段、带 `chunk_id`、超出每块上限 8 条等被解析器丢弃 / 改写的任何东西都使条目不可信（`corrupt`）。
- **读回结果三态**：`hit` / `miss`（文件不存在）/ `corrupt`（形状、摘要、键、权限（属主与 0600，经 `PathGuard.checkLeaf`）、类型、体积任一不符，或读取抛错）。`corrupt` 当未命中并计 `cache_corrupt`，重新调用模型后覆盖写回（自愈）。`get` 永不抛。
- **只缓存「ok + 用量精确 + 候选解析通过」**：未知用量（含 `ok{usage:unknown}` 与 `usage_unknown` 带文本）、拒绝、失败、协议错误、`denied` 一律不落盘。落盘由 `createModelCandidateSource` 的可选回调 `onExact` 触发，回调只在上述条件成立时被调用。
- **写入**：先 `PathGuard.checkOutput(分片目录)`（落工具仓库树 / git 树 / 符号链接逃逸 → 拒），再 `mkdirs 0700`、`checkLeaf(目标)`（已有叶子须 0600 本人常规文件，不符不覆盖）、`tmp-<nonce>` + `O_EXCL 0600` + `rename` + `fsyncDir`。**写失败不影响抽取结果**：吞掉并计 `write_failed`。
- **目的地现取**：键里的目的地每次 `extract` 从 `resolveDestination()` 现取；为空或不可规范化 → 绕过缓存（不读不写，计 `bypassed`），由管线按审批拒绝。
- **统计出口**：`cacheStats = {hits, misses, corrupt, writes, write_failed, bypassed}`（S2.7 的偏差报告取 `hits`）；inner 的 `stats`（`denials` 读它）原样保留。
- **新锚点**：M-CACHE-KEY-MODEL、M-CACHE-KEY-VERSIONS、M-CACHE-NO-BODY、M-CACHE-HIT-NOCALL、M-CACHE-REBIND、M-CACHE-ONLY-OK、M-CACHE-ONLY-OK-EXACT、M-CACHE-CORRUPT-MISS。

### 16.13 `kw eval-judge` 实现订正（S2.5c；只增，不改 16.1–16.12）

- 命令：`kw eval-judge --config <path>`（`--json` 同其他命令）。先读冻结对集（`examples/synthetic/judge-quality/` 的 `FREEZE.json`、`PAIRS.sha256`、`pairs.json`，三者互相核对；任何不符 → `E_EVAL_JUDGE_PAIRS`，**在构造适配器之前**），再构建前核对（审批 → 传输安全 → 凭据 → 才构造传输与适配器），然后经完整 `ModelPipeline`（预算 / 审批 / 账本全在）逐对判定。
- 只允许 `gateway` / `claude-api`；`fake` / `claude-cli` → `E_ADAPTER_UNAVAILABLE`（fake 来源或实验适配器的报告不是放行线 4 证据）。
- 审批范围：用途 `verify` × 类别 `synthetic-judge-eval`（`egress.approvals` 须显式覆盖；只有构建审批 → 退出码 3）。判定请求带的类别同口径。
- 失败 ≠ 被拒：只有判定器返回 `ok` 的对才进「是否被拒」表；失败的对（协议错误 / 重试耗尽 / 策略拒绝 / 预算或审批拒绝）留空，`scorePairs` 按 fail-closed 记漏（unsupported）/ 误拒（supported）。
- 报告 `D/eval/judge-quality-<run>.json`（0600，恰好 17 个键；不存 URL、凭据）；`verdict` 只按冻结阈值算；`endpoint_kind`（`loopback` / `remote`）由组合根按解析出的 origin 写入；`prompt_version` 取 `model/judge.ts: JUDGE_PROMPT_VERSION`，`wire_version` 取适配器的编解码常量。
- 退出码：报告未通过 `verifyQualityReport`（阈值未过、来源为回环、自报与重算不符等）→ `E_EVAL_JUDGE_FAIL`（5，新码，只增）；stdout 先输出 `report_file / verdict / missed / false_rejected / recall / false_reject / tokens_charged / denied / accepted`。回环桩上跑出的报告必为 `accepted: false`（证明机制，不算放行线 4）。
- 提示词：`JUDGE_PROMPT_VERSION = 'kw verify v1'`（= FREEZE 记录的版本）。**KW2 未经真模型调优**（无网关）；提示词文本由 `test/eval/judge-run.test.ts` 的文本摘要钉死（M-JUDGE-PROMPT-PIN）：改文本必须同时起新版本号并更新钉；`FREEZE.json` 不动。
- 锚点：M-EVAL-FAIL-NOT-REJECT、M-JUDGE-PROMPT-PIN。

### 16.14 claude-cli 实现订正（S2.6；只增）

- 目的地固定（不可配置）：`adapter: claude-cli`、`endpoint: cli:claude`（不可连接的标记，`normalizeEndpoint` 原样接受，`splitEndpoint` 返回 null）、`account: local-cli`。审批须显式写这三项（fixture 语料；内置夹具审批不对它生效）。
- 配置：`model.cli: {executable_env, version}`（仅 claude-cli；其余适配器带它 → `E_CONFIG`）、`model.api_key_env`、`model.models` 三者缺一 → `E_CONFIG_HALF`（X4 / X2 在先）；`endpoint_env` 对 claude-cli 无意义（被忽略）；`account` 仍 `not_for_adapter`。可执行文件路径取 `executable_env` 的值（须绝对路径，缺 → `E_ADAPTER_UNAVAILABLE`）；凭据缺 → `E_ADAPTER_CREDENTIAL`；都在构造 runner 之前。
- 隔离（`adapters/claude-cli.ts`，经 `ProcessRunner` 端口）：固定旗标 `CLI_ISOLATION_ARGS`（`-p --output-format json --no-session-persistence --strict-mcp-config --mcp-config {"mcpServers":{}} --disable-slash-commands --tools ""`）、工作目录与 HOME 为 `D/cli-sandbox/{work,home}` 的空目录（PathGuard 创建）、环境白名单仅 `PATH / HOME / ANTHROPIC_API_KEY / CLAUDE_CODE_MAX_OUTPUT_TOKENS`、首次调用前 `--version` 首段必须等于配置的版本（否则 `protocol_error: cli_version_mismatch`，且不发请求）、user 文本只走 stdin（不进 argv）、stderr 丢弃。
- **旗标集合未经官方文档逐项核实**（本块无网络）：以固定版本的 `claude --help` 为准，KW5 前真机核对；`cli-runner.ts` 的真 spawn 路径**未真机演练**（测试走注入替身）。
- 恒实验：`CLAUDE_CLI_EXPERIMENTAL = true`；`kw status` 输出 `adapter_experimental: true`、`claude_cli_real_corpus_ready: false`、`experimental_note`；`kw build`（含 `--estimate`）摘要带 `experimental` 字段；`verifyCliAudit` 本块对任何输入返回 not ok（M-CLI-EXPERIMENTAL）。
- 结果映射：用量两项均为非负安全整数才 exact，其余 unknown；`is_error` → `cli_error`；非 JSON / 形状不符 → `bad_response`；非零退出 → `cli_exit`；输出超限 → `body_too_large`；启动失败 → `cli_spawn`；中止 → `retryable{timeout}`；永不抛。
- 锚点：M-CLI-EXPERIMENTAL、M-CLI-ISOLATION-ARGS（`CLI_ISOLATION_ARGS` 丢旗标 → `test/adapters/claude-cli.test.ts` 变红）。

### 16.15 偏差报告实现订正（S2.7；只增）

- `kw build` 结束（成功或失败）写 `D/eval/estimate-deviation-<build_id>.json`（0600，恰好六个键）；`estimated` 取构建前的 `--estimate` 同口径上界，`actual` 取账本里本构建 `settle.charged`（按对应 `reserve` 的用途归类，重试各计），`ratio = actual.total / estimated.total`（估算为 0 记 0，不出 NaN），`overrun_count` / `unknown_count` 取 `settle.reason`，`cache_hits` 取 `wirePipeline` 新增出口 `cacheStats()`（未装缓存 = 0）。
- 失败路径（如抽取阶段预算耗尽 → `E_BUDGET_VETO` 退出码 4）同样写报告，写失败不盖掉原错误。stdout 增 `deviation_report`、`deviation_summary` 两个字段（`--json` 仍是单个 JSON）。估算取不到时不写报告（尽力而为，不影响构建）。
- 锚点：M-DEV-REPORT（失败路径不写报告）、M-DEV-ACTUAL（`actual` 取账本 charged）。

### 16.16 `kw_contract` 升到 2 的兼容策略（S2.8；只增，不改 16.1–16.15 与 §3.5 / §10.2 的原文）

- 版本常量单一来源 `src/util/versions.ts`：`CONTRACT_VERSION = 2`（新写）、`READ_CONTRACT_VERSIONS = [1, 2]`（读侧）、`CONFIG_VERSION = 2`（配置）。上文 §3.5 / §10.2 等处示例里的 `"kw_contract": 1` 是 v1 的历史写法，读侧继续接受；新写一律为 2。
- 新写：`MANIFEST.json`（`buildManifest`）与 `RELEASE.json`（Renderer）的 `kw_contract` 为 2；清单摘要与 `release_sha256` 照常覆盖该字段，因此 v1 / v2 文档摘要不同，已发布的 v1 物不被改写。
- 读：快照清单与 `RELEASE.json` 的 `kw_contract` 只认数字 1 与 2（严格判定 `isReadableContractVersion`：0 / 3 / 字符串 "2" / 2.5 / null / 缺失 / 数组 / NaN 均拒）。快照 → `E_SNAPSHOT_MISMATCH{reason: manifest_shape}`；`RELEASE.json` → `E_RELEASE_TAMPERED{reason: release_json_kw_contract}`。读出值保持原样（不升级改写）；v1 与 v2 同内容读入后除 `kw_contract` 外逐字段相等。以 v1 为 current / previous 的下一次构建照常发布，新发布物写 2。
- 配置：`kw.yaml` 的 `version` 只接受 2；为 1 → `E_CONFIG{path: version, reason: unsupported_v1_migrate_set_version_2}`（迁移 = 把 `version: 1` 改为 `version: 2`，其余字段无变化）；其余值 → `E_CONFIG{reason: must_be_2}`；缺失 → `E_CONFIG{reason: required}`。`kw init` 骨架写 `version: 2`。
- 缓存键含 `contract_version`：升到 2 后旧（v1）抽取缓存条目自然失效（重新抽取一次，不是错误）。
- 锚点：M-CONTRACT-READ-SET（读集合）、M-CONTRACT-WRITE-2（`buildManifest` 新写版本）、M-CONTRACT-CONFIG-ONLY-2（配置只接受 2）。见证：`test/contract/versions.test.ts`、`test/net/build-e2e.test.ts`（C7.3）。

### 16.17 整分支自查订正（S2.8；只增，收紧 16.2 / 16.6 / 16.14 的边界）

- 端点端口 0 一律拒（`normalizeEndpoint` 返回 null）：Node 的 `http(s).request` 把 0 当缺省端口回落到 80 / 443，会使审批绑定与实际连接目标不一致。
- `verifyQualityReport` 增判：报告的 `prompt_version` 必须等于 `FREEZE.json` 的 `judge_prompt_version`（不等 → 原因 `prompt_version_mismatch`，PASS 条件之一）；`run_at` 与 `frozen_at` 按真实 UTC 日历校验（拒 `2026-99-99`、`2026-02-31`、`T:Z`、小时 > 23）。
- 配置：`claude-cli` 半填 `model.cli`（只给 `executable_env` 或只给 `version`）与完全不写 `model.cli` 同一优先级——先过 X4（`corpus: real` → `E_ADAPTER_EXPERIMENTAL`），之后才以 `E_CONFIG_HALF` 点名缺项。
- 锚点：M-QG-PROMPT-VERSION（`verifyQualityReport` 不比对 `prompt_version`）、M-ENDPOINT-PORT0（`normalizeEndpoint` 放行端口 0）。

### 16.18 验收退回订正（S2 验收；只增，收紧 16.2 / 16.5 / 16.6 / 16.8 / 16.13 的边界，不改原文）

- 缓存写入键取**实际发送的目的地**：`ModelPipeline.call` 的 `ok` 结果带 `sent_to`（该次成功尝试随请求签发的目的地）；抽取缓存的写入端只按 `sent_to` 派生键（`writeKeyOf`），缺失即不写，不回退到写时重新现取。读侧键仍每块现取。效果：响应等待期间端点变量被改投到另一个同样已批准的目的地，条目仍落在实际发送目的地的键下。
- `kw eval-judge`：整次跑批的 `resolveDestination` 固定为装配时核准的目的地（`approveForJudgeEval`），报告的 `endpoint_kind` / `endpoint_origin_sha256` 与发送目的地同源；逐次发送前审批与时钟核对不变。缺端点变量（未设 / 空）= 缺 env = 退出码 3（`E_ADAPTER_UNAVAILABLE{reason: endpoint_env_missing}`）；非空但格式非法仍是 `E_CONFIG`（2）。
- `claude-cli` 沙箱：`--estimate` 与装配 / 审批核对**不落盘**；沙箱目录为本次运行专用 `D/cli-sandbox/run-<nonce>/{work,home}`，在真正要跑之前（`Approved.prepare()`）由 PathGuard 创建；叶子已存在或同一装配二次 prepare 一律 `E_ADAPTER_UNAVAILABLE`（`sandbox_exists` / `sandbox_reused`）。不自动清理旧目录（FsPort 不增操作）。这只保证目录初始为空，不是真 CLI 的隔离证明（16.8 的「未真机演练」仍然成立）。
- 子进程驱动：超限 / 中止先行返回后，迟到的 `data` / `close` 事件不再累计、不再 kill、不再按总量分配缓冲区（入口检查已结束）；已收集的块立即释放。
- 抽取缓存读侧 1 MiB 上限是**流式硬上限**：`readSmallFile(fs, path, maxBytes)` 在已打开的 fd 上先查 `fstat.size`，读循环里按累计字节越限即停（`too_large` → 缓存记 `corrupt`）；不先整块读入再比较。
- 端点主机必须是**字面规范形**：原始 authority 的主机（去端口、忽略大小写）须与 URL 解析结果逐字相同。百分号转义、`127.1` 一类缩写、十六进制 / 整数 / 前导零写法、IPv4 尾点、非规范 IPv6 一律 `normalizeEndpoint` → null，审批绑定与回环判定只看字面。
- 判定质量放行线锁定契约值：`parseFreeze` 要求 `thresholds` 恰为 `unsupported_recall_min = 0.9` 与 `supported_false_reject_max = 0.2`（`CONTRACT_THRESHOLDS`），范围内但不同（只改 FREEZE.json 的阈值而对集摘要仍匹配）→ `E_EVAL_JUDGE_PAIRS{reason: freeze_threshold_contract}`。
- `--rebuild` 不出估算偏差报告（估算只读当前源，与历史快照的实绩不是同一输入）。
- 依赖闸：`cache/` 对 `model/` 只放行 `model/extract`（解析器）；`model/` 其余模块一律不得 import。
- 锚点：M-QG-FREEZE-CONTRACT-THRESHOLDS（`parseFreeze` 不核契约阈值）、M-ENDPOINT-AUTHORITY-LITERAL（`normalizeEndpoint` 不核原始主机字面）。

---

## 17. KW3 查询入口:技能 `kw` + 本机 stdio MCP(只增不改)

本节只新增,不改 §1–§16 的任何原文。落点:`src/mcp/`(纯协议与校验)、`src/cli/mcp.ts`(组合根)、`skill/kw/SKILL.md`(技能)。技能上架 skills-hub 不在本块(第 7 块,且先问 owner)。

### 17.1 工具面(只读,恰四个)

| 工具        | 必填      | 可选                            | 返回(均带 `release_id`、`snapshot_created_at`、`data_notice`)                                                            |
| ----------- | --------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `kw_index`  | —         | `release_id`、`limit`、`cursor` | `total`、`pages: [{page_id, bytes}]`、`next_cursor?`                                                                     |
| `kw_page`   | `page_id` | `release_id`                    | `page_id`、`text`                                                                                                        |
| `kw_search` | `query`   | `release_id`、`limit`、`cursor` | `total`、`results`(`kind: page` 带 `page_id`;`kind: fact` 带 `fact_id`、`page_id`、`outcome`、`excerpt`)、`next_cursor?` |
| `kw_fact`   | `fact_id` | `release_id`                    | `fact_id`、`fact`(§10.2 的 FactRecord)、`truncated`                                                                      |

- **严格参数**:`arguments` 必须是对象(缺省视为 `{}`);出现任何未列出的键(`path`、`url`、`key`、`uri` 及其他)一律 `E_MCP_BAD_INPUT{field: arguments, reason: unknown_field}`;已知键各走自己的校验器;校验先于任何 I/O(坏输入不打开版本、不写租约)。
- **只接受逻辑 ID**:
  - `page_id`:去掉 `.md` 后最多 4 段 `[A-Za-z0-9][A-Za-z0-9._-]*`(段不以 `.` 结尾)、无 `..`、无 `//`、≤ 256 字符、以 `.md` 结尾;**权威闸是已登记集合**:本版本 `RELEASE.json.files` 中通过同一文法的 `.md` 页(`facts.json`、`contrib.json`、`RELEASE.json` 永不经 `kw_page` 取;磁盘上存在但未登记的文件不可读)。文法合法但未登记 → `E_MCP_NOT_REGISTERED`。
  - `fact_id`:`f-` + 1..64 位 `[A-Za-z0-9]`;不存在 → `E_FACT_UNKNOWN`(透传)。
  - `release_id`:`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`,无 `..`、不以 `.` 结尾。
  - `limit`:整数 1..20(缺省 10);`cursor`:规范十进制(`0` 或无前导零,≤ 6 位);`query`:NFKC 小写后 trim 非空、≤ 256 字符、≤ 8 词、无控制字符(C0、DEL、C1、U+2028/2029),**只做子串匹配**(无正则)。
- **`kw_search`** 检索对象:页面 id(含实体 slug)与事实的 `entity.type / entity.key / attribute / scope / rows[].value`;**不检索引文与证据**;词之间取 AND;顺序确定(页面按 id、事实按 id,页面在前)。cursor 越界 → 空结果、无 `next_cursor`。
- **`kw_fact`** 的值与证据里的每个字符串字段超过 4000 字符按码点截断并置 `truncated: true`(`facts.json` 原件不变)。

### 17.2 `ReleaseHandle` 增量(只增,不动 §11.7 原文;KW4 并行依赖该端口,点名)

`ReleaseHandle` 新增两个只读成员,`readPage` / `readFact` 语义不变:`listFiles(): {path, bytes}[]`(来自已验签 `RELEASE.json.files`,不含摘要)与 `readAllFacts(): Promise<Record<string, FactRecord>>`(按清单摘要校验 `facts.json` 字节后解析,逐条 `parseFactRecord`,任一条不符 `E_RELEASE_TAMPERED`;`readFact` 与它共用同一份校验加载逻辑)。测试替身须实现全部成员。

### 17.3 版本固定(Q3)

- 每个成功结果带 `release_id`。缺省:本次调用 `open()` 无参读 `current`;显式 `release_id`(或服务级固定,见下)→ `open({release_id})`,**不读 `current`**。
- 固定版本不可用(不存在 / 构建中 / 孤儿 / 隔离 → `E_RELEASE_UNPUBLISHED`;目录消失 `E_RELEASE_GONE`;被改 `E_RELEASE_TAMPERED`)→ 工具报错,**绝不回退到 `current` 或其他版本**,错误结果不含任何 `release_id`。打开成功后若句柄的 `release_id` ≠ 请求值 → `E_RELEASE_PIN_VIOLATION`(纵深防御)。
- **续页**:`cursor` 必须与显式 `release_id`(或服务级固定)同给,否则 `E_MCP_BAD_INPUT{field: cursor, reason: requires_release_id}`。
- **服务级固定** `kw mcp --release <id>`:启动即核对该版本可打开(失败 → 对应 KwError 的退出码,不进入循环);之后缺省调用读该版本,显式 `release_id` 与之不同 → `E_MCP_PIN_MISMATCH`。
- **租约**:`open` 会在存储根下写读者租约(§11.7),所以本机 MCP 并非零写;每个工具调用在 `finally` 关闭句柄(`leases/<id>` 不遗留)。`kw status` 仍零写。

### 17.4 引文是数据(Q1)

页面文本、值、引文只作为 JSON 字符串字段放进固定键信封;服务从不解析、执行或跟随其中内容;输出整行 `JSON.stringify` 且显式转义 U+2028 / U+2029,不含原始换行。错误输出只含固定短码与白名单字段(`code`、`field`、`reason`、`retry_after_ms`),**不回显输入、不透传底层 message / detail / 其他版本名**。

### 17.5 限额

| 项       | 值                                                                   | 超限                                                                        |
| -------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 结果数   | `limit` ≤ 20(缺省 10)                                                | `limit` 越界 `E_MCP_BAD_INPUT`                                              |
| 响应大小 | 整行 ≤ 1 MiB(含 jsonrpc / id 外壳;转义最坏约 4 倍,≤ 100 KB 的页安全) | `E_RESPONSE_TOO_LARGE`,**不静默截断**                                       |
| 入站行   | ≤ 1 MiB(按字节流式计数,超限丢弃到下一个换行,只回一条 -32600)         | -32600 `line_too_long`                                                      |
| 速率     | 令牌桶,容量 30、每秒补充 10(注入时钟;回拨按 0 计)                    | `E_RATE_LIMITED{retry_after_ms}`;`tools/call` 入口先扣令牌,坏输入同样占配额 |

### 17.6 协议与 CLI

- 依据 MCP 2025-06-18(lifecycle / transports / tools)自写最小服务,不引 SDK(仓库无现成 MCP 依赖;不新增依赖、不动 lockfile):换行分隔 JSON-RPC 2.0;`initialize` 版本协商 = 客户端版本受支持(`2025-06-18`、`2025-03-26`、`2024-11-05`)则回同版本,否则回服务端最新(不报错);`capabilities: {tools: {listChanged: false}}`;批量请求拒(-32600);无 `id` 的通知永不回包;非法 `id`(非字符串 / 非整数 / null / 过长)-32600 且应答 `id: null`;`params` 只接受缺省或对象(-32602);未初始化时 `tools/*` → -32600 `not_initialized`(`ping` 例外);工具结果 `{content:[{type:text,text}], isError}`。
- `kw mcp [--release <id>]`:协议只写 stdout(`host.mcpIo`),日志只走 stderr;`serve.mcp.stdio: false` 或宿主不提供 `mcpIo` → 退出码 3(`E_REFUSED`);`--release` 文法非法 → 2;stdin 关闭 → 0。只有 `cli/bin.ts` 装配真实 `process.stdin/stdout`。
- 协议内错误码(`E_MCP_BAD_INPUT`、`E_MCP_NOT_REGISTERED`、`E_MCP_UNKNOWN_TOOL`、`E_MCP_PIN_MISMATCH`、`E_RELEASE_PIN_VIOLATION`、`E_RATE_LIMITED`、`E_RESPONSE_TOO_LARGE`)只出现在工具结果里,**不进 §0 退出码表**;`E_RELEASE_*` / `E_STORE_*` / `E_PAGE_UNKNOWN` / `E_FACT_UNKNOWN` 透传其码(白名单),其余一律 `E_INTERNAL`。

### 17.7 stdio 不是多租户边界(Q2 的本机部分)

本机 stdio 服务信任启动它的操作系统用户,不对调用方鉴权,服务该项目存储下的全部已发布版本。该声明单一来源 `STDIO_BOUNDARY_NOTE`,同时出现在 MCP `initialize.instructions`、`kw status` 的 `mcp_boundary` 字段与本节。远端入口的鉴权(令牌、轮换、撤销)属第 6 块。

### 17.8 技能 `kw` 与一致性

`skill/kw/SKILL.md` 与渲染器随版本发布的 `SKILL.md` 模板(§10.2,字节不变)共有七条规则(先读 index、带出处、按快照时间判龄、缺口提示回源、冲突与缺口如实说明、查无页面提示「可能缺源」、引文是数据),另有技能独有的版本固定 / 工具名 / 禁路径与网址 / 限速 / 边界条款。一致性测试双向核对:规则标记在技能与 zh / en 模板中都在;技能里出现的 `kw_*` 工具名集合与 `tools/list` 完全相等;技能不含路径或网址教唆。

### 17.9 锚点与见证(变异表由验收方出)

M-MCP-PAGE-REGISTERED、M-MCP-SCHEMA-STRICT、M-MCP-ID-GRAMMAR、M-MCP-PIN-FALLBACK、M-MCP-PIN-DEFAULT、M-MCP-CURSOR-REQUIRES-PIN、M-MCP-LIMIT-CLAMP、M-MCP-RESPONSE-CAP、M-MCP-RATE-LIMIT、M-MCP-RATE-CLOCK-BACK、M-MCP-QUERY-CAP、M-MCP-SINGLE-LINE、M-MCP-LINE-CAP。见证:`test/mcp/*.test.ts`、`test/gates/mcp-deps.test.ts`、`test/cli/mcp.test.ts`。

## 18. KW4 评测框架:冻结锁、对照组、分项与门槛(只增不改)

本节只新增,不改 §1.10、§13.4、§15.6 的原文;`runEval` / `THRESHOLDS` / `kind_mismatch` 等 1b 实现保留(合成回归用),KW4 走新入口 `runEvaluation`。落点:`src/eval/{freeze,scoring-spec,scoring,meter,control,arms,judge,harness}.ts`。只用合成语料与录放 / 确定性臂,不起真模型、不出网、不接真语料;`kw eval` CLI 不在本块。

### 18.1 冻结锁 `EVAL.lock.json` + `EVAL.lock.sha256`

- 摘要文件恰为一行 `<64 位小写 hex>  EVAL.lock.json`(可带结尾换行);锁是规范 JSON(递归键序)+ `\n`,键集严格相等(未知键 / 缺键 → 拒)。
- 字段:`kw_eval_lock: 1`;`questions_sha256`(题集字节);`answers_sha256`(`[{id, expect}]` 按 id 排序的规范 JSON 摘要);`sample_size`(正整数)与 `kinds{answer,refuse,conflict}`;`corpus: [{path, sha256}]`(路径唯一、已排序、无 `.` / `..` / 空段 / 反斜杠 / 绝对路径;摘要为文本 UTF-8 字节);`control_script_sha256`;`scoring_sha256`(= §18.3 口径文本摘要);`thresholds`(§18.5);`arms{model_id, budget{max_read_chars, max_tool_calls}}`(两项均为正整数)。
- 可选带外固定 `pinLockSha256`:给了就必须是 64 位小写 hex 且等于锁摘要(空串必拒);攻击者同时重写锁与摘要文件也过不了。

### 18.2 运行前核对(`verifyFreeze`,fail-closed,任一不符 `E_EVAL_FREEZE{reason}`,退出码 3)

顺序:锁摘要 → 锁形状 → **题集字节摘要(通过后才解析,不符则零解析零读题)** → 标准答案摘要 → 样本量与各种类数 → 语料清单**精确相等**(多一个、少一个、改一字节都拒;`questions.json` 混入语料即「多出」,对照臂因此 grep 不到标准答案)→ 对照脚本摘要 → 口径摘要。产物是品牌化冻结物 `Frozen`;`runEvaluation` 只收它(裸对象、复制品 → `E_EVAL_ARMS{not_frozen}`)。冻结 = 题集 / 标准答案 / 样本量 / 判分口径 / 门槛 / 预算 / 对照脚本 / 语料清单一次固定,**被测 wiki 不入锁**(它是被测物)。

### 18.3 判分口径 v1

文本是 `src/eval/scoring-spec.ts` 的 `SCORING_SPEC_V1`,摘要入锁;改口径必须重冻。要点:

- 分类沿用 §13.4 的五类 + `kind_mismatch`;**预算耗尽无条件 `kind_mismatch`**(优先于期望种类,含期望拒答的题)。
- 分项:正确率 = 失败为空或 `citation_unsupported` 的题数 / 样本量;引用支持率 = 值正确的作答里引用成立者 / 值正确的作答数(分母 0 → 未定,不过);错误现行、应拒答却答、冲突漏报、关键事实丢弃(计数);读入字数(总与每题)与工具调用数。
- **引用由判分侧独立重解析**:wiki 臂交出证据记录,判分侧对冻结快照字节按 §15.6 的域规则重算「区间含声明值」;对照臂的引文必须逐字出现在冻结语料该文件里且含声明值。臂的自报一律不用。
- **关键事实在场由判分侧据被测发布版 `readAllFacts()`(§17.2)判定**,不取臂自报;对照臂恒在场(它读原文,没有「wiki 丢事实」)。

### 18.4 对照组与计量

- 同模型同预算:两臂各自声明 `model_id` 与 `budget`,必须与锁相等(规范串比较),否则 `E_EVAL_ARMS{model|budget:<臂>}`,两臂都不运行;**预算由 harness 按锁构造 `ReadMeter`,臂无法自选**,臂自报与锁一致而实际多读的,仍被 meter 截断。录放 / 确定性臂的 `model_id` 只是登记标识,不证明录制来源(真模型的同模型证明属 KW5)。
- 对照臂 = 回放脚本(信任边界:严格解析,摘要在锁内)中的 `grep`(定串、大小写不敏感,输出 `路径:行号:行文本`)+ `read`(读原文全文);读语料外路径、脚本缺题 → `E_EVAL_ARMS`。
- **计量单位**:文本交付按 UTF-16 码元数;回源字节按字节数(码元数的上界,对 wiki 臂更严);每次工具调用记 1 次(空读也记)。**wiki 臂计:索引 `facts.json`、页面、事实记录、回源字节;对照臂计:grep 输出与读入全文。** 超出 `max_read_chars` 或 `max_tool_calls` → `E_EVAL_BUDGET`(退出码 4),该次读取不交付、不计字、不计次,harness 捕获并记 `over_budget`。
- 答题侧只收到 `{id, question, fact_key?}`;看不到 `expect.kind` 与标准值。每题每臂各新建 meter;单题抛错(预算除外)向外传播,不缩小分母;`sample_size ≠ 实际评分题数` 判不过。

### 18.5 门槛(fail-closed,不编造数值)

`thresholds` 键集严格:`wrong_current_max`(只能 0)、`should_refuse_answered_max`、`conflict_missed_max`(整数 0..1,**只许收紧**)、`kind_mismatch_max`(只能 0)、`key_fact_dropped_max`(非负整数或 `null`)、`answer_rate_min`、`citation_support_min`([0,1] 的有限数或 `null`)。`null` = 未定(真题集冻结时才定):该闸状态 `unset`,**整体不过**。判定规则:`passed` ⇔ 每个闸**正面满足**(`pass`)——缺失、`null`、NaN、非有限、越界、放宽、非对象一律 `unset` / `fail`;n = 0、比率分母 0 同样不过。`judgeGates` 不依赖 `verifyFreeze` 的前置校验也成立。

- 合成夹具锁里的数值(`key_fact_dropped_max: 0`、`answer_rate_min: 1`、`citation_support_min: 1`、预算 `max_read_chars: 200000` / `max_tool_calls: 16`)**只是夹具数据**(两份合成题集、确定性臂)。真题集的 `answer_rate_min` / `citation_support_min` / 预算数值由 owner 在 KW5 冻结真题集时定,本块不预设。
- 与对照组的比较(读入字数比、正确率差)**只报告,不设门槛**(合成语料太小;§13.4 已声明「下降一个数量级」留真题集);KW5 要启用须经契约增补。

### 18.6 两份合成题集与负例

- `examples/synthetic/`(KW1 集;题集 / 摘要 / 脚本不动,新增锁与对照脚本)与 `examples/synthetic-b/`(独立目录,自带 `.kw-fixture`、脚本、题集、锁、对照脚本;实体、取值、题型分布不同,经真 `kw init --fixture` + `kw build` 构建)各自 `verifyFreeze` 后复跑 `runEvaluation`,均须通过;各自的负例必红:视图层篡改现行值、磁盘层篡改 `facts.json`(读者拒绝)、丢事实、引文区间篡改、冲突压成单值 / 拒答题被作答、语料被改(冻结核对即拒)。

### 18.7 新错误码与锚点(只增)

`E_EVAL_FREEZE`(3)、`E_EVAL_ARMS`(3)、`E_EVAL_BUDGET`(4)。锚点:M-FREEZE-LOCK-DIGEST、M-FREEZE-QUESTIONS-DIGEST、M-FREEZE-ANSWERS-DIGEST、M-FREEZE-SAMPLE-SIZE、M-FREEZE-CORPUS-EXACT、M-FREEZE-SCORING-DIGEST、M-FREEZE-STRICT-KEYS、M-GATE-LOOSEN-REJECT、M-GATE-POSITIVE、M-GATE-UNSET-FAILCLOSED、M-GATE-WRONG-CURRENT-ZERO、M-GATE-REFUSE-LE1、M-GATE-CONFLICT-LE1、M-SCORE-OVERBUDGET、M-SCORE-CORRECT-RATE、M-SCORE-CITE-INDEPENDENT、M-SCORE-FACT-ORACLE、M-METER-BUDGET-CAP、M-METER-INDEX、M-METER-SOURCE、M-METER-TOOL-RESULT、M-ARMS-SAME-MODEL、M-ARMS-SAME-BUDGET、M-ARMS-NO-EXPECT、M-RUN-SAMPLE-COMPLETE。见证:`test/eval/{freeze,freeze.props,scoring,meter,harness}.test.ts`、`test/gates/eval-deps.test.ts`。

## 19. KW5 第一份真语料:公开语料窄化例外、闸、冻结与泄露扫描(只增不改)

状态:**契约收束版**(2026-12-15 把评审第 3 轮与自查补强并入各小节,不再有「冲突以某节为准」式覆盖);尚无真跑批实现,落点分段 S5.x 见 §19.10,S5.0 的协议编解码见 §19.11。只追加,不改 §1.7 / §16 / §18 原文;凡与上文冲突处以「订正见 §19.n」登记于此。本节不含任何端点地址、域名、凭据或本机路径:端点永远是「使用者配置的 OpenAI 兼容端点」,经环境变量给出(§16.2)。

### 19.1 范围与总则

- **窄化例外,不是全面放开**:KW5 仅允许一种真语料——**已公开的代码仓库在某个固定提交上的文件**(`scope: public_only`)。私有语料、含私有信息的语料、公开性无法声明的语料,一律拒(§19.2 G1),直到未来另有契约增补并补齐 §19.3 四项事实。
- **未确认项不算满足**:ROADMAP KW5 前置「owner 确认端点的数据留存、日志与访问范围」**尚未满足**。本节把它改写为「owner 于 2026-12-15 裁定的公开语料窄化例外」:四项事实(留存、日志是否含正文、可见范围、是否转发第三方)在审批记录里**逐项记 `unconfirmed`**,放行只因为送出的内容本就公开;任何代码路径、报告、状态输出**不得**把 `unconfirmed` 写成或推成「已确认 / 可接受」。
- **公开性是 owner 声明,工具不可独证**(同 §16.6 对 `endpoint_kind` 的口径):工具能核的只有「读到的文件 = 锁里的清单」。**带外 pin 只证明锁没被改,不证明授权**(同一主体可自己重做锁并自己给 pin)。因此首次真发送前**必须另有验收证据**:(i) 固定提交在公开仓库公开可达(验收方独立核,不取操作者自报);(ii) owner 对**被选中文件的内容**(而非仅仓库)做了审阅声明,声明绑定 `files_manifest_sha256`。二者缺一 → `E_REAL_CORPUS_GATE{attestation}`;报告与登记仍如实写「自报」。仓库公开不等于其中每个提交、每个文件都已公开,更不等于文件不含私有信息。
- X2 订正:`corpus: real` 且配置**没有** `egress.real_corpus` 块(含缺省值)→ 行为不变,`E_CORPUS_REAL_UNAVAILABLE`;**带该块**但 §19.2 任一闸不过 → `E_REAL_CORPUS_GATE{reason}`(或 `E_REAL_BUDGET_UNCONFIRMED` / `E_REAL_CORPUS_SCAN_HIT`);全部满足才放行。校验顺序 X5 → X4 → 适配器可用 → X2(本节)→ X1 不变。
- **本节新增的数值与版本裁定(2026-12-15,主代理)**:(1) 新增审批用途 `answer`(§19.2 G6);(2) `kw_eval_lock` 升到 2(§19.4);(3) `kw_contract` 升到 3(+1,§19.10 落点 S5.2,口径同 §16.16:读集合增为 {1, 2, 3}、新写 3);(4) `SECRET_NAME_EXEMPT` 精确名增 `eval_max_tokens`(§19.2 表)。四项都只增,不改既有取值的含义。

### 19.2 真语料闸 `assertRealCorpusGate`(构建前、评测前、每次真调用批次前共用同一函数,fail-closed)

**配置块 `egress.real_corpus`**(`corpus: real` 且带该块时按本节校验;**无该块仍是 `E_CORPUS_REAL_UNAVAILABLE`(X2 订正,优先级不变)**;其余 `corpus` 取值出现该块 → `E_CONFIG{reason:'not_for_corpus'}`;前序检查(X5 → X4 → 适配器可用)不过时仍先报各自的错,三类错误优先级用例必有)。键集**严格相等**,未知键 / 缺键 → `E_CONFIG_HALF` / `E_CONFIG`:`scope`、`lock`、`owner_grant`、`acceptance_record`、`budget_confirmation`、`judge_quality_report`。三份受控记录与锁摘要的**带外摘要不在配置文件里**(见下「信任根」)。

| 键                           | 类型                                           | 说明                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scope`                      | 字面量 `public_only`                           | 唯一允许值;缺 / 其他 → `E_REAL_CORPUS_GATE{scope}`                                                                                                                                                                                                                                                                   |
| `lock`                       | `{path}`                                       | 语料锁 `REALCORPUS.lock.json`(§19.4);其带外摘要 `lock_pin_sha256`(64 位小写 hex)只经环境变量或命令行给出,**不得**只存在于被核对的文件旁,也不入任何配置文件                                                                                                                                                           |
| `owner_grant`                | `{path}`                                       | `OwnerGrant`(见下)的路径;**这是唯一的授权入口**,配置里没有内联的 `public_attestation`                                                                                                                                                                                                                                |
| `acceptance_record`          | `{path}`                                       | 验收方出具的核对记录(公开可达核对结论;对 `judge_quality` / `smoke` 则是合成输入授权),绑定**完整 grant 的 sha256**                                                                                                                                                                                                    |
| `budget_confirmation`        | `{path}`                                       | 预算确认(见 G9);字段(按 kind,键集严格):`build` = `{by, on, plan_sha256, grant_sha256, build_max_tokens}`;`eval` = build 的全部 + `eval_max_tokens`;`judge_quality` / `smoke` = `{by, on, plan_sha256, acceptance_sha256, max_tokens}`(无 grant,故以验收核对记录摘要代替 `grant_sha256`);`eval_max_tokens` 是新字段名 |
| `judge_quality_report`       | `{path, sha256, tool_version, prompt_version}` | §19.5 的判定质量真跑批报告登记键(`corpus: real` 的 build / eval 必填;质量批次自身不需要)                                                                                                                                                                                                                             |
| (无 `endpoint_facts` 配置键) | —                                              | 配置里**不接受**端点事实:出现 → `E_CONFIG{reason:'not_configurable'}`。四项事实由代码常量「公开例外事实表」 恒为四个 `unconfirmed`、并随契约版本钉死(测试钉摘要);改变它 = 新契约增补 + 代码改动,不能靠改 YAML 洗成「已确认」。`public_only` 与事实状态**分别**记录、分别输出,不合并成一个总 PASS                     |

各 `kind` 的必填:`build` = 全部键(其 `budget_confirmation` 不含 `eval_max_tokens`);`eval` = 全部。**合成批次(`judge_quality` / `smoke`)不用本块**:它们有**独立的配置入口** `egress.synthetic_batch`,键集严格相等 = {`acceptance_record`{path}(合成输入授权,绑定 `PAIRS.sha256` 冻结集与 `quality_plan` / `smoke_plan`)、`budget_confirmation`{path}(`{by, on, plan_sha256, acceptance_sha256, max_tokens}`)};该块与 `corpus` 取值无关(合成批次的输入本就是合成的),`build` / `eval` 不读取它,反之亦然;缺 / 未知键 → `E_CONFIG_HALF` / `E_CONFIG`。合成批次的验收记录**不绑定 grant**(没有 grant),只绑定合成对集与计划摘要;不得靠填假路径或跳过校验借用真语料块。

**`eval_max_tokens` 豁免**:§0 的 `SECRET_NAME_EXEMPT` 是封闭精确名清单(现有:`key_column`、`key_pointer`、`duplicate_key`、`call_max_tokens`、`build_max_tokens`、`daily_max_tokens`、`max_output_tokens`),新增条目属契约修订,本节即该修订:**只加 `eval_max_tokens` 这一个精确名**,不放宽通配;未加则校验把含 `token` 的字面量字段名当疑似密钥拒掉。`max_tokens` 之类清单外字段名仍拒。配对测试:该名通过、其余疑似秘密字段仍被拒。落点 S5.2。

**信任根(唯一入口)**:`OwnerGrant`、验收方核对记录、预算确认都是**独立受控输入**,不是配置里可随手编辑的字段:配置只放三者的路径,三者的**带外摘要**只经环境变量或命令行传入(各一个,不入任何配置文件)。三份记录互相引用(验收核对记录绑定完整 grant 的 sha256;预算确认绑定运行计划摘要 + grant 摘要),运行时按此顺序验证,任一缺失 / 摘要不符 / 绑定不符 → 装配前零连接、工厂调用 0。

**`OwnerGrant`(owner 授权记录)**:由 owner 本人出具,字段 `{granted_by, granted_on, repo_id, commit_sha, files_manifest_sha256, whitelist_sha256, category, reachability_evidence_sha256, content_reviewed, eval?}`:分别绑定仓库标识串(非 URL)、40 位小写 hex 提交、最终文件清单(= 锁 `files` 规范 JSON 摘要)、白名单(= 锁 `whitelist` 规范 JSON 摘要)、类别、验收方的公开可达核对记录摘要;`content_reviewed:true`;`eval` 是**可选块** `{questions_sha256, eval_lock_sha256}`:eval 必填,build 与 `--estimate` 既不要求也不读取它(故 build / 估算不被题集冻结牵连)。**绑定对象一变(白名单、文件、提交、题集、类别、可达记录)必须重出 grant 并重验**,不是整个 KW5 只验一次。**诚实边界**:工具无法密码学认证 owner 是谁(同一操作者若同时持有配置、锁、pin、授权记录与自洽摘要,工具拦不住自签);防线是**验收方在首次真发送前**对照 owner 对话原文核对并出具 `acceptance_record`。**工具只验绑定,不验谁提供**:它能保证「没有验收记录或记录与 grant 不绑定 → 零连接」,**不能**保证「操作者自制的验收记录一定被拒」;后者属外部操作门禁(验收方在放行清单上亲自核对并亲自提供该记录的带外摘要),报告与登记里该项标「自报」。依赖顺序无环:验收方先出 `reachability_evidence`(公开可达核对记录),grant 引用其摘要,`acceptance_record` 再绑定完整 grant 的摘要。用例:配置、锁、grant、摘要全部自洽但没有验收记录 → 零连接。

**结构(SOLID)**:`assertRealCorpusGate` 只是**编排器**,不承担导出、事实认证、估算、发送或发布。它按生命周期分**三道边界**,各自独立构造、独立测试:(1)**装配前**产出 `VerifiedCorpus`(G2–G5、G7 全量扫描)、`ApprovedEgress`(G1、G1b、G6、`OwnerGrant`、§19.3 固定事实)、`BudgetApproval`(G9:本批预算已获批并绑定运行计划)、质量前置证明(§19.5);**`--estimate` 只接入 `VerifiedCorpus`(含本地全量扫描),接口上拿不到传输工厂、不需要凭据与预算审批**;(2)**每次物理发送前**由同一发送端口按序:校验请求绑定(审批 / 授权 MAC,§16.2)→ 校验正文来源标签(G11)→ **对最终应用层正文做同一扫描**(每次发送含重试;命中 → 该笔零请求并计失败;缓存与上一批模型产物不继承源文件的扫描结论)→ 对 `BudgetApproval` 之下原子预留(`ReservedBudget`)→ 才调用适配器;(3)**登记 / 发布**:登记 attempt 不依赖 PASS;宣告 PASS 或发布才要求 `SealedRun`(§19.6)与通过的判分,且只消费已封存、摘要仍相同的制品,不重渲染待发正文。`build` / `eval` / `judge_quality` / `smoke` 各自声明所需证据集合(§19.8 证据矩阵),**不用布尔开关跳闸**。回放传输与真实传输共用发送端口契约;**装配前失败 = 传输 / 适配器工厂调用数 0;发送前失败 = 该笔回放桩请求数 0**,两类用例分别断言;运行中预算耗尽 → 不再发起下一笔发送;批次之间文件或祖先被替换 → **下一批**零请求(已发出的批次不追溯)。

闸条件(任一不成立 → 退出码 3,`E_REAL_CORPUS_GATE{reason}`;**全部在构造传输与适配器之前,零连接**):

- G1 **仅验形状与范围**(此时锁尚未验证,不做与锁的比较):`scope === 'public_only'`;`OwnerGrant` 字段齐全且形状合法;适配器 ∈ {`gateway`, `claude-api`}(`claude-cli` 沿用 X4;`fake` 在 `corpus: real` 下拒)。
- G2 锁文件原始字节的摘要 = `lock_pin_sha256`;锁形状严格(键集相等,未知键 / 缺键拒;口径同 §18.1);**G2 通过之后**才做 G1b(语料与验收绑定):逐字段与各自**已验证的输入**比较:`OwnerGrant` 对**已验证的锁**——`repo_id`、`commit_sha`、`files_manifest_sha256`(= 锁 `files` 规范 JSON 摘要)、`whitelist_sha256`(= 锁 `whitelist` 规范 JSON 摘要)、`category`;对 `acceptance_record`——`reachability_evidence_sha256` 等于验收方记录里的可达核对记录摘要,且 `acceptance_record` 绑定的 grant 摘要等于 grant 实际摘要;任一不等 → `E_REAL_CORPUS_GATE{attestation}`。**eval 冻结绑定(G8b)不在这里做**:`OwnerGrant.eval.questions_sha256` / `eval.eval_lock_sha256` 与题集锁的比较放在 G8 的题集锁校验**成功之后**(比较的是已验证的题集锁),不等 → `E_REAL_CORPUS_GATE{attestation}`;故 G10 顺序里它排在 G8,不提前。
- G3 全部 `sources[].root` 的 `realpath` 在 `ToolRepoRoot` **之外**且不在任何 git 工作树内(语料必须是**从固定提交导出的干净目录**,不是工作树,于是「已追踪 / 未追踪 / 已忽略」的差别不存在),且与 `data_dir` / `storage.local.root` 互不包含(§1.3 规则 4 沿用)。§1.3 规则 7(仓库内输入的例外)**不适用于 real**。
- G4 **语料清单精确相等**:对 `include` / `exclude` 展开枚举到的 `(相对路径, sha256)` 集合与锁的 `files` 逐项相等——多一个、少一个、改一字节都拒(口径同 §18.2 语料清单)。锁里每个 `files[*].path` 必须被锁内 `whitelist.include` 的某个 glob 命中且不被 `whitelist.exclude` 命中。**`corpus: real` 恰有一个 `sources[].root`**(多 root 同相对路径会在集合比较里折叠 → 拒);校验、扫描、切块**消费同一次读取的字节**(沿用 §3.3 `openUnderRoot`:逐级 lstat、读一次、身份复核),不得「核完哈希再重开路径」;核后发送前文件或祖先被替换 / 换链接 → 身份复核失败 → 零请求(用例必有)。锁的摘要覆盖**锁文件原始字节**,解析后拒重复键、路径别名(`./`、大小写折叠冲突)与非普通文件条目。
- G5 **白名单只含 owner 点名**:锁含 `whitelist: {include: glob[], exclude: glob[], named_by, named_on}`;`named_by` / `named_on` 非空;锁摘要经 `lock_pin_sha256` 带外钉住,故白名单被改即 G2 红。glob 语法沿用 §3.2。KW5 首份语料的白名单**就是 §19.4 写明的 13 个文件(显式路径,不用通配)**,并由闸**谓词**钉住:规范化后 `whitelist.include` 的集合 = 这 13 条、`whitelist.exclude` 为空、`files[*].path` 的集合 = 同一 13 条(三者精确相等);多一项、少一项、等价 glob、非空 `exclude` 都在装配前拒(其余摘要均自洽也拒)。名单变更 = 契约增补 + 新 grant + 新锁。**内置拒收集合(不可配置放宽)**:以 `.` 开头的路径组件、`node_modules`、`.env*`、`*.pem`、`*.key`、`*.jsonl`、`*.sqlite*`、符号链接;命中该集合的文件出现在 `files` 里 → 锁无效(G2)。
- G6 单一类别:`egress.allow_categories` 恰为 `[<锁里声明的唯一类别名>]`;审批覆盖 §16.2 的端点 + base_path 绑定,用途覆盖 `extract / verify`,以及评测答题用途 **`answer`**(**新增审批用途枚举值,2026-12-15 主代理已裁定批准**;落点 S5.3,先于任何真模型答题臂的实现,`Approval.purpose` 与 `ModelPurpose` 各加此值,只增)。审批 `expires_at` 沿用 ≤ 366 天。
- G7 **扫描强制 `block`,且先于任何装配**:`corpus: real` 下 `scan.on_hit = redact` → `E_REAL_CORPUS_GATE{scan_on_hit}`;内置规则与熵检测不得关闭;**对全部白名单文件(含结构名与路径)的全量扫描完成且零命中**,才允许构造传输 / 适配器(不是只预检配置项);任一命中 → `E_REAL_CORPUS_SCAN_HIT`(不是「拒收该文件继续」:公开仓库内出现密钥形态说明白名单点错了,须 owner 重新点名)。**出站正文也要审**:答题臂发送的是问题文本、检索结果与 wiki 派生内容,不只是语料;题集在冻结时对每道题**问题文本**过同一扫描(与 owner 对「可公开发送」的审阅声明绑定),**标准答案与判分引用永不进入答题端口**(类型层隔离,§18.4 沿用)。
- G8 题集 / 标准答案 / 语料锁 / 本配置文件均**不在任何 `sources[].root` 之下**(§18.2 沿用;对 build 与 eval 都适用);**仅 eval** 另要求题集锁 `provenance === 'owner_confirmed_real'` 且其摘要 = `OwnerGrant.eval.eval_lock_sha256`(§19.4)——题集的 owner 确认只认该命中的冻结版本,不认锁文件自带的字面量;build 与 `--estimate` 不被题集冻结牵连。
- G9 **预算闸先于任何真调用**:
  - **估算**:必须先产出 `kw build --estimate` 的**落盘**报告(只读语料、零网络、不持传输端口)。§12.2 的 `--estimate` 现只打印并退出,§16.7 的偏差报告是构建**结束**后才写;估算报告落盘是**新增行为**(写 `D/eval/estimate-<kind>-<run>.json`,0600,`PathGuard` 照管),列入 §19.9 P9。
  - **运行计划(按 kind,各自一份规范 JSON 与计费桶,不共用摘要)**:`build_plan` = {语料锁摘要、adapter、model、wire_version、协议、提示版本、输出上限、`retry_max_attempts`、最坏调用数};桶 `build`。`eval_plan` = `build_plan` 摘要 + 题集锁摘要 + 臂配置;桶 `eval_answer`,**判分调用若存在则单列桶 `eval_judge`**,不挂在答题桶下(是否存在由 §19.5 决定,见 G11)。`quality_plan` / `smoke_plan` = {合成对集摘要(§16.6 `PAIRS.sha256`)、**`wire_version`(§19.11 选择器产出)**、提示版本、模型、输出上限、重试}(§19.12 ②);各自的桶,不依赖真语料锁。无题集时 build 仍可离线生成 `build_plan`;eval 换题集 → `eval_plan` 摘要变 → 旧确认失效;换模型 / 协议 / 提示版本 / 输出上限 / 重试次数 / 语料任一项,旧确认同样失效。
  - **估算口径**:`estimated tokens` 的键固定为 `{extract, verify, curate, answer_wiki, answer_control, judge}`(**KW5 真语料构建下 `curate` 禁用、恒为 0、不计入估算**,§19.12 ①),按上条分别归入各桶;每项是**上界**(输入上界按 §16.11 口径、输出按 `max_output_tokens`,乘以最坏调用次数 = 计划调用数 × `retry_max_attempts`),**每次真跑前由当前配置重算**,不是只核旧报告摘要;重算结果的摘要与 `budget_confirmation.plan_sha256` 不等 → 视为运行计划变化,确认失效。
  - **确认与相等规则**:`budget_confirmation.build_max_tokens` 等于配置 `budget.build_max_tokens` 且 ≥ 估算(build 桶);`eval_max_tokens` 等于配置的评测预算且 ≥ 估算(`eval_answer` 桶,有判分调用时另加 `eval_judge`)。两者都是**相等**,不是「不超过」。确认缺失 / 摘要不符 / 配置预算不等于确认值 → `E_REAL_BUDGET_UNCONFIRMED`(退出码 3)。数值由 owner 确认,本节不预设。
  - **额度与并发**:总调用量与同时在途预留是两件事:前者由估算上界控制,后者由 `budget.max_concurrency` 控制。**额度身份 = `plan_sha256` + `grant_sha256`(`judge_quality` / `smoke` 用 `acceptance_sha256`)**(不含 `by` / `on`;改日期或复制确认文件、换进程都不会得到新额度),账本侧按它索引;两个 attempt 共用同一身份时共用同一额度(§7 `daily_max_tokens` 之外另有确认额度,先到先扣),只够一次时只发出一次(含重试与崩溃恢复);桶余额不足以覆盖本笔 → 该笔零请求。进程崩溃时已预留未结算的请求**按预留全额入账**(沿用 §7 账本恢复口径,S5.2c 核对该口径存在,缺则先补)。每次发送(含重试、并发)先经 `BudgetGate` 原子预留再发送(§7 原样)。
  - 判定质量批次与**单对试跑**(`kind: 'smoke'`,至多 1 对)各有**独立**预算确认与合成输入授权,不以任何已有 PASS 为前提(避免「先有质量 PASS 才能跑质量批次」的循环)。
- G10 顺序:G1 → G2(含 G1b)→ G3 → G4 → G5 → G6 → G7 → G8(含 G8b 题集绑定,仅 eval)→ G9 → **凭据检查** → 才构造传输 / 适配器(沿用 §16.11 装配顺序:凭据缺失时两个工厂调用数均为 0;之后是逐笔发送前授权)。**任一失败时传输与适配器工厂均未被构造,回放桩侧零请求**。
- G11 **发送端口只接受有出处的正文**:每次发送的应用层正文由「来源标签」组成,只允许 `{approved_corpus_chunk, frozen_question, controlled_template, approved_synthetic_pair, derived_from(<授权链内的制品摘要>)}`;**来源不明 → 默认拒**(该笔零请求)。标签**不是**调用方可自填的字符串:发送端口只接收由验证器产生的**窄能力**(不透明引用,类型层不可由调用方构造),并按用途核对「引用 ↔ 最终正文字节」的绑定(`approved_corpus_chunk` 绑定锁内文件与块偏移摘要;`frozen_question` 绑定冻结题集条目;`controlled_template` 绑定固定模板摘要,不得夹带调用方数据);无法绑定 → 该笔零请求。缓存条目、wiki 页、上一轮模型输出只有在其生成记录能追溯到同一 `OwnerGrant` + 同一 `VerifiedCorpus` 摘要时才算 `derived_from`。扫描零命中**不是**放行理由,只是必要条件。用途与可发内容分表:`extract` 只发语料块与受控模板;`verify` 发待核的候选(其 `quote` 与 `fields`)与受控模板——候选属 `derived_from`:`quote` 须是授权链内某语料块的子串、`fields` 须来自同一授权链的抽取生成记录,二者绑定其来源块摘要与最终正文字节;`answer` 只发冻结题的**问题文本**与由授权链检索出的内容;**标准答案与判分引用不进入任何发往端点的请求**(含判分调用:判分侧独立重解析在本地完成,§18.3 沿用;任何新增发往端点的判分调用须先增补契约,故 `eval_judge` 桶在本契约下恒为空)。`judge_quality` / `smoke` 的每次发送只允许 `approved_synthetic_pair` 或 `controlled_template`,发送端校验**实际正文字节与已批准合成对集(§16.6 `PAIRS.sha256` 绑定的冻结集)中该对的条目一致**;`controlled_template` 仅指固定提示模板,不得承载待发数据;这两类不持有 `OwnerGrant` / `VerifiedCorpus`,但走同一套发送前扫描与原子预留,不加跳闸开关。

### 19.3 端点事实记录(审批记录的补充,非审批本身)

- 四项事实的当前认定由代码常量「公开例外事实表」 固定(恒为四个 `unconfirmed`,见 §19.2 表);**记录 ≠ 证明**(同 §1.5「审批只是记录」)。`kw status` 与每份真跑批报告逐字输出四项取值(含 `unconfirmed`)及一句「公开语料专用,未确认项未满足」。改变端点 origin 或 base path → 原审批失效(§16.2),事实常量不随之变化。
- **不得把 `unconfirmed` 聚合成通过**:登记 / 报告 / 状态 / 发布摘要里把 `public_exception_authorized`(owner 授权链是否闭合)、`endpoint_facts`(恒四个 `unconfirmed`)、`run_verdict`(门槛结果)作为**三个独立字段**,不提供「端点前置已满足」之类的聚合字段;机器可读输出同样遵守。反证:完全合格的真跑结果里,四项仍为 `unconfirmed`,且不存在任何表示端点事实已确认的聚合状态。
- 工具本身**不内置任何端点**,也不在测试 / 文档 / 示例里出现真实网关域名;端点只来自使用者配置的环境变量(§16.2)。

### 19.4 语料锁、白名单与真题集冻结

- **白名单(owner 2026-12-15 点名,第二次决定加入 `docs/npm-first-publish.md`,共 13 个文件,总量以锁为准)**:`README.md`;`docs/architecture-p0.md`、`docs/block-boundaries.md`、`docs/deps.md`、`docs/release-checklist.md`、`docs/runbook-rsi-rollback-stalled.md`、`docs/npm-first-publish.md`;`rules/org/attack-the-premise.md`、`rules/org/keep-changes-minimal.md`、`rules/org/no-credentials-in-repo.md`、`rules/org/quality-gates-on-changed-code.md`、`rules/org/run-full-checks-before-commit.md`、`rules/org/tests-fail-on-empty-returns.md`。除此之外任何路径(含 `packages/kw/docs/**`、`docs/contracts.md` 等)**不入白名单**;锁的 `files` 恰为这 13 项(G4)。要增删任一文件 = 新 grant、新锁、新题集冻结。
- `REALCORPUS.lock.json`(规范 JSON,单行 + 结尾换行;摘要文件另存,同 §18.1):`{kw_realcorpus_lock:1, repo_kind:'public_git_commit', repo_id, commit_sha, category, whitelist:{include,exclude,named_by,named_on}, files:[{path,sha256}], file_count, total_bytes}`(`files` 路径唯一、已排序、规则同 §18.1)。导出由独立步骤 `kw corpus-export`(S5.1;只读本机 git 对象,不联网,不经模型)从固定提交取出被白名单命中的文件到仓外目录;导出时对每个文件应用 G5 内置拒收集合;导出是锁的唯一来源。
- 题集冻结复用 §18.1 `EVAL.lock.json`,**增加版本 2**(`kw_eval_lock: 2`,只增:版本 1 的锁照旧可验;落点 S5.2):新增键 `provenance ∈ {'draft','owner_confirmed_real'}` 与 `corpus_lock_sha256`(= `REALCORPUS.lock.json` 摘要,把题集绑定到语料)。`provenance !== 'owner_confirmed_real'` → `E_EVAL_FREEZE{reason:'questions_unconfirmed'}`(`draft` 只供演练,**不得用于真调用**)。`corpus` 字段(§18.1)在 KW5 里 = 语料锁的 `files`,逐项相等。
- **题集形态必须可被口径 v1 判分**:v1 按 `{fact_key, value}` 比较**短规范值**(§13.4 约定 `fact_key = <entity_type>/<显示键>/<attribute>`),不能判自由文本长句或「为什么」类答案。每题 `question` 保持使用者自然提问,`expect` 给 `fact_key` 与**短规范值**(数字、版本串、是 / 否、短名词);无法写成短规范值的问题**不入集**(或另行契约增补扩口径,摘要随之重冻)。题集的 `fact_key` 必须落在冻结的 `entity_types` / `attributes` 枚举内(§19.9 P9),枚举在看到任何 wiki 产物前由 owner 点名并冻结。值的规范化比较函数以 §18.3 实现为准,S5.3 先核对其对中文短值的行为再冻结题集。
- 题集来源:「真实问过的问题」由 owner 确认(逐题或整体);代理起草的题只能是 `draft`,**不能自行升为 `owner_confirmed_real`**;owner 确认只覆盖其确认时的原条目,新写或改过答案的题回到 `draft`。每题带 `source_ref`(`路径:行`,**只在标准答案侧**,答题侧不可见;冻结时在固定提交上用文件内容实核,**出处必须在 13 个白名单文件内**)。**选题纪律**:`conflict` 题冻结前核实的是「语料里两处原文在同一时间口径下互相矛盾」,**不是**「被测系统能否答对」;若两处只是同一对象的两个历史状态 → 不是冲突,不得入集;gh 实查等语料外证据不能充当矛盾的一边。找不到合格冲突就补 owner 审批的材料或该种类不冻结(此时按本条下限整体不冻结),**不得拿真跑结果筛题**。
- **题集在首次 `eval` 真调用前冻结**(git 序为证:冻结提交先于任何 `eval` 真跑批提交;`smoke` / `judge_quality` 输入是合成的,不受此约束,见 §19.10);**禁止据真跑批结果改题 / 改标准答案 / 改口径 / 改门槛**:要改 = 新版本重冻,旧版本全部结果作废(登记里保留,标 `superseded`)。
- 样本规模与种类下限(**只许收紧**):`sample_size ≥ 10`,`refuse ≥ 3`,`conflict ≥ 1`(首版冲突题只有 c01 一题;报告必须标注「冲突分项样本仅 N 题」,不得把该分项通过当作统计结论);某一种类为 0 则对应门槛空过,故各 ≥ 1 是硬下限,低于 → `E_EVAL_FREEZE{reason:'kind_empty'}`。`refuse` 题的主题必须**不在** 13 个白名单文件内(冻结时对导出语料做字面检索核对并记录命令与命中数);`conflict` 题须在 13 个白名单文件内有 ≥ 2 处互相矛盾的陈述(冻结时记录出处)。
- 题集、标准答案与锁属于「产物」,遵守 §19.7 的位置规则(不进工具仓库);工具仓库只含本契约与 owner 同意公开的冻结摘要。

### 19.5 判分与门槛(沿用 §18.3 口径 v1,摘要不变)

- **门槛 = KW4 §18.5 的键集与规则,不新增分项**:`wrong_current_max = 0`、`kind_mismatch_max = 0` 固定;`should_refuse_answered_max`、`conflict_missed_max`(整数 0..1,可收紧到 0;**冲突样本 < 2 题时必须为 0**,§19.12 ④);`key_fact_dropped_max`、`answer_rate_min`、`citation_support_min` 与预算(`max_read_chars`、`max_tool_calls`)。**除两个固定 0 外,数值不由本契约预设**,冻结时由 owner 点名(§18.5 的「不编造数值」沿用);`null` 在冻结时必须被数值替换,**仍有 `null` 的锁不得用于真调用**(`E_EVAL_FREEZE{reason:'threshold_unset'}`)。
- **重复次数 k = 3**(2026-12-15 主代理裁定):每个冻结版本的 `eval` 至少完整跑 3 个 attempt;**结论取全部 attempt 的最差一次**(不得择优、不得删),门槛对每个**完整** attempt 分别判定,不完整的 attempt 计为 fail。
- **对照组读入字数比只报告,不设门槛**(§18.5 原样);要设门槛须 owner 单独点名并经契约增补。
- **真模型臂**(新增,KW4 不含):两臂(wiki 臂 / grep + 读原文对照臂)各经完整 `ModelPipeline` 调用同一适配器、同一 `model`、同一 `temperature`、同一 `max_output_tokens`。**同模型证明(兑现 §18.4 留给 KW5 的点)**:报告里两臂的 `{adapter, model, wire_version, endpoint_origin_sha256}` 必须相等,且取自**账本行**(每次真调用的结算记录)而非臂自报;不等 / 缺失 → `E_EVAL_ARMS{model}`。答题调用的预算计入同一账本与 `eval_max_tokens`;耗尽即停并按 §18.4 记 `over_budget`。
- **真模型的非确定性**:`temperature = 0` 不保证可复现。同一冻结版本下**每一个 attempt 都登记**(§19.8,含中止 / 未过 / 失联);「最差一次」取本冻结版本、同一 `kind` 下全部 attempt(含不完整者)。
- **失败不是拒答**:端点内容审核的 403 在 §16.3 落为 `protocol_error: http_403`(不是 `policy_refusal`;§19.11 的协议编解码同样),按失败计入 §8.3 的失败率与评测的失败分类,**不重试、不降级、不算「应拒答」命中**;某题因此得不到答案 → 该题按 fail-closed 记错(分母不缩小,§18.4 沿用)。失败阈值**不为真语料放宽**。N 小时单题占比大(N = 18 时 5.6%),owner 定数值时须知情。
- 语义判定质量(§16.6)的真跑批报告是**真语料 build / eval 的硬前置**(不是质量批次自己的前置):`verifyQualityReport` 判 PASS 的真网关报告缺失 → `E_REAL_CORPUS_GATE{judge_quality_missing}`(路径与摘要在 `egress.real_corpus.judge_quality_report` 登记,工具版本与提示词版本须与当前一致)。质量批次本身的输入全是合成的,走独立授权与预算(G9)。**质量 PASS 须绑定当前判定器身份**:报告里的 `{adapter, model, wire_version, endpoint_origin_sha256}` 必须逐项等于本次运行的身份(`wire_version` 取自 §19.11 的编解码选择器),另验工具与提示词版本;**只换协议(`wire_version` 变)、换模型或换端点,旧 PASS 不可复用**,重跑质量批次。该比较在 `verifyQualityReport` 现有形状校验之外新增,落点 S5.2(用例:只换协议的旧 PASS → `judge_quality_missing`)。

### 19.6 泄露扫描(零容忍;`kw leak-scan`,S5.5)

- **扫描面(全部,缺一不可,按运行地点分表)**:共同必扫 = `data_dir` 整树(含 `cache/`、`eval/`、账本、journal、状态文件、临时残留)、`storage.local.root`、仓外输出、构建与评测进程的 stdout / stderr(捕获文件)、日志、错误输出、质量 / 试跑批次产物、PR 正文 / 提交说明草稿、工具仓库工作树(产物不得出现)。`run_location === 'local'` 时远端步骤文件 / 作业日志「不适用」(并写入登记);`run_location === 'remote'` 时缺步骤文件或作业日志 → 失败。
- **顺序(固定)**:① 用独立探针验证采集链(见「植入自测」)→ ② 关闭生产写入、冻结快照,固定该 run 的「扫描面清单」→ ③ 扫描快照 → ④ 写 `seal.json`(**固定字段白名单**:`{surface_manifest_sha256, scanner_version, word_sources_present, verdict, sealed_at}`,落在被扫快照之外,PASS 不依赖把自身写回快照)→ ⑤ 登记 / 发布前**核对实际字节摘要与追加范围**。缺面、不可读、无法解析、或 PASS 之后任一字节再变 → 不得宣告 PASS / 发布(须重扫)。**封存的提交点**:`attempt_end` → 封存 → `seal.json` → **PASS 提交点**为单向顺序,PASS 记录本身不属被扫表面(不触发重扫);活跃表面(账本、状态、作业日志、登记)与被封存快照**分离**,登记事件写在快照之外的追加式文件;封存后活跃表面新增的字节按追加范围重扫后才可并入下一次封存。作业日志与 steps 在封存后仍可能追加(含 `attempt_end`、终态报告):分两段:**seal 之后、PASS 提交之前**,任何活跃表面出现新字节 = 快照已过期,**不得提交 PASS**,须重新封存并重扫;**PASS 提交之后**,登记里已记封存时的字节范围,后续追加**不改变已提交的 PASS、也不随发布物发布**(发布物只能来自封存快照),追加内容含命中则该 run 的后续引用作废并重新封存重扫。封存前必须停止的生产写入 = 捕获文件、`data_dir`、日志;封存后唯一允许写入的是固定字段的登记事件与 PASS 记录(写在快照之外,永不属于被扫表面)。**登记非 PASS 的终态不依赖封存**(未扫描 / 失败 / 中止都照登记,只是不能标 PASS)。
- **发布端只消费已封存的不可变字节**:打开封存目录内的文件,读一次、身份复核、与 `surface_manifest` 逐项相等,不再「核摘要后按路径重读」。反证:摘要复核后、发布器读取前替换 PR 草稿 → 被替换内容不得发布;seal 后、PASS 提交前追加含探针的终态日志 → 不得宣告 PASS(须重封);PASS 提交后追加的内容只作废后续引用、不追溯已提交的 PASS;无泄露的正常终态能完成且不陷入循环重扫。
- **主防线是写前拦截**:`PathGuard` 检查每一个输出落点——含报告、锁、登记、探针、临时文件与捕获 stdout / stderr 的外壳文件;日志字段白名单:禁止序列化原始请求、请求头或传输异常对象;扫描是兜底。所有探针阶段工具仓库保持无新增产物(用例断言)。
- **扫描词来源(只在本机,不入仓库,不落盘新文件)**:① 合成敏感标记(用于证明扫描器有效,见「植入自测」);② 真实敏感词样本文件(路径经环境变量给出,**文件不在任何仓库内**,权限 0600,空文件 / 缺失 → 扫描器失败而非通过);③ 密钥值(扫描时从环境变量现取,只在内存比较,**不写盘、不进报告**);④ 端点域名与 origin(同样现取)。
- **命中 = 整个 run 作废**:退出码 3,`E_LEAK_SCAN_HIT`;报告只写 `{channel_id, path_sha256 前 16 位, offset, rule_id}`(`path` 本身可能含命中串,故不输出),**不输出命中内容**;工具不自动删除产物(由 owner 处置并重冻 / 重跑)。扫描器抛错、规则未加载、扫描面任一路径不可读 → `E_LEAK_SCAN_FAILED`(同样失败,**不是**通过)。
- **植入自测(每次扫描前先跑,fail-closed)**:**可写面**逐通道走真实的 stdout / stderr 捕获路径写入合成标记探针(**独立于冻结语料**:写在专用探针目录,不进语料根,故不撞 G4;临时,扫描后清除并核对已清除),扫描器必须在每个通道逐个报出;关闭捕获 → 自测失败(即使探针目录里的标记被检出);任一通道漏报或通道不可写 / 未关闭 → `E_LEAK_SCAN_FAILED`。**只读面**(仓库工作树等)不写探针:在**扫描器自带的只读夹具目录**(不在工具仓库内)放一个含合成标记的文件,作为额外扫描面一并交给扫描器,要求命中;并断言扫描器对工作树的遍历覆盖清单(文件数与根摘要)与封存时的清单一致,且该清单与一份**独立于扫描遍历的枚举**对账(**以独立的文件系统枚举为准,含未追踪与被忽略文件;git 对象清单只作辅助对账**,§19.12 ③);关闭工作树面或漏采其中任一文件 → 自测 / 对账失败。仅自测阶段允许预期探针命中;生产扫描任一命中即作废。**词源缺任一**(样本文件、key 的环境变量、端点环境变量)→ 失败。key 值取自与 runner **同一** `SecretSource`(`api_key_env` 变量或钥匙串,经同一端口取值),由启动进程持有直至扫描结束,不得先清除;扫描器取不到 → 失败。
- 扫描结果是登记(§19.8)的必填项;未扫描 / 扫描未过的 run 不得登记为通过。

### 19.7 密钥、产物与运行位置

- **密钥只经环境变量或钥匙串**:沿用 §16.2(`E_ADAPTER_CREDENTIAL`;值只在发包瞬间的请求头)。新增:真跑批进程的 stdout / stderr 必须经 §19.6 扫描;错误对象不得携带请求头 / 请求体(沿用既有 S2 用例并加端到端见证)。
- **产物不进工具仓库**:`data_dir`、缓存、报告、账本、题集 / 标准答案原文均在仓外(§1.3 规则 2 无豁免);PR / 状态文件只可引用**扫描通过后**的结论与计数(模型、版本、日期、预算用量、门槛判定),不得粘贴语料引文或模型输出原文。
- **运行地点与密钥送达:待 owner 在 S5.6 前定**(候选 A = 本机运行、密钥取自钥匙串或终端输入;B = 经 ssh 的标准输入把密钥送入远端进程环境)。**契约只约束**:(1) 密钥只存在于进程环境 / 钥匙串取值中,**不落盘**(步骤文件、作业日志、`data_dir`、shell 历史、服务配置文件都不得含);(2) 密钥**不进 steps、不进任何日志**;(3) 全部产物过 §19.6 泄露扫描,**PASS 才可登记为通过**。选 B 时「不落盘」是**待验证条件**(远端进程环境、shell 历史、远端日志逐项验),不是 ssh 的自带保证;作业队列若把步骤文件写到目标机磁盘(已核对的队列工具即如此,**未查到**其安全传递环境变量的机制),则不得经它传密钥。owner 点名方案并订正本条前不得真跑。
- **启动器**(捕获 stdout / stderr 的外壳):先对输出目录做身份核验并持有**目录句柄**,捕获文件基于该句柄以 `O_EXCL | O_NOFOLLOW`(相对句柄创建,不再按原路径重新解析、不是「预检后交给 shell 重开」)创建,0600,并把描述符交给子进程;落点在工具仓库内 → 拒绝启动。生产启动不启用 shell 跟踪(`xtrace`)、不回显环境、不输出原始诊断对象。竞态用例(预检后替换祖先)同时断言:子进程未启动、工具仓库**连空文件都没有新增**;合成密钥触发启动失败、适配器异常、重试、中止,捕获文件 / 日志 / steps / 错误对象均无标记。

### 19.8 登记(放行线 4)

**证据矩阵(按 `kind` 分;缺任一 → 该 kind 零请求)**:`build` = `VerifiedCorpus` + `ApprovedEgress`(含 `OwnerGrant`)+ `BudgetApproval` + 质量前置证明 + 发送前最终正文扫描;`eval` = `build` 的全部 + 题集冻结(G8)+ `answer` 用途审批;`judge_quality` = 合成输入 + 审批(类别 `synthetic-judge-eval`,§16.13)+ **独立**预算确认 + 同样的发送前扫描与登记,**不要求**真语料锁与质量前置证明,verdict 用自己的 §16.6 阈值;`smoke` = 同 `judge_quality` 的独立授权与预算,至多 1 对,verdict 用「单次往返协议成功」判据,**smoke PASS 不能充当质量 PASS**。不允许 `skipQuality` 之类的开关,每个 kind 声明自己的证据集合。

**登记以 attempt 为单位**:`attempt_start` 必须**成功落盘**才允许首个真请求;落盘失败 → 零请求(用例必有)。首个真请求发出**之前**先登记 `attempt_start`,结束后补终态(含中止、预算耗尽、扫描失败、崩溃失联——后者在补登缺失时按 `verdict: 'fail'` 计);「最差一次」(§19.5)取全部 attempt,不得因未完成而消失。每个 attempt 在仓外登记(规范 JSON,0600):`{run_id, kind: 'build'|'eval'|'judge_quality'|'smoke', run_location, model, adapter, protocol, wire_version, endpoint_origin_sha256, corpus_commit_sha, corpus_lock_sha256, eval_lock_sha256, prompt_versions, started_at, tokens_charged, budget_confirmation_ref, public_exception_authorized, endpoint_facts(原样,含 unconfirmed), gates(逐项状态), run_verdict, leak_scan{verdict, surfaces[]}, superseded}`;不存 URL、凭据、语料引文。`run_verdict` 只按冻结门槛 + 泄露扫描 PASS 计算;任一缺 → `run_verdict: 'fail'`。登记不提供聚合「通过」字段(§19.3)。

### 19.9 前置缺口(必须先于真跑批落地;各自单独成段、先红后绿)

| #   | 缺口                                               | 说明                                                                                                                                                |
| --- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | **端点协议**                                       | 见 §19.11:新增响应式编解码与新 `wire_version`,`model.protocol` 选择;落点 S5.0                                                                       |
| P2  | 评测真臂与 CLI                                     | KW4 只有回放 / 确定性臂且无 `kw eval` CLI;需实现真模型臂、`answer` 用途审批(G6)、同模型账本证明(§19.5)                                              |
| P3  | 真语料导出                                         | `kw corpus-export`(§19.4)与 `REALCORPUS.lock.json` 校验                                                                                             |
| P4  | 真语料闸                                           | `assertRealCorpusGate`、`egress.real_corpus` 配置校验、X2 订正(§19.2)                                                                               |
| P5  | 泄露扫描器                                         | `kw leak-scan`(§19.6)                                                                                                                               |
| P6  | 题集锁 v2                                          | `kw_eval_lock: 2`(§19.4)                                                                                                                            |
| P7  | §16.6 真跑批报告                                   | `verifyQualityReport` PASS 的真网关报告(使用者点名并授权端点后才能跑)                                                                               |
| P8  | 运行地点与密钥送达                                 | §19.7;owner 点名                                                                                                                                    |
| P9  | 估算报告落盘 + agent-kit 语料的实体类型 / 属性枚举 | `--estimate` 落盘(G9);另需冻结 `project.entity_types` 与各 `attributes` 枚举(§19.4),题集的 `fact_key` 必须落在枚举内(候选属性不在枚举内即拒收,§1.2) |

### 19.10 落点、错误码与锚点(只增)

**分段**:S5.0(P1 编解码)、S5.1(P3)、S5.2(P4 + P6 + `kw_contract` 升 3 + `eval_max_tokens` 豁免)、S5.2b(登记与 `attempt_start`、估算落盘 P9)、S5.2c(预算确认与账本额度)、S5.3(P2,`answer` 用途)、S5.5(P5)、S5.4(P7,owner 授权后)、S5.6(真跑批 + 登记汇总)。

- **首个真请求的前置(含 `smoke` 与质量批次)**:S5.5 扫描器 + S5.2b(`attempt_start`)+ S5.2c(预算确认与账本额度)+ 估算落盘 + 合成批次授权(S5.4 的回放部分)+ 下列**五个反证**全部通过;S5.4 可先在回放桩上做完,**真实执行等上述全绿**;S5.5 未就绪时持有效授权与预算运行 `smoke`,真实发送为 0;就绪后合成批次不等真题集,也不以自己的质量 PASS 为前提。题集冻结只约束 `eval` 类真请求。
- **五个反证(任一缺则不开跑)**:伪造 / 自签 owner 授权不放行;派生正文(缓存、wiki 内容、上一轮模型输出)命中扫描或来源不明则该笔不发送;陈旧或并发预算不超发;任何产物不能写入工具仓库;扫描 PASS 之后改一个字节不能发布。另有不随 run PASS 翻转的不变量:`status`、登记与报告里端点四项始终是 `unconfirmed`。
- S5.6 的前置 = 其它各段绿 + owner 逐项确认(白名单、题集、门槛与预算数值、运行地点与密钥送达、`OwnerGrant`;端点四项事实**如实保留 `unconfirmed`**,这不是需要被「确认掉」的项)+ 验收方对 `OwnerGrant` 与公开可达记录的核对。S5.6 的「登记」只指真语料登记的终态汇总,`attempt_start` 在此之前就必须存在。
- 错误码:`E_REAL_CORPUS_GATE{reason}`(3)、`E_REAL_BUDGET_UNCONFIRMED`(3)、`E_REAL_CORPUS_SCAN_HIT`(6)、`E_LEAK_SCAN_HIT`(3)、`E_LEAK_SCAN_FAILED`(3)。`E_EVAL_FREEZE` 新增 `reason`:`questions_unconfirmed`、`kind_empty`、`threshold_unset`。§0 `SECRET_NAME_EXEMPT` 精确名增 `eval_max_tokens`(§19.2)。`kw_contract` 升到 3:单一来源仍是 `src/util/versions.ts`(落点 S5.2),读集合 {1, 2, 3}、新写 3、配置 `version` 不变,缓存键含 `contract_version` 故旧条目自然失效;**在 S5.2 落地之前代码常量仍是 2,不得提前改**。
- 锚点(变异表由验收方出):M-RC-SCOPE-PUBLIC-ONLY、M-RC-LOCK-PIN、M-RC-ROOT-OUTSIDE-TOOL-REPO、M-RC-FILES-EXACT、M-RC-WHITELIST-NAMED、M-RC-DENYSET、M-RC-SCAN-BLOCK、M-RC-BUDGET-BEFORE-CALL、M-RC-ORDER-ZERO-CONN、M-RC-FACTS-NOT-UPGRADED、M-RC-FACTS-CONSTANT、M-RC-ATTESTATION-BOUND、M-RC-GRANT-ALLFIELDS、M-RC-SNAPSHOT-IDENTITY、M-RC-SINGLE-ROOT、M-RC-ESTIMATE-NO-TRANSPORT、M-RC-ATTEMPT-REGISTERED、M-RC-SOURCE-TAGGED、M-RC-BUCKET-SEPARATE、M-RC-NO-AGGREGATE-FACTS、M-RC-TRUST-ROOT-SEPARATE、M-RC-QUOTA-IDENTITY-NO-DATE、M-RC-SYNTH-BODY-BOUND、M-RC-ENV-KEYSET-STRICT、M-RC-SEAL-IMMUTABLE-READ、M-RC-CAPTURE-OEXCL、M-RC-CAPTURE-DIRFD、M-EVAL-PROVENANCE、M-EVAL-KIND-EMPTY、M-EVAL-THRESHOLD-NULL、M-EVAL-SAME-MODEL-LEDGER、M-LEAK-CHANNEL-SEED、M-LEAK-SAMPLES-MISSING、M-LEAK-KEY-MEMORY-ONLY、M-LEAK-SCANNER-THROWS、M-LEAK-SEALED-DIGEST、M-LEAK-REAL-CAPTURE-PATH、M-LEAK-READONLY-FIXTURE。见证落点:`test/real-corpus/`、`test/eval/`、`test/leak/`(随各段)。

### 19.11 响应式协议编解码(S5.0;只增,不改 §16.3 与旧编解码)

- **选择**:`model.protocol ∈ {chat_completions, responses}`(§16.2 `model` 表的新增键,**仅 `adapter: gateway` 可写**;对其它适配器出现 → `E_CONFIG{reason:'not_for_adapter'}`;字符串但不在枚举 → `E_CONFIG{reason:'bad_enum'}`,非字符串(空、数字、布尔、null)→ `E_CONFIG{reason:'not_a_string'}`);**缺省 = `chat_completions`,行为与旧版逐字节相同**,旧 `wire_version`(`openai-chat-completions@2026-12`)与请求 / 解码不变。`responses` 使用**新的** `wire_version` = `openai-responses@2026-12`(只增)。不新造适配器 id(审批绑定仍用 `gateway`);**编解码只由一个选择器按 (adapter, protocol) 产出**,适配器工厂与质量报告的 `wire_version` 都从它取,不维护两张表。**抽取缓存键(§16.5 订正,只增)**:协议为 `responses` 时键里**额外**含 `protocol: 'responses'`,缺省 `chat_completions` 的键与旧版**逐字节相同**(不含该键);切协议不共享缓存条目。
- **字段依据**:OpenAI Responses API 的官方 SDK 类型定义(5.16.0,由官方接口规范生成,本机核对;**未能联网对照官网文档页**,故所有未在该类型里出现的字段一律不用)。**请求**(相对路径 `/responses`,base_path 由 §16.2 拼在前):`model`、`input`(字符串 = 用户文本)、`instructions`(= system;空则**不发**)、`max_output_tokens`(**恒等于** `req.max_output_tokens`)、`temperature`、`stream: false`;不发任何其它键。鉴权同旧网关(authorization 头,Bearer 方案,值为现取的密钥,只在发送瞬间加)。
- **解码(只用结构化字段;未识别的判别值一律 `protocol_error`)**:先 `mapStatus`(§16.3 原样:429 → `retryable{rate_limit}`、5xx → `retryable{server_error}`、3xx → `redirect_blocked`,**403 与其它 4xx → `protocol_error: http_<n>`**,含内容审核 403,不新造码;非 2xx 不读体,用量 `unknown`)→ UTF-8 / JSON 对象解码 → 用量独立严格校验(`usage.input_tokens` / `usage.output_tokens`,同 `strictUsage`),**所有拒绝分支都带回用量**。体必须 `object === 'response'`,`status` 取封闭集 `{completed, incomplete, failed, in_progress, cancelled, queued}`:
  - `completed` → 解析 `output[]`(见下);`incomplete` → **先验结构再归类**:`output` 可缺(缺失或 `null`)、可为空数组、可只有 `reasoning` 或不完整的消息(不要求恰一条消息、不要求有文本);**一旦带 `output`,按 completed 同一封闭规则验其项与块**(项类型 ∈ {message, reasoning} 否则 `unexpected_output_item`,项非对象 / 缺 type / `output` 非数组 / `content` 非数组 / 未知块 / 块字段错型 → `bad_response`),任一不过即 `protocol_error`,**`content_filter` 也不得因此计为 `policy_refusal`**;通过后才看 `incomplete_details.reason`:`max_output_tokens` → `protocol_error: truncated_output`,`content_filter` → `policy_refusal{content_filter}`,其它 / 缺失 → `protocol_error: unexpected_finish`;`failed` → `protocol_error: response_failed`(不读 `error.message` 文本);`in_progress` / `cancelled` / `queued` / 未知串 / 非串 → `protocol_error: unexpected_status`。
  - `output[]` 的项类型取封闭集:`message`(取其 `content[]`)与 `reasoning`(**只作忽略,不取其文本**);其它任何类型(函数调用、搜索、MCP 等)→ `protocol_error: unexpected_output_item`。恰有一个 `message` 项(零个 → `bad_response`,多个 → `bad_response`);其 `content[]` 的块类型取封闭集 `{output_text, refusal}`,其它 → `bad_response`;任一 `refusal` 块且 `refusal` 为非空字符串 → `policy_refusal{model_refusal}`;否则按序拼接全部 `output_text` 块的 `text`(须均为字符串,且至少一块),不是 → `bad_response`。**先验完整结构、再归类**:遍历 `output[]` 与 `content[]` 的全部项,任一项 / 块的判别值未识别、`output_text` 的 `text` 非字符串、`refusal` 块的 `refusal` 不是非空字符串(空串、错类型)→ 整体按 `unexpected_output_item` / `bad_response` 拒,**不因先遇到合法拒绝就跳过后面的未知块**;`policy_refusal` 与 `ok` 都只在整体结构通过后才产生。重复键沿用 `JSON.parse`(后者覆盖前者),与旧聊天补全编解码一致,本节不承诺重复键检测。**不使用 SDK 的 `output_text` 聚合字段(它不是线上字段)。**
  - **未知字段口径(fail-closed 的精确含义)**:对**决定结果的判别值**(`object`、`status`、`incomplete_details.reason`、`output[]` 项类型、`content[]` 块类型)用封闭枚举,未识别 → `protocol_error`;**旁路键**(`id`、`created_at`、`metadata`、`annotations`、`*_details` 等)忽略,与既有聊天补全编解码一致。不做「顶层键集严格相等」(上游随时加键,会让真响应全部被拒)。
- **属性测试**:任意 JSON 与任意字节作响应体解码不抛、只返回联合(沿用 `M-ADAPTER-NOTHROW` 并对本编解码生成「近似合法」结构:判别值取随机串 / 缺失 / 错类型);判别值取封闭集外的串一律不是 `ok`;`ok` 的文本恒为字符串;用量非法时 `ok` 仍交付文本且 `usage: unknown`。
- **过同一份套件**:`wire-suite`(新增 vendor 夹具,字段名独立于实现)、适配器契约套件对回放桩(`gateway` + `responses`)、§16.3 全部映射行、T7 复跑;先红后绿。
- **临时代码闸(只增,2026-12-15 主代理裁定)**:`model.protocol=responses` 且端点(按 §16.2 `normalizeEndpoint` 规范化、`isLoopbackHost` 判回环)**非回环** → `E_CONFIG{path:'model.protocol', reason:'responses_remote_blocked'}`(退出码同 `E_CONFIG`),(非回环 `http:` 仍先报既有的 `insecure_origin`,两者都拒、都在审批之前;`https:` 非回环报本码)**先于装配期**审批核对、凭据读取、transport 与适配器工厂的构造。本顺序指装配函数内(`constructHttp`);配置校验阶段既有的 fixture 显式审批预检(X1)在更早处,缺审批时可先于本码报出——两者都拒、都零外发。闸放在 `constructHttp`:`kw build` 与 `kw eval-judge`(`approveForJudgeEval`)是仅有的两个真 HTTP 装配入口,都经它;适配器工厂只由它调用。**发送侧**:`build` 的 `resolveDestination` 每次发送前现取,故对 `responses` 另加一道:现取的端点非回环 → 返回空端点(不匹配任何审批 → `denied(approval)`,零外发),装配后 env 被改投到另一个**已获批**的非回环端点也发不出去(`eval-judge` 的目的地装配时固定,不受影响);锚点 M-RESP-REMOTE-GATE-SEND。缺省协议与回环端点不受影响。**解除条件**:S5.2b / S5.2c / S5.5 落地后由契约变更显式移除(不得靠改配置绕过)。锚点 M-RESP-REMOTE-GATE。
- **真发送路径的流程约束**:S5.0 只提供编解码与选择;上条代码闸是对非回环端点的临时拦截,其余前置仍是流程约束:§19.10 对首个真请求的前置(S5.5、`attempt_start`、预算确认与账本额度、五个反证)对 `responses` 路径**同样适用,含既有的 `eval-judge` 命令**:这些前置在 S5.2b / S5.2c / S5.5 落地之前,不得用 `responses` 协议对非回环端点真发送(代码闸随各段落地;S5.0 的回放桩与回环录放不受影响)。
- **待核(状态文件登记)**:目标端点是否实际接受上列请求键、`temperature` 取值范围、是否在 `output[]` 里合法带非正文项(`reasoning` 以外的项);首次联通只能在 owner 授权的 `smoke` 里发现。
- 锚点:M-RESP-MAXTOK、M-RESP-STATUS-CLOSED、M-RESP-ITEM-CLOSED、M-RESP-BLOCK-CLOSED、M-RESP-INCOMPLETE-STRUCT(incomplete 带 output 时先验结构)、M-RESP-REFUSAL-STRUCT、M-RESP-USAGE-STRICT、M-RESP-DEFAULT-PROTOCOL(缺省仍走旧编解码)、M-RESP-CACHE-KEY(缺省协议键不变、responses 隔离)、M-RESP-REMOTE-GATE(非回环 + responses 必拒)、M-RESP-REMOTE-GATE-SEND(发送侧改投拒)。

### 19.12 r6 收口:四处最小 fail-closed 规则(只增;§0–§18 不动;②③④ 只写契约,实现留 S5.1 / S5.2)

本节条款与 §19.2–§19.6 的相关处一致,冲突时以更严者为准(拒绝优先)。

1. **`curate` 在 KW5 真语料构建下禁用**:`corpus: real` 的 build 不得发出 `curate` 用途的任何请求(零出站);§19.2 G6 / G11 没有为它列审批用途与可发正文,故默认拒;G9 的估算与计划**不计 `curate`**(估算键恒为 0,确认与额度不为它预留)。以后要用,须新增契约补丁(审批用途、可发来源、字节绑定、估算)后才可启用,不得靠沿用旧审批绕开。
2. **合成计划含 `wire_version`**:`quality_plan` / `smoke_plan` 的严格字段含选择器产出的 `wire_version`(与质量报告的身份同源,不维护两份)。**只换协议 → 计划摘要变 → 旧 `acceptance_record` 与 `budget_confirmation` 失效 → 零请求**(两种协议共用 `gateway` 端点审批身份,所以这一层不能靠端点审批兜底)。负例:仅切协议、其余全同 → 旧确认被拒。
3. **泄露扫描覆盖以独立文件系统枚举为准**:扫描覆盖对账的权威清单 = 对工作树与各扫描面做**独立于扫描遍历的文件系统枚举**,**含未追踪与被忽略文件**;git 对象清单只作辅助对账,不能单独证明覆盖。枚举与扫描遍历不等(多 / 少任一文件)→ `E_LEAK_SCAN_FAILED`。
4. **冲突样本不足时门槛收紧**:冲突题样本 < 2 题时,`conflict_missed_max` 必须为 0;冻结校验在 `conflict_missed_max ≥ 1` 且冲突样本 < 2 时拒(`E_EVAL_FREEZE{reason:'threshold_invalid'}`)。(主代理 2026-12-15 裁定;首版仅 c01 一题,故首版该门槛恒为 0。)

锚点(实现随 S5.1 / S5.2 落地时再出表):M-CURATE-REAL-OFF、M-PLAN-WIRE-VERSION、M-SCAN-FS-ENUM、M-CONFLICT-THRESHOLD。

### 19.13 S5.1 实现细则:真语料导出与锁(P3;只增;§0–§18 与 §19.1–§19.12 的含义不变,下列为导出 / 锁一段的落细与订正)

1. **入口**:`kw corpus-export --repo <绝对路径> --commit <40 位小写 hex> --out <绝对路径> --repo-id <串> --category <串> --named-by <串> --named-on <串> --scope public_only`,**全部旗标必填**(缺 / 缺值 → `E_CONFIG`,退出码 2),不读配置文件;与 ROADMAP 里的占位命令 `export` 无关(它仍是 `E_REFUSED`)。输出带外摘要 `lock_sha256`(= `REALCORPUS.lock.json` 原始字节的 SHA-256)与计数;**该摘要才是信任根**,`REALCORPUS.lock.sha256` 只是旁边的副本(§19.2 G2 的 `lock_pin_sha256` 由 owner / 验收方另行记录)。
2. **公开性不由本段证明**(沿 §19.1):`--scope` 必为字面量 `public_only`,是调用方声明;任何其它值 → `E_REAL_CORPUS_GATE{scope}`,零对象读取、零写入。锁的 `repo_kind` 只许 `public_git_commit`,私有 / 本地目录 / 其它形态 → 锁无效(`lock_shape`)。公开可达核对与内容审阅声明仍是 §19.1 / `OwnerGrant` 的验收证据,**不在 S5.1 完成**。`repo_id` 是非 URL 标识串(`[A-Za-z0-9]` 起头、其余 `[A-Za-z0-9._-]`、可含一个 `/`),`category` 为 `[a-z0-9-]`,`named_by` / `named_on` 为非空、已修剪、≤ 128 字符、无控制字符的标签(形状错 → `lock_input`)。
3. **只读固定提交,路径归属由哈希链给出**:仅用 `git --git-dir <对象库> cat-file <commit|tree|blob> <oid>`(不用 archive / show / checkout / ls-tree,不读工作树与索引,不联网;环境完整给出,关闭 replace 对象与懒取、系统 / 全局配置,并禁用全部传输协议 `GIT_ALLOW_PROTOCOL=`(空白名单:一个协议都不允许) + `-c protocol.allow=never`,使旧版 git 忽略 `GIT_NO_LAZY_FETCH` 时部分克隆也无法联网)。**对象库布局:只支持自包含的普通对象库**——首次启动 git(含下面的配置探测)之前,对 `<对象库>` 用 `lstat`(不跟随链接)核对:`<对象库>` 与 `<对象库>/objects` 必须是目录(符号链接 / 缺失 / 其它类型 → 拒),`objects/pack`、`objects/info` 存在时也必须是目录;`<对象库>/config` 存在时必须是普通文件(符号链接含悬空、目录、其它 → 拒;git 打开 config 会跟随链接,`--no-includes` 不管这个),缺失放行(git 把缺失的 config 当空配置,探测得退出码 1、`cat-file` 正常,不会去别处读);`--repo` 与适配器的 `<对象库>` 入口须是严格绝对路径形状(无空段 / `.` / `..` / 尾斜杠;尾斜杠会让 `lstat` 跟随目录链接,使上述不跟随检查失效;适配器入口违反 → `repo`;CLI 的 `--repo`:相对路径与含 `.` / `..` 段沿用既有的 `E_CONFIG{path_not_canonical}`(退出码 2,先于一切文件系统访问),尾斜杠 / 空段 → `E_REAL_CORPUS_GATE{repo}`(退出码 3);`--out` 同形状违反 → `out_location`);`<对象库>/commondir`、`<对象库>/objects/info/alternates`、`<对象库>/objects/info/http-alternates` 任一存在(任何类型,含悬空链接)→ 拒;`lstat` 出现非「缺失」错误也拒(`repo_layout`,零子进程)。**不支持外部对象库(alternates)与链接 worktree / 共享公共目录(commondir)布局**:这些布局让 git 从所选对象库目录之外读配置或对象,对象号复核只能证明返回字节与提交哈希链一致,限制不了 git 去哪里读。子进程环境显式给出、不继承宿主,不含 `GIT_OBJECT_DIRECTORY` / `GIT_ALTERNATE_OBJECT_DIRECTORIES` / `GIT_COMMON_DIR` / `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE`(测试逐键断言)。**已知限制**:`objects/` 下的 256 个扇出目录与单个 pack / idx / 松散对象文件不逐个枚举(被导出仓库由 owner 控制;库内指向库外的链接不在本闸范围,字节仍经对象号复核);布局核对后到读取结束之间对布局的对抗性并发改写不防(同下方配置探测的已知限制)。**仓库本地配置:允许存在,但 include / 外部程序类键拒**——首次 `cat-file` 之前先跑一次 `git --git-dir <对象库> config --no-includes --local --get-regexp <键集>`,只有「退出码 1 = 无命中」放行;有命中、读取失败、超限、超时一律拒(`repo_config`,零 `cat-file`)。键集(完整键名、小写段名与变量名):`include.*`、`includeIf.*`、`filter.*`、`diff.*.textconv` / `diff.*.command`、`credential.*`、`core.{fsmonitor,hooksPath,worktree,attributesFile,excludesFile,sshCommand,gitProxy,askPass,pager,editor,alternateRefsCommand}`、`extensions.worktreeConfig`、`uploadpack.packObjectsHook`、`remote.*.{uploadpack,receivepack,vcs}`。这些键能让 git 读工作树 / 任意文件或起外部程序;其余本地配置(`core.bare`、`remote.*.url`、promisor 等)不影响读对象,允许。**已知限制**:探测与随后的 `cat-file` 是两个独立进程,探测通过后到读取结束之间对仓库本地配置的**对抗性并发改写**不防(与 §3.6 对输出祖先目录替换的口径一致:被导出仓库由 owner 控制、导出期间不应被他人写入;导出物仍由对象号复核与锁的白名单精确核对兜底);首次探测通过后同一进程内不重复探测。提交只收 40 位小写 hex(拒 ref 名、短 sha、大写);**对象端口返回的字节不被信任**:提交、每一级树、每个 blob 都用 `sha1("<type> <len>\0" + 字节)` 复核对象号(不符 → `object`);白名单路径由「提交 → 根树 → 逐级子树」解析,端口无法把某路径指向别的 blob。读取量有上限(提交 64 KiB、单树 1 MiB、单文件 256 KiB、总量 2 MiB;每次 blob 读取的上限取单文件上限与剩余总预算的较小值;超出 → `too_large`,真实现在子进程输出超限处截停,不先全量缓冲),文件须是严格 UTF-8(否则 `content`);`sha256` 对 blob 原始字节。
4. **条目判定(白名单位置)**:13 个路径各自须「恰一条、名字逐字节相等」;**叶子必须是 `100644` 的普通文件**(`100755` 可执行位、`120000` 符号链接、`160000` 子模块、目录一律 → `entry_kind`;**澄清 §19.4:只收 100644,不收 100755**);中间组件必须是目录(`40000`),是链接 / 子模块 / 文件 → `entry_kind`;缺失 → `entry_missing`;同一树内重名 → `entry_ambiguous`;沿途任一目录里存在与白名单组件仅大小写 / Unicode 折叠不同(NFKC 后先升后降大小写,近似完整 case folding:`ſ`→`s`、`ß`→`ss`、全角→半角)的**另一个**名字 → `case_variant`(大小写不敏感文件系统会把它们折成同一个文件;即使白名单路径本身也存在)。**白名单外的树条目不是错误**:它们既不读取也不导出(其 blob 从不被请求;非 UTF-8 的兄弟条目名按原始字节处理,不使导出失败);「白名单外路径一律拒」的含义是**它们不可能进入导出物、锁与语料根**,由锁校验(下条)与导出目录核对(第 7 条)保证。
5. **锁校验顺序(拒绝优先,`parseLock`)**:pin(原始字节摘要,缺 / 非 64 位小写 hex / 不等 → `lock_pin`)→ 规范 JSON 往返字节全等(拒重复键、多余空白、BOM、CRLF、非规范键序)与键集严格相等 → 字段形状(`lock_shape`)→ **内置拒收集合先于白名单谓词**(`files` / `include` 命中 §19.2 G5 拒收集合 → `denied_path`)→ **白名单谓词**(`include`、`exclude`、`files` 路径与 §19.4 的 13 条逐项全等、`exclude` 为空 → `whitelist{part}`)。`file_count` 与 `files` 长度相等、`total_bytes` 为非负整数,属字段形状(`lock_shape`),在拒收集合之前检查;`total_bytes` 与实际内容相等由第 7 条的目录核对保证。锁字节只由输入决定(无时钟、无绝对路径)。
6. **输出布局、发布与幂等**:`<out>/corpus/<路径>`(目录 0700、文件 0600)、`<out>/REALCORPUS.lock.json`、`<out>/REALCORPUS.lock.sha256`(`<hex>  REALCORPUS.lock.json\n`),**锁与摘要在语料根之外**(G8),语料根内恰 13 个文件、目录集合恰为其父目录。输出落点先过 `PathGuard.checkOutput`(工具仓库内 / 任一 git 工作树内 / 经符号链接指向树外 → 拒),`--out` 须是绝对规范路径(无空段 / `.` / `..`,含尾斜杠)且叶子本身不是符号链接(`out_location`,CLI 与导出模块共用同一纯形状校验,CLI 在探测仓库之前执行,退出码 3;`checkOutput` 返回解析后的路径,链接会被悄悄跟随;该检查在导出模块内,先于任何文件系统访问);CLI 另拒 `--out` 与被导出仓库互相包含(`out_location`)。**`--out` 的父目录必须预先存在且是目录**(不存在 / 不是目录(含其下路径 `lstat` 得 `ENOTDIR`,`NodeFs.lstat` 把它与 `ENOENT` 同样映射为「缺失」)→ `out_parent`,对象读取与写入之前;不自动建多级祖先——新建目录项的持久性无法逐级确认)。**发布边界**:全部产物先写进同级暂存目录 `.kw-export-<nonce>`(独占创建;已存在 → `staging_exists`;`.kw-export-` 前缀的名字空间保留给导出自己,`--out` 的**叶子**(最后一个路径组件)以它开头(不分大小写)→ `out_location`;祖先组件中**暂存目录形状**(`.kw-export-<8–64 位字母数字>`,即另一场导出的活动暂存树)也拒 `out_location`(写进去会被那场导出的 `rename` 一并带走);其它以该前缀开头的祖先(如历史目录 `.kw-export-history`)照常放行(暂存目录是同级 `.kw-export-<nonce>`,与叶子不同名),使「暂存」与「发布」不可能是同一个目录),写完 fsync、**读回并按锁核对**,再用**一次 `rename`** 发布;目标要么不存在、要么完整,**不靠「最后写锁」表示完成**;`rename` 之前的任一步失败或崩溃只可能留下暂存目录(不会新建任何祖先目录)(下次用不同 nonce 重跑即可),目标不会是半成品;`rename` 成功之后父目录 `fsync` 失败时命令报错,但目标已完整可见(持久性未确认),重跑得 `written:false`。**幂等**:目标不存在或为空目录 → 写入;否则必须恰含上述三项且与本次计划逐字节相等(含摘要副本),此时**零写入**成功(`written:false`);任何不等 → `export_exists_mismatch`,**不删、不覆盖**。并发导出同一目标:`rename` 失败者清理自己的暂存并按「已存在」规则核对。**不防对抗性的并发祖先目录替换**(同 §3.6;`FsPort` 无 `openat`)。
7. **导出目录核对(`verifyExportDir` / `verifyCorpusDir`,供 S5.2 的 G4 接线,本段不接配置)**:`<out>` 内恰三项(种类须为 目录 / 文件 / 文件;链接 / FIFO / 设备 → `entry_kind`;多 / 少 → `files_mismatch`);语料根内的 `(相对路径, sha256)` 集合与锁 `files` **精确相等**,目录集合也精确(多一个空目录也是「多一个」)、`total_bytes` 相等;每个文件 lstat + `O_NOFOLLOW` 打开 + 身份复核**读一次**;摘要副本须与带外 pin 一致(否则 `lock_pin`)。
8. **错误码**:沿用 §19.10 的 `E_REAL_CORPUS_GATE`(退出码 3,**本段起在代码里登记**),本段用到的 `reason`:`scope`、`commit`、`lock_input`、`nonce`、`repo`、`repo_layout`、`repo_config`、`out_parent`、`object`、`too_large`、`content`、`commit_shape`、`tree_shape`、`entry_missing`、`entry_ambiguous`、`entry_kind`、`case_variant`、`out_location`、`staging_exists`、`export_exists_mismatch`、`lock_pin`、`lock_shape`、`denied_path`、`whitelist`、`files_mismatch`、`identity`。detail 只带枚举值,不带路径与内容。
9. **未在本段做(留给后续段,不得提前)**:`assertRealCorpusGate`、`egress.real_corpus` 配置、`OwnerGrant` 与验收记录的绑定、G7 全量扫描、题集锁 v2、`kw_contract` 升版(§19.10)。真 `git` 路径由 `test/corpus/git-drill.test.ts`(临时仓库、经受控 spawn)演练;生产环境的真仓库导出**未在本段演练**,首次导出由 owner / 验收方在 S5.6 前执行并核对 `lock_sha256`。
10. **锚点**(变异表由验收方出):M-RC-EXPORT-WHITELIST-EXACT、M-RC-EXPORT-DENYSET、M-RC-EXPORT-ENTRY-MODE、M-RC-EXPORT-CASE-VARIANT、M-RC-EXPORT-OID-VERIFY、M-RC-EXPORT-OUT-OF-REPO、M-RC-EXPORT-IDEMPOTENT、M-RC-LOCK-PIN、M-RC-LOCK-CANONICAL、M-RC-LOCK-DENY-BEFORE-WHITELIST、M-RC-FILES-EXACT、M-RC-REPO-LAYOUT(git-process.ts:对象库布局核对)、M-RC-EXPORT-STAGING-SHAPE(export.ts:祖先里的暂存目录形状)、M-RC-EXPORT-SCOPE(其中 M-RC-LOCK-PIN、M-RC-FILES-EXACT 为 §19.10 已列名的落点;S5.2 闸里的 `scope` 检查另用 §19.10 的 M-RC-SCOPE-PUBLIC-ONLY,不与本段共用)。
11. **读取边界的精确含义(订正第 3 条的「不读工作树」)**:本段保证的是两件事——产物字节恰为固定提交里经对象 id 哈希链复核的对象;git 子进程不启动外部程序、不联网。**不保证** git 不打开对象库之外的元数据文件:完整 OID 的 ref 歧义查找会读 `packed-refs` / `refs/`,以及 `HEAD`、`commit-graph` 等;对象扇出目录与单个 pack 文件不逐个枚举;配置探测与 `cat-file` 之间存在时间窗口。这些读取的内容过不了对象 id 复核,进不了产物,按已知限制处理。语料范围仅限仓库所有者本人的公开仓库;接入任何私有语料或不受信的仓库布局之前,须回到设计阶段重审本条(例如改为在隔离副本上读对象)。

### 19.14 S5.2 实现细则:真语料闸、配置块与题集锁 v2(P4 + P6;只增;§0–§19.13 的含义不变,下列为落细与订正)

1. **范围**:本段(S5.2)落地 `assertRealCorpusGate` 的 G1–G8(含 G1b、G8b)、`egress.real_corpus` 配置块、`OwnerGrant` / 验收记录 / 预算确认三份受控输入的解析与绑定、§19.5 的判定质量前置与**判定器身份绑定**、题集锁 v2、§19.12 ④、`kw_contract` 升 3、`SECRET_NAME_EXEMPT` 增 `eval_max_tokens`。**不在本段**(各自留在原分段,本段不得提前):G9 的运行计划重算 / 估算上界核对 / 账本额度(S5.2c,经 `BudgetPort` 接入,**生产接线恒拒**)、登记与 `attempt_start`、估算落盘(S5.2b)、`answer` 审批用途枚举与 `ModelPurpose`(S5.3)、G11 发送端口与每笔发送前扫描(S5.3)、泄露扫描器(S5.5)、`egress.synthetic_batch` 配置入口与 §19.12 ②(随 S5.2c 的 `quality_plan` / `smoke_plan` 类型)。
2. **配置块 `egress.real_corpus`**(`src/config/real-corpus.ts`,只验形状):键集严格 = {`scope`、`lock`、`owner_grant`、`acceptance_record`、`budget_confirmation`、`judge_quality_report`};前四个子块 = {`path`};`judge_quality_report` = {`path`、`sha256`(64 位小写 hex)、`tool_version`、`prompt_version`}。路径须绝对规范(无 `.` / `..` / 空段 / 控制字符;`path_not_canonical`)。缺键(含缺 `scope`:**键集规则先于 `scope` 字面量**,订正 §19.2 表里「缺 → `GATE{scope}`」的字面)→ `E_CONFIG_HALF`;未知键 → `E_CONFIG{unknown_key}`;块内任一层出现 `endpoint_facts` → `E_CONFIG{not_configurable}`;非映射 `not_a_map`;`scope` 非字符串 `not_a_string`。`corpus` 非 `real` 且带块 → `E_CONFIG{path:'egress.real_corpus', reason:'not_for_corpus'}`(退出码 2 一组,先于策略段)。**优先级(策略段,退出码 3 一组)**:X5(后端)→ X4(`claude-cli` + real)→ 适配器可用 → X2:无块 → `E_CORPUS_REAL_UNAVAILABLE`;带块但 `scope !== 'public_only'` → `E_REAL_CORPUS_GATE{scope}`;带块且 `scope` 正确 → 配置校验**通过**(`ValidatedConfig.egress.real_corpus` 原样登记;这只是形状通过,**不代表闸已通过**)。
3. **CLI 恒拒(本段订正)**:S5.3 之前没有「闸通过物 → 装配」的 CLI 路径,闸需要的带外摘要、凭据、额度端口 CLI 也尚未提供。故 `loadConfig`(所有读配置的命令入口:`build`、`build --estimate`、`status`、`mcp`、`eval-judge`)在配置校验通过后若 `project.corpus === 'real'` 一律 `E_REAL_CORPUS_GATE{reason:'cli_not_wired'}`(退出码 3,零写入、零工厂),**不取缺省放行**。S5.3 接线时才可改为调用 `assertRealCorpusGate`。
4. **带外摘要**(§19.2「信任根」,变量名由本段定):语料锁 `KW_REAL_PIN_LOCK`、授权 `KW_REAL_PIN_OWNER_GRANT`、验收记录 `KW_REAL_PIN_ACCEPTANCE`、预算确认 `KW_REAL_PIN_BUDGET`;各为 64 位小写 hex。`readRealPins(env)` 是纯函数(调用方传入环境对象,`realcorpus/` 不读 `process.env`):缺 / 空 / 形状不符 → `E_REAL_CORPUS_GATE{reason:'pins', part:'bad_<字段>'}`,带前缀 `KW_REAL_PIN_` 的未知变量名 → `part:'unknown_name'`(拼写错误不静默忽略)。
5. **三份受控输入的格式**(规范 JSON + 结尾换行,键集严格;摘要 = 原始字节的 SHA-256,必须等于带外摘要;解析顺序:摘要 → 严格 UTF-8 → 规范往返字节全等(拒重复键 / 多余空白 / 非规范键序)→ 键集 → 字段形状。失败:授权 / 验收 → `E_REAL_CORPUS_GATE{reason:'attestation', part:<名>_pin|<名>_shape|<名>_missing|<名>_unreadable}`;预算 → `E_REAL_BUDGET_UNCONFIRMED{part}`):
   - `OwnerGrant`:`{granted_by, granted_on(YYYY-MM-DD), repo_id, commit_sha, files_manifest_sha256, whitelist_sha256, category, reachability_evidence_sha256, content_reviewed:true, eval?:{questions_sha256, eval_lock_sha256}}`;`files_manifest_sha256` = 锁 `files` 的规范 JSON 摘要,`whitelist_sha256` = 锁 `whitelist` 的规范 JSON 摘要。
   - 验收核对记录:`{accepted_by, accepted_on, grant_sha256(= grant 原始字节摘要), reachability_evidence_sha256, public_reachable:true}`。
   - 预算确认:`build` = `{by, on, plan_sha256, grant_sha256, build_max_tokens}`;`eval` = 另加 `eval_max_tokens`;数值为正的安全整数。
     **工具只验绑定,不验谁提供**(§19.2 诚实边界不变)。
6. **闸顺序与 reason**(拒绝优先,报告序里第一个不成立的;`assertRealCorpusGate` 无传输 / 适配器参数,`assembleAfterGate` 是把通过物交给工厂的唯一入口,闸失败时工厂调用数为 0):G1(`scope`;`adapter` ∈ {gateway, claude-api};grant 摘要 + 形状)→ G2(锁:`lock_path` / `lock_missing` / `lock_pin` / `lock_shape`;**`parseLock` 不可拆,故 G5 的白名单谓词与内置拒收集合(`denied_path` / `whitelist{part}`)出现在 G2 序位**)→ G1b(`attestation{part: repo_id|commit_sha|files_manifest|whitelist|category}`;验收记录 `acceptance_missing|acceptance_pin|acceptance_shape|acceptance_grant|reachability`)→ G3(`root_count`;`root_location{part}`:工具仓库内 / 任一 git 工作树内(**不受 `allow_inside_git` 放宽**)/ 与 `data_dir` 或存储根重叠)→ G4(`root_binding`:唯一 source root 必须就是锁所在目录下的 `corpus` 的 realpath;`verifyExportDir` 的 `files_mismatch` 等;`category`;`source_files`:源 `include` / `exclude` 在已验证文件集合上的展开恰为锁的 `files`,且单文件不超 `max_file_bytes`)→ G6(`category`:`allow_categories` 恰为 `[锁的类别]`;`approval{part:<用途>}`)→ G7 → G8(`control_in_root{part:<角色>}`)→ 判定质量(`judge_quality_missing{part}`)→ G9 → 凭据检查(`E_ADAPTER_CREDENTIAL`)。G2–G4 与 G7 由 `verifyRealCorpus` 实现(= `VerifiedCorpus`,**`kw build --estimate` 只接这一层**:入参里没有授权材料 / 预算端口 / 凭据 / 传输),完整闸经 hooks 把 G1b 插在 G2 后、G6 插在 G4 后。
7. **用途**:build = {extract, verify};eval = {extract, verify, answer}。**`curate` 不在任何集合里**(§19.12 ①):即使配置里存在 `curate` 审批也不扩大用途,通过物的 `purposes` 不含它。`Approval.purpose` 枚举里的 `answer` 要到 S5.3 才加入(§19.2 G6),故在 S5.3 之前真配置里 eval 的 G6 恒不过(fail-closed);G8 / G8b 在步骤级与对构造出的配置测试。
8. **G7 扫描**:`on_hit !== 'block'` → `scan_on_hit`;内置规则或熵检测关闭、或**熵参数弱于默认值**(`min_len` 高于默认 24,或 `bits_per_char` 高于默认 4.0;字符表理论上限约 6.07,`bits_per_char: 8` 会让熵规则名义开启、实际恒不命中)→ `scan_config`(更严格即更小的取值允许);命中 → `E_REAL_CORPUS_SCAN_HIT`(退出码 6),detail 只有 `{rule, label_sha256_16}`(路径摘要前 16 位),不带命中内容与路径;扫描器抛错 → `E_SCAN_FAILED`;内容非严格 UTF-8 → `content`。扫的是 `verifyExportDir` 读一次返回的字节。**路径按组件逐个扫、不整串扫**:默认熵检测的字符类含 `/`,整串会把 `rules/org/quality-gates-on-changed-code` 连成一个 39 字符的词元(香农熵 4.05 ≥ 4.0)而误报真白名单,逐组件各自 < 4.0;密钥形态不跨目录分隔符,覆盖不削弱。**自定义词与自定义正则另对完整相对路径再扫一次**(熵与内置规则仍只按组件):`custom_terms: ['rules/org']` 这类跨 `/` 的规则不会被组件切开而漏检。
9. **G8**(build 与 eval 都适用):配置文件、锁、grant、验收记录、预算确认、质量报告(eval 另加题集锁、锁摘要、题集、对照脚本)的字面路径与 realpath 都不得在语料根之下(`control_in_root`)。**位置检查与读取在同一个函数里(打开后复核)**:预算确认、质量报告、题集四文件由 `readControlledOutsideRoot` 检查后读取——拿到 fd 后 `fstat(fd)` 的 dev/ino 必须等于重新解析出的 realpath 的 dev/ino,且该 realpath 不在根内,否则 `control_in_root`;后续步骤消费的是这个 fd 读到的字节,不再按路径重开。配置、锁、grant、验收记录已按带外摘要读过(字节由摘要保证),G8 只对它们做位置检查。**仅 eval**:读四个题集输入(各读一次)→ `verifyFreeze`(v2 另核 `corpus_lock_sha256` = 已验证的语料锁摘要;语料清单精确相等对**已验证的字节**)→ `assertRealEvalUsable` → **G8b**(`grant.eval` 与已验证的题集锁比较:`attestation{part: eval_missing|eval_questions|eval_lock}`)→ 每道题的**问题文本**过同一扫描。题集的 owner 确认只认 `grant.eval.eval_lock_sha256` 命中的冻结版本。
10. **判定质量前置**(§19.5):`judge_quality_missing{part: file|unreadable|digest|shape|verdict|identity|tool_version|prompt_version}`。身份比较(`adapter`、`model`、`wire_version`、`endpoint_origin_sha256` 逐项等于本次运行的判定器身份)是 `verifyQualityReport` 之外的新增比较(`qualityIdentityMismatch`);`wire_version` 由调用方取自 §19.11 的选择器。`tool_version` 是登记键与本次工具版本的比较。
11. **G9(本段只做记录绑定)**:预算确认读取(缺 → `missing`)→ 摘要 / 形状 → `grant_binding` → `build_max_tokens` 与配置**相等** → eval 另需调用方给出评测预算(缺 → `eval_budget_unset`;不等 → `eval_max_tokens`;配置里尚无评测预算字段)→ `BudgetPort.approve`(S5.2c 实现运行计划重算、估算上界、额度占用;生产接线 `denyAllBudgetPort`:`port_not_wired`)。额度身份 = `sha256(plan_sha256 + "\n" + grant_sha256)`,**不含 `by` / `on`**。通过物 `BudgetApproval` 是品牌类型。
12. **公开例外事实**:`PUBLIC_EXCEPTION_FACTS` 是代码常量(`retention`、`logs_include_body`、`visibility_scope`、`third_party_forwarding` 恒为 `unconfirmed`,规范 JSON 摘要钉在测试里),通过物里 `public_exception_authorized`(授权链闭合)与 `endpoint_facts` 分别记录,**没有聚合字段**,`run_verdict` 不在通过物里(属运行结果)。通过物里的 `endpoint_facts` 就是**冻结的常量本身**,对它写入抛 `TypeError`。
13. **题集锁 v2**(`src/eval/freeze.ts`,只增):`kw_eval_lock: 2` 在 v1 键集之外**恰增** `provenance ∈ {draft, owner_confirmed_real}` 与 `corpus_lock_sha256`;v1 锁照旧可验、字节与 v1 构建逐字节相同。版本识别:`kw_eval_lock === 2` 且键集恰为 v1 键集(v1 正文改标 2)→ `lock_version`(既有口径不变);v2 键集不符 → `keys:lock`;`provenance` 取值非法 → `provenance`;`corpus_lock_sha256` 非 64 位小写 hex → `hex:corpus_lock_sha256`。`verifyFreeze` 增可选入参 `corpusLockSha256`:v2 缺或不等 → `corpus_lock_mismatch`;v1 忽略。`buildFreezeV2` 生成 v2 锁;`provenance: owner_confirmed_real` 的锁在生成时就按真调用前规则自检。
14. **真调用前断言 `assertRealEvalUsable`**(G8 调用;只收通过 `verifyFreeze` 的冻结物,否则 `not_frozen`),顺序:来源标注(v1 或非 `owner_confirmed_real` → `questions_unconfirmed`)→ 三个门槛任一为 `null` → `threshold_unset`(**缺值不取缺省**;本段不预设任何门槛数值,测试只用合成值)→ 种类下限 `answer ≥ 1`、`refuse ≥ 3`、`conflict ≥ 1` → `kind_empty` → `sample_size ≥ 10` → `sample_floor`(本段新增 reason)→ 冲突门槛。`draft` 可演练(含 `null` 门槛与小样本)。**§19.12 ④ 只用于 v2**:冲突题 < 2 且 `conflict_missed_max ≥ 1` → `threshold_invalid`(生成、解析、真调用前都查;draft 同样受约束,因为它是锁的一致性规则;v1 的既有锁不被追溯)。新增 `E_EVAL_FREEZE` reason 汇总:`questions_unconfirmed`、`kind_empty`、`threshold_unset`(§19.10 已列)与本段的 `threshold_invalid`、`sample_floor`、`provenance`、`corpus_lock_mismatch`、`not_frozen`、`hex:corpus_lock_sha256`。
15. **`kw_contract` 升 3**(§19.10 落点 S5.2):`CONTRACT_VERSION = 3`,`READ_CONTRACT_VERSIONS = [1, 2, 3]`,配置 `version` 仍只接受 2。**既有测试里随之改变的断言**(版本含义变了,不是削弱):`test/contract/versions.test.ts` 的「新写 2 / 读集合 {1,2}」→「新写 3 / {1,2,3}」,「未知版本」的反例从 3 挪到 4(并保留 `'2'`、`[2]` 等),新增「已写出的 v2 快照 / RELEASE.json 仍可读」用例;`test/render/render.test.ts` 与 `test/helpers/world.ts` 里新写出物的 `kw_contract` 期望 2 → 3。缓存键含 `contract_version`,旧条目自然失效(缓存键测试用常量计算,无金值)。
16. **错误码**:`E_REAL_BUDGET_UNCONFIRMED`(3)、`E_REAL_CORPUS_SCAN_HIT`(6)在代码里登记;`E_REAL_CORPUS_GATE` 新增 reason 见上列(detail 只带枚举与 `part`)。`E_LEAK_SCAN_*` 属 S5.5。
17. **已知限制(本段不解决,首次真跑批前必须由后续分段补齐)**:(a) 闸返回的 `VerifiedCorpus.files` 是读一次的字节,但 build / 切块流水线尚未改为消费它(S5.3 接线前不得真跑);「核后发送前文件被替换」的身份复核属发送端口(S5.3,G11)。(b) 闸通过物的有效期是**调用瞬间**:批次之间文件或祖先被替换 → 下一批必须重新过闸(契约 §19.2 已写,接线时落实)。(c) 评测预算(`eval_max_tokens` 对应的配置字段)尚无配置键,由调用方给值。(d) 质量报告的 `tool_version` 只是登记键与调用方给出的当前工具版本的比较,工具版本的来源由 S5.3 接线。(e) 默认熵规则对真语料正文的误报风险无法在无真语料的环境预判:首次对真导出目录运行 G7 若命中,按 §19.2 G7 处理(owner 重新点名),不放宽扫描。
18. **锚点**(变异表由验收方出):M-RC-SCOPE-PUBLIC-ONLY(`validate.ts`)、M-RC-SCOPE-PUBLIC-ONLY-GATE、M-RC-LOCK-PIN-GATE、M-RC-ROOT-OUTSIDE-TOOL-REPO、M-RC-ROOT-BINDING、M-RC-SINGLE-ROOT、M-RC-SOURCE-EXPANSION-EXACT、M-RC-ONE-CATEGORY、M-CURATE-REAL-OFF、M-RC-SCAN-BLOCK、M-RC-SCAN-PATH-COMPONENTS、M-RC-CONTROL-OUTSIDE-ROOT、M-RC-QUESTION-TEXT-SCAN、M-QG-IDENTITY-BOUND、M-QG-IDENTITY-BOUND-GATE、M-RC-GRANT-ALLFIELDS、M-RC-TRUST-ROOT-SEPARATE、M-RC-ATTESTATION-BOUND、M-RC-ATTESTATION-BOUND-BUDGET、M-RC-BUDGET-BEFORE-CALL(此处为「配置预算与确认值相等」)、M-RC-QUOTA-IDENTITY-NO-DATE、M-RC-ORDER-ZERO-CONN、M-RC-GATE-BEFORE-FACTORY、M-RC-FACTS-NOT-UPGRADED、M-RC-FACTS-CONSTANT、M-RC-CONFIG-KEYSET-STRICT、M-RC-ENV-KEYSET-STRICT、M-RC-CLI-DENY-REAL、M-EVAL-PROVENANCE、M-EVAL-KIND-EMPTY、M-EVAL-THRESHOLD-NULL、M-EVAL-CORPUS-LOCK-BOUND、M-CONFLICT-THRESHOLD。`M-RC-ESTIMATE-NO-TRANSPORT` 的见证是类型 + 「估算路径不读 grant / 验收 / 预算 / 凭据」用例(无可变异的单点);`M-RC-SNAPSHOT-IDENTITY`、`M-RC-SOURCE-TAGGED` 等发送端口锚点留 S5.3。
19. **签发物不可变(评审追加)**:`verifyFreeze` 返回的冻结物、`verifyRealCorpus` 返回的锁(含传给 `afterLock` / `afterFiles` 的那一份)、传给 `BudgetPort.approve` 的确认记录都是**深冻结**的纯数据;验证 / 扫描之后改门槛、种类、题目文本、清单,或在端口里改写确认记录,都抛 `TypeError`;预算凭证只用调用前已核对并捕获的值签发。判定质量的提示词版本除「登记 = 冻结」外还须等于**本次运行的判定器实际使用的版本**(`QualityInputs.current_prompt_version`,由调用方从判定器定义取得);只升级判定器提示词、保留旧报告 / 旧冻结 / 旧登记 → `judge_quality_missing{prompt_version}`。build 路径对 grant 的可选 `eval` 子块**不读取、不校验**(整份 grant 的字节摘要照常核对);eval 路径才校验。`buildFreezeV2` 生成后用解析侧同一口径自检,不满足不产出。新增锚点:M-FREEZE-DEEP、M-QG-PROMPT-CURRENT。
20. **入口捕获与 G8 的精确保证(第 5 轮评审追加)**:`assertRealCorpusGate` 与 `verifyBudget` 在入口一次性捕获并校验 `kind`(与 eval 路径),之后的分支、端口请求与签发只用这个局部值;凭据回调或额度端口期间改写调用方的入参对象不影响签发物。**G8 保证**:预算确认、质量报告、题集四文件的字节来自一个已通过复核的 fd,该 fd 与复核时解析出的 realpath 是同一对象,且 realpath 不在语料根内。**不保证**(已知限制,仿 §19.13 第 11 条):复核之后、读完之前路径被换不影响已打开的 fd(读到的仍是复核通过的那个对象);硬链接把根内文件链到根外路径无法由 dev/ino 比较识别(语料根是只读的导出目录,按 §19.2 信任根处理);「复核通过 → 后续发送前」的窗口属发送端口(S5.3,G11)。**先读后查的三份**(语料锁、grant、验收记录;G1 / G2 / G1b 读取时语料根尚未确定)在 G8 于通过复核的 fd 上再读一次,字节摘要必须仍等于带外摘要,否则 `control_changed{part}`:消费过的字节与「位置在根外」的字节是同一份。**配置文件**在闸之前由 `loadConfig` 读取、没有带外摘要,G8 只能对其路径做位置检查——配置不是信任根(闸对每一项都比对带外摘要与已验证材料),此处按已知限制处理。**通过物外壳冻结**:`pass.corpus`、`pass.grant`(深冻结)、`pass.purposes` 都冻结,替换或改写均抛错。复核内部为降低窗口会在 `lstat(realpath)` 之后再解析一次 realpath 并要求逐字相同(换过再换回的双重切换不在保证内)。**通过物里的语料来源与字节是快照**:`corpus.source` 是核对后深拷贝并深冻结的副本(事后改调用方的配置对象不影响它);`corpus.files` 是只读视图,读出的每个 `Uint8Array` 都是副本,没有写入方法。**G3 位置检查与 G4 遍历**:G4 要求 `realpath(<out>/corpus)` 等于已过 G3 的 `source.root`,随后 `verifyExportDir` 按 `<out>` 重新打开并做句柄身份核对;`realpath` 与打开之间换目录别名的窗口与 §19.13 第 11 条同类,内容由带外摘要锁定(换进来的必须是同一批摘要的字节),位置证明不覆盖该窗口,属已知限制。新增锚点:M-RC-CONTROL-RECHECK-AFTER-OPEN、M-RC-SCAN-ENTROPY-NOT-WEAKER、M-RC-SCAN-FULLPATH-CUSTOM、M-RC-CONTROL-REREAD-PINNED。
21. **入口快照与受控读取的阻塞性(第 7 轮评审追加)**:`assertRealCorpusGate` 在第一个 `await` 之前把入参整体快照到局部值:`cfg` 深拷贝并深冻结(含 `owner_grant` / `acceptance_record` / `budget_confirmation` / `judge_quality_report` / 语料锁的路径与登记摘要、语料根、扫描与预算配置)、带外摘要、评测四路径、`configPath`、端点、时间、质量输入与数值;G1 / G1b / G2–G7 / G8 复核与签发只用这些局部值,调用方在异步等待期间改写入参(含配置里的受控路径)不生效。端口与回调按引用取一次。**已知限制(S5.3 接线前置)**:G8 受控读取与 `readSmallFile` 在 `lstat` 判为普通文件之后用阻塞式只读打开;该窗口内路径被换成无写端的 FIFO 会使 `open` 一直等待(可用性问题,不会错误放行,后续身份与位置复核不会执行)。S5.3 真跑前必须改为非阻塞打开并保留 fd 类型 / 身份 / 位置复核。新增锚点:M-RC-ENTRY-SNAPSHOT。

### 19.15 S5.3 实现细则:`answer` 用途、三个接线前置、CLI 闸接线与出站正文扫描(P2 的接线部分;只增;§0–§19.14 的含义不变,下列为落细与订正)

1. **范围与不变的边界**:本段(S5.3)**不读任何密钥、不构造任何真实传输、不发任何网络请求**,直到 owner 授权 S5.6。生产接线:额度端口写死 `denyAllBudgetPort`(`CliHost` 没有预算注入点),凭据检查写死为恒假且**不读环境里的任何密钥变量**(连「有无」都不看)。故 `kw build` 对 `corpus: real` 的配置最迟停在 `E_REAL_BUDGET_UNCONFIRMED{part:'port_not_wired'}`(其前任一闸不过则更早停),闸之后的装配回调在生产里不可达。**不在本段**(各自留在原分段,须在首个真请求前补齐;本段不声称完成):G11 前半「来源标签窄能力」(`approved_corpus_chunk` / `frozen_question` / `derived_from` 的字节绑定与发送端口)、答题臂的模型调用(提示词、账本桶、`ModelPurpose` 与 `model.models` 键集扩展)、`kw eval` CLI、`kw build --estimate` 对 real 语料(S5.2b)、G9 的运行计划重算与额度占用(S5.2c)。
2. **审批用途 `answer`(§19.2 G6)**:`egress.approvals[].purpose` 枚举增 `answer`(`validateApproval`、`Approval['purpose']`、端口 `Purpose`);配置 `version` 不变(只增一个枚举值,旧配置原样可读)。**不进** `ModelPurpose`、`model.models` 键集、账本行 `purpose`、fake 脚本、`compose.ts` 的 `PURPOSES` 与夹具内置审批(这些是已发布 schema 或夹具专用,只在真答题臂落地时另补契约)。G6 的 `eval` 用途集合 {extract, verify, answer} 现在可被真配置满足;缺 `answer` 审批仍 `approval{part:'answer'}`。**既有断言的变化**:`test/real-corpus/gate.test.ts` 里「eval 缺 answer 审批」用例的说明文字由「answer 到 S5.3 才进枚举」改为「缺审批即拒」(断言本身不变);其余既有用例不变。
3. **前置 a:闸返回的同一份已验证字节(订正 §19.14 第 17 条 a)**:真 build 的源读取器由 `sealedSourceReaderOf(host, pass, dryRun)` 提供,其文件系统是 `createSealedFs(底层 fs, {root, rootIdentity, files})` 的覆盖层:**语料根之下**的 `lstat / realpath / opendir / open(read) / fstat / read / close` 全部由通过物里的私有副本字节回答(枚举来自这份字节的路径集合),**绝不回落到底层**(缺失 → 不存在,目录被 open → 抛错,任何写类操作或 rename / link 的任一端落在根下 → `EROFS`,含 `.` / `..` 的不规范路径按缺失 / 拒);根之外的路径原样委托(reader 非 dryRun 时把快照写进 `data_dir`);**覆盖层所有带路径的入口只收绝对路径**,非绝对路径(含空串)一律 `E_REAL_CORPUS_GATE{reason:'relative_path'}`,不隐式解析、底层零调用(生产调用方的路径均已在配置校验 / CLI 入口规范为绝对路径)。封存 fd 取自独立计数(起点 2^30,不回收),按 Map 成员判定,关闭后再用 → 抛错而不落到底层。`createSourceReader` 的枚举 / 授权 / 扫描 / 封存逻辑**不改**,只换它拿到的 fs。真装配入口 `approveForRealBuild` / `sealedSourceReaderOf` / `outboundScannerOf` 只收 `RealCorpusPass`(品牌类型,运行时再核 `isRealCorpusPass`);真路径拿不到「按路径读语料」的 reader。**路径扫描与精确相等(随本条一并落地)**:reader 对逻辑路径(`<源 id>/<相对路径>`)的扫描,真装配经 `FreezeDeps.pathScanner` 换成**按组件**的扫描(内置规则 / 熵逐组件,自定义词与正则另对完整逻辑路径,与 §19.14 第 8 条同口径);缺省(夹具路径)仍整串扫描,行为不变。原因:整串扫描会把 `repo-docs/rules/org/quality-gates-on-changed-code.md` 这类路径连成一个高熵词元,使 3 个通过 G7 的白名单文件在 build 里被静默拒收。另外封存读取器对 `freeze` 的结果做**精确相等核对**:`manifest.files` 的路径集合与逐文件 `frozen_sha256` 必须等于已验证的锁(`<源 id>/<路径>` ↔ `files[*].sha256`),`rejected` / `skipped` 必须为空,且调用方传入的配置必须仍是同一个语料根 / 根身份 / 源 id、恰一个源;不满足 → `E_REAL_CORPUS_GATE{reason:'snapshot_mismatch'}`(G4 的精确相等不得在 build 里被悄悄削弱)。保证:闸返回之后,盘上的语料文件被改、被删、被换成 FIFO、语料根路径被重新绑定,冻结快照的字节与锁摘要仍相同,语料根下对底层 fs 的任何调用次数为 0。 **输出别名拒绝(追加)**:根之外的路径也先经底层 `realpath`(路径本身或最深已存在祖先)解析;解析结果落在语料根之下(`data_dir/staged` 等输出子目录预置为指向语料根的符号链接、或祖先链接到根的祖先)→ `E_REAL_CORPUS_GATE{reason:'output_alias'}`,不碰底层(G3 只比较配置里的两个输出根,不看其下子目录)。适用于 lstat / realpath / opendir / open / rename / link / unlink / mkdir / rmdir / chmod / fsyncDir 的每个路径参数;**目录项类操作(rename 两端 / link 两端 / unlink / mkdir / rmdir)按操作语义检查父目录**:realpath(最深已存在祖先)解析父目录再拼叶子名、不跟随叶子链接(父目录链到语料目录、叶子是指向根外的链接时,被改的是语料目录项,同样 `output_alias`),并仍保留整条路径跟随末级的检查;**硬链接**:改字节 / 改权限的操作(`open(append)`、`chmod`)在修改前对解析到的普通文件取 `nlink`,`nlink > 1`(或底层不报 `nlink`)一律 `E_REAL_CORPUS_GATE{reason:'output_hardlink'}`(通过物不保留逐文件 dev:ino 集合,取保守口径;拒绝发生在底层 open / chmod 之前,原文件字节与权限不变),`StatLite` 增可选 `nlink`(只增);unlink / rename 只动目录项、不改 inode,不套 nlink 口径(锁原语合法地 unlink 带第二个名字的临时文件);只有 `FsNotFoundError` 才向上找祖先,其它解析错误或走到 `/` 仍无解一律 `E_REAL_CORPUS_GATE{reason:'output_unresolvable'}`(fail-closed,原操作不被委托)。保证同样是检查时点的(检查后换绑不在保证内;`FsPort` 无目录句柄,不能把写入钉到已验证的目录)。**真构建的全部文件 I/O**(状态锁、账本、缓存、日志、快照、发布)在真路径经 `sealedFsOf(host.fs, pass)`(`cmdBuild` 以它替换 `host.fs`),不只封存读取器。**源列表固定(追加)**:`freeze` 在入口(首个 await 之前)从 `pass.corpus.source` 构造唯一源、其余配置深冻结副本,reader 遍历的是这份固定副本;调用方此后追加 / 改写源不进入读取。
4. **前置 b:G3 的重叠判断改为 realpath 化后比较(订正 §19.2 G3 的字符串比较)**:`assertRootLocation` 对语料根取 `checkOutput` 的返回值、对 `data_dir` 与 `storage.local.root` 取 `PathGuard.resolveTarget` 的返回值(目标尚不存在则取最深已存在祖先的 realpath + 剩余组件;符号链接、悬空链接、非规范路径在此被解析或拒绝),**字面路径与 realpath 化路径各比一次重叠**(按路径组件);解析本身抛 `KwError` → `E_REAL_CORPUS_GATE{reason:'root_location', part:'unresolvable'}`,非 `KwError` 原样传播。**大小写口径**:另对 realpath 化结果做 NFC + 小写折叠后的重叠比较(保守:在区分大小写的文件系统上只差大小写的两个不同目录也判重叠,宁拒勿放;§3.2「glob 匹配不折叠」是匹配口径,与此无关)。**保证是检查时点的**:检查之后祖先被改绑不在保证内;闸后的**读取**靠封存字节(前置 a)不受影响,闸后的真实写入位置另由 `PathGuard` 在每次写前检查。
5. **前置 c:受控读取不阻塞(订正 §19.14 第 21 条「阻塞式只读打开」的描述)**:生产适配器 `NodeFs.open('read')` 自始带 `O_NONBLOCK`(`ports/fs.ts` 已写明),只读打开无写端的 FIFO 会**立即成功**,拒绝发生在打开之后的 `fstat` 类型检查;故 S5.3 没有改 flag,而是:(i) 给 `O_NONBLOCK` 加变异锚点并用真 FIFO 的 NodeFs 回归钉住(打开限时返回,随后 `fstat` 判为 `fifo`);(ii) `readSmallFile` 与 G8 的 `openAndRecheck` 在 `fstat(fd)` 之后、**任何 `read` / `realpath` 复核 / 身份重试之前**先判 `kind !== 'file'` → 立即拒(`not_regular` / `unreadable`)并关闭 fd;(iii) 回归:`lstat` 返回 file 之后、`open` 之前路径被换成 FIFO(MemFs 包装),两条读取路径都断言拒绝、fd 已关闭、`read` 次数为 0。第 21 条里「`open` 会一直等待」对 NodeFs 不成立;§19.14 第 21 条其余内容不变。
6. **CLI 闸接线**:`kw build`(非 `--estimate`)对 `corpus: real` 的配置经 `readConfig`(同时取配置文件绝对路径,G8 需要)→ `assembleRealBuild`:带外摘要(`readRealPins(host.env)`,只看 `KW_REAL_PIN_*` 名)→ 端点(`model.endpoint_env`,**只许 kw 自有命名空间 `^KW_[A-Z0-9_]*_ENDPOINT$`**:该命名空间不放凭据;不匹配的名字在任何环境变量读取之前拒 `E_CONFIG{reason:'endpoint_env_name'}`;命名空间内去掉 `KW_` 前缀与 `_ENDPOINT` 后缀后的中段若含 key / token / secret / password / pass / auth / cred(大小写不敏感、子串匹配,宁拒勿放;词表复用配置层 `SECRET_NAME_WORDS` 再加 pass / auth / cred)同样在任何读取之前拒 `endpoint_env_name`(如 `KW_AUTH_ENDPOINT`、`KW_API_KEY_ENDPOINT`),与 `api_key_env` 同名或占用 pin 名 `KW_REAL_PIN_*` 仍是 `aliases_key`;部署方输入通道留到 S5.6 再定)→ 判定质量输入(冻结对集取自 `host.fixtureRoot/judge-quality`,判定器身份 = `{adapter, model(verify), wire_version(§19.11 选择器), endpoint_origin_sha256}`,`tool_version` = `TOOL_VERSION`(`src/util/versions.ts`,与 `package.json` 版本由测试钉住相等),`current_prompt_version` = `JUDGE_PROMPT_VERSION`)→ `assembleAfterGate`(生产额度端口 `denyAllBudgetPort`、凭据检查恒假)。**未接线的入口保持恒拒**:`kw build --estimate`(属 S5.2b)、`status`、`mcp`、`eval-judge` 对 real 配置仍 `E_REAL_CORPUS_GATE{reason:'cli_not_wired'}`(退出码 3,零写入、零工厂)。**既有断言的变化**:`test/cli/real-corpus-deny.test.ts` 的 `build` 用例原断言 `cli_not_wired`,现 `build`(无带外摘要)断言闸的实际 reason `pins`,`build --estimate` 与其余命令仍断言 `cli_not_wired`;零写入 / 零工厂 / 退出码 3 的断言保留。
7. **闸后装配(仅通过物可达)**:`approveForRealBuild` 的审批范围 = `pass.purposes × [锁的类别]`,**不含 `curate`**(§19.12 ①)、不取 `categoriesOf(cfg)`;**发送授权同样只认通过物**——`RealCorpusPass` 携带 G6 实际核对的审批(`approvals`,入口快照的深冻结副本)与 G7 实际使用的扫描策略(`scan`),装配的审批闸只含「`pass.purposes` 内用途」的那部分审批,所以配置里即便还有有效的 `curate`(或 build 下的 `answer`)审批,逐请求的 `check` / `authorize` 也拒;出站扫描与路径扫描取 `pass.scan`,闸后改调用方配置不改变它们。真路径的整理器是**不发任何请求的空序实现**(Renderer 回落确定性默认序;`denials.curate` 恒空),不构造模型整理器。`wirePipeline` 在真路径接收 `{source: 封存读取器, outbound: 出站扫描器}`;`cmdBuild` 的估算与构建在真路径用同一个封存读取器。**真路径恒拒 `--rebuild`**(`E_REAL_CORPUS_GATE{reason:'rebuild'}`,先于闸):它复用历史 staged 快照,字节不经封存读取器、不受本次闸批准。另:真路径在读取**任何**环境变量前先核变量名——`model.endpoint_env` 必须是端点形名(以 `ENDPOINT` / `URL` 结尾、不含 KEY / TOKEN / SECRET / PASSW / CRED / AUTH、不是 `KW_REAL_PIN_*`)且不与 `api_key_env` 同名,`api_key_env` 不得占用 `KW_REAL_PIN_*`,否则 `E_CONFIG{reason:'aliases_key'}`,保证读端点 / 读 pin 不会读到密钥。通过物携带闸核对过的规范化端点(`endpoint`):装配时 env 端点不等即 `E_REAL_CORPUS_GATE{endpoint_changed}`,逐次发送的目的地同样钉死(不等 -> 空端点 -> 审批拒),过闸后改投另一个同样有审批的端点也发不出。 **判定器身份绑定(追加)**:`RealCorpusPass` 另带质量前置核对过的判定器身份(`judge`:adapter / verify 模型 / wire_version / 端点 origin 摘要 / tool_version)、G6 核验审批所用的 `account`、入口快照的 `models`、`protocol`;`approveForRealBuild` 要求调用方配置的 adapter、`models.verify`、wire_version、`account`、`protocol` 与整份 `models` 与之相等,且 `pass.endpoint` 的 origin 摘要等于 `judge.endpoint_origin_sha256`(质量报告核的端点就是实际发送的端点),否则 `E_REAL_CORPUS_GATE{reason:'judge_identity'}`(先于任何工厂 / 凭据);适配器的 `models` / `protocol` 取通过物快照,装配后改调用方配置不改变逐次发送所用模型。装配的审批另按**锁的类别**收窄(只保留覆盖锁类别的审批,其 `categories` 收窄为 `[锁类别]`),逐请求的 `check` / `authorize` 对任何其它类别(含被改过的 `cfg.sources` 类别)一律拒。
8. **最终出站正文扫描(G11 后半;§19.2「发送端口」第 (2) 道边界的扫描一步)**:`ModelPipelineDeps.outbound?: Scanner`。给了 → **每次尝试(含重试)在审批预检与预留之前**扫即将发出的 `system`、`user` 及二者以换行拼接的串;任一命中或扫描器抛错(一律当命中,fail-closed)→ `denied{layer:'outbound_scan'}`:零预留、零账本行、零请求。`DenyLayer` 增 `outbound_scan`(只由 `ModelPipeline` 产生;账本 deny 行与 `ledger-row` 的层枚举**不变**,因为该拒绝发生在预留之前、不落账)。`verify` / `curate` 阶段的 `outbound_scan` 拒绝与审批拒绝同口径**否决发布**(`E_BUDGET_VETO{outbound_scan_in_<阶段>}`),不退化为 gap 后照常发布;`extract` 阶段按失败块计入既有失败阈值。真装配(`cli/real-build.ts` 的 `outboundScannerOf`,扫描配置 = 已通过 G7 的 `cfg.egress.scan`)**必带**;夹具 / fake 路径不给,行为不变。适配器把 `system` / `user` 装入固定协议信封时加入的字节是编解码的固定模板(§19.11),不承载待发数据。**扫描的正文就是发送的正文**:`ModelPipeline.call` 入口一次性复制请求(全是原始值),扫描、预算估算与发送都用这份副本,预留等待期间调用方改写原请求对象不影响待发正文。**本条只完成扫描一步,不构成 G11 完成**:来源标签与字节绑定(第 1 条)未做,**禁止据此接通真实发送**。缓存与上一轮模型产物不继承源文件的扫描结论(每次发送都扫最终正文)。 **路径口径(追加)**:`UnauthorizedModelRequest.paths?`(扫描专用,发送前剥离,适配器看不到)声明正文里原样出现的逻辑路径(抽取请求头 `file:`);`ModelPipelineDeps.outboundPath?` 按 `componentPathScanner`(内置规则 / 熵逐组件,自定义词与正则另对完整路径,与 §19.14 第 8 条同口径)扫这些路径,缺省则对每个组件用 `outbound` 扫;熵豁免只给抽取模板确定的位置:`user` 头部(第一个 `\n---\n` 之前)里**恰好一行** `file: <声明路径>` 替换为占位符后再按原口径整串扫;`system` 与 `user` 正文里的同串一律不豁免,其余正文不放松;声明路径与头不符 / 缺失 / 不唯一 → 当作命中(fail-closed);另在**原文**上用 `outboundNoEntropy`(内置 + 自定义规则、不含熵,`outboundNoEntropyScannerOf(pass)`)再扫一遍,使依赖 `file:` 等上下文的规则不因占位符替换漏检,只有熵规则对路径区间豁免。真装配的 `outboundPath` = `outboundPathScannerOf(pass)`。抽取阶段的 `outbound_scan` 拒绝映射为 `ExtractResult{failed, cause:'outbound_scan'}`(按失败块计入失败阈值,不记入 `stats.denied`、不触发 `denied_in_extract` 停机);预算 / 审批层拒绝仍映射 `budget_denied`。
9. **锚点**(变异表由验收方出):M-S53-SEALED-BYTES、M-S53-G3-REALPATH、M-S53-G3-CASEFOLD、M-S53-READ-NONBLOCK、M-S53-KIND-BEFORE-READ、M-S53-CLI-GATE-REQUIRED、M-S53-CLI-DENYALL-PORT、M-S53-CLI-NO-KEY、M-S53-OUTBOUND-SCAN-BEFORE-RESERVE、M-S53-OUTBOUND-SCAN-FAILCLOSED、M-S53-OUTBOUND-VETO、M-S53-REAL-SCOPE-NO-CURATE、M-S53-ANSWER-APPROVAL-ENUM、M-S53-PATH-SCAN-COMPONENTS、M-S53-SNAPSHOT-EXACT、M-S53-OUTBOUND-POLICY-BOUND、M-S53-OUTBOUND-SNAPSHOT、M-S53-REAL-NO-REBUILD、M-S53-ENDPOINT-NOT-KEY、M-S53-ENDPOINT-PINNED、M-S53-OUTPUT-ALIAS、M-S53-SOURCES-PINNED、M-S53-JUDGE-IDENTITY-BOUND、M-S53-OUTBOUND-PATH-COMPONENTS、M-S53-OUTBOUND-PATH-STILL-SCANNED、M-S53-OUTBOUND-EXTRACT-MAP、M-S53-OUTBOUND-ORIGINAL-RULES、M-S53-BUILD-IO-GUARDED、M-S53-PATH-HEADER-ONLY、M-S53-REAL-CATEGORY-PINNED、M-S53-ENDPOINT-NS-ONLY、M-S53-ENTRY-PARENT-ALIAS、M-S53-NLINK-GUARD、M-S53-ABS-PATH-ONLY。见证落点:`test/source/sealed-fs.test.ts`、`test/real-corpus/`(G3 realpath、受控读取)、`test/fs/`(非阻塞)、`test/cli/real-build-wiring.test.ts`、`test/model/outbound-scan.test.ts`。
