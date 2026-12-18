import { describe, expect, it } from 'vitest';
import type { AttemptEndLease, AttemptEndProof } from '../../src/ports/attempt-end.js';
import { sealRun, type SealRunInput } from '../../src/leakscan/seal.js';
import type { ChannelId } from '../../src/leakscan/types.js';
import { sha256Hex } from '../../src/util/hash.js';
import { settled } from '../helpers/settled.js';
import type { DurableFs } from './durable-fs.js';
import { LOCAL_ROOTS, SAMPLE_A } from './env.js';
import {
  CTRL,
  failedWith,
  guardOf,
  hexMap,
  hitOf,
  kitOf,
  liveFiles,
  loadOf,
  makeWorld,
  openAll,
  outcomeOf,
  passedOf,
  proofOf,
  reasonOf,
  rootsOf,
  seal,
  sealDirOf,
  sealIdOf,
  selftestOf,
  type Kit,
} from './seal-env.js';

const SD = sealDirOf();
const linked = (fs: DurableFs): boolean => fs.trace.some((t) => t.op === 'link');
const passExists = (fs: DurableFs): boolean => fs.exists(`${SD}/pass.json`);

async function sealWith(
  fs: DurableFs,
  tweak: (k: Kit) => void,
  over: Partial<SealRunInput> = {},
): Promise<{ kit: Kit; r: Awaited<ReturnType<typeof seal>>['r'] }> {
  const kit = await kitOf(fs, over);
  tweak(kit);
  return { kit, r: await settled(sealRun(kit.input)) };
}

