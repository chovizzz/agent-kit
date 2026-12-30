# 安装 kw

本页给出三条路径:只用本机目录的 local 后端;几位成员共用一台 ssh 存放主机的 ssh 后端;版本放在 cloudflare 账号上的 cloudflare 后端。三条都从 `kw init` 开始,经 `kw build --estimate` 与 `kw build` 发布;后两条里其他成员用 `kw pull` 取到同一个版本。

文中尖括号是要换成你自己取值的占位,例如 `<tgz>` 是发布包文件的路径。示例项目名是 `demo`,配置在 `~/.kw/demo/kw.yaml`。

## 开始之前(手动做)

<!-- kw-manual: node22 -->
- 装好 Node.js 22 或更高版本(带 npm)。低版本的行为见「Node 版本」一节。

<!-- kw-manual: npm-prefix -->
- npm 全局安装目录要对当前用户可写。不用 root 安装时,把它设到自己的 HOME 下,例如 `export NPM_CONFIG_PREFIX=~/.npm-global`,再把 `~/.npm-global/bin` 加进 `PATH`。

## 安装

从发布包文件安装,不需要访问 registry:

<!-- kw-step: install -->
```sh
npm i -g --offline <tgz>
```

从 npm 安装(首个版本发布之后可用):

<!-- kw-nowalk: registry-install -->
```sh
npm i -g @chovizzz/kw@<version>
```

确认版本:

<!-- kw-step: version -->
```sh
kw --version
```

输出一行 `kw <版本> (proto <P>, kw_contract <C>)`,与「版本对应」一节的表核对。

## 本机后端

用包里自带的合成语料和 `fake` 模型走一遍,不需要网关、不产生费用。

1. 生成配置。配置文件权限 0600、所在目录 0700,不要放进 git 工作树。

<!-- kw-step: init -->
```sh
kw init --name demo --fixture
```

2. 估算用量。超出 `model.budget` 时退出码 4,不发任何请求。

<!-- kw-step: estimate -->
```sh
kw build --estimate --config ~/.kw/demo/kw.yaml
```

3. 构建并发布。

<!-- kw-step: build -->
```sh
kw build --config ~/.kw/demo/kw.yaml
```

4. 查看当前版本,输出里有 `release_id` 与 `snapshot_id`。

<!-- kw-step: status -->
```sh
kw status --config ~/.kw/demo/kw.yaml
```

5. 用同一份快照重建,得到同一代的新修订号;已发布的旧修订不会被改写。

<!-- kw-step: rebuild -->
```sh
kw build --rebuild <snapshot_id> --config ~/.kw/demo/kw.yaml
```

数据都在 `~/.kw/demo/` 下(`store/` 是发布的版本)。

## ssh 存放主机

成员 A 构建并发布到存放主机,成员 B 从存放主机拉取同一个版本。存放主机的准备细节与报错处理见 `SETUP-ssh.md`,网关字段见 `SETUP-gateway.md`。

### 开始之前(手动做)

<!-- kw-manual: remote-account -->
- 存放主机上为 kw 建一个专用账号(下文用 `kwpub`),建好存放目录的上级目录 `/srv/kw`,属主是该账号、权限 0700。

<!-- kw-manual: remote-path -->
- 存放主机上用「安装」一节的命令装与成员相同版本的 `kw`,`kw` 与 `node` 在该账号经 ssh 登录后的 `PATH` 上。

<!-- kw-manual: ssh-trust -->
- 每位成员的 `~/.ssh/known_hosts` 里有存放主机的指纹,登录私钥放在默认身份文件(如 `~/.ssh/id_ed25519`)或已载入 ssh-agent;公钥加进存放主机该账号的授权列表。kw 以 `BatchMode=yes`、`StrictHostKeyChecking=yes` 连接,不会提示输入,也不会自动接受新指纹。

<!-- kw-manual: endpoint-env -->
- 成员 A 在运行 kw 的 shell 里设好两个环境变量:`KW_ENDPOINT` 放自己的网关地址,`KW_API_KEY` 放访问凭据。取值不写进 `kw.yaml` 或任何受版本控制的文件。端点与凭据由成员自备,审批与留存确认按 `CONTRACT.md` §21.7。

