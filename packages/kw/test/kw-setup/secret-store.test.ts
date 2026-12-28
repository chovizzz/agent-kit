/**
 * KW6 6b3-4 钥匙串端口(`setup/secret-store.ts`,§20.21 第 4 条):值只经标准输入交给 `security`,argv 不含值;
 * 读回形状严格;缺工具、失败、超时都是固定枚举。子进程是记录调用的假端口(离线项目不起真子进程)。
 */
import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type { ProcessOutcome, ProcessRunner, ProcessSpec } from '../../src/ports/process.js';
import { KeychainError, SECURITY_TOOL, macKeychain } from '../../src/setup/secret-store.js';
import { utf8 } from '../../src/util/hash.js';

const ITEM = { service: 'kw-query-token', account: 'demo:kw-demo' };
const VALUE = 'c5'.repeat(32);

function runner(
  reply: (s: ProcessSpec) => ProcessOutcome,
): ProcessRunner & { calls: ProcessSpec[] } {
  const calls: ProcessSpec[] = [];
  return {
    calls,
    run: (s) => {
      calls.push(s);
      return Promise.resolve(reply(s));
    },
  };
}
const exited = (code: number, out = ''): ProcessOutcome => ({
  kind: 'exited',
  code,
  stdout: utf8(out),
});

/** 调用的结局:值或枚举(不把错误对象交给断言)。 */
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    const v = await p;
    return v === null ? 'null' : v === undefined ? 'ok' : `value:${String(v)}`;
  } catch (e) {
    return e instanceof KeychainError ? e.reason : 'other';
  }
}