describe('租约与自测回执:不符 -> attempt_not_ended,且在那一步就停(零写入)', () => {
  const swap = (p: AttemptEndProof, ch: string): AttemptEndProof => ({
    ...p,
    surfaces: p.surfaces.map((s) =>
      s.channel_id === ch ? { ...s, root_sha256: sha256Hex('/x') } : s,
    ),
  });
  const BAD: Array<[string, (p: AttemptEndProof) => unknown]> = [
    [
      '缺工作树',
      (p) => ({ ...p, surfaces: p.surfaces.filter((s) => s.channel_id !== 'tool_worktree') }),
    ],
    [
      '缺一个可写频道',
      (p) => ({ ...p, surfaces: p.surfaces.filter((s) => s.channel_id !== 'logs') }),
    ],
    [
      '多一个本地不适用的频道',
      (p) => ({
        ...p,
        surfaces: [
          ...p.surfaces,
          { channel_id: 'remote_steps', root_sha256: sha256Hex('/w/rsteps.txt') },
        ],
      }),
    ],
    [
      '未知频道顶替一个',
      (p) => ({
        ...p,
        surfaces: [...p.surfaces.slice(1), { channel_id: 'nope', root_sha256: sha256Hex('/x') }],
      }),
    ],
    ['重复频道且总数不变', (p) => ({ ...p, surfaces: [...p.surfaces.slice(1), p.surfaces[1]] })],
    ['一个根摘要不符', (p) => swap(p, 'data_dir')],
    ['ended 不是 true', (p) => ({ ...p, ended: false })],
    ['run_id 不符', (p) => ({ ...p, run_id: 'other-run' })],
    ['attempt_id 非法', (p) => ({ ...p, attempt_id: '../x' })],
    ['surfaces 不是数组', (p) => ({ ...p, surfaces: null })],
    ['证明本身是 null', () => null],
  ];
  for (const [name, f] of BAD) {
    it(`证明不符:${name}`, async () => {
      const fs = makeWorld();
      const { kit, r } = await sealWith(fs, (k) => (k.lease.mutateProof = f));
      expect(outcomeOf(r)).toEqual(failedWith('attempt_not_ended'));
      expect(fs.trace).toEqual([]);
      expect([kit.lease.holds, kit.lease.releases]).toEqual([1, 1]);
    });
  }
  it('对照:恒等的证明改写器仍通过(上面的拒绝来自证明内容,不是测试台)', async () => {
    const fs = makeWorld();
    const { r } = await sealWith(fs, (k) => (k.lease.mutateProof = (p) => p));
    passedOf(r);
  });

  it('取租约抛错 -> attempt_not_ended,零写入;租约没取到就没有释放', async () => {
    const fs = makeWorld();
    const { kit, r } = await sealWith(fs, (k) => (k.lease.throwOnHold = true));
    expect(outcomeOf(r)).toEqual(failedWith('attempt_not_ended'));
    expect(fs.trace).toEqual([]);
    expect([kit.lease.holds, kit.lease.releases]).toEqual([1, 0]);
  });

  it('证明的标量只读一次:第二次读会变坏的 getter 不影响结果,且各读恰好一次', async () => {
    const fs = makeWorld();
    const reads = { lease_proof: 0, attempt_id: 0, ended: 0, root: 0 };
    const kit = await kitOf(fs);
    const good = proofOf(rootsOf('local'));
    const port = {
      hold: (): Promise<AttemptEndLease> => {
        const surfaces = good.surfaces.map((s) => {
          const o = { channel_id: s.channel_id } as { channel_id: string; root_sha256: string };
          Object.defineProperty(o, 'root_sha256', {
            enumerable: true,
            get: () => (reads.root++ < good.surfaces.length ? s.root_sha256 : 'bad'),
          });
          return o;
        });
        const proof = { run_id: good.run_id, surfaces } as Record<string, unknown>;
        Object.defineProperty(proof, 'attempt_id', {
          enumerable: true,
          get: () => (reads.attempt_id++ === 0 ? 'attempt-1' : '../bad'),
        });
        Object.defineProperty(proof, 'ended', {
          enumerable: true,
          get: () => reads.ended++ === 0,
        });
        const lease = {
          stillHeld: () => Promise.resolve(true),
          release: () => Promise.resolve(),
        } as Record<string, unknown>;
        Object.defineProperty(lease, 'proof', {
          get: () => {
            reads.lease_proof++;
            return proof;
          },
        });
        return Promise.resolve(lease as unknown as AttemptEndLease);
      },
    };
    const r = await settled(sealRun({ ...kit.input, attemptEnd: port }));
    passedOf(r);
    expect(reads).toEqual({ lease_proof: 1, attempt_id: 1, ended: 1, root: good.surfaces.length });
  });

  it('link 前租约失效 -> attempt_not_ended,且没有发生 link、没有 pass.json;对照:不失效时 link 会发生', async () => {
    const ok = makeWorld();
    passedOf((await seal(ok)).r);
    expect(linked(ok)).toBe(true);

    for (const held of [false, () => false, () => Promise.resolve(false)] as const) {
      const fs = makeWorld();
      const { kit, r } = await sealWith(fs, (k) => (k.lease.held = held));
      expect(outcomeOf(r)).toEqual(failedWith('attempt_not_ended'));
      expect(kit.lease.stillHeldCalls).toBe(1);
      expect(linked(fs)).toBe(false);
      expect(passExists(fs)).toBe(false);
      expect(kit.lease.releases).toBe(1);
      // 在那一步就停:快照已复制并写了记录(证明失败发生在 stillHeld,而不是更早的步骤)
      expect(fs.exists(`${SD}/files.json`) && fs.exists(`${SD}/seal.json`)).toBe(true);
    }
  });

  it('stillHeld 抛错同样拒绝且无 link;释放抛错不掩盖在途错误', async () => {
    const fs = makeWorld();
    const { kit, r } = await sealWith(fs, (k) => {
      k.lease.held = () => {
        throw new Error('lease lost');
      };
      k.lease.throwOnRelease = true;
    });
    expect(outcomeOf(r)).toEqual(failedWith('attempt_not_ended'));
    expect(linked(fs)).toBe(false);
    expect(kit.lease.releases).toBe(1);
  });

  it('释放抛错不改变已提交的 PASS', async () => {
    const fs = makeWorld();
    const { kit, r } = await sealWith(fs, (k) => (k.lease.throwOnRelease = true));
    passedOf(r);
    expect(kit.lease.releases).toBe(1);
    expect(passExists(fs)).toBe(true);
  });

  const ST_BAD: Array<[string, (roots: Partial<Record<ChannelId, string>>) => unknown]> = [
    ['少一个可写频道', (r) => ({ ...selftestOf(r), probed: selftestOf(r).probed.slice(1) })],
    [
      '多一个(工作树不属于探测集合)',
      (r) => ({ ...selftestOf(r), probed: [...selftestOf(r).probed, 'tool_worktree'] }),
    ],
    [
      '重复一个顶替另一个',
      (r) => ({
        ...selftestOf(r),
        probed: [...selftestOf(r).probed.slice(1), selftestOf(r).probed[1]],
      }),
    ],
    [
      '个数相同、互不重复,但一个可写频道被工作树顶替',
      (r) => ({ ...selftestOf(r), probed: [...selftestOf(r).probed.slice(1), 'tool_worktree'] }),
    ],
    ['run_id 不符', (r) => ({ ...selftestOf(r), run_id: 'other-run' })],
    ['completed 不是 true', (r) => ({ ...selftestOf(r), completed: false })],
    ['探针没有清除', (r) => ({ ...selftestOf(r), probes_removed: false })],
    ['只读夹具没命中', (r) => ({ ...selftestOf(r), readonly_fixture_hit: false })],
    ['probed 不是数组', (r) => ({ ...selftestOf(r), probed: 'data_dir' })],
    ['回执是 null', () => null],
  ];
  for (const [name, f] of ST_BAD) {
    it(`自测回执不符:${name}`, async () => {
      const fs = makeWorld();
      const { r } = await seal(fs, { selftest: f(rootsOf('local')) as SealRunInput['selftest'] });
      expect(outcomeOf(r)).toEqual(failedWith('attempt_not_ended'));
      expect(fs.trace).toEqual([]);
    });
  }
});