### 成员 A

按「安装」与「本机后端」第 1 步装好 kw 并生成配置,再手动编辑 `~/.kw/demo/kw.yaml` 四处。

在 `model:` 下,把 `adapter: fake` 和紧随其后的 `fake:` 三行换成这一行(其余字段由 `kw setup gateway` 补):

<!-- kw-edit: edit-model -->
```yaml
  adapter: gateway
```

在 `model:` 的 `budget:` 下,把单次调用上限 `call_max_tokens` 从 65536 提到 98304。`--fixture` 生成的缺省值按 `fake` 模型设定;换成网关后,每次请求的输入上界另含请求信封与服务端余量,最大的一次调用(整理调用)会超过缺省值,`kw build --estimate` 以退出码 4 结束,输出里 `over.call` 为 `true`。

<!-- kw-edit: edit-budget -->
```yaml
    call_max_tokens: 98304
```

把 `egress:` 下的 `approvals: []` 换成下面四条审批。前三条对应网关的三种用途,`endpoint` 与 `KW_ENDPOINT` 的取值逐字相同;第四条对应存放主机,`endpoint` 里的主机、端口、目录与 `storage.ssh` 相同。`expires_at` 距今不超过 366 天,`approved_by` 是确认过该端点数据留存条款的人。审批只是记录,不证明供应商的留存行为。

<!-- kw-edit: edit-approvals-a -->
```yaml
  approvals:
    - id: ap-extract
      purpose: extract
      adapter: gateway
      endpoint: "<gateway>"
      account: <account>
      categories: [docs]
      expires_at: "<expires_at>"
      approved_by: <approved_by>
      approved_on: "<approved_on>"
    - id: ap-verify
      purpose: verify
      adapter: gateway
      endpoint: "<gateway>"
      account: <account>
      categories: [docs]
      expires_at: "<expires_at>"
      approved_by: <approved_by>
      approved_on: "<approved_on>"
    - id: ap-curate
      purpose: curate
      adapter: gateway
      endpoint: "<gateway>"
      account: <account>
      categories: [docs]
      expires_at: "<expires_at>"
      approved_by: <approved_by>
      approved_on: "<approved_on>"
    - id: ap-storage
      purpose: storage
      adapter: ssh
      endpoint: "ssh://<host>:22/srv/kw/demo"
      account: kwpub
      categories: [docs]
      expires_at: "<expires_at>"
      approved_by: <approved_by>
      approved_on: "<approved_on>"
```

在文件末尾加上 `storage` 段,`<host>` 是存放主机的主机名:

<!-- kw-edit: edit-storage -->
```yaml
storage:
  backend: ssh
  ssh:
    host: <host>
    port: 22
    user: kwpub
    dir: /srv/kw/demo
    approval_id: ap-storage
```

补齐网关字段。配置里只写变量名 `KW_ENDPOINT`、`KW_API_KEY`,不写取值:

<!-- kw-step: setup-gateway -->
```sh
kw setup gateway --config ~/.kw/demo/kw.yaml --account <account> --extract-model <extract_model> --verify-model <verify_model> --curate-model <curate_model>
```

只检查、不写文件,确认网关可达、模型名都在(只读查询模型清单,不发送语料):

<!-- kw-step: setup-gateway-check -->
```sh
kw setup gateway --check --config ~/.kw/demo/kw.yaml
```

在存放主机上准备存放目录。重复运行是安全的,已完成的步骤记为 `skipped`:

<!-- kw-step: setup-ssh -->
```sh
kw setup ssh <host> --config ~/.kw/demo/kw.yaml
```

然后按「本机后端」第 2 到 4 步估算、构建、查看。`kw build` 先把存放主机上的当前版本拉到本机,再发布,发布后再拉一次;`kw status` 读本机副本。

### 成员 B

成员 B 只拉取,不需要网关。按「安装」与「本机后端」第 1 步装好 kw 并生成配置,在文件末尾加上与成员 A 相同的 `storage` 段,再把 `approvals: []` 换成一条存放审批:

