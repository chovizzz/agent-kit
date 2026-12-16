import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { encodeLock, parseLock } from '../../src/corpus/lock.js';
import type { LockInput, RealCorpusLock } from '../../src/corpus/lock.js';
import { KW5_WHITELIST_V1 } from '../../src/corpus/whitelist.js';
import { KwError } from '../../src/ports/errors.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { standardContent } from './repo-fake.js';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const COMMIT = 'abcdef01'.repeat(5);
const URL_LIKE = ['https:', '', 'example.invalid', 'x', 'y'].join('/');
const SCP_LIKE = `${['git', 'example.invalid'].join('@')}:x/y`;

const input = (): LockInput => ({
  repoId: 'example-org/example-repo',
  commitSha: COMMIT,
  category: 'public_docs',
  namedBy: 'owner-label',
  namedOn: '2026-12-15',
  files: KW5_WHITELIST_V1.map((p) => ({ path: p, bytes: enc(standardContent(p)) })),
});

const reasonOf = (f: () => unknown): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    if (e instanceof KwError && e.code === 'E_REAL_CORPUS_GATE') return String(e.detail['reason']);
    throw e;
  }
};

/** 以合法锁为底改对象,再规范序列化 + 重算 pin:让校验越过 pin 与规范性,落到各自的分支。 */
function forged(mut: (o: Record<string, unknown>) => void): { bytes: Uint8Array; pin: string } {
  const o = JSON.parse(new TextDecoder().decode(encodeLock(input()).lockBytes)) as Record<
    string,
    unknown
  >;
  mut(o);
  const bytes = enc(canonicalJson(o) + '\n');
  return { bytes, pin: sha256Hex(bytes) };
}
const rejects = (mut: (o: Record<string, unknown>) => void): string | null => {
  const f = forged(mut);
  return reasonOf(() => parseLock(f.bytes, f.pin));
};

describe('encodeLock', () => {
  it('规范 JSON + 结尾换行;摘要文件格式;字节只由输入决定(两次相同)', () => {
    const a = encodeLock(input());
    const b = encodeLock(input());
    expect(Buffer.from(a.lockBytes).equals(Buffer.from(b.lockBytes))).toBe(true);
    const text = new TextDecoder().decode(a.lockBytes);
    expect(text.endsWith('\n')).toBe(true);
    expect(text.indexOf('\n')).toBe(text.length - 1);
    expect(text).toBe(canonicalJson(JSON.parse(text)) + '\n');
    expect(a.lockSha256).toBe(sha256Hex(a.lockBytes));
    expect(a.digestFile).toBe(`${a.lockSha256}  REALCORPUS.lock.json\n`);
    expect(a.lock.file_count).toBe(13);
    expect(a.lock.total_bytes).toBe(input().files.reduce((n, f) => n + f.bytes.length, 0));
    expect(a.lock.repo_kind).toBe('public_git_commit');
    expect(a.lock.kw_realcorpus_lock).toBe(1);
    expect(a.lock.whitelist.include).toEqual([...KW5_WHITELIST_V1]);
    expect(a.lock.whitelist.exclude).toEqual([]);
    expect(a.lock.files.map((f) => f.path)).toEqual([...KW5_WHITELIST_V1]);
    // sha256 对原始字节
    expect(a.lock.files[0]?.sha256).toBe(sha256Hex(enc(standardContent('README.md'))));
  });
  it('输入无序也得到排好序的锁;输入含白名单外 / 重复 / 少一项文件 -> 拒', () => {
    const rev = input();
    rev.files = [...rev.files].reverse();
    expect(encodeLock(rev).lockSha256).toBe(encodeLock(input()).lockSha256);
    const extra = input();
    extra.files = [...extra.files, { path: 'extra.md', bytes: enc('x') }];
    expect(reasonOf(() => encodeLock(extra))).toBe('whitelist');
    const dup = input();
    dup.files = [...dup.files.slice(0, 12), dup.files[0] as LockInput['files'][number]];
    expect(reasonOf(() => encodeLock(dup))).toBe('whitelist');
    const miss = input();
    miss.files = miss.files.slice(1);
    expect(reasonOf(() => encodeLock(miss))).toBe('whitelist');
  });
  it('输入字段形状:repoId 为 URL / 空;commit 非 40 位小写 hex;category / namedBy / namedOn 空或含控制字符 -> 拒', () => {
    const bad: Array<Partial<LockInput>> = [
      { repoId: URL_LIKE },
      { repoId: SCP_LIKE },
      { repoId: '' },
      { repoId: 'a b' },
      { commitSha: COMMIT.toUpperCase() },
      { commitSha: COMMIT.slice(1) },
      { commitSha: 'HEAD' },
      { category: '' },
      { category: 'Bad Category' },
      { category: 'Docs' },
      { category: 'public-docs' },
      { category: '1docs' },
      { category: 'a'.repeat(33) },
      { category: 'docs\n' },
      { namedBy: '' },
      { namedOn: '' },
      { namedBy: 'a\nb' },
      { namedBy: 'a\u0085b' },
      { namedOn: '2026-12-15\u009f' },
      { namedBy: 'a\u007fb' },
      { namedOn: ' 2026-12-15' },
    ];
    for (const b of bad) {
      const i = { ...input(), ...b };
      expect(
        reasonOf(() => encodeLock(i)),
        JSON.stringify(b),
      ).not.toBeNull();
    }
  });
});

