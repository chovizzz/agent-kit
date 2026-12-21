import { describe, expect, it } from 'vitest';
import { createChunker } from '../../src/chunk/chunker.js';
import { KwError } from '../../src/ports/errors.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { openSealed, verifySnapshot } from '../../src/source/snapshot.js';
import type { StructuredRedactor } from '../../src/source/redact-structured.js';
import { sha256Canonical, sha256Hex } from '../../src/util/hash.js';
import {
  DATA_DIR,
  FAKE_AWS_KEY,
  FAKE_GH_TOKEN,
  allDataText,
  fakeAwsKey,
  makeWorld,
} from '../helpers/world.js';
import type { World } from '../helpers/world.js';

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

function twoFiles(): World {
  const w = makeWorld();
  w.addSource('docs', '/c/docs');
  w.mem.writeFile('/c/docs/a.md', '# A\nfirst file body line here\n');
  w.mem.writeFile('/c/docs/b.md', '# B\nsecond file body line here\n');
  return w;
}

describe('封存与核对(正向控制)', () => {
  it('封存后的快照通过 verifySnapshot;目录 0500、文件 0400;manifest 自洽', async () => {
    const w = twoFiles();
    const snap = await w.freeze(7);
    expect(snap.manifest.snapshot_id).toMatch(/^g00000007-[0-9a-f]{8}$/);
    expect(snap.dir.endsWith(snap.manifest.snapshot_id)).toBe(true);
    await expect(verifySnapshot(snap.dir, w.rec)).resolves.toBeTruthy();
    expect(w.mem.modeOf(snap.dir)).toBe(0o500);
    expect(w.mem.modeOf(`${snap.dir}/files/docs/a.md`)).toBe(0o400);
    expect(snap.manifest.files.map((f) => f.path)).toEqual(['docs/a.md', 'docs/b.md']);
    expect(Object.keys(snap.manifest)).not.toContain('source_sha256');
    expect(w.mem.readText(`${snap.dir}/MANIFEST.json`)).not.toContain('/c/docs');
  });
});

describe('T2.1 入口 verifySnapshot(封存后改 1 字节再切块)', () => {
  it('E_SNAPSHOT_MISMATCH,无切块输出', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    w.mem.flipByte(`${snap.dir}/files/docs/a.md`, 3);
    const chunker = createChunker({ fs: w.rec, sources: w.cfg.sources });
    const out: unknown[] = [];
    const code = await codeOf(
      (async () => {
        for await (const c of chunker.chunk(snap)) out.push(c);
      })(),
    );
    expect(code).toBe('E_SNAPSHOT_MISMATCH');
    expect(out).toEqual([]);
  });
});

describe('T2.2 读一次:扫描 / 冻结 / 摘要同一份字节', () => {
  it('读完后源文件被换成别的内容:冻结的是已扫描的那份', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    const original = '# A\noriginal body content line\n';
    w.mem.writeFile('/c/docs/a.md', original);
    let swapped = false;
    w.rec.setHook(async (ev) => {
      if (!swapped && ev.phase === 'before' && ev.op === 'close' && ev.path === '/c/docs/a.md') {
        swapped = true;
        w.mem.removeTree('/c/docs/a.md');
        w.mem.writeFile('/c/docs/a.md', '# A\nREPLACED-CONTENT-MARKER\n');
      }
    });
    const snap = await w.freeze();
    expect(swapped).toBe(true);
    const f = snap.manifest.files[0];
    expect(f?.frozen_sha256).toBe(sha256Hex(original));
    expect(allDataText(w.mem)).not.toContain('REPLACED-CONTENT-MARKER');
    // 同一路径上只 open 过一次(没有第二次从源路径读取)
    expect(w.rec.ops('open').filter((e) => e.path === '/c/docs/a.md')).toHaveLength(1);
  });
});

