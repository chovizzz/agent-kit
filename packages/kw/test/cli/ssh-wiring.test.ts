/**
 * KW6 6a4 ssh 的生产接线(CLI 端到端,远端 = 进程内助手 + 远端 MemFs,协议与会话是真代码,只省掉子进程):
 *  - `kw build` 配置为 ssh 时发布到远端(本机存放目录只是镜像),不再发到本机;构建前后同步镜像;会话结束即关闭;
 *  - `kw pull` 把远端版本装进另一台机器的镜像;`status` / `mcp` 读镜像前核来源记录;
 *  - 连接前的拒绝(缺审批、缺 user、真语料)零子进程、零远端写;`pull` 的闸先于任何本机写。
 */
import { assert, describe, expect, it, vi } from 'vitest';
import { remoteBuildOf, remoteWiringOf } from '../../src/cli/remote-wiring.js';
import { localReaderOf, storeEnv } from '../../src/cli/compose.js';
import { KwError } from '../../src/ports/errors.js';
import { remotePull } from '../../src/remote/orchestrate.js';
import type { StdioIo } from '../../src/mcp/stdio.js';
import { patch } from '../helpers/cfg-env.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import type { MemFs } from '../helpers/mem-fs.js';
import {
  REMOTE_DIR,
  inprocSpawn,
  initMem,
  remoteDeps,
  remoteMachine,
} from '../helpers/ssh-inproc.js';
import { settled } from '../helpers/settled.js';

const HOST = 'store.example.invalid';
const PORT = 2222;
const SCHEME = ['ssh', '//'].join(':');
const ENDPOINT = `${SCHEME}${HOST}:${PORT}${REMOTE_DIR}`;

const storageBlock = (o: { user?: boolean } = {}): string =>
  [
    'storage:',
    '  backend: ssh',
    '  ssh:',
    `    host: ${HOST}`,
    `    port: ${PORT}`,
    ...(o.user === false ? [] : ['    user: kwpub']),
    `    dir: ${REMOTE_DIR}`,
    '    approval_id: st-1',
    '',
  ].join('\n');

const approvalsBlock = [
  '  approvals:',
  '    - id: st-1',
  '      purpose: storage',
  '      adapter: ssh',
  `      endpoint: "${ENDPOINT}"`,
  '      account: kwpub',
  '      categories: [docs]',
  '      expires_at: "2026-07-01T00:00:00Z"',
  '      approved_by: owner',
  '      approved_on: "2026-05-01"',
].join('\n');

/** 把 `kw init --fixture` 写的配置改成 ssh 后端(可选:不带审批 / 不带 user)。 */
function toSsh(y: string, o: { approval?: boolean; user?: boolean } = {}): string {
  if (!y.includes('  approvals: []')) throw new Error('init 模板变了');
  const withAppr = o.approval === false ? y : y.replace('  approvals: []', approvalsBlock);
  return withAppr + storageBlock(o);
}

type Machine = Awaited<ReturnType<typeof machine>>;

/** 一台本机:自己的 MemFs 与 data_dir;远端是共享的 `remote`。 */
async function machine(remote: MemFs, o: { approval?: boolean; user?: boolean } = {}) {
  const inner = inprocSpawn(() => remoteDeps(remote));
  const e = cliEnv({ host: { sshPorts: () => ({ spawn: inner.spawn }) } });
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  const local = e.mem.readText(CONFIG);
  e.mem.writeFile(CONFIG, toSsh(local, o), 0o600);
  return {
    e,
    inner,
    localYaml: local,
    run: (...argv: string[]) => e.run([...argv, '--config', CONFIG, '--json']),
  };
}

/** 准备步骤的结局先收成数据:配置载入 / 装配抛错表现为断言失败(带错误码),不是原始异常。 */
async function valueOf<T>(p: Promise<T>): Promise<T> {
  const r = await settled(p);
  // 失败时才拼消息:成功值可能含 BigInt 等不可序列化字段
  if (!r.ok) assert.fail(`${r.code ?? 'no_code'}: ${r.message}`);
  return r.value;
}

const cfgOf = (m: Machine) => valueOf(m.e.cfg());

