/**
 * KW6 6a2 连接前的闸(§20.0 开门表与真语料、§20.8 次序、§20.9 存放审批、凭证)与归属 / 类别(I9、§20.13 第 3 条)。
 * 每条负例都断言内存目标的端口调用为零(零连接),版本内容写为零。
 */
import { describe, expect, it } from 'vitest';
import { checkStorageApproval } from '../../src/approval/check.js';
import { OPEN_BACKENDS, assertBackendOpen } from '../../src/cli/backends.js';
import { cmdPull } from '../../src/cli/pull.js';
import { EXIT_CODE_OF, KwError, exitCodeOf } from '../../src/ports/errors.js';
import { assertCorpusClass } from '../../src/remote/resolve.js';
import {
  normalizeEndpoint,
  normalizeStorageEndpoint,
  splitEndpoint,
} from '../../src/util/endpoint.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { remoteEnv } from '../helpers/remote-env.js';
import { MEM_ACCOUNT, MEM_ENDPOINT, RemoteMem, storageApproval } from '../helpers/remote-mem.js';

const NOW = new Date('2026-06-01T08:00:00Z');
const DEST = { adapter: 'ssh', endpoint: MEM_ENDPOINT, account: MEM_ACCOUNT };
const codeOf = async (
  p: Promise<unknown>,
): Promise<{ code?: string; detail?: Record<string, unknown> }> =>
  p.then(
    () => ({ code: 'NO_ERROR' }),
    (e: unknown) =>
      e instanceof KwError ? { code: e.code, detail: e.detail } : { code: String(e) },
  );

/** 三个入口(发布、拉取、构建内准备)对同一份配置都在连接前拒,端口调用为零。 */
async function refusedEverywhere(
  o: Parameters<typeof remoteEnv>[0],
  code: string,
  reason?: string,
): Promise<void> {
  const r = remoteEnv(o);
  const pub = await r.publisher().publish(await r.req(1, 0, null));
  expect(pub).toMatchObject({ kind: 'aborted', code });
  const pulled = await codeOf(r.pull());
  expect(pulled.code).toBe(code);
  const prepared = await codeOf(r.hooks().prepare(null));
  expect(prepared.code).toBe(code);
  if (reason !== undefined) expect(prepared.detail).toMatchObject({ reason });
  expect(r.mem.calls).toEqual([]);
  expect(r.mem.objects.size).toBe(0);
}

