/**
 * C1b 真 dist 子进程快照(v1 E7;owner 2026-11-17「合并前补齐」c 项;替代证据不收):
 * 相位 0 下,**构建产物**起的真 hook / worker 子进程,输出(退出码 / stdout / stderr)与落盘字节与改动前基线逐字节一致。
 *
 *  - 基线 = main 167c496 的源码(`git archive`)在沙箱里用 vite 真构建出的 dist;当前 = 本检出真构建出的 dist。基线对象取不到 / 构建失败 = 测试红(不跳过)。
 *  - 相位 0 注入(V1a 提相位 PR 起):本检出的相位常量已为 1,本文件钉的是「相位 0 下」的不变量,所以「当前」改为把本检出的构建输入
 *    (`cli.ts`、`src/`、`adapters/`、`package.json`、`vite.config.ts`、`tsconfig*.json`)拷进沙箱、只把 `src/contracts/rsi.ts` 的相位常量行改成 0(恰一处,否则红)再真构建;
 *    除这一个字面量外源码逐字节同本检出。相位 1 的行为由各消费方的单测与条款探针覆盖,不在本文件。
 *  - 版本号对齐:L0 的 cursor 指纹按设计含完整 `KIT_VERSION`(R20-6.9 / D9-A),提版后 cursor.json / snapshot.json 必然与基线不同。构建基线前把基线源码里的版本号(meta.ts 与 package.json 各恰一处)
 *    换成当前版本,其余源码一字不动;于是「版本号」是唯一被排除的差异,别的任何字节差异仍使测试变红(不做事后规范化)。
 *  - W4 追加键对齐(W0-51):基线 167c496 在任何相位都写信号 / 计数行的五个追加键,现在相位 < V1a 不写。同样在构建前把基线的三处产出条件各改一处关掉(锚点恰一次,否则红);
 *    这是除版本号外唯一批准的差异,相位 0 的「不写」由 `test/signals/w4-phase-gate.test.ts` 钉住。
 *  - 同一个世界、同一个绝对路径:每次运行前把整棵世界树(假 HOME / 仓库 / 状态)按快照字节还原;两份 dist 都先放进同一个绝对路径的槽位再运行(路径不会进入产物差异)。
 *  - 确定性:子进程用 `node --import` 预加载固定 `Date` 与确定性随机源(两边注入同样的东西;不靠事后规范化)。
 *  - 防空对空:基线自己连跑两次必须逐字节相同(对照);worker 必须真的写出了 state / log;换一个时钟再跑必须能被比较器报出差异(负向)。
 *  - 入口:hook 的 worker 形状 `__rsi --background`(改动点:hook-entry 装配注入)两次(第二次被节流)与 `rsi hint`。
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { extractPhaseSentinels } from '../../../scripts/lib/phase-gate.mjs';
import { KIT_VERSION } from '../../../src/contracts/meta.js';
import { exists, lstat, readBytes, readDir, readText } from '../../../src/io/read-fs.js';
import { chmod, mkdirp, remove, writeFile } from '../../../src/io/safe-fs.js';
import { REPO_ROOT, makeTempDir, wideCtx } from '../../helpers/tmp.js';
import { controlBlock } from '../../signals/w4-helpers.js';
import { type TickFx, makeTickFx } from '../b5a-fixture.js';
import { claudeLine, jl, put as putSession, uuid } from '../l0-fixture.js';
import { NOW, mkProject } from '../ro-fixture.js';

/** 改动前基线:origin/main 上 C1b 的父提交 */
const BASE_SHA = '167c496b5cfe0a27bb53a6cef4a41339ad46931a';
const T = Date.parse(NOW);
const SAFE_PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`;
const VITE_BIN = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

const PRELOAD = String.raw`
import { createRequire, syncBuiltinESMExports } from 'node:module';
const require = createRequire(import.meta.url);
const FIXED = Number(process.env.E7_NOW_MS);
const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(FIXED); else super(...a); }
  static now() { return FIXED; }
}
globalThis.Date = FixedDate;
const crypto = require('node:crypto');
let ctr = 0;
const fill = (n) => {
  const out = Buffer.alloc(n);
  let off = 0;
  while (off < n) {
    const h = crypto.createHash('sha256').update('e7:' + String(ctr++)).digest();
    const k = Math.min(h.length, n - off);
    h.copy(out, off, 0, k);
    off += k;
  }
  return out;
};
crypto.randomBytes = (n, cb) => {
  const b = fill(n);
  if (typeof cb === 'function') { process.nextTick(cb, null, b); return undefined; }
  return b;
};
crypto.randomUUID = () => {
  const b = fill(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
};
crypto.randomFillSync = (buf) => {
  const b = fill(buf.byteLength);
  Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).set(b);
  return buf;
};
syncBuiltinESMExports();
`;

const sh = (cmd: string, args: string[], cwd: string, timeout = 600_000): void => {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    env: { PATH: SAFE_PATH, HOME: sandbox, KIT_TMP: sandbox },
  });
  expect(r.status, `${cmd} ${args.join(' ')}\n${r.stdout}\n${r.stderr}`).toBe(0);
};

/** 基线(167c496)的版本号 */
const BASE_VERSION = '0.3.4';

/** 相位常量行(顶层 `export const RSI_AUTO_PHASE = <n>;`);当前构建输入里必须恰好一处 */
const PHASE_LINE = /^export const RSI_AUTO_PHASE = (?:0|[1-9][0-9]*);$/gm;
/** 把沙箱里的当前源码注入相位 0:相位常量行恰一处,改成 0(其余字节不动) */
async function injectPhase0(abs: string): Promise<void> {
  const text = await readText(abs);
  expect(text.match(PHASE_LINE)?.length ?? 0, `${abs} 里的相位常量行恰一处`).toBe(1);
  await writeFile(
    wideCtx(sandbox),
    abs,
    text.replace(PHASE_LINE, 'export const RSI_AUTO_PHASE = 0;'),
  );
}
/** 当前检出的构建输入(vite.config.ts 的入口 + src 的仓库内 import 目标 + 配置) */
const CUR_INPUTS = [
  'cli.ts',
  'src',
  'adapters',
  'package.json',
  'vite.config.ts',
  'tsconfig.json',
  'tsconfig.build.json',
] as const;

/** 把基线源码里某文件的版本号声明换成当前版本;声明必须恰好出现一次(否则红,不静默跳过) */
async function alignVersion(abs: string, decl: (v: string) => string): Promise<void> {
  const parts = (await readText(abs)).split(decl(BASE_VERSION));
  expect(parts.length, `${abs} 里的基线版本号声明恰一处`).toBe(2);
  await writeFile(wideCtx(sandbox), abs, parts.join(decl(KIT_VERSION)));
}

/** W0-51 批准的差异:基线管线里 W4 追加键的三处产出条件 */
const W4_KEY_CONDS = [
  '...(c.toolErrorClass !== undefined',
  '...(c.retryChainLen !== undefined',
  '...(inj !== undefined',
] as const;
async function dropW4Keys(abs: string): Promise<void> {
  let text = await readText(abs);
  for (const cond of W4_KEY_CONDS) {
    const parts = text.split(cond);
    expect(parts.length, `${abs} 里的「${cond}」恰一处`).toBe(2);
    text = parts.join(cond.replace('...(', '...(false && '));
  }
  await writeFile(wideCtx(sandbox), abs, text);
}

interface Tree {
  desc: Record<string, string>;
  bytes: Map<string, Uint8Array>;
}

async function walk(
  root: string,
  rel = '',
  out: Tree = { desc: {}, bytes: new Map() },
): Promise<Tree> {
  let entries;
  try {
    entries = await readDir(path.join(root, rel));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return out;
    throw e;
  }
  for (const e of entries) {
    const r = rel === '' ? e.name : `${rel}/${e.name}`;
    const abs = path.join(root, r);
    const st = await lstat(abs);
    const mode = (st.mode & 0o777).toString(8);
    if (e.isSymbolicLink) throw new Error(`E7 世界里不应出现符号链接(快照不记录链接目标):${r}`);
    else if (e.isDirectory) {
      out.desc[r] = `d ${mode}`;
      await walk(root, r, out);
    } else {
      const b = await readBytes(abs);
      out.bytes.set(r, b);
      out.desc[r] = `f ${mode} ${b.byteLength} ${createHash('sha256').update(b).digest('hex')}`;
    }
  }
  return out;
}

/** 把世界树还原成快照:多出的删掉,缺的 / 不同的按字节重写(目录本身与未变化的文件保持原样,所以仓库 / 项目的 dev:ino 不变) */
async function restore(f: TickFx, snap: Tree): Promise<void> {
  const now = await walk(f.dir);
  for (const rel of Object.keys(now.desc).sort()) {
    if (!(rel in snap.desc)) await remove(f.fx, path.join(f.dir, rel));
  }
  for (const rel of Object.keys(snap.desc).sort()) {
    const want = snap.desc[rel] as string;
    const abs = path.join(f.dir, rel);
    if (want.startsWith('d ')) {
      const mode = Number.parseInt(want.slice(2), 8);
      if (now.desc[rel] === undefined || !(now.desc[rel] as string).startsWith('d ')) {
        await remove(f.fx, abs);
        await mkdirp(f.fx, abs, mode);
      }
      if (now.desc[rel] !== want) await chmod(f.fx, abs, mode);
    } else if (want.startsWith('f ')) {
      if (now.desc[rel] !== want) {
        const mode = Number.parseInt(want.split(' ')[1] as string, 8);
        await remove(f.fx, abs);
        await writeFile(f.fx, abs, snap.bytes.get(rel) as Uint8Array, { mode });
        await chmod(f.fx, abs, mode);
      }
    }
  }
  expect(diffOf((await walk(f.dir)).desc, snap.desc), '世界已还原到初始快照').toEqual([]);
}

const diffOf = (a: Record<string, string>, b: Record<string, string>): string[] =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => a[k] !== b[k])
    .sort()
    .map((k) => `${k}: ${a[k] ?? '(absent)'}  |  ${b[k] ?? '(absent)'}`);

interface Ran {
  args: string[];
  status: number | null;
  out: string;
  err: string;
}
interface Outcome {
  runs: Ran[];
  files: Record<string, string>;
  bytes: Map<string, Uint8Array>;
}

const COMMANDS: string[][] = [
  ['__rsi', '--background'],
  ['rsi', 'hint', '--agent', 'claude'],
  ['__rsi', '--background'],
];

let sandbox = '';
let preload = '';
let slot = '';
let basePkg = '';
let curPkg = '';
let fx: TickFx;
let init: Tree;
let baseA: Outcome;
let baseB: Outcome;
let cur: Outcome;
let otherClock: Outcome;

async function runWorld(pkgRoot: string, nowMs: number): Promise<Outcome> {
  await restore(fx, init);
  // 两份 dist 都放进同一个绝对路径的槽位再运行
  sh('rm', ['-rf', slot], sandbox);
  sh('mkdir', ['-p', slot], sandbox);
  sh('cp', ['-R', `${pkgRoot}/.`, slot], sandbox);
  const runs: Ran[] = [];
  for (const args of COMMANDS) {
    const r = spawnSync(
      process.execPath,
      ['--import', preload, path.join(slot, 'dist', 'cli.js'), ...args],
      {
        cwd: fx.repo,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          PATH: SAFE_PATH,
          HOME: fx.home,
          KIT_REAL_HOME_OVERRIDE: fx.home,
          KIT_TMP: fx.env.KIT_TMP,
          E7_NOW_MS: String(nowMs),
        },
      },
    );
    runs.push({ args, status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' });
  }
  const end = await walk(fx.dir);
  return { runs, files: end.desc, bytes: end.bytes };
}

beforeAll(async () => {
  const made = await makeTempDir('c1b-e7-');
  sandbox = made.dir;
  const sctx = wideCtx(sandbox);
  preload = path.join(sandbox, 'e7-preload.mjs');
  await writeFile(sctx, preload, PRELOAD);
  slot = path.join(sandbox, 'slot');
  // 基线:main 167c496 的源码 → 真构建
  const baseSrc = path.join(sandbox, 'base-src');
  basePkg = path.join(sandbox, 'base-pkg');
  sh('mkdir', ['-p', baseSrc, basePkg], sandbox);
  const tar = path.join(sandbox, 'base.tar');
  sh('git', ['-C', REPO_ROOT, 'archive', '--format=tar', '-o', tar, BASE_SHA], sandbox);
  sh('tar', ['-x', '-f', tar, '-C', baseSrc], sandbox);
  await alignVersion(
    path.join(baseSrc, 'src', 'contracts', 'meta.ts'),
    (v) => `export const KIT_VERSION = '${v}';`,
  );
  await alignVersion(path.join(baseSrc, 'package.json'), (v) => `"version": "${v}",`);
  await dropW4Keys(path.join(baseSrc, 'src', 'signals', 'pipeline.ts'));
  sh(
    'ln',
    ['-s', path.join(REPO_ROOT, 'node_modules'), path.join(baseSrc, 'node_modules')],
    sandbox,
  );
  sh('cp', [path.join(baseSrc, 'package.json'), path.join(basePkg, 'package.json')], sandbox);
  sh('node', [VITE_BIN, 'build', '--outDir', path.join(basePkg, 'dist'), '--emptyOutDir'], baseSrc);
  // 当前:本检出的源码(只把相位常量注入为 0)→ 真构建
  const curSrc = path.join(sandbox, 'cur-src');
  curPkg = path.join(sandbox, 'cur-pkg');
  sh('mkdir', ['-p', curSrc, curPkg], sandbox);
  for (const rel of CUR_INPUTS) sh('cp', ['-R', path.join(REPO_ROOT, rel), curSrc], sandbox);
  await injectPhase0(path.join(curSrc, 'src', 'contracts', 'rsi.ts'));
  sh(
    'ln',
    ['-s', path.join(REPO_ROOT, 'node_modules'), path.join(curSrc, 'node_modules')],
    sandbox,
  );
  sh('cp', [path.join(REPO_ROOT, 'package.json'), path.join(curPkg, 'package.json')], sandbox);
  sh('node', [VITE_BIN, 'build', '--outDir', path.join(curPkg, 'dist'), '--emptyOutDir'], curSrc);
  // 注入生效:当前产物里恰一个相位哨兵且为 0(与发版闸同一提取函数)
  const curDist = await walk(curPkg);
  const packFiles = [...curDist.bytes].map(([rel, bytes]) => ({ path: rel, bytes }));
  expect(extractPhaseSentinels(packFiles), '当前产物已注入相位 0').toEqual(['0']);
  expect(await exists(path.join(basePkg, 'dist', 'cli.js'))).toBe(true);
  expect(await exists(path.join(curPkg, 'dist', 'cli.js'))).toBe(true);

  fx = await makeTickFx('c1b-e7-world-', { confirmed: true });
  // W0-51:再加一个会触发全部五个 W4 追加键的会话(注入标记块 + 有工具名、有失败文本的失败结果);没有它,基线的三处对齐少一处也看不出来
  const p3 = await mkProject(fx, 'proj3');
  const at = (s: number): string => `2026-10-03T00:00:0${s}.000Z`;
  await putSession(
    fx,
    'claude',
    `p/${uuid(3)}.jsonl`,
    jl(
      claudeLine(p3.path, {
        timestamp: at(0),
        isMeta: true,
        message: { role: 'user', content: controlBlock() },
      }),
      claudeLine(p3.path, {
        type: 'assistant',
        timestamp: at(1),
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'x' } }],
        },
      }),
      claudeLine(p3.path, {
        timestamp: at(2),
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'u1', is_error: true, content: 'timeout' }],
        },
      }),
    ),
  );
  init = await walk(fx.dir);
  baseA = await runWorld(basePkg, T);
  baseB = await runWorld(basePkg, T);
  cur = await runWorld(curPkg, T);
  otherClock = await runWorld(basePkg, T + 3_600_000);
}, 1_500_000);

const jsonl = (o: Outcome, re: RegExp): Record<string, unknown>[] =>
  [...o.bytes.entries()]
    .filter(([rel]) => re.test(rel))
    .flatMap(([, b]) => Buffer.from(b).toString('utf8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe('E7:相位 0 下真 dist 子进程与基线逐字节一致', () => {
  it('前提(防空对空):基线的 worker 真的跑了——退出码 0、无输出、state / log 落盘且与初始不同', () => {
    const w = baseA.runs[0] as Ran;
    expect([w.status, w.out, w.err]).toEqual([0, '', '']);
    const rsiRel = path.relative(fx.dir, fx.rsiDir);
    const logKey = `${rsiRel}/log.jsonl`;
    const stateKey = `${rsiRel}/state.json`;
    expect(baseA.files[logKey], '基线 worker 写出了日志').toBeDefined();
    expect(baseA.files[stateKey], '基线 worker 写出了 state').toBeDefined();
    expect(baseA.files[stateKey]).not.toBe(init.desc[stateKey]);
    expect(Number((baseA.files[logKey] as string).split(' ')[2]), '日志非空').toBeGreaterThan(0);
    expect(diffOf(init.desc, baseA.files).length, '世界确实被改动').toBeGreaterThan(0);
  });

  it('前提(W0-51):两侧的扫描都真的完成(扫描失败时退出码仍是 0),并落了工具失败信号与含标记会话的计数行', () => {
    for (const o of [baseA, cur]) {
      const raw = [...o.bytes].find(([rel]) => rel.endsWith('/rsi/state.json'))?.[1];
      expect(raw).toBeDefined();
      const state = JSON.parse(Buffer.from(raw as Uint8Array).toString('utf8')) as {
        attempt: unknown;
      };
      expect(state.attempt).toBeNull();
      expect(jsonl(o, /\/rsi\/log\.jsonl$/).some((l) => l['action'] === 'completed')).toBe(true);
      const sigs = jsonl(o, /\/signals\/claude\/\d{6}\.jsonl$/);
      expect(sigs.filter((s) => s['event_kind'] === 'tool_result_failed')).toHaveLength(1);
      expect(jsonl(o, /\/sessions\/claude\/\d{6}\.jsonl$/)).toHaveLength(3);
    }
  });

  it('对照:基线连跑两次逐字节相同(预加载的固定时钟与确定性随机源让运行可重复;不成立则本测试无从比较)', () => {
    expect(baseB.runs).toEqual(baseA.runs);
    expect(diffOf(baseA.files, baseB.files)).toEqual([]);
  });

  it('当前 dist 与基线 dist:三次调用的退出码 / stdout / stderr 与整棵世界的落盘字节(文件名、权限、大小、sha256)逐字节一致', () => {
    expect(cur.runs).toEqual(baseA.runs);
    expect(diffOf(baseA.files, cur.files)).toEqual([]);
  });

  it('负向:比较器能报出差异——换一个时钟再跑,落盘字节不同', () => {
    expect(diffOf(baseA.files, otherClock.files).length).toBeGreaterThan(0);
  });
});