describe('控制目录:任何写入之前核验,不过 -> control_unsafe 且零写入', () => {
  const expectUnsafe = async (
    fs: DurableFs,
    over: Partial<SealRunInput>,
    hold = 0,
  ): Promise<void> => {
    const { kit, r } = await seal(fs, over);
    expect(outcomeOf(r)).toEqual(failedWith('control_unsafe'));
    expect(fs.trace).toEqual([]);
    expect(kit.lease.holds).toBe(hold); // 检查在取租约之前
  };

  /** 永远放行的守卫:用它证明拒绝来自本模块自己的检查,而不是守卫(纵深)兜底。 */
  const openGuard: SealRunInput['guard'] = {
    checkOutput: (p: string) => Promise.resolve(p),
    checkDirPerms: () => Promise.resolve(),
  };

  it('对照:守卫永远放行时正常场景通过', async () => {
    passedOf((await seal(makeWorld(), { guard: openGuard })).r);
  });
  it('控制目录在某个面里(数据面下)', async () => {
    const fs = makeWorld();
    fs.mkdirp('/w/data/ctl', 0o700);
    await expectUnsafe(fs, { control_root: '/w/data/ctl' });
  });
  it('某个面在控制目录里', async () => {
    const fs = makeWorld();
    fs.mkdirp(`${CTRL}/data`);
    await expectUnsafe(fs, {
      surfaces: { ...rootsOf('local'), data_dir: `${CTRL}/data` },
      receipts: undefined,
    });
  });
  it('控制目录是链接别名(字面路径与 realpath 不同)', async () => {
    const fs = makeWorld();
    fs.aliases.set(CTRL, '/real-ctrl');
    await expectUnsafe(fs, {});
    await expectUnsafe(fs, { guard: openGuard }); // 守卫放行时本模块自己也拒
  });
  it('权限不是恰好 0700:0755、0770、0500、0710 都拒', async () => {
    for (const mode of [0o755, 0o770, 0o500, 0o710]) {
      const fs = makeWorld();
      fs.setMode(CTRL, mode);
      await expectUnsafe(fs, {});
    }
  });
  it('属主不是当前 uid', async () => {
    const fs = makeWorld();
    await expectUnsafe(fs, { uid: 4242 });
  });
  it('控制目录或任一祖先含 .git', async () => {
    const own = makeWorld();
    own.mkdirp(`${CTRL}/.git`);
    await expectUnsafe(own, {});
    await expectUnsafe(own, { guard: openGuard }); // 守卫放行时本模块自己也拒
    const anc = makeWorld();
    anc.mkdirp('/g/ctl', 0o700);
    anc.mkdirp('/g/.git');
    await expectUnsafe(anc, { control_root: '/g/ctl' });
    await expectUnsafe(anc, { control_root: '/g/ctl', guard: openGuard });
    const top = makeWorld();
    top.mkdirp('/.git');
    await expectUnsafe(top, {});
    await expectUnsafe(top, { guard: openGuard });
  });
  it('在工具仓库内:本模块自己的包含判定', async () => {
    const fs = makeWorld();
    fs.mkdirp('/tr/ctl', 0o700);
    await expectUnsafe(fs, { control_root: '/tr/ctl', toolRepoRoot: '/tr' });
  });
  it('在工具仓库内:守卫(纵深)单独就能拒', async () => {
    const fs = makeWorld();
    fs.mkdirp('/tr/ctl', 0o700);
    // 本模块拿到的 toolRepoRoot 不含它,但守卫的配置含它
    await expectUnsafe(fs, {
      control_root: '/tr/ctl',
      toolRepoRoot: '/elsewhere',
      guard: guardOf(fs, '/tr'),
    });
  });
  it('不存在 / 非规范路径 / 非字符串', async () => {
    for (const control_root of [
      '/nope',
      'ctrl',
      `${CTRL}/`,
      `${CTRL}/../ctrl`,
      `${CTRL}//x`,
      '/',
      ...([undefined, null, 7, {}, ['/ctrl']] as unknown as string[]),
    ]) {
      await expectUnsafe(makeWorld(), { control_root });
    }
  });
  it('守卫抛任何值都是 control_unsafe,且不读取被抛出的值(陷阱计数 0)', async () => {
    let traps = 0;
    const trap = new Proxy(
      {},
      {
        get: () => {
          traps++;
          return undefined;
        },
        getPrototypeOf: () => {
          traps++;
          return null;
        },
      },
    );
    for (const thrown of [Symbol('x'), trap, 'text', 42, null, undefined]) {
      const fs = makeWorld();
      await expectUnsafe(fs, {
        guard: {
          checkOutput: () => Promise.reject(thrown),
          checkDirPerms: () => Promise.resolve(),
        },
      });
    }
    expect(traps).toBe(0);
  });
  it('守卫给出别的路径 / 目录权限检查拒绝 -> control_unsafe', async () => {
    await expectUnsafe(makeWorld(), {
      guard: {
        checkOutput: () => Promise.resolve('/other'),
        checkDirPerms: () => Promise.resolve(),
      },
    });
    await expectUnsafe(makeWorld(), {
      guard: {
        checkOutput: (p: string) => Promise.resolve(p),
        checkDirPerms: () => Promise.reject(new Error('perms')),
      },
    });
  });
  it('某个面的 realpath 是控制目录的祖先(身份对不上,只有路径包含判定能发现)', async () => {
    const fs = makeWorld();
    fs.mkdirp('/p/ctl', 0o700);
    fs.aliases.set('/w/data', '/p');
    await expectUnsafe(fs, { control_root: '/p/ctl', guard: openGuard });
  });
  it('dev:ino 判据:面的祖先是控制目录的另一个名字;控制目录的祖先是某个面的另一个名字', async () => {
    const a = makeWorld();
    a.bind(CTRL, '/alias');
    a.mkdirp('/alias/data');
    await expectUnsafe(a, { surfaces: { ...rootsOf('local'), data_dir: '/alias/data' } });
    const b = makeWorld();
    b.bind('/w/data', '/alias3');
    b.mkdirp('/alias3/ctl', 0o700);
    await expectUnsafe(b, { control_root: '/alias3/ctl' });
  });
  it('控制目录对象作为条目出现在某个面里(挂载别名):独立枚举在写前发现', async () => {
    const fs = makeWorld();
    fs.bind(CTRL, '/w/data/mnt');
    await expectUnsafe(fs, {});
  });
  it('对照:同样的场景去掉别名就通过(上面的拒绝来自控制目录检查)', async () => {
    const fs = makeWorld();
    passedOf((await seal(fs)).r);
  });
});

