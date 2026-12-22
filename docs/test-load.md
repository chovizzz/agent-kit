# 测试负载规则

全量套件在多任务共用、CPU 超订的机器上跑时,耗时会比空闲机器高一个量级,默认 20s 超时因此偶发红。本文记录取样结果、根因分类和处理办法。

## 新用例的目标

- 单个用例 < 5s,单个文件 < 60s(按空闲机器计)。
- 超过时先降耗:复用夹具与解析结果、不重复起子进程、统计量按 key 缓存。
- 降不下来再进重车道(`vitest.config.ts` 的 `HEAVY_TEST_FILES`),不靠调大超时、重试、sleep、减置换次数或删用例解决。
- 放宽默认超时的测试文件必须进重车道,或登记在 `test/hygiene/heavy-lane.test.ts` 的存量清单里(守护用例会报漏)。

## 处理办法

1. vitest 分两个 project:`main` 先跑,`heavy` 在其后以 2 个 worker 跑。只消除套件自身的争用,挡不住机器上别的任务。
   没有做成 1 个 worker:全串行会让 CI(4 核,30 分钟上限)与 A12(单次全量 20 分钟上限)逼近总时限。
2. `test/rsi/closure-util.ts` 按「路径 + 源码文本 + 口径」缓存解析结果,闭包类断言不再反复解析同一批文件。
3. `test/rsi/calib/` 缓存重复的区间计算,参照侧正态尾改查表。
4. `test/redact/seeds` 的变异自检(固定 seed,确定性)两条用例共用一次计算。
5. `test/ops/zero-write` 的 `--selftest` 把合成仓库放在 KIT_TMP 下。原先放在本仓库 `.state/test-tmp` 里,自检每轮前后的 `git status --untracked-files=all` 会扫整个检出,19 次运行、每轮前后各一次,合计数十次;并行用例对检出的写入也会混进这项比较。

## 根因分类

| 类别     | 说明                                                    |
| -------- | ------------------------------------------------------- |
| 子进程   | 用例里反复起真 git / CLI 进程,超订时单次耗时成倍放大    |
| 静态扫描 | 全仓 AST / import 闭包 / eslint,单线程 CPU,随源码量增长 |
| CPU 统计 | 置换检验、穷举                                          |
| 墙钟断言 | 断言 2s 内退出或依赖内部时间预算,对争用最敏感           |

## 重车道名单

「最慢用例 / 超时」取自一次超订机器上的全量取样(8 个 worker 以上并发),超时为按源码写法估计的该文件最大值;「红」是那次失败的用例数。

