import { KwError } from '../ports/errors.js';

export type Command =
  | { cmd: 'init'; name: string | null; out: string | undefined; fixture: boolean; force: boolean }
  | {
      cmd: 'build';
      rebuild: string | undefined;
      estimate: boolean;
      writeReport: boolean;
      /**
       * 真语料 build 的登记旗标(CONTRACT §19.26-w9):解析层只收值,**不校验**——缺 / 非法由 `build-flags.ts` 在读配置、分流之后判定;
       * `--estimate` 与它们互斥(在读配置之前拒);夹具路径带它们 = 拒。
       */
      runId: string | undefined;
      registryRoot: string | undefined;
    }
  /** `--remote`(CONTRACT §20.18):只报远端撤销清除状态;不带时不出现该键。 */
  | { cmd: 'status'; remote?: true }
  | { cmd: 'pull' }
  /**
   * `kw publish`(CONTRACT §20.13 第 2 条 / §20.13a A):七个旗标,解析层只收值;缺 / 非法由 `cli/publish.ts` 在读配置之前判定。
   */
  | { cmd: 'publish'; flags: Readonly<Record<string, string | undefined>> }
  /**
   * `kw remote-purge --confirm <项目名> [--writers-stopped]`(CONTRACT §20.13 第 8 条):解析层只收值;
   * `--confirm` 缺失由 `cli/remote-purge.ts` 在读配置之前判定。
   */
  | { cmd: 'remote-purge'; confirm: string | undefined; writersStopped: boolean }
  | { cmd: 'mcp'; release: string | undefined }
  | {
      cmd: 'eval';
      /** 全部旗标由 `evalArgsOf` 校验(缺 -> `E_REFUSED{eval_args_missing}`,在读配置 / 任何 env 之前)。 */
      questions: string | undefined;
      evalLock: string | undefined;
      evalLockSha256: string | undefined;
      controlScript: string | undefined;
      out: string | undefined;
      evalMaxTokens: string | undefined;
      /** S5.2b-2(§19.22):`--estimate`(只估不跑,real 窄入口)、`--write-report`、必带的 `--build-plan-sha256`。 */
      estimate: boolean;
      writeReport: boolean;
      buildPlanSha256: string | undefined;
      /**
       * 真评测的三个旗标(CONTRACT §26 第 3 条):解析层只收值;缺 / 非法由 `eval-real-flags.ts` 在读配置之后、读任何 env 之前判定,
       * 夹具评测带任何一个 = 拒。`--estimate` 只许带 `--release`(产出确认记录要抄的发布版 id 与摘要)。没给时不出现对应的键。
       */
      release?: string;
      runId?: string;
      registryRoot?: string;
    }
  /** `kw eval-freeze`(CONTRACT §26 第 2 条):解析层只收值;缺 / 非法由 `cli/eval-freeze.ts` 在读配置之前判定。 */
  | {
      cmd: 'eval-freeze';
      questions: string | undefined;
      controlScript: string | undefined;
      spec: string | undefined;
      outDir: string | undefined;
    }
  /** `kw budget-total`(CONTRACT §26 第 6 条):只读合计;解析层只收值,由 `cli/budget-total.ts` 在读配置之前判定。 */
  | {
      cmd: 'budget-total';
      buildPlanSha256: string | undefined;
      evalPlanSha256: string | undefined;
      ownerGrantSha256: string | undefined;
      evalMaxTokens: string | undefined;
    }
  | {
      cmd: 'eval-judge';
      estimate: boolean;
      writeReport: boolean;
      /**
       * 合成批受闸入口的三个旗标(CONTRACT §19.26-w6):解析层只收值,**不校验**——缺 / 非法由 `synthetic-flags.ts` 在读配置、分流之后判定
       * (先 readConfig 再校验,校验前不读 api_key_env / endpoint_env;`--estimate` 与它们互斥,在读配置之前拒)。
       */
      kind: string | undefined;
      runId: string | undefined;
      registryRoot: string | undefined;
    }
  | { cmd: 'export' }
  /** `kw setup <目标> …`(§20.11):目标之后的参数原样交给该目标的提供者自己解析(注册口,见 `cli/setup.ts`)。 */
  | { cmd: 'setup'; target: string; args: string[] }
  | {
      cmd: 'corpus-export';
      repo: string;
      commit: string;
      out: string;
      repoId: string;
      category: string;
      namedBy: string;
      namedOn: string;
      scope: string;
    };