<!-- kw-edit: edit-approvals-b -->
```yaml
  approvals:
    - id: ap-storage
      purpose: storage
      adapter: ssh
      endpoint: "ssh://<host>:22/srv/kw/demo"
      account: kwpub
      categories: [docs]
      expires_at: "<expires_at>"
      approved_by: <approved_by>
      approved_on: "<approved_on>"
```

拉取存放主机上的当前版本:

<!-- kw-step: pull -->
```sh
kw pull --config ~/.kw/demo/kw.yaml
```

再按「本机后端」第 4 步查看,`release_id` 与成员 A 发布的相同。`kw status` 与 `kw mcp` 读本机副本,不自动同步;成员 A 再发布后,成员 B 重新 `kw pull`。

## cloudflare 远端存放

版本放在自己 cloudflare 账号的 R2 对象存储里,另部署一个只读查询 Worker。`kw setup cloudflare` 的各步骤、权限划分与报错处理见 [`SETUP-cloudflare.md`](SETUP-cloudflare.md)。本节用自带的合成语料和 `fake` 模型走一遍。`project.corpus: real` 的语料暂时不能发到 cloudflare。

### 开始之前(手动做)

<!-- kw-manual: cf-account -->
- 账号开通 R2 与 Workers,注册好 workers.dev 子域,记下账号标识。在控制台建一个管理用的 API 令牌,和两份限定到桶的对象凭证:发布者一份(只限版本桶,读写),查询 Worker 一份(版本桶与授权桶,只读)。授权桶的名字是版本桶名加 `-auth`。凭证限定到桶要先有桶:在控制台按这两个名字先建好,`kw setup cloudflare` 见到已存在的桶不会改它。权限细节见 `SETUP-cloudflare.md`「开始之前」。

<!-- kw-manual: cf-env -->
- 在运行 kw 的 shell 里设好环境变量:`KW_CF_ACCOUNT`(账号标识)、`KW_CF_TOKEN`(管理令牌)、`KW_CF_PUBLISH_ID` 与 `KW_CF_PUBLISH_SECRET`(发布者凭证)、`KW_CF_READ_ID` 与 `KW_CF_READ_SECRET`(Worker 只读凭证,只在部署时用)、`KW_QUERY_TOKEN`(查询令牌,自己生成的 64 位小写十六进制,例如 `openssl rand -hex 32` 的输出)。取值不写进 `kw.yaml` 或任何受版本控制的文件。

查询令牌用环境变量是因为本节的配置带 `serve.remote` 段,Linux 上只能这样做。在 macOS 上想让 kw 生成令牌并存进登录钥匙串,删掉 `serve` 段即可。

### 步骤

按「安装」与「本机后端」第 1 步装好 kw 并生成配置,再手动编辑 `~/.kw/demo/kw.yaml` 两处。

在文件末尾加上 `storage` 与 `serve` 段。`<bucket>` 是版本桶名,`<worker_name>` 是查询 Worker 的名字:

<!-- kw-edit: edit-cf-storage -->
```yaml
storage:
  backend: cloudflare
  cloudflare:
    account_id_env: KW_CF_ACCOUNT
    token_env:
      KW_CF_TOKEN
    bucket: <bucket>
    worker_name: <worker_name>
    approval_id: ap-storage
    publish_id_env: KW_CF_PUBLISH_ID
    publish_secret_env:
      KW_CF_PUBLISH_SECRET
serve:
  remote:
    token_env:
      KW_QUERY_TOKEN
    project_scope: demo
```

把 `egress:` 下的 `approvals: []` 换成一条存放审批。`<account_id>` 与 `KW_CF_ACCOUNT` 的取值逐字相同,`expires_at` 距今不超过 366 天:

<!-- kw-edit: edit-approvals-cf -->
```yaml
  approvals:
    - id: ap-storage
      purpose: storage
      adapter: cloudflare
      endpoint: "https://<account_id>.r2.cloudflarestorage.com/<bucket>"
      account: "<account_id>"
      categories: [docs]
      expires_at: "<expires_at>"
      approved_by: <approved_by>
      approved_on: "<approved_on>"
```

