/**
 * KW7 7f 走通 cloudflare 分支(CONTRACT §21.14):开关与凭据闸、现场清理、输出扫描、安装产物探针。全部离线:
 * 不起容器、不连网、不要任何真凭据(取值全是合成的重复字符);子进程一律用显式最小环境,不继承本进程的环境变量。
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { adminS3Pair } from '../../src/object/cf-credentials.js';
import { createS3ObjectStore } from '../../src/object/s3.js';
import { uriEncode } from '../../src/object/sigv4.js';
import { cloudflareSteps } from '../../src/setup/cloudflare.js';
import { utf8 } from '../../src/util/hash.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { MemFs } from '../helpers/mem-fs.js';
import { spawnForLaunchTest, spawnNodeForCapture } from '../helpers/real-process.js';
import { WK } from '../object-real/worker-env.js';
import { BASH } from '../release/run-bash.js';
import { CF_SWITCH, CF_VARS, cfGate } from './walk/cf-gate.mjs';
import { CF_REVOKE_STEPS, CF_STEPS, setupResultProblem } from './walk/cf-result.mjs';
import { CF_SCENE, cleanScene, sceneAllowed, sceneGuard } from './walk/cf-scene.mjs';
import type { ScenePorts } from './walk/cf-scene.mjs';
import { withDerivedNeedles } from './walk/walk-scan.mjs';

const W = join(PKG_ROOT, 'test', 'install', 'walk');
const RUN = readFileSync(join(W, 'run.sh'), 'utf8');
const NAMES = Object.keys(CF_VARS);
const PATH_ENV = `${dirname(process.execPath)}:/usr/bin:/bin`;

/** 合成的管理令牌与它派生的对象签名值(运行时算,源码里没有长串)。 */
const ADMIN = `Tk_${'x9'.repeat(20)}`;
const DERIVED = createHash('sha256').update(ADMIN, 'utf8').digest('hex');
/** 子进程里自己算派生值再打印:派生值不进参数。 */
const PRINT_DERIVED =
  "require('crypto').createHash('sha256').update(process.env.KW_OBJ_REAL_ADMIN).digest('hex')";

type Run = { status: number | null; stdout: string; stderr: string };
/**
 * 经仓库的窄出口起真子进程(只许 node 与固定表里的 shell);环境由调用方给全。
 * `groupLimitMs`:子进程自成进程组,到点杀整组(孙进程还握着管道时只杀子进程收不到 `close`);须小于用例超时。
 */
const launch = (
  spawn: typeof spawnNodeForCapture,
  file: string,
  args: readonly string[],
  env: Record<string, string>,
  groupLimitMs?: number,
): Promise<Run> =>
  new Promise((resolve, reject) => {
    const c = spawn(file, [...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(groupLimitMs === undefined ? { timeout: 30_000 } : { detached: true }),
    });
    const kill = (): void => {
      // 没起来(无 pid)时不发信号:-0 会打到本进程组
      if (c.pid === undefined) return;
      try {
        process.kill(-c.pid, 'SIGKILL');
      } catch {
        /* 进程组已退出 */
      }
    };
    const timer = groupLimitMs === undefined ? undefined : setTimeout(kill, groupLimitMs);
    let stdout = '';
    let stderr = '';
    c.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    c.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    c.on('error', reject);
    c.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
const node = (args: readonly string[], env: Record<string, string>): Promise<Run> =>
  launch(spawnNodeForCapture, process.execPath, args, env);
const bash = (
  args: readonly string[],
  env: Record<string, string>,
  groupLimitMs?: number,
): Promise<Run> => {
  if (BASH === undefined) throw new Error('no bash in the fixed launch-test table');
  return launch(spawnForLaunchTest, BASH, args, env, groupLimitMs);
};
/** 闸拦住时脚本立刻退出;给到远小于用例超时(20 s)的上限,闸被绕过时以状态断言失败。 */
const GATE_LIMIT_MS = 12_000;

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kw-walk-cf-'));
  made.push(d);
  return d;
};

/** 每个变量一个形状合格、彼此可区分的合成值。 */
const goodValues = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(CF_VARS).map(([n, re], i) => {
      const c = 'abcdef'[i % 6] as string;
      const v = [c.repeat(32), c.repeat(64)].find((x) => re.test(x));
      if (v === undefined) throw new Error(`no synthetic value for ${n}`);
      return [n, v];
    }),
  );
