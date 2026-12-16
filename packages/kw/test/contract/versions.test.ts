import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KwError } from '../../src/ports/errors.js';
import { parseReleaseJson } from '../../src/publish/release-json.js';
import { render } from '../../src/render/renderer.js';
import { buildManifest, verifySnapshot } from '../../src/source/snapshot.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import {
  CONFIG_VERSION,
  CONTRACT_VERSION,
  READ_CONTRACT_VERSIONS,
  isReadableContractVersion,
} from '../../src/util/versions.js';
import type { ReleaseJson } from '../../src/render/types.js';
import { BASE_YAML, cfgEnv, codeOf, patch } from '../helpers/cfg-env.js';
import { resealWith } from '../helpers/contract-fixtures.js';
import { STORE, makePubEnv } from '../helpers/pub-env.js';
import { makeWorld } from '../helpers/world.js';

/** KW2 S2.8 / KW5 S5.2:kw_contract 3。新写 3;读 1/2/3(已发布的 1、2 仍可读);配置 version 只接受 2(1 给迁移提示);其余一律 fail-closed。 */

const NOT_READABLE: unknown[] = [
  0,
  4,
  -1,
  '1',
  '2',
  '3',
  2.5,
  1.0000001,
  null,
  undefined,
  NaN,
  [3],
  [2],
  [1],
  {},
  true,
  '',
  2n,
];

describe('版本常量(单一来源)', () => {
  it('新写 3;读集合恰为 {1,2,3};配置版本 2', () => {
    expect(CONTRACT_VERSION).toBe(3);
    expect([...READ_CONTRACT_VERSIONS]).toEqual([1, 2, 3]);
    expect(CONFIG_VERSION).toBe(2);
  });
  it('isReadableContractVersion 严格:只认数字 1 / 2 / 3', () => {
    expect(isReadableContractVersion(1)).toBe(true);
    expect(isReadableContractVersion(2)).toBe(true);
    expect(isReadableContractVersion(3)).toBe(true);
    for (const v of NOT_READABLE) expect(isReadableContractVersion(v)).toBe(false);
  });
  it('属性:任意值,当且仅当严格等于 1、2 或 3 才可读', () => {
    fc.assert(
      fc.property(fc.anything(), (v) => {
        expect(isReadableContractVersion(v)).toBe(v === 1 || v === 2 || v === 3);
      }),
      { numRuns: 300 },
    );
  });
});

