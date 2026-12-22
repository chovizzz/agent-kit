/**
 * 发布行为观测(重构「功能不变」的差分):只用抽取前就有的公开入口,同一份代码可在改前、改后两棵源码树上跑。
 * 观测值:结果、预算收尾、存储树(路径 / 权限 / 内容摘要)、文件系统调用序列摘要。
 * 摘要只取前 16 位十六进制。
 */
import type { FsPort } from '../../src/ports/fs.js';
import type { PublishOutcome } from '../../src/publish/types.js';
import { sha256Hex } from '../../src/util/hash.js';
import { CONFIG, cliEnv } from './cli-env.js';
import { FaultFs } from './fault-fs.js';
import type { MemFs } from './mem-fs.js';
import { STORE, makePubEnv } from './pub-env.js';
import type { PubEnv } from './pub-env.js';

export type Observed = Record<string, string>;

const short = (x: string | Uint8Array): string => sha256Hex(x).slice(0, 16);

/** 记录每次调用(方法名 + 路径类实参);`under` 限定只记该目录下的。 */
function tracing(inner: FsPort, log: string[], under = ''): FsPort {
  const fdPath = new Map<number, string>();
  return new Proxy(inner, {
    get(t, k) {
      const v = Reflect.get(t, k, t) as unknown;
      if (typeof v !== 'function') return v;
      return async (...args: unknown[]) => {
        const first = typeof args[0] === 'number' ? fdPath.get(args[0]) : args[0];
        if (typeof first === 'string' && first.startsWith(under))
          log.push(
            [String(k), first, ...args.slice(1).filter((a) => typeof a !== 'object')].join(' '),
          );
        const r = (await (v as (...a: unknown[]) => unknown).apply(t, args)) as unknown;
        if (k === 'open') fdPath.set(r as number, args[0] as string);
        return r;
      };
    },
  });
}

function tree(out: Observed, key: string, mem: MemFs, root: string): void {
  if (!mem.exists(root)) return;
  for (const n of mem.walk(root)) {
    const p = `${root}/${n}`;
    out[`${key}/tree/${n}`] = n.endsWith('/')
      ? mem.modeOf(p.slice(0, -1)).toString(8)
      : `${mem.modeOf(p).toString(8)}:${short(mem.readBytes(p))}`;
  }
}

const outcomeText = (o: PublishOutcome): string =>
  `${o.kind}:${o.kind === 'aborted' || o.kind === 'rejected_stale' ? o.code : ''}`;

type Scenario = (e: PubEnv, fs: FsPort) => Promise<PublishOutcome>;

const publish =
  (gen: number, rev: number, o: { id?: string; salt?: string } = {}): Scenario =>
  async (e, fs) =>
    e.proc({ fs, pid: 200 }).pub.publish(await e.req(gen, rev, o));

const SCENARIOS: Record<string, Scenario> = {
  next: publish(3, 0),
  rebuild: publish(2, 1, { salt: 'rebuilt' }),
  stale: publish(1, 5, { id: 'r-stale' }),
  exists: publish(3, 0, { id: 'r-g2-v0', salt: 'other' }),
  veto: async (e, fs) => {
    e.budget.next = { ok: false, violations: [{ code: 'overrun', count: 1 }] };
    return publish(3, 0)(e, fs);
  },
  close_fails: async (e, fs) => {
    e.budget.failClose = true;
    return publish(3, 0)(e, fs);
  },
  cas_exhausted: async (e, fs) => {
    const p = e.proc({
      fs,
      pid: 200,
      store: {
        read: async () => null,
        highWaterMark: async () => null,
        compareAndSet: async () => ({ ok: false, actual: null }),
      },
    });
    return p.pub.publish(await e.req(3, 0));
  },
  tampered: async (e, fs) => {
    const f = new FaultFs(fs);
    f.before = (op, path) => {
      // 版本目录 rename 之后、核验之前改一个页面
      const page = `${STORE}/releases/r-g3-v0/index.md`;
      if (op === 'fsyncDir' && path === `${STORE}/releases` && e.mem.exists(page))
        e.mem.overwrite(page, 'tampered');
    };
    return publish(3, 0)(e, f);
  },
};

/** 发布层:各分支,外加对一次正常发布逐个操作点注入 I/O 失败与杀进程。 */
export async function observePublish(): Promise<Observed> {
  const seed = makePubEnv();
  await seed.proc().pub.publish(await seed.req(1, 0));
  await seed.proc().pub.publish(await seed.req(2, 0));
  await seed.req(3, 0);
  const out: Observed = {};

  const run = async (
    key: string,
    scenario: Scenario,
    wrap: (f: FaultFs) => void,
    detail: boolean,
  ): Promise<number> => {
    const e = seed.fork();
    const f = new FaultFs(e.mem);
    wrap(f);
    const log: string[] = [];
    const got = await scenario(e, tracing(f, log));
    const o: Observed = {
      [`${key}/outcome`]: outcomeText(got),
      [`${key}/closed`]: e.budget.closed
        .slice(2)
        .map((c) => `${c.id}:${c.outcome}`)
        .join(','),
      [`${key}/trace`]: `${log.length}:${short(log.join('\n'))}`,
    };
    tree(o, key, e.mem, STORE);
    if (detail) Object.assign(out, o);
    else out[key] = `${o[`${key}/outcome`]} ${short(JSON.stringify(o))}`;
    return f.count;
  };

  for (const [name, s] of Object.entries(SCENARIOS)) await run(name, s, () => undefined, true);
  const total = await run('probe', publish(3, 0), () => undefined, true);
  for (let k = 0; k < total; k++) {
    let i = 0;
    await run(`fail/${k}`, publish(3, 0), (f) => f.failWhen(() => i++ === k), false);
    await run(`crash/${k}`, publish(3, 0), (f) => f.crashAt(k, true), false);
  }
  return out;
}

/** 合成语料上 `kw init` + 两次 `kw build`(build + 发布全链路)。 */
export async function observeBuild(): Promise<Observed> {
  const e = cliEnv();
  const out: Observed = {};
  const log: string[] = [];
  const init = await e.run(['init', '--name', 'demo', '--fixture']);
  out['init/code'] = String(init.code);
  const root = (await e.cfg()).storage.local.root;
  e.host.fs = tracing(e.mem, log, root);
  for (const n of ['build1', 'build2']) {
    const r = await e.run(['build', '--config', CONFIG]);
    out[`${n}/code`] = String(r.code);
    out[`${n}/stdout`] = short(r.out);
    out[`${n}/trace`] = `${log.length}:${short(log.join('\n'))}`;
    tree(out, n, e.mem, root);
  }
  return out;
}

/** 差异清单:任一侧独有或值不同的键。 */
export function differences(a: Observed, b: Observed): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().filter((k) => a[k] !== b[k]);
}
