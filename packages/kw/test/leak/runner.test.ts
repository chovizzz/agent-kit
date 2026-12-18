import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createAttemptEnd } from '../../src/leakscan/attempt-end.js';
import {
  guardLaunch,
  runSealed,
  verifySealed,
  type RunOutcome,
} from '../../src/leakscan/runner.js';
import { LEAK_REASONS, type ChannelId } from '../../src/leakscan/types.js';
import {
  CAPTURE_CHANNELS,
  type CaptureChannelId,
  type CapturePort,
} from '../../src/ports/capture.js';
import { holds } from '../helpers/prop.js';
import { settled, type Settled } from '../helpers/settled.js';
import { DurableFs, type FsEvent } from './durable-fs.js';
import { LOCAL_ROOTS, synth } from './env.js';
import { makeScWorld, runKit, SC, seqIds, writeTo, SYNTH_VAL, type RunKit } from './sc-env.js';
import { makeProbeMarkers } from '../../src/leakscan/selftest.js';
import { sha256Hex } from '../../src/util/hash.js';
import { idsOf, reasonOf, RUN } from './seal-env.js';

/**
 * S5.5-c2 编排器 `runSealed`(CONTRACT §19.20)。内存文件系统 + 假采集端口;真实子进程的整条链路见 `runner-real.test.ts`。
 * 用例编号对应计划 §7.5(⑨–⑮)与 §7.7 / §7.8 / §7.9 的条款。
 */
const MARK = `kwexc${synth('runner-mark', 12)}`;

const go = (k: RunKit): Promise<Settled<RunOutcome>> => settled(runSealed(k.input));
const detailOf = (r: Settled<unknown>): { reason?: string; detail?: string } =>
  r.ok ? {} : ((r.detail ?? {}) as { reason?: string; detail?: string });

type Passed = Extract<RunOutcome, { outcome: 'passed' }>;
function passedOf(r: Settled<RunOutcome>): Passed {
  expect(r.ok && r.value.outcome, JSON.stringify(r.ok ? r.value : detailOf(r))).toBe('passed');
  if (!r.ok || r.value.outcome !== 'passed') throw new Error('not passed');
  return r.value;
}

/**
 * 自测收尾点:第 3 个生产根探针文件删除完成时调用 `cb`(此后只剩封存前 / 后的工作树复核);
 * 之后的每个文件系统事件交给 `after`。
 */
function afterSelfTest(fs: DurableFs, cb: () => void, after?: (e: FsEvent) => void): void {
  let n = 0;
  let done = false;
  fs.hook = (e: FsEvent): void => {
    if (done) {
      after?.(e);
      return;
    }
    if (e.op === 'unlink' && e.phase === 'after' && /\/\.kw-probe-[0-9a-f]{32}$/.test(e.path)) {
      if (++n === 3) {
        done = true;
        cb();
      }
    }
  };
}

/** 控制目录里没有任何条目(零写入)。 */
const ctrlEmpty = (fs: DurableFs): string[] => fs.names(SC.ctrl);