describe('钥匙串端口(macOS security)', () => {
  // MUTATION-ANCHOR(测试侧): M-SETUP-KEYCHAIN-STDIN
  it('写:值只在标准输入的一行命令里,argv 恰为 [-i];环境只有 HOME', async () => {
    const r = runner(() => exited(0));
    const kc = macKeychain({ runner: r, homeDir: '/home/u' });
    expect(await outcome(kc.write(ITEM, VALUE, 'create'))).toBe('ok');
    expect(r.calls).toHaveLength(1);
    const c = r.calls[0] as ProcessSpec;
    expect(c.file).toBe(SECURITY_TOOL);
    expect(c.args).toEqual(['-i']);
    expect(c.args.join(' ')).not.toContain(VALUE);
    expect(c.stdin).toBe(`add-generic-password -s kw-query-token -a demo:kw-demo -w ${VALUE}\n`);
    expect(c.env).toEqual({ HOME: '/home/u' });
    expect(await outcome(kc.write(ITEM, VALUE, 'replace'))).toBe('ok');
    expect(r.calls[1]?.stdin.startsWith('add-generic-password -U ')).toBe(true);
  });

  it('读:argv 只有子命令、服务名、账户名与 -w;去掉恰一个换行', async () => {
    const r = runner(() => exited(0, `${VALUE}\n`));
    const kc = macKeychain({ runner: r, homeDir: '/home/u' });
    expect(await outcome(kc.read(ITEM))).toBe(`value:${VALUE}`);
    expect(r.calls[0]?.args).toEqual([
      'find-generic-password',
      '-s',
      'kw-query-token',
      '-a',
      'demo:kw-demo',
      '-w',
    ]);
    expect(r.calls[0]?.stdin).toBe('');
  });

  it.each([
    ['不存在(44)', exited(44), 'null'],
    ['其他非零退出', exited(1), 'keychain_failed'],
    ['工具启动不了', { kind: 'spawn_failed' } as ProcessOutcome, 'keychain_tool_missing'],
    ['超时中止', { kind: 'aborted' } as ProcessOutcome, 'keychain_failed'],
    ['输出过大', { kind: 'output_too_large' } as ProcessOutcome, 'keychain_value_shape'],
    ['值带两个换行', exited(0, `${VALUE}\n\n`), 'keychain_value_shape'],
    ['值大写', exited(0, `${VALUE.toUpperCase()}\n`), 'keychain_value_shape'],
    ['值过短', exited(0, 'c5\n'), 'keychain_value_shape'],
  ])('读的结局(%s)', async (_n, out, want) => {
    const kc = macKeychain({ runner: runner(() => out), homeDir: '/home/u' });
    expect(await outcome(kc.read(ITEM))).toBe(want);
  });

  it.each([
    ['工具启动不了', { kind: 'spawn_failed' } as ProcessOutcome, 'keychain_tool_missing'],
    ['非零退出', exited(1), 'keychain_failed'],
  ])('写的结局(%s)', async (_n, out, want) => {
    const kc = macKeychain({ runner: runner(() => out), homeDir: '/home/u' });
    expect(await outcome(kc.write(ITEM, VALUE, 'create'))).toBe(want);
  });

  it('写入前核形状:不合形状的值零子进程;项名带空白零子进程', async () => {
    const r = runner(() => exited(0));
    const kc = macKeychain({ runner: r, homeDir: '/home/u' });
    expect(await outcome(kc.write(ITEM, `${VALUE} -U`, 'create'))).toBe('keychain_value_shape');
    expect(await outcome(kc.write({ ...ITEM, account: 'demo kw' }, VALUE, 'create'))).toBe(
      'keychain_item_shape',
    );
    expect(await outcome(kc.read({ ...ITEM, service: '-s' }))).toBe('keychain_item_shape');
    expect(r.calls).toHaveLength(0);
  });

  it('换行注入:项名或值带换行一律零子进程', async () => {
    const r = runner(() => exited(0));
    const kc = macKeychain({ runner: r, homeDir: '/home/u' });
    for (const item of [
      { ...ITEM, account: 'demo\ndelete-keychain' },
      { ...ITEM, account: 'demo\n' },
      { ...ITEM, service: 'kw\nx' },
    ]) {
      expect(await outcome(kc.write(item, VALUE, 'create'))).toBe('keychain_item_shape');
      expect(await outcome(kc.read(item))).toBe('keychain_item_shape');
    }
    expect(await outcome(kc.write(ITEM, `${VALUE}\n`, 'create'))).toBe('keychain_value_shape');
    expect(r.calls).toHaveLength(0);
  });

  it('错误对象不带值:消息、栈与展开里都没有', async () => {
    const texts: string[] = [];
    const grab = async (p: Promise<unknown>): Promise<void> => {
      try {
        await p;
      } catch (e) {
        texts.push(`${String(e)} ${inspect(e, { depth: 10, showHidden: true })}`);
      }
    };
    const bad = macKeychain({ runner: runner(() => exited(0, `${VALUE}\n\n`)), homeDir: '/h' });
    await grab(bad.read(ITEM));
    const fail = macKeychain({ runner: runner(() => exited(1, VALUE)), homeDir: '/h' });
    await grab(fail.read(ITEM));
    await grab(fail.write(ITEM, VALUE, 'create'));
    await grab(fail.write(ITEM, `${VALUE} -U`, 'create'));
    expect(texts).toHaveLength(4);
    for (const t of texts) expect(t).not.toContain(VALUE);
  });

  // MUTATION-ANCHOR(测试侧): M-SETUP-KEYCHAIN-TIMEOUT
  it('挂起的调用到时限即被中止,按 keychain_failed 返回;返回后不留定时器', async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const hung: ProcessRunner = {
        run: (_s, sig) =>
          new Promise((res) => {
            signals.push(sig);
            sig.addEventListener('abort', () => res({ kind: 'aborted' }));
          }),
      };
      const kc = macKeychain({ runner: hung, homeDir: '/home/u', timeoutMs: 1000 });
      for (const call of [() => kc.read(ITEM), () => kc.write(ITEM, VALUE, 'create')]) {
        const p = outcome(call());
        await vi.advanceTimersByTimeAsync(999);
        expect(signals.at(-1)?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signals.at(-1)?.aborted).toBe(true);
        expect(await p).toBe('keychain_failed');
      }
      const quick = macKeychain({ runner: runner(() => exited(44)), homeDir: '/home/u' });
      expect(await outcome(quick.read(ITEM))).toBe('null');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