describe('T2.3 / T2.4 恰好核对', () => {
  it('多出文件 -> E_SNAPSHOT_EXTRA_FILE;files/ 内多出空目录也拒', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    w.mem.writeFile(`${snap.dir}/files/docs/extra.md`, 'x');
    expect(await codeOf(verifySnapshot(snap.dir, w.rec))).toBe('E_SNAPSHOT_EXTRA_FILE');
    w.mem.removeTree(`${snap.dir}/files/docs/extra.md`);
    w.mem.mkdirp(`${snap.dir}/files/docs/emptydir`);
    expect(await codeOf(verifySnapshot(snap.dir, w.rec))).toBe('E_SNAPSHOT_EXTRA_FILE');
  });
  it('private/ 多文件、空额外目录、顶层多项都拒', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    w.mem.writeFile(`${snap.dir}/private/more.json`, '{}');
    expect(await codeOf(verifySnapshot(snap.dir, w.rec))).toBe('E_SNAPSHOT_EXTRA_FILE');
    w.mem.removeTree(`${snap.dir}/private/more.json`);
    w.mem.mkdirp(`${snap.dir}/private/emptydir`);
    expect(await codeOf(verifySnapshot(snap.dir, w.rec))).toBe('E_SNAPSHOT_EXTRA_FILE');
    w.mem.removeTree(`${snap.dir}/private/emptydir`);
    w.mem.writeFile(`${snap.dir}/stray.txt`, 'x');
    expect(await codeOf(verifySnapshot(snap.dir, w.rec))).toBe('E_SNAPSHOT_EXTRA_FILE');
  });
  it('B6 顶层类型错误:private/ 或 files/ 是文件、MANIFEST.json 是目录 -> E_SNAPSHOT_MISMATCH', async () => {
    for (const [name, asDir] of [
      ['private', false],
      ['files', false],
      ['MANIFEST.json', true],
    ] as const) {
      const w = twoFiles();
      const snap = await w.freeze();
      w.mem.removeTree(`${snap.dir}/${name}`);
      if (asDir) w.mem.mkdirp(`${snap.dir}/${name}`);
      else w.mem.writeFile(`${snap.dir}/${name}`, 'x');
      expect(await codeOf(verifySnapshot(snap.dir, w.rec)), name).toBe('E_SNAPSHOT_MISMATCH');
    }
  });
  it('少一个文件 -> E_SNAPSHOT_MISSING_FILE', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    w.mem.removeTree(`${snap.dir}/files/docs/b.md`);
    expect(await codeOf(verifySnapshot(snap.dir, w.rec))).toBe('E_SNAPSHOT_MISSING_FILE');
  });
  it('MANIFEST 摘要被篡改 -> E_SNAPSHOT_MISMATCH(manifest_sha256 复算)', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    const p = `${snap.dir}/MANIFEST.json`;
    const m = JSON.parse(w.mem.readText(p)) as Record<string, unknown>;
    m['manifest_sha256'] = 'f'.repeat(64);
    w.mem.overwrite(p, JSON.stringify(m));
    expect(await codeOf(verifySnapshot(snap.dir, w.rec))).toBe('E_SNAPSHOT_MISMATCH');
  });
  it('文件与清单一起被替换(清单自洽)-> 被快照 id 前缀核对发现(不宣称防住同权限攻击者)', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    const p = `${snap.dir}/MANIFEST.json`;
    const m = JSON.parse(w.mem.readText(p)) as Record<string, unknown> & {
      files: Array<{ frozen_sha256: string; bytes: number }>;
    };
    const newBytes = '# A\nforged body content line!\n';
    w.mem.overwrite(`${snap.dir}/files/docs/a.md`, newBytes);
    const f0 = m.files[0] as { frozen_sha256: string; bytes: number };
    f0.frozen_sha256 = sha256Hex(newBytes);
    f0.bytes = newBytes.length;
    const { snapshot_id: _a, manifest_sha256: _b, ...rest } = m;
    void _a;
    void _b;
    m['manifest_sha256'] = sha256Canonical(rest); // 自洽的清单,但 snapshot_id 仍是旧前缀
    w.mem.overwrite(p, JSON.stringify(m));
    expect(await codeOf(verifySnapshot(snap.dir, w.rec))).toBe('E_SNAPSHOT_MISMATCH');
  });
  it('目录内符号链接 / 非常规文件 -> E_SNAPSHOT_MISMATCH', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    w.mem.symlink('/c/docs/a.md', `${snap.dir}/files/docs/ln.md`);
    expect(await codeOf(verifySnapshot(snap.dir, w.rec))).toBe('E_SNAPSHOT_MISMATCH');
  });
});