describe('⑬ 全流程:干净 -> PASS;verify 通过', () => {
  it('passed:封存目录与 pass.json 在,verify 通过且摘要一致;探针运行目录与生产根探针文件都已清除', async () => {
    const k = runKit();
    const p = passedOf(await go(k));
    expect(p.run_id).toBe(SC.run);
    expect(p.seal_id).toMatch(/^[0-9a-f]{32}$/);
    expect(p.pass_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p.child_exit_code).toBe(0);
    expect(k.fs.names(SC.ctrl)).toEqual([`${SC.run}.${p.seal_id}`]);
    expect(k.fs.exists(`${SC.ctrl}/${SC.run}.${p.seal_id}/pass.json`)).toBe(true);
    const v = await settled(
      verifySealed({
        fs: k.fs,
        guard: k.input.guard,
        uid: k.fs.uid,
        control_root: SC.ctrl,
        run_id: SC.run,
        seal_id: p.seal_id,
      }),
    );
    expect(v.ok && v.value).toEqual({
      run_id: SC.run,
      seal_id: p.seal_id,
      pass_sha256: p.pass_sha256,
    });
    // 探针清除(探针运行目录不在,只剩生产运行目录);生产根里没有探针文件
    expect(k.fs.names(SC.cap)).toEqual([SC.run]);
    for (const d of [SC.data, SC.store, SC.out])
      expect(
        k.fs.names(d).filter((n) => n.startsWith('.kw-probe-')),
        d,
      ).toEqual([]);
    // 采集端口被调用两次:生产子命令 + 探针(同一个 launch)
    expect(k.cap().launches.map((l) => l.run_id)).toEqual([
      SC.run,
      expect.stringMatching(/^probe-/),
    ]);
    // 工作树见证已关闭
    expect(k.factory.closed).toBe(1);
  });

  it('子进程非零退出 / 被信号终止:扫描结论与子命令结论分开,PASS 仍成立并带原样 child_exit_code', async () => {
    for (const [exit, signal, want] of [
      [3, null, 3],
      [null, 'SIGKILL', null],
    ] as const) {
      const k = runKit({
        setup: (c) => {
          c.exit = exit;
          c.signal = signal;
        },
      });
      expect(passedOf(await go(k)).child_exit_code, String(exit)).toBe(want);
    }
  });

  it('子进程输出含合成密钥 -> HIT(命中在 proc_stdout),没有任何封存目录 / pass.json(零写入)', async () => {
    const k = runKit({
      setup: (c) => {
        c.prod = ({ fs, roots }) => writeTo(fs, roots, 'proc_stdout', `out ${SYNTH_VAL}\n`);
      },
    });
    const r = await go(k);
    expect(r.ok && r.value.outcome).toBe('hit');
    if (!r.ok || r.value.outcome !== 'hit') throw new Error('not hit');
    expect([...new Set(r.value.hits.map((h) => h.channel_id))]).toEqual(['proc_stdout']);
    expect(Object.keys(r.value.hits[0] ?? {}).sort()).toEqual([
      'channel_id',
      'offset',
      'path_sha256_16',
      'rule_id',
    ]);
    // 结果里没有密钥原文
    expect(JSON.stringify(r.value)).not.toContain(SYNTH_VAL);
    expect(ctrlEmpty(k.fs)).toEqual([]);
  });
});

describe('⑮ remote / 未知位置:在任何 I/O 之前拒绝', () => {
  it('remote -> unsupported_location,零写入、未取词表、未启动见证 / 采集', async () => {
    const k = runKit({ over: { run_location: 'remote' } });
    const r = await go(k);
    expect(reasonOf(r)).toBe('unsupported_location');
    expect(k.fs.trace).toEqual([]);
    expect(k.made.n).toBe(0);
    expect(k.witness.starts).toBe(0);
    expect(k.ids.calls).toBe(0);
  });
  it('其他位置值(大小写变体 / undefined / 数字)-> internal,同样零写入', async () => {
    for (const loc of ['LOCAL', 'Remote', undefined, 42, null]) {
      const k = runKit({ over: { run_location: loc } });
      expect(reasonOf(await go(k)), String(loc)).toBe('internal');
      expect(k.fs.trace, String(loc)).toEqual([]);
      expect(k.made.n, String(loc)).toBe(0);
    }
  });
});