export type Parsed = { config: string | undefined; json: boolean; command: Command };

const bad = (reason: string): KwError => new KwError('E_CONFIG', { path: 'argv', reason });

/** `kw publish` 的七个旗标(§20.13a A)。 */
export const PUBLISH_FLAGS = [
  '--run-id',
  '--seal-id',
  '--registry-root',
  '--control-root',
  '--capture-root',
  '--tool-worktree',
  '--external-out',
] as const;

/** 参数解析:未知命令 / 未知旗标 / 缺值一律 E_CONFIG(退出码 2);不吞多余参数。 */
export function parseArgs(argv: readonly string[]): Parsed {
  let config: string | undefined;
  let json = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '--config') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw bad('config_value');
      config = v;
    } else if (a === '--json') json = true;
    else rest.push(a);
  }
  const cmd = rest.shift();
  const flags = new Map<string, string | true>();
  const take = (name: string, withValue: boolean): void => {
    const i = rest.indexOf(name);
    if (i < 0) return;
    rest.splice(i, 1);
    if (!withValue) {
      flags.set(name, true);
      return;
    }
    const v = rest[i];
    if (v === undefined || v.startsWith('--')) throw bad(`${name}_value`);
    rest.splice(i, 1);
    flags.set(name, v);
  };
  const done = (command: Command): Parsed => {
    if (rest.length > 0) throw bad('unexpected_argument');
    return { config, json, command };
  };
  switch (cmd) {
    case 'init': {
      take('--name', true);
      take('--out', true);
      take('--fixture', false);
      take('--force', false);
      const name = flags.get('--name');
      const out = flags.get('--out');
      return done({
        cmd: 'init',
        name: typeof name === 'string' ? name : null,
        out: typeof out === 'string' ? out : undefined,
        fixture: flags.has('--fixture'),
        force: flags.has('--force'),
      });
    }
    case 'build': {
      take('--rebuild', true);
      take('--estimate', false);
      take('--write-report', false);
      take('--run-id', true);
      take('--registry-root', true);
      const r = flags.get('--rebuild');
      // `--write-report` 只与 `--estimate` 搭配(S5.2b-1,§19.21):单独出现是参数错
      if (flags.has('--write-report') && !flags.has('--estimate'))
        throw bad('write_report_requires_estimate');
      // `--estimate` 是只估不跑的窄入口:带登记旗标 = 参数错(不静默忽略;§19.26-w9)
      if (flags.has('--estimate') && (flags.has('--run-id') || flags.has('--registry-root')))
        throw bad('estimate_excludes_registry_flags');
      const str = (n: string): string | undefined => {
        const x = flags.get(n);
        return typeof x === 'string' ? x : undefined;
      };
      return done({
        cmd: 'build',
        rebuild: typeof r === 'string' ? r : undefined,
        estimate: flags.has('--estimate'),
        writeReport: flags.has('--write-report'),
        runId: str('--run-id'),
        registryRoot: str('--registry-root'),
      });
    }
    case 'mcp': {
      take('--release', true);
      const r = flags.get('--release');
      return done({ cmd: 'mcp', release: typeof r === 'string' ? r : undefined });
    }
    case 'corpus-export': {
      // 全部旗标必填(缺 / 缺值 -> E_CONFIG):不提供缺省,避免「忘了写」被当成默认语料
      const names = [
        '--repo',
        '--commit',
        '--out',
        '--repo-id',
        '--category',
        '--named-by',
        '--named-on',
        '--scope',
      ] as const;
      for (const n of names) take(n, true);
      const v = (n: (typeof names)[number]): string => {
        const x = flags.get(n);
        if (typeof x !== 'string') throw bad(`${n}_required`);
        return x;
      };
      return done({
        cmd: 'corpus-export',
        repo: v('--repo'),
        commit: v('--commit'),
        out: v('--out'),
        repoId: v('--repo-id'),
        category: v('--category'),
        namedBy: v('--named-by'),
        namedOn: v('--named-on'),
        scope: v('--scope'),
      });
    }
    case 'eval': {
      const names = [
        '--questions',
        '--eval-lock',
        '--eval-lock-sha256',
        '--control-script',
        '--out',
        '--eval-max-tokens',
        '--build-plan-sha256',
        '--release',
        '--run-id',
        '--registry-root',
      ] as const;
      for (const n of names) take(n, true);
      take('--estimate', false);
      take('--write-report', false);
      // 只与 `--estimate` 搭配(§19.22):单独出现是参数错(在读配置之前),不被静默忽略
      if (flags.has('--write-report') && !flags.has('--estimate'))
        throw bad('write_report_requires_estimate');
      if (flags.has('--build-plan-sha256') && !flags.has('--estimate'))
        throw bad('build_plan_requires_estimate');
      if (flags.has('--estimate') && (flags.has('--run-id') || flags.has('--registry-root')))
        throw bad('estimate_excludes_registry_flags');
      const v = (n: (typeof names)[number]): string | undefined => {
        const x = flags.get(n);
        return typeof x === 'string' ? x : undefined;
      };
      const [release, runId, registryRoot] = [v('--release'), v('--run-id'), v('--registry-root')];
      return done({
        cmd: 'eval',
        questions: v('--questions'),
        evalLock: v('--eval-lock'),
        evalLockSha256: v('--eval-lock-sha256'),
        controlScript: v('--control-script'),
        out: v('--out'),
        evalMaxTokens: v('--eval-max-tokens'),
        estimate: flags.has('--estimate'),
        writeReport: flags.has('--write-report'),
        buildPlanSha256: v('--build-plan-sha256'),
        ...(release !== undefined ? { release } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(registryRoot !== undefined ? { registryRoot } : {}),
      });
    }
    case 'eval-freeze': {
      const v = (n: string): string | undefined => {
        take(n, true);
        const x = flags.get(n);
        return typeof x === 'string' ? x : undefined;
      };
      return done({
        cmd: 'eval-freeze',
        questions: v('--questions'),
        controlScript: v('--control-script'),
        spec: v('--spec'),
        outDir: v('--out-dir'),
      });
    }
    case 'budget-total': {
      const v = (n: string): string | undefined => {
        take(n, true);
        const x = flags.get(n);
        return typeof x === 'string' ? x : undefined;
      };
      return done({
        cmd: 'budget-total',
        buildPlanSha256: v('--build-plan-sha256'),
        evalPlanSha256: v('--eval-plan-sha256'),
        ownerGrantSha256: v('--owner-grant-sha256'),
        evalMaxTokens: v('--eval-max-tokens'),
      });
    }
    case 'eval-judge': {
      take('--estimate', false);
      take('--write-report', false);
      take('--kind', true);
      take('--run-id', true);
      take('--registry-root', true);
      // `--write-report` 只与 `--estimate` 搭配(S5.2c-2,§19.25):单独出现是参数错
      if (flags.has('--write-report') && !flags.has('--estimate'))
        throw bad('write_report_requires_estimate');
      // `--estimate` 是只估不跑的窄入口:带受闸入口的旗标 = 参数错(不静默忽略)
      if (
        flags.has('--estimate') &&
        (flags.has('--kind') || flags.has('--run-id') || flags.has('--registry-root'))
      )
        throw bad('estimate_excludes_registry_flags');
      const str = (n: string): string | undefined => {
        const x = flags.get(n);
        return typeof x === 'string' ? x : undefined;
      };
      return done({
        cmd: 'eval-judge',
        estimate: flags.has('--estimate'),
        writeReport: flags.has('--write-report'),
        kind: str('--kind'),
        runId: str('--run-id'),
        registryRoot: str('--registry-root'),
      });
    }
    case 'publish': {
      const out: Record<string, string | undefined> = {};
      for (const n of PUBLISH_FLAGS) {
        take(n, true);
        const x = flags.get(n);
        out[n] = typeof x === 'string' ? x : undefined;
      }
      return done({ cmd: 'publish', flags: out });
    }
    case 'remote-purge': {
      take('--confirm', true);
      take('--writers-stopped', false);
      const confirm = flags.get('--confirm');
      return done({
        cmd: 'remote-purge',
        confirm: typeof confirm === 'string' ? confirm : undefined,
        writersStopped: flags.has('--writers-stopped'),
      });
    }
    case 'setup': {
      const target = rest.shift();
      if (target === undefined || target.startsWith('--')) throw bad('setup_target_required');
      return done({ cmd: 'setup', target, args: rest.splice(0) });
    }
    case 'status': {
      take('--remote', false);
      return done(flags.has('--remote') ? { cmd, remote: true } : { cmd });
    }
    case 'pull':
    case 'export':
      return done({ cmd });
    default:
      throw bad('unknown_command');
  }
}