describe('清单 sources[].parse:封存时按实际配置写入;形状非法在 manifest 摘要之前被拒(reason=parse_shape)', () => {
  function structured(): World {
    const w = makeWorld();
    w.addSource('tab', '/c/tab', {
      format: 'csv',
      include: ['**/*.csv'],
      csv: { delimiter: ';', header: false, key_column: 1 },
      duplicate_key: 'disambiguate',
    });
    w.addSource('js', '/c/js', {
      format: 'json',
      include: ['**/*.json'],
      json: { records_pointer: '/items', key_pointer: '/id' },
    });
    w.mem.writeFile('/c/tab/a.csv', 'x;y\n1;2\n');
    w.mem.writeFile('/c/js/a.json', '{"items":[{"id":"k1","v":"a"}]}');
    return w;
  }
  it('封存写入的 parse 与配置逐项相同(delimiter / header / key_column / records_pointer / key_pointer / duplicate_key)', async () => {
    const snap = await structured().freeze();
    const byId = Object.fromEntries(snap.manifest.sources.map((x) => [x.id, x.parse]));
    expect(byId['tab']).toEqual({
      delimiter: ';',
      header: false,
      key_column: 1,
      duplicate_key: 'disambiguate',
    });
    expect(byId['js']).toEqual({
      records_pointer: '/items',
      key_pointer: '/id',
      duplicate_key: 'reject',
    });
  });
  it('清单里 parse 形状非法(空分隔符 / 未知键 / 缺 duplicate_key / 类型错)-> E_SNAPSHOT_MISMATCH 且 reason=parse_shape', async () => {
    const bad: Array<[string, string, Record<string, unknown>]> = [
      ['tab', '空分隔符', { delimiter: '', header: true, duplicate_key: 'reject' }],
      ['tab', '未知键', { delimiter: ';', header: true, duplicate_key: 'reject', extra: 1 }],
      ['js', '缺 duplicate_key', { records_pointer: '' }],
      ['js', 'records_pointer 非字符串', { records_pointer: 3, duplicate_key: 'reject' }],
    ];
    for (const [id, name, parse] of bad) {
      const w = structured();
      const snap = await w.freeze();
      const p = `${snap.dir}/MANIFEST.json`;
      const m = JSON.parse(w.mem.readText(p)) as { sources: Array<Record<string, unknown>> };
      (m.sources.find((x) => x['id'] === id) as Record<string, unknown>)['parse'] = parse;
      w.mem.overwrite(p, JSON.stringify(m));
      let detail: unknown;
      let code = 'NO_ERROR';
      try {
        await verifySnapshot(snap.dir, w.rec);
      } catch (e) {
        if (!(e instanceof KwError)) throw e;
        code = e.code;
        detail = e.detail;
      }
      expect(`${name}|${code}|${JSON.stringify(detail)}`).toBe(
        `${name}|E_SNAPSHOT_MISMATCH|{"reason":"parse_shape"}`,
      );
    }
  });
  it('markdown 源不带 parse:带了 parse 的 markdown 源 -> parse_shape', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    const p = `${snap.dir}/MANIFEST.json`;
    const m = JSON.parse(w.mem.readText(p)) as { sources: Array<Record<string, unknown>> };
    (m.sources[0] as Record<string, unknown>)['parse'] = { duplicate_key: 'reject' };
    w.mem.overwrite(p, JSON.stringify(m));
    await expect(verifySnapshot(snap.dir, w.rec)).rejects.toMatchObject({
      code: 'E_SNAPSHOT_MISMATCH',
      detail: { reason: 'parse_shape' },
    });
  });
});

describe('T2.5 封存即「最终名目录重命名」', () => {
  for (const which of ['first', 'middle', 'last'] as const) {
    it(`复制第 k 个文件后注入失败(${which}):留下 .partial,无最终名目录与 MANIFEST,后续拒绝`, async () => {
      const w = makeWorld();
      w.addSource('docs', '/c/docs');
      for (const n of ['a', 'b', 'c'])
        w.mem.writeFile(`/c/docs/${n}.md`, `# ${n}\nbody content of file ${n} line\n`);
      const k = which === 'first' ? 1 : which === 'middle' ? 2 : 3;
      let count = 0;
      w.rec.setHook(async (ev) => {
        if (ev.phase === 'before' && ev.op === 'write' && ev.path.includes('/files/')) {
          count++;
          if (count === k) throw new Error('injected sync interruption');
        }
      });
      await expect(w.freeze()).rejects.toThrow('injected');
      const names = w.mem.list(`${DATA_DIR}/staged`);
      expect(names).toHaveLength(1);
      expect((names[0] as string).endsWith('.partial')).toBe(true);
      const partial = `${DATA_DIR}/staged/${names[0]}`;
      expect(w.mem.exists(`${partial.replace(/\.partial$/, '')}`)).toBe(false);
      expect(w.mem.exists(`${partial}/MANIFEST.json`)).toBe(false);
      expect(await codeOf(openSealed(partial, w.rec))).toBe('E_SNAPSHOT_UNSEALED');
      expect(await codeOf(openSealed(partial.replace(/\.partial$/, ''), w.rec))).toBe(
        'E_SNAPSHOT_UNSEALED',
      );
    });
  }
});