describe('⑨ 每频道漏报 / ⑩ 串线 / ⑪ 残留 / ⑫ 夹具(植入自测失败 -> 不进入封存)', () => {
  it.each(CAPTURE_CHANNELS)(
    '⑨ 关闭捕获 %s(探针标记没写进去)-> selftest_failed{missed};控制目录零写入;探针已清除',
    async (ch) => {
      const k = runKit({
        setup: (c) => {
          c.drop.add(ch);
        },
      });
      const r = await go(k);
      expect(detailOf(r)).toEqual({ reason: 'selftest_failed', detail: 'missed' });
      expect(ctrlEmpty(k.fs)).toEqual([]);
      expect(k.fs.names(SC.cap)).toEqual([SC.run]);
    },
  );

  it.each([
    ['logs', 'pr_draft'],
    ['proc_stdout', 'proc_stderr'],
    ['batch_artifacts', 'proc_stdout'],
  ] as const)('⑩ 串线:%s 的标记写进 %s -> selftest_failed{crossed}', async (from, to) => {
    const k = runKit({
      setup: (c) => {
        c.cross.push({ from, to });
      },
    });
    const r = await go(k);
    expect(detailOf(r)).toEqual({ reason: 'selftest_failed', detail: 'crossed' });
    expect(ctrlEmpty(k.fs)).toEqual([]);
  });

  it('⑪ 探针运行目录里的文件删不掉 -> selftest_failed{residue};控制目录零写入', async () => {
    const fs = new BlockFs();
    makeScWorld(fs);
    fs.blockUnlink = /\/probe-[0-9a-f]{32}\/logs\/probe\.txt$/;
    const k = runKit({ fs });
    const r = await go(k);
    expect(detailOf(r)).toEqual({ reason: 'selftest_failed', detail: 'residue' });
    expect(ctrlEmpty(fs)).toEqual([]);
  });

  it('⑪ 生产根探针文件删不掉 -> selftest_failed{residue};残留文件含本次标记,而该标记就在生产词表里(强行继续也会命中)', async () => {
    const fs = new BlockFs();
    makeScWorld(fs);
    fs.blockUnlink = /\/\.kw-probe-[0-9a-f]{32}$/;
    const k = runKit({ fs });
    const r = await go(k);
    expect(detailOf(r)).toEqual({ reason: 'selftest_failed', detail: 'residue' });
    expect(ctrlEmpty(fs)).toEqual([]);
    // 运行用的标识序列是确定的:前 10 个就是本次标记
    const markers = makeProbeMarkers(seqIds());
    const left = fs.names(SC.data).filter((n) => n.startsWith('.kw-probe-'));
    expect(left).toHaveLength(1);
    expect(fs.text(`${SC.data}/${left[0]}`)).toContain(markers.data_dir as string);
  });

  it('生产根探针:探针文件删除「成功」但文件仍在(unlink 不生效)-> selftest_failed{residue},不能只看 unlink 没抛错', async () => {
    const fs = new BlockFs();
    makeScWorld(fs);
    fs.ghostUnlink = /\/\.kw-probe-[0-9a-f]{32}$/;
    const k = runKit({ fs });
    const r = await go(k);
    expect(detailOf(r)).toEqual({ reason: 'selftest_failed', detail: 'residue' });
    expect(ctrlEmpty(fs)).toEqual([]);
    expect(fs.names(SC.data).filter((n) => n.startsWith('.kw-probe-'))).toHaveLength(1);
  });

  it('生产根探针:同一个根里命中多于 1 条(探针文件之外还有一个含本次标记的文件)-> selftest_failed{crossed};探针文件仍被清除', async () => {
    const fs = makeScWorld();
    const markers = makeProbeMarkers(seqIds());
    let planted = false;
    // 命中按路径摘要排序:额外文件的名字挑成摘要排在探针文件之后,让「首条命中」恰是探针文件(只看首条的实现在此放行)
    const h16 = (x: string): string => sha256Hex(x).slice(0, 16);
    fs.hook = (e: FsEvent): void => {
      if (
        !planted &&
        e.op === 'fsync' &&
        e.phase === 'after' &&
        e.path.startsWith(`${SC.data}/.kw-probe-`)
      ) {
        planted = true;
        const rel = e.path.slice(SC.data.length + 1);
        let i = 0;
        while (h16(`zz-extra-${i}.txt`) <= h16(rel)) i++;
        fs.writeFile(`${SC.data}/zz-extra-${i}.txt`, `${markers.data_dir as string}\n`);
      }
    };
    const r = await go(runKit({ fs }));
    expect(planted).toBe(true);
    expect(detailOf(r)).toEqual({ reason: 'selftest_failed', detail: 'crossed' });
    expect(fs.names(SC.data).filter((n) => n.startsWith('.kw-probe-'))).toEqual([]);
    expect(ctrlEmpty(fs)).toEqual([]);
  });

  it('生产根探针:恰 1 条命中但不在探针文件上(路径摘要不符)-> selftest_failed{crossed}', async () => {
    const fs = new BlockFs();
    makeScWorld(fs);
    const markers = makeProbeMarkers(seqIds());
    // 探针文件读出来是空白(本身不命中),旁边一个既有文件含本次标记:该根恰 1 条命中,但路径不对
    fs.blind = /\/w\/data\/\.kw-probe-[0-9a-f]{32}$/;
    fs.writeFile(`${SC.data}/other.txt`, `${markers.data_dir as string}\n`);
    const r = await go(runKit({ fs }));
    expect(detailOf(r)).toEqual({ reason: 'selftest_failed', detail: 'crossed' });
    expect(ctrlEmpty(fs)).toEqual([]);
  });

  it('⑫ 只读夹具未命中(夹具文件读出来是空白,等于该规则档不扫)-> selftest_failed{fixture}', async () => {
    const fs = new BlockFs();
    makeScWorld(fs);
    fs.blind = /\/probe-[0-9a-f]{32}\/probe-tool_worktree\/fixture\.txt$/;
    const k = runKit({ fs });
    const r = await go(k);
    expect(detailOf(r)).toEqual({ reason: 'selftest_failed', detail: 'fixture' });
    expect(ctrlEmpty(fs)).toEqual([]);
  });

  it('生产根探针读不出标记(漏报)-> selftest_failed{missed}', async () => {
    const fs = new BlockFs();
    makeScWorld(fs);
    fs.blind = /\/\.kw-probe-[0-9a-f]{32}$/;
    const r = await go(runKit({ fs }));
    expect(detailOf(r)).toEqual({ reason: 'selftest_failed', detail: 'missed' });
  });

  it('自测先于封存:探针清理的最后一次变更早于控制目录的第一次变更', async () => {
    const k = runKit();
    passedOf(await go(k));
    const idx = (f: (p: string) => boolean): number[] =>
      k.fs.trace.flatMap((t, i) => (f(t.path) ? [i] : []));
    const probe = idx((p) => p.startsWith(`${SC.cap}/probe-`) || /\/\.kw-probe-/.test(p));
    const ctrl = idx((p) => p.startsWith(`${SC.ctrl}/`));
    expect(probe.length).toBeGreaterThan(0);
    expect(ctrl.length).toBeGreaterThan(0);
    expect(Math.max(...probe)).toBeLessThan(Math.min(...ctrl));
  });

  it('探针子进程自己失败(非零退出)-> selftest_failed{probe}', async () => {
    const k = runKit({
      setup: (c) => {
        c.probeExit = 1;
      },
    });
    expect(detailOf(await go(k))).toEqual({ reason: 'selftest_failed', detail: 'probe' });
  });
});

