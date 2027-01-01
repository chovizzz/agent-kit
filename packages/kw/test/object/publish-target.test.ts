/** 对象后端的专属不变量(§20.6 / I3 / I4 / I9):负向用例。内存原语,被测实现是真代码。 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BACKEND_IO_REASONS, KwError } from '../../src/ports/errors.js';
import { KEYS, claimKey, versionKey } from '../../src/object/port.js';
import type { ObjectStore } from '../../src/object/port.js';
import {
  cloudflareBinding,
  createObjectBackend,
  probeConditionalWrite,
} from '../../src/object/publish-target.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { buildRelease } from '../helpers/pub-env.js';
import { outcome } from '../helpers/outcome.js';
import { BUCKET, TARGET_ID, destinationOf, objectEnv, ownerBucketsOf, ownerRecord } from './env.js';
import { MemObjects } from './mem-store.js';

const releaseOf = async (
  r: ReturnType<typeof objectEnv>,
  gen: number,
  o: { salt?: string; id?: string; extra?: Record<string, string> } = {},
) => {
  const s = await r.e.snap(gen);
  return buildRelease({ generation: gen, revision: 0, manifest: s.manifest, ...o });
};
const probeOnly = (objects: MemObjects): boolean =>
  objects.writes().every((c) => c.split(' ')[1]!.startsWith(KEYS.probePrefix));

describe('M-OBJ-PROBE:条件写探针', () => {
  const broken: Record<string, (s: ObjectStore, set: MemObjects) => ObjectStore> = {
    忽略创建条件: (s, m) => ({
      ...s,
      createIfAbsent: async (k, b) => (m.set(k, b), { fact: 'applied' }),
    }),
    忽略替换条件: (s, m) => ({
      ...s,
      replaceIfMatch: async (k, _t, b) => (m.set(k, b), { fact: 'applied' }),
    }),
    鉴权失败当条件生效: (s) => {
      let n = 0;
      return {
        ...s,
        createIfAbsent: async (k, b) => {
          if (n++ > 0) throw new KwError('E_BACKEND_IO', { reason: 'auth' });
          return s.createIfAbsent(k, b);
        },
      };
    },
    报失败却写了: (s, m) => ({
      ...s,
      replaceIfMatch: async (k, t, b) => {
        const r = await s.replaceIfMatch(k, t, b);
        if (r.fact === 'precondition_failed') m.set(k, b);
        return r;
      },
    }),
  };
  for (const [name, wrap] of Object.entries(broken))
    it(`${name}:E_BACKEND_CAPABILITY,零版本对象、零指针与分配写`, async () => {
      const objects = new MemObjects();
      expect(await outcome(probeConditionalWrite(wrap(objects.store(), objects), 'x'))).toEqual({
        ok: false,
        code: 'E_BACKEND_CAPABILITY',
        reason: 'no_conditional_write',
      });
      const r: ReturnType<typeof objectEnv> = objectEnv({ wrap: (s) => wrap(s, r.objects) });
      const out = await r.publisher().publish(await r.req(1, 0, null));
      expect(out).toMatchObject({ kind: 'aborted', code: 'E_BACKEND_CAPABILITY' });
      expect(probeOnly(r.objects)).toBe(true);
      const alloc = r.backend().alloc;
      const read = await alloc.read();
      expect(await outcome(alloc.write(read.cond, utf8('{}')))).toMatchObject({
        code: 'E_BACKEND_CAPABILITY',
      });
      expect(probeOnly(r.objects)).toBe(true);
    });
  it('探针结果不确定:E_BACKEND_IO,不判能力', async () => {
    const objects = new MemObjects();
    const s: ObjectStore = {
      ...objects.store(),
      createIfAbsent: async () => ({ fact: 'unknown' }),
    };
    expect(await outcome(probeConditionalWrite(s, 'x'))).toMatchObject({
      code: 'E_BACKEND_IO',
      reason: 'probe_unconfirmed',
    });
  });
});

describe('版本前缀声明与上传', () => {
  it('M-OBJ-CLAIM:两份不同清单同 ID 交错,后到者一个版本对象都不写', async () => {
    const r = objectEnv();
    const first = await releaseOf(r, 1, { id: 'r-x', extra: { 'a.md': 'a\n' } });
    const second = await releaseOf(r, 2, { id: 'r-x', extra: { 'b.md': 'b\n' } });
    await r.backend().target.writePrefix(first);
    const before = [...r.objects.objects.keys()].sort();
    expect(await outcome(r.backend().target.writePrefix(second))).toMatchObject({
      code: 'E_RELEASE_EXISTS',
    });
    expect(
      [...r.objects.objects.keys()].filter((k) => !k.startsWith(KEYS.probePrefix)).sort(),
    ).toEqual(before.filter((k) => !k.startsWith(KEYS.probePrefix)));
  });
  it('M-OBJ-NOCLOBBER:前缀里已有不同内容的对象 -> E_RELEASE_EXISTS,原对象不变', async () => {
    const r = objectEnv();
    const rel = await releaseOf(r, 1);
    r.objects.set(versionKey('r-g1-v0', 'index.md'), utf8('other'));
    expect(await outcome(r.backend().target.writePrefix(rel))).toMatchObject({
      code: 'E_RELEASE_EXISTS',
    });
    expect(
      new TextDecoder().decode(r.objects.objects.get(versionKey('r-g1-v0', 'index.md'))!.bytes),
    ).toBe('other');
  });
  it('同一清单续传:已写的对象字节相同即算成功', async () => {
    const r = objectEnv();
    const rel = await releaseOf(r, 1);
    await r.backend().target.writePrefix(rel);
    const again = r.backend().target;
    await again.writePrefix(rel);
    await again.verify('r-g1-v0', rel.release);
    expect(r.objects.objects.get(claimKey('r-g1-v0'))).toBeDefined();
  });
  it('上传中凭证被撤:提交前中止,指针不变', async () => {
    let puts = 0;
    const r = objectEnv({
      wrap: (s) => ({
        ...s,
        createIfAbsent: async (k, b) => {
          if (k.startsWith(KEYS.releasesPrefix) && ++puts === 2)
            throw new KwError('E_BACKEND_IO', { reason: 'auth' });
          return s.createIfAbsent(k, b);
        },
      }),
    });
    const out = await r.publisher().publish(await r.req(1, 0, null));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_BACKEND_IO' });
    expect(r.objects.objects.has(KEYS.current)).toBe(false);
  });
  it('M-RS-PATH-GRAMMAR:清单合法但含发布产物之外的路径或折叠大小写冲突 -> 零写', async () => {
    for (const extra of [
      { 'ledger.jsonl': 'x' },
      { 'private/a.bin': 'x' },
      // 首段 private(大小写不敏感)即使是合法页面名也不上传
      { 'private/x.md': 'x' },
      { 'Private/x.md': 'x' },
      { 'a/b/c/d/e.md': 'x' },
      { 'Index.md': 'x' },
    ] as Array<Record<string, string>>) {
      const r = objectEnv();
      const rel = await releaseOf(r, 1, { extra });
      expect(await outcome(r.backend().target.writePrefix(rel))).toMatchObject({
        code: 'E_RENDER_INCONSISTENT',
        reason: 'path_grammar',
      });
      expect(r.objects.writes()).toEqual([]);
    }
  });
});

describe('M-RS-PROOF-TARGET:证明绑定目标实例', () => {
  it('伪造、复制、跨实例、元组被换:指针写之前 E_INTERNAL', async () => {
    const r = objectEnv();
    const rel = await releaseOf(r, 1);
    const a = r.backend().target;
    await a.writePrefix(rel);
    const proof = await a.verify('r-g1-v0', rel.release);
    const next = {
      v: 1 as const,
      release_id: 'r-g1-v0',
      generation: 1,
      revision: 0,
      release_sha256: rel.release.release_sha256,
      commit_seq: 1,
    };
    const other = r.backend().target;
    for (const [target, p, n] of [
      [a, { ...proof }, next],
      [other, proof, next],
      [a, proof, { ...next, revision: 1 }],
      [a, proof, { ...next, generation: 2 }],
      [a, proof, { ...next, release_id: 'r-g2-v0' }],
      [a, proof, { ...next, release_sha256: 'f'.repeat(64) }],
    ] as const) {
      const head = await target.pointer.read();
      expect(await outcome(target.pointer.commit(head, n, p as typeof proof))).toMatchObject({
        code: 'E_INTERNAL',
        reason: 'proof',
      });
    }
    expect(r.objects.objects.has(KEYS.current)).toBe(false);
    const head = await a.pointer.read();
    expect(await a.pointer.commit(head, next, proof)).toEqual({ fact: 'applied' });
  });
  it('另一个目标的后端签发的证明:指针写之前 E_INTERNAL', async () => {
    const r = objectEnv();
    const rel = await releaseOf(r, 1);
    const elsewhere = createObjectBackend({
      store: r.objects.store(),
      targetId: `${TARGET_ID}-other`,
      destination: destinationOf(BUCKET),
      ownerBuckets: ownerBucketsOf(BUCKET),
      credentialsPresent: () => true,
      newNonce: () => 'other',
    }).target;
    await elsewhere.writePrefix(rel);
    const proof = await elsewhere.verify('r-g1-v0', rel.release);
    const next = {
      v: 1 as const,
      release_id: 'r-g1-v0',
      generation: 1,
      revision: 0,
      release_sha256: rel.release.release_sha256,
      commit_seq: 1,
    };
    const a = r.backend().target;
    const head = await a.pointer.read();
    expect(await outcome(a.pointer.commit(head, next, proof))).toMatchObject({
      code: 'E_INTERNAL',
      reason: 'proof',
    });
    expect(r.objects.objects.has(KEYS.current)).toBe(false);
  });
  it('未经本实例 writePrefix 的版本不可核验', async () => {
    const r = objectEnv();
    const rel = await releaseOf(r, 1);
    await r.backend().target.writePrefix(rel);
    expect(await outcome(r.backend().target.verify('r-g1-v0', rel.release))).toMatchObject({
      reason: 'verify_without_write',
    });
  });
});

describe('归属与语料类别(I9 / §20.13 第 3 条)', () => {
  const withOwner = async (owner: Record<string, unknown>) => {
    const r = objectEnv();
    r.objects.set(KEYS.owner, utf8(canonicalJson(owner)));
    const out = await r.publisher().publish(await r.req(1, 0, null));
    return { out, writes: r.objects.writes() };
  };
  it('corpus_class 缺失、取值不认识、与配置不符:E_BACKEND_UNAVAILABLE,零写', async () => {
    const missing: Record<string, unknown> = ownerRecord(BUCKET);
    delete missing['corpus_class'];
    for (const owner of [
      missing,
      ownerRecord(BUCKET, { corpus_class: 'other' }),
      ownerRecord(BUCKET, { corpus_class: 'real' }),
    ]) {
      const { out, writes } = await withOwner(owner);
      expect(out).toMatchObject({ kind: 'aborted', code: 'E_BACKEND_UNAVAILABLE' });
      expect(writes).toEqual([]);
    }
  });
  it('ssh 形状(缺两个桶名)与别的项目:拒', async () => {
    for (const owner of [
      { v: 1, project: 'demo', proto: 1, corpus_class: 'fixture' },
      ownerRecord(BUCKET, { project: 'else' }),
    ]) {
      const { out, writes } = await withOwner(owner);
      expect(out).toMatchObject({ kind: 'aborted', code: 'E_STORE_CORRUPT' });
      expect(writes).toEqual([]);
    }
  });
  it('没有 owner 的桶:非空与空分别拒', async () => {
    const objects = new MemObjects();
    const init = () =>
      createObjectBackend({
        store: objects.store(),
        targetId: TARGET_ID,
        destination: destinationOf(BUCKET),
        ownerBuckets: ownerBucketsOf(BUCKET),
        credentialsPresent: () => true,
        newNonce: () => 'n',
      }).init.readInit();
    const shown = async () => {
      const v = await init();
      return {
        owner: v.owner,
        ready: v.ready,
        nonEmpty: v.nonEmpty,
        revoked: await v.readRevoked(),
      };
    };
    expect(await shown()).toEqual({ owner: null, ready: false, nonEmpty: false, revoked: false });
    objects.set('stray', utf8('x'));
    expect(await shown()).toEqual({ owner: null, ready: false, nonEmpty: true, revoked: false });
  });
});

describe('配置绑定', () => {
  const deps = {
    send: async () => ({ status: 200, headers: {}, body: new Uint8Array(0) }),
    clock: { now: () => new Date(0) },
  };
  const cfg = {
    endpoint: 'https://store.example.invalid',
    bucket: BUCKET,
    accountId: 'acct-test',
    accessKeyId: 'ID1',
    secretAccessKey: 'value-1',
  };
  it('审批目的地 = 实际连接的 origin 加桶', () => {
    const b = cloudflareBinding(cfg, deps);
    expect(b.destination).toEqual(destinationOf(BUCKET));
    expect(b.targetId).toBe(`cloudflare:https://store.example.invalid:443/${BUCKET}`);
    expect(b.credentialsPresent()).toBe(true);
    expect(
      cloudflareBinding({ ...cfg, secretAccessKey: undefined }, deps).credentialsPresent(),
    ).toBe(false);
  });
  it('非 https、带路径、桶名不合法、账号为空:E_CONFIG', () => {
    for (const bad of [
      { endpoint: 'http://store.example.invalid' },
      { endpoint: 'https://store.example.invalid/p' },
      { bucket: 'a/b' },
      { bucket: '..' },
      { accountId: '' },
    ])
      expect(() => cloudflareBinding({ ...cfg, ...bad }, deps)).toThrow('E_CONFIG');
  });
});

describe('条件写的次序与条件', () => {
  it('M-OBJ-MARKER-ORDER:读头中途别的机器完成首次提交,不被看成指针丢失', async () => {
    const r = objectEnv();
    const rel = await releaseOf(r, 1);
    const other = objectEnv();
    await other.publisher().publish(await other.req(1, 0, null));
    let done = false;
    const inner = r.objects.store();
    const store: ObjectStore = {
      ...inner,
      get: async (k) => {
        const got = await inner.get(k);
        if (!done && (k === KEYS.current || k === KEYS.initialized)) {
          done = true;
          for (const key of [KEYS.current, KEYS.initialized])
            r.objects.set(key, other.objects.objects.get(key)!.bytes);
        }
        return got;
      },
    };
    const source = createObjectBackend({
      store,
      targetId: TARGET_ID,
      destination: destinationOf(BUCKET),
      ownerBuckets: ownerBucketsOf(BUCKET),
      credentialsPresent: () => true,
      newNonce: () => 'n',
    }).source;
    const seen = await source.readHead().then(
      (h) => h.pointer?.release_id,
      (e: unknown) => String(e),
    );
    expect(seen).toBe(rel.release.release_id);
  });
  it('分配记录条件写结果不确定:回 unknown,不当成已生效(建与替换两条路)', async () => {
    for (const absent of [false, true]) {
      const r = objectEnv({
        wrap: (s) => ({
          ...s,
          createIfAbsent: async (k, b) =>
            k === KEYS.alloc ? { fact: 'unknown' } : s.createIfAbsent(k, b),
          replaceIfMatch: async (k, t, b) =>
            k === KEYS.alloc ? { fact: 'unknown' } : s.replaceIfMatch(k, t, b),
        }),
      });
      if (absent) r.objects.objects.delete(KEYS.alloc);
      const alloc = r.backend().alloc;
      const read = await alloc.read();
      expect(await alloc.write(read.cond, utf8('next'))).toEqual({ fact: 'unknown' });
    }
  });
  it('M-OBJ-ALLOC-COND:分配记录在读之后被别人改过 -> not_applied,不覆盖', async () => {
    const r = objectEnv();
    const a = r.backend().alloc;
    const b = r.backend().alloc;
    const first = await a.read();
    const second = await b.read();
    expect(await b.write(second.cond, utf8('second'))).toEqual({ fact: 'applied' });
    expect(await a.write(first.cond, utf8('first'))).toEqual({ fact: 'not_applied' });
    expect(new TextDecoder().decode(r.objects.objects.get(KEYS.alloc)!.bytes)).toBe('second');
  });
});

describe('中止结局只带封闭枚举的 reason(仅 E_BACKEND_IO)', () => {
  const abortWith = async (error: Error) => {
    const r = objectEnv({
      wrap: (s) => ({
        ...s,
        createIfAbsent: async (k, b) => {
          if (k.startsWith(KEYS.releasesPrefix)) throw error;
          return s.createIfAbsent(k, b);
        },
      }),
    });
    return r.publisher().publish(await r.req(1, 0, null));
  };
  const aborted = { kind: 'aborted', release_id: expect.any(String) as string };
  it.each(['throttled', 'timeout', 'network', 'session_lost'])(
    '表内原样带出:%s',
    async (reason) => {
      expect(await abortWith(new KwError('E_BACKEND_IO', { reason }))).toEqual({
        ...aborted,
        code: 'E_BACKEND_IO',
        reason,
      });
    },
  );
  it.each<[string, Record<string, string | number>]>([
    ['路径', { reason: '/srv/synthetic/x' }],
    ['地址', { reason: 'https://store.example.invalid/k' }],
    ['形状合法但不在表内', { reason: 'surprise' }],
    ['非字符串', { reason: 7 }],
    ['没有 reason', {}],
  ])('表外归到固定值:%s', async (_n, detail) => {
    expect(await abortWith(new KwError('E_BACKEND_IO', detail))).toEqual({
      ...aborted,
      code: 'E_BACKEND_IO',
      reason: 'unclassified',
    });
  });
  it('其他错误码与非 KwError:不带 reason 键,原始消息不透传', async () => {
    const other = await abortWith(new KwError('E_STORE_FS', { reason: 'timeout' }));
    expect(other).toStrictEqual({ ...aborted, code: 'E_STORE_FS' });
    const raw = await abortWith(new Error('/srv/synthetic/x: socket hang up'));
    expect(raw).toStrictEqual({ ...aborted, code: 'E_INTERNAL' });
  });
});

describe('reason 枚举与源码抛出点一致', () => {
  it('src/ 里给 E_BACKEND_IO 的字面 reason 恰为枚举全集', () => {
    const root = join(PKG_ROOT, 'src');
    const found = new Set<string>();
    for (const f of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (!f.endsWith('.ts')) continue;
      const text = readFileSync(join(root, f), 'utf8');
      // 本文件里以 E_BACKEND_IO 定义的抛错小助手(io / unconfirmed)
      for (const [, helper] of text.matchAll(
        /const (\w+) = \(reason: string\): KwError => new KwError\('E_BACKEND_IO'/g,
      ))
        for (const [, args] of text.matchAll(new RegExp(`\\b${helper}\\(([^()]*)\\)`, 'g')))
          for (const [, word] of args!.matchAll(/'([a-z_]+)'/g)) found.add(word!);
      for (const [, word] of text.matchAll(/'E_BACKEND_IO',\s*(?:\{\s*reason:\s*)?'([a-z_]+)'/g))
        found.add(word!);
    }
    expect([...found].sort()).toEqual([...BACKEND_IO_REASONS].sort());
  });
});