describe('T2.6 扫描失败即停', () => {
  it('扫描器抛错 -> E_SCAN_FAILED(退出码 6),无任何冻结输出', async () => {
    const w = twoFiles();
    const boom: Scanner = {
      scan() {
        throw new Error('rules failed to load');
      },
    };
    const err = await w.freeze(1, { scanner: boom }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KwError);
    expect((err as KwError).code).toBe('E_SCAN_FAILED');
    expect((err as KwError).exitCode).toBe(6);
    expect(w.mem.exists(`${DATA_DIR}/staged`)).toBe(false);
  });
  it('规则未能加载(坏的自定义正则)-> E_SCAN_FAILED', async () => {
    const w = twoFiles();
    w.cfg.egress.scan.custom_regex = ['(a+)+$'];
    expect(await codeOf(w.freeze())).toBe('E_SCAN_FAILED');
  });
});

describe('T2.7 扫描脱敏(redact)', () => {
  it('冻结文件不含密钥串;redactions 计数 ≥ 1;错误输出不含原值', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    w.mem.writeFile(
      '/c/docs/a.md',
      `# A\nkey is ${FAKE_AWS_KEY} here\nand token ${FAKE_GH_TOKEN} end\n`,
    );
    const snap = await w.freeze();
    const frozen = w.mem.readText(`${snap.dir}/files/docs/a.md`);
    expect(frozen).not.toContain(FAKE_AWS_KEY);
    expect(frozen).not.toContain(FAKE_GH_TOKEN);
    expect(frozen).toContain('[REDACTED:aws_key]');
    expect(frozen).toContain('[REDACTED:gh_token]');
    const red = snap.manifest.files[0]?.redactions ?? [];
    expect(red.find((r) => r.rule === 'aws_key')?.count).toBeGreaterThanOrEqual(1);
    expect(red.find((r) => r.rule === 'gh_token')?.count).toBeGreaterThanOrEqual(1);
    expect(allDataText(w.mem)).not.toContain(FAKE_AWS_KEY);
    expect(allDataText(w.mem)).not.toContain(FAKE_GH_TOKEN);
  });
  it('多行命中(PEM)替换为同样行数的占位行,换行符保留', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    const pem = [
      '-----BEGIN PRIVATE KEY-----',
      'AAAAAAAA',
      'BBBBBBBB',
      '-----END PRIVATE KEY-----',
    ].join('\r\n');
    w.mem.writeFile('/c/docs/a.md', `# A\r\nbefore\r\n${pem}\r\nafter\r\n`);
    const snap = await w.freeze();
    const frozen = w.mem.readText(`${snap.dir}/files/docs/a.md`);
    expect(frozen).toBe(
      '# A\r\nbefore\r\n[REDACTED:pem_block]\r\n[REDACTED:pem_block]\r\n[REDACTED:pem_block]\r\n[REDACTED:pem_block]\r\nafter\r\n',
    );
  });
  it('on_hit=block:命中即整个文件拒收(scan_blocked)', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs');
    w.cfg.egress.scan.on_hit = 'block';
    w.mem.writeFile('/c/docs/a.md', `# A\nkey ${FAKE_AWS_KEY}\n`);
    w.mem.writeFile('/c/docs/b.md', '# B\nclean body content line\n');
    const snap = await w.freeze();
    expect(snap.manifest.rejected).toEqual([{ path: 'docs/a.md', reason: 'scan_blocked' }]);
    // 只拒命中的文件:干净文件仍在冻结集里,被拒文件不在
    expect(snap.manifest.files.map((f) => f.path)).toEqual(['docs/b.md']);
    expect(w.mem.exists(`${snap.dir}/files/docs/b.md`)).toBe(true);
    expect(w.mem.exists(`${snap.dir}/files/docs/a.md`)).toBe(false);
  });
  it('文件逻辑路径命中 -> path_sensitive;非法 UTF-8 -> file_invalid_utf8;超大 -> skipped', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs', { max_file_bytes: 64 });
    w.cfg.egress.scan.custom_terms = ['forbidden-name'];
    w.mem.writeFile('/c/docs/forbidden-name.md', '# x\nbody line content\n');
    w.mem.writeFile('/c/docs/bad.md', new Uint8Array([0x23, 0x20, 0xff, 0xfe, 0x0a]));
    w.mem.writeFile('/c/docs/big.md', '# big\n' + 'x'.repeat(200));
    const snap = await w.freeze();
    const rej = Object.fromEntries(snap.manifest.rejected.map((r) => [r.path, r.reason]));
    expect(rej['docs/forbidden-name.md']).toBe('path_sensitive');
    expect(rej['docs/bad.md']).toBe('file_invalid_utf8');
    expect(snap.manifest.skipped).toEqual([{ path: 'docs/big.md', reason: 'file_too_large' }]);
  });
});