describe('⑥ / §7.9.1 工作树:见证 + 同口径内容比对,两道都过才算', () => {
  it('启动前工作树里就有命中 -> HIT,子进程未启动、零写入', async () => {
    const fs = makeScWorld();
    fs.writeFile(`${SC.repo}/src/x.ts`, `const v = '${SYNTH_VAL}';\n`);
    const k = runKit({ fs });
    const r = await go(k);
    expect(r.ok && r.value.outcome).toBe('hit');
    expect(k.made.n).toBe(0);
    expect(fs.names(SC.cap)).toEqual([]);
    expect(ctrlEmpty(fs)).toEqual([]);
  });
  it('监视在启动前就不可用 -> launch_refused,子进程未启动', async () => {
    const k = runKit();
    k.factory.throwOnOpen = true;
    expect(reasonOf(await go(k))).toBe('launch_refused');
    expect(k.made.n).toBe(0);
  });
  it('运行期事件(真实监视的触发路径)-> worktree_changed,控制目录零写入', async () => {
    const ref: { k: RunKit | null } = { k: null };
    const k = runKit({
      setup: (c) => {
        c.prod = () => ref.k?.factory.onEvent();
      },
    });
    ref.k = k;
    expect(reasonOf(await go(k))).toBe('worktree_changed');
    expect(ctrlEmpty(k.fs)).toEqual([]);
  });
  it('见证触发但内容事后恢复原样(中途被动过又改回):只有运行期见证能抓 -> worktree_changed', async () => {
    const k = runKit();
    k.witness.forceTriggered = true;
    expect(reasonOf(await go(k))).toBe('worktree_changed');
    expect(ctrlEmpty(k.fs)).toEqual([]);
  });
  it('元数据复核报「已变」(内容没变)-> worktree_changed', async () => {
    const k = runKit();
    k.witness.forceChanged = true;
    expect(reasonOf(await go(k))).toBe('worktree_changed');
  });
  it('同长改写并恢复 mtime(ctime 前进):元数据复核抓到 -> worktree_changed', async () => {
    const k = runKit({
      setup: (c) => {
        c.prod = ({ fs }) => fs.overwrite(`${SC.repo}/src/x.ts`, 'export const x = 2;\n', true);
      },
    });
    expect(reasonOf(await go(k))).toBe('worktree_changed');
  });
  it('内容变了但元数据复核与见证都说「没变」:同口径内容比对单独抓到 -> worktree_changed', async () => {
    const k = runKit({
      setup: (c) => {
        c.prod = ({ fs }) => fs.overwrite(`${SC.repo}/src/x.ts`, 'export const x = 2;\n', true);
      },
    });
    k.witness.forceSame = true;
    expect(reasonOf(await go(k))).toBe('worktree_changed');
    expect(ctrlEmpty(k.fs)).toEqual([]);
  });
  it('封存提交之后、结局之前工作树变了 -> 不报 passed,reason worktree_changed(PASS 记录已提交是命名残余)', async () => {
    const fs = makeScWorld();
    let fired = false;
    fs.hook = (e: FsEvent): void => {
      if (e.op === 'link' && e.phase === 'after' && e.path.endsWith('/pass.json') && !fired) {
        fired = true;
        fs.overwrite(`${SC.repo}/src/x.ts`, 'export const x = 3;\n', false);
      }
    };
    const k = runKit({ fs });
    const r = await go(k);
    expect(fired).toBe(true);
    expect(reasonOf(r)).toBe('worktree_changed');
  });
});