| 文件(test/)                           | 类别     | 最慢用例 / 超时 | 红  |
| ------------------------------------- | -------- | --------------- | --- |
| accept/a14.test.ts                    | 子进程   | 51s / 20s       | 9   |
| accept/a3.test.ts                     | 子进程   | 36s / 20s       | 1   |
| accept/a5.test.ts                     | 子进程   | 234s / 120s     | 3   |
| accept/a6.test.ts                     | 子进程   | 209s / 120s     | 2   |
| accept/a8.test.ts                     | 子进程   | 21s / 20s       | 1   |
| build/phase-step.test.ts              | 子进程   | 66s / 20s       | 4   |
| commands/attest-tile.test.ts          | 子进程   | 23s / 20s       | 1   |
| commands/calibrate.test.ts            | 子进程   | 230s / 240s     |     |
| commands/promote.test.ts              | 子进程   | 19s / 20s       |     |
| commands/reflect-rsi-lock.test.ts     | 子进程   | 20s / 20s       | 1   |
| guards/criteria.test.ts               | 子进程   | 40s / 300s      | 1   |
| guards/frozen.test.ts                 | 子进程   | 27s / 20s       | 7   |
| judge/prompt-trace.test.ts            | 子进程   | 20s / 20s       | 1   |
| ops/zero-write.test.ts                | 子进程   | 60s / 120s      | 1   |
| rsi/b5c-salvage.test.ts               | 子进程   | 132s / 240s     | 1   |
| rsi/d3nf/near-freeze-props.test.ts    | 子进程   | 37s / 20s       | 1   |
| rsi/purge-personal/foreground.test.ts | 子进程   | 20s / 20s       | 1   |
| sync/recovery.test.ts                 | 子进程   | 19s / 20s       |     |
| build/phase-seams.test.ts             | 静态扫描 | 389s / 300s     | 1   |
| io/llm-exec-host-env.test.ts          | 静态扫描 | 28s / 20s       | 2   |
| lint/personal-single-git-exit.test.ts | 静态扫描 | 44s / 20s       | 1   |
| lint/run-sync-relay.test.ts           | 静态扫描 | 20s / 20s       | 1   |
| lint/violations.test.ts               | 静态扫描 | 304s / 300s     | 1   |
| reflect/backend-identity.test.ts      | 静态扫描 | 19s / 20s       |     |
| rsi/a4-ingest.test.ts                 | 静态扫描 | 18s / 20s       |     |
| rsi/b5-static.test.ts                 | 静态扫描 | 58s / 20s       | 1   |
| rsi/d1b1/arch.test.ts                 | 静态扫描 | 18s / 20s       |     |
| rsi/d1b2/creation-extra.test.ts       | 静态扫描 | 36s / 20s       | 1   |
| rsi/d3c/d3c-arch.test.ts              | 静态扫描 | 166s / 300s     |     |
| rsi/hooks/a5-gate.test.ts             | 静态扫描 | 24s / 20s       | 1   |
| rsi/l0-commit.test.ts                 | 静态扫描 | 19s / 20s       |     |
| rsi/purge-personal/inject.test.ts     | 静态扫描 | 34s / 20s       | 2   |
| rsi/stage/c1b-closure.test.ts         | 静态扫描 | 26s / 20s       | 1   |
| rsi/store/capgs-headroom.test.ts      | 静态扫描 | 12s / 20s       |     |
| update/installed-closure.test.ts      | 静态扫描 | 22s / 20s       | 1   |
| rsi/calib/interval-exact.test.ts      | CPU 统计 | 28s / 20s       | 2   |
| rsi/calib/interval-mn.test.ts         | CPU 统计 | 17s / 20s       |     |
| rsi/calib/interval-props.test.ts      | CPU 统计 | 100s / 120s     |     |
| rsi/calib/interval.test.ts            | CPU 统计 | 32s / 20s       | 2   |
| redact/seeds.test.ts                  | CPU 统计 | 26s / 20s       | 1   |
| build/phase-seams-dist.test.ts        | 墙钟断言 | 21s / 300s      | 1   |
| build/release-digest.test.ts          | 墙钟断言 | 20s / 20s       | 1   |
| commands/promote-rsi-gate.test.ts     | 墙钟断言 | 14s / 20s       |     |
| rsi/a3-dist.test.ts                   | 墙钟断言 | 复现记录        |     |

## 观察名单(留在主车道)

同一取样里最慢用例超过自身超时 30%、未红且不到 80% 的文件(括号内为 秒/超时秒)。移走重文件后主车道争用变小;这些里再出超时红,就移进重车道。

