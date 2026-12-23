# kw setup gateway

这条命令把 `kw.yaml` 的模型网关部分配好并检查连通。规则见 `CONTRACT.md` §20.11。

最常用的一条命令(尖括号处换成你自己的取值):

```sh
kw setup gateway --config <kw.yaml 路径> \
  --account <账号标识> \
  --extract-model <模型名> --verify-model <模型名> --curate-model <模型名>
```

不写 `--config` 时依次取环境变量 `KW_CONFIG`、当前目录的 `kw.yaml`。

## 开始之前(需要手动做)

命令只补 `model` 段的缺项。整份配置的其余部分要先能通过校验,否则一个字也不写。

1. `kw init --name <项目名>` 生成骨架。骨架文件权限是 0600、目录是 0700,保持不变;配置不要放进 git 工作树。
2. 把 `sources[].root` 填成已存在的语料根目录。命令不代填。
3. `project.corpus: real` 时手动写入 `egress.real_corpus` 块,键集见 `CONTRACT.md` §19.2:`scope`、`lock`、`owner_grant`、`acceptance_record`、`budget_confirmation`、`judge_quality_report`。命令不代填。
4. `model.adapter` 须为 `gateway` 或 `claude-api`。`--fixture` 骨架用的是 `fake`,不需要本命令。

## 旗标

| 旗标 | 写入位置 | 说明 |
| --- | --- | --- |
| `--account` | `model.account` | 账号标识,字母数字开头,最长 64,只含 `.` `_` `-` |
| `--extract-model` | `model.models.extract` | 模型名 |
| `--verify-model` | `model.models.verify` | 模型名 |
| `--curate-model` | `model.models.curate` | 模型名 |
| `--answer-model` | `model.models.answer` | 可选,评测用 |
| `--endpoint-env` | `model.endpoint_env` | 放网关地址的环境变量**名**,缺省 `KW_ENDPOINT` |
| `--api-key-env` | `model.api_key_env` | 放访问凭据的环境变量**名**,缺省 `KW_API_KEY` |
| `--check` | 无 | 只检查,不写任何文件 |

取值旗标只补缺。配置里已有相同的值时跳过;已有不同的值时报 `field_differs` 并且不写,要改请手动编辑。传给取值旗标的内容会写进文件,所以只传账号标识和模型名。包含当前端点或凭据取值的参数会被拒(`value_refused`);环境变量还没设置时无法做这项比对。

## 输出与退出码

三步按顺序执行,已经完成的步骤记为 `skipped`,重复运行是安全的。全部完成退出码 0;任一步失败退出码 3(`E_SETUP_STEP`),并打印步骤号、手动操作和本文锚点。参数写错退出码 2。`--check` 不写文件,但环境变量齐全时仍会向网关发只读的模型查询。

<a id="gateway-config"></a>

## gateway.config 配置字段

检查 `kw.yaml` 的可信度和 `model` 段的字段,缺的补上,注释保留。写入方式是临时文件加改名,中断后原文件不变。进程被强制结束时可能留下 `kw.yaml.kw-setup-*` 临时文件,可以删除。

| reason | 处理 |
| --- | --- |
| `fields_missing` | `--check` 下表示有字段待写,去掉 `--check` 运行 |
| `config_not_found`、`config_unreadable` | 确认路径,文件须是可读的常规文件 |
| `config_unsafe_path` | 文件改 0600、目录改 0700,上级目录不得对他人可写 |
| `config_too_large` | 含补齐字段后不得超过 1 MiB |
| `config_invalid` | 改为严格 YAML,`model` 与 `model.models` 须是映射 |
| `config_changed` | 写入期间文件被改动,确认内容后重跑 |
| `adapter_not_supported` | `model.adapter` 改为 `gateway` 或 `claude-api` |
| `field_differs` | 手动改字段,或去掉对应旗标 |
| `value_refused`、`env_name_refused` | 检查旗标取值;端点变量名须形如 `KW_<名称>_ENDPOINT` 或 `KW_ENDPOINT` |
| `e_config_half` | 有字段缺失:`model` 段用旗标补齐,其余手动写 |
| 其他 `e_` 开头 | 整份配置的校验错误码,按「开始之前」逐项核对 |