准备账号上的资源、登记查询令牌、部署 Worker。输出里的 `token_id` 是查询令牌的记录标识(不是令牌本身),撤销时用得到,记下来。重复运行是安全的,已完成的步骤记为 `skipped`:

<!-- kw-step: setup-cloudflare -->
```sh
kw setup cloudflare --config ~/.kw/demo/kw.yaml --read-id-env KW_CF_READ_ID --read-secret-env KW_CF_READ_SECRET
```

只检查、不写任何东西:

<!-- kw-step: setup-cloudflare-check -->
```sh
kw setup cloudflare --check --config ~/.kw/demo/kw.yaml
```

然后按「本机后端」第 2 到 4 步估算、构建、查看。`kw build` 发布到版本桶,再把当前版本拉到本机。

其他成员同样装好 kw 并做上面两处编辑,设好 `KW_CF_ACCOUNT`,把自己的只读凭证(只限版本桶)放进 `KW_CF_PUBLISH_ID` / `KW_CF_PUBLISH_SECRET` 两个变量,按「ssh 存放主机」里「成员 B」那条 `kw pull` 命令取到同一个版本;他们不需要管理令牌的取值,也不运行 `kw setup cloudflare`。

### 撤销查询令牌

Worker 的限速由平台按机房近似计数,是防误用的近似保护,**不是**硬上限。查询令牌泄露时,用 `kw setup cloudflare --revoke` 撤销该令牌,Worker 从下一个请求起拒绝它;`<token_id>` 是上面记下的记录标识:

<!-- kw-step: cf-revoke -->
```sh
kw setup cloudflare --revoke <token_id> --config ~/.kw/demo/kw.yaml
```

撤销整个命名空间的版本内容与删除全部资源,见 `SETUP-cloudflare.md`「删除全部资源」。

## 接入自己的端点(团队成员)

kw 不提供团队网关,也不新增团队限额:端点和额度都用你自己的。`model.budget` 只是这台机器上的护栏,不汇总到团队。

1. 取模板。模板在源码仓库的 `packages/kw/examples/kw.member.example.yaml`,不在安装包内;复制到仓库之外,文件权限 0600、所在目录 0700。
2. 填完所有 `''`:语料目录(安装目录下的 `examples/synthetic`)、账号标识、模型名、三条审批。模板原样无法通过校验,这是故意的。审批里的 `endpoint` 换成你的端点地址,须与环境变量逐字一致。
3. 模板里 `endpoint_env` 是放端点地址的环境变量名(缺省 `KW_ENDPOINT`),`api_key_env` 留空,填上放访问凭据的环境变量名。在 shell 里按这两个名字设置环境变量,取值不要写进任何文件。
4. 运行 `kw setup gateway --config <kw.yaml 路径> --check`(只读,不发送语料)。其余步骤见 `SETUP-gateway.md`「成员自备端点」。

## 接入 MCP 客户端

MCP 客户端以下面这条命令启动 kw 的本机 stdio 服务,工具 `kw_index` 列出当前版本的页面:

<!-- kw-step: mcp -->
```sh
kw mcp --config ~/.kw/demo/kw.yaml
```

这个服务只适合本机自己使用,不是多租户边界,说明见 [`skill/kw/SKILL.md`](../skill/kw/SKILL.md)「限额与边界」;`kw status` 输出里的 `mcp_boundary` 是同一条提示。

### 接入 Claude Code

以下两步都是手动做的,kw 不替你改 Claude Code 的配置,也没有安装技能的命令。

1. 把上面的启动命令注册为本机 MCP 服务。服务名 `kw-demo` 可以自定,每个项目用一个名字;`--scope user` 让它在任何目录下可用。`--` 之后是 Claude Code 启动服务时执行的命令,所以 `kw` 要在启动 Claude Code 的环境的 `PATH` 上。

<!-- kw-step: mcp-register -->
```sh
claude mcp add --scope user kw-demo -- kw mcp --config ~/.kw/demo/kw.yaml
```

2. 把包里自带的技能 `skill/kw/` 复制进 Claude Code 的个人技能目录。目标 `~/.claude/skills/kw` 已存在时命令什么都不做、以非 0 退出:先确认它是不是你之前从 kw 复制的,是再删掉重新复制(升级 kw 之后也这样更新),不是就换个位置,不要覆盖别人的技能。

