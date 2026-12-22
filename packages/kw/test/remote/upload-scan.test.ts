/**
 * KW6 6r1 上传前扫描与 `ScannedUploadSet`(CONTRACT §20.13 第 6 条 / §20.13a 第 7–9 条)、暂存记录形状。
 */
import { describe, expect, it } from 'vitest';
import { scanMemory } from '../../src/leakscan/scan.js';
import { loadWordSources } from '../../src/leakscan/words.js';
import type { RenderedRelease } from '../../src/ports/release.js';
import type { RemotePublishTarget } from '../../src/ports/remote.js';
import {
  createPendingStage,
  parsePending,
  renderPending,
  type Pending,
} from '../../src/remote/pending.js';
import {
  guardRealTarget,
  scanUploadSet,
  type UploadScanInput,
} from '../../src/remote/upload-scan.js';
import { canonicalJson, sha256Hex, utf8 } from '../../src/util/hash.js';
import { outcome } from '../helpers/outcome.js';
import { buildRelease, makePubEnv } from '../helpers/pub-env.js';
import { DurableFs } from '../leak/durable-fs.js';
import { ENDPOINT, PROBE, SAMPLE_A, SAMPLE_B, SAMPLES_PATH, synth } from '../leak/env.js';
import { h64, outcome as settle } from '../registry/env.js';

const CRED = `c${synth('scan-cred', 14)}Z`;
const flip = (b: Uint8Array | undefined): void => {
  if (b === undefined) throw new Error('no bytes');
  b[0] = (b[0] as number) ^ 0x01;
};
let pid = 0;
function wordsFs(): DurableFs {
  const fs = new DurableFs();
  fs.mkdirp('/home/u/words', 0o700);
  fs.writeFile(SAMPLES_PATH, `${SAMPLE_A}\n${SAMPLE_B}\n`, 0o600);
  fs.commit();
  return fs;
}
async function releaseOf(extra?: Record<string, string>): Promise<RenderedRelease> {
  const e = makePubEnv();
  const s = await e.snap(1);
  return buildRelease({
    generation: 1,
    revision: 0,
    manifest: s.manifest,
    ...(extra ? { extra } : {}),
  });
}
function input(release: RenderedRelease, over: Partial<UploadScanInput> = {}): UploadScanInput {
  const fs = wordsFs();
  return {
    words: {
      fs,
      samplesPath: SAMPLES_PATH,
      uid: fs.uid,
      keySource: () => PROBE,
      endpoint: ENDPOINT,
    },
    credentialSources: [() => CRED],
    probeId: () => sha256Hex(`probe-${pid++}`).slice(0, 32),
    targetId: 'mem:demo',
    project: 'demo',
    release,
    ...over,
  };
}
/** 扫描本身抛错也只表现为断言(不让原始异常冒出用例)。 */
async function scanned(i: UploadScanInput) {
  const r = await settle(scanUploadSet(i));
  expect(r).toMatchObject({ ok: true });
  if (!r.ok) throw new Error('unreachable');
  return r.value;
}
async function issued(targetId = 'mem:demo') {
  const rel = await releaseOf();
  const r = await scanned(input(rel, { targetId }));
  expect(r.kind).toBe('clean');
  if (r.kind !== 'clean') throw new Error('unreachable');
  return { rel, set: r.set };
}
function recTarget(targetId = 'mem:demo') {
  const written: string[] = [];
  const t: RemotePublishTarget<null> = {
    targetId,
    repair: async () => ({ diagnostics: null }),
    verify: async () => {
      throw new Error('not used');
    },
    pointer: {} as RemotePublishTarget<null>['pointer'],
    async writePrefix(r) {
      for (const f of r.files) written.push(f.path);
    },
  };
  return { t, written };
}

