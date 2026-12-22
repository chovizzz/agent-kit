// 临时诊断(不合入):打印 FM09 路径上各次分配的结果与错误细节。
import { it } from 'vitest';
import { makePubEnv } from '../helpers/pub-env.js';
import { sshBenchOf, tempDirFactory } from '../helpers/ssh-bench.js';
import { sshdEnv } from './env.js';

const show = (e: unknown): string => {
  const o = e as { code?: unknown; detail?: unknown; message?: unknown; stack?: unknown };
  return JSON.stringify({
    code: o.code,
    detail: o.detail,
    message: o.message,
    stack: String(o.stack).split('\n').slice(0, 6),
  });
};

it('zz-diag alloc', { timeout: 600_000 }, async () => {
  const env = sshdEnv();
  const opened: Array<{ kill(): void; close(): void }> = [];
  const pts: string[] = [];
  for (const mode of ['plain', 'lost', 'plain', 'lost', 'plain'] as const) {
    const b = sshBenchOf(
      makePubEnv(),
      (p) => pts.push(p),
      {
        spawn: env.spawn,
        trust: env.trust,
        host: env.host,
        port: env.port,
        newDir: tempDirFactory(env.localBase, env.remoteBase),
        retarget: (c) => c,
      },
      opened,
    );
    const a = b.remote!.allocators('d1');
    for (let i = 0; i < 3; i++) {
      if (mode === 'lost' && i === 0) a.fault('response_lost');
      const t = Date.now();
      try {
        const n = await a.generation();
        console.log('ZZDIAG', mode, i, 'gen ok', n, Date.now() - t);
      } catch (e) {
        console.log('ZZDIAG', mode, i, 'gen err', show(e), Date.now() - t);
      }
    }
    for (let i = 0; i < 2; i++) {
      if (mode === 'lost' && i === 0) a.fault('response_lost');
      try {
        console.log('ZZDIAG', mode, i, 'rev ok', await a.revision(3));
      } catch (e) {
        console.log('ZZDIAG', mode, i, 'rev err', show(e));
      }
    }
    for (const o of opened.splice(0).reverse()) o.close();
  }
  console.log('ZZDIAG points', pts.join(','));
});
