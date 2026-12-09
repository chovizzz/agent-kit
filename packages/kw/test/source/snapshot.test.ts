import { describe, expect, it } from 'vitest';
import { createChunker } from '../../src/chunk/chunker.js';
import { KwError } from '../../src/ports/errors.js';
import type { Scanner } from '../../src/scan/scanner.js';
import { openSealed, verifySnapshot } from '../../src/source/snapshot.js';
import type { StructuredRedactor } from '../../src/source/redact-structured.js';
import { sha256Canonical, sha256Hex } from '../../src/util/hash.js';
import { DATA_DIR, FAKE_AWS_KEY, FAKE_GH_TOKEN, allDataText, makeWorld } from '../helpers/world.js';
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