describe('§7.9.1 工作树复核:自测之后、封存之前的每一道检查各自成立', () => {
  it('见证在自测之后才触发:复核在读任何工作树内容之前就失败(触发检查先于元数据复核与内容扫描)', async () => {
    const fs = makeScWorld();
    const k = runKit({ fs });
    let armed = false;
    let reads = 0;
    afterSelfTest(
      fs,
      () => {
        armed = true;
        k.witness.forceTriggered = true;
      },
      (e) => {
        if (e.phase === 'before' && (e.path === SC.repo || e.path.startsWith(`${SC.repo}/`)))
          reads++;
      },
    );
    const r = await go(k);
    expect(armed).toBe(true);
    expect(reasonOf(r)).toBe('worktree_changed');
    expect(reads).toBe(0);
    expect(ctrlEmpty(fs)).toEqual([]);
  });

  it('自测之后工作树被同长改写并恢复 mtime,见证与元数据复核都说「没变」:只有同口径内容摘要能抓到 -> worktree_changed', async () => {
    const fs = makeScWorld();
    const k = runKit({ fs });
    k.witness.forceSame = true;
    let armed = false;
    afterSelfTest(fs, () => {
      armed = true;
      fs.overwrite(`${SC.repo}/src/x.ts`, 'export const x = 2;\n', true);
    });
    const r = await go(k);
    expect(armed).toBe(true);
    expect(reasonOf(r)).toBe('worktree_changed');
    expect(ctrlEmpty(fs)).toEqual([]);
  });

  it('复核扫描读文件的过程中文件在变(扫描层 surface_changed)-> 对外原因统一为 worktree_changed', async () => {
    const fs = makeScWorld();
    const k = runKit({ fs });
    let armed = false;
    let bumped = false;
    afterSelfTest(
      fs,
      () => {
        armed = true;
      },
      (e) => {
        if (
          !bumped &&
          e.op === 'read' &&
          e.phase === 'before' &&
          e.path === `${SC.repo}/src/x.ts`
        ) {
          bumped = true;
          fs.append(e.path, '// more\n');
        }
      },
    );
    const r = await go(k);
    expect(armed).toBe(true);
    expect(bumped).toBe(true);
    expect(detailOf(r)).toEqual({ reason: 'worktree_changed' });
    expect(ctrlEmpty(fs)).toEqual([]);
  });
});

