#!/usr/bin/env node
// 发布包入口(CONTRACT §21.5):Node 版本闸先于任何业务模块。
// - 不得有静态 import 语句(旧 Node 会在闸之前因模块加载失败崩溃);业务入口只经文件末尾那一处动态加载进入。
// - 只用 Node 16 能解析的语法(不用顶层 await)。
// - 不看 argv、不读环境变量与配置、不写文件、不联网;只读 process.versions.node。
// - 下限与 package.json 的 engines.node 是同一个数(测试从 engines 解析下限与这里逐字比较)。
// MUTATION-ANCHOR: M-DIST-NODE-GUARD-FIRST(在此加一条静态 import -> 静态测试红;旧 Node 上会在闸之前崩溃)

// MUTATION-ANCHOR: M-DIST-NODE-ENGINES-SYNC(改成 20 而 engines 仍 >=22 -> 同步测试红)
const MIN_NODE_MAJOR = 22;

const m = /^(\d+)\.\d+\.\d+/.exec(String(process.versions.node));
const major = m === null ? NaN : Number(m[1]);

// MUTATION-ANCHOR: M-DIST-NODE-GUARD(去掉闸 / 放宽比较 -> 旧 Node 负例不再退出码 3)
if (!(major >= MIN_NODE_MAJOR)) {
  process.stderr.write('E_NODE_UNSUPPORTED: kw requires Node.js >= ' + MIN_NODE_MAJOR + '\n');
  process.exitCode = 3;
} else {
  import('../dist/cli/bin.js');
}
