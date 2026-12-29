/**
 * KW6 6r2 `kw remote-purge`(CONTRACT §20.13 第 8 条):旗标先于读配置;`--confirm` 须等于项目名;`local` 没有远端;
 * 生产开门表是 `local`、`ssh`;cloudflare 在开门表处拒,零连接。6r4(§20.19)起命令入口注入 ssh 生产装配
 * (端到端用例在 `remote-purge-ssh.test.ts`);库函数未注入装配时仍报 not_wired。测试装配经注入的开门表与端口驱动 `runPurge` 真代码,
 * 核对输出字段与退出码(清净 0、待停写 3、未清净 / 超期 7)。
 */
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli/args.js';
import { cmdRemotePurge, remotePurgeFlagsOf } from '../../src/cli/remote-purge.js';
import type { PurgeAssembly } from '../../src/cli/remote-purge.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import type { SpawnPort } from '../../src/remote/ssh-transport.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { outcome } from '../helpers/outcome.js';
import { RemoteMem, memPurgePort } from '../helpers/remote-mem.js';
import { baseConfig } from '../helpers/world.js';

type Cfg = Pick<ValidatedConfig, 'storage' | 'project'>;
/** `nas`:测试装配的假后端名(6b3 开门后表外后端只能这样构造)。 */
const cfgOf = (backend: 'local' | 'ssh' | 'cloudflare' | 'nas', name = 'demo'): Cfg => {
  const c = baseConfig();
  return {
    project: { ...c.project, name },
    storage: { ...c.storage, backend },
  } as unknown as Cfg;
};
const NOW = Date.parse('2026-06-01T08:00:00.000Z');
/** 把 `kw init --fixture` 写的配置改成 ssh 后端(合成主机与目录;与 `test/cli/ssh-wiring.test.ts` 同一形状)。 */
const SSH_DEST = `${['ssh', '//'].join(':')}store.example.invalid:2222/srv/kw/demo`;
function toSsh(y: string): string {
  if (!y.includes('  approvals: []')) throw new Error('init 模板变了');
  const approvals = [
    '  approvals:',
    '    - id: st-1',
    '      purpose: storage',
    '      adapter: ssh',
    `      endpoint: "${SSH_DEST}"`,
    '      account: kwpub',
    '      categories: [docs]',
    '      expires_at: "2026-07-01T00:00:00Z"',
    '      approved_by: owner',
    '      approved_on: "2026-05-01"',
  ].join('\n');
  const storage = [
    'storage:',
    '  backend: ssh',
    '  ssh:',
    '    host: store.example.invalid',
    '    port: 2222',
    '    user: kwpub',
    '    dir: /srv/kw/demo',
    '    approval_id: st-1',
    '',
  ].join('\n');
  return y.replace('  approvals: []', approvals) + storage;
}
const flagsOf = (argv: string[]) => {
  const p = parseArgs(['remote-purge', ...argv]);
  if (p.command.cmd !== 'remote-purge') throw new Error('not remote-purge');
  return remotePurgeFlagsOf(p.command);
};

/** 测试装配:内存远端 + 内存删除端口(停写自报)。 */
function memAssembly(mem: RemoteMem): { assemble: PurgeAssembly; closed: () => number } {
  let closed = 0;
  return {
    assemble: (cfg) => ({
      port: memPurgePort(mem),
      want: {
        project: cfg.project.name,
        corpusClass: cfg.project.corpus,
        backend: 'ssh',
        buckets: null,
      },
      close: () => void closed++,
    }),
    closed: () => closed,
  };
}

