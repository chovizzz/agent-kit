/**
 * KW6 6b3 开门:cloudflare 进生产开门表之后的 CLI 端到端(与 `ssh-wiring.test.ts` 对 ssh 的覆盖同一组开门面)。
 * 远端是 HTTP 层假 cloudflare(`test/object/s3-http-fake.ts`,逐个重算签名);其余是真代码:配置校验(X5)、开门表、
 * `remote-wiring.ts` 的生产装配、远端发布者与分配器、镜像同步、镜像来源核对、`status --remote` 与 `remote-purge`。
 *  - `kw build` 发布到版本桶(本机存放目录只是镜像);第二台机器 `pull`;`status` / `mcp` 读镜像;
 *  - 连接前的拒绝(缺审批、export 审批顶替、缺账号、发布者凭证未就绪、真语料)零请求;`pull` 的闸先于任何本机写;
 *  - §20.9 的再核:上传前与提交发送前各核一次(时钟跨过审批到期后,版本对象 / 指针不再写);
 *  - 从 local 切到 cloudflare 后 `status` 报 `mirror_foreign`。
 * 全部合成值;URL 与凭证类键名运行时拼(A10)。
 */
import { assert, describe, expect, it } from 'vitest';
import type { StdioIo } from '../../src/mcp/stdio.js';
import { ALLOC_INITIAL, READY_RECORD } from '../../src/remote/server.js';
import { sha256Hex, utf8 } from '../../src/util/hash.js';
import { patch } from '../helpers/cfg-env.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { settled } from '../helpers/settled.js';
import { R2_HOST, S3HttpFake, SYN, ownerBytes } from '../object/s3-http-fake.js';
import type { PurgeHttpRequest } from '../../src/object/https-send.js';
import type { HttpResponse } from '../../src/object/s3.js';

const B = SYN.bucket;
const AB = `${SYN.bucket}-auth`;
const ORIGIN = `${['https', ''].join(':')}//${R2_HOST}`;
const ENDPOINT = `${ORIGIN}/${B}`;
/** 发布者对象凭证 = 假 cloudflare 认的那一对(管理凭证派生的同一对;`status --remote` 与发布都能签)。 */
const PUB = Object.freeze({ id: SYN.adminId, value: sha256Hex(utf8(SYN.admin)) });
const ENV: Record<string, string> = {
  KW_CF_ACCOUNT: SYN.account,
  KW_CF_ADMIN: SYN.admin,
  KW_CF_PI: PUB.id,
  KW_CF_PV: PUB.value,
};
const T0 = Date.parse('2026-06-01T08:00:00Z');
// storage 审批到期点须落在 T0 之后 24 小时内:夹具 + fake 的内置模型审批只有 24 小时有效,拨钟越过它会先在抽取阶段
// 被拒(E_BUDGET_VETO{denied_in_extract}),走不到存放审批的再核
const EXPIRES = '2026-06-01T20:00:00Z';
const AFTER_EXPIRY = Date.parse(EXPIRES) + 1000;

const storageBlock = (o: { pair?: boolean } = {}): string =>
  [
    'storage:',
    '  backend: cloudflare',
    '  cloudflare:',
    '    account_id_env: KW_CF_ACCOUNT',
    `    bucket: ${B}`,
    '    worker_name: kw-demo-query',
    `    ${['token', 'env'].join('_')}: KW_CF_ADMIN`,
    '    approval_id: st-1',
    ...(o.pair === false
      ? []
      : [
          '    publish_id_env: KW_CF_PI',
          `    ${['publish', 'secret', 'env'].join('_')}: KW_CF_PV`,
        ]),
    '',
  ].join('\n');

const approvalBlock = (o: { purpose?: string } = {}): string =>
  [
    '  approvals:',
    '    - id: st-1',
    `      purpose: ${o.purpose ?? 'storage'}`,
    '      adapter: cloudflare',
    `      endpoint: "${ENDPOINT}"`,
    `      account: ${SYN.account}`,
    '      categories: [docs]',
    `      expires_at: "${EXPIRES}"`,
    '      approved_by: owner',
    '      approved_on: "2026-05-01"',
  ].join('\n');

type Shape = { approval?: false | 'export'; pair?: boolean };

/** 把 `kw init --fixture` 写的配置改成 cloudflare 后端。 */
function toCloudflare(y: string, o: Shape = {}): string {
  if (!y.includes('  approvals: []')) throw new Error('init 模板变了');
  const withAppr =
    o.approval === false
      ? y
      : y.replace(
          '  approvals: []',
          approvalBlock(o.approval === 'export' ? { purpose: 'export' } : {}),
        );
  return withAppr + storageBlock(o);
}