describe('封存条目上限:建封存目录之前按 L1 清单判', () => {
  it('恰好等于上限通过;少一个 -> limit 且零写入、没有封存目录', async () => {
    const ok = makeWorld();
    passedOf((await seal(ok, { maxEntries: 15 })).r);
    const fs = makeWorld();
    const { r } = await seal(fs, { maxEntries: 14 });
    expect(outcomeOf(r)).toEqual(failedWith('limit'));
    expect(fs.trace).toEqual([]);
    expect(fs.names(CTRL)).toEqual([]);
  });
  it('非法上限(0 / 负 / 小数)-> internal', async () => {
    for (const maxEntries of [0, -1, 1.5, Number.NaN]) {
      const { r } = await seal(makeWorld(), { maxEntries });
      expect(outcomeOf(r)).toEqual(failedWith('internal'));
    }
  });
});

describe('复制阶段:在发现的那一步就停', () => {
  /** L1 之后、复制任何字节之前执行一次 `act`(建快照目录之前)。 */
  const beforeCopy = (fs: DurableFs, act: () => void): (() => boolean) => {
    let fired = false;
    fs.hook = (e): void => {
      if (!fired && e.phase === 'before' && e.op === 'mkdir' && e.path === `${SD}/snapshot`) {
        fired = true;
        act();
      }
    };
    return () => fired;
  };

  it('L1 之后、复制之前同长改写活跃文件 -> stale,且还没有写任何记录(三方相等在写记录之前判)', async () => {
    const fs = makeWorld();
    const fired = beforeCopy(fs, () => fs.overwrite('/w/data/a.txt', 'ALPHA data\n'));
    const { r } = await seal(fs);
    expect(fired()).toBe(true);
    expect(outcomeOf(r)).toEqual(failedWith('stale'));
    expect(fs.exists(`${SD}/snapshot/data_dir/data/a.txt`)).toBe(true); // 复制确实发生过
    expect([fs.exists(`${SD}/files.json`), fs.exists(`${SD}/seal.json`)]).toEqual([false, false]);
  });

  it('L1 之后增长到超过跨面总字节上限(单文件上限足够)-> limit,超额文件与后续频道都没有被复制', async () => {
    const fs = makeWorld();
    const fired = beforeCopy(fs, () => fs.append('/w/data/a.txt', 'x'.repeat(5000)));
    const { r } = await seal(fs, { limits: { totalBytes: 1000 } });
    expect(fired()).toBe(true);
    expect(outcomeOf(r)).toEqual(failedWith('limit'));
    expect(fs.exists(`${SD}/snapshot/data_dir/data/a.txt`)).toBe(false);
    expect(fs.exists(`${SD}/snapshot/pr_draft`)).toBe(false);
    passedOf((await seal(makeWorld(), { limits: { totalBytes: 1000 } })).r); // 对照:不增长则通过
  });

  it('复制途中源文件被同长改写(只有 mtime 变)-> surface_changed,当场停', async () => {
    const fs = makeWorld();
    let fired = false;
    const dst = `${SD}/snapshot/data_dir/data/a.txt`;
    fs.hook = (e): void => {
      if (fired || e.phase !== 'before' || e.op !== 'write' || e.path !== dst) return;
      fired = true;
      fs.overwrite('/w/data/a.txt', 'ALPHA data\n');
    };
    const { r } = await seal(fs);
    expect(fired).toBe(true);
    expect(outcomeOf(r)).toEqual(failedWith('surface_changed'));
    expect(fs.exists(`${SD}/snapshot/pr_draft`)).toBe(false);
  });

  it('可写面里有符号链接 -> unsupported_kind,后续频道没有被复制', async () => {
    const fs = makeWorld();
    fs.symlink('/w/data/ln', 'a.txt');
    const { r } = await seal(fs);
    expect(outcomeOf(r)).toEqual(failedWith('unsupported_kind'));
    expect(fs.exists(`${SD}/snapshot/pr_draft`)).toBe(false);
  });
});

