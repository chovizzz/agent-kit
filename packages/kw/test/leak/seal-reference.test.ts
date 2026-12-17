import { describe, expect, it } from 'vitest';
import { authorizeReference, type AuthorizeReferenceInput } from '../../src/leakscan/reference.js';
import { openSealed, type SealedRun } from '../../src/leakscan/sealed-run.js';
import { sha256Hex } from '../../src/util/hash.js';
import { settled } from '../helpers/settled.js';
import type { DurableFs } from './durable-fs.js';
import { SAMPLE_A } from './env.js';
import {
  clockOf,
  failedWith,
  guardOf,
  hexMap,
  idsOf,
  liveFiles,
  loadOf,
  makeWorld,
  openAll,
  outcomeOf,
  passedOf,
  receiptsOf,
  rootsOf,
  seal,
  sealDirOf,
  sealIdOf,
  sharedVocab,
  TOOL_REPO,
} from './seal-env.js';

const SD = sealDirOf();
const VOID = `${SD}/void.json`;
const TMP_VOID = `${SD}/tmp-void-${sealIdOf(500)}`;

async function sealedWorld(
  setup?: (fs: DurableFs) => void,
): Promise<{ fs: DurableFs; run: SealedRun }> {
  const fs = makeWorld();
  setup?.(fs);
  passedOf((await seal(fs)).r);
  const l = await loadOf(fs);
  expect(l.ok).toBe(true);
  return { fs, run: (l.ok ? l.value : null) as SealedRun };
}
async function auth(fs: DurableFs, run: SealedRun, over: Partial<AuthorizeReferenceInput> = {}) {
  const roots = rootsOf('local');
  return settled(
    authorizeReference({
      fs,
      vocab: await sharedVocab(),
      runLocation: 'local',
      run,
      surfaces: roots,
      receipts: receiptsOf(roots),
      guard: guardOf(fs),
      uid: fs.uid,
      toolRepoRoot: TOOL_REPO,
      clock: clockOf(),
      ids: idsOf(500),
      ...over,
    }),
  );
}
const flip = (fs: DurableFs, p: string): void => {
  const b = Buffer.from(fs.bytes(p));
  b[0] = (b[0] as number) ^ 0x01;
  fs.overwrite(p, b, true);
};
const voidRec = (fs: DurableFs): Record<string, unknown> =>
  JSON.parse(fs.text(VOID)) as Record<string, unknown>;