describe('kw remote-purge 旗标', () => {
  it('--confirm 缺失或不是项目名文法 -> E_CONFIG{argv, purge_usage}', async () => {
    for (const argv of [[], ['--writers-stopped'], ['--confirm', 'Demo'], ['--confirm', '-x']])
      expect(await outcome(Promise.resolve().then(() => flagsOf(argv))), argv.join(' ')).toEqual({
        ok: false,
        code: 'E_CONFIG',
        reason: 'purge_usage',
      });
    expect(flagsOf(['--confirm', 'demo'])).toEqual({ confirm: 'demo', writersStopped: false });
    expect(flagsOf(['--confirm', 'demo', '--writers-stopped'])).toEqual({
      confirm: 'demo',
      writersStopped: true,
    });
  });

  it('命令行缺 --confirm -> 退出码 2,零读配置', async () => {
    const e = cliEnv();
    const r = await e.run(['remote-purge']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('E_CONFIG');
  });
});

describe('拒绝次序(生产)', () => {
  const o = { clock: { now: () => new Date(NOW) }, emit: () => undefined };

  it('--confirm 与项目名不同 -> E_CONFIG{purge_confirm},先于后端判定', async () => {
    const mem = new RemoteMem();
    const a = memAssembly(mem);
    // MUTATION-ANCHOR(测试侧): M-RC-PURGE-CONFIRM
    expect(
      await outcome(
        cmdRemotePurge(cfgOf('ssh'), flagsOf(['--confirm', 'other']), {
          ...o,
          openBackends: ['local', 'ssh'],
          assemble: a.assemble,
        }),
      ),
    ).toEqual({ ok: false, code: 'E_CONFIG', reason: 'purge_confirm' });
    expect(mem.revoked).toBeNull();
    expect(a.closed()).toBe(0);
  });

  it('local 没有远端 -> E_REFUSED{purge_local_backend}', async () => {
    expect(
      await outcome(cmdRemotePurge(cfgOf('local'), flagsOf(['--confirm', 'demo']), o)),
    ).toEqual({ ok: false, code: 'E_REFUSED', reason: 'purge_local_backend' });
  });

  // 6b3 开门:原用例对 cloudflare 断言;cloudflare 已进生产开门表,改为表外的假后端名,断言不变
  it('生产开门表外的后端(假名)-> E_BACKEND_UNAVAILABLE,不装配', async () => {
    let assembled = false;
    expect(
      await outcome(
        cmdRemotePurge(cfgOf('nas'), flagsOf(['--confirm', 'demo']), {
          ...o,
          assemble: () => {
            assembled = true;
            throw new Error('unreachable');
          },
        }),
      ),
    ).toEqual({ ok: false, code: 'E_BACKEND_UNAVAILABLE', reason: undefined });
    expect(assembled).toBe(false);
  });

  it('库层未注入装配:生产开门表含 ssh(§20.16),过了开门表 -> E_BACKEND_UNAVAILABLE{not_wired}(fail-closed)', async () => {
    expect(await outcome(cmdRemotePurge(cfgOf('ssh'), flagsOf(['--confirm', 'demo']), o))).toEqual({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
      reason: 'not_wired',
    });
  });

  it('库层未注入装配(开门表由调用方给)-> E_BACKEND_UNAVAILABLE{not_wired}', async () => {
    expect(
      await outcome(
        cmdRemotePurge(cfgOf('ssh'), flagsOf(['--confirm', 'demo']), {
          ...o,
          openBackends: ['local', 'ssh'],
        }),
      ),
    ).toEqual({ ok: false, code: 'E_BACKEND_UNAVAILABLE', reason: 'not_wired' });
  });

  it('命令入口(真配置读取):local 配置 -> E_REFUSED,退出码非 0 且零输出到 stdout', async () => {
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const r = await e.run(['remote-purge', '--confirm', 'demo', '--config', CONFIG]);
    expect(r.code).not.toBe(0);
    expect(r.out).toBe('');
    expect(r.err).toContain('E_REFUSED');
    expect(r.err).toContain('purge_local_backend');
  });

  // 6r4(§20.19)版本含义变了:命令入口注入 ssh 生产装配,不再停在 not_wired;此处只钉「起了 ssh、连不上不报清净」,
  // 清除的端到端结果见 remote-purge-ssh.test.ts
  it('命令入口(真配置读取):ssh 配置 -> 生产装配起 ssh 子进程(不再 not_wired);连不上时非零退出且零输出到 stdout', async () => {
    const spawned: string[][] = [];
    const unreachable: SpawnPort = (file, args) => {
      spawned.push([file, ...args]);
      return {
        write: () => undefined,
        end: () => undefined,
        kill: () => undefined,
        onData: () => undefined,
        onExit: (f) => queueMicrotask(() => f(255)),
      };
    };
    const e = cliEnv({ host: { sshPorts: () => ({ spawn: unreachable }) } });
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    e.mem.writeFile(CONFIG, toSsh(e.mem.readText(CONFIG)), 0o600);
    const r = await e.run(['remote-purge', '--confirm', 'demo', '--config', CONFIG]);
    expect(r.code).toBe(7);
    expect(r.out).toBe('');
    expect(r.err).toContain('E_BACKEND_IO');
    expect(r.err).not.toContain('not_wired');
    expect(spawned).toHaveLength(1);
  });

  it('命令入口:配置文件不存在 -> E_CONFIG{config},先于后端判定', async () => {
    const e = cliEnv();
    const r = await e.run(['remote-purge', '--confirm', 'demo', '--config', CONFIG]);
    expect(r.code).not.toBe(0);
    expect(r.out).toBe('');
    expect(r.err).toContain('E_CONFIG');
    expect(r.err).not.toContain('E_REFUSED');
  });
});

describe('退出码与输出字段(测试装配)', () => {
  const run = async (mem: RemoteMem, argv: string[], nowMs = NOW) => {
    const a = memAssembly(mem);
    const out: Array<Record<string, unknown>> = [];
    const code = await cmdRemotePurge(cfgOf('ssh'), flagsOf(argv), {
      clock: { now: () => new Date(nowMs) },
      emit: (f) => void out.push(f),
      openBackends: ['local', 'ssh'],
      assemble: a.assemble,
    });
    expect(a.closed()).toBe(1);
    return { code, out };
  };

  it('未声明停写 -> purge_pending,退出码 3,未删除;声明之后 -> purged,退出码 0', async () => {
    const mem = new RemoteMem();
    mem.tokens = [{ id: 't-1' }];
    const p = await run(mem, ['--confirm', 'demo']);
    expect(p.code).toBe(3);
    expect(p.out).toHaveLength(1);
    expect(p.out[0]).toMatchObject({ purge: 'purge_pending', tokens_revoked: 1, deleted: 0 });
    expect(mem.revoked).not.toBeNull();
    const q = await run(mem, ['--confirm', 'demo', '--writers-stopped']);
    expect(q.code).toBe(0);
    expect(q.out[0]).toMatchObject({
      purge: 'purged',
      revoked_at: '2026-06-01T08:00:00.000Z',
      residue: 0,
      live_tokens: 0,
      writers: 'declared',
    });
  });

  it('撤销超过 24 小时仍有残留 -> purge_overdue,退出码 7', async () => {
    const mem = new RemoteMem();
    mem.revoked = utf8(canonicalJson({ v: 1, project: 'demo', at: '2026-05-30T08:00:00.000Z' }));
    // 删除之后又有迟到写(假件不拦),核验发现残留
    const a = memAssembly(mem);
    const port = memPurgePort(mem);
    const late: PurgeAssembly = (cfg) => {
      const x = a.assemble(cfg);
      return {
        ...x,
        port: {
          ...port,
          deleteResidue: async () => {
            const n = await port.deleteResidue();
            mem.objects.set('r-late/index.md', utf8('# late\n'));
            return n;
          },
        },
      };
    };
    const out: Array<Record<string, unknown>> = [];
    const code = await cmdRemotePurge(
      cfgOf('ssh'),
      flagsOf(['--confirm', 'demo', '--writers-stopped']),
      {
        clock: { now: () => new Date(NOW) },
        emit: (f) => void out.push(f),
        openBackends: ['local', 'ssh'],
        assemble: late,
      },
    );
    expect(code).toBe(7);
    expect(out[0]).toMatchObject({ purge: 'purge_overdue', residue: 1 });
  });
});
