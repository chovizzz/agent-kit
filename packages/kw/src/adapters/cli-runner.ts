/**
 * 子进程驱动(唯一引 `node:child_process` 的文件,CONTRACT §16.9 的文件级例外):
 * `shell: false`、环境由调用方完整给出、stderr 丢弃、stdout 有界、abort / 超限即 SIGKILL。
 * 本机与测试进程里 child_process 都被断网桩打掉:真 spawn 路径**未真机演练**(测试走注入替身)。
 */
import { spawn } from 'node:child_process';
import type { ProcessOutcome, ProcessRunner, ProcessSpec } from '../ports/process.js';

export function createProcessRunner(): ProcessRunner {
  return {
    run(spec: ProcessSpec, signal: AbortSignal): Promise<ProcessOutcome> {
      return new Promise<ProcessOutcome>((resolve) => {
        if (signal.aborted) return resolve({ kind: 'aborted' });
        let settled = false;
        const done = (o: ProcessOutcome): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(o);
        };
        let child;
        try {
          child = spawn(spec.file, [...spec.args], {
            cwd: spec.cwd,
            env: { ...spec.env },
            shell: false,
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
          });
        } catch {
          return resolve({ kind: 'spawn_failed' });
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        const onAbort = (): void => {
          child.kill('SIGKILL');
          done({ kind: 'aborted' });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        child.on('error', () => done({ kind: 'spawn_failed' }));
        child.stdout.on('data', (b: Uint8Array) => {
          total += b.length;
          if (total > spec.maxStdoutBytes) {
            child.kill('SIGKILL');
            done({ kind: 'output_too_large' });
            return;
          }
          chunks.push(b);
        });
        child.on('close', (code) => {
          const out = new Uint8Array(total);
          let at = 0;
          for (const c of chunks) {
            out.set(c, at);
            at += c.length;
          }
          done({ kind: 'exited', code: code ?? -1, stdout: out });
        });
        child.stdin.on('error', () => undefined);
        child.stdin.end(spec.stdin);
      });
    },
  };
}