<!-- kw-step: skill-copy -->
```sh
mkdir -p ~/.claude/skills && [ ! -e ~/.claude/skills/kw ] && [ ! -L ~/.claude/skills/kw ] && cp -R "$(npm root -g)/@chovizzz/kw/skill/kw" ~/.claude/skills/kw
```

### 经 skills-hub 安装技能

上架之后,第 2 步也可以换成 `npx @geoly-ai/skills-hub install skill:agent-kit/kw@<version> --clients claude`(两种方式选一种;它只装技能,`kw` 本身与第 1 步的注册照旧)。`<version>` 填 `kw --version` 报的版本:预发布版本必须这样写明版本号,不写版本号时 skills-hub 只装正式版。skills-hub 要求 Node.js 22.13 或更高;`~/.claude/skills` 还不存在时加 `--create-missing claude`。经它装的技能由它管理,更新与移除用它的 `update` 与 `remove`,不要手工覆盖;要改用复制,先 `remove` 掉。登记版本随包版本更新,但两者不是同时发布:包刚升级、登记还没跟上时,skills-hub 上没有同版本的技能,这段时间按上面第 2 步从已装的包里复制。登记补齐后想切回 skills-hub,先确认 `~/.claude/skills/kw` 是你自己按第 2 步复制的再删掉,然后用上面的 `install`;来历不明的目录不要删,也不要让任何一方覆盖它。

## 撤销与删除

按要做的事分三种。下面的命令是 ssh 后端的做法,都在持有 `storage` 配置的成员机器上运行,用配置里的 ssh 账号连接,不要求 `storage` 审批。cloudflare 后端的撤销与删除见 `SETUP-cloudflare.md`。

### 撤销某位成员

从存放主机该账号的授权列表删除该成员的公钥。他本机已经拉到的版本收不回。

### 撤回授权或发现泄露

1. 先看存放目录现在是什么状态。每次现列举,不删任何东西。没有撤销记录时输出 `{"purge":"not_revoked"}`,退出码 0;其他状态与退出码见 `SETUP-ssh.md`「撤销清除」。

<!-- kw-step: status-remote -->
```sh
kw status --remote --config ~/.kw/demo/kw.yaml
```

2. 清除命令是 `kw remote-purge`,`--confirm` 的值须与配置里的项目名相同;ssh 后端不需要 `--writers-stopped`。决定撤销后 1 小时内处理。它在存放目录里写撤销记录,再删除除 `owner` 与撤销记录之外的全部内容,删不回来。

<!-- kw-step: remote-purge -->
```sh
kw remote-purge --confirm demo --config ~/.kw/demo/kw.yaml
```

清净时退出码 0,stdout 依次是 `purge`、`revoked_at`、`tokens_revoked`、`deleted`、`residue`、`live_tokens`、`writers` 七行,其中 `purge: purged`、`residue: 0`、`writers: locked`。报 `purge_incomplete`、`purge_overdue` 或连接中断时可以重跑,会从停下处接着删;同为退出码 7 的归属不符、记录损坏(`E_STORE_CORRUPT`)以及名字不是 UTF-8 的残留,重跑不会好,按 `SETUP-ssh.md`「撤销清除」处理。报 `E_BACKEND_PROTO`(`purge_capability`)说明存放主机上的 `kw` 没有声明兼容的清除能力(多半是版本不同),先按本文在存放主机装好同一版本再跑。其他结果见 `SETUP-ssh.md`「撤销清除」。

3. 复查。清净后输出一行 JSON,`purge` 为 `purged`,`residue` 与 `live_tokens` 为 0,`revoked_at` 与上一步相同,退出码 0。

<!-- kw-step: status-purged -->
```sh
kw status --remote --config ~/.kw/demo/kw.yaml
```

4. 通知每位成员跑一次 `kw pull`:它以退出码 3 报撤销,并把本机镜像标为已撤销。之后删除本机的 `~/.kw/demo/`。已经读到的内容收不回。

### 删除本机数据

