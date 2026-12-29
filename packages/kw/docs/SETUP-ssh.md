# kw setup ssh

这条命令在远端主机上准备 ssh 存储目录:建目录、写归属记录、写分配记录、写 `ready`。规则见 `CONTRACT.md` §20.5、§20.11 与 I9。

```sh
kw setup ssh <主机> --config <kw.yaml 路径>
```

`<主机>` 要与 `storage.ssh.host` 相同。不写 `--config` 时依次取环境变量 `KW_CONFIG`、当前目录的 `kw.yaml`。`--check` 只检查,不在远端写任何东西。

## 开始之前(需要手动做)

1. 远端主机装好与本机同一协议版本的 `kw`(Node 22 或更高),`kw` 在该账号登录后的 PATH 上。命令只调用固定命令 `kw remote-store --stdio`,不在远端执行别的 shell 命令。
2. 本机 `~/.ssh/known_hosts` 里有远端主机的指纹,登录密钥已载入 ssh-agent 或放在默认身份文件。命令以 `BatchMode=yes`、`StrictHostKeyChecking=yes` 连接,不会提示输入,也不会自动接受新指纹。
3. 远端为 kw 单独建一个账号,`storage.ssh.dir` 的上级目录已存在,属于该账号且对组和其他人不可写。
4. 在 `kw.yaml` 写好 `storage` 段:

```yaml
storage:
  backend: ssh
  ssh:
    host: store.example.invalid
    port: 22
    user: kwpub
    dir: /srv/kw/<项目名>
    approval_id: <审批记录编号>
```

`port` 缺省 22;用到 ssh 后端时 `user` 必填。不读 `~/.ssh/config`,别名、跳板机、代理命令都不生效,主机写真实主机名。

## 输出与退出码

六步按顺序执行,已经完成的步骤记为 `skipped`,重复运行是安全的,中断后重跑会从停下的那一步接着做。全部完成退出码 0;任一步失败或冲突退出码 3(`E_SETUP_STEP`),并打印步骤号、手动操作和本文锚点。参数写错退出码 2。遇到冲突时命令在远端零写入。

本命令只管理远端资源,不传语料内容,不需要 `storage` 审批;`build` 与 `pull` 需要,写法见「发布与拉取」。

<a id="ssh-config"></a>

## ssh.config 配置字段

只读 `kw.yaml`,不改它。

| reason                                  | 处理                                                                                                                              |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `config_not_found`、`config_unreadable` | 确认路径,文件须是可读的常规文件                                                                                                   |
| `config_unsafe_path`                    | 文件改 0600、目录改 0700,上级目录不得对他人可写                                                                                   |
| `config_invalid`                        | 改为严格 YAML;`project.name` 与 `project.corpus` 须合法                                                                           |
| `backend_not_ssh`                       | `storage.backend` 改为 `ssh`                                                                                                      |
| `user_missing`                          | 写上 `storage.ssh.user`                                                                                                           |
| `ssh_shape`                             | 主机只含字母数字与 `.` `_` `-` 且不以 `-` 开头;用户名小写;端口 1 到 65535;目录是绝对路径,只含字母数字与 `.` `_` `/` `-`,不含 `..` |
| `host_arg_missing`、`host_mismatch`     | 命令行的 `<主机>` 写成与 `storage.ssh.host` 相同                                                                                  |

<a id="ssh-connect"></a>

## ssh.connect 连接与版本握手

连上远端,启动远端的 `kw remote-store --stdio`,核对协议版本,并由远端自己检查目录位置。

