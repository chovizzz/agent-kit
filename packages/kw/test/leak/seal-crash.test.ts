import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { listSealedFiles, openSealed, type SealedRun } from '../../src/leakscan/sealed-run.js';
import { settled } from '../helpers/settled.js';
import type { DurableFs } from './durable-fs.js';
import { SAMPLE_A } from './env.js';
import {
  failedWith,
  hexMap,
  liveFiles,
  loadOf,
  makeWorld,
  openAll,
  outcomeOf,
  reasonOf,
  rootsOf,
  seal,
  sealDirOf,
  sealIdOf,
} from './seal-env.js';

const SD = sealDirOf();

type Dry = { n: number; link: number; orig: Record<string, string> };
let dryP: Promise<Dry> | null = null;
/** 一次完整、无故障的封存:变更类操作总数、link 的序号、活跃面原始字节。 */
function dry(): Promise<Dry> {
  dryP ??= (async (): Promise<Dry> => {
    const fs = makeWorld();
    const orig = hexMap(liveFiles(fs, rootsOf('local')));
    const { r } = await seal(fs);
    expect(r.ok && r.value.outcome).toBe('passed');
    const link = fs.trace.find((t) => t.op === 'link')?.n ?? -1;
    return { n: fs.n, link, orig };
  })();
  return dryP;
}

type Loaded = 'missing' | 'ok';
/** 重启 / 此刻装载:要么 pass_missing,要么完整可读(全部文件能打开且与活跃面原始字节一致)。 */
async function state(fs: DurableFs, orig: Record<string, string>, label: string): Promise<Loaded> {
  const l = await loadOf(fs);
  if (!l.ok) {
    expect(outcomeOf(l), label).toEqual(failedWith('pass_missing'));
    return 'missing';
  }
  const all = await openAll(l.value);
  expect(all.ok, label).toBe(true);
  expect(all.ok ? hexMap(all.value) : {}, label).toEqual(orig);
  return 'ok';
}

describe('崩溃模型:每个变更操作前崩溃 ± 撕裂写,重启后只能是 pass_missing 或完整可读', () => {
  for (const tear of [false, true]) {
    for (const part of [0, 1, 2]) {
      it(`崩溃点 k % 3 = ${part},撕裂写 = ${tear}`, async () => {
        const d = await dry();
        for (let k = 1; k <= d.n + 1; k++) {
          if (k % 3 !== part) continue;
          const fs = makeWorld();
          fs.crashAt = k;
          fs.tear = tear;
          const { r } = await seal(fs);
          const label = `k=${k} tear=${tear}`;
          const observed = r.ok && r.value.outcome === 'passed';
          const after = await state(fs.crash(), d.orig, label);
          // 精确预期:link 及其目录同步之前崩溃 -> 缺失;之后 -> 完整可读
          expect(after, label).toBe(k <= d.link + 1 ? 'missing' : 'ok');
          if (observed) expect(after, `${label} 已观察到 passed`).toBe('ok');
          // 崩溃发生在 link 之前,sealRun 一定没有成功
          if (k < d.link) expect(observed, label).toBe(false);
        }
      });
    }
  }

  it('已观察到 passed -> 立即断电重启必须 loadPass 成功且能 openSealed 全部文件', async () => {
    const d = await dry();
    const fs = makeWorld();
    const { r } = await seal(fs);
    expect(r.ok && r.value.outcome).toBe('passed');
    expect(await state(fs.crash(), d.orig, 'observed')).toBe('ok');
  });

  it('对照:link 之前就断电时,哪怕可见状态里有一切,重启后也没有 PASS(持久化模型确实丢东西)', async () => {
    const d = await dry();
    const fs = makeWorld();
    fs.crashAt = d.link; // 在 link 之前杀进程
    await seal(fs);
    expect(fs.exists(`${SD}/files.json`)).toBe(true); // 记录写全了
    expect(fs.exists(`${SD}/pass.json`)).toBe(false);
    expect(await state(fs.crash(), d.orig, 'before link')).toBe('missing');
  });
});