describe('并发与重复:同一 seal_id 至多一个 PASS', () => {
  it('两个并发的 sealRun 用同一 seal_id:恰一个 passed,另一个 seal_exists', async () => {
    const fs = makeWorld();
    const [a, b] = await Promise.all([kitOf(fs), kitOf(fs)]);
    const [ra, rb] = await Promise.all([settled(sealRun(a.input)), settled(sealRun(b.input))]);
    const outcomes = [ra, rb].map((x) => (x.ok ? x.value.outcome : reasonOf(x)));
    expect(outcomes.sort()).toEqual(['passed', 'seal_exists']);
    expect(fs.trace.filter((t) => t.op === 'link').length).toBe(1);
    expect(fs.names(CTRL)).toEqual([`run-a1.${sealIdOf(1)}`]);
    expect(a.lease.releases + b.lease.releases).toBe(2);
  });
});

describe('封存期间的注入:任一点上任一种改动都不得 PASS(没有 pass.json、没有 link)', () => {
  type Point = 'copy' | 'after-s1' | 'after-seal' | 'after-sync';
  type Edit = 'same_len' | 'append' | 'add' | 'remove' | 'rename';
  const EDITS: Edit[] = ['same_len', 'append', 'add', 'remove', 'rename'];

  /** 在指定点触发一次 `act`(只触发一次);返回是否触发过。 */
  function arm(fs: DurableFs, point: Point, act: () => void): () => boolean {
    let fired = false;
    let creates = 0;
    fs.hook = (e): void => {
      if (fired) return;
      const before = e.phase === 'before' && e.op === 'open:create_excl';
      const hit =
        point === 'copy'
          ? before && e.path.includes('/snapshot/') && ++creates === 2
          : point === 'after-s1'
            ? before && e.path.endsWith('/files.json')
            : point === 'after-seal'
              ? before && e.path.includes('/tmp-')
              : e.phase === 'after' && e.op === 'fsyncDir' && e.path === CTRL;
      if (hit) {
        fired = true;
        act();
      }
    };
    return () => fired;
  }
  function edit(fs: DurableFs, kind: Edit, file: string, dir: string): void {
    if (kind === 'same_len') {
      const b = Buffer.from(fs.bytes(file));
      b[0] = (b[0] as number) ^ 0x01;
      fs.overwrite(file, b, true); // 同长、内容不同、mtime 恢复
    } else if (kind === 'append') fs.append(file, ' more');
    else if (kind === 'add') fs.writeFile(`${dir}/added.txt`, 'new');
    else if (kind === 'remove') fs.remove(file);
    else fs.renameNow(file, `${file}.moved`);
  }

  type Group = {
    name: string;
    file: string;
    dir: string;
    reasons: string[];
    kinds: Edit[];
    at: Point[];
  };
  const ALL: Point[] = ['after-s1', 'after-seal', 'after-sync'];
  const GROUPS: Group[] = [
    {
      name: '活跃目录面',
      file: '/w/data/a.txt',
      dir: '/w/data',
      reasons: ['stale', 'surface_changed'],
      kinds: EDITS,
      at: ['copy', ...ALL],
    },
    {
      name: '活跃文件根',
      file: LOCAL_ROOTS.proc_stdout,
      dir: '/w/cap',
      reasons: ['stale', 'surface_changed', 'surface_missing'],
      kinds: ['same_len', 'append', 'remove'],
      at: ['copy', ...ALL],
    },
    {
      name: '活跃工作树',
      file: '/repo/src/x.ts',
      dir: '/repo/src',
      reasons: ['stale'],
      kinds: EDITS,
      at: ['copy', ...ALL],
    },
    {
      name: '快照目录面',
      file: `${SD}/snapshot/data_dir/data/a.txt`,
      dir: `${SD}/snapshot/data_dir/data`,
      reasons: ['stale'],
      kinds: EDITS,
      at: ALL,
    },
    {
      name: '快照文件根',
      file: `${SD}/snapshot/proc_stdout/stdout.txt`,
      dir: `${SD}/snapshot/proc_stdout`,
      reasons: ['stale'],
      kinds: ['same_len', 'append'],
      at: ALL,
    },
    {
      name: '快照文件根被删 / 改名',
      file: `${SD}/snapshot/proc_stdout/stdout.txt`,
      dir: `${SD}/snapshot/proc_stdout`,
      reasons: ['surface_missing'],
      kinds: ['remove', 'rename'],
      at: ALL,
    },
    {
      name: 'files.json',
      file: `${SD}/files.json`,
      dir: SD,
      reasons: ['seal_io'],
      kinds: ['same_len', 'append', 'remove', 'rename'],
      at: ['after-seal', 'after-sync'],
    },
    {
      name: 'seal.json',
      file: `${SD}/seal.json`,
      dir: SD,
      reasons: ['seal_io'],
      kinds: ['same_len', 'append', 'remove', 'rename'],
      at: ['after-seal', 'after-sync'],
    },
    {
      name: 'PASS 临时记录',
      file: `${SD}/tmp-${sealIdOf(1)}`,
      dir: SD,
      reasons: ['seal_io'],
      kinds: ['same_len', 'append', 'remove', 'rename'],
      at: ['after-sync'],
    },
  ];

  for (const point of ['copy', 'after-s1', 'after-seal', 'after-sync'] as const) {
    it(`注入点 ${point}:各组各种改动都拒;对照:空动作在同一点通过`, async () => {
      const ctl = makeWorld();
      const firedCtl = arm(ctl, point, () => undefined);
      passedOf((await seal(ctl)).r);
      expect(firedCtl()).toBe(true); // 该点在通过路径上确实会到达
      expect(linked(ctl)).toBe(true);

      for (const g of GROUPS.filter((x) => x.at.includes(point))) {
        for (const kind of g.kinds) {
          const fs = makeWorld();
          const fired = arm(fs, point, () => edit(fs, kind, g.file, g.dir));
          const { r } = await seal(fs);
          const label = `${g.name}/${kind}`;
          expect(fired(), label).toBe(true);
          expect(g.reasons, `${label}: ${JSON.stringify(outcomeOf(r))}`).toContain(reasonOf(r));
          expect(passExists(fs), label).toBe(false);
          expect(linked(fs), label).toBe(false);
        }
      }
    });
  }

  it('封存后追加含词内容 -> hit 结局,没有 pass.json、没有 link(活跃面 / 工作树 / 快照各一)', async () => {
    for (const point of ['copy', 'after-s1', 'after-seal', 'after-sync'] as const) {
      for (const file of ['/w/logs/l.txt', '/repo/src/x.ts']) {
        const fs = makeWorld();
        const fired = arm(fs, point, () => fs.append(file, ` ${SAMPLE_A}`));
        const { r } = await seal(fs);
        expect(fired()).toBe(true);
        expect(hitOf(r).hits.length, `${point} ${file}`).toBeGreaterThan(0);
        expect(passExists(fs)).toBe(false);
        expect(linked(fs)).toBe(false);
      }
    }
    for (const point of ['after-s1', 'after-seal', 'after-sync'] as const) {
      const fs = makeWorld();
      const fired = arm(fs, point, () =>
        fs.append(`${SD}/snapshot/logs/logs/l.txt`, ` ${SAMPLE_A}`),
      );
      const { r } = await seal(fs);
      expect(fired()).toBe(true);
      expect(hitOf(r).hits.length, point).toBeGreaterThan(0);
      expect(passExists(fs)).toBe(false);
      expect(linked(fs)).toBe(false);
    }
  });

  it('命名残余(对照):stillHeld 之后、link 之前的活跃面写入不被发现,但封存字节仍是封存时的那一份', async () => {
    const fs = makeWorld();
    const before = hexMap(liveFiles(fs, rootsOf('local')));
    let done = false;
    fs.hook = (e): void => {
      if (!done && e.phase === 'before' && e.op === 'link') {
        done = true;
        fs.append('/w/logs/l.txt', ' late');
      }
    };
    const { r } = await seal(fs);
    passedOf(r); // 窗口内的活跃面写入不被本模块发现(租约说谎时的命名残余)
    expect(done).toBe(true);
    const run = await loadOf(fs);
    const all = run.ok ? await openAll(run.value) : run;
    expect(all.ok ? hexMap(all.value) : {}).toEqual(before);
  });
});

