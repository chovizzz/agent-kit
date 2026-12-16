import { describe, expect, it } from 'vitest';
import { readControlledOutsideRoot } from '../../src/realcorpus/locations.js';
import type { FsPort } from '../../src/ports/fs.js';
import { utf8 } from '../../src/util/hash.js';
import { MemFs } from '../helpers/mem-fs.js';

/** §19.14 G8:位置检查与读取同处(打开后复核)。全部合成路径。 */

const ROOT = '/root';
const run = async (p: Promise<unknown>): Promise<{ code: string; detail: unknown }> => {
  try {
    await p;
  } catch (e) {
    const x = e as { code: string; detail: unknown };
    return { code: x.code, detail: x.detail };
  }
  return { code: 'NO_ERROR', detail: {} };
};
function world(): MemFs {
  const mem = new MemFs(1000);
  mem.mkdirp(ROOT, 0o755);
  mem.mkdirp(`${ROOT}/x`, 0o755);
  mem.writeFile(`${ROOT}/x/f.json`, utf8('{"a":1}'));
  mem.mkdirp('/safe/ctl', 0o700);
  mem.writeFile('/safe/ctl/f.json', utf8('{"a":1}'));
  mem.symlink('/safe/ctl', '/safe/lnk');
  return mem;
}
const file = (path: string, maxBytes = 1024) => [{ role: 'f', path, maxBytes }];

describe('readControlledOutsideRoot', () => {
  it('根外文件:返回字节;根内字面 / 经链接指入根内 -> control_in_root', async () => {
    const mem = world();
    const r = await readControlledOutsideRoot(mem, ROOT, file('/safe/lnk/f.json'));
    const got = r.get('f');
    expect(got?.ok === true && new TextDecoder().decode(got.bytes)).toBe('{"a":1}');
    expect((await run(readControlledOutsideRoot(mem, ROOT, file(`${ROOT}/x/f.json`)))).code).toBe(
      'E_REAL_CORPUS_GATE',
    );
    mem.symlink(`${ROOT}/x`, '/safe/into');
    const o = await run(readControlledOutsideRoot(mem, ROOT, file('/safe/into/f.json')));
    expect(o).toMatchObject({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'control_in_root' } });
  });
  it('缺失 -> missing;超上限 -> unreadable(不抛)', async () => {
    const mem = world();
    const m = await readControlledOutsideRoot(mem, ROOT, file('/safe/ctl/none.json'));
    expect(m.get('f')).toEqual({ ok: false, why: 'missing' });
    const big = await readControlledOutsideRoot(mem, ROOT, file('/safe/ctl/f.json', 3));
    expect(big.get('f')).toEqual({ ok: false, why: 'unreadable' });
  });
  it('复核内部的竞态:fd 已指向根内对象,realpath 之后、lstat(real) 之前祖先被换 -> 拒', async () => {
    const mem = world();
    // 步骤:检查通过后把链接换进根内(fd 将指向根内文件)→ open 完成后换回 →
    // lstat(realpath 结果)之前把 /safe/ctl 整个换成指向根内目录的链接,使 lstat 解析到与 fd 相同的根内对象
    mem.mkdirp(`${ROOT}/y`, 0o755);
    mem.writeFile(`${ROOT}/y/f.json`, utf8('{"a":1}'));
    let opened = false;
    let armed = true;
    const hooks = {
      betweenCheckAndOpen: (): void => {
        mem.removeTree('/safe/lnk');
        mem.symlink(`${ROOT}/y`, '/safe/lnk');
      },
    };
    const fs = new Proxy(mem as FsPort, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r) as unknown;
        if (typeof v !== 'function') return v;
        return async (...a: unknown[]) => {
          if (k === 'lstat' && opened && armed && a[0] === '/safe/ctl/f.json') {
            armed = false;
            mem.removeTree('/safe/ctl');
            mem.symlink(`${ROOT}/y`, '/safe/ctl');
          }
          const out = await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a);
          if (k === 'open' && a[0] === '/safe/lnk/f.json') {
            opened = true;
            mem.removeTree('/safe/lnk');
            mem.symlink('/safe/ctl', '/safe/lnk');
          }
          return out;
        };
      },
    });
    const o = await run(readControlledOutsideRoot(fs, ROOT, file('/safe/lnk/f.json'), hooks));
    expect(armed).toBe(false); // 竞态确实被触发过
    expect(o).toMatchObject({ code: 'E_REAL_CORPUS_GATE', detail: { reason: 'control_in_root' } });
  });
});