describe('run_id 校验与租约守卫', () => {
  it.each([
    ['空串', ''],
    ['含斜杠', 'a/b'],
    ['上级目录', '..'],
    ['超长(65)', 'a'.repeat(65)],
    ['大写与下划线', 'Bad_Id'],
    ['非字符串', undefined as unknown as string],
  ])('非法 run_id(%s)-> launch_refused,未取词表 / 未起见证 / 未采集,零写入', async (_n, bad) => {
    const k = runKit({ over: { run_id: bad } });
    const before = k.fs.n;
    const r = await go(k);
    expect(reasonOf(r)).toBe('launch_refused');
    expect(k.made.n).toBe(0);
    expect(k.witness.starts).toBe(0);
    expect(k.ids.calls).toBe(0);
    expect(k.fs.n).toBe(before);
  });

  it('guardLaunch:持有停写租约期间启动子进程 -> attempt_not_ended 且底层端口未被调用;释放后放行', async () => {
    const ae = createAttemptEnd({
      run_location: 'local',
      run_id: RUN,
      roots: { ...LOCAL_ROOTS },
      session: { groupAlive: () => Promise.resolve(false) },
      watch: { triggered: () => false, unchanged: () => Promise.resolve(true) },
      ids: idsOf(77),
    });
    let calls = 0;
    const inner: CapturePort = {
      launch: () => {
        calls++;
        return Promise.resolve({ kind: 'refused' });
      },
    };
    const g = guardLaunch(inner, ae);
    const req = {
      run_id: 'run-guard',
      capture_root: SC.cap,
      tool_repo_root: SC.repo,
      child: { file: SC.node, args: [], cwd: SC.cap, env: {} },
      signal: new AbortController().signal,
    };
    const before = await settled(g.launch(req));
    expect(before.ok).toBe(true);
    expect(calls).toBe(1);
    const lease = await ae.port.hold(RUN);
    const during = await settled(g.launch(req));
    expect(reasonOf(during)).toBe('attempt_not_ended');
    expect(calls).toBe(1);
    await lease.release();
    const after = await settled(g.launch(req));
    expect(after.ok).toBe(true);
    expect(calls).toBe(2);
  });
});

