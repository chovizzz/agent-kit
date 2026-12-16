import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadWordSources } from '../../src/leakscan/words.js';
import { settled } from '../helpers/settled.js';
import {
  baseFs,
  ENDPOINT,
  HOST,
  loadOpts,
  LeakMemFs,
  MARKER,
  runWhole,
  SAMPLE_A,
  SAMPLE_B,
  SAMPLES_PATH,
  SCHEME,
  PROBE,
  synth,
} from './env.js';

const buf = (s: string): Buffer => Buffer.from(s, 'utf8');
const ruleOf = (hits: string[]): string[] => [
  ...new Set(hits.map((h) => h.split('@')[0] as string)),
];

/** 失败结局的封闭形状。 */
async function failure(fs: LeakMemFs, o: Parameters<typeof loadOpts>[1] = {}): Promise<unknown> {
  const r = await settled(loadWordSources(loadOpts(fs, o)));
  if (r.ok) return { ok: true };
  return { code: r.code, detail: r.detail, message: r.message };
}
const failed = (reason: string): unknown => ({
  code: 'E_LEAK_SCAN_FAILED',
  detail: { reason },
  message: 'E_LEAK_SCAN_FAILED',
});

describe('词源载入:四类都必须有', () => {
  it('样本 + key + 域名 + origin(含缺省端口省略写法)+ 标记都进词表并能命中', async () => {
    const fs = baseFs();
    const r = await settled(loadWordSources(loadOpts(fs, { markers: [MARKER] })));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = r.value;
    // 样本两词(空行跳过、首尾空白去掉)+ key + host + 两种 origin + 标记
    expect(v.counters().words).toBe(7);
    const hit = (s: string): string[] => ruleOf(runWhole(v, buf(`..${s}..`)));
    expect(hit(SAMPLE_A)).toContain('word:sample:raw');
    expect(hit(SAMPLE_B)).toContain('word:sample:raw');
    expect(hit(PROBE)).toContain('word:secret:raw');
    expect(hit(HOST)).toContain('word:endpoint_host:raw');
    expect(hit(`${SCHEME}${HOST}`)).toContain('word:endpoint_origin:raw');
    expect(hit(`${SCHEME}${HOST}:443`)).toContain('word:endpoint_origin:raw');
    expect(hit(MARKER)).toContain('word:synthetic_marker:raw');
    expect(runWhole(v, buf('nothing relevant here'))).toEqual([]);
  });

  it('词对象不可序列化:JSON / inspect / String 只给占位,不含任何词', async () => {
    const r = await settled(loadWordSources(loadOpts(baseFs())));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const dump = [
      JSON.stringify(r.value),
      inspect(r.value, { showHidden: true, depth: 9 }),
      String(r.value),
      JSON.stringify({ v: r.value }),
    ].join('|');
    for (const w of [PROBE, SAMPLE_A, SAMPLE_B, HOST]) expect(dump).not.toContain(w);
    expect(dump).toContain('[LeakVocabulary]');
  });

  it('dispose 后再用即抛', async () => {
    const r = await settled(loadWordSources(loadOpts(baseFs())));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    r.value.dispose();
    const e = (() => {
      try {
        r.value.matcher();
        return undefined;
      } catch (x) {
        return x as { code?: string; detail?: unknown };
      }
    })();
    expect(e?.code).toBe('E_LEAK_SCAN_FAILED');
    expect(e?.detail).toEqual({ reason: 'internal' });
  });
});