describe('I/O 失败模型:同步失败 / 写失败;link 之后失败 = 结果未知,以 loadPass 为准', () => {
  for (const part of [0, 1, 2]) {
    it(`失败点 k % 3 = ${part}`, async () => {
      const d = await dry();
      for (let k = 1; k <= d.n; k++) {
        if (k % 3 !== part) continue;
        const fs = makeWorld();
        fs.failAt = k;
        const { r } = await seal(fs);
        const label = `io k=${k}`;
        const observed = r.ok && r.value.outcome === 'passed';
        // 返回值:link 之前一定失败;link 之后的两个目录同步失败是 seal_io;只有清理 tmp 失败不影响成功
        if (k <= d.link) expect(observed, label).toBe(false);
        if (k === d.link + 1 || k === d.link + 2) expect(reasonOf(r), label).toBe('seal_io');
        if (k >= d.link + 3) expect(observed, label).toBe(true);
        // 可见状态:link 成功之后就能装载
        const visible = await state(fs, d.orig, `${label} visible`);
        expect(visible, label).toBe(k <= d.link ? 'missing' : 'ok');
        // 重启后:目录项同步成功之后才持久
        const after = await state(fs.crash(), d.orig, `${label} restart`);
        expect(after, label).toBe(k <= d.link + 1 ? 'missing' : 'ok');
        if (observed) expect(after, `${label} observed`).toBe('ok');
      }
    });
  }
});

type Group = 'live' | 'snapshot' | 'worktree' | 'records';
type Kind = 'same_len' | 'append' | 'add' | 'remove' | 'rename' | 'plant';
type Act = { k: number; group: Group; kind: Kind; pick: number };

const LIVE_DIRS = ['/w/data', '/w/data/sub', '/w/store', '/w/out', '/w/logs', '/w/batch'];
const SNAP_DIRS = [
  `${SD}/snapshot/data_dir/data`,
  `${SD}/snapshot/data_dir/data/sub`,
  `${SD}/snapshot/storage_root/store`,
  `${SD}/snapshot/external_out/out`,
  `${SD}/snapshot/logs/logs`,
  `${SD}/snapshot/batch_artifacts/batch`,
];
const filesUnder = (fs: DurableFs, root: string): string[] =>
  fs.exists(root)
    ? fs.kindOf(root) === 'file'
      ? [root]
      : fs
          .walk(root)
          .filter((x) => !x.endsWith('/'))
          .map((x) => `${root}/${x}`)
    : [];

function targets(fs: DurableFs, g: Group): { files: string[]; dirs: string[] } {
  if (g === 'live') {
    const roots = [
      '/w/data',
      '/w/store',
      '/w/logs',
      '/w/batch',
      '/w/cap/stdout.txt',
      '/w/cap/stderr.txt',
      '/w/cap/err.txt',
      '/w/pr/draft.md',
    ];
    return { files: roots.flatMap((r) => filesUnder(fs, r)), dirs: LIVE_DIRS };
  }
  if (g === 'worktree')
    return { files: ['/repo/src/x.ts'].filter((f) => fs.exists(f)), dirs: ['/repo/src'] };
  if (g === 'snapshot') {
    const snap = `${SD}/snapshot`;
    return {
      files: fs.exists(snap) ? filesUnder(fs, snap) : [],
      dirs: SNAP_DIRS.filter((d) => fs.exists(d)),
    };
  }
  const recs = [
    `${SD}/files.json`,
    `${SD}/seal.json`,
    `${SD}/tmp-${sealIdOf(1)}`,
    `${SD}/pass.json`,
  ];
  return { files: recs.filter((p) => fs.exists(p)), dirs: [] };
}

/** 施加一次改动;返回是否真的改到了东西。 */
function apply(fs: DurableFs, a: Act): boolean {
  const t = targets(fs, a.group);
  if (a.kind === 'add') {
    if (a.group === 'records' || t.dirs.length === 0) return false;
    fs.writeFile(`${t.dirs[a.pick % t.dirs.length]}/added-${a.pick}.txt`, 'new');
    return true;
  }
  if (t.files.length === 0) return false;
  const f = t.files[a.pick % t.files.length] as string;
  if (a.kind === 'same_len') {
    const b = Buffer.from(fs.bytes(f));
    if (b.length === 0) return false;
    b[0] = (b[0] as number) ^ 0x01;
    fs.overwrite(f, b, true);
  } else if (a.kind === 'append') fs.append(f, ' more');
  else if (a.kind === 'plant') fs.append(f, ` ${SAMPLE_A}`);
  else if (a.kind === 'remove') fs.remove(f);
  else fs.renameNow(f, `${f}.moved`);
  return true;
}