describe('scanUploadSet', () => {
  it('干净 -> 签发冻结版本对象;扫描用副本(扫描后改原字节不影响签发物)', async () => {
    const rel = await releaseOf();
    const r = await scanned(input(rel));
    expect(r.kind).toBe('clean');
    if (r.kind !== 'clean') return;
    expect(Object.isFrozen(r.set.release)).toBe(true);
    expect(Object.isFrozen(r.set.release.release)).toBe(true);
    const before = sha256Hex(r.set.release.files[0]?.bytes ?? new Uint8Array());
    flip(rel.files[0]?.bytes);
    expect(sha256Hex(r.set.release.files[0]?.bytes ?? new Uint8Array())).toBe(before);
  });

  it('M-RC-SCAN-PATHS:内容 / 路径名 / 项目名里的凭证值各自命中;命中只带摘要', async () => {
    // 植入处之外(RELEASE.json 清单、索引页等)也会带出同一个值,命中条数不定;逐例只钉「植入处本身被报出」与封闭通道
    const got: Array<[boolean, string[]]> = [];
    for (const [extra, project, at] of [
      [{ 'n.md': `v ${CRED}\n` }, 'demo', 'n.md'],
      [{ [`p-${CRED}.md`]: 'clean\n' }, 'demo', `p-${CRED}.md`],
      [undefined, `x-${CRED}`, `x-${CRED}`],
    ] as const) {
      const r = await scanned(input(await releaseOf(extra), { project }));
      expect(r.kind).toBe('hit');
      if (r.kind !== 'hit') continue;
      expect(JSON.stringify(r.hits).includes(CRED)).toBe(false);
      const locus = sha256Hex(at).slice(0, 16);
      got.push([
        r.hits.some((h) => h.path_sha256_16 === locus),
        [...new Set(r.hits.map((h) => h.channel_id))],
      ]);
    }
    expect(got).toEqual([
      [true, ['upload_set']],
      [true, ['upload_set']],
      [true, ['upload_set']],
    ]);
  });

  it('M-RC-SCAN-COVER:清单列出的文件不在上传集合 / 缺 RELEASE.json -> coverage_mismatch', async () => {
    const rel = await releaseOf();
    const dropped = { ...rel, files: rel.files.filter((f) => f.path !== 'index.md') };
    const noRel = { ...rel, files: rel.files.filter((f) => f.path !== 'RELEASE.json') };
    const extra = { ...rel, files: [...rel.files, { path: 'z.md', bytes: utf8('z') }] };
    const got = [];
    for (const r of [dropped, noRel, extra]) got.push(await outcome(scanUploadSet(input(r))));
    expect(got.map((g) => g.reason)).toEqual([
      'coverage_mismatch',
      'coverage_mismatch',
      'coverage_mismatch',
    ]);
  });

  it('M-RC-SCAN-WORDS:凭证源空表 / 空值 / 抛错 -> words_missing', async () => {
    const rel = await releaseOf();
    const got = [];
    for (const credentialSources of [
      [],
      [() => ''],
      [
        () => {
          throw new Error('x');
        },
      ],
    ])
      got.push(await outcome(scanUploadSet(input(rel, { credentialSources }))));
    expect(got.map((g) => [g.code, g.reason])).toEqual([
      ['E_LEAK_SCAN_FAILED', 'words_missing'],
      ['E_LEAK_SCAN_FAILED', 'words_missing'],
      ['E_LEAK_SCAN_FAILED', 'words_missing'],
    ]);
  });

  it('M-RC-SCAN-WORDS:loadWordSources 给了凭证源但为空表 / 非数组 -> words_missing;发布缺凭证源同拒', async () => {
    const fs = wordsFs();
    const load = (credentialSources: unknown) =>
      outcome(
        loadWordSources({
          fs,
          samplesPath: SAMPLES_PATH,
          uid: fs.uid,
          keySource: () => PROBE,
          endpoint: ENDPOINT,
          credentialSources: credentialSources as never,
        }),
      );
    const rel = await releaseOf();
    const got = [
      await load([]),
      await load({}),
      await outcome(scanUploadSet(input(rel, { credentialSources: undefined as never }))),
    ];
    expect(got.map((g) => [g.code, g.reason])).toEqual([
      ['E_LEAK_SCAN_FAILED', 'words_missing'],
      ['E_LEAK_SCAN_FAILED', 'words_missing'],
      ['E_LEAK_SCAN_FAILED', 'words_missing'],
    ]);
  });

  it('M-RC-SCAN-WORDS:凭证值入词表(loadWordSources 直接核)', async () => {
    const fs = wordsFs();
    const vocab = await loadWordSources({
      fs,
      samplesPath: SAMPLES_PATH,
      uid: fs.uid,
      keySource: () => PROBE,
      endpoint: ENDPOINT,
      credentialSources: [() => ` ${CRED} `],
    });
    const r = scanMemory({ vocab, items: [{ name: 'a.txt', bytes: utf8(`x ${CRED} y`) }] });
    vocab.dispose();
    expect(r.hits.length).toBeGreaterThan(0);
  });

  it('探针标记取值非法 -> internal(不签发)', async () => {
    const rel = await releaseOf();
    const r = await outcome(scanUploadSet(input(rel, { probeId: () => 'not-hex' })));
    expect([r.code, r.reason]).toEqual(['E_LEAK_SCAN_FAILED', 'internal']);
  });
});

