/**
 * KW6 §20.2 `ssh-loopback` harness(单独配置 `vitest.ssh-conformance.config.ts`,缺省套件不跑):被测业务实现 = 远端公共编排 + ssh 传输 + 远端助手(真子进程、真 NodeFs
 * 上的 `local` 实现);只把「经 ssh 到达远端」换成本机子进程。用例体与 `remote-mem` 同一份(`conformance.ts`),
 * 另跑 ssh 专属的 FM12。
 */
import { afterAll } from 'vitest';
import { makePubEnv } from '../helpers/pub-env.js';
import type { PubEnv } from '../helpers/pub-env.js';
import { rawStoreOps } from '../helpers/raw-store.mjs';
import { sshBenchOf } from '../helpers/ssh-bench.js';
import type { Live } from '../helpers/ssh-bench.js';
import { LoopbackPool, loopbackBase } from '../helpers/ssh-loopback.js';
import { describePublishConformance } from './conformance.js';

let seed: Promise<PubEnv> | undefined;
async function seeded(): Promise<PubEnv> {
  seed ??= (async () => {
    const e = makePubEnv();
    for (let g = 1; g <= 6; g++) await e.snap(g);
    return e;
  })();
  return (await seed).fork();
}

const pool = new LoopbackPool(4);
const base = loopbackBase();
const opened: Live[] = [];
afterAll(async () => {
  for (const b of opened.splice(0).reverse()) await b.close();
  pool.closeAll();
});

describePublishConformance({
  name: 'ssh-loopback',
  strategy: 'base_bound',
  family: 'ssh',
  timeoutMs: 3_600_000,
  create: async (onReach) => {
    // 上一个 bench 的会话全部结束(远端进程随 stdin 关闭退出)
    for (const b of opened.splice(0).reverse()) await b.close();
    return await sshBenchOf(
      await seeded(),
      onReach,
      {
        spawn: pool.spawn,
        host: 'store.example.invalid',
        port: 22,
        remoteBase: base,
        raw: rawStoreOps(base),
        // 回环不解析主机名:换主机名仍到达同一个远端助手与目录
        retarget: (cur) => ({ host: `other-${cur.host}`, remote: cur.remote }),
      },
      opened,
    );
  },
});
