# kw setup cloudflare

这条命令在 cloudflare 账号上准备一个项目的远端存放:建版本桶和授权桶,写归属、分配记录与 `ready`,登记查询令牌,部署只读查询 Worker。规则见 `CONTRACT.md` §20.6、§20.11、§20.15 与 §20.21。

```sh
kw setup cloudflare --config <kw.yaml 路径> [--read-id-env <变量名> --read-secret-env <变量名>]
kw setup cloudflare --rotate
kw setup cloudflare --revoke <token_id>
```

`--check` 只检查,不写任何东西。资源准备好之后怎样发布与拉取,见「storage 审批与 build / pull」。

## 开始之前(需要手动做)

1. 开通 R2 对象存储与 Workers,在控制台账号主页记下账号标识(32 位十六进制)。
2. 建一个管理用的 API 令牌,只给这个账号,权限为 Workers R2 Storage 编辑与 Workers Scripts 编辑。R2 的管理权限不能按桶限定,这个令牌能改账号里所有的桶,只放在运行 setup 的机器上。
3. 在控制台的 R2 页建两份对象凭证,各自只限定到下面列出的桶:
   - 发布者:只限版本桶,读写(不给授权桶)。值放进 `storage.cloudflare.publish_id_env` / `publish_secret_env` 指名的环境变量。
   - 查询 Worker:限版本桶与授权桶两个,只读。部署 Worker 时用 `--read-id-env` / `--read-secret-env` 告诉命令变量名。

   凭证限定到桶要先有桶:在控制台按这两个名字先建好,`kw setup cloudflare` 见到已存在的桶不会改它。
4. 在 `kw.yaml` 写好 `storage` 段,账号标识与管理令牌放进环境变量,配置里只写变量名:

```yaml
storage:
  backend: cloudflare
  cloudflare:
    account_id_env: <账号标识所在变量名>
    token_env: <管理令牌所在变量名>
    bucket: kw-demo
    worker_name: kw-demo-query
    approval_id: <审批记录编号>
    publish_id_env: <发布者访问标识所在变量名>
    publish_secret_env: <发布者签名值所在变量名>
```

授权桶的名字固定是版本桶名加 `-auth`。

## 各角色的最小权限

| 角色 | 版本桶 | 授权桶 | 凭证放在 |
| --- | --- | --- | --- |
| 发布者 | 读写 | 无 | 发布者机器的环境变量 |
| 只拉取的成员 | 只读 | 无 | 成员机器的环境变量 |
| 查询 Worker | 只读 | 只读 | Worker 的机密绑定 |
| setup 与令牌管理 | 建桶与部署 | 读写 | 运行 setup 的机器的环境变量 |

持发布凭证的人可以改写版本桶里的任何对象,工具不能阻止,发布凭证按存储写权限管理。

## 输出与退出码

十三步按顺序执行,已经完成的步骤记为 `skipped`,重复运行是安全的,中断后重跑会从停下的那一步接着做。全部完成退出码 0;任一步失败或冲突退出码 3(`E_SETUP_STEP`),并打印步骤号、手动操作和本文锚点。参数写错退出码 2。遇到冲突时命令零写入。输出里的 `token_id` 是查询令牌的记录标识,不是令牌本身。

建桶、部署与令牌登记不传语料内容,合成语料不需要 `storage` 审批。`project.corpus: real` 时登记或增发令牌要求一条未过期的 `storage` 审批,令牌到期时间取 90 天与审批到期的较早者。

<a id="cloudflare-config"></a>

## cloudflare.config 配置字段

只读 `kw.yaml`,不改它。

| reason | 处理 |
| --- | --- |
| `config_not_found`、`config_unreadable` | 确认路径,文件须是可读的常规文件 |
| `config_unsafe_path` | 文件改 0600、目录改 0700,上级目录不得对他人可写 |
| `config_invalid` | 改为严格 YAML;`project.name`、`project.corpus` 与 `storage.cloudflare` 各键须合法,环境变量名只用大写字母、数字与下划线 |
| `backend_not_cloudflare` | `storage.backend` 改为 `cloudflare` |
| `bucket_name` | 版本桶名用 3 到 58 位小写字母、数字与连字符,首尾不是连字符,不以 `-auth` 结尾 |
| `worker_name` | Worker 名用小写字母、数字与连字符,首尾不是连字符 |
| `project_scope` | `serve.remote.project_scope` 写成与 `project.name` 相同 |
| `account_missing`、`account_shape` | 导出 `account_id_env` 指名的变量,值是 32 位小写十六进制的账号标识 |
| `admin_missing` | 导出 `token_env` 指名的变量,值是管理令牌,不带空白与换行 |