lint/zero-net-update(15/20)、rsi/d3f/no-trigger-guard(14/20)、commands/b5d-staged(14/20)、rsi/b5c-engine(167/240)、hygiene/no-host-names(13/20)、rsi/store/compactor(81/120)、sync/safe(13/20)、build/release-tag(13/20)、commands/promote-frozen(12/20)、readers/pi/pi-reader(11/20)、rsi/l0-collect-read(69/120)、rsi/b5c-rework(10/20)、commands/retire(11/20)、reflect/gc-personal-ancestors(10/20)、guards/g3(10/20)、doctor/safety(10/20)、sync/snapshot(10/20)、seeds/seeds(10/20)、rsi/l0-crash-matrix(155/300)、rsi/asm/a-closure-util(10/20)、rsi/a4-session(10/20)、update/tar(9/20)、rsi/store/ledger-plan(9/20)、rsi/jv1-host-ingest(9/20)、guards/jv1-host-path-guard(9/20)、ops/zero-write-args(9/20)、guards/path-guard(9/20)、ops/zero-write-b20(9/20)、accept/a2(9/20)、rsi/personal/judge-closure(9/20)、guards/g2(8/20)、rsi/d1a/inert(133/300)、rsi/d1a/near-corpus(8/20)、reflect/before-write(8/20)、reflect/backends/no-leak(8/20)、ops/inventory-refresh(125/300)、io/safe-fs-audit(8/20)、rsi/d3d/ed1-lint-rescan(124/300)、guards/g4(8/20)、build/release-acceptance-ci(8/20)、update/autosync(8/20)、reflect/evidence-prompt(7/20)、guards/calibration(70/180)、commands/wiring(7/20)、rsi/l0-write-faults(67/180)、rsi/l0-closure(7/20)、reflect/backends/cli-backends(7/20)、redact/repo-scan(7/20)、ops/zero-write-exit-decl(7/20)、guards/n4-self-reported-t2(7/20)、commands/r5-e2e(7/20)、update/worker(6/20)、rsi/d4/d4-closure(6/20)、commands/promote-adopt(6/20)、build/write(6/20)、accept/a15(6/20)、rsi/l0-full-scan-4001(100/300)、guards/a4-provenance(6/20)、accept/a4(6/20)、update/provenance-tuf(6/20)、rsi/b5b-confirm-proc(38/120)、rsi/b5-zero-write(6/20)、judge/run(6/20)、accept/entry(6/20)、rsi/stage/c1-inert(92/300)、ops/snapshot(6/20)、io/llm-exec(6/20)、guards/n4-path-guard(6/20)、rsi/taint(89/300)、rsi/d3nf/near-freeze-rule(89/300)、redact/cmd(6/20)、commands/judge(6/20)

## 名单解决不了的项

| 项                                        | 现象                                                                                  | 建议                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| rsi/a3-dist「stdin 永不关闭时 2s 内退出」 | 超订时 2038ms,超线 38ms                                                               | 断言的是产品时限;机器外部负载下仍可能红                 |
| commands/promote-rsi-gate 锁复核          | redact 内部时间预算超时(REDACT_FAIL_CLOSED reasons timeout)                           | 预算在 src;要改需单独立项                               |
| commands/calibrate 零写入钩子             | 比对真实 HOME 目录清单,别的进程写 HOME 就红                                           | 与耗时无关;应改为只比受管路径                           |
| ops/zero-write --selftest                 | 子进程被 `test/ops/helpers.ts` 的 60s spawn 上限杀掉,输出停在半截(不是检测项判错)     | 先看第 5 条改动后的耗时;仍超 60s 再查每轮的 `ps -axeww` |
| rsi/b5c-salvage「暂存 run 超过 5000」     | 用例里逐个建 4999 个目录再跑 3 次 purge,超订时超过 120s                               | 未拆分耗时,没有改                                       |
| commands/calibrate 两条多世界用例         | 每个世界都是真 git 提交,单条约 200s,超订时超过 240s                                   | 未改                                                    |
| 超时后的连带红(如 calibrate 的 ENOTEMPTY) | vitest 判超时后不会中止用例体,它继续建仓库;下一条用例的清理删目录时目录里又出现新文件 | 先消除前面的超时,连带红随之消失                         |
| rsi/calib/interval-exact C1 90% / 95%     | 被测实现 2×20000 次置换 × 上百网格点,空闲机约占 20s 超时的一半以上                    | 置换次数不降;要根治需在 src 做 p(k) 缓存                |

## 验证队列层面的建议

在同时跑着约 6 个其他作业的执行机上,重车道以 2 个 worker 单独跑,名单里的文件照样超时;同一批文件在改动前的主线普查里也是红的。套件内部的分组只能消除套件自身的争用,机器整体超订时 20s 默认超时挡不住。

建议在队列层面处理:全量 vitest 作业只在 load1 / 核数 低于 0.5 的机器上开跑,开跑前达不到就排队等;一台机器同一时刻只跑一份全量 vitest。这一条要在队列工具里实现,本仓库改不了。