describe('封存复制的字节预算', () => {
  const grow = (fs: DurableFs): void => {
    fs.hook = (e): void => {
      if (e.phase === 'before' && e.op === 'mkdir' && e.path.includes('/snapshot')) {
        fs.hook = null;
        fs.append('/w/data/a.txt', 'x'.repeat(100));
      }
    };
  };
  it('扫描后文件增长超过收紧的单文件上限 -> limit,增长的文件没有被复制;对照:不增长则通过', async () => {
    const fs = makeWorld();
    grow(fs);
    const r = await seal(fs, { limits: { fileBytes: 50 } });
    expect(outcomeOf(r.r)).toEqual(failedWith('limit'));
    expect(fs.walk('/ctrl').some((p) => p.endsWith('/snapshot/data_dir/data/a.txt'))).toBe(false);
    const c = makeWorld();
    const ok = await seal(c, { limits: { fileBytes: 50 } });
    expect(passedOf(ok.r).outcome).toBe('passed');
  });
  it('扫描后增长超过收紧的跨面总上限 -> limit;对照:总上限足够时同样的增长判为 stale', async () => {
    const fs = makeWorld();
    grow(fs);
    const r = await seal(fs, { limits: { totalBytes: 160 } });
    expect(outcomeOf(r.r)).toEqual(failedWith('limit'));
    const c = makeWorld();
    grow(c);
    const other = await seal(c, { limits: { totalBytes: 1000 } });
    expect(outcomeOf(other.r)).toEqual(failedWith('stale')); // 额度够:复制完成,由内容比对发现源已变
  });
});

