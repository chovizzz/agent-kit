import { describe, expect, it } from 'vitest';
import { listSealedFiles, loadPass, openSealed, SealedRun } from '../../src/leakscan/sealed-run.js';
import { contentDigest, type ContentItem } from '../../src/leakscan/entries.js';
import { canonicalJson, sha256Hex } from '../../src/util/hash.js';
import { settled } from '../helpers/settled.js';
import type { DurableFs } from './durable-fs.js';
import {
  failedWith,
  guardOf,
  hexMap,
  liveFiles,
  loadOf,
  makeWorld,
  openAll,
  outcomeOf,
  passedOf,
  rootsOf,
  seal,
  sealDirOf,
  sealIdOf,
} from './seal-env.js';
import { caught, failShape } from './util.js';

const SD = sealDirOf();
type Rec = Record<string, unknown>;
type Recs = { files: Rec; seal: Rec; pass: Rec };
const rd = (fs: DurableFs, name: string, dir = SD): Rec =>
  JSON.parse(fs.text(`${dir}/${name}`)) as Rec;

/** 改字段并重算外层摘要:三份记录互相自洽,只剩语义上的错(pass.seal_sha256 / files_sha256 与 seal.surface_manifest_sha256 都重算)。 */
function rewrite(fs: DurableFs, mut: (r: Recs) => void, dir = SD): void {
  const r: Recs = {
    files: rd(fs, 'files.json', dir),
    seal: rd(fs, 'seal.json', dir),
    pass: rd(fs, 'pass.json', dir),
  };
  mut(r);
  const filesB = Buffer.from(canonicalJson(r.files));
  r.seal['surface_manifest_sha256'] = sha256Hex(canonicalJson(r.files['manifest']));
  const sealB = Buffer.from(canonicalJson(r.seal));
  r.pass['files_sha256'] = sha256Hex(filesB);
  r.pass['seal_sha256'] = sha256Hex(sealB);
  fs.overwrite(`${dir}/files.json`, filesB, true);
  fs.overwrite(`${dir}/seal.json`, sealB, true);
  fs.overwrite(`${dir}/pass.json`, Buffer.from(canonicalJson(r.pass)), true);
}
async function sealed(): Promise<DurableFs> {
  const fs = makeWorld();
  passedOf((await seal(fs)).r);
  return fs;
}
const arr = (o: Rec, k: string): Rec[] => o[k] as Rec[];
const HEX = 'f'.repeat(64);
/** 按 files 重算数据面的目录数与内容摘要(只剩结构上的错)。 */
function resum(f: Rec): void {
  const own = arr(f, 'files').filter((e) => e['channel_id'] === 'data_dir');
  const items = own.map((e) => ({
    rel: Buffer.from(e['rel'] as string, 'utf8'),
    kind: e['kind'],
    size: e['size'],
    sha: e['sha256'],
  })) as ContentItem[];
  const m = arr(f, 'manifest')[0] as Rec;
  m['dirs'] = own.filter((e) => e['kind'] === 'dir').length;
  m['content_sha256'] = contentDigest(items);
}