describe('T0.2 结构名扫描', () => {
  it('JSON 成员名 / CSV 表头含敏感标记 -> structure_name_sensitive,标记不出现在输出', async () => {
    const w = makeWorld();
    w.cfg.egress.scan.custom_terms = ['sensitive-marker'];
    w.addSource('j', '/c/j', { include: ['*.json'], format: 'json' });
    w.addSource('v', '/c/v', { include: ['*.csv'], format: 'csv' });
    w.mem.writeFile('/c/j/a.json', '[{"sensitive-marker-field":"value one here"}]');
    w.mem.writeFile('/c/v/a.csv', 'name,sensitive-marker-col\nrow,value two here\n');
    const snap = await w.freeze();
    const rej = Object.fromEntries(snap.manifest.rejected.map((r) => [r.path, r.reason]));
    expect(rej['j/a.json']).toBe('structure_name_sensitive');
    expect(rej['v/a.csv']).toBe('structure_name_sensitive');
    expect(allDataText(w.mem).toLowerCase()).not.toContain('sensitive-marker');
  });
});

describe('T3.10 脱敏后结构复核', () => {
  it('脱敏器 bug(破坏结构)-> redaction_broke_structure,文件拒收', async () => {
    const w = makeWorld();
    w.addSource('c', '/c/c', { include: ['*.csv'], format: 'csv' });
    w.mem.writeFile('/c/c/a.csv', `id,note\n1,${FAKE_AWS_KEY}\n2,plain note\n`);
    const buggy: StructuredRedactor = () => ({
      kind: 'redacted',
      bytes: new TextEncoder().encode('id,note\n1,[REDACTED:aws_key],extra\n2,plain note\n'),
      redactions: new Map([['aws_key', 1]]),
    });
    const snap = await w.freeze(1, { redactStructured: buggy });
    expect(snap.manifest.rejected).toEqual([
      { path: 'c/a.csv', reason: 'redaction_broke_structure' },
    ]);
    expect(snap.manifest.files).toEqual([]);
  });
  it('真实脱敏器:按字段替换,其余字节原样,结构不变', async () => {
    const w = makeWorld();
    w.addSource('c', '/c/c', { include: ['*.csv'], format: 'csv' });
    const original = `id,note\r\n1,"has ""quotes"" ${FAKE_AWS_KEY}"\r\n2,plain note\r\n`;
    w.mem.writeFile('/c/c/a.csv', original);
    const snap = await w.freeze();
    const frozen = w.mem.readText(`${snap.dir}/files/c/a.csv`);
    expect(frozen).toBe('id,note\r\n1,[REDACTED:aws_key]\r\n2,plain note\r\n');
  });
});