describe('成功路径的事件顺序:复读三份记录 -> S2 -> L2 -> stillHeld -> link', () => {
  it('同一份事件序列钉死顺序;工作树在 S2 与 L2 各被读一次', async () => {
    const fs = makeWorld();
    const ev: string[] = [];
    let link = -1;
    fs.hook = (e): void => {
      if (e.phase !== 'before') return;
      if (e.op === 'open:read') {
        const p = e.path;
        const lab =
          p === `${SD}/files.json`
            ? 'files.json'
            : p === `${SD}/seal.json`
              ? 'seal.json'
              : p === `${SD}/tmp-${sealIdOf(1)}`
                ? 'pass-tmp'
                : p.startsWith(`${SD}/snapshot/`)
                  ? 'snapshot'
                  : p.startsWith('/repo')
                    ? 'worktree'
                    : 'live';
        ev.push(lab);
      } else if (e.op === 'link') {
        link = ev.length;
        ev.push('link');
      } else if (e.op === 'fsyncDir' && e.path === CTRL) ev.push('sync-ctrl');
    };
    const kit = await kitOf(fs);
    kit.lease.onStillHeld = () => ev.push('still-held');
    passedOf(await settled(sealRun(kit.input)));
    expect(link).toBeGreaterThan(0);
    // 最后一次 link 之前的目录同步之后,就是第 5 步
    const before = ev.slice(0, link);
    const from = before.lastIndexOf('sync-ctrl');
    expect(from).toBeGreaterThan(0);
    const step5 = before.slice(from + 1);
    const collapsed = step5.filter((x) => x !== 'worktree').filter((x, i, a) => x !== a[i - 1]);
    expect(collapsed).toEqual([
      'files.json',
      'seal.json',
      'pass-tmp',
      'snapshot',
      'live',
      'still-held',
    ]);
    expect(ev[link - 1]).toBe('still-held');
    // 工作树:S2(快照之后、活跃面之前)与 L2(活跃面之后)各读一次
    const iLive = step5.indexOf('live');
    const iSnap = step5.indexOf('snapshot');
    const wt = step5.map((x, i) => (x === 'worktree' ? i : -1)).filter((i) => i >= 0);
    expect(wt.length).toBe(2);
    expect(wt[0] as number).toBeGreaterThan(iSnap);
    expect(wt[0] as number).toBeLessThan(iLive);
    expect(wt[1] as number).toBeGreaterThan(step5.lastIndexOf('live'));
  });
});