const wiringOf = (cfg: Parameters<typeof remoteWiringOf>[0], m: Machine) =>
  valueOf(Promise.resolve().then(() => remoteWiringOf(cfg, m.e.host, storeEnv(m.e.host))));

/** CLI 成功输出:先断言退出码与 stderr、stdout 非空,再解析。 */
function jsonOf<T = unknown>(r: { code: number; out: string; err: string }): T {
  expect(`${r.code}|${r.err}`).toBe('0|');
  expect(r.out).not.toBe('');
  return JSON.parse(r.out) as T;
}

type Released = { release_id: string };

const remoteCurrent = (remote: MemFs): string | null =>
  remote.exists(`${REMOTE_DIR}/current`)
    ? (JSON.parse(remote.readText(`${REMOTE_DIR}/current`)) as { release_id: string }).release_id
    : null;

async function localCurrent(m: Machine): Promise<string | null> {
  const root = (await cfgOf(m)).storage.local.root;
  return m.e.mem.exists(`${root}/current`)
    ? (JSON.parse(m.e.mem.readText(`${root}/current`)) as { release_id: string }).release_id
    : null;
}

/** 远端树(路径 -> 字节),判「零远端写」。 */
const remoteTree = (remote: MemFs): string =>
  remote
    .walk('/srv')
    .map((p) => (p.endsWith('/') ? p : `${p}=${remote.readText(`/srv/${p}`)}`))
    .join('\n');

/** 本进程起的每个会话都已结束,且是对端正常关闭(不是被杀 / 违例)。 */
async function sessionsClosed(m: Machine): Promise<void> {
  expect(m.inner.sessions).toBeGreaterThan(0);
  await vi.waitFor(() => expect(m.inner.ends).toHaveLength(m.inner.sessions));
  expect(m.inner.ends.map((x) => x.kind)).toEqual(m.inner.ends.map(() => 'closed'));
}

function ioOf(lines: string[]): { io: StdioIo; out: string[] } {
  const out: string[] = [];
  return {
    out,
    io: {
      input: (async function* () {
        for (const l of lines) {
          await Promise.resolve();
          yield l + '\n';
        }
      })(),
      write: (t) => void out.push(t),
    },
  };
}
const INIT = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {} },
});

const fresh = (): MemFs => {
  const r = remoteMachine();
  initMem(r);
  return r;
};

describe('kw build / pull 配置为 ssh(生产装配,M-WIRE-BUILD-REMOTE)', () => {
  it('build 发布到远端:远端指针 = 本次版本,本机镜像同版本,摘要带 mirror: fresh;ssh 参数来自配置字面量;会话关闭', async () => {
    const remote = fresh();
    const a = await machine(remote);
    const r = await a.run('build');
    const out = jsonOf<{ release_id: string; mirror?: string }>(r);
    expect(out.mirror).toBe('fresh');
    expect(remoteCurrent(remote)).toBe(out.release_id);
    expect(await localCurrent(a)).toBe(out.release_id);
    // 远端存放目录有该版本前缀(不是只在本机)
    expect(remote.exists(`${REMOTE_DIR}/releases/${out.release_id}/RELEASE.json`)).toBe(true);
    // 每个会话都以固定参数启动 ssh(目的地取配置字面量,数据不进命令行)
    expect(a.inner.argv.length).toBeGreaterThan(0);
    for (const argv of a.inner.argv) {
      expect(argv[0]).toBe('ssh');
      expect(argv.slice(1, 3)).toEqual(['-F', 'none']);
      expect(argv.slice(-9)).toEqual([
        '-p',
        String(PORT),
        '-l',
        'kwpub',
        '--',
        HOST,
        'kw',
        'remote-store',
        '--stdio',
      ]);
      expect(argv.join(' ')).not.toContain(REMOTE_DIR);
    }
    await sessionsClosed(a);
  });

  it('第二台机器:pull 装入远端版本;它的 build 带基版继续发布;第一台再 pull 跟上', async () => {
    const remote = fresh();
    const a = await machine(remote);
    const ra = await a.run('build');
    const id1 = jsonOf<Released>(ra).release_id;

    const b = await machine(remote);
    const p = await b.run('pull');
    expect(jsonOf(p)).toEqual({ pull: 'installed', release_id: id1 });
    expect(await localCurrent(b)).toBe(id1);
    await sessionsClosed(b);

    const rb = await b.run('build');
    const id2 = jsonOf<Released>(rb).release_id;
    expect(id2).not.toBe(id1);
    expect(remoteCurrent(remote)).toBe(id2);

    const p2 = await a.run('pull');
    expect(jsonOf(p2)).toEqual({ pull: 'installed', release_id: id2 });
    const p3 = await a.run('pull');
    expect(jsonOf(p3)).toEqual({ pull: 'noop', release_id: id2 });
    await sessionsClosed(a);
  });

  it('远端还没有版本:pull -> empty;status -> 9(release: none)', async () => {
    const remote = fresh();
    const a = await machine(remote);
    const p = await a.run('pull');
    expect(jsonOf(p)).toEqual({ pull: 'empty' });
    expect((await a.run('status')).code).toBe(9);
  });

  it('镜像读者:status 与 mcp 读到远端装来的版本', async () => {
    const remote = fresh();
    const a = await machine(remote);
    const r = await a.run('build');
    const id = jsonOf<Released>(r).release_id;
    const s = await a.run('status');
    expect(jsonOf<Released>(s).release_id).toBe(id);
    const io = ioOf([INIT]);
    a.e.host.mcpIo = io.io;
    const m = await a.e.run(['mcp', '--release', id, '--config', CONFIG]);
    expect(`${m.code}|${m.err}`).toBe('0|');
  });
});

