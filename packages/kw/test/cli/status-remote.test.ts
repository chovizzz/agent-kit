/**
 * `kw status --remote`(CONTRACT §20.18):只读现列举撤销清除状态。内存端口与进程内 ssh 远端,零真实网络。
 */
import { assert, describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli/args.js';
import { cmdRemoteStatus, inspectAssemblyOf } from '../../src/cli/remote-purge.js';
import type { InspectAssembly } from '../../src/cli/remote-purge.js';
import { canonicalJson, utf8 } from '../../src/util/hash.js';
import { patch } from '../helpers/cfg-env.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { RemoteMem, memPurgePort } from '../helpers/remote-mem.js';
import { settled } from '../helpers/settled.js';
import {
  REMOTE_DIR,
  initMem,
  inprocSpawn,
  remoteDeps,
  remoteMachine,
} from '../helpers/ssh-inproc.js';
import type { MemFs } from '../helpers/mem-fs.js';
import { baseConfig } from '../helpers/world.js';

type Cfg = Parameters<typeof cmdRemoteStatus>[0];
/** `nas`:测试装配的假后端名(6b3 开门后表外后端只能这样构造)。 */
const cfgOf = (backend: 'local' | 'ssh' | 'cloudflare' | 'nas'): Cfg => {
  const c = baseConfig();
  return {
    ...c,
    project: { ...c.project, name: 'demo' },
    storage: { ...c.storage, backend },
  } as unknown as Cfg;
};
const revokedBytes = (at: string): Uint8Array => utf8(canonicalJson({ v: 1, project: 'demo', at }));
/** 时钟固定在 2026-06-01T08:00(cliEnv)。 */
const RECENT = '2026-06-01T07:00:00.000Z';
const OLD = '2026-05-30T08:00:00.000Z';

function memAssembly(
  mem: RemoteMem,
  o: { unreachable?: boolean } = {},
): { assemble: InspectAssembly; closed: () => number; calls: string[] } {
  let closed = 0;
  const port = memPurgePort(mem, o);
  return {
    calls: port.calls,
    assemble: (cfg) => ({
      port,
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

async function runMem(mem: RemoteMem, o: { unreachable?: boolean } = {}) {
  const e = cliEnv();
  const a = memAssembly(mem, o);
  const r = await settled(
    cmdRemoteStatus(cfgOf('ssh'), {
      host: e.host,
      openBackends: ['local', 'ssh'],
      assemble: a.assemble,
    }),
  );
  return { r, out: e.out, closed: a.closed(), calls: a.calls };
}

describe('旗标', () => {
  it('--remote 只属于 status;不带时形状不变', () => {
    expect(parseArgs(['status', '--remote']).command).toEqual({ cmd: 'status', remote: true });
    expect(parseArgs(['status']).command).toEqual({ cmd: 'status' });
    expect(() => parseArgs(['pull', '--remote'])).toThrow();
  });
});

describe('拒绝次序', () => {
  const run = async (backend: 'local' | 'cloudflare' | 'nas', openBackends?: ['cloudflare']) => {
    const e = cliEnv();
    let assembled = 0;
    const r = await settled(
      cmdRemoteStatus(cfgOf(backend), {
        host: e.host,
        ...(openBackends === undefined ? {} : { openBackends }),
        assemble: () => {
          assembled++;
          throw new Error('assembled');
        },
      }),
    );
    expect(e.out).toEqual([]);
    return { r, assembled };
  };

  // MUTATION-ANCHOR(测试侧): M-ST-REMOTE-LOCAL
  it('local -> E_REFUSED{status_local_backend},不装配', async () => {
    const { r, assembled } = await run('local');
    expect(r).toMatchObject({
      ok: false,
      code: 'E_REFUSED',
      detail: { reason: 'status_local_backend' },
    });
    expect(assembled).toBe(0);
  });

  // MUTATION-ANCHOR(测试侧): M-ST-REMOTE-OPEN
  // 6b3 开门:原用例对 cloudflare(当时在表外)断言;改为表外的假后端名,另断言 cloudflare 经生产表走到装配
  it('开门表外的后端(假名)-> E_BACKEND_UNAVAILABLE,不装配;cloudflare 经生产表装配', async () => {
    const { r, assembled } = await run('nas');
    expect(r).toMatchObject({
      ok: false,
      code: 'E_BACKEND_UNAVAILABLE',
      detail: { backend: 'nas' },
    });
    expect(assembled).toBe(0);
    const cf = await run('cloudflare');
    // 装配是本用例的抛错假件:越过开门表、进了装配
    expect(cf.r).toMatchObject({ ok: false, message: 'assembled' });
    expect(cf.assembled).toBe(1);
  });

  // 6b3-3 起生产装配认 cloudflare(用例在 test/cli/cloudflare-purge.test.ts);配置缺 storage.cloudflare 段 -> 一半即拒,无输出
  it('开门而 cloudflare 配置缺 storage.cloudflare 段 -> E_CONFIG_HALF,无输出', async () => {
    const e = cliEnv();
    const r = await settled(
      cmdRemoteStatus(cfgOf('cloudflare'), { host: e.host, openBackends: ['cloudflare'] }),
    );
    expect(r).toMatchObject({ ok: false, code: 'E_CONFIG_HALF' });
    expect(e.out).toEqual([]);
  });
});

describe('状态、退出码与输出', () => {
  const clean = (at: string): RemoteMem => {
    const mem = new RemoteMem();
    mem.revoked = revokedBytes(at);
    mem.objects.clear();
    mem.doc = null;
    mem.initialized = false;
    mem.alloc = null;
    mem.ready = false;
    return mem;
  };

  it('没有撤销记录 -> not_revoked,退出码 0,不列举', async () => {
    const x = await runMem(new RemoteMem());
    expect(x.r).toEqual({ ok: true, value: 0 });
    expect(x.out).toEqual(['{"purge":"not_revoked"}\n']);
    expect(x.calls).toEqual(['readRecords']);
    expect(x.closed).toBe(1);
  });

  it.each([
    ['清净', () => clean(RECENT), 0, 'purged', 0],
    [
      '有残留未超期',
      () => {
        const m = clean(RECENT);
        m.objects.set('r-late/index.md', utf8('# late\n'));
        return m;
      },
      7,
      'purge_incomplete',
      1,
    ],
    [
      '有残留超 24 小时',
      () => {
        const m = clean(OLD);
        m.objects.set('r-late/index.md', utf8('# late\n'));
        return m;
      },
      7,
      'purge_overdue',
      1,
    ],
  ] as const)('%s -> 现列举,只做两个读', async (_n, make, exit, state, residue) => {
    const mem = make();
    const at = mem.revoked;
    const x = await runMem(mem);
    expect(x.r).toEqual({ ok: true, value: exit });
    expect(x.out).toHaveLength(1);
    expect(x.out[0]?.endsWith('\n')).toBe(true);
    const j = JSON.parse(x.out[0] as string) as Record<string, unknown>;
    expect(j).toMatchObject({ purge: state, residue, live_tokens: 0 });
    expect(Object.keys(j)).toEqual(['live_tokens', 'purge', 'residue', 'revoked_at']);
    expect(x.calls).toEqual(['readRecords', 'countResidue']);
    expect(mem.revoked).toBe(at);
    expect(x.closed).toBe(1);
  });

  // MUTATION-ANCHOR(测试侧): M-ST-REMOTE-UNREACHABLE-EXIT
  it('连不上 -> unreachable,退出码 7,不带计数', async () => {
    const x = await runMem(new RemoteMem(), { unreachable: true });
    expect(x.r).toEqual({ ok: true, value: 7 });
    expect(x.out).toEqual(['{"purge":"unreachable"}\n']);
    expect(x.closed).toBe(1);
  });

  const ownerBytes = (project: string, corpus: string): Uint8Array =>
    utf8(canonicalJson({ v: 1, project, proto: 1, corpus_class: corpus }));
  const badOwners = [
    ['别的项目', ownerBytes('other', 'fixture'), 'E_STORE_CORRUPT', 'not_owned'],
    ['owner 缺失', null, 'E_STORE_CORRUPT', 'not_initialized'],
    ['类别不符', ownerBytes('demo', 'real'), 'E_BACKEND_UNAVAILABLE', 'corpus_class'],
  ] as const;

  // MUTATION-ANCHOR(测试侧): M-ST-REMOTE-OWNER
  it.each(badOwners)(
    '无撤销记录而归属不符(%s) -> 归属错误,不报 not_revoked,不列举',
    async (_n, owner, code, reason) => {
      const mem = new RemoteMem();
      mem.owner = owner;
      const x = await runMem(mem);
      expect(x.r).toMatchObject({ ok: false, code, detail: { reason } });
      expect(x.out).toEqual([]);
      expect(x.calls).toEqual(['readRecords']);
      expect(x.closed).toBe(1);
    },
  );

  it.each(badOwners)('已撤销而归属不符(%s) -> 归属错误,不列举', async (_n, owner, code, reason) => {
    const mem = clean(RECENT);
    mem.owner = owner;
    const x = await runMem(mem);
    expect(x.r).toMatchObject({ ok: false, code, detail: { reason } });
    expect(x.out).toEqual([]);
    expect(x.calls).toEqual(['readRecords']);
  });

  // MUTATION-ANCHOR(测试侧): M-ST-REMOTE-CLOSE
  it('已撤销而归属不符 -> 拒,零输出,仍关闭', async () => {
    const mem = clean(RECENT);
    mem.owner = null;
    const x = await runMem(mem);
    expect(x.r).toMatchObject({ ok: false, code: 'E_STORE_CORRUPT' });
    expect(x.out).toEqual([]);
    expect(x.closed).toBe(1);
  });
});

const SSH_DEST = `${['ssh', '//'].join(':')}store.example.invalid:2222${REMOTE_DIR}`;
/** 把 `kw init --fixture` 写的配置改成 ssh 后端;不带任何审批(本命令不要求)。 */
const sshBlock = [
  'storage:',
  '  backend: ssh',
  '  ssh:',
  '    host: store.example.invalid',
  '    port: 2222',
  '    user: kwpub',
  `    dir: ${REMOTE_DIR}`,
  '    approval_id: st-1',
  '',
].join('\n');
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

/** 远端树(路径与内容),判「零远端改动」。 */
const tree = (fs: MemFs): string =>
  fs
    .walk('/srv')
    .map((p) => (p.endsWith('/') ? p : `${p}=${fs.readText(`/srv/${p}`)}`))
    .join('\n');

async function sshMachine(remote: MemFs, o: { exitCode?: number } = {}) {
  const inner = inprocSpawn(() => remoteDeps(remote), { exitCode: () => o.exitCode ?? null });
  const e = cliEnv({ host: { sshPorts: () => ({ spawn: inner.spawn }) } });
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  const y = e.mem.readText(CONFIG);
  if (!y.includes('  approvals: []')) assert.fail('init 模板变了');
  e.mem.writeFile(CONFIG, y.replace('  approvals: []', approvals) + sshBlock, 0o600);
  return { e, inner, run: () => e.run(['status', '--remote', '--config', CONFIG]) };
}

const revokedRemote = (at: string): MemFs => {
  const r = remoteMachine();
  initMem(r);
  r.writeFile(`${REMOTE_DIR}/revoked`, revokedBytes(at), 0o600);
  return r;
};

describe('命令入口(生产装配,进程内 ssh 远端)', () => {
  // MUTATION-ANCHOR(测试侧): M-ST-REMOTE-DISPATCH
  it('未撤销 -> 一行 not_revoked,退出码 0,远端零改动', async () => {
    const remote = remoteMachine();
    initMem(remote);
    const before = tree(remote);
    const m = await sshMachine(remote);
    const r = await m.run();
    expect(`${r.code}|${r.err}`).toBe('0|');
    expect(r.out).toBe('{"purge":"not_revoked"}\n');
    expect(tree(remote)).toBe(before);
  });

  it.each([
    [RECENT, 'purge_incomplete'],
    [OLD, 'purge_overdue'],
  ])('撤销于 %s 而内容还在 -> %s,退出码 7,远端零改动', async (at, state) => {
    const remote = revokedRemote(at);
    const before = tree(remote);
    const m = await sshMachine(remote);
    const r = await m.run();
    expect(r.code).toBe(7);
    expect(JSON.parse(r.out)).toMatchObject({ purge: state, revoked_at: at, residue: 2 });
    expect(tree(remote)).toBe(before);
  });

  it('ssh 自身失败 -> unreachable,退出码 7', async () => {
    const m = await sshMachine(revokedRemote(RECENT), { exitCode: 255 });
    const r = await m.run();
    expect(r.code).toBe(7);
    expect(r.out).toBe('{"purge":"unreachable"}\n');
  });

  it('真语料配置:status --remote 可用(不读语料);不带 --remote 仍拒 cli_not_wired', async () => {
    const remote = remoteMachine();
    initMem(remote, REMOTE_DIR, 'demo', 'real');
    const inner = inprocSpawn(() => remoteDeps(remote));
    const e = cliEnv({ host: { sshPorts: () => ({ spawn: inner.spawn }) } });
    const block = [
      '  real_corpus:',
      '    scope: public_only',
      '    lock:',
      '      path: /safe/out/REALCORPUS.lock.json',
      '    owner_grant:',
      '      path: /safe/ctl/grant.json',
      '    acceptance_record:',
      '      path: /safe/ctl/acceptance.json',
      '    budget_confirmation:',
      '      path: /safe/ctl/budget.json',
      '    judge_quality_report:',
      '      path: /safe/ctl/quality.json',
      `      sha256: ${'a'.repeat(64)}`,
      '      tool_version: tool-1',
      '      prompt_version: prompt-1',
      '',
    ].join('\n');
    e.mem.writeFile(
      CONFIG,
      patch('corpus: fixture', 'corpus: real').replace(
        'allow_categories: [docs]\n',
        `allow_categories: [docs]\n${block}`,
      ) + sshBlock,
    );
    const r = await e.run(['status', '--remote', '--config', CONFIG]);
    expect(`${r.code}|${r.err}`).toBe('0|');
    expect(r.out).toBe('{"purge":"not_revoked"}\n');
    const local = await e.run(['status', '--config', CONFIG]);
    expect(local.code).toBe(3);
    expect(local.err).toContain('cli_not_wired');
  });

  // MUTATION-ANCHOR(测试侧): M-ST-REMOTE-READONLY
  it('生产装配交出的端口只有两个读方法', async () => {
    const m = await sshMachine(remoteMachine());
    const a = inspectAssemblyOf(m.e.host)(await m.e.cfg());
    expect(Object.keys(a.port).sort()).toEqual(['countResidue', 'readRecords']);
    a.close();
  });
});
