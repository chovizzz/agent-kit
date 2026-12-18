import { describe, expect, it } from 'vitest';
import { authorizeReference, type AuthorizeReferenceInput } from '../../src/leakscan/reference.js';
import { sealRun } from '../../src/leakscan/seal.js';
import { loadPass, openSealed, type SealedRun } from '../../src/leakscan/sealed-run.js';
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
  kitOf,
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
const voidRec = (fs: DurableFs): Record<string, unknown> => {
  expect(fs.exists(VOID)).toBe(true); // 先断言存在再读:缺记录是断言失败,不是读取异常
  return fs.exists(VOID) ? (JSON.parse(fs.text(VOID)) as Record<string, unknown>) : {};
};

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
    expect(fs.exists(VOID) ? fs.text(VOID) : null).toBe('first writer');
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

/** 第二遍(全部适用频道,含工作树)与读取预算 */
describe('authorizeReference:第二遍覆盖全部适用频道,并与扫描共用同一份读取预算', () => {
  /** 事件钩子:统计某路径的 open:read 次数。 */
  const countOpens = (fs: DurableFs, path: string): { n: number } => {
    const c = { n: 0 };
    const prev = fs.hook;
    fs.hook = (e): void => {
      prev?.(e);
      if (e.phase === 'before' && e.op === 'open:read' && e.path === path) c.n++;
    };
    return c;
  };
  /** 第二遍的枚举 = 某目录第二次 listdir(第一次来自扫描的独立枚举);在它之前注入一次。 */
  const armAtSecondListing = (fs: DurableFs, dir: string, act: () => void): (() => boolean) => {
    let seen = 0;
    let fired = false;
    const prev = fs.hook;
    fs.hook = (e): void => {
      prev?.(e);
      if (e.phase === 'before' && e.op === 'listdir' && e.path === dir && ++seen === 2) {
        fired = true;
        act();
      }
    };
    return () => fired;
  };

  it('A:全扫之后、第二遍之前向工作树写入并保留 -> stale,没有 void;对照:第二遍确实读了工作树,变更在全扫之前则通过', async () => {
    const { fs, run } = await sealedWorld();
    let opens = 0;
    fs.hook = (e): void => {
      if (
        e.phase === 'before' &&
        e.op === 'open:read' &&
        e.path === '/repo/src/x.ts' &&
        ++opens === 2
      )
        flip(fs, e.path);
    };
    const r = await auth(fs, run);
    expect(opens).toBe(2); // 第二次读取发生在第二遍(第二遍读到了工作树)
    expect(outcomeOf(r)).toEqual(failedWith('stale'));
    expect(fs.exists(VOID)).toBe(false);
    const c = await sealedWorld();
    flip(c.fs, '/repo/src/x.ts'); // 全扫之前就已改:两遍一致
    expect((await auth(c.fs, c.run)).ok).toBe(true);
    expect(c.fs.exists(VOID)).toBe(false);
  });

  it('A:第二遍顺序固定:数据面与工作树各读两次（扫描一次、第二遍一次）,工作树排在最后', async () => {
    const { fs, run } = await sealedWorld();
    const order: string[] = [];
    fs.hook = (e): void => {
      if (e.phase !== 'before' || e.op !== 'open:read') return;
      if (e.path === '/repo/src/x.ts') order.push('wt');
      if (e.path === '/w/data/a.txt') order.push('data');
    };
    expect((await auth(fs, run)).ok).toBe(true);
    expect(order.filter((x) => x === 'wt').length).toBe(2); // 扫描一次、第二遍一次
    expect(order.filter((x) => x === 'data').length).toBe(2);
    expect(order.lastIndexOf('wt')).toBeGreaterThan(order.lastIndexOf('data'));
  });

  it('B:全扫之后文件增长超过收紧的单文件上限 -> limit,没有 void,增长的文件在第二遍没有被打开;对照:不收紧则判 stale', async () => {
    const { fs, run } = await sealedWorld();
    const opens = countOpens(fs, '/w/data/a.txt');
    const fired = armAtSecondListing(fs, '/w/data', () =>
      fs.append('/w/data/a.txt', 'x'.repeat(100)),
    );
    const r = await auth(fs, run, { limits: { fileBytes: 50 } });
    expect(fired()).toBe(true);
    expect(outcomeOf(r)).toEqual(failedWith('limit'));
    expect(opens.n).toBe(1); // 只有扫描读过,第二遍没有打开超额文件
    expect(fs.exists(VOID)).toBe(false);
    const c = await sealedWorld();
    const copens = countOpens(c.fs, '/w/data/a.txt');
    const cfired = armAtSecondListing(c.fs, '/w/data', () =>
      c.fs.append('/w/data/a.txt', 'x'.repeat(100)),
    );
    expect(outcomeOf(await auth(c.fs, c.run))).toEqual(failedWith('stale'));
    expect(cfired()).toBe(true);
    expect(copens.n).toBe(2); // 对照:没有收紧时第二遍确实会打开它
    expect(c.fs.exists(VOID)).toBe(false);
  });

  it('第二遍期间别处写入了 void.json -> 返回之前再查一次,reference_void;对照:不写则通过', async () => {
    const world = async (write: boolean): Promise<unknown> => {
      const { fs, run } = await sealedWorld();
      let opens = 0;
      fs.hook = (e): void => {
        if (e.phase !== 'before' || e.op !== 'open:read' || e.path !== '/repo/src/x.ts') return;
        if (++opens === 2 && write) fs.writeFile(VOID, '{}');
      };
      const r = await auth(fs, run);
      expect(opens).toBe(2);
      return outcomeOf(r);
    };
    expect(await world(true)).toEqual(failedWith('reference_void'));
    expect(await world(false)).toEqual({ ok: true });
  });

  it('B:全扫之后工作树链接目标变长、只超单项上限 -> limit,没有 void;对照:不收紧则判 stale', async () => {
    const swap = (fs: DurableFs) => (): void => {
      fs.remove('/repo/src/l');
      fs.symlink('/repo/src/l', 'y'.repeat(60));
    };
    const world = async (limits: { fileBytes?: number }) => {
      const { fs, run } = await sealedWorld();
      fs.symlink('/repo/src/l', 'x.ts');
      // 在更早的频道列目录时换:工作树目录自己的列前列后元数据不变,命中的只能是链接目标长度
      const fired = armAtSecondListing(fs, '/w/data', swap(fs));
      const r = await auth(fs, run, { limits });
      expect(fired()).toBe(true);
      expect(fs.exists(VOID)).toBe(false);
      return outcomeOf(r);
    };
    expect(await world({ fileBytes: 50 })).toEqual(failedWith('limit'));
    expect(await world({})).toEqual(failedWith('stale'));
  });

  it('B:全扫之后增长超过收紧的跨面总上限 -> limit（没有 void）;总上限足够时同样的增长判 stale', async () => {
    const total = [...liveFiles(makeWorld(), rootsOf('local')).values()].reduce(
      (a, b) => a + b.length,
      0,
    );
    const wt = 'export const x = 1;\n'.length;
    const { fs, run } = await sealedWorld();
    const fired = armAtSecondListing(fs, '/w/data', () =>
      fs.append('/w/data/a.txt', 'x'.repeat(100)),
    );
    const opens = countOpens(fs, '/w/data/a.txt');
    const r = await auth(fs, run, { limits: { totalBytes: total + wt + 10 } });
    expect(fired()).toBe(true);
    expect(outcomeOf(r)).toEqual(failedWith('limit'));
    expect(opens.n).toBe(1); // 只有扫描读过:累计超额在第二遍打开任何文件之前就被拒
    expect(fs.exists(VOID)).toBe(false);
    const c = await sealedWorld();
    armAtSecondListing(c.fs, '/w/data', () => c.fs.append('/w/data/a.txt', 'x'.repeat(100)));
    const copens = countOpens(c.fs, '/w/data/a.txt');
    expect(
      outcomeOf(await auth(c.fs, c.run, { limits: { totalBytes: total + wt + 1000 } })),
    ).toEqual(failedWith('stale'));
    expect(copens.n).toBe(2);
  });

  it('B:条目额度用有效 files:恰好够用通过;全扫之后多出一个文件 -> limit,没有 void;额度多一个则判 stale', async () => {
    // 找出这个世界的条目数 U:最小的通过值
    let used = -1;
    for (let k = 1; k <= 60 && used < 0; k++) {
      const w = await sealedWorld();
      if ((await auth(w.fs, w.run, { limits: { files: k } })).ok) used = k;
    }
    expect(used).toBeGreaterThan(5);
    const { fs, run } = await sealedWorld();
    const fired = armAtSecondListing(fs, '/w/data', () => fs.writeFile('/w/data/new.txt', 'n'));
    expect(outcomeOf(await auth(fs, run, { limits: { files: used } }))).toEqual(
      failedWith('limit'),
    );
    expect(fired()).toBe(true);
    expect(fs.exists(VOID)).toBe(false);
    const c = await sealedWorld();
    armAtSecondListing(c.fs, '/w/data', () => c.fs.writeFile('/w/data/new.txt', 'n'));
    expect(outcomeOf(await auth(c.fs, c.run, { limits: { files: used + 1 } }))).toEqual(
      failedWith('stale'),
    );
  });

  it('B:非法上限 -> internal,在任何文件系统操作之前', async () => {
    const { fs, run } = await sealedWorld();
    const n = fs.trace.length;
    let ops = 0;
    fs.hook = (): void => {
      ops++;
    };
    for (const files of [-1, 1.5, Number.NaN]) {
      expect(outcomeOf(await auth(fs, run, { limits: { files } })), String(files)).toEqual(
        failedWith('internal'),
      );
    }
    expect(ops).toBe(0);
    expect(fs.trace.length).toBe(n);
    expect(outcomeOf(await auth(fs, run, { limits: { hits: 0 } }))).toEqual(failedWith('internal'));
    expect(ops).toBe(0);
    ops = 0;
    expect((await auth(fs, run)).ok).toBe(true); // 对照:合法入参会有文件系统操作
    expect(ops).toBeGreaterThan(0);
  });
});