删掉 `~/.kw/demo/` 整个目录,再用 `npm rm -g @chovizzz/kw` 卸载。接过 Claude Code 的,另外执行 `claude mcp remove kw-demo`,再按技能当初的装法移除它:

- 按第 2 步直接复制装的:确认 `~/.claude/skills/kw` 是从 kw 复制的,再删掉它。
- 经 skills-hub 装的:执行 `npx @geoly-ai/skills-hub remove kw --clients claude`,不要手工删目录。

## 来源的两个可选设置

两项都写在 `sources[]` 的某一条里,都只能用于 `markdown` 和 `text` 来源。不写就按严格规则处理。

- `currency: stated`:原文只陈述一个值、没有写明「现行」或「已生效」时,也允许把它算作现行。缺省是 `explicit`,原文必须写明生效。
- `subject`:原文没有写出所讲对象的名字时,说明这个来源讲的是谁。写法如 `subject: { type: repo, key: my-project }`。`type` 必须是 `project.entity_types` 里登记过的类型。它只是提示,每条事实仍要逐项核对。

**`currency: stated` 没有通过真实文档的验收。** 我们用一套真实文档试过一次:多数值仍没有被算作现行,没有达到事先定下的标准,问答评测因此没有进行。之后改过两轮规则,改动时已经看过那次的结果,所以不能再用同一套题证明有效。打开之前要知道:

- 过时的、只在特定条件下成立的值,有可能被显示为现行。请只对持续维护、内容当前有效的文档打开,并人工核对结果。
- 声明了 `subject` 的来源改用新版判定提示词,这版提示词还没有真实模型的质量报告。取得报告之前,用真实语料构建会被拒绝。

## 版本对应

`kw --version` 输出包版本、帧协议版本 `proto` 与写入用的 `kw_contract`;`kw --version --json` 另给可读的 `kw_contract` 集合与配置文件版本。

| kw | proto | kw_contract | 可读的 kw_contract | config_version |
| --- | --- | --- | --- | --- |
| 0.0.0 | 2 | 3 | 1, 2, 3 | 2 |
| 0.1.0-rc.0 | 2 | 3 | 1, 2, 3 | 2 |
| 0.1.0-rc.1 | 2 | 3 | 1, 2, 3 | 2 |
| 0.1.0-rc.2 | 2 | 3 | 1, 2, 3 | 2 |

0.1.0-rc.1 没有发布到 npm,它的改动都在 0.1.0-rc.2 里。

ssh 两端按 `proto` 逐字相等判断能否连接,不相等时报 `E_BACKEND_PROTO`。`proto` 或 `kw_contract` 升级时,全体成员与存放主机先一起升级到同一版本,再构建。

### 退回旧版本

构建过含 `currency: stated` 或 `subject` 来源的项目,不要在同一个 `data_dir` 与本机存放目录上改用旧版 kw 继续构建。旧版读不了这种快照:

- `kw build --rebuild` 报 `E_SNAPSHOT_MISMATCH`,`reason` 为 `manifest_shape`,不写入。
- 普通构建会成功,但识别不了文件改名。改名后的内容会被当作新证据,本该停在「来源已丢失,待确认」的值可能重新显示为现行。

已发布的版本仍可用旧版读取。需要退回时二选一:继续用新版构建;或给旧版换一个新的空 `data_dir` 与本机存放目录,从头构建,此前的丢源记录不会带过去。

## Node 版本

kw 需要 Node.js 22 或更高。在更低版本上运行 `kw` 命令,stderr 输出一行 `E_NODE_UNSUPPORTED: kw requires Node.js >= 22`,退出码 3,不写文件。

ssh 存放主机上的 Node 低于 22 时,远端 `kw remote-store --stdio` 在握手前以退出码 3 结束,本机命令报 `E_BACKEND_PROTO`,`reason` 为 `no_helper`(与远端没装 `kw` 时相同)。

## 工具目录的判定

包目录的真实路径里有名为 `node_modules` 的一级目录时,工具目录就是包目录本身,不会把外层的 git 仓库当成工具目录。把 kw 的仓库检出放在名为 `node_modules` 的目录下也按安装处理;输出位置照旧不能落在 git 工作树内(`allow_inside_git` 缺省为 false)。