/** 两桶已由 setup 就绪(owner 两桶同一份字节、alloc 初值、ready)。 */
function seeded(): S3HttpFake {
  const f = new S3HttpFake();
  f.put(B, 'owner', ownerBytes());
  f.put(AB, 'owner', ownerBytes());
  f.put(B, 'alloc', utf8(ALLOC_INITIAL));
  f.put(B, 'ready', utf8(READY_RECORD));
  return f;
}

type Machine = Awaited<ReturnType<typeof machine>>;

/**
 * 一台本机:自己的 MemFs 与 data_dir,远端是共享的假 cloudflare。时钟可拨(`clock.t`);`hook` 在每个对象存储请求
 * 交给假 cloudflare 之前被调用(用于在某个请求处拨时钟)。
 */
async function machine(
  f: S3HttpFake,
  o: Shape & { env?: Record<string, string>; hook?: (r: PurgeHttpRequest) => void } = {},
) {
  const clock = { t: T0 };
  const send = (r: PurgeHttpRequest): Promise<HttpResponse> => {
    o.hook?.(r);
    return f.send(r);
  };
  const e = cliEnv({
    host: {
      env: o.env ?? ENV,
      objectSend: () => send,
      clock: { now: () => new Date(clock.t) },
    },
  });
  expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
  const local = e.mem.readText(CONFIG);
  e.mem.writeFile(CONFIG, toCloudflare(local, o), 0o600);
  return {
    e,
    clock,
    localYaml: local,
    run: (...argv: string[]) => e.run([...argv, '--config', CONFIG, '--json']),
  };
}

async function cfgOf(m: Machine) {
  const r = await settled(m.e.cfg());
  if (!r.ok) assert.fail(`${r.code ?? 'no_code'}: ${r.message}`);
  return r.value;
}

/** CLI 成功输出:先断言退出码与 stderr、stdout 非空,再解析。 */
function jsonOf<T = unknown>(r: { code: number; out: string; err: string }): T {
  expect(`${r.code}|${r.err}`).toBe('0|');
  expect(r.out).not.toBe('');
  return JSON.parse(r.out) as T;
}

type Released = { release_id: string; mirror?: string };

const remoteCurrent = (f: S3HttpFake): string | null => {
  const b = f.bytes(B, 'current');
  return b === undefined
    ? null
    : (JSON.parse(new TextDecoder().decode(b)) as { pointer: { release_id: string } }).pointer
        .release_id;
};

async function localCurrent(m: Machine): Promise<string | null> {
  const root = (await cfgOf(m)).storage.local.root;
  return m.e.mem.exists(`${root}/current`)
    ? (JSON.parse(m.e.mem.readText(`${root}/current`)) as { release_id: string }).release_id
    : null;
}

/** 假 cloudflare 两桶的全部键(判「零远端写」)。 */
const tree = (f: S3HttpFake): string => [...f.keys(B), '|', ...f.keys(AB)].join(',');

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