describe('loadPass:语义坏记录(外层摘要全部重算自洽)逐项 -> pass_invalid', () => {
  it('对照:不改任何字段的 rewrite 仍然装载成功(下面的拒绝来自被改的字段,不是 rewrite 本身)', async () => {
    const fs = await sealed();
    rewrite(fs, () => undefined);
    expect(outcomeOf(await loadOf(fs))).toEqual({ ok: true });
    rewrite(fs, (r) => resum(r.files)); // 重算工具本身与产品口径一致
    expect(outcomeOf(await loadOf(fs))).toEqual({ ok: true });
  });

  const FILES: Array<[string, (f: Rec) => void]> = [
    ['schema 不是 1', (f) => (f['schema'] = 2)],
    ['run_id 与目录名不符', (f) => (f['run_id'] = 'run-zz')],
    ['seal_id 与目录名不符', (f) => (f['seal_id'] = sealIdOf(9))],
    ['run_location 换成 remote(适用频道集合不符)', (f) => (f['run_location'] = 'remote')],
    ['run_location 不在枚举内', (f) => (f['run_location'] = 'nowhere')],
    ['attempt_id 形状非法', (f) => (f['attempt_id'] = '../x')],
    ['live 少一项', (f) => arr(f, 'live').pop()],
    ['live 顺序颠倒', (f) => arr(f, 'live').reverse()],
    ['live 根摘要不是 64 位十六进制', (f) => ((arr(f, 'live')[0] as Rec)['root_sha256'] = 'XYZ')],
    ['live 多余键', (f) => ((arr(f, 'live')[0] as Rec)['extra'] = 1)],
    ['roots 少一项', (f) => arr(f, 'roots').pop()],
    ['roots 里目录树频道的形状是 file', (f) => ((arr(f, 'roots')[0] as Rec)['shape'] = 'file')],
    [
      'roots 里文件根声称是 dir 而清单是文件',
      (f) => ((arr(f, 'roots')[3] as Rec)['shape'] = 'dir'),
    ],
    ['roots basename 含分隔符', (f) => ((arr(f, 'roots')[0] as Rec)['basename'] = 'a/b')],
    ['roots basename 是 ..', (f) => ((arr(f, 'roots')[0] as Rec)['basename'] = '..')],
    ['manifest 频道 kind 不符', (f) => ((arr(f, 'manifest')[0] as Rec)['kind'] = 'readonly')],
    [
      'manifest 频道 applicable 不符',
      (f) => ((arr(f, 'manifest')[0] as Rec)['applicable'] = false),
    ],
    ['manifest 不适用项带非空摘要', (f) => ((arr(f, 'manifest')[9] as Rec)['root_sha256'] = HEX)],
    ['manifest 不适用项计数非零', (f) => ((arr(f, 'manifest')[9] as Rec)['bytes'] = 1)],
    [
      'manifest content_sha256 与 files 重算不等',
      (f) => ((arr(f, 'manifest')[0] as Rec)['content_sha256'] = HEX),
    ],
    ['manifest files 计数与清单不等', (f) => ((arr(f, 'manifest')[0] as Rec)['files'] as number)++],
    ['manifest dirs 计数与清单不等', (f) => ((arr(f, 'manifest')[0] as Rec)['dirs'] as number)++],
    ['manifest bytes 与清单不等', (f) => ((arr(f, 'manifest')[0] as Rec)['bytes'] as number)++],
    [
      'manifest 快照根摘要不是快照路径的摘要(整体搬家即失效)',
      (f) => ((arr(f, 'manifest')[0] as Rec)['root_sha256'] = sha256Hex('/elsewhere/data')),
    ],
    [
      'manifest 工作树根与 live 不符',
      (f) => ((arr(f, 'manifest')[11] as Rec)['root_sha256'] = HEX),
    ],
    [
      'manifest 工作树树摘要与 live 不符',
      (f) => ((arr(f, 'manifest')[11] as Rec)['tree_sha256'] = HEX),
    ],
    [
      'manifest 缺 content_sha256 键',
      (f) => delete (arr(f, 'manifest')[0] as Rec)['content_sha256'],
    ],
    ['顶层多余键', (f) => (f['extra'] = true)],
    ['files 条目多余键', (f) => ((arr(f, 'files')[0] as Rec)['extra'] = 0)],
    ['files 里一个 rel 含 .. 分量', (f) => ((arr(f, 'files')[1] as Rec)['rel'] = '../x')],
    ['files 里 rel 为空串但不是第一条', (f) => ((arr(f, 'files')[1] as Rec)['rel'] = '')],
    [
      'files 顺序被打乱(内容摘要与计数不变)',
      (f) => {
        const l = arr(f, 'files');
        [l[1], l[2]] = [l[2] as Rec, l[1] as Rec];
      },
    ],
    [
      'files 一个文件的 sha256 不是十六进制',
      (f) => ((arr(f, 'files')[1] as Rec)['sha256'] = 'nothex'),
    ],
    ['files 一个文件 size 为负', (f) => ((arr(f, 'files')[1] as Rec)['size'] = -1)],
    ['files 一个文件 size 是小数', (f) => ((arr(f, 'files')[1] as Rec)['size'] = 1.5)],
    ['files 一个目录带 sha256', (f) => ((arr(f, 'files')[2] as Rec)['sha256'] = HEX)],
    ['files kind 是 symlink', (f) => ((arr(f, 'files')[1] as Rec)['kind'] = 'symlink')],
    [
      'files 频道不在适用可写集合(工作树)',
      (f) =>
        arr(f, 'files').push({
          channel_id: 'tool_worktree',
          kind: 'file',
          rel: 'x',
          sha256: HEX,
          size: 1,
        }),
    ],
    ['files 为空', (f) => (f['files'] = [])],
    ...(['..', '.', 'a\0', 'a\uFFFD'].map((rel) => [
      `files 里顶层分量是 ${JSON.stringify(rel)}(父目录、顺序与内容摘要都自洽)`,
      (f: Rec) => {
        (arr(f, 'files')[1] as Rec)['rel'] = rel;
        resum(f);
      },
    ]) as Array<[string, (f: Rec) => void]>),
    [
      'files 里一个文件的父目录不在清单内(计数与内容摘要已重算自洽)',
      (f) => {
        f['files'] = arr(f, 'files').filter(
          (e) => !(e['channel_id'] === 'data_dir' && e['rel'] === 'sub'),
        );
        resum(f);
      },
    ],
  ];
  for (const [name, mut] of FILES) {
    it(`files.json:${name}`, async () => {
      const fs = await sealed();
      rewrite(fs, (r) => mut(r.files));
      expect(outcomeOf(await loadOf(fs))).toEqual(failedWith('pass_invalid'));
    });
  }

  const SEAL: Array<[string, (s: Rec) => void]> = [
    ['scanner_version 旧版本 0', (s) => (s['scanner_version'] = 0)],
    ['scanner_version 更新版本 2', (s) => (s['scanner_version'] = 2)],
    ['word_sources_present 不是 true', (s) => (s['word_sources_present'] = false)],
    ['verdict 不是 clean', (s) => (s['verdict'] = 'hit')],
    ['sealed_at 不是规范 ISO UTC', (s) => (s['sealed_at'] = '2026-12-16 00:00:00')],
    ['sealed_at 非法日期', (s) => (s['sealed_at'] = '2026-13-45T00:00:00.000Z')],
    ['多余键', (s) => (s['extra'] = 1)],
    ['缺键', (s) => delete s['sealed_at']],
  ];
  for (const [name, mut] of SEAL) {
    it(`seal.json:${name}`, async () => {
      const fs = await sealed();
      rewrite(fs, (r) => mut(r.seal));
      expect(outcomeOf(await loadOf(fs))).toEqual(failedWith('pass_invalid'));
    });
  }

  const PASS: Array<[string, (p: Rec) => void]> = [
    ['schema 不是 1', (p) => (p['schema'] = 2)],
    ['run_id 不符', (p) => (p['run_id'] = 'run-zz')],
    ['seal_id 不符', (p) => (p['seal_id'] = sealIdOf(9))],
    ['attempt_end_sha256 不是十六进制', (p) => (p['attempt_end_sha256'] = 'zz')],
    ['selftest_sha256 缺', (p) => delete p['selftest_sha256']],
    ['passed_at 不是规范 ISO UTC', (p) => (p['passed_at'] = 'yesterday')],
    ['多余键', (p) => (p['extra'] = 1)],
  ];
  for (const [name, mut] of PASS) {
    it(`pass.json:${name}`, async () => {
      const fs = await sealed();
      rewrite(fs, (r) => mut(r.pass));
      expect(outcomeOf(await loadOf(fs))).toEqual(failedWith('pass_invalid'));
    });
  }
});

