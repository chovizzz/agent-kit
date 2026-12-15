import { KwError } from '../ports/errors.js';

export type Command =
  | { cmd: 'init'; name: string | null; out: string | undefined; fixture: boolean; force: boolean }
  | { cmd: 'build'; rebuild: string | undefined; estimate: boolean }
  | { cmd: 'status' }
  | { cmd: 'mcp'; release: string | undefined }
  | { cmd: 'eval' }
  | { cmd: 'eval-judge' }
  | { cmd: 'export' }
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
      const r = flags.get('--rebuild');
      return done({
        cmd: 'build',
        rebuild: typeof r === 'string' ? r : undefined,
        estimate: flags.has('--estimate'),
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
    case 'status':
    case 'eval':
    case 'eval-judge':
    case 'export':
      return done({ cmd });
    default:
      throw bad('unknown_command');
  }
}