describe('kw build / pull 配置为 cloudflare(生产开门表与生产装配)', () => {
  it('build 发布到版本桶:远端指针 = 本次版本,本机镜像同版本,mirror: fresh;请求只发往账号推出的主机,只有 GET / PUT', async () => {
    const f = seeded();
    const a = await machine(f);
    const out = jsonOf<Released>(await a.run('build'));
    expect(out.mirror).toBe('fresh');
    expect(remoteCurrent(f)).toBe(out.release_id);
    expect(await localCurrent(a)).toBe(out.release_id);
    expect(f.keys(B).some((k) => k.startsWith(`releases/${out.release_id}/`))).toBe(true);
    expect(f.seen.length).toBeGreaterThan(0);
    expect(f.seen.every((r) => r.host === R2_HOST)).toBe(true);
    expect([...new Set(f.seen.map((r) => r.method))].sort()).toEqual(['GET', 'PUT']);
    // 授权桶只读(发布不写授权桶)
    expect(f.keys(AB)).toEqual(['owner']);
  });

  it('第二台机器:pull 装入远端版本;它的 build 带基版继续发布;第一台再 pull 跟上,再拉一次是 noop', async () => {
    const f = seeded();
    const a = await machine(f);
    const id1 = jsonOf<Released>(await a.run('build')).release_id;

    const b = await machine(f);
    expect(jsonOf(await b.run('pull'))).toEqual({ pull: 'installed', release_id: id1 });
    expect(await localCurrent(b)).toBe(id1);

    const id2 = jsonOf<Released>(await b.run('build')).release_id;
    expect(id2).not.toBe(id1);
    expect(remoteCurrent(f)).toBe(id2);

    expect(jsonOf(await a.run('pull'))).toEqual({ pull: 'installed', release_id: id2 });
    expect(jsonOf(await a.run('pull'))).toEqual({ pull: 'noop', release_id: id2 });
  });

  it('远端还没有版本:pull -> empty;status -> 9(release: none)', async () => {
    const a = await machine(seeded());
    expect(jsonOf(await a.run('pull'))).toEqual({ pull: 'empty' });
    expect((await a.run('status')).code).toBe(9);
  });

  it('镜像读者:status 与 mcp 读到远端装来的版本', async () => {
    const f = seeded();
    const a = await machine(f);
    const id = jsonOf<Released>(await a.run('build')).release_id;
    expect(jsonOf<Released>(await a.run('status')).release_id).toBe(id);
    const io = ioOf([INIT]);
    a.e.host.mcpIo = io.io;
    const m = await a.e.run(['mcp', '--release', id, '--config', CONFIG]);
    expect(`${m.code}|${m.err}`).toBe('0|');
    const reply = JSON.parse(io.out.join('').trim().split('\n')[0] ?? '{}') as Record<
      string,
      unknown
    >;
    expect([Object.hasOwn(reply, 'result'), Object.hasOwn(reply, 'error')]).toEqual([true, false]);
  });

  it('status --remote 与 remote-purge 经生产开门表:读到未撤销,清除到 purged', async () => {
    const f = seeded();
    const a = await machine(f);
    jsonOf<Released>(await a.run('build'));
    expect(jsonOf(await a.e.run(['status', '--remote', '--config', CONFIG]))).toEqual({
      purge: 'not_revoked',
    });
    const p = await a.e.run([
      'remote-purge',
      '--confirm',
      'demo',
      '--writers-stopped',
      '--config',
      CONFIG,
      '--json',
    ]);
    expect(`${p.code}|${p.err}`).toBe('0|');
    expect(JSON.parse(p.out)).toMatchObject({ purge: 'purged', residue: 0 });
    expect(f.keys(B)).toEqual(['owner', 'revoked']);
  });
});

