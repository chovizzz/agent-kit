/**
 * KW7 7f 走通 cloudflare 分支(CONTRACT §21.14):开关与凭据闸、现场清理、输出扫描、安装产物探针。全部离线:
 * 不起容器、不连网、不要任何真凭据(取值全是合成的重复字符);子进程一律用显式最小环境,不继承本进程的环境变量。
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { uriEncode } from '../../src/object/sigv4.js';
import { cloudflareSteps } from '../../src/setup/cloudflare.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { MemFs } from '../helpers/mem-fs.js';
import { WK } from '../object-real/worker-env.js';
import { CF_SWITCH, CF_VARS, cfGate } from './walk/cf-gate.mjs';
import { CF_REVOKE_STEPS, CF_STEPS, setupResultProblem } from './walk/cf-result.mjs';
import { CF_SCENE, cleanScene, sceneAllowed, sceneGuard } from './walk/cf-scene.mjs';
import type { ScenePorts } from './walk/cf-scene.mjs';

const W = join(PKG_ROOT, 'test', 'install', 'walk');
const RUN = readFileSync(join(W, 'run.sh'), 'utf8');
const NAMES = Object.keys(CF_VARS);
const PATH_ENV = `${dirname(process.execPath)}:/usr/bin:/bin`;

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
    spawnSync(process.execPath, [join(W, 'cf-gate.mjs')], {
      encoding: 'utf8',
      env: { PATH: PATH_ENV, ...env },
    });

  it('命令行:off 退出 3、缺项与形状不对退出 1、齐全退出 0;输出里没有任何取值', () => {
    const off = gate(goodValues());
    expect(off.status).toBe(3);
    expect(off.stdout).toContain('SKIPPED');
    const miss = gate(without(onEnv(), 'KW_WALK_CF_PUBLISH_ID'));
    expect(miss.status).toBe(1);
    expect(miss.stderr).toBe('[walk cf] FAIL missing: KW_WALK_CF_PUBLISH_ID\n');
    const shaped = { ...onEnv(), KW_OBJ_REAL_ADMIN: 'planted value with spaces' };
    const bad = gate(shaped);
    expect(bad.status).toBe(1);
    // 原因码与变量名分开拼:连着写会被仓库脱敏扫描当成赋值
    expect(bad.stderr).toBe(['[walk cf] FAIL credential_shape', ' KW_OBJ_REAL_ADMIN\n'].join(':'));
    const on = gate(onEnv());
    expect(on.status).toBe(0);
    for (const r of [off, miss, bad, on]) noValueIn(r.stdout + r.stderr, shaped);
  });
});

describe('M-DIST-WALK-CF-GATE-FIRST:run.sh cf 闸没过就什么都不做', () => {
  // docker 指向不存在的程序、TMPDIR 指向空目录:闸被挪走或删掉时会以别的方式失败,碰不到任何真东西
  const run = (env: Record<string, string>) => {
    const scratch = temp();
    const r = spawnSync('bash', [join(W, 'run.sh'), 'cf'], {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: PATH_ENV,
        TMPDIR: scratch,
        KW_WALK_DOCKER: join(scratch, 'no-such-docker'),
        ...env,
      },
    });
    return { r, left: readdirSync(scratch) };
  };

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-GATE-FIRST
  it('开关没设:退出 3、SKIPPED、没有 PASS、临时目录里什么都没建', () => {
    const { r, left } = run(goodValues());
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('[walk cf] SKIPPED');
    expect(r.stdout + r.stderr).not.toContain('PASS');
    expect(left).toEqual([]);
  });

  it.each(NAMES)('开关开了但缺 %s:退出 1、点名缺项、没有 PASS', (name) => {
    const env = without(onEnv(), name);
    const { r, left } = run(env);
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
  ];
  const refused = [
    req('DELETE', OBJECT, '/other-bucket/owner'),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}-x/owner`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/owner?uploadId=1`),
    req('DELETE', OBJECT, `/${CF_SCENE.bucket}/../other-bucket/owner`),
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
  const capture = (code: string, needles = needle) => {
    const work = temp();
    const out = join(work, 'step.out');
    const err = join(work, 'step.err');
    const r = spawnSync(
      process.execPath,
      [join(W, 'cf-capture.mjs'), out, err, process.execPath, '-e', code],
      { encoding: 'utf8', env: { PATH: PATH_ENV, KW_WALK_NEEDLES: needles } },
    );
    const files = readdirSync(work).sort();
    const read = (f: string): string | null =>
      files.includes(f) ? readFileSync(join(work, f), 'utf8') : null;
    return { r, files, out: read('step.out'), err: read('step.err') };
  };

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-CF-SCREEN
  it.each(['stdout', 'stderr'])('%s 里有待查值 -> 97,两个文件都不写,终端零输出', (stream) => {
    const c = capture(`process.${stream}.write('value ' + 'c'.repeat(64))`);
    expect(c.r.status).toBe(97);
    expect(c.files).toEqual([]);
    expect(c.r.stdout + c.r.stderr).toBe('');
  });

  it('对照:干净输出写进两个文件,退出码照传', () => {
    const c = capture("process.stdout.write('o'); process.stderr.write('e'); process.exit(5)");
    expect([c.r.status, c.out, c.err]).toEqual([5, 'o', 'e']);
  });

  it.each([
    ['没有待查值', ''],
    ['待查值太短', 'short'],
  ])('%s -> 2,命令不跑', (_n, needles) => {
    const c = capture("process.stdout.write('ran')", needles);
    expect(c.r.status).toBe(2);
    expect(c.files).toEqual([]);
  });

  /** 只取 run.sh 里的这两个函数执行;`fail` 换成打印加退出。 */
  const viaRunSh = (code: string, scen: string) => {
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
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: PATH_ENV,
        SCEN: scen,
        NODE: process.execPath,
        HERE: W,
        CF_NEEDLES: needle,
        OUT: out,
        CODE: code,
      },
    });
    return { r, files: readdirSync(work) };
  };

  it('run.sh 的 cf 走内存扫描:命中即失败、零落盘、不带值;别的场景不扫', () => {
    const code = "process.stdout.write('c'.repeat(64))";
    const hit = viaRunSh(code, 'cf');
    expect(hit.r.status).toBe(1);
    expect(hit.r.stdout).toContain('FAIL credential or account id in command output');
    expect(hit.r.stdout + hit.r.stderr).not.toContain(needle);
    expect(hit.files).toEqual([]);
    expect(viaRunSh(code, 'c1').r.stdout).toBe(needle);
  });

  it('现场清理的输出也先扫:命中即失败、零落盘、终端没有值', () => {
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
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: PATH_ENV,
        SCEN: 'cf',
        NODE: process.execPath,
        HERE: here,
        PKG: here,
        LOGS: logs,
        CF_NEEDLES: needle,
      },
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
    return spawnSync(process.execPath, [join(W, 'bundle-probe.mjs'), root], {
      encoding: 'utf8',
      env: { PATH: PATH_ENV },
    });
  };

  it('读全 -> 退出 0,只报入口与模块数', () => {
    const r = probe("return { main: 'worker/index.js', modules: [1, 2] };");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('bundle-probe: main=worker/index.js modules=2\n');
  });

  // MUTATION-ANCHOR(测试侧): M-DIST-WALK-BUNDLE-PROBE
  it.each([
    ['没有部署包', 'return null;', 'missing'],
    ['部署包不完整', "throw new Error('worker_bundle_invalid');", 'worker_bundle_invalid'],
    ['别的错误不带原文', "throw new Error('some local detail');", 'failed'],
  ])('%s -> 退出 1', (_n, body, why) => {
    const r = probe(body);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`bundle-probe: ${why}\n`);
    expect(r.stdout).toBe('');
  });

  it('走通脚本在 c1 与 cf 的安装步之后都跑探针', () => {
    expect(RUN.match(/install\) probe_bundle "\$C" ;;/g)).toHaveLength(2);
  });
});