describe('采集 / 租约的失败映射(封闭 reason)', () => {
  it.each([
    ['refused', 'launch_refused'],
    ['failed', 'capture_failed'],
    ['aborted', 'capture_failed'],
  ] as const)('采集端口返回 %s -> %s;不进入自测、不封存', async (kind, reason) => {
    const k = runKit({
      setup: (c) => {
        c.forced = { kind };
      },
    });
    expect(reasonOf(await go(k))).toBe(reason);
    expect(ctrlEmpty(k.fs)).toEqual([]);
    expect(k.cap().launches).toHaveLength(1);
  });
  it('凭据签发失败 -> capture_failed;进程组仍有成员 -> attempt_not_ended(零写入)', async () => {
    const a = runKit({
      setup: (c) => {
        c.receiptsThrow = true;
      },
    });
    expect(reasonOf(await go(a))).toBe('capture_failed');
    const b = runKit({
      setup: (c) => {
        c.groupAliveAfter = true;
      },
    });
    expect(reasonOf(await go(b))).toBe('attempt_not_ended');
    expect(ctrlEmpty(b.fs)).toEqual([]);
  });
  it('生产子命令的环境含 KW_CAPTURE_* 保留名 -> 采集端口按契约拒绝(refused)映射为 launch_refused', async () => {
    const k = runKit({
      setup: (c) => {
        c.forced = { kind: 'refused' };
      },
      over: {
        child: { file: SC.node, args: ['kw.js'], cwd: SC.cap, env: { KW_CAPTURE_LOGS: '/x' } },
      },
    });
    expect(reasonOf(await go(k))).toBe('launch_refused');
  });
});

describe('生产词表与脱敏:任何异常只出封闭 reason', () => {
  it('缺 key / 缺端点 / 缺样本 -> 词表缺失(words_missing),未启动任何东西', async () => {
    for (const over of [
      { keySource: () => '' },
      { endpoint: undefined },
      { samplesPath: '/home/u/words/none.txt' },
    ]) {
      const k = runKit({ over });
      expect(reasonOf(await go(k)), JSON.stringify(Object.keys(over))).toBe('words_missing');
      expect(k.made.n).toBe(0);
      expect(k.witness.starts).toBe(0);
    }
  });
  it('各接缝抛出带独有标记的异常:错误对象只有封闭 reason,序列化里没有标记,cause / 额外字段都没有', async () => {
    const boom = (): never => {
      throw new Error(MARK);
    };
    const cases: Array<[string, () => RunKit]> = [
      ['makeCapture', () => runKit({ over: { makeCapture: boom } })],
      [
        'watch',
        () => runKit({ over: { watch: { start: () => Promise.reject(new Error(MARK)) } } }),
      ],
      ['clock', () => runKit({ over: { clock: { now: boom } } })],
      ['ids', () => runKit({ over: { ids: { next: boom } } })],
      ['keySource', () => runKit({ over: { keySource: boom } })],
      [
        'capture.launch',
        () =>
          runKit({
            setup: (c) => {
              c.launch = () => Promise.reject(new Error(MARK));
            },
          }),
      ],
      [
        'fs(控制目录写入)',
        () => {
          const k = runKit();
          k.fs.hook = (e): void => {
            if (e.op === 'mkdir' && e.path.startsWith(`${SC.ctrl}/`)) throw new Error(MARK);
          };
          return k;
        },
      ],
      [
        'fs(样本读取)',
        () => {
          const k = runKit();
          k.fs.hook = (e): void => {
            if (e.op === 'lstat' && e.path === SC.samples) throw new Error(MARK);
          };
          return k;
        },
      ],
    ];
    for (const [name, make] of cases) {
      const r = await go(make());
      expect(r.ok, name).toBe(false);
      if (r.ok) continue;
      expect(r.code, name).toBe('E_LEAK_SCAN_FAILED');
      expect(Object.keys((r.detail ?? {}) as object), name).toEqual(['reason']);
      expect(LEAK_REASONS as readonly string[], name).toContain(detailOf(r).reason);
      expect(JSON.stringify([r.code, r.detail, r.message]), name).not.toContain(MARK);
    }
  });
  it('抛出非 Error 值(字符串 / Proxy)同样只出封闭 reason', async () => {
    for (const thrown of [
      MARK,
      new Proxy(
        {},
        {
          get: () => MARK,
          getPrototypeOf: () => {
            throw new Error(MARK);
          },
        },
      ),
    ]) {
      const k = runKit({
        over: {
          makeCapture: () => {
            throw thrown;
          },
        },
      });
      const r = await go(k);
      expect(r.ok).toBe(false);
      expect(JSON.stringify([r.ok ? null : r.detail, r.ok ? null : r.message])).not.toContain(MARK);
      expect(LEAK_REASONS as readonly string[]).toContain(detailOf(r).reason);
    }
  });
  it('同一文件系统上连续两次运行互不影响(各自的运行目录、各自的 PASS)', async () => {
    const a = runKit();
    passedOf(await go(a));
    const b = runKit({ fs: a.fs, over: { run_id: 'run-c3' } });
    // 同一个文件系统上第二次运行:新的运行目录,新的 PASS
    const second = await go(b);
    expect(second.ok && second.value.outcome).toBe('passed');
    expect(a.fs.names(SC.ctrl)).toHaveLength(2);
  });
});