describe('连接前的拒绝:零请求、零远端写', () => {
  it('缺 storage 审批 -> build / pull 都 E_APPROVAL_MISSING;pull 不建本机镜像目录(M-WIRE-PULL-GATE-FIRST)', async () => {
    const f = seeded();
    const before = tree(f);
    const a = await machine(f, { approval: false });
    const cfg = await cfgOf(a);
    const p = await a.run('pull');
    expect([p.code, p.err.includes('E_APPROVAL_MISSING')]).toEqual([3, true]);
    expect(a.e.mem.exists(cfg.storage.local.root)).toBe(false);
    expect(a.e.mem.exists(`${cfg.paths.data_dir}/state`)).toBe(false);
    const b = await a.run('build');
    expect([b.code, b.err.includes('E_APPROVAL_MISSING')]).toEqual([3, true]);
    expect(f.seen).toEqual([]);
    expect(tree(f)).toBe(before);
  });

  it('同编号的 export 审批不顶替 storage -> build / pull 都 E_APPROVAL_DESTINATION,零请求', async () => {
    const f = seeded();
    const a = await machine(f, { approval: 'export' });
    for (const cmd of ['pull', 'build']) {
      const r = await a.run(cmd);
      expect([r.code, r.err.includes('E_APPROVAL_DESTINATION')], cmd).toEqual([3, true]);
    }
    expect(f.seen).toEqual([]);
  });

  it('缺账号变量 -> build / pull / status 都 E_CONFIG_HALF(退出码 2),零请求,镜像目录未建', async () => {
    const f = seeded();
    const env = { ...ENV };
    delete env['KW_CF_ACCOUNT'];
    const a = await machine(f, { env });
    const cfg = await cfgOf(a);
    for (const cmd of ['build', 'pull', 'status']) {
      const r = await a.run(cmd);
      expect([r.code, r.err.includes('E_CONFIG_HALF')], cmd).toEqual([2, true]);
    }
    expect(a.e.mem.exists(cfg.storage.local.root)).toBe(false);
    expect(f.seen).toEqual([]);
  });

  it('发布者对象凭证未就绪(键未配 / 变量缺)-> build / pull 都 E_BACKEND_CREDENTIAL,零请求', async () => {
    const f = seeded();
    const noKeys = await machine(f, { pair: false });
    const env = { ...ENV };
    delete env['KW_CF_PV'];
    const noVar = await machine(f, { env });
    for (const m of [noKeys, noVar])
      for (const cmd of ['pull', 'build']) {
        const r = await m.run(cmd);
        expect([r.code, r.err.includes('E_BACKEND_CREDENTIAL')], cmd).toEqual([3, true]);
      }
    expect(f.seen).toEqual([]);
  });

  it('M-WIRE-REAL-REMOTE-EARLY:真语料 + cloudflare 的 build -> E_BACKEND_UNAVAILABLE{real_corpus},先于闸读取材料;零请求', async () => {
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
    const f = seeded();
    const e = cliEnv({ host: { env: ENV, objectSend: () => f.send } });
    e.mem.writeFile(CONFIG, y);
    const r = await e.run([
      'build',
      '--config',
      CONFIG,
      '--run-id',
      'run-cf',
      '--registry-root',
      '/reg-cf',
    ]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_BACKEND_UNAVAILABLE');
    expect(r.err).toContain('real_corpus');
    expect(r.err).not.toContain('pins');
    expect(f.seen).toEqual([]);
  });
});

describe('§20.9 再核:上传前与每次提交发送前', () => {
  const isPut = (r: PurgeHttpRequest, prefix: string): boolean =>
    r.method === 'PUT' && r.path.startsWith(`/${B}/${prefix}`);

  // MUTATION-ANCHOR(测试侧): M-APPR-BEFORE-COMMIT(cloudflare 生产装配)
  it('版本对象上传之后、提交之前审批到期 -> 提交前拒(E_APPROVAL_DESTINATION),指针未写', async () => {
    const f = seeded();
    let m: Machine | null = null;
    const a = await machine(f, {
      hook: (r) => {
        if (m !== null && isPut(r, 'releases/')) m.clock.t = AFTER_EXPIRY;
      },
    });
    m = a;
    const r = await a.run('build');
    expect([r.code, r.err.includes('E_APPROVAL_DESTINATION')]).toEqual([3, true]);
    expect(f.keys(B).some((k) => k.startsWith('releases/'))).toBe(true);
    expect(f.bytes(B, 'current')).toBeUndefined();
    expect(f.seen.filter((x) => x.method === 'PUT' && x.path === `/${B}/current`)).toEqual([]);
  });

  // MUTATION-ANCHOR(测试侧): M-APPR-BEFORE-CONNECT(上传前的准入,cloudflare 生产装配)
  it('构建前的闸之后、上传之前审批到期 -> 准入拒(E_APPROVAL_DESTINATION),零版本对象写', async () => {
    const f = seeded();
    let m: Machine | null = null;
    const a = await machine(f, {
      hook: (r) => {
        if (m !== null && isPut(r, 'alloc')) m.clock.t = AFTER_EXPIRY;
      },
    });
    m = a;
    const r = await a.run('build');
    expect([r.code, r.err.includes('E_APPROVAL_DESTINATION')]).toEqual([3, true]);
    // 分配写了(闸之后、准入之前);版本对象与指针一个都没写
    expect(f.seen.some((x) => x.method === 'PUT' && x.path === `/${B}/alloc`)).toBe(true);
    expect(f.keys(B).some((k) => k.startsWith('releases/'))).toBe(false);
    expect(f.bytes(B, 'current')).toBeUndefined();
  });
});

describe('镜像来源核对(M-RS-MIRROR-ORIGIN 的 cloudflare 生产接线)', () => {
  it('从 local 切到 cloudflare 后 status -> E_STORE_CORRUPT{mirror_foreign},mcp 不进入循环,pull 报同一原因', async () => {
    const f = seeded();
    const m = await machine(f);
    m.e.mem.writeFile(CONFIG, m.localYaml, 0o600);
    const id = jsonOf<Released>(await m.run('build')).release_id;
    m.e.mem.writeFile(CONFIG, toCloudflare(m.localYaml), 0o600);
    const s = await m.run('status');
    expect([s.code, s.err.includes('E_STORE_CORRUPT'), s.err.includes('mirror_foreign')]).toEqual([
      7,
      true,
      true,
    ]);
    const io = ioOf([INIT]);
    m.e.host.mcpIo = io.io;
    const r = await m.e.run(['mcp', '--release', id, '--config', CONFIG]);
    expect([r.code, r.err.includes('mirror_foreign')]).toEqual([7, true]);
    expect(io.out).toEqual([]);
    // status 与 mcp 读本机副本,零请求
    expect(f.seen).toEqual([]);
    // pull 连上之后、写本机之前核来源:本机目录里是 local 时期的版本 -> 同一原因,本机版本不变
    const p = await m.run('pull');
    expect([p.code, p.err.includes('mirror_foreign')]).toEqual([7, true]);
    expect(await localCurrent(m)).toBe(id);
    expect(f.keys(B).includes('current')).toBe(false);
  });
});
