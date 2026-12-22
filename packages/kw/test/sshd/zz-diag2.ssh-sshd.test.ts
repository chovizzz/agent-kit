// 临时诊断(不合入):大量真 ssh 会话下的偶发失败,记录 ssh 退出码、stderr、异常 kill 的调用栈与发布结果。
import { existsSync } from 'node:fs';
import { it } from 'vitest';
import { makePubEnv } from '../helpers/pub-env.js';
import { sshBenchOf, tempDirFactory } from '../helpers/ssh-bench.js';
import { REMOTE_COMMAND } from '../../src/remote/ssh-transport.js';
import type { SpawnPort } from '../../src/remote/ssh-transport.js';
import { realSpawn } from '../setup/real-spawn.js';
import { sshdEnv } from './env.js';

const SSH = ['/usr/bin/ssh', '/opt/homebrew/bin/ssh', '/usr/local/bin/ssh'].find((p) =>
  existsSync(p),
)!;

it('zz-diag2 stress', { timeout: 1_200_000 }, async () => {
  const env = sshdEnv();
  let sessions = 0;
  let anomalies = 0;
  const spawn: SpawnPort = (file, args, e) => {
    if (file !== 'ssh' || args.slice(-REMOTE_COMMAND.length).join(' ') !== REMOTE_COMMAND.join(' '))
      throw new Error('diag: unexpected');
    sessions++;
    const t0 = Date.now();
    const c = realSpawn(SSH, [...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...e },
      shell: false,
    });
    let out = 0;
    let err = '';
    let killed: string | null = null;
    let exited = false;
    const cbs: Array<(code: number | null) => void> = [];
    c.stderr?.on('data', (d: Buffer) => void (err += d.toString('utf8').slice(0, 2000)));
    c.stdout?.on('data', (d: Buffer) => void (out += d.length));
    const fire = (code: number | null, sig?: string | null): void => {
      if (exited) return;
      exited = true;
      if ((code !== 0 || killed !== null || err !== '') && anomalies < 60) {
        anomalies++;
        console.log('ZZSSH', JSON.stringify({ code, sig, out, ms: Date.now() - t0, err, killed }));
      }
      for (const cb of cbs) cb(code);
    };
    c.on('error', (x) => {
      console.log('ZZSSH spawn error', String(x));
      fire(null);
    });
    c.on('close', (code, sig) => fire(code, sig));
    c.stdin?.on('error', () => undefined);
    return {
      write: (b) => void c.stdin?.write(b),
      end: () => void c.stdin?.end(),
      kill: () => {
        killed = (new Error().stack ?? '').split('\n').slice(2, 7).join(' | ');
        c.kill('SIGKILL');
      },
      onData: (cb) => void c.stdout?.on('data', (d: Uint8Array) => cb(new Uint8Array(d))),
      onExit: (cb) => {
        if (exited) cb(null);
        else cbs.push(cb);
      },
    };
  };
  const seed = makePubEnv();
  for (let g = 1; g <= 6; g++) await seed.snap(g);
  const t0 = Date.now();
  let benches = 0;
  let bad = 0;
  while (Date.now() - t0 < 720_000) {
    benches++;
    const opened: Array<{ kill(): void; close(): void }> = [];
    const b = sshBenchOf(
      seed.fork(),
      () => undefined,
      {
        spawn,
        trust: env.trust,
        host: env.host,
        port: env.port,
        newDir: tempDirFactory(env.localBase, env.remoteBase),
        retarget: (c) => c,
      },
      opened,
    );
    for (let g = 1; g <= 6; g++) {
      const procs = [b.proc({ pid: 100 + g }), b.proc({ pid: 200 + g })];
      for (const [i, p] of procs.entries()) {
        try {
          const o = await p.publish({ gen: g, rev: i, id: `r-s${g}-${i}` });
          if (o.kind !== 'committed') {
            bad++;
            console.log('ZZOUT', benches, g, i, JSON.stringify(o));
          }
        } catch (e) {
          bad++;
          const x = e as { code?: unknown; detail?: unknown; stack?: unknown };
          console.log(
            'ZZOUT throw',
            benches,
            g,
            i,
            JSON.stringify({
              code: x.code,
              detail: x.detail,
              stack: String(x.stack).split('\n').slice(0, 6),
            }),
          );
        }
      }
    }
    const a = b.remote!.allocators('d');
    for (let i = 0; i < 3; i++) {
      try {
        await a.generation();
      } catch (e) {
        bad++;
        const x = e as { code?: unknown; detail?: unknown; stack?: unknown };
        console.log(
          'ZZALLOC',
          benches,
          JSON.stringify({
            code: x.code,
            detail: x.detail,
            stack: String(x.stack).split('\n').slice(0, 6),
          }),
        );
      }
    }
    for (const o of opened.splice(0).reverse()) o.close();
  }
  console.log('ZZSUM', JSON.stringify({ benches, sessions, anomalies, bad, ms: Date.now() - t0 }));
});