describe('loadPass:非规范编码与累计字节上限（外层摘要全部重算自洽）-> pass_invalid', () => {
  /** 把 files.json / seal.json 换成给定文本,并让 pass 的对应摘要同步(其余记录不动)。 */
  function putRaw(fs: DurableFs, name: 'files.json' | 'seal.json', text: string): void {
    const b = Buffer.from(text);
    fs.overwrite(`${SD}/${name}`, b, true);
    const pass = rd(fs, 'pass.json');
    pass[name === 'files.json' ? 'files_sha256' : 'seal_sha256'] = sha256Hex(b);
    fs.overwrite(`${SD}/pass.json`, Buffer.from(canonicalJson(pass)), true);
  }
  const FORMS: Array<[string, (canonical: string, parsed: unknown) => string]> = [
    ['尾部换行', (c) => `${c}\n`],
    ['尾部空格', (c) => `${c} `],
    ['缩进排版', (_c, p) => JSON.stringify(p, null, 2)],
    ['键间空格', (c) => c.replace('","', '", "')],
  ];
  for (const name of ['files.json', 'seal.json'] as const) {
    for (const [form, f] of FORMS) {
      it(`${name} 的${form}:摘要同步后仍 pass_invalid;对照:同样的写入路径写规范文本则成功`, async () => {
        const fs = await sealed();
        const canonical = fs.text(`${SD}/${name}`);
        const alt = f(canonical, JSON.parse(canonical));
        expect(alt).not.toBe(canonical); // 确实是另一种写法
        expect(JSON.parse(alt)).toEqual(JSON.parse(canonical)); // 语义相同
        putRaw(fs, name, alt);
        expect(outcomeOf(await loadOf(fs)), form).toEqual(failedWith('pass_invalid'));
        putRaw(fs, name, canonical);
        expect(outcomeOf(await loadOf(fs)), form).toEqual({ ok: true });
      });
    }
  }

  it('manifest 各频道 bytes 累计超过总字节上限（工作树条目声称极大面）-> pass_invalid;未超则成功', async () => {
    const big = await sealed();
    rewrite(big, (r) => ((arr(r.files, 'manifest')[11] as Rec)['bytes'] = 2 ** 37));
    expect(outcomeOf(await loadOf(big))).toEqual(failedWith('pass_invalid'));
    const ok = await sealed();
    rewrite(ok, (r) => ((arr(r.files, 'manifest')[11] as Rec)['bytes'] = 2 ** 35));
    expect(outcomeOf(await loadOf(ok))).toEqual({ ok: true });
  });
  it('累计按全部频道相加:合计恰等于上限通过,多一字节 -> pass_invalid', async () => {
    const probe = await sealed();
    const man = (JSON.parse(probe.text(`${SD}/files.json`)) as { manifest: Rec[] }).manifest;
    const others = man
      .filter((m) => m['channel_id'] !== 'tool_worktree')
      .reduce((a, m) => a + (m['bytes'] as number), 0);
    expect(others).toBeGreaterThan(0); // 可写频道的字节确实计入
    const cap = 64 * 2 ** 30;
    const edge = await sealed();
    rewrite(edge, (r) => ((arr(r.files, 'manifest')[11] as Rec)['bytes'] = cap - others));
    expect(outcomeOf(await loadOf(edge))).toEqual({ ok: true });
    const over = await sealed();
    rewrite(over, (r) => ((arr(r.files, 'manifest')[11] as Rec)['bytes'] = cap - others + 1));
    expect(outcomeOf(await loadOf(over))).toEqual(failedWith('pass_invalid'));
  });
});