<a id="cloudflare-admin"></a>

## cloudflare.admin 管理令牌

向平台核验管理令牌是否有效,并由它推出访问两个桶用的对象凭证。只发一个读请求。

| reason | 处理 |
| --- | --- |
| `io_auth` | 令牌无效、已停用,或不属于这个账号。重建令牌后重新导出 |
| `io_verify_shape` | 平台应答不是预期形状。稍后重跑;仍出现时检查是否连到了别的服务 |
| `io_throttled`、`io_timeout`、`io_network`、`io_http` | 平台限流或连接失败,稍后重跑 |

<a id="cloudflare-bucket"></a>

## cloudflare.bucket 版本桶

版本桶不存在时经平台管理接口建出。已存在的桶不动。

| reason | 处理 |
| --- | --- |
| `io_auth` | 管理令牌缺 Workers R2 Storage 编辑权限 |
| `io_http`、`io_api_shape` | 建桶被拒。在控制台用同一个名字手动建桶后重跑 |

<a id="cloudflare-auth-bucket"></a>

## cloudflare.auth_bucket 授权桶

授权桶(版本桶名加 `-auth`)不存在时建出。处理方式同上一步。

<a id="cloudflare-public"></a>

## cloudflare.public 桶公开性

两个桶都不能公开访问。托管公开域名(r2.dev)已启用,或绑了任一自定义域名,都算公开。命令不替你关闭。

| reason | 处理 |
| --- | --- |
| `bucket_public` | 在控制台关掉该桶的 r2.dev 公开访问,删除全部自定义域名,然后重跑 |

<a id="cloudflare-owner"></a>

## cloudflare.owner 版本桶归属

在版本桶里以「不存在才创建」的方式写 `owner`,内容是项目名、协议版本、语料类别(`corpus_class`,取 `project.corpus`,缺省 `real`)与两个桶名。语料类别写入后不能改。

| reason | 处理 |
| --- | --- |
| `not_owned` | 桶属于别的项目,或桶非空却没有 `owner`。给本项目换一个新桶名 |
| `corpus_class` | 桶登记的语料类别与 `project.corpus` 不同。换一个新桶名,不要改 `owner` |
| `owner_shape` | `owner` 内容不合规。确认桶的来源后换新桶名 |
| `revoked` | 桶已被 `kw remote-purge` 撤销清除,不能再用。换一个新桶名 |

<a id="cloudflare-auth-owner"></a>

## cloudflare.auth_owner 授权桶归属

版本桶的 `owner` 写成后,在授权桶写同一份字节的 `owner`。原因与处理同上一步;`owner_first` 表示版本桶的 `owner` 还不是本项目的,先处理上一步。

<a id="cloudflare-alloc"></a>

## cloudflare.alloc 分配记录

写分配记录 `alloc` 的初值。已存在时保持原样(发布会推进它)。

| reason | 处理 |
| --- | --- |
| `alloc_missing` | 桶里已有 `ready` 却没有分配记录。命令不会重建它,否则可能重复分配已用过的版本号。从备份恢复,或换一个新桶名 |

<a id="cloudflare-ready"></a>

## cloudflare.ready 完成标记

最后写 `ready`。发布只认已有 `ready` 的桶。

| reason | 处理 |
| --- | --- |
| `io_*` | 重跑,各步会从停下处接着做 |

<a id="cloudflare-token"></a>

## cloudflare.token 查询令牌

令牌来源有两种:

- 配了 `serve.remote.token_env`:只用该环境变量的值,须是 64 位小写十六进制,自己生成并保管。
- 没配:命令生成 32 字节随机值,经标准输入交给 macOS 的 `security` 存进登录钥匙串(服务名 `kw-query-token`,账户名 `<项目名>:<版本桶名>`)。值不出现在命令参数、终端输出与文件里。查询客户端要用时自己从钥匙串取。

顺序固定:先存本机并读回,再以条件写把读回值的摘要登记进授权桶的 `tokens`。中途中断,重跑时读到本机的值补登记。授权桶只存摘要,不存令牌。有效期 90 天。