| reason                            | 处理                                                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `connect`                         | ssh 连接、指纹或认证失败。用 `ssh -p <端口> <用户>@<主机> true` 自查;指纹不符时先确认主机身份再更新 known_hosts |
| `remote_kw`                       | 远端找不到 `kw`,或版本与本机不同。两端装同一版本                                                                |
| `nested_dir`                      | `storage.ssh.dir` 位于另一个 kw 存储目录之内。换一个不在其他存储目录下的位置                                    |
| `dir_unsafe`                      | 目录已存在但权限不是 0700、属主不是该账号、经过符号链接,或位于 git 工作树、kw 安装目录之内                      |
| `remote_refused`、`remote_failed` | 远端拒绝或内部错误,按 `kw remote-store` 所在主机的情况排查后重跑                                                |

<a id="ssh-dir"></a>

## ssh.dir 远端目录

目录不存在时以 0700 建立。上级目录不存在时不代建。

| reason       | 处理                                          |
| ------------ | --------------------------------------------- |
| `dir_unsafe` | 建好上级目录,属主为该账号、对组和其他人不可写 |
| `connect`    | 建目录途中连接断开,重跑即可                   |

<a id="ssh-owner"></a>

## ssh.owner 归属记录

在目录下以「不存在才创建」的方式写 `owner`,内容是项目名、协议版本和语料类别(`corpus_class`,取 `project.corpus`,缺省 `real`)。语料类别写入后不能改。

| reason         | 处理                                                                    |
| -------------- | ----------------------------------------------------------------------- |
| `not_owned`    | 目录属于别的项目,或目录非空却没有 `owner`。给本项目换一个新的空目录     |
| `corpus_class` | 目录登记的语料类别与 `project.corpus` 不同。换一个新目录,不要改 `owner` |
| `owner_shape`  | `owner` 文件内容不合规。确认目录来源后换新目录                          |
| `revoked`      | 目录已被 `kw remote-purge` 撤销清除,不能再用。给项目换一个新的空目录    |

中途被强制结束时目录里可能留下 `.owner.tmp-*` 临时文件,不影响重跑,可以删除。

<a id="ssh-alloc"></a>

## ssh.alloc 分配记录

`owner` 之后写分配记录 `alloc.json` 的初值。已存在时保持原样(发布会推进它)。

| reason          | 处理                                                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `alloc_missing` | 目录已有 `ready` 却没有分配记录。命令不会重建它,否则可能重复分配已用过的版本号。从备份恢复 `alloc.json`,或给项目换一个新目录 |

<a id="ssh-ready"></a>

## ssh.ready 完成标记

最后写 `ready`。发布只认已有 `ready` 的目录。

| reason                     | 处理                      |
| -------------------------- | ------------------------- |
| `connect`、`remote_failed` | 重跑,各步会从停下处接着做 |

## 发布与拉取

`setup` 完成后,在 `egress.approvals` 加一条 `storage` 审批,`id` 与 `storage.ssh.approval_id` 相同:

```yaml
egress:
  approvals:
    - id: <审批记录编号>
      purpose: storage
      adapter: ssh
      endpoint: 'ssh://<主机>:<端口><目录>'
      account: <storage.ssh.user>
      categories: [<egress.allow_categories 的全部类别>]
      expires_at: '<到期时间,距今不超过 366 天>'
      approved_by: <批准人>
      approved_on: '<批准日期>'
```

`endpoint` 里的主机、端口、目录与 `storage.ssh` 相同。缺这条记录时 `build` 与 `pull` 在连接前停止,报 `E_APPROVAL_MISSING`;字段不符或已过期报 `E_APPROVAL_DESTINATION`。

- `kw build`:构建前先把远端当前版本拉到本机,发布到远端目录,发布后再拉一次。输出 `mirror: stale` 表示远端已发布、本机副本没跟上,之后运行 `kw pull`。
- `kw pull`:把远端当前版本装进本机的 `storage.local.root`。`status` 与 `mcp` 读这份本机副本,不直接读远端,也不自动同步。
- `storage.local.root` 里有 local 后端时期发布的版本,`status`、`mcp`、`pull` 报 `E_STORE_CORRUPT`(`mirror_foreign`)。换一个空目录。
- `project.corpus: real` 的构建暂不能发到 ssh 目录,`build` 报 `E_BACKEND_UNAVAILABLE`(`real_corpus`)。