describe('loadPass:外层摘要与字节级篡改 -> pass_invalid', () => {
  it('files.json 里一处合法的同长改动(attempt_id)-> pass.files_sha256 不符(只有摘要绑定能抓到它)', async () => {
    const fs = await sealed();
    const t = fs.text(`${SD}/files.json`).replace('attempt-1', 'attempt-2');
    expect(t).toContain('attempt-2');
    fs.overwrite(`${SD}/files.json`, t, true);
    expect(outcomeOf(await loadOf(fs))).toEqual(failedWith('pass_invalid'));
  });
  it('seal.json 里一处合法的同长改动(sealed_at)-> pass.seal_sha256 不符', async () => {
    const fs = await sealed();
    const old = rd(fs, 'seal.json')['sealed_at'] as string;
    const t = fs.text(`${SD}/seal.json`).replace(old, old.replace(/\d{3}Z$/, '999Z'));
    expect(t).not.toBe(fs.text(`${SD}/seal.json`));
    fs.overwrite(`${SD}/seal.json`, t, true);
    expect(outcomeOf(await loadOf(fs))).toEqual(failedWith('pass_invalid'));
  });
  it('seal.surface_manifest_sha256 与 files.manifest 不符(pass 绑定自洽)-> pass_invalid(见上表)', async () => {
    const fs = await sealed();
    const seal = rd(fs, 'seal.json');
    seal['surface_manifest_sha256'] = HEX;
    const sealB = Buffer.from(canonicalJson(seal));
    const pass = rd(fs, 'pass.json');
    pass['seal_sha256'] = sha256Hex(sealB);
    fs.overwrite(`${SD}/seal.json`, sealB, true);
    fs.overwrite(`${SD}/pass.json`, Buffer.from(canonicalJson(pass)), true);
    expect(outcomeOf(await loadOf(fs))).toEqual(failedWith('pass_invalid'));
  });
  it('每份记录:改一个字节 / 加空白 / 加多余键 -> pass_invalid;对照:不动则成功', async () => {
    for (const name of ['files.json', 'seal.json', 'pass.json']) {
      const mk = async (): Promise<DurableFs> => sealed();
      const flip = await mk();
      const b = Buffer.from(flip.bytes(`${SD}/${name}`));
      b[b.length >> 1] = (b[b.length >> 1] as number) ^ 0x20;
      flip.overwrite(`${SD}/${name}`, b, true);
      expect(outcomeOf(await loadOf(flip)), `${name} 翻转一字节`).toEqual(
        failedWith('pass_invalid'),
      );
      const ws = await mk();
      ws.overwrite(`${SD}/${name}`, `${ws.text(`${SD}/${name}`)}\n`, true);
      expect(outcomeOf(await loadOf(ws)), `${name} 尾部空白`).toEqual(failedWith('pass_invalid'));
      const pretty = await mk();
      pretty.overwrite(`${SD}/${name}`, JSON.stringify(rd(pretty, name), null, 1), true);
      expect(outcomeOf(await loadOf(pretty)), `${name} 非规范排版`).toEqual(
        failedWith('pass_invalid'),
      );
    }
    expect(outcomeOf(await loadOf(await sealed()))).toEqual({ ok: true });
  });
  it('两份封存的记录交叉替换 -> pass_invalid', async () => {
    const fs = makeWorld();
    passedOf((await seal(fs, {}, 'local', 1)).r);
    passedOf((await seal(fs, {}, 'local', 2)).r);
    const d1 = sealDirOf(1);
    const d2 = sealDirOf(2);
    expect(outcomeOf(await loadOf(fs, 1))).toEqual({ ok: true });
    expect(outcomeOf(await loadOf(fs, 2))).toEqual({ ok: true });
    for (const name of ['files.json', 'seal.json', 'pass.json']) {
      const x = makeWorld();
      passedOf((await seal(x, {}, 'local', 1)).r);
      passedOf((await seal(x, {}, 'local', 2)).r);
      x.overwrite(`${d2}/${name}`, x.bytes(`${d1}/${name}`), true);
      expect(outcomeOf(await loadOf(x, 2)), name).toEqual(failedWith('pass_invalid'));
    }
  });
  it('记录文件不是普通文件(目录 / 链接)或超过上限 -> pass_invalid', async () => {
    const dirAsPass = await sealed();
    dirAsPass.remove(`${SD}/seal.json`);
    dirAsPass.mkdirp(`${SD}/seal.json`);
    expect(outcomeOf(await loadOf(dirAsPass))).toEqual(failedWith('pass_invalid'));
    const link = await sealed();
    link.remove(`${SD}/files.json`);
    link.symlink(`${SD}/files.json`, '/etc/hostname');
    expect(outcomeOf(await loadOf(link))).toEqual(failedWith('pass_invalid'));
    const big = await sealed();
    big.append(`${SD}/pass.json`, Buffer.alloc(70 * 1024, 0x20));
    let opened = 0;
    big.hook = (e): void => {
      if (e.phase === 'before' && e.op === 'open:read' && e.path === `${SD}/pass.json`) opened++;
    };
    expect(outcomeOf(await loadOf(big))).toEqual(failedWith('pass_invalid'));
    expect(opened).toBe(0); // 超过上限的记录按大小就拒,不打开
    const ok = await sealed();
    ok.hook = (e): void => {
      if (e.phase === 'before' && e.op === 'open:read' && e.path === `${SD}/pass.json`) opened++;
    };
    expect(outcomeOf(await loadOf(ok))).toEqual({ ok: true });
    expect(opened).toBe(1); // 对照:正常大小确实会打开
  });
});

