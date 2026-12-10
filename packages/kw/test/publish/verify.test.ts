import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { recomputeReleaseSha } from '../../src/publish/release-json.js';
import { verifyPrefix } from '../../src/publish/verify.js';
import type { ReleaseJson } from '../../src/render/types.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import type { MemFs } from '../helpers/mem-fs.js';
import { makePubEnv } from '../helpers/pub-env.js';

const DIR = '/rel/r-g1-v0';

/** 把一份自洽的渲染产物原样写进内存文件系统的 DIR,返回它的清单。 */
async function laidOut(): Promise<{ mem: MemFs; rel: ReleaseJson }> {
  const e = makePubEnv();
  const { rendered } = await e.release(1, 0);
  for (const f of rendered.files) e.mem.writeFile(`${DIR}/${f.path}`, f.bytes);
  return { mem: e.mem, rel: rendered.release };
}
async function reasonOf(mem: MemFs, expected: ReleaseJson): Promise<string> {
  try {
    await verifyPrefix(mem, DIR, expected);
  } catch (e) {
    if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
    throw e;
  }
  return 'NO_ERROR';
}
/** 改写磁盘上的 RELEASE.json(清单自身摘要按需复算)。 */
function rewriteRelease(mem: MemFs, rel: ReleaseJson, resign: boolean): ReleaseJson {
  const next: ReleaseJson = resign ? { ...rel, release_sha256: recomputeReleaseSha(rel) } : rel;
  mem.overwrite(`${DIR}/RELEASE.json`, utf8(canonicalJson(next)));
  return next;
}

describe('verifyPrefix(M-PUB-ORDER:提交前从磁盘重读版本目录)', () => {
  it('正向控制:目录与清单自洽 -> 通过', async () => {
    const { mem, rel } = await laidOut();
    expect(await reasonOf(mem, rel)).toBe('NO_ERROR');
  });
  it('目录里多出一个清单没有的文件 -> file_set;缺一个清单里的文件 -> file_set', async () => {
    const a = await laidOut();
    a.mem.writeFile(`${DIR}/extra.md`, 'x');
    expect(await reasonOf(a.mem, a.rel)).toBe('E_RELEASE_TAMPERED:file_set');
    const b = await laidOut();
    b.mem.removeTree(`${DIR}/SKILL.md`);
    expect(await reasonOf(b.mem, b.rel)).toBe('E_RELEASE_TAMPERED:file_set');
  });
  it('同长度篡改某页内容 -> file_digest(只比长度不够)', async () => {
    const { mem, rel } = await laidOut();
    mem.flipByte(`${DIR}/index.md`, 2);
    expect(await reasonOf(mem, rel)).toBe('E_RELEASE_TAMPERED:file_digest');
  });
  it('清单里某文件的 bytes 声明被改(清单重新签名、内容摘要仍对)-> file_digest(只比摘要不够)', async () => {
    const { mem, rel } = await laidOut();
    const files = rel.files.map((f, i) => (i === 0 ? { ...f, bytes: f.bytes + 1 } : f));
    const forged = rewriteRelease(mem, { ...rel, files }, true);
    expect(await reasonOf(mem, forged)).toBe('E_RELEASE_TAMPERED:file_digest');
  });
  it('磁盘清单自身摘要对不上(内容被改、release_sha256 字段未动,且与期望一致)-> release_sha256_self', async () => {
    const { mem, rel } = await laidOut();
    rewriteRelease(mem, { ...rel, counts: { ...rel.counts, facts: rel.counts.facts + 1 } }, false);
    expect(await reasonOf(mem, rel)).toBe('E_RELEASE_TAMPERED:release_sha256_self');
  });
  it('磁盘清单与调用方声明的版本不符(摘要 / release_id 任一)-> release_sha256_mismatch', async () => {
    const { mem, rel } = await laidOut();
    expect(await reasonOf(mem, { ...rel, release_sha256: 'f'.repeat(64) })).toBe(
      'E_RELEASE_TAMPERED:release_sha256_mismatch',
    );
    expect(await reasonOf(mem, { ...rel, release_id: 'other' })).toBe(
      'E_RELEASE_TAMPERED:release_sha256_mismatch',
    );
  });
  it('目录里有符号链接等非常规条目 -> non_regular_entry', async () => {
    const { mem, rel } = await laidOut();
    mem.symlink('/etc/passwd', `${DIR}/ln.md`);
    expect(await reasonOf(mem, rel)).toBe('E_RELEASE_TAMPERED:non_regular_entry');
  });
});