describe('authorizeReference:断电与写前复核', () => {
  it('G:void 返回后断电重启:重新签发的句柄与清洁的活跃面,仍是 reference_void（void 已持久化,没有用全局 commit 补）', async () => {
    const { fs, run } = await sealedWorld();
    fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    expect(outcomeOf(await auth(fs, run))).toEqual(failedWith('reference_void'));
    expect(fs.exists(VOID)).toBe(true);
    const re = fs.crash(); // 未被同步的东西(含活跃面里的词)丢失
    expect(re.exists(VOID)).toBe(true);
    expect(re.text('/w/logs/l.txt')).toBe('delta log\n'); // 清洁的活跃面
    const l = await loadOf(re);
    expect(l.ok).toBe(true);
    const run2 = (l.ok ? l.value : null) as SealedRun;
    expect(run2).not.toBe(run); // 重新签发的句柄
    expect(outcomeOf(await auth(re, run2))).toEqual(failedWith('reference_void'));
    // 对照:没有 void 就断电,同样的清洁活跃面授权通过(拒绝来自持久化的 void.json)
    const c = await sealedWorld();
    c.fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    const cre = c.fs.crash();
    expect(cre.exists(VOID)).toBe(false);
    const cl = await loadOf(cre);
    expect((await auth(cre, (cl.ok ? cl.value : null) as SealedRun)).ok).toBe(true);
  });

  it('J:授权扫描期间注入（控制目录权限被改宽 / 封存子目录被换成链接）-> control_unsafe,没有 tmp-void、没有 void.json', async () => {
    const injections: Array<[string, (fs: DurableFs) => void]> = [
      ['权限被改宽', (fs) => fs.setMode('/ctrl', 0o755)],
      [
        '封存子目录被换成链接',
        (fs) => {
          fs.mkdirp('/elsewhere', 0o700);
          fs.renameNow(SD, `${SD}.moved`);
          fs.symlink(SD, '/elsewhere');
        },
      ],
    ];
    for (const [name, inject] of injections) {
      const { fs, run } = await sealedWorld();
      fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`); // 会命中 -> 需要写 void
      let fired = false;
      fs.hook = (e): void => {
        if (!fired && e.phase === 'before' && e.op === 'open:read' && e.path === '/w/data/a.txt') {
          fired = true;
          inject(fs);
        }
      };
      const n = fs.n;
      expect(outcomeOf(await auth(fs, run)), name).toEqual(failedWith('control_unsafe'));
      expect(fired, name).toBe(true); // 注入确实发生在授权扫描期间
      expect(fs.n, name).toBe(n); // 零写入
      expect(fs.exists(VOID), name).toBe(false);
      expect(fs.exists(TMP_VOID), name).toBe(false);
      expect(fs.exists('/elsewhere/void.json'), name).toBe(false);
    }
    // 对照:没有注入时同样的命中会写 void
    const c = await sealedWorld();
    c.fs.append('/w/logs/l.txt', ` ${SAMPLE_A}`);
    expect(outcomeOf(await auth(c.fs, c.run))).toEqual(failedWith('reference_void'));
    expect(c.fs.exists(VOID)).toBe(true);
  });
});

describe('错误不透传:原始 rejection 没有 cause、没有端口抛出值上的任何属性', () => {
  const mark = (): Error => {
    const e = new Error('MARK-MSG', { cause: new Error('MARK-CAUSE') });
    Object.defineProperty(e, 'hidden', { value: 'MARK-HIDDEN', enumerable: false });
    Object.assign(e, { visible: 'MARK-VISIBLE' });
    return e;
  };
  /** 取原始 rejection(不经 settled 投影)。 */
  const rawOf = async (p: Promise<unknown>): Promise<{ threw: boolean; e: unknown }> => {
    try {
      await p;
      return { threw: false, e: undefined };
    } catch (e) {
      return { threw: true, e };
    }
  };
  const OWN = ['code', 'detail', 'message', 'name', 'stack'];
  const closed = (r: { threw: boolean; e: unknown }, reason: string): void => {
    expect(r.threw).toBe(true);
    const e = r.e as Record<string, unknown>;
    expect(Object.getOwnPropertyNames(e).sort()).toEqual(OWN);
    expect('cause' in e).toBe(false);
    expect(e['cause']).toBeUndefined();
    expect(e['detail']).toEqual({ reason });
    expect(String(e['message'])).toBe('E_LEAK_SCAN_FAILED');
    expect(String(e['stack'])).not.toContain('MARK');
    expect(Object.getOwnPropertySymbols(e)).toEqual([]);
  };

  it('sealRun:封存目录创建时端口抛出带 cause 的值 -> seal_io 的封闭失败', async () => {
    const fs = makeWorld();
    let thrown = 0;
    fs.hook = (e): void => {
      if (e.phase === 'before' && e.op === 'mkdir' && e.path === SD) {
        thrown++;
        throw mark();
      }
    };
    const kit = await kitOf(fs);
    closed(await rawOf(sealRun(kit.input)), 'seal_io');
    expect(thrown).toBe(1);
    // 对照:没有注入时同一入参通过
    const ok = makeWorld();
    const k2 = await kitOf(ok);
    expect((await rawOf(sealRun(k2.input))).threw).toBe(false);
  });

  it('authorizeReference:扫描读文件时端口抛出带 cause 的值 -> surface_unreadable 的封闭失败', async () => {
    const { fs, run } = await sealedWorld();
    let thrown = 0;
    fs.hook = (e): void => {
      if (e.phase === 'before' && e.op === 'open:read' && e.path === '/w/data/a.txt') {
        thrown++;
        throw mark();
      }
    };
    const roots = rootsOf('local');
    const input: AuthorizeReferenceInput = {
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
    };
    closed(await rawOf(authorizeReference(input)), 'surface_unreadable');
    expect(thrown).toBe(1);
    fs.hook = null;
    expect((await rawOf(authorizeReference(input))).threw).toBe(false); // 对照
  });

  it('loadPass:读 pass.json 时端口抛出带 cause 的值 -> 封闭失败', async () => {
    const { fs } = await sealedWorld();
    let thrown = 0;
    fs.hook = (e): void => {
      if (e.phase === 'before' && e.op === 'open:read' && e.path === `${SD}/pass.json`) {
        thrown++;
        throw mark();
      }
    };
    const input = {
      fs,
      guard: guardOf(fs),
      uid: fs.uid,
      control_root: '/ctrl',
      run_id: 'run-a1',
      seal_id: sealIdOf(1),
    };
    const r = await rawOf(loadPass(input));
    expect(thrown).toBe(1);
    expect(r.threw).toBe(true);
    const e = r.e as Record<string, unknown>;
    expect(Object.getOwnPropertyNames(e).sort()).toEqual(OWN);
    expect('cause' in e).toBe(false);
    expect(String(e['stack'])).not.toContain('MARK');
    fs.hook = null;
    expect((await rawOf(loadPass(input))).threw).toBe(false); // 对照
  });
});