<a id="gateway-env"></a>

## gateway.env 环境变量

在运行 kw 的 shell 里设置 `kw.yaml` 写明的两个环境变量:一个放网关地址,一个放访问凭据。取值不要写进 `kw.yaml` 或任何受版本控制的文件。命令无法替你设置,缺了就停在这一步,设好后重跑。

网关地址按 `model.adapter` 填写:`gateway` 的地址后面会接 `/models`(通常地址本身以 `/v1` 结尾);`claude-api` 的地址后面会接 `/v1/models/<模型名>`。两种都用 https 地址。

| reason | 处理 |
| --- | --- |
| `endpoint_env_unset`、`credential_env_unset` | 设置对应的环境变量 |
| `endpoint_invalid` | 地址须是规范的 http(s) 地址,不带用户信息和查询串 |
| `endpoint_insecure` | 用 https;http 只允许夹具语料访问本机回环地址 |

<a id="gateway-connectivity"></a>

## gateway.connectivity 连通与模型名

只做只读的模型清单或模型查询,不发送语料,不产生模型调用费用,最长等 30 秒。

| reason | 处理 |
| --- | --- |
| `unreachable` | 确认地址可达 |
| `unauthorized` | 换一个有效的凭据 |
| `bad_response` | 确认网关协议与 `model.adapter` 一致 |
| `model_missing` | 改成网关提供的模型名 |

## 真语料配置

`project.corpus: real` 的配置也能用本命令,规则见 `CONTRACT.md` §20.11 的 6c 订正。

- 命令只看 `model` 段,再把整份配置交校验。对语料根只确认目录存在,不打开、不列出语料文件,也不读 `egress.real_corpus` 指向的文件。
- 网关地址必须是 https,本机回环地址的 http 也不行。
- 命令跑完以后,`kw status`、`kw mcp` 等命令对这份配置仍然报 `E_REAL_CORPUS_GATE`(`cli_not_wired`)。这是预期行为,本命令不会放开它们。

## 成员自备端点

团队使用时,kw 不提供团队网关,也不新增团队限额;`model.budget` 是单机护栏,账本是本机项目级文件,不跨机器。每位成员用自己的端点和自己的额度(`CONTRACT.md` §21.7)。

- 端点与访问凭据只来自成员自己的环境变量,`kw.yaml` 里只写变量名;kw 不内置任何端点,团队之间不共享凭据。
- `model.account` 填成员在自己端点上的非密账号标识。
- 审批:每位成员为自己的端点写自己的 `egress.approvals`。`gateway` 适配器下即使只用合成语料,也要显式覆盖 `extract`、`verify`、`curate` 三个用途;`endpoint` 与实际地址逐字匹配(同一主机换路径须重新审批);`account` 等于 `model.account`;`expires_at` 距今不超过 366 天。存放到 ssh 另要一条 `purpose: storage` 的记录。一位成员的审批不对另一位成员的端点生效。
- 留存确认:`approved_by` 是确认过该端点数据留存条款的人,`approved_on` 是确认日期,由成员本人或负责人填写。审批只是记录,不证明供应商留存行为。换成自备端点不改变 `CONTRACT.md` §19 对真语料范围与端点事实的要求。
- 起点模板:源码仓库的 `packages/kw/examples/kw.member.example.yaml`(不在安装包内)。模板原样无法通过校验,需把空值逐项填完。

## 权限、撤销、删除、费用

- 本步骤的凭据只需要读模型清单的权限;之后构建与评测还需要模型调用权限。
- 撤销:在网关提供方停用该凭据,并从 shell 里清除环境变量。
- 删除:命令不在远端创建任何资源。删掉本机环境变量和 `kw.yaml` 里的 `model` 字段即可。
- 费用:连通检查不计模型用量;构建与评测按网关计费,上限由 `model.budget` 控制。