const onEnv = (): Record<string, string> => ({ [CF_SWITCH]: '1', ...goodValues() });
const without = (env: Record<string, string>, name: string): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([k]) => k !== name));
const noValueIn = (text: string, env: Record<string, string>): void => {
  for (const n of NAMES) if (env[n] !== undefined) expect(text).not.toContain(env[n]);
};

describe('M-DIST-WALK-CF-SWITCH / -REQUIRED / -SHAPE:开关与凭据闸', () => {
  it('必填变量恰为这六个', () => {
    expect([...NAMES].sort()).toEqual([
      'KW_OBJ_REAL_ACCOUNT',
      'KW_OBJ_REAL_ADMIN',
      'KW_OBJ_REAL_WK_READ_ID',
      'KW_OBJ_REAL_WK_READ_SECRET',
      'KW_WALK_CF_PUBLISH_ID',
      'KW_WALK_CF_PUBLISH_SECRET',
    ]);
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-SWITCH
  it('开关没设或为空 -> off(即使凭据齐全);开关不是 1 -> bad', () => {
    expect(cfGate(goodValues())).toEqual({ kind: 'off' });
    expect(cfGate({ ...goodValues(), [CF_SWITCH]: '' })).toEqual({ kind: 'off' });
    expect(cfGate({ ...goodValues(), [CF_SWITCH]: 'true' })).toEqual({
      kind: 'bad',
      reason: 'switch_value',
      names: [CF_SWITCH],
    });
    expect(cfGate(onEnv())).toEqual({ kind: 'on' });
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-REQUIRED
  it.each(NAMES)('缺 %s(或为空)-> missing,只给变量名', (name) => {
    const want = { kind: 'bad', reason: 'missing', names: [name] };
    expect(cfGate(without(onEnv(), name))).toEqual(want);
    expect(cfGate({ ...onEnv(), [name]: '' })).toEqual(want);
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-SHAPE
  it.each(NAMES)('%s 带尾随空白 -> credential_shape', (name) => {
    const env = onEnv();
    const r = cfGate({ ...env, [name]: `${env[name] as string}\n` });
    expect(r).toEqual({ kind: 'bad', reason: 'credential_shape', names: [name] });
  });

  const gate = (env: Record<string, string>) =>
    node([join(W, 'cf-gate.mjs')], { PATH: PATH_ENV, ...env });

  it('命令行:off 退出 3、缺项与形状不对退出 1、齐全退出 0;输出里没有任何取值', async () => {
    const off = await gate(goodValues());
    expect(off.status).toBe(3);
    expect(off.stdout).toContain('SKIPPED');
    const miss = await gate(without(onEnv(), 'KW_WALK_CF_PUBLISH_ID'));
    expect(miss.status).toBe(1);
    expect(miss.stderr).toBe('[walk cf] FAIL missing: KW_WALK_CF_PUBLISH_ID\n');
    const shaped = { ...onEnv(), KW_OBJ_REAL_ADMIN: 'planted value with spaces' };
    const bad = await gate(shaped);
    expect(bad.status).toBe(1);
    // 原因码与变量名分开拼:连着写会被仓库脱敏扫描当成赋值
    expect(bad.stderr).toBe(['[walk cf] FAIL credential_shape', ' KW_OBJ_REAL_ADMIN\n'].join(':'));
    const on = await gate(onEnv());
    expect(on.status).toBe(0);
    for (const r of [off, miss, bad, on]) noValueIn(r.stdout + r.stderr, shaped);
  });
});

describe('M-DIST-WALK-CF-GATE-FIRST:run.sh cf 闸没过就什么都不做', () => {
  // docker 指向不存在的程序、TMPDIR 指向空目录:闸被挪走或删掉时会以别的方式失败,碰不到任何真东西
  const run = async (env: Record<string, string>) => {
    const scratch = temp();
    const r = await bash(
      [join(W, 'run.sh'), 'cf'],
      {
        PATH: PATH_ENV,
        TMPDIR: scratch,
        KW_WALK_DOCKER: join(scratch, 'no-such-docker'),
        ...env,
      },
      GATE_LIMIT_MS,
    );
    return { r, left: readdirSync(scratch) };
  };

  it('子进程上限:孙进程握着管道不退时,整组被杀,结局是没有退出码', async () => {
    const hang = '"$1" -e "setInterval(() => {}, 1000)" & wait';
    const r = await bash(['-c', hang, 'hang', process.execPath], { PATH: PATH_ENV }, 500);
    expect(r.status).toBeNull();
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-GATE-FIRST
  it('开关没设:退出 3、SKIPPED、没有 PASS、临时目录里什么都没建', async () => {
    const { r, left } = await run(goodValues());
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('[walk cf] SKIPPED');
    expect(r.stdout + r.stderr).not.toContain('PASS');
    expect(left).toEqual([]);
  });

  it.each(NAMES)('开关开了但缺 %s:退出 1、点名缺项、没有 PASS', async (name) => {
    const env = without(onEnv(), name);
    const { r, left } = await run(env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`[walk cf] FAIL missing: ${name}`);
    expect(r.stdout + r.stderr).not.toContain('PASS');
    noValueIn(r.stdout + r.stderr, env);
    expect(left).toEqual([]);
  });

  it('cf 场景在第一个 node 进程之前清掉 Node 调试开关', () => {
    const unset = RUN.indexOf('unset NODE_DEBUG NODE_DEBUG_NATIVE NODE_OPTIONS');
    expect(unset).toBeGreaterThanOrEqual(0);
    expect(unset).toBeLessThan(RUN.indexOf('"$NODE" "$HERE/cf-gate.mjs"'));
  });

  it('脚本里闸排在建工作目录与打包之前', () => {
    const at = (s: string): number => {
      const i = RUN.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    const gate = at('"$NODE" "$HERE/cf-gate.mjs" || exit "$?"');
    expect(gate).toBeLessThan(at('WORK="$(mktemp -d'));
    expect(gate).toBeLessThan(at('npm pack --ignore-scripts'));
  });
});

describe('M-DIST-WALK-CF-XTRACE:跟踪开着时凭据不打到扫描之外', () => {
  const XTRACE_OFF = 'if [ "$SCEN" = cf ]; then { set +x; } 2>/dev/null; fi\n';

  /**
   * 把 run.sh 放进一棵只有桩的包目录,让它走过凭据赋值那一段,停在开场清现场(桩退出 1)。
   * `script` = run.sh 全文(对照用例传去掉关跟踪那一行的版本)。
   */
  const walkTree = (script: string) => {
    const root = temp();
    const write = (rel: string, text: string): string => {
      const p = join(root, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
      return p;
    };
    const walk = 'pkg/test/install/walk';
    const run = write(`${walk}/run.sh`, script);
    for (const f of ['cf-gate.mjs', 'cf-capture.mjs', 'walk-scan.mjs'])
      write(`${walk}/${f}`, readFileSync(join(W, f), 'utf8'));
    write(`${walk}/walk-steps.mjs`, '');
    write(`${walk}/cf-scene.mjs`, 'process.exitCode = 1;\n');
    write('pkg/dist/cli/bin.js', '');
    write('pkg/dist-worker/worker/index.js', '');
    write('pkg/scripts/pack-check.mjs', '');
    // sleep 立刻失败:心跳子壳随即结束,不留下占着输出管道的进程
    for (const [name, body] of [
      ['docker', 'exit 0'],
      ['sleep', 'exit 1'],
      [
        'npm',
        'while [ "$#" -gt 1 ]; do [ "$1" != --pack-destination ] || : >"$2/kw.tgz"; shift; done',
      ],
    ] as const)
      chmodSync(write(`bin/${name}`, `#!/bin/sh\n${body}\n`), 0o755);
    mkdirSync(join(root, 'tmp'));
    return { root, run };
  };

  const values = (): string[] => {
    const v = goodValues();
    return NAMES.map((n) => v[n] as string);
  };

  const start = async (script: string, how: 'bash -x' | 'SHELLOPTS') => {
    const t = walkTree(script);
    const env: Record<string, string> = {
      ...onEnv(),
      PATH: `${join(t.root, 'bin')}:${PATH_ENV}`,
      TMPDIR: join(t.root, 'tmp'),
      KW_WALK_DOCKER: join(t.root, 'bin', 'docker'),
    };
    if (how === 'SHELLOPTS') env['SHELLOPTS'] = 'xtrace';
    const r = await bash([...(how === 'bash -x' ? ['-x'] : []), t.run, 'cf'], env);
    return { status: r.status, text: r.stdout + r.stderr };
  };

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-XTRACE
  it.each(['bash -x', 'SHELLOPTS'] as const)('%s 启动:整段输出零命中', async (how) => {
    const r = await start(RUN, how);
    expect(r.status).toBe(1);
    // 确实走到了凭据赋值之后,且启动时跟踪是开着的
    expect(r.text).toContain('FAIL test account is not clean before the walk');
    expect(r.text).toContain('+ SCEN=cf');
    for (const v of values()) expect(r.text).not.toContain(v);
  });

  it.each(['bash -x', 'SHELLOPTS'] as const)('对照(%s):不关跟踪时同一装配能命中', async (how) => {
    expect(RUN).toContain(XTRACE_OFF);
    const r = await start(RUN.replace(XTRACE_OFF, ''), how);
    for (const v of values()) expect(r.text).toContain(v);
  });
});

const ACCOUNT = 'a'.repeat(32);
const OBJECT = `${['https', ''].join(':')}//objects.example.invalid`;
const API = `${['https', ''].join(':')}//api.cloudflare.com`;
const AT = { account: ACCOUNT, objectOrigin: OBJECT };
const BASE = `/client/v4/accounts/${ACCOUNT}`;
const req = (method: string, origin: string, path: string) => ({ method, origin, path });

describe('现场清理的目标闸', () => {
  it('固定资源名与真账号测试是同一组', () => {
    expect(CF_SCENE).toEqual(WK);
  });

  const allowed = [
    req('GET', API, `${BASE}/tokens/verify`),
    req('GET', API, '/client/v4/user/tokens/verify'),
    req('GET', API, `${BASE}/workers/scripts/${CF_SCENE.worker}/settings`),
    req('DELETE', API, `${BASE}/workers/scripts/${CF_SCENE.worker}`),
    req('GET', OBJECT, `/${CF_SCENE.bucket}?list-type=2`),
    req('GET', OBJECT, `/${CF_SCENE.authBucket}?list-type=2`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/owner`),
    req('DELETE', OBJECT, `/${CF_SCENE.authBucket}/tokens`),
    // 名字里连着两个点不是点段
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/backup..json`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/a/..b/c..`),
  ];
  const refused = [
    req('DELETE', OBJECT, '/other-bucket/owner'),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}-x/owner`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/owner?uploadId=1`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/../other-bucket/owner`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/..`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/a/%2e%2e`),
    // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-SCENE-SEGMENTS
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/%2e%2e/other-bucket/owner`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/%2E%2E/other-bucket/owner`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/.%2e/other-bucket/owner`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/./owner`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/a%2F..%2F..%2Fother-bucket`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/a\\b`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/%zz`),
    req('PUT', OBJECT, `/${CF_SCENE.bucket}/owner`),
    req('GET', OBJECT, `/${CF_SCENE.bucket}/owner`),
    req('DELETE', API, `${BASE}/workers/scripts/other-worker`),
    req('PUT', API, `${BASE}/workers/scripts/${CF_SCENE.worker}`),
    req('DELETE', API, `${BASE}/r2/buckets/${CF_SCENE.bucket}`),
    req('DELETE', API, `/client/v4/accounts/${'b'.repeat(32)}/workers/scripts/${CF_SCENE.worker}`),
    req('DELETE', `${['https', ''].join(':')}//other.example.invalid`, `/${CF_SCENE.bucket}/owner`),
  ];

  it.each(allowed)('放行:$method $path', (r) => {
    expect(sceneAllowed(AT, r)).toBe(true);
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-SCENE-GUARD
  it.each(refused)('拒且零发送:$method $origin $path', async (r) => {
    expect(sceneAllowed(AT, r)).toBe(false);
    const sent: unknown[] = [];
    const send = sceneGuard(async (x: typeof r) => sent.push(x), AT);
    await expect(send(r)).rejects.toThrow('request refused');
    expect(sent).toEqual([]);
  });

  it('带目录的对象键按清理端口的同一写法拼出的路径放行', () => {
    const path = `/${CF_SCENE.bucket}/${uriEncode('releases/r 1/pages/a.md', true)}`;
    expect(path.split('/').length).toBeGreaterThan(3);
    expect(sceneAllowed(AT, req('DELETE', OBJECT, path))).toBe(true);
  });

  it('放行的请求原样交给发送端', async () => {
    const sent: unknown[] = [];
    const first = allowed[0] as (typeof allowed)[number];
    await sceneGuard(async (x: typeof first) => sent.push(x), AT)(first);
    expect(sent).toEqual([first]);
  });
});

/** 生产派生出的对象凭证对(核验接口是假的)。 */
const pair = () =>
  adminS3Pair({
    adminValue: ADMIN,
    account: ACCOUNT,
    send: async () => ({
      status: 200,
      headers: {},
      body: utf8(
        JSON.stringify({ success: true, result: { id: 'c3'.repeat(16), status: 'active' } }),
      ),
    }),
  })();

describe('M-DIST-WALK-CF-SCENE-VERIFY:清理结论只看复核', () => {
  type Fake = ScenePorts & { keys: Map<string, string[]>; worker: boolean; deleted: string[] };
  const fake = (o: Partial<ScenePorts> = {}): Fake => {
    const f: Fake = {
      keys: new Map([
        [CF_SCENE.bucket, ['owner', 'releases/1']],
        [CF_SCENE.authBucket, ['tokens']],
      ]),
      worker: true,
      deleted: [],
      deleteWorker: async () => {
        f.worker = false;
        return 200;
      },
      workerStatus: async () => (f.worker ? 200 : 404),
      listKeys: async (b) => [...(f.keys.get(b) ?? [])],
      deleteKey: async (b, k) => {
        f.deleted.push(`${b}/${k}`);
        f.keys.set(
          b,
          (f.keys.get(b) ?? []).filter((x) => x !== k),
        );
        return 204;
      },
      ...o,
    };
    return f;
  };
  const fail = async (): Promise<never> => {
    throw new Error('offline');
  };

  it('删掉 Worker 与两个桶里的全部对象 -> clean', async () => {
    const f = fake();
    expect(await cleanScene(f)).toEqual({ keysLeft: 0, workerPresent: false, clean: true });
    expect(f.deleted).toHaveLength(3);
  });

  it('本来就是空的(删除回 404)-> clean', async () => {
    const f = fake({ deleteWorker: async () => 404, workerStatus: async () => 404 });
    f.keys.clear();
    expect((await cleanScene(f)).clean).toBe(true);
  });

  it.each([
    ['合法的空桶', '<KeyCount>0</KeyCount>', { keysLeft: 0, workerPresent: false, clean: true }],
    ['自闭合条目', '<Contents/>', { keysLeft: null, workerPresent: false, clean: false }],
    [
      'KeyCount 说还有',
      '<KeyCount>1</KeyCount>',
      { keysLeft: null, workerPresent: false, clean: false },
    ],
  ])('原始列举应答经生产解析到现场结论:%s', async (_n, body, want) => {
    const store = createS3ObjectStore(
      {
        origin: OBJECT,
        bucket: CF_SCENE.bucket,
        region: 'auto',
        ...(await pair()),
      },
      {
        send: async () => ({
          status: 200,
          headers: {},
          body: utf8(
            `<ListBucketResult>${body}<IsTruncated>false</IsTruncated></ListBucketResult>`,
          ),
        }),
        clock: { now: () => new Date(0) },
      },
    );
    const f = fake({ listKeys: () => store.list(''), workerStatus: async () => 404 });
    expect(await cleanScene(f)).toEqual(want);
  });

  it('单项删除失败不挡后面的,残留使结论为不干净', async () => {
    const f = fake();
    const del = f.deleteKey;
    f.deleteKey = async (b, k) => (k === 'owner' ? 403 : del(b, k));
    expect(await cleanScene(f)).toEqual({ keysLeft: 1, workerPresent: false, clean: false });
    expect(f.deleted).toHaveLength(2);
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-SCENE-VERIFY
  it.each([
    ['列举失败', { listKeys: fail }, { keysLeft: null, workerPresent: false }],
    ['Worker 状态查不到', { workerStatus: fail }, { keysLeft: 0, workerPresent: null }],
    ['Worker 状态是 500', { workerStatus: async () => 500 }, { keysLeft: 0, workerPresent: null }],
    ['Worker 还在', { workerStatus: async () => 200 }, { keysLeft: 0, workerPresent: true }],
  ])('%s -> 不干净', async (_n, o, want) => {
    expect(await cleanScene(fake(o))).toEqual({ ...want, clean: false });
  });
});

describe('M-DIST-WALK-CF-SCREEN:命令输出先在内存里扫,通过才落盘与显示', () => {
  const needle = 'c'.repeat(64);

  /** 经 cf-capture.mjs 跑一段 node 代码;返回退出状态与两个步骤文件的内容(没写 = null)。 */
  const capture = async (code: string, needles = needle, admin = ADMIN) => {
    const work = temp();
    const out = join(work, 'step.out');
    const err = join(work, 'step.err');
    const r = await node([join(W, 'cf-capture.mjs'), out, err, process.execPath, '-e', code], {
      PATH: PATH_ENV,
      KW_WALK_NEEDLES: needles,
      KW_OBJ_REAL_ADMIN: admin,
    });
    const files = readdirSync(work).sort();
    const read = (f: string): string | null =>
      files.includes(f) ? readFileSync(join(work, f), 'utf8') : null;
    return { r, files, out: read('step.out'), err: read('step.err') };
  };

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-SCREEN
  it.each(['stdout', 'stderr'])('%s 里有待查值 -> 97,两个文件都不写,终端零输出', async (stream) => {
    const c = await capture(`process.${stream}.write('value ' + 'c'.repeat(64))`);
    expect(c.r.status).toBe(97);
    expect(c.files).toEqual([]);
    expect(c.r.stdout + c.r.stderr).toBe('');
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-DERIVED
  it.each(['stdout', 'stderr'])(
    '%s 里只有派生的对象签名值 -> 97,两个文件都不写',
    async (stream) => {
      const c = await capture(`process.${stream}.write(${PRINT_DERIVED})`);
      expect(c.r.status).toBe(97);
      expect(c.files).toEqual([]);
      expect(c.r.stdout + c.r.stderr).toBe('');
    },
  );

  it('派生口径与生产一致:现场清理实际用的签名值就在待查值里', async () => {
    const p = await pair();
    expect(withDerivedNeedles([needle], ADMIN)).toEqual([needle, p.secretAccessKey]);
    expect(p.secretAccessKey).toBe(DERIVED);
  });

  it('没有管理令牌 -> 2,命令不跑', async () => {
    const c = await capture("process.stdout.write('ran')", needle, '');
    expect(c.r.status).toBe(2);
    expect(c.files).toEqual([]);
  });

  it('对照:干净输出写进两个文件,退出码照传', async () => {
    const c = await capture(
      "process.stdout.write('o'); process.stderr.write('e'); process.exit(5)",
    );
    expect([c.r.status, c.out, c.err]).toEqual([5, 'o', 'e']);
  });

  it.each([
    ['没有待查值', ''],
    ['待查值太短', 'short'],
  ])('%s -> 2,命令不跑', async (_n, needles) => {
    const c = await capture("process.stdout.write('ran')", needles);
    expect(c.r.status).toBe(2);
    expect(c.files).toEqual([]);
  });

  /** 只取 run.sh 里的这两个函数执行;`fail` 换成打印加退出。 */
  const viaRunSh = async (code: string, scen: string) => {
    const fns = ['capture', 'screened'].map((n) => {
      const body = new RegExp(`^${n}\\(\\) \\{\\n[\\s\\S]*?^\\}\\n`, 'm').exec(RUN)?.[0];
      expect(body, n).toBeDefined();
      return body as string;
    });
    const work = temp();
    const out = join(work, 'step.out');
    const script = [
      'set -euo pipefail',
      'fail() { echo "FAIL $*"; exit 1; }',
      ...fns,
      'set +e',
      'capture "$OUT" "$OUT.err" "$NODE" -e "$CODE" </dev/null',
      'rc=$?',
      'set -e',
      'screened "$rc"',
      'cat "$OUT"',
    ].join('\n');
    const r = await bash(['-c', script], {
      PATH: PATH_ENV,
      SCEN: scen,
      NODE: process.execPath,
      HERE: W,
      CF_NEEDLES: needle,
      KW_OBJ_REAL_ADMIN: ADMIN,
      OUT: out,
      CODE: code,
    });
    return { r, files: readdirSync(work) };
  };

  it('run.sh 的 cf 走内存扫描:命中即失败、零落盘、不带值;别的场景不扫', async () => {
    const code = "process.stdout.write('c'.repeat(64))";
    const hit = await viaRunSh(code, 'cf');
    expect(hit.r.status).toBe(1);
    expect(hit.r.stdout).toContain('FAIL credential or account id in command output');
    expect(hit.r.stdout + hit.r.stderr).not.toContain(needle);
    expect(hit.files).toEqual([]);
    expect((await viaRunSh(code, 'c1')).r.stdout).toBe(needle);
  });

  it('现场清理的输出也先扫:命中即失败、零落盘、终端没有值', async () => {
    const fns = ['capture', 'cf_scene'].map((n) => {
      const body = new RegExp(`^${n}\\(\\) \\{\\n[\\s\\S]*?^\\}\\n`, 'm').exec(RUN)?.[0];
      expect(body, n).toBeDefined();
      return body as string;
    });
    const here = temp();
    writeFileSync(join(here, 'cf-scene.mjs'), "process.stderr.write('c'.repeat(64));\n");
    for (const f of ['cf-capture.mjs', 'walk-scan.mjs', 'walk-plan.mjs'])
      writeFileSync(join(here, f), readFileSync(join(W, f)));
    const logs = temp();
    const script = [
      'set -euo pipefail',
      'say() { echo "SAY $*"; }',
      'show() { [ ! -s "$2" ] || cat "$2"; }',
      ...fns,
      'cf_scene || echo "rc=$?"',
    ].join('\n');
    const r = await bash(['-c', script], {
      PATH: PATH_ENV,
      SCEN: 'cf',
      NODE: process.execPath,
      HERE: here,
      PKG: here,
      LOGS: logs,
      CF_NEEDLES: needle,
      KW_OBJ_REAL_ADMIN: ADMIN,
    });
    expect(r.stdout).toContain('SAY credential or account id in cleanup output');
    expect(r.stdout).toContain('rc=1');
    expect(r.stdout + r.stderr).not.toContain(needle);
    expect(readdirSync(logs)).toEqual([]);
  });

  it('步骤与配置编辑的命令都经 capture,docker 输出不直接重定向进步骤文件', () => {
    expect(RUN.match(/^\s*capture "\$(base|WORK)[^\n]*"\$DOCKER" exec/gm)).toHaveLength(3);
    expect(RUN).not.toMatch(/mcp-probe\.mjs "\$cmd" >|sh -c "\$cmd" >/);
  });
});

describe('M-DIST-WALK-CF-PATHSCAN:收尾扫描连路径一起查,只报计数', () => {
  const needle = 'c'.repeat(64);
  const scan = (root: string, admin = ADMIN) =>
    node([join(W, 'walk-scan.mjs'), 'cfneedles', '--root', root], {
      PATH: PATH_ENV,
      KW_WALK_NEEDLES: needle,
      KW_OBJ_REAL_ADMIN: admin,
    });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-PATHSCAN
  it.each([
    ['空文件的文件名', (d: string) => writeFileSync(join(d, `k-${needle}`), '')],
    ['空目录名', (d: string) => mkdirSync(join(d, needle))],
    ['悬空链接的目标', (d: string) => symlinkSync(`/nowhere/${needle}`, join(d, 'link'))],
    ['文件内容', (d: string) => writeFileSync(join(d, 'f'), needle)],
    ['派生值做文件名', (d: string) => writeFileSync(join(d, DERIVED), '')],
  ])('值只出现在%s -> 判失败,输出不带路径与值', async (_n, plant) => {
    const d = temp();
    plant(d);
    const r = await scan(d);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^walk-scan: cfneedles files=\d+ hits=1\n$/);
    expect(r.stderr).toBe('');
  });

  it('对照:干净目录 -> 0', async () => {
    const d = temp();
    writeFileSync(join(d, 'f'), 'ok');
    const r = await scan(d);
    expect([r.status, r.stdout]).toEqual([0, 'walk-scan: cfneedles files=1 hits=0\n']);
  });

  it('读不到或缺管理令牌 -> 固定一行错误码,不带路径', async () => {
    for (const r of [await scan(join(temp(), needle)), await scan(temp(), '')]) {
      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe('walk-scan: cfneedles error\n');
    }
  });

  it('走通脚本的两处收尾扫描都用它,容器里只传变量名', () => {
    // c2 照旧用 `needles`,这里只看 cf() 一段
    const cf = /^cf\(\) \{\n[\s\S]*?^\}\n/m.exec(RUN)?.[0] ?? '';
    expect(cf.match(/walk-scan\.mjs"? cfneedles --root/g)).toHaveLength(2);
    expect(cf).not.toMatch(/walk-scan\.mjs"? needles /);
    expect(cf).toContain('-e KW_WALK_NEEDLES -e KW_OBJ_REAL_ADMIN "$C"');
  });
});

describe('M-DIST-WALK-CF-RESULT:setup 输出整份逐项核', () => {
  const stepIds = (kind: 'setup' | 'revoke'): string[] =>
    cloudflareSteps({
      fs: new MemFs(1000),
      uid: 1000,
      configPath: '/w/kw.yaml',
      env: {},
      now: () => new Date(0),
      mode: kind === 'setup' ? { kind } : { kind, recordId: 'r1' },
      ports: () => {
        throw new Error('not used');
      },
    }).steps.map((s) => s.id);
  const text = (steps: unknown[], token = 'r1'): string =>
    `token_id: ${token}\nsetup: cloudflare\nsteps: ${JSON.stringify(steps)}\n`;
  const rerun = () => CF_STEPS.map((id) => ({ id, outcome: 'skipped' }));
  const revoke = () =>
    CF_REVOKE_STEPS.map((id) => ({
      id,
      outcome: id === 'cloudflare.token' ? 'applied' : 'skipped',
    }));
  const REVOKE = { mode: 'revoke', tokenId: 'r1' } as const;

  it('步骤清单与生产装配的步骤逐项一致', () => {
    expect([...CF_STEPS]).toEqual(stepIds('setup'));
    expect([...CF_REVOKE_STEPS]).toEqual(stepIds('revoke'));
  });

  it('对照:合格输出通过', () => {
    expect(setupResultProblem(text(rerun()), { mode: 'rerun' })).toBeNull();
    expect(setupResultProblem(text(revoke()), REVOKE)).toBeNull();
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-RESULT
  it.each([
    [
      '有一步又改了',
      text(rerun().map((s, i) => (i === 3 ? { ...s, outcome: 'applied' } : s))),
      'step_outcome',
    ],
    [
      '未知结果词',
      text(rerun().map((s, i) => (i === 3 ? { ...s, outcome: 'in_progress' } : s))),
      'step_outcome',
    ],
    ['少一步', text(rerun().slice(1)), 'step_count'],
    ['步骤重复', text([...rerun().slice(0, 12), rerun()[0]]), 'step_id'],
    ['没有 steps 行', 'setup: cloudflare\n', 'steps_unreadable'],
  ])('第二遍:%s -> %s', (_n, out, why) => {
    expect(setupResultProblem(out, { mode: 'rerun' })).toBe(why);
  });

  it.each([
    ['令牌一步没执行', text(revoke().map((s) => ({ ...s, outcome: 'skipped' }))), 'step_outcome'],
    ['别的步骤执行了', text(revoke().map((s) => ({ ...s, outcome: 'applied' }))), 'step_outcome'],
    ['记录标识不是要撤销的那个', text(revoke(), 'r2'), 'token_id'],
  ])('撤销:%s -> %s', (_n, out, why) => {
    expect(setupResultProblem(out, REVOKE)).toBe(why);
  });

  it('走通脚本的第二遍与撤销都经这份判定', () => {
    expect(RUN).toContain('cf-result.mjs" rerun "$STEP_OUT"');
    expect(RUN).toContain('cf-result.mjs" revoke "$STEP_OUT" "$rec_id"');
  });
});

describe('M-DIST-WALK-BUNDLE-PROBE:安装好的包里读得到部署包', () => {
  /** 造一个只有探针用到的三个模块的假安装目录。`body` 是 `workerBundleFrom` 返回的读取函数体。 */
  const probe = (body: string) => {
    const root = temp();
    const write = (rel: string, text: string): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    write('package.json', '{"type":"module"}\n');
    write('dist/cli/setup.js', `export const workerBundleFrom = () => async () => { ${body} };\n`);
    write('dist/setup/worker-bundle.js', "export const WORKER_BUNDLE_DIR = 'dist-worker';\n");
    write('dist/fs/node-fs.js', 'export class NodeFs {}\n');
    return node([join(W, 'bundle-probe.mjs'), root], { PATH: PATH_ENV });
  };

  it('读全 -> 退出 0,只报入口与模块数', async () => {
    const r = await probe("return { main: 'worker/index.js', modules: [1, 2] };");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('bundle-probe: main=worker/index.js modules=2\n');
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-BUNDLE-PROBE
  it.each([
    ['没有部署包', 'return null;', 'missing'],
    ['部署包不完整', "throw new Error('worker_bundle_invalid');", 'worker_bundle_invalid'],
    ['别的错误不带原文', "throw new Error('some local detail');", 'failed'],
  ])('%s -> 退出 1', async (_n, body, why) => {
    const r = await probe(body);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`bundle-probe: ${why}\n`);
    expect(r.stdout).toBe('');
  });

  it('走通脚本在 c1 与 cf 的安装步之后都跑探针', () => {
    expect(RUN.match(/install\) probe_bundle "\$C" ;;/g)).toHaveLength(2);
  });
});
