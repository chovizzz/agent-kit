/**
 * KW6 6a3 `kw remote-store --stdio` 命令入口:参数恰为 `--stdio`;stdout 只走帧(错误不回显);退出码按会话结局。
 */
import { describe, expect, it } from 'vitest';
import { FrameDecoder, PROTO, encodeFrame } from '../../src/remote/protocol.js';
import { cliEnv } from '../helpers/cli-env.js';
import { channel } from '../helpers/ssh-inproc.js';

function io() {
  const input = channel();
  const written: Uint8Array[] = [];
  return {
    input,
    written,
    io: { input: input.iter, write: async (b: Uint8Array) => void written.push(b) },
  };
}

describe('kw remote-store(§20.5 命令入口)', () => {
  it.each([[[]], [['--stdio', '--stdio']], [['--json']], [['--stdio', 'x']]])(
    '参数 %j 不对 -> 退出码 2,stdout 与 stderr 都不写',
    async (args) => {
      const s = io();
      const e = cliEnv({ host: { remoteStoreIo: s.io } });
      const r = await e.run(['remote-store', ...(args as string[])]);
      expect(r.code).toBe(2);
      expect(r.out).toBe('');
      expect(r.err).toBe('');
      expect(s.written).toEqual([]);
    },
  );

  it('宿主没有标准流 -> 退出码 3', async () => {
    const e = cliEnv();
    const r = await e.run(['remote-store', '--stdio']);
    expect(r.code).toBe(3);
    expect(r.out + r.err).toBe('');
  });

  it('对端直接关闭 -> 0;违例 -> 3 且只写一帧 fatal', async () => {
    const a = io();
    const ea = cliEnv({ host: { remoteStoreIo: a.io } });
    a.input.close();
    expect((await ea.run(['remote-store', '--stdio'])).code).toBe(0);

    const b = io();
    const eb = cliEnv({ host: { remoteStoreIo: b.io } });
    b.input.push(encodeFrame({ op: 'head_read', id: 1 }));
    const r = await eb.run(['remote-store', '--stdio']);
    expect(r.code).toBe(3);
    expect(r.out + r.err).toBe('');
    const frames = b.written.flatMap((x) => new FrameDecoder().push(x));
    expect(frames.map((f) => f.header)).toEqual([{ t: 'fatal', reason: 'order', blen: 0 }]);
  });

  it('握手被拒(目录不在可用位置)-> 3,应答只带码与 reason 枚举', async () => {
    const s = io();
    const e = cliEnv({ host: { remoteStoreIo: s.io } });
    s.input.push(encodeFrame({ op: 'hello', id: 1, proto: PROTO, dir: '/nowhere/kw/demo' }));
    const r = await e.run(['remote-store', '--stdio']);
    expect(r.code).toBe(3);
    const frames = s.written.flatMap((x) => new FrameDecoder().push(x));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.header).toMatchObject({ t: 'err', id: 1 });
    for (const k of Object.keys(frames[0]!.header))
      expect(['blen', 'code', 'id', 'reason', 't']).toContain(k);
    expect(JSON.stringify(frames[0]!.header)).not.toContain('nowhere');
  });
});
