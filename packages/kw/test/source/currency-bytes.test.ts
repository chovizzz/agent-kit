import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/util/hash.js';
import { makeWorld } from '../helpers/world.js';

/**
 * KW5-CUR C1(CONTRACT §22 第 2 条):全 `explicit` 的清单字节与本功能之前相同。
 * 摘要是在本功能合入之前的源码上取得的冻结值;本文件只引用两边都有的模块,可以原样放回旧源码上复核。不要随实现改它。
 */
describe('全 explicit 的 MANIFEST.json 字节冻结', () => {
  it('四种格式各一个来源:整份清单的 sha256 等于旧源码的产物', async () => {
    const w = makeWorld();
    const files = {
      markdown: ['a.md', '# A\nbody line of the synthetic file\n'],
      text: ['a.txt', 'plain synthetic body line\n'],
      json: ['a.json', '[{"name":"x","status":"open"}]\n'],
      csv: ['a.csv', 'name,status\nx,open\n'],
    } as const;
    for (const format of ['markdown', 'text', 'json', 'csv'] as const) {
      const [name, text] = files[format];
      w.addSource(format, `/c/${format}`, { format, include: [name] });
      w.mem.writeFile(`/c/${format}/${name}`, text);
    }
    const snap = await w.freeze(3);
    expect(snap.manifest.files).toHaveLength(4);
    expect(sha256Hex(w.mem.readBytes(`${snap.dir}/MANIFEST.json`))).toBe(
      'f20f42a3a5349ef55ff7b3cdfd112773ee92d5b25353dca638528e634b51b451',
    );
  });
});
