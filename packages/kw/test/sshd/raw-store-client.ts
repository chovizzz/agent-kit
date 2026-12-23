/**
 * KW6 6a3 ssh-sshd:容器内原始存储读写进程(`raw-store-serve.mjs`)的宿主侧客户端。存放目录在容器内的命名卷上
 * (宿主机绑定挂载在负载下视图不一致,见 run.sh),原始存储断言与篡改一律经它。操作集与语义同
 * `test/helpers/raw-store.mjs`(两侧是同一份实现),只是每个操作返回 Promise。
 * 进程退出或回了无法解析的行:之后一切调用失败(不重连、不静默重试)。
 */
import type { Spawned } from '../../src/remote/ssh-transport.js';
import { RAW_OPS } from '../helpers/raw-store.mjs';
import type { RawOps } from '../helpers/raw-store.mjs';
import type { RawStore } from '../helpers/ssh-bench.js';

type Waiter = { resolve(v: unknown): void; reject(e: Error): void };

export function rawStoreOverProcess(p: Spawned): RawStore & { close(): void } {
  const waiting = new Map<number, Waiter>();
  const dec = new TextDecoder();
  let buf = '';
  let next = 1;
  let broken: Error | null = null;
  const fail = (e: Error): void => {
    broken ??= e;
    for (const w of waiting.values()) w.reject(broken);
    waiting.clear();
  };
  p.onData((b) => {
    buf += dec.decode(b, { stream: true });
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let r: { id?: unknown; ok?: unknown; value?: unknown; error?: unknown };
      try {
        r = JSON.parse(line) as typeof r;
      } catch {
        fail(new Error('raw-store: unparsable reply'));
        return;
      }
      const w = typeof r.id === 'number' ? waiting.get(r.id) : undefined;
      if (w === undefined) {
        fail(new Error('raw-store: reply for unknown request'));
        return;
      }
      waiting.delete(r.id as number);
      if (r.ok === true) w.resolve(r.value);
      else w.reject(new Error(`raw-store: ${String(r.error)}`));
    }
  });
  p.onExit((code) => fail(new Error(`raw-store: process exited (${String(code)})`)));
  const call = (op: keyof RawOps, args: unknown[]): Promise<unknown> => {
    if (broken !== null) return Promise.reject(broken);
    const id = next++;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      p.write(new TextEncoder().encode(`${JSON.stringify({ id, op, args })}\n`));
    });
  };
  const store = Object.fromEntries(
    RAW_OPS.map((op) => [op, (...args: unknown[]) => call(op, args)]),
  ) as unknown as RawStore;
  return { ...store, close: () => p.end() };
}
