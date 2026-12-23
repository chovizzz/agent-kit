/**
 * KW6 6a3 重型:`kw setup ssh` 在一次性 sshd 容器上从零、重跑、逐步注入失败后续跑;真 ssh 的指纹固定(未知 / 不符
 * 指纹 = E_BACKEND_IO,远端零写)。本机配置在 MemFs;远端目录在容器内的命名卷上,经容器内读写进程核对。
 */
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { FrameDecoder } from '../../src/remote/protocol.js';
import { ALLOC_INITIAL, READY_RECORD, REMOTE_FILES, ownerRecord } from '../../src/remote/server.js';
import { createSshBackend, sshDestOf } from '../../src/remote/ssh-transport.js';
import type { SpawnPort } from '../../src/remote/ssh-transport.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { tmpRoot } from '../helpers/real-process.js';
import { sshdEnv } from './env.js';

const env = sshdEnv();
const raw = env.raw();
const made: string[] = [];
const hostMade: string[] = [];
afterAll(async () => {
  for (const d of made.splice(0)) await raw.rmtree(d);
  for (const d of hostMade.splice(0)) rmSync(d, { recursive: true, force: true });
  env.closeRaw();
});

/** 一个新的空父目录(0700);返回存放目录相对存放根的路径与容器内的 `storage.ssh.dir`。 */
async function freshDir(): Promise<{ rel: string; remote: string }> {
  const name = await raw.mkdtemp('kw-setup-');
  made.push(name);
  return { rel: `${name}/demo`, remote: `${env.remoteBase}/${name}/demo` };
}

/** 一层快照(目录权限、文件权限与文本);目录不存在 -> {}。 */
const tree = async (rel: string): Promise<Record<string, string>> => await raw.snapshot(rel);

const yamlOf = (dir: string) =>
  [
    'version: 2',
    'project:',
    '  name: demo',
    '  corpus: fixture',
    'storage:',
    '  backend: ssh',
    '  ssh:',
    `    host: ${env.host}`,
    `    port: ${env.port}`,
    `    user: ${env.user}`,
    `    dir: ${dir}`,
    '    approval_id: appr-ssh-1',
    '',
  ].join('\n');

function world(remoteDir: string) {
  let cut: string | null = null;
  const ops: string[] = [];
  const spawn: SpawnPort = (file, args, e) => {
    const p = env.spawn(file, args, e);
    const dec = new FrameDecoder();
    return {
      ...p,
      write: (b) => {
        for (const f of dec.push(b)) {
          const name = f.header['name'];
          const op =
            typeof name === 'string' ? `${String(f.header['op'])}:${name}` : String(f.header['op']);
          ops.push(op);
          if (cut === op) {
            cut = null;
            p.kill();
            return;
          }
        }
        p.write(b);
      },
    };
  };
  const e = cliEnv({ host: { sshPorts: () => ({ spawn, trust: env.trust }) } });
  e.mem.writeFile(CONFIG, yamlOf(remoteDir), 0o600);
  e.mem.setMode(CONFIG.slice(0, CONFIG.lastIndexOf('/')), 0o700);
  return {
    e,
    ops,
    cutAt: (op: string) => (cut = op),
    run: (...extra: string[]) =>
      e.run(['setup', 'ssh', env.host, '--config', CONFIG, '--json', ...extra]),
  };
}

const outcomes = (out: string): string[] =>
  (JSON.parse(out) as { steps: Array<{ outcome: string }> }).steps.map((s) => s.outcome);

describe('ssh-sshd:kw setup ssh', () => {
  it('从零 -> 全部完成;重跑零 apply、字节不变;--check 零写', async () => {
    const d = await freshDir();
    const w = world(d.remote);
    const one = await w.run();
    expect(one.err).toBe('');
    expect(one.code).toBe(0);
    expect(outcomes(one.out)).toEqual([
      'skipped',
      'skipped',
      'applied',
      'applied',
      'applied',
      'applied',
    ]);
    const after = await tree(d.rel);
    expect(after['.']).toBe('d700');
    expect(await raw.read(`${d.rel}/${REMOTE_FILES.owner}`)).toBe(
      new TextDecoder().decode(ownerRecord('demo', 'fixture')),
    );
    expect(await raw.read(`${d.rel}/${REMOTE_FILES.alloc}`)).toBe(ALLOC_INITIAL);
    expect(await raw.read(`${d.rel}/${REMOTE_FILES.ready}`)).toBe(READY_RECORD);
    const before = await tree(d.rel);
    w.ops.length = 0;
    const two = await w.run();
    expect(two.code).toBe(0);
    expect(outcomes(two.out)).toEqual(Array(6).fill('skipped'));
    expect(w.ops.filter((o) => o.startsWith('setup_'))).toEqual([]);
    expect(await tree(d.rel)).toEqual(before);
    expect((await w.run('--check')).code).toBe(0);
    expect(await tree(d.rel)).toEqual(before);
  });

  it('--check 从零:零写,退出码 3', async () => {
    const d = await freshDir();
    const w = world(d.remote);
    const r = await w.run('--check');
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_SETUP_STEP');
    expect(await tree(d.rel)).toEqual({});
  });

  it.each(['setup_mkdir', 'setup_put:owner', 'setup_put:alloc', 'setup_put:ready'])(
    '会话在 %s 到达远端前断开:失败;重跑续完,终态与不中断一致',
    async (at) => {
      const clean = await freshDir();
      expect((await world(clean.remote).run()).code).toBe(0);
      const want = await tree(clean.rel);
      const d = await freshDir();
      const w = world(d.remote);
      w.cutAt(at);
      const one = await w.run();
      expect(one.code).toBe(3);
      expect(outcomes(one.out)).toContain('failed');
      const two = await w.run();
      expect(two.code).toBe(0);
      expect(await tree(d.rel)).toEqual(want);
    },
  );

  it('别的语料类别已登记:冲突,零写', async () => {
    const other = await freshDir();
    const w0 = world(other.remote);
    expect((await w0.run()).code).toBe(0);
    await raw.write(
      `${other.rel}/${REMOTE_FILES.owner}`,
      new TextDecoder().decode(ownerRecord('demo', 'real')),
      true,
    );
    const before = await tree(other.rel);
    const r = await world(other.remote).run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"corpus_class"');
    expect(await tree(other.rel)).toEqual(before);
  });
});

describe('ssh-sshd:指纹固定(M-SSH-HOSTKEY-STRICT)', () => {
  const codeOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'resolved';
    } catch (e) {
      return e instanceof KwError ? `${e.code}:${String(e.detail['reason'])}` : 'not_kw';
    }
  };
  it.each([
    ['指纹不符', () => env.wrongKnownHosts],
    [
      '未知主机(known_hosts 为空)',
      () => {
        // known_hosts 由本机 ssh 客户端读:放本机临时目录
        const dir = tmpRoot('kw-kh-');
        hostMade.push(dir);
        const p = join(dir, 'known_hosts');
        writeFileSync(p, '', { mode: 0o600 });
        return p;
      },
    ],
  ])('%s -> E_BACKEND_IO{ssh},远端零写', async (_n, knownHosts) => {
    const d = await freshDir();
    const b = createSshBackend({
      dest: sshDestOf({ host: env.host, port: env.port, user: env.user, dir: d.remote }),
      spawn: env.spawn,
      env: {},
      after: (ms, fn) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
      trust: { knownHosts: knownHosts(), identity: env.trust.identity },
    });
    expect(await codeOf(b.source.readHead())).toBe('E_BACKEND_IO:ssh');
    b.close();
    expect(await tree(d.rel)).toEqual({});
  });
});
