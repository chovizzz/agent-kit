/**
 * KW6 6a3 `kw setup ssh <主机>`(§20.11 / §20.5 / I9):沿用 6c 步骤框架的同一组用例——从零、重跑零 apply 且字节不变、
 * `--check` 零写、冲突零写、逐步注入失败后续跑(fast-check);远端是进程内助手(真 `serveRemoteStore` + 远端 MemFs)。
 * 真 sshd 上的同组用例在 `test/sshd/`(重型)。
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { FsPort } from '../../src/ports/fs.js';
import { FrameDecoder } from '../../src/remote/protocol.js';
import { ALLOC_INITIAL, READY_RECORD, REMOTE_FILES, ownerRecord } from '../../src/remote/server.js';
import type { SpawnPort } from '../../src/remote/ssh-transport.js';
import { SSH_STEP_IDS } from '../../src/setup/ssh.js';
import { CONFIG, cliEnv } from '../helpers/cli-env.js';
import { holds } from '../helpers/prop.js';
import type { MemFs } from '../helpers/mem-fs.js';
import {
  REMOTE_DIR,
  REMOTE_PARENT,
  inprocSpawn,
  initMem,
  remoteDeps,
  remoteMachine,
} from '../helpers/ssh-inproc.js';

const HOST = 'store.example.invalid';
const DIR = CONFIG.slice(0, CONFIG.lastIndexOf('/'));

const yamlOf = (o: { corpus?: string; user?: boolean; backend?: string; dir?: string } = {}) =>
  [
    'version: 2',
    'project:',
    '  name: demo',
    `  corpus: ${o.corpus ?? 'fixture'}`,
    'storage:',
    `  backend: ${o.backend ?? 'ssh'}`,
    '  ssh:',
    `    host: ${HOST}`,
    '    port: 2222',
    ...(o.user === false ? [] : ['    user: kwpub']),
    `    dir: ${o.dir ?? REMOTE_DIR}`,
    '    approval_id: appr-ssh-1',
    '',
  ].join('\n');

type Cut = { op: string; name?: string } | null;

/** 远端机器 + 进程内助手;`cut` = 在该请求到达远端之前切断会话;`fs` 可换成带注入的代理。 */
function world(o: { yaml?: string; remote?: MemFs; exitCode?: number } = {}) {
  const remote = o.remote ?? remoteMachine();
  let remoteFs: FsPort = remote;
  let cut: Cut = null;
  const inner = inprocSpawn(() => remoteDeps(remoteFs), {
    exitCode: () => (o.exitCode === undefined ? null : o.exitCode),
  });
  const ops: string[] = [];
  const spawn: SpawnPort = (file, args, env) => {
    const p = inner.spawn(file, args, env);
    const dec = new FrameDecoder();
    return {
      ...p,
      write: (b) => {
        for (const f of dec.push(b)) {
          const op = String(f.header['op']);
          const name = f.header['name'] as string | undefined;
          ops.push(name === undefined ? op : `${op}:${name}`);
          if (cut !== null && cut.op === op && (cut.name === undefined || cut.name === name)) {
            cut = null;
            p.kill();
            return;
          }
        }
        p.write(b);
      },
    };
  };
  const e = cliEnv({ host: { sshPorts: () => ({ spawn }) } });
  e.mem.writeFile(CONFIG, o.yaml ?? yamlOf(), 0o600);
  e.mem.setMode(DIR, 0o700);
  return {
    e,
    remote,
    inner,
    ops,
    cutAt: (c: Cut) => (cut = c),
    setRemoteFs: (f: FsPort) => (remoteFs = f),
    run: (...extra: string[]) =>
      e.run([
        'setup',
        'ssh',
        ...(extra.includes('--no-host') ? [] : [HOST]),
        '--config',
        CONFIG,
        '--json',
        ...extra.filter((x) => x !== '--no-host'),
      ]),
  };
}

const outcomes = (out: string): string[] =>
  (JSON.parse(out) as { steps: Array<{ outcome: string }> }).steps.map((s) => s.outcome);

/** 远端树(路径 -> 模式 + 字节摘要),用于「零写」与「终态相同」。 */
function tree(fs: MemFs, root = REMOTE_PARENT): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of fs.walk(root)) {
    const p = `${root}/${rel.replace(/\/$/, '')}`;
    out[rel] = rel.endsWith('/')
      ? `d${fs.modeOf(p).toString(8)}`
      : `f${fs.modeOf(p).toString(8)}:${fs.readText(p)}`;
  }
  return out;
}

const WANT_OWNER = new TextDecoder().decode(ownerRecord('demo', 'fixture'));

