/** I4 发布产物路径文法:上传与 `pull` 落盘同一份规则。 */
import { describe, expect, it } from 'vitest';
import { isReleasePath, releasePathsOk } from '../../src/publish/release-path.js';
import { fetchRelease } from '../../src/remote/pull.js';
import type { ReleaseSource } from '../../src/ports/remote.js';
import { buildRelease } from '../helpers/pub-env.js';
import { outcome } from '../helpers/outcome.js';
import { objectEnv } from './env.js';

describe('路径文法', () => {
  it('放行页面与三个固定文件', () => {
    for (const p of [
      'index.md',
      'SKILL.md',
      'entities/task/a-1111.p2.md',
      'facts.json',
      'contrib.json',
      'RELEASE.json',
      'privateer/x.md',
      'private.md',
      `${'a'.repeat(64)}/b.md`,
    ])
      expect(isReleasePath(p), p).toBe(true);
  });
  it('拒其余一切', () => {
    for (const p of [
      'a.txt',
      'x/facts.json',
      'private/a.json',
      // MUTATION-ANCHOR(测试侧): M-RS-PATH-PRIVATE
      'private/x.md',
      'Private/x.md',
      'PRIVATE/a/b.md',
      // §17.1 页面文法:每段至多 64 字符
      `${'a'.repeat(65)}/b.md`,
      '.hidden.md',
      'a..b.md',
      'a//b.md',
      '../a.md',
      'a/b/c/d/e.md',
      'a./b.md',
      `${'a'.repeat(254)}.md`,
    ])
      expect(isReleasePath(p), p).toBe(false);
    expect(releasePathsOk(['index.md', 'INDEX.md'])).toBe(false);
  });
  it.each(['ledger.jsonl', 'private/x.md', 'Private/x.md'])(
    'M-RS-PATH-GRAMMAR-PULL:清单自洽但含别的路径(%s),取任何文件之前拒',
    async (extraPath) => {
      const r = objectEnv();
      const s = await r.e.snap(1);
      const rel = buildRelease({
        generation: 1,
        revision: 0,
        manifest: s.manifest,
        extra: { [extraPath]: 'x' },
      });
      const gets: string[] = [];
      const source: ReleaseSource = {
        targetId: 't',
        readHead: async () => ({ pointer: null, history: [] }),
        list: async () => [],
        get: async (_id, path) => {
          gets.push(path);
          return rel.files.find((f) => f.path === path)!.bytes;
        },
      };
      const anchor = {
        release_id: rel.release.release_id,
        generation: 1,
        revision: 0,
        release_sha256: rel.release.release_sha256,
      };
      expect(await outcome(fetchRelease(source, anchor))).toMatchObject({
        code: 'E_RELEASE_TAMPERED',
        reason: 'path',
      });
      expect(gets).toEqual(['RELEASE.json']);
    },
  );
});