describe('authorizeReference:PASS 之后授权后续引用', () => {
  it('活跃面没有变化:授权通过,结果只有固定字段,不写任何文件', async () => {
    const { fs, run } = await sealedWorld();
    const n = fs.n;
    const r = await auth(fs, run);
    expect(r.ok).toBe(true);
    const v = r.ok ? r.value : null;
    expect(Object.keys(v ?? {}).sort()).toEqual(['live_manifest_sha256', 'run_id', 'seal_id']);
    expect([v?.run_id, v?.seal_id]).toEqual(['run-a1', sealIdOf(1)]);
    expect(v?.live_manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.n).toBe(n);
    expect(fs.exists(VOID)).toBe(false);
  });

  it('干净追加 + 新增文件:通过;新字节不进封存内容,封存字节与目录原样', async () => {
    const { fs, run } = await sealedWorld();
    const before = hexMap(liveFiles(fs, rootsOf('local')));
    const names = fs.names(SD);
    const first = await auth(fs, run);
    fs.append('/w/logs/l.txt', ' more clean text');
    fs.writeFile('/w/data/new.txt', 'brand new');
    fs.writeFile('/w/data/sub/n2.txt', 'nested new');
    const r = await auth(fs, run);
    expect(r.ok).toBe(true);
    expect(
      r.ok && first.ok && r.value.live_manifest_sha256 !== first.value.live_manifest_sha256,
    ).toBe(true);
    expect(fs.exists(VOID)).toBe(false);
    expect(fs.names(SD)).toEqual(names);
    const all = await openAll(run);
    expect(all.ok ? hexMap(all.value) : {}).toEqual(before);
  });

  it('追加含词 -> 作废(reference_void),void.json 字段固定;再次调用仍作废,清理后也仍作废;封存字节仍可取', async () => {
    const { fs, run } = await sealedWorld();
    const before = hexMap(liveFiles(fs, rootsOf('local')));
    fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('reference_void'));
    const rec = voidRec(fs);
    expect(Object.keys(rec).sort()).toEqual([
      'at',
      'pass_sha256',
      'reason',
      'run_id',
      'schema',
      'seal_id',
    ]);
    expect([
      rec['schema'],
      rec['reason'],
      rec['run_id'],
      rec['seal_id'],
      rec['pass_sha256'],
    ]).toEqual([1, 'hit', 'run-a1', sealIdOf(1), run.pass_sha256]);
    expect(fs.exists(TMP_VOID)).toBe(false); // 临时文件已清理
    // 再次调用仍作废(不看活跃面)
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('reference_void'));
    fs.overwrite('/w/logs/l.txt', 'delta log\n'); // 把词清掉:作废不可逆
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('reference_void'));
    // 作废不追溯已提交的 PASS:封存字节仍可取
    const all = await openAll(run);
    expect(all.ok ? hexMap(all.value) : {}).toEqual(before);
  });

  it('已有 void.json 时一律 reference_void:不看内容,也不扫描', async () => {
    const { fs, run } = await sealedWorld();
    fs.writeFile(VOID, 'not even json');
    let reads = 0;
    fs.hook = (e): void => {
      if (e.op === 'open:read') reads++;
    };
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('reference_void'));
    expect(reads).toBe(0);
    // 对照:没有 void.json 时同样的调用会去读文件
    const other = await sealedWorld();
    let reads2 = 0;
    other.fs.hook = (e): void => {
      if (e.op === 'open:read') reads2++;
    };
    expect((await auth(other.fs, other.run)).ok).toBe(true);
    expect(reads2).toBeGreaterThan(0);
  });

  it('词跨旧尾交界:旧尾是半个词,追加另一半 -> 作废(扫描覆盖交界)', async () => {
    const half = Math.floor(SAMPLE_A.length / 2);
    const { fs, run } = await sealedWorld((w) =>
      w.overwrite('/w/logs/l.txt', `x ${SAMPLE_A.slice(0, half)}`),
    );
    // 对照:只追加后半段、旧尾不含前半 -> 不命中(换一个旧尾对照见下)
    fs.append('/w/logs/l.txt', SAMPLE_A.slice(half));
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('reference_void'));
    expect(voidRec(fs)['reason']).toBe('hit');
    const ctl = await sealedWorld((w) => w.overwrite('/w/logs/l.txt', 'x yyyyyy'));
    ctl.fs.append('/w/logs/l.txt', SAMPLE_A.slice(half));
    expect((await auth(ctl.fs, ctl.run)).ok).toBe(true);
  });

  it('前缀被改:同长改写(恢复 mtime)/ 截断 / 删除 / 类型变 / 目录被删 -> 作废 prefix_changed', async () => {
    const cases: Array<[string, (fs: DurableFs) => void]> = [
      ['同长改写', (fs) => flip(fs, '/w/data/a.txt')],
      ['同长改写文件根', (fs) => flip(fs, '/w/cap/stdout.txt')],
      ['截断', (fs) => fs.overwrite('/w/data/a.txt', 'alp')],
      ['删除文件', (fs) => fs.remove('/w/store/c.txt')],
      [
        '文件换成目录',
        (fs) => {
          fs.remove('/w/store/c.txt');
          fs.mkdirp('/w/store/c.txt');
        },
      ],
      ['整个子目录被删', (fs) => fs.remove('/w/data/sub')],
      [
        '改写后又追加(前缀已变)',
        (fs) => {
          fs.overwrite('/w/data/a.txt', 'ALPHA data\n');
          fs.append('/w/data/a.txt', 'tail');
        },
      ],
    ];
    for (const [name, mut] of cases) {
      const { fs, run } = await sealedWorld();
      mut(fs);
      expect(outcomeOf(await auth(fs, run)), name).toEqual(failedWith('reference_void'));
      expect(voidRec(fs)['reason'], name).toBe('prefix_changed');
    }
  });

  it('扫得 A、第二遍遇 B -> stale,且没有 void(同长改写恢复 mtime 同时是前缀变化,但证据不一致时不写)', async () => {
    const { fs, run } = await sealedWorld();
    let opens = 0;
    fs.hook = (e): void => {
      if (
        e.phase === 'before' &&
        e.op === 'open:read' &&
        e.path === '/w/data/a.txt' &&
        ++opens === 2
      )
        flip(fs, e.path);
    };
    const r = await auth(fs, run);
    expect(opens).toBe(2); // 第二次读取发生在第二遍
    expect(outcomeOf(r)).toEqual(failedWith('stale'));
    expect(fs.exists(VOID)).toBe(false);
    // 对照:没有这次注入时,同样的前缀变化(同长改写)会作废
    const c = await sealedWorld();
    flip(c.fs, '/w/data/a.txt');
    expect(outcomeOf(await auth(c.fs, c.run))).toEqual(failedWith('reference_void'));
  });

  it('活跃根与记录不符 / 运行地点不符 -> coverage_mismatch,不写 void', async () => {
    const { fs, run } = await sealedWorld();
    fs.mkdirp('/w/data2');
    expect(
      outcomeOf(await auth(fs, run, { surfaces: { ...rootsOf('local'), data_dir: '/w/data2' } })),
    ).toEqual(failedWith('coverage_mismatch'));
    expect(outcomeOf(await auth(fs, run, { runLocation: 'remote' }))).toEqual(
      failedWith('coverage_mismatch'),
    );
    expect(fs.exists(VOID)).toBe(false);
  });

  it('扫描失败(容器魔数)-> 原 reason,不写 void', async () => {
    const { fs, run } = await sealedWorld();
    fs.writeFile('/w/data/zip.bin', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3]));
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('container'));
    expect(fs.exists(VOID)).toBe(false);
  });

  it('伪造的句柄 -> pass_missing', async () => {
    const { fs } = await sealedWorld();
    expect(outcomeOf(await auth(fs, {} as SealedRun))).toEqual(failedWith('pass_missing'));
  });

  it('写 void 之前再核控制目录:权限被改宽 -> control_unsafe,零写入,没有 void', async () => {
    const { fs, run } = await sealedWorld();
    fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    fs.setMode('/ctrl', 0o755);
    const n = fs.n;
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('control_unsafe'));
    expect(fs.n).toBe(n);
    expect(fs.exists(VOID)).toBe(false);
    // 对照:权限正常时同样的命中会写 void
    const c = await sealedWorld();
    c.fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    expect(outcomeOf(await auth(c.fs, c.run))).toEqual(failedWith('reference_void'));
    expect(c.fs.exists(VOID)).toBe(true);
  });

  it('写 void 之前再核封存子目录:被换成链接 -> control_unsafe,零写入,没有 void;对照:目录未动时写 void', async () => {
    const { fs, run } = await sealedWorld();
    fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    fs.mkdirp('/elsewhere', 0o700);
    fs.renameNow(SD, `${SD}.moved`);
    fs.symlink(SD, '/elsewhere');
    const n = fs.n;
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('control_unsafe'));
    expect(fs.n).toBe(n);
    expect(fs.exists('/elsewhere/void.json')).toBe(false);
    const c = await sealedWorld();
    c.fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    expect(outcomeOf(await auth(c.fs, c.run))).toEqual(failedWith('reference_void'));
    expect(c.fs.exists(VOID)).toBe(true);
  });

  it('void 写入失败 -> seal_io(仍是拒绝);临时名冲突也是 seal_io 而不是 reference_void', async () => {
    const a = await sealedWorld();
    a.fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    a.fs.hook = (e): void => {
      if (e.phase === 'before' && e.op === 'write' && e.path.includes('/tmp-void-'))
        throw new Error('disk full');
    };
    expect(outcomeOf(await auth(a.fs, a.run))).toEqual(failedWith('seal_io'));
    expect(a.fs.exists(VOID)).toBe(false);

    const b = await sealedWorld();
    b.fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    b.fs.writeFile(TMP_VOID, 'squatter');
    expect(outcomeOf(await auth(b.fs, b.run))).toEqual(failedWith('seal_io'));
    expect(b.fs.exists(VOID)).toBe(false);
  });

  it('写 void 时目标已存在(并发)-> reference_void,已有内容不被覆盖', async () => {
    const { fs, run } = await sealedWorld();
    fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    fs.hook = (e): void => {
      if (e.phase === 'before' && e.op === 'link' && e.path === VOID)
        fs.writeFile(VOID, 'first writer');
    };
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('reference_void'));
    expect(fs.text(VOID)).toBe('first writer');
  });

  it('作废后装载与打开封存字节不受影响;void 之后的 sha 绑定仍是原 PASS', async () => {
    const { fs, run } = await sealedWorld();
    fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('reference_void'));
    const l = await loadOf(fs.crash());
    expect(l.ok).toBe(true);
    expect(l.ok ? l.value.pass_sha256 : null).toBe(run.pass_sha256);
    const f = await settled(openSealed(l.ok ? l.value : run, 'logs', 'l.txt'));
    expect(f.ok ? sha256Hex(f.value) : f).toBe(sha256Hex(Buffer.from('delta log\n')));
  });
});