describe('kw setup ssh(§20.11 / I9)', () => {
  it('从零:建目录 0700 -> owner -> 分配记录 -> ready;字节与夹具一致', async () => {
    const w = world();
    const r = await w.run();
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect((JSON.parse(r.out) as { steps: Array<{ id: string }> }).steps.map((s) => s.id)).toEqual([
      ...SSH_STEP_IDS,
    ]);
    expect(outcomes(r.out)).toEqual([
      'skipped',
      'skipped',
      'applied',
      'applied',
      'applied',
      'applied',
    ]);
    expect(w.remote.modeOf(REMOTE_DIR) & 0o777).toBe(0o700);
    expect(w.remote.list(REMOTE_DIR).sort()).toEqual(
      [REMOTE_FILES.alloc, REMOTE_FILES.owner, REMOTE_FILES.ready].sort(),
    );
    expect(w.remote.readText(`${REMOTE_DIR}/${REMOTE_FILES.owner}`)).toBe(WANT_OWNER);
    expect(w.remote.readText(`${REMOTE_DIR}/${REMOTE_FILES.alloc}`)).toBe(ALLOC_INITIAL);
    expect(w.remote.readText(`${REMOTE_DIR}/${REMOTE_FILES.ready}`)).toBe(READY_RECORD);
    // I9 次序:目录 -> owner -> alloc -> ready
    expect(w.ops.filter((o) => o.startsWith('setup_'))).toEqual([
      'setup_mkdir',
      'setup_put:owner',
      'setup_put:alloc',
      'setup_put:ready',
    ]);
    // 本机配置只读
    expect(w.e.mem.readText(CONFIG)).toBe(yamlOf());
    expect(w.e.mem.list(DIR)).toEqual(['kw.yaml']);
  });

  it('重跑:全部跳过、零 apply、远端字节不变;--check 零写', async () => {
    const w = world();
    expect((await w.run()).code).toBe(0);
    const before = tree(w.remote);
    w.ops.length = 0;
    const two = await w.run();
    expect(two.code).toBe(0);
    expect(outcomes(two.out)).toEqual(Array(6).fill('skipped'));
    expect(w.ops.filter((o) => o.startsWith('setup_'))).toEqual([]);
    expect(tree(w.remote)).toEqual(before);
    const chk = await w.run('--check');
    expect(chk.code).toBe(0);
    expect(tree(w.remote)).toEqual(before);
  });

  it('--check 从零:零写,退出码 3(E_SETUP_STEP)', async () => {
    const w = world();
    const before = tree(w.remote);
    const r = await w.run('--check');
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_SETUP_STEP');
    expect(r.err).toContain('docs/SETUP-ssh.md#ssh-dir');
    expect(outcomes(r.out)).toEqual([
      'skipped',
      'skipped',
      'missing',
      'missing',
      'missing',
      'missing',
    ]);
    expect(w.ops.filter((o) => o.startsWith('setup_'))).toEqual([]);
    expect(tree(w.remote)).toEqual(before);
  });

  it.each([
    [
      '别的项目的目录',
      (fs: MemFs) => initMem(fs, REMOTE_DIR, 'other', 'fixture'),
      'ssh.owner',
      'not_owned',
    ],
    // MUTATION-ANCHOR(测试侧): M-SETUP-SSH-CORPUS-CLASS
    [
      '同项目、别的语料类别',
      (fs: MemFs) => initMem(fs, REMOTE_DIR, 'demo', 'real'),
      'ssh.owner',
      'corpus_class',
    ],
    [
      '非空而无 owner',
      (fs: MemFs) => {
        fs.mkdirp(REMOTE_DIR, 0o700);
        fs.writeFile(`${REMOTE_DIR}/notes.txt`, 'x', 0o600);
      },
      'ssh.owner',
      'not_owned',
    ],
    [
      'owner 字节畸形',
      (fs: MemFs) => {
        fs.mkdirp(REMOTE_DIR, 0o700);
        fs.writeFile(`${REMOTE_DIR}/${REMOTE_FILES.owner}`, '{not json', 0o600);
      },
      'ssh.owner',
      'owner_shape',
    ],
    [
      'owner 缺 corpus_class 键',
      (fs: MemFs) => {
        fs.mkdirp(REMOTE_DIR, 0o700);
        fs.writeFile(
          `${REMOTE_DIR}/${REMOTE_FILES.owner}`,
          '{"project":"demo","proto":1,"v":1}',
          0o600,
        );
      },
      'ssh.owner',
      'corpus_class',
    ],
    [
      'ready 在而分配记录缺失(不补建)',
      (fs: MemFs) => {
        initMem(fs);
        fs.removeTree(`${REMOTE_DIR}/${REMOTE_FILES.alloc}`);
      },
      'ssh.alloc',
      'alloc_missing',
    ],
    [
      '祖先目录已是别的命名空间',
      (fs: MemFs) => initMem(fs, REMOTE_PARENT),
      'ssh.connect',
      'nested_dir',
    ],
    ['目录权限过宽', (fs: MemFs) => fs.mkdirp(REMOTE_DIR, 0o755), 'ssh.connect', 'dir_unsafe'],
    // 6r2(§20.13 第 8 条):撤销清除之后的目录只剩 owner 与 revoked,不复用、不续做
    // MUTATION-ANCHOR(测试侧): M-SETUP-SSH-REVOKED
    [
      '已撤销的命名空间',
      (fs: MemFs) => {
        initMem(fs);
        fs.removeTree(`${REMOTE_DIR}/${REMOTE_FILES.alloc}`);
        fs.removeTree(`${REMOTE_DIR}/${REMOTE_FILES.ready}`);
        fs.writeFile(
          `${REMOTE_DIR}/${REMOTE_FILES.revoked}`,
          '{"at":"2026-06-01T08:00:00.000Z","project":"demo","v":1}',
          0o600,
        );
      },
      'ssh.owner',
      'revoked',
    ],
    // 归属结论不是「完成」时不因撤销记录改报 revoked
    // MUTATION-ANCHOR(测试侧): M-SETUP-SSH-REVOKED
    [
      '别的项目且已撤销',
      (fs: MemFs) => {
        initMem(fs, REMOTE_DIR, 'other', 'fixture');
        fs.writeFile(
          `${REMOTE_DIR}/${REMOTE_FILES.revoked}`,
          '{"at":"2026-06-01T08:00:00.000Z","project":"other","v":1}',
          0o600,
        );
      },
      'ssh.owner',
      'not_owned',
    ],
    [
      '别的语料类别且已撤销',
      (fs: MemFs) => {
        initMem(fs, REMOTE_DIR, 'demo', 'real');
        fs.writeFile(
          `${REMOTE_DIR}/${REMOTE_FILES.revoked}`,
          '{"at":"2026-06-01T08:00:00.000Z","project":"demo","v":1}',
          0o600,
        );
      },
      'ssh.owner',
      'corpus_class',
    ],
  ])('冲突(%s):零写,退出码 3', async (_n, setup, step, reason) => {
    const remote = remoteMachine();
    setup(remote);
    const w = world({ remote });
    const before = tree(remote);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('E_SETUP_STEP');
    const f = (JSON.parse(r.out) as { steps: Array<{ id: string; outcome: string }> }).steps;
    expect(f.find((s) => s.outcome === 'conflict')?.id).toBe(step);
    expect(r.err).toContain(`docs/SETUP-ssh.md#${step.replace('.', '-')}`);
    // MUTATION-ANCHOR(测试侧): M-SETUP-SSH-ALLOC-NORESET
    expect(w.ops.filter((o) => o.startsWith('setup_'))).toEqual([]);
    expect(tree(remote)).toEqual(before);
    expect(r.err).toContain(`"reason":"${reason}"`);
    expect(r.err).toContain(`"step":"${step}"`);
  });

  it('冲突的 reason 是固定枚举词(不回显远端内容)', async () => {
    const remote = remoteMachine();
    initMem(remote, REMOTE_DIR, 'demo', 'real');
    const w = world({ remote });
    const r = await w.run();
    expect(r.err).toMatch(/E_SETUP_STEP/);
    expect(r.out + r.err).not.toContain('"real"');
    expect(r.out + r.err).not.toContain(REMOTE_DIR);
    expect(r.out + r.err).not.toContain(HOST);
  });

  it.each([
    ['命令行主机与配置不符', { argHost: 'other.example.invalid' }, 'host_mismatch'],
    ['未给主机', { argHost: null }, 'host_arg_missing'],
    ['user 缺失', { yaml: yamlOf({ user: false }) }, 'user_missing'],
    ['后端不是 ssh', { yaml: yamlOf({ backend: 'local' }) }, 'backend_not_ssh'],
    ['目录形状不合', { yaml: yamlOf({ dir: '/srv/kw/../x' }) }, 'ssh_shape'],
  ])('配置步冲突(%s):零连接', async (_n, o, reason) => {
    const w = world('yaml' in o ? { yaml: o.yaml } : {});
    const argv =
      'argHost' in o
        ? ['setup', 'ssh', ...(o.argHost === null ? [] : [o.argHost]), '--config', CONFIG, '--json']
        : ['setup', 'ssh', HOST, '--config', CONFIG, '--json'];
    const r = await w.e.run(argv);
    expect(r.code).toBe(3);
    const steps = (JSON.parse(r.out) as { steps: Array<{ id: string; outcome: string }> }).steps;
    expect(steps[0]).toEqual({ id: 'ssh.config', outcome: 'conflict' });
    // MUTATION-ANCHOR(测试侧): M-SETUP-SSH-HOST-ARG
    expect(w.inner.argv).toEqual([]);
    expect(r.err).toContain('docs/SETUP-ssh.md#ssh-config');
    expect(r.err).toContain(`"reason":"${reason}"`);
  });

  it('配置文件他人可写:冲突,零连接', async () => {
    const w = world();
    w.e.mem.setMode(CONFIG, 0o666);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('"reason":"config_unsafe_path"');
    // MUTATION-ANCHOR(测试侧): M-SETUP-SSH-CONFIG-TRUSTED
    expect(w.inner.argv).toEqual([]);
  });

  it.each([
    ['ssh 自身失败(255)', 255, 'connect'],
    ['远端无 kw(127)', 127, 'remote_kw'],
  ])('%s -> ssh.connect 冲突,零写', async (_n, code, reason) => {
    const w = world({ exitCode: code });
    const before = tree(w.remote);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(outcomes(r.out)[1]).toBe('conflict');
    expect(r.err).toContain(`"reason":"${reason}"`);
    expect(tree(w.remote)).toEqual(before);
  });

  it.each(['setup_mkdir', 'setup_put:owner', 'setup_put:alloc', 'setup_put:ready'])(
    '会话在 %s 到达远端前断开:本次失败,重跑续完,终态与不中断一致',
    async (at) => {
      const clean = world();
      expect((await clean.run()).code).toBe(0);
      const want = tree(clean.remote);
      const w = world();
      const [op, name] = at.split(':');
      w.cutAt(name === undefined ? { op: op as string } : { op: op as string, name });
      const one = await w.run();
      expect(one.code).toBe(3);
      expect(outcomes(one.out)).toContain('failed');
      const two = await w.run();
      expect(two.code).toBe(0);
      expect(tree(w.remote)).toEqual(want);
    },
  );

  it('属性:远端任一写类文件操作处失败后重跑,三份记录与不中断一致,多出的只有认领临时文件(fast-check)', async () => {
    const clean = world();
    expect((await clean.run()).code).toBe(0);
    const want = tree(clean.remote);
    const WRITES = ['mkdir', 'open', 'write', 'fsync', 'link', 'rename', 'chmod', 'fsyncDir'];
    // 不中断时远端写类调用的总数(注入点的取值范围)
    const counted = world();
    let total = 0;
    counted.setRemoteFs(
      new Proxy(counted.remote as FsPort, {
        get(t, k) {
          const v = Reflect.get(t, k) as unknown;
          if (typeof v !== 'function') return v;
          return (...a: unknown[]) => {
            if (WRITES.includes(String(k)) && !(k === 'open' && a[1] === 'read')) total++;
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        },
      }),
    );
    expect((await counted.run()).code).toBe(0);
    expect(total).toBeGreaterThan(5);
    await holds(
      fc.asyncProperty(fc.integer({ min: 1, max: total }), async (nth) => {
        const w = world();
        let n = 0;
        w.setRemoteFs(
          new Proxy(w.remote as FsPort, {
            get(t, k) {
              const v = Reflect.get(t, k) as unknown;
              if (typeof v !== 'function') return v;
              return (...a: unknown[]) => {
                if (WRITES.includes(String(k)) && !(k === 'open' && a[1] === 'read') && ++n === nth)
                  return Promise.reject(new Error('interrupted'));
                return (v as (...x: unknown[]) => unknown).apply(t, a);
              };
            },
          }),
        );
        await w.run();
        expect(n).toBeGreaterThanOrEqual(nth);
        w.setRemoteFs(w.remote);
        const again = await w.run();
        expect(again.code).toBe(0);
        const got = tree(w.remote);
        const extra = Object.keys(got).filter((k) => !(k in want));
        expect(
          extra.every((k) =>
            /^demo\/\.owner\.tmp-[A-Za-z0-9]+$|^demo\/\.(alloc\.json|ready)\.tmp-[A-Za-z0-9]+$/.test(
              k,
            ),
          ),
        ).toBe(true);
        for (const k of Object.keys(want)) expect(got[k], k).toBe(want[k]);
        // 再跑一次:零 apply
        w.ops.length = 0;
        expect(outcomes((await w.run()).out)).toEqual(Array(6).fill('skipped'));
      }),
      { numRuns: 40, seed: 20261222 },
    );
  });
});