## 权限、撤销、删除、费用

- 远端账号只需要 `storage.ssh.dir` 及其上级目录的读写权限,不需要 sudo。
- 撤销:从远端账号的 `~/.ssh/authorized_keys` 删除本机公钥,或停用该账号。
- 删除:删掉远端的 `storage.ssh.dir` 整个目录,以及本机 `kw.yaml` 的 `storage.ssh` 段。目录里有已发布的版本,删除前确认不再需要。要保留撤销记录、让发布与 `pull` 报撤销而不是报目录缺失,用下一节的 `kw remote-purge`。
- 费用:命令本身不产生费用。
- 持有该 ssh 账号的人可以直接改目录里的文件,远端 `kw` 不能阻止,账号与密钥按存储写权限管理。

## 撤销清除

负责人撤回授权、撤销 `storage` 审批或发现发布后泄露时,运行 `kw remote-purge --confirm <项目名>`。命令不要求 `storage` 审批,用 `storage.ssh` 里的同一个 ssh 账号连接。`--confirm` 与 `project.name` 不同时在连接之前报 `E_CONFIG`(`purge_confirm`)。目录的 `owner` 缺失或项目、类别与配置不符时按归属错误拒,不写撤销记录,不删除。

- 次序:在目录里写撤销记录 `revoked`,再删除除 `owner` 与 `revoked` 外的全部内容,最后重新列举核对。三步都在远端的存储锁内做,发布的写入在锁内先看撤销记录,所以 ssh 不需要 `--writers-stopped`。
- 范围:只删 `storage.ssh.dir` 这一个目录里的内容。目录里的符号链接只删链接本身,不跟随链接去删目录外的内容;但清除期间若有人并发替换子目录,改权限一步仍可能落到链接目标上(见 CONTRACT §20.19 的残余项)。远端 `kw` 在写撤销记录与删除之前各复核一次目录;复核时发现目录被换成符号链接、换成另一个目录、移走或权限变了就拒绝该操作。复核只覆盖复核那一刻,清除期间不要移动、替换或修改存放目录及其中任何子目录。删除时远端 `kw` 还核对 `owner` 与撤销记录都属于这次确认的项目,不符也一个文件不删。远端 `kw` 是没有这些复核的旧版本时,命令在写撤销记录之前报 `E_BACKEND_PROTO`(`purge_capability`),退出 3,远端不写不删;先更新远端 `kw` 再跑。`kw status --remote` 只读,不受影响。
- 中断:命令在任一步中断(网络断开、本机退出、远端文件操作失败)都可以直接重跑。撤销记录已在时沿用第一次写成的时间,已删掉的跳过,剩下的接着删。
- 时限:决定撤销后 1 小时内跑这个命令(工具不知道决定的时间,由操作人掌握);撤销记录写成后 24 小时内要核对到零残留。
- 复查:`kw status --remote` 每次现列举撤销状态,不删除任何东西。没有撤销记录报 `not_revoked`,清净报 `purged`(都退出 0);有残留或连不上(`unreachable`)退出 7。目录的 `owner` 缺失或项目、类别与配置不符时按归属错误拒,不报 `not_revoked`。
- 结果:`purged` 退出 0。还有残留时,24 小时内报 `purge_incomplete`,超过 24 小时报 `purge_overdue`,都退出 7,重跑即可。连不上时报错退出,不报清净。
- 之后:发布、`pull` 与 `setup ssh` 遇到这个目录都报撤销(退出码 3)。成员机器下次 `pull` 时把本机镜像标为已撤销,之后本机读取也拒;不再 `pull` 的机器察觉不到,已读到的内容收不回。
- 当前状态:ssh 与 cloudflare 两个后端的 `kw remote-purge` 与 `kw status --remote` 都可用,cloudflare 的用法见 `SETUP-cloudflare.md`。