describe('范围与作用域', () => {
  it('scope.path_segment 缺失目录组件 -> 拒收该文件;存在则取该组件', async () => {
    const w = makeWorld();
    w.addSource('docs', '/c/docs', { scope: { kind: 'path_segment', index: 0 } });
    w.mem.writeFile('/c/docs/teamA/a.md', '# a\nbody content for team a\n');
    w.mem.writeFile('/c/docs/top.md', '# t\ntop level body content\n');
    const snap = await w.freeze();
    expect(snap.manifest.files.map((f) => [f.path, f.scope])).toEqual([
      ['docs/teamA/a.md', 'teamA'],
    ]);
    expect(snap.manifest.rejected).toEqual([
      { path: 'docs/top.md', reason: 'scope_segment_missing' },
    ]);
  });
  it('两个源命中同一文件 -> E_SOURCE_OVERLAP,拒绝启动', async () => {
    const w = makeWorld();
    w.addSource('d1', '/c/docs');
    w.addSource('d2', '/c/docs/sub');
    w.mem.writeFile('/c/docs/sub/a.md', '# a\nshared body content\n');
    expect(await codeOf(w.freeze())).toBe('E_SOURCE_OVERLAP');
  });
});

describe('Chunker 入口绑定:传入的快照对象必须就是磁盘上通过核对的那一份', () => {
  it('合法目录 + 另一份清单的句柄 -> E_SNAPSHOT_MISMATCH,零块输出', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    const forged = { ...snap, manifest: { ...snap.manifest, manifest_sha256: 'f'.repeat(64) } };
    const chunker = createChunker({ fs: w.rec, sources: w.cfg.sources });
    const out: unknown[] = [];
    const code = await codeOf(
      (async () => {
        for await (const c of chunker.chunk(forged)) out.push(c);
      })(),
    );
    expect(code).toBe('E_SNAPSHOT_MISMATCH');
    expect(out).toEqual([]);
  });
});

async function errOf(
  p: Promise<unknown>,
): Promise<{ code: string; detail: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return { code: e.code, detail: e.detail };
    throw e;
  }
  return { code: 'NO_ERROR', detail: {} };
}

const STAGED = `${DATA_DIR}/staged`;

describe('M-SNAP-SEAL 封存权限与落盘顺序(T2.5)', () => {
  it('封存后:所有目录 0500;MANIFEST.json、private 文件、各冻结文件 0400', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    for (const d of ['', '/files', '/files/docs', '/private']) {
      expect(w.mem.modeOf(`${snap.dir}${d}`), `dir ${d}`).toBe(0o500);
    }
    for (const f of [
      '/MANIFEST.json',
      '/private/source-hashes.json',
      '/files/docs/a.md',
      '/files/docs/b.md',
    ]) {
      expect(w.mem.modeOf(`${snap.dir}${f}`), `file ${f}`).toBe(0o400);
    }
  });
  it('目录封存与 fsync 都是子先父后(files/docs 先于 files 先于根;根的 chmod 在最终名下、fsync 在 .partial 名下)', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    const partial = `${STAGED}/${snap.manifest.snapshot_id}.partial`;
    // 根目录:fsync 在 .partial 名下(改名前),chmod 在最终名下(改名后,见下一条)
    const rootOf = { chmod: snap.dir, fsyncDir: partial } as const;
    for (const op of ['chmod', 'fsyncDir'] as const) {
      const paths = w.rec.ops(op).map((e) => e.path);
      const at = (rel: string): number => paths.indexOf(`${partial}${rel}`);
      const root = paths.indexOf(rootOf[op]);
      expect(root, `${op} 根`).toBeGreaterThanOrEqual(0);
      expect(at('/files/docs'), `${op} files/docs`).toBeGreaterThanOrEqual(0);
      expect(at('/files/docs'), `${op}: 子目录先于父目录`).toBeLessThan(at('/files'));
      expect(at('/files'), `${op}: files 先于根`).toBeLessThan(root);
      expect(at('/private'), `${op}: private 先于根`).toBeLessThan(root);
    }
  });
  it('根目录在改名之后才封 0500(macOS 不允许重命名无写权限的目录);.partial 名下的根从不被 chmod', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    const partial = `${STAGED}/${snap.manifest.snapshot_id}.partial`;
    const ev = w.rec.events;
    const ren = ev.findIndex((e) => e.op === 'rename');
    const rootChmod = ev.findIndex((e) => e.op === 'chmod' && e.path === snap.dir);
    expect(ren).toBeGreaterThanOrEqual(0);
    expect(rootChmod, '根目录 chmod 在改名之后').toBeGreaterThan(ren);
    expect(ev.some((e) => e.op === 'chmod' && e.path === partial)).toBe(false);
    // 「重命名之后立即封根,再 fsync 父目录」(§3.4)
    const parentSync = ev.findIndex((e) => e.op === 'fsyncDir' && e.path === STAGED);
    expect(parentSync, '封根先于 fsync staged 根').toBeGreaterThan(rootChmod);
  });
  it('rename 之后对 staged 根做 fsyncDir(使最终名目录项落盘)', async () => {
    const w = twoFiles();
    await w.freeze();
    const ev = w.rec.events;
    const ren = ev.findIndex((e) => e.op === 'rename');
    expect(ren).toBeGreaterThanOrEqual(0);
    const syncs = ev.flatMap((e, i) => (e.op === 'fsyncDir' && e.path === STAGED ? [i] : []));
    expect(syncs).toHaveLength(1);
    expect(syncs[0] as number).toBeGreaterThan(ren);
  });
});