describe('连接前的拒绝:零子进程、零远端写', () => {
  it('缺 storage 审批 -> build / pull 都 E_APPROVAL_MISSING;pull 不建本机镜像目录(M-WIRE-PULL-GATE-FIRST)', async () => {
    const remote = fresh();
    const before = remoteTree(remote);
    const a = await machine(remote, { approval: false });
    const cfg = await cfgOf(a);
    const p = await a.run('pull');
    expect(p.code).toBe(3);
    expect(p.err).toContain('E_APPROVAL_MISSING');
    expect(a.e.mem.exists(cfg.storage.local.root)).toBe(false);
    expect(a.e.mem.exists(`${cfg.paths.data_dir}/state`)).toBe(false);
    const b = await a.run('build');
    expect(b.code).toBe(3);
    expect(b.err).toContain('E_APPROVAL_MISSING');
    expect(a.inner.argv).toEqual([]);
    expect(remoteTree(remote)).toBe(before);
  });

  it('缺 storage.ssh.user -> build / pull / status 都 E_CONFIG_HALF(退出码 2),零子进程', async () => {
    const remote = fresh();
    const a = await machine(remote, { user: false });
    const cfg = await cfgOf(a);
    for (const cmd of ['build', 'pull', 'status']) {
      const r = await a.run(cmd);
      expect(r.code, cmd).toBe(2);
      expect(r.err, cmd).toContain('E_CONFIG_HALF');
    }
    expect(a.inner.argv).toEqual([]);
    // 目的地在任何本机写之前核:镜像目录没有被建
    expect(a.e.mem.exists(cfg.storage.local.root)).toBe(false);
  });

  it('M-WIRE-REAL-REMOTE-EARLY:真语料 + ssh 的 build -> E_BACKEND_UNAVAILABLE{real_corpus},先于闸读取材料;零子进程', async () => {
    const SHA = 'a'.repeat(64);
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
      `      sha256: ${SHA}`,
      '      tool_version: tool-1',
      '      prompt_version: prompt-1',
      '',
    ].join('\n');
    const y =
      patch('corpus: fixture', 'corpus: real').replace(
        'allow_categories: [docs]\n',
        `allow_categories: [docs]\n${block}`,
      ) + storageBlock();
    const inner = inprocSpawn(() => remoteDeps(fresh()));
    const e = cliEnv({ host: { sshPorts: () => ({ spawn: inner.spawn }) } });
    e.mem.writeFile(CONFIG, y);
    const r = await e.run([
      'build',
      '--config',
      CONFIG,
      '--run-id',
      'run-ssh',
      '--registry-root',
      '/reg-ssh',
    ]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_BACKEND_UNAVAILABLE');
    expect(r.err).toContain('real_corpus');
    expect(r.err).not.toContain('pins');
    expect(inner.argv).toEqual([]);
  });
});

