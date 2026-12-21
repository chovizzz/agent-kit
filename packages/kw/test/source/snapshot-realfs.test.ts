/**
 * M-SNAP-SEAL-ROOT-AFTER-RENAME:真实文件系统上的封存(§3.4)。
 * 内存文件系统不模拟「macOS 不允许重命名无写权限的目录」;这里用 NodeFs 在临时目录里真封一次,
 * 在 macOS 上「根目录先封 0500 再改名」会以 EACCES 失败(真跑 build 时曾因此在任何模型调用之前失败)。
 */
import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeFs } from '../../src/fs/node-fs.js';
import type { Manifest } from '../../src/ports/types.js';
import { sealSnapshot } from '../../src/source/snapshot.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    // 封存后目录只读:先放开写权限再删
    const open = (p: string): void => {
      chmodSync(p, 0o700);
      for (const e of readdirSync(p, { withFileTypes: true }))
        if (e.isDirectory()) open(join(p, e.name));
    };
    open(d);
    rmSync(d, { recursive: true, force: true });
  }
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const modeOf = (p: string): number => statSync(p).mode & 0o777;

describe('M-SNAP-SEAL-ROOT-AFTER-RENAME 真实文件系统封存', () => {
  it('NodeFs 上封存成功:最终名目录存在、根与子目录 0500、文件 0400、不留 .partial', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kw-seal-')));
    dirs.push(root);
    const id = 'g00000001-0000abcd';
    const manifest = { snapshot_id: id } as unknown as Manifest;
    const files = new Map<string, Uint8Array>([
      ['docs/a.md', enc('# a\n')],
      ['b.md', enc('# b\n')],
    ]);
    let err: unknown;
    let final: string | undefined;
    try {
      final = await sealSnapshot(new NodeFs(), root, {
        manifest,
        files,
        privateHashes: enc('{}'),
      });
    } catch (e) {
      err = e;
    }
    // 先断言没有抛错(失败以断言呈现,带上原始错误首行)
    expect(err === undefined ? 'ok' : String(err).split('\n')[0]).toBe('ok');
    expect(final).toBe(join(root, id));
    expect(readdirSync(root)).toEqual([id]);
    for (const d of ['', '/files', '/files/docs', '/private'])
      expect(modeOf(`${final as string}${d}`), `dir ${d}`).toBe(0o500);
    for (const f of [
      '/MANIFEST.json',
      '/private/source-hashes.json',
      '/files/docs/a.md',
      '/files/b.md',
    ])
      expect(modeOf(`${final as string}${f}`), `file ${f}`).toBe(0o400);
  });
});
