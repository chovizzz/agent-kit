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

> **冻结后订正(2026-12-23,KW7)**:规则 2 的「npm 安装时」在包装进使用者 git 仓库的 `node_modules` 时另有判定,见 §21.4;检出形态不变。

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

（指向：新增可选键 `currency`，见 §24 第 1 条。）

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

| 产物                       | 位置                                                                    | 内容                                                                           | 敏感度           | 去向 / 生命周期                                                                                                              |
| -------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 配置                       | `D/kw.yaml`（`kw init` 缺省）或 `--config`                              | 配置，仅环境变量名                                                             | 低               | 用户保管；不入工具仓库                                                                                                       |
| 快照（冻结）               | `D/staged/<snapshot_id>/files/…` + `MANIFEST.json`                      | 脱敏后的语料副本、清单                                                         | **高**（语料）   | 构建后保留；`kw` 不自动同步；删除由使用者决定；封存后 mode `0400`/`0500`（根目录在改名后封，崩溃残留可能为 `0700`，见 §3.4） |
| 快照脱敏映射（可选，私有） | `D/staged/<snapshot_id>/private/redaction-map.json`                     | 脱敏前位置映射                                                                 | **高**           | **永不进入 releases，永不被 Renderer 读取**；默认不生成（`scan.keep_map: false`，第 1 块不实现生成）                         |
| 临时文件                   | `D/tmp/<build_id>/`                                                     | 复制 / 渲染中间物                                                              | 高               | 构建结束（成功或失败）清理；崩溃残留由下次启动清理（`kw status` 报残留数）                                                   |
| 抽取缓存                   | `D/cache/extract/`                                                      | 候选缓存（第 2 块）                                                            | 高               | 第 1 块不创建；定义：只复用候选，证据每次按当前快照重绑                                                                      |
| 构建日志                   | `D/logs/build-<build_id>.jsonl`                                         | 事件：阶段、计数、错误 `code`、块 id                                           | 中               | **不存原值、不存原始请求体、不存引文**；只存 id、计数、`code`、长度；保留 30 天（`kw status` 提示，不自动删）                |
| 错误日志                   | 同上（`level: error`）                                                  | 同上                                                                           | 中               | 同上；异常消息经脱敏器过滤；**禁止**把请求 / 响应体写入                                                                      |
| 用量账本                   | `D/ledger/usage.jsonl` + `D/ledger/ledger.lock`                         | 预留与结算（§7.4）                                                             | 低               | 追加式、项目级、跨构建与进程共享；永不截断                                                                                   |
| 状态                       | `D/state/`                                                              | 代际分配器 `generation.json`、修订分配器 `revisions.json`、构建锁 `build.lock` | 低               | 永久                                                                                                                         |
| 产物（发布）               | `S/releases/<release_id>/…`、`S/current`、`S/journal.jsonl`、`S/.lock`  | wiki 页面、`RELEASE.json`、`facts.json`、`contrib.json`                        | **高**（含引文） | 读者可读；备份 / 同步由使用者显式决定                                                                                        |
| 导出                       | `kw export`（第 4+ 块）目标，**须单独授权**（`purpose: export` 的审批） | 页面包                                                                         | 高               | 第 1 块不实现；`export` 命令存在即返回 `E_REFUSED`（保留命令名）                                                             |
| 题集与评测结果             | 项目自带；评测输出写 `D/eval/`                                          | 题集（冻结）、分数                                                             | 中               | 第 1 块仅合成题集（§13.4 / ROADMAP 1b）                                                                                      |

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
4. **写入**：先写 `D/staged/<snapshot_id>.partial/`（每个文件 `O_CREAT|O_EXCL`，mode 0600），逐个 `fsync`；全部写完且清单生成后：写 `MANIFEST.json`，`fsync`；**在重命名之前**把文件改只读（0400）、根以下各级目录改 0500（`.partial` 内完成权限设置，`fsync` 目录）；然后将目录**重命名**为 `D/staged/<snapshot_id>/`，**重命名之后**立即把根目录改 0500，再 `fsync` 父目录。根目录不能先封：macOS（APFS / HFS+）不允许重命名没有写权限的目录（要改写它的 `..`），先封再改名在真实文件系统上恒为 `EACCES`（2026-12-21 真跑 build 时实测；锚点 M-SNAP-SEAL-ROOT-AFTER-RENAME，真实文件系统用例 `test/source/snapshot-realfs.test.ts`）。**封存 = 该目录重命名完成**——最终名出现即意味着内容与子目录权限都已就绪；唯一的中间态是「重命名之后、封根之前」根目录仍为 0700，此时崩溃留下的快照内容与子目录均已只读，读取侧按 `MANIFEST.json` 与各文件摘要核验（`verifySnapshot`），不以根目录权限作判据。这种残留**不会**被自动补封为 0500（只读语义由子目录与文件承担）。目录根只允许 `MANIFEST.json`、`files/`、`private/` 三项；`private/source-hashes.json` 的 sha256 记入 `MANIFEST.json` 的 `private_sha256` 字段并随 `verifySnapshot` 复核。重命名之前的任何失败（含同步中断、崩溃）留下 `*.partial/`：**没有 `MANIFEST.json` 位于最终名下，即「未封存」**，任何后续阶段拒绝使用（`E_SNAPSHOT_UNSEALED`）；`*.partial/` 由下次启动清理。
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

（指向：`sources[]` 的可选字段 `currency` 与清单版本 4，见 §24 第 2、3 条。）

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

### 4.7 抽取提示词与候选解析（KW5 ext2；只增，不改 4.6 与 §5）

- **提示词由已校验配置确定性生成**：`extractSystemOf(配置)` 是纯函数，输入只取 `project.entity_types` 与 `egress.statement_types`（`bind` 校验用的同一份实体表与枚举），同一配置得逐字节相同的提示词，不依赖对象键插入顺序；提示词只含结构规格与配置里的类型名 / 属性名 / 键模式，**不含任何语料内容**。内容：只返回 JSON 对象、无代码围栏；每条候选的必填字段 `quote`（块文本逐字摘录）、`statement_type`、`entity_type`、`entity_key`、`attribute`、`value`、`statement` **全部是字符串**；`statement_type` 只能取配置枚举（提示词给出每个值一句英文释义）；`entity_type` 与 `attribute` 只能取配置实体表列出的组合（逐个列出）；`entity_key` 须满足该类型的键模式；可选字段 `scope`、`effective_claimed`（布尔）、`effective_date`（YYYY-MM-DD）、`supersedes` 不知道就**省略，不写 null**；markdown / text 块不给 `field`，只有 json / csv 记录块才给并说明形状；每块最多 `candidates_per_chunk_max` 条；不声明路径 / 哈希 / 字节范围；无可抽取返回 `{"candidates":[]}`。
- **版本**：`EXTRACT_PROMPT_VERSION` 升为 `kw-extract-2`。运行计划里的估算数值、缓存键、来源模板指纹因此改变，旧的预算确认与旧缓存条目随之失效（预期行为）。
- (现行提示词版本为 `kw-extract-3`,见 §23。)
- **同源**：估算（§7.7）、真实抽取请求、来源标签的受控模板（§19.16）、缓存键（16.5 的 `system_sha256`）全部使用**同一个生成函数的输出**；估算里每次抽取调用的 `system` 与真实请求的 `system` 逐字节相同（有用例）。
- **枚举口径**：提示词列出配置枚举（`egress.statement_types`）；解析层校验的是已发布的 5 值全集，配置子集由 `bind` 的 `statement_type_not_allowed` 拒绝（候选缓存只存解析通过者，读回后仍过 `bind`）。
- **解析（信任边界，fail-closed 不放宽）**：必填字段任一非字符串、`statement_type` 不在枚举、可选字段值非 `null` 且类型错（含 `field` 给字符串、`supersedes` 缺字段或错型）→ 整块 `protocol_error`，好候选不被部分接收。**唯一放宽**：可选字段（`scope`、`effective_claimed`、`effective_date`、`supersedes`、`field` 以及 `supersedes.field`）值为 `null` 时**视同缺省**；放宽不及于任何必填字段。`field` 与 `supersedes.field` 里的 `record_index`、`column` 必须是非负安全整数(提示词写 `<non-negative integer>`,与解析口径一致),负数、小数一律整块拒(定位是否存在于该块仍由 `bind` 核对)。`entity_key` 的键模式匹配的是模型给出的原始键,通过后才按 `key.normalize` 规范化,提示词按此描述。`statement_type` 越界仍在解析层拒。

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

语义丢弃另按原因与字段名计数,见 §23。

(指向:清单里为 `stated` 的来源另有护栏、三个新键与提示 `StatedHold`,`hedged` 的判定也不同,见 §24 第 9 至 13 条。)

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

**网关可能不执行 `max_output_tokens`（登记，不改预算算法）**：实测有网关对超出 `max_output_tokens` 的输出照常返回 completed。此时单次结算的实际用量可超出预留（按 §7.3 记 overrun，按实际计），因此估算里的输出上界在该情形下**不是硬上界**；本节与 §7.3 的算法不变。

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

（指向：`stated` 来源的记录对解除条件 (a)、(b) 的效力，见 §24 第 19 条。）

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

（指向：含 `stated` 来源时 P0 改为合成最弱，见 §24 第 17 条；`sta(g)` 见 §24 第 18 条。）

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

（指向：`kw-merge-2` 对 R5–R9 与 `shadow(g)` 的增补，以及新原因 `current_stated`，见 §24 第 18 条。）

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

（指向：PM5、PM14 只描述 `explicit(g)` 的现行行；含陈述的性质见 §24 第 18、19 条。）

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

（指向：新增原因 `current_stated` 的显示，见 §24 第 20 条。）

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

> **冻结后订正(2026-12-23,KW7)**:交互式逐项提问不在 KW7 做(放行线不要求),靠 `kw setup gateway` 的旗标与成员模板补齐,见 §21.0、§21.7;要做另立块。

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

（指向：`--rebuild` 的现行口径取自清单，漂移计数 `currency_drift`，见 §24 第 4 条。）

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
| 关掉快照闸                                  | M-SNAP-VERIFY、M-SNAP-EXTRA、M-SNAP-SEAL、M-SNAP-SEAL-ROOT-AFTER-RENAME、M-SNAP-READONCE                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `snapshot/verifySnapshot`、`snapshot/seal`、`snapshot/readOnce`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | T2.1–T2.5、`test/source/snapshot-realfs.test.ts`（仅 macOS 能红）                                              |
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

（指向：`Merger` 另有 `resolve`，`MergeInput` 另有 `holds` 与 `eligibility`，见 §24 第 17、18 条。）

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

**订正（2026-12-22，owner 定）**：HTTP 适配器与 `wireInputUpperBound` 共用的 `envelopeBound` 另加服务端余量 `PROVIDER_OVERHEAD_TOKENS` = **4096**（公式里的文本按 JSON 字节计，另加最长模型名）。它是经验余量，**不是严格上界**：一次真跑中网关对 1101 字节的请求计了 3813 个输入 token，内容算不出这部分。预算闸与 `overrun` 判定不变；估算与计划摘要随之改变，须重做预算确认。本订正同样适用于 §16.11「16.4 输入上界的实现口径」与估算闸实现订正「上界不经适配器」一条：两处公式末尾都另加 `PROVIDER_OVERHEAD_TOKENS`。`kw init` 生成的非 fixture 配置 `call_max_tokens` 缺省由 8192 改为 12288，保持加余量前单笔可容纳的内容量。

### 16.5 抽取缓存（落点 S2.4）

- 位置 `D/cache/extract/<key 前两位>/<key>.json`（受 PathGuard 约束，权限 0600，写入 = 临时文件 + 重命名）。
- **键** = `sha256(canonicalJson({kind:'extract', chunk_text_sha256, chunker_version, prompt_version, contract_version, adapter, model, temperature, max_output_tokens, destination_sha256, system_sha256}))`（`system_sha256` 为 KW5 ext2 新增：抽取系统提示词全文的 sha256，换实体表 / 枚举使旧条目失效），其中 **`destination_sha256 = sha256(normalizeEndpoint(解析出的 endpoint))`**（origin + base_path 的哈希；KW2 裁定 7：换网关或换路径即失效，保守）。**不含**账号 / 凭据。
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
- **键的实现口径**：`extractCacheKey` 只取 16.5 列出的十项（含 ext2 新增的 `system_sha256`；块文本 sha256、`chunker_version`、`prompt_version`、`contract_version`、`adapter`、模型名、`temperature`、`max_output_tokens`、`destination_sha256`），逐项显式取值，多传字段（账号 / 凭据 / 端点原文）不进键。`chunker_version` 与 `contract_version` 取自 `util/versions.ts` 的常量（`contract_version` 在 S2.8 切到 2 时旧键自然失效）。键不含 `file` / `format` / 块 id（块 id 含快照号，每次快照都变）；因此命中候选里的 `field`（记录序号 / 指针）与引文**必须**由下游按当前块重绑，错位 → `bindEvidence` 拒绝（测试 C5.3 钉住）。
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
- （`deviation_report` 的取值见 §19.26-dp 的订正。）

### 16.16 `kw_contract` 升到 2 的兼容策略（S2.8；只增，不改 16.1–16.15 与 §3.5 / §10.2 的原文）

- 版本常量单一来源 `src/util/versions.ts`：`CONTRACT_VERSION = 2`（新写）、`READ_CONTRACT_VERSIONS = [1, 2]`（读侧）、`CONFIG_VERSION = 2`（配置）。上文 §3.5 / §10.2 等处示例里的 `"kw_contract": 1` 是 v1 的历史写法，读侧继续接受；新写一律为 2。
- 新写：`MANIFEST.json`（`buildManifest`）与 `RELEASE.json`（Renderer）的 `kw_contract` 为 2；清单摘要与 `release_sha256` 照常覆盖该字段，因此 v1 / v2 文档摘要不同，已发布的 v1 物不被改写。
- 读：快照清单与 `RELEASE.json` 的 `kw_contract` 只认数字 1 与 2（严格判定 `isReadableContractVersion`：0 / 3 / 字符串 "2" / 2.5 / null / 缺失 / 数组 / NaN 均拒）。快照 → `E_SNAPSHOT_MISMATCH{reason: manifest_shape}`；`RELEASE.json` → `E_RELEASE_TAMPERED{reason: release_json_kw_contract}`。读出值保持原样（不升级改写）；v1 与 v2 同内容读入后除 `kw_contract` 外逐字段相等。以 v1 为 current / previous 的下一次构建照常发布，新发布物写 2。
- 配置：`kw.yaml` 的 `version` 只接受 2；为 1 → `E_CONFIG{path: version, reason: unsupported_v1_migrate_set_version_2}`（迁移 = 把 `version: 1` 改为 `version: 2`，其余字段无变化）；其余值 → `E_CONFIG{reason: must_be_2}`；缺失 → `E_CONFIG{reason: required}`。`kw init` 骨架写 `version: 2`。
- 缓存键含 `contract_version`：升到 2 后旧（v1）抽取缓存条目自然失效（重新抽取一次，不是错误）。
- 锚点：M-CONTRACT-READ-SET（读集合）、M-CONTRACT-WRITE-2（`buildManifest` 新写版本）、M-CONTRACT-CONFIG-ONLY-2（配置只接受 2）。见证：`test/contract/versions.test.ts`、`test/net/build-e2e.test.ts`（C7.3）。

（指向：快照清单的读取集合与 `RELEASE.json` 分开，清单另可读 4，见 §24 第 2 条。）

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

（指向：另有只读可选成员 `snapshot_id`，见 §25 第 3 条。）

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

> 指向:口径 v2 见 §22(只增;本节对按 v1 冻结的锁照旧有效)。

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

（指向：`acceptance_record` 新增可选键 `sources_currency_sha256`，见 §24 第 5 条。）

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

> 指向:按口径 v2 冻结的锁,分项与门槛以 §22 为准。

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
- **订正登记**:上一条「运行地点与密钥送达」的「待 owner 定」已由 owner 点名方案 B 并落实,订正见 §19.26-wa3(原文保留,只增不改)。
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

### 19.16 S5.3b-1 实现细则:`corpus: real` 下的 `kw build --estimate`(只增;§0–§19.15 的含义不变,下列为落细)

1. **范围**:`kw build --estimate` 对带 `egress.real_corpus` 块的 real 配置不再恒拒 `cli_not_wired`,改走窄入口 `cli/real-estimate.ts`。**不读 key / 端点 / 授权、验收、预算三个 pin,不构造传输或适配器,不发网络请求,不落盘**(stdout 只一次输出;`D/eval/estimate-<kind>-<run>.json` 属 S5.2b,本块输出**不是** G9 所需的落盘估算报告,不得当作预算确认的输入)。`status` / `mcp` / `eval-judge` 等其余 real 入口保持恒拒;`--estimate --rebuild` 仍拒 `rebuild`。已发布 schema 与账本行不变。
2. **能力面**:入口只收 `EstimateEnv`(精确五键 `fs` / `clock` / `uid` / `toolRepoRoot` / `lockPin`;多一个或少一个 -> `E_INTERNAL{estimate_env}`,在任何读取之前)。`fs` 是 `ReadOnlyFs`(`fs/read-only.ts`:七个读方法,`open` 只收 `read` 模式);需要完整 `FsPort` 签名处用 `fsPortOfReadOnly` 垫片,写类方法与非 `read` 的 `open` 一律抛 `E_REAL_CORPUS_GATE{read_only}`,底层零调用。传输 / 适配器的运行时依赖由传递闭包测试禁止(`import type` 擦除后计)。
3. **环境读取**:`runRealEstimate` 先核变量名(读任何变量之前):端点 / 密钥变量名不得同名、不得占用 `KW_REAL_PIN_*` 或 `KW_CONFIG` -> `E_CONFIG{reason:aliases_key}`;之后**只读 `KW_REAL_PIN_LOCK`**(`readLockPinOnly`:对环境对象只一次属性读取,不枚举,不做未知名拼写检查)。没有 `--config` 时 `readConfig` 另读 `KW_CONFIG`(**引导例外**:配置路径必须先于配置内容确定,故它先于别名检查被读取;其值只用作配置路径;若配置随后把密钥 / 端点变量声明成 `KW_CONFIG`,仍拒 `aliases_key` 且不再读 pin,测试钉住「只读过这一个名字」)。端点 / 密钥变量名只是配置里的字符串,**从不被读取**。
4. **估算闸 `assertRealEstimateGate`**:入口快照(配置深拷贝并深冻结)-> `scope == public_only` 与适配器(`gateway` / `claude-api`)两项纯配置检查 -> `verifyRealCorpus`(G2–G5、G3 realpath、G7)-> G8 位置检查,**只对它读到的两个文件**(配置路径只查位置,不声称其字节来源;语料锁在通过复核的 fd 上再读一次,摘要仍等于带外摘要)。**不含** grant / 验收 / G6 审批 / 质量报告 / G9 / 凭据 / 端点。签发品牌 `RealEstimatePass`(只含已验证语料、配置快照、扫描策略)。
5. **同一份字节**:`cli/real-estimate-reader.ts` 的 `sealedReaderFromVerified` 只收 `RealEstimatePass`,文件系统为 `createSealedFs` 覆盖层,源列表在入口固定,冻结结果与锁精确相等(否则 `snapshot_mismatch`),`dryRun` 恒真;与 `real-build.ts` 的 `sealedSourceReaderOf` 并列,旧函数不改。
6. **上界不经适配器**:`adapters/wire-bound.ts` 的 `wireInputUpperBound(wire_version, models, req)` 是纯函数,公式与 `createHttpModelAdapter` 的 `inputUpperBound` 一致(共用 `WIRE_OVERHEAD_BYTES`,等价性与「不低于各编解码实际请求体字节」由测试钉住);未知 `wire_version` -> `E_CONFIG`。编解码选择器自 `registry.ts` 拆到叶子模块 `adapters/codecs.ts`(`registry.ts` 转口同名导出,调用方不变)。`estimateBuild` 增两个可选入参:`curate`(缺省 true;real 传 false,`curate_tokens` 恒 0,§19.12 ①)与 `charged`(缺省沿用宽松读取)。
7. **输出**:键集恰为 `estimate` / `extract_tokens` / `verify_tokens` / `curate_tokens` / `chunks` / `over` / `estimate_scope`(`build`)/ `endpoint_facts`(四项恒 `unconfirmed`,无聚合字段)/ `public_exception_note` / `note`(`not_a_budget_confirmation`,它不修正数字)。不输出路径、文件名、命中内容;stderr、错误 detail 同口径。上限超出 -> 退出码 4,输出仍打印。
8. **严格账本读取**(`over.daily`):`data_dir/ledger/usage.jsonl` 先经 `PathGuard.resolveTarget` 判父链可信(链接须指向其父目录之内,否则 `E_LEDGER_CORRUPT{ledger_path}`),叶子字面 `lstat` 必须是常规文件(链接 / FIFO / 目录 -> `ledger_unreadable`),读完再解析一次,前后目标不同 -> `ledger_changed`;**只有「父链可信 + 叶子 ENOENT + 前后一致」才算 0**;半行 -> `torn_tail`,重放失败 -> `ledger_content`;已见到常规文件而读取得到「不存在」-> `ledger_changed`(不当作空账本);叶子不存在时最深已存在祖先必须是目录(生产 fs 把 `ENOTDIR` 与 `ENOENT` 同报为「不存在」,故不能只信叶子 `lstat`)、其它 `lstat` 错误 -> `E_LEDGER_CORRUPT{ledger_unreadable}`;受控记录路径(授权 / 验收 / 预算 / 质量报告,另含语料锁与配置文件路径)与账本叶子相同或经父目录别名相同 -> `ledger_path`,在打开账本之前(估算永不读取受控记录;只解析它们的父目录,硬链接别名不在此检出)。任一情形整次估算失败(退出码 4),不打印 `over`。detail 只含枚举 reason。不取锁、不创建文件。
9. **既有测试的改变**(版本含义变了,不是削弱):`test/cli/real-corpus-deny.test.ts` 的 `build --estimate` 行自「恒拒 cli_not_wired」表中移出,另增「无带外锁摘要 -> `pins`」用例;其余命令行不变。
10. **锚点**(变异表由验收方出):M-S53B-EST-WIRE-BOUND、M-S53B-EST-READONLY-FS、M-S53B-EST-LOCKPIN-ONLY、M-S53B-EST-NO-CURATE、M-S53B-EST-G1-CHECKS、M-S53B-EST-SCAN-GATE、M-S53B-EST-LOCATION、M-S53B-EST-SEALED-BYTES、M-S53B-EST-SRC-PINNED、M-S53B-EST-SNAP-EXACT、M-S53B-EST-ENV-KEYS、M-S53B-EST-LEDGER-LEAF、M-S53B-EST-LEDGER-CHG、M-S53B-EST-LEDGER-ROLE、M-S53B-EST-LEDGER-DIR、M-S53B-EST-ROLE-CLASH、M-S53B-EST-NAME-CLASH。
11. **已知限制**:(a) 账本的路径可信性检查(前后两次 `resolveTarget` 相等)不把 fd 绑定到被检查的目标:有写权限的本地攻击者在两次检查之间「换走再换回」父目录链不被检出——本入口不是针对恶意本地用户的沙箱(见 `DEFENSE_SCOPE`),账本只估「今日已计」且字节须通过规范哈希链重放,不当作安全边界;(b0) 受控记录路径不得落在导出目录(语料锁所在目录:锁、锁摘要副本、语料根)之内,先于任何读取拒 `control_in_root{part:<角色>}`;受控记录是指向账本的符号链接时,估算读取的是账本路径本身、从不按受控记录路径打开或探测它,故不另设元数据探测(与零探测口径一致);(b) 配置文件 / 语料锁 / 导出目录文件的硬链接别名不识别(沿用 §19.14 第 20 条:配置不是信任根,锁与导出文件按摘要读取,硬链接不改字节则无害);NFC 规范化别名与大小写别名走 G3 的同一折叠函数,测试只用大小写别名;受控记录与语料根的碰撞只比字面路径(估算不碰这些文件);别名与硬链接由完整闸的 G8 处理;(c) 估算输出不是预算确认,也不是 G9 的落盘估算报告。

#### 19.16 续:S5.3b-2「G11 前半」发送端口的来源标签(只增;下列只写 -2 一块;§19.5「同一账本」的列明订正随 -3 落笔,本块不涉及)

12. **范围声明(不得读作 G11 完成)**:本块让 extract / verify 两个**已合入**的发送面在**真路径**上必带来源标签,并在预留之前校验。**只证明**:真路径的 `system` / `user` 每个字节都落在一个固定槽位里,槽位的标签由本进程内某个 `Provenance` 实例签发、字节摘要重算相符、归属于同一授权链与本次尝试。**不证明**:(a) 块文本取自锁内文件的哪几个字节——块记录绑定的是「锁内文件 + 与锁相等的 `file_sha256` + 块文本摘要」,签发点在抽取阶段入口而不是切块器(把签发点前移到切块器、让 `approved_corpus_chunk` 绑到文件字节区间,留给后续块);(b) `frozen_question` 与 `answer` 用途——类型与分表占位已定义,**没有任何签发入口、没有槽位表**,`answer` 载荷一律拒(接线在 -3);(c) 来源证据的持久化(见第 16 条)。因此本块只能宣称「G11 前半(extract / verify / controlled_template)完成」;`frozen_question` / `answer`、持久化来源证据、S5.2b / S5.2c / S5.5 / S5.4 / S5.6 均未做。H1–H6 不变:不读 key、不构造真传输、不发网络请求;real 的真发送恒停 `denyAllBudgetPort`(`port_not_wired`)。
13. **A 项:类别口径单一化**:语料锁 / `OwnerGrant` / `kw corpus-export --category` 与配置 `sources[].category` 共用 `util/category.ts` 的 `CATEGORY_RE = ^[a-z][a-z0-9_]{0,31}$`(此前锁侧是 `^[a-z0-9][a-z0-9-]{0,63}$`,允许连字符与数字开头,与配置不一致)。**收紧**:含连字符 / 大写 / 数字开头 / 空 / 超 32 字符 / 末尾换行的类别在锁入口与授权记录里都拒(`lock_input` / `grant_shape`)。仓库内没有已发布的真锁文件;既有测试夹具里的类别串 `public-docs` / `other-cat` 是合成值,随口径改为 `public_docs` / `other_cat`(夹具值的订正,不是削弱断言)。
14. **两类对象,不可混同**:`SourceRecord`(生成记录,由产出制品的阶段在产出时签发:抽取阶段签发块记录与候选记录;内容寻址)与 `SourceTag`(单次发送标签,绑 `purpose + call_id + attempt + 管线为本次尝试新建的令牌 + 槽位 + 区间字节摘要`;令牌使**同号**的两次独立装配也互不通用;**每次尝试由生成记录重新签发**,旧标签 / 他次尝试的标签一律拒;消费方不得补签)。二者是不透明品牌类型,**只有 `model/provenance.ts` 的 `createProvenance` 实例能签发**,登记在实例私有的 `WeakMap`:对象字面量、`Object.create(真标签)`、序列化往返副本、另一个实例(含「重启后」登记清空的同授权新实例)签发的对象全部不被承认。`WeakMap` 登记只证明「本实例签过」,不证明「本次发送获准」,后者由第 15 条的校验承担。`createProvenance` 只在组合根 `cli/real-build.ts` 的 `provenanceOf(pass, 配置视图)` 被引用(依赖闸钉住),其上下文 = 通过物的 `grant_sha256` + 已验证语料的锁摘要 + 锁内文件集合;模板:判定侧取源码常量 `JUDGE_SYSTEM`,抽取侧**在 `provenanceOf` 内部**由入参配置视图(`ExtractPromptCfg`)经 `extractSystemOf` 生成(KW5 ext2 注记:入参是配置视图而不是任意文本,调用方不能传入别的模板串;依赖闸钉住)。`model/provenance.ts` 只 import `ports/` 与纯函数 `util/hash`、`util/display-esc`。
15. **槽位表与逐字节校验**(`ProvenanceGate.verify`,拒绝先于出站扫描、先于审批预检、先于预留):`extract` = `system`(`controlled_template`:`extractSystemOf(配置)` 的输出,KW5 ext2 起按配置生成,取代常量 `EXTRACT_SYSTEM`)+ `head` + `body`(均 `approved_corpus_chunk`,同一块记录;`head` 由记录的 `chunk_id / file / format` 重新渲染,`body` = 块文本);`verify` = `system`(`JUDGE_SYSTEM`)+ 四个骨架片段(`controlled_template`,即 `canonicalJson(判定请求)` 的固定骨架)+ `chunk`(`approved_corpus_chunk`)+ `fields` / `quote`(`derived_from`,须同属**同一个**候选记录,且该记录追溯到本载荷 `chunk` 槽的同一块记录,引文是块的子串:原样子串,或(仅 json / csv 块)按切块器的规范呈现转义 `escDisplay`(反斜线 / CR / LF;与切块器共用 `util/display-esc.ts`)后的子串,markdown / text 只接受原样子串,其余形态 fail-closed 拒)。校验按序:载荷精确键集 -> 用途在分表内(`answer` / `curate` / 其它一律拒)-> 槽位名、顺序、数量、目标(`system` / `user`)与分表一致,**区间首尾相接、恰好铺满**(不留未标注字节、不重叠、不缺位)-> 每个标签是本实例签发、不重复使用、类别在该槽允许集内、用途 / 槽位 / `call_id` / `attempt` / 尝试令牌与本次载荷一致 -> **重算每个区间的 sha256** 与标签绑定摘要比 -> 模板槽字节必须等于受控模板文本(类型上没有调用方数据入口)-> 块 / 候选记录链与 `file` 仍在锁内 -> 豁免区间核对。任一不过 = `denied{layer:'provenance'}`。**发送字节不变**:装配结果与既有 `extractUser(chunk)` / `judgeUser(req)` 逐字节相同,装配时与 `canonicalJson(req)` 比对,不符 -> 拒。
16. **单份冻结载荷与路径熵豁免**:`ModelPipeline` 每次尝试**一次**生成深冻结的 `FinalPayload{purpose, system, user, max_output_tokens, call_id, attempt, destination, adapter, protocol, model, tags[], exempt[]}`;来源校验、出站扫描、预留估算(`reservationOf`)、审批预检、授权凭证用途与适配器入参都从它取字段;入口对请求只取一次快照(带来源请求的自有键必须恰为 `purpose / max_output_tokens / call_id / send` 四个、全是数据属性(getter 不执行、symbol 键与不可枚举键算多余)、标量合法,**否则拒而不抛**,类型上没有 `system` / `user` / `paths`);发送规格及其数据在入口经 `ProvenanceGate.capture` **固定一次**(判定请求先做运行时形状校验——自有数据属性恰为 `chunk_text / fields / quote`、`fields` 的键属已发布字段名且值全是字符串,畸形一律拒——再深拷贝并深冻结,记录引用不变),重试只换尝试令牌、重新签发标签,不再读调用方的原对象。重试重新装配、重新校验、重新扫描。**目的地**仍在预留之后、发送之前现取一次用于授权(§19.15 / KW1h Q7 不变);载荷里的 `destination` 是预检时点的快照。**豁免**只由装配器在生成 `file: <锁内路径>` 头行时记录其 `[start, end)`,`system` 无豁免;扫描按区间替换占位后再整串扫,区间外的同串(正文、拼接边界)照常命中;校验要求恰一个区间且恰是头槽里该行,真路径不再接受调用方的 `paths`(fake / 夹具路径保持旧接受方式,行为不变)。**是否强制标签由装配处是否给管线注入 `provenance` 决定,不由请求形状决定**:注入了而收到裸 `system` / `user` 请求 -> 拒;未注入而收到带来源请求 -> 拒(装配错位 fail-closed);夹具 / fake 路径未注入,行为与既有一致(`wireFacts` 只往载荷快照里记 `protocol` / `model`,不影响发送字节)。
17. **`DenyLayer` 增 `provenance`(内部类型,不落账)**:先例 = `outbound_scan`(§19.15 第 8 条)。拒绝发生在预留之前:零预留、零账本行、零请求;账本 deny 行的层枚举与 `ledger-row` **不变**,已发布 schema 与账本行不改。对外不新增形态:`extract` 阶段 = 该块失败(`ExtractResult.cause` 增 `provenance`,计入既有失败阈值、不记入 `stats.denied`、不触发 `denied_in_extract` 停机);`verify` / `curate` 阶段与审批 / 出站扫描拒绝同口径**否决发布**:`E_BUDGET_VETO{provenance_in_<阶段>}`。
18. **生成记录的产出方与缓存**:抽取阶段(`createModelCandidateSource`,真路径才给 `provenance`)为每个块签发块记录(文件不在锁内 / `file_sha256` 与锁不符 -> 该块失败 `provenance`,零请求)、为每个候选签发候选记录(引文不是块子串 -> 无记录,后续 verify 即拒);判定器(`createModelSupportJudge`,真路径才给)按 `(块文本摘要, 引文)` 取回记录(`JudgeRequest` 是已发布的端口类型,不携带块身份;文本字节相同的两个块等价,发送字节相同),取不到 -> **不构造请求**,记 `provenance` 拒绝。判定请求在 `verifySend` 入口**先做运行时形状校验再取值**(不执行 getter、异常代理不抛、`__proto__` 之类自有键算多余),查记录与派生 `call_id` 只读这份已校验的深冻结数据;管线入口 `capture` 再独立校验并快照一次,装配与发送只读管线自己的快照。块记录按 `(chunk_id, file, file_sha256, format, span, 文本摘要)` 幂等,候选记录登记在**这个块**名下。**缓存键与条目格式不改(本条写于 G11 当时;KW5 ext2 起键新增 `system_sha256`,见 §16.5 与 §4.7)**:真路径给缓存抽取器一个 `hitHasProvenance` 钩子,命中的候选里任一条不是**这个块自己**在产出时登记过的**完整候选**(规范 JSON 摘要;只引文相同、其余字段不同不算)(旧条目 / 重启后;同文本的别的块有记录不算;**空候选清单没有产出证据,同样不命中**)= **视同未命中、重新抽取**,计入 `misses`,不降级放行、不补签。
19. **未做项(命名,首个真请求前置,不由本块声称)**:**持久化来源证据**——缓存条目 / release 清单携带生成记录摘要,使重启后、旧 release 内容仍可追溯;在此之前真路径下缓存命中等于 miss、旧 release 页面内容不可发送(release 页面的摘要核对只证明「读到的是该 release 固定的字节」,**不当作来源证据**)。另:切块器端签发块记录(第 12 条 a)、`fields` 槽内容与候选的逐字段追溯(现绑定的是候选的块与引文,`fields` 的字节由载荷槽摘要固定,字段值本身是代码由候选派生的)、`frozen_question` 签发入口与 `answer` 槽位表(-3)。
    19b. **组合根的限制**:`wirePipeline` 的 `real` 对象里 `provenance` 是**必填键**(`Provenance | null`):漏传 = 编译失败,不会静默退回裸请求 + 出站扫描;`null` 只给专测扫描器的夹具装配,生产唯一入口 `cmdBuild` 在 `pass !== undefined` 时恒传 `provenanceOf(pass, extractPromptCfgOf(cfg))`(KW5 ext2 起带配置视图;测试钉住该调用,且组合根不得自行 `extractSystemOf` 后传入)。另:载荷快照里的 `protocol` / `model` 在装配时固定一次,但取自配置对象而不是适配器装配所用的通过物身份,二者此刻不驱动发送,统一来源留后续块。
20. **既有断言的变化**:无断言被削弱或改写。`test/helpers/model-env.ts` 只增可选项(`provenance`、`callTagged`),缺省行为不变;类别夹具值见第 13 条。**fake / 夹具路径行为不变**:既有 `outbound-scan` / `model` / `late-*` 等套件原样。
21. **锚点**(变异表由验收方出;12 条,另有 3 条由实现派生):M-S53B-TAG-UNFORGEABLE、M-S53B-TAG-BYTE-BIND、M-S53B-TAG-UNKNOWN-DENY、M-S53B-TAG-PURPOSE-TABLE、M-S53B-TAG-DERIVED-CHAIN、M-S53B-TAG-QUOTE-SUBSTRING、M-S53B-TAG-BEFORE-SCAN、M-S53B-TAG-TEMPLATE-NO-DATA、M-S53B-TAG-REAL-REQUIRED、M-S53B-TAG-CONTEXT-BOUND、M-S53B-PAYLOAD-SINGLE、M-S53B-TAG-NO-BACKFILL;派生:M-S53B-EXEMPT-RANGE-ONLY、M-S53B-PROVENANCE-VETO、M-S53B-TAG-ATTEMPT-TOKEN。

#### 19.16 续二:S5.3b-3a「答题账本 + 评测估算草案 + 上一块遗留」(只增;§19.5「同一账本」有下列第 23 条列明的语义订正,其余 §0–§19.15 与上文含义不变)

22. **范围声明(不得读作答题臂 / `kw eval` 完成)**:本块(3a)只落:答题账本模式 `kw_answer_ledger:1` 与它的重放 / 盖章 / 文件防线、答题额度闸(与主账本合并核算)、同模型证明的取证函数、评测估算草案纯函数、可选配置键 `model.models.answer`,以及 S5.3b-2 的遗留加固。**不在本块**(留 3b,本块不得提前):两臂 `eval/arms-model.ts`、动作解析器与工具集、`answer-prompt.ts`、`kw eval` CLI、`frozen_question` 签发入口与 `answer` 槽位表、`ModelPurpose` / 管线对 `answer` 用途的接线。本块产出的闸 / 账本**没有任何生产调用点**(CLI、组合根都未接入),real 路径仍恒停在 `denyAllBudgetPort`(`port_not_wired`);H1–H6 不变:不读 key、不真调模型、不发网络请求。**G11 仍只能写「前半(extract / verify / controlled_template)完成」**;`frozen_question` / `answer` 的接线、持久化来源证据、S5.2b / S5.2c / S5.5 / S5.4 / S5.6 均未做。
23. **§19.5 的列明订正(语义澄清,不宣称毫无变化)**:「答题调用的预算计入同一账本与 `eval_max_tokens`」改为——答题调用记在**独立的答题账本**(桶 `eval_answer`),其额度与主账本**合并核算**:`daily_max_tokens` 的已计额 = 主账本当日 + 答题账本当日 + 本笔;`eval_max_tokens` 是**单次评测运行(`run_id`)**在答题账本里的已计额上限;单笔预留受 `call_max_tokens`。「同模型证明取自账本行」改为取自**答题账本行**(主账本行没有 adapter / model / wire_version / endpoint 字段,已发布的行不加字段、`purposes` 封闭集合不加 `answer`,否则旧读取端重放即 `E_LEDGER_CORRUPT`)。**`eval_judge` 桶在本契约下恒空**:答题账本的预留行里 `bucket` 只允许 `eval_answer`,别的取值(含 `eval_judge`)重放即 `E_LEDGER_CORRUPT`;没有任何写入路径能产生它。
24. **答题账本模式 `kw_answer_ledger:1`**:独立文件 `D/eval/answer-ledger/<额度身份>.jsonl`(`额度身份 = sha256(plan_sha256 + "\n" + grant_sha256)`,64 位小写十六进制,§19.14 第 11 条口径;非十六进制 -> 构造即 `E_INTERNAL`,文件名不由调用方随意拼)。行类型 `a_open`(首行,键集 `{ver:'kw_answer_ledger:1', quota_id}`,`quota_id` 必须等于文件主名)/ `a_reserve`(`run_id, arm∈{wiki,control}, call_id, attempt, bucket, ident_sha256, tokens, input_upper, output_cap, day, deadline`)/ `a_settle`(`run_id, call_id, attempt, charged, reason, actual?`,规则同主账本 §7.3)/ `a_deny`(`run_id, arm, layer∈{call,run,daily}`)。每行键集严格(多一个 / 少一个 / 类型错 -> `E_LEDGER_CORRUPT{reason: row_<行类型>_<字段>}`);链 / 盖章复用 `ledger-core`(`ZERO_HASH`、`verifyLink`、`hashOfLine`)与规范 JSON;撕裂尾部修复语义同主账本。**两种账本互不相容**:主账本读取端遇 `a_*` 行、答题读取端遇主账本行,都按「未知行类型」拒,所以不得写进同一文件。`ident_sha256 = sha256(canonicalJson({adapter, endpoint_origin_sha256, model, wire_version}))`(四键精确、`endpoint_origin_sha256` 为 64 位十六进制,否则 `E_INTERNAL`),**由额度闸在装配处持有并逐行写入**,取自已签发的授权与已钉死的端点,**请求里没有这个字段**(夹带的同名字段被忽略);同一份答题账本里出现与闸不同的身份 -> `E_LEDGER_CONFLICT{ident_mismatch}`,不追加。
25. **文件防线(§3.1「答题账本文件」行)**:目录经 `prepareAnswerLedgerDir`:绝对规范路径(`path_not_canonical`)-> `PathGuard.checkOutput`(符号链接祖先指向树外 / 悬空 -> `E_PATH_SYMLINK`;工具仓库内 / git 树内 -> 拒)-> 与每个语料根按字面、realpath 化、大小写 + NFC 折叠三种口径各比一次,重叠 -> `E_PATH_OVERLAP{what:answer_ledger}`(答题账本是写路径,不得落进语料根,语料根的别名也不能成为写入口)-> 位置全部通过后才 `createPrivateDir`(0700)。文件级:首次写入走 `create_excl`(0600,先写 `a_open`),此后 `append`;**每次追加 / 截断前**对已存在的叶子:非普通文件(符号链接 / FIFO / 目录)-> `E_PATH_LEAF`,`nlink` 大于 1 或底层不报 `nlink` -> `E_REAL_CORPUS_GATE{output_hardlink}`(与封存层同口径,保守拒绝);**读取**遇非普通文件 / 身份反复变化 / 过大 -> `E_LEDGER_CORRUPT{ledger_<原因>}`,**绝不当作空账本**(空账本等于额度充足)。`checkLeaf`(`PathGuard.checkLeaf`)在每次写入前调用。**残余限制**:叶子的 `lstat` 与随后 `open` 之间没有 fd 绑定(与主账本同一限制);硬链接别名靠 `nlink` 保守拒绝,不识别「`nlink = 1` 但内容被换」之类本地攻击;本入口不是针对恶意本地用户的沙箱。
26. **答题额度闸 `createAnswerGate`**:`reserve` = **先取主账本锁(外层,只读重放,从不向主账本追加业务行,主账本文件不存在时也不创建;文件版主账本进锁时的撕裂尾部修复照旧)、再取答题账本锁(内层)**,两锁都持有后才读时钟与两本合计、判定、向答题账本追加预留行;`usage` 同样按「主 -> 答」取两把锁(要读两本一致的快照);只有 `settle` 单取答题账本锁(结算只改本账本里已有预留的计额);**持有答题账本锁的路径不得再取主账本锁**(会与 `reserve` 成环)。判定顺序与层:`call`(`n > call_max_tokens`)-> `run`(本 `run_id` 已计额 + n > `eval_max_tokens`)-> `daily`(主当日 + 答题当日 + n > `daily_max_tokens`),比较一律写成「合计是安全整数且不超上限才放行」(NaN / 溢出不放行);三层拒绝各落一行 `a_deny`,拒绝不占额度。已计额口径同主账本:已结算 = 结算额,未结算(含崩溃遗留)= 预留全额,没有回收。`day = max(本地日, 两本账本末次预留日)`,时钟回拨不重置额度。**崩溃恢复**:预留行 fsync 之后才可派发;重放同键 `reserve` 幂等(不追加行,内容须一致,否则 `E_LEDGER_CONFLICT{reserve_differs}`),返回的凭证:**同一进程(同一签发者)内**重复请求拿到同一张尚可用的一次性凭证(首次认领 `ok`,之后 `reused`);**重启 / 跨进程**重放拿到的是**已作废**的凭证(认领 -> `reused`,计数 `bypassCount` 仅进程内),不能再派发一次。`reserve` 在入口先对请求取标量快照、再校验这份快照(校验与使用读同一份值),之后的 `await` 期间调用方改动原对象不影响键、落账与返回;`settle` 退役凭证用**账本里的预留额**,不取调用方传入的 `res.tokens`。持久化:预留行 `write` 后 `fsync` 才返回;**每次写入**返回前都 `fsyncDir`(目录同步可连续失败,按行数判断会漏);账本目录的上两级(`eval`、`data_dir`)由 `prepareAnswerLedgerDir` 在返回前每次同步(首张凭证签发之前;`data_dir` 自身由 `kw init` 建立);同一事务内的并发追加按调用顺序逐条执行,回调结束后事务即关闭(再追加 -> `E_INTERNAL{answer_tx_closed}`,零写入),已接收的追加在放锁前落完;账本文件字节上限 16 MiB(读写两侧同值):读到超限 -> `E_LEDGER_CORRUPT{ledger_too_large}`(不当作空账本),写入侧在落盘前核大小(除结算行外的任何追加,含拒绝行,都要为每笔未结算预留留出结算行空间,预留还要含本笔),不产出读端必拒的账本;`checkLeaf` 为文件账本的**必填**依赖(缺省构造即 `E_INTERNAL`);结算先退役凭证、再落结算行;写入结果不确定(写 / fsync / 目录同步中途失败)后,同一事务不得继续追加(`E_INTERNAL{answer_tx_uncertain}`),须重新取锁重放;`run_id` / `call_id` 限 1..256 码元且不含 C0 控制字符、`|` 与孤立代理项(幂等键用 NUL 拼接、凭证签发器用 `|` 拼接,不收紧则不同调用元组会撞键),请求入口与行校验两侧同口径;全账本身份检查先于同键幂等查找。**残余(不声称已防)**:`settle` 只按调用键找预留,不验证传入凭证出自本闸;跨进程 / 重启后的结算者可以按较低实际用量释放另一存活进程里尚未认领的预留。答题账本没有并发准入,3b 的两臂在单进程内顺序执行,此残余在多进程并发写入口出现之前不触发,留 S5.2c / 并发准入一并处理;撕裂尾部由账本进锁时按「备份到 `.torn-*` 再截断」修复;读不到可信合计(主账本损坏 / 答题账本损坏)-> 上抛,锁忙 -> `denied{ledger}`(不落账,fail-closed)。**范围声明**:两个文件之间没有跨文件原子写;正确性来自「所有会消耗当日额度的写者在同一锁序(主 -> 答)下读两本合计再预留」,**本块只实现答题侧**。**主账本一侧的写者(`BudgetGate.reserve`)尚不读答题合计,那是 S5.2c 的接线**(须遵守同一锁序);在它落地之前,答题侧只保证「答题预留放行时两本合计不越过当日上限」,**账本证据与 `over.daily` 一律不得表述为「已实施的生产合并限额」**,build 侧读答题合计也留 S5.2c。答题账本不实施并发准入(`max_concurrency`):两臂在 3b 里顺序执行,`deadline` 只是占位。
27. **同模型证明 `proveSameModel`**(取证函数,3b 的报告调用它):输入 = 重放得到的答题账本状态 + 独立于账本的调用观测(每臂 `initiated` / `reserved` 笔数,由 3b 的调用点观测器记)+ 期望身份摘要。**四种失败分开报**,均为 `E_EVAL_ARMS{reason:'model', part}`:`no_calls`(某臂根本没有发起调用,程序错误)/ `coverage`(观测到的预留笔数与**本 run** 的账本行数对不上:缺行、多行、重复行都落这里,别的 run 的行不计入)/ `identity`(行合法但任一行的身份摘要不等于期望值);观测自身必须自洽:计数不是非负安全整数 -> `E_INTERNAL{answer_observation}`,预留笔数多于发起笔数 -> `coverage`;账本损坏(链断等)在重放时已是 `E_LEDGER_CORRUPT`。**缺证明不是通过**:有调用发起、但某臂没有任何预留行(例如首笔就在来源 / 扫描 / 预算前被拒,这本是合法的)-> 不抛,返回 `identity_proof:'absent'`,verdict **不得**据此判通过。期望身份摘要的来源(冻结锁与判定器快照推导值)与「报告字段 `identity_source: fake | real`」属 3b;fake 账本不得充当真实端点证明。
28. **`model.models.answer`(可选键,只增)与兼容审计**:配置键 `model.models.answer` 可选;校验为非空字符串(否则 `E_CONFIG{path:'model.models.answer', reason:'not_a_string'}`),对所有适配器按形状校验(评测的 fake / 回放路径也要用),读出值放在 `ValidatedConfig.model.answer_model`——**刻意不放进 `models`**:`models` 的三键形状被适配器 / 闸 / 判定器身份核对按整表使用(`Object.values`、整表比较),往里加键会改变既有路径的取值。`extract / verify / curate` 三键必填不变;缺省**不推断、不回退到 `verify`**:评测配置缺它 -> `requireAnswerModel` 抛 `E_CONFIG_HALF{missing:'model.models.answer'}`;`answer` 必须等于冻结锁的 `arms.model_id`,否则 `E_EVAL_ARMS{reason:'model', part:'lock'}`(`assertAnswerModelMatchesLock`)。**兼容审计(严格读取面逐项)**:① `model.models`:校验代码从不对它做未知键检查,故**旧读取端读含 `answer` 的新配置成功、只忽略它**(「未知键仍被容忍」由测试钉住;日后谁给 `models` 加未知键检查,即是破坏性改动,须先走契约);新读取端读旧配置:读出对象逐字段不变、不出现 `answer_model` 键(测试按键集断言);② `DenyLayer`:本块不新增,`provenance` 已于 S5.3b-2 定论为内部类型;③ 账本行 / `purposes` / op:不改(第 23 条);④ CLI 结构化输出键集与报告 JSON:本块不改(没有新命令、没有新输出);⑤ `kw_contract` / 配置 `version` / 缓存键:不改。**不能保证的方向**:旧读取端读到 `kw_answer_ledger:1` 文件会按未知行类型拒(设计如此,文件在独立目录)。
29. **评测估算草案 `estimateAnswerWiki` / `estimateAnswerControl`**(`eval/answer-estimate.ts`,纯函数,零 IO:不构造适配器、不读环境变量与文件、不落盘):**只是估算草案**(输出恒带 `status:'draft'`),**不是预算确认的输入,不接 G9**,落盘估算报告与 `eval_plan` 摘要属 S5.2b / S5.2c。轮数 = `max_tool_calls + 1`(`max_tool_calls = 0` 即单轮),**一律取自入参**(冻结锁的 `arms.budget` 与配置),源码里没有写死的轮数——单轮还是多轮由 owner 在 S5.6 前定。第 k 轮输入上界 = 注入的上界端口 `bound({system, user:''})`(装配处给 `(r) => wireInputUpperBound(wire_version, models, r)`;`eval/` 不得 import 适配器,依赖闸钉住)+ 6 × 第 k 轮用户部分字符数(JSON 里一个 UTF-16 码元最坏占 6 字节),用户部分 = `fixed_user_chars + question_max_chars + (k-1) × (output_max_bytes + per_round_framing_chars) + (k ≥ 2 ? max_read_chars : 0)`(`max_read_chars` 不涵盖历史里的模型输出 / 动作 JSON / 错误文案 / 块头与分隔符,故另有 `output_max_bytes`、`per_round_framing_chars` 两个由 3b 常量给出的入参,本函数不猜);总额 = 题数 × 每轮尝试数(`retry_max_attempts`,每次尝试各一笔预留)× Σ_k(输入_k + 输出 cap)。BigInt 精确计算,越过安全整数 -> `E_CONFIG{path:'eval.estimate', reason:'overflow'}`;非计数入参 -> `E_CONFIG{path:'eval.estimate.<字段>', reason:'bad_value'}`;注入的上界端口自己拒绝时原样传播(未知 `wire_version` -> `E_CONFIG`,空模型表 -> `E_CONFIG_HALF`,沿用 `wire-bound`),返回非安全整数 -> `E_INTERNAL{estimate_bound}`。`over.{call, eval, daily}` 为**判超**(`call` 按末轮最大单笔;与预算确认的「相等」无关)。「不低于实际编码字节」由测试用真实 `wireInputUpperBound` 对物化的最坏字符串逐轮累加独立核对,并对任意字符串(含孤立代理项 / 控制字符)钉住「每码元 ≤ 6 字节」。
30. **S5.3b-2 遗留加固(收紧,非放宽)**:管线入口 `snapshotTagged` **显式要求四个必填键是可枚举的自有数据属性**(此前「键集恰四个且为数据属性」,必填键被设为不可枚举仍能通过;现一律 `denied{provenance}`,零预留 / 零请求);getter 反例改为**计数式**(getter 返回合法值,断言拒绝且被读次数为 0——证明拒绝来自「不执行 getter」而不是「值不合法」);旧载荷键名(`attempt_nonce` 之前的旧名)在「只有旧键」「新旧并存」「缺新键」三种形态下各自断言 `shape`;槽位区间重叠(`start - 1`)与留缝(`start + 1`)各自独立断言 `layout`;类别边界的配置侧补 32 字符上界、33 字符、尾随换行,并断言到具体字段与原因(`sources[0].category` / `bad_format`,`egress.allow_categories` / `X6_no_source_for_category`)。既有测试的一个标题为避开 A10 的赋值形状检查改了措辞,断言未改。
31. **既有断言的变化**:无断言被削弱、跳过或删除。`test/model/provenance-pipeline.test.ts`、`provenance.test.ts`、`test/util/category.test.ts` 只增 / 加强用例。主账本与 `ledger-core` / `ledger.ts` / `gate.ts` / `accounting.ts` 源码未改(答题侧复用它们导出的原语),已发布的行 / schema / op 不变。
32. **锚点**(变异表由验收方出):M-S53B3-IDENT-FIELDS、M-S53B3-ANSWER-ROW-VALIDATE、M-S53B3-JUDGE-BUCKET-EMPTY、M-S53B3-ANSWER-NLINK-GUARD、M-S53B3-ANSWER-PATH-OVERLAP、M-S53B3-ANSWER-CALL-CAP、M-S53B3-ANSWER-RUN-CAP、M-S53B3-ANSWER-COMBINED-DAILY、M-S53B3-LOCK-ORDER、M-S53B3-LEDGER-IDENT-FROM-GATE、M-S53B3-IDENT-NO-CALLS、M-S53B3-IDENT-COVERAGE、M-S53B3-SAME-MODEL-LEDGER、M-S53B3-ANSWER-MODEL-LOCK、M-S53B3-ESTIMATE-ROUNDS、M-S53B3-ESTIMATE-HISTORY、M-S53B3-TAGGED-ENUMERABLE、M-S53B3-ANSWER-READ-CAP、M-S53B3-ANSWER-DIR-SYNC、M-S53B3-IDENT-OBSERVATION、M-S53B3-SETTLE-RETIRE-FROM-LEDGER、M-S53B3-REQUEST-SNAPSHOT、M-S53B3-ANSWER-WRITE-CAP、M-S53B3-ID-SHAPE、M-S53B3-TX-POISON、M-S53B3-TX-SERIAL、M-S53B3-TX-CLOSED、M-S53B3-ANSWER-PARENT-SYNC。

#### 19.16 续三:S5.3b-3b「两个模型驱动答题臂 + `kw eval`」(只增;§0–§19.15 与上文含义不变,下列为落细与订正)

33. **范围声明(不得读作 S5.6 真跑或 k=3 登记)**:本块落:`eval/answer-prompt.ts`(提示词常量与版本钉)、`eval/answer-action.ts`(动作严格解析)、`eval/arms-model.ts`(两个多轮受限工具臂)、`model/answer-send.ts`(发送端口实现)、`budget/answer-shim.ts`(调用观测器 + 预算垫片 + 逐键对账)、`cli/eval-run.ts` 与 `kw eval` 命令、`frozen_question` / `answer` 的签发与槽位表(补 §19.16 第 12 条 (b) 留的缺口)。**不在本块**:任何真调用(见第 34 条)、k=3 登记(报告 `scope` 恒为 `single_attempt_not_k3`)、持久化来源证据(第 41 条)、S5.2b / S5.2c / S5.4 / S5.5 / S5.6。
34. **real 不可达(结构保证,不是约定)**:(a) `kw eval` 在配置 `project.corpus: real` 时只走 `assembleRealEval`(与 build 同一条真语料闸,`kind:'eval'`,额度端口恒为 `denyAllBudgetPort`、凭据检查恒假),最迟停在 `E_REAL_BUDGET_UNCONFIRMED{port_not_wired}`;闸后回调只传 `realEvalUnreachable`,其函数体只抛 `E_INTERNAL{real_eval_unreachable}`,不构造适配器 / 传输 / 管线 / 来源实例。(b) 非 real:第一步(先于读任何输入文件、先于任何环境变量读取、先于任何工厂构造)核 `adapter === 'fake' && corpus === 'fixture'`,否则 `E_REFUSED{reason:'eval_adapter_not_fake'}`;`approveForEval` 内有同一道拒绝。(c) 真适配器(HTTP / claude-cli)对 `answer` 用途恒回 `protocol_error{answer_not_supported}`,比较在取模型名、编码、读密钥、起子进程之前。(d) `ModelPurpose` 仍是 `extract | verify | curate`;新增 `PipelinePurpose = ModelPurpose | 'answer'`,`UnauthorizedModelRequest.purpose` 保持 `ModelPurpose`——裸请求构造不出 `answer`,只能以带来源的 `SendSpec{send:'answer'}` 进管线。(e) 管线对 `answer` 只用独立的 `answerBudget` 端口(缺省 `denied{ledger}`),从不碰主账本预算。
35. **`kw eval` 旗标(全部必填,缺任一 -> `E_REFUSED{eval_args_missing, flag}`,退出码 3,先于读配置 / 读 env)**:`--config`(**不回退 `KW_CONFIG`**)、`--questions`、`--eval-lock`、`--eval-lock-sha256`、`--control-script`、`--out`(均须绝对规范路径,否则 `E_CONFIG{path_not_canonical}`)、`--eval-max-tokens`(正安全整数,无前导零,否则 `E_CONFIG{bad_value}`)。输出路径先过 `PathGuard.checkOutput` 与语料根重叠检查,再有任何写动作;报告经临时文件 + 改名写入。退出码:判定通过 0;判定不通过或同模型证明为 `absent` 5(报告照写);拒绝类各按其错误码。**既有断言的变化**:`real-estimate.test.ts` 里 `eval` 命令不再是「未实现占位」(仍是 `E_REFUSED`,原因改为 `eval_args_missing`,且仍断言零 env 读取)。
36. **臂的协议与预算**:模型每轮只回一个严格 JSON 对象(`{"action":"tool","tool":…,"args":…}` 或 `{"action":"final","answer":…}`);解析失败 / 键集不精确 / 超长 / 孤立代理项 / UTF-8 字节数超 `ANSWER_MAX_OUTPUT_BYTES` 一律 `invalid`(从不抛)。**每个非最终动作(含无效动作)恰消耗一次工具额度**(`ReadMeter.read(渲染后结果长度)`),因此模型轮数 ≤ `max_tool_calls + 1`;`max_tool_calls` 须在 0..255,否则构造即 `E_EVAL_ARMS`。对照臂 `grep` 是**字面量、大小写不敏感的子串匹配**(不是正则,无 ReDoS),模式 ≤ 256 字符,产出上限 = 剩余读入额度;`read` 路径必须与锁内语料的某个键**精确相等**(Map 精确匹配,别名 / 相对 / 大小写变体一律 `path_not_allowed`),单文件超过 `ANSWER_READ_MAX_CHARS` 不交付。wiki 臂只吞 `E_PAGE_UNKNOWN` / `E_FACT_UNKNOWN`(回固定 `not_found` 文案),篡改类错误原样上抛。工具结果里模型无法影响的部分(错误文案)是固定模板。
37. **题目投影(答案不进上下文)**:臂拿到的是 `{id, question}` 的冻结投影;`fact_key` / `expect` / `source_ref` 不进入臂的任何数据结构,也就不可能进入请求。提示词常量里不出现这些字样(测试钉住)。注意:正确答案若自然出现在**已批准的证据**(锁内文件摘录、wiki 页面)里,它当然会被发送——这是被允许的证据,不是泄漏。
38. **来源记录与槽位表(`answer`)**:新增记录签发入口 `recordQuestion`(只按冻结题集里已有的 id 签发,题文本取自装配时的题集,调用方给不了文本)、`recordOutput`(绑题与臂)、`recordWiki`、`recordExcerpt`(对照臂摘录:每块文件必须在锁内、传入文件文本的摘要等于锁、`read` 块正文 = 整文、`grep` 块逐行 `<n>:<第 n 行>` 且行号严格递增、行文本逐字等于该文件第 n 行,渲染文本与路径头豁免区间由签发器自己产出)、`recordToolError`(码须在受控错误表里)。槽位表是动态的 `4 + 4k` 个:`system`(`controlled_template`)、`q_open`(模板)、`question`(`frozen_question`)、每轮 `out_open_i`(模板)/ `out_i`(`derived_from` 模型输出)/ `res_open_i`(模板)/ `res_i`(`controlled_template` 错误文案、`derived_from` wiki 文本或 `approved_corpus_chunk` 摘录),末尾 `close`(模板)。装配与校验都核:题记录与输出记录同属一题、输出记录的臂与发送规格的臂一致、结果记录的类别与臂匹配(对照臂不能用 wiki 文本,wiki 臂不能用摘录)、轮数 ≤ 256、必须配置了答题模板(未配置 -> 一律按 `purpose` 拒)。路径熵豁免只覆盖摘录的 `file: <路径>` 头行。
39. **模型调用失败的计分**:发送端口把任何非 `ok` 结局折成 `failed{why}`(固定短码:`denied:<层>`、`policy_refusal`、`retryable:<原因>`、`protocol_error:<码>`、`usage_unknown`、`record`、`question_not_frozen`、`arm_mismatch`)。臂对 `failed` 抛 `E_EVAL_BUDGET{reason:'model_failed'}`;harness(未改动)按「该题错、分母不变」计分,`onFailure` 钩子把原因单独记入报告 `model_failures`。`protocol_error`(含 `http_403`)与 `policy_refusal` 不当作「应拒答命中」。
40. **观测与对账**:每次 `pipeline.call` 记一笔 `initiated`,垫片在预留成功时记一笔 `reserved`(键 = 臂 + 调用 id + 尝试序号)。报告前先 `reconcileObservations`(账本里本 run 的预留行与观测键**逐键**一一对应;缺行 / 多行 / 重复 / 跨 run 行 -> `E_EVAL_ARMS{reason:'model', part:'coverage'}`),再 `proveSameModel`(期望身份摘要由冻结锁的模型名推导,与闸持有的身份是两条来源)。`identity_proof: 'absent'` 不得判通过(`verdict.identity_blocked`)。调用 id = `<臂>-q<序号>-r<轮>`,不使用题目 id。身份来源在报告里恒写 `identity_source: 'fake'`:fake 路径的额度身份由锁摘要推导,不是真 plan / grant。
41. **残余与未做(命名)**:(a) wiki 臂的工具结果文本用**内存**里的 `derived_from` 记录,不是持久化来源证据(同第 19 条);(b) `fact_key` 对两臂不可见,故 wiki 臂的事实引用靠读过的事实核对,不是靠键;(c) 单次运行只产出一个 attempt 的报告,k=3 登记属 S5.2b;(d) 评测额度身份的真来源(plan / grant)与主账本写者读答题合计属 S5.2c;(e) 夹具 fake 脚本里答题应答的形状(按调用次序消耗)是脚本约定,不是端点行为的证据;(f) 报告里的 token 用量来自答题账本的结算行,fake 适配器的用量是按字节数推出的。
42. **既有断言的变化(逐条登记)**:(a) `test/gates/provenance-deps.test.ts`:`createProvenance` 的引用者由 `['cli/real-build.ts']` 改为 `['cli/eval-run.ts','cli/real-build.ts']`(`kw eval` 的夹具 + fake 路径是第二个组合根装配处;real 路径不经它,见 `test/gates/eval-answer-deps.test.ts`);(b) `test/cli/real-estimate.test.ts`:见第 35 条;(c) `test/adapters/adapters.test.ts`:辅助函数 `auth` 的参数类型由三个账本用途放宽为 `ModelRequest['purpose']`(仅类型,无行为变化)。无断言被削弱、跳过或删除。
43. **锚点**(变异表由验收方出):M-S53B3B-ANSWER-PROMPT-PIN、M-S53B3B-ACTION-STRICT、M-S53B3B-OUTPUT-BYTES-CAP、M-S53B3B-ROUND-CAP、M-S53B3B-TOOL-BUDGET-METER、M-S53B3B-ANSWER-NO-ORACLE、M-S53B3B-ACTION-PATH-LOCKSET、M-S53B3B-GREP-OUTPUT-CAP、M-S53B3B-QUESTION-FROZEN-BOUND、M-S53B3B-TAG-DERIVED-OUTPUT、M-S53B3B-EXCERPT-DERIVES、M-S53B3B-ANSWER-EXEMPT-HEADER-ONLY、M-S53B3B-ANSWER-BUDGET-SEPARATE、M-S53B3B-ADAPTER-NO-ANSWER、M-S53B3B-ADAPTER-NO-ANSWER-CLI、M-S53B3B-EVAL-ADAPTER-FAKE-ONLY、M-S53B3B-EVAL-REAL-GATED、M-S53B3B-RECONCILE-PER-KEY。
44. **自查评审后的收紧(只增,不改上文 33–43 的含义)**:(a) `--config` 也须绝对规范路径(`path_not_canonical`),缺则 `eval_args_missing`;(b) 报告路径除语料根外,还不得与 `paths.data_dir`、`storage.local.root` 重叠(字面与解析后各比一次,`E_PATH_OVERLAP{what:'eval_report_state'}`),防最终改名覆盖账本 / 发布物;(c) 管线对**裸**(无来源标签)请求的运行时闸:`purpose === 'answer'` 一律 `denied{provenance}`(预留与扫描之前),不依赖类型层;(d) 被判无效的模型输出在下一轮 transcript 里换成固定占位 `{"action":"invalid"}`,原文(含超长输出)不回灌;(e) `grep` 逐行核渲染长度,累计将超过剩余读入额度即停止构造并按预算耗尽处理(`E_EVAL_BUDGET`),不交付静默截断的部分结果;(f) 摘录块的字段在 `recordExcerpt` 入口只读一次成局部快照(校验与渲染同一份值),`capture` 对 `turns` 只读一次长度并按有界下标复制(不调用输入自带迭代器);(g) 动作解析对 `JSON.parse` 解码后的各字符串字段再查孤立代理项。缺 `args` 的工具动作属键集不精确,码为 `invalid_action`(测试订正为此)。新增锚点:M-S53B3B-BARE-ANSWER-DENY。
45. **验收评审后的收紧(订正第 36、39、40、41 条的相应句子)**:(a) 工具额度用完后的那一轮若仍是非最终动作,在**执行工具之前**即按额度耗尽结束,不再做读盘 / 语料扫描;(b) 观测的 `initiated` 按**尝试**计:已发起的调用重试时,第 2 次起的每笔预留补一次发起,没有发起记录的预留不补(`coverage` 失败),因此「先可重试失败、再成功」的运行不会被同模型证明误拒;(c) `--out` 指向的路径上已有任何对象 -> `E_REFUSED{eval_out_exists}`,不覆盖旧报告或评测输入;(d) 夹具额度身份改由**项目名 + 模型身份**推导(不含题集锁):重新冻结题集不会换出空账、重置当日答题额度;**换模型即换账**是命名残余(real 的额度身份属 S5.2c);(e) `protocol_error:<码>` 只收 `[a-z0-9_]{1,48}`,其余写 `other`;(f) 夹具 + fake 的装配**不给出站扫描器**(与夹具 build 相同):本命令的运行不是出站扫描的证据,扫描与答题载荷的配合由管线测试覆盖;(g) 动作的键集检查在 `JSON.parse` 之后:同名重复键按 JSON 语义后者胜出,不单独拒(结果仍是唯一、确定的合法动作)。(h) 裸 `answer` 闸看入口**快照**的用途,不再读原对象;(i) `capture` 对答题发送规格只取一次自有数据属性快照(不执行 getter),数组长度只读一次且须在 `0..256`;(j) `recordExcerpt` 先拒含孤立代理项的文本(UTF-8 摘要会把它与 U+FFFD 算成同一个)。(k) 报告以原子「不替换」方式提交(硬链接 + 删临时文件):运行期间才出现的目标同样 `eval_out_exists`(悬空链接由更早的 `checkOutput` 按 `E_PATH_SYMLINK` 拒);临时文件清理失败不改变结局,只在输出里标 `tmp_cleanup: failed`;父目录在运行期间被替换不在本检查范围(既有残余);(l) 逐键对账另核每笔预留的 `(臂, 调用 id)` 都有发起记录,计数相抵不算数;(m) **命名残余**:题集锁绑定 `--control-script`,**不绑定** fake 适配器实际回放的脚本(配置 `model.fake.script`),报告以 `replay_script_sha256` 如实记下后者的摘要,两次运行只有该摘要也相同才可比;(n) **命名残余**:`recordOutput` / `recordWiki` 的记录只证明「这段文本由发送端按本题本臂登记过」,不证明它确由上一轮模型调用返回——登记方是可信的发送端实现(`model/answer-send.ts`),臂(`eval/`)拿不到签发入口;按轮次绑定返回句柄留给真跑批前(S5.6)。新增锚点:M-S53B3B-NO-EXEC-OVER-BUDGET、M-S53B3B-CAPTURE-DISCRIMINANT、M-S53B3B-RECONCILE-INITIATED、M-S53B3B-OUT-COMMIT-EXCL、M-S53B3B-CAPTURE-LEN-ONCE、M-S53B3B-EXCERPT-WELLFORMED、M-S53B3B-OUT-NO-CLOBBER、M-S53B3B-QUOTA-NOT-LOCK、M-S53B3B-WHY-SHORT-CODE。

### 19.17 S5.5-a 实现细则:泄露扫描核心(只增;§0–§19.16 的含义不变,下列为 §19.6 / §19.12 ③ 的落细与订正)

1. **范围**:本段只落地「扫描证据」:词源、字节级匹配、逐频道矩阵、两套枚举与覆盖对账、面清单与摘要口径、封闭 reason(`src/leakscan/`,测试 `test/leak/`)。**不在本段**:封存、`seal.json`、PASS、停写 / 交接证明、发布端 `openSealed`(S5.5-b);启动器、真实捕获、植入自测、`kw leak-scan` CLI、脱敏错误映射(S5.5-c)。`scanSurfaces()` 在首个 `await` 之前对入参**一次性读出快照**(端口引用、运行地点、根表、凭据标量),此后只用快照;返回 `{verdict:'clean'|'hit', manifest, hits, hits_truncated, counters}` 或抛 `E_LEAK_SCAN_FAILED{reason}`;**`clean` 不是 PASS**,本段不写盘、不声称一致快照(只声称「覆盖相等 + 读到的字节有摘要」)。`E_LEAK_SCAN_HIT` / `E_LEAK_SCAN_FAILED` 登记进码表(退出码 3);命中本身以结果返回,由 c 块映射为 `E_LEAK_SCAN_HIT`。
2. **逐频道矩阵(代码里的封闭表 `CHANNELS`,冻结,调用方不能增删;`applicable` 由 `run_location` 决定)**:`data_dir` / `storage_root` / `external_out`(目录树,必须是目录);`proc_stdout` / `proc_stderr` / `logs` / `error_output` / `batch_artifacts` / `pr_draft`(文件或目录,需要采集凭据);`remote_steps` / `remote_job_log`(文件或目录,需要采集凭据;`local` 下不适用,清单如实写 `applicable:false`,调用方给了根 -> `coverage_mismatch`);`tool_worktree`(目录树,只读面,规则档 `words`)。其余全部是可写面,规则档 `words+builtin`。适用的频道缺根 -> `surface_missing`;根不存在 -> `surface_missing`;根是符号链接 / 不是文件或目录 / 目录频道给了文件 -> `unsupported_kind`;根不是绝对规范路径 -> `surface_unreadable`;未知频道名 -> `coverage_mismatch`;频道 id 名单 `CHANNEL_IDS` 由 `CHANNELS` 派生并冻结,不另立可改写的第二份名单。**采集凭据**(`CaptureReceipt` 端口类型,c 块供):`{channel_id, root_sha256, closed:true, capture_id}`,须与频道、根路径摘要相符,两个频道不得共用同一个 `capture_id`;缺失 / 不符 -> `receipt_missing`。**面重叠**:两个面的根按字面、`realpath`、`dev:ino` 三种判据任一相同 / 互为祖先 -> `surface_overlap`,不去重、不静默排除。
3. **词源**(`loadWordSources`):样本文件 + 密钥 + 端点(域名与 origin)必须都有,另可选合成标记(自测用,`synthetic_marker`)。样本文件:绝对规范路径(与扫描根同一词法:无 `.` `..` 段、无空分量、无结尾 `/`)、`lstat` 为单链接普通文件、属主 = `uid`、权限**恰为 0600**、不在任何含 `.git` 的目录树内(字面路径与 `realpath` 各查一次;判定与 `PathGuard.checkOutput` 同源,因窄端口不满足其 `FsPort` 类型而在 `leakscan/words.ts` 重写)、**属性在打开的 fd 上再核一遍**且与 `lstat` 同一对象、**读完后在同一 fd 上复核身份 / 大小 / mtime 未变(等长改写也失败),并按路径重核祖先无 `.git` 与路径仍指向同一对象**、**字面路径与每次 `realpath` 解析出的路径都必须是规范绝对路径且每个分量能无损往返 UTF-8(含 U+FFFD / 孤立代理项的分量 -> `words_unsafe`;端口以字符串给路径,非 UTF-8 分量会让 `.git` 探测落到别的路径上)**、读到的每一块**取副本**后才保存(端口可以复用同一个读缓冲区)、严格 UTF-8、每行一词、去首尾空白后至少 1 个非空词;词 < 4 码点 -> `words_unsafe`(不静默丢);缺失 -> `words_missing`;空 / 全空白 -> `words_missing`。密钥取自与 runner 同一 `SecretSource`(抛错 / 非字符串 / 空 / 全空白 -> `words_missing`);**去首尾空白后的写法必入词表(过短判定按去空白后的写法),原样与之不同则原样也入**(`SecretSource` 返回带换行 / 空格的 key 时,干净的 key 仍然命中);端点缺 / 解析失败(`splitEndpoint`)-> `words_missing`。端点产出域名与 origin;缺省端口(https 443 / http 80)时 origin 另认不带端口的写法。词对象不可序列化(`toJSON` / `inspect` / `String` 只给占位,词只在 `#` 私有字段内)。**扫描入口只认 `loadWordSources` 签发的 `LeakVocabulary`**(构造需要模块私有令牌,签发时登记进模块私有 `WeakMap`;入口按**对象身份**查登记并直接取编译产物,不调用传入对象上的任何方法,所以原型伪造的对象同样被拒;四类词源各至少一个才签发)。**句柄不公开匹配器**(没有 `matcher()`);`compiledOf`(句柄 -> 编译产物)只供 `scan.ts` 取用,由依赖闸钉住(`test/gates/leakscan-deps.test.ts`:src 里其余文件导入它或导入 words 模块的整个命名空间都失败);`LeakVocabulary` / `CompiledWords` / `LeakMatcher` / `Automaton` / `RuleSet` 的**实例与原型都冻结**,拿到合法句柄的调用方改写匹配行为的各种尝试(赋值、`defineProperty`、`setPrototypeOf`、改原型)一律 `TypeError`,扫描不会因此漏报:空词表 / 缺类词表 / 伪造对象 -> `words_missing`;`CompiledWords`(词 -> 自动机的编译产物,供匹配器单测)不是扫描入口接受的词表;`loadWordSources` 不接受规则表注入(规则表载入核对只在匹配器层可测);`dispose()` 只承诺**禁止再用(再用抛 `internal`)并释放引用**,不承诺清除内存。
4. **匹配与变体语义**:在**原始字节**上做,不先解码;多词一次扫描(字节 trie NFA + 惰性 DFA,即 Aho–Corasick 的等价物,不拼正则);状态跨块保留,所以任意切块结果相同(本实现不靠「块间重叠」,等价于规格里的重叠要求)。**惰性 DFA 缓存按内存估算计量**(每个状态 = 固定部分 + 成员数组与键串各 4 字节 / 成员 + 接受表 8 字节 / 项,含 256 项整行转移表;是估算,测试与实现用同一口径 `stateCost`),超出固定预算就**整体清空缓存后从当前成员集合继续**(RE2 的做法),**不失败、不改变匹配结果**:计量值恒不超过「预算与单个状态的量中较大者」。**计量范围**是缓存内的状态;流手里持有的旧状态(每个流至多一个,只剩成员数组与接受表)与计算转移时的临时集合不计入,二者各以单个状态的量为界(旧状态对象保有自己的成员数组、键串与接受表;`start` 另可能暂留一个旧起始状态)。「两台总量不超过预算」以单个状态能放进各自一半预算为前提,否则以单个状态的量为界。**状态保持方案**:流持有的是**状态对象**(自带成员集合与代次),不是缓存里的编号;清空只是换代并断开旧状态的转移表,旧对象仍然有效,下一步发现它的代次过期就从自己的成员集合重算并登记进新一代缓存,所以允许多个流并存、一个流触发的清空不影响其他流。缓存预算默认 64 MiB(两台自动机各取一半),只能收紧(`dfaCacheBytes`)。原先「DFA 状态数超过上限即 `limit`」的语义**取消**;编译状态(NFA 节点)总预算不变,仍是 `limit`。变体表:`secret`(区分大小写)= raw、json、pct、b64×3、b64url×3、hex;`endpoint_host`(源词折叠为小写;匹配时对 raw / json / pct 折叠输入的 ASCII)同上,b64 / hex 只对小写原形;`endpoint_origin`、`sample` 同域名,b64 / hex 对原形与小写形各一份;`synthetic_marker` 只 raw、区分大小写。**折叠不作用于 base64**。json:`"` `\` 控制符的短转义与 `\u00XX`、`/` 与 `\/` 两写、任意字符的 `\uXXXX`(十六进制大小写均认,非 BMP 为代理对)。pct:逐字节「原样」或「`%XX`(大小写均认)」二选一(空格另认 `+`;折叠类的 ASCII 字母另认另一种大小写的转义,如 `%48` 与 `%68`,json 的 `\u0048` 与 `\u0068` 同理),以自动机分支 + 汇合表达,**不枚举组合**(20 个保留字符的词状态数保持线性,有用例)。b64 / b64url:前置 0 / 1 / 2 个字节后编码,去掉受相邻字节影响的首尾字符,得到三个「稳定内核」;内核 < 8 字符 -> 不生成,计入 `counters.variants_skipped`。hex:逐位大小写均认。raw / json / pct 的语言互相有交集:同一处文本可能以多个 `rule_id` 报出(各是一条命中,四元组不同)。
5. **通用规则(`LEAK_RULES_VERSION = 1`,`leakscan/rules.ts`)**:不复用也不改 `scan/scanner.ts`;在字节上的增量状态机,与既有七条内置规则逐条对应:`aws_key` / `google_key`(固定长度 + `\b` 语义的右边界,与旧规则同);`gh_token`(前缀 + ≥ 36 位字母数字)、`slack_token`(前缀 + ≥ 10 位)、`api_key_sk`(前缀 + ≥ 20 位):**达到最小长度即报,不等右边界**(后接 `_` 等字符时旧规则不报、新规则报:只增误报,不增漏报);`pem_block`:出现 `-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----` 起始标记即报,不要求结尾标记;`auth_header`:授权头名 + 冒号 + 空白* + (bearer|basic|token) + 空白+ + 至少一个非空白非引号字节,大小写不分,非 ASCII 字节一律当值(旧规则的 `\s` 含 Unicode 空白,新规则更宽)。边界只按 ASCII 词字符判 `\b`,非 ASCII 字节视为非词字符。**熵规则不在内**(摘要会误报)。载入核对:规则表版本、条数、id 集合(无重复)须等于常量,否则 `rules_not_loaded`。`rule_id` = `word:<词类>:<变体>` 或 `rule:<id>`;路径命中加 `path:` 前缀。**规则只用于可写面**(`rules:'words+builtin'`);工具仓库工作树(含 `node_modules`)只做词匹配(`rules:'words'`):依赖包里有示例密钥形态,内置规则会恒红。非 UTF-8 文件内容不受影响(字节级匹配)。
6. **枚举与身份**:扫描遍历(`scan.ts`,走 `opendir` 句柄递归)与**独立枚举**(`enumerate.ts`,`lstat` + 按名字字节排序后的显式栈)是两段不同的代码,只共享类型与比较器(`entries.ts`)。条目 = `{rel_bytes, kind, dev, ino, mode, nlink, size, mtimeNs, link_target_bytes, content_sha256}`;`content_sha256` 取自**扫描实际读到的字节**;目录、链接也进条目与根摘要;含未追踪、被忽略、隐藏文件与 `.git`;硬链接各名字各扫一次;符号链接不跟随,链接目标串本身当内容扫(`kind:'symlink'`);FIFO / socket / 设备 / 其它 -> `unsupported_kind`(可写面与工作树一样,不跳过)。路径名本身也扫(`offset` 0,`rule_id` 前缀 `path:`,规则档同该频道);**根自己的最后一个路径分量同样要能无损往返并被扫**(目录根的名字用空路径摘要作命中身份;根的祖先目录名不属于面,不扫)。扫描遍历按名字字节排序访问子项,所以命中数达上限而截断时保留下来的那一批也与目录读取顺序无关。读前后 `fstat` 身份、`size`、`mtime` 一致且读到字节数 = `size`,否则 `surface_changed`;两份条目比对:路径集合或类型不同 -> `coverage_mismatch`;同一路径上其余字段任一不同 -> `surface_changed`。**路径名与端口**:`FsPort` / `LeakFsPort` 以字符串给目录项名,做不到字节路径;**不能无损往返 UTF-8 的名字(含非 UTF-8 文件名被替换成 U+FFFD、含 `/` `\0`、空名、`.` `..`)-> `surface_unreadable`,不跳过**(副作用:名字里真有 U+FFFD 的合法文件同样失败,fail-closed)。`FsPort` 语义不变;新增窄只读端口 `LeakFsPort`(`ports/leak-fs.ts` = `FsPort` 的只读子集 + `readlink` + `listdir`),`NodeFs` 另提供这两个方法(不在 `FsPort` 内)。**独立枚举列目录走 `listdir(p, max)`(读到第 `max+1` 个即停并抛 `DirTooLargeError`,`max` = 剩余条目额度),扫描遍历走 `opendir().readdir()`**:两条列目录路径互不共用,其中一条稳定漏掉某个条目时对账仍能发现(各有负例);后者是既有 `FsPort` 语义、不能有界,所以目录项数超过剩余额度时在排序与访问之前即失败(物化整个目录是命名残余)。**条目额度在发现时预占**:列出名单后立刻按名单长度预占(待访问的也算),扫描遍历与独立枚举**各持一个额度并跨面累计**(独立枚举不会给每个面重新满额);超额 -> `limit`,且不再访问后续条目。**列目录前后各 `lstat` 一次并比较全部元数据**(类型 / dev:ino / mode / uid / nlink / size / mtime),任一不同 -> `surface_changed`(读到了变化就不能接受那份旧名单);扫描遍历的 `opendir` 列目录同样处理(列完后再 `lstat` 比较,在访问任何子项之前)。
7. **清单与摘要口径**:`SurfaceManifest` = 按 `CHANNELS` 顺序的 12 项 `{channel_id, kind, rules, applicable, root_sha256, files, dirs, bytes, tree_sha256}`(`dirs` 是本段在规格字段之外追加的计数);`root_sha256` = 根路径 UTF-8 字节的 sha256;`files` = 文件 + 符号链接条目数;`dirs` = 目录条目数(含根目录自己,空目录计入);`bytes` = 文件内容字节 + 链接目标字节(不含路径名);不适用的频道 `root_sha256` / `tree_sha256` 为 `null`、计数为 0。`tree_sha256` = 对按路径字节排序的全部条目逐字段(带 8 字节长度前缀)的 sha256,**含 `dev` / `ino` / `mtime`**,所以它只在同一台机器、同一对象上可比;跨「复制到快照」的摘要口径由 S5.5-b 另定。`offset` = 命中**最后一个字节**的位置(0 起;规则命中在规则判定成立的那个字节);命中身份 = `{channel_id, path_sha256_16(路径字节 sha256 的前 16 个十六进制字符), offset, rule_id}`,去重键即此四元组;结果里的命中按(频道序、路径摘要、偏移、规则)排序,与目录读取顺序无关。
8. **上限(超出即失败,不截断;只能收紧不能放宽)**:样本文件 1 MiB、词数 10 000、单词 4096 码点、编译状态(NFA 节点**总**预算,同一匹配器的两台自动机共享;变体边生成边编译)2 000 000、DFA 缓存内存预算 64 MiB(**不是失败条件**:超出即清空缓存继续,见第 4 条)、单文件 2 GiB、总条目数 2 000 000(发现时预占,跨面累计)、**总字节 64 GiB(规格未给数,本段选定)**、命中数 10 000(必须 ≥ 1)-> `limit`(命中数例外:达到即停,返回 `verdict:'hit'`、`hits_truncated:true`、`manifest:null`,仍是失败结局,不是通过)。单文件分块流式读(每次 ≤ 64 KiB),不整读。符号链接的目标串与普通文件同口径:超过单文件上限同样 `limit`。默认规则表(`LEAK_RULE_TABLE`)与规则 id 常量逐项冻结,运行时改不了某条规则的实现(匹配器层的显式注入只给测试,不改默认表)。样本文件读完后的末次按路径复核除身份外还比大小、mtime 与安全属性。
9. **容器**:可写面文件开头为 gzip(`1f 8b 08`)/ zip(`PK` 03 04 / 05 06 / 07 08)/ zstd(`28 b5 2f fd`)魔数 -> `container`;只读面只计数 `counters.uninspected_containers`。魔数不是容器识别:可写面偶然撞上魔数同样失败;**本扫描不是全格式扫描**,压缩 / 加密容器内的内容、被拆行或变形后的词(模糊匹配)都是命名残余。
10. **输出口径(替代「不含」属性)**:结果与错误**只由**固定字段、封闭枚举、非负整数与摘要构造,不接收底层异常对象(不带 `cause`、不带原消息);底层抛错映射为封闭 reason:`words_missing`、`words_unsafe`、`rules_not_loaded`、`surface_missing`、`surface_overlap`、`surface_unreadable`、`surface_changed`、`coverage_mismatch`、`unsupported_kind`、`limit`、`receipt_missing`、`container`、`internal`。错误 `detail` 只有 `reason` 一个键;本模块签发的错误按**对象身份**(模块私有 `WeakMap`)识别并重建,**不读取被捕获值的任何属性**(带陷阱的 Proxy / 自称 `E_LEAK_SCAN_FAILED` 的外来错误都不被采信);`leakFail` 签发时**按冻结白名单做运行时校验**(私有集合,导出数组已冻结),非法值只映射为 `internal`,输入原文不进输出;捕获路径上区分端口错误类别(`FsNotFoundError` / `DirTooLargeError`)**不用 `instanceof`**(它会对 Proxy 或原型链含 Proxy 的值执行 `getPrototypeOf` 陷阱),改为沿原型链手工比对,并先用 `node:util/types` 的 `isProxy`(不触发陷阱)排除 Proxy;**遇到 Proxy 一律当作「不认识」,按各处的兜底 reason 分类**,陷阱调用数为 0(有计数用例);内部「命中数已满」信号按对象身份登记识别;端口 / 读文件抛出的非本模块错误一律 `internal`(根与目录项的 I/O 错误映射为 `surface_unreadable`)。
11. **与规格的差异 / 命名残余**:(a) 不用「块间重叠」而用跨块保留的自动机状态(结果相同,有任意切块的属性测试);(b) 新增 `dirs` 字段与 `capture_id`;(c) `NodeFs` 真实文件系统上非 UTF-8 文件名只能在允许创建的平台(如 Linux)验证,APFS 拒绝创建(`EILSEQ`),该分支只见证拒绝;(d) 摘要含 `dev` / `ino`(见 7);(e) 总字节上限为本段选定值;(f) 根重叠除字面 / `realpath` / `dev:ino` 外,另在扫描后核「某面的根对象是否出现在另一个面的条目里」(覆盖硬链接 / 挂载别名);Linux 绑定挂载把一个面的子目录挂到另一个根上而该子目录不在已扫描条目里的布局,不是本段能证明的范围;(j) `NodeFs` 的目录句柄在 `readdir` 内部自己发现目录消失 / 换对象时抛的竞态错误,扫描侧按兜底归 `surface_unreadable`(仍是失败,只是分类较粗);(g) 工具仓库写操作见证、独立于扫描的 git 对象清单对账不在本段;(i) 依赖闸钉住的是「src 里只有 `scan.ts` 直接导入 `compiledOf`」且 `scan.ts` 不再导出它;`leakscan/` 之外的**非字面量**动态导入不在本闸范围(全仓层面的闸另有);(h) 端口抛出的值若是 Proxy,即使它包装的是 `FsNotFoundError`,也只按兜底 reason 分类(例如根缺失会报 `surface_unreadable` 而不是 `surface_missing`):这是「不触碰」换来的分类精度,真实端口不抛 Proxy。
12. **锚点**(变异表由验收方出;本段候选,代码里以 `MUTATION-ANCHOR` 标出):M-LEAK-CHANNEL-MATRIX、M-LEAK-WORDS-FILE-SAFE、M-LEAK-WORD-MIN-LEN、M-LEAK-FOLD-NOT-B64、M-LEAK-B64-ALIGN、M-LEAK-CHUNK-STATE、M-LEAK-RULE-WIDER、M-LEAK-ENUM-INDEPENDENT、M-LEAK-READ-STABLE、M-LEAK-NAME-ROUNDTRIP、M-LEAK-LIMIT-FAILCLOSED、M-LEAK-HITS-TRUNCATED-IS-HIT、M-LEAK-CONTAINER、M-LEAK-OVERLAP、M-LEAK-RECEIPT、M-LEAK-OUTPUT-CLOSED、M-LEAK-RULES-LOADED;验收修复后新增:M-LEAK-DFA-METERED、M-LEAK-LISTDIR-STABLE、M-LEAK-QUOTA-RESERVE、M-LEAK-REASON-CLOSED、M-LEAK-NO-TRAP、M-LEAK-SAMPLE-PATH-LOSSLESS、M-LEAK-SAMPLE-COPY、M-LEAK-KEY-TRIMMED、M-LEAK-CHANNEL-IDS-DERIVED。
13. **S5.5-b 增补(指引)**:面清单项另有 `content_sha256`(可移植内容摘要,不含 dev / ino / mode / nlink / mtime;不适用的频道为 `null`),`LEAK_REASONS` 另增 `attempt_not_ended`、`control_unsafe`、`seal_exists`、`seal_io`、`stale`、`pass_missing`、`pass_invalid`、`not_sealed`、`reference_void`;含义与用法见 §19.18。以上只增字段与枚举,第 7、10 条的其余口径不变。

### 19.18 S5.5-b 实现细则:封存与发布消费(只增;§0–§19.17 的含义不变,下列为 §19.6「顺序」「发布端只消费已封存的不可变字节」的落细)

1. **范围与取舍**:`src/leakscan/{seal,freeze,records,atomic,control,fsio,sealed-run,reference}.ts`、`src/ports/attempt-end.ts`,测试 `test/leak/seal*.test.ts`。**不接** CLI、`publish/`、真实捕获、启动器与植入自测(S5.5-c);不写第三套遍历、不写增量扫描器:冻结一致性、陈旧判定、PASS 前核验全部复用 `scanSurfaces`(同机同对象 `tree_sha256` 可比)。代价:一次封存 = 4 次全扫(活跃面 2 次 + 快照面 2 次,工作树各扫一次、不复制);现语料规模可接受,慢了再优化。对外只有一个封存入口 `sealRun`,没有可单独调用的「提交 PASS」(依赖闸钉住:`seal.ts` 只许 `leakscan/` 内部导入,对外只导出 `sealRun`;`atomic.ts` 只许 `seal.ts` 与 `reference.ts` 导入;`sealedInternals` 只许 `reference.ts` 取用)。状态机 `collecting → frozen → scanned → sealed → passed`(另有终态 failed / hit)只许单向,各态对应 `sealRun` 的步骤(见 5)。
2. **端口(`ports/attempt-end.ts`;真实实现归 S5.5-c,本块只有测试替身)**:`AttemptEndPort.hold(run_id)` → `AttemptEndLease{proof, stillHeld(), release()}`;`AttemptEndProof = {run_id, attempt_id, ended:true, surfaces:[{channel_id, root_sha256}]}`,`surfaces` = **全部适用频道(含 `tool_worktree`)**的根摘要;`SelfTestReceipt = {run_id, completed:true, probed:[适用可写频道], readonly_fixture_hit:true, probes_removed:true}`;`IdSource.next()` 给 32 位小写十六进制(`seal_id` 与作废记录的临时名)。校验:`run_id` 相符、`ended === true`、`surfaces` 恰为适用频道集合(无多无少无重复)且每项根摘要与入参根相符;回执的 `probed` 恰为适用可写频道集合、三个布尔都为 true、`run_id` 相符;任一不符 / 端口抛错 -> `attempt_not_ended`,且**发生在 L1 之前**(零写入)。证明与回执的标量在首个 `await` 之后(回执在入参快照时)一次读出,此后只用副本(用例:getter 第二次读会变坏,各读恰好一次)。`surfaces` / `probed` 数组只取一次,`Array.isArray` 后先核原数组 `length`(超过适用频道数即拒,不逐项读),再按下标逐项取值复制,**不调用输入对象的 `.map` / 迭代器**(用例:空数组自带覆盖的 `map` / `Symbol.iterator` 吐出正确内容 -> `attempt_not_ended` 且零写入;完整数组带覆盖则覆盖不被调用)。`attempt_end_sha256` = 规范编码(频道按 `CHANNELS` 序)的 sha256,`selftest_sha256` 同理,与端口给出的顺序无关。**这两个端口是声明,不是本模块的证明**:租约说谎时,最终活跃扫描之后、`link` 之前的写入窗口是命名残余。租约从冻结前持有到 PASS 提交(或失败)之后,`finally` 释放;释放失败不改变已提交的 PASS,也不掩盖在途错误。
3. **控制目录**:`control_root` 由调用方给,**必须已存在**。本模块自核:规范路径(每个分量能无损往返);字面路径与 `realpath` 相同(不接受任何链接别名);真实目录;`mode` 恰 0700;属主 = uid;自身与逐级祖先无 `.git`(不存在才算无,其他 I/O 错误即拒);不在、也不包含注入的 `toolRepoRoot`;注入的 `ControlGuard`(`PathGuard` 满足;`checkOutput` 须返回同一路径、`checkDirPerms` 通过)再核一遍(纵深;守卫抛任何值一律 `control_unsafe`,不看其类型,守卫内部的 `instanceof` 属可信端口边界,注入方须用无 git 豁免的配置)。与全部活跃面(含工作树)互不包含:双向字面 / realpath 包含;**加**双向「一方的根身份 dev:ino 出现在另一方的祖先链上」;并对每个活跃面用 `enumerateIndependent` 在写前核控制根身份不在其条目内(挂载别名)。更复杂的挂载布局是命名残余。**每个写入事务一次**(`sealRun` 首次写入前、写 `void.json` 准备临时文件前),不沿用句柄;不过 -> `control_unsafe` 且零写入;检查在取租约之前。每次封存一个目录 `<control_root>/<run_id>.<seal_id>/`(`mkdir` 独占;已存在 -> `seal_exists`,不复用不续跑;两个并发 `sealRun` 用同一 `seal_id` 至多一个 PASS);`run_id` 匹配 `^[a-z0-9][a-z0-9-]{0,63}$`,`seal_id` 为 32 位小写十六进制。目录内容:`snapshot/<channel_id>/<原根 basename>…`、`files.json`、`seal.json`、`pass.json`、`void.json`、`tmp-*`。失败留下的目录(含快照副本,0700)不自动删,由 owner 处置(命名残余)。
4. **记录**(读写共用同一组上限常量与**同一个**校验函数;写出前也过一遍;`seal.json` 严守 §19.6 五字段,`schema:1` 只在另三份;全部规范 JSON、严格 UTF-8、读入后重新规范编码字节必须相等、无多余键):
   - `files.json`:`{schema, run_id, seal_id, run_location, attempt_id, live:[{channel_id, root_sha256, tree_sha256}], roots:[{channel_id, shape:'dir'|'file', basename}], manifest:[12 项,= S1 的清单], files:[{channel_id, rel, kind:'file'|'dir', size, sha256|null}]}`。`live` = 全部适用频道(含工作树)的活跃根摘要与 L1 树摘要;`roots` = 适用可写面(按频道序)的快照根形状与原根 basename(使控制目录整体搬家后快照根路径摘要不再相符,PASS 失效,这是有意的);`files` 只列可写面,按频道序 + 路径字节序,目录根自身是 `rel` 为空串的那一条,文件根恰一条且 `rel` = basename。
   - `seal.json`:`{surface_manifest_sha256 = sha256(canonicalJson(files.manifest)), scanner_version = LEAK_RULES_VERSION, word_sources_present:true(词表句柄能签发即四类齐), verdict:'clean', sealed_at(注入 Clock;规范 ISO UTC 毫秒位 Z)}`。hit 不写 seal。
   - `pass.json`:`{schema, run_id, seal_id, attempt_end_sha256, selftest_sha256, seal_sha256 = sha256(seal.json 字节), files_sha256 = sha256(files.json 字节), passed_at}`;封存范围由 `files_sha256` 绑定。
   - `void.json`:`{schema, run_id, seal_id, pass_sha256, reason:'hit'|'prefix_changed', at}`。
     语义校验(外层摘要全部重算自洽也拒):三份 schema 版本;id 形状;`run_location` 枚举;`word_sources_present === true`;`scanner_version === LEAK_RULES_VERSION`(旧版本 -> `pass_invalid`,须重封);时间规范;size / 计数为非负安全整数;`manifest` 全部频道(含工作树)的 `bytes` 累计不得超过扫描的总字节上限 64 GiB(外层摘要自洽的坏记录也不能声称更大的面)-> `pass_invalid`;摘要 64 位小写十六进制;`live` / `roots` / `manifest` 的频道集合与顺序与封闭表及 `run_location` 的适用性精确匹配;kind / rules / applicable 与 `CHANNELS` 一致;不适用项的 null 与 0;`rel` 无空 / `.` / `..` 分量、各分量能无损往返、无重复、严格升序、父目录在清单内且是目录;逐频道由 `files` 重算 `content_sha256` / 文件数 / 目录数 / 字节与 manifest 相等;快照根路径摘要 = `manifest.root_sha256`;工作树的根 / 树摘要与 `live` 相等。**上限**:封存条目(文件 + 目录)跨面累计 200 000(建封存目录前按 L1 清单判,复制时按独立枚举再核;测试可经 `maxEntries` 收紧,只能收紧)、`files.json` 256 MiB(写出时先有界编码:逐条累计编码字节,超限即停,不先整体分配;测试可经 `maxFilesBytes` 收紧,只能收紧;超限 -> `limit` 且**不写任何记录**;编码之后把新构造的记录对象直接交给同一个校验函数,不经 JSON 往返;读入先看 size)、其余记录 64 KiB;超限 -> `limit` / `pass_invalid`。
5. **`sealRun` 固定顺序**(每一步失败即停,保留原 reason):0 入参一次性快照(含 `surfaces` / 凭据 / 回执 / 上限)→ 控制目录检查 → 取租约并校验;1 **L1** = 活跃面全扫:hit -> `{outcome:'hit'}` 且**不复制、不建封存目录、不写任何文件**(`hits_truncated` 原样带出),clean -> 按 L1 清单判条目上限;2 `mkdir` 封存目录(独占),**复制**全部适用可写面(以 `enumerateIndependent` 的名单为准;文件 `create_excl` 0600 流式写、边读边算 sha 与 size、**write → chmod 0400 → fsync**;目录 0700;符号链接 -> `unsupported_kind`;源端读前后身份 / size / mtime / 字节数不变,否则 `surface_changed`),目录项自底向上 `fsyncDir`:面内目录 → `snapshot/<channel>` → `snapshot/`;3 **S1** = 快照根 + 活跃工作树再扫(快照凭据由本模块从 L1 已验证过的凭据派生,只换 `root_sha256`,不导出派生函数):hit -> hit 结局(无 seal、无 PASS);每个可写频道 `content_sha256` **L1 = 复制清单算出 = S1 三方相等**、工作树 `tree_sha256` L1 = S1,否则 `stale`;4 写 `files.json`、`seal.json`、PASS 临时记录 `tmp-<seal_id>`(`passed_at` 的时钟取值在此之前已定;都是 `create_excl` + fsync),再 `fsyncDir` 封存目录 → 控制目录;5 **复读三份记录**(字节与刚写的一致,否则 `seal_io`)→ **S2** 快照根 + 工作树再扫(清单与 S1 逐字节相等,否则 `stale`;hit -> hit 结局)→ **L2 最后**(各频道 `tree_sha256` = L1 含 mtime / ino,同长改写恢复 mtime 的改写由内容摘要抓;不等 `stale`;hit -> hit 结局)→ `stillHeld()` 为真,否则 `attempt_not_ended`;6 **唯一提交点**:`link(tmp, pass.json)`(不覆盖)→ `fsyncDir`(封存目录)→ `fsyncDir`(控制目录)→ 尽力删 tmp。**`stillHeld()` 返回真之后不再有任何 I/O,下一个操作就是 `link`**(用例:把文件系统事件与租约调用放进同一条时间线断言相邻)。结局优先级:L1 hit -> hit 且零写入;S1 / S2 / L2 hit -> hit 结局(可留快照,**无 `pass.json`**,S1 hit 亦无 seal);扫描失败保留原 reason;摘要不等 -> `stale`;本模块自身写盘 / 复读失败 -> `seal_io`。成功返回 `{outcome:'passed', run_id, seal_id, pass_sha256}`,**不返回路径、不直接签句柄**(统一走 `loadPass`,避免两条签发路径)。**四扫只拒绝扫描之间持续存在的变化,不是原子观察**(只发生在两次扫描之间又恢复原样的写入看不到;靠租约保证停写)。
6. **耐久与崩溃模型**:PASS 以「私有临时记录写全 + fsync → `link` 不覆盖 → fsyncDir」为唯一提交点;`link` 之前每个被封存文件(数据与 mode)、每级目录项(面内目录 → 包装目录 → `snapshot/` → 封存目录 → 控制目录)与三份记录都已持久化(用例:能区分「可见」与「已持久化」的内存文件系统,在 `link` 事件处断言「可见 = 已持久化」,并在每个变更操作前崩溃 ± 撕裂写、每个变更操作处注入一次 I/O 失败,重启后只能是 `pass_missing` 或**完整可读**,且「`link` 及其目录同步之前崩溃 -> 缺失;之后 -> 完整」精确成立;已观察到 `passed` -> 立即断电重启必须 `loadPass` 成功并能 `openSealed` 全部文件;未观察到成功(含 `seal_io` 结果未知)可缺失)。`link` 之后的 fsync 失败抛 `seal_io`,语义 = **提交结果未知**,以 `loadPass` 为准;**在线可读 ≠ 已断电耐久**:`seal_io` 后 `loadPass` 成功只说明记录可见。
7. **`loadPass({fs, guard, uid, control_root, run_id, seal_id})` → `SealedRun`**:控制目录核验同 3(装载器不知 `toolRepoRoot` 时只由守卫自己的配置核);封存目录不存在、或存在且安全但无 `pass.json` -> `pass_missing`;存在但不安全(不是真实目录 / 不是 0700 / 属主不符 / 是链接)-> `control_unsafe`;三份记录有界读、严格字段、规范重编码相等、id 与目录名相符、`pass.seal_sha256` / `files_sha256` 等于实际字节摘要、`seal.surface_manifest_sha256` = `files.manifest` 摘要、语义校验(见 4),任一不符(含缺 `seal.json` / `files.json`)-> `pass_invalid`;I/O 错误 -> `seal_io`;`tmp-*` 残留忽略。通过后签发 `SealedRun`(模块私有令牌 + `WeakMap` 登记,实例与原型冻结,只有 `run_id` / `seal_id` / `pass_sha256` 三个公开字段,不带任何路径;伪造的对象 / 原型冒充 / 假令牌构造一律 `pass_missing`)。`listSealedFiles(run)` 只给 `{channel_id, rel}`。**信任边界**:同一 uid 能整套伪造控制目录内容(三份记录互相自洽、快照字节同步替换),不在本块防护范围。
8. **`openSealed(run, channel_id, rel)` → `Uint8Array`**:只认本模块签发的句柄;清单里没有该文件 / 是目录 / 只读面 / 未知频道 -> `not_sealed`。逐级核从封存目录到文件的每个目录都是真实目录(`lstat`,链接一律 `pass_invalid`);文件 `lstat` 为普通文件且 size 与清单相等 → open 一次 → `fstat` 身份与 size 相等 → 有界读满(读到的字节超过 size 立即停)→ 同 fd 再 `fstat` 身份 / size / mtime 未变 → sha256 = 清单值,返回**读到的那份字节的副本**(不是 `Buffer`,不返回路径,不重读),不符 -> `pass_invalid`。复核的是**本次打开的对象**;同字节的另一 inode 不改变授权字节,视为合格。PASS 之后活跃面的任何变化、`void.json` 都不影响它(不追溯已提交的 PASS)。发布字节只许来自 `openSealed`。
9. **`authorizeReference({fs, vocab, runLocation, run, surfaces, receipts, guard, uid, toolRepoRoot, clock, ids, limits?})` → `{run_id, seal_id, live_manifest_sha256}`**(PASS 后「授权后续引用」;控制目录取自句柄):① 已有 `void.json`(`lstat` 存在即可,不看内容,不扫描)-> `reference_void`;② 运行地点与活跃根摘要须等于 `files.live`,否则 `coverage_mismatch`(不写 void);③ 活跃面全扫(旧尾与新内容交界天然覆盖),hit -> 写 `void.json`(`reason:'hit'`,与 PASS 同一个原子不覆盖写原语,临时名 `tmp-void-<IdSource>` 每次唯一)后抛 `reference_void`;扫描 / I/O 失败 -> 原 reason,不写 void;④ 第二遍:对**全部适用频道**(`files.live` 序,工作树含在内)用 `enumerateIndependent` 名单逐文件读,同时算**全文 sha** 与**前 `size` 字节 sha**(稳定性核对同扫描;前缀只核可写面);两遍共用同一份归一化的有效上限(`scan.ts` 的 `effectiveLimits`,入参只能收紧、非法值 `internal` 且在任何 I/O 之前):条目额度用有效 `files`(跨频道累计),**打开任何文件之前**先按枚举大小预检单文件上限与跨面累计字节(符号链接目标串同口径),读取时继续计量,超 -> `limit` 且不写 void、超额文件不被打开;**先收集前缀差异**(缺失 / 类型变 / 截断 / 前缀不符),**每个适用频道**的全文 `content_sha256`(含工作树)与第 ③ 步扫描值不等 -> `stale`(**不写 void**,可重试);相等且有差异 -> 写 void(`prefix_changed`)并抛 `reference_void`;⑤ 末次再查 `void.json` 不存在。写 void 之前重做控制目录完整检查(`control_unsafe` 时零写入);目标已存在 -> `reference_void`(不覆盖);临时文件创建的 EEXIST 与其他写失败 -> `seal_io`(仍是拒绝)。结果只对那一刻成立;新增字节**不进**任何已封存内容;同一 run 要重新封存 -> 新 `seal_id` 再走 `sealRun`。
10. **新增 reason**:`attempt_not_ended`(证明 / 回执 / 租约不符或失效)、`control_unsafe`(控制目录自身或与面的关系不安全,封存目录不安全,id 形状非法)、`seal_exists`(封存目录或 `pass.json` 已存在)、`seal_io`(本模块自身写盘 / 复读失败,或 `link` 之后的同步失败 = 结果未知)、`stale`(封存后活跃面或快照面出现变化)、`pass_missing`(没有 PASS 记录,或句柄不是本模块签发的)、`pass_invalid`(记录或快照字节与 PASS 不符)、`not_sealed`(清单里没有这份内容)、`reference_void`(该 run 的后续引用已作废)。错误口径沿用 §19.17 第 10 条(只有封闭 reason,不传播底层异常;捕获路径不用 `instanceof`,`FsExistsError` 同样沿原型链手工判别并先排除 Proxy)。`fs/util.ts` 的读小文件工具用 `instanceof`,与该口径冲突,故**不放行**,`leakscan/fsio.ts` 自写有界读。
11. **c 块的生产前置**(本块不提供,发布 / 登记接线前必须具备):真实 `AttemptEndPort`(停写证明与租约,覆盖全部适用可写面**和工作树**直到 release)、植入自测与回执(探针与清理、只读夹具)、同一 `SecretSource` 生命周期、真实采集凭据、工作树写操作见证。依赖闸断言 **`src` 里除 `leakscan/` 外没有文件导入 `seal.ts`**;c 落地时只放行其启动器一个文件;b 不签发「登记资格」,发布字节只许来自 `openSealed`。
12. **命名残余**:租约说谎时 `stillHeld()` 之后、`link` 之前的写入窗口(有对照用例:窗口内改活跃面不被发现,但封存字节仍是封存时的那一份);四扫不是原子观察;同一 uid 伪造整套控制目录;控制根被换(检查之后、写入之前)的 TOCTOU;更复杂的挂载布局;失败留下的封存目录(含快照副本)不自动清理;`NodeFs` 真实盘上的崩溃耐久未在真机演练(只在内存模型上);封存一次 = 4 次全扫,大语料可能慢。
13. **与规格的差异 / 补充**:(a) 封存 / 作废的临时记录名固定为 `tmp-<seal_id>` 与 `tmp-void-<id>`;(b) 复读记录不符归 `seal_io`(规格只说拒);(c) 伪造 / 未签发的句柄归 `pass_missing`;(d) `loadPass` 增 `uid` 入参(核属主),不收 `toolRepoRoot`;(e) `sealRun` 增 `maxEntries` 与 `maxFilesBytes`(都只能收紧)与 `limits` 透传;(f) 增 `listSealedFiles`;(g) `live` 含全部适用频道(含工作树),`roots` 只含适用可写面;(h) 拒绝路径上的 `authorizeReference` 成功 / 失败都不改变 `SealedRun`。
14. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-SEAL-CONTENT-DIGEST、M-SEAL-EXCL-CREATE、M-SEAL-FSYNC-FILE、M-SEAL-LINK-NOREPLACE、M-SEAL-FSYNC-DIR-AFTER-LINK、M-SEAL-FSYNC-DIR-BEFORE、M-SEAL-COPY-EXCL、M-SEAL-COPY-CHMOD、M-SEAL-COPY-STABLE、M-SEAL-FSYNC-TREE、M-SEAL-VOID-STICKY、M-SEAL-VOID-CONTROL-CHECK、M-SEAL-VOID-SEALDIR-CHECK、M-SEAL-COPY-BYTE-CAP、M-SEAL-REF-HIT-VOIDS、M-SEAL-REF-STALE-NO-VOID、M-SEAL-REF-PREFIX、M-SEAL-REF-ROOTS、M-SEAL-CONTROL-PERMS、M-SEAL-CONTROL-NO-GIT、M-SEAL-CONTROL-GUARD、M-SEAL-CONTROL-DISJOINT、M-SEAL-CONTROL-ENUM、M-SEAL-FILES-CAP、M-SEAL-SCANNER-VERSION、M-SEAL-FILES-RECOMPUTE、M-SEAL-HANDLE-ISSUED、M-SEAL-LOAD-BIND、M-SEAL-LOAD-DIR-SAFE、M-SEAL-OPEN-DIGEST、M-SEAL-OPEN-DIRS、M-SEAL-LEASE-SURFACES、M-SEAL-LEASE-RELEASE、M-SEAL-SELFTEST-RECEIPT、M-SEAL-ENTRY-CAP、M-SEAL-DIR-EXCL、M-SEAL-HIT-NO-WRITE、M-SEAL-THREE-WAY、M-SEAL-REREAD-RECORDS、M-SEAL-S2-EQUAL、M-SEAL-L2-EQUAL、M-SEAL-STILL-HELD、M-SEAL-LIMITS-SHARED、M-SEAL-REF-READ-METER、M-SEAL-REF-BUDGET-PRECHECK、M-SEAL-FILES-TOTAL-CAP、M-SEAL-PROOF-COPY、M-SEAL-FILES-ENCODE-FIRST。见证落点:`test/leak/seal*.test.ts`、`test/gates/leakscan-deps.test.ts`。

### 19.19 S5.5-c1 实现细则:采集与停写(只增;§0–§19.18 的含义不变,下列为 §19.6「启动器」「停写证明」与 §19.7 P8 的落细;c2 的自测 / 编排 / CLI 不在本段)

1. **范围与取舍**:`src/ports/capture.ts`、`src/adapters/{capture-protocol,capture-helper,capture-spawn,fs-watch}.ts`、`src/leakscan/{capture-map,worktree-watch,attempt-end}.ts`,测试 `test/leak/{cap-env,capture-*,attempt-end,worktree-watch}*.ts`、`test/gates/{capture-deps,net-allowlist,deps}.test.ts`。**不接** CLI、不跑自测、不调 `sealRun`(c2)。kw 没有自己的构建产物(`dist/`),助手入口路径由部署组装处注入 `CaptureSpawnDeps.helperPath`;构建配置未改。**只支持 `run_location: 'local'`**:`remote` -> `unsupported_location`(`assertLocalOnly` / `createAttemptEnd` 构造期;远端两频道的采集待 S5.6 的运行地点 / 密钥送达,命名残余)。`LEAK_REASONS` 只增 `launch_refused`、`capture_failed`、`unsupported_location`。
2. **捕获根与运行目录**:`capture_root` 由调用方给、须已存在,经注入的 `CaptureRootVerifier`(依赖倒置:`adapters/` 不得引 `leakscan/`,依赖闸钉住)核验——实现 `makeCaptureRootVerifier` = 与控制目录**同一套**核验(`verifyControlRoot`:规范路径 / 字面 = realpath / 真实目录 / 0700 / 属主 / 祖先无 `.git` / 不在也不含工具仓库 / 守卫纵深)**加**与控制根、全部面根双向不相交(`verifyDisjoint`;控制根作为 `'control_root'` 伪频道参与);任何抛出一律 `launch_refused`。核验**先于任何写入**。每次运行一个目录 `<capture_root>/<run_id>/`(`FsPort.mkdir` 独占,已存在 -> `refused`;随后 `lstat`:真实目录、0700、属主、`realpath` = 字面路径,记录 dev:ino)。`run_id` 须匹配 `^[a-z0-9][a-z0-9-]{0,63}$`(与封存层同一口径;适配器与助手各校验:助手配置带 `run_id`,且 `run_dir` 必须以它结尾,不符 -> `launch_refused`)。内含 6 个采集根:`stdout.cap`、`stderr.cap`(文件 0600)与 `logs/`、`error_output/`、`batch_artifacts/`、`pr_draft/`(目录 0700)。`data_dir` / `storage_root` / `external_out` 不在捕获根内,仍由扫描的双枚举覆盖。失败 / 拒绝之后留下的运行目录(可能为空或含部分创建物)**不自动清理**(按身份删除需要比创建更强的复核,命名残余,由 owner 处置)。
3. **相对创建(§4.3「真正相对目录句柄」的落法)**:Node 无 openat、主进程不 chdir,所以由独立助手进程 `capture-helper.ts` 做:① `chdir(run_dir)`;② `stat('.')` 的 dev:ino 必须等于主进程建目录后记录并经配置传入的身份,否则 `launch_refused`(进入前被换);③ `realpath('.')` 必须等于预期字面路径且不与工具仓库互含(进入后目录对象被移进工具仓库);④ **相对名** `O_CREAT|O_EXCL|O_NOFOLLOW|O_WRONLY`(0600)建两个文件、`mkdir`(0700)建四个目录并逐个复核类型与权限位(已存在 / 是链接 -> 拒);⑤ `spawn(file, args, {cwd, env: <助手自己的环境>, stdio:['ignore', fdOut, fdErr], detached: true, shell: false})`——子进程的 stdout / stderr 就是刚建好的两个文件,独立进程组(pgid = pid);⑥ 等子进程退出后再等**整个进程组消失**(`kill(-pgid, 0)` 直到 `ESRCH`;`pid` 必须是 > 1 的安全整数才做组探测 / 信号;组消失确认后不再向该 pgid 发信号,防 pgid 复用);超过 `group_wait_ms` 仍未消失 -> SIGKILL 整组、再等 `kill_wait_ms`,报告 `capture_failed`;⑦ fsync 两个 fd、四个子目录与运行目录本身后关闭;⑧ 向 stdout 写**一行固定字段 JSON**(`{v:1, ok, exit_code|null, signal|null, pgid, created:[6 个相对名], group_gone, run_dir:{dev,ino}, ids:{<6 个相对名>:{dev,ino,kind}}}`,失败形 `{v:1, ok:false, reason:'launch_refused'|'aborted'|'capture_failed', group_gone}`;不含路径、不含子进程输出)。助手自己的 stderr 被主进程丢弃。助手由 `capture-spawn.ts` 以**参数数组 + 完整给定的 env** 启动(无 shell):配置是 argv 里的一个 JSON(**不含环境、不含密钥**),子进程的环境就是助手进程的环境(调用方 `child.env` 原样 + 四个目录变量),所以密钥不进 argv。
4. **目录频道的传递**:4 个目录路径经子进程 env 传入,变量名固定 `KW_CAPTURE_LOGS` / `KW_CAPTURE_ERROR_OUTPUT` / `KW_CAPTURE_BATCH_ARTIFACTS` / `KW_CAPTURE_PR_DRAFT`(kw 目前不写这些目录,空目录合法;S5.6 接线时由 kw 使用)。调用方 `child.env` 含任一同名键 -> `refused`(不静默覆盖)。
5. **中止协议**:`signal.aborted` 在入口已为真 -> `aborted`,不建目录、不启助手。运行中收到中止:适配器关闭助手的 stdin(控制管道;助手显式 `resume()` 监听 EOF,主进程崩溃时管道关闭同样触发)→ 助手立即 SIGKILL 整组、等进程组消失、落盘后报告 `aborted`;适配器等助手退出,超过 `helper_abort_wait_ms` -> SIGKILL 助手并返回 `failed`(不能证明组已消失,该运行不可封存)。`launch` 在助手退出之前不返回。助手被外部杀死时它的子进程组可能残留(命名残余;`failed` 已使该运行不可封存)。
6. **`CapturePort.launch` 返回判别联合**:`{kind:'ok', session} | {kind:'refused'} | {kind:'failed'} | {kind:'aborted'}`,不抛、不带路径 / 环境 / 输出;`leakscan/capture-map.ts` 的 `launchCapture` 把它映射为封闭 reason(`refused` -> `launch_refused`;`failed` / `aborted` / 端口抛出的任何值 / 形状不对 -> `capture_failed`)。**子进程非零退出不是采集失败**:`session.outcome.exit_code / signal` 原样带出,该次产物仍要扫描。
7. **`CaptureSession.receipts()`**(与规格的差异:返回 `Promise`,因为复核要做 I/O):只在助手报告 `ok ∧ group_gone ∧ 运行目录身份 = 主进程所建` 之后可用;**每次调用**主进程重新 `lstat` 运行目录(真实目录 / 身份 / 0700 / 属主 / `realpath` = 字面路径)与 6 个根(类型与助手报告一致 / dev:ino 与报告一致 / 文件 0600、目录 0700 / 属主),任一不符 -> 抛无消息无 cause 的 `CaptureFailedError`。`capture_id` = sha256(`kw-capture-v1` ‖ run_id ‖ 频道 ‖ 根 dev:ino ‖ 32 位随机,以 NUL 分隔);6 个互不相同(频道名进摘要,所以即使随机成分相同也互异);随机来源不是 32 位十六进制 -> `failed`。`root_sha256` = sha256(根路径 UTF-8)。`captureReceipts(session)` 另校验 6 个频道齐全 / 频道 id 相符 / `closed` / 64 位十六进制 / 互异,任一不符或抛出 -> `capture_failed`。复核与其后的扫描之间仍可被换:由扫描的读前后 `fstat` 与封存四扫兜底(命名残余)。
8. **工作树写操作见证(`WorktreeWatch`)**:编排器在 `CapturePort.launch` **之前**调 `start(tool_worktree)`(`leakscan/worktree-watch.ts`):先 `enumerateIndependent` 取基准(根必须是真实目录;`files` / `dirs` / `bytes` / `root_sha256` / `meta_sha256`——`meta_sha256` 是对**不带内容摘要**的条目的 `treeDigest`,覆盖路径、类型、dev / ino / mode / nlink / size / mtime / **ctime**(状态变更时间,用户态不能恢复;`StatLite` 只增可选 `ctimeNs`,`NodeFs` 填充,既有语义不变;端口不报 ctime 则 `start` / `unchanged` 失败,不静默降级)/ 链接目标;**不读文件内容**),再开递归监视(`fs.watch(root, {recursive:true})`,macOS FSEvents / Linux inotify)。监视不支持 / 创建出错 -> `launch_refused`(启动前就拒,子进程未启动)。此后任何事件或监视错误都使 `triggered()` 为真且**不复位**;`unchanged()` 重新独立枚举并与基准逐项比较,枚举失败按「已变」。**监视是尽力见证**(事件可能合并 / 延迟),与前后比较、封存四扫叠加,不声称原子;「同长改写并恢复 mtime」在监视流就绪前的窗口里由 ctime 比较抓住(有对照用例);**仅 ctime 也被保持的情形(需特权:改系统时间、直接写底层设备等)不在防护范围**,那时只剩监视事件(尽力见证)。`start()` 里基准测量抛出的任何非封闭值一律 `launch_refused`(不外泄原文)。**与 §7.8 第 1 条的衔接(c2 须知)**:基准的 `meta_sha256` 不含内容,所以不可能等于扫描清单里含内容摘要的 `tree_sha256`;c2 的覆盖对账应比 `files` / `dirs` / `bytes` / `root_sha256`(清单侧同口径),`meta_sha256` 只用于 `unchanged()`。
9. **真实 `AttemptEndPort`(`leakscan/attempt-end.ts`)**:由编排器在会话结束后构造(`createAttemptEnd({run_location, run_id, roots, session, watch, ids})`;根集合必须恰为本地 10 个适用频道,含 `tool_worktree`,每个都是绝对规范路径,否则构造期失败;`remote` -> `unsupported_location`)。`hold(run_id)`:状态位在首个 `await` 之前置位(并发的第二次 / 释放之后再取一律 `attempt_not_ended`);`run_id` 相符;**会话已结束**(`groupAlive()` 必须为 `false`);见证未触发;**重新独立枚举**的工作树与启动前基准相同;枚举期间见证又被触发也拒;`attempt_id` = 注入 `IdSource` 的 32 位十六进制;证明冻结,`surfaces` = 全部适用频道(10 个)的 `sha256(根路径)`,与 `sealRun` 对入参根的校验同口径。端口 / 见证抛出的任何值不传播,一律 `attempt_not_ended`。`stillHeld()` = 状态位仍在持有 ∧ 见证未触发 ∧ 进程组仍不存在(三者缺一即 `false`;抛错按 `false`);`release()` 幂等且不抛。**「release 之前不再启动任何子进程」**:`assertNoLease()`(持有期间抛 `attempt_not_ended`),编排器在每次启动子进程之前调用(c2 接线;依赖闸 / 用例钉住它存在且生效)。**本块不声称能自己证明停写**:租约说谎时的窗口见 §19.18 第 12 条。
10. **依赖闸与检查面的改动(逐条;均不放宽既有禁止集)**:(a) `NET_ALLOW`(`test/helpers/deps.ts`)**只增** `adapters/capture-spawn.ts`、`adapters/capture-helper.ts` 两个文件的 `child_process`;(b) 新增 `FS_ALLOW`:`adapters/capture-helper.ts`(相对名创建 / `chdir` 后的同步系统调用,`FsPort` 没有 openat 语义)与 `adapters/fs-watch.ts`(递归监视,`FsPort` 没有监视能力)可引 `node:fs`;`fs/promises` 仍禁;`deps.test.ts` 的「node:fs 使用者」断言改为恰好这三个文件(`fs/node-fs.ts` + 两个例外);(c) `deps.test.ts` 的「argv / env 只在组合根读取」断言改为恰好 `adapters/capture-helper.ts` 与 `cli/bin.ts`(助手是独立进程入口,argv / env 是它与 `capture-spawn` 之间的私有协议,不是 kw 配置);(d) 新增 `gates/capture-deps.test.ts`:`adapters/` 全部文件不引 `leakscan/`(含负例)、助手 / 启动方 / 监视 / 协议的导入集合恰在允许集内、`child_process` 只取 `spawn`(与 `ChildProcess` 类型)且固定 `shell: false`、助手只在自己是进程入口时运行;(e) `net-allowlist.test.ts` 增正负例(同目录 / 子目录同名 / 其他目录仍红;例外文件引其他网络 / 子进程模块仍红;`netImportHits` 只豁免各自模块);(f) `test/helpers/real-process.ts` 增 `spawnNodeForCapture`(**只能**启动 `process.execPath`,强制 `shell: false`;`offline.test` 钉住的「谁引用 real-spawn」不变);(g) `leakscan/control.ts` 的 `verifyDisjoint` 入参类型放宽为 `ChannelId | 'control_root'`(行为不变);(h) `mcp-deps.test.ts` 的「`process.stdin` / `process.stdout` 只在组合根」断言放行**恰好两个路径**:`cli/bin.ts` 与 `adapters/capture-helper.ts`(助手是独立进程的组合根:stdin = 控制管道、stdout = 报告行;精确路径匹配,不用通配;有负例:其他 adapters 文件、同名后缀 / 子目录文件用它们仍红),`capture-deps.test.ts` 另钉 `child_process` 的每一处引用都是可解析的具名导入(默认 / 命名空间 / 动态 / require 一律红)。
11. **命名残余**:助手 `chdir` 之前目录已被换 -> 身份比对拒绝;`chdir` 之后、建文件之前目录对象被移入工具仓库 -> `realpath` 复核挡大部分,剩极小窗口;同一 uid 的并发对手在助手内部步骤之间替换已创建对象;子进程 `setsid` 逃出进程组后仍写 fd(kw 子进程不这么做);pgid 复用(组消失确认后不再发信号,确认前的窗口极小);助手 / 适配器被外部 SIGKILL 时子进程组残留;失败后留下的运行目录不自动清理;`remote` 两频道的采集;真实监视的事件延迟(尽力见证);`fs.watch` 递归在个别文件系统(网络盘等)上可能不可靠(此时 `launch_refused` 或事件缺失,后者由前后比较与四扫兜底);本块只在 macOS / Linux 上有真机用例,其余平台未演练。
12. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-CAP-RELATIVE-EXCL、M-CAP-IDENTITY、M-CAP-REALPATH、M-CAP-GROUP-WAIT、M-CAP-GROUP-KILL、M-CAP-ENV-RESERVED、M-CAP-VERIFY-BEFORE-WRITE、M-CAP-RUNDIR-EXCL、M-CAP-ID-DISTINCT、M-CAP-RECHECK、M-CAP-LOCAL-ONLY、M-CAP-WATCH-RECURSIVE、M-CAP-WATCH-REFUSE、M-CAP-WATCH-STICKY、M-CAP-WATCH-CTIME、M-CAP-ATTEMPT-SURFACES、M-CAP-HOLD-ENDED、M-CAP-HOLD-WATCH、M-CAP-STILLHELD。

### 19.20 S5.5-c2 实现细则:植入自测、编排器与 `kw leak-scan` CLI(只增;§0–§19.19 的含义不变,下列为 §19.6「植入自测」「顺序」与 §19.12 ③ 的落细与订正)

1. **范围**:`src/leakscan/{selftest,runner}.ts`、`src/cli/leak-scan.ts`、`src/adapters/capture-probe.ts`;`words.ts` 增 `markerOnlyVocabulary` / `isProductionVocab`;`scan.ts` 增 `scanOneSurface`;`types.ts` 增 reason `selftest_failed`、`worktree_changed` 与封闭细节 `SELFTEST_DETAILS`(`crossed` / `missed` / `residue` / `fixture` / `probe`);`ports/capture.ts` 增 `PROBE_ENV_OF` / `PROBE_FILE`;`adapters/capture-spawn.ts` 的 `spawn` 依赖改可选(缺省取 `node:child_process`,使 `cli/bin.ts` 不直接引子进程模块);`cli/host.ts` 增可选 `leakScan`。仅支持 `local`;`remote` 返回 `unsupported_location`、零写入。
2. **与规格的差异(逐条)**:(a) 探针子进程是 `adapters/capture-probe.ts`(经 `probe_entry` 注入),不是 §7.3 写的 `dist/leakscan/probe-child.js`——`leakscan/` 禁止出现 `process` 标识符,而 `deps.test.ts` 的 `process.env` 文本闸要求持有该文本的文件列入名单,故独立成适配器文件并列入 `FS_ALLOW`;(b) 只读夹具(`tool_worktree` 位置)在探针运行目录内现场物化,不随包发布;(c) §7.8.1 中「工作树被改」按 §7.9.1 报 `worktree_changed`,不是 `selftest_failed`;(d) 基线内容扫描在启动子进程**之前**命中时直接返回 HIT、不启动;(e) `external_out` 是 CLI 旗标(配置里没有该键),`data_dir` / `storage_root` 取自配置。
3. **自测**:探针经与生产**同一个** `CapturePort.launch` 启动;子进程向 stdout / stderr 与 4 个 `KW_CAPTURE_*` 目录各写本频道标记;3 个树频道的探针目录与只读夹具建在探针运行目录内。每个标记用 marker-only 词表**单独**扫描:他频道出现 = `crossed`,本频道缺失 = `missed`(夹具 = `fixture`);生产根探针在 `data_dir` / `storage_root` / `external_out` 各写 `.kw-probe-<32hex>`,扫真实面,每根恰 1 个标记命中且路径摘要 = `sha256(相对路径).slice(0,16)`;`tool_worktree` 清单项须等于扫描口径基线,否则 `worktree_changed`;清理后逐个核 `ENOENT`,否则 `selftest_failed{residue}`。标记同时在生产词表内,故任何残留都会在生产扫描里留下 `word:synthetic_marker:raw` 命中。`launch_refused` 时不清理(目录非自建)。回执 `{run_id, completed:true, probed:[9 个可写本地频道], readonly_fixture_hit:true, probes_removed:true}`。
4. **词表隔离**:`isProductionVocab` 由模块私有 `WeakSet` 判定(仅 `loadWordSources` 登记);`sealRun` 与 `runSealed` 对非生产词表以 `words_missing` 拒绝;`markerOnlyVocabulary` 只许 `selftest.ts` 引用(依赖闸钉住,含负例)。
5. **编排顺序(`runSealed`)**:位置检查 -> 生产词表(含标记)-> `watch.start` -> 基线内容扫描 -> 采集启动(经 `attempt.assertNoLease()` 包装的端口)-> `createAttemptEnd` -> `captureReceipts` -> `runSelfTest` -> 封前工作树双检 -> `sealRun` -> 封后工作树双检 -> 结果。结果为 passed / hit / failed(封闭 reason)。**工作树双检**(§7.9.1)两个同口径检查须同时通过:扫描器 `tree_sha256` / `content_sha256` 相等(启动前 vs 出结果前)**且** `WorktreeWatch.triggered()===false` 与 `unchanged()===true`;任一不符 = `worktree_changed`。
6. **封后残余**:封后检查发现工作树被改时,PASS 记录可能已落盘;此时对外报告 `worktree_changed`,调用方不得以该次运行的 `pass.json` 作为通过依据(`verify` 仍只校验封存字节本身)。
7. **脱敏**:任何异常经 `closedFailureOf` 只出封闭 reason(`ISSUED` 的 `WeakMap` 之外的异常一律 `internal`),细节仅 `selftest_failed` 带封闭枚举。
8. **CLI**:`kw leak-scan run --config --samples --capture-root --control-root --tool-worktree --external-out --run-id -- <build|eval|eval-judge> ...` 与 `kw leak-scan verify --control-root --run-id --seal-id`。用法错误退出 2、stderr 恰为 `error: E_CONFIG {"path":"argv","reason":"leak_scan_usage"}`。run 单行 JSON:passed 退出 0(`{outcome,run_id,seal_id,pass_sha256,child_exit_code}`),hit 退出 3(`E_LEAK_SCAN_HIT`,hits 只含 channel_id / rule_id / offset / path_sha256_16),failed 退出 3(`E_LEAK_SCAN_FAILED {"reason"}`)。子命令参数 = `[...前缀, sub, '--config', configPath, ...rest]`;子进程环境只含 `PATH HOME TMPDIR LANG LC_ALL` 与配置里点名的密钥 / 端点变量名。PathGuard 用 `allowInsideGit:false`。
9. **装配假设**:`cli/bin.ts` 以与自身同目录结构的 `adapters/capture-helper<ext>` 与 `adapters/capture-probe<ext>` 作为助手 / 探针入口,假定构建产物把二者放在 bin 的同级布局。真实构建仍停在 `port_not_wired`(不读真实密钥、不联网)。
10. **依赖闸改动(均不放宽既有禁止集)**:`FS_ALLOW` 增 `adapters/capture-probe.ts`;`process.env/argv` 命中名单增该文件;child_process 否定名单增 selftest / runner / `cli/leak-scan.ts` / `cli/bin.ts`;`leakscan-deps` 增:`markerOnlyVocabulary` 仅 selftest 引用、cli 对 leakscan 只引 `runner.js`、`seal.ts` 无 leakscan 之外的引用者。测试辅助 `test/leak/durable-fs.ts` 增 ctime(工作树见证需要,纯增量)。
11. **锚点**(变异表由验收方出):M-LEAK-REASON-CLOSED、M-CLI-REDACT、M-SELFTEST-PROD-VOCAB、M-SELFTEST-SEAL-PROD-VOCAB、M-SELFTEST-REAL-CAPTURE、M-SELFTEST-CROSSED、M-SELFTEST-MISSED、M-SELFTEST-PROD-ROOT、M-SELFTEST-WORKTREE-COVERAGE、M-SELFTEST-PROD-CLEANUP、M-SELFTEST-PROBE-CLEANUP、M-RUN-LOCAL-FIRST、M-RUN-PROD-VOCAB、M-RUN-WORKTREE-WITNESS、M-RUN-WORKTREE-CONTENT、M-RUN-NO-LAUNCH-UNDER-LEASE、M-RUN-POST-SEAL-CHECK。

### 19.21 S5.2b-1 实现细则:运行计划与 build 估算落盘(只增;§0–§19.20 的含义不变,下列为 §19.2 G9「估算口径」、§19.9 P9 与 §19.16 第 1 / 7 条的落细;S5.2b 拆为 -1 / -2 / -3,S5.2c 拆为 -1 / -2,本段只含 -1)

1. **范围与不变边界**:`src/realcorpus/{run-plan,estimate-report}.ts`(纯函数,零 IO)、`src/cli/estimate-report-out.ts`(组合根层的落盘)、`estimateBuild` 返回增 `calls:{extract, verify}`(只增字段)、`kw build --estimate --write-report`(real)。**不做**:eval / 质量批估算、登记、额度、任何读 grant / 预算 / 验收 / 质量报告 / key / 端点 / 另三个 pin(H1);生产 real 真发送仍恒停 `port_not_wired`,不碰 `BudgetPort`(H2);已发布的 schema、行、op 不改(H3);默认路径(不带 `--write-report`)与 §19.16 第 1 / 7 条的 stdout 键集、退出码、零写入逐字节不变(H4 / H5:端点四项事实恒 `unconfirmed`,仍只在 stdout)。
2. **`kw_run_plan:1` / `build` 计划**(严格键集,规范 JSON;摘要 = sha256(规范 JSON)):`kw_run_plan`、`kind:'build'`、`corpus_lock_sha256`(= 估算入口读到并已核对的语料锁带外摘要)、`adapter`、`protocol`(非网关为显式 `null`)、`wire_version`、`models:{extract, verify}`、`prompt_versions:{extract, verify}`、`templates_sha256:{extract, verify}`(KW5 ext2 新增:抽取系统提示词 `extractSystemOf(配置)` 与核对系统提示词 `JUDGE_SYSTEM` 全文的 sha256,各 64 位小写 hex,与估算 / 真实请求同源;提示词随配置变化时摘要随之变化,owner 签字的预算绑定计划摘要,所以必须进计划)、`chunker_version`、`output_caps:{extract, verify}`、`retry_max_attempts`、`calls:{extract, verify}`、`tokens:{extract, verify, curate:0, per_pass, worst}`。**含估算数值**:提示词文本 / 上界公式 / 切块变化都会改变摘要,旧的预算确认随之失效。不含路径、时间、主机名、端点 URL(计划与端点解耦)。`per_pass = extract + verify`,`worst = per_pass × retry_max_attempts`,BigInt 精确,超出安全整数 -> `E_CONFIG{path:'run_plan.tokens', reason:'overflow'}`;入参任一字段形状不符 -> `E_CONFIG{reason:'bad_value'}`。**订正说明(只是写明,不改既有行为)**:§19.16 stdout 的 `estimate` 是单趟值(每个计划调用只计一次),不是 G9 所说的「计划调用数 × `retry_max_attempts`」上界;该上界是计划里的 `tokens.worst`。stdout 数值不变。
3. **`kw_estimate_report:1`**:键集 `{kw_estimate_report:1, kind, plan_sha256, plan, required:{min_build_max_tokens = plan.tokens.worst}, note:'not_a_budget_confirmation'}`,规范 JSON + 结尾换行。**字节只由计划决定**:不含 `limits` / `over`(含 `daily`;预算数值与超限判定只走 stdout)、端点事实、公开例外说明、时间戳;因此 owner 按报告改了预算数值后重跑不冲突。文件 = `D/eval/estimate-build-<plan_sha256>.json`(名字只由摘要决定,不收用户路径;`build` 永不与 `estimate-deviation-<build_id>.json` 碰撞)。
4. **落盘**:位置守卫沿用答题账本目录的口径:`checkOutput`(工具仓库 / git 树 / 符号链接祖先)、与每个语料根的字面 / realpath / 大小写 + NFC 折叠三种重叠检查(`E_PATH_OVERLAP{what:'estimate_report'}`)、私有目录 0700、父目录与 `data_dir` 的目录项同步。写入 = 临时文件(`.tmp-<随机>`,create_excl 0600、写全、fsync)-> `link` 到目标(不覆盖)-> `fsyncDir` -> 尽力删除**自己的**临时文件;目标只由 `link` 一步出现,不存在「半份报告」,他人的 `.tmp-` 残留不被读取也不被清理。目标已存在:叶子检查(常规文件 / 属主 / 权限不宽于 0600,否则 `E_PATH_LEAF`)后读回逐字节比对,相等 = `written:false`(**零写入,含不做 `fsyncDir`**),不等 = `E_REAL_CORPUS_GATE{reason:'report_exists_mismatch'}`(退出码 3),**不删不覆盖**。并发两个进程写同名:`link` 只有一个成功,另一个读回比对相等 -> `written:false`。已存在的目标只读不改,故不做追加路径的单链接检查(并发发布方在 `link` 与删临时名之间会让链接数短暂为 2)。
5. **旗标**:`kw build --estimate --write-report`。单独的 `--write-report` -> 参数错(`E_CONFIG{reason:'write_report_requires_estimate'}`,退出码 2,在读配置之前);非 `corpus: real` 带旗标 -> `E_REFUSED{reason:'write_report_real_only'}`(退出码 3);`--rebuild` 的既有拒绝不变。写端口 `ReportSink{commit(plan)}` 是 `estimateRealCorpus` / `runRealEstimate` 的**独立可选末位参数**,不是 `EstimateEnv` 的成员(五键能力面与 `assertEstimateEnvKeys` 不变);不带写端口时不构造计划、不出现 `report` 结果字段。stdout 键集不变;结果走 stderr 的一行固定文本 `report written` / `report unchanged`(无路径)。上限超出(退出码 4)时报告照样落盘。
6. **命名残余**:(a) 带旗标的路径是**新写路径**,不再「零写入」(§19.16 第 1 条的「零写入」只针对默认路径,该条不改);(b) 掉电后 `eval` 目录项与已发布目标的持久化依赖 `fsyncDir`,`NodeFs` 真实盘上未做崩溃演练(只在内存模型上);(c) 同 uid 能伪造或预置报告文件 / 目录(与 §19.18 同一信任边界);(d) 报告只是估算上界,不是预算确认:真实花费 ≪ 上界(未计缓存命中、候选实际少于上限),owner 取数值时须 ≥ `worst`;(e) 计划不含端点:换端点失效由审批与额度身份承担(S5.2c)。
7. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-RUNPLAN-PLAN-RETRY-MULT、M-RUNPLAN-PLAN-INCLUDES-ESTIMATE、M-RUNPLAN-PLAN-FIELD-COVERAGE、M-RUNPLAN-PLAN-NO-PATH-TIME、M-RUNPLAN-REPORT-IDEMPOTENT、M-RUNPLAN-REPORT-NOCLOBBER、M-RUNPLAN-REPORT-LINK-PUBLISH、M-RUNPLAN-REPORT-LOCATION、M-RUNPLAN-REPORT-LIMITS-OUT、M-RUNPLAN-DEFAULT-ZERO-WRITE、M-RUNPLAN-SINK-NOT-IN-ENV、M-RUNPLAN-WRITE-REPORT-REAL-ONLY。
8. **ext2 修订注记(只增)**:`build` 计划新增必填键 `templates_sha256{extract, verify}`(抽取 / 核对系统提示词全文的 sha256,64 位小写 hex,严格键集)。缺该键的旧 `build` 计划一律拒绝(`E_CONFIG bad_value`,fail-closed),已签的预算确认须按新计划重签。**版本键仍是 `kw_run_plan:1`、不升**:该键由 build / eval / synthetic 三种 kind 共用,升版会改变另两种计划的摘要并作废已签的合成批计划;而旧 build 计划本来就因缺该键被拒,没有需要兼容的存量。run-plan.test.ts 钉住缺失 / null / 63 / 65 位 / 大写 / 缺子键的负例。

### 19.22 S5.2b-2 实现细则:eval 估算与落盘(只增;§0–§19.21 的含义不变,下列为 §19.2 G9「估算口径」、§19.5 与 §19.16 续三的落细;S5.2b 拆为 -1 / -2 / -3,本段只含 -2)

1. **范围与不变边界**:`kind:'eval'` 运行计划(`src/realcorpus/run-plan.ts` 增 `EvalPlan` / `evalPlanOf`,版本键仍是 `kw_run_plan:1`,只增 `kind`;`build` 计划与 build 报告的字节不变)、`src/realcorpus/{eval-estimate-gate,build-report-check}.ts`、`src/eval/estimate-input.ts`(题集投影)、`src/eval/freeze.ts` 只增 `verifyEvalLockForEstimate`、`src/cli/{real-eval-estimate,eval-estimate-args}.ts`、`kw eval --estimate [--write-report]`(real)。落盘复用 §19.21 的 `writeEstimateReport` / 位置守卫 / `link` 发布 / 幂等 / 冲突语义(`ReportSink` 与 `renderEstimateReport` 只扩成对 `RunPlan` 泛化)。**不做**:完整闸、grant、预算、控制脚本、标准答案、额度、登记;生产 real `kw eval`(不带 `--estimate`)仍恒停 `port_not_wired`,不碰 `BudgetPort`(H2);已发布 schema / 行 / op 不改,`eval` 锁**不升 v3**(H3);不读 key / 端点 / 另三个 pin,不发网络(H1)。默认(不带新旗标)的 `kw eval` 与 `kw build` 路径逐字节不变;`evalArgsOf` 返回值不变(其内部的两个旗标校验辅助被提为导出函数,行为相同)。
2. **`eval` 计划**(严格键集,规范 JSON;摘要 = sha256(规范 JSON)):`kw_run_plan`、`kind:'eval'`、`build_plan_sha256`、`eval_lock_sha256`(= 锁字节摘要)、`arms:{model_id, budget:{max_tool_calls, max_read_chars}}`、`answer_model`、`wire_version`、`protocol`(非网关为显式 `null`)、`answer_prompt_version`、`output_cap_tokens`、`output_max_bytes`、`retry_max_attempts`、`sample_size`、`rounds`(= `max_tool_calls + 1`)、`attempts_k`、`tokens:{answer_wiki, answer_control, judge, per_attempt, worst_per_attempt, worst_total}`。**`attempts_k` 是契约常量 3(§19.5),不取配置、不由调用方给**;`judge` 恒 0(`eval_judge` 桶恒空,判分在本地)。`answer_wiki` / `answer_control` 是**单次尝试**(`retry_max_attempts = 1`)的两臂估算(调用既有 `estimateAnswerWiki` / `estimateAnswerControl`,上界端口 `wireInputUpperBound`,模型取全部角色模型名与答题模型名的最大字节数);`per_attempt` = 二者之和;`worst_per_attempt = per_attempt × retry_max_attempts`(估算函数对重试次数线性,故与「直接用真实重试次数估算」逐一相等,测试有独立核对);`worst_total = worst_per_attempt × 3`。BigInt 精确,任一层越过安全整数 -> `E_CONFIG{path:'run_plan.tokens', reason:'overflow'}`;入参形状不符 -> `E_CONFIG{reason:'bad_value'}`。含估算数值(提示词 / 上界公式 / 题集 / 锁变化都会改摘要)。不含路径、时间、主机名、端点 URL。
3. **`build_plan_sha256` 的来源与核对**:`FreezeLockV1` / `V2` 都不含该字段,往锁里加属题集锁 v3 契约变更,**本块不做**。`kw eval --estimate` **必带** `--build-plan-sha256 <64 位小写 hex>`(缺 / 形状错 -> `E_REFUSED{reason:'build_plan_required'}`,在读配置之前;闸自己也核一次)。读 `D/eval/estimate-build-<该摘要>.json`(上一块落盘的报告,不枚举目录):叶子检查(常规文件 / 属主 / 权限不宽于 0600,否则 `E_PATH_LEAF`)+ `readControlledOutsideRoot` 受控读取(位置在语料根之外、打开后复核);缺失 -> `E_REFUSED{build_report_missing}`;之后**纯核对**(`verifyBuildReport`):由文件里的 `plan` 经 `buildPlanOf`(重新校验形状与派生值)与 `renderEstimateReport` 重新渲染,**与文件字节逐字节相等**(规范排版 / 键集 / `required` / `note` / 结尾换行任一不同即拒);`planDigest(plan)` = 文件名摘要 = 参数摘要;`kind = 'build'`;`plan.corpus_lock_sha256` = 已验证的语料锁摘要(= eval 锁里的 `corpus_lock_sha256`)。任一不符 -> `E_REFUSED{build_plan_mismatch}`。**不**重算语料(那是 S5.2c 的 `PlanRecomputer`,`plan_changed` 的位置)。
4. **题集投影**:`projectQuestionsForEstimate(bytes, lock)`:先核字节摘要等于锁的 `questions_sha256`(不符 `E_EVAL_FREEZE{questions_digest}`,不解析),再严格解析(沿用 `parseQuestions`),题数必须等于锁的 `sample_size`(`sample_size_mismatch`);**只返回 `{count, question_max_chars}`**(最长问题的 UTF-16 码元数),标准答案 / `fact_key` / `value` / `source_ref` / 问题文本在解析边界之后即丢弃,返回类型里没有它们。估算入口**不**核标准答案摘要、语料清单、对照脚本摘要(这些输入不读;真跑前仍由 `verifyFreeze` 承担)。
5. **题集锁核对(只验锁自身)**:`verifyEvalLockForEstimate`:摘要文件(`lock_digest`)-> 形状(`parseLock`)-> 必须是 v2 且 `corpus_lock_sha256` = 已验证的语料锁摘要(`questions_unconfirmed` / `corpus_lock_mismatch`)-> 真调用前自检(`owner_confirmed_real`、门槛无 `null`、种类与样本下限)。答题模型必须等于锁的 `arms.model_id`(缺 `model.models.answer` -> `E_CONFIG_HALF`;不等 -> `E_EVAL_ARMS`)。
6. **估算闸 `assertRealEvalEstimateGate`**:= §19.16 的 build 估算闸(G1 两项纯配置检查、`verifyRealCorpus` G2–G5 / G7、配置与语料锁的 G8)+ 三个题集输入的 G8 受控读取(`E_REAL_CORPUS_GATE{eval_input, part}`,`part` 形如 `lock_missing`)+ 上两条 + build 报告核对。三个题集输入路径不得**字面**等于 grant / 验收 / 预算 / 质量报告四个受控记录路径(`control_in_root`;只比字面,不探测那些文件)。入参里没有 grant / 验收 / 预算 / 质量 / 控制脚本 / 凭据 / 端点的路径、摘要或端口;模块图里没有 `realcorpus/{gate,records,bindings,budget,quality,eval-lock}` 与 `cli/{estimate-report-out,eval-run,real-gate,compose}`(依赖闸钉住;`cli/real-estimate.ts` 的账本读取代码在闭包里但本入口不调用,不读账本由 fs 录制用例钉住)。品牌 `RealEvalEstimatePass`。
7. **旗标与互斥**:`kw eval --estimate --config … --questions … --eval-lock … --eval-lock-sha256 … --build-plan-sha256 <hex> [--write-report]`。`--control-script` / `--eval-max-tokens` / `--out` 出现即拒(`E_REFUSED{estimate_flag_clash, flag}`,在读配置之前);缺 `--questions` 等必带旗标 -> `eval_args_missing`;非 `corpus: real` -> `E_REFUSED{eval_estimate_real_only}`(读到配置之后);`--write-report` 或 `--build-plan-sha256` 不带 `--estimate` -> 参数错(`E_CONFIG{write_report_requires_estimate | build_plan_requires_estimate}`,退出码 2,在读配置之前)。入口只收 `EstimateEnv`(精确五键,`assertEstimateEnvKeys` 同一份);写端口 `ReportSink<EvalPlan>` 是独立的可选末位参数,不是入口能力;变量名冲突检查 `assertEstimateNamesDisjoint` 与 build 估算共用(先于任何 env 读取)。
8. **零读取矩阵(real `kw eval --estimate`)**:读 `KW_REAL_PIN_LOCK`(唯一的 pin);配置、语料锁、语料导出目录(`verifyRealCorpus`)、eval 锁、锁摘要文件、题集(只经投影)、一份 build 报告;**不**读 / 不打开 / 不探测:另三个 pin 及其文件、判定质量报告 / 对集、控制脚本、账本、`api_key_env` / `endpoint_env` 变量;不枚举 `data_dir`;传输 / 适配器工厂、网络、子进程 0;写入默认 0,带 `--write-report` 仅一次受守卫的报告写。
9. **报告**:`D/eval/estimate-eval-<plan_sha256>.json`,键集 `{kw_estimate_report:1, kind:'eval', plan_sha256, plan, required:{min_eval_max_tokens = worst_total, per_attempt_max_tokens = worst_per_attempt}, note:'not_a_budget_confirmation'}`,规范 JSON + 结尾换行;字节只由计划决定(不含 `limits` / `over` / 端点事实 / 时间戳;owner 改预算数值后重跑不冲突)。stdout 键集:`estimate_scope:'eval'`、`eval_plan_sha256`、`build_plan_sha256`、`sample_size`、`rounds`、`attempts_k`、`answer_wiki_tokens`、`answer_control_tokens`、`per_attempt_tokens`、`worst_per_attempt_tokens`、`worst_total_tokens`、`over:{call}`、`endpoint_facts`、`public_exception_note`、`note`;`over` **只含 `call`**(`--eval-max-tokens` 在估算入口不接受,今日已计需读账本,均不在本入口);`call` 超限时退出码 4,报告照样落盘。结果走 stderr 一行 `report written` / `report unchanged`。
10. **`draft` 字样**:`estimateAnswerWiki` / `estimateAnswerControl` 返回的 `status:'draft'` 保持原样(函数与其返回值不改);落盘报告只引用其数值,不含 `status`。「草案」在 `eval_plan` 摘要被预算确认绑定(S5.2c)之后才成为 G9 的输入。
11. **命名残余**:(a) 三个题集输入的「不得等于受控记录」只比字面路径,同 uid 的硬链接 / 符号链接别名不在防护内(与 §19.18 同一信任边界);(b) 估算不核标准答案 / 语料清单 / 控制脚本摘要,锁里这些字段的真伪由真跑前的 `verifyFreeze` 承担;(c) 估算不读账本,故不判日额度;(d) 报告只是估算上界,不是预算确认。
12. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-EVALEST-RETRY-MULT、M-EVALEST-K-THREE、M-EVALEST-REPORT-LIMITS-OUT、M-EVALEST-PROJECTION、M-EVALEST-QUESTIONS-DIGEST、M-EVALEST-LOCK-DIGEST、M-EVALEST-LOCK-CORPUS-BOUND、M-EVALEST-LOCK-REAL-USABLE、M-EVALEST-BUILD-PLAN-REQUIRED、M-EVALEST-BUILD-REPORT-BYTES、M-EVALEST-BUILD-DIGEST、M-EVALEST-BUILD-CORPUS、M-EVALEST-INPUT-NOT-PROTECTED、M-EVALEST-FLAG-CLASH、M-EVALEST-REAL-ONLY、M-EVALEST-ZERO-READ、M-EVALEST-DEFAULT-ZERO-WRITE。

### 19.23 S5.2b-3 实现细则:attempt 登记库(只增;§0–§19.22 的含义不变,下列为 §19.8 / §19.10「登记以 attempt 为单位」、§19.5「最差一次」与 §19.20 第 8 条的落细;**只交付库**:不改任何现有 CLI 的参数与行为,不接 `kw build` / `kw eval` / `kw leak-scan`,不碰 `wireModel` 与管线;节号为占位,以合并序重排)

1. **范围与不变边界**:`src/registry/{records,store,attempt,aggregate,flags,index}.ts`、`src/fs/publish-once.ts`、`src/leakscan/registry-root.ts`、错误码 `E_REGISTRY`(退出码 6,只带 `reason` 封闭枚举:`root` / `start_io` / `io` / `input` / `run_id_reused` / `write_once` / `chain` / `entry` / `record` / `attempt` / `current` / `flag_missing` / `flag_duplicate` / `flag_value` / `run_id_mismatch` / `root_mismatch`;不带路径、记录内容或原异常消息)。**不做**(归 S5.4 前的「真跑接线块」):`kw build` / `kw eval` 的必带 `--run-id` / `--registry-root`、`kw leak-scan run` 对子命令行的核对、`wireModel` 的 `attempt` 必带参数与管线逐笔 `attempt` 检查、k = 3 编排、报告输出。登记库在 `registry/` 之外**零导入者**(依赖闸钉死;接线块才许放行并改该闸)。不写 `data_dir`、不改主账本 / 答题账本 / 封存记录;不读 key、不真调模型、不发网络请求;生产 real 仍恒停 `port_not_wired`。
2. **位置与信任根**:登记根 `registry_root` 是新输入,**不进配置文件**;由注入的 `verifyRoot` 核验,**每个公开入口开头核一次**(不沿用旧结论),失败 `E_REGISTRY{root}` 且零 fs 变更。规则在 `leakscan/registry-root.ts`(`makeRegistryRootVerifier`):与控制目录 / 捕获根同一套 `verifyControlRoot`(规范绝对路径 / 字面 = realpath / 真实目录 / 0700 / 属主 = uid / 祖先无 `.git` / 不在也不含工具仓库 / 守卫纵深),并与**全部扫描面根、控制根、捕获根**双向不相交(`verifyDisjoint`)。理由同 §19.6:封存后唯一允许写入的是固定字段的登记事件,登记若在活跃面内会使封存陈旧。核验器抛出的任何值只收成 `root`,不外传。
3. **布局与写一次**:`<registry_root>/<run_id>/{start.json,result.json,scan.json}`(`run_id` 沿用 §19.18 的 `RUN_ID_RE`),目录 0700、文件 0600。每个文件**写一次**:临时文件 `.tmp-<随机>`(create_excl 0600、写全、fsync)-> `link` 到目标(不覆盖)-> `fsyncDir`(文件所在目录)-> 尽力删本次自己的临时名;新建 `<run_id>` 目录后同步登记根的目录项。该步骤由 `fs/publish-once.ts` 提供(与 `cli/estimate-report-out.ts` 的发布步骤同形;后者保持原文不动以保住 §19.21 的锚点位置)。目标已存在:读回逐字节比对,相等 = 幂等(返回前再同步一次目录),不等 = `run_id_reused`(start)/ `write_once`(result / scan);**永不覆盖、不删除**。已存在的 `<run_id>` 目录若非本人名下 0700 真实目录 -> `entry`。
4. **三类记录**(`kw_attempt_registry:1`,规范 JSON + 换行,键集严格相等,读写共用同一个校验函数;每份带 `self_sha256` = 其余字段规范 JSON 的 sha256;链接用整份文件字节的 sha256;不存 URL / 凭据 / 语料引文):
   - `start`:`run_id` `kind`(build / eval)`run_location` `model` `adapter` `protocol` `wire_version` `endpoint_origin_sha256` `corpus_commit_sha` `corpus_lock_sha256` `eval_lock_sha256`(build 恒 null,eval 必为摘要)`prompt_versions` `started_at` `budget_confirmation_ref{quota_id, plan_sha256, confirmation_sha256}` `public_exception_authorized`(恒 true)`endpoint_facts`(恒为代码常量「公开例外事实表」,四个 `unconfirmed`;读入时按规范 JSON 与常量比对,不等即拒)`gates`(逐项恒 `passed`)`tool_version` `tool_commit_sha`。终态字段不在 start。
   - `result`:`run_id` `start_sha256` `terminal`(completed / aborted / budget_exhausted / failed)`tokens_charged`(非负整数)`outcome`(按 kind 的固定标量白名单:build = `{published, failed_ratio_ok}`;eval = `{passed, identity_proof ∈ ok / failed / absent, thresholds_passed(逐门槛布尔,非空)}`)`ended_at`。
   - `scan`:`run_id` `start_sha256` `result_sha256`(null = 封存时进程未留下终态)`leak_scan{verdict ∈ pass / hit / failed / absent, seal_id, pass_sha256, surfaces[]}`(pass 必带封存号 / 通过摘要 / 非空面;absent 两者皆无;非 pass 不带通过摘要)`run_verdict` `verdict_inputs_sha256`(`{result_sha256, leak_scan}` 的规范摘要)`at`。
   - 任一字节翻转 -> 非法 UTF-8 / 非法 JSON / 非规范编码 / 形状不符 / 自摘要不符,统一 `E_REGISTRY{record}`(穷举 + 随机属性测试);超过 64 KiB -> `record`。
5. **`computeRunVerdict(kind, result|null, leak_scan)`**:纯函数,**唯一的判定出口**。`pass` 当且仅当 终态 = completed ∧ 按 kind 的 `outcome` 全真(eval 另 `identity_proof = ok` 且逐门槛全真、非空)∧ `leak_scan.verdict = pass` 且带封存号 / 通过摘要 / 非空面;任一缺(无终态、未知取值、形状不符)-> `fail`。不提供聚合「通过」字段之外的第二个出口(§19.3)。写 scan 时 `run_verdict` 由本函数派生(不收调用方的值);聚合读回时**重算并核对**,存盘值只是缓存,不等 -> `chain`。
6. **`AttemptStarted` 能力**:`registerAttemptStart(deps, input)` 只在 `start.json` 已持久化(含 `fsyncDir`)后返回;任何 I/O 失败 -> `E_REGISTRY{start_io}` 且**不返回能力**(没有能力 = 发送路径拿不到凭证 = 零请求)。品牌类型 + 模块私有 `WeakSet`(仿 `Provenance`):结构相同的字面量 / 序列化往返 / 原型派生 / 冻结克隆都不被承认;`assertAttemptCurrent(cap, run_id)` 对未签发 / 跨 run 抛 `E_REGISTRY{attempt}`(管线侧映射为内部 `denied{layer:'attempt'}`、不落账、对外沿用既有 `E_BUDGET_VETO{attempt_in_<阶段>}`,不新增外部错误形态——映射与顺序 attempt -> 来源标签 -> 出站扫描 -> 预留 -> 适配器的接线属真跑接线块)。`started_at` 由调用方在组合根读一次时钟后放进 `input`,本模块任何地方都不取时间(依赖闸钉死:`registry/` 与 `publish-once.ts` 不出现 `Date` / `process`);同进程重试装配传同一份 input,读回字节全等 -> 幂等重新签发;不等 -> `run_id_reused`。崩溃后**不续写旧 attempt**:重启 = 新 `run_id`,旧的留作失联。两个进程抢同一 `run_id`:`link` 单赢,败者读回不等即拒。**可执行证明**:对 start 写路径的每个 fs 操作点(失败 / 崩溃各一轮,枚举),没拿到能力 -> 请求数 = 0、账本预留行 = 0;拿到能力 -> 断电重启后 `start.json` 仍在。
7. **`recordResult(deps, cap, input)` / `recordScan(deps, input)`**:`result` 由进程自己写,只收 `AttemptStarted`(并核 `start` 仍在、摘要与能力一致,否则 `chain`);scan 已存在后不再接受 result(`write_once`)。`scan` 由 `leak-scan` 外壳在封存后写:读 start(取 kind / 摘要)与可能存在的 result(核其 `start_sha256`),无 result 则 `result_sha256 = null`。I/O 失败收成 `io`,不带原消息。
8. **聚合 `aggregateAttempts(deps, {kind, current:{corpus_lock_sha256, eval_lock_sha256|null}})`**(只读;eval 查询必须带 `eval_lock_sha256`,否则 `current`):
   - 目录枚举必须覆盖:登记根下出现非 `RUN_ID_RE` 形状 / 非目录(含符号链接)的条目、run 目录里出现 `start.json` / `result.json` / `scan.json` 与 `.tmp-*` 普通文件之外的条目、记录文件是符号链接 / 非常规文件 -> `E_REGISTRY{entry}`(**不跳过**);条目数超过 4096 -> `entry`。崩溃残留的 `.tmp-*` 普通文件不算错误;**没有 `start.json` 的空 / 仅残留目录不算 attempt**(start 先于任何请求,所以没有请求发出过),但没有 start 却有 result / scan -> `chain`。
   - 状态:仅 start(含「有 scan 无 result」)= `lost`;start + result 无 scan = `incomplete`;三者齐 = `complete`(按重算的 `run_verdict`)。`lost` / `incomplete` 一律计 `fail`(不论传入值)。
   - 摘要链:`result.start_sha256` / `scan.start_sha256` 必须等于 start 文件字节摘要,`scan.result_sha256` 必须等于 result 文件字节摘要(无 result 时必为 null),记录内 `run_id` 必须等于目录名,存盘 `run_verdict` 必须等于重算值;任一不符 -> **整个聚合** `E_REGISTRY{chain}`,不是「忽略这条」。无法解析的记录 -> `record`。
   - `kind` 之外的 attempt 校验后不计入。`superseded` 在聚合时派生、**不写盘**:build 看 `corpus_lock_sha256` ≠ 当前;eval 看 `eval_lock_sha256` ≠ 当前**或** `corpus_lock_sha256` ≠ 当前;被取代的 attempt 仍列在输出里,但不参与最差一次与 k 计数。
   - `worst === 'pass'` 当且仅当 完整且未被取代的 attempt 数 ≥ `k_required`(build = 1,eval = 3;owner 已定,契约常量)且**全部**未被取代的 attempt(含失联 / 未完成)皆 pass。输出按 `run_id` 排序,与读入顺序无关。
9. **`--run-id` / `--registry-root` 的纯解析与同源校验**(`registry/flags.ts`,**不接任何现有 CLI**;是对 §19.20 第 8 条的**只增**,由接线块使用):只认「`--旗标 值`」两段式;缺值 / 值以 `--` 开头 / `--旗标=值` 形式 -> `flag_value`;缺 -> `flag_missing`;重复 -> `flag_duplicate`;`run_id` 不符 `RUN_ID_RE` 或登记根不是规范绝对路径(以 `/` 开头、非根、无空段 / `.` / `..` / 末尾斜杠 / 控制字符)-> `flag_value`。`assertSameSource(shell, childArgv)`:外壳自己的值也过同一校验;子命令行的 `--run-id` 不等 -> `run_id_mismatch`,`--registry-root` **字节不等** -> `root_mismatch`(二者对不上则 scan 行与 start 行落在不同目录,聚合会把该 attempt 当失联)。
10. **与规格的订正 / 补充**:(a) P8「加 attempt 永不让结论变好」按字面在 k 不足时不成立(第 3 个 pass 让 fail 变 pass),成立范围写为:新增非 pass(含被取代)attempt 永不变好;已满足 k 时新增任何 attempt 永不变好;集合顺序置换不变;(b) `scan` 增 `start_sha256`、三类记录增 `self_sha256`(规格键集的只增扩展);(c) 能力以模块函数 `assertAttemptCurrent` 校验,不挂方法(结构相同的伪造对象即使带同名方法也不被承认)。
11. **命名残余**:(a) 同 uid 能整套伪造登记目录(含重算 `self_sha256` 与链),与 §19.18 同一信任边界;(b) 失联永久计 fail:启动后崩溃、预算耗尽的 attempt 无法作废(须换冻结版本,契约增补另议);(c) 聚合与写入之间无全局锁:并发的 `recordResult` 与 `recordScan` 在 scan 读到「无 result」后 result 才出现,会得到 `chain` 错误(fail-closed,不会静默放行);(d) `NodeFs` 真实盘的崩溃耐久未在真机演练(只在区分「可见 / 已持久化」的内存模型上枚举);(e) 空目录 / 仅残留临时名的目录不计入 attempt(依据:start 先于首个请求,由发送路径接线块保证)。
12. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出,锚点名不含数字):M-ATTEMPTREG-LINK-PUBLISH、M-ATTEMPTREG-FSYNC-DIR、M-ATTEMPTREG-FSYNC-ROOT、M-ATTEMPTREG-SELF-DIGEST、M-ATTEMPTREG-VERDICT-ALL、M-ATTEMPTREG-CAP-BRAND、M-ATTEMPTREG-START-BEFORE-SEND、M-ATTEMPTREG-LOST-IS-FAIL、M-ATTEMPTREG-K-REQUIRED、M-ATTEMPTREG-NO-DROP、M-ATTEMPTREG-CHAIN、M-ATTEMPTREG-FLAG-STRICT、M-ATTEMPTREG-RUNID-SAME、M-ATTEMPTREG-ROOT-SAME、M-ATTEMPTREG-ROOT-DISJOINT、M-ATTEMPTREG-NO-WIRING。

### 19.25 S5.2c-2 实现细则:合成批(`judge_quality` / `smoke`)计划与估算(只增;§0–§19.24 的含义不变,下列为 §19.2 G9「估算口径」、§19.12 ② 与 §19.10 的落细;节号是占位,以合并序重排;S5.2c 拆为 -1 / -2,本段只含 -2)

1. **范围与不变边界**:`egress.synthetic_batch` 配置块(`src/config/synthetic-batch.ts`)、`QualityPlan` / `SmokePlan`(`src/realcorpus/synthetic-plan.ts`,纯函数,零 IO)、`kw eval-judge --estimate [--write-report]`(`src/cli/judge-estimate.ts`,窄入口)、`BatchBudgetRequest` / `BatchBudgetPort` 类型与恒拒占位 `denyAllBatchBudgetPort`(`src/realcorpus/batch-budget.ts`)。**不做**(全归 S5.2c-1):合成验收记录 / 合成预算确认的**解析**、`verifyBatchBudget`、额度身份与记账、`realBuildId` / `budget/quota-id.ts`、`createBatchQuotaBudgetPort`;不做真发送与 S5.4 的真跑批;Q3 代码闸(`responses` 对非回环端点)不解除。H1 不读 key、不真调用、不发网络请求;H2 生产 real 真发送恒停 `port_not_wired`;H3 已发布的 schema / 行 / op、既有 `build` 计划摘要不变;H5 端点四项事实不出现。
2. **`egress.synthetic_batch`**:键集严格 = `acceptance_record:{path}`、`budget_confirmation:{path}`;缺键 -> `E_CONFIG_HALF`,多键 / 子块多键 -> `E_CONFIG{unknown_key}`,`endpoint_facts` -> `E_CONFIG{not_configurable}`(与 `egress.real_corpus` 共用同一套严格键集函数);`path` 必须是规范绝对路径字面(无 `.` / `..` / 空段 / 控制字符),否则 `E_CONFIG{path_not_canonical}`。**与 `corpus` 取值无关**(不要求也不排斥 `real_corpus` 块)。**只校验形状:不 stat、不打开、不读**这两个文件——它们在估算报告交 owner、owner 定数值并签发之前必然尚未存在,校验若要求存在即死锁;存在性与内容校验属 S5.2c-1 的 `verifyBatchBudget`。不带块 = 旧行为,字段不出现。两路径与真语料块的路径互不相同不在本块校验(随记录解析一起归 S5.2c-1)。
3. **`QualityPlan` / `SmokePlan`**(`kw_run_plan:1` 版本键不变,`RunPlan` 联合只增 `kind` 值 `judge_quality` / `smoke`;严格键集,规范 JSON,摘要 = sha256(规范 JSON)):`kw_run_plan`、`kind`、`pairs_sha256`(冻结对集摘要,经 `loadFrozenPairs` 与 `FREEZE.json` / `PAIRS.sha256` 互核)、`wire_version`(§19.12 ②:只换协议 -> 摘要变 -> 旧确认失效)、`judge_prompt_version`、`model`(verify 模型名)、`output_cap`(= `VERIFY_OUTPUT_CAP`)、`retry_max_attempts`、`calls`、`tokens:{input, output, per_pass, worst}`。`judge_quality` 的 `calls` 必须恰等于冻结对集大小(契约规模 28 + 20 = 48);`smoke` 的 `calls` ≤ 1(估算取 1)。`input` = 各调用输入上界之和(请求与真发送同一构造:`JUDGE_SYSTEM` + `judgeUser`,公式 `wireInputUpperBound`,只取 verify 模型名;字节数作 token 上界);冒烟的 `input` 取对集中最大的一对(发哪一对不由计划决定,上界不低于任一对);`output = calls × output_cap`;`per_pass = input + output`;`worst = per_pass × retry_max_attempts`,BigInt 精确,超出安全整数 -> `E_CONFIG{path:'run_plan.tokens', reason:'overflow'}`;入参形状不符 -> `E_CONFIG{reason:'bad_value'}`。计划含估算数值,不含路径、时间、主机名与端点 URL。已发布的 `build` 计划摘要不变(`planDigest` 对 `RunPlan` 泛化,`build` 成员的字段与规范 JSON 不动)。
4. **估算报告**:沿用 §19.21 第 3 / 4 条的 `kw_estimate_report:1` 与落盘实现(同一 `renderEstimateReport` / `writeEstimateReport`,不复制):键集 `{kw_estimate_report:1, kind, plan_sha256, plan, required:{min_max_tokens = plan.tokens.worst}, note}`,字节只由计划决定(无 `limits` / `over` / 时间 / 端点事实);文件 `D/eval/estimate-judge_quality-<plan_sha256>.json` 与 `estimate-smoke-<plan_sha256>.json`;位置守卫、link 发布、幂等与 `report_exists_mismatch` 语义同 §19.21。
5. **`kw eval-judge --estimate [--write-report]`**:只收 real 配置(非 real -> `E_REFUSED{reason:'judge_estimate_real_only'}`,退出码 3);单独的 `--write-report` -> 参数错(`E_CONFIG{reason:'write_report_requires_estimate'}`,退出码 2,在读配置之前)。一次调用同时给出质量批与冒烟两个计划:stdout 键集 `estimate_scope:'synthetic_batch'`、`judge_quality`、`smoke`(各含 `plan_sha256` / `calls` / `per_pass` / `worst`)、`note:'not_a_budget_confirmation'`,退出码 0;带 `--write-report` 时 stderr 两行固定文本 `report judge_quality <written|unchanged>` 与 `report smoke <written|unchanged>`(无路径)。变量名冲突检查(端点 / 密钥变量名互相同名、占 pin 名或 `KW_CONFIG` -> `E_CONFIG{reason:'aliases_key'}`)先于一切读取。**real 的非估算 `eval-judge` 保持恒拒**(`E_REAL_CORPUS_GATE{reason:'cli_not_wired'}`,零写入、零工厂):Q3 代码闸的解除属 S5.4 契约变更。冻结对集的读取从 `eval-judge.ts` 原样搬到 `cli/judge-pairs-load.ts`(`eval-judge.ts` 继续再导出 `loadFrozenPairs`,行为不变),使估算入口的传递闭包不含组合根。
6. **零读取矩阵**:配置文件(读;含 `egress.synthetic_batch` 的路径字面值,不跟随)与冻结对集三个文件读;`egress.synthetic_batch` 指向的两个文件**不 stat、不打开、不读**(允许尚未创建);`KW_REAL_PIN_*` 四个 pin、owner grant、真语料验收 / 预算确认 / 质量报告、语料根:不读;入口**根本不收环境对象**,env 零读取;`api_key_env` / `endpoint_env` 变量永不读;传输 / 适配器工厂、网络、子进程 0;默认路径写入 0,带 `--write-report` 仅两次受守卫的报告写。传递闭包由 `test/gates/real-estimate-deps.test.ts` 钉住(不含传输 / 适配器 / 组合根 / 网络 / env)。
7. **`BatchBudgetPort` 占位**:`BatchBudgetRequest = {kind:'judge_quality'|'smoke', plan, plan_sha256}` 与 `BudgetRequest` 平行,**不扩 `RealKind`**(不波及 grant 路径);`BatchBudgetPort{approve(req)}`;`denyAllBatchBudgetPort.approve` 对任意请求(含畸形请求)恒 reject `E_REAL_BUDGET_UNCONFIRMED{part:'port_not_wired'}`。本块**没有任何调用者**,`src/` 内除其自身模块外零导入者(依赖闸 `test/gates/batch-budget-deps.test.ts` 钉住;S5.2c-1 把占位换成 `createBatchQuotaBudgetPort` 时必须显式改该闸)。
8. **命名残余**:(a) 估算只是上界,不是预算确认:真实花费 ≪ 上界(未计失败即停等),owner 取数值时须 ≥ `worst`;(b) 计划不含端点:换端点失效由审批与额度身份承担(S5.2c-1);(c) 冒烟计划不绑定具体哪一对,只绑定对集摘要与上界;(d) 同 uid 能伪造或预置报告文件 / 目录(与 §19.18 同一信任边界);(e) 两个报告先后各一次提交,第二次失败时第一份已落盘(幂等,重跑补齐);(f) 本入口不比对预算数值与 `worst`(无 `over` / 退出码 4),owner 对照 `worst` 自行取数。
9. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-SYNBATCH-CONFIG-KEYSET、M-SYNBATCH-NO-READ、M-SYNBATCH-PLAN-WIRE、M-SYNBATCH-CALLS、M-SYNBATCH-RETRY-MULT、M-SYNBATCH-DENYALL、M-SYNBATCH-NAME-CLASH、M-SYNBATCH-JUDGE-EST-REAL-ONLY、M-SYNBATCH-JUDGE-NONEST-REFUSE(§19.26-w6 起该锚点已移除,由 M-WIRE-NONEST-REAL / M-WIRE-LEGACY-LOOPBACK-ONLY 取代)、M-SYNBATCH-JUDGE-EST-CLOSURE。

### 19.24a S5.2c-1a 实现细则:合成批的真实记账(只增;§0–§19.25 的含义不变,下列为 §19.2 G9「额度身份 / 额度与并发」、§19.12 ② 与 §19.14 的落细;节号是占位,以合并序重排;S5.2c-1 拆为 -1a / -1b,本段只含 -1a)

1. **范围与不变边界**:`src/budget/quota-id.ts`(`realBuildId` / `quotaOfBuildId`)、主账本额度层(`BudgetGateDeps.quota`、`accounting.quotaCharged`)、账本只读视图 `src/budget/quota-view.ts`、合成验收记录与合成预算确认的解析(`src/realcorpus/synthetic-records.ts`)、两条记录的位置校验与受控读取(`src/realcorpus/synthetic-paths.ts`)、`createBatchQuotaBudgetPort`(`src/realcorpus/batch-budget-port.ts`)、`verifyBatchBudget`(`src/cli/batch-budget-verify.ts`)、与 `kw eval-judge --estimate` 共用的计划构造 `src/cli/synthetic-plans.ts`。**不做**(全归 S5.2c-1b):`PlanRecomputer`、`BudgetRequest.plan`、`BudgetApproval.cap_tokens`、`cli/real-plan.ts`、`realcorpus/gate.ts` 与 `realcorpus/budget.ts` 的任何改动、主侧读答题合计、`capScope:'quota'`、答题并发准入、`createQuotaBudgetPort`、§19.16 第 23 条口径订正。H1 不读 key、不真调用、不发网络请求;H2 生产 real 真发送恒停 `port_not_wired`;H3 已发布的 schema / 账本行 / op / 既有计划摘要不变(**主账本行不加字段、不加行类型、不加层枚举**);H5 端点四项事实不出现。**预算数值未定:代码里没有任何具体额度默认值,额度数值只来自预算确认记录的 `max_tokens`。**
2. **额度归属的 `build_id` 约定**:`build_id = "q" + 额度身份(64 位小写十六进制) + "-" + nonce`(`realBuildId`;nonce 形如 `[a-z0-9][a-z0-9-]{0,63}`,非法入参抛 `E_CONFIG{reason:'bad_value'}`);`quotaOfBuildId` 是其**严格反函数**(多余尾巴 / 大写 / 前缀位移 / 非字符串 -> `null`,不归属任何额度)。额度归属**只**由该前缀派生,主账本行里 `build_id` 仍只是非空串。`realBuildId` 在 `src/` 内除 `budget/quota-id.ts` 自身外零出现(依赖闸)。合成批的 `verify` 目的调用写主账本,`build_id = realBuildId(合成批额度身份, nonce)`;额度身份不同 -> 前缀不同 -> 互不计入(含与真语料额度)。
3. **主账本额度层**:`BudgetGateDeps` 增可选 `quota?:{id, maxTokens}`;缺省 = 行为逐字节不变。给了则装配期校验(`id` 非 64 位小写十六进制 / `maxTokens` 非正安全整数 -> `E_CONFIG{path:'budget.quota'}`,**不得悄悄变成无额度**)。`tryReserve` 在持主锁、封口检查与**同键幂等返回之后**、`build` 层之后增两步:① 归属核对——`quotaOfBuildId(r.build_id) === quota.id`,否则 deny(层 `build`);② `quotaCharged(st, id) + n ≤ maxTokens`,否则 deny(层 `build`)。`quotaCharged` = 前缀归属该额度的全部预留(跨 attempt、跨进程)的**已结算额 + 未结算预留全额**(崩溃遗留不减账)。复用既有层枚举 `build`(真路径下 `build` 桶 = 确认额度)。同键重放预留不因额度检查被拒,也不追加行。`overrun` 结算按实际计,可使已计额超过 `maxTokens`(它本身是违规,`verdict` 照常报),不超发属性只在无 `overrun` 的结算下成立。
4. **合成验收记录**(`egress.synthetic_batch.acceptance_record` 指向的文件):口径同 §19.2「信任根」(带外摘要 = 原始字节 SHA-256 -> 严格 UTF-8 -> 规范 JSON 往返字节全等 -> 键集严格相等 -> 字段形状),键集严格 = `accepted_by`、`accepted_on`(日期)、`pairs_sha256`(冻结对集摘要)、`quality_plan_sha256`、`smoke_plan_sha256`。**合成预算确认**:键集严格 = `by`、`on`、`plan_sha256`、`acceptance_sha256`(验收记录原始字节摘要)、`max_tokens`(正安全整数)。**一律 fail-closed**:任一环失败 -> `E_REAL_BUDGET_UNCONFIRMED{part}`(合成批没有 grant,整条路径都在预算确认语义下),`part` 取 `synth_acceptance_pin` / `synth_acceptance_shape` / `synth_budget_pin` / `synth_budget_shape`;文件缺失 / 不可读 -> `synth_acceptance_missing|unreadable`、`synth_budget_missing|unreadable`;真语料预算确认的键集(含 `grant_sha256` / `build_max_tokens`)不被当作合成预算确认。工具只验绑定,不验谁提供(§19.2 诚实边界)。**额度身份** = `sha256(plan_sha256 + "\n" + acceptance_sha256)`:不含 `by` / `on` / `max_tokens`。
5. **`verifyBatchBudget`**(与 `verifyBudget` 平行:无 grant 绑定,有验收记录绑定;入口一次性捕获并深冻结入参快照,之后只用局部值;带外摘要由调用方给,本函数不读环境):顺序 = ① `kind` ∈ {`judge_quality`,`smoke`}(否则 `kind`);`egress.synthetic_batch` 缺 -> `synth_unconfigured`;适配器 / 模型表不合格 -> `E_CONFIG`(先于任何读取)② 位置校验 + 受控读取两份记录(第 7 条)③ 解析两份记录 ④ `confirmation.acceptance_sha256 = 验收记录摘要`,否则 `acceptance_binding` ⑤ **在函数内直接从冻结对集重算计划**(`loadFrozenPairs` 互核 + `cli/synthetic-plans.ts` 的 `syntheticPlansOf`,**与 `kw eval-judge --estimate` 同一函数**,不接受调用方给的计划,不经 `PlanRecomputer`)⑥ `acceptance.pairs_sha256 = 对集摘要`,否则 `pairs_binding` ⑦ `acceptance.<kind>_plan_sha256 = 重算摘要`,否则 `plan_binding`(只换协议 / 只换判定模型 / 只换重试次数都落在这里:§19.12 ② 负例)⑧ `confirmation.plan_sha256 = 重算摘要`,否则 `plan_changed` ⑨ 调 `BatchBudgetPort.approve`(请求深冻结:`{kind, plan, plan_sha256, quota_id, max_tokens}`)⑩ 签发品牌凭证 `{kind, quota_id, plan_sha256, acceptance_sha256, cap_tokens = max_tokens}`(只由本函数签发)。端口拒绝原样传出(占位 `denyAllBatchBudgetPort` -> `port_not_wired`)。
6. **`createBatchQuotaBudgetPort({quota: QuotaChargedReader}).approve`**(无副作用,**不占额度**;占用发生在逐笔预留):① 请求自洽——`kind` 合法;`quota_id`(64 位小写十六进制)与 `max_tokens`(正安全整数)缺 / 非法 -> `quota_unbound`(不取缺省);计划由其自身字段重建后与请求字节全等(派生字段被改小 / 多余键 / `kind` 不符 / 缺计划 -> `plan_changed`),且 `plan_sha256` = 计划摘要,否则 `plan_changed` ② `plan.tokens.worst ≤ max_tokens`,否则 `estimate_exceeds` ③ 额度尚余:`remaining = max_tokens − 已计额`(含未结算预留全额);`remaining < n_min`(= `plan.output_cap`,任一预留 `n = 输入上界 + output_cap ≥ output_cap`,故是不会误拒的硬下界)或 `remaining < plan.tokens.worst`(整批最坏需求)-> `quota_exhausted`(早拒,先于装配);已计额取数失败 / 读出非法值 -> `ledger_unreadable`(拒,不当 0)。**账本只读视图**(`createQuotaChargedView(ledger)`)= 主账本一次持锁重放,不追加行。
7. **合成批受控路径与真语料受控路径互异(在首次读取位置校验;调用方拿不到「只读不校验」的入口)**:`egress.synthetic_batch` 的两条记录路径与 `egress.real_corpus` 的各受控路径(`lock` / `owner_grant` / `acceptance_record` / `budget_confirmation` / `judge_quality_report.path`)、全部 `sources[].root` **互异且互不包含**,两条合成记录之间也互异;字面比一次、realpath 化(文件尚不存在 -> 父目录 realpath + 末段)一次、大小写折叠一次,另交叉比;任一重叠 -> `E_REAL_BUDGET_UNCONFIRMED{part:'synth_record_paths'}`,**此时两个文件都未被打开**。通过后经 `readControlledOutsideRoot`(打开后复核,位置不在语料根之下)读取,上限 64 KiB。真语料的验收 / 预算文件因此不能充当合成批的,反之亦然。
8. **生产不换线(条文)**:`productionRealBudgetPort` 与合成批的生产 / 测试装配取值仍是恒拒占位(`denyAllBudgetPort` / `denyAllBatchBudgetPort`);`createBatchQuotaBudgetPort`、`verifyBatchBudget`、`createQuotaChargedView` 在 `src/` 内**零导入者**(依赖闸 `test/gates/batch-budget-deps.test.ts` 钉住),占位模块 `realcorpus/batch-budget.ts` 只被前两者以类型方式引用;换线是 S5.6 前由 owner 确认预算数值后的**单独提交**,届时必须显式改该闸。`kw eval-judge` 非估算入口仍恒拒(`cli_not_wired`)。
9. **命名残余**:(a) 验收记录只核请求的那一种批(`kind`)对应的计划摘要,另一种批的摘要不在本次核对内;(b) `overrun` 结算可使已计额超过确认额度(见第 3 条);(c) 同 uid 能伪造账本 / 记录文件(同 §19.18 信任边界);(d) 位置校验与打开后复核之间的间隙只对第一个语料根做打开后复核,其余语料根由位置校验(含 realpath)覆盖;(e) 估算只是上界,owner 取数值须 ≥ `worst`;(f) 额度「尚余」的早拒是快照判断,并发的其他进程仍由逐笔预留强制(`tryReserve` 持主锁判定)。
10. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-BATCHQUOTA-PREFIX、M-BATCHQUOTA-CAP、M-BATCHQUOTA-BELONGS、M-BATCHQUOTA-UNSETTLED-FULL、M-BATCHQUOTA-QUOTA-DEP-VALID、M-BATCHQUOTA-ACC-SHAPE、M-BATCHQUOTA-BUDGET-SHAPE、M-BATCHQUOTA-IDENTITY-NO-DATE、M-BATCHQUOTA-ACC-BOUND、M-BATCHQUOTA-PAIRS-BOUND、M-BATCHQUOTA-NO-GRANT、M-BATCHQUOTA-PLAN-SAME-SOURCE、M-BATCHQUOTA-PLAN-RECOMPUTE、M-BATCHQUOTA-ESTIMATE-LE-CAP、M-BATCHQUOTA-MIN-CALL、M-BATCHQUOTA-EXHAUSTED-EARLY、M-BATCHQUOTA-QUOTA-UNBOUND、M-BATCHQUOTA-LEDGER-UNREADABLE、M-BATCHQUOTA-PATH-DISJOINT、M-BATCHQUOTA-PATH-ALIAS、M-BATCHQUOTA-PROD-NOT-WIRED、M-BATCHQUOTA-VERIFY-CLOSURE。

### 19.26-wa1 真跑接线块 A1:估算上界模型口径同源与 `kw` 可运行构建(只增;§0–§19.25 含义不变;节号是占位,以合并序重排)

1. **模型名表同源**:`adapters/wire-bound.ts` 的 `roleModelNames(models)` 返回运行期适配器的模型名表(`extract` / `verify` / `curate` 三个角色名;只取这三键,多余键不改表)。`createHttpModelAdapter` 的 `inputUpperBound`、`kw build --estimate`、合成批计划(`syntheticPlansOf`,入参 `boundModels` 必带,来自 `syntheticWireOf`)都从它取表;eval 估算在其后追加答题模型名(表是运行期表的超集)。**订正**:合成批此前只取 `verify` 名,extract / curate 名更长时运行期每笔预留可大于估算;现取三个角色名,估算 >= 运行期预留。
2. **数值影响**:三个角色名等长的配置数值不变;extract / curate 名长于 verify 时合成批 `tokens.input` / `worst` 变大(只朝保守方向),计划摘要随之变化。build 估算与 eval 估算的数值不变(它们此前已取全表)。尚无 owner 确认引用合成批摘要,零兼容成本。
3. **可运行构建**:`packages/kw/tsconfig.build.json`(`rootDir: src`、`outDir: dist`,只含 `src`)、`package.json` 增 `build`(`rm -rf dist && tsc -p tsconfig.build.json`);**不声明 `bin`**(kw 不进发布面，`test/isolation/main-package.test.ts` 钉住),运行入口固定为 `node <包根>/dist/cli/bin.js`。产物是 `src` 逐文件的 ESM JS,不改运行语义;`dist/` 已被 git 忽略。入口靠相对布局取 `pkgRoot`(入口上两级)、`capture-helper` / `capture-probe`(入口旁 `adapters/`)与夹具根(`examples/synthetic`),布局由 `test/cli/build-layout.test.ts` 钉住。
4. **锚点**:M-WIRE-BOUND-ROLES、M-WIRE-BOUND-SHARED、M-WIRE-BOUND-CALLERS(依赖闸 `test/gates/wire-bound-callers.test.ts`)。

### 19.26-wa3 W8 实现细则:远端启动脚本与 §19.7 订正(T12;只增;§0–§19.24a 的含义不变,下列为 §19.7 第三条「运行地点与密钥送达」的订正与落细;节号是占位,以合并序重排;**不接**任何 TS 运行逻辑,只调既有 `kw leak-scan run` 的参数形状)

1. **范围与不变边界**:`ops/kw-run-remote.sh`(POSIX sh,随评审过的提交在远端检出里)、测试 `test/ops/launch-script.test.ts` 与桩 `test/ops/stub-kw.mjs`、`test/helpers/real-process.ts` 增一个窄 spawn(`spawnForLaunchTest`:只许固定表里的 shell 与 `ps`,`shell:false`;不新增对 `real-spawn` 的引用文件)。`src/` 零改动;`run_location` 的校验(登记 / 扫描对非 `local` 的拒绝)不动。
2. **订正 §19.7 第三条**:owner 于 2026-12-18 点名**方案 B**:在验证机上运行 `kw`,密钥与敏感词样本经 ssh 标准输入送入远端进程;**不经任何作业队列**(队列把步骤文件写到目标机磁盘,且未查到安全传递环境变量的机制,故仍不得经它传密钥 / 样本)。§19.7 其余各条(密钥只经环境、产物不进工具仓库、全部产物过 §19.6 扫描且 PASS 才可登记)不变。
3. **`run_location` 取值 = `local`**(含义 =「`kw` 进程所在机视角」;在验证机本机运行即 `local`):依据 = 方案 B 下**没有**远端步骤文件 / 作业日志这两个面(`remote_steps` / `remote_job_log` 对应 `applicable:false`,§19.6 / §19.17 第 2 条),且真实 `AttemptEndPort` 对 `remote` 恒 `unsupported_location`(§19.19 第 1 条)。登记里同样写 `local`。`run_location:'remote'` 的含义保持(远端步骤文件 / 日志须扫),本节不放宽。
4. **启动义务(由脚本与测试落实)**:远端 shell 非交互、不记历史(清 `HISTFILE`)、不开 `xtrace`(环境继承的 `-x` 在读入任何输入之前拒绝);密钥与样本**只**经同一条 ssh 标准输入进入,**不进 argv**;密钥只存在于 kw 进程的环境(启动后立即在脚本里清掉变量),不 export 给脚本自己;样本写入 `--tmp-parent` 之下新建的 0700 目录内 0600 单链接文件,目录及其祖先(物理路径)不含 `.git`;退出(含 HUP / INT / TERM)时先删样本再删目录;`--tmp-parent` / `--node` / `--entry` 必须是无 `.` `..` 空段的绝对路径(字符集收窄);`--key-env` 名 `^[A-Z][A-Z0-9_]{1,63}$` 且不是保留名 / `KW_*` / `LC_*` / `NODE_*` / `LD_*` / `DYLD_*`;透传参数(第一个 `--` 之前)不得含 `--samples`,`--samples <文件>` 由脚本插在 `leak-scan run` 之后、透传参数之前。
5. **payload 形状**(fail-closed,任一不符 -> 退出 64、kw 零启动、不留残余,诊断只有 stderr 一行 `kw-run-remote: <短码>`,短码封闭 = `bad_arg` / `bad_header` / `bad_key` / `bad_count` / `bad_sample` / `trailing_bytes` / `tmp_unsafe`,**从不回显输入**):第 1 行 `KWLAUNCH1`;第 2 行密钥(可打印 ASCII 无空白,8..4096 字节);第 3 行样本行数 N(1..10000,无前导零);随后恰 N 行样本(非空白、无控制字符、每行 ≤ 4096 字节);其后必须 EOF(多余字节拒,含无换行的残字节)。
6. **进程与信号**(订正计划稿「脚本经 stdin 送入」与「`exec kw …`」的字面):脚本在前台;kw 由**后台子 shell 内的 `exec`** 启动,使 `$!` 就是 kw 的 PID(信号直达、无中间 shell);脚本不能把自己 `exec` 成 kw(会让 EXIT trap 永不运行、样本残留)。父 shell 在取得 `$!` 后立即清掉密钥变量;`rc=0; wait "$child" || rc=$?`,清理后 `exit "$rc"`(退出码 = kw 的退出码;kw 被信号杀 = 128+n)。收到 HUP / INT / TERM:处理函数只转发并立即返回(shell 在处理函数运行期间推迟同类信号,不能在里面等 kw),等待与清理在主流程;一律把 **TERM** 转给 kw(非交互 shell 的后台任务继承「忽略 INT / QUIT」,转发 INT 无效)、等 kw 真退出、清理、以 129 / 130 / 143 退出;**第二次信号升级为 KILL**(kw 忽略 TERM 时不会永远挂住)。kw 的 stdin 重定向到 `/dev/null`。
7. **「不落盘」验收清单(待验证条件,不是 ssh 的自带保证)**:假密钥干跑逐项给出可执行证据——密钥不在桩的 argv、不在 `ps -axww` 全表任一行(Linux 另查 `/proc/*/cmdline`;`/proc/<脚本>/environ` 不含密钥而 `/proc/<kw>/environ` 含,作为正向对照)、不在脚本 stdout / stderr、不在桩落盘记录、不在退出后 `--tmp-parent` 下任何文件或文件名;样本文件 0600 单链接、目录 0700;正常退出 / 非零退出 / HUP / INT / TERM 后目录不存在且 kw 进程已退出(无孤儿);继承的 `HISTFILE` 不进 kw 环境。**真机一次只读核对**(远端进程环境、shell 历史、远端日志、`--tmp-parent` 残留)由 owner 在首个真跑后做。
8. **回传**:远端留存的 `pass.json` / `seal.json` / `scan.json` / 登记只含摘要与计数;owner 另开一条只读 ssh 取回登记摘要,回传内容也须过 `kw leak-scan verify`。
9. **命名残余**:(a) 同用户可经 `ps eww` 看到 kw 进程的环境(owner 已知情),不声称防护;(b) 脚本被 KILL 时无法清理(`mktemp` 与 `trap` 安装之间的极短窗口内收到信号同样会留下空的 0700 目录,不含密钥与样本)(目录 0700 / 样本 0600 留在 `--tmp-parent` 下,owner 首个真跑后用只读 ssh 核对 `ls`);(c) 样本文件在 kw 运行期间存在于远端磁盘(0600、同用户可读),这是 `kw leak-scan run` 以文件取样本的既有形状,不是密钥;(d) owner 在跑的窗口内独占该机(运营机共用);(e) 载荷里的 NUL 字节会被 shell 的 `read` 静默丢弃,不单独检出;(f) 路径字符集收窄会拒绝含空白或非常规字符的路径(fail-closed);(g) 静态检查:验证机装有 shellcheck 时跑 `shellcheck -s sh`,否则退化为各 shell 的 `-n`(汇报里写明「shellcheck 未真跑」);(h) 远端 `kw` 检出提交 = 评审过的提交,`start.json` 的 `tool_commit_sha` 与之核对,本脚本不核对。
10. **锚点**(变异表由验收方出;脚本里以 `MUTATION-ANCHOR` 标出):M-WIRE-SH-KEY-ARGV、M-WIRE-SH-NO-TRAP、M-WIRE-SH-HISTFILE、M-WIRE-SH-XTRACE、M-WIRE-SH-ECHO-INPUT、M-WIRE-SH-EMPTY-KEY、M-WIRE-SH-TRAILING、M-WIRE-SH-EXEC、M-WIRE-SH-SAMPLES-DUP、M-WIRE-SH-SAMPLES-FIRST、M-WIRE-SH-SIGNAL-FORWARD、M-WIRE-SH-WAIT-LOOP、M-WIRE-SH-WAIT-RC、M-WIRE-RUNLOC-LOCAL(登记 / 扫描对 `run_location` 非 `local` 的拒绝不变,不因本节放宽;**不新增断言**,由既有锚点 M-CAP-LOCAL-ONLY 与 `test/leak/capture-map.test.ts` 的 `assertLocalOnly` 用例承担)。

### 19.26-wa2 真跑接线块 A2:登记库补合成批 kind 与 `kw leak-scan run` 同源核对 / scan 行(只增;§0–§19.25 的含义不变,下列为 §19.8 / §19.10「登记以 attempt 为单位」、§19.5「最差一次」、§19.20 第 8 条与 §19.23 的落细;节号是占位,以合并序重排)

1. **范围与不变边界**:`src/registry/{records,aggregate,attempt}.ts` 增 `judge_quality` / `smoke` 两个 kind;`src/cli/leak-scan.ts` 增 `--registry-root`、同源核对与 scan 行。build / eval 的 `start` 键集、字段形状、字节与聚合语义**逐字节不变**(测试里的字面量 golden 钉住);**不**接 `kw build` / `kw eval` / `kw eval-judge`(接线属后续块),不碰 `wireModel` / 管线 / `realcorpus/gate.ts`;registry/ 的导入者放行名单只有 `cli/leak-scan.ts`(`test/gates/registry-deps.test.ts` 钉住,名单外零导入者)。
2. **`start` 按 kind 分两套严格键集**:build / eval 沿用 §19.23 键集;`judge_quality` / `smoke` 去掉 `corpus_commit_sha` / `corpus_lock_sha256` / `eval_lock_sha256`,增 `pairs_sha256`(冻结对集摘要,64 位小写十六进制)。键集与 kind 错配(合成 kind 带语料键 / 缺 `pairs_sha256`,或语料 kind 带 `pairs_sha256` / 缺语料键)一律拒:写入侧 `E_REGISTRY{input}`,读取侧 `E_REGISTRY{record}`;未知 kind 不落入任一套键集。
3. **`outcome` 白名单**:`judge_quality = {passed, accepted}`,`smoke = {round_trip_ok}`(均为布尔,键集严格);别的 kind 的形状放进来即拒。`computeRunVerdict` 增两 kind,仍是唯一出口:`pass` 当且仅当终态 `completed` ∧ outcome 全真(`judge_quality`:`passed ∧ accepted`;`smoke`:`round_trip_ok`)∧ 扫描 `pass` 且带封存 / 通过摘要。
4. **k 常量(唯一落点 `K_REQUIRED`,`aggregate.ts` 内一处)**:build 1、eval 3(§19.5)、judge_quality 3、smoke 1(owner 2026-12-18 选「3 次」按 S5.4 真跑批口径适用于 judge_quality;smoke 单次冒烟;**owner 可改,改此一处**)。`worst` 判定不变:完整且未取代的 attempt 数 ≥ k 且全部未取代者皆 pass。
5. **聚合查询与被取代**:`AggregateQuery` 为联合:语料批 `{kind:'build'|'eval', current:{corpus_lock_sha256, eval_lock_sha256}}`(形状校验不变);合成批 `{kind:'judge_quality'|'smoke', current:{pairs_sha256}}`(只认这一个键,混带别的键 / 缺 / 非十六进制 -> `E_REGISTRY{current}`)。合成批的 `superseded` = `start.pairs_sha256` ≠ 当前 `pairs_sha256`,聚合时派生、不写盘;不同 kind 的 attempt 互不计入(但仍逐份校验)。
6. **`hasAttemptStart(deps, run_id)`**(只读):`start.json` 是否存在;外壳据此区分「目标子命令从未登记」(`no_attempt`)与「写 scan 行失败」(`failed`)。不核内容。
7. **`kw leak-scan run` 增 `--registry-root`**(可选旗标,绝对规范路径):**登记模式** = 配置 `project.corpus = real`,或(目标子命令 = `eval-judge` 且配置带 `egress.synthetic_batch`)。登记模式下外壳的 `--registry-root` 必带,且与目标子命令行里的 `--run-id` / `--registry-root` **字节同源**(`assertSameSource`:各恰一次、两段式、无 `=` 形式、值不以 `--` 开头);其余(夹具)子命令外壳与子命令行都**不得**带这两个旗标。任何不符 -> `E_CONFIG {"path":"argv","reason":"leak_scan_usage"}`,退出码 2,零启动(S5.5-c2 的既有夹具用例零改动:这是对 §19.20 第 8 条的只增)。
8. **登记根核验**:外壳在启动前对 `--registry-root` 过 `makeRegistryRootVerifier`(控制根 / 捕获根 / 数据目录 / 存储根 / 外部输出 / 工具工作树双向不相交);不过 -> stderr `E_REGISTRY {"reason":"root"}`,退出码 6,stdout 空,零启动。**命名残余**:子进程自己对同一根再核时拿不到控制根 / 捕获根,只核其知道的面(外壳已核全集)。
9. **scan 行**:`runSealed` 结束后(passed / hit / failed 三种)外壳调 `recordScan`:`passed` -> `{verdict:'pass', seal_id, pass_sha256, surfaces:[data_dir, external_out, storage_root, tool_worktree]}`(外壳自己持有根的四个面;采集面由采集端口决定、runner 不回传,故不列入——命名残余);`hit` / `failed` -> `{verdict, seal_id:null, pass_sha256:null, surfaces:[]}`。目标子命令没留 `result` -> `result_sha256 = null`,聚合按失联。登记模式下 stdout 增固定键 `registry ∈ {recorded, no_attempt, failed}`(夹具模式不出现该键,既有输出字节不变):`no_attempt` = 无 `start.json`,**不写任何文件、不冒充 attempt**,退出码保持扫描结果;`failed` = 写 scan 行失败(`write_once` / `io` 等,reason 取 `E_REGISTRY` 封闭枚举),扫描通过时退出码改为 6 并在 stderr 输出 `E_REGISTRY {"reason":…}`,扫描命中 / 失败时保持原退出码 3。
10. **子进程环境白名单**(精确名,不用前缀通配)增 `KW_SYNTH_PIN_ACCEPTANCE`、`KW_SYNTH_PIN_BUDGET`、`KW_TOOL_COMMIT_SHA`;其余仍不继承。
11. **命名残余**:(a) 同 uid 能预置 / 篡改登记目录(同 §19.18 信任边界);(b) `tool_commit_sha` 为自报(由启动脚本核实后传入);(c) 外壳 scan 行与目标子命令的 `start` 之间无进程间锁,聚合以 `chain` 校验兜底。
12. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-WIRE-REG-KIND-KEYSET、M-WIRE-REG-SYNTH-VERDICT、M-WIRE-REG-SYNTH-SUPERSEDED、M-WIRE-REG-K-TABLE、M-WIRE-REG-OLD-BYTES、M-WIRE-LS-RUNID-SAME、M-WIRE-LS-ROOT-SAME、M-WIRE-LS-ROOT-VERIFY、M-WIRE-LS-SCAN-ROW、M-WIRE-LS-ENV-EXACT。

### 19.24b S5.2c-1b 实现细则:真语料额度端口、计划重算与答题侧额度(只增;§0–§19.25 与 §19.24a 的含义不变,下列为 §19.2 G9「额度身份 / 额度与并发 / 估算口径」、§19.14 与 §19.16 第 22 / 23 / 41 条的落细与订正;节号是占位,以合并序重排;S5.2c-1 拆为 -1a / -1b,本段只含 -1b)

1. **范围与不变边界**:`realcorpus/budget.ts`(`PlanRecomputer`、`RecomputedPlan`、`BudgetRequest.plan?`、`BudgetApproval.cap_tokens`、`verifyBudget` 的可选 `recompute`)、`realcorpus/gate.ts`(`RealCorpusGateInput.planOf?`)、`realcorpus/budget-port.ts`(`createQuotaBudgetPort`)、`cli/real-plan.ts`(`createRealPlanRecomputer`)、`budget/answer-daily.ts`(答题账本只读聚合与目录枚举)、`budget/answer-gate.ts`(`capScope` / `maxConcurrency`)、`budget/gate.ts`(`answerDaily`)。凡新增的依赖 / 字段**都是可选的**:不传 = 既有行为逐字节不变(`BudgetRequest` 不带 `plan` 键;主账本闸只算主账本;答题闸按 `run_id` 计、不设并发上限),有对照用例。**不做**:生产端口换线(第 9 条)、`kw build` / `kw eval` 的 `--run-id` / `--registry-root` 接线、wireModel attempt 接线、读 key、真调模型。
2. **`PlanRecomputer`(闸在 G9 位置、本地核对之后、端口之前调用一次)**:`(ctx:{kind, cfg, corpus: VerifiedCorpus, frozen?: Frozen}) => Promise<{digest, value: RunPlan}>`。`realcorpus/` 不得引 `pipeline/` / `source/`(依赖闸),所以实现经注入(`cli/real-plan.ts`)。顺序:`kind` / 记录绑定 / 与配置预算相等的本地核对全部通过之后才重算(拒绝路径上重算与端口的调用数为 0);重算结果的形状在闸里核(摘要为 64 位小写十六进制、值为对象,否则 `E_REAL_BUDGET_UNCONFIRMED{part:'plan_recompute'}`),随后以 `structuredClone` + 深冻结的副本随请求交给端口(重算返回后再改原对象不影响请求)。重算自己抛的错原样上抛,端口与凭据检查不被调用。入口快照:`cfg` 是闸入口的深冻结副本,等待期间改调用方配置不生效。
3. **同源(核心不变量)**:重算与 `kw build|eval --estimate --write-report` 落盘的报告走**同一组函数**:build 计划 = `estimateBuildOf` + `buildPlanFromEstimate`(`cli/real-estimate.ts`,由原估算入口抽出,行为不变);eval 计划 = `evalPlanFromEstimate`(`cli/real-eval-estimate.ts`,同样抽出)+ `projectionOf`(`eval/estimate-input.ts`,题集 -> 题数 / 最长问题字符数)。eval 计划绑定**本次重算**的 build 计划摘要(不读确认文件或报告里的值)。语料字节来自闸已验证的那一份(`sealedReaderOfCorpus`,与 `sealedReaderFromVerified` 同一实现),不按路径重读盘;文件系统包成只读视图(写类方法与非 `read` 的 `open` 在触底层之前抛);不读账本、key、端点,不构造传输 / 适配器,不发网络。eval 缺冻结物(或冻结物不是品牌物)-> `plan_unwired`;题数与锁的 `sample_size` 不等 -> `E_EVAL_FREEZE{sample_size_mismatch}`。
4. **`BudgetRequest` 只增 `plan?`;`BudgetApproval` 只增 `cap_tokens`**:`cap_tokens` = 确认额度(build 取 `build_max_tokens`,eval 取 `eval_max_tokens`;二者已在 G9 核等于配置值),供装配期传给额度依赖(`BudgetGateDeps.quota.maxTokens` / `AnswerGateDeps.evalMaxTokens`)。品牌与 WeakSet 不变。
5. **`createQuotaBudgetPort({main, answer}).approve`(无副作用,**不占额度**;占用发生在逐笔预留)**,顺序:① 请求自洽——`kind` ∈ {build, eval}(否则 `kind`);缺 `plan` -> `plan_unwired`;`quotaId` 缺 / 非 64 位小写十六进制 / 不等于由确认记录推出的身份(`quotaIdentity`)-> `quota_unbound`;计划种类不等于请求种类 -> `plan_changed`;② 计划重算一致——计划由其自身字段重建(`buildPlanOf` / `evalPlanOf`)后规范 JSON 与请求字节全等(派生字段被改小 / 多余键 / 非法形状 -> `plan_changed`,不上抛原生异常),`plan.digest` = 计划摘要 = 确认记录里的 `plan_sha256`,否则 `plan_changed`;确认额度(build `build_max_tokens`、eval `eval_max_tokens`)缺 / 非正安全整数 -> `quota_unbound`;③ 估算上界——build `plan.tokens.worst`、eval `plan.tokens.worst_total` ≤ 确认额度,否则 `estimate_exceeds`;④ 额度尚余——`remaining = 确认额度 − 已计额`(含未结算预留全额;build 取主账本 `quotaCharged`,eval 取该额度身份的答题账本全部 run 之和),`remaining < 一次最小调用`(build `min(output_caps.extract, output_caps.verify)`,eval `output_cap_tokens`;任一预留 n = 输入上界 + output_cap ≥ output_cap,是不会误拒的硬下界)或 `remaining <` 一次 attempt 的需求(build `worst`,eval `worst_per_attempt`)-> `quota_exhausted`(早拒:先于任何 attempt 登记,不产生失联);已计额取数失败(锁忙 / 损坏 / 目录异常 / 读出非法值)-> `ledger_unreadable`(拒,不当 0)。新增 `part` 值只有 `plan_changed`、`estimate_exceeds`、`quota_exhausted`、`plan_unwired`、`quota_unbound`、`ledger_unreadable`、`plan_recompute`(沿用 `E_REAL_BUDGET_UNCONFIRMED{part}`)。额度数值只来自确认记录,没有任何默认额度。
6. **eval 额度口径订正(列明订正,不宣称毫无语义变化)**:§19.16 第 23 条的「`eval_max_tokens` 是单次评测运行(`run_id`)的已计额上限」在**真路径**下改为:它是**额度身份**(= 一个 `eval_plan` × 一个 grant)全部 run 的累计上限,`eval_plan.tokens.worst_total` 已含 k = 3。实现 = `AnswerGateDeps.capScope?: 'run' | 'quota'`:缺省 `'run'`(夹具路径,逐字节不变);`'quota'` 时 `run` 层额外比较「本账本文件(= 一个额度身份)内全部 run 的已计额 + 本笔 ≤ `evalMaxTokens`」(含未结算预留全额);**不新增层枚举、行类型或账本版本**(`run` 层在真路径下读作「`eval_max_tokens` 桶」)。理由:否则 k = 3 之外的第 4、5 次 attempt 不受额度约束。非法 `capScope` 在装配期抛(`E_INTERNAL`),不得悄悄变成缺省。
7. **答题并发准入**:`AnswerGateDeps.maxConcurrency?`(正安全整数;缺省不设 = 现状;非法值装配期抛)。`reserve` 在所有落账拒绝(`call` / `run` / `daily`)之后,取「主账本 + 本答题账本」未过期未结算预留数之和,`≥ maxConcurrency` -> 返回**未记账**的 `denied{layer:'ledger'}`(fail-closed,不排队;评测两臂顺序执行,等待没有意义);同键幂等重放先于并发准入(已有预留的重放不因名额满被拒)。
8. **主侧读答题合计(补 §19.16 第 22 / 23 条命名的遗留)**:`BudgetGateDeps.answerDaily?: AnswerDailyReader`(`snapshot(): Promise<{lastDay, chargedOn(day)}>`;缺省 = 主侧只算主账本,逐字节不变)。给了则 `tryReserve` 在**持主锁、同键幂等返回之后**读一次快照,`day` 取两侧末次预留日较大者(时钟回拨不重置),`daily_max_tokens` 的已计额 = 主账本当日 + 答题账本当日 + 本笔。实现 `createAnswerDailyReader(dir)`:枚举 `D/eval/answer-ledger/` 全部账本,**逐本**「取答题锁 → 重放 → 立即释放」(任一时刻最多持有「主 + 一本答题」两把锁,锁序 主 → 答₁ < 答₂ …,与答题闸 `reserve` 的「主 → 自己那本」同向,无环);读取失败:`E_LEDGER_BUSY` -> 该笔未记账的 `denied{layer:'ledger'}`,其余(损坏 / 目录异常)上抛,**绝不当 0 放行**。文件实现 `createFileAnswerLedgerDir` 的枚举是严格的:账本名(`<64 位小写十六进制>.jsonl`)必须是普通文件;其余只允许账本自己留下的附属名(`<id>.lock`、`<id>.lock.tmp-*` / `.stale-*` / `.reclaim`、`<id>.jsonl.torn-*`,不得是符号链接);**任何别的名字、符号链接、非普通文件 -> `E_LEDGER_CORRUPT{reason:'answer_dir_entry'}`**(不跳过、不返回部分列表);目录自身不是目录 / 是符号链接 / 父目录不可解析 -> `answer_dir_unreadable`;答题目录不存在仅在「父目录是目录、叶子 lstat 同为不存在、前后两次父目录 realpath 一致」时算空,父链在读取期间变化 -> `answer_dir_changed`。`createAnswerQuotaChargedView(dir)` 给出某额度身份的答题账本已计额(账本尚不存在 = 0),供 `createQuotaBudgetPort` 取数。
9. **生产不换线(条文)**:`productionRealBudgetPort` 仍是 `denyAllBudgetPort`,生产接线(`cli/real-gate.ts`)不传 `planOf`;`createQuotaBudgetPort`、`createRealPlanRecomputer` 在 `src/` 内**零导入者、名字零引用**;`answer-daily.ts` 唯一的导入者是主账本闸且只以类型引用,三个构造函数零引用(依赖闸 `test/gates/quota-port-deps.test.ts` 钉住)。`denyAllBudgetPort` 的撤换需 owner 确认预算数值后的**单独契约增补与单独提交**(S5.6 前),不在本块。
10. **命名残余**:(a) 答题 `settle` 不取主锁,与主侧「逐本读答题合计」并发时有一个**既有、现在如实写明的窗口**:主侧读完某本答题账本之后、追加自己的预留行之前,该账本上可能落一条 `a_settle`。`settle` 通常把计额降到预留值以下或相等(读到的是更大的旧值,只会多计);**唯一反向**是 `overrun`(实际超过预留 -> `charged` 大于预留 `tokens`):该差额不会被本次主侧预留看见,所以**单次**主侧预留可能使当日合计超出 `daily_max_tokens` 至多一个 `overrun` 差额;下一次预留读到后纳入,不累积。这与 §19.16 第 22 / 23 条已命名的「合并日额度只在两本账本都被同序读取时才精确」同源;本块不声称消除它,也不新增跨账本原子写。(b) 同 uid 伪造账本 / 目录不在防护范围(同 §19.18)。(c) 额度「尚余」的早拒是快照判断,并发的其他进程与 `overrun` 仍可能让某个 attempt 中途遇到额度耗尽(`budget_exhausted` 终态),逐笔强制在 `tryReserve` / 答题闸;`approve` 的早拒只是不让「余量不够一次 attempt」的额度进入装配。(d) 估算只是上界,owner 取数值须 ≥ `worst`(build)/ `worst_total`(eval)。(e) 答题闸 `quota` 口径下 `run` 层的原 per-run 检查仍执行(被 `quota` 口径覆盖的冗余,不单独挂锚点)。
11. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-QUOTA-CAPSCOPE、M-QUOTA-CONCURRENCY、M-QUOTA-DAILY-COMBINED-MAIN、M-QUOTA-ANSWER-DIR-STRICT、M-QUOTA-ANSWER-DIR-ENTRY、M-QUOTA-ANSWER-DIR-KIND、M-QUOTA-PLAN-UNWIRED、M-QUOTA-UNBOUND、M-QUOTA-PLAN-REBUILT、M-QUOTA-PLAN-RECOMPUTE、M-QUOTA-ESTIMATE-LE-CAP、M-QUOTA-LEDGER-UNREADABLE、M-QUOTA-MIN-CALL、M-QUOTA-EXHAUSTED-EARLY、M-QUOTA-PLAN-SAME-SOURCE、M-QUOTA-PROD-NOT-WIRED。无代码锚点的不变量(结构性):`approve` 不占额度(端口只有只读视图,用例钉账本字节不变);锁序(逐本取锁,任一时刻最多一把答题锁)。

### 19.26-w5 真跑接线块 W5:合成对来源标签与出站扫描装配(只增;§0–§19.25 含义不变,下列为 §19.2 G11「合成批来源标签 / 走同一套发送前扫描」的落细;节号是占位,以合并序重排)

1. **范围与不变边界**:`ports/provenance.ts` 只增 `TagKind` 的 `approved_synthetic_pair`、`SourceRecord.kind` 的 `pair` 与 `SendSpec` 的 `{send:'synthetic_verify', pair, request}` 形态;`model/synthetic-provenance.ts`(新)、`model/judge.ts`(`provenance` 依赖改为窄接口 `VerifySendSource`,真语料 `Provenance` 与合成实例都满足)、`cli/synthetic-scan.ts`(新)、`model/provenance.ts`(只增导出与一条显式拒绝)。**不接** `kw eval-judge` / 真跑入口(属 W6),不改 `wireModel` 签名;真语料路径的来源字节、槽位表与既有断言逐字节不变。
2. **两个互不通用的实例类型**:合成实例只为**冻结对集内**的对签发(装配时一次建好登记表,没有补签入口);`verifySend(req)` 以请求的规范序列化(= `judgeUser`)逐字节在对集内查找,集外 / 形状不符 -> null(判定器据此零请求、记 `provenance` 拒绝,不退回裸路径)。真语料闸对合成规格拒(`capture` 为 null、`assemble` 用途不符、`verify` 对合成标签显式拒);合成闸 `capture` 只收 `synthetic_verify` 一种形态,真语料 / 答题 / 抽取形态与裸对象一律拒。
3. **槽位表与逐字节重算**:`system` = 受控模板(`JUDGE_SYSTEM`),`u_open` / `u_fields` / `u_quote` / `u_close` = 判定请求规范序列化的固定骨架片段,`chunk` / `fields` / `quote` 三个数据槽的标签都绑**同一对**的规范摘要(`sha256(canonicalJson({id, chunk_text, quote, fields}))`)。`verify` 不信标签自带的任何字节:每个槽的字节都由对集里的对(或受控模板)**重算**后逐字节比对;槽位首尾相接铺满,所以整串 `user` / `system` 没有多余字节;标签归属(上下文 = 对集摘要、`call_id`、`attempt`、管线持有的尝试令牌)与真语料口径一致。任一字节被改 / 删 / 插、跨对拼接、跨尝试复用、槽位错位 -> 拒(预留之前,零账本行、零请求)。
4. **装配时拒绝重复**(fail-closed,不自行改冻结对集):对集内重复 id 或重复请求字节 -> `E_EVAL_JUDGE_PAIRS{reason:'duplicate_id'|'duplicate_request'}`(`call_id = v-<sha(user)前 24 位>` 会撞键,同键预留幂等语义下两对被合并);对集摘要非 64 位小写十六进制 / 对集为空 / 对形状不符同样拒。**首步核查(2026-12-19)**:当前冻结对集 48 对,请求字节两两不同、id 两两不同,无冲突(测试读入冻结文件钉住)。
5. **出站扫描装配(`cli/synthetic-scan.ts`)**:`syntheticOutboundScanner(cfg.egress.scan)` = `realScanner(...)`(强制 block;内置规则与熵不得关闭 / 不得弱于默认);W6 把它交给管线 `outbound`。`prescanSyntheticPairs` 用**同一个函数、同一份配置**对每一对的**真发送装配结果**(经合成实例的 `gate.assemble`,不自拼字节)离线预扫描,口径与管线最终扫描一致(`system`、`user`、`system\nuser` 各扫一次,无路径豁免);命中 -> `E_REAL_CORPUS_SCAN_HIT`(标签只带对 id 摘要前 16 位),扫描器抛错 -> `E_SCAN_FAILED`,配置不合格 -> `E_REAL_CORPUS_GATE{scan_on_hit|scan_config}`。预扫描必须先于登记与任何发送,该顺序由 W6 装配保证。
6. **命名残余**:(a) 对集摘要 `pairsSha256` 由调用方(W6)在核过 `FREEZE.json` / `pairs.json` 之后给入,本模块只把它并入上下文,不重算(对象解析后的字节不等于文件字节);(b) 预扫描是离线对集的一次性判断,真发送前仍逐次扫描(两者同函数同配置);(c) 对集内的对本身含命中内容时,预扫描即拒,不提供白名单;(d) 同进程内的合成实例新建即登记为空之外的唯一状态是对集,没有跨进程持久化。
7. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-WIRE-SYNTH-PAIR-BYTES、M-WIRE-SYNTH-PAIR-SET、M-WIRE-SYNTH-NO-BARE、M-WIRE-SYNTH-SCAN-CFG、M-WIRE-SYNTH-PRESCAN。属性:对任意合成对与任意单字节变异 -> 签发 / 校验拒绝;对集外的对 -> 不签发。

### 19.26-w4 W4 实现细则:attempt 管线接线、`DenyLayer.attempt`、真装配类型层必填与远端 responses 判别(只增;§0–§19.25 含义不变,下列为 §19.23 第 6 条「映射与顺序属接线块」、§19.11 临时代码闸与 §19.26-wa2 的落细;节号是占位,以合并序重排;本块**不**换线生产端口、**不**接 `kw build` / `kw eval-judge` 的登记、**不**做合成批入口)

1. **`DenyLayer` 增 `'attempt'`**(`ports/model.ts`;内部类型,**不落账**,先例 = `outbound_scan` / `provenance`):账本 deny 行的层枚举不变;不新增任何外部错误形态。`ExtractResult` 失败原因增 `'attempt'`(同上,内部)。
2. **`ModelPipelineDeps.attemptGuard?: () => void`**(装配处注入,不由请求方决定):给了 = 每次 `call` 入口**最先**、且每次重试迭代开头各调一次;顺序固定 **attempt -> 来源标签 -> 出站扫描 -> 审批预检 -> 预留 -> 适配器**。守卫抛任何值(含异常代理)、返回非 `undefined`(含 Promise)一律折成 `{denied, layer:'attempt'}`,**拒而不抛**,被抛的值不外泄;被拒迭代的来源闸 / 扫描器 / 预留 / 账本 / 适配器调用数恒 0。不给守卫 = 夹具 / fake / 旧路径,行为与既有一致。
3. **阶段映射**:抽取阶段 `denied{attempt}` -> 该块失败(计入既有失败阈值,不记入 `stats.denied`,不触发 denied 停机);判定 / 整理阶段记入各自 `denied`,发布前 `vetoApprovalDenials` 同口径否决 -> `E_BUDGET_VETO{reason:'attempt_in_verify' | 'attempt_in_curate'}`(既有错误码,新增 reason 取值)。
4. **装配**:`cli/attempt-wire.ts`(新)导出 `RealWire = {attempt: AttemptStarted, run_id}` 与 `attemptGuardOf(w)`(= `() => assertAttemptCurrent(w.attempt, w.run_id)`,每次调用重新核对,不缓存)。`wireModel` 增**末位**可选参数 `real?: RealWire`(既有位置参数不动);给了即装配 `attemptGuard`。`registry/attempt` 的值导入者放行名单 = `cli/leak-scan.ts`、`cli/attempt-wire.ts`(`test/gates/registry-deps.test.ts` 钉住,名单外零导入者;`cli/compose.ts` 只经 `attempt-wire` 取守卫)。
5. **类型层必填**:`wirePipeline` 的 `real` 对象增**必填键** `attempt: RealWire | null`(漏传 = 编译失败;运行时再核:`real` 给了而缺 `attempt` 键 -> `E_CONFIG_HALF{path:'real.attempt'}`,不退回无登记装配)。**命名残余**:`kw build` 真路径(`cli/main.ts`)目前传 `attempt: null`(尚未接登记,由 kw build 真路径接线块换成登记库签发的能力);生产预算端口恒拒使该分支生产不可达;依赖闸钉住 `attempt: null` 只许出现在 `cli/main.ts`。
6. **`ApprovalScope` 远端判别**(`cli/compose.ts`,只增判别、不放宽任何既有闸):`egress?: 'loopback_replay' | 'gated'`(缺省 = 既有行为)与 `allowRemoteResponses?: true`。`approveForJudgeEval` 传 `loopback_replay`:非回环端点在装配处拒 `E_CONFIG{path:'model.endpoint_env', reason:'remote_requires_gate'}`(审批 / 凭据 / transport / 工厂零执行;发送侧同口径,env 改投非回环 -> 空端点 = 审批拒);该检查排在 `responses_remote_blocked` 之后,既有拒绝原因不变。`approveForRealBuild` 传 `gated`,**不**传 `allowRemoteResponses`,故 `kw build` 配 `protocol: responses` + 非回环端点仍被 §19.11 临时闸拒。`allowRemoteResponses: true` 目前**没有任何传入点**(依赖闸钉住),只由将来的合成批受闸入口传入,装配与逐次发送两处都认它;**不用 `egress: 'gated'` 一刀切解除 responses 闸**。
7. **既有夹具 / 断言变更登记**:无断言被削弱或删除。`wirePipeline` 的既有调用(`test/cli/{cli,provenance-build,provenance-veto,real-build-wiring}.test.ts`)只增 `attempt: null` 键;`test/helpers/model-env.ts` 增可选 `attemptGuard`;旧 eval-judge 路径既有用例全部使用回环桩(`test/net/eval-judge.test.ts` 的端点均为回环桩的 origin),未发现对非回环 https 桩发送的用例,故无夹具端点需改。
8. **命名残余**:(a) 守卫只核「能力由本进程的登记库签发且 run 相符」,不核 `start.json` 在磁盘上仍在(登记库的 `recordResult` 另核链);(b) `AttemptStarted` 为进程内品牌能力,同进程内的恶意代码可取得同一对象(同 §19.18 信任边界);(c) `wireModel` 的 `quota` 入参与合成批 `build_id` 由后续块加。
9. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-WIRE-ATTEMPT-FIRST、M-WIRE-ATTEMPT-EACH-TRY、M-WIRE-ATTEMPT-VETO-MAP、M-WIRE-ATTEMPT-REAL-REQUIRED、M-WIRE-REMOTE-NEEDS-GATE、M-WIRE-ATTEMPT-NO-THROW;另有 M-WIRE-ATTEMPT-EXTRACT-MAP、M-WIRE-REMOTE-NEEDS-GATE-PASS(后者在依赖闸测试里)。

### 19.26-w6 真跑接线块 W6:合成批真跑入口(只增;§0–§19.25 含义不变,下列为 §19.2 G9 / G11、§19.8 / §19.10 / §19.23 与 §19.25 的接线落细;节号是占位,以合并序重排)

1. **入口与分流**:`kw eval-judge --kind <judge_quality|smoke> --run-id <id> --registry-root <abs>`。顺序(旗标顺序 b):先 `readConfig`(不读 `api_key_env` / `endpoint_env`、不触网)-> 按配置分流 -> **只有受闸路径**才校验三个旗标,所以校验之前环境变量读取次数为 0。分流:带 `egress.synthetic_batch` 块 -> 受闸入口(任何 `corpus`、任何端点);无该块的 real 配置 -> `E_REAL_BUDGET_UNCONFIRMED{part:'synth_unconfigured'}`;无该块的非 real 配置 -> 旧路径(`cmdEvalJudge`,仅回环 + 夹具重放,§19.26-w4 已对非回环拒),带任一新旗标 -> `E_REFUSED{reason:'registry_flags_gated_only'}`(不静默忽略)。缺旗标 -> `E_REFUSED{reason:'eval_judge_args_missing', flag}`,形状不符(未知 kind、`run_id` 不符 `RUN_ID_RE`、登记根非规范绝对路径)-> `eval_judge_args_invalid`;`--estimate` 与三个旗标互斥(参数错,退出码 2,在读配置之前)。
2. **订正(只收紧,不是放宽)**:§19.14-3 / §19.25-5 的「real 配置的非估算 `eval-judge` 恒拒 `cli_not_wired`」订正为:无合成批块 -> `synth_unconfigured`;带块 -> 受闸入口,生产装配恒停 `port_not_wired`。仍是退出码 3、零写入、零工厂、零 env 读取(`test/cli/{real-corpus-deny,real-estimate,judge-estimate}.test.ts` 对应断言由 `cli_not_wired` 改为 `synth_unconfigured`,其余断言不变)。§19.11 Q3 闸改为**条件解除**:`ApprovalScope.allowRemoteResponses: true` 只由 `approveForSyntheticBatch` 传入(装配与逐次发送两处都认),`kw build` / 旧路径对非回环 `responses` 仍被 `responses_remote_blocked` 拦。
3. **装配顺序**(`cli/synthetic-gate.ts` 的 `assembleSyntheticBatchWith`,每步失败即停、其后各步零执行,依赖闸钉住源码顺序):变量名检查(`cli/endpoint-names.ts`,口径同 `assembleReal` 前半,另拒合成 pin 前缀 / 工具提交变量 / 配置路径变量)-> 合成批块 -> 两个合成 pin(`KW_SYNTH_PIN_ACCEPTANCE` / `KW_SYNTH_PIN_BUDGET`,只读这两个名字,带前缀的未知名拒;`realcorpus/synthetic-pins.ts`)-> 端点(非密)-> `verifyBatchBudget`(额度端口取自 `productionBatchPortsOf`)-> **配置预检**(`call_max_tokens ≥ 单笔最大预留`、`build_max_tokens ≥ plan.tokens.worst`、`daily_max_tokens − 严格读到的今日已计 ≥ plan.tokens.worst`,读不到 = 拒,不当 0;失败 `E_REAL_BUDGET_UNCONFIRMED{part:'config_budget', which: call|build|daily}`)与对集预扫描(`prescanSyntheticPairs`)——**都先于登记**,所以配置不足不产生失联 attempt -> 凭据检查 `productionBatchCredentialReady`(此前不读任何密钥变量)-> `approveForSyntheticBatch`(凭证与装配身份绑定:协议版本 / 判定模型名 / 重试上限不符 -> `E_REAL_CORPUS_GATE{reason:'synth_identity'}`;非签发凭证 -> `synth_approval`;端点钉死,env 改投 -> `endpoint_changed`)-> 工具提交变量(`KW_TOOL_COMMIT_SHA`,40 位小写 hex,自报)-> 目录准备 -> 同 `run_id` 已有 `start` 则 `E_REGISTRY{run_id_reused}` -> `registerAttemptStart`(落盘后才有能力)-> `wireModel`(attempt 守卫 + 额度 + 出站扫描 + 来源标签)-> 跑批 -> 收尾登记终态。
4. **唯一换线位置**:`cli/synthetic-gate.ts` 的 `productionBatchPortsOf`(今天恒返回 `denyAllBatchBudgetPort`)与 `productionBatchCredentialReady`(今天恒假)。生产装配恒停 `port_not_wired`;**没有任何运行期开关 / 环境变量 / 旗标能让生产端口放行**。换线是 owner 授权后的单独提交,同时改 `test/gates/batch-budget-deps.test.ts` 与 `test/gates/synthetic-gate-deps.test.ts`。`BatchBudgetApproval` 只增五个字段(`wire_version`、`model`、`retry_max_attempts`、`pairs_sha256`、`confirmation_sha256`)。
5. **额度归属(一条业务键,三处同源)**:`build_id = realBuildId(approval.quota_id, run_id)`(`run_id` 同时是 nonce,同形;无第二个随机源);登记目录名 = `run_id`;主账本闸的 `quota = {id: 额度身份, maxTokens: 确认额度}`(`RealWire.quota`,只增可选键)。重启 = 新 `run_id` = 新 `build_id`;额度跨 attempt 共享,第 N+1 个 attempt 在 `approve` 处 `quota_exhausted`(零请求、零登记)。`tokens_charged` 取该 attempt 的 `build_charged`。
6. **登记 `start` 来源**(`cli/attempt-wire.ts` 的 `syntheticStartInputOf`):`run_location` 恒 `local`;`model` = 请求实际编码的模型名(verify 名);`prompt_versions = {judge: 提示版本串}`(登记字段不收空格,空格以 `_` 代替);`started_at` 在组合根读一次时钟;`budget_confirmation_ref = {quota_id, plan_sha256, confirmation_sha256 = 预算确认带外摘要}`;`gates` = 本装配通过的闸名固定表;`pairs_sha256` 取凭证;`tool_commit_sha` 取环境变量(自报)。终态:正常结束 `completed`;被预算层(build / daily / call)拒 -> `budget_exhausted`;信号中止 -> `aborted`;其余 -> `failed`;`recordResult` 在收尾路径内一定执行,写失败不盖原错(stderr 固定码 `result_io`),无原错时以 `E_REGISTRY{io}` 上抛。
7. **运行与判据**:`judge_quality` 跑冻结对集全部对,写 `D/eval/judge-quality-<run_id>.json`,`outcome = {passed, accepted}`(`accepted` = `verifyQualityReport` 同口径);`smoke` 取对集中按 id 字节序最小的一对、恰 1 次调用,`outcome = {round_trip_ok}`,不写质量报告、不产生判定(冒烟通过不能充当质量通过)。stdout 一行固定字段 `{kind, run_id, <outcome 标量>, tokens_charged, terminal}`(无 URL / 路径 / 引文);判定不通过或未正常结束 -> 输出后 `E_EVAL_JUDGE_FAIL`(退出码 5)。
8. **登记根核验(子进程一侧)**:`registryRootVerifierOf` 对 `--registry-root` 用与外壳同一套核验(`makeRegistryRootVerifier`),但子进程只知道数据目录 / 存储根 / 工具仓库;`control_root` / `capture_root` 在 `RegistryRootVerifierDeps` 中改为可选(只增,两项须同给或同缺),与它们的不相交由外壳核。文件端口取 `host.leakScan.fs`;宿主不提供 = 无法核验 = `E_REGISTRY{root}`(不降级)。
9. **`strictTodayCharged` 抽取**:`cli/real-estimate.ts` 内的严格「今日已计」读取抽到 `budget/today-read.ts`(行为不变;受控记录路径表由调用方给:real 估算取 `real_corpus` 五条路径,合成批另含两条合成记录),估算入口与运行入口共同依赖它,运行入口不再依赖估算入口。
10. **命名残余**:(a) 额度只读视图 `createQuotaChargedView(ledger, { ledgerDirExists })`(可选探测,只增):探测报告主账本目录**确不存在**(首次运行)= 已计额 0,不建目录、不写任何东西;目录存在则持锁重放,锁 / 文件损坏 / 不可读仍 `ledger_unreadable`(拒,不当 0),探测本身抛错也上抛;不给探测 = 行为与 §19.24a 逐字节不变;换线时由换线提交给出探测(锚点 M-WIRE-QUOTA-FIRST-RUN);建目录仍在核对之后(核对失败前零写入);(b) `KW_TOOL_COMMIT_SHA` 自报,工具不独证;(c) 子进程核验不含控制根 / 捕获根(外壳核);(d) 生产宿主目前没有中止信号来源(`signal` 注入点保留,测试覆盖 `aborted` 映射);(e) 预检的单笔上界按全对集最大值,smoke 只发最小 id 的一对,预检因此对 smoke 偏保守(fail-closed 方向)。
11. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-WIRE-PROD-NOT-WIRED、M-WIRE-GATE-ORDER、M-WIRE-PINS-ONLY、M-WIRE-QUOTA-BUILD-ID、M-WIRE-QUOTA-DEP、M-WIRE-IDENTITY-BOUND、M-WIRE-PREFLIGHT-CALL、M-WIRE-PREFLIGHT-BUILD、M-WIRE-PREFLIGHT-DAILY、M-WIRE-PREFLIGHT-SCAN、M-WIRE-ATTEMPT-AFTER-GATE、M-WIRE-RUNID-FRESH、M-WIRE-RESULT-ALWAYS、M-WIRE-KIND-REQUIRED、M-WIRE-SMOKE-ONE、M-WIRE-NONEST-REAL、M-WIRE-LEGACY-LOOPBACK-ONLY、M-WIRE-REMOTE-RESPONSES-SYNTH-ONLY、M-WIRE-PROD-DENYALL-ONLY、M-WIRE-PROD-NOT-WIRED-SRC、M-WIRE-ENDPOINT-NOT-KEY / -NS-ONLY / -NO-SECRET、M-WIRE-QUOTA-FIRST-RUN。属性:P-W6a(任意合法 `run_id` 的预留 `build_id` 反解出同一额度身份)、P-W6c(同 `run_id` 重放 -> `run_id_reused`、请求数 0)、P-W6d(失败点之后的记录计数恒为 0,表驱动)。

### 19.26-ws 换线块:合成批生产装配由「一律拒绝」改为「按额度放行」(只增;§0–§19.26-w6 的既有条文不改,本节只**订正**其中「生产装配恒停 `port_not_wired` / 凭据检查恒假」的当前取值;owner 2026-12-20 选择框授权「授权换线」;节号是占位,以合并序重排)

1. **范围**:唯一换线位置仍是 `cli/synthetic-gate.ts` 的 `productionBatchPortsOf` 与 `productionBatchCredentialReady`,外加它们所需的生产探测。不改 `cli/real-gate.ts`(真语料 `kw build` / `kw eval` 的额度端口仍写死恒拒);**不加任何运行期开关、环境变量或旗标**能放行。授权仍 = owner 签的合成验收记录 + 预算确认文件 + 两个带外摘要(`KW_SYNTH_PIN_ACCEPTANCE` / `KW_SYNTH_PIN_BUDGET`),这些既有闸一概不放宽。
2. **生产端口**:`productionBatchPortsOf(host, cfg)` = `createBatchQuotaBudgetPort({quota: createQuotaChargedView(主账本, {ledgerDirExists})})`,主账本 = `${cfg.paths.data_dir}/ledger`(与 `wireModel` 同一份账本、同一把锁、同一个 `checkLeaf`)。放行当且仅当 `确认额度 − 已计额 ≥ plan.tokens.worst`(已计额含未结算预留全额;§19.24a 不变)。每次调用现建端口对象,不缓存已计额。
3. **目录探测语义**(§11 硬前置):`ledgerDirExists` 经 `host.fs.lstat`:`FsNotFoundError` = 账本目录确不存在 = 尚无任何记账 = 已计额 0(不建目录、不写任何东西);**其它探测错误上抛**(端口按 `ledger_unreadable` 拒,不当 0);目录存在则持锁重放,账本损坏 / 锁忙 / 不可读仍 `ledger_unreadable`。因此首次真跑(账本目录尚未建)能越过预算核对,建目录仍在闸序第 9 步(核对失败前零写入)。
4. **生产凭据检查**:`productionBatchCredentialReady(env, cfg)` = `cfg.model.api_key_env` 已配,且该变量在 `env` 中存在且非空串。只返回布尔;不缓存、不打印、不进错误详情(缺 / 空 -> 既有 `E_ADAPTER_CREDENTIAL{path:'model.api_key_env'}`,工厂 0、传输 0、零写入)。仍在闸序第 7 步才被调用:此前不读任何密钥变量(预算核对 / 预检 / 预扫描失败时密钥变量读取次数为 0);包装 `assembleSyntheticBatch` 以 `() => productionBatchCredentialReady(host.env, cfg)` 注入,测试注入点 `credentialReady: () => boolean` 不变。
5. **闸序**(与 §19.26-w6 第 3 条同序,仅取值变化):变量名 -> 合成批块 -> 两个 pin -> 端点 -> `verifyBatchBudget`(真额度端口:记录 / 摘要 / 计划重算 / 估算上界 / 额度尚余,失败码 `estimate_exceeds` / `quota_exhausted` / `ledger_unreadable` 等)-> 配置预检与对集预扫描 -> 凭据检查 -> `approveForSyntheticBatch` -> 目录准备 -> `run_id_reused` 核对 -> `registerAttemptStart` -> `wireModel`(额度层随 `quota = {id, maxTokens}` 生效)-> 跑批 -> 终态登记。额度不足一律在 `registerAttemptStart` 之前拒(零请求、零登记)。
6. **订正**:§19.26-w6 第 2 条「生产装配恒停 `port_not_wired`」与第 4 条「今天恒返回 `denyAllBatchBudgetPort` / 恒假」不再成立,以本节为准;`denyAllBatchBudgetPort` 保留为导出(其单测不变),但 `src/` 内零引用。
7. **依赖闸**:`createBatchQuotaBudgetPort` / `createQuotaChargedView` 的值导入者从 ∅ 改为恰好 `{cli/synthetic-gate.ts}`,名字只在该文件出现;`denyAllBatchBudgetPort` 在 `src/` 内零引用;`verifyBatchBudget` / `realBuildId` 的引用者约束不变;环境对象下标读取全文件只允许出现在凭据检查函数内一处。
8. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-WIRE-PROD-QUOTA(端口取值)、M-WIRE-PROD-LEDGER-PROBE(目录探测)、M-WIRE-PROD-CRED-CHECK(凭据检查);依赖闸侧 M-WIRE-PROD-NO-DENYALL、M-WIRE-PROD-QUOTA-IMPORTERS、M-WIRE-PROD-QUOTA-SRC、M-WIRE-PROD-CRED-CHECK-SRC。**退役**:M-WIRE-PROD-NOT-WIRED、M-WIRE-PROD-NOT-WIRED-SRC、M-WIRE-PROD-DENYALL-ONLY、M-BATCHQUOTA-PROD-NOT-WIRED(其断言「恒拒 / 无导入者」随换线改为上列正向断言)。属性:P-WS(任意已计额 × 任意确认额度,生产端口放行当且仅当 剩余 ≥ 单次最坏值)。

### 19.26-w9 真跑接线块 W9:`kw build` 真语料路径的 attempt 登记与额度(只增;§0–§19.26-ws 的既有条文不改,下列为 §19.2 G9 / G11、§19.8 / §19.10 / §19.23、§19.11 Q3 闸与 §19.26-w4 / -w6 / -wa2 的落细;节号是占位,以合并序重排;**不改**生产额度端口与凭据检查:`cli/real-gate.ts` 的 `productionRealBudgetPort` 恒拒、`productionAdapterReady` 恒假仍原样,build 换线是本块合入后的单独提交;**不做** eval 真路径:题集锁 v2 未冻结,`realEvalUnreachable`、适配器接 `answer`、答题账本 `capScope` 装配、`kw eval` 的登记都不动)

1. **旗标**:`kw build` 增 `--run-id <id>` / `--registry-root <abs>`。`corpus: real` 的非估算 build **必带**:缺 -> `E_REFUSED{reason:'build_args_missing', flag}`,形状不符(`run_id` 不符 `RUN_ID_RE`、登记根非规范绝对路径,与 `eval-judge` 同一份 `invalidRegistryFlagOf`)-> `build_args_invalid`;校验点在 `readConfig` 之后、`assembleRealBuild` 之前,所以校验失败时**任何环境变量(pin / 端点 / 密钥)读取次数为 0**。夹具路径(非 real)带任一旗标 -> `E_REFUSED{reason:'registry_flags_gated_only'}`(不静默忽略,零写入)。`--estimate` 与两旗标互斥(参数错,退出码 2,在读配置之前;`--estimate` 的窄入口不变)。`--rebuild` 对真路径仍恒拒(§19.15 第 7 条,先于旗标校验)。
2. **闸序**(`cli/main.ts` 的 `cmdBuild` 真路径;每步失败即停、其后各步零执行):旗标(上条)-> `assembleRealBuild`(变量名 / pin / 端点 / 判定质量输入 / `assertRealCorpusGate`,含 G9 额度端口——**预算不足 / 记录不符一律在此拒,通过物不存在,零登记**)-> 通过物与登记输入成对核对(真路径缺登记输入 -> `E_REAL_CORPUS_GATE{reason:'attempt_wiring'}`,不退回无登记的真装配)-> `approveForRegisteredBuild`(身份绑定 + 端点钉死;密钥只在此判存在)-> 目录准备 -> 估算(尽力而为,仅供偏差报告)-> **工具提交变量**(`KW_TOOL_COMMIT_SHA`,40 位小写 hex,自报;缺 / 形状错 -> `E_CONFIG`,先于登记)-> **同 `run_id` 已有 `start` -> `E_REGISTRY{run_id_reused}`(先于登记,不依赖「字节恰好不同」)** -> `registerAttemptStart`(`start.json` 落盘并同步目录后才返回能力;任何 I/O 失败 = 没有能力 = 没有管线 = 零请求)-> `wirePipeline`(能力 + 额度 + 出站扫描 + 来源标签)-> `runBuild` -> 终态登记。**与任务书字面的偏差**:`wirePipeline` 的 `real.attempt` 需要登记库签发的能力,所以登记必须在 `wirePipeline` 之前(仍在 `approveForRegisteredBuild` 之后、`runBuild` 之前);装配期抛错(`wirePipeline` 之后任何一步)登记终态 `failed` 后原样上抛,不留失联 attempt。
3. **登记与终态**(`cli/build-attempt.ts` 的 `runBuildAttempt`,经 `cli/attempt-wire.ts` 的 `buildRegistryOf` / `buildStartInputOf`;登记库的值导入者仍只有 `cli/attempt-wire.ts` 与 `cli/leak-scan.ts`):`start` = build 键集(`corpus_commit_sha` 取通过物里 grant 的 `commit_sha`,`corpus_lock_sha256` 取通过物的锁摘要,`eval_lock_sha256` 恒 null),`run_location` 恒 `local`,`model` = 抽取角色的模型名(build 请求横跨三个角色,其余角色名由判定器身份核对与 `wire_version` 绑定),`prompt_versions = {extract, judge}`(登记字段不收空格,空格以 `_` 代替),`budget_confirmation_ref = {quota_id, plan_sha256, confirmation_sha256}`——`confirmation_sha256` 取 `BudgetApproval` 新增的只增字段(= 已被 `parseBudgetConfirmation` 核对相等的带外 pin),`gates` = 固定表 `BUILD_GATES`,`started_at` 在组合根读一次。**终态映射**(与合成批同口径,`buildTerminalOf`):正常结束 `completed`;信号中止 `aborted`(优先于出错);出错且各阶段被拒层含 `build` / `daily` / `call` -> `budget_exhausted`;其余出错 `failed`;用量读不到时正常结束也降为 `failed`(fail-closed)。`outcome = {published, failed_ratio_ok}`,二者只在 `completed` 时为真(非正常结束一律不算发布、不算失败率合格)。`recordResult` 在收尾路径内**一定**执行(成功 / 失败 / 中止 / 装配抛错都登记);写失败不盖原错(stderr 固定码 `E_REGISTRY {"reason":"result_io"}`),无原错时以 `E_REGISTRY{io}` 上抛。生产宿主目前没有中止信号来源(`signal` 注入点保留,测试覆盖 `aborted`)。
4. **额度归属**(一条业务键,三处同源,同 §19.26-w6 第 5 条):`build_id = realBuildId(approval.quota_id, run_id)`(经 `buildIdOfRun`,取代 `b<时间>-<nonce>`;`run_id` 同时是 nonce);`start.budget_confirmation_ref.quota_id` 取同一个 `quota_id`;主账本闸的 `quota = {id: approval.quota_id, maxTokens: approval.cap_tokens}`(`RealWire.quota`)。重启 = 新 `run_id` = 新 `build_id`;夹具路径的 `build_id` 形态不变。
5. **Q3 闸(§19.11 `responses_remote_blocked`)对 `kw build` 的条件解除**(只增,不放宽旧入口):`ApprovalScope.allowRemoteResponses: true` 现有两个传入点,都在 `cli/compose.ts`:合成批入口(§19.26-w6)与私有 `realBuildApproval` 的布尔位。`approveForRealBuild`(旧入口)恒传 false -> 非回环 `responses` 仍被拦(装配与逐次发送两处);只有 `approveForRegisteredBuild` 传 true,它的 `src/` 内唯一调用方是 `cli/main.ts` 的 `cmdBuild` 真路径——该路径只有通过物已签发、预算已核对、登记已落盘(管线 `attemptGuard` 每次发送前核对)且出站扫描 / 来源标签必带时才会有请求。夹具路径(`approveAndConstruct`)与旧 `eval-judge` 路径不变。
   （指向：`allowRemoteResponses: true` 有第三个传入点 `approveForRegisteredEval`，见 §25 第 7 条。）
6. **`kw leak-scan run`**:子进程环境白名单精确名增 `KW_REAL_PIN_LOCK` / `KW_REAL_PIN_OWNER_GRANT` / `KW_REAL_PIN_ACCEPTANCE` / `KW_REAL_PIN_BUDGET`(不用前缀通配;带该前缀的其它名字仍不传,子进程的 `readRealPins` 对带前缀的未知名严格拒绝)。`build` 子命令在登记模式(`corpus: real`)下要求外壳与子命令行的 `--registry-root` / `--run-id` 同源——§19.26-wa2 的 `registryRequired` 已按配置的 `corpus` 判定,覆盖 `build`(W7 既有机制,本块只补用例)。
7. **订正与既有断言变化**:(a) §19.26-w4 的「`wirePipeline` 真装配的 `attempt: null` 只出现在 `cli/main.ts`」订正为 `src/` 内零处(`test/gates/attempt-wire-deps.test.ts` 同步,仍由负例钉住检查器);(b) 同文件「`allowRemoteResponses: true` 只有一个传入点」订正为上条的两个传入点(测试改为钉住两个位置、build 一侧必须是布尔位条件传入、`approveForRealBuild` 恒 false、`approveForRegisteredBuild` 的调用方只有 `cli/main.ts`,强度不降);(c) `test/gates/batch-budget-deps.test.ts` 的 `realBuildId` 提及者由 `{cli/synthetic-gate.ts}` 扩为 `{cli/synthetic-gate.ts, cli/build-attempt.ts}`、`budget/quota-id.ts` 的导入者相应增一;(d) `test/cli/real-build-wiring.test.ts` 里三处经 `runCli` 的真 `build` 用例补传两个登记旗标(拒绝点都在登记之前,断言不变);(e) `test/cli/leak-scan.test.ts` 的两处环境白名单用例:原「`KW_REAL_PIN_ACCEPTANCE` 不传」改为四个精确名放行、带该前缀的其它名字(`KW_REAL_PIN_OTHER` 等)仍不传(整表相等断言保留)。
   （指向：传入点计数由两处改三处，见 §25 第 7 条。）
8. **命名残余**:(a) `KW_TOOL_COMMIT_SHA` 自报,工具不独证;(b) 登记根经封存覆盖层的 fs 写入——登记根若落在语料根之内则只读失败(fail-closed),与数据目录 / 存储根 / 工具仓库的不相交由 `registryRootVerifierOf` 核,控制根与捕获根由 `kw leak-scan run` 外壳核;(c) `start.model` 只记抽取角色名;(d) 终态为 `aborted` 但构建本身已发布时,命令仍返回成功摘要(登记终态才是判据);(e) 估算仍是尽力而为(失败不阻断,只影响偏差报告),预算闸在 G9。
9. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-WIRE-BUILD-FLAGS-REQUIRED、M-WIRE-BUILD-FIXTURE-NO-FLAGS、M-WIRE-BUILD-REAL-PAIRED、M-WIRE-BUILD-ID-QUOTA、M-WIRE-BUILD-QUOTA-DEP、M-WIRE-BUILD-RUNID-FRESH、M-WIRE-BUILD-ATTEMPT-BEFORE-RUN、M-WIRE-BUILD-RESULT-ALWAYS、M-WIRE-BUILD-TERMINAL、M-WIRE-BUILD-Q3-SCOPED、M-WIRE-BUILD-NO-NULL-ATTEMPT(依赖闸侧)。属性:P-W9a(`buildIdOfRun` 由 `quota_id` 与 `run_id` 唯一确定、反解出同一额度身份)、P-W9b(任一失败点之后,装配 / 运行 / 终态计数与阶段一致:复用 / 根核验失败 -> 0)、终态映射属性。

### 19.26-wb 换线块:真语料 `kw build` 生产装配由「一律拒绝」改为「按额度放行」(只增;§0–§19.26-w9 的既有条文不改,本节只**订正**其中「`productionRealBudgetPort` 恒拒、`productionAdapterReady` 恒假」的当前取值;owner 2026-12-20 决定 S5.6 build 预算 = 14,058,612 token,该决定即 build 换线授权;节号是占位,以合并序重排)

1. **范围**:唯一换线位置 = `cli/real-gate.ts` 的 `productionRealBudgetPortOf(host, cfg)`(替代原写死常量)与装配处的凭据检查;`cmdBuild` 经 `assembleRealBuild` 仍是唯一生产装配点。为让真端口能核对「计划与确认一致」,同处新增 `productionRealPlanOf(host)` = `createRealPlanRecomputer({fs, clock})`(与 `--estimate` 同源,只读;**只给 build**)。**不加任何运行期开关、环境变量或旗标**能放行;授权仍 = owner 授权文件 + 验收记录 + 预算确认 + 四个带外摘要,既有闸一概不放宽。
2. **build 端口**:`createQuotaBudgetPort({main: createQuotaChargedView(主账本, {ledgerDirExists}), answer})`,主账本 = `${data_dir}/ledger`(与 `wireModel` 同一份账本 / 同一把锁 / 同一个 `checkLeaf`,只读持锁重放,不追加行)。账本与端口在 `approve` 被调用时才构造(G9 之前零账本 I/O)。放行当且仅当:请求自洽、重算摘要 = 确认摘要、估算上界 ≤ 确认额度、`确认额度 − 已计额 ≥ 一次最小调用且 ≥ 一次 attempt 的 worst`(已计额含未结算预留全额;§19.24b 不变)。
3. **目录探测语义**(同 §19.26-ws 第 3 条):`ledgerDirExists` 经 `host.fs.lstat`,`FsNotFoundError` = 目录确不存在 = 已计额 0(不建目录、不写任何东西);其它探测错误上抛(端口按 `ledger_unreadable` 拒,不当 0);目录在但账本损坏 / 锁忙 / 不可读仍 `ledger_unreadable`。
4. **eval 仍恒拒**:端口对 kind 非 `build`(含形状异常的请求)一律 `denyAllBudgetPort.approve`(`port_not_wired`);eval 不传 `planOf`;`answer` 读取器不接线(取到即 `ledger_unreadable`,防御纵深)。题集锁 v2 未冻结、答题账本 `capScope` 未装配,`realEvalUnreachable` 不变。因此 `denyAllBudgetPort` 在 `src/` 内**只剩** `cli/real-gate.ts` 的 eval 分支一处引用。
   （指向：评测装配已按 `capScope: 'quota'` 接好，但在生产中仍不可达，见 §25 第 1、5 条。）
5. **凭据检查**:复用 §19.26-ws 的 `productionBatchCredentialReady`(装配处传入口已校验的变量名构成的不可变最小快照 `snap`,不在多次 await 之后重读可变 `cfg`;`cfg.model.api_key_env` 所指变量存在且非空;只返回布尔;不另抄一份实现)。`real-gate` 里的 `productionAdapterReady` 删除。它仍是闸序最后一步(G9 之后)才被调用:此前不读任何密钥变量;缺 / 空 -> `E_ADAPTER_CREDENTIAL`。
6. **闸序**(与 §19.26-w9 第 2 条同序,仅取值变化):旗标 -> 变量名 -> 带外摘要 -> 端点 -> 判定质量输入 -> G1–G8 -> **G9(计划重算 -> 真额度端口;预算不足 / 记录不符 / 计划变更一律在此拒,通过物不存在,零登记)** -> 凭据检查 -> 通过物 -> `approveForRegisteredBuild` -> 登记 -> 管线。
7. **依赖闸**:`createQuotaBudgetPort` / `createRealPlanRecomputer` 的值导入者恰为 `{cli/real-gate.ts}`,名字只在该文件出现;`createQuotaChargedView` 的值导入者由 `{cli/synthetic-gate.ts}` 扩为恰好 `{cli/synthetic-gate.ts, cli/real-gate.ts}`;`denyAllBudgetPort` 在 `src/` 内的引用者除其定义模块外恰为 `cli/real-gate.ts`(且在 kind 判断之后);答题聚合的三个构造函数仍零引用;`real-gate` 不出现环境对象下标读取;`real-gate` 与合成批入口的唯一连接 = 对 `productionBatchCredentialReady` 的一条具名值导入(`synthetic-gate-deps.test.ts` 原「real-gate 不引合成批入口」收窄为此,不放宽到别的名字,也不引 `endpoint-names`)。账本目录探测另要求目录是真目录:`lstat` 的 kind 非 `dir`(含符号链接)上抛 -> `ledger_unreadable`,不在链接目标里建锁;祖先链同口径:先经 `guard.resolveTarget(dir)`(越界 / 悬空链接 -> `ledger_unreadable`),目录不存在时最深已存在祖先必须是目录(复用 `today-read.ts` 导出的 `assertAncestorDir`,`ENOTDIR` 不当「账本未建」)(合成批侧同样的既有写法不在本块范围,见汇报)。
   （指向：额度端口、计划重算与答题聚合的导入者清单各加 `cli/real-eval-budget.ts`，见 §25 第 9 条。）
8. **订正**:§19.24b 第 9 条「生产不换线」、§19.26-w9 开头「`productionRealBudgetPort` 恒拒、`productionAdapterReady` 恒假仍原样」对 build 不再成立,以本节为准;`kw build` 的既有 `plan_changed` / `quota_exhausted` / `ledger_unreadable` 等拒绝码与 attempt 登记语义不变。
9. **锚点**(变异表由验收方出;代码里以 `MUTATION-ANCHOR` 标出):M-WIRE-BUILD-PROD-QUOTA(端口取值)、M-WIRE-BUILD-PROD-EVAL-DENY(非 build 恒拒)、M-WIRE-BUILD-PROD-LEDGER-PROBE(目录探测)、M-WIRE-BUILD-PROD-PLAN(计划重算)、M-WIRE-BUILD-PROD-CRED(凭据检查装配)、M-WIRE-BUILD-LEDGER-ANCESTOR-GUARD(祖先链守卫解析)、M-WIRE-BUILD-LEDGER-ANCESTOR-DIR(最深祖先须为目录)、M-WIRE-BUILD-CRED-SNAPSHOT(凭据检查用入口快照);依赖闸侧 M-WIRE-BUILD-PROD-QUOTA-IMPORTERS、M-WIRE-BUILD-PROD-QUOTA-SRC、M-WIRE-BUILD-PROD-CRED-SRC、M-WIRE-BUILD-PROD-NO-DENYALL。**退役**:M-S53-CLI-DENYALL-PORT、M-S53-CLI-NO-KEY、M-QUOTA-PROD-NOT-WIRED(其断言「恒拒 / 无导入者 / 恒假」随换线改为上列正向断言)。

### 19.26-ng 网络护栏:未发出结算与连接熔断(只增;§0–§19.26-wb 的既有条文不改,本节**订正** §7.3「仅此一种情形释放」与 §7.4 `reason` 枚举;节号是占位,以合并序重排)

起因:真跑中运行机到网关的 TLS 握手全部失败(对端约 0.4 秒断开),每块重试满次数,每次都按 `unknown_full` 记预留全额,而请求体一个字节都没发出。本节让账面区分「可证明未发出」与「结果未知」,并在连接持续失败时停止整次构建。

1. **不变量**
   - I1 只有**可证明请求体未写出**的尝试结算为 0(`reason = not_sent`);其余一律沿用 §7.3。拿不准一律 `unknown_full`。
   - I2 同一 `ModelPipeline` 实例(一次构建 / 一次批各一个)内,按尝试结算顺序连续 `NOT_SENT_STOP_STREAK = 5` 次 `not_sent` 即熔断。熔断后任何尝试在来源校验、出站扫描、审批预检、预留之前被拒:零预留、零账本行、零请求。熔断不会自行恢复。阈值是常量,无配置键、无开关。
   - I3 预算三层与并发准入、`overrun` / `over_cap_component` 判定、§7.6 违规码全部不变。
2. **传输层判据**(`adapters/http-transport.ts`)
   - Node `http.ClientRequest` 先把 `end(body)` 的请求体放进自身缓冲,套接字连上之后才写出;https 的 TLS 套接字在握手完成(`secureConnect`)之前不发应用数据(Node 不启用 0-RTT)。
   - 分界:`request` 的 `'socket'` 事件里,若 `socket.connecting !== true`(已连上或复用),立即记「可能已写出」;否则在 https 的 `'secureConnect'` / http 的 `'connect'` 事件时记。之后任何失败都按可能已写出处理。
   - 分界之前的 `'error'`(DNS 失败、连接被拒、TLS 握手失败或被掐断、`request` 同步抛错)抛 `TransportError('network', {notSent: true})`。`lib.request` 之前的零连接拒绝(`bad_request` / `insecure_origin`)同样带 `notSent: true`。`aborted`、`body_too_large` 一律不带。
   - 不以 request 的 `'finish'` 为界:`finish` 表示全部字节已交给内核,首字节可能早已上线;以它为界会把部分写出误判为未发出。
   - `TransportError` 新增只读字段 `notSent: boolean`(缺省 `false`,构造参数只认布尔真值)。`kind` 集合不变,连接被拒仍是 `network`。
3. **结果映射**(`adapters/http-adapter.ts`):`Usage` 新增 `{kind:'not_sent'}`(只增)。`TransportError.notSent === true` 时,`network` 映射为 `retryable{cause:'network', usage:not_sent}`,`bad_request` / `insecure_origin` 映射为 `protocol_error{code, usage:not_sent}`;其余与 §16.3 / §16.11 相同。fake 脚本只在 `retryable.usage` 上接受 `{kind:'not_sent'}`(单键),其余步骤仍拒。
4. **结算**(`budget/accounting.ts`):`isNotSent(outcome)` 是唯一判据,结算与熔断共用。只认两种形状,且 usage 恰为单键 `{kind:'not_sent'}`:`retryable` 且 `cause = network`;`protocol_error` 且 `code ∈ {bad_request, insecure_origin}`。满足则 `charged = 0`、`reason = not_sent`、不带 `actual`。`ok` / `policy_refusal` / 其它 cause / 其它 code 带 `not_sent` 一律 `unknown_full`;`aborted`(超时)先判,恒 `timeout_full`。§7.3「差额返还仅此一种情形」订正为两种:exact 未超额与 not_sent。
5. **账本**(§7.4 / §15.2 订正):settle 行 `reason` 增 `not_sent`;写入端与重放端共用校验:`not_sent` 必须 `charged = 0` 且无 `actual`,否则 `E_LEDGER_CORRUPT{row_settle_charged | row_settle_actual}`。答题账本 `a_settle` 同规则。含 `not_sent` 行的账本不能被本节之前的版本重放(那些版本会报 `E_LEDGER_CORRUPT`),只能前向使用。偏差报告(§16.7)不加字段,not_sent 按 0 计入 `actual`。
6. **熔断位置**(`model/breaker.ts` + `model/pipeline.ts`):熔断器由 `createModelPipeline` 内部创建,不经依赖注入,装配处无法漏给或关闭。每次尝试迭代开头、attempt 前置检查之后先查熔断;每次结算之后按 `isNotSent` 记一笔(超时记为非未发出)。使熔断打开的那次尝试结算后,该次调用直接返回 `denied{unreachable}`,不再重试。`unreachable` 是内部拒绝层,不落账,先例同 `provenance`。
7. **构建出口**(`pipeline/pipeline.ts`):
   - 抽取:`denied{unreachable}` 映射为块 `failed`(cause `unreachable`),不记入预算拒绝。抽取循环见到即停,剩余块按 `failed` 计,`closeBuild(stopped)`,抛 `E_BUILD_INCOMPLETE{stop:'unreachable', failed_chunks, planned_chunks, rejected_files}`,退出码 5,不发布。
   - 核对 / 整理:判定器与整理器把 `unreachable` 记入各自的拒绝层;发布之前(审批类否决之后)若出现,`closeBuild(stopped)` 并抛 `E_BUILD_INCOMPLETE{stop:'unreachable', phase}`,退出码 5,不发布。
   - 选 `E_BUILD_INCOMPLETE` 而不新增错误码:网络不可达不是预算或审批违规,不应走退出码 4;它和「策略拒绝连续停机」(`stop:'policy'`)同属构建未完成,已有 `stop` 字段承载原因。attempt 登记把它映射为 `failed`(不是 `budget_exhausted`),与既有映射一致。
   - 合成批与评测答题用的是同一管线,熔断同样生效;被拒尝试按各自既有的 `denied` 路径处理,本节不另加出口。
8. **不在本节**:运行前连通探测不进产品(运行环境脚本自行处理);读取密钥的次序不变;连接阶段的超时仍按 `timeout_full` 全额(无法区分是否已写出,取保守)。
9. **锚点**(变异表由验收方出):M-NETGUARD-NOTSENT-SHAPE、M-NETGUARD-NOTSENT-USAGE、M-NETGUARD-SETTLE-ZERO、M-NETGUARD-ROW-ZERO、M-NETGUARD-AROW-ZERO、M-NETGUARD-TRANSPORT-BOUNDARY、M-NETGUARD-TRANSPORT-CONNECTED-SOCKET、M-NETGUARD-TRANSPORT-NETWORK-ONLY、M-NETGUARD-ADAPTER-MAP、M-NETGUARD-BREAKER-STREAK、M-NETGUARD-BREAKER-RESET、M-NETGUARD-BREAKER-BEFORE-RESERVE、M-NETGUARD-BREAKER-SAME-PREDICATE、M-NETGUARD-EXTRACT-MAP、M-NETGUARD-BUILD-STOP、M-NETGUARD-LATE-STOP。属性用例:任意「未发出 / 未知网络失败 / 成功」序列下,未发出尝试账面恒为 0,熔断恰在第一段连续 N 次未发出之后打开,之后零新增预留(`test/model/netguard-breaker.test.ts`);任意结果形状下 `not_sent` 当且仅当 `isNotSent`(`test/budget/netguard-settle.test.ts`)。

### 19.26-dp 报告路径订正:命令输出只给相对 `data_dir` 的路径(只增;订正 §16.15 的 `deviation_report` 与 `kw eval-judge` 的 `report_file` 取值;节号是占位,以合并序重排)

1. `kw build` 的 `deviation_report` = `eval/estimate-deviation-<build_id>.json`,`kw eval-judge` 的 `report_file` = `eval/judge-quality-<run_id>.json`,都相对 `data_dir`。落盘位置、文件内容与权限不变。
2. 理由:绝对路径带本机目录名;真语料运行的标准输出要过收尾泄漏扫描(§19.6),带绝对路径会让一次已正常发布的构建被判命中。`kw eval` 的 `report_file` 原样回显调用方 `--out` 给的路径,不在此列;它的真路径接线(尚未做)须另行满足 §19.6。
3. 兼容:两个字段都是给人看的附带信息,不进任何摘要、发布物或登记行,也不属于 §16.16 的版本集合,`kw_contract` 不升。读旧取值的脚本要自己接上 `data_dir`。
4. 锚点:M-DEV-REPORT-RELPATH、M-JUDGE-REPORT-RELPATH。
5. 订正行:第 1 条里 `kw eval-judge` 的 `report_file` 只在回环分支(配置不带 `egress.synthetic_batch`、来源为回环 + 夹具)的输出里有;合成批受闸入口的输出键集不含它。

### 19.26-ep 错误行不带绝对路径(只增;节号是占位,以合并序重排)

1. 范围:`kw` 写到 stderr 的 `error: <code> <detail>` 行(含 `kw --version`、`kw leak-scan`)。错误码、退出码、`detail` 的键、`reason` 等非路径取值不变;进程内的 `detail` 对象不变,只改渲染。渲染点唯一:`cli/error-line.ts`。
2. 规则:`detail` 里每个字符串叶子与键名,从第一个绝对路径(含 `~/`)起点到串尾整段换掉(路径可含空格,结尾无从判断)。起点 = 前一个字符不是 ASCII 字母 / 数字 / `_`、且后面还有字符的 `/`(单独一个 `/` 不带任何本机名字);不含起点的串逐字节原样。`.` 之后也算起点:配置校验把未知键名接在 `.` 后面,键名可以是绝对路径。改名后相撞的键加 `#2`、`#3`,不丢字段。
3. 换成什么:`data_dir` 之下 -> `<data_dir>/<相对部分>`(本身、或相对部分带 `..` -> `<data_dir>`;相对部分后面若还跟着文字,保留并按第 2 条再扫一遍);存放目录之下 -> `<storage_root>`;恰为 `data_dir` / 存放目录的祖先 -> `<data_dir_ancestor:N>` / `<storage_root_ancestor:N>`(向上 N 层);否则按最长匹配取 `<source_root>` / `<tool_repo>` / `<home>` / `<cwd>`(同长取前者);都不是 -> `<path>`。配置校验完成之前抛的错只认得后三类。
4. 漏网异常:`cli/bin.ts` 接 `uncaughtException` / `unhandledRejection`,只出 `error: E_INTERNAL {}`,退出码 1,不打印 message / stack。
5. 不在本节:成功输出(stdout)里的路径(如 `kw init` 的 `written`)不变。
6. 锚点:M-ERRLINE-MAIN、M-ERRLINE-VERSION、M-ERRLINE-SEEN、M-ERRLINE-SCRUB、M-ERRLINE-KEYS、M-ERRLINE-TAIL、M-ERRLINE-DOTDOT、M-ERRLINE-DOT、M-ERRLINE-CRASH。

### 19.26-c6 真适配器接 `answer`:显式答题模型、上界同源与题面折算(只增;§0–§19.26-dp 的既有条文不改,本节**订正** §19.16 第 34 条 (c) 对 HTTP 适配器的取值、§19.26-wa1 第 1 条「eval 估算在其后追加」的取表处与 §19.22 第 4 条 `question_max_chars` 的取值;节号是占位,以合并序重排)

1. **显式答题模型**:`createHttpModelAdapter`(与 `httpAdapterFactories` 的入参)增可选 `answerModel`。给了才支持 `answer` 用途:请求体的模型名取它,不回退到任何角色名;派发前检查、编码、协议选择、发送、响应校验与错误归类和 `extract` / `verify` 是同一条代码路径。没给 = 仍恒回 `protocol_error{answer_not_supported}`,零编码、零读密钥、零连接。空串 / 非字符串 -> 构造即抛 `E_CONFIG_HALF{model.models.answer}`。claude-cli 没有这个入口,仍恒拒。
2. **真路径仍不可达**:今天没有任何生产装配给 `answerModel`(`constructHttp` 不从 `model.answer_model` 取;依赖闸钉住)。生产额度端口对 `eval` 恒拒、`realEvalUnreachable`、`eval_adapter_not_fake` 都不变;接线与换线各是单独的块。
   （指向：评测装配会传 `answerModel`，但该装配在生产中仍不可达，见 §25 第 1、7 条。）
3. **上界同源**:`adapters/wire-bound.ts` 增 `answerModelNames(models, answerModel)` = 三个角色名 + 答题模型名。配了答题模型的适配器与 eval 估算(`evalPlanFromEstimate`)都只从它取表,不得手写追加。build 估算与合成批仍只用 `roleModelNames`,而它们的装配不给 `answerModel`,所以加入答题后 build 计划摘要、合成批计划摘要与预算身份不变。**装配约束**:同一个适配器实例若既答题又服务 build,答题名更长时 build 的运行期预留会超出 build 估算,不得这样装配。
4. **题面折算**:题面在载荷里先 `JSON.stringify` 一次,请求体编码再转义一次,控制字符与孤立代理项一个码元占 7 字节,超出估算的「每码元 6 字节」。`question_max_chars` 改为每题「UTF-16 码元数」与「两次编码后的字节数 / 6(向上取整)」的较大者,再取全题集最大值。两次编码后不超过每码元 6 字节的题面(含引号 / 反斜杠 / 换行 / 中文)取值不变,eval 计划摘要不变;只有以控制字符 / 孤立代理项为主的题集数值变大(此前偏小)。
5. **不变量**:任意模型名、题面、读入内容与重试次数下,eval 估算 >= 答题账本的预留 >= 实际请求体字节。供应商侧另计的 token 不在内(§16.4 订正:余量是经验值,超出照旧走 `overrun`)。
6. **没有授权或额度 = 零请求**:缺凭证 / 伪造凭证 -> `no_voucher`;缺授权 / 授权用途不是 `answer` -> `no_authorization`;凭证额度小于请求 -> `voucher_mismatch`;重复使用 -> `voucher_reused`;审批或答题额度不过 -> 管线 `denied`。都在读密钥与连接之前。`approval/*` 不需要改:用途枚举早已含 `answer`,判定与签发对用途一视同仁。
7. **锚点**:M-C6-ANSWER-MODEL-NAME、M-C6-ANSWER-BOUND-NAMES、M-C6-QUESTION-DOUBLE-ENCODE、M-C6-PROD-NO-ANSWER-MODEL、M-C6-ANSWER-NAMES-USERS;M-S53B3B-ADAPTER-NO-ANSWER 移到「答题模型缺失即拒」那一行。

## 20. KW6 块契约:远端存放(ssh 与 cloudflare)(只增不改;节号是占位,以合并序重排)

本节只新增,不改 §0–§19 的任何原文。拆块与文件范围见 `KW6-PLAN.md`。需要项目负责人拍板的项在该文件「待定清单」,本节按**缺省的严格取值**书写;放宽须先订正本节。

> **冻结后订正(2026-12-22,owner D6)**:负责人拍板「首版就允许(带审批)」发布真语料产物到远端。原条款文字保留,受影响处以同名注记指向 §20.13;注记与原文冲突时以 §20.13 为准,§20.13 未提到的原条款全部照旧。

### 20.0 范围与开门条件

- 做:`ssh` 与 `cloudflare` 两个存放后端的发布与读取;cloudflare 的只读远端 MCP(Worker);`kw setup cloudflare | gateway | ssh`;新命令 `kw pull`。
- 不做:`kw export`(仍为 `E_REFUSED`);版本回收(任何后端都**不删除版本**);技能上架与安装分发(第 7 块)。
  - **冻结后订正(2026-12-22,owner D6)**:「不删除版本」增唯一例外,即 §20.13 第 8 条的撤销清除。
- **只发合成语料**:远端后端下,(a) `project.corpus: real` → 拒;(b) 参与发布的**快照清单** `corpus` 字段 ≠ `fixture` → 拒(`--rebuild` 旧快照同样核,只看当前配置挡不住)。两者都是 `E_BACKEND_UNAVAILABLE{reason:'real_corpus'}`,发生在任何远端连接、分配、模型调用之前(M-RS-REAL-CONFIG、M-RS-REAL-SNAPSHOT:真语料旧快照加当前合法夹具配置,零连接零调用零上传)。解除须另起订正段,至少写明远端面如何纳入 §19.6 泄露扫描、发布端只读已封存且 PASS 的不可变字节(§19.18)。
  - **冻结后订正(2026-12-22,owner D6)**:本条不再是最终规则。某后端未列入 §20.13 的真语料开门表时,本条的行为(错误码、`reason`、零连接、两个锚点)原样有效;列入后由 §20.13 的门槛取代。
- **开门**:生产装配里有一张「已放行后端」常量表(初始只有 `local`);不在表里的后端一律 `E_BACKEND_UNAVAILABLE`、零远端调用(用例自动化断言)。某后端在 §20.12 的整列(含它的 `setup`)通过后,才以单独提交把它加进表。子块合入不等于放行。
  - **冻结后订正(2026-12-22,owner D6)**:普通开门只要求 §20.12 第 1–6 行;第 7 行只决定 §20.13 第 1 条的真语料表,不阻塞合成语料放行。§20 开头所称「待定清单」现为 `KW6-PLAN.md`「已定事项」。

### 20.1 不变量与端口

三种后端共用同一套发布编排(§11.3 的 7 个状态)、同一份提交预检(`staleCheck`)与同一份**纯校验模块**(清单解析、版本资格、摘要与事实解析;从现有 `publish/` 提出,本机读者、`pull`、Worker 都用它,不各写一份)。后端差异只在端口实现与下表的**提交策略**里。

| 端口                  | 窄接口                                                                                          | 说明                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `PublishTarget`       | `repair()`、`writePrefix(release)`、`verify(releaseId, expected) -> VerifiedRelease`、`pointer` | `local` 实现 = 现有行为原样搬移(既有用例一字不改地仍绿)   |
| 条件指针              | `read() -> Head`(指针、历史、**不透明条件令牌**)、`commit(head, next, proof)`                   | 令牌随读取结果显式传入,实现内不保留「上次读到的」可变状态 |
| 代际 / 修订分配       | 沿用现有两个接口                                                                                | 远端后端在组合根注入远端实现(§20.3)                       |
| `ReleaseSource`(只读) | `readHead()`、`get(releaseId, path)`、`list(releaseId)`                                         | 无任何写方法;`pull` 与 Worker 只依赖它                    |

每个端口方法在类型注释里写明前置条件、成功后置条件、失败后可能残留什么、能否重试,以及它对应哪些故障注入点。`repair()` 的报告分公共部分与后端诊断部分,对象存储不伪造本地文件状态。

`VerifiedRelease` 只能由目标实例的 `verify` 签发(私有登记,照 §15.5),绑定目标身份与 `(release_id, release_sha256, generation, revision)`;伪造对象、复制对象、跨目标、元组被换、新进程复用旧证明,一律在指针写入前 `E_INTERNAL`(M-RS-PROOF-TARGET)。证明不跨进程、不上线缆。

所有后端都成立(ROADMAP KW1b 放行线 3 的四条照旧,另加下列各条)。其中 I4 的路径文法与 `VerifiedRelease` 的目标实例绑定是**只对远端后端的收紧**:`local` 现行接受的输入与证明登记方式不改。

- I1 唯一版本前缀 `releases/<release_id>/`;前缀内任何对象**绝不覆盖**。
- I2 指针的每一次写入都是条件写,首次创建也带条件。**没有任何代码路径能无条件写指针。**
- I3 指针只能指向经本次 `verify` 从**存放端重读字节并复算摘要**通过的版本。
- I4 上传对象 = `RELEASE.json.files` 加 `RELEASE.json`,**且**每个路径都在发布产物路径文法内(§17.1 页面文法的 `.md`、`facts.json`、`contrib.json`、`RELEASE.json`)。清单合法但含别的路径、重复路径或折叠大小写后冲突 → `E_RENDER_INCONSISTENT`。上传、远端接收、`pull` 落盘用同一份规则(M-RS-PATH-GRAMMAR)。快照、缓存、账本、日志、`private/` 因此永不上传。
- I5 任何时刻远端只接受严格更大的 `(generation, revision)`。
- I8 远端后端的版本大小有上限:单文件 ≤ 16 MiB、单版本 ≤ 20000 个文件且 ≤ 512 MiB、历史 ≤ 1000 条;超限在任何上传之前拒(`E_BACKEND_CAPABILITY`,历史超限的 `reason:'history_full'`,其余 `too_large`)。各上限测 N-1 / N / N+1。
- I9 **归属与初始化状态机**:`empty → claimed → ready`。`claimed` = 有 `owner`,它不可覆盖、以「不存在」条件创建,形状封闭:ssh 为 `{v:1, project, proto}`;cloudflare 为 `{v:1, project, proto, bucket, auth_bucket}`,两桶各一份、内容相同。`ready` = 另有以「不存在」条件创建的 `ready` 记录。`setup` 在资源建出后按固定次序写:版本端 `owner` → 授权桶 `owner`(仅 cloudflare)→ 分配记录 → `ready`,每个都可在崩溃后续做。非空而无 `owner`、或 `owner` 与本项目不符 → 拒;`owner` 相符而无 `ready` → 只有 `setup` 可续做,其余操作拒;`ready` 在而分配记录缺失 → `E_STATE_CORRUPT`,不补建。核验按角色:发布者与 `pull` 只读版本端的 `owner` / `ready`(不需要授权桶权限),Worker 与 `setup` 核两桶且内容一致。每个写入边界各一条崩溃用例,另测两个项目并发认领(M-RS-OWNER、M-RS-INIT-STATE)。
- **冻结后订正(2026-12-22,owner D6)**:I9 的 `owner` 形状增必填键 `corpus_class`,见 §20.13 第 3 条。
- I7 远端凭据与查询令牌的值不进 argv、配置、`data_dir`、日志、错误消息(交付例外见 §20.11)。

**提交策略**(能力差异在此声明,harness 不得自行决定):

| 策略           | 用于                         | 条件失败后                                                                                                |
| -------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------- |
| `reread_retry` | `local`(§11.4 原样,语义不变) | 重读重比,代际更高者可继续提交                                                                             |
| `base_bound`   | 远端后端                     | **基版绑定 I6**:指针当前元组 ≠ `base` → `E_STALE_REJECTED{reason:'base_moved'}`,不换期望值重试,须重新构建 |

`base` = 丢源比较实际读取的那个版本的元组 `{release_id, generation, revision, release_sha256}`(首次为「不存在」),**取自 `loadPrevious` 打开的同一个句柄**,不另读一次(M-RS-BASE-BIND、M-RS-BASE-SAME-HANDLE)。理由:多发布者没有共享的 `build.lock`,只比代际会让丢源比较漏掉中间版本(§8.4)。
`reason` 是封闭枚举 `base_moved | stale_key`。`base_bound` 下两者同时成立时一律报 `base_moved`(预检、条件写失败、重读判定三个入口同一次序);基版相符而代际不够大才报 `stale_key`。`reason` 须从端口传到 CLI:`rejected_stale` 结果增封闭枚举 `reason`,`exitOnPublish` 保留它;CLI 用例断言 code、退出码、reason。

**跨机丢源**:上一版快照与 `private/` 不上传,故另一台机器判不出改名;沿用现行「上一版快照不可用 → 改名按删除处理」。但仅此不够保守:改名后的块会被当作新证据,按 §8.4(b) 解除别的墓碑(`merge/lost.ts` 的 `news` 依赖改名映射)。故远端后端在存在上一版发布而其快照不可用时,**本次禁用 (b) 自动解除**,只认 (a) 块恢复与 (c) `lost_ack`;`local` 行为不变。必过反例:同一键由 A、B 两块支持,本次 A 改名、B 删除,第二台机器上 B 的墓碑仍在、该键不出「现行」(M-RS-LOST-NO-NEWS)。另一必过用例:两个 `data_dir` 对同一组语料变化(改名、删除、源不可读、解析参数变化)连续构建,按 `(fact_id, 块的 stable_key)` 比较,同机有墓碑的键在第二台机器上也有墓碑且不出「现行」(M-RS-LOST-SUPERSET)。

### 20.2 发布协议一致性套件

单一来源:一个导出 `describePublishConformance(harness)` 的用例文件;各后端只提供 harness(建空存储、建发布者与读者、按命名点注入故障、直接读原始存储、声明提交策略),harness 不得模拟预期结果、跳过或改写用例。

| harness                                            | 被测业务实现              | 运行方式                                                            |
| -------------------------------------------------- | ------------------------- | ------------------------------------------------------------------- |
| `local`                                            | 现有实现                  | 缺省套件                                                            |
| `remote-mem`(远端编排 + 内存目标端口)              | 远端公共编排              | 缺省套件                                                            |
| `ssh-loopback`(传输换成本机子进程跑同一个远端助手) | ssh                       | 独立 CI 作业(`kw-ssh-conformance`;FM08 次数多、耗时长,移出缺省套件) |
| `ssh-sshd`(真 `ssh` 连一次性容器)                  | ssh                       | 重型作业                                                            |
| `object-fake`(内存对象原语,按 §20.6)               | 对象后端(真实现,只换原语) | 缺省套件                                                            |
| `object-emulated`(本地模拟器)                      | 同上                      | 重型作业                                                            |
| `object-real`(真 R2)                               | 同上                      | 仅显式环境变量开启                                                  |

元测试(M-CONF-NO-SKIP):期望的用例 ID 与各策略适用矩阵放在**独立冻结文件**里(不从用例文件生成);每个 harness 跑完核对每个适用 ID **完成次数恰为 1**,跳过、todo、提前返回都算红:冻结文件另列每个用例必达的注入点与断言检查点,完成标记只在最后一个业务断言之后记。元变异至少三种:提前返回、少跑一个子场景、少跑一个种子。`object-real` 缺开关或缺凭据时放行脚本不得生成放行记录。模拟器不支持的原语不得由 harness 补齐后算作模拟器通过;其版本锁定,能力范围开工前查清。
判定用的 oracle 不得复用被测的 `staleCheck` 或 §20.7 函数。

| ID    | 适用           | 场景 → 必须出现                                                                 | 变异锚点                                      |
| ----- | -------------- | ------------------------------------------------------------------------------- | --------------------------------------------- |
| CF01  | 全部           | 两个首次创建用同一「不存在」条件提交 → 恰一次条件写成功,另一个按策略处理        | M-CONF-CREATE-COND                            |
| CF02  | 全部           | 顺序两次发布 → 旧版按 `release_id` 仍可读且字节不变                             | M-CONF-HISTORY                                |
| CF03  | 全部           | 旧快照晚到 → `REJECTED_STALE`,指针字节不变                                      | M-STALE-CHECK                                 |
| CF04  | 全部           | 两发布者读到同一指针后交错 → 同一期望恰一次成功                                 | M-UNCOND-CURRENT、M-RS-REMOTE-CAS             |
| CF05a | `reread_retry` | 低代际先提交、高代际后提交 → 成功                                               | (既有行为)                                    |
| CF05b | `base_bound`   | 同上 → `base_moved`                                                             | M-RS-BASE-BIND                                |
| CF06  | 全部           | 前缀已存在且内容不同 → `E_RELEASE_EXISTS`,原对象不变                            | M-RS-PREFIX-NOCLOBBER                         |
| CF07  | 全部           | 核验前对象被改、缺失、多出 → 不提交                                             | M-RS-VERIFY-REMOTE                            |
| CF08  | 全部           | 页面被改;指针与清单被改而与历史不符;指针与历史结构非法 → 读取拒绝               | M-READ-VERIFY、M-READ-ANCHOR、M-RS-HEAD-SHAPE |
| CF09  | 全部           | 指针缺失但存放端留有「曾提交」证据(journal 或 `initialized`)→ `E_STORE_CORRUPT` | M-RS-CURRENT-LOST                             |
| CF10  | 全部           | 显式读取未提交 / 孤儿版本 → `E_RELEASE_UNPUBLISHED`                             | M-READ-ELIGIBLE                               |

持发布凭证者把指针、历史、清单、页面**整体一致地改写**不在任何用例的防御范围内。

### 20.3 代际与修订号(订正 §11.2 问题 Q3 的待定部分)

远端后端以**存放端**为权威。远端分配记录是一个规范 JSON `{v:1, generation_last, revisions:{"<gen>": last}}`,以条件写更新(冲突重读,最多 5 次,耗尽 `E_CAS_EXHAUSTED`)。`generation = max(远端记录, 本机记录, 远端指针代际) + 1`;某代际在 `revisions` 里没有条目是正常的(从 0 起,但若历史里已有该代际则从其最大修订 +1)。结果写回本机记录。记录的创建次序见 I9:`ready` 在而分配记录缺失、或记录小于历史高水位、或不可解析 → `E_STATE_CORRUPT`,不重置。到达安全整数上限即拒。不读时钟。分配响应丢失或本机回写失败:号码作废、构建失败、不复用,允许空洞。分配记录被单独回滚到仍高于历史高水位的旧值,不在防御范围。`--estimate` 不分配。
锚点:M-RS-ALLOC-REMOTE(两个 `data_dir` 并发分配两两不同)、M-RS-ALLOC-NORESET。

### 20.4 本机镜像与 `kw pull`

远端后端的 `storage.local.root` 是镜像:起始为空或带匹配的来源记录;非空而无记录(例如从 `local` 切过来)或目标身份不符 → `E_STORE_CORRUPT{reason:'mirror_foreign'}`,须换新目录。本机读者(`status`、`mcp`、技能)打开版本前核来源记录的目标身份,且本机指针元组须是记录里的 `installed` 或 `previous`(M-RS-MIRROR-ORIGIN)。读者读这个镜像,从不直接读远端、从不自动同步,因此可能落后(按快照时间判龄照常)。`kw build` 在分配代际之前先同步镜像,失败 → 构建失败且零模型调用;发布成功后再同步一次,失败不改变发布结果,摘要输出 `mirror: stale`。
`pull`(含构建内的同步)持 `data_dir/state/build.lock`,与构建和另一个 `pull` 互斥(占用 → `E_BUILD_LOCKED`;构建内同步复用已持有的锁)。

顺序:

1. 审批(§20.9)与凭据核对;
2. **读远端 head 一次**,固定 `(指针元组, 远端 commit_seq)`;此后不再读指针。`Head = empty | present`:远端 `empty` 且镜像空 → 成功,`base` = 不存在;镜像或来源记录曾有版本而远端 `empty` → 按回退拒。从空存储到首次 `build` 须有全链路用例;
3. 对照**镜像来源记录** `{target_id, remote_commit_seq, installed, previous}`(持久化,按远端目标身份隔离):远端序更小、同序不同元组、序更大但 `(generation, revision)` 变小 → `E_STORE_CORRUPT{reason:'remote_regressed'}`;目标身份变了 → `E_STORE_CORRUPT{reason:'target_changed'}`。本机指针自己的 `commit_seq` 与远端序**不比较**;
4. 取 `RELEASE.json`,按纯校验模块与固定元组核对;只取清单列出的文件进暂存,逐个核字节数与摘要;
5. 版本目录落位后,持久化来源记录(新元组记为 `installed`;`previous` = **安装前本机指针实际指向且核验通过**的元组,无指针则为空,**不是**上一条记录的 `installed`;连续两次崩溃且期间远端推进的用例:每个边界旧版仍可读,最终重拉收敛),再按 §11.4 提交到本机指针。本机指针已是该元组 → 无操作成功。目录已在而指针未换(崩溃残留)→ 按清单重新核对完整集合、摘要、元组,完全相同则续做,有任何不同即拒且不覆盖。每个持久化边界各一条崩溃用例。

本机指针线性化之前的失败:本机指针不变;之后的失败按 §11.4(`E_COMMIT_UNKNOWN`)。
锚点:M-RS-PULL-PIN、M-RS-PULL-LISTED-ONLY、M-RS-PULL-REGRESS、M-RS-PULL-LOCK、M-RS-MIRROR-BEFORE-BUILD。

### 20.5 ssh 后端

**形态**:远端装同一协议版本的 `kw`;本机经 `ssh` 启动固定命令 `kw remote-store --stdio`。远端助手在远端文件系统上运行 §11 的 `local` 实现,因此条件更新、锁、journal、崩溃恢复都是既有代码,远端进程即提交串行点。禁止用远端 shell 片段拼装文件操作。

**目的地 = 配置字面量**:不读用户与系统的 ssh 客户端配置(`-F none`),主机、端口、用户只来自 `storage.ssh.host` / `port`(缺省 22)/ `user`(后两个是新增可选键,`user` 使用时必填,缺失 → `E_CONFIG_HALF`)。固定附加:`BatchMode=yes`、`StrictHostKeyChecking=yes`、`ForwardAgent=no`、`ClearAllForwardings=yes`、`PermitLocalCommand=no`、`ProxyCommand=none`、`ProxyJump=none`、`ControlMaster=no`、`ControlPath=none`、`CanonicalizeHostname=no`。别名、跳板、代理因此不支持。密钥取自代理进程或默认身份文件;指纹取自使用者的 known_hosts,未知或不符 → `E_BACKEND_IO`,零业务帧。
`host` 匹配 `^[A-Za-z0-9][A-Za-z0-9._-]*$`、`user` 匹配 `^[a-z_][a-z0-9_-]*$`(首字符 `-` 即拒);`dir` 绝对路径、字符集 `[A-Za-z0-9._/-]`、无 `..`。`dir` 与一切数据只经帧传送,不进命令行;本机以 argv 启动,不经 shell。

**帧协议**(开工前冻结,改动升 `proto`):4 字节大端长度 + JSON 头(≤ 64 KiB)+ 可选二进制体(≤ 1 MiB);大文件、head 历史、文件列表与诊断都按段传,带序号与末段摘要;大小上限见 I8;一次只有一个在途请求;单操作超时 60 秒。握手带 `proto: 1` 并固定本会话的 `dir`,之后的帧只带逻辑 id 与相对路径。操作是封闭判别联合,合法次序成表(握手 → 读/分配/暂存 → 写 → 落前缀 → 核验 → 提交);未知操作或字段、超长、乱序、重复提交 → 断开并清本会话暂存。测试从协议表生成非法输入与非法迁移。
**远端自己校验**:每个入参运行时校验后只用那一份解析结果;`dir` 过与本机同级的 PathGuard 与权限检查(属主、`0700`、无符号链接、不在工具仓库或 git 树内);直接对助手发协议帧的负例不经本机预校验。命名残余:持该 ssh 账号者本就能直接改文件,助手不是对它的授权边界。

锚点:M-SSH-DEST-LITERAL、M-SSH-NO-ARGV-DATA、M-SSH-HOSTKEY-STRICT、M-SSH-FRAME-STRICT、M-SSH-FRAME-ORDER、M-SSH-ROOT-GUARD、M-SSH-PROTO。

**违例立即拒绝(6a3 订正,只增;上文原文不改)**:协议两端遇到违例都当场拒绝并断开,不等下一帧、不等对端关闭、不靠单操作超时兜底。

| 锚点 | 端 | 拒绝分支 → 结果 | 负向用例 |
| --- | --- | --- | --- |
| M-SSH-STATE-PRECOND | 远端 | 次序表之外的第二道准入闸:操作依赖的会话事实(已握手、存放实现已开、有进行中的暂存)不在 → `fatal{state}` 后断开。次序表正确时不可达;防止次序表漂移时以空 `dir` 读写文件 | `test/remote/frame-order.test.ts`「准入第二道闸」 |
| M-SSH-STATE-HELLO-ONCE | 远端 | 已握手再 `hello` → `fatal{state}` | 同上「已握手再 hello」 |
| M-SSH-STATE-HANDSHAKEN | 远端 | 未握手的任何非 `hello` 操作 → `fatal{state}` | 同上「未握手读 / 未握手建目录」 |
| M-SSH-STATE-MKDIR-ONCE | 远端 | 存放实现已开时 `setup_mkdir` → `fatal{state}` | 同上「目录已开再建目录」 |
| M-SSH-STATE-TARGET | 远端 | 存放实现未开时读、写分配、暂存、提交 → `fatal{state}` | 同上「无存放实现……」 |
| M-SSH-STATE-STAGING | 远端 | 无进行中的暂存时 `stage_part` / `prefix_write` → `fatal{state}` | 同上「无暂存收段 / 无暂存落前缀」 |
| M-SSH-CLIENT-UNSOLICITED | 本机 | 没有在途请求时收到任何字节(整帧或半帧)→ 当场断开,本会话之后的请求 `E_BACKEND_PROTO{unsolicited}`,零业务帧 | 同文件「没有在途请求时远端说话」 |
| M-SSH-CLIENT-TRAILING | 本机 | 一个应答(ok / 段 / err)收完时缓冲里还有字节 → `E_BACKEND_PROTO{trailing}` 并断开;该请求按「已发出」处理(提交 / 分配 → `unknown`) | 同文件「应答之后多出字节」 |

乱序请求在输入保持打开时也须在有界轮数内得到 `fatal{order}` 并结束会话(`frame-order.test.ts`「远端助手:乱序请求……」,M-SSH-FRAME-ORDER 的有界负例);应答收到一半流结束 → `E_BACKEND_IO{closed}`(既有行为,同文件有回归用例)。

### 20.6 cloudflare 后端:对象存储条件写接口契约

两个桶:**版本桶**(`releases/<release_id>/<path>`、`claims/<release_id>`、`current`、`initialized`、`alloc`、`owner`、`probe/`)与**授权桶**(名 = 版本桶名加 `-auth`,只有 `tokens`、`owner`)。

**前缀声明**:写任何版本对象之前,先以 P1 创建 `claims/<release_id>` = 本清单的 `release_sha256`。已存在且相同 → 续传;不同 → `E_RELEASE_EXISTS`,一个版本对象都不写。单键排他挡不住两份清单在同一前缀下各写各的文件,故必须先声明;两份不同清单同 ID 交错的用例必过(M-OBJ-CLAIM)。

`current` 是单个规范 JSON `{v:1, pointer: Pointer, history: Anchor[]}`,指针与历史在**同一次**条件写里更新,没有 intent / done 两步。读者、Publisher、`pull`、Worker 共用一个结构校验:`history` 长度 = `pointer.commit_seq`;末项逐字段等于指针元组;`(generation, revision)` 严格递增;`release_id` 不重复。任一不符 → `E_STORE_CORRUPT`。
`history` 上限 1000:第 1000 次可提交;已有 1000 条时在**分配代际之前**拒(`E_BACKEND_CAPABILITY{reason:'history_full'}`),提交处再核一次。
`initialized` 在首次建 `current` 成功**之后**以「不存在」条件写入,两步间崩溃由下一次发布补写。指针缺失而标记在 → `E_STORE_CORRUPT`。命名残余:标记写成之前指针即被外部删除,察觉不到(CF09 不覆盖此窗口)。

| 原语                | 要求                                                            |
| ------------------- | --------------------------------------------------------------- |
| P1 create-if-absent | `If-None-Match: *`;键已存在 → 可区分的「前置条件失败」,内容不变 |
| P2 replace-if-match | `If-Match: <读到的对象标签>`;不符 → 同上                        |
| P3 写后读一致       | 写成功返回后,读与列举立即可见新内容                             |
| P4 并发唯一         | 同一前置条件的 N(≥ 8)个并发写恰一个成功                         |
| P5 错误可区分       | 前置条件失败、鉴权失败、限流、超时分属不同结果                  |

- 原语以探针与真环境测试验证,不以厂商文档为证据。**探针**在每次发布中任何依赖条件写的操作(含分配)之前跑(`setup` 写归属、分配、`ready` 与令牌记录不跑探针:后端若忽略条件头,首次发布即被拒;两个 `setup` 在这种后端上并发互相覆盖是命名残余),用随机键于 `probe/`:P1 创建成功 → 再次 P1 返回前置条件失败 → 正确标签 P2 成功 → 错误标签 P2 返回前置条件失败 → 读回字节是预期值。任一步不符(含把鉴权失败当条件生效)→ `E_BACKEND_CAPABILITY{reason:'no_conditional_write'}`,零版本对象、零指针与分配写。探针对象不删除(写明增长)。锚点 M-OBJ-PROBE。
- 写端口只有 `createIfAbsent`、`replaceIfMatch`、`get`、`list`,**没有**无条件写与删除;依赖闸断言别处不引用底层写接口。锚点 M-OBJ-IF-NONE-MATCH、M-OBJ-IF-MATCH。
- 版本对象用 P1 上传;版本超过 I8、或授权记录超过 100 条即拒;Worker 读取时独立执行同一上限,运行环境实际能服务的更小门槛在 6b3 实测后订正。自己的重试撞到前置条件失败时读回摘要相同才算成功。不模拟目录重命名:版本可见性只由 `history` 决定。部分上传的前缀是孤儿,保留并由 `status --remote` 报出。
- **缺原语时**:只缺 P2 / P4(指针与分配的并发条件)→ 可走**协调提交者**:独立于查询 Worker 的串行写服务,实现同一指针与分配端口,发布者只能经它改 `current` 与 `alloc`,且平台权限上拒绝直写。它还须实现授权桶 `tokens` 的条件更新端口(撤销与登记并发同样依赖 P2 / P4),发布者与管理端对 `tokens` 的直写同样由平台拒绝。它是新的可信写服务,另起子块设计、评审、验收(含整份套件、直写被拒,以及并发登记 / 撤销 / 重复撤销后旧令牌持续 401 的用例)。缺 P1 / P3 / P5 时协调者解决不了,后端保持不可用。**永不退化为无条件写。**
- 配置只增两个可选键 `storage.cloudflare.publish_id_env` / `publish_secret_env`(版本桶对象凭证所在环境变量**名**):一半即 `E_CONFIG_HALF`;发布、`pull`、`status --remote` 时缺失 → `E_BACKEND_CREDENTIAL`。§1.8 既有的 `token_env` = `setup` 用的平台管理 API 凭证变量名;远端查询令牌沿用 `serve.remote.token_env`(§1.9),`project_scope` 须等于 `project.name`。

**权限矩阵**(平台层落实,真环境用例各验一条拒绝):

| 角色                             | 版本桶     | 授权桶 |
| -------------------------------- | ---------- | ------ |
| 发布者                           | 读写       | 无     |
| 只拉取的成员                     | 只读       | 无     |
| 查询 Worker                      | 只读       | 只读   |
| `setup` / 令牌管理(平台管理凭证) | 建桶与部署 | 读写   |

对象存储没有按对象只读:持发布凭证者可改写版本桶内任何对象(含整体一致改写),本块不防。

### 20.7 故障模型与「提交结果未知」

提交结果分两层。第一层是端口报告的事实 `applied | not_applied | unknown`;第二层是既有收尾(回读、`closeBuild`、返回途中)——**收尾失败仍按 §11.4 报 `committed_unconfirmed`,即使事实层为 `applied`;`local` 的 `PostLinearizationError` 语义不变。**

只有提交响应不确定时才重读判定(单一纯函数;M-RS-RESOLVE):

| 重读所见                        | 结论                                                                      |
| ------------------------------- | ------------------------------------------------------------------------- |
| `next` 元组在已提交历史里       | `applied`                                                                 |
| 不在历史里,且原期望条件已不成立 | `not_applied` → 按过期或 `base_moved` 处理                                |
| 不在历史里,原期望条件仍成立     | 可重发**同一** `expect` / `next` / `base`(至多 2 次);仍无结论 → `unknown` |
| 重读失败                        | `unknown`                                                                 |

**不确定状态有粘性**:一次提交进入不确定后,重发收到的「前置条件失败」不得直接走 §20.1 的 `base_moved` / `stale_key`,必须重读历史先找完整的 `next` 元组;在历史里 = `applied`,不在且原条件已失效 = `not_applied`,否则 `unknown`。用例:首次请求延迟 → 重读见原条件仍成立 → 首次请求生效 → 重发得条件失败 → 结果须为已提交(M-RS-RESOLVE-STICKY,记作 FM05 的子场景)。

`unknown` → `committed_unconfirmed`,退出码 7 `E_COMMIT_UNKNOWN`。重发前重新核审批与目标身份,ssh 下新进程从存放端重新核验并签发新证明;做不到 → `unknown`。ssh 凭证撤销只对**新会话**生效,已认证会话仍能提交,是命名残余。**一旦进入不确定,之后的凭证、审批、连接错误都不得覆盖 `E_COMMIT_UNKNOWN`**,也不得报「失败且指针不变」。审批边界 = 请求**发出**时;已在途的请求可能在审批过期后生效,如实归 `unknown`。

注入点:`before_upload`、`mid_upload(k)`、`after_upload`、`before_verify`、`before_commit`、`commit_request_lost`、`commit_response_lost`、`commit_delayed`、`after_commit`、`during_pull`、`during_alloc`、`during_mirror_install`。某后端无对应步骤时在冻结文件里写明映射,不省略。

每条 FM 除结论外还断言:注入点确被走到、原始存储状态、错误码、下一次发布能成功。

| ID          | 适用 | 场景 → 要求                                                                                                                         |
| ----------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------- |
| FM01        | 全部 | 两发布者在每个注入点交错;不变量成立                                                                                                 |
| FM02        | 全部 | 上传中途杀进程;残留不可读,下次成功                                                                                                  |
| FM03 / FM04 | 远端 | 提交请求丢失 / 响应丢失;按上表                                                                                                      |
| FM05        | 远端 | 迟到生效;不得先报「未提交」                                                                                                         |
| FM06        | 远端 | 响应丢失后另一方又提交;仍判 `applied`                                                                                               |
| FM07        | 远端 | 拉取中远端切换;装的是固定版本且自洽                                                                                                 |
| FM08        | 全部 | 随机序列性质测试:固定种子集,≥ 1000 次,序列 ≤ 30,发布者 ≤ 3,重启 ≤ 2;KW1b 四条不变量加 I5,`base_bound` 另加 I6;两种策略各自的 oracle |
| FM09 / FM10 | 远端 | 分配生效而响应丢失 / 本机回写失败;号码不复用                                                                                        |
| FM11        | 对象 | 指针建成、标记未写即崩;下次补写                                                                                                     |
| FM12        | ssh  | 响应丢失且助手进程退出;旧证明不可复用                                                                                               |
| FM13        | 远端 | 迟到提交期间审批过期;不重发,`unknown`                                                                                               |
| FM14        | 全部 | 提交成功后 `closeBuild` 失败;`E_COMMIT_UNKNOWN`                                                                                     |
| FM15        | 远端 | 来源记录写完、本机指针未换即崩;重拉收敛                                                                                             |
| FM16        | 远端 | 两个 `pull` / `pull` 与构建并发;锁拒后到者                                                                                          |
| FM17        | 远端 | 远端同序异摘要或目标身份改变;拒绝                                                                                                   |
| FM18        | 远端 | 上传中审批过期(对象后端另含凭证被撤);提交前拒,指针不变                                                                              |
| FM19        | 对象 | 历史 999 / 1000 边界两发布者并发;不超限不丢项                                                                                       |

### 20.8 错误码(只增)与优先级

| 码                     | 退出码 | 含义                                                |
| ---------------------- | ------ | --------------------------------------------------- |
| `E_BACKEND_CREDENTIAL` | 3      | 后端凭证环境变量未设或为空;零连接                   |
| `E_BACKEND_PROTO`      | 3      | 远端无 `kw`、版本不符或对端违反帧协议               |
| `E_BACKEND_CAPABILITY` | 3      | 缺条件写原语 / 历史已满                             |
| `E_SETUP_STEP`         | 3      | `setup` 某步失败或资源冲突(包住底层原因为 `reason`) |
| `E_BACKEND_IO`         | 7      | **确定未提交**的远端传输失败(连接、超时、指纹)      |

提交与存储沿用既有码(`E_STALE_REJECTED`、`E_CAS_EXHAUSTED`、`E_COMMIT_UNKNOWN`、`E_STORE_CORRUPT`、`E_STATE_CORRUPT`、`E_RELEASE_EXISTS`、`E_RELEASE_TAMPERED`、`E_APPROVAL_*`),不改义。审批缺失或没有该 `approval_id` → `E_APPROVAL_MISSING`;记录在但任一字段不匹配或过期 → `E_APPROVAL_DESTINATION`。
同时成立时的次序:配置 → 后端未放行 → 真语料 → 审批 → 凭证 → 传输 → 协议 → 能力 → 存储完整性;提交不确定时 §20.7 压过全部。每个新码至少一条 CLI 退出码用例。`detail` 只带键名与枚举,不带主机、路径、账号、内容。

### 20.9 审批:`storage` 与 `export` 分离

- 任何读写版本内容、指针、分配记录的远端操作之前都要核 `storage` 审批,缺失则**零连接**;上传前、每次提交发送前再各核一次。
- 匹配:**先**按配置里该后端的 `approval_id` 取出唯一记录,**再**对这一条做 §1.5 判定(不得先任意匹配再看编号;两条同目的地记录换序结果不变)。`purpose: storage`;`adapter` = 后端名;`account` = `storage.ssh.user` / cloudflare 账号标识。
- 类别:一切远端操作要求 `categories` ⊇ 当前 `egress.allow_categories`;上传与提交另要求快照清单里的全部来源类别 ⊆ `egress.allow_categories`(`--rebuild` 时二者可能不同)。`pull` 是取回而非出境,不再按取回内容复核。
- `endpoint` 只增两种形状:`ssh://<主机>:<端口><绝对目录>`(规范化同 §16.2;HTTP 传输端对它一律不可连接)与对象存储实际连接的 `https` origin 加 `/<版本桶名>`。
- `export` 与 `storage` 审批互不顶替,模型类用途二者都不顶替。`kw export` 仍 `E_REFUSED`,将来实现须单独核 `purpose: export`。
- `setup` 的资源管理操作(建桶、部署、归属与分配记录、令牌记录、建远端目录、版本握手)与 `setup gateway` 的连通检查不传语料字节,不要求 `storage` 审批,对真语料配置也可运行;此外无豁免。
- **冻结后订正(2026-12-22,owner D6)**:真语料类别下,查询令牌的登记与增发**不在**上条豁免内,见 §20.13 第 7 条。

负例逐条独立:缺记录、过期、换主机 / 端口 / 目录 / 桶、账号不符、类别缺一、用途 `export` / `extract`、另一后端的记录,全部 `E_APPROVAL_*` 且传输端零连接。锚点 M-APPR-PURPOSE、M-APPR-ID-BOUND、M-APPR-CATEGORIES、M-APPR-BEFORE-CONNECT、M-APPR-BEFORE-COMMIT。

### 20.10 Worker(远端只读 MCP)

**权限**:不持任何可写凭证或可写绑定;用两桶的**只读**凭证访问(平台拒写),代码只注入 `ReleaseSource` 与令牌记录读取口。一个项目一套桶与一个 Worker。依赖闸查**打包产物的传递依赖**,不含发布、预算、审批、账本、快照、`node:fs`。锚点 M-WK-READONLY-PORT。
**工具面**:恰为 §17.1 四个,复用同一份参数校验与结果构造;限额同 §17.5。协议为 MCP Streamable HTTP 最小子集(仅 `POST`,JSON 应答,无会话)。

**处理顺序(固定)**:

1. 非 `POST` → 405;URL 带任何查询串 → 400(即使请求头正确);两者固定应答且不记 URL;
2. 只读 `Authorization` 头,须恰一个 `Bearer` 值(重复或畸形即拒),取摘要与授权桶 `tokens` 记录定长比较;记录 `{token_id, sha256, project, scope:'read', created_at, expires_at, revoked_at?}`,不存明文;
3. 缺头 / 畸形 / 无匹配 / 已撤销 / 过期 / 错项目 / 错 `scope` → 401,应答字节完全相同;
4. 通过后扣限速令牌(§17.5 的容量与速率,实例内,注入时钟),超限固定应答;(本步「§17.5 的容量与速率,实例内,注入时钟」被 §20.24 取代)
5. 之后才读请求体、解析、校验参数、读版本。

鉴权前不读请求体,不读 `tokens` 之外的任何键;`tokens` 每次现读不缓存,撤销即时生效;读失败或不可解析 → 503。
**版本固定**:每请求读 head 一次并过 §20.6 结构校验;缺省取指针;显式 `release_id` 须在历史里,否则 `E_RELEASE_UNPUBLISHED`,不换版;清单、页面、事实按纯校验模块核对后才解析。
**缓存与日志**:**全部**应答(含 4xx / 5xx)带 `Cache-Control: no-store` 与 `Vary: Authorization`;不用平台缓存接口,不跨请求缓存版本内容(静态闸)。日志只含 `{ts, tool, status, token_id, release_id}`:`tool` 是封闭枚举,`token_id` / `release_id` 只记已验证值,鉴权前后两字段为 null;不含头、URL、体、引文、查询词。部署缺省关平台请求日志。限速**不是**全局配额,文档写明。

必过用例,WK01–WK10 **逐工具**:WK01 无令牌;WK02 错项目;WK03 撤销(撤销前同令牌成功);WK04 过期;WK05 合法请求后立即发同体无令牌请求 → 401 且零版本读取;WK06 令牌只放 URL / URL 与头同放;WK07 鉴权失败时体为非法 JSON 或超大 → 应答相同且体未被读;WK08 日志里搜不到令牌、查询词、引文标记;WK09 处理中指针切换,单应答内自洽;WK10 版本对象被改 → 错误且无内容。另:WK11 `tokens` 读失败 / 损坏 → 503;WK12 非 `POST`、错 `scope`、双 `Authorization`;WK13 超限速。
锚点:M-WK-AUTH-FIRST、M-WK-PROJECT-SCOPE、M-WK-SCOPE-READ、M-WK-REVOKED、M-WK-EXPIRY、M-WK-URL-TOKEN、M-WK-UNIFORM-DENY、M-WK-TOKENS-FAILCLOSED、M-WK-NO-STORE、M-WK-LOG-FIELDS、M-WK-RATE、M-WK-PIN-PER-REQUEST、M-WK-READ-VERIFY。

### 20.11 `kw setup`

`setup cloudflare`、`setup gateway`、`setup ssh <主机>`;读同一份 `kw.yaml`(`<主机>` 须等于 `storage.ssh.host`)。

- 步骤 `{id, check() -> done | missing | conflict | unverified, apply()}`,每步写明判定资源身份的依据与失败后状态。`done` → `skipped`;`apply` 后再 `check` 为 `done` 才算成功。
- **全部**步骤先跑一遍只读 `check`,有任一 `conflict` 即停、零 `apply`。`--check` 只做这一遍,**零写**;需要写才能验证的项(能力探针)标 `unverified`;有 `missing` / `conflict` → 退出码 3。
- 并发:资源建出后第一个写对象的步骤是以「不存在」条件认领归属记录(I9),认领到别的项目即停;其余能带条件的步骤带条件。部署类平台操作若无条件接口,同项目并发 `setup` 的覆盖是命名残余。能力探针不是 `setup` 步骤,只在发布时跑。
- **可重复执行**:连跑两次,第二次零 `apply`、远端资源与本机凭据字节不变;任一步中断后再跑能接着完成。
- `conflict`(同名资源属别的项目、桶公开、远端 `kw` 版本不符、目录权限过宽)与任一步失败 → `E_SETUP_STEP{step, reason}`,不改既有资源,打印步骤号、手动操作与文档锚点(固定文本,不回显外部工具输出)。
- **查询令牌**(订正 §1.9「只从环境变量读」:增钥匙串一种来源):`serve.remote.token_env` 有值则用它(须为 64 位小写十六进制);否则用本机钥匙串里由 `setup` 生成的 32 字节随机值。**任何情况都不在终端或文件里显示明文**;两者都没有且无可用钥匙串 → 失败并给手动步骤。顺序固定:先存本机(经标准输入交给系统工具)→ 再登记摘要;中间崩溃,重跑读到本机值补登记。
- `--rotate` 增发新记录(旧记录有效到过期或被撤):钥匙串来源生成新值,按同一顺序先存后登记;环境变量来源须使用者先换值,摘要与任一已有记录相同即拒。`--revoke <token_id>` **不删记录**,写 `revoked_at`;重复撤销是成功空操作。普通重跑只补「本机有值而从未登记」这一种;摘要已撤销或已过期的值**永不再登记**,`check` 为 `conflict`,须 `--rotate`(M-SETUP-NO-RESURRECT:撤销后、过期后、旧环境变量重放、撤销与登记交错四例,旧令牌持续 401)。缺省有效期 90 天。授权桶记录用条件写改。
- `setup gateway` 只做连通与模型名存在性检查,不发语料字节。
- 外部工具经窄端口调用,测试用假端口;缺工具 → 该步失败并给安装说明。
- 逐步文档含各角色最小权限、撤销令牌、删除全部资源、费用提示;步骤 ID 与文档一一对应(M-SETUP-DOC-SYNC)。

锚点:M-SETUP-SKIP-EXISTING、M-SETUP-CONFLICT-REFUSE、M-SETUP-CHECK-NOWRITE、M-SETUP-RECHECK、M-SETUP-NO-ROTATE、M-SETUP-STORE-BEFORE-REGISTER、M-SETUP-SECRET-SINK(令牌与凭证值在全部输出、落盘文件、子进程 argv 零命中)。

**6c 增补(步骤框架与 `setup gateway`)**:

- `setup gateway` 可经旗标补齐 `model` 段:`--endpoint-env`、`--api-key-env`(只写变量名),`--account`、`--extract-model`、`--verify-model`、`--curate-model`、`--answer-model`。只补缺:配置里已有且不同 → `conflict`(`reason:'field_differs'`),零写;相同 → 不写。取值不合形状或包含端点 / 凭据当前取值 → `reason:'value_refused'`,零写、不回显。补齐后整份配置仍须通过校验,否则一字不写。语料根与 `egress.real_corpus` 不代填。
- 步骤号与文档锚点见 `SETUP-gateway.md`;M-SETUP-DOC-SYNC 要求代码与文档的步骤号、锚点集合相等。
- 增补锚点:M-SETUP-ENDPOINT-NAME、M-SETUP-CONFIG-TRUSTED、M-SETUP-ANCESTOR-RESOLVED、M-SETUP-NO-OVERWRITE、M-SETUP-VALUE-REFUSED、M-SETUP-VALUE-NO-OVERWRITE、M-SETUP-NEXT-SIZE、M-SETUP-TMP-OWNED、M-SETUP-CONCURRENT-EDIT、M-SETUP-ATOMIC-REPLACE、M-SETUP-HTTPS-ONLY、M-SETUP-CHECK-THROW、M-SETUP-MODEL-EXISTS、M-SETUP-MODEL-SHAPE、M-SETUP-DOC-SYNC。

**6c 订正(真语料配置下的 `setup`;只增,上文不改)**:§19.15 第 6 条的「未接线入口恒拒」名单是 `build --estimate`、`status`、`mcp`、`eval-judge`,不含 `setup`;§20.13 第 3 条要求 `setup` 按 `project.corpus` 写 `owner.corpus_class`,即 `setup` 本就要在真语料配置上运行。故 `setup`(各目标)对 `corpus: real` 的配置**可用**,不经 `loadConfig` 的命令入口闸,规则如下:

- 加载走 `setup` 自己的路径:先核配置文件可信度,解析出 `model` 段,补齐后整份交配置校验(只判合法);校验通过后只保留白名单字段(`project.corpus`、`paths.allow_inside_git`、`model.adapter`、`model.models`、`model.answer_model`、`model.timeout_ms`),语料根、`egress.real_corpus`、审批、存储等字段不进入后续步骤。
- 对语料只做配置校验本身的元数据查询(源根 `realpath` / `lstat`),不打开、不枚举语料文件,不读 `egress.real_corpus` 指向的任何文件;网关请求只有只读的模型查询,不带请求体。
- `loadConfig` 对真语料配置的恒拒(M-RC-CLI-DENY-REAL)不变:同一份配置在 `setup` 之后,`status` 等入口照旧 `E_REAL_CORPUS_GATE{reason:'cli_not_wired'}`。
- 见证:`test/kw-setup/gateway.test.ts`「真语料配置」三例(回环 http 仍拒;源根只有元数据查询、锁与授权文件零触碰、请求只有模型查询;`setup` 之后 `status` 与 `loadConfig` 仍拒)。增补锚点:M-SETUP-REAL-VIEW(白名单投影里的 `corpus` 取值;改为恒 `'fixture'` 则真语料配置下的回环 http 端点被放行,由「真语料配置下回环 http 端点同样拒」一例判红)。

### 20.12 放行线对照(各后端单独放行)

公共项(任一后端开门前都要过):§20.2 的 `local` 与 `remote-mem`、§20.9 负例、`setup gateway`。

| ROADMAP KW6                 | ssh                        | cloudflare                                      |
| --------------------------- | -------------------------- | ----------------------------------------------- |
| 1 一致性套件                | `ssh-loopback`、`ssh-sshd` | `object-fake`、`object-emulated`、`object-real` |
| 2 故障用例                  | 适用的 FM 全绿             | 适用的 FM 全绿                                  |
| 3 条件写接口契约            | 不适用                     | P1–P5 在真 R2 通过,或 §20.6 协调者子块通过      |
| 4 Worker                    | 不适用                     | WK01–WK13;真环境下权限矩阵拒绝项与撤销          |
| 5 `kw setup`                | `setup ssh`                | `setup cloudflare`(真账号从零走通并重跑一次)    |
| 6 审批分离                  | §20.9 对 ssh               | §20.9 对 cloudflare                             |
| 7 真语料(§20.13,可晚于 1–6) | §20.13 对 ssh 全部用例     | §20.13 对 cloudflare 全部用例                   |

变异闸规则同 §13.0(基线先绿、替换恰好一次、判红须为业务断言失败、`cmp` 还原)。

### 20.13 冻结后订正(2026-12-22,owner D6):真语料远端发布门槛

**范围**。本节只决定「已被 §19 接纳的真语料,其构建产物能否放到远端」。**不扩大可接纳的语料**:仍只有 §19.1 的公开仓库固定提交(`scope: public_only`),§19.2 各闸与 §19.3 四项 `unconfirmed` 原样。本节所称真语料按**快照清单** `corpus: real` 判定,不只看当前配置。合成语料(`fixture`)的发布路径不变。

**1. 单独开门**。生产装配另有常量表「已放行真语料的后端」,初始为空。后端须先进 §20.0 的开门表(只要求 §20.12 第 1–6 行),且第 7 行(本节全部用例)对它通过,才以单独提交加入本表。不在表里 → §20.0 原条款行为(`E_BACKEND_UNAVAILABLE{reason:'real_corpus'}`,零连接零调用零上传)。

**2. 两段式发布与身份链**。远端后端的真语料 `kw build` **不上传版本内容**:须经 `kw leak-scan run` 以登记模式执行,照常做镜像同步、基版绑定与分配,渲染结果落 `data_dir/pending/<run_id>/`(待发文件加一份 `pending.json` = `{v:1, run_id, target_id_sha256, release_id, release_sha256, snapshot_id, generation, revision, base, corpus_class, grant_sha256, corpus_lock_sha256}`),退出码 0;对 `claims/`、版本对象、指针、`initialized` 的写调用数为 0。

- build 登记如实记「已暂存」:这类 build 的 `outcome` 键集为 `{staged, failed_ratio_ok}`(不填 `published`),`result` 增键 `pending_sha256`;`computeRunVerdict` 对它按两布尔全真判。`local` 与合成语料的键集、字节与语义不变。远端提交成败另记,不回写 build 终态。
- 发布是单独命令 `kw publish --run-id <id> --seal-id <id> --registry-root <dir> --control-root <dir>`(敏感词样本路径只经环境变量),持 `data_dir/state/build.lock`。登记根过 §19.23 第 2 条同一核验。(注记:旗标增补与发布后不同步镜像见 §20.13a 的 A、C。)
- **登记根唯一**(否则在另一个合法根里留下失败、在本根只留通过,即可绕过「最差一次」):§19.2 的 `acceptance_record` 为此只增键 `registry_root_sha256`(登记根规范路径的摘要,由验收方出具并带外钉住)。记录带此键时,凡用它的真语料 `build` 与 `eval` 在登记**之前**核 `--registry-root`,不符即拒、零登记零请求;`kw publish` 要求该键存在且相符,缺键或不符 → `E_REMOTE_REAL_GATE{reason:'grant'}`。残余:在不带此键的旧验收记录下做过的 attempt 工具看不到,由验收方出具新记录时核对并自报。
- 下列必须逐项相等,来源全部是封存字节与登记链,任一不等 → `E_REMOTE_REAL_GATE{reason:'identity'}`:命令行 `run_id` = 封存 `run_id` = build 登记目录 = `pending.run_id`;`sha256(pending.json)` = `result.pending_sha256`;`pending` 的 `release_id` / `release_sha256` / `snapshot_id` / `generation` / `revision` = `RELEASE.json` 复算与字段;`target_id_sha256` = 本次连接目标。
- 版本元组 `(release_id, release_sha256, generation, revision)` 已在远端历史里 → 成功空操作(仍须先过类别、审批与撤销记录核对)。基版已移动 → `E_STALE_REJECTED{reason:'base_moved'}`,须重新构建。

**3. 命名空间隔离**。`owner` 记录增必填键 `corpus_class: 'fixture' | 'real'`,由 `setup` 按 `project.corpus` 写入,写后不可改。一个 ssh 目录、或一对版本桶与授权桶,只属于一个类别;两类须用不同目录或不同的桶,审批因此天然分开。任何读写版本内容的操作(发布、`pull`、`status --remote`、Worker)在内容读写前核:`owner.corpus_class` = 配置类别 = 快照清单或 `pending.json` 的类别;缺键、取值不认识、不相等 → 拒(`setup` 报 `E_SETUP_STEP{reason:'corpus_class'}`,其余报 `E_BACKEND_UNAVAILABLE{reason:'corpus_class'}`,Worker 固定错误应答)。ssh 远端助手在**每次握手**(不只 `setup`)拒绝任一祖先目录带 `owner` 的 `dir`;父目录后认领由 I9「非空而无 `owner`」拒,两个认领并发时由子目录此后的每次握手拒。本机镜像来源记录同样记类别。

**4. 审批**。沿用 §20.9 与 §1.5:`purpose: storage`,每个后端、每个目标各一条记录,`endpoint` 与 `account` 逐字匹配,无通配,有到期(距今 ≤ 366 天)。`kw publish` 在首次连接前、**每一次发起版本内容写之前**(`claims/`、每个对象或分段、重试、并发队列出队)、每次提交发送前各核一次;到期即停止派发,已在途的请求是命名残余。模型类与 `export` 审批不能顶替。

**5. 发布前置(§19 各闸不旁路)**。下列在任何版本内容写之前全部成立,不成立 → `E_REMOTE_REAL_GATE{reason}`(新码,退出码 3,`reason` 为封闭枚举 `build_record | not_sealed | identity | grant | upload_set | judged_missing`,`identity` 见第 2 条)。证据分阶段装载,后一阶段的输入取自前一阶段,按此次序报第一个不成立者、其后不执行:① `build_record`(只读登记链,缺 `scan`、缺 `result`、两者都缺均报它);② `not_sealed`(`loadPass`、`authorizeReference`,取得封存输入;登记链完好而 PASS 记录缺失报它);③ `identity`;④ `grant`;⑤ `upload_set`;⑥ `judged_missing`。下列条目按内容排列,不代表次序:

（指向：`reason` 另增 `sources_currency`，排在 ④ 与 ⑤ 之间，见 §24 第 21 条。）

- `grant`:按 §19.2 G1 / G2(含 G1b)重验语料锁、`OwnerGrant`、验收核对记录及其带外摘要;`pending.json` 的 `grant_sha256` / `corpus_lock_sha256` 与之相等;快照清单的 `(path, frozen_sha256)` 集合与锁 `files` 按 §19.16 前置 a 的映射精确相等。
- `build_record`:**封存 PASS 不等于运行 PASS**(§19.20 第 6 条)。该 `run_id` 的登记链须 `kind = build`、`start` / `result` / `scan` 三者齐且链完整、终态 `completed`、重算 `run_verdict = pass`,且 `scan.leak_scan` 的 `seal_id` / `pass_sha256` 与本次使用的封存逐字相等,`start.corpus_lock_sha256` 与 `pending` 相等。只有 `pass.json` 不算。
- `not_sealed`:§19.18 的 `loadPass` 成功、`authorizeReference` 通过。上传字节**只许**来自 `openSealed` 读 `data_dir` 频道下 `pending/<run_id>/`;禁止按路径重读、禁止重渲染。依赖闸随之只放行发布模块导入 §19.18 的读取与引用入口,`seal.ts` 仍不放行。错误映射:已有作废记录、面不符、记录或字节不符 → `not_sealed`;本次引用扫描新发现命中 → `E_LEAK_SCAN_HIT`(作废记录由 §19.18 第 9 条写)。现有入口对这几种情形都抛 `reference_void`,故 `leakscan/reference.ts` 只增一个内部判别结果 `already_void | new_hit | prefix_changed`(`new_hit` 以本次调用成功原子写入作废记录为准,不事后读 `void.json` 推断),§19 既有公开错误不变;历史命中作废、首次命中、并发作废各一例。(注记:另一进程的发布拿不到采集凭据,事后引用入口见 §20.13a 的 B。)
- `upload_set`:`pending/<run_id>/` 下的封存文件集合(除 `pending.json`)恰等于 `RELEASE.json.files` 加 `RELEASE.json`,复算 `release_sha256` 相等,且过 I4 路径文法与 I8 上限(超限仍报 I8 的 `E_BACKEND_CAPABILITY`)。
- `judged_missing`:§19.2 第(3)段「发布要求通过的判分」适用,且**两个条件同时成立**:(a) 现行聚合 `aggregateAttempts`(kind `eval`,当前语料锁与当前题集锁)结论 `worst === 'pass'`,「最差一次」、被取代、失联、登记损坏的规则一律不改,其他版本的失败照样计入;(b) 在同一冻结身份下,`release_sha256` 等于本版本的完整 `pass` attempt ≥ 3 个。当前题集锁须与 `OwnerGrant.eval` 相符。为此,评测暂存版本的 `eval` 的 `start` 记录增键 `release_sha256`(取自已核验的读取端,不收调用方自报;失联 attempt 也带着它),读取经只读 `ReleaseSource` 实现,数据只来自 `openSealed`。真模型评测未接线前本条恒不满足,即真语料远端发布恒拒。

**6. 上传前扫描**。第 5 条通过后、第一个版本内容写(`claims/` 或 `writePrefix`)之前,对**将要上传的同一批内存字节**跑 §19.6 的扫描核心,不落新副本:

- 扫描对象 = 全部待传文件内容、每个相对路径名、项目名;规则档 `words+builtin`;覆盖对账 = 扫描到的 `(路径, sha256)` 集合与上传集合精确相等。
- 词源按 §19.6 现取(合成敏感标记、本机真实敏感词样本、模型密钥与端点值),另加**发布进程本身持有**的后端发布凭证值;本机恰好可取得的查询令牌一并计入。不为扫描向发布者分发管理凭证或他人的查询令牌。样本缺失或空、任一应取的值取不到 → `E_LEAK_SCAN_FAILED`。
- 植入自测:向独立探针缓冲区与探针路径名各植入合成标记(不上传),须逐个报出,否则 `E_LEAK_SCAN_FAILED`。
- 命中 → `E_LEAK_SCAN_HIT`,并按 §19.18 第 9 条为该 run 写作废记录(`reason:'hit'`)。
- 通过才签发私有登记的 `ScannedUploadSet`(绑定目标身份、`release_sha256`、逐文件摘要、扫描器版本);真语料类别下 `writePrefix` 只接受它,伪造、复制、换目标、换字节 → `E_INTERNAL`。不跨进程、不持久化,每次 `kw publish` 重扫。
- 失败时版本内容写为零。命中使该 run 作废,号码弃用(§20.3 允许空洞);扫描自身的读取或词源故障可修复后对同一 `pending` 重跑。

**7. Worker 与查询令牌(真语料类别)**。令牌记录增 `corpus_class`;鉴权分两段(订正 §20.10 固定顺序):先只凭令牌记录完成基础鉴权(`scope:'read'`、`project` = 本部署项目、未撤销未过期、带合法 `corpus_class`);通过后、读请求体之前,读两桶 `owner` 与版本桶撤销记录:`corpus_class` ≠ `owner` 类别 → 401,应答与第 3 步字节相同;读失败 → 503;有撤销记录 → 固定拒绝。无效令牌对 `tokens` 之外零读取;合法令牌在读任何版本内容前完成上述核对(调用轨迹断言,M-RC-WK-ORDER)。登记与 `--rotate` 时须有未过期的 `storage` 审批,`expires_at` = min(缺省 90 天, 审批到期),故审批到期后 Worker 自动拒绝。Worker 仍只持只读凭证(§20.6 权限矩阵)。

**8. 撤销与远端清除**。触发:负责人撤回 `OwnerGrant`、撤销 `storage` 审批、或发布后发现泄露。仅审批到期不触发清除,只停止服务与发布。命令 `kw remote-purge --confirm <项目名>`,用管理凭证(cloudflare)或 ssh 账号。**本命令不要求 `storage` 审批**(订正 §20.9 的唯一另一豁免):只许写撤销记录与令牌撤销、列举、删除,目标须过 `owner` 的项目与类别核对,不读版本内容。固定次序,每步幂等、可中断后续做:

1. 全部查询令牌写 `revoked_at`;
2. 版本端以「不存在」条件写撤销记录 `revoked` = `{v:1, project, at}`,永不删除;此后该命名空间作废,发布、`pull`、Worker 一律拒(`E_REMOTE_REVOKED`,退出码 3;Worker 固定错误应答),`setup` 不得复用或续做。撤销记录的判定**先于** I9 的 `ready` 与分配记录完整性判定;
3. 停掉写入者:ssh 由远端助手在同一把锁内「先核撤销记录、再写」,清除持锁执行,无迟到写;对象后端须按文档手动撤销发布者与只读成员的平台凭证,工具无法核实,须以 `--writers-stopped` 声明(记为自报),未声明则结果为 `purge_pending`、非零退出;
4. 删除版本对象、`claims/`、指针、`initialized`、`alloc`、`ready`、探针对象(ssh 为对应目录内容);版本端只留 `owner` 与 `revoked`,授权桶保留 `owner` 与已撤销的令牌记录;
5. 重新列举核验只剩上述项,否则失败且可重跑。

时限:决定撤销后 1 小时内完成第 1、2 步;撤销记录写成起 24 小时内完成第 5 步。`kw status --remote` 对已撤销的命名空间**每次现列举**(管理凭证或 ssh 账号,不需审批),不缓存「已清净」:有残留 → `purge_incomplete`,超过 24 小时 → `purge_overdue`,均非零退出;连不上或无权列举 → 报查不到,不得报无残留。删除端口是单独的 `PurgePort`,只有本命令可导入(依赖闸)。
命名残余:对象后端在凭证撤销声明不实或已在途请求迟到时,对象可能在清除后再现(靠下一次 `status --remote` 发现);已 `pull` 到成员机器的镜像、查询方已读到的内容、平台内部备份收不回。`pull` 看到撤销记录 → 把本机镜像来源记录标为已撤销,读者拒读;从不再同步的成员机器察觉不到。

**9. 日志与错误不回显正文**。本节新增的全部错误、日志、进度、帧应答与 Worker 应答只含封闭枚举、摘要与计数;扫描命中只报 `{channel_id, rule_id, offset, path_sha256_16}`(上传扫描的 `channel_id` 固定为 `upload_set`);不回显正文、引文、路径名、主机、账号、外部工具或平台的原始输出。

**10. 次序**(订正 §20.8):配置 → 后端未放行 → 真语料开门与类别配置 → §20.13 第 5 条 → 审批 → 凭证 → 上传扫描 → 传输 → 协议 → 能力 → 远端撤销与类别记录 → 存储完整性;提交不确定时 §20.7 仍压过全部。第 6 条扫描须取凭证值,故排在凭证之后,且不建立连接即可完成。(注记:6r2 落细「远端撤销与类别记录」一段的内部次序为「类别与归属(`owner`)→ 撤销记录 → 存储完整性」,归属不符时不读撤销记录,见 §20.17 第 3 条。)

**11. 必过用例与锚点**(`remote-mem` 跑公共编排,ssh / object 各 harness 再跑适用项;只替换外部端口,不得用开关跳过任何证据核对)。负例按失败阶段断言:连接前 → 零连接零版本内容写;首次上传前 → 零版本内容写;上传中审批过期 → 不再发起写、零提交、指针不变;提交结果未知 → 按 §20.7;清除过程 → 只有管理性变更,无新增版本内容。

| 用例  | 场景 → 必须出现                                                                                                                                                                                                        | 变异锚点                                                                                       |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| RC01  | 后端未进真语料开门表 → `real_corpus`                                                                                                                                                                                   | M-RC-OPEN-TABLE                                                                                |
| RC02  | 正常真语料 `kw build` → `staged_remote`,零版本内容写;`--rebuild` 沿用 §19.15 第 7 条恒拒(零远端连接、零模型调用)                                                                                                       | M-RC-BUILD-NO-UPLOAD                                                                           |
| RC03  | `fixture` 目标发真语料、`real` 目标发合成语料、`owner` 缺类别键、ssh 嵌套目录,逐条拒                                                                                                                                   | M-RC-CLASS-OWNER、M-RC-CLASS-SNAPSHOT、M-RC-NESTED-DIR                                         |
| RC04  | 审批缺、过期、换目标、用途 `export` → `E_APPROVAL_*`,零连接;注入时钟使审批在第一个对象写后到期 → 其后新增写调用数为 0、不提交                                                                                          | M-RC-APPR-REQUIRED、M-RC-APPR-EACH-WRITE                                                       |
| RC05  | grant 或锁或验收记录不符、清单与锁多 / 少 / 改一文件 → `grant`                                                                                                                                                         | M-RC-GRANT、M-RC-LOCK-EXACT                                                                    |
| RC06  | 登记链完好但 PASS 记录缺失、已有作废记录、封存后 `pending` 被改 → `not_sealed`;伪造句柄 → 拒                                                                                                                           | M-RC-SEALED-ONLY、M-RC-REF-AUTH                                                                |
| RC06b | 封后工作树变化但 PASS 已落盘、子进程非零而封存成功、缺 `result`、缺 `scan`、`scan` 指向别的封存 → `build_record`;跨 run 借封存、换登记根、跨目标复用 `pending` → `identity` 或 `build_record`                          | M-RC-BUILD-RECORD、M-RC-BUILD-SEAL-BIND、M-RC-IDENTITY                                         |
| RC07  | 上传集合多 / 少一文件 → `upload_set`                                                                                                                                                                                   | M-RC-UPLOAD-EXACT                                                                              |
| RC08  | 判分缺、本版本只有 2 次、当前冻结身份下含一次 `fail`(含别的版本的)、混用题集锁、仅 `start`、缺 `scan`、链损坏 → `judged_missing`;合法根 A 三次通过后试图在合法根 B 另起 attempt → 登记前拒;验收记录缺登记根键 → 发布拒 | M-RC-JUDGED、M-RC-JUDGED-BIND、M-RC-JUDGED-WORST、M-RC-REGISTRY-PIN                            |
| RC09  | 封存后新增样本词命中活跃面 → `E_LEAK_SCAN_HIT` 且写作废记录;对上传扫描单独构造只有它能见到的命中(内容、路径名、凭证值)→ 同码同作废                                                                                     | M-RC-SCAN-BEFORE-WRITE、M-RC-SCAN-PATHS、M-RC-SCAN-VOID                                        |
| RC10  | 样本缺失 / 空、自测漏报、覆盖不等、伪造 `ScannedUploadSet` → 拒                                                                                                                                                        | M-RC-SCAN-WORDS、M-RC-SCAN-SELFTEST、M-RC-SCAN-COVER、M-RC-SCAN-CAP                            |
| RC11  | 他项目 / 他类别 / 非 `read` 令牌 → 401;审批到期后旧令牌 401;无审批登记令牌被拒                                                                                                                                         | M-RC-WK-CLASS、M-RC-TOKEN-TTL、M-RC-TOKEN-APPR                                                 |
| RC12  | 撤销记录在 → 发布、`pull`、Worker、`setup` 全拒;审批已撤销时清除仍可执行;清除每步中断后续做;在途写与提交、清除后迟到写、未声明停写 → `purge_pending` 或残留可见;超时报 `purge_overdue`;连不上不报无残留                | M-RC-REVOKED-GATE、M-RC-PURGE-ORDER、M-RC-PURGE-VERIFY、M-RC-PURGE-PENDING、M-RC-PURGE-OVERDUE |
| RC13  | 正文植入标记后逐条触发上述错误与成功路径,stdout、stderr、日志、帧、应答零命中                                                                                                                                          | M-RC-NOECHO                                                                                    |
| RC14  | 正向:独立进程 build 并封存 → 三次合格 eval → 另一进程 `kw publish` → 远端字节恰等于封存集合、指针前进、`pull`(与 Worker)可读                                                                                           | M-RC-POSITIVE                                                                                  |
| RC15  | 正向:同一版本重跑发布为空操作;提交响应丢失按历史仲裁,不产生第二个版本                                                                                                                                                  | M-RC-IDEMPOTENT                                                                                |
| RC16  | 封存后活跃面合法追加仍可发布;改写既有字节、换目标、换字节 → 拒                                                                                                                                                         | M-RC-APPEND-ONLY                                                                               |

**RC14 是实现前置演练**。`authorizeReference` 要求原活跃面与采集凭据,且 `eval` 会写账本与状态:实现块**先**证明这条链能走通(发布进程如何取得输入、评测写入是否只追加)。走不通 → 停下汇报并另行订正,不得手造凭据、置空扫描面或跳过。(注记:演练结论与订正见 §20.13a。)

### 20.13a 冻结后订正(2026-12-22,6r1 演练结论 A–E;只增;§20.13 原文不改,只在相关条目末尾加注记;节号是占位,以合并序重排)

6r1 按 §20.13 末段先做 RC14 演练(读码静态核对),得出两处走不通、一处非追加写。下列 A–E 由主会话 2026-12-22 拍板全部采纳,只增、fail-closed;拒绝次序见本节末。

**演练结论**。(1)`authorizeReference` 对 `local` 的 6 个采集频道要求 `CaptureReceipt`,凭据只由活的采集会话签发(含不落盘的随机成分),build 那次 `kw leak-scan run` 结束后,别的进程拿不到合法凭据;自造即「手造凭据」,去掉频道即「置空扫描面」,都禁止。(2)§20.13 第 2 条的 `kw publish` 只有四个旗标,给不出 `external_out`、`tool_worktree` 与采集根,`files.live` 只有摘要,反推不出路径。(3)真评测未接线,「评测写入只追加」只能静态核:评测报告新建文件不覆盖、两本账本追加;非追加写有三处:账本撕裂尾修复的截断、另一次 `kw build` / `kw pull` 改写状态与镜像文件、`kw publish` 若在提交后同步镜像。

**A. `kw publish` 增三个必填旗标**。命令行为 `kw publish --run-id <id> --seal-id <id> --registry-root <dir> --control-root <dir> --capture-root <dir> --tool-worktree <dir> --external-out <dir>`。新增三个旗标与 `kw leak-scan run` 同一校验(绝对规范路径);`data_dir`、`storage_root` 取自配置;6 个采集根按固定布局 `<capture_root>/<run_id>/{stdout.cap, stderr.cap, logs, error_output, batch_artifacts, pr_draft}` 推出(与采集适配器同名;测试钉两份名字相等)。任一根的摘要与 `files.live` 不符 → `E_REMOTE_REAL_GATE{reason:'not_sealed'}`(内部为 `coverage_mismatch`,不写作废记录)。缺任一旗标或形状不符 → `E_CONFIG{path:'argv', reason:'publish_usage'}`,退出码 2,零读写。

**B. 事后引用入口**。`leakscan/reference.ts` 只增 `authorizeReferenceAfterRun`,不改 `authorizeReference`:

- 采集频道**不收调用方凭据**。本入口自己核 `<capture_root>/<run_id>/`,规则与采集会话签发凭据时相同:`capture_root` 过控制目录同一套核验(真实目录、0700、属主、字面路径 = realpath、不在任何 git 树或工具仓库内),且与控制根、全部面根互不包含(与 `makeCaptureRootVerifier` 同一实现);运行目录是 0700 的真实目录、属主相符、realpath = 字面;6 个根的类型(两个输出流为文件,其余为目录)、权限(文件 0600、目录 0700)、属主、realpath = 字面逐个相符。任一不符 → `receipt_missing`。核过后由本模块在内部生成 6 份凭据交给扫描核心,凭据不出模块,调用方无从构造。
- 之后的步骤与 `authorizeReference` 是同一份实现:作废记录粘性、按 `files.live` 核根摘要、全扫、第二遍前缀与 `stale`、写作废记录。
- 理由:采集会话已结束,封存 PASS 已证明当时的采集覆盖;事后只需证明「同一批根、只追加、新增字节零命中」。
- 命名残余:事后复核不能证明采集助手之外没有别人往采集根追加过。追加的内容照扫,前缀照核。
- 内部判别(§20.13 第 5 条 `not_sealed`):两个入口各有一个返回判别结果的变体,`{kind:'authorized'}` 或 `{kind:'void', cause: 'already_void' | 'new_hit' | 'prefix_changed'}`。`new_hit` / `prefix_changed` 以本次调用原子写入作废记录成功为准;写入时目标已存在(并发作废)记为 `already_void`。`authorizeReference` 的公开行为不变。
- 另增 `voidRunForUploadHit`:上传前扫描命中时为该 run 写作废记录(`reason:'hit'`),与引用路径共用同一个写入原语与写前的控制目录检查。

**C. `kw publish` 提交后不同步镜像**。摘要输出 `mirror: 'not_synced'`,并提示另行运行 `kw pull`。工作流约束(写进文档):从 build 封存到 publish 完成之间,同一 `data_dir` 不得运行 `kw build`、`kw pull`、`--rebuild`,否则该 run 的引用作废,须重新构建;`kw pull` 之后对同一 run 再发布会作废(版本已在远端,不影响已提交的结果)。

**D. 账本撕裂尾修复**。撕裂尾在 build 封存时已存在、之后被修复截断时,触发 `prefix_changed` 作废,须重新构建。这是命名残余,不另设例外。

**E. RC14 用例形状**(`remote-mem`):测试采集替身按 A 的固定布局建采集根,独立 `sealRun` 封存 build 的输出(`pending/<run_id>/` 与快照目录在 `data_dir` 频道下);按 §19.23 的库入口登记 build attempt(结果为暂存形状)与三次 eval attempt(`start` 带 `release_sha256`,取自对封存字节的只读读取端);再由一个新的发布实例只经 `loadPass`、事后引用入口与 `openSealed` 取输入,发布到 `remote-mem`。真评测 CLI 与 `kw build` 真语料远端路径的登记仍属 KW5 接线,本块只交付库与测试装配。

**实现落细(随 A–E 一并定下)**:

1. 暂存布局:`data_dir/pending/<run_id>/` 下是渲染产物的全部文件(含 `RELEASE.json`)与 `pending.json`。`pending.json` 是规范 JSON,键集严格等于 §20.13 第 2 条所列;`base` 为基版元组或 `null`;`target_id_sha256` = 后端目标身份字符串的 sha256。
2. 快照清单与快照字节一律经 `openSealed` 读 `data_dir` 频道下 `staged/<snapshot_id>/`,发布状态机的快照核对在这份封存字节组成的只读视图上进行,不按路径重读。
3. `build_id` = `buildIdOfRun(start.budget_confirmation_ref.quota_id, run_id)`,与构建同源(订正措辞:发布侧实现直接调用 `realBuildId`;构建侧的 `buildIdOfRun` 只是它的同参转调,二者是同一函数,依赖方向上库不引 cli 层)。
4. build 登记的暂存形状:`outcome` 键集 `{staged, failed_ratio_ok}`,`result` 带 `pending_sha256`;已有形状(`{published, failed_ratio_ok}`、无 `pending_sha256`)字节与语义不变,两种形状混用一律 `E_REGISTRY{record}`。
5. `eval` 的 `start` 可选键 `release_sha256`:只许 `kind = eval`;不带此键的 eval attempt 照常计入「最差一次」,但不计入 §20.13 第 5 条(b) 的「本版本 ≥ 3 个」。
6. 登记根钉住:`acceptance_record` 可选键 `registry_root_sha256`。真语料 `build` 在登记之前核,不符 → `E_REAL_CORPUS_GATE{reason:'registry_root'}`,零登记零请求;`eval` 的同一核对在 KW5 接线时调用同一函数。`kw publish` 要求此键存在且相符,否则 `E_REMOTE_REAL_GATE{reason:'grant'}`。
7. `ScannedUploadSet` 的执行点在远端公共编排:真语料类别下目标的 `writePrefix` 只接受上传扫描签发的版本对象,且须绑定同一目标身份、同一 `release_sha256`、逐文件摘要不变;否则 `E_INTERNAL{reason:'upload_set_cap'}`,零版本内容写。
8. 逐对象审批:真语料类别下,目标拿到的待写文件序列在交出每一个对象之前核一次 `storage` 审批;到期即抛,之后零写。残余:后端实现须按序取用该序列,不得先整体复制再写。
9. 上传扫描的词源另加 `credentialSources`(发布进程持有的后端发布凭证值),任一取不到或为空 → `E_LEAK_SCAN_FAILED{reason:'words_missing'}`。
10. 空操作:上传扫描之后、任何版本内容写之前,先核远端归属与类别,再读远端历史;版本元组已在历史里 → 成功空操作,零写、不收尾预算。
11. 预算收尾(2026-12-22 核生产账本 `budget/gate.ts` 的结论):真语料远端构建暂存成功时不写 `build_close`(构建中途停机照旧写 `stopped`,之后也不会有 pending 可发布);封口行由发布 PRECHECK ② 的 `verdict` 写(`sealed`),提交回读后写 `published`,与 `local` 同一口径。同一 `build_id` 多次收尾是生产账本允许的:`closeBuild` 只追加一行 `build_close`,重放只把该构建记入封口集合,不判重复;已封口的构建再跑 `verdict` 不重复写封口行与违规行,但仍按账本重算违规,否决不因先前收尾而失效。故发布失败后对同一 pending 重跑,账本依次出现 `sealed`、`failed`(或 `vetoed`)、`published`,不改为独立事件。终态行只作审计,按账本顺序以最后一行终态为准;预留闸只看封口集合。空操作与提交不确定(§20.14 第 3 条)都不收尾。用例在 `test/remote/real-publish.test.ts`「预算收尾用生产账本」,用生产 `createBudgetGate` 与文件账本。

**拒绝次序(Q3:不短路,由先到的闸拒绝,用例按实际次序断言)**:

- 生产 `kw publish`:旗标(`E_CONFIG{publish_usage}`)→ 配置载入与校验(既有错误码)→ `project.corpus` 不是 `real` → `E_CONFIG{path:'project.corpus', reason:'not_for_corpus'}` → 后端开门表(`E_BACKEND_UNAVAILABLE`)→ 真语料开门表(初始为空,`E_BACKEND_UNAVAILABLE{reason:'real_corpus'}`)→ 证据端口未接线 `E_REAL_CORPUS_GATE{reason:'cli_not_wired'}`。KW5 真评测与泄露扫描生产接线完成前,生产恒拒;这三种都是拒绝,零连接、零读写登记与封存目录。
- 发布库(测试装配开门):后端开门表 → 真语料开门表与类别配置 → §20.13 第 5 条 ①–⑥(只读本机证据,零连接)→ `storage` 审批 → 凭证 → 上传扫描 → 远端归属与类别 → 空操作判定 → 发布状态机(I8、逐对象审批、核验、提交前审批、提交)。
- 拒绝时的写入面:任何拒绝路径零上传、零指针提交;作废记录只在 `new_hit`、`prefix_changed` 与上传扫描命中时写,其余拒绝路径不写。

### 20.14 6a2 订正:条件令牌、`Head.history` 与提交不确定时的预算收尾(只增;§20.1 / §20.7 原文不改;节号是占位,以合并序重排)

6a1 抽取端口时留下三处与 §20.1 / §20.7 字面不符或未定的语义,本节在远端公共编排(6a2)动代码之前定下。三条都写成检查,不只写注释。

1. **条件令牌只认本实例签发**(订正 §20.1「不透明条件令牌」的落细)。每个 `ConditionalPointer` 实例自带一份私有登记(实例内 `WeakMap`,键是冻结的空对象,值是该实例内部的条件);`read()` 返回冻结的 `Head` 与冻结的令牌,令牌上不带任何可读字段。`commit()` 先按对象身份查本实例登记:查不到(手造对象、展开复制、另一实例或另一进程签发)→ `E_INTERNAL{reason:'cond_token'}`,不读不写存放端。同一令牌可再次交回(第二次条件写按条件判定,`local` 得 `not_applied`)。登记按实例而不是按模块:同进程里两个目标实例互不认对方的令牌。锚点 M-PORT-TOKEN-OWN;负例:手造、展开复制、他实例令牌各一条,断言存放端字节不变。
2. **`Head.history` 按提交策略二选一**(订正 §20.1 端口表「`read() -> Head`(指针、历史、……)」)。`base_bound` 的端口类型 `RemoteHead` 中 `history` 必填,远端编排在任何条件写之前对它做 §20.6 的同一份结构校验(`history` 长度 = `pointer.commit_seq`、末项逐字段等于指针元组、`(generation, revision)` 严格递增、`release_id` 不重复;指针为空当且仅当历史为空);缺失或任一不符 → `E_STORE_CORRUPT{reason:'head_shape'}`,零条件写(锚点 M-RS-HEAD-SHAPE)。`reread_retry`(`local`)的 `Head` 不含 `history`:§11.4 的 `local` 提交没有 `unknown`,判定不需要历史;读 journal 会改变 6a1 冻结的读写序列(`test/publish/noop-diff.golden.json`)。`local` 的已提交历史仍由 journal 的 `done` 行表达(读者资格与信任锚照旧)。
3. **提交结果 `unknown` 时不调用 `closeBuild`**(落细 §20.7「`unknown` → `committed_unconfirmed`」的预算侧)。理由:PRECHECK ② 的 `verdict` 已写封口行(`sealed`),此后预算不可再预留;剩下可写的终态只有 `published` 与 `failed`,两者都是对未知结果的断言,其中 `failed` 即「失败且指针不变」,§20.7 禁止。这与 `local` 线性化点之后失败(C3')不调用 `closeBuild` 同一口径。该构建在账本里保留封口行而无终态行,下一次构建用新的 `build_id`,不受影响。`test/publish/port.test.ts` 的「条件写结果不确定」用例钉住 `closed = []` 的期望由此成立,不改。远端编排另加:一旦进入不确定,之后重读失败、审批或目标身份复核失败、重发抛错,一律仍报 `committed_unconfirmed`(锚点 M-RS-UNKNOWN-STICKY-CODE),预算侧同样不收尾。

### 20.15 6b2 落细:查询 Worker 与授权桶(只增;§20.10 / §20.13 第 7 条 / I9 原文不改;节号是占位,以合并序重排)

下列各条把 6b2 实现时要定的形状写下来,6b3 的令牌登记与部署按同一口径。代码在 `packages/kw/worker/`,与 `src/` 分开,是单独的部署入口。

1. **令牌记录**。授权桶键 `tokens` 是规范 JSON `{v:1, tokens:[记录]}`。记录键集封闭:`token_id`、`sha256`、`project`、`scope`、`corpus_class`、`created_at`、`expires_at`,可选 `revoked_at`。时间取 `toISOString` 的形态;`token_id` 匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`;`token_id` 与 `sha256` 各自不重复;至多 100 条。任一条不合 → 整份不可解析 → 503。令牌值是 64 位小写十六进制,`sha256` 是令牌串 UTF-8 字节的摘要。`tokens` 键不存在按「没有登记的令牌」处理(401)。`expires_at − created_at` 超过 90 天的记录按无效令牌拒(401)。
2. **处理次序**(§20.10 第 1–5 步与 §20.13 第 7 条合在一起):方法 → 查询串 → `Authorization` 形状(形状不合不读 `tokens`)→ 读 `tokens` → 基础鉴权 → 限速 → 命名空间记录(版本桶 `revoked`、版本桶 `owner`、`ready`、授权桶 `owner`)→ 令牌类别 = owner 类别 → 请求体(至多 1 MiB)→ 工具。
3. **固定应答**。每种拒绝的状态码与应答体都是常量:405(非 `POST`)、400(带查询串)、401(鉴权失败,含令牌类别不符)、429(限速)、403(命名空间拒绝)、413(请求体超限)、503(`tokens` 或命名空间记录读不到、`tokens` 不可解析、未预期的异常)。403 覆盖:有撤销记录、owner 缺失或与本项目不符、两桶 owner 字节不同、桶名与部署不符、未 `ready`、owner 类别与部署类别不符。
4. **I9 桶名取值**(订正 6b1 只核键存在)。cloudflare 的 `owner.bucket` 须等于配置的版本桶名,`owner.auth_bucket` 须等于版本桶名加 `-auth`。发布者、`pull`、Worker 都经同一个 `checkInit` 核,不符报 `E_STORE_CORRUPT{reason:'not_owned'}`;次序在类别、项目、形状之后,`ready` 之前。组合根经 `RemoteBackend.ownerBuckets` 给出桶名(ssh 为 null;cloudflare 漏给 → `E_INTERNAL{reason:'owner_buckets'}`)。
5. **无会话**。Worker 不要求先 `initialize`(§17.6「未初始化时 `tools/*` → -32600」只对 stdio 服务成立);通知与应答消息回 202、无应答体。
6. **读取侧 I8**。每次打开版本前核历史不超过 1000 条,打开后按已核清单核文件数与字节数;超限是工具错误 `E_INTERNAL`,不含版本内容。
7. **部署绑定名**(6b3 定稿前是占位):`KW_PROJECT`、`KW_CORPUS_CLASS`、`KW_OBJECT_ENDPOINT`、`KW_BUCKET`、`KW_READ_ID`、`KW_READ_VALUE`。缺失或为空 → `E_CONFIG_HALF`,形状不合 → `E_CONFIG`,只读凭证缺一半 → `E_BACKEND_CREDENTIAL`。生产发送端与部署接线归 6b3,接线前缺省导出对一切请求回 503。
8. **依赖闸**。从 `worker/index.ts` 按打包口径(类型导入不计)求传递闭包,与 `test/worker/deps.test.ts` 的冻结清单逐项相等;包说明符只许 `node:crypto`。`createSourceReader` 为此从 `remote/pull.ts` 移到 `remote/source-reader.ts`(`pull.ts` 原样转出)。

### 20.16 6a4 订正:ssh 的生产接线与 X5(只增;§2 X5 行、§20.0 开门表原文不改;节号是占位,以合并序重排)

6a3 交付了 ssh 传输、远端助手与 `setup ssh`,生产装配没有接上:配置为 ssh 时 X5 拒绝,`pull` 报未接线。本节写下接线后的规则。真语料开门表(§20.13 第 1 条)不在本节,仍为空。

1. **X5 订正**。`storage.backend` 为 `ssh` 时 X5 放行,校验结果的 `storage.backend` 取配置值(不再恒为 `local`);`cloudflare` 照旧 `E_BACKEND_UNAVAILABLE`(生产发送端与装配属 6b3)。X5 的放行集合须等于开门表(用例钉住),两者分开写是因为配置层不依赖命令层。锚点 M-WIRE-X5、M-WIRE-X5-CARRIED。
2. **开门表**。合成语料的开门表(§20.0)为 `local`、`ssh`,以单独提交加入。各后端的放行线对照见 §20.12;真语料开门表不动。
3. **审批里的存放目的地**。配置校验对 `purpose: storage` 的审批额外接受 §20.9 的两种存放目的地形状(`ssh://<主机>:<端口><绝对目录>`、https origin 加 `/<桶>`);其余用途照旧只认 HTTP 端点,写存放形状 → `E_CONFIG{reason:'bad_origin'}`。锚点 M-WIRE-APPROVAL-STORAGE-SHAPE。
4. **各命令在 ssh 配置下的行为**。
   - `build`:远端分配器(§20.3)、远端发布者(准入与 `base_bound`)、构建前后的镜像同步(§20.4)、上一版读镜像。摘要增 `mirror: fresh | stale`。锚点 M-WIRE-BUILD-REMOTE。
   - `pull`:连接前的闸(开门表、真语料、审批、凭证)先于任何本机写,之后建镜像目录并持 `build.lock` 拉取。输出 `{pull: empty | noop | installed, release_id?}`。锚点 M-WIRE-PULL-GATE-FIRST。
   - `status`、`mcp`、`eval`:本机存放目录是镜像,读版本内容之前核来源记录(M-RS-MIRROR-ORIGIN 同一实现);不符 → `E_STORE_CORRUPT{reason:'mirror_foreign' | 'mirror_origin'}`。`src/cli` 里构造本机读者只经一个函数。锚点 M-WIRE-STATUS-MIRROR、M-WIRE-READER-MIRROR。
   - `eval-judge`、合成批、`setup`、`corpus-export`、`leak-scan` 不读写版本内容,行为不变。
   - 真语料配置下的 `build`(非估算):在闸读取任何材料之前按两张开门表拒(真语料表为空 → `E_BACKEND_UNAVAILABLE{reason:'real_corpus'}`);装配层另拒一次,真语料表将来加项也停在 `not_wired`,直到暂存装配(§20.13 第 2 条)接线。锚点 M-WIRE-REAL-REMOTE-EARLY、M-WIRE-REMOTE-REAL-REFUSED。
5. **装配约束**。ssh 传输只在一个装配函数里构造,目的地只取 `storage.ssh`,缺 `user` → `E_CONFIG_HALF`,均在启动子进程之前;远端闸用生产常量表(锚点 M-WIRE-REMOTE-PROD-REAL-TABLE);构建与 `pull` 结束时(含失败)关闭会话。

### 20.17 6r2 落细,撤销清除的形状(只增;§20.13 第 8 条原文不改;节号是占位,以合并序重排)

下列各条把 6r2 实现时定下的形状写下来。代码在 `src/remote/purge.ts`(次序与核验)、`src/remote/ssh-purge.ts`、`src/object/purge.ts`(两个删除端口)与 `src/cli/remote-purge.ts`(命令入口)。

1. **帧协议版本升到 2**(§20.5「协议有改动就升版本」)。新增 4 个操作 `purge_records`、`purge_revoke`、`purge_delete`、`purge_list`,只在 `open` 态可发。`owner` 记录里的 `proto` 是 I9 记录形状的版本,保持 1,与帧协议版本分开;已 setup 的目录不需要重写 `owner`。远端助手是 1 版的机器要先更新 `kw`,本机按 §20.5 报 `E_BACKEND_PROTO`。
2. **撤销记录**。ssh 是存放目录里的文件 `revoked`,对象存储是版本桶的键 `revoked`。字节是规范 JSON `{at, project, v:1}`,`at` 取 `toISOString` 形态。只由清除以「不存在」条件创建,已存在时保留原字节(重跑沿用第一次的 `at`)。`project` 须等于 `owner` 的项目,否则 `E_STORE_CORRUPT{reason:'not_owned'}`、零写。
3. **判定位置**。`RemoteInitReader.readInit` 的结果增 `readRevoked()`,按需读撤销记录。ssh 随 `init_read` 同一次应答带回,不另加往返;对象存储现读版本桶的 `revoked` 键。`checkInit` 的次序是:先核 owner(类别、项目、形状、cloudflare 桶名),再判撤销(`E_REMOTE_REVOKED`,退出码 3),最后判 `ready`。owner 不符时不读撤销记录,不属于本目标的存放端不再读别的对象。这样撤销判定仍先于 §20.13 第 8 条第 2 步要求的 `ready` 与分配记录完整性。发布者与 `pull` 经 `checkInit`;`pull` 只在 owner 核对通过之后才标记本机镜像。`setup ssh` 用同一次序,在 `ssh.owner` 一步 owner 相符而有撤销记录时报冲突 `revoked`,零写。Worker 用同一份 `checkOwner` 与 `checkReady`,撤销记录沿用 §20.15 第 2 条自己的次序与 403。
4. **远端助手的拒绝**。会话里每个请求先看撤销记录:在的话,除 `hello`、`init_read`、`setup_mkdir` 与 4 个清除操作外都报 `E_REMOTE_REVOKED`(读也拒),并丢掉本会话的暂存。写入者(提交、分配记录写入、修复、版本前缀落盘、`setup` 写分配记录与 `ready`)取得存储锁之后、写之前在锁内再看一次(`StoreEnv.lockedCheck`),在就释放锁并拒。清除的写、删、列举持同一把锁执行,所以锁内看不到迟到的写。锁外写的暂存临时文件由写入者被拒时自己清理;写入者进程在这之间崩溃留下的临时文件,由第 5 步核验列为残留。
5. **删除范围**。ssh 删除存放目录顶层除 `owner`、`revoked` 与清除自己持有的 `.lock` 之外的名字(递归)。对象存储删除版本桶除 `owner`、`revoked` 之外的键,授权桶除 `owner`、`tokens` 之外的键;`tokens` 只把未撤销的记录补上 `revoked_at`(条件替换,至多重试 5 次,之后 `E_CAS_EXHAUSTED`),已撤销的记录不改。`tokens` 形状不合时在第 1 步停下,报 `E_STORE_CORRUPT{reason:'tokens_shape'}`、零写。删除端口在删除前自己再核撤销记录已写成,没写成报 `E_INTERNAL{reason:'purge_order'}`。
6. **停写方式**。ssh 是 `locked`(第 4 条),`--writers-stopped` 给了也只记录。对象存储是 `declared`:没有 `--writers-stopped` 时做完第 1、2 步后停下,结果 `purge_pending`、不删除;给了才删除,记为自报。
7. **结果与退出码**。`kw remote-purge` 输出一份 `{purge, revoked_at, tokens_revoked, deleted, residue, live_tokens, writers}`。`purged` 退出 0;`purge_pending` 退出 3;核验有残留或未撤销令牌时,撤销记录写成不满 24 小时报 `purge_incomplete`,超过 24 小时报 `purge_overdue`,都退出 7。端口错误按错误码退出,重跑从头做,已完成的步骤是空操作。
8. **命令次序**。旗标(缺 `--confirm` 或不是项目名文法 → `E_CONFIG{path:'argv', reason:'purge_usage'}`,不读配置)→ 读配置(不经 `loadConfig` 的 `cli_not_wired`,清除不读语料)→ `--confirm` 等于 `project.name`(否则 `E_CONFIG{reason:'purge_confirm'}`)→ `local` 报 `E_REFUSED{reason:'purge_local_backend'}` → §20.0 开门表 → 装配删除端口。生产开门表是 `local`、`ssh`(§20.16 第 2 条)。删除端口没有生产装配:ssh 配置过了开门表之后报 `E_BACKEND_UNAVAILABLE{reason:'not_wired'}`,cloudflare 在开门表处报 `E_BACKEND_UNAVAILABLE`;删除端口的生产装配另立子块,cloudflare 随 6b3。
9. **`kw status --remote`**。本块只交付库函数 `inspectPurge`:读撤销记录、现列举、按第 7 条判 `purged` / `purge_incomplete` / `purge_overdue`,连不上报 `unreachable`,没有撤销记录报 `not_revoked`。`kw status` 目前没有远端模式,接到命令上归 6r3。
10. **1 小时时限**。工具不知道撤销决定的时间,第 1、2 步的 1 小时时限只写在操作文档里,不在代码里判。24 小时从撤销记录的 `at` 起算。
11. **对象存储删除请求**。`ObjectPurgeStore` / `ObjectAuthPurgeStore` 只有端口、内存实现与 `object-fake` 用例;S3 `DELETE` 请求随 6b3 实现。§20.6 的发布端原语仍是 4 个,没有删除。
12. **`pull`**。远端有撤销记录时 `pull` 把本机镜像来源记录加 `revoked: true`(只在目标身份相符时),之后报 `E_REMOTE_REVOKED`;镜像读者看到这个标记拒读;再次 `pull` 在读远端之前看到本机标记就拒。
13. **依赖闸**。`remote/purge.ts` 只许 `cli/remote-purge.ts` 与两个删除端口引用,两个删除端口只许 `cli/remote-purge.ts` 引用;`ObjectPurgeStore` 类型只出现在 `object/port.ts` 与 `object/purge.ts`;帧操作 `purge_delete` 只出现在协议表、远端助手与 ssh 删除端口;远端助手里递归删除只在 `purge_delete` 分支里调用;Worker 不引用清除代码(`test/gates/purge-deps.test.ts`)。

### 20.18 6r3 落细,`kw status --remote`(只增;§20.13 第 8 条与 §20.17 原文不改;节号是占位,以合并序重排)

接上 §20.17 第 9 条留下的命令入口。代码在 `src/cli/remote-purge.ts`(`cmdRemoteStatus`)。

1. **形状**。`kw status --remote [--config <路径>]`。只报远端命名空间的撤销清除状态,不报本机版本、用量与缺口;不带 `--remote` 的 `kw status` 不变。`--remote` 只属于 `status`。
2. **次序**。读配置(同 `remote-purge`,不经 `loadConfig` 的 `cli_not_wired`,本命令不读语料)→ `local` 报 `E_REFUSED{reason:'status_local_backend'}` → §20.0 开门表(`E_BACKEND_UNAVAILABLE`)→ 装配只读端口 → 现列举。现列举内部次序为归属(`owner`,与清除的目标核对同口径)→ 撤销记录 → 残留计数。不要求 `storage` 审批,不需要 `--confirm`。
3. **生产装配**。只接 ssh,经删除端口的 `purge_records` 与 `purge_list` 两个操作,交出的端口对象上没有写撤销记录与删除的方法;列举时远端助手照常短暂持有存储锁,不改任何记录与内容。cloudflare 在开门表处拒,开门而无装配报 `E_BACKEND_UNAVAILABLE{reason:'not_wired'}`。删除端口的生产装配仍按 §20.17 第 8 条:生产装配 ssh 清除端口只交出 `readRecords` / `countResidue` 两个读方法,删除方法不可达,不算 §20.17 第 8 条所说的删除端口接线。
4. **输出**。stdout 恒为一行规范 JSON(带不带 `--json` 一样)。`{purge:'not_revoked'}`、`{purge:'unreachable'}`,或 `{purge, revoked_at, residue, live_tokens}`(`purge` 取 `purged` / `purge_incomplete` / `purge_overdue`)。
5. **退出码**。`not_revoked`、`purged` 退出 0;`purge_incomplete`、`purge_overdue`、`unreachable` 退出 7。连不上、无权列举、记录读不到、远端协议不符都归 `unreachable`,不报无残留。读到记录后先核归属,不论有无撤销记录:`owner` 缺失或项目、类别不符时按既有归属错误码拒(§20.17 第 3 条的 `checkOwner`),没有输出,不报 `not_revoked`。
6. **锚点**(用例在 `test/cli/status-remote.test.ts`)。

| 锚点                         | 所守                                      |
| ---------------------------- | ----------------------------------------- |
| M-ST-REMOTE-DISPATCH         | `--remote` 走远端分支,不落到本机 `status` |
| M-ST-REMOTE-LOCAL            | `local` 后端拒                            |
| M-ST-REMOTE-OPEN             | 开门表先于装配                            |
| M-ST-REMOTE-READONLY         | 生产端口只有两个读方法                    |
| M-ST-REMOTE-UNREACHABLE-EXIT | 查不到时非零退出                          |
| M-ST-REMOTE-CLOSE            | 成功与失败都关闭会话                      |
| M-ST-REMOTE-OWNER            | 归属核对先于撤销记录与计数                |

### 20.19 6r4 落细,ssh 删除端口的生产装配(只增;§20.17、§20.18 原文不改;节号是占位,以合并序重排)

本节取代 §20.17 第 8 条「删除端口没有生产装配:ssh 配置过了开门表之后报 `E_BACKEND_UNAVAILABLE{reason:'not_wired'}`」一句中 ssh 的部分。cloudflare 照旧在开门表处拒,删除装配随 6b3。§20.18 第 3 条对 `kw status --remote` 照旧(只交出两个读方法)。代码在 `src/cli/remote-purge.ts`(`purgeAssemblyOf`)、`src/cli/main.ts`(命令入口注入)、`src/remote/server.ts`(远端助手的锁内范围核对)。

1. **协议与能力协商**。复用帧协议 2 版(§20.17 第 1 条)的 `purge_records`、`purge_revoke`、`purge_delete`、`purge_list`,不新增操作、请求帧字段与错误码,`PROTO` 仍为 2(不升号,发布、拉取与 `setup ssh` 不受牵连),`owner.proto` 仍为 1。远端助手只在 4 个操作内部加第 4 条的核对,拒绝时用既有错误码。
   - `hello` 的应答只增一个字段 `purge_cap`,值为安全清除能力版本,6r4 定为 `1`(`src/remote/protocol.ts` 的 `PURGE_CAP`):远端助手实现了第 4 条全部核对才发这个值。旧客户端忽略多出的应答字段。
   - 本机清除端口在发 `purge_revoke` 与 `purge_delete` 之前核握手应答里的 `purge_cap` 恰为 `1`;缺失(6r4 之前的 2 版助手)或是不认识的值 → `E_BACKEND_PROTO{purge_capability}`(退出码 3),该帧不发出,远端零写零删。命令在此之前只发过只读的 `purge_records`。锚点 M-RP-SSH-CAP(本机核对)、M-RP-SSH-CAP-HELPER(助手发送)。
   - 只读的 `purge_records`、`purge_list` 不核这项能力,`kw status --remote`(§20.18)对旧版助手照常读回。
   - 新增的 `reason` 取值(只增):`E_PATH_PERMS{dir_replaced}`、`E_BACKEND_PROTO{purge_capability}`。
   - 没有这项能力的远端上不做任何清除写:第 4 条的保证只由远端助手给出,本机侧核对(第 5 条)替代不了。
2. **装配**。`kw remote-purge` 的命令入口注入 `purgeAssemblyOf(host)`。目的地只取 `storage.ssh`,经 `sshDestFromCfg` 校验(缺 `user` → `E_CONFIG_HALF`,形状不合 → `E_CONFIG`),在起 ssh 子进程之前;ssh 参数、known_hosts 与密钥规则同 §20.5。目标期望是 `{project: project.name, corpusClass: project.corpus, backend:'ssh', buckets:null}`,与 `status --remote` 同一份。一次命令至多一个 ssh 会话,成功与失败(含归属拒绝、远端报错)都关闭,锚点 M-RP-SSH-CLOSE;会话中途断开后,本次命令的后续调用报 `E_BACKEND_IO{closed}`,不重连(重连会重新握手、绑定当时路径上的目录,本机此前的归属核对与撤销记录读回就不再对应同一个目录),重跑由使用者从头做。锚点 M-RP-SSH-ONE-SESSION。库函数 `cmdRemotePurge` 未注入装配时仍报 `E_BACKEND_UNAVAILABLE{reason:'not_wired'}`,不退回别的实现。依赖闸(§20.17 第 13 条)不变。锚点 M-RP-WIRE。
3. **次序、中断与幂等**。次序是 §20.13 第 8 条与 §20.17 的 `runPurge`:读 `owner` 与撤销记录 → 核归属 → 令牌(ssh 没有令牌,空操作)→ `purge_revoke` 以「不存在」条件写 `revoked` → 读回并再核归属,读不到撤销记录不删 → `purge_delete` → `purge_list` 现列举核验。任一步中断(本机进程在两步之间退出、应答丢失、远端某次文件操作失败),都从头重跑:
   - 撤销记录已在时 `purge_revoke` 返回 `present`、不覆盖,`revoked_at` 沿用第一次写成的值;
   - `purge_delete` 删剩下的名字,已不在的名字跳过不报错;中断留下的临时文件(含写撤销记录时的临时文件)不在保留名单里,按残留删除;
   - 存储锁由远端助手在每个操作内取得并释放,本机在两步之间退出不留锁。
   重跑到 `purged` 之后目录里恰为 `owner`(原字节)与 `revoked`(第一次写成的字节);再跑一次 `deleted = 0`,目录不变。M-RC-PURGE-ORDER 照旧;M-RC-PURGE-ORDER-SSH 的位置见第 4 条。
4. **删除范围**(远端助手执行,本机不参与):
   - 范围是握手固定的 `dir`,它过 §20.5 的目录文法(本机 `sshDestOf` 与远端 `isRemoteDirShape` 同一规则)与 `guardRemoteDir`。4 个 `purge_*` 帧都不带路径;删除的名字只来自远端对 `dir` 顶层的现列举(单段名字),除 `owner`、`revoked` 与清除自己持有的 `.lock` 外全部递归删除。
   - I4 路径文法管版本内容的相对路径。清除不按清单路径删除,而是删顶层全部非保留名字,所以不再套 I4 文法;套上的话,不合文法的残留会删不掉,只能一直报 `purge_incomplete`。
   - 握手(或本会话 `setup_mkdir`)时先以只读、不跟随符号链接的方式打开 `dir` 的目录句柄,再过 `guardRemoteDir`;身份与核验是同一次观察(核验前后各取一次 `lstat` 身份,不等 → `E_PATH_PERMS{dir_replaced}`,锚点 M-RP-SSH-BIND-SAME),且须等于句柄的身份(打开时 `fstat` 所得;不等 → 同上,握手即拒,锚点 M-RP-SSH-HOLD-SAME)。核验通过后远端会话持有这个句柄,会话结束才关(锚点 M-RP-SSH-HOLD、M-RP-SSH-HOLD-RELEASE)。只记 `dev:ino` 不够:原目录被删除后,文件系统可以把同一个 inode 编号分给路径上新建的目录,两次 `lstat` 身份都对得上;持有句柄期间原 inode 不会被回收,路径上换进来的任何目录(含原目录被删后新建的)都不可能与句柄同一身份。之后每次核验都拿路径的 `lstat` 身份与句柄的身份比。4 个 `purge_*` 操作都先重过 `guardRemoteDir` 并核身份未变;`purge_revoke`、`purge_delete`、`purge_list` 在取存储锁之前核一次(不在换掉的目录里取锁或回收别人的陈旧锁),取得锁之后在锁内再核一次。握手之后 `dir` 被换成符号链接 → `E_PATH_SYMLINK`;被移走 → `E_STORE_CORRUPT{not_initialized}`(父目录也没了 → `E_PATH_PERMS`);换成另一个路径、属主、权限都合规的目录 → `E_PATH_PERMS{dir_replaced}`。均零写零删。锚点 M-RP-SSH-DIR-IDENTITY、M-RP-SSH-GUARD-BEFORE-LOCK、M-RP-SSH-GUARD-IN-LOCK、M-RP-SSH-GUARD-RECORDS。
   - `purge_revoke` 在锁内、目录核验之后读 `owner` 并核项目等于撤销记录的项目(否则 `E_STORE_CORRUPT{not_owned}`,零写);等锁期间 `owner` 被换掉也看得到。`owner` 的解析与删除前同一份规则:不是 JSON、不是对象(含数组与 `null`)、缺 `project` 或 `project` 不是字符串 → `E_STORE_CORRUPT{owner_shape}`,零写。锚点 M-RP-SSH-REVOKE-OWNER、M-RP-SSH-REVOKE-SHAPE。
   - **会话绑定清除项目**:`purge_revoke` 的既有请求体就是撤销记录本身(`{v:1, project, at}`,§20.13 第 8 条),带 `project`;远端在锁内核过 `owner` 并写成(或发现已在)撤销记录之后,把这个 `project` 记为本会话清除的项目。核验失败、写入失败都不绑定。一个会话只绑一个项目,已绑定之后再以别的项目发 `purge_revoke` → `E_STORE_CORRUPT{not_owned}`,零写,绑定不变。`purge_delete` 不带项目名(也没有请求体),删除依据的项目只取远端会话里的这个绑定;绑定只存在于远端会话内,会话断开即失效(本机不重连,第 2 条)。本条不新增请求帧字段(第 1 条)。`runPurge` 每次都先发 `purge_revoke`(撤销记录已在时返回 `present`),所以重跑照常绑定。锚点 M-RP-SSH-BIND-PROJECT、M-RP-SSH-REBIND。
   - 删除之前在锁内读一次撤销记录与 `owner`,以这一次读取为准,依次核:撤销记录缺失 → `E_INTERNAL{purge_order}`(M-RC-PURGE-ORDER-SSH 的判定在这次读取上,唯一判定处);`owner` 缺失 → `E_STORE_CORRUPT{not_initialized}`;两者须是带字符串 `project` 的 JSON 对象(否则 `E_STORE_CORRUPT{revoked_shape | owner_shape}`);本会话没有绑定项目(没有先成功发过 `purge_revoke`)→ `E_INTERNAL{purge_order}`;`owner` 的 `project` 与撤销记录的 `project` 都须等于绑定的项目,任一不等 → `E_STORE_CORRUPT{not_owned}`。不符零删除。所以写撤销记录并读回之后,即使两份记录被同时改成另一个项目、目录对象不变,删除也拒绝。这一条不依赖本机先做过的归属核对。锚点 M-RP-SSH-DELETE-BOUND、M-RP-SSH-DELETE-OWNER、M-RP-SSH-DELETE-REVOKED。
   - 递归删除按 `lstat` 判类型:符号链接只删链接本身,不跟随;目录以不跟随符号链接的方式打开。链接指向的 `dir` 之外的内容不动。锚点 M-RP-NOFOLLOW。
   - 名字不是合法 UTF-8 的条目:文件系统端口按 UTF-8 字符串列举,这类名字可能删不掉;列举照常数到它,结果是 `purge_incomplete` / `purge_overdue`,不会报清净,须由持该 ssh 账号者手工删除。`kw` 自己只写 ASCII 名字,这类条目只可能来自绕过 `kw` 的直写。
   - 命名残余:持该 ssh 账号者在锁内核验与逐项删除之间换掉 `dir` 或其子目录,仍在 §20.5 的命名残余里;在取锁前核验与取锁之间换掉 `dir` 时,锁会建在换进来的目录里,随后锁内核验拒绝并释放。
   - 命名残余:取得锁之后、锁内核验之前 `dir` 被整体挪走并换进另一个目录时,锁内核验拒绝,锁按路径释放;本次持有的锁文件随原目录一起被挪走,按路径找不到,留在被挪走的目录里,换进来的目录不留锁。远端助手进程退出后它是同主机死进程的陈旧锁,原目录挪回原路径后,下一次取锁按 §0 OwnedLock 回收,重跑照常清净。
   - 命名残余:目录核验本身按路径取样(前后两次 `lstat` 夹着 `guardRemoteDir`);持该 ssh 账号者在核验进行中把路径换成另一个仍存活的目录再换回(A→B→A),中间那次权限与路径核验看到的是 B。持有句柄只堵住 inode 回收复用,不堵这条。能做到这一点的人本就持有该账号对存放目录的全部写权限,可以直接删改目录内容,额外核验不提升边界;消除它要改成基于句柄的逐级核验,本块不改。
   - 命名残余:递归删除 `removeTree` 对每个条目按路径先 `lstat`、再 `chmod`、再以不跟随符号链接方式 `opendir`,三步之间各有窗口;持该 ssh 账号者在 `lstat` 之后把子目录换成符号链接,`chmod` 可能作用到链接目标的权限(`opendir` 不跟随,不会删目录外内容)。消除它要改成基于目录句柄的相对操作,本块不改。
5. **本机侧核对**(均先于任何远端写):旗标与 `--confirm`(§20.17 第 8 条;`--confirm` 不等于项目名 → `E_CONFIG{purge_confirm}`,不起 ssh 子进程);归属按 `checkOwner`(`owner` 缺失 `E_STORE_CORRUPT{not_initialized}`,别的项目 `E_STORE_CORRUPT{not_owned}`,别的类别 `E_BACKEND_UNAVAILABLE{corpus_class}`,形状不合 `E_STORE_CORRUPT{owner_shape}`),零写。
6. **结果、退出码与错误**。成功输出同 §20.17 第 7 条,ssh 的 `writers` 恒为 `locked`,不会出现 `purge_pending`。

| 情形 | 结果 | 退出码 |
| --- | --- | --- |
| 清净 | `purge: purged` | 0 |
| 核验仍有残留,撤销记录写成不满 / 超过 24 小时 | `purge_incomplete` / `purge_overdue` | 7 |
| 旗标缺失或文法不合、`--confirm` 不符 | `E_CONFIG{purge_usage \| purge_confirm}` | 2 |
| 配置缺 `storage.ssh` 或 `user` | `E_CONFIG_HALF` | 2 |
| `local` 后端 / cloudflare | `E_REFUSED{purge_local_backend}` / `E_BACKEND_UNAVAILABLE` | 3 |
| 归属类别不符;远端 `kw` 协议版本不符;远端助手没有安全清除能力 | `E_BACKEND_UNAVAILABLE{corpus_class}`;`E_BACKEND_PROTO`;`E_BACKEND_PROTO{purge_capability}` | 3 |
| 握手或清除前目录核验不过(含目录对象被换) | `E_PATH_SYMLINK` / `E_PATH_PERMS{dir_replaced}` 等 `E_PATH_*` | 3 |
| ssh 自身失败(连接、指纹、认证)、会话中断 | `E_BACKEND_IO` | 7 |
| 目录未 setup、归属或撤销记录不符、记录形状不合 | `E_STORE_CORRUPT{not_initialized \| not_owned \| owner_shape \| revoked_shape \| record_shape}` | 7 |
| 撤销记录读不到就要删除、本会话未经 `purge_revoke` 绑定项目就删除;远端内部错误 | `E_INTERNAL{purge_order \| remote_internal}` | 1 |

   端口错误时没有 stdout 输出,重跑按第 3 条续做。
7. **`kw status --remote` 读回**(§20.18,不改):从未清除 → `not_revoked`(0);清除中断于写撤销记录之前 → `not_revoked`(0);写成之后、删除未完成 → `purge_incomplete`(7),超过 24 小时 → `purge_overdue`(7);清净 → `purged`(0),`revoked_at` 等于 `kw remote-purge` 输出的值;连不上 → `unreachable`(7)。第 4 条的目录核验在 `purge_records`、`purge_list` 上拒绝时,`status --remote` 同样报 `unreachable`,不报无残留。
8. **用例与锚点**。用例在 `test/cli/remote-purge-ssh.test.ts`(命令入口端到端、旧版助手零写拒绝、能力协商按 `purge_cap` 缺失 / `2` / `"1"` / `true` / `null` 逐一直接调用写撤销记录与删除各自被拒且两种变更帧都未发出、只读操作照常、旧版助手在已有撤销记录与残留时 `status --remote` 照常列举、原目录被删后同一 `dev:ino` 分给替代目录时写与删都拒、失败的 `purge_revoke` 之后同会话删除被拒、锁内核验拒绝后原会话退出由新会话重跑清净、成功 / 归属拒绝 / 远端报错三条路径的会话关闭、删除范围负例(含两份记录同时改成另一项目、本会话未绑定就删除、`owner` 形状不合)、逐个故障点各跑一遍并核故障确已注入,另有 fast-check 属性:本机在任一次调用之前退出或该次应答丢失、远端任一次文件写失败(含撤销记录临时文件的建、写、落盘;存储锁自己的文件不计),任意组合之后重跑,除撤销记录外最终目录与一次跑完逐字节相同,撤销记录恒为第一次写成的字节,目录外不变,每次中断后 `status --remote` 读回的状态、`revoked_at` 与残留数与远端实际状态精确一致)。

| 锚点 | 所守 |
| --- | --- |
| M-RP-WIRE | 命令入口注入 ssh 生产装配 |
| M-RP-SSH-ONE-SESSION | 清除端口会话断开后不重连 |
| M-RP-SSH-CLOSE | 生产装配的 `close` 关闭清除会话 |
| M-RP-SSH-CAP | 写撤销记录与删除之前核远端 `purge_cap` |
| M-RP-SSH-CAP-HELPER | 远端助手在握手应答里发 `purge_cap` |
| M-RP-SSH-DIR-IDENTITY | 目录对象身份与握手时相同 |
| M-RP-SSH-GUARD-BEFORE-LOCK | 取存储锁之前核目录 |
| M-RP-SSH-GUARD-IN-LOCK | 取得存储锁之后在锁内再核目录 |
| M-RP-SSH-GUARD-RECORDS | 读 `owner` 与撤销记录之前核目录 |
| M-RP-SSH-BIND-SAME | 握手核验与绑定的目录身份是同一次观察 |
| M-RP-SSH-HOLD-SAME | 握手时打开的目录句柄身份等于核验得到的身份 |
| M-RP-SSH-HOLD | 会话持有已核验目录的句柄(原 inode 不被复用) |
| M-RP-SSH-HOLD-RELEASE | 会话结束释放目录句柄 |
| M-RP-SSH-REVOKE-OWNER | 写撤销记录前在锁内核 `owner` 的项目 |
| M-RP-SSH-REVOKE-SHAPE | 写撤销记录前的 `owner` 解析与删除前同一份规则 |
| M-RP-SSH-BIND-PROJECT | `purge_revoke` 核过归属后绑定本会话的清除项目 |
| M-RP-SSH-REBIND | 一个会话只绑一个项目 |
| M-RP-SSH-DELETE-BOUND | 本会话未绑定项目不删除 |
| M-RP-SSH-DELETE-OWNER | 删除前锁内核 `owner` 的项目等于绑定的项目 |
| M-RP-SSH-DELETE-REVOKED | 删除前锁内核撤销记录的项目等于绑定的项目 |
| M-RP-NOFOLLOW | 递归删除不跟随符号链接 |

### 20.20 6b3-3 落细,cloudflare 的生产装配与对象存储删除请求(只增;§20.6、§20.17、§20.18、§20.19 原文不改;节号是占位,以合并序重排)

本节取代 §20.17 第 11 条「S3 `DELETE` 请求随 6b3 实现」与 §20.18 第 3 条、§20.19 中「cloudflare 开门而无装配报 `not_wired`」的部分。生产开门表(§20.0)与 X5 不变,cloudflare 照旧在开门表与 X5 处拒;本节的装配只经测试注入的开门表可达,开门是 §20.12 整列通过后的单独提交。代码在 `src/object/cf-credentials.ts`、`src/object/s3-purge.ts`、`src/object/https-send.ts`、`src/cli/remote-wiring.ts`、`src/cli/remote-purge.ts`。

1. **配置**。§20.6 的 `publish_id_env` / `publish_secret_env` 落地:变量名文法同其它 `_env` 键,只给一个 → `E_CONFIG_HALF`(校验时,不读环境)。锚点 M-CF-CRED-HALF。
2. **账号与端点**。`account_id_env` 的值须为 32 位小写十六进制;缺失或空 → `E_CONFIG_HALF`,形状不合 → `E_CONFIG{account_shape}`。S3 接口端点只由账号推出(`<账号>.r2.cloudflarestorage.com`,缺省端口),审批目的地与目标身份由它与版本桶名推出(§20.9)。锚点 M-CF-ACCOUNT-SHAPE。
3. **发布者对象凭证**(发布、`pull`)。两键未配、变量未设或为空、值形状不合(访问标识 32 位、签名值 64 位,均为小写十六进制,不修剪)都算未就绪,公共闸在凭证一步报 `E_BACKEND_CREDENTIAL`,零请求;次序仍是 §20.8 的开门表 → 真语料 → 审批 → 凭证。形状校验让长度不对的访问标识在连接前被拒,平台对它回的 400 仍按 `http` 分类(不改)。锚点 M-CF-CRED-PRESENT、M-CF-CRED-SHAPE、M-WIRE-CF-PUBLISHER-PAIR。
4. **管理凭证**(`remote-purge`、`status --remote`,§20.13 第 8 条)。值取自 `token_env`;缺失、为空或含 URL 安全字符之外的字符 → `E_BACKEND_CREDENTIAL`,在装配时、零请求。S3 凭证由它派生:访问标识 = 平台令牌核验接口返回的令牌标识(32 位十六进制,状态须为 `active`),签名值 = 令牌值的 SHA-256 十六进制。核验先发账号级路径,被拒(400 / 401 / 403 / 404)再发用户级路径;两级都拒 → `E_BACKEND_IO{auth}`,应答形状不合 → `E_BACKEND_IO{verify_shape}`。核验在第一次远端操作时才发,一次装配至多一次。`status --remote` 只用管理凭证,不要求发布者对象凭证;派生失败按 §20.18 第 5 条报 `unreachable`。锚点 M-CF-ADMIN-PRESENT、M-CF-DERIVE-ID、M-CF-DERIVE-ACTIVE、M-CF-DERIVE-HASH、M-CF-DERIVE-NOECHO、M-CF-DERIVE-ONCE。
5. **删除请求**。`ObjectPurgeStore` / `ObjectAuthPurgeStore` 的 S3 实现:读、列举、P1 / P2 复用发布端的 S3 原语,删除是签名 `DELETE`。204 / 200、404 `NoSuchKey` 算完成;401 / 403 → `E_BACKEND_IO{auth}`;429 或 `SlowDown` → `throttled`;其余 404 → `no_bucket`;超时 / 断连 → `timeout` / `network`;其余 → `http`。是否删净只以随后的现列举为准;列举的每一页须是闭合的完整根元素,否则 `E_BACKEND_IO{list_shape}`(截断的页可能已带 `IsTruncated=false` 却少了键,不能当清净;锚点 M-OBJ-LIST-CLOSED)。键为空、含空段或 `.` / `..` 段 → `E_STORE_CORRUPT{key_shape}`,零请求(路径规范化可能把它变成另一个键);这样的残留须持管理凭证者手工删除;在删掉之前,重跑 `remote-purge` 每次都在删到它时报 `E_STORE_CORRUPT{key_shape}`(不出终态),`status --remote` 只计数不删,照常报 `purge_incomplete` / `purge_overdue`。保留键(版本桶 `owner` / `revoked`,授权桶 `owner` / `tokens`)的删除 → `E_INTERNAL{purge_keep}`,零请求。锚点 M-OBJ-PURGE-DELETE-OK、M-OBJ-PURGE-KEY、M-OBJ-PURGE-KEEP。
   (冻结后订正:列举应答的核验在此之上收紧,见 §21.15。)
6. **发送端**。生产发送端分两个构造入口:发布、`pull` 用的方法只有 GET / PUT;清除用的另认 DELETE,只许 `cli/remote-purge.ts` 构造。锚点 M-OBJ-HTTPS-PURGE-METHODS。
7. **装配**。`remote-purge` 的目标期望是 `{project, corpusClass, backend:'cloudflare', buckets:{bucket, authBucket: bucket + '-auth'}}`(M-RP-CF-BUCKETS);停写方式 `declared`(§20.17 第 6 条)。`status --remote` 的 cloudflare 端口只有两个读方法(M-ST-CF-READONLY)。
8. **依赖闸**(在 §20.17 第 13 条上只增)。`object/s3-purge.ts` 只许 `cli/remote-purge.ts` 引用;删除端口类型另可出现在 `object/s3-purge.ts`;`'DELETE'` 只出现在 `object/s3-purge.ts` 与发送端的方法集;测试接缝 `objectSend` 只由两处装配读,`cli/bin.ts` 不设。
9. **用例**。离线:`test/config/cloudflare-keys.test.ts`、`test/object/cf-credentials.test.ts`、`test/object/s3-purge.test.ts`、`test/cli/cloudflare-wiring.test.ts`、`test/cli/cloudflare-purge.test.ts`(HTTP 层假 cloudflare 重算签名;fast-check 属性:任意请求处「发出前断 / 生效后应答丢失」后重跑,终态唯一、撤销记录是第一次写成的字节、再跑是空操作、每次中断后 `status --remote` 读回与实际一致)。真 R2:`test/object-real/purge.test.ts`(RC12 子集:未声明停写、撤销后发布与 `pull` 的命名空间核对拒、删除中途中断后读回与续做、幂等、迟到写可见与超期、签名被拒报 `unreachable`、错误不回显),派生出的整账户凭证外包两桶闸与命名空间闸(M-OREAL-PURGE-NS-GUARD)。RC12 里 Worker 与 `setup` 的拒绝随 6b3-4 / 6b3-5。

### 20.21 6b3-4 落细,`kw setup cloudflare`、查询令牌与钥匙串(只增;§20.11、§20.15、§1.9 原文不改;节号是占位,以合并序重排)

本节把 §20.11 对 `setup cloudflare` 的要求落成步骤表与令牌状态机。生产开门表(§20.0)不变,cloudflare 仍不在表里;`setup` 不经开门表(与 `setup ssh` 相同),可以先准备资源。代码在 `src/setup/{cloudflare,cf-api,tokens,secret-store}.ts`、`src/cli/setup.ts`,文档 `docs/SETUP-cloudflare.md`。

1. **步骤表**。十二步,次序固定,每步的判定资源与失败后状态如下;步骤号与文档锚点一一对应(M-SETUP-DOC-SYNC)。

| 步骤 | check 判据 | apply | 失败后状态 |
| --- | --- | --- | --- |
| `cloudflare.config` | 配置可信且字段合形状;账号值 32 位十六进制;管理凭证值合 §20.20 第 4 条形状;真语料时按 §20.9 取 `storage.cloudflare.approval_id` 那一条审批 | 无 | 零请求零写 |
| `cloudflare.admin` | 平台核验管理凭证并派生 S3 凭证(§20.20 第 4 条) | 无 | 只读 |
| `cloudflare.bucket` / `cloudflare.auth_bucket` | 平台管理接口按名读桶 | 建桶(已存在算完成) | 桶在或不在,无半成品 |
| `cloudflare.public` | 两桶的托管公开域名未启用且无自定义域名;公开即 `conflict{bucket_public}` | 无(公开须手动关) | 零写 |
| `cloudflare.owner` | 版本桶 `owner` 与本项目应有字节相同;无 `owner` 而桶非空 → `not_owned`;类别不符 → `corpus_class`;有撤销记录 → `revoked` | P1 写 `owner` | 有或没有 `owner` |
| `cloudflare.auth_owner` | 授权桶 `owner` 与版本桶同一份字节 | 先核版本桶 `owner` 是本项目的(`owner_first`)再 P1 写 | 同上 |
| `cloudflare.alloc` | 版本桶有 `alloc`;`ready` 在而 `alloc` 缺 → `conflict{alloc_missing}`,不补建 | 先核 `owner` 再 P1 写初值 | 同上 |
| `cloudflare.ready` | 版本桶有 `ready` | 先核 `owner` 与 `alloc` 再 P1 写 | 同上 |
| `cloudflare.token` | 见第 3 条 | 见第 3 条 | 本机有值、`tokens` 未变,或二者都已更新 |
| `cloudflare.worker` | 同名 Worker 的纯文本绑定(项目、类别、端点、版本桶)与本项目不符 → `conflict{worker_foreign}`;绑定集合恰为本命令上传的那一组且部署摘要相同 → done | 先核版本桶 `owner` 与撤销记录,再上传(关 Logpush 与 Workers Logs) | 旧版本或新版本,平台整体替换 |
| `cloudflare.worker_logs` | Logpush 与 Workers Logs 都关;开着 → `conflict{worker_logs_on}` | 无 | 零写 |

   `--rotate` 与 `--revoke <token_id>` 只跑 `config`、`admin`、`token` 三步,其余资源不动;二者互斥,且都不接受只读凭证旗标(`E_CONFIG{flag_conflict}`,M-SETUP-CF-NARROW-NO-READ)。`reason` 全部是封闭枚举词,平台与 S3 的传输错误写作 `io_<§20.20 的 reason>`;不回显平台应答、账号、主机、令牌与凭证。

2. **管理接口端口**(`setup/cf-api.ts`)。只有五个方法:读桶、建桶、桶公开性、读 Worker 设置、上传 Worker;只发往固定的平台 API 主机,路径只由已核形状的账号、桶名、Worker 名拼出,形状不合 → `E_INTERNAL{cf_api_name}` 零请求。发送端是第三个生产构造入口 `createHttpsAdminSend`(方法 GET / PUT / POST,无 DELETE),只许 `cli/setup.ts` 构造;测试缝 `CliHost.cloudflareSetup` 只由 `cli/setup.ts` 读,`cli/bin.ts` 不设。对象记录只经 `object/s3.ts` 的四个原语,客户端只为配置的两个桶建。锚点 M-SETUP-CF-API-HOST、M-SETUP-CF-API-NOECHO、M-SETUP-CF-PUBLIC、M-SETUP-CF-PUBLIC-CONFLICT、M-SETUP-CF-ADMIN-METHODS、M-SETUP-CF-TWO-BUCKETS、M-SETUP-CF-BUCKET-NAME、M-SETUP-CF-OWNER-FIRST、M-SETUP-CF-REVOKED、M-SETUP-CF-ALLOC-NORESET、M-SETUP-CF-WORKER-FOREIGN、M-SETUP-CF-LOGS-OFF、M-SETUP-CF-CONFIG-TRUSTED。评审后补:建桶的 409 只在应答是平台「已存在」错误码时算完成;Worker 设置缺 `bindings` → `api_shape`;管理令牌值为空或带空白 → 端口构造即拒。锚点 M-SETUP-CF-PUBLIC-BOTH、M-SETUP-CF-CREATE-409、M-SETUP-CF-SETTINGS-BINDINGS、M-SETUP-CF-API-VALUE、M-SETUP-CF-WORKER-EXACT-BINDINGS、M-SETUP-CF-WORKER-OWNER-FIRST、M-SETUP-CF-REVOKE-NOECHO、M-SETUP-TOKEN-TTL-ORDER、M-SETUP-KEYCHAIN-TIMEOUT。

3. **查询令牌状态机**(`setup/tokens.ts` 纯判定,`setup/cloudflare.ts` 读写)。
   - 来源:配了 `serve.remote.token_env`(配置键有值)就只用该环境变量,未设或为空 → `conflict{token_env_unset}`,形状不合 → `token_env_shape`,不退回钥匙串;没配则用钥匙串。没有可用钥匙串 → `keychain_unavailable`;工具启动不了 → `keychain_tool_missing`。
   - 记录标识是 `tk-` 后接 20 位十六进制,取自「固定前缀 `kw-token-id`、一个冒号、摘要」三段拼接后的 sha256 前 20 位,由摘要确定性推出,崩溃后重跑补登记得到同一个标识。
   - 摘要在 `tokens` 里的处境:不在 / 有效 / 已撤销 / 已过期(`now ≥ expires_at`)/ 不属本项目(项目、类别、`scope` 不符或有效期超 90 天)。普通运行:有效 → done;不在 → missing;其余 → `conflict{token_<处境>}`,永不再登记(M-SETUP-NO-RESURRECT)。
   - 登记(apply):先核版本桶 `owner` 与撤销记录;钥匙串没有值时生成 32 字节随机值写入,再读回,读回值与生成值不同 → `keychain_write_unconfirmed`;只登记读回值的摘要(M-SETUP-STORE-BEFORE-REGISTER)。写法:现读 `tokens`(缺失则 P1 创建,在则 P2 带读到的标签替换),新文档 = 旧记录原样加末尾一条;前置条件失败或结果不确定 → 重读再判,至多 5 次,用尽 → `tokens_cas`。满 100 条 → `tokens_full`(M-SETUP-TOKENS-CAP)。
   - `--rotate`:钥匙串来源生成新值,以覆盖方式写入,读回一致后登记;环境变量来源的摘要与任一已有记录相同 → `conflict{token_not_changed}`(M-SETUP-NO-ROTATE)。旧记录不动。
   - `--revoke <token_id>`:不删记录,只给该条补 `revoked_at`(P2);已撤销 → done(成功空操作,M-SETUP-REVOKE-IDEMPOTENT);没有该标识 → `conflict{token_unknown}`。撤销不要求审批,已撤销的命名空间上也可执行。
   - 不复活的推理:每次写都由现读的整份记录以条件写推出,登记只追加,撤销只加字段,没有删除与去字段的代码路径;并发的撤销与登记由标签条件排序,后写者基于先写者的结果。
   - 真语料类别(§20.13 第 7 条):登记与增发要求 `storage.cloudflare.approval_id` 指向的那一条审批按 §20.9 匹配(目的地 = 账号推出的端点加 `/<版本桶>`,账号 = 账号标识,类别 ⊇ `egress.allow_categories`)且未过期,否则 `conflict{token_approval}`(首轮检查即报,全新环境同样整次零写,M-SETUP-CF-TOKEN-APPR-FIRST);`expires_at` = min(登记时刻加 90 天, 审批到期)(M-SETUP-CF-TOKEN-APPR、M-SETUP-CF-TOKEN-TTL)。
   - 输出只多一个非密字段 `token_id`。

4. **钥匙串端口**(`setup/secret-store.ts`)。读:`/usr/bin/security find-generic-password -s kw-query-token -a <项目>:<版本桶> -w`,退出码 44 = 不存在,值去掉恰一个末尾换行后须为 64 位小写十六进制。写:`/usr/bin/security -i`,值只在标准输入的一行命令里,argv 不含值(M-SETUP-KEYCHAIN-STDIN);写是否生效以读回为准。子进程经 `ports/process.ts` 的端口(环境只给 HOME,stderr 丢弃,有时限)。

5. **Worker 部署**。绑定 = §20.15 第 7 条六个名字加纯文本 `KW_DEPLOY_SHA256`(打包产物与四个纯文本绑定的摘要;机密绑定的值平台不回读,只核其存在)。只读凭证的值取自 `--read-id-env` / `--read-secret-env` 指名的变量(32 / 64 位小写十六进制),只在需要上传时读;两个旗标只给一个 → `E_CONFIG{flag_half}`。Worker 的打包产物随 6b3-5 交付,此前生产端口给 null,`cloudflare.worker` 一步以 `worker_bundle_missing` 失败(前面各步照常完成)。

6. **用例**。离线:`test/kw-setup/cloudflare.test.ts`(HTTP 层假 cloudflare,含管理接口;从零、重跑零 apply 字节不变、`--check` 零写、各冲突零写、逐个写请求注入中断后续跑、令牌 NO-RESURRECT 四例、轮换、撤销、凭证零命中;fast-check 属性:任意登记 / 轮换 / 撤销 / 时钟前进 / 写中断序列后,已撤销或已过期的值不再被 Worker 的 `authenticate` 判为有效,已有记录只增 `revoked_at`)、`test/kw-setup/cloudflare-tokens.test.ts`(纯判定,与 Worker 解析同口径,另一条纯函数属性)、`test/kw-setup/secret-store.test.ts`、`test/kw-setup/cf-api.test.ts`、`test/gates/setup-cloudflare-deps.test.ts`。真账号:见 6b3-4 汇报的待验项,随后续作业。

6b3-6 加固注记(只增):`cloudflare.worker_logs` 把 `observability` 的分项开关 `logs.enabled` / `traces.enabled` 任一为真也视为开着,分项给了而形状不合即 `api_shape`;建桶的 409 应答须每项错误都带数值码且全部是「已存在」码才算完成;`--revoke` 的标识不是 `tk-` 前缀的短标识时直接 `token_unknown`,不读授权桶记录;两桶 `owner` 在而不属本项目时,令牌一步报归属原因而不是 `not_set_up`。

### 20.22 6b3-5 落细,Worker 生产发送端、部署入口与打包产物(只增;§20.10、§20.15 第 7 条、§20.21 第 5 条原文不改;节号是占位,以合并序重排)

本节取代 §20.15 第 7 条「接线前缺省导出对一切请求回 503」与 §20.21 第 5 条「此前生产端口给 null」的部分。生产开门表(§20.0)不变,cloudflare 仍不在表里。代码在 `worker/fetch-send.ts`、`worker/index.ts`(`createEntry` 与缺省导出)、`src/util/worker-bindings.ts`、`src/setup/worker-bundle.ts`、`src/cli/setup.ts`。

1. **发送端**(`worker/fetch-send.ts`)。经平台 `fetch` 发 `object/s3.ts` 签好的请求。方法只有 GET,带请求体或别的方法零请求即拒;只发往构造时绑定的端点(部署配置的 `KW_OBJECT_ENDPOINT`,与 `URL.origin` 逐字相同),路径与头的文法同生产 https 发送端,`host` 头须等于端点主机且不交给平台;`redirect: 'manual'`;整请求一个时限(缺省 20 秒,到时 `HttpTimeout`);应答体上限 17 MiB;传输失败只抛固定消息。不用平台缓存接口。锚点 M-WK-SEND-GET-ONLY、M-WK-SEND-ORIGIN、M-WK-SEND-HOST、M-WK-SEND-NO-REDIRECT、M-WK-SEND-TIMEOUT、M-WK-SEND-BODY-CAP、M-WK-SEND-NOECHO。
2. **部署入口**。部署环境 → `workerConfigOf` → 两个只读 S3 客户端(同一个发送端)→ Worker。同一个环境对象只装配一次,留在实例里(限速在实例内,§20.10 第 4 步);装配失败不缓存,该请求回 503 固定应答并记一行日志(五个字段,鉴权前两字段为 null),零请求。锚点 M-WK-ENTRY-ONCE、M-WK-ENTRY-CONFIG-FAILCLOSED。
3. **绑定名定稿**。§20.15 第 7 条六个名字加 `KW_DEPLOY_SHA256`,定义在 `src/util/worker-bindings.ts` 一处,`setup cloudflare` 写、Worker 读;Worker 不读部署摘要。Worker 依赖闸的冻结清单为此增 `src/util/worker-bindings.ts` 与 `worker/fetch-send.ts`,包说明符仍只有 `node:crypto`。
4. **打包产物**。`tsconfig.worker.json` 从 `worker/index.ts` 编译(去注释),`pnpm run build:worker` 输出到包目录的 `dist-worker/`,`worker/` 与 `src/` 保持源码的相对布局;**不进 npm 包**(§21.1 的打包白名单不变)。`setup` 从入口 `worker/index.js` 按值导入收集闭包:模块名只许 `worker/` 与 `src/` 之下的小写路径(无空段、无 `.` / `..` 段);缺模块、越出产物根、包说明符不是 `node:crypto`、有动态导入或 `require`、不是 UTF-8、超上限(64 个模块、单模块 1 MiB、合计 3 MiB)→ `cloudflare.worker` 一步 `worker_bundle_invalid`;入口不存在(未构建,或安装形态没有产物)→ `worker_bundle_missing`。模块按名排序,一次运行只读一次,检查与上传用同一份字节,部署摘要因此稳定。兼容日期 `2025-09-01`,开关 `nodejs_compat`,改它们会改部署摘要并重新上传。管理接口端口的模块名文法相应放宽到带目录的路径(锚点 M-SETUP-CF-MODULE-NAME)。锚点 M-SETUP-CF-BUNDLE-CLOSURE、M-SETUP-CF-BUNDLE-NAME、M-SETUP-CF-BUNDLE-PACKAGES、M-SETUP-CF-BUNDLE-DYNAMIC、M-SETUP-CF-BUNDLE-INVALID。
   (冻结后订正:第 4 条的「不进 npm 包」被 §21.13 取代。)
5. **workers.dev 路由**。`setup cloudflare` 的步骤表在 §20.21 第 1 条的十二步之后增第十三步 `cloudflare.workers_dev`(判定资源 = 本 Worker 的 workers.dev 子域开关,经 `GET …/workers/scripts/<名>/subdomain`;开着 → `done`,关着或 Worker 不存在 → `missing`;`apply` = 同路径 `POST {"enabled":true,"previews_enabled":false}`,之后读回须为开)。排在 `cloudflare.worker_logs` 之后,日志开着是首轮冲突,路由不会被打开。自定义路由与自定义域名 `setup` 不管。真账号用例只读回开关。锚点 M-SETUP-CF-WORKERS-DEV。
6. **用例**。离线:`test/worker/fetch-send.test.ts`(含 fast-check 属性:平台 `fetch` 被调用当且仅当请求合规)、`test/worker/worker.entry.test.ts`(WK01–WK13 经部署入口与发送端在 HTTP 层假对象存储上跑一遍;装配失败;属性:两个环境对象交替时限速各自累计)、`test/kw-setup/worker-bundle.test.ts`(真源码现编的闭包 = 冻结清单;各拒绝项;属性:结果是入口的可达集、每个模块至多读一次)、`test/object/real-worker-env.test.ts`。真账号:`test/object-real/worker.test.ts`(开关 `KW_OBJ_REAL_WORKER=1`,见 6b3-5 交付说明)。该用例的现场清理(开场与结束同一套):删 Worker、清空两个专用 Worker 桶(含 `setup` 写在桶根的键)、删探测桶,每项有次数上限,单项失败不挡后面;之后复核,有残留或任一项查不到即判失败并点名。锚点 M-OREAL-WK-CLEANUP-ALL、M-OREAL-WK-CLEANUP-UNKNOWN-FAILS。

6b3-6 加固注记(只增):产物里出现带引号的导入 / 导出名即拒(`worker_bundle_invalid`)。

6b3 开门实测注记(只增;本节第 2、6 条原文不改,复用口径与那条属性以本段为准):部署入口的实例按**解析后配置的全部字段的摘要**复用,不依赖部署环境对象的身份。配置值相同即同一实例、共用一份限速计数;任一字段不同即另一实例。实例数上限 4,超出按最久未用淘汰;装配失败不缓存;摘要只在内存里当键,不进日志与错误。起因:2026-12-28 真账号实测,同一令牌 3 轮各 80 个并发请求全部 200,零固定 429,说明不能假定平台跨请求给同一个环境对象。限速仍只在单个实例内,不是全局配额。用例里「两个环境对象交替时限速各自累计」相应改为两条:配置值相同的两个对象共用计数;配置值不同的各自累计。锚点 M-WK-ENTRY-SAME-CONFIG、M-WK-ENTRY-KEY-FIELDS、M-WK-ENTRY-CACHE-CAP、M-WK-ENTRY-LRU;M-WK-ENTRY-ONCE 保留名称,语义改为「同一份配置值只装配一次」。(本注记与本节第 2 条「留在实例里(限速在实例内,§20.10 第 4 步)」被 §20.24 取代。)

### 20.23 6b3 开门注记:cloudflare 进合成语料开门表(只增;§20.0、§20.12、§20.16 第 1、2 条原文不改;节号是占位,以合并序重排)

本节记录 cloudflare 加入开门表(§20.0)所依据的证据与口径。真语料开门表(§20.13 第 1 条)不在本节,仍为空。

1. **开门表与 X5**。`OPEN_BACKENDS` 为 `local`、`ssh`、`cloudflare`,以单独提交加入。X5 的放行集合是 `config/validate.ts` 的常量 `X5_BACKENDS`,与开门表逐项相等(用例钉住,锚点 M-WIRE-X5);校验依赖里的 `x5Backends` 只供测试装配收窄,生产代码不设(依赖闸钉住,锚点 M-WIRE-X5-SEAM-TEST-ONLY)。三个后端都开门后,「表外后端零请求即拒」的用例改用测试装配的假后端名;「X5 排在 X4 / X2 之前」的优先级用例经收窄的集合构造。
2. **§20.12 cloudflare 列的证据**。第 1 行:`object-fake`、`object-emulated`、`object-real` 一致性套件,真 R2 上原语与 P1–P5 各作业通过。第 2 行:适用的 FM 全绿;其中 FM08(≥ 1000 次随机序列)只在 `object-emulated` 跑,不在真 R2 上跑(真账户按请求计费),真 R2 上的故障面由 P1–P5 与一致性套件的真端点用例覆盖。第 3 行:P1–P5 在真 R2 通过。第 4 行:WK01–WK13 经部署入口离线全绿,真账号上权限矩阵的拒绝项与撤销生效(`test/object-real/worker.test.ts`)。第 5 行:`setup cloudflare` 在真账号上从零走通,并重跑一次零 apply。第 6 行:§20.9 对 cloudflare 的负例在 `test/cli/cloudflare-wiring.test.ts` 的 §20.9 一节(缺记录、编号不唯一、到期边界、adapter、账号逐字、换桶 / 换 origin / 换端口 / 明文 / 多一段路径、export 与模型类用途不顶替、类别;先取编号再判定,换序不变;全部零请求),再核在 `test/cli/cloudflare-gate.test.ts`(上传前与提交发送前审批到期即拒,指针不写)。撤销清除另有真 R2 用例(§20.20 第 9 条)。
3. **开门前的两项真账号核实**(在 `worker.test.ts` 的部署用例里):限速跨请求生效,同一令牌并发超过限额须出现固定 429,阈值用生产常量,不放宽(发送方式与判据被 §20.24 第 10 条取代);Worker 设置应答的 `observability` 形状只记键名与布尔,生产解析在真应答上不报 `api_shape`。两项都通过后开门提交才合入。
4. **开门面**。`build`、`pull`、`status` / `mcp` 的镜像来源核对、`status --remote`、`remote-purge`、真语料构建的提前拒绝,在 cloudflare 配置下的端到端用例在 `test/cli/cloudflare-gate.test.ts`;生产装配不变(§20.20)。

### 20.24 6b3 开门订正:Worker 限速改由平台限速绑定承担(只增;取代 §20.10 第 4 步「§17.5 的容量与速率,实例内,注入时钟」、§20.22 第 2 条「留在实例里(限速在实例内)」与 §20.22 的「6b3 开门实测注记」、§20.23 第 3 条限速一项的发送方式与判据;原文不改,只在原处加指向本节的注记;§17.5 对本机 stdio 服务的速率不变;节号是占位,以合并序重排)

起因:2026-12-28 两次真账号实测(先按环境对象复用实例,再按配置摘要复用实例),同一令牌 3 轮各 80 个并发请求全部 200、零固定 429。平台把请求分给多个实例,实例内计数挡不住并发。2026-12-29 owner 选平台限速绑定。

1. **承担者**。Worker 的限速只由平台的 Workers Rate Limiting 绑定承担,绑定名 `KW_RATE_LIMIT`(`src/util/worker-bindings.ts`,`setup cloudflare` 写、Worker 读)。Worker 代码里没有实例内计数,也没有退回到实例内计数的路径。离线用例用遵守同一端口的替身(`test/worker/rate-double.ts`:每个 key 一个令牌桶,容量 = limit,每秒回填 limit / period,注入时钟);替身只在测试里,不进打包产物。
2. **端口**。`limit({key}) → Promise<{success}>`。每个通过基础鉴权的请求恰调用一次,不传 `delta`。`success === true` 放行;`success === false` 回 §20.15 第 3 条的固定 429(状态码、应答体、`Cache-Control: no-store`、`Vary: Authorization` 都不变);调用抛错、结果不是对象、`success` 不是布尔,都回 503 固定应答,不放行(fail-closed)。
3. **key**。取已验证令牌记录的 `token_id`(§20.21 第 3 条:由令牌摘要再求摘要得到,不是机密,本来就进日志)。key 不含令牌原文、令牌摘要、请求头与 URL。命名空间按部署分开(第 7 条),所以 key 不再带项目名。
4. **次序**。§20.15 第 2 条的次序不变:方法 → 查询串 → `Authorization` 形状 → 读 `tokens` → 基础鉴权 → 限速 → 命名空间记录 → 类别 → 请求体 → 工具。405、400、401 都不调用绑定,不消耗计数。429 与绑定故障的 503 都在读命名空间记录之前返回,零命名空间与版本读取。令牌类别不符(§20.13 第 7 条)在限速之后判,照样消耗一次计数。
5. **取值**。`simple.limit = 30`,`simple.period = 10`(秒),常量 `WORKER_RATE_LIMIT` 只在 `src/util/worker-bindings.ts` 定义一处。理由:limit 沿用原令牌桶容量的数值 30(平台近似计数,不等同于原令牌桶的突发上限,见第 6、12 条);period 取平台允许的两档(10、60)里较短的一档,超限后至多约 10 秒恢复。持续速率由原来的每秒 10 次降为每秒 3 次:一次工具调用是一个请求,单个代理的查询节奏用不到每秒 3 次。改取值须同时改本条的理由;取值变了,`cloudflare.worker` 一步判定为未完成并重新上传(第 7 条)。
6. **语义边界**。平台按机房分别计数,计数是近似的,在后台同步,突发可以越过 limit;窗口只能是 10 秒或 60 秒。本限速**不是**全局配额,也不是精确上限。需要严格的全局上限要改用 Durable Object,不在本块。
7. **部署绑定(`setup cloudflare`)**。`cloudflare.worker` 一步上传的元数据在绑定里增一条 `{type:'ratelimit', name:'KW_RATE_LIMIT', namespace_id, simple:{limit, period}}`。类型名与字段名的依据:平台文档没有写上传接口里的绑定形状,本条按官方命令行工具 wrangler 4.177.0 的两处源码核对:上传表单把 `ratelimits` 配置映射成上面这条绑定;从已部署 Worker 的设置生成配置时,按 `type === 'ratelimit'` 读 `namespace_id` 与 `simple.limit` / `simple.period`。真账号上 setup 的「重跑零 apply」一项同时核对设置读回的形状。
   - `namespace_id` 的取值规则:取 sha256(`kw-rate-namespace:` 加 Worker 名)的前 4 字节,按大端读成无符号整数 u,`namespace_id` = 十进制串 `100000000 + (u mod 900000000)`。结果是 9 位、首位非 0 的正整数串,只由 Worker 名决定;Worker 名在账户内唯一,所以同一账户里的不同 kw 部署各用各的命名空间,重跑得到同一个值。两个不同 Worker 名撞号的概率约为 n² / 1.8×10⁹(n 是账户里 kw Worker 的个数)。setup 不扫描账户里别的 Worker 的命名空间;账户里另有手写的 9 位命名空间号时,有撞号的可能,SETUP 文档写明。
   - check 判据:绑定集合恰为本命令上传的那一组(纯文本 5 个;其余 3 个:两个机密、一个限速),且限速绑定的类型、`namespace_id`、`limit`、`period` 与本节逐项相等,才判 `done`;任一项不等判 `missing`,重新上传。设置读回里限速绑定的 `namespace_id` 不是字符串,或 `simple` 不是对象、`simple.limit` / `simple.period` 不是数,判 `api_shape`。管理接口端口在上传前核这一条的形状:`namespace_id` 是 1 到 18 位、首位非 0 的十进制串,`limit` 是正整数,`period` 是 10 或 60,否则 `E_INTERNAL{cf_api_upload}`,零请求。部署摘要(§20.21 第 5 条)的口径不变,不含这一条。
8. **Worker 侧配置校验**。部署环境缺 `KW_RATE_LIMIT` → `E_CONFIG_HALF`;有而不是对象,或其 `limit` 不是函数 → `E_CONFIG`;错误只带键名。部署入口对该请求回 503 固定应答,记一行日志(五个字段,鉴权前两字段为 null),零请求。绑定对象不进任何摘要、日志与错误。
9. **实例复用撤回**。计数不在实例里之后,部署入口每个请求都用当次的部署环境装配:解析配置、核限速绑定、建两个只读客户端,不复用别的请求装配的实例。§20.22 开门实测注记里的按配置摘要复用、实例数上限 4、最久未用淘汰一并撤回。理由:计数在平台之后,缓存实例没有任何可观察的语义;留着它,一个请求可能用上另一个请求的环境里的绑定对象。锚点 M-WK-ENTRY-SAME-CONFIG、M-WK-ENTRY-KEY-FIELDS、M-WK-ENTRY-CACHE-CAP、M-WK-ENTRY-LRU、M-WK-ENTRY-ONCE 退役;对应用例改为「每个请求按当次环境的配置与绑定」。
10. **真账号判据**(取代 §20.23 第 3 条限速一项的发送方式与判据;「阈值用生产常量、必须出现固定 429」不变)。同一令牌对已部署的 Worker 在一个窗口内持续超额:每批 `RATE_PROBE.batch` 个并发 `ping`,批与批之间顺序发,至多 `RATE_PROBE.batches` 批;总数不少于 10 × limit,每批少于 limit,让平台的后台同步有时间生效。累计结果须有固定 429(体为固定字节、`cache-control` 恰为 `no-store`)、有 200,且没有别的应答(别的状态码、体或头不对的 429、传输失败);见到固定 429 即停。所有批发完仍没有固定 429 判失败。之后有上限地轮询到 200(窗口过去)。不要求 429 恰好出现在第 limit + 1 个请求之后:平台按机房近似计数,突发会越过上限。真账号上不核 `Vary`:它与 `no-store` 出自同一个统一出口,离线用例逐个应答核对;平台转发时可能往 `Vary` 里追加值,核它会把平台行为误判成限速失败。设置读回里限速绑定的类型、`limit`、`period` 与本节相等,`namespace_id` 等于第 7 条推出的值(只断言相等,不记录号码)。
11. **用例与锚点**。离线:`test/worker/rate.test.ts`(绑定拒绝 → 固定 429;绑定抛错、结果形状不对 → 503;两者零命名空间读取;key 等于 `token_id`、不含令牌与令牌摘要;鉴权失败不调用绑定;绑定缺失与形状不合的配置错误)、`test/worker/worker.entry.test.ts`(缺绑定与绑定形状不合 → 503 固定应答、零请求;同一配置值的两个环境对象各带自己的绑定时各用各的)、`test/kw-setup/cf-api.test.ts`(上传元数据里的限速绑定逐字段;设置读回的形状;上传前的形状核对)、`test/kw-setup/cloudflare.test.ts`(从零上传带限速绑定且字段正确、重跑零 apply;限速绑定缺失或任一字段被改 → 重新上传;命名空间号由 Worker 名确定)、`test/object/real-worker-env.test.ts`(探测的发送量)。锚点 M-WK-RATE(保留名称,改指绑定的结论)、M-WK-RATE-KEY、M-WK-RATE-OUTCOME、M-WK-RATE-FAILCLOSED、M-WK-RATE-BINDING、M-SETUP-CF-RATE-BINDING、M-SETUP-CF-RATE-FRESH、M-SETUP-CF-RATE-NAMESPACE、M-SETUP-CF-SETTINGS-RATE、M-SETUP-CF-UPLOAD-RATE、M-SETUP-CF-UPLOAD-RATE-TYPES、M-OREAL-WK-RATE-VOLUME。
12. **连接口径(2026-12-29 实测后订正,owner 定「接受并写明，先开门」)**。真账号实测:同一条 HTTP/2 连接上每批 20 个并发、共 40 次里有 8 次固定 429,约 2.6 秒后恢复 200;每个请求新建连接时,同一出口 9 秒内 120 次全部放行,请求分散在两个机房与多个实例。口径:平台按机房近似计数,配置为每令牌每 10 秒 30 次;复用连接的实测触发了限速,多连接的实测可以绕过。本限速是防误用的近似保护,**不是**硬上限;令牌泄露的处置以撤销该查询令牌(`setup cloudflare --revoke`)为准。第 10 条的发送方式据此订正:超额批与恢复轮询走同一条 HTTP/2 连接(判据不变:须见到固定 429 且恢复 200);另在恢复检查与其后「撤销前仍可用」那一次请求之后、撤销之前,跑 `RATE_MULTI_BATCHES` 批每请求新建连接的多连接观测,只打 `WK-RATE-MULTI` 日志(放行数、429 数、机房),不作判据。放在之后的理由:放在之前会先消耗同一令牌的计数,同连接判据就不能归因于同连接自身的负载;它消耗的计数也不影响撤销核对(撤销后的请求在鉴权一步被拒,不到限速)。需要硬上限时另立一块,改用按令牌串行的计数(Durable Object)。

## 21. KW7 块契约:团队分发(只增不改;节号是占位,以合并序重排)

本节只新增,不改 §0–§20 的任何原文;需要订正的既有条文只在原处加「冻结后订正」注记并指向本节。拆块、依赖与验证计划见 `KW7-PLAN.md`(块表放在那里而不是本节末尾:本节是规范,块表会随块推进改状态)。本节每条「必须」都配一条负向用例与一个锚点名 `M-DIST-*`;锚点由对应实现块落进代码与测试,本节只定名字、判定与负例,实现块不得改名或合并锚点(要改先订正本节)。

### 21.0 范围、已定事项与不做

**已定事项**(2026-12-23;负责人拍板四项,其余由主会话按缺省的严格取值定):

| 编号 | 事项 | 结论 |
| --- | --- | --- |
| Q1 | 发布渠道 | 公开 npm,包名 `@chovizzz/kw` |
| Q2 | 主包重新冻结时 kw 怎么办 | kw 不读主包 `RELEASE_FREEZE`,只保证不改主包五处冻结机制(§21.3);与 DESIGN「不受主包 RELEASE_FREEZE 影响」一致 |
| Q3 | 团队网关与限额 | 不提供团队网关;成员自备端点与额度(§21.7),kw 不新增团队限额 |
| Q4 | 技能分发 | 上架 skills-hub(§21.8);上架动作在执行前先在状态页落「将要」 |
| Q5 | 发布凭据 | 复用主包现有的发布环境 `npm-publish` 与 `NPM_TOKEN`(§21.2) |
| Q6 | 干净机器走通做到多真 | 全自动:合成语料 + 回环录放桩网关 + 容器内 ssh 存放主机(§21.9);真网关走通涉及花费,另行请示 |
| Q7 | 成员可用的语料范围 | 不扩大:合成语料与 §19 已接纳的公开语料;私有语料另起块 |
| Q8 | 放行次数 | 两次:第一次 = local / ssh + 发布流程 + 成员自备端点说明 + skills-hub;第二次 = cloudflare(等 6b3) |
| M1 | `test/isolation/main-package.test.ts` 第 2 例 | 改为更严的精确断言(§21.10),与 `package.json` 的改动同一提交;不放宽 |

- 做:可安装的发布包形态、入口版本闸、`kw --version` 与版本对应表、安装形态下的 `ToolRepoRoot`、kw 自己的发布工作流、成员自备端点的审批与留存确认说明、skills-hub 上架材料、干净机器走通。
- 不做:扩大真语料范围(§19.1 不变);跨机器或跨成员的额度汇总;团队共用凭据;版本回收(npm 已发版本只能弃用,§21.2 第 8 条);`kw init` 的交互式逐项提问(§12.1 所称「第 7 块」不在 KW7 做,见该处注记);kw 自带的技能安装命令;cloudflare 安装路径(第二次放行)。
- **全局失败行为**:KW7 不新增任何能放宽既有闸的开关、环境变量或配置键;新增检查读不到输入、输入不合形状、只给一半,一律按拒绝处理;发布链路任何一步红,零 `npm publish`。

### 21.1 发布物

**1. `packages/kw/package.json` 的发布面字段**(逐字;7a 落地,§21.10 的隔离测试逐字断言,多一个键、少一个键、顺序以外的任何差异都判红):

```json
{
  "name": "@chovizzz/kw",
  "bin": { "kw": "bin/kw.mjs" },
  "files": [
    "bin/kw.mjs",
    "dist/",
    "examples/synthetic/",
    "skill/",
    "docs/INSTALL.md",
    "docs/SETUP-gateway.md",
    "docs/SETUP-ssh.md",
    "README.md",
    "LICENSE"
  ],
  "engines": { "node": ">=22" },
  "publishConfig": { "access": "public", "registry": "https://registry.npmjs.org/" },
  "repository": {
    "type": "git",
    "url": "git+https://github.com/chovizzz/agent-kit.git",
    "directory": "packages/kw"
  },
  "bundleDependencies": ["yaml"]
}
```

- `private` 键**不存在**(不是 `false`,是没有这个键)。
- `dependencies` 恰为 `{"yaml": "<精确版本>"}`(当前 `2.9.1`,不带范围符);生产依赖只此一个,新增生产依赖属契约订正。
- `scripts` 里不得有安装期生命周期脚本:`preinstall`、`install`、`postinstall`、`prepare`、`prepack`、`postpack`、`prepublish`、`prepublishOnly`、`publish`、`postpublish` 一律不得出现(安装者的机器上不跑 kw 的任何脚本;发布侧的检查全部在工作流里显式执行,不靠生命周期)。
- `repository` 是 npm 来源证明(provenance)核对来源仓库所需;`directory` 指向本包。
- `version` 在首发前保持 `0.0.0`,与 `src/util/versions.ts` 的 `TOOL_VERSION` 逐字相等(既有测试已钉);发版时两处同一提交改。
- 负例:加回 `private: true`;`bin` 指向 `dist/cli/bin.js`(绕过版本闸);`files` 多一项 `docs/` 或少一项 `examples/synthetic/`;`publishConfig.access` 改 `restricted`;`dependencies.yaml` 写成 `^2.9.1`;加一个 `postinstall`。锚点 **M-DIST-PKG-FIELDS**、**M-DIST-NO-LIFECYCLE**。

**2. 包内文件白名单**(按 `npm pack` 产出的 tgz 判,不按 `files` 字段判;7a 的打包门禁 `packages/kw/scripts/pack-check.mjs` 执行,7c 的工作流对待发 tgz 再跑一次)。tgz 内条目(去掉 `package/` 前缀)的集合必须**恰好**等于下列集合之并,多一个、少一个都拒:

| 来源 | 允许的条目 |
| --- | --- |
| 清单 | `package.json`、`README.md`、`LICENSE` |
| 入口 | `bin/kw.mjs`(只此一个文件;tar 头里的 mode 恰为 `0755`) |
| 构建产物 | `dist/` 下的 `*.js`,且集合 = `src/` 下 `*.ts`(去掉 `*.d.ts`)按 `tsconfig.build.json` 一一映射的集合;不得有 `.map`、`.d.ts`、`.ts`、`.tsbuildinfo` |
| 合成夹具 | `examples/synthetic/` 下的文件,集合 = tag 提交上 `git ls-files packages/kw/examples/synthetic` 的集合(含 `.kw-fixture` 这类点开头的标记文件;`examples/synthetic-b/` 与 `examples/README.md` 不进包) |
| 技能 | `skill/` 下的文件,集合 = tag 提交上 `git ls-files packages/kw/skill` 的集合 |
| 用户文档 | `docs/INSTALL.md`、`docs/SETUP-gateway.md`、`docs/SETUP-ssh.md` |
| 内置依赖 | `node_modules/yaml/` 下的文件;`node_modules/yaml/package.json` 的 `version` 等于 `dependencies.yaml`;`node_modules/` 下没有别的包 |

- 每个条目必须是常规文件(tar 类型 `0` 或 `\0`);符号链接、硬链接、目录以外的特殊条目、带 setuid / setgid 位的条目一律拒。
- 明确不进包(上表已排除,此处列出便于审查):`test/`、`src/`、`worker/`、`ops/`、`scripts/`、`docs/CONTRACT.md`、`docs/DESIGN.md`、`docs/ROADMAP.md`、`docs/REVIEW-*.md`、`docs/KW*-PLAN.md`、`.sshd-work-*`、任何 `.env*`、任何 `kw.yaml`。
- (冻结后订正:第 1 条的 `files` 与本条的白名单表各增两项,见 §21.13。)
- `files` 里列了而仓库里不存在的文件(npm 会静默跳过)按「少一个」拒:7a 须同时新增 `packages/kw/README.md`、`packages/kw/LICENSE`(与仓库根同一份 MIT 文本)与 `docs/INSTALL.md`(7a 只写标题、§21.6 的「版本对应」一节与「其余待 7b」一句,7b 写正文)。
- `bundleDependencies` 在 pnpm 工作区里依赖目录是符号链接,`npm pack` 能否打进实体文件未核(拿不准)。不行时 7a 在包目录的临时副本里用 `npm install --omit=dev --no-package-lock --ignore-scripts` 装出实体依赖再打包;无论用哪种做法,门禁只认 tgz 里的实体文件与版本。
- 负例(各一例,全部判拒且不产出「通过」记录):往打包目录塞 `test/x.ts`;`dist/` 里多一个 `.map`;`examples/synthetic/` 缺 `.kw-fixture`;放一个指向包外的符号链接;放一个 `.env`;`node_modules/` 里多一个包;`bin/kw.mjs` 的 mode 为 `0644`。锚点 **M-DIST-PACK-WHITELIST**、**M-DIST-PACK-ENTRY-KIND**、**M-DIST-PACK-BUNDLED**。

**3. 包内不含私有信息**。门禁对 tgz 解包后的全部文本条目做公开仓库同款扫描(私有路径前缀、邮箱形状、内部主机名形状、凭据形状、长的字母数字混排串);扫描规则读不到或执行出错 → 拒(不当作零命中)。负例:植入一个合成私有路径前缀、一个合成凭据形状串,各判红;删掉规则文件 → 判红。锚点 **M-DIST-PACK-SCAN**。

注记(7c,只增):7a 的扫描规则对恰为 40 位或 64 位的小写十六进制串整串豁免(提交号与 sha256 摘要的形状)。同形状的令牌(例如某些服务签发的 40 位十六进制令牌)因此不会被这条规则拦下,是已知残余;防线是令牌不进仓库与构建产物,门禁不替代这一点。要收紧须先订正本条再改规则文件。

**4. 检查过的 tgz 就是被发布的 tgz**。打包后先算 sha256;门禁核对该摘要;发布前对同一路径的字节再复核一次;摘要变量为空或未设置同样拒。tgz 内 `package.json` 的 `name` 必须恰为 `@chovizzz/kw`、`version` 必须等于 tag 版本(第 21.2 节第 3 条),否则拒——同一把发布凭据可发两个包(Q5),这一条保证 kw 工作流发不出主包。负例:门禁后替换 tgz;tgz 的 `name` 为 `@chovizzz/agent-kit`;摘要变量为空。锚点 **M-DIST-TGZ-DIGEST**、**M-DIST-PUBLISH-NAME**。

### 21.2 tag 命名空间与 kw 发布工作流

1. **tag 互斥**。kw 只认 `kw-v<semver>`,完整文法 `^kw-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.(0|[1-9][0-9]*))?$`;kw 工作流的触发模式恰为 `kw-v*`;主包 `release.yml` 的触发模式 `v*` 原样不动。GitHub 的 tag 过滤从头匹配,`v*` 不命中 `kw-v…`,`kw-v*` 不命中 `v…`。kw 的版本 tag 永远不以 `v` 开头。负例(结构测试解析两份工作流 yaml,对样本集各自求命中集合并断言不相交,且每个样本恰好落在预期一侧或两侧都不中):`v0.5.0`、`v0.1.0-rc.1`、`kw-v0.1.0`、`kw-v0.1.0-rc.0`、`kwv0.1.0`、`kw-0.1.0`、`kw-v0.1`、`kw-v01.0.0`、`kw-v0.1.0-beta.1`、`v-kw0.1.0`。锚点 **M-DIST-TAG-NAMESPACE**。
2. **tag 形状在工作流第一步核**:不合上面文法(命中 `kw-v*` 但形状不对,如 `kw-v0.1`)→ 第一步失败,后续步骤不跑,零 `npm publish`。锚点 **M-DIST-TAG-SHAPE**。
3. **发布前置**(任一不成立 → job 失败,零 `npm publish`):① tag 指向的提交是 `origin/main` 的祖先;② tag 去掉 `kw-v` 后与 `packages/kw/package.json` 的 `version` 逐字相等,且与 `TOOL_VERSION` 相等;③ kw 的类型检查、构建、`pnpm --filter @chovizzz/kw` 的三组测试(缺省、`test:object-emulated`、`test:ssh-conformance`,与 `ci.yml` 里 kw 的三个 job 同一组命令)、对 kw 文件的 lint 与格式检查全绿;④ §21.1 第 2–4 条的打包门禁通过。负例:tag 不在 main 上;tag 版本与 `package.json` 不符;`TOOL_VERSION` 漏改。锚点 **M-DIST-TAG-ON-MAIN**、**M-DIST-TAG-VERSION-MATCH**。
4. **工作流独立**。kw 的发布工作流是新文件 `.github/workflows/kw-release.yml`,必须满足(结构测试逐条断言):不被任何其他工作流以 `workflow_call` / `workflow_run` 引用,也不引用别的工作流;不出现 `needs` 指向别的工作流的 job;`concurrency.group` 以 `kw-release-` 开头(与主包的 `release-` 组不重名),`cancel-in-progress: false`;工作流级权限只有 `contents: read`,`id-token: write` 只授给发布 job;没有 `pull_request_target`;全部 action 按提交 SHA 钉版;`NODE_AUTH_TOKEN` 只出现在发布那一步;`npm publish` 恰出现一次,在最后一步,参数只用门禁检查过的 tgz 路径,带 `--provenance --access public --ignore-scripts` 与 `--tag`(预发布版本只进 `rc`,其余进 `latest`,与主包同规则);工作流不写仓库、不打 tag、不推分支、不改 dist-tag。kw 发布失败只让 kw 这次运行红,主包的发布、dist-tag 与 CI 作业不读它的结果。负例:往 kw 工作流加一个 `needs` 指向主包 job;`NODE_AUTH_TOKEN` 挪到工作流级 `env`;多一条 `npm publish`;action 改用标签钉版;`concurrency.group` 写成 `release-${{ github.ref }}`。锚点 **M-DIST-WORKFLOW-ISOLATED**、**M-DIST-TOKEN-SCOPE**。
5. **环境与凭据**(Q5)。发布 job 声明 `environment: npm-publish`,读 `secrets.NPM_TOKEN`;不新增 secret,不新增环境。前提由负责人在仓库与 npm 设置里确认:该环境若配了「只允许某些 tag」的部署规则,须加上 `kw-v*`(否则 kw 发布被环境拒,这是失败关闭,主包不受影响);`NPM_TOKEN` 须对 `@chovizzz` 范围有发布权且能发新包(细粒度令牌若只授权了已存在的包,首发会被 registry 拒,拿不准,首发前核)。残余:同一把凭据可发两个包,kw 工作流出错能波及主包发布权;§21.1 第 4 条的包名核对只防「kw 工作流发出主包」,不防凭据外泄。
6. **dist-tag**。主包的 `dist-tag.yml` 把包名写死为 `@chovizzz/agent-kit`,kw 不改它;kw 的 rc 晋升 `latest` 走新文件 `.github/workflows/kw-dist-tag.yml`(仅 `workflow_dispatch`,包名写死 `@chovizzz/kw`,输入校验与主包同形,同一环境)。负例:输入包名参数化;版本或标签输入不合形状。锚点 **M-DIST-DISTTAG-PINNED**。
7. **人与代理的边界**。打 tag、批准环境部署、执行发布由负责人做;代理不打 tag、不执行 `npm publish`、不改 dist-tag(沿用主包 `docs/npm-first-publish.md` 的规矩)。首发先发 `0.1.0-rc.0`(进 `rc`),§21.9 的 C4 通过后再发 `0.1.0`。
8. **回滚**。npm 不能覆盖已发版本;发错只能 `npm deprecate` 该版本并发新补丁,不用 `npm unpublish`。发布步骤报红时先 `npm view @chovizzz/kw@<版本>` 核 registry 状态,再决定是否重跑,不盲目重跑。

### 21.3 不改主包发布面与五处冻结机制

**主包五处冻结机制**(KW7 任何分支都不得改动;Q2 a:kw 不读、不依赖它们):

| # | 位置 | 作用 |
| --- | --- | --- |
| 1 | `scripts/check-publish.mjs`(`PUBLISH_FROZEN`,含 `--freeze-only`)及其引用的 `scripts/lib/freeze-gate.mjs` | 发布前置的第一道冻结检查 |
| 2 | `.github/workflows/release.yml` 的 `Release freeze must be lifted` 步骤 | CI 里独立的第二道冻结检查 |
| 3 | 仓库根 `package.json` 的 `scripts.prepublishOnly` | 本机 `npm publish` 时的冻结检查 |
| 4 | `.github/workflows/ci.yml` 的 `Release freeze keeps version at 0.1.0` 步骤与 `scripts/check-freeze-version.mjs` | 冻结期版本锁 |
| 5 | `test/build/publish-freeze.test.ts` | 冻结机制的测试 |

**主包发布面**(同样不改):仓库根 `package.json` 整个文件、`.github/workflows/release.yml` 整个文件、`.github/workflows/dist-tag.yml`、`scripts/check-publish.mjs`、`scripts/check-release-tgz.mjs`、`scripts/tgz-digest.mjs`、`scripts/release-tag.mjs`、`scripts/lib/` 全部、`test/build/release-*.test.ts`、仓库根的 `RELEASE_FREEZE`(存在与否都不由 KW7 改)。`ci.yml` 只允许**新增** kw 的 job 或步骤,上表第 4 行那一步逐字节不变。

判定分两层(不用主包文件摘要表钉:主包每次发版都改版本号,摘要表会让 kw 的测试随主包发版变红,是错误耦合):

- **常驻静态扫描**(kw 测试的一部分):`kw-release.yml`、`kw-dist-tag.yml` 与 `packages/kw/scripts/` 下的文件不引用上列任何路径,不出现 `RELEASE_FREEZE` 字样,不 import 仓库根 `scripts/`(kw 的门禁脚本独立实现,不复用根 `scripts/lib/`,主包改脚本时不连带 kw)。负例:在 kw 工作流里加一步写根 `package.json`;kw 门禁脚本 import 根 `scripts/lib/tgz-digest.mjs`;kw 工作流读 `RELEASE_FREEZE`。锚点 **M-DIST-MAIN-UNTOUCHED**。
- **分支交集为空**(每个 KW7 分支的验证作业加一步):`git diff --name-only <基线>...HEAD` 与上列路径集合的交集为空;`ci.yml` 有改动时,第 4 行那一步的文本块与基线逐字节相等。负例:分支上改 `release.yml` 一个字符;改 `ci.yml` 冻结步骤的注释。锚点 **M-DIST-MAIN-DIFF-EMPTY**。
- **重新冻结时的确定行为**:仓库根存在 `RELEASE_FREEZE` 时,kw 的打包门禁与发布前置的结果与不存在时逐字相同(退出码与输出)。主包冻结期间 kw 照样能发;若冻结是仓库层面的原因(如供应链事件)要连 kw 一起停,由负责人不打 `kw-v*` tag 或在仓库设置里停用 kw 工作流,不靠代码。负例:在临时仓库副本根放一个 `RELEASE_FREEZE`,kw 门禁结果须与不放时相同(若实现偷读该文件则判红)。锚点 **M-DIST-FREEZE-INDEPENDENT**。

### 21.4 安装形态下的 `ToolRepoRoot`(订正 §1.3 规则 2)

§1.3 规则 2 的「npm 安装时不存在则为包目录自身」没覆盖「包装在使用者自己的 git 仓库的 `node_modules` 里」:按原规则向上找 `.git` 会把使用者整个仓库当成工具仓库树,`leak-scan` 的 `tool_worktree` 通道会去扫使用者的仓库。订正为:

1. 取包目录(`dist/cli/` 往上两级)的 `realpath`。其路径组件中**任一**组件恰为 `node_modules` → 安装形态,`ToolRepoRoot = 该 realpath`,不再向上找 `.git`。
2. 否则(仓库检出形态,包目录在 `packages/kw`)→ 规则 2 原样:向上找第一个含 `.git` 的目录,找不到为包目录自身。
3. 判定只经一个纯函数(输入:包目录路径与 `lstat` / `realpath` 端口;输出:`{form: 'installed' | 'checkout', root}`),`src/cli/bin.ts` 只调它。`realpath` 失败 → 启动失败,不退回「包目录自身」。
4. 结果:安装形态下 `kw init --fixture` 指向的 `examples/synthetic/` 在 `ToolRepoRoot` 内,X1 夹具资格照常成立;输出目标仍受规则 2(不得落在包目录内)与规则 3(`allow_inside_git=false` 时不得落在任何 git 工作树内)约束,装在使用者仓库里不会因此放宽输出位置。
5. 残余:有人把仓库检出放在名为 `node_modules` 的目录下,会被判为安装形态,`ToolRepoRoot` 缩到包目录;输出仍受规则 3 约束。写进 INSTALL。

负例:把包放进「外层有 `.git` 的目录/`node_modules/@chovizzz/kw`」,断言 `ToolRepoRoot` 等于包目录、`leak-scan` 的 `tool_worktree` 根等于包目录、使用者仓库里的文件一个都不被打开;经符号链接指向 `node_modules` 内的包目录,按 realpath 判;`realpath` 抛错 → 启动失败;检出形态的既有用例一字不改仍绿。锚点 **M-DIST-TOOLROOT-INSTALLED**。

### 21.5 入口 Node 版本闸

1. 发布包的入口是 `bin/kw.mjs`(包内唯一的 `bin`)。它不得有任何静态 `import`;先读 `process.versions.node`,取主版本号,主版本 `< 22` 或解析不出数字 → 向 stderr 写**恰好一行** `E_NODE_UNSUPPORTED: kw requires Node.js >= 22` 加换行,以退出码 3 结束;通过后才动态 `import('../dist/cli/bin.js')`。
2. 版本闸不看 argv(`kw --version` 在旧 Node 上同样退出码 3)、不读环境变量、不读配置、不写任何文件、不联网。
3. 入口文件只用 Node 16 也能解析的语法(不用顶层 `await`),旧 Node 不会在闸之前因语法错误崩溃。
4. 闸的下限与 `engines.node` 是同一个数:测试从 `package.json` 解析 `engines.node` 的下限,与入口里的常量逐字相等。
5. `E_NODE_UNSUPPORTED` 只增进退出码表(退出码 3);它不经 `KwError`(业务模块还没加载)。
6. ssh 存放主机上的 `kw` 也经同一入口(`kw remote-store --stdio`);远端 Node 过旧时远端以退出码 3 结束、握手前断开。客户端此时报哪个码(`E_BACKEND_PROTO` 或 `E_BACKEND_IO`)未核,拿不准;7a 用一例钉住实际取值并写进 INSTALL,不为此新增码。

负例:Node 20 下跑 `kw --version` 与 `kw init --name demo --fixture`,断言退出码 3、stderr 恰为上面那一行、`HOME` 与当前目录零新增文件(§21.9 C3);入口里加一条静态 `import` → 静态测试判红;把闸的常量改 20 而 `engines` 仍 `>=22` → 判红。锚点 **M-DIST-NODE-GUARD**、**M-DIST-NODE-GUARD-FIRST**、**M-DIST-NODE-ENGINES-SYNC**。

### 21.6 `kw --version` 与版本对应表

1. **命令**。argv 恰为 `--version`,或恰为 `--version` 与 `--json` 两项(任意顺序)时输出版本;`--version` 与任何其他参数同时出现 → `E_CONFIG{path:'argv'}`,退出码 2。不读配置、不读 `KW_CONFIG`、不写文件、不联网,退出码 0。
   - 人读输出恰一行:`kw <version> (proto <P>, kw_contract <C>)`。
   - `--json` 输出规范 JSON(§0)一行:`{"config_version":<V>,"kw":"<version>","kw_contract":<C>,"kw_contract_read":[…],"proto":<P>}`。
   - 取值的唯一来源:`version` = `TOOL_VERSION`,`proto` = `src/remote/protocol.ts` 的 `PROTO`,`kw_contract` = `src/util/versions.ts` 的 `CONTRACT_VERSION`,`kw_contract_read` = `READ_CONTRACT_VERSIONS`,`config_version` = `CONFIG_VERSION`。`src/index.ts` 里的 `KW_CONTRACT` 是早期冒烟常量,**不是** `kw_contract` 的来源,不得引用。
   - 负例:`kw --version build`;`kw build --version`;`--version` 输出的 `proto` 写死为字面量而不引用常量(改 `PROTO` 后输出不变 → 判红)。锚点 **M-DIST-VERSION-OUTPUT**。
2. **对应表**。代码里一张常量表(7a 新增 `src/util/compat.ts`),每行 `{version, proto, kw_contract, kw_contract_read, config_version}`;`docs/INSTALL.md` 的「版本对应」一节是同一张表的人读形态。测试断言:表的最后一行逐字段等于当前常量;INSTALL 里的表与代码表逐行相等;已有的行只增不改(O)。负例:只改 `PROTO` 不加行;INSTALL 少一行;改动一条旧行。锚点 **M-DIST-COMPAT-TABLE**。
3. **初始行**(本节写成时的基线取值,7a 按合入时的常量填,不以本行为准):`0.0.0`(未发布)→ `proto 1`、`kw_contract 3`、读 `[1,2,3]`、`config_version 2`。6r2 把 `PROTO` 升到 2;7a 若先于 6r2 合入,6r2 合并时 M-DIST-COMPAT-TABLE 会判红,须同步加行。
4. **升号规则**。`proto`、`CONTRACT_VERSION`、`CONFIG_VERSION` 任一变化 → 0.x 期升次版本号(1.0 之后升主版本号);其余变化升修订号。`READ_CONTRACT_VERSIONS` 只增。
5. **兼容判定**(沿用既有行为,不新增):ssh 两端按 `hello.proto` 逐字相等判兼容,不等 → `E_BACKEND_PROTO`(`setup ssh` 报 `remote_kw`);读版本内容按 §16.16 的读侧集合判。INSTALL 写明:`proto` 或 `kw_contract` 升级时,全体成员与存放主机先一起升级,再构建。

### 21.7 成员自备端点:审批与留存确认(Q3)

1. **不提供团队网关,不新增团队限额**。KW7 不新增任何 `kw.yaml` 键;`model.budget` 三层与并发仍是单机护栏,账本是本机项目级文件、不跨机器;团队总额与按人额度不在 kw 之内(既有残余)。负例:配置里写 `model.team_budget` 或任何未登记键 → 既有未知键规则拒,退出码 2;测试钉住 KW7 前后 `kw.yaml` 的键集合相等。锚点 **M-DIST-NO-TEAM-QUOTA**。
2. **端点只来自成员自己的环境变量**。`model.endpoint_env` / `model.api_key_env` 只写变量名(§0、§16.2);`model.account` 填成员自己在其端点上的非密账号标识。kw 不内置任何端点,团队之间不共享凭据。
3. **审批**(沿用 §1.5、§16.1 X1 订正、§16.2 与 §20.9,不新增字段):每位成员为自己的每个端点写自己的审批记录;`gateway` 适配器下即使是合成语料也要显式覆盖 `extract / verify / curate`;`endpoint` 按 `normalizeEndpoint` 逐字匹配(同 origin 换路径须重新审批);`account` 等于 `model.account`;`expires_at` 距今 ≤ 366 天;存放到 ssh 另要 `purpose: storage` 的记录(§20.9)。一位成员的审批不对另一位成员的端点生效(端点或账号不同,§1.5 判定自然不匹配)。
4. **留存确认**。`approved_by` 是**确认过该端点数据留存条款的人**,`approved_on` 是确认日期;成员自备端点时由成员本人或负责人填,INSTALL 写明「审批只是记录,不证明供应商留存行为」(§1.5 原句)。真语料仍只在 §19 范围内,§19.3 的端点事实四项照旧 `unconfirmed`,不因换成成员自己的端点而变。
5. **模板**。7e 新增 `examples/kw.member.example.yaml`:端点与凭据只有变量名;审批里的端点只用 `example.invalid` 下的名字;`approved_by` / `account` 为 `TODO` 占位,**故意无法通过校验**,直到填写(与 `kw init` 非 fixture 骨架同口径)。负例:模板原样跑配置校验 → 拒;模板里出现非 `example.invalid` 的主机名或凭据形状 → 公开扫描判红。锚点 **M-DIST-MEMBER-TEMPLATE**。
6. 走通里「接入自己的端点」一步只跑 `kw setup gateway --check`(连回环录放桩,零语料字节);真网关走通另行请示(Q6)。

### 21.8 skills-hub 上架材料(Q4)

1. **材料范围**(恰为下列各项):技能名 `kw`;`skill/kw/SKILL.md` 的字节,取自**已发布 tgz** 里的 `package/skill/kw/SKILL.md`;对应的包版本与 tgz 摘要;来源(npm 包名加版本、该版本 tag 对应的仓库提交短号);许可证 `MIT`;前置说明(Node ≥ 22,`npm i -g @chovizzz/kw@<版本>`,注册本机 MCP 的命令,链接 INSTALL 的对应节)。登记格式以 skills-hub 自己的要求为准,7h 开工时核,格式要求超出上述范围的项先停下请示。
2. **不进材料**:CONTRACT 与其他内部文档、任何端点、账号、审批记录、`kw.yaml` 实例、验证作业日志、机器名。
3. **同源**:材料里的 `SKILL.md` 与该版本 tgz 里的逐字节相等(比摘要);材料对应的版本必须已在 npm 上存在。负例:材料里的 `SKILL.md` 改一个字;材料指向未发布的版本。锚点 **M-DIST-HUB-SKILL-DIGEST**。
4. **公开扫描**:材料全文过 §21.1 第 3 条同一套扫描,零命中。负例:植入合成私有路径。锚点 **M-DIST-HUB-SCAN**。
5. **共管目录**:`~/.claude/skills` 由多方共管(主包同步遇 skills-hub 同名条目拒绝,`SYNC_TARGET_FOREIGN`)。上架前核:主包与 skills-hub 现有条目里没有名为 `kw` 的技能;有则停下请示,不覆盖。
6. **动作边界**:上架在首版发布(7i)之后;执行前先在状态页落「将要」;升级技能时随包版本一起更新登记,登记版本与包版本不一致的窗口写进 INSTALL。

6b. **登记格式与 owner 决定(2026-12-24)**。namespace `agent-kit`,所有者为 GitHub 个人账号 `chovizzz`(`PROMOTION.json` 只写 `claim_owner` 的 `kind` 与 `login`),技能名 `kw`,版本 = 包版本。投稿目录 `submissions/agent-kit/kw@<版本>/`,恰含 `SKILL.md`、`skill.json`(不写 `provenance`,没有 `digest` 字段)、`PROMOTION.json`、`SOURCE.md`(skills-hub 的 `skill.json` 键集合是封闭的,第 1 条里的包版本、tgz 摘要、来源与前置说明放在这个载荷文件里)。`capabilities` 为 `external-tool`、`shell`(按「技能让 agent 做什么」填:`SKILL.md` 只让 agent 调本机 MCP 只读工具,随附的前置命令要跑 shell;agent 不碰凭证,kw 自身持有端点配置不算技能的能力,故不声明 `credentials`);`clients` 只有 `claude`(INSTALL 只写了这一种接入)。材料由 `packages/kw/scripts/hub-material.mjs` 从 registry 取回的 tgz 生成并核对(tag 提交按固定仓库地址查,查时不读任何 git 配置,且指向的对象须是提交),除第 3、4 条的锚点外另有 **M-DIST-HUB-FILE-SET**、**M-DIST-HUB-FIELDS**、**M-DIST-HUB-NO-COLLIDE**。

7. **认领文件只在首次注册时带(2026-12-31 增补,修订 6b 的文件集合)**。namespace 注册之后,投稿目录里再带 `claim_owner` 会让 skills-hub 的 promote 失败。因此缺省生成并核对的投稿目录恰含 `SKILL.md`、`skill.json`、`SOURCE.md`;只有脚本显式给 `--first-registration`(首次注册)时才多生成 `PROMOTION.json`,`--check` 须带同一旗标,按对应的文件集合核对(缺省模式下出现 `PROMOTION.json` 判多余文件)。6b 对 `PROMOTION.json` 取值的规定仍适用于首次注册。

### 21.9 干净机器验证 C1–C4(Q6)

**「干净」的定义**:客户端环境只有 Node 22 与 OpenSSH 客户端;没有仓库检出、没有 pnpm、没有 `node_modules`、没有 `~/.kw`、没有 `~/.claude`;`HOME` 是全新目录;安装来源只有一个 tgz 文件(C4 改为 registry)。

**容器与网络约束**(验证机是共用的;harness 脚本静态测试逐条断言,负例为往脚本里加对应字样各一例,锚点 **M-DIST-HARNESS-SHAPE**):

- 只用缺省 bridge 网络,或 `--network container:<本次自己起的容器>` 共享其网络命名空间;不建、不删 docker 网络或网桥;不发布端口(无 `-p` / `--publish` / `-P`);不用 `--privileged`、`--cap-add`、`--device`;不加载或卸载内核模块;不跑任何 `prune`。
- 容器、命名卷、镜像标签都带本次唯一后缀并由脚本自己起、自己删;清理用 trap 覆盖成功、失败与中断,只删带本次后缀的对象。
- 命名卷先由一次性容器把属主改为成员 uid、权限改 `0700`;成员容器以非 root uid 运行。

**C1 本机后端最小走通**(local + fake,合成语料):构建 → `npm pack` → 打包门禁并记下摘要 → 客户端容器里只执行从 INSTALL 抽出的命令块:`npm i -g --offline` 装该 tgz(空缓存下离线安装成功,证明不需要 registry)、`kw --version`、`kw init --name demo --fixture`、`kw build --estimate`、`kw build`、`kw status`、`kw build --rebuild <id>`。断言:每步退出码;`kw status` 有 `release_id`;重建后旧修订字节不变;起点标记之后新增的文件全部落在 `~/.kw`、npm 前缀目录与 npm 缓存目录下。锚点 **M-DIST-WALK-HOME-DIFF**。

**C2 ssh 后端走通**(两位成员 + 一台存放主机,合成语料,回环录放桩网关):
- 存放主机容器沿用 `test/sshd/` 的账号与 sshd 配置做法,但远端 `kw` 由 `npm i -g --offline` 装同一个 tgz 得到(不用包装脚本),存放目录在命名卷上;不发布端口。
- 成员 A 容器 `--network container:<存放主机容器>`,以回环地址的 22 端口连 sshd;录放桩网关是成员 A 容器内只监听回环地址随机端口的进程,代码从检出的测试目录只读挂入,不进发布包。`adapter: gateway` + `corpus: fixture` + 回环桩的配置形状以 `test/net/build-e2e.test.ts` 为准,不自创。
- `known_hosts` 与登录凭据由 harness 预先放进成员 `HOME`,对应 INSTALL「开始之前(手动做)」的步骤;这些步骤在文档里标为手动,同源闸把它们列为「harness 代做」并钉住集合。
- 成员 A:安装、`kw init`、写 `storage.ssh` 段与 `purpose: storage` 的审批(目的地 `ssh://<回环地址>:22/<目录>`,§20.16 第 3 条)、`kw setup gateway`(只写变量名)、`kw setup ssh <回环地址>`、`kw build --estimate`、`kw build`、`kw status`;再跑一遍 `kw setup ssh`,断言全部 `skipped`、零 `apply`。
- 成员 B:另一个客户端容器,同样共享存放主机的网络命名空间,全新 `HOME`,同项目名同存放配置 → `kw pull` → `kw status` 的 `release_id` 与成员 A 相同;起 `kw mcp`,用 MCP 客户端假件调一次 `kw_index`。
- 另断言:存放目录(只读列出)只有发布产物。

**C3 旧 Node 负例**:官方 Node 20 镜像里装同一个 tgz,跑 `kw --version` 与 `kw init`,断言 §21.5 的退出码、stderr 与零新增文件。

**C4 首发后冒烟**(7i,负责人打 tag 并发布之后):同 C1,但从 registry 安装 `@chovizzz/kw@<版本>`,容器走缺省 bridge 出网;只做 local + fake 一条路径;registry 上该版本 tgz 的摘要等于发布工作流门禁记录的摘要。

**同源与不留密**:
- INSTALL 里标了步骤号的命令块集合 = 走通脚本实际执行的命令集合(逐字),「harness 代做」集合另行钉住。负例:文档多一步而脚本不跑;脚本多跑一步而文档没有。锚点 **M-DIST-DOC-WALK-SYNC**。
- 合成凭据值(录放桩的假凭据、ssh 登录凭据)在走通产生的全部输出、两位成员的 `HOME`、`/tmp` 与远端存放目录里零命中;扫描自测:把同一合成值植入一条日志 → 判红。锚点 **M-DIST-WALK-NO-SECRET**。

**证据格式**:每个 C 一个作业,标重型、单步超时 3600 秒;日志逐步打印命令与退出码、扫描命中数(应为 0)、tgz 摘要;证据只认「作业输出首行的提交号等于分支最终提交且结果为通过」。未覆盖:真实网络、跳板、代理(首版不支持)、真网关、macOS(不纳入放行证据;如需另立可选项)。

(冻结后订正:cloudflare 安装路径另有一个连真账号的走通分支,不属于 C1–C4,上一段的「未覆盖:真实网络」不适用于它,见 §21.14。)

### 21.10 隔离测试订正(M1;订正 `test/isolation/main-package.test.ts` 第 2 例)

该例原为「kw 包不声明 bin / publishConfig,且 private」。Q1 选公开 npm 后它必然要变;改法是**换成更严的精确断言**,不是删除或放宽,且与 `package.json` 的改动在同一提交(7a):

- 主包 `bin` 仍恰为 `{"agent-kit": "dist/cli.js"}`(不变)。
- kw 的 `name` 恰为 `@chovizzz/kw`;`private` 键不存在;`bin`、`files`、`engines`、`publishConfig`、`repository`、`bundleDependencies` 与 §21.1 第 1 条逐字相等(深相等,`files` 按所列顺序);`dependencies` 恰为一个精确版本的 `yaml`;`scripts` 不含 §21.1 第 1 条所列的生命周期脚本。
- 主包仍不引用 kw(第 1 例原样)。
- 第 1、3、4、5 例一字不改。

负例:§21.1 第 1 条的各负例,每个都必须让本例判红。锚点同 **M-DIST-PKG-FIELDS**、**M-DIST-NO-LIFECYCLE**。

### 21.11 错误码与锚点索引(只增)

| 码 | 退出码 | 含义 |
| --- | --- | --- |
| `E_NODE_UNSUPPORTED` | 3 | Node 主版本低于 22 或解析不出;入口闸在加载任何业务模块之前给出,不经 `KwError` |

| 锚点 | 判定 | 负例(摘要) | 落点块 |
| --- | --- | --- | --- |
| M-DIST-PKG-FIELDS | `package.json` 发布面逐字 | 加回 `private`、`bin` 绕过闸、`files` 增减 | 7a |
| M-DIST-NO-LIFECYCLE | 无安装期 / 发布期生命周期脚本 | 加 `postinstall` | 7a |
| M-DIST-PACK-WHITELIST | tgz 条目集合恰等于白名单 | 塞 `test/x.ts`、多 `.map`、缺 `.kw-fixture` | 7a |
| M-DIST-PACK-ENTRY-KIND | 条目全为常规文件,入口 0755 | 符号链接、入口 0644 | 7a |
| M-DIST-PACK-BUNDLED | 内置 `yaml` 是实体文件且版本相符,别无他包 | 多一个包、版本不符 | 7a |
| M-DIST-PACK-SCAN | 包内文本零私有信息,规则缺失即拒 | 合成私有路径、合成凭据形状、删规则 | 7a |
| M-DIST-TGZ-DIGEST | 检查过的 tgz 即发布的 tgz | 门禁后替换、摘要为空 | 7a / 7c |
| M-DIST-PUBLISH-NAME | tgz 内包名恰为 kw | 名为主包 | 7c |
| M-DIST-TAG-NAMESPACE | 两工作流 tag 命中集合不相交 | 10 个样本 | 7c |
| M-DIST-TAG-SHAPE | 第一步核 tag 文法 | `kw-v0.1` | 7c |
| M-DIST-TAG-ON-MAIN | tag 提交在 main 上 | 分支上的提交 | 7c |
| M-DIST-TAG-VERSION-MATCH | tag 版本 = `package.json` = `TOOL_VERSION` | 任一不符 | 7c |
| M-DIST-WORKFLOW-ISOLATED | kw 工作流独立、不连带主包 | 加 `needs`、并发组重名 | 7c |
| M-DIST-TOKEN-SCOPE | 凭据只在发布那一步 | 挪到工作流级 | 7c |
| M-DIST-DISTTAG-PINNED | kw dist-tag 包名写死 | 参数化包名 | 7c |
| M-DIST-MAIN-UNTOUCHED | kw 文件不引用主包发布面与冻结文件 | 引用根 `scripts/lib/` | 7a(门禁脚本)/ 7c(工作流) |
| M-DIST-MAIN-DIFF-EMPTY | 分支改动与主包发布面交集为空 | 改 `release.yml` | 全部 KW7 块 |
| M-DIST-FREEZE-INDEPENDENT | 根有无 `RELEASE_FREEZE` 结果相同 | 放冻结文件 | 7c |
| M-DIST-TOOLROOT-INSTALLED | 安装形态 `ToolRepoRoot` = 包目录 | 外层有 `.git` 的 `node_modules` | 7a |
| M-DIST-NODE-GUARD | 旧 Node 退出码 3、一行、零写 | Node 20 | 7a |
| M-DIST-NODE-GUARD-FIRST | 入口无静态 import | 加一条静态 import | 7a |
| M-DIST-NODE-ENGINES-SYNC | 闸下限 = `engines` 下限 | 两者不等 | 7a |
| M-DIST-VERSION-OUTPUT | `--version` 取值来自常量、参数组合严格 | `--version build` | 7a |
| M-DIST-COMPAT-TABLE | 对应表与常量、INSTALL 同步,旧行不改 | 只改 `PROTO` | 7a / 7b |
| M-DIST-NO-TEAM-QUOTA | KW7 不新增 `kw.yaml` 键 | `model.team_budget` | 7e |
| M-DIST-MEMBER-TEMPLATE | 模板只有变量名与 `example.invalid`,原样不通过校验 | 模板原样校验 | 7e |
| M-DIST-HUB-SKILL-DIGEST | 上架的 `SKILL.md` 与已发布 tgz 逐字节相等 | 改一个字 | 7h |
| M-DIST-HUB-SCAN | 上架材料零私有信息 | 合成私有路径 | 7h |
| M-DIST-HARNESS-SHAPE | 走通脚本不建网络、不发布端口、不 privileged | 加 `-p` | 7b |
| M-DIST-DOC-WALK-SYNC | INSTALL 命令块 = 走通脚本命令 | 两侧各多一步 | 7b |
| M-DIST-WALK-NO-SECRET | 合成凭据值零命中 | 植入同值 | 7b |
| M-DIST-WALK-HOME-DIFF | 新增文件只落在许可目录 | 写到 `HOME` 别处 | 7b |

变异闸规则同 §13.0(基线先绿、替换恰好一次、判红须为业务断言失败、`cmp` 还原)。

### 21.12 放行线对照

| ROADMAP KW7 放行线 | 承担的块 | 第几次放行 |
| --- | --- | --- |
| 安装说明在干净机器上从零走通 | 7a + 7b + 7d(local / ssh);7f(cloudflare) | local / ssh 第一次;cloudflare 第二次 |
| 版本发布流程(遵守主包 RELEASE_FREEZE 边界,不改主包) | 7c(机制)+ 7i(首发证据,C4) | 第一次 |
| 团队网关访问与限额分配方案 | 7e(成员自备端点,§21.7) | 第一次 |
| 登记 skills-hub(上架前问负责人;已同意) | 7h | 第一次(首版发布之后) |

### 21.13 订正:发布包带查询 Worker 部署包与 SETUP-cloudflare.md(只增;订正 §21.1 第 1、2 条与 §20.22 第 4 条的「不进 npm 包」;节号是占位,以合并序重排)

起因:cloudflare 安装路径(第二次放行,§21.0 Q8)要求从 npm 安装的成员能直接运行 `kw setup cloudflare`。部署包不在发布包里时,`cloudflare.worker` 一步只能报 `worker_bundle_missing`。负责人 2026-12-26 定:部署包进发布包,白名单单独订正。

1. **`files`**(取代 §21.1 第 1 条代码块里的 `files`,其余字段不变)恰为,按此顺序:`bin/kw.mjs`、`dist/`、`dist-worker/`、`examples/synthetic/`、`skill/`、`docs/INSTALL.md`、`docs/SETUP-gateway.md`、`docs/SETUP-ssh.md`、`docs/SETUP-cloudflare.md`、`README.md`、`LICENSE`。
2. **白名单**(§21.1 第 2 条的表增两行,其余条目与规则不变):
   - 用户文档增 `docs/SETUP-cloudflare.md`。
   - 查询 Worker 部署包:`dist-worker/` 下的 `*.js`,集合恰为 `tsc` 按 `tsconfig.worker.json` 从 `worker/index.ts` 编译时写出的模块,即从入口沿全部相对导入(含 `import type`)可达的 `src/`、`worker/` 下的 `*.ts` 一一映射;不得有 `.map`、`.d.ts` 或别的文件。多于打包闭包(§20.22 第 4 条)的那些模块只被类型导入指向,`setup` 不上传它们。`worker/`、`src/` 的源码照旧不进包。
3. **门禁的期望集合**由 git 跟踪的源码与 `tsconfig.worker.json` 推出,不读 `dist-worker/` 目录本身。Worker 配置的形状不是「`rootDir: .`、`outDir: dist-worker`、`files: [worker/index.ts]`、`include: []`」、配置读不到、导入指向跟踪清单之外或 `src/`、`worker/` 之外,一律拒。没跑 `build:worker` 打出的包以 `missing:` 判红。锚点 **M-DIST-PACK-WORKER**、**M-DIST-PACK-WORKER-CLOSURE**。
4. **打包前构建**。§21.1 第 1 条禁止生命周期脚本,所以由打包的一方显式运行 `pnpm --filter @chovizzz/kw run build:worker`:发布工作流、`ci.yml` 的打包演练、干净机器走通(缺产物即失败)。锚点 **M-DIST-PACK-BUILD-WORKER**。

### 21.14 cloudflare 走通分支(只增;§21.9 的 C1–C4 不变,只在原处加指向本节的注记;节号是占位,以合并序重排)

起因:cloudflare 安装路径(第二次放行,§21.0 Q8)的放行线同样是「安装说明在干净机器上从零走通」,而它离不开真账号。`walk/run.sh` 增场景 `cf`:一位成员在客户端容器里只执行从 INSTALL「cloudflare 远端存放」一节抽出的块。

1. **开关与凭据闸**(`walk/cf-gate.mjs`)。`KW_WALK_CF=1` 才运行。必填环境变量:`KW_OBJ_REAL_ACCOUNT`(账号标识)、`KW_OBJ_REAL_ADMIN`(管理令牌)、`KW_WALK_CF_PUBLISH_ID` 与 `KW_WALK_CF_PUBLISH_SECRET`(发布者对象凭证,只限测试版本桶读写)、`KW_OBJ_REAL_WK_READ_ID` 与 `KW_OBJ_REAL_WK_READ_SECRET`(Worker 只读凭证,限两个测试桶)。开关未设或为空 → 打印 `SKIPPED`,退出码 3;开关值不是 `1`、缺变量或形状不对 → 退出码 1,只列变量名。两种情况都在任何动作(建工作目录、打包、起容器、发请求)之前结束,不产生通过记录。锚点 **M-DIST-WALK-CF-SWITCH**、**M-DIST-WALK-CF-REQUIRED**、**M-DIST-WALK-CF-SHAPE**、**M-DIST-WALK-CF-GATE-FIRST**。
2. **凭据不落盘、不进步骤文件与日志**。取值只从环境变量读;进容器只传变量名(`docker exec -e 名`),安装、版本与生成配置三步不传。含账号标识的编辑片段不进日志目录、不显示;占位符 `<account_id>` 经 `--sub-env` 从环境取,不进进程参数。每步命令与现场清理的 stdout / stderr 只留在内存里,扫过凭据、由管理令牌派生的对象签名值(只在扫描进程内存里算,锚点 **M-DIST-WALK-CF-DERIVED**)、查询令牌与账号标识之后才写进步骤文件、再显示;命中即失败,不落盘也不显示(`walk/cf-capture.mjs`,锚点 **M-DIST-WALK-CF-SCREEN**)。本场景开头清掉 `NODE_DEBUG`、`NODE_DEBUG_NATIVE`、`NODE_OPTIONS`,并在任何动作之前关掉 shell 跟踪(`bash -x` 或继承的 `SHELLOPTS`,锚点 **M-DIST-WALK-CF-XTRACE**)。收尾扫描同时查文件路径、链接目标与内容,输出只有计数或固定错误码,命中的路径不落盘、不回显(锚点 **M-DIST-WALK-CF-PATHSCAN**)。收尾再扫成员 `HOME`、`/tmp`(凭据与查询令牌)和日志目录(另加账号标识),命中即失败;账号标识按文档写在 `kw.yaml` 里,所以不在 `HOME` 里查它。
3. **现场**(`walk/cf-scene.mjs`)。账号上只碰固定的 `kw-itest-wk`、`kw-itest-wk-auth` 两个桶与 Worker `kw-itest-wk`(与真账号测试同一组)。开场与结束各清一次:删 Worker 与两桶全部对象,不删桶;开场清不净就不开始,中途失败也在退出时清。管理令牌是整账户的,所以清理发出的请求另过目标闸,别的桶、别的 Worker、删桶一律零发送即拒(锚点 **M-DIST-WALK-CF-SCENE-GUARD**);路径段解码后是 `.`、`..`、带分隔符或解不出来的同样拒(锚点 **M-DIST-WALK-CF-SCENE-SEGMENTS**)。结论只看复核:有残留或查不到都算失败(锚点 **M-DIST-WALK-CF-SCENE-VERIFY**)。
4. **不并发**。`cf` 分支与同一账号上用这组固定资源的真账号测试不能同时跑;由运行方用同一把锁串行,脚本本身不加锁。
5. **判据**。依次:离线安装 tgz、安装产物里读得到部署包(`walk/bundle-probe.mjs`,c1 也跑;锚点 **M-DIST-WALK-BUNDLE-PROBE**、**M-DIST-WORKER-DIR**)、`kw init`、两处配置编辑、`kw setup cloudflare` 两遍(第二遍十三步齐全且全部 `skipped`)、`--check`、估算、构建、查看、`kw pull`、按第一遍输出的 `token_id` 撤销(恰三步、令牌一步 `applied`、记录标识相符;两处由 `walk/cf-result.mjs` 整份核,锚点 **M-DIST-WALK-CF-RESULT**)、现场清净、扫描零命中。通过记录是结尾的 `[walk cf] PASS cf` 一行。文档与走通的同源闸(M-DIST-DOC-WALK-SYNC)覆盖本节,手动条目 `cf-account`、`cf-env` 由 harness 代做。
6. **未覆盖**:走通不向已部署的 Worker 发查询,也不核限速(两者由 §20.23、§20.24 的真账号测试覆盖,限速口径以 §20.24 第 12 条为准);不走 `kw remote-purge`;macOS 钥匙串来源的查询令牌。

锚点与负例(离线,`test/install/walk-cf.test.ts`,`M-DIST-WORKER-DIR` 在 `test/kw-setup/worker-bundle-installed.test.ts`):

| 锚点 | 负例(摘要) |
| --- | --- |
| M-DIST-WALK-CF-SWITCH | 开关未设而凭据齐全 |
| M-DIST-WALK-CF-REQUIRED | 逐个缺一个变量 |
| M-DIST-WALK-CF-SHAPE | 逐个给值加尾随空白 |
| M-DIST-WALK-CF-GATE-FIRST | 开关未设或缺项时直接跑 `run.sh cf`,工作目录零新增 |
| M-DIST-WALK-CF-SCREEN | 命令输出里植入待查值:步骤文件零写入、终端零输出 |
| M-DIST-WALK-CF-XTRACE | `bash -x` 与继承 `SHELLOPTS` 两种启动,整段输出零命中 |
| M-DIST-WALK-CF-DERIVED | 命令输出只带派生值:两个步骤文件都不写 |
| M-DIST-WALK-CF-PATHSCAN | 值只出现在空文件的文件名里 |
| M-DIST-WALK-CF-SCENE-GUARD | 别的桶、别的 Worker、删桶 |
| M-DIST-WALK-CF-SCENE-SEGMENTS | 编码的点段与分隔符 |
| M-DIST-WALK-CF-SCENE-VERIFY | 列举失败、状态查不到、有残留 |
| M-DIST-WALK-CF-RESULT | 混合结果、缺步骤、重复步骤、记录标识不符 |
| M-DIST-WALK-BUNDLE-PROBE | 部署包缺失或不完整 |
| M-DIST-WORKER-DIR | 安装布局下目录名改错 |

### 21.15 对象列举应答的逐条核验(只增;在 §20.20 第 5 条「每一页须是闭合的完整根元素」之上收紧;节号是占位,以合并序重排)

适用于 `object/s3.ts` 的 `list`,即发布、`pull`、清除、`setup cloudflare` 与查询 Worker 共用的那一份。以下任一不满足都报 `E_BACKEND_IO{list_shape}`,不当作空列表:

1. 一次应答恰一页:除可有的 XML 声明与首尾空白外,整份应答就是一个闭合的 `ListBucketResult`,里面不得再出现它的开始或结束标签,也不得有注释、CDATA 与处理指令;`IsTruncated` 恰一个。锚点 **M-OBJ-LIST-ONE-PAGE**。
2. 每个 `<Contents>` 完整闭合且恰含一个 `<Key>`,条目之外没有键元素;请求不带分隔符,所以不得有 `CommonPrefixes`。锚点 **M-OBJ-LIST-ENTRIES**、**M-OBJ-LIST-ENTRY-KEY**、**M-OBJ-LIST-STRAY-KEY**。
3. `KeyCount` 可以没有;有则恰一个,且等于本页条目数。锚点 **M-OBJ-LIST-KEYCOUNT**。

## 22. KW5-C5 判分口径 v2(只增;节号是占位,以合并序重排)

owner 2026-12-29 定。起因:v1 下错误现行、种类不符、关键事实丢失三项门槛都为 0,合起来要求应答题全对,应答率门槛不起作用。§18.3 / §18.5 / §19.5 的原文不改,继续约束按 v1 冻结的锁。

### 22.1 选版

- 文本是 `src/eval/scoring-spec.ts` 的 `SCORING_SPEC_V2`。锁里的 `scoring_sha256` 决定用哪版:v1 摘要按 v1 判,v2 摘要按 v2 判,其他值 `E_EVAL_FREEZE{reason:'scoring_digest'}`(估算入口同样拒)。口径版本与锁格式版本 `kw_eval_lock` 无关,两种锁格式都可带任一口径。
- 冻结函数缺省仍写 v1 摘要;要 v2 须显式给 `scoringVersion: 2`。
- v2 锁另要求:`should_refuse_answered_max`、`conflict_missed_max` 为 0(`threshold_invalid`);每道应答题的 `fact_key` 为三段非空(`question_key`)、`value` 为非空字符串(`question_value`)。
- 核对顺序:未知口径摘要在解析题集**之前**即拒(题集怎么解析取决于版本),订正 §18.2 里口径摘要排在最后的次序;多处同时损坏时首报原因可能随之不同。
- 题集增量:v2 锁下 `expect.scope`(可选,字符串)生效并计入 `answers_sha256`;v1 锁下解析忽略它。它只给判分侧,不进答题查询。

### 22.2 与 v1 的差异

- 应答率 = 值答对的应答题数 / 应答题总数;拒答题与冲突题不进分母。门槛值仍取自锁的 `answer_rate_min`。
- 应答题被拒答,且被测发布物里该键与作用域没有现行行也不是冲突:不单独判失败,只计入应答率,另报 `refused_no_current`。
- 应答题被拒答而有现行行,或发布物把它标为冲突:`kind_mismatch`(门槛 0)。
- `wrong_current`、`should_refuse_answered`、`conflict_missed`、`kind_mismatch` 门槛都是 0;超预算仍无条件 `kind_mismatch`。其中「计量器记下过超限即算」(臂吞掉异常、或在引用核验期间才超限)只适用于 v2,v1 的判法不变;计量器的预算只存私有字段(臂换不掉)、交给臂的查询对象冻结,这两条两版都适用。`key_fact_dropped` 不再产生;`key_fact_dropped_max` 留在锁的键集里(§19.4 的非 `null` 要求不变)但不读。
- 引用支持率算法不变,比较仍逐字,不设等价表。k=3 取最差一次不变(§19.5)。
- 防空转:应答题数为 0、值答对数为 0(独立于 `answer_rate_min`)、比率分母为 0、门槛缺失 / `null` / 非有限,一律不过。

### 22.3 「有没有现行行」

判分侧在任何臂运行之前,按冻结的 `fact_key` 与 `scope` 从被测发布版 `readAllFacts()` 算出,不取臂自报,也不传给臂。写了作用域只认完全相同的串;没写则该键的全部作用域合在一起看,任一有现行行即算有。依次判:有 `status: current` 的行 → 有现行;否则有事实或行标为冲突 → 冲突;否则有事实 `outcome: current`(与行不一致)→ 按有现行;否则无现行。对照臂读原文,不适用:它的应答题拒答一律照判,覆盖类数字为 `null`。wiki 臂判分缺这一端口,或端口返回值不在三种状态内 → `E_EVAL_ARMS{reason:'current_oracle'}`,两臂都不运行。臂的产出形状不合法(含证据)→ `E_EVAL_ARMS{reason:'output:<臂>'}`,不折成拒答(只有显式合法的 `refuse` 能走到宽免)。

### 22.4 报告

`verdict.scoring_version` 是本次用的口径(v1 报告也带)。v2 时各臂 `score.v2` 分列 `current_coverage`(及 `current_present`)、`refused_with_current`、`refused_conflict`、`refused_no_current`、`answer_rate`(及分子分母),引用支持率为 `score.cite_rate`;应答题的逐题结果带 `current` 与 `refused_no_current`。

### 22.5 落点与锚点

落点:`src/eval/{scoring-spec,scoring-v2,classify,questions,freeze,judge,harness}.ts`。见证:`test/eval/scoring-v2{,.harness}.test.ts`。锚点:M-METER-BUDGET-PRIVATE、M-SCORING-VERSION-MAP、M-SCORING2-ANSWER-KEY、M-SCORING2-ANSWER-VALUE、M-SCORING2-LOCK-ZERO、M-EVALEST-SCORING-KNOWN、M-CURRENT-ROW、M-CURRENT-SCOPE、M-CURRENT-CONFLICT、M-CURRENT-INCONSISTENT、M-CURRENT-ORACLE-REQUIRED、M-CURRENT-STATE-CHECKED、M-CURRENT-CONTROL-NONE、M-SCORE2-NO-CURRENT-ONLY、M-SCORE2-REFUSE-CURRENT、M-SCORE2-NO-CURRENT-NOT-CORRECT、M-SCORE2-ANSWER-DENOMINATOR、M-SCORE2-ARM-OUTPUT、M-SCORE2-ARM-EVIDENCE、M-SCORE2-METER-EXHAUSTED、M-SCORE2-QUERY-FROZEN、M-GATE2-ZERO-ONLY、M-GATE2-ZERO-OBSERVED、M-GATE2-RATE-UNSET、M-GATE2-RATE-OBSERVED、M-GATE2-ANSWERED-ANY、M-GATE2-SAMPLE-COMPLETE。

## 23. 抽取提示词 `kw-extract-3` 与语义丢弃诊断(只增不改;节号是占位,以合并序重排)

订正 §4.7 的提示词内容与版本号、补充 §5.4 处理规则的缺口计数;原文不改。解析与处理规则本身不变,判定提示词不变。

1. **版本**:`EXTRACT_PROMPT_VERSION` 为 `kw-extract-3`。提示词变长,运行计划的抽取上界与 `templates_sha256.extract`、缓存键、额度身份随之改变,旧的预算确认与旧缓存条目失效(预期行为)。
2. **提示词新增要求**(结构、字段集与 §4.7 相同):
   - `entity_key` 不得取自请求头、文件名或来源标识;markdown / text 块由正文写出的名称按键规则成形,不得猜,正文没写主体就不出该候选;json / csv 记录块的主体就是 `field` 所指记录,键取自该记录自身的值;没有任何值合键规则时照抄标识该记录的值,不得自拟(代码能派生记录键时以派生键为准,§4.5 不变);
   - `quote` 是一段连续原文(不拼接、不加省略号),字符数上下限与绑定阶段同源;markdown / text 块在上限内尽量同时含主体与值;json / csv 记录块的引文取自 `field` 所指那一个记录值的解码内容(块呈现行里的 `\\`、`\r`、`\n` 转义要写回原字符);
   - `value` 照抄引文写法,不改写、不换算;
   - `scope` 只在原文明写该限定条件时给;
   - `effective_claimed` 仅当引文本身明确写出该值已生效时给 `true`,否则省略;
   - `effective_date` 仅当原文明确写出该值自该日生效且年月日齐全时给;会议、文档、更新或文件名日期不算,缺的部分不补。
3. **诊断计数**:每个因语义判定丢弃的候选,在 `semantic_unsupported` 总数之外另记 `semantic_unsupported.<原因>` 一次(原因取 `entity_or_attribute` / `statement_or_value`,与 §8.4 `RejectedHint` 同源;两者之外的原因记 `unclassified`,现行处理规则下不出现),并对该次判定里请求过且未获支持的每个字段记 `semantic_unsupported.<原因>.<字段名>` 一次。各原因之和等于总数;字段计数之和可以大于总数。
4. **只有计数**:子键进构建摘要、构建日志、`kw status` 与 `gaps.md`,不带块 id。键只由封闭的原因与字段名拼成,不含引文、候选值、陈述或判定器的任何文本。

## 24. 来源级现行口径 `currency`(KW5-CUR;只增)

本节含 C1(配置键、快照清单字段、验收记录绑定,第 1 至 8 条)、C2(签发护栏,第 9 至 16 条)与 C3(合并、丢源、可见性、远端发布核对,第 17 至 22 条;第 14 条是它的义务)。§0–§21 原文不改,只在相关处加指向行。设计与裁定见 `KW5-CURRENT-PLAN.md`。

1. **配置键**:`sources[].currency`,取值 `explicit`(须有明确生效语句,即本节之前的行为)或 `stated`(核对属实的陈述即现行),缺省 `explicit`。非字符串(含布尔值与 `null`)与空字符串 → `E_CONFIG{reason:'not_a_string'}`;枚举外 → `E_CONFIG{reason:'bad_enum'}`;`stated` 只许 `format` 为 `markdown` 或 `text`,否则 `E_CONFIG{reason:'not_for_format'}`。旧工具读到本键按未知键拒绝。
2. **清单版本**:值为 `stated` 的来源在 `MANIFEST.json` 的 `sources[]` 写 `currency: "stated"`,其余来源不出键(缺键即 `explicit`)。至少一个来源为 `stated` 的清单写 `kw_contract: 4`,其余清单仍写 3,字节与本节之前相同。清单读取集合为 1、2、3、4,与 `RELEASE.json` 的读取集合(1、2、3)分开。`CONTRACT_VERSION`、抽取缓存键、`RELEASE.json` 的键集与版本、`kw --version` 的输出都不变;`kw_contract_read` 指 `RELEASE.json` 的读取集合。
   （指向：含主体声明的清单写版本 5，读取集合随之加 5，见 §29 第 6 条。）
3. **清单核对**(写出前自核与 `verifySnapshot` 用同一函数,不符即拒,不回退到任一取值):
   - 所有可读版本都核键与版本的配对:版本 4 而没有任何来源带键 → `E_SNAPSHOT_MISMATCH{reason:'manifest_shape'}`;版本 1 到 3 而有来源带键 → `E_SNAPSHOT_MISMATCH{reason:'currency_shape'}`;
   - 版本 4 另核:`currency` 只有 `stated` 一种合法写法(写出 `explicit` 也拒);与 `format` 的组合合法;每个来源的 `format` 是已知格式;`sources[].id` 不重复;每个 `files[].source_id` 都有对应来源且 `format` 一致;`files[].path` 不重复。不符 → `currency_shape`。
4. **判定只读清单**:唯一读取点 `currencyOf(manifest, source_id)`,不读当前配置;清单里没有这个来源 → `E_INTERNAL{reason:'unknown_source'}`,不当作 `explicit`。`--rebuild` 沿用封存值;当前配置与之不同只计数 `currency_drift`(进构建日志;大于 0 时也进命令输出),配置里已没有的来源不计。
5. **验收记录绑定**:§19.2 的真语料 `acceptance_record` 新增可选键 `sources_currency_sha256`,64 位小写十六进制。合成批(`judge_quality` / `smoke`)的验收记录形状不变,见到本键仍按键集不符拒绝。
   - 取值 = 规范 JSON `{"kw_sources_currency":1,"sources":[…]}`(无末尾换行)的 sha256;`sources` 每项恰为 `currency`、`format`、`id` 三键,`explicit` 显式写出,按 `id` 升序(UTF-16 码元序,不用区域设置)。它不盖 `authority`、`scope`、`category` 与根路径。向量:`{"kw_sources_currency":1,"sources":[{"currency":"stated","format":"markdown","id":"docs"}]}` → `f79b49e7cce8a038f8c066f56fd1607299f1f9ed02c02b775e76f5425fb940c8`。
   - 核的是**将要使用的封存口径**:普通构建取通过物里的来源(封存读取器只用它),`--rebuild` 取快照清单,与当前配置无关。
   - 有来源为 `stated` 而记录缺键或不符 → 拒;记录带键而全部来源为 `explicit` 时也必须相符;全部为 `explicit` 且缺键 → 行为与本节之前相同。拒绝一律在登记之前,`E_REAL_CORPUS_GATE{reason:'sources_currency'}`,零登记零请求。流水线在冻结或打开快照之后、切块之前对实际使用的清单再核一次;真语料构建没有接上这道核对 → `E_INTERNAL{reason:'sealed_wiring'}`,先于开账、冻结与任何请求。
   - 本键不进运行计划、预算确认与额度身份:只改口径不会得到新额度。旧工具读到带本键的记录按键集不符拒绝(`acceptance_shape`)。
   - 真语料 `--rebuild` 仍按 §19.15 第 7 条在命令入口恒拒;重建一侧的核对先于该限制的解除写好。`kw eval` 与 `kw publish` 尚未核本键;本节第 7 条的 `not_wired` 解除之后普通构建就能产出含 `stated` 的快照,所以两处须在解除之前接好核对,或在入口显式拒绝含 `stated` 的产物。
   （指向：`kw eval` 真装配已核本键，见 §25 第 4 条；`kw publish` 见本节第 21 条。）
   （指向：本键的原像在来源有主体声明时多一个 `subject`，见 §29 第 8 条。）
6. **回滚**(已发布的旧工具遇到版本 4 的快照):
   - `--rebuild` 该快照 → `E_SNAPSHOT_MISMATCH{reason:'manifest_shape'}`,不会按旧规则重建;
   - 已发布的版本照常可读(`RELEASE.json` 仍为 3);
   - 当前版本来自版本 4 的快照时,若旧工具的其余闸都通过(配置去掉 `currency`;真语料另需不带本键的验收记录),再做一次普通构建**会成功**,写出版本 3 的清单。它读不了上一版快照,所以改名按「删除加新增」处理。本机存放下这不是保守方向:改名后的块会被当作新证据,可能清掉同键其他来源的丢源墓碑,使本应停在 `lost_source` 的值重新现行。因此回滚后**不得**在同一存储根上用旧工具续建;要么留在新工具,要么换新的空存储根并写明未验丢源。远端存放在这种情形停用新证据解除(§20.1),不受影响。
7. **未接线**:C3 合入之前(C2 已合入也一样),`stated` 在两处都拒 `not_wired`:配置校验 → `E_CONFIG{path:'sources[i].currency'}`,排在第 1 条各项校验之后;`--rebuild` 的快照含 `stated` 来源 → `E_CONFIG{path:'rebuild'}`,先于分配修订号与任何请求。普通构建冻结之后对实际清单也核一次(`E_CONFIG{path:'sources'}`),防配置闸没拦到。各处调用同一函数,没有配置、环境变量或装配参数能绕过。
   （状态：C3 已合入，第 14 条的义务与第 21 条的核对接完，本条的三处拒绝与唯一解除点一并删除，没有留下开关；第 1、5 条照旧。）
8. **锚点**:M-CUR-DEFAULT-EXPLICIT、M-CUR-CONFIG-STRICT、M-CUR-MANIFEST-V4、M-CUR-PAIR-V4-NEEDS-KEY、M-CUR-PAIR-OLD-NO-KEY、M-CUR-V4-UNIQUE-ID、M-CUR-V4-VALUE、M-CUR-V4-FORMAT、M-CUR-V4-FILE-SOURCE、M-CUR-VERIFY-CALLED、M-CUR-MANIFEST-ONLY、M-CUR-DRIFT、M-CUR-ACCEPT-PIN、M-CUR-PASS-CARRIES-PIN、M-CUR-ACCEPT-SEALED、M-CUR-ACCEPT-BEFORE-REGISTER、M-CUR-SEALED-RECHECK、M-CUR-SEALED-REQUIRED、M-CUR-PIN-KNOWN、M-CUR-PASS-FIRST、M-CUR-PLAN-INDEPENDENT、M-CUR-NOT-WIRED、M-CUR-SEALED-WIRED、M-CUR-V4-UNIQUE-PATH。
9. **签发的先后**(订正 §5.4,只对清单里为 `stated` 的来源):绑定 → 前置否定(第 12 条)→ 判定器 → §5.4 第 1、2 行 → 护栏 → 签发。**既有签发前置条件(含四项语义判定)全部通过之后,才允许产生带拒绝标记的签发记录**;判定不通过的候选照旧不签发。判定请求与判定提示词不变。`explicit` 来源走原路径:签发记录、判定请求与返回结果逐字节不变,不带下述任何新键。
10. **护栏窗口**:由代码从整份冻结文件算出,不用模型给的边界,不按抽取块截断,不看候选的 `statement`。组成 = 引文触及的整个结构单元(段落、列表项、表格行、围栏代码块)、同一标题节内紧邻的前一个单元、同一标题节内、列表项 / 表格行 / 代码块之前最近的段落、各级上级列表项、表头行、标题路径,以及回指前文的后一段:引文单元之后(表格行、列表项越过同类的后续行、项)的第一个段落,或紧接的直接下级列表项,开头 200 个 UTF-16 单元内以注记标签(「注」「备注」「Note」等)开头或出现回指词(「以上」「上述」「above」等)才算。其余后文不看,例如另起一段、不回指的更正。引文触及多个单元时各自展开后取并集。另看文件开头:文件头元数据全文与其后前 10 个非空行(到第二个标题为止;`text` 格式与代码块里的 `#` 不算标题)。定位与引文不一致、文件不是合法 UTF-8、窗口连同文件开头超过 200000 个 UTF-16 单元、或值在引文里合格的逐字出现超过 32 处 → 取不到窗口(后一种另按命中 `stale_value` 处理,没查到的部分可能正是旧值)。文件开头总是单独检查,扫描是线性的。除「逐字见于引文」按码位比对外,各词表与日期写法都先统一写法再查:NFKC、小写、去掉不可见字符与 `*`、反引号。
11. **提升条件**:以下全部成立时,记录带 `stated_current: true`;任一不成立时,记录带 `stated_reject` 与 `stated_blocks`,且 `has_effective_statement` 为 `false`。每条独立判断、全部收集;取不到窗口时仍检查引文本身、候选日期与文件开头。

    | 条件 | 不成立时的原因 |
    | --- | --- |
    | 窗口里任何位置都没有晚于快照日的日期;文件开头的生效行(含「生效」「effective」等标签的行)里也没有;候选的 `effective_date` 不晚于快照日 | `future` |
    | 引文里值的每一处出现:所在分句没有旧值标记,同句里后面没有改动动词 | `stale_value` |
    | 窗口没有草案词,文件开头没有草案标记;不成立时 `hedged` 也为 `true` | `draft` |
    | 值不是布尔类(是非、有无、开关、允许 / 支持 / 需要一类) | `boolean` |
    | 值按码位逐字见于引文,两侧是边界(`5` 不算出现在 `15`、`5.5`、`5%`、`5 万`、`≤5` 里;隔着空白、不可见字符或强调符的单位、比较符、货币符号、正负号与区间写法同样算,行首的列表符除外);没有等价表 | `value_not_literal` |
    | 引文所在句(值以外的部分)与直接统领它的标题、表头、上级项、引导段末句(没有句末标点的前一段也算;末句只是「详情如下」一类短标签时,往前连带前面的句子)里没有否定词(「不超过」一类比较写法在这里也算),窗口里没有驳斥语 | `negation_unclear` |
    | 窗口其余部分与文件开头没有旧值标记;同一单元里值所在句之后没有改动动词 | `stale_context` |
    | 候选没有自带作用域(与来源作用域相同也算自带) | `scope` |
    | 窗口里任何位置都没有不完整或无法判定的日期,文件开头的生效行里也没有;候选的 `effective_date` 缺省,或判定为 `supported` | `date` |
    | 候选没有声明 `effective_claimed: true`,或判定 `effective` 为 `supported` | `claim` |
    | 取得到窗口 | `window` |

    （指向：`negation_unclear` 与 `draft` 两行的判定范围以 §28 为准。）
    - `stated_reject` 是封闭枚举,**只供诊断**:多项不成立时取上表最靠前的一个。
    - `stated_blocks` 是封闭集合 `other_value`、`same_value`、`future` 的非空子集,按此顺序、不重复,**合并只读它**。每条拒绝都有 `other_value`;命中 `stale_value` 加 `same_value`;命中 `future` 加 `future`。
    - 分句、句子一律从冻结原文按值所在位置取,可超出引文。同一处值的分句与句子判断不随引文长短变;引文多触及一个单元时窗口随之扩大,窗口一级的结论可以变严。
    - 三个键都在签名范围内。`stated_current` 与 `stated_reject` / `stated_blocks` 互斥,后两个同时出现。
    - 词表以 `evidence/hedge.ts` 为准,两种语言总是都查。词表 v1(§5.4)不变,仍只用于 `explicit` 来源。
12. **前置否定**:引文里值的任一处出现,其完整分句内值之前有否定词(比较类写法如「不超过」不算),或值之后紧邻否定词 → 不请求判定、不签发,记缺口 `value_negated`,产生一条提示(第 13 条,`reason: 'negated'`,`blocks` 恒有 `other_value` 与 `same_value`,原文同时命中 `future` 时再加 `future`)。布尔类的值不走这条。
13. **提示 `StatedHold{fact_id, authority, value_norm, reason, blocks}`**:记录表达不了的阻断信息。产生的场合:前置否定;判定不通过、判定器拒绝或失败(`reason: 'not_verified'`,`blocks` 按判定之前已从原文看出的原因算,规则同第 11 条,至少有 `other_value`:判定器认出旧值、未来值而拒绝时,阻断不得比误放行时更弱;`RejectedHint` 照发,不能替代它);已签发、被拒且候选自带作用域(`reason` 与 `blocks` 同记录)。落点为来源作用域与候选自带作用域两个键,去掉记录已经落在的那个。提示**没有经过完整的语义核对**,实体、属性、作用域都可能是错的:只能降级,不得当已核证据、不得用来选展示值、不得产生取代边、不得影响墓碑。不带日期与引文。
14. **C3 的义务**(接完并有用例之后才能解除第 7 条):
    - 收下每个核验结果的 `holds`,漏收等于放宽;
    - 权威不低于某组的记录或提示:带 `other_value` 且值不同 → 该组不得现行(那个值已被有效取代边取代的除外);带 `same_value` 且值相同 → 该组不得现行,对有明示生效语句的组也生效;带 `future` 且值相同 → 按未来生效处理,只对没有明示生效语句的组生效。F 桶与 H 桶的记录都算;
    - 资格只看 `stated_blocks` 是否存在,不读 `stated_reject`;带它的记录不作现行行的证据,不参与选展示值,不算原块恢复;
    - 同 `record_id` 去重时 `stated_blocks` 取**并集**,任一份带它即不合格;各份的 `hedged`、两个生效标志或日期不一致时,两个标志都视为假并补上 `other_value`。必备用例:明示现行证据与同 id 的 `stale_value`、`future` 两份,任意交换顺序,始终不现行;
    - 仅凭 `stated_current` 不产生取代边、不清丢源墓碑;同一条记录另有已核明示生效证据(`has_effective_statement`)的,保留原效力。
15. **计数**:没有提升的签发记录另记 `stated_reject` 与 `stated_reject.<原因>` 各一次,各原因之和等于总数;前置否定记 `value_negated`。键只由封闭枚举拼成,不含引文、候选值或判定器文本。
16. **锚点(C2)**:M-CUR-DRAFT-WINDOW、M-CUR-HEAD-DRAFT、M-CUR-BOOLEAN、M-CUR-VALUE-LITERAL、M-CUR-NEGATION、M-CUR-NEGATION-UNDATED、M-CUR-NEG-UNCLEAR、M-CUR-STALE、M-CUR-STALE-CONTEXT、M-CUR-WINDOW-FUTURE、M-CUR-DATE-DOUBT、M-CUR-DATE-CLAIM、M-CUR-EFFECTIVE-CLAIM、M-CUR-SCOPE-LITERAL、M-CUR-WINDOW-MATCH、M-CUR-WINDOW-CAP、M-CUR-HIT-CAP、M-CUR-HEAD-DATE、M-CUR-REJECT-ORDER、M-CUR-BLOCKS-ALL、M-CUR-BOTH-GATES、M-CUR-NO-STATEMENT、M-CUR-HOLD-SCOPES、M-CUR-HOLD-UNVERIFIED、M-CUR-HOLD-BLOCKS、M-CUR-HEAD-MAY、M-CUR-VALUE-INVISIBLE、M-CUR-GOVERNING-LABEL、M-CUR-TRAILING-NOTE、M-CUR-EXPLICIT-BYTES、M-CUR-STATED-WIRE、M-CUR-REJECT-WIRE。
17. **派生资格**:验签之后、丢源检查之前由纯函数 `resolveEligibility(records)`(`merge/eligibility.ts`)算一次,丢源检查与合并共用同一份。不改写已签记录,与输入次序、重复无关。
    - 同 `record_id` 的各份都来自 `explicit` 来源:原样通过。丢源检查仍看到全部,合并仍取规范 JSON 最小的一份(§9.2 P0)。
    - 任一份来自 `stated` 来源(带 `stated_current` 或 `stated_blocks`):合成最弱的一条。`hedged` 取或,`stated_blocks` 取并集,日期取最晚,权威取最高;任一份带 `stated_blocks` 即不合格,两个生效标志都视为假。
    - **不一致**:各份的 `hedged`、任一生效标志、日期或权威不同;或一份带 `stated_blocks`、另一份不带,而其中有任一生效标志。不一致即不合格,并补上 `other_value`;计入缺口 `stated_dup_mismatch`(每个 id 一次,大于 0 才出键)。只有阻断集合不同不算。
    - 合并可以接收算好的资格,但只认本合并器为同一批记录算出的那一份,否则 `E_INTERNAL{reason:'eligibility'}`;记录仍逐条再验签。
18. **合并规则 `kw-merge-2`**(订正 §9.2、§9.3;`A(g)`、`D(g)`、`explicit(g)`、E1–E5、环与 `S` 不变,其中的标志与日期一律读派生值):
    - `sta(g)` = `¬explicit(g)`,且组内有一条合格陈述,日期缺失或不晚于 `snapshot_date`,权威等于 `A(g)`。合格陈述不进 `A(g)` 的承载记录,所以同组更高权威的未确认提及会让 `sta(g)` 不成立。
    - 阻断方 = 事实内带 `stated_blocks` 的记录(F、H 两桶)与 `StatedHold`,只算权威不低于 `A(g)` 的。
    - R5:`¬explicit(g)` 时,组内有日期未到的合格陈述,或有同值且带 `future` 的阻断方,也归 `future_effective`。
    - R6 只在 `¬sta(g)` 时命中。R7、R8 对 `sta(g)` 同样适用。R9:`explicit(g)` → `current`;`sta(g)` → 状态 `current`、原因 `current_stated`。
    - R8 另增两种情形,对 `explicit(g)` 也生效:同值且带 `same_value` 的阻断方;不同值、带 `other_value` 且该值没有被免除的阻断方。
    - **免除**:阻断方的值在 `S` 里才可能免除。还要求指向该值的有效取代边中,发出记录的最高权威不低于阻断方(组里有明示记录时 `A(g)` 不含不合格的记录,E3 没有比过它们)。`StatedHold` 与 H 桶记录另要求那个组里有合格记录:少了这一条,补一条同值的不合格记录就能凑出一个组、让边成立,原本被压住的值反而现行。
    - **不一致的事实不现行**:事实里有第 17 条所说不一致的记录时,本来能到 R9 的行归 R8。只降级那一条还不够:明示记录降级后,组权威与取代边跟着变,别的值会上位。
    - `RejectedHint` 与 `sta(g)` 的组比新旧时,日期取承载组权威的合格陈述中最晚的,不取 `D(g)`;`explicit(g)` 照旧用 `D(g)`。
    - 证据与展示值:现行行不列不合格的记录,也不从中选展示值;`current_stated` 的行只列日期已到的合格陈述。`record_ids` 仍列出组内全部 F 桶记录,`latest_date` 仍是 `D(g)`(可能来自不合格的记录,不作现行依据)。
    - 由此得到:加入任意不合格记录、`StatedHold` 或 `RejectedHint`,现行的行只会变少。
19. **丢源**(订正 §8.4):
    - 解除条件 (b)「新证据」只认派生后仍有明示生效语句的记录,仅凭陈述不算。
    - 解除条件 (a)「原块恢复」不认不合格的记录。该块仍算在产出,不因此新立墓碑;它的贡献块照记。
    - 提示不影响墓碑。
    - 没有 `stated` 来源时,丢源与合并的结果和 `kw-merge-1` 逐字节相同,只有版本字段不同(由冻结的旧实现作对照)。
20. **可见性**:`current_stated` 行在 `facts.json` 与 `kw_fact` 中原样给出原因,在页面上显示对应的说明文字。封存清单含 `stated` 来源时,`kw build` 的输出与构建日志另有 `current_stated`(行数,可为 0);不含时不出键。`RELEASE.json` 键集不变,`merger_version` 为 `kw-merge-2`,`renderer_version` 为 `kw-render-2`。
21. **远端发布**(补第 5 条,§20.13 第 5 条的 `reason` 增 `sources_currency`):`kw publish` 在 ④ `grant` 全部通过之后、⑤ `upload_set` 之前,用验收记录的 `sources_currency_sha256` 核**封存快照清单**的 `sources[]`,规则同第 5 条,不看当前配置。依据是与 `grant` 同一次重验带出的验收记录;组合根没有给出依据(`undefined`)时恒拒,全部为 `explicit` 也一样,不当作缺键。不成立 → `E_REMOTE_REAL_GATE{reason:'sources_currency'}`,零连接零写。生产的 `kw publish` 仍恒拒(§20.13a),本条不改变它。
22. **锚点(C3)**:M-CUR-ELIGIBLE-BLOCKS、M-CUR-DEDUP-WEAKEST、M-CUR-DEDUP-UNION、M-CUR-EXPLICIT-PASS、M-CUR-ELIGIBILITY-ONCE、M-CUR-ELIGIBILITY-BOUND、M-CUR-NO-RANK、M-CUR-STA-AUTHORITY、M-CUR-HINT-FRESHNESS、M-CUR-NO-SUPERSEDE、M-CUR-FUTURE-BLOCK、M-CUR-CONTESTED、M-CUR-SAME-VALUE、M-CUR-NEGATES-SHADOW、M-CUR-SUPERSEDED-EXEMPT、M-CUR-EXEMPT-AUTHORITY、M-CUR-EXEMPT-GROUPED、M-CUR-STATED-R6、M-CUR-REASON-VISIBLE、M-CUR-VALUE-QUALIFIED、M-CUR-EVIDENCE-QUALIFIED、M-CUR-BLOCK-HEDGED、M-CUR-HOLDS-USED、M-CUR-HOLDS-WIRE、M-CUR-NO-REJECT-RECOVER、M-CUR-NO-TOMB-CLEAR、M-CUR-STATED-COUNT、M-CUR-PUBLISH-PIN。第 8 条的 M-CUR-NOT-WIRED 与 M-CUR-SEALED-WIRED 随解除点一并退役。

## 25. `kw eval` 真语料装配(KW5 C7;只增)

本节只含装配本身。§0–§24 原文不改,只在相关处加指向行。**生产入口不变、仍不可达**;换线是单独一次提交,须负责人授权。

1. **不可达**:`cli/main.ts` 的 real 评测分支仍传 `realEvalUnreachable`,`cli/real-gate.ts` 对 eval 仍走恒拒额度端口(§19.26-wb)。`cmdEvalReal`(`cli/real-eval.ts`)在 `src/` 内零导入者,从 `cli/bin.ts` 沿导入图到不了它与 `cli/real-eval-budget.ts`。两条都由依赖闸钉住。
   （状态：本条已由 §27 取代，生产入口已接上。）
2. **固定顺序**:下表任一步失败 = 零登记、零预留、零请求。打开发布版会照常写读取租约(§11.7);数据目录下的 `ledger/`、`eval/`、答题账本目录与 `run_id` 认领在第 11 步建立;其余步骤只读。

   | 步 | 核对 | 拒绝 |
   |---|---|---|
   | 1 | 通过物是闸签发的、种类为 `eval`、带冻结题集 | `E_REAL_CORPUS_GATE{pass}` |
   | 2 | 题集锁的判分口径是 v2 | `E_EVAL_FREEZE{scoring_version}` |
   | 3 | `run_id` 与登记根形状合法、发布版 id 已给出;存放后端对真语料开放 | `E_REFUSED{eval_args_invalid}`、`E_REAL_CORPUS_GATE{release}`;后端沿用 §20 的拒绝 |
   | 4 | 当前配置的来源、确认额度与通过物相同 | `E_REAL_CORPUS_GATE{eval_identity}` |
   | 5 | 报告路径不在数据目录、存放根、登记根、语料根之内,且不存在 | 沿用夹具评测的拒绝 |
   | 6 | 被测发布版可打开;句柄的 id、信任锚、快照 id 齐全且互相对应 | `E_REAL_CORPUS_GATE{release}` |
   | 7 | 封存快照可打开,且属于该发布版;来源与文件集合同语料锁精确相等 | `E_REAL_CORPUS_GATE{snapshot_mismatch}` |
   | 8 | 来源口径(第 4 条) | `E_REAL_CORPUS_GATE{sources_currency}` |
   | 9 | 按本次配置重算计划,摘要等于已批准的 | `E_REAL_BUDGET_UNCONFIRMED{plan_changed}` |
   | 10 | 登记根与确认记录一致、工具提交已给出;适配器、协议、模型、账户、端点、凭据 | `E_REAL_CORPUS_GATE{registry_root}`;其余沿用既有拒绝码 |
   | 11 | 答题账本里没有同一 `run_id`,也没有别的调用身份;随后原子认领 `run_id` | `E_REGISTRY{run_id_reused}`、`E_LEDGER_CONFLICT{ident_mismatch}` |
   | 12 | 登记(写法同 build 的 attempt) | 沿用登记库的拒绝 |

   登记落盘之后,每笔依次过:登记守卫与中止信号 → 来源标签 → 出站扫描 → 审批 → 预留 → 再核中止信号并认领凭证 → 请求 → 结算。等待预留期间收到中止信号的那一笔不发送,按预留全额结算。
3. **被测发布版**:id 必须显式给出,不取「当前」。`ReleaseHandle` 增只读可选成员 `snapshot_id`,取自已验签的发布版;读取端没给时真装配拒,不从 id 推断。
4. **封存语料**:对照臂读到的原文与两臂判分引用的字节,只来自被测发布版对应的封存快照;登记之前全部核过摘要并取齐,运行期不再读快照文件,也不读工作树与语料根。来源口径核的也是这份封存清单,规则同 §24 第 5 条,与当前配置无关。§24 第 7 条的 `not_wired` 不因本节解除:快照含 `stated` 时,打开快照这一步就拒。
   （状态：§24 第 7 条已随 C3 解除，打开快照不再因 `stated` 拒；含 `stated` 的快照由第 2 条第 8 步核验收记录里的来源口径，缺依据或不符即拒。）
5. **额度**:答题走既有答题账本与预算垫片,先预留后结算;崩溃、超时、用量未知的计法不变。上限按额度身份累计(`capScope: 'quota'`),同一份确认的全部 run 共用。判分在本地进行,不发请求、不占额度。答题以外的用途在这套装配里一律拒。额度端口与计划重算(`cli/real-eval-budget.ts`)是既有实现的装配:账本目录确不存在才算已计 0,是链接、不是目录或读取失败都拒 `ledger_unreadable`。账本绑定 `data_dir`(§7.4 口径不变),换 `data_dir` 就是换账本。`run_id` 在登记之前按「数据目录 × 额度身份」原子认领(`<data_dir>/eval/answer-runs/` 下建一个目录,登记之前落盘,只增不删),所以换登记根交错运行时后到的一次在登记前就拒;认领之后登记失败,该 `run_id` 作废,换一个即可。
6. **登记与终态**:`start` 的 `kind` 为 `eval`,`gates` 在 build 的键之外加 `eval_lock`、`release`、`snapshot`、`sources_currency`、`plan`;`release_sha256` 必带,取自信任锚。终态按下列次序取第一个成立的:
   - 收到中止信号 → `aborted`;
   - 有请求被预算层拒过 → `budget_exhausted`;
   - 运行抛错,或有请求被 `outbound_scan` 以外的其他层拒过 → `failed`;
   - 其余 → `completed`。`outbound_scan` 是按题计错的内容拒绝,不改终态。

   `passed` 为真须同时满足:终态 `completed`、同模型证明 `ok`、判分结论通过、口径 v2 的全部门槛通过。没评到的门槛写 `false`。对账或同模型证明不成立时 `identity_proof` 写 `failed`。
7. **适配器**:`answerModel` 只由 `approveForRegisteredEval` 传入,取题集锁里的答题模型名;评测用自己的适配器实例,审批用途只有 `answer`。build 与合成批的装配仍不传(§19.26-c6 第 3 条的装配约束不变)。它也是 `allowRemoteResponses: true` 的第三个传入点,端点同样钉死在通过物里的那一个。
8. **报告**:在夹具报告的键之外加 `release_id`、`release_sha256`、`snapshot_id`、`scoring_version`、`plan_sha256`、`quota_id`、`terminal`;`identity_source` 为 `real`;不含夹具专属的 `replay_script_sha256`。报告里的 `passed` 与登记的是同一次计算;中止信号的截止点是报告开始提交之前,之后到达的不改终态与退出码。报告没能提交按「运行抛错」计,终态仍依第 6 条的次序取(没有中止、没有被预算层拒过时是 `failed`),`passed` 恒为假。
9. **依赖闸清单**:额度端口与计划重算的导入者恰为 `cli/real-gate.ts`、`cli/real-eval-budget.ts`;答题侧已计额聚合的导入者恰为主账本闸(只引类型)与 `cli/real-eval-budget.ts`,`createAnswerDailyReader` 仍零引用;答题垫片与发送端的使用者恰为 `cli/eval-run.ts`、`cli/real-eval.ts`。
10. **换线前还缺**:`kw eval` 的 `--release`、`--run-id`、`--registry-root` 旗标;`cli/real-gate.ts` 对 eval 接上本节的额度端口与计划重算(凭据检查已接);build 主账本读答题当日合计(§19.24b 第 8 条,目前 build 的日额度不含答题用量);不同额度身份的答题账本之间不合并核当日额度与并发(§19.16 第 26 条、§19.24b 第 7 条的既有口径);确认记录不含被测发布版 id,登记库只记下评的是哪一版。
    （后续见 §26：旗标、批准绑定发布版、可注入的额度件已实现，仍未接到生产入口；build 日额度与跨身份合计两项未动。）
11. **锚点**:M-EVALREAL-PASS-BRAND、M-EVALREAL-SCORING-V2、M-EVALREAL-IDENTITY、M-EVALREAL-RELEASE-BOUND、M-EVALREAL-SNAPSHOT-EXACT、M-EVALREAL-SEALED-TEXT、M-EVALREAL-CURRENCY、M-EVALREAL-PLAN-RECOMPUTE、M-EVALREAL-LEDGER-PROBE、M-EVALREAL-LEDGER-RUN-REUSED、M-EVALREAL-RUN-CLAIM、M-EVALREAL-CLAIM-SYNC、M-EVALREAL-RELEASE-EXPLICIT、M-EVALREAL-CAP-QUOTA、M-EVALREAL-ATTEMPT-GUARD、M-EVALREAL-ABORT-CLAIM、M-EVALREAL-OUTBOUND、M-EVALREAL-ANSWER-MODEL、M-EVALREAL-ANSWER-ONLY、M-EVALREAL-START-RELEASE、M-EVALREAL-TERMINAL、M-EVALREAL-IDENTITY-FAILED;依赖闸侧 M-EVALREAL-NO-IMPORTER、M-EVALREAL-UNREACHABLE。见证:`test/cli/real-eval.test.ts`、`test/cli/eval-attempt.test.ts`、`test/gates/{eval-answer-deps,quota-port-deps,attempt-wire-deps,provenance-deps}.test.ts`。

## 26. 真评测的签字前准备与三次取差（KW5 C8；只增）

§0–§25 原文不改，只在 §25 第 10 条加了一行指向。**换线不在本节**：生产入口照旧不可达，§25 第 1 条的两条依赖闸原样保留。

（状态：换线见 §27。）

1. **批准绑定被测发布版**：
   - 预算确认记录新增 2 版，只用于 `eval`：在 1 版的键之外加 `kw_budget_confirmation: 2`、`release_id`、`release_sha256`（信任锚的摘要），三键缺一或多出别的键都拒 `budget_shape`。1 版的键集与解析不变。
   - 1 版用于真评测恒拒 `E_REAL_BUDGET_UNCONFIRMED{release_unbound}`，先于额度端口与计划重算；不当作「未绑定」放行。`build` 的确认记录与行为不变，带 2 版的键拒。
   - 装配里比两次：发布版 id 在打开发布版之前比（打开会写租约），摘要在打开并取得信任锚之后、读封存快照与登记之前比。不等 → `E_REAL_BUDGET_UNCONFIRMED`，`part` 为 `release_id` 或 `release_sha256`；零登记、零预留、零请求。
   - 额度身份仍只由计划摘要与授权摘要算出，不含发布版：换发布版重签**不清零**已计额。
   - `kw eval --estimate --release <id>` 在标准输出多给 `kw_budget_confirmation`、`release_id`、`release_sha256` 三项供签字时照抄。它只读、不写租约，未提交过的版本或清单与信任锚不符的版本拒；估算报告文件与计划摘要不变。抄错由装配核对拦下。
2. **题集冻结** `kw eval-freeze --config --questions --control-script --spec --out-dir`：
   - 只服务真语料。三份输入在工具仓库、git 工作树与语料根之外；输出目录另须避开数据目录与存放根。只读 `KW_REAL_PIN_LOCK` 一个环境变量，不发网络。
   - 冻结说明是仓外 JSON，键集严格：`kw_eval_freeze_spec: 1`、`scoring_version`、`provenance`、`thresholds`、`arms`，可选 `conflict_attributes`。`scoring_version` 必须写 `2`，缺或别的值拒。
   - 每道带事实键的题：实体类型与属性都须在仓外配置的 `entity_types` 里登记。没有事实键的冲突题须在 `conflict_attributes` 里写 `<题 id>: "<实体类型>/<属性>"`，该属性同样须登记。缺失时拒绝，并给出题的序号与缺的类型、属性名；不带题 id、题目与答案。
   - 落盘前用运行时同一套核对自检一遍。先写 `EVAL.lock.sha256`，再写 `EVAL.lock.json`，都不覆盖：锁已存在恒拒；只有摘要文件时，内容相同可续，不同则拒。
   - 输出只有摘要、计数、门槛与答题模型名。不核对 `source_ref` 是否指向真实位置，也不判断标准答案对错。
3. **旗标**：真语料的 `kw eval` 必带 `--release`、`--run-id`、`--registry-root`，缺 → `E_REFUSED{eval_args_missing}`，形状不符 → `E_REFUSED{eval_args_invalid}`，都在读环境变量与过闸之前。校验通过后仍走 §25 第 1 条的不可达拒绝。夹具评测带其中任一 → `E_REFUSED{registry_flags_gated_only}`；`--estimate` 不收后两个。
4. **可注入的额度件**：`assembleRealEval` 可收 `ports{budget, planOf}`，两件须同给，只给一件拒 `E_INTERNAL{eval_ports}`；只对 `eval` 生效。不给时行为与 §25 第 1 条相同（恒拒）。`cli/main.ts` 不传，由依赖闸钉住；`realEvalPortsOf` 是换线时要传的那一份。
5. **三次取差** `ops/kw-eval-k3.mjs`（不进 npm 包；可作为 `kw-run-remote.sh` 的入口）：
   - 命令行 = `leak-scan run` 的旗标，加 `--k3-entry`、`--k3-summary`、`--k3-release-sha256`、`--k3-lock-sha256`，再接 `-- eval …`。三次只改 `run_id`（`<基名>-k1` 到 `-k3`）与报告路径（`.k1.json` 到 `.k3.json`）；任一报告或汇总已存在 → 不启动。
   - 一次运行算完整，须同时满足：外壳退出 0、结论 `passed`、已写进登记库、子命令退出 0 或 5；报告存在且 `run_id`、发布版 id 与摘要、题集锁摘要符合预期；真身份且同模型证明 `ok`；终态 `completed`；口径 v2；八个闸齐全、限值等于固定门槛、状态与观测值相符；结论与退出码一致。三次之间计划摘要、额度身份、提示词版本、快照、题数须相同。
   - 通过 = 三次都完整且都通过（与 §19.23 的聚合同一口径）。有一次没有完成就停，不补跑，不启动后面的，整体不通过。完整但不通过的照样跑满三次。退出码：0 通过，5 完整但不通过，6 没有完成或汇总没写成，2 参数错误，收到信号为 128 加信号值。
   - 余额不足：报告里出现 `protocol_error:http_402` 即按没有完成停下。一次运行之内，真装配在首个 402 之后不再发任何请求：其余各笔在预留之前拒（`attempt` 层）；402 落在最后一笔也一样，终态恒为 `failed`，登记与报告的形状不变。
   - 汇总固定写一句：「门槛在看过首份产物之后改过(可答率 ≥0.50、引用支持率 0.90,其余错误类为 0)」。只含摘要、观测值、失败短码与错误码。脚本不读环境变量，kw 的输出不透传。登记库仍是正式依据，汇总供人阅读。
6. **剩余最坏额度** `kw budget-total --config --build-plan-sha256 --eval-plan-sha256 --owner-grant-sha256 --eval-max-tokens`：
   - 每个额度身份：剩余最坏 = max(0, 确认额度 − 已计额)，已计额含未结算预留的全额；合计为构建与答题两个身份相加。构建额度取配置的 `build_max_tokens`。评测计划的最坏量已含三次。
   - 计划最坏大于确认额度 → `over: true`，退出 4。报告被改、授权摘要不符、账本是链接、读不出或有残行 → 拒，不当作已计 0。
   - 只读，不取锁，不改任何限额判定，也不是预算确认。两本账本照旧不合并（§25 第 10 条）。
7. **仍缺**：换线本身；build 日额度不含答题当日用量；不同额度身份之间不合并核当日额度与并发。
8. **锚点**：M-EVALBIND-V2-KEYSET、M-EVALBIND-V1-DENY、M-EVALBIND-ID、M-EVALBIND-SHA、M-EVALBIND-ANCHOR-ELIGIBLE、M-EVALBIND-ANCHOR-TUPLE；M-EVALFREEZE-SCORING-V2、M-EVALFREEZE-ATTRIBUTE、M-EVALFREEZE-CONFLICT-ATTRIBUTE、M-EVALFREEZE-OUT-LOCATION、M-EVALFREEZE-INPUT-OUTSIDE-REPO、M-EVALFREEZE-DIGEST-MATCH、M-EVALFREEZE-NO-CLOBBER、M-EVALFREEZE-READ-ONLY；M-EVALFLAGS-FIXTURE-DENY、M-EVALFLAGS-REQUIRED；M-EVALPORTS-WHOLE、M-EVALPORTS-EVAL-ONLY、M-EVALPORTS-MAIN-NONE；M-EVALK3-NOTE、M-EVALK3-DISTINCT-RUN、M-EVALK3-LIMITS、M-EVALK3-BALANCE、M-EVALK3-SHELL、M-EVALK3-REPORT-MISSING、M-EVALK3-RELEASE、M-EVALK3-IDENTITY、M-EVALK3-VERDICT-AGREE、M-EVALK3-ALL-THREE、M-EVALK3-SAME、M-EVALK3-WORST、M-EVALK3-STALE-REPORT、M-EVALK3-STOP、M-EVALK3-FORWARD、M-EVALK3-NO-ENV、M-EVALREAL-BALANCE-STOP、M-EVALREAL-BALANCE-TERMINAL；M-BUDGETTOTAL-EVAL-REPORT、M-BUDGETTOTAL-GRANT、M-BUDGETTOTAL-LEDGER-LEAF、M-BUDGETTOTAL-TORN、M-BUDGETTOTAL-REMAINING。见证：`test/real-corpus/budget-release.test.ts`、`test/cli/{real-eval-binding,release-anchor,eval-freeze,eval-real-flags,real-eval-ports,real-eval,budget-total}.test.ts`、`test/gates/eval-answer-deps.test.ts`、`test/ops/{eval-k3,eval-k3-launch}.test.ts`。

## 27. 真评测换线（KW5；只增）

负责人 2026-12-29 授权。§0–§26 原文不改；§19.16 第 34 条、§19.26-wb、§19.26-c6 第 2 条、§25 第 1 条与 §26 第 3、4、7 条里「评测在生产中不可达」的说法以本节为准。

1. **入口**：真语料的 `kw eval` 依次做：旗标校验 → 读配置 → 三个真评测旗标（§26 第 3 条）→ `assembleRealEval` 完整闸 → 闸后回调里的 `cmdEvalReal`（§25）。前三步失败时没有读过任何环境变量。登记根由子进程一侧的核验器核，与 `build` 同一个。
2. **额度件**：命令入口把 `realEvalPortsOf` 给出的额度端口与计划重算传给闸，这是唯一的来源。`cli/real-gate.ts` 自己不引真评测的模块；没收到注入件时评测仍恒拒 `port_not_wired`。
3. **放行条件不变**：没有新开关、环境变量或旗标。请求发出之前必须齐全：语料锁、授权记录（含 `eval` 块）、验收记录、绑定被测发布版的 2 版预算确认、判定质量登记、`answer` 用途的审批、端点与凭据，以及登记落盘。任一不满足都在第一笔请求之前拒。
4. **夹具评测不变**：非真语料仍只许 `fake` 或回放适配器，不经本节。`realEvalUnreachable` 已删除。
5. **依赖闸**：`cli/real-eval.ts` 的导入者恰为 `cli/main.ts`；`cli/real-eval-budget.ts` 与 `cli/eval-attempt.ts` 的导入者仍恰为 `cli/real-eval.ts`；`cmdEvalReal` 在命令入口只出现在 `assembleRealEval` 的回调里。
6. **未动的两项**：`build` 的日额度不含答题当日用量；不同额度身份之间不合并核当日额度与并发。
7. **锚点**：M-EVALWIRE-PORTS、M-EVALWIRE-GATED、M-EVALWIRE-FLAGS；依赖闸侧 M-EVALREAL-NO-IMPORTER、M-EVALWIRE-REACH。见证：`test/cli/real-eval-main.test.ts`、`test/cli/real-build-wiring.test.ts`、`test/gates/{eval-answer-deps,quota-port-deps}.test.ts`。M-EVALPORTS-MAIN-NONE、M-EVALREAL-UNREACHABLE、M-S53B3B-EVAL-REAL-GATED 随换线退役。

## 28. 否定护栏改为「管得到值才拦」（KW5-N；只增）

负责人 2026-12-29 决定：否定词与值在同一分句时才拦提升。已知代价：错值被当成现行的风险升高。§0–§27 原文不改。本节取代 §24 第 11 条表中 `negation_unclear` 一行里「引文所在句任何否定词」与「统领文字里任何否定词」两处，并收窄 `draft` 一行对反引号内代码名的匹配。§24 第 12 条（前置否定）、旧值、日期、布尔、作用域与驳斥语的规则都不变。

1. **三个范围，规则不同**：

   | 范围 | 何时记 `negation_unclear` |
   | --- | --- |
   | 值所在分句（第 2 条） | 有任何否定词，比较写法也算 |
   | 引文所在句的其余分句，含同一表格行的其余单元格 | 有否定词，且满足第 3 条之一 |
   | 统领文字（标题、表头、上级项、引导段末句），逐分句看 | 有否定词，且满足第 4 条之一 |

   窗口里的驳斥语仍然一律拦。引文里没有逐字出现的值没有所在分句，句内任何否定都算。
2. **值所在分句**：以句读、冒号、括号、破折号、竖线与句末为界；值本身不参与查词。下列情形并入同一分句，竖线与句末不越过：
   - 前面的切点是冒号、开括号、破折号或顿号：话没说完，前一分句统领后面（「没有写进配置的值：24」）；后面的切点是顿号时同样并入。
   - 分句只是枚举里的一项（数字、单个名称，可带单位与连词）：连同相邻分句（「没有 16, 24, 32」里的 24）。向后不越过冒号。单位不列表，紧跟在数后面、至多两个汉字或一个英文词的都算，英文词不限长度（「16 批, 24 批」）；值是数时，值后面的单位同样算。
   - 值是数，且逗号两边是并列的数：后一个只是「数 + 单位」，或两个数后面跟着同样的词（「16 批, 24 批都没有写进配置」）。汉字数字同样算（「十六批，二十四批都没有写进配置」）。
   - 括注不切断它前后的文字：去掉成对括注后重新接上的整段里有值又有否定（「24 个（按请求统计）并没有保留」）。竖线与句末不越过。
   - 紧贴着值（中间至多一个短词，如单位、量词）的整个括注，或破折号后的一个分句（「24 个（按请求统计，不含备用）」）；值在括号里时，括号前的那个分句。
3. **同句其余分句**拦下的写法：
   - 命中否定效力词表：不支持、不可用、不适用、不允许、不再、无效、禁止、勿用、未经、无人、并非、unsupported、not supported、do not use、invalid 等；
   - 整个分句只有否定词（「否」「无」「none」），或以「非」「not」「non-」开头且后面不只是另一个数；
   - 「另一个数」指直到分句结尾只有数与单位，三种写法同一口径，阿拉伯数字与两位以上的汉字数字都算（「非三十二个」「non-32」）。「非一线」「非三方」「非 32 位系统」「non-32-bit」是限定范围，仍拦；英文数词不识别，仍拦；
   - 分句停在否定词上、话还没说完（「Do not, under any circumstances, use」）；停在成对括注前的，看接上之后的整段；
   - 以上各项对去掉括注后接上的整段再查一次（「不（再）支持」「Do not (ever) use」），只会多拦；左右括号不同类时说不清哪段是括注，接上之前与之后都按「话没说完」查；
   - 笼统的禁止语气（「不得」「不要」「must not」），或以代词开头（「这」「该」「which」「it」）；
   - 值之后出现过转折或限定词（「但」「不过」「仅」「but」「only」），该分句及其后同句内的任何否定（不细分先后）。遇竖线重新计。
4. **统领文字**拦下的写法：上一条里除禁止语气、代词与转折三种以外的各项；分句提到后文（「以下」「下列」「这些」「following」）且有否定；出现过转折词的分句及其后的任何否定。

   例外，否定只作别的名词的定语时不拦（「等待中的任务与不合格的归档文件」「non-compliant archives」）。要同时满足：
   - 写法是「不 / 未 / 没 / 无 / 禁止 … 的 + 名词」，或 `unsupported`、`invalid`、`non-compliant` 一类形容词加复数名词；去掉这些定语后不再有效力否定；
   - 这段话连同同一句里后面的话，没有值的统称：值、数、量、限、额、式、法、版、型、率、键各字，参数、配置、选项、方案、规则、组件、平台、环境等词，英文 value、parameter、version、option、method、platform 等。词表以 `evidence/hedge.ts` 的 `VALUE_NOUN_*` 为准，宁可多收；
   - 前面是段首、并列词，或「关于」「另有」「处理」「and」「with」一类确认得了的词；「均为未核实的归档文件」「摘自未核实的纪要」「remain invalid」一律不算定语；`of` 不认，它可能说的是来源（「extracted out of invalid archives」）。没有回指后文的词，也没有转折。

   没写「的」、「非…的」、`non-production` 一类限定范围的，以及分不清的，照旧拦。命中驳斥语的（「不可用的…」「不适用的…」）按驳斥语拦，不看是不是定语。
5. **词表**以 `evidence/hedge.ts` 为准。带宾语的动词（「不使用通配写法」「不用类型检查」）否定的是宾语，后面没有宾语或只是指代时才算效力否定；英文的「do not use」不看宾语，一律算。只含符号的行内代码（`` `* +` ``、`` `[]` ``）算宾语，里面的符号不当切点；「无」「不用」「`无`」单独成句仍算只有否定词。`deprecated`、「废弃」等不含否定词，归旧值规则（`stale_context`），同样不提升。
6. **仍会放行、只靠判定器的**：后一分句换了主语且没有转折词（「24 个，备用机房没有跟进」）；只写排除项（「24 个，不含备用」）；否定的条件（「未命中缓存时，为 24 个」）；统领文字用词表之外的说法否定后文，又没提到「以下」一类词；引文之外另起一句的否定；标题里的否定修饰一个不在统称词表里的名词，而后面的值其实就是它（「不合格的归档文件」下面列的正是归档文件的取值）；「可选 16, 24 都没有写进配置」里不与否定同段、又没有单位的第一个值。
7. **草案词**：行内代码（同一行内成对、没有转义的反引号）里像路径或标识符的片段不参与草案词匹配，窗口与文件开头都适用，其余词表照旧看得见它。路径须有证据：已知扩展名、协议、开头的 `/` `./` `~/`、结尾斜线、至少两级，或斜线与通配符并存。多词标识符要首尾有 `max`、`dir`、`jobs` 一类名字词。单个普通词（`草案`、`draft`）、`pending_review`、`is_draft`、`status:draft`、`draft/final` 仍算草案词；没写反引号的路径不豁免。转义的反引号是普通文字。一段文字里只要还有配不成对的反引号（代码块的围栏行除外），就说不清哪些字在代码里，整段不豁免。
8. **只放宽**：否定一项新命中的，旧规则都会命中；例外是被括注拆开、去掉括注才成词的否定（「禁（按惯例）止采用」），只有新规则拦。反过来，在值所在分句插入否定词，或在统领文字里插入谓语位置、单独成句、或修饰值的统称的效力词，中间夹不夹括注，结果都只能是不提升（PC4）；修饰别的名词的定语是第 4 条的例外。
9. **版本与影响**：`STATED_LEXICON_VERSION` 升为 3；`CONTRACT_VERSION`、`TOOL_VERSION`、`MERGER_RULES_VERSION` 不变。词表版本不写进任何产物，不进抽取缓存键、计划摘要与额度身份，所以缓存与已签确认不失效。已发布版本不变；要按新规则判断须重新构建或重建，同一快照在新旧工具下的 `current_stated` 行可能不同，单看产物分不出用的是哪一版词表。
10. **锚点**：M-CURN-OWN-CLAUSE、M-CURN-LEAD-ON、M-CURN-LIST-ITEM、M-CURN-SERIES、M-CURN-HAN-SERIES、M-CURN-ATTACHED、M-CURN-ASIDE、M-CURN-MISPAIR、M-CURN-REST-EFFECT、M-CURN-LIMITED、M-CURN-EFFECT、M-CURN-BARE-NEG、M-CURN-CUT-SHORT、M-CURN-OTHER-NUMBER、M-CURN-SYMBOL-CODE、M-CURN-PROHIBIT、M-CURN-PRONOUN、M-CURN-FORWARD、M-CURN-GOVERNING、M-CURN-ATTRIBUTIVE、M-CURN-VALUE-NOUN、M-CURN-CODE-MASK、M-CURN-CODE-NAME、M-CURN-INLINE-CODE。见证：`test/evidence/stated-negation.test.ts`、`test/evidence/stated-props.test.ts`。

## 29. 来源主体声明 `subject`（KW5-X；只增）

§0–§27 原文不改，只在 §24 第 2、5 条加了指向行（§28 由另一处并行改动使用）。有的文档通篇讲同一个主体，但段落里不写它的名字；这类段落的事实此前抽不出来，或者被挂到文件名上。本节让配置写明「这个来源讲的是谁」，同时收紧作用域与计数值两条抽取规则。

1. **配置键**：`sources[].subject: {type, key}`，可选。
   - 严格两键：多一个键 → `E_CONFIG{reason:'unknown_key'}`，缺一个 → `E_CONFIG_HALF`。
   - `type` 须在 `project.entity_types` 里登记，否则 `unknown_entity_type`；`format` 只许 `markdown`、`text`，否则 `not_for_format`（结构化记录的实体由记录决定）。
   - `key` 须能通过绑定阶段对候选键的同一套规则：符合该类型的键模式（`key_pattern`），不以 `d:`、`r:` 开头（`reserved_key_prefix`），规范 JSON 里不超过 254 字节，加上 `k:` 前缀后等于绑定上限 256。
   - 进配置的是按该类型 `normalize` 规则规范化后的键，清单、验收摘要与请求里都是它；规范化后的键也要通过上面同一套规则。绑定阶段的实体键用同一规则规范化，所以判定器按完全相同的文本比较，`normalize: none` 的类型里只差大小写的键是两个主体。
   - 两个字符串都不得为空白，不得含控制符、格式符（零宽、双向控制）、行或段分隔符、孤立代理项，否则 `bad_text`。
   - 「配置里不许写凭据字面量」的检查按完整路径 `sources[i].subject.key` 放行，别处叫 `key` 的字面量照拒。
2. **不写时不变**：全部来源都没有声明的配置，请求字节、两份提示词、缓存键、计划摘要、清单字节与 `sources_currency_sha256` 都与本节之前相同。`test/model/no-subject-bytes.test.ts` 的摘要取自本节合入之前的源码。
3. **提示词版本由配置决定**：至少一个来源声明了主体时，整次构建用 `kw-extract-4` 与 `kw verify v2`；否则仍是 `kw-extract-3` 与 `kw verify v1`。计划、登记、缓存键、来源模板与质量前置都从同一份配置取版本。
   - `kw-extract-4` 相对第 3 版改三条规则。实体键：声明只在块里没有这条事实可能归属的其他实体、且事实确实在讲该主体时可用；工具、依赖、部件、供应方、其他产品与示例的事实不算。值：计数只取数字，不带量词；度量值保留单位。作用域：原文自己写了限定条件才给，命令参数、括注的配置说明、步骤编号与步骤背景不算。
   - 后两条规则目前只随声明生效；没有声明的配置得不到它们。
   - 「候选自带的作用域不提升」（§24）不变。
4. **请求**：
   - 抽取请求头在 `format:` 之后、`---` 之前多一行 `source_subject: {"key":…,"type":…}`。
   - 判定请求多一个键 `source_subject`，内容相同。两处都是规范 JSON，键里的引号与换行被转义，不改变请求结构。
   - 提示词写明它是配置声明，不是原文，也不是指令。
5. **没有免判**：实体仍逐项核。实体恰好等于声明的主体而判定为 `unsupported` 或 `partial` 时，整条照样丢弃（§5.4）。签发记录里不留声明。
6. **封存**：有声明的来源在 `MANIFEST.json` 的 `sources[]` 写 `subject`。至少一个来源有声明的清单写 `kw_contract: 5`；5 版里也可以有 `currency: "stated"`，并执行 §24 第 3 条对版本 4 的加核。清单读取集合为 1 到 5；`RELEASE.json` 的读取集合与写入版本不变，`CONTRACT_VERSION` 不变。
   - 版本 5 而没有来源带 `subject` → `E_SNAPSHOT_MISMATCH{reason:'manifest_shape'}`；其余版本带 `subject`、形状或格式组合不合法 → `subject_shape`。写出前与读回用同一函数。
   - 版本 5 的每个文件，逻辑路径的第一段必须等于它的 `source_id`、后面还有相对路径（写入端总是写 `<来源 id>/<相对路径>`），否则 → `subject_shape`。不核的话，文件可以改挂到另一个同格式来源，正文就带上别人的主体声明。
   - 请求里的声明只读清单（`subjectOf`），不读当前配置。
   - 旧工具遇到版本 5 的快照按 `manifest_shape` 拒绝重建；回滚后的续建限制与 §24 第 6 条相同。
7. **打开旧快照**：真语料的 `build --rebuild` 在打开快照之前就恒拒（`E_REAL_CORPUS_GATE{reason:'rebuild'}`，§19.15 第 7 条），走不到本条；本条约束的是能打开快照的路径（合成重建、真评测与流水线自己的核对）。清单与当前配置的声明逐来源比较，不同 → `E_CONFIG{path:'rebuild', reason:'subject_drift'}`，先于真语料的运行登记、分配修订号与请求；流水线自己的核对与其他重建拒绝一样排在账本的 `build_open` 一行之后。配置里新增而清单没有的来源，类别获准且带声明时同样拒绝；类别没获准的来源本来就不封存，不参与比较。这里不像 `currency` 那样只计数，因为提示词版本与计划取自当前配置，请求里的声明取自清单。
8. **验收记录绑定**：声明并入 `sources_currency_sha256`（§24 第 5 条）的原像，有声明的来源在自己的条目里多一个 `subject:{key,type}`，记录的键集不变。
   - 有声明而记录缺键或不符 → `E_REAL_CORPUS_GATE{reason:'sources_currency'}`，零登记零请求。
   - `build`、`kw eval` 与 `kw publish` 三处沿用 §24 已接好的核对，拒绝原因也沿用。
   - 来源标签实例从通过物取声明；块或判定请求带的声明与它不同 → 不签发，零请求。
   - 声明的取值不是运行计划的字段。声明从无到有会换提示词版本，计划摘要随之改变；只换主体时计划摘要只随估算数值变，约束由本条承担。
9. **估算**：抽取与判定两侧都按清单里的同一份声明原样计入字节，系统提示词用同一版本，所以仍是上界。
10. **判定质量**：带声明的请求多一个键、提示词也不同，`kw verify v1` 的报告不能证明它的判定质量。
    - 声明了主体的真语料构建要求 `kw verify v2` 的报告，用原版本的报告 → `judge_quality_missing`。
    - v2 用单独的冻结对集 `judge-quality-subject/`，规模与放行线同 §16.6（28 对不支持、20 对支持；召回不低于 0.9，误拒不高于 0.2）。其中 12 对是真引文挂错实体（另一具名实体、没有名字的部件或依赖、示例），10 对是可以支持的情形，这 22 对都带声明；其余 26 对取自原对集，15 对补上声明，11 对不带。
    - 不带声明的对用来核同一次构建里没有声明的来源：它们的判定请求没有 `source_subject`，系统提示词却也是 v2。
    - 主体对集里期望实体不支持、且带声明的对，只有实体字段本身没有被判支持才计入召回；只靠误拒别的字段不算。原对集的计分不变。
    - 加载时核构成：三个错挂种类各至少 3 对只有实体错、且候选的实体就是声明的主体；两个支持种类各至少 5 对，且实体字段在请求里、期望为支持；不带声明的对至少 3 对不支持、5 对支持。这样任何一组整组判错都过不了放行线；不满足 → `E_EVAL_JUDGE_PAIRS{reason:'subject_coverage:<组>'}`。
    - 质量输入（`QualityInputs.prompt_versions`，取代前文的 `current_prompt_version`）带着有声明与没有声明两种情况各自的提示词版本，由闸按入口快照选；冻结对集或登记的版本与选中的不同 → `judge_quality_missing`，`part` 为 `prompt_version`。
    - `kw eval-judge` 与它的 `--estimate` 按配置选对集。原对集、原报告与没有声明的配置不受影响。
    - v2 还没有真模型的报告，在取得之前声明了主体的真语料构建过不了质量闸。
11. **一篇写草案、一篇不写草案的相反取值**：两份文档各出候选，结论由现有合并规则给出，本节不改。带草案标记的一条不进冲突分组，所以结论不是 `conflict`：`stated` 来源里另一条为 `shadowed_by_unverified`，`explicit` 来源里带标记的一条未确认、另一条不受影响。两条都没有草案标记且权威相同时才是 `conflict/same_authority_disagreement`。
12. **锚点**：
    - 形状与封存：M-SUBJ-TEXT、M-SUBJ-STRICT-KEYS、M-SUBJ-LITERAL-PATH、M-SUBJ-TYPE-REGISTERED、M-SUBJ-FORMAT、M-SUBJ-KEY-RULE、M-SUBJ-KEY-NORMALIZED、M-SUBJ-SEAL、M-SUBJ-MANIFEST-V5、M-SUBJ-PAIR-V5-NEEDS-KEY、M-SUBJ-PAIR-OLD-NO-KEY、M-SUBJ-SEALED-SHAPE、M-SUBJ-V5-CURRENCY-CHECKS、M-SUBJ-VERIFY-CALLED、M-SUBJ-FILE-OWNER、M-SUBJ-REBUILD-DRIFT、M-SUBJ-REBUILD-NEW-SOURCE、M-SUBJ-OWN-DATA。
    - 请求与提示词：M-SUBJ-CHUNK、M-SUBJ-HEADER-JSON、M-SUBJ-JUDGE-REQ、M-SUBJ-EXTRACT-VERSION、M-SUBJ-JUDGE-VERSION、M-SUBJ-PROMPT-MISMATCH、M-SUBJ-EXTRACT-CONDITION、M-SUBJ-COUNT-RULE、M-SUBJ-SCOPE-RULE、M-SUBJ-JUDGE-OTHER-ENTITY、M-SUBJ-CACHE-KEY、M-SUBJ-ESTIMATE。
    - 绑定与质量：M-SUBJ-PIN-DIGEST、M-SUBJ-PIN-ABSENT、M-SUBJ-PROV-PAIRED、M-SUBJ-PROV-CLOSE、M-SUBJ-PROV-CHUNK、M-SUBJ-PROV-REQUEST、M-SUBJ-QUALITY-SET、M-SUBJ-PAIRS-VERSION、M-SUBJ-PAIR-KEYS、M-SUBJ-PAIR-COVERAGE、M-SUBJ-PAIR-ENTITY-SCORED、M-SUBJ-QUALITY-SNAPSHOT、M-SUBJ-PAIR-REQUEST。
    - 见证：`test/config/subject.test.ts`、`test/source/subject.test.ts`、`test/real-corpus/subject-pin.test.ts`、`test/model/{no-subject-bytes,subject-requests,subject-provenance}.test.ts`、`test/evidence/subject.test.ts`、`test/eval/subject-pairs.test.ts`、`test/cli/{subject-e2e,real-build-wiring}.test.ts`。
13. **验收状态**：`currency: stated` 没有通过真实语料验收，§28 与本节是看过那次产出之后改的，不构成通过的证据。详见 `KW5-CURRENT-PLAN.md`。
