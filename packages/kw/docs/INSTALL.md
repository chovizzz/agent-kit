# 安装 kw

安装步骤、成员端点接入与 ssh 存放主机的准备在后续版本补齐。本页先给出版本对应关系与两条已知行为。

## 版本对应

`kw --version` 输出包版本、帧协议版本 `proto` 与写入用的 `kw_contract`;`kw --version --json` 另给可读的 `kw_contract` 集合与配置文件版本。

| kw | proto | kw_contract | 可读的 kw_contract | config_version |
| --- | --- | --- | --- | --- |
| 0.0.0 | 2 | 3 | 1, 2, 3 | 2 |

ssh 两端按 `proto` 逐字相等判断能否连接,不相等时报 `E_BACKEND_PROTO`。`proto` 或 `kw_contract` 升级时,全体成员与存放主机先一起升级到同一版本,再构建。

## Node 版本

kw 需要 Node.js 22 或更高。在更低版本上运行 `kw` 命令,stderr 输出一行 `E_NODE_UNSUPPORTED: kw requires Node.js >= 22`,退出码 3,不写文件。

ssh 存放主机上的 Node 低于 22 时,远端 `kw remote-store --stdio` 在握手前以退出码 3 结束,本机命令报 `E_BACKEND_PROTO`,`reason` 为 `no_helper`(与远端没装 `kw` 时相同)。

## 工具目录的判定

包目录的真实路径里有名为 `node_modules` 的一级目录时,工具目录就是包目录本身,不会把外层的 git 仓库当成工具目录。把 kw 的仓库检出放在名为 `node_modules` 的目录下也按安装处理;输出位置照旧不能落在 git 工作树内(`allow_inside_git` 缺省为 false)。