describe('镜像来源核对(M-RS-MIRROR-ORIGIN 的生产接线)', () => {
  /** 先以 local 后端发布一版,再把配置换成 ssh:本机存放目录对 ssh 目标而言是外来的。 */
  async function switched(): Promise<{ m: Machine; id: string }> {
    const remote = fresh();
    const m = await machine(remote);
    m.e.mem.writeFile(CONFIG, m.localYaml, 0o600);
    const b = await m.run('build');
    const id = jsonOf<Released>(b).release_id;
    m.e.mem.writeFile(CONFIG, toSsh(m.localYaml), 0o600);
    return { m, id };
  }
  it('M-WIRE-STATUS-MIRROR:从 local 切到 ssh 后 status -> E_STORE_CORRUPT{mirror_foreign},零子进程', async () => {
    const { m } = await switched();
    const r = await m.run('status');
    expect(r.code).toBe(7);
    expect(r.err).toContain('E_STORE_CORRUPT');
    expect(r.err).toContain('mirror_foreign');
    expect(m.inner.argv).toEqual([]);
  });
  it('M-WIRE-READER-MIRROR:同一情形下 mcp 不进入循环、本机读者 open 被拒', async () => {
    const { m, id } = await switched();
    const io = ioOf([INIT]);
    m.e.host.mcpIo = io.io;
    const r = await m.e.run(['mcp', '--release', id, '--config', CONFIG]);
    expect(r.code).toBe(7);
    expect(r.err).toContain('mirror_foreign');
    expect(io.out).toEqual([]);
    const cfg = await cfgOf(m);
    const opened = await settled(Promise.resolve().then(() => localReaderOf(cfg, m.e.host).open()));
    expect(opened).toMatchObject({
      ok: false,
      code: 'E_STORE_CORRUPT',
      detail: { reason: 'mirror_foreign' },
    });
    expect(m.inner.argv).toEqual([]);
  });
});

describe('装配层(remote-wiring.ts)', () => {
  const realOf = async (m: Machine) => {
    const cfg = await cfgOf(m);
    return { ...cfg, project: { ...cfg.project, corpus: 'real' as const } };
  };
  it('M-WIRE-REMOTE-PROD-REAL-TABLE:真语料配置经生产表 -> pull 的闸 real_corpus,零子进程', async () => {
    const m = await machine(fresh());
    const w = await wiringOf(await realOf(m), m);
    try {
      const pulled = await settled(remotePull({ ...w.deps, pull: w.pull }));
      expect(pulled).toMatchObject({
        ok: false,
        code: 'E_BACKEND_UNAVAILABLE',
        detail: { reason: 'real_corpus' },
      });
    } finally {
      w.close();
    }
    expect(m.inner.argv).toEqual([]);
  });
  it('M-WIRE-REMOTE-REAL-REFUSED:真语料远端构建不装配(真语料表为空 -> real_corpus),零子进程', async () => {
    const m = await machine(fresh());
    const cfg = await realOf(m);
    let got: unknown = null;
    try {
      remoteBuildOf(cfg, m.e.host, storeEnv(m.e.host), {} as never);
    } catch (e) {
      got = e;
    }
    expect(got).toBeInstanceOf(KwError);
    expect(got).toMatchObject({ code: 'E_BACKEND_UNAVAILABLE', detail: { reason: 'real_corpus' } });
    expect(m.inner.argv).toEqual([]);
  });
  // 6b3-3 起 cloudflare 有生产装配(用例在 test/cli/cloudflare-wiring.test.ts);缺 storage.cloudflare 段 -> 一半即拒,不建会话
  it('cloudflare 缺 storage.cloudflare 段 -> E_CONFIG_HALF;装配不建会话', async () => {
    const m = await machine(fresh());
    const cfg = await cfgOf(m);
    const cf = { ...cfg, storage: { ...cfg.storage, backend: 'cloudflare' as const } };
    expect(() => remoteWiringOf(cf, m.e.host, storeEnv(m.e.host))).toThrow(
      expect.objectContaining({ code: 'E_CONFIG_HALF' }),
    );
    const w = await wiringOf(cfg, m);
    w.close();
    expect(m.inner.argv).toEqual([]);
  });
});
