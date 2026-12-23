# kw 发布清单

规则见 `CONTRACT.md` §21.2 与 §21.3。打 tag、批准环境部署、改 dist-tag 由负责人做;代理不做这三件事。

## 首发前的一次性设置

1. 仓库 Settings → Environments → `npm-publish`:如果配了只允许某些 tag 的部署规则,加上 `kw-v*`。不加时 kw 的发布 job 会被环境拒绝,主包不受影响。
2. npm 上的 `NPM_TOKEN`:确认它对 `@chovizzz` 范围有发布权,并且能发布新包。细粒度令牌若只授权了已存在的包,首发会被 registry 拒绝。
3. 分支保护的必需检查里不加 `kw-pack-dry-run`(`ci.yml` 里的 kw 打包演练 job)。

## 发一个版本

1. 在一个合入 main 的提交里同时改三处:`packages/kw/package.json` 的 `version`、`src/util/versions.ts` 的 `TOOL_VERSION`、`src/util/compat.ts` 与 `docs/INSTALL.md`「版本对应」表各加一行。升号规则见 §21.6 第 4 条。
2. 首发先发预发布版本,例如 `0.1.0-rc.0`。在 main 上该提交打 tag 并推送:

   ```sh
   git tag kw-v0.1.0-rc.0 <main 上的提交>
   git push origin kw-v0.1.0-rc.0
   ```

3. `kw-release` 工作流启动后在环境审核处批准。工作流依次核 tag 文法、tag 提交在 main 上、tag 版本与上面两处版本相等,跑 kw 的类型检查、三组测试、lint 与格式检查,构建并打包,打包门禁通过后复核摘要、包名与版本,最后 `npm publish`。预发布版本进 `rc`,正式版本进 `latest`。
4. 发布后跑 §21.9 的 C4(从 registry 安装冒烟)。通过后按同样步骤发 `0.1.0`。

## 改 dist-tag

在 Actions 里手动运行 `kw-dist-tag`,输入版本(如 `0.1.0`)与标签名(如 `latest`)。包名固定为 `@chovizzz/kw`;版本只接受 `X.Y.Z` 或 `X.Y.Z-rc.N`。

## 出错时

- 发布步骤报红:先 `npm view @chovizzz/kw@<版本>` 看 registry 上是否已有该版本,再决定是否重跑。npm 拒绝重复发布同一版本。
- 发错了版本:`npm deprecate @chovizzz/kw@<版本> "<原因>"`,再发一个修订版本。不用 `npm unpublish`。
- tag 打错(形状不对、不在 main 上、版本不符):工作流在前置步骤失败,没有发布。删掉远端 tag 后重新打。
- 打包步报 `kind:node_modules/yaml/...` 或「hard-linked files in bundled yaml」:安装时没有逐个复制文件。pnpm 在 Linux 上缺省从存储硬链接,内容相同的两个文件共用一个 inode,打进 tgz 后成了硬链接条目,门禁按非常规文件拒。两处工作流的安装都带 `--package-import-method=copy`;在 Linux 上自己打包也要带。
- 主包冻结期间 kw 照常可发。需要连 kw 一起停时,不打 `kw-v*` tag,或在仓库设置里停用 `kw-release` 工作流。