describe('样本文件:fail-closed 的每条属性各有一个负例', () => {
  const unsafe = failed('words_unsafe');
  it('正例对照:基线夹具可载入', async () => {
    expect(await failure(baseFs())).toEqual({ ok: true });
  });
  it('缺失 -> words_missing;是目录 / 是符号链接 -> words_unsafe', async () => {
    const fs = baseFs();
    fs.remove(SAMPLES_PATH);
    expect(await failure(fs)).toEqual(failed('words_missing'));
    fs.mkdirp(SAMPLES_PATH);
    expect(await failure(fs)).toEqual(unsafe);
    fs.remove(SAMPLES_PATH);
    fs.symlink(SAMPLES_PATH, '/elsewhere');
    expect(await failure(fs)).toEqual(unsafe);
  });
  it('权限必须恰为 0600:0644 / 0640 / 0660 / 0700 / 0400 都拒', async () => {
    for (const mode of [0o644, 0o640, 0o660, 0o700, 0o400, 0o666]) {
      const fs = baseFs();
      fs.setMode(SAMPLES_PATH, mode);
      expect(await failure(fs), mode.toString(8)).toEqual(unsafe);
    }
  });
  it('属主 != uid / 多个硬链接 -> 拒', async () => {
    const a = baseFs();
    a.setUid(SAMPLES_PATH, 4242);
    expect(await failure(a)).toEqual(unsafe);
    const b = baseFs();
    b.hardlink(SAMPLES_PATH, '/home/u/words/alias.txt');
    expect(await failure(b)).toEqual(unsafe);
  });
  it('任一祖先含 .git(目录或文件)-> 拒;realpath 别名落进 git 树同样拒', async () => {
    for (const dir of ['/home/u/words', '/home/u', '/home', '/']) {
      const fs = baseFs();
      if (dir === '/') fs.mkdirp('/.git');
      else fs.mkdirp(`${dir}/.git`);
      expect(await failure(fs), dir).toEqual(unsafe);
    }
    const fs = baseFs();
    fs.writeFile('/home/.git', 'gitdir: x'); // .git 是文件(worktree)
    expect(await failure(fs)).toEqual(unsafe);
    const a = baseFs();
    a.mkdirp('/repo2/.git');
    a.aliases.set(SAMPLES_PATH, '/repo2/inside/samples.txt');
    expect(await failure(a)).toEqual(unsafe);
  });
  it('fd 上的属性与路径上的不同(打开后被换)-> 拒:属性在打开的 fd 上核', async () => {
    const fs = baseFs();
    fs.hooks.fstat = (p, _n, st) => (p === SAMPLES_PATH ? { ...st, mode: 0o644 } : st);
    expect(await failure(fs)).toEqual(unsafe);
    const g = baseFs();
    g.hooks.fstat = (p, _n, st) => (p === SAMPLES_PATH ? { ...st, ino: '999' } : st);
    expect(await failure(g)).toEqual(unsafe);
  });
  it('读取期间祖先里出现 .git -> 拒:读后再按路径核一遍', async () => {
    const fs = baseFs();
    fs.hooks.beforeRead = (p, call) => {
      if (p === SAMPLES_PATH && call === 0) fs.mkdirp('/home/u/.git');
    };
    expect(await failure(fs)).toEqual(unsafe);
    // 对照:同一夹具不加该钩子可载入
    expect(await failure(baseFs())).toEqual({ ok: true });
  });
  it('读的过程中被等长改写(身份与大小不变,mtime 变)-> 拒:读完后在同一 fd 上复核', async () => {
    const fs = baseFs();
    fs.hooks.beforeRead = (p, call) => {
      if (p === SAMPLES_PATH && call === 0)
        fs.overwrite(
          SAMPLES_PATH,
          `${SAMPLE_A}\n\n  ${SAMPLE_B}  \n`.replace(SAMPLE_B, SAMPLE_B.toUpperCase()),
        );
    };
    expect(await failure(fs)).toEqual(unsafe);
    // 对照:没有改写时同一夹具可载入(上面的正例),且改写的确是等长的
    expect(SAMPLE_B.toUpperCase().length).toBe(SAMPLE_B.length);
  });
  it('读后同一 fd 的安全属性复核:只在第二次 fstat 放宽权限或增加硬链接(身份 / 大小 / mtime 不变)-> 拒', async () => {
    const fs = baseFs();
    fs.hooks.fstat = (p, call, st) =>
      p === SAMPLES_PATH && call === 1 ? { ...st, mode: 0o644 } : st;
    expect(await failure(fs)).toEqual(unsafe);
    const g = baseFs();
    g.hooks.fstat = (p, call, st) => (p === SAMPLES_PATH && call === 1 ? { ...st, nlink: 2 } : st);
    expect(await failure(g)).toEqual(unsafe);
    // 对照:钩子换成不改任何字段的恒等版本,同一夹具可载入(拒绝确实来自被改的属性)
    const h = baseFs();
    h.hooks.fstat = (_p, _call, st) => st;
    expect(await failure(h)).toEqual({ ok: true });
  });
  it('读后 fstat 与末次按路径 lstat 之间被等长改写 -> 拒:末次复核比大小与 mtime,不只比身份', async () => {
    const fs = baseFs();
    fs.hooks.fstat = (p, call, st) => {
      if (p === SAMPLES_PATH && call === 1)
        fs.overwrite(SAMPLES_PATH, `${SAMPLE_A}\n\n  ${SAMPLE_B.toUpperCase()}  \n`);
      return st;
    };
    expect(await failure(fs)).toEqual(unsafe);
  });
  it('可选标记必须是字符串:数组 / 数字等无类型来源 -> words_unsafe;对照:字符串可载入', async () => {
    for (const bad of [[65, 66, 67, 68], 12345, null, { length: 4 }]) {
      const r = await failure(baseFs(), { markers: [bad as unknown as string] });
      expect(r, String(bad)).toEqual(unsafe);
    }
    expect(await failure(baseFs(), { markers: [MARKER] })).toEqual({ ok: true });
  });
  it('非严格 UTF-8 -> 拒;空 / 全空白 -> words_missing', async () => {
    const fs = baseFs();
    fs.writeFile(
      SAMPLES_PATH,
      Buffer.concat([buf(`${SAMPLE_A}\n`), Buffer.from([0xff, 0xfe, 0x41, 0x42, 0x43, 0x44])]),
      0o600,
    );
    expect(await failure(fs)).toEqual(unsafe);
    for (const content of ['', '\n\n', '  \n\t\n']) {
      const g = baseFs();
      g.writeFile(SAMPLES_PATH, content, 0o600);
      expect(await failure(g), JSON.stringify(content)).toEqual(failed('words_missing'));
    }
  });
  it('过短的词(去空白后 < 4 码点)-> 拒,不静默丢;4 个码点(含非 BMP)可以', async () => {
    for (const short of ['abc', ' ab ', '中中中', '\u{1f600}\u{1f601}\u{1f602}']) {
      const fs = baseFs();
      fs.writeFile(SAMPLES_PATH, `${SAMPLE_A}\n${short}\n`, 0o600);
      expect(await failure(fs), short).toEqual(unsafe);
    }
    const ok = baseFs();
    ok.writeFile(SAMPLES_PATH, `\u{1f600}\u{1f601}\u{1f602}\u{1f603}\n`, 0o600);
    expect(await failure(ok)).toEqual({ ok: true });
  });
  it('路径不是绝对规范路径 -> 拒', async () => {
    for (const p of [
      'samples.txt',
      '/home/u/../u/words/samples.txt',
      '/home/u/./words/samples.txt',
    ]) {
      expect(await failure(baseFs(), { samplesPath: p }), p).toEqual(unsafe);
    }
  });
});

