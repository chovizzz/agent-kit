/**
 * KW6 6a3 ssh-sshd 的原始存储读写通道(测试设施):
 *  - 新增的 `docker exec` 子进程出口(`spawnDockerExecPiped`)只许 test/sshd/env.ts 用,生产代码不得引用(负例);
 *  - 它的 argv 只认 run.sh 起的容器名形状,形状不符在启动任何进程之前拒;
 *  - 容器内常驻进程(`raw-store-serve.mjs`)与进程内实现(`raw-store.mjs`)对同一组操作给出同一结果,
 *    路径越界两边都拒。这里用本机 node 子进程跑同一个常驻脚本(容器里跑的就是它)。
 */
import { copyFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PKG_ROOT, SRC_ROOT, isolationViolationsOf, srcFiles } from '../helpers/deps.js';
import { dispatchRaw, rawStoreOps } from '../helpers/raw-store.mjs';
import { spawnDockerExecPiped, spawnNodePiped, tmpRoot } from '../helpers/real-process.js';
import type { RawStore } from '../helpers/ssh-bench.js';
import { rawStoreOverProcess } from '../sshd/raw-store-client.js';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|mts|mjs|js|sh)$/.test(n) ? [p] : [];
  });
}

describe('docker exec 出口是窄名单(只在测试侧)', () => {
  it('只有 test/sshd/env.ts 用 spawnDockerExecPiped;src/ 不提它', () => {
    const users = walk(join(PKG_ROOT, 'test'))
      .filter((f) => /spawnDockerExecPiped/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(PKG_ROOT.length + 1))
      .sort();
    expect(users).toEqual([
      'test/gates/sshd-raw-store.test.ts',
      'test/helpers/real-process.ts',
      'test/sshd/env.ts',
    ]);
    expect(srcFiles().filter((f) => /spawnDockerExecPiped|raw-store/.test(f.text))).toEqual([]);
  });

  it('负例:生产代码 import 测试侧的出口 -> 隔离闸拒', () => {
    const f = join(SRC_ROOT, 'remote', 'x.ts');
    for (const t of [
      "import { spawnDockerExecPiped } from '../../test/helpers/real-process.js';",
      "import { rawStoreOps } from '../../test/helpers/raw-store.mjs';",
      "const m = await import('../../test/sshd/raw-store-client.js');",
    ])
      expect(isolationViolationsOf(f, t), t).toHaveLength(1);
  });

  it('容器名不合 run.sh 的形状 -> 启动任何进程之前拒', () => {
    for (const name of [
      '',
      'kw-sshd',
      'other-container',
      'kw-sshd-abc-12; true',
      'kw-sshd-ABC-12',
      '--privileged',
      `kw-sshd-${'a'.repeat(33)}-1`,
    ])
      expect(() => spawnDockerExecPiped(name), name).toThrow('container name');
  });
});

describe('原始存储读写:常驻进程与进程内实现同一契约', () => {
  const roots: string[] = [];
  const procs: Array<{ close(): void }> = [];
  afterAll(() => {
    for (const p of procs.splice(0)) p.close();
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  });
  // 与 run.sh 拷进镜像的布局一致:常驻脚本与 raw-store.mjs 同目录(脚本按相对路径引入它)
  const serveDir = (): string => {
    const dir = tmpRoot('kw-raw-bin-');
    roots.push(dir);
    copyFileSync(join(PKG_ROOT, 'test', 'helpers', 'raw-store.mjs'), join(dir, 'raw-store.mjs'));
    copyFileSync(
      join(PKG_ROOT, 'test', 'sshd', 'raw-store-serve.mjs'),
      join(dir, 'raw-store-serve.mjs'),
    );
    return dir;
  };
  const viaProcess = (): RawStore => {
    const root = tmpRoot('kw-raw-');
    roots.push(root);
    const c = rawStoreOverProcess(spawnNodePiped(join(serveDir(), 'raw-store-serve.mjs'), [root]));
    procs.push(c);
    return c;
  };
  const inProcess = (): RawStore => {
    const root = tmpRoot('kw-raw-');
    roots.push(root);
    return rawStoreOps(root);
  };

  const script = async (s: RawStore): Promise<unknown[]> => {
    const out: unknown[] = [];
    const parent = await s.mkdtemp('kw-t-');
    const store = `${parent}/store`;
    await s.init(store, [
      ['owner', 'o\n'],
      ['ready', 'r\n'],
    ]);
    out.push(await s.snapshot(store));
    out.push(await s.read(`${store}/owner`), await s.read(`${store}/nope`));
    out.push(await s.tree(`${store}/releases`));
    await s.init(`${store}/releases`, []);
    await s.init(`${store}/releases/r1`, [['index.md', 'a']]);
    await s.write(`${store}/releases/r1/sub.md`, 'b', false);
    out.push(await s.tree(`${store}/releases/r1`));
    out.push((await s.list(store)).sort());
    await s.remove(`${store}/releases/r1/index.md`, true);
    out.push(await s.tree(`${store}/releases/r1`));
    await s.write(`${store}/current`, 'p', false);
    await s.remove(`${store}/current`, false);
    out.push(await s.read(`${store}/current`));
    await s.rmtree(parent);
    out.push(await s.snapshot(store));
    return out;
  };

  it('同一串操作:两边结果逐项相同', async () => {
    const want = await script(inProcess());
    expect(want[0]).toEqual({ '.': 'd700', owner: 'f600:o\n', ready: 'f600:r\n' });
    expect(want.at(-1)).toEqual({});
    expect(await script(viaProcess())).toEqual(want);
  });

  it('越界路径与未知操作:两边都拒', async () => {
    const bad = ['../x', '/etc/hosts', 'a//b', 'a/./b', ''];
    const local = inProcess();
    const remote = viaProcess();
    for (const p of bad) {
      expect(() => local.read(p), p).toThrow('raw-store: rel');
      await expect(remote.read(p), p).rejects.toThrow('raw-store: rel');
    }
    await expect(remote.mkdtemp('../x')).rejects.toThrow('raw-store: prefix');
    for (const req of [{ op: 'chmod', args: [] }, { op: 'read' }, null, 'read'])
      expect(() => dispatchRaw(rawStoreOps('/nonexistent-root'), req)).toThrow(
        'raw-store: request',
      );
  });
});