describe('证明与回执里的数组:有界按下标复制,不调用输入对象的 map / 迭代器', () => {
  const evil = <T>(items: T[], good: unknown[], counts: { n: number }): T[] => {
    const a = items as unknown as Record<PropertyKey, unknown>;
    a['map'] = (): unknown[] => {
      counts.n++;
      return good;
    };
    a[Symbol.iterator] = function* (): Generator<unknown> {
      counts.n++;
      yield* good;
    };
    return items;
  };
  it('空的 surfaces 数组自带覆盖的 map / 迭代器（吐出正确证明）-> attempt_not_ended,零写入;覆盖没有被调用', async () => {
    const fs = makeWorld();
    const counts = { n: 0 };
    const { kit, r } = await sealWith(fs, (k) => {
      k.lease.mutateProof = (p: AttemptEndProof): unknown => ({
        ...p,
        surfaces: evil([], p.surfaces as unknown[], counts),
      });
    });
    expect(outcomeOf(r)).toEqual(failedWith('attempt_not_ended'));
    expect(fs.trace).toEqual([]);
    expect(counts.n).toBe(0);
    expect(kit.lease.holds).toBe(1);
  });
  it('对照:内容完整的数组带同样的覆盖（吐出垃圾）仍通过,覆盖同样没有被调用', async () => {
    const fs = makeWorld();
    const counts = { n: 0 };
    const { r } = await sealWith(fs, (k) => {
      k.lease.mutateProof = (p: AttemptEndProof): unknown => ({
        ...p,
        surfaces: evil([...p.surfaces], [{ channel_id: 'x', root_sha256: 'y' }], counts),
      });
    });
    passedOf(r);
    expect(counts.n).toBe(0);
  });
  it('自测回执 probed:空数组自带覆盖的 map / 迭代器 -> attempt_not_ended,零写入;完整数组带覆盖则通过', async () => {
    const roots = rootsOf('local');
    const good = selftestOf(roots);
    const fs = makeWorld();
    const counts = { n: 0 };
    const bad = await sealWith(fs, () => undefined, {
      selftest: { ...good, probed: evil([] as ChannelId[], [...good.probed], counts) },
    });
    expect(outcomeOf(bad.r)).toEqual(failedWith('attempt_not_ended'));
    expect(fs.trace).toEqual([]);
    expect(counts.n).toBe(0);
    const fs2 = makeWorld();
    const ok = await sealWith(fs2, () => undefined, {
      selftest: { ...good, probed: evil([...good.probed], [], counts) },
    });
    passedOf(ok.r);
    expect(counts.n).toBe(0);
  });
  it('自测回执 probed 比适用可写频道多一项 -> 不逐项读就拒,零写入;恰好等长则逐项读并通过', async () => {
    const good = selftestOf(rootsOf('local'));
    const run1 = async (probed: readonly string[]) => {
      const c = { reads: 0 };
      const spy = new Proxy([...probed], {
        get(t, key, rcv): unknown {
          if (typeof key === 'string' && /^\d+$/.test(key)) c.reads++;
          return Reflect.get(t, key, rcv);
        },
      });
      const fs = makeWorld();
      const { r } = await sealWith(fs, () => undefined, {
        selftest: { ...good, probed: spy as ChannelId[] },
      });
      return { r, fs, reads: c.reads };
    };
    const long = await run1([...good.probed, 'tool_worktree']);
    expect(outcomeOf(long.r)).toEqual(failedWith('attempt_not_ended'));
    expect(long.reads).toBe(0);
    expect(long.fs.trace).toEqual([]);
    const exact = await run1(good.probed);
    passedOf(exact.r);
    expect(exact.reads).toBe(good.probed.length);
  });
  it('过长的数组在复制前就被拒（不逐项读）:length 超过适用频道数', async () => {
    const fs = makeWorld();
    let reads = 0;
    const { r } = await sealWith(fs, (k) => {
      k.lease.mutateProof = (p: AttemptEndProof): unknown => {
        const big = new Proxy([...p.surfaces, ...p.surfaces], {
          get(t, key, rcv): unknown {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
            return Reflect.get(t, key, rcv);
          },
        });
        return { ...p, surfaces: big };
      };
    });
    expect(outcomeOf(r)).toEqual(failedWith('attempt_not_ended'));
    expect(reads).toBe(0);
    expect(fs.trace).toEqual([]);
  });
});

describe('files.json 编码上限（只能收紧）:先有界编码,超限 -> limit 且不写任何记录', () => {
  const records = (fs: DurableFs): string[] =>
    fs.exists(SD) ? fs.names(SD).filter((x) => x !== 'snapshot') : [];
  it('恰好等于上限通过;少一字节 -> limit,三份记录与临时记录都不存在,没有 link', async () => {
    const dry = makeWorld();
    passedOf((await seal(dry)).r);
    const len = dry.bytes(`${SD}/files.json`).length;
    const ok = makeWorld();
    passedOf((await seal(ok, { maxFilesBytes: len })).r);
    const fs = makeWorld();
    const { r } = await seal(fs, { maxFilesBytes: len - 1 });
    expect(outcomeOf(r)).toEqual(failedWith('limit'));
    expect(records(fs)).toEqual([]);
    expect(linked(fs)).toBe(false);
  });
  it('非法上限（0 / 负 / 小数 / NaN）-> internal', async () => {
    for (const maxFilesBytes of [0, -1, 1.5, Number.NaN]) {
      const { r } = await seal(makeWorld(), { maxFilesBytes });
      expect(outcomeOf(r), String(maxFilesBytes)).toEqual(failedWith('internal'));
    }
  });
});

describe('活跃面原样未动:封存失败时内容也不变', () => {
  it('租约失效（link 前拒）后,全部活跃文件字节与封存前相同', async () => {
    const fs = makeWorld();
    const before = hexMap(liveFiles(fs, rootsOf('local')));
    const { r } = await sealWith(fs, (k) => (k.lease.held = false));
    expect(outcomeOf(r)).toEqual(failedWith('attempt_not_ended'));
    expect(hexMap(liveFiles(fs, rootsOf('local')))).toEqual(before);
    expect(Object.keys(before).length).toBe(9);
  });
});
