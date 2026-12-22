/**
 * KW6 6a3 重型:`kw setup ssh` 在一次性 sshd 容器上从零、重跑、逐步注入失败后续跑;真 ssh 的指纹固定(未知 / 不符
 * 指纹 = E_BACKEND_IO,远端零写)。本机配置在 MemFs,远端目录经挂载在本机可读。
 */
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { FrameDecoder } from '../../src/remote/protocol.js';
import { ALLOC_INITIAL, READY_RECORD, REMOTE_FILES, ownerRecord } from '../../src/remote/server.js';
import { createSshBackend, sshDestOf } from '../../src/remote/ssh-transport.js';
import type { SpawnPort } from '../../src/remote/ssh-transport.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { removeTreeForce } from '../helpers/ssh-bench.js';
import { sshdEnv } from './env.js';

const env = sshdEnv();
const made: string[] = [];
afterAll(() => {
  for (const d of made.splice(0)) removeTreeForce(d);
});

/** 一个新的空父目录(0700);返回本机路径与容器内的 `storage.ssh.dir`。 */
function freshDir(): { local: string; remote: string } {
  const parent = mkdtempSync(join(env.localBase, 'kw-setup-'));
  chmodSync(parent, 0o700);
  made.push(parent);
  const name = parent.slice(env.localBase.length + 1);
  return { local: join(parent, 'demo'), remote: `${env.remoteBase}/${name}/demo` };
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return out;
  }
  out['.'] = `d${(statSync(dir).mode & 0o777).toString(8)}`;
  for (const n of names) {
    const p = join(dir, n);
    const st = statSync(p);
    out[n] = st.isDirectory()
      ? 'dir'
      : `f${(st.mode & 0o777).toString(8)}:${readFileSync(p, 'utf8')}`;
  }
  return out;
}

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
    const d = freshDir();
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
    expect(statSync(d.local).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(d.local, REMOTE_FILES.owner), 'utf8')).toBe(
      new TextDecoder().decode(ownerRecord('demo', 'fixture')),
    );
    expect(readFileSync(join(d.local, REMOTE_FILES.alloc), 'utf8')).toBe(ALLOC_INITIAL);
    expect(readFileSync(join(d.local, REMOTE_FILES.ready), 'utf8')).toBe(READY_RECORD);
    const before = tree(d.local);
    w.ops.length = 0;
    const two = await w.run();
    expect(two.code).toBe(0);
    expect(outcomes(two.out)).toEqual(Array(6).fill('skipped'));
    expect(w.ops.filter((o) => o.startsWith('setup_'))).toEqual([]);
    expect(tree(d.local)).toEqual(before);
    expect((await w.run('--check')).code).toBe(0);
    expect(tree(d.local)).toEqual(before);
  });

  it('--check 从零:零写,退出码 3', async () => {
    const d = freshDir();
    const w = world(d.remote);
    const r = await w.run('--check');
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_SETUP_STEP');
    expect(tree(d.local)).toEqual({});
  });

  it.each(['setup_mkdir', 'setup_put:owner', 'setup_put:alloc', 'setup_put:ready'])(
    '会话在 %s 到达远端前断开:失败;重跑续完,终态与不中断一致',
    async (at) => {
      const clean = freshDir();
      expect((await world(clean.remote).run()).code).toBe(0);
      const want = tree(clean.local);
      const d = freshDir();
      const w = world(d.remote);
      w.cutAt(at);
      const one = await w.run();
      expect(one.code).toBe(3);
      expect(outcomes(one.out)).toContain('failed');
      const two = await w.run();
      expect(two.code).toBe(0);
      expect(tree(d.local)).toEqual(want);
    },
  );

  it('别的语料类别已登记:冲突,零写', async () => {
    const other = freshDir();
    const w0 = world(other.remote);
    expect((await w0.run()).code).toBe(0);
    chmodSync(join(other.local, REMOTE_FILES.owner), 0o600);
    writeFileSync(join(other.local, REMOTE_FILES.owner), ownerRecord('demo', 'real'));
    const before = tree(other.local);
    const r = await world(other.remote).run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"corpus_class"');
    expect(tree(other.local)).toEqual(before);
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
        const p = join(mkdtempSync(join(env.localBase, 'kw-kh-')), 'known_hosts');
        made.push(p.slice(0, p.lastIndexOf('/')));
        writeFileSync(p, '', { mode: 0o600 });
        return p;
      },
    ],
  ])('%s -> E_BACKEND_IO{ssh},远端零写', async (_n, knownHosts) => {
    const d = freshDir();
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
    expect(tree(d.local)).toEqual({});
  });
});