describe('§20.0 开门表', () => {
  // 6b3 开门:三个后端都在表里,已没有「仍未开门」的真后端;表外后端用测试装配的假后端名(`nas`)证明仍拒
  it('生产常量表为 local、ssh、cloudflare(6b3 开门),不可改;表外后端(假名)-> E_BACKEND_UNAVAILABLE', () => {
    expect(OPEN_BACKENDS).toEqual(['local', 'ssh', 'cloudflare']);
    expect(Object.isFrozen(OPEN_BACKENDS)).toBe(true);
    for (const b of ['local', 'ssh', 'cloudflare'] as const)
      expect(() => assertBackendOpen(b)).not.toThrow();
    expect(() => assertBackendOpen('nas' as never)).toThrow(
      expect.objectContaining({ code: 'E_BACKEND_UNAVAILABLE', detail: { backend: 'nas' } }),
    );
  });
  it('远端编排按注入的表开门:表里没有该后端 -> E_BACKEND_UNAVAILABLE,零连接', async () => {
    await refusedEverywhere({ open: ['local'] }, 'E_BACKEND_UNAVAILABLE');
    await refusedEverywhere({ open: ['local', 'cloudflare'] }, 'E_BACKEND_UNAVAILABLE');
  });
  it('kw pull:local 后端无远端可拉 -> E_REFUSED;后端在开门表之外(假名)-> E_BACKEND_UNAVAILABLE', async () => {
    const h = cliEnv().host;
    const none = (): void => undefined;
    await expect(
      cmdPull(h, { storage: { backend: 'local' } } as never, none),
    ).rejects.toMatchObject({
      code: 'E_REFUSED',
      detail: { reason: 'pull_local_backend' },
    });
    await expect(cmdPull(h, { storage: { backend: 'nas' } } as never, none)).rejects.toMatchObject({
      code: 'E_BACKEND_UNAVAILABLE',
      detail: { backend: 'nas' },
    });
    const e = cliEnv();
    expect((await e.run(['init', '--name', 'demo', '--fixture'])).code).toBe(0);
    const r = await e.run(['pull', '--config', CONFIG]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_REFUSED');
  });
});

describe('§20.0 只发合成语料', () => {
  it('M-RS-REAL-CONFIG:project.corpus = real -> real_corpus,零连接', async () => {
    await refusedEverywhere({ corpus: 'real' }, 'E_BACKEND_UNAVAILABLE', 'real_corpus');
  });
  it('M-RS-REAL-SNAPSHOT:当前配置是合法夹具,但参与发布的快照清单是真语料 -> real_corpus,零连接', async () => {
    const r = remoteEnv();
    const s = await r.e.snap(1);
    const realManifest = { ...s.manifest, corpus: 'real' as const };
    const got = await codeOf(r.hooks().prepare(realManifest));
    expect(got).toMatchObject({ code: 'E_BACKEND_UNAVAILABLE', detail: { reason: 'real_corpus' } });
    expect(r.mem.calls).toEqual([]);
    // 夹具快照照常放行(对照)
    await r.hooks().prepare(s.manifest);
    expect(r.mem.calls.length).toBeGreaterThan(0);
  });
});

describe('§20.9 存放审批:先按编号取唯一记录,再判定;负例逐条独立且零连接', () => {
  const cases: Array<[string, Parameters<typeof remoteEnv>[0], string]> = [
    ['缺记录', { approvals: [] }, 'E_APPROVAL_MISSING'],
    ['没有该 approval_id', { approvalId: 'st-x' }, 'E_APPROVAL_MISSING'],
    [
      '过期',
      { approvals: [storageApproval({ expires_at: '2026-06-01T08:00:00Z' })] },
      'E_APPROVAL_DESTINATION',
    ],
    [
      '换主机',
      { approvals: [storageApproval({ endpoint: 'ssh://other.example.invalid:22/srv/kw/demo' })] },
      'E_APPROVAL_DESTINATION',
    ],
    [
      '换端口',
      {
        approvals: [storageApproval({ endpoint: 'ssh://store.example.invalid:2222/srv/kw/demo' })],
      },
      'E_APPROVAL_DESTINATION',
    ],
    [
      '换目录',
      { approvals: [storageApproval({ endpoint: 'ssh://store.example.invalid:22/srv/kw/other' })] },
      'E_APPROVAL_DESTINATION',
    ],
    [
      '账号不符',
      { approvals: [storageApproval({ account: 'someone' })] },
      'E_APPROVAL_DESTINATION',
    ],
    ['类别缺一', { allowCategories: ['docs', 'notes'] }, 'E_APPROVAL_DESTINATION'],
    [
      '用途 export',
      { approvals: [storageApproval({ purpose: 'export' })] },
      'E_APPROVAL_DESTINATION',
    ],
    [
      '用途 extract',
      { approvals: [storageApproval({ purpose: 'extract' })] },
      'E_APPROVAL_DESTINATION',
    ],
    [
      '另一后端的记录',
      {
        approvals: [
          storageApproval({
            adapter: 'cloudflare',
            endpoint: 'https://acct.store.example.test/kw-demo',
          }),
        ],
      },
      'E_APPROVAL_DESTINATION',
    ],
  ];
  it.each(cases)('%s -> %s', async (_n, o, code) => {
    await refusedEverywhere(o, code);
  });

  it('M-APPR-ID-BOUND:同目的地两条记录换序,结果只取决于编号', () => {
    const good = storageApproval({ id: 'st-1' });
    const expired = storageApproval({ id: 'st-2', expires_at: '2026-01-01T00:00:00Z' });
    for (const list of [
      [good, expired],
      [expired, good],
    ]) {
      expect(checkStorageApproval(list, 'st-1', DEST, ['docs'], NOW)).toMatchObject({ ok: true });
      expect(checkStorageApproval(list, 'st-2', DEST, ['docs'], NOW)).toEqual({
        ok: false,
        code: 'E_APPROVAL_DESTINATION',
      });
    }
    // 编号对上的那条不合格时,不得退回到另一条合格记录
    expect(checkStorageApproval([expired, good], 'st-2', DEST, ['docs'], NOW).ok).toBe(false);
    // 编号重复 = 不唯一 -> 缺失
    expect(checkStorageApproval([good, { ...good }], 'st-1', DEST, ['docs'], NOW)).toEqual({
      ok: false,
      code: 'E_APPROVAL_MISSING',
    });
  });

  it('M-APPR-CATEGORIES-SNAPSHOT:快照清单里的来源类别不在 allow_categories -> 上传前拒,零连接', async () => {
    const r = remoteEnv({
      allowCategories: ['notes'],
      approvals: [storageApproval({ categories: ['notes'] })],
    });
    const out = await r.publisher().publish(await r.req(1, 0, null));
    expect(out).toMatchObject({ kind: 'aborted', code: 'E_APPROVAL_DESTINATION' });
    expect(r.mem.calls).toEqual([]);
  });

  it('目的地规范化:ssh 形状只给存放审批;HTTP 规范化对 ssh 一律不可连接', () => {
    expect(normalizeStorageEndpoint('ssh://Store.Example.Invalid/srv/kw/demo/')).toBe(MEM_ENDPOINT);
    expect(normalizeStorageEndpoint(MEM_ENDPOINT)).toBe(MEM_ENDPOINT);
    for (const bad of [
      'ssh://store.example.invalid:0/srv/x',
      'ssh://store.example.invalid:022/srv/x',
      'ssh://store.example.invalid:70000/srv/x',
      'ssh://-store.example.invalid/srv/x',
      MEM_ENDPOINT.replace('//', '//u@'),
      'ssh://store.example.invalid/srv/../x',
      'ssh://store.example.invalid/srv//x',
      'ssh://store.example.invalid/',
      'ssh://store.example.invalid',
      'ssh://store.example.invalid/srv/x y',
      'https://acct.store.example.test',
      'https://acct.store.example.test/a/b',
      'http://acct.store.example.test/bucket',
    ])
      expect(normalizeStorageEndpoint(bad), bad).toBeNull();
    expect(normalizeStorageEndpoint('https://acct.store.example.test/kw-demo')).toBe(
      'https://acct.store.example.test:443/kw-demo',
    );
    expect(normalizeEndpoint(MEM_ENDPOINT)).toBeNull();
    expect(splitEndpoint(MEM_ENDPOINT)).toBeNull();
  });
});

describe('§20.8 次序与凭证', () => {
  it('凭证未就绪 -> E_BACKEND_CREDENTIAL,零连接;审批先于凭证', async () => {
    await refusedEverywhere({ proc: { credentials: false } }, 'E_BACKEND_CREDENTIAL');
    await refusedEverywhere({ proc: { credentials: false }, approvals: [] }, 'E_APPROVAL_MISSING');
    await refusedEverywhere(
      { corpus: 'real', approvals: [] },
      'E_BACKEND_UNAVAILABLE',
      'real_corpus',
    );
    await refusedEverywhere({ open: ['local'], corpus: 'real' }, 'E_BACKEND_UNAVAILABLE');
  });
  it('新码的退出码:凭证未就绪为 3,存放端 IO 为 7', () => {
    expect(exitCodeOf('E_BACKEND_CREDENTIAL')).toBe(3);
    expect(exitCodeOf('E_BACKEND_IO')).toBe(7);
    expect(EXIT_CODE_OF.E_BACKEND_IO).toBe(new KwError('E_BACKEND_IO').exitCode);
  });
});

describe('I9 归属与 §20.13 第 3 条类别:在任何版本内容读写之前核', () => {
  const refusedAfterInit = async (mem: RemoteMem, code: string, reason: string) => {
    const r = remoteEnv({ mem });
    const out = await r.publisher().publish(await r.req(1, 0, null));
    expect(out).toMatchObject({ kind: 'aborted', code });
    const pulled = await codeOf(r.pull());
    expect(pulled).toMatchObject({ code, detail: { reason } });
    // 只读了归属记录:没有任何版本对象、指针、分配的读写
    expect([...new Set(mem.calls)]).toEqual(['readInit']);
    expect(mem.objects.size).toBe(0);
  };
  it('M-RC-CLASS-OWNER:owner 类别 real 而配置是 fixture -> corpus_class', async () => {
    await refusedAfterInit(
      new RemoteMem({ corpusClass: 'real' }),
      'E_BACKEND_UNAVAILABLE',
      'corpus_class',
    );
  });
  it('M-RC-CLASS-OWNER:owner 缺 corpus_class 键 / 取值不认识 -> corpus_class', async () => {
    await refusedAfterInit(
      new RemoteMem({ corpusClass: null }),
      'E_BACKEND_UNAVAILABLE',
      'corpus_class',
    );
    await refusedAfterInit(
      new RemoteMem({ corpusClass: 'mixed' }),
      'E_BACKEND_UNAVAILABLE',
      'corpus_class',
    );
  });
  it('M-RC-CLASS-SNAPSHOT:快照(或 pending)类别与 owner 不等 -> corpus_class', () => {
    expect(() => assertCorpusClass('fixture', 'fixture', 'real')).toThrow(
      expect.objectContaining({
        code: 'E_BACKEND_UNAVAILABLE',
        detail: { reason: 'corpus_class' },
      }),
    );
    expect(() => assertCorpusClass('real', 'real', 'fixture')).toThrow(
      expect.objectContaining({ code: 'E_BACKEND_UNAVAILABLE' }),
    );
    expect(() => assertCorpusClass('fixture', 'fixture', 'fixture')).not.toThrow();
    expect(() => assertCorpusClass('fixture', 'fixture')).not.toThrow();
  });
  it('未初始化 / 他项目 / 无 ready -> E_STORE_CORRUPT,只读归属', async () => {
    await refusedAfterInit(new RemoteMem({ setup: false }), 'E_STORE_CORRUPT', 'not_initialized');
    await refusedAfterInit(new RemoteMem({ project: 'other' }), 'E_STORE_CORRUPT', 'not_owned');
    const noReady = new RemoteMem();
    noReady.ready = false;
    await refusedAfterInit(noReady, 'E_STORE_CORRUPT', 'not_ready');
    const shape = new RemoteMem({
      owner: { v: 2, project: 'demo', proto: 1, corpus_class: 'fixture' },
    });
    await refusedAfterInit(shape, 'E_STORE_CORRUPT', 'owner_shape');
  });
});