describe('配置:只接受 version: 2,1 给迁移提示,其余 E_CONFIG', () => {
  it('version: 2 通过,校验结果 kw_contract 为 3、version 为 2(配置版本不随契约版本变)', async () => {
    const c = await cfgEnv().validate(BASE_YAML);
    expect(c.kw_contract).toBe(3);
    expect(c.version).toBe(2);
  });
  it('version: 1 -> E_CONFIG,path=version,reason 含迁移提示(set version: 2)', async () => {
    const r = await codeOf(cfgEnv().validate(patch('version: 2', 'version: 1')));
    expect(r.code).toBe('E_CONFIG');
    expect(r.detail['path']).toBe('version');
    expect(String(r.detail['reason'])).toContain('migrate');
    expect(String(r.detail['reason'])).toContain('version_2');
  });
  it.each(['0', '3', '"2"', '"1"', '2.5', 'null', 'true', '[2]', '{}', '-2', '1e9'])(
    'version: %s -> E_CONFIG(无迁移提示以外的放行)',
    async (lit) => {
      const r = await codeOf(cfgEnv().validate(patch('version: 2', `version: ${lit}`)));
      expect(r.code).toBe('E_CONFIG');
      expect(r.detail['path']).toBe('version');
    },
  );
  it('缺 version -> E_CONFIG required', async () => {
    const r = await codeOf(cfgEnv().validate(patch('version: 2\n', '')));
    expect(r.code).toBe('E_CONFIG');
    expect(r.detail['path']).toBe('version');
  });
  it('属性:任意整数 != 2 -> E_CONFIG', async () => {
    const e = cfgEnv();
    await fc.assert(
      fc.asyncProperty(
        fc.integer().filter((n) => n !== 2),
        async (n) => {
          const r = await codeOf(e.validate(patch('version: 2', `version: ${n}`)));
          expect(r.code).toBe('E_CONFIG');
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe('快照清单:新写 3;读 1/2/3;未知版本 fail-closed', () => {
  function frozen() {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    w.mem.writeFile('/c/docs/a.md', '# A\nfirst file body line here\n');
    return w;
  }
  it('buildManifest 新写 kw_contract 3;封存的真快照通过 verifySnapshot', async () => {
    const w = frozen();
    const snap = await w.freeze(3);
    expect(snap.manifest.kw_contract).toBe(3);
    const { kw_contract: _k, snapshot_id: _i, manifest_sha256: _m, ...body } = snap.manifest;
    void [_k, _i, _m];
    const m = buildManifest(body);
    expect(m.kw_contract).toBe(3);
    await expect(verifySnapshot(snap.dir, w.rec)).resolves.toMatchObject({ kw_contract: 3 });
  });
  it('真 v1 快照(摘要与 id 按 v1 复算后重封):verifySnapshot 通过且保持 1;digest 与 v2 不同', async () => {
    const w = frozen();
    const snap = await w.freeze(3);
    const v1 = await resealWith(w, snap, 1, `${STORE}/v1-staged`);
    const m = await verifySnapshot(v1.dir, w.rec);
    expect(m.kw_contract).toBe(1);
    expect(m.manifest_sha256).not.toBe(snap.manifest.manifest_sha256);
    // 等价:去掉 kw_contract / 摘要 / id 后,v1 与 v2 的清单正文逐字段相同
    const strip = (x: Record<string, unknown>) => {
      const { kw_contract: _c, manifest_sha256: _s, snapshot_id: _i, ...r } = x;
      void _c;
      void _s;
      void _i;
      return r;
    };
    expect(strip(m as never)).toEqual(strip(snap.manifest as never));
  });
  it('真 v2 快照(升 3 之前已写出的版本,按 2 复算后重封):verifySnapshot 通过且保持 2', async () => {
    const w = frozen();
    const snap = await w.freeze(3);
    const v2 = await resealWith(w, snap, 2, `${STORE}/v2-staged`);
    const m = await verifySnapshot(v2.dir, w.rec);
    expect(m.kw_contract).toBe(2);
    expect(m.manifest_sha256).not.toBe(snap.manifest.manifest_sha256);
  });
  it.each([0, 4, '3', '2', 2.5, null, -1])(
    '自洽但 kw_contract=%s 的快照 -> E_SNAPSHOT_MISMATCH manifest_shape',
    async (bad) => {
      const w = frozen();
      const snap = await w.freeze(3);
      const x = await resealWith(w, snap, bad, `${STORE}/bad-staged`);
      await expect(verifySnapshot(x.dir, w.rec)).rejects.toMatchObject({
        code: 'E_SNAPSHOT_MISMATCH',
        detail: { reason: 'manifest_shape' },
      });
    },
  );
  it('缺 kw_contract 字段 -> manifest_shape', async () => {
    const w = frozen();
    const snap = await w.freeze(3);
    const x = await resealWith(w, snap, undefined, `${STORE}/miss-staged`);
    await expect(verifySnapshot(x.dir, w.rec)).rejects.toMatchObject({
      code: 'E_SNAPSHOT_MISMATCH',
    });
  });
});

function relDoc(contract: unknown, extra: Partial<ReleaseJson> = {}): Record<string, unknown> {
  return {
    kw_contract: contract,
    release_id: 'r-g1-v0',
    snapshot_id: 's',
    generation: 1,
    revision: 0,
    snapshot_created_at: '2026-06-01T00:00:00.000Z',
    merger_version: 'm',
    renderer_version: 'r',
    files: [],
    counts: { facts: 0, current: 0, conflict: 0, unconfirmed: 0, superseded: 0 },
    release_sha256: 'a'.repeat(64),
    ...extra,
  };
}
const bytesOf = (o: unknown): Uint8Array => utf8(JSON.stringify(o));
const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof KwError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

describe('RELEASE.json:读 1/2/3;未知版本 fail-closed;v1 与 v2 等价', () => {
  it('1、2 与 3 均可读,读出值保持原样(读侧不改写)', () => {
    expect(parseReleaseJson(bytesOf(relDoc(1))).kw_contract).toBe(1);
    expect(parseReleaseJson(bytesOf(relDoc(2))).kw_contract).toBe(2);
    expect(parseReleaseJson(bytesOf(relDoc(3))).kw_contract).toBe(3);
  });
  it.each(NOT_READABLE.filter((v) => v !== undefined && typeof v !== 'bigint'))(
    'kw_contract=%j -> E_RELEASE_TAMPERED',
    (v) => {
      expect(code(() => parseReleaseJson(bytesOf(relDoc(v))))).toBe('E_RELEASE_TAMPERED');
    },
  );
  it('缺 kw_contract -> E_RELEASE_TAMPERED', () => {
    const d = relDoc(2);
    delete d['kw_contract'];
    expect(code(() => parseReleaseJson(bytesOf(d)))).toBe('E_RELEASE_TAMPERED');
  });
  const arbDoc = fc.record({
    release_id: fc.stringMatching(/^r-[a-z0-9]{1,8}$/),
    snapshot_id: fc.stringMatching(/^g[0-9]{8}-[0-9a-f]{8}$/),
    generation: fc.nat(1000),
    revision: fc.nat(50),
    merger_version: fc.stringMatching(/^[a-z0-9-]{1,10}$/),
    files: fc.array(
      fc.record({
        path: fc.stringMatching(/^[a-z]{1,6}(\/[a-z]{1,6}){0,2}\.md$/),
        sha256: fc.stringMatching(/^[0-9a-f]{64}$/),
        bytes: fc.nat(100000),
      }),
      { maxLength: 4 },
    ),
    counts: fc.record({
      facts: fc.nat(99),
      current: fc.nat(99),
      conflict: fc.nat(99),
      unconfirmed: fc.nat(99),
      superseded: fc.nat(99),
    }),
  });
  it('属性:任意合法 v1 文档读入后与同内容 v2 等价(仅 kw_contract 不同);未知版本一律拒绝', () => {
    fc.assert(
      fc.property(arbDoc, fc.anything(), (d, junk) => {
        const files = [...new Map(d.files.map((f) => [f.path, f])).values()];
        const body = { ...d, files };
        const v1 = parseReleaseJson(bytesOf(relDoc(1, body as never)));
        const v2 = parseReleaseJson(bytesOf(relDoc(2, body as never)));
        expect({ ...v1, kw_contract: 2 }).toEqual(v2);
        if (junk !== 1 && junk !== 2 && junk !== 3) {
          const doc = relDoc(junk, body as never);
          // JSON 序列化后仍可能变成 1 / 2(如 1.0 / [..] 不会;NaN -> null)
          const round: unknown = JSON.parse(JSON.stringify(doc))['kw_contract'];
          if (round !== 1 && round !== 2 && round !== 3)
            expect(code(() => parseReleaseJson(bytesOf(doc)))).toBe('E_RELEASE_TAMPERED');
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe('发布 / Reader:v1 已发布物可读,下一次发布写 v3', () => {
  it('以 v1 为 current:Reader 可 open / readPage;随后发布 v3(previous 为 v1)成功,current 指向新发布物', async () => {
    const e = makePubEnv();
    const p = e.proc();
    const first = await e.req(1, 0, { contract: 1 });
    expect(first.rendered.release.kw_contract).toBe(1);
    expect((await p.pub.publish(first)).kind).toBe('committed');
    const h1 = await p.reader().open();
    expect(h1.release_id).toBe('r-g1-v0');
    await expect(h1.readPage('index.md')).resolves.toBeTruthy();
    await h1.close();
    // v1 版本的原始字节:第二次发布前后不得被改写
    const v1Path = `${STORE}/releases/r-g1-v0/RELEASE.json`;
    const v1Bytes = Buffer.from(e.mem.readBytes(v1Path));
    // 第二次发布的清单由生产 Renderer 写出(不是夹具默认值)
    const base = await e.req(2, 0);
    const manifest = (await e.snap(2)).manifest;
    const rendered = render([], {
      project: 'demo',
      language: 'zh',
      snapshot: manifest,
      release_id: 'r-g2-v0',
      revision: 0,
      merger_version: 'm-test',
      curator_ids: [],
      contrib: { merger_version: 'm-test', keys: {} },
      gaps: { counts: {}, block_ids: {} },
    });
    expect(rendered.release.kw_contract).toBe(3);
    expect((await p.pub.publish({ ...base, rendered })).kind).toBe('committed');
    const h2 = await p.reader().open();
    expect(h2.release_id).toBe('r-g2-v0');
    const v2Bytes = Buffer.from(e.mem.readBytes(`${STORE}/releases/r-g2-v0/RELEASE.json`));
    expect(JSON.parse(v2Bytes.toString('utf8')).kw_contract).toBe(3);
    expect(
      v2Bytes.equals(Buffer.from(rendered.files.find((f) => f.path === 'RELEASE.json')!.bytes)),
    ).toBe(true);
    expect(Buffer.from(e.mem.readBytes(v1Path)).equals(v1Bytes)).toBe(true);
    expect(JSON.parse(v1Bytes.toString('utf8')).kw_contract).toBe(1);
    await h2.close();
  });
  it('未知版本的已发布清单(自洽摘要)-> Reader.open 报 E_RELEASE_TAMPERED', async () => {
    const e = makePubEnv();
    const p = e.proc();
    await p.pub.publish(await e.req(1, 0));
    const path = `${STORE}/releases/r-g1-v0/RELEASE.json`;
    const cur = JSON.parse(e.mem.readText(path)) as Record<string, unknown>;
    const bumped: Record<string, unknown> = { ...cur, kw_contract: 4 };
    const { release_sha256: _d, ...body } = bumped;
    void _d;
    e.mem.overwrite(
      path,
      utf8(canonicalJson({ ...body, release_sha256: sha256Hex(canonicalJson(body)) })),
    );
    // 拒绝必须发生在版本门(release_json_kw_contract):摘要自洽,若版本门失守,下一道会报 release_anchor,二者不同
    await expect(p.reader().open()).rejects.toMatchObject({
      code: 'E_RELEASE_TAMPERED',
      detail: { reason: 'release_json_kw_contract' },
    });
  });
});