describe('loadPass:缺失与不安全的区分', () => {
  it('封存目录不存在 / 存在但没有 pass.json / 只有 tmp -> pass_missing', async () => {
    const none = makeWorld();
    expect(outcomeOf(await loadOf(none))).toEqual(failedWith('pass_missing'));
    const empty = makeWorld();
    empty.mkdirp(SD, 0o700);
    expect(outcomeOf(await loadOf(empty))).toEqual(failedWith('pass_missing'));
    const onlyTmp = await sealed();
    onlyTmp.renameNow(`${SD}/pass.json`, `${SD}/tmp-${sealIdOf(1)}`);
    expect(outcomeOf(await loadOf(onlyTmp))).toEqual(failedWith('pass_missing'));
  });
  it('有 pass.json 但缺 seal.json / files.json -> pass_invalid(不是 pass_missing)', async () => {
    for (const name of ['seal.json', 'files.json']) {
      const fs = await sealed();
      fs.remove(`${SD}/${name}`);
      expect(outcomeOf(await loadOf(fs)), name).toEqual(failedWith('pass_invalid'));
    }
  });
  it('tmp 残留被忽略', async () => {
    const fs = await sealed();
    fs.writeFile(`${SD}/tmp-${sealIdOf(7)}`, 'garbage');
    fs.writeFile(`${SD}/tmp-void-${sealIdOf(8)}`, 'garbage');
    expect(outcomeOf(await loadOf(fs))).toEqual({ ok: true });
  });
  it('封存目录存在但不安全(权限 / 不是目录 / 链接)-> control_unsafe', async () => {
    const mode = await sealed();
    mode.setMode(SD, 0o755);
    expect(outcomeOf(await loadOf(mode))).toEqual(failedWith('control_unsafe'));
    const file = makeWorld();
    file.writeFile(SD, 'x');
    expect(outcomeOf(await loadOf(file))).toEqual(failedWith('control_unsafe'));
    const link = makeWorld();
    link.symlink(SD, '/elsewhere');
    expect(outcomeOf(await loadOf(link))).toEqual(failedWith('control_unsafe'));
  });
  it('控制目录不安全 / id 形状非法 -> control_unsafe', async () => {
    const fs = await sealed();
    fs.setMode('/ctrl', 0o755);
    expect(outcomeOf(await loadOf(fs))).toEqual(failedWith('control_unsafe'));
    const ok = await sealed();
    expect(outcomeOf(await loadOf(ok, 1, 'Run A'))).toEqual(failedWith('control_unsafe'));
    const badSeal = await settled(
      loadPass({
        fs: ok,
        guard: guardOf(ok),
        uid: ok.uid,
        control_root: '/ctrl',
        run_id: 'run-a1',
        seal_id: 'XYZ',
      }),
    );
    expect(outcomeOf(badSeal)).toEqual(failedWith('control_unsafe'));
  });
  it('重启(断电)后装载成功,嵌套文件与文件根都能打开;句柄与实例已冻结、不带路径', async () => {
    const fs = await sealed();
    const loaded = await loadOf(fs.crash());
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const run = loaded.value;
    expect(Object.isFrozen(run) && Object.isFrozen(Object.getPrototypeOf(run))).toBe(true);
    expect(Object.keys(run).sort()).toEqual(['pass_sha256', 'run_id', 'seal_id']);
    expect(JSON.stringify(run)).not.toMatch(/ctrl|snapshot|\//);
    const nested = await settled(openSealed(run, 'data_dir', 'sub/b.txt'));
    expect(nested.ok ? Buffer.from(nested.value).toString() : nested).toBe('beta nested data\n');
    const root = await settled(openSealed(run, 'proc_stdout', 'stdout.txt'));
    expect(root.ok ? Buffer.from(root.value).toString() : root).toBe('zeta stdout\n');
    expect(caught(() => ((run as unknown as Rec)['run_id'] = 'x'))).toBeInstanceOf(TypeError);
    expect(caught(() => Object.setPrototypeOf(run, null))).toBeInstanceOf(TypeError);
    expect(listSealedFiles(run).length).toBe(9);
  });
});

describe('openSealed:只认本模块签发的句柄', () => {
  it('伪造的句柄(原型冒充 / 普通对象 / 假令牌构造)-> pass_missing', async () => {
    const fs = await sealed();
    const loaded = await loadOf(fs);
    const real = loaded.ok ? loaded.value : null;
    expect(real).not.toBeNull();
    const fakes: unknown[] = [
      Object.create(SealedRun.prototype),
      { run_id: 'run-a1', seal_id: sealIdOf(1), pass_sha256: real?.pass_sha256 },
      Object.assign(Object.create(SealedRun.prototype), real),
      null,
      undefined,
      'run',
    ];
    for (const f of fakes) {
      const r = await settled(openSealed(f as SealedRun, 'data_dir', 'a.txt'));
      expect(outcomeOf(r), String(f)).toEqual(failedWith('pass_missing'));
      expect(failShape(caught(() => listSealedFiles(f as SealedRun))).reason).toBe('pass_missing');
    }
    expect(failShape(caught(() => new SealedRun({}, 'a', 'b', 'c', {} as never))).reason).toBe(
      'pass_missing',
    );
    // 对照:真句柄可用
    const ok = await settled(openSealed(real as SealedRun, 'data_dir', 'a.txt'));
    expect(ok.ok).toBe(true);
  });
});

describe('openSealed:取字节', () => {
  const open = async (fs: DurableFs, ch: string, rel: string) => {
    const l = await loadOf(fs);
    expect(l.ok).toBe(true);
    return settled(openSealed((l.ok ? l.value : null) as SealedRun, ch, rel));
  };
  const A = `${SD}/snapshot/data_dir/data/a.txt`;

  it('清单里没有 / 是目录 / 只读面 / 未知频道 -> not_sealed;对照:有的文件能取', async () => {
    const fs = await sealed();
    for (const [ch, rel] of [
      ['data_dir', ''],
      ['data_dir', 'sub'],
      ['data_dir', 'nope.txt'],
      ['data_dir', '../a.txt'],
      ['tool_worktree', 'src/x.ts'],
      ['nope', 'a.txt'],
      ['proc_stdout', 'wrong.txt'],
    ] as const) {
      expect(outcomeOf(await open(fs, ch, rel)), `${ch}/${rel}`).toEqual(failedWith('not_sealed'));
    }
    const ok = await open(fs, 'data_dir', 'a.txt');
    expect(ok.ok ? Buffer.from(ok.value).toString() : ok).toBe('alpha data\n');
  });
  it('非字符串入参 -> not_sealed,文件系统零访问;对照:合法入参会读文件', async () => {
    const fs = await sealed();
    const l = await loadOf(fs);
    expect(l.ok).toBe(true);
    const run = (l.ok ? l.value : null) as SealedRun;
    let touched = 0;
    fs.hook = (e) => {
      if (e.phase === 'before') touched++;
    };
    const bad = { toString: () => 'a.txt' } as unknown as string;
    const r1 = await settled(openSealed(run, 'data_dir', bad));
    const r2 = await settled(openSealed(run, bad, 'a.txt'));
    expect(outcomeOf(r1)).toEqual(failedWith('not_sealed'));
    expect(outcomeOf(r2)).toEqual(failedWith('not_sealed'));
    expect(touched).toBe(0);
    const ok = await settled(openSealed(run, 'data_dir', 'a.txt'));
    expect(ok.ok).toBe(true);
    expect(touched).toBeGreaterThan(0);
  });
  it('返回的是副本且不是 Buffer:改它不影响下一次读取', async () => {
    const fs = await sealed();
    const l = await loadOf(fs);
    const run = (l.ok ? l.value : null) as SealedRun;
    const a = await settled(openSealed(run, 'data_dir', 'a.txt'));
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(Buffer.isBuffer(a.value)).toBe(false);
    a.value[0] = 0xff;
    const b = await settled(openSealed(run, 'data_dir', 'a.txt'));
    expect(b.ok ? Buffer.from(b.value).toString() : b).toBe('alpha data\n');
  });
  it('快照文件被替换 / 篡改:同长改写(恢复 mtime)、追加、删除、换成链接 -> pass_invalid', async () => {
    const same = await sealed();
    same.overwrite(A, 'ALPHA data\n', true);
    expect(outcomeOf(await open(same, 'data_dir', 'a.txt'))).toEqual(failedWith('pass_invalid'));
    const app = await sealed();
    app.append(A, 'x');
    expect(outcomeOf(await open(app, 'data_dir', 'a.txt'))).toEqual(failedWith('pass_invalid'));
    const short = await sealed();
    short.overwrite(A, 'alpha', true);
    expect(outcomeOf(await open(short, 'data_dir', 'a.txt'))).toEqual(failedWith('pass_invalid'));
    const gone = await sealed();
    gone.remove(A);
    expect(outcomeOf(await open(gone, 'data_dir', 'a.txt'))).toEqual(failedWith('pass_invalid'));
    const link = await sealed();
    link.remove(A);
    link.symlink(A, '/w/data/a.txt');
    expect(outcomeOf(await open(link, 'data_dir', 'a.txt'))).toEqual(failedWith('pass_invalid'));
  });
  it('路径上任一目录被换成链接 -> pass_invalid(快照子目录 / 根目录 / 包装目录)', async () => {
    for (const dir of [
      `${SD}/snapshot/data_dir/data/sub`,
      `${SD}/snapshot/data_dir/data`,
      `${SD}/snapshot/data_dir`,
      `${SD}/snapshot`,
    ]) {
      const fs = await sealed();
      fs.renameNow(dir, `${dir}.real`);
      fs.symlink(dir, `${dir}.real`);
      expect(outcomeOf(await open(fs, 'data_dir', 'sub/b.txt')), dir).toEqual(
        failedWith('pass_invalid'),
      );
    }
  });
  it('任一级目录报告为链接、读到的字节却相同 -> 仍 pass_invalid(逐级目录检查本身在起作用);对照:不改报告则成功', async () => {
    const fs = await sealed();
    let linkDir = '';
    const real = fs.lstat.bind(fs);
    fs.lstat = async (p) => {
      const st = await real(p);
      return p === linkDir ? { ...st, kind: 'symlink' } : st;
    };
    const l = await loadOf(fs);
    expect(l.ok).toBe(true);
    const run = (l.ok ? l.value : null) as SealedRun;
    const get = async (): Promise<unknown> =>
      outcomeOf(await settled(openSealed(run, 'data_dir', 'sub/b.txt')));
    expect(await get()).toEqual({ ok: true });
    for (const dir of [
      SD,
      `${SD}/snapshot`,
      `${SD}/snapshot/data_dir`,
      `${SD}/snapshot/data_dir/data`,
      `${SD}/snapshot/data_dir/data/sub`,
    ]) {
      linkDir = dir;
      expect(await get(), dir).toEqual(failedWith('pass_invalid'));
    }
  });
  it('同字节的另一个 inode 视为合格(复核的是本次打开的对象)', async () => {
    const fs = await sealed();
    fs.replace(A, 'alpha data\n', 0o400);
    const r = await open(fs, 'data_dir', 'a.txt');
    expect(r.ok ? Buffer.from(r.value).toString() : r).toBe('alpha data\n');
  });
  it('PASS 之后改活跃源 / 写 void.json:仍返回封存时的字节', async () => {
    const fs = await sealed();
    const before = hexMap(liveFiles(fs, rootsOf('local')));
    fs.overwrite('/w/data/a.txt', 'changed!!!!\n');
    fs.append('/w/logs/l.txt', ' tail');
    fs.remove('/w/store/c.txt');
    fs.writeFile(`${SD}/void.json`, '{"anything":1}');
    const l = await loadOf(fs);
    const all = l.ok ? await openAll(l.value) : l;
    expect(all.ok ? hexMap(all.value) : {}).toEqual(before);
  });
  it('读取期间字节被改(恢复 mtime)或文件变长 -> pass_invalid,不返回被改的字节', async () => {
    for (const how of ['same_len', 'grow'] as const) {
      const fs = await sealed();
      const l = await loadOf(fs);
      let done = false;
      fs.hook = (e): void => {
        if (done || e.op !== 'read' || e.path !== A) return;
        done = true;
        if (how === 'same_len') fs.overwrite(A, 'ALPHA data\n', true);
        else fs.append(A, 'more');
      };
      const r = await settled(
        openSealed((l.ok ? l.value : null) as SealedRun, 'data_dir', 'a.txt'),
      );
      expect(done, how).toBe(true);
      expect(outcomeOf(r), how).toEqual(failedWith('pass_invalid'));
    }
  });
});