describe('guardRealTarget(M-RC-SCAN-CAP / M-RC-APPR-EACH-WRITE)', () => {
  it('签发物 -> 写入;伪造 / 展开复制 / 换目标 / 换字节 -> E_INTERNAL{upload_set_cap},零写', async () => {
    const { rel, set } = await issued();
    const ok = recTarget();
    await guardRealTarget(ok.t, () => undefined).writePrefix(set.release);
    expect(ok.written.length).toBe(set.release.files.length);

    const cases: Record<string, [RenderedRelease, string]> = {
      forged: [rel, 'mem:demo'],
      spread: [{ ...set.release }, 'mem:demo'],
      other_target: [set.release, 'mem:other'],
    };
    const got: Record<string, unknown> = {};
    for (const [k, [r, tid]] of Object.entries(cases)) {
      const t = recTarget(tid);
      got[k] = [
        (await outcome(guardRealTarget(t.t, () => undefined).writePrefix(r))).reason,
        t.written,
      ];
    }
    const flipped = await issued();
    flip(flipped.set.release.files[0]?.bytes);
    const t = recTarget();
    got['bytes'] = [
      (await outcome(guardRealTarget(t.t, () => undefined).writePrefix(flipped.set.release)))
        .reason,
      t.written,
    ];
    for (const k of ['forged', 'spread', 'other_target', 'bytes'])
      expect([k, got[k]]).toEqual([k, ['upload_set_cap', []]]);
  });

  it('每个对象交出前核一次审批;第 2 个对象前到期 -> 只写了 1 个', async () => {
    const { set } = await issued();
    let calls = 0;
    const t = recTarget();
    const r = await outcome(
      guardRealTarget(t.t, () => {
        calls++;
        if (calls === 2)
          throw Object.assign(new Error('E_APPROVAL_DESTINATION'), {
            code: 'E_APPROVAL_DESTINATION',
          });
      }).writePrefix(set.release),
    );
    expect([r.code, t.written.length, calls]).toEqual(['E_APPROVAL_DESTINATION', 1, 2]);
    // 全部通过时:审批次数 = 对象数(重复取同一下标不重复核)
    let n = 0;
    const t2 = recTarget();
    await guardRealTarget(t2.t, () => void n++).writePrefix(set.release);
    expect(n).toBe(set.release.files.length);
  });
});

describe('pending.json(§20.13a 第 1 条)', () => {
  const p: Pending = {
    v: 1,
    run_id: 'run-a1',
    target_id_sha256: h64('t'),
    release_id: 'r-g1-v0',
    release_sha256: h64('r'),
    snapshot_id: 'g00000001-0123abcd',
    generation: 1,
    revision: 0,
    base: null,
    corpus_class: 'real',
    grant_sha256: h64('g'),
    corpus_lock_sha256: h64('l'),
  };
  it('往返;非规范 JSON / 多键 / 少键 / 坏值 -> E_INTERNAL{pending_shape}', async () => {
    expect(parsePending(renderPending(p))).toEqual(p);
    const bad = [
      utf8(JSON.stringify(p, null, 2)),
      utf8(canonicalJson({ ...p, extra: 1 })),
      utf8(canonicalJson({ ...p, base: undefined })),
      utf8(canonicalJson({ ...p, run_id: '../x' })),
      utf8(canonicalJson({ ...p, base: { release_id: 'x' } })),
    ];
    const got = [];
    for (const b of bad) got.push(await outcome(Promise.resolve().then(() => parsePending(b))));
    expect(got.map((g) => g.reason)).toEqual(bad.map(() => 'pending_shape'));
  });
  it('暂存写入器:目录已存在 -> 拒(不续写);合成快照 -> stage_class(M-RC-CLASS-SNAPSHOT-STAGE)', async () => {
    const e = makePubEnv();
    const s = await e.snap(1);
    const rendered = buildRelease({ generation: 1, revision: 0, manifest: s.manifest });
    const fs = new DurableFs();
    fs.mkdirp('/d/pending/run-a1', 0o700);
    const stage = createPendingStage({
      fs,
      dataDir: '/d',
      runId: 'run-a1',
      targetId: 'mem:demo',
      grant_sha256: h64('g'),
      corpus_lock_sha256: h64('l'),
    });
    const fixture = await outcome(stage({ rendered, manifest: s.manifest, base: null }));
    const real = await outcome(
      stage({ rendered, manifest: { ...s.manifest, corpus: 'real' }, base: null }),
    );
    expect([fixture.reason, real.ok]).toEqual(['stage_class', false]);
    expect(fs.walk('/d/pending/run-a1')).toEqual([]);
  });
});