const kinds: Kind[] = ['same_len', 'append', 'add', 'remove', 'rename', 'plant'];

describe('模型属性:支持的提交模型下 PASS => 快照完整干净', () => {
  it('封存期间任一变更点前注入一次改动(活跃面 / 快照 / 工作树 / 记录):凡在 link 之前生效的改动,不得 PASS;若 PASS 则封存字节只会是原始字节或被拒', async () => {
    const d = await dry();
    const arb = fc.record({
      k: fc.integer({ min: 1, max: d.link }),
      group: fc.constantFrom<Group>('live', 'snapshot', 'worktree', 'records'),
      kind: fc.constantFrom<Kind>(...kinds),
      pick: fc.nat(1000),
    });
    let applied = 0;
    const r = await fc.check(
      fc.asyncProperty(arb, async (a) => {
        const fs = makeWorld();
        let did = false;
        let atLink = false;
        fs.hook = (e): void => {
          if (e.phase === 'before' && e.n === a.k && !did) {
            atLink = e.op === 'link';
            did = apply(fs, a);
          }
        };
        const { r: res } = await seal(fs);
        const passed = res.ok && res.value.outcome === 'passed';
        if (did) applied++;
        // link 之前生效的改动:不得 PASS(link 本身之前的窗口是命名残余,不在此列)
        if (did && !atLink) expect(passed, JSON.stringify(a)).toBe(false);
        if (passed) {
          const l = await loadOf(fs);
          if (!l.ok) {
            expect(outcomeOf(l)).toEqual(failedWith('pass_invalid')); // 窗口内被改的记录
          } else {
            for (const f of (await openAllEach(l.value)).entries()) {
              expect(
                f[1] === d.orig[f[0]] || f[1] === 'pass_invalid',
                `${f[0]} ${JSON.stringify(a)}`,
              ).toBe(true);
            }
          }
        }
        return true;
      }),
      { numRuns: 150 },
    );
    expect(r.failed, JSON.stringify(r.counterexample) + String(r.errorInstance)).toBe(false);
    expect(applied).toBeGreaterThan(20); // 生成器确实在大量用例里施加了改动
  });
});

/** 逐个打开:键 -> 十六进制字节,或 'pass_invalid'(其它失败原因会让断言红)。 */
async function openAllEach(run: SealedRun): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const f of listSealedFiles(run)) {
    const r = await settled(openSealed(run, f.channel_id, f.rel));
    out.set(
      `${f.channel_id}\0${f.rel}`,
      r.ok ? Buffer.from(r.value).toString('hex') : (reasonOf(r) ?? '?'),
    );
  }
  return out;
}

describe('模型属性:PASS 之后篡改,openSealed 只返回绑定字节或拒绝', () => {
  it('PASS 后任意改动活跃面 / 快照 / 工作树 / 记录:要么原始字节,要么 pass_invalid;装载失败只能是 pass_invalid / pass_missing', async () => {
    const d = await dry();
    const arb = fc.array(
      fc.record({
        k: fc.constant(0),
        group: fc.constantFrom<Group>('live', 'snapshot', 'worktree', 'records'),
        kind: fc.constantFrom<Kind>(...kinds),
        pick: fc.nat(1000),
      }),
      { minLength: 1, maxLength: 3 },
    );
    let applied = 0;
    const r = await fc.check(
      fc.asyncProperty(arb, async (acts) => {
        const fs = makeWorld();
        const { r: res } = await seal(fs);
        expect(res.ok && res.value.outcome).toBe('passed');
        for (const a of acts) if (apply(fs, a)) applied++;
        const l = await loadOf(fs);
        if (!l.ok) {
          expect(['pass_invalid', 'pass_missing'], JSON.stringify(acts)).toContain(reasonOf(l));
          return true;
        }
        for (const [k, v] of (await openAllEach(l.value)).entries()) {
          expect(v === d.orig[k] || v === 'pass_invalid', `${k} ${JSON.stringify(acts)}`).toBe(
            true,
          );
        }
        return true;
      }),
      { numRuns: 150 },
    );
    expect(r.failed, JSON.stringify(r.counterexample) + String(r.errorInstance)).toBe(false);
    expect(applied).toBeGreaterThan(40);
  });
});