describe('属性', () => {
  const NINE: readonly ChannelId[] = [
    ...CAPTURE_CHANNELS,
    'data_dir',
    'storage_root',
    'external_out',
  ];
  it('随机频道子集写入合成密钥 -> 结局恒为 HIT,且命中频道集合 = 写入频道集合', async () => {
    await holds(
      fc.asyncProperty(fc.subarray([...NINE], { minLength: 1 }), async (sub) => {
        const k = runKit({
          setup: (c) => {
            c.prod = ({ fs, roots }) => {
              for (const ch of sub) writeTo(fs, roots, ch, `v ${SYNTH_VAL}\n`);
            };
          },
        });
        const r = await go(k);
        expect(r.ok && r.value.outcome).toBe('hit');
        if (!r.ok || r.value.outcome !== 'hit') return;
        expect([...new Set(r.value.hits.map((h) => h.channel_id))].sort()).toEqual([...sub].sort());
        expect(ctrlEmpty(k.fs)).toEqual([]);
      }),
      { numRuns: 20 },
    );
  });
  it('随机关闭任一(非空子集)采集 -> 自测恒失败,且从不封存', async () => {
    await holds(
      fc.asyncProperty(
        fc.subarray([...CAPTURE_CHANNELS] as CaptureChannelId[], { minLength: 1 }),
        async (sub) => {
          const k = runKit({
            setup: (c) => {
              for (const ch of sub) c.drop.add(ch);
            },
          });
          const r = await go(k);
          expect(reasonOf(r)).toBe('selftest_failed');
          expect(ctrlEmpty(k.fs)).toEqual([]);
        },
      ),
      { numRuns: 20 },
    );
  });
});

/** 可注入「删不掉」与「读出来是空白」的内存文件系统(测试夹具)。 */
class BlockFs extends DurableFs {
  blockUnlink: RegExp | null = null;
  blind: RegExp | null = null;
  /** 匹配的路径:unlink 报告成功但不生效(文件仍在)。 */
  ghostUnlink: RegExp | null = null;
  private readonly fdPath = new Map<number, string>();
  override async open(
    p: string,
    mode: 'read' | 'create_excl' | 'append',
    perm?: number,
  ): Promise<number> {
    const fd = await super.open(p, mode, perm);
    this.fdPath.set(fd, p);
    return fd;
  }
  override async read(fd: number, len: number): Promise<Uint8Array> {
    const b = await super.read(fd, len);
    const p = this.fdPath.get(fd) ?? '';
    return this.blind !== null && this.blind.test(p) ? new Uint8Array(b.length) : b;
  }
  override unlink(p: string): Promise<void> {
    if (this.blockUnlink?.test(p) === true) return Promise.reject(new Error(MARK));
    if (this.ghostUnlink?.test(p) === true) return Promise.resolve();
    return super.unlink(p);
  }
}