describe('verifySnapshot 防篡改负例:每条一个篡改、断言具体错误码(fail-closed)', () => {
  it('目录名与 snapshot_id 不符(整个快照被改名)-> E_SNAPSHOT_MISMATCH / dir_name', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    const moved = `${STAGED}/g00000001-deadbeef`;
    await w.mem.rename(snap.dir, moved);
    const r = await errOf(verifySnapshot(moved, w.rec));
    expect(r.code).toBe('E_SNAPSHOT_MISMATCH');
    expect(r.detail['reason']).toBe('dir_name');
  });
  it('.partial 目录即使内容完整也拒绝 -> E_SNAPSHOT_UNSEALED', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    const partial = `${snap.dir}.partial`;
    await w.mem.rename(snap.dir, partial);
    expect((await errOf(verifySnapshot(partial, w.rec))).code).toBe('E_SNAPSHOT_UNSEALED');
  });
  it('private/source-hashes.json 被改 1 字节 -> E_SNAPSHOT_MISMATCH / private_sha', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    w.mem.flipByte(`${snap.dir}/private/source-hashes.json`, 2);
    const r = await errOf(verifySnapshot(snap.dir, w.rec));
    expect(r.code).toBe('E_SNAPSHOT_MISMATCH');
    expect(r.detail['reason']).toBe('private_sha');
  });
  it('冻结文件改 1 字节 / 追加字节:verifySnapshot 自己就拒(不靠切块时的 readVerified)', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    w.mem.flipByte(`${snap.dir}/files/docs/a.md`, 3);
    const r = await errOf(verifySnapshot(snap.dir, w.rec));
    expect(r.code).toBe('E_SNAPSHOT_MISMATCH');
    expect(r.detail['path']).toBe('docs/a.md');
    const w2 = twoFiles();
    const s2 = await w2.freeze();
    w2.mem.overwrite(
      `${s2.dir}/files/docs/b.md`,
      w2.mem.readText(`${s2.dir}/files/docs/b.md`) + 'x',
    );
    const r2 = await errOf(verifySnapshot(s2.dir, w2.rec));
    expect(r2.code).toBe('E_SNAPSHOT_MISMATCH');
    expect(r2.detail['path']).toBe('docs/b.md');
  });
  it('快照根不是目录(常规文件 / 符号链接)-> E_SNAPSHOT_MISMATCH / root_not_dir', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    const real = `${STAGED}/real-copy`;
    await w.mem.rename(snap.dir, real);
    w.mem.symlink(real, snap.dir);
    const viaLink = await errOf(verifySnapshot(snap.dir, w.rec));
    expect(viaLink.code).toBe('E_SNAPSHOT_MISMATCH');
    expect(viaLink.detail['reason']).toBe('root_not_dir');
    w.mem.removeTree(snap.dir);
    w.mem.writeFile(snap.dir, 'not a directory');
    const asFile = await errOf(verifySnapshot(snap.dir, w.rec));
    expect(asFile.code).toBe('E_SNAPSHOT_MISMATCH');
    expect(asFile.detail['reason']).toBe('root_not_dir');
  });
  it('清单列出的文件缺失:读任何冻结文件字节之前就以 E_SNAPSHOT_MISSING_FILE(带路径)拒绝', async () => {
    const w = twoFiles();
    const snap = await w.freeze();
    w.mem.removeTree(`${snap.dir}/files/docs/b.md`);
    w.rec.clear();
    const r = await errOf(verifySnapshot(snap.dir, w.rec));
    expect(r.code).toBe('E_SNAPSHOT_MISSING_FILE');
    expect(r.detail['path']).toBe('docs/b.md');
    // 集合核对先于逐文件读:a.md 没有被打开读取
    expect(w.rec.ops('open').filter((e) => e.path.includes('/files/'))).toEqual([]);
  });
  it('顶层缺 files/ 或 private/ -> E_SNAPSHOT_MISSING_FILE(而不是类型错误)', async () => {
    for (const name of ['files', 'private']) {
      const w = twoFiles();
      const snap = await w.freeze();
      w.mem.removeTree(`${snap.dir}/${name}`);
      const r = await errOf(verifySnapshot(snap.dir, w.rec));
      expect(r.code, name).toBe('E_SNAPSHOT_MISSING_FILE');
      expect(r.detail['path'], name).toBe('top');
    }
  });
});