| reason | 处理 |
| --- | --- |
| `token_env_unset`、`token_env_shape` | 导出 `serve.remote.token_env` 指名的变量,值是 64 位小写十六进制,不带空白与换行 |
| `keychain_unavailable` | 本机没有可用的钥匙串(非 macOS)。配 `serve.remote.token_env` 改用环境变量 |
| `keychain_tool_missing` | 找不到系统工具 `security`。在 macOS 上它随系统提供;被删了就重装命令行工具(`xcode-select --install`) |
| `keychain_failed`、`keychain_write_unconfirmed` | 钥匙串被锁或拒绝写入。解锁登录钥匙串后重跑 |
| `keychain_value_shape` | 钥匙串里这一项的值不是 64 位小写十六进制。在「钥匙串访问」里删掉该项后用 `--rotate` |
| `token_revoked`、`token_expired` | 本机这个值的记录已撤销或已过期,不会再登记。运行 `kw setup cloudflare --rotate` |
| `token_foreign` | 本机这个值登记在别的项目或类别下。用 `--rotate` 换一个新值 |
| `token_approval` | 真语料类别缺未过期的 `storage` 审批。补审批记录后重跑 |
| `tokens_full` | 授权桶已有 100 条记录。新记录登记不进去;换桶前联系负责人 |
| `tokens_shape` | 授权桶的 `tokens` 不合规,命令不改它。确认来源后从备份恢复 |
| `tokens_cas` | 有别的进程同时在改 `tokens`,重试 5 次仍未写成。稍后重跑 |
| `revoked` | 命名空间已撤销,不再登记令牌 |
| `not_set_up` | `--rotate` / `--revoke` 之前先完整跑一次 `kw setup cloudflare` |

<a id="cloudflare-worker"></a>

## cloudflare.worker 查询 Worker

上传只读查询 Worker,绑定项目名、语料类别、对象存储端点、版本桶名与部署摘要,两桶只读凭证作为机密绑定(值取自 `--read-id-env` / `--read-secret-env` 指名的变量),另加一个平台限速绑定 `KW_RATE_LIMIT`(配置为每个查询令牌每 10 秒 30 次,由平台按机房近似计数,不是硬上限)。已部署、摘要相同且限速绑定的取值没变的跳过。

限速绑定的命名空间号由 Worker 名推出(9 位数字),重跑得到同一个号。账户里别的 Worker 如果手写了同一个 9 位命名空间号,两者会共用计数;遇到这种情况,换一个 `worker_name`。限速由平台按机房近似计数,不是全局配额;配置为每令牌每 10 秒 30 次。复用连接的实测触发了限速,多连接的实测可以绕过(每个请求都新建连接时,同一出口 9 秒内 120 次全部放行)。所以它是防误用的近似保护,不是硬上限;令牌泄露时用 `--revoke` 撤销该令牌。

| reason | 处理 |
| --- | --- |
| `worker_foreign` | 同名 Worker 属于别的项目、桶或类别,命令不覆盖它。换一个 `worker_name` |
| `worker_bundle_missing` | 没有 Worker 的打包产物。npm 安装的 kw 自带它(安装目录下的 `dist-worker/`),缺了就重装同一版本;源码检出里运行 `pnpm --filter @chovizzz/kw run build:worker` 后重跑 |
| `worker_bundle_invalid` | 打包产物不完整或被改过。npm 安装的重装同一版本,源码检出里重新运行 `build:worker`,然后重跑 |
| `read_credential_missing`、`read_credential_shape` | 用两个旗标给出只读凭证所在的变量名;值是 32 位与 64 位小写十六进制 |
| `io_auth` | 管理令牌缺 Workers Scripts 编辑权限 |

换只读凭证时,在控制台删掉该 Worker 后重跑,命令会带新凭证重新部署。

workers.dev 路由在最后一步 `cloudflare.workers_dev` 打开。

<a id="cloudflare-worker-logs"></a>

## cloudflare.worker_logs 平台请求日志

部署时关掉 Logpush 与 Workers Logs;这一步读回 Worker 设置核对两者都关着。

| reason | 处理 |
| --- | --- |
| `worker_logs_on` | 有人在控制台打开了日志。为这个 Worker 关掉 Logpush 与 Workers Logs 后重跑 |

<a id="cloudflare-workers-dev"></a>

## cloudflare.workers_dev workers.dev 路由

打开这个 Worker 的 workers.dev 子域路由,打开时一并要求关掉预览地址;路由已经打开的跳过(不回读预览开关)。排在日志核对之后,日志开着时不会打开。打开后任何人都能访问到这个地址,但每个请求仍要查询令牌。自定义路由与自定义域名命令不管。要停用访问,在控制台关掉路由;下一次完整运行会再打开它。

