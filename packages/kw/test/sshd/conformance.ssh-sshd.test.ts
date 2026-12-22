/**
 * KW6 §20.2 `ssh-sshd` harness(重型):被测业务实现与 `ssh-loopback` 相同,只把「怎样到达远端」换成真 ssh 客户端连
 * 一次性 sshd 容器(只绑回环,指纹固定,跑完由 run.sh 删除)。用例体与 remote-mem / ssh-loopback 同一份(`conformance.ts`)。
 */
import { afterAll } from 'vitest';
import { makePubEnv } from '../helpers/pub-env.js';
import type { PubEnv } from '../helpers/pub-env.js';
import { sshBenchOf, tempDirFactory } from '../helpers/ssh-bench.js';
import { describePublishConformance } from '../publish/conformance.js';
import { sshdEnv } from './env.js';

let seed: Promise<PubEnv> | undefined;
async function seeded(): Promise<PubEnv> {
  seed ??= (async () => {
    const e = makePubEnv();
    for (let g = 1; g <= 6; g++) await e.snap(g);
    return e;
  })();
  return (await seed).fork();
}

const env = sshdEnv();
const opened: Array<{ kill(): void; close(): void }> = [];
afterAll(() => {
  for (const b of opened.splice(0).reverse()) b.close();
});

describePublishConformance({
  name: 'ssh-sshd',
  strategy: 'base_bound',
  backend: 'ssh',
  timeoutMs: 4 * 3_600_000,
  create: async (onReach) => {
    for (const b of opened.splice(0).reverse()) b.close();
    return sshBenchOf(
      await seeded(),
      onReach,
      {
        spawn: env.spawn,
        trust: env.trust,
        host: env.host,
        port: env.port,
        newDir: tempDirFactory(env.localBase, env.remoteBase),
        // 真 sshd 会解析主机名:换成同一数据目录在容器里的第二个挂载点(同一存放目录,目标身份不同)
        retarget: (cur) => {
          if (!cur.remote.startsWith(`${env.remoteBase}/`))
            throw new Error('ssh-sshd: retarget from unexpected dir');
          return {
            host: cur.host,
            remote: env.remoteAltBase + cur.remote.slice(env.remoteBase.length),
          };
        },
      },
      opened,
    );
  },
});