describe('T2.7 on_hit=block 对结构化文件同样整文件拒收(M-SCAN-REDACT)', () => {
  it('csv 与 json 字段命中 -> scan_blocked,干净文件仍冻结', async () => {
    const w = makeWorld();
    w.cfg.egress.scan.on_hit = 'block';
    w.addSource('v', '/c/v', { include: ['*.csv'], format: 'csv' });
    w.addSource('j', '/c/j', { include: ['*.json'], format: 'json' });
    w.mem.writeFile('/c/v/bad.csv', `id,note\n1,${FAKE_AWS_KEY}\n`);
    w.mem.writeFile('/c/v/ok.csv', 'id,note\n1,plain note here\n');
    w.mem.writeFile('/c/j/bad.json', `[{"note":"${FAKE_AWS_KEY}"}]`);
    w.mem.writeFile('/c/j/ok.json', '[{"note":"plain note here"}]');
    const snap = await w.freeze();
    expect(snap.manifest.rejected).toEqual([
      { path: 'j/bad.json', reason: 'scan_blocked' },
      { path: 'v/bad.csv', reason: 'scan_blocked' },
    ]);
    expect(snap.manifest.files.map((f) => f.path)).toEqual(['j/ok.json', 'v/ok.csv']);
    expect(allDataText(w.mem)).not.toContain(FAKE_AWS_KEY);
  });
});

describe('T3.10 脱敏后结构复核:能解析但结构变了也拒(M-SCAN-STRUCT)', () => {
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
  const original = `id,note\n1,${FAKE_AWS_KEY}\n2,plain note\n`;
  const cases: Array<[string, string]> = [
    ['丢了一条记录', 'id,note\n1,[REDACTED:aws_key]\n'],
    ['表头被改名', 'id,body\n1,[REDACTED:aws_key]\n2,plain note\n'],
  ];
  for (const [label, out] of cases) {
    it(`脱敏器 bug(${label},产物仍可解析)-> redaction_broke_structure`, async () => {
      const w = makeWorld();
      w.addSource('c', '/c/c', { include: ['*.csv'], format: 'csv' });
      w.mem.writeFile('/c/c/a.csv', original);
      const buggy: StructuredRedactor = () => ({
        kind: 'redacted',
        bytes: enc(out),
        redactions: new Map([['aws_key', 1]]),
      });
      const snap = await w.freeze(1, { redactStructured: buggy });
      expect(snap.manifest.rejected).toEqual([
        { path: 'c/a.csv', reason: 'redaction_broke_structure' },
      ]);
      expect(snap.manifest.files).toEqual([]);
    });
  }
  it('展示键重复按脱敏后的值判定:两个不同密钥做键,脱敏后同为占位 -> duplicate_business_key', async () => {
    const w = makeWorld();
    w.addSource('c', '/c/c', {
      include: ['*.csv'],
      format: 'csv',
      csv: { delimiter: ',', header: true, key_column: 'id' },
    });
    const key2 = fakeAwsKey('ZYXWVUTSRQPONMLK');
    w.mem.writeFile('/c/c/a.csv', `id,note\n${FAKE_AWS_KEY},first note\n${key2},second note\n`);
    const snap = await w.freeze();
    expect(snap.manifest.rejected).toEqual([{ path: 'c/a.csv', reason: 'duplicate_business_key' }]);
    expect(snap.manifest.files).toEqual([]);
  });
});