describe('key 与端点', () => {
  it('key 空 / 空白 / 取值抛错 / 非字符串 -> words_missing;抛出的异常不传播', async () => {
    const marker = `boom-${synth('thrown')}`;
    for (const keySource of [() => '', () => '  \n', () => 42 as unknown as string]) {
      expect(await failure(baseFs(), { keySource })).toEqual(failed('words_missing'));
    }
    const r = await settled(
      loadWordSources(
        loadOpts(baseFs(), {
          keySource: () => {
            throw new Error(marker);
          },
        }),
      ),
    );
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(marker);
  });
  it('key 过短(< 4 码点)-> words_unsafe', async () => {
    expect(await failure(baseFs(), { keySource: () => 'abc' })).toEqual(failed('words_unsafe'));
  });
  it('端点缺失 / 无法解析 / 含 userinfo -> words_missing', async () => {
    for (const endpoint of [
      undefined,
      null,
      '',
      'not a url',
      'ftp://x.example.invalid',
      `${SCHEME}u:p@h.example.invalid`,
      `${SCHEME}h.example.invalid?x=1`,
    ]) {
      expect(await failure(baseFs(), { endpoint }), String(endpoint)).toEqual(
        failed('words_missing'),
      );
    }
  });
  it('端点域名过短 -> words_unsafe(不静默丢)', async () => {
    expect(await failure(baseFs(), { endpoint: `${SCHEME}a.b/` })).toEqual(failed('words_unsafe'));
  });
  it('合成标记过短 / 格式不良 -> words_unsafe', async () => {
    expect(await failure(baseFs(), { markers: ['abc'] })).toEqual(failed('words_unsafe'));
    expect(await failure(baseFs(), { markers: ['ab\ud800cd'] })).toEqual(failed('words_unsafe'));
  });
  it('端点的 origin 含非缺省端口时只认带端口写法', async () => {
    const r = await settled(
      loadWordSources(loadOpts(baseFs(), { endpoint: `${SCHEME}${HOST}:8443/x` })),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(ruleOf(runWhole(r.value, buf(`${SCHEME}${HOST}:8443`)))).toContain(
      'word:endpoint_origin:raw',
    );
    expect(ruleOf(runWhole(r.value, buf(`${SCHEME}${HOST}:443`)))).not.toContain(
      'word:endpoint_origin:raw',
    );
    expect(ENDPOINT).toContain(HOST);
  });
});

describe('上限:超出即失败,不截断', () => {
  it('样本文件字节 / 词数 / 单词码点 / 编译状态', async () => {
    const lim = (limits: Parameters<typeof loadOpts>[1]) => failure(baseFs(), limits);
    expect(await lim({ limits: { samplesBytes: 10 } })).toEqual(failed('limit'));
    expect(await lim({ limits: { words: 3 } })).toEqual(failed('limit')); // 样本 2 + key + 端点 3 > 3
    expect(await lim({ limits: { wordCodePoints: 8 } })).toEqual(failed('limit'));
    expect(await lim({ limits: { compiledStates: 60 } })).toEqual(failed('limit'));
    // 对照:同样的输入在默认上限下可载入
    expect(await lim({})).toEqual({ ok: true });
  });
  it('上限只能收紧:调用方给的更大值不放宽默认值;非法值 -> internal', async () => {
    const fs = baseFs();
    fs.writeFile(SAMPLES_PATH, 'x'.repeat((1 << 20) + 1), 0o600);
    expect(await failure(fs, { limits: { samplesBytes: 1 << 30 } })).toEqual(failed('limit'));
    expect(await failure(baseFs(), { limits: { words: -1 } })).toEqual(failed('internal'));
    expect(await failure(baseFs(), { limits: { words: 1.5 } })).toEqual(failed('internal'));
  });
});
