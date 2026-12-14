import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createProcessRunner } from '../../src/adapters/cli-runner.js';
import type { SpawnFn } from '../../src/adapters/cli-runner.js';
import type { ProcessSpec } from '../../src/ports/process.js';

/** 受控子进程替身:测试自己决定何时发 data / close(真 spawn 在测试进程里被断网桩打掉)。 */
class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stdin = Object.assign(new EventEmitter(), { end: (): void => undefined });
  kills: string[] = [];
  kill(sig: string): boolean {
    this.kills.push(sig);
    return true;
  }
}
const spec = (max: number): ProcessSpec => ({
  file: '/x',
  args: [],
  cwd: '/',
  env: {},
  stdin: '',
  maxStdoutBytes: max,
});
const mk = (): {
  child: FakeChild;
  run: (max: number, s?: AbortSignal) => ReturnType<ReturnType<typeof createProcessRunner>['run']>;
} => {
  const child = new FakeChild();
  const spawnFn = (() => child) as unknown as SpawnFn;
  const r = createProcessRunner(spawnFn);
  return { child, run: (max, s = new AbortController().signal) => r.run(spec(max), s) };
};
/** 声称有 2^40 字节的「块」:任何按它累计总量去分配缓冲区的实现都会抛 RangeError。 */
const HUGE = { length: 2 ** 40 } as unknown as Uint8Array;

describe('cli-runner 超限 / 中止后的收尾', () => {
  it('对照:未超限正常退出 -> exited,stdout 是收到的字节', async () => {
    const { child, run } = mk();
    const p = run(10);
    child.stdout.emit('data', new Uint8Array([1, 2, 3]));
    child.emit('close', 0);
    expect(await p).toEqual({ kind: 'exited', code: 0, stdout: new Uint8Array([1, 2, 3]) });
  });
  it('累计超限(每块单独都合法)-> output_too_large;恰好等于上限不算超限', async () => {
    const a = mk();
    const p = a.run(4);
    a.child.stdout.emit('data', new Uint8Array(3));
    a.child.stdout.emit('data', new Uint8Array(2));
    expect(await p).toEqual({ kind: 'output_too_large' });
    const b = mk();
    const q = b.run(4);
    b.child.stdout.emit('data', new Uint8Array(3));
    b.child.stdout.emit('data', new Uint8Array(1));
    b.child.emit('close', 0);
    expect(await q).toMatchObject({ kind: 'exited', code: 0 });
  });
  it('超限 -> output_too_large 并 SIGKILL;之后再来 data / close 不分配、不抛、结果不变', async () => {
    const { child, run } = mk();
    const p = run(4);
    child.stdout.emit('data', new Uint8Array(5));
    expect(await p).toEqual({ kind: 'output_too_large' });
    expect(child.kills).toEqual(['SIGKILL']);
    expect(() => child.stdout.emit('data', HUGE)).not.toThrow();
    expect(() => child.emit('close', 0)).not.toThrow();
    expect(child.kills).toEqual(['SIGKILL']);
  });
  it('中止 -> aborted;之后再来 data / close 同样不分配、不抛', async () => {
    const { child, run } = mk();
    const ac = new AbortController();
    const p = run(1000, ac.signal);
    child.stdout.emit('data', new Uint8Array(3));
    ac.abort();
    expect(await p).toEqual({ kind: 'aborted' });
    expect(child.kills).toEqual(['SIGKILL']);
    expect(() => child.stdout.emit('data', HUGE)).not.toThrow();
    expect(() => child.emit('close', 0)).not.toThrow();
  });
});
