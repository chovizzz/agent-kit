// 子进程 `node --import <本文件>`:在任何业务代码之前装上断网桩。
import { installOfflineStubs } from './offline-stub.mjs';

installOfflineStubs();