describe('parseLock:顺序 = pin -> 规范性 -> 键集 -> 形状 -> denyset -> 白名单谓词 -> 计数', () => {
  it('往返:encode 的字节 + 正确 pin 通过且结构相等', () => {
    const e = encodeLock(input());
    expect(parseLock(e.lockBytes, e.lockSha256)).toEqual(e.lock);
  });
  it('pin:缺 / 非 64 位小写 hex / 不等 -> lock_pin(且先于任何解析)', () => {
    const e = encodeLock(input());
    for (const pin of ['', 'abc', e.lockSha256.toUpperCase(), 'f'.repeat(64), ` ${e.lockSha256}`])
      expect(
        reasonOf(() => parseLock(e.lockBytes, pin)),
        pin,
      ).toBe('lock_pin');
    // 垃圾字节 + 不符 pin:也是 lock_pin,不是解析错误
    expect(reasonOf(() => parseLock(enc('not json'), e.lockSha256))).toBe('lock_pin');
  });
  it('属性:对锁字节任意单字节翻转,沿用旧 pin 必 lock_pin', () => {
    const e = encodeLock(input());
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: e.lockBytes.length - 1 }),
        fc.integer({ min: 1, max: 255 }),
        (at, x) => {
          const b = e.lockBytes.slice();
          b[at] = (b[at] as number) ^ x;
          expect(reasonOf(() => parseLock(b, e.lockSha256))).toBe('lock_pin');
        },
      ),
      { numRuns: 200 },
    );
  });
  it('规范性:重复键 / 多余空白 / 缺结尾换行 / 非规范键序 / BOM / CRLF -> lock_shape(pin 已重算)', () => {
    const e = encodeLock(input());
    const text = new TextDecoder().decode(e.lockBytes);
    const variants = [
      text.replace('{"category"', '{"category":"dup","category"'),
      text.replace('{', '{ '),
      text.trimEnd(),
      text.replace('\n', '\r\n'),
      '﻿' + text,
      JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(text) as object).reverse())) +
        '\n',
    ];
    for (const v of variants) {
      const bytes = enc(v);
      expect(
        reasonOf(() => parseLock(bytes, sha256Hex(bytes))),
        v.slice(0, 40),
      ).toBe('lock_shape');
    }
    const bad = Uint8Array.from([0xff, 0xfe, 0x0a]);
    expect(reasonOf(() => parseLock(bad, sha256Hex(bad)))).toBe('lock_shape');
  });
  it('规范化失败(例如 1e400 解析成 Infinity)映射为 lock_shape,不泄漏 TypeError', () => {
    const e = encodeLock(input());
    const text = new TextDecoder()
      .decode(e.lockBytes)
      .replace('"total_bytes":', '"total_bytes":1e400,"x":');
    const bytes = enc(text);
    expect(reasonOf(() => parseLock(bytes, sha256Hex(bytes)))).toBe('lock_shape');
  });
  it('键集严格:未知键 / 缺键 / 子对象未知键 -> lock_shape', () => {
    expect(rejects((o) => void (o['extra'] = 1))).toBe('lock_shape');
    expect(rejects((o) => void delete o['category'])).toBe('lock_shape');
    expect(rejects((o) => void ((o['whitelist'] as Record<string, unknown>)['x'] = 1))).toBe(
      'lock_shape',
    );
    expect(
      rejects((o) => void delete (o['whitelist'] as Record<string, unknown>)['named_on']),
    ).toBe('lock_shape');
    expect(
      rejects((o) => {
        ((o['files'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>)['n'] = 1;
      }),
    ).toBe('lock_shape');
  });
  it('字段形状:版本 / repo_kind(私有或其它一律拒)/ repo_id / commit / category / sha256 / 计数', () => {
    expect(rejects((o) => void (o['kw_realcorpus_lock'] = 2))).toBe('lock_shape');
    for (const k of ['private_git_commit', 'public_dir', 'local_dir', '']) {
      expect(
        rejects((o) => void (o['repo_kind'] = k)),
        k,
      ).toBe('lock_shape');
    }
    expect(rejects((o) => void (o['repo_id'] = URL_LIKE))).toBe('lock_shape');
    expect(rejects((o) => void (o['commit_sha'] = 'HEAD'))).toBe('lock_shape');
    expect(rejects((o) => void (o['commit_sha'] = COMMIT.toUpperCase()))).toBe('lock_shape');
    expect(rejects((o) => void (o['category'] = ''))).toBe('lock_shape');
    expect(
      rejects(
        (o) =>
          void (((o['files'] as Array<Record<string, unknown>>)[0] as Record<string, unknown>)[
            'sha256'
          ] = 'ABC'),
      ),
    ).toBe('lock_shape');
    expect(rejects((o) => void (o['file_count'] = 12))).toBe('lock_shape');
    expect(rejects((o) => void (o['total_bytes'] = -1))).toBe('lock_shape');
    expect(rejects((o) => void (o['total_bytes'] = 1.5))).toBe('lock_shape');
    expect(
      rejects((o) => void ((o['whitelist'] as Record<string, unknown>)['named_by'] = '')),
    ).toBe('lock_shape');
    expect(
      rejects((o) => void ((o['whitelist'] as Record<string, unknown>)['named_on'] = '')),
    ).toBe('lock_shape');
    // Unicode Cc:C1 控制字符(U+0085 / U+009F)与 DEL 在锁解析里同样拒(不只是 ASCII C0)
    for (const bad of ['a\u0085b', 'a\u009fb', 'a\u007fb'])
      expect(
        rejects((o) => void ((o['whitelist'] as Record<string, unknown>)['named_by'] = bad)),
        JSON.stringify(bad),
      ).toBe('lock_shape');
  });
  it('files 路径:不安全 / 未排序 / 重复 -> lock_shape', () => {
    const setPaths = (o: Record<string, unknown>, paths: string[]): void => {
      const files = o['files'] as Array<{ path: string; sha256: string }>;
      o['files'] = paths.map((p, i) => ({
        path: p,
        sha256: (files[i % files.length] as { sha256: string }).sha256,
      }));
      (o['whitelist'] as Record<string, unknown>)['include'] = paths;
      o['file_count'] = paths.length;
    };
    for (const bad of ['../x.md', '/abs.md', 'a\\b.md', 'a//b.md', './a.md']) {
      expect(
        rejects((o) => setPaths(o, [...KW5_WHITELIST_V1.slice(0, 12), bad])),
        bad,
      ).toBe('lock_shape');
    }
    expect(rejects((o) => setPaths(o, [...KW5_WHITELIST_V1].reverse()))).toBe('lock_shape');
    expect(
      rejects((o) =>
        setPaths(o, [...KW5_WHITELIST_V1.slice(0, 12), KW5_WHITELIST_V1[11] as string]),
      ),
    ).toBe('lock_shape');
  });
  it('内置拒收集合先于白名单谓词:只污染 files / 只污染 whitelist.include 的两个样本都 -> denied_path(不是 whitelist)', () => {
    for (const bad of [
      'docs/.hidden.md',
      '.env',
      'node_modules/x.md',
      'k.pem',
      'a.key',
      'x.jsonl',
      'd.sqlite3',
    ]) {
      // 样本 A:只有 files 带坏路径(include 保持 13 条规范路径)
      const onlyFiles = rejects((o) => {
        const files = o['files'] as Array<{ path: string; sha256: string }>;
        files.push({ path: bad, sha256: (files[0] as { sha256: string }).sha256 });
        files.sort((a, b) => (a.path < b.path ? -1 : 1));
        o['file_count'] = files.length;
      });
      expect(onlyFiles, `files:${bad}`).toBe('denied_path');
      // 样本 B:只有 whitelist.include 带坏路径(files 保持 13 条规范路径)
      const onlyInclude = rejects((o) => {
        const wl = o['whitelist'] as Record<string, unknown>;
        wl['include'] = [...(wl['include'] as string[]), bad].sort();
      });
      expect(onlyInclude, `include:${bad}`).toBe('denied_path');
    }
  });
  it('白名单谓词:include / files 多一项、少一项、换一项、exclude 非空、等价 glob -> whitelist', () => {
    const wl = (o: Record<string, unknown>): Record<string, unknown> =>
      o['whitelist'] as Record<string, unknown>;
    expect(rejects((o) => void (wl(o)['exclude'] = ['docs/deps.md']))).toBe('whitelist');
    expect(rejects((o) => void (wl(o)['include'] = ['**/*.md']))).toBe('whitelist');
    expect(
      rejects((o) => void (wl(o)['include'] = [...KW5_WHITELIST_V1.slice(0, 12), 'zz-extra.md'])),
    ).toBe('whitelist');
    expect(rejects((o) => void (wl(o)['include'] = KW5_WHITELIST_V1.slice(0, 12)))).toBe(
      'whitelist',
    );
    // files 多一项(白名单外、非拒收)
    expect(
      rejects((o) => {
        const files = o['files'] as Array<{ path: string; sha256: string }>;
        files.push({ path: 'zz-extra.md', sha256: (files[0] as { sha256: string }).sha256 });
        o['file_count'] = files.length;
      }),
    ).toBe('whitelist');
    // files 换一项
    expect(
      rejects((o) => {
        const files = o['files'] as Array<{ path: string; sha256: string }>;
        (files[3] as { path: string }).path = 'docs/zz-other.md';
        files.sort((a, b) => (a.path < b.path ? -1 : 1));
      }),
    ).toBe('whitelist');
  });
  it('任意名字都能被拿去伪造「白名单外」:属性 —— 白名单外任意路径换入 files 一律被拒(原因 ∈ {whitelist, denied_path, lock_shape})', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), fc.integer({ min: 0, max: 12 }), (p, at) => {
        fc.pre(!KW5_WHITELIST_V1.includes(p));
        const r = rejects((o) => {
          const files = o['files'] as Array<{ path: string; sha256: string }>;
          (files[at] as { path: string }).path = p;
        });
        expect(['whitelist', 'denied_path', 'lock_shape']).toContain(r);
      }),
      { numRuns: 200 },
    );
  });
  it('类型:RealCorpusLock 导出供 S5.2 使用', () => {
    const e = encodeLock(input());
    const l: RealCorpusLock = e.lock;
    expect(l.files).toHaveLength(13);
  });
});