| reason | 处理 |
| --- | --- |
| `io_http` | 账号还没有 workers.dev 子域。在控制台的 Workers 页面先注册一个,再重跑 |
| `io_auth` | 管理令牌缺 Workers Scripts 编辑权限 |
| `recheck_not_done` | 打开请求成功但读回仍是关着的。稍后重跑,或在控制台手动打开 |

## 轮换与撤销令牌

- 轮换:`kw setup cloudflare --rotate` 只跑配置、管理令牌与令牌三步。钥匙串来源生成新值,覆盖钥匙串里的旧值,再登记新摘要;环境变量来源先自己换值,新值与任一已有记录相同时报 `token_not_changed`。旧记录在到期或撤销前仍然有效。
- 撤销:`kw setup cloudflare --revoke <token_id>` 给该记录写上撤销时间,不删记录。重复撤销是成功的空操作;没有这条记录报 `token_unknown`。撤销后 Worker 在下一个请求就拒绝该令牌。
- 没有任何方式会让已撤销或已过期的值重新生效;本机还是这个值时,普通重跑报冲突,须用 `--rotate` 换新值。

## storage 审批与 build / pull

`setup` 完成后,在 `egress.approvals` 加一条 `storage` 审批,`id` 与 `storage.cloudflare.approval_id` 相同:

```yaml
egress:
  approvals:
    - id: <审批记录编号>
      purpose: storage
      adapter: cloudflare
      endpoint: "https://<账号标识>.r2.cloudflarestorage.com/<版本桶名>"
      account: <账号标识>
      categories: [<egress.allow_categories 的全部类别>]
      expires_at: "<到期时间,距今不超过 366 天>"
      approved_by: <批准人>
      approved_on: "<批准日期>"
```

`endpoint` 是 R2 对象存储地址加版本桶名,主机名由账号标识推出,不写端口,桶名后面不加路径。`account` 写账号标识本身,与环境变量里的值逐字相同(大小写也算)。`purpose: export` 的记录不能代替这一条。缺这条记录时 `build` 与 `pull` 在连接之前停止,报 `E_APPROVAL_MISSING`;字段不符或已过期报 `E_APPROVAL_DESTINATION`。构建开始前、上传版本内容前、提交新版本前各核一次审批,构建途中审批到期就不会提交。

发布者对象凭证放在 `publish_id_env` / `publish_secret_env` 指名的环境变量里。没配、变量没设或值的形状不对时,`build` 与 `pull` 报 `E_BACKEND_CREDENTIAL`,不发请求。只拉取的成员把自己的只读凭证放进同名变量。

- `kw build`:构建前先把版本桶的当前版本拉到本机,发布到版本桶,发布后再拉一次。输出 `mirror: stale` 表示已经发布、本机副本没跟上,之后运行 `kw pull`。
- `kw pull`:把版本桶的当前版本装进本机的 `storage.local.root`。`status` 与 `mcp` 读这份本机副本,不直接读远端,也不自动同步。
- `storage.local.root` 里有 local 后端时期发布的版本时,`status`、`mcp`、`pull` 报 `E_STORE_CORRUPT`(`mirror_foreign`)。换一个空目录。
- `project.corpus: real` 的构建暂时不能发到 cloudflare,`build` 报 `E_BACKEND_UNAVAILABLE`(`real_corpus`)。
- 撤销清除:`kw remote-purge --confirm <项目名> --writers-stopped`,用管理令牌派生的凭证删除,不要求 `storage` 审批。先在控制台撤销发布者与只读成员的对象凭证,再加 `--writers-stopped`(工具核实不了,记为自报);不加时只写撤销记录、撤销查询令牌,不删除,报 `purge_pending`(退出 3)。`kw status --remote` 只读,随时可查。

## 删除全部资源

1. 先按 `kw remote-purge` 的步骤撤销清除(写撤销记录、撤销全部令牌、删除版本内容),见上一节。
2. 在控制台删除查询 Worker。
3. 在控制台删除版本桶与授权桶(桶要先清空)。
4. 在控制台删除发布者、只读成员与 Worker 用的对象凭证,以及管理令牌。
5. 在登录钥匙串里删除服务名为 `kw-query-token` 的项,从 `kw.yaml` 删掉 `storage.cloudflare` 与 `serve.remote` 段。

## 费用

R2 按存储量与请求次数计费,Workers 按请求次数计费,两者都有每月免费额度。本命令一次运行只发几十个请求。超出免费额度后的价格以平台价目页为准,开通 R2 可能要求绑定付款方式。
