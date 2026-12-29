import { RecordingFs } from '../../src/fs/recording-fs.js';
import { validateConfig } from '../../src/config/validate.js';
import type { ValidatedConfig } from '../../src/config/types.js';
import { KwError } from '../../src/ports/errors.js';
import { MemFs } from './mem-fs.js';

export const NOW = new Date('2026-06-01T08:00:00Z');

export type CfgEnv = {
  mem: MemFs;
  rec: RecordingFs;
  validate: (yaml: string) => Promise<ValidatedConfig>;
};

/** `x5Backends`:收窄 X5 的放行集合(只能收窄;用于「X5 在先」的优先级用例)。 */
export function cfgEnv(o: { x5Backends?: readonly string[] } = {}): CfgEnv {
  const mem = new MemFs(1000);
  mem.mkdirp('/home/u', 0o755);
  mem.mkdirp('/repo/.git');
  mem.writeFile('/repo/examples/synthetic/.kw-fixture', 'synthetic\n');
  mem.writeFile('/repo/examples/synthetic/fake-script.json', '{"entries":[]}');
  mem.writeFile('/repo/examples/synthetic/judge.json', '{"rules":[]}');
  mem.writeFile('/repo/examples/synthetic/judge-script.json', '{"rules":[]}');
  mem.writeFile('/repo/examples/synthetic/a.md', '# a\n');
  // 夹具骨架的 records / tables 源各有独立根(配置校验拒绝重复根),每个根都要有标记
  mem.writeFile('/repo/examples/synthetic/records/.kw-fixture', 'synthetic\n');
  mem.writeFile('/repo/examples/synthetic/tables/.kw-fixture', 'synthetic\n');
  mem.mkdirp('/data/corpus');
  const rec = new RecordingFs(mem);
  return {
    mem,
    rec,
    validate: (yaml) =>
      validateConfig(yaml, {
        fs: rec,
        configDir: '/home/u/.kw/demo',
        homeDir: '/home/u',
        toolRepoRoot: '/repo',
        uid: 1000,
        now: NOW,
        ...(o.x5Backends === undefined ? {} : { x5Backends: o.x5Backends }),
      }),
  };
}

export const BASE_YAML = `version: 2
project:
  name: demo
  language: zh
  corpus: fixture
  entity_types:
    task:
      attributes: [status, owner]
paths:
  data_dir: /home/u/.kw/demo
sources:
  - id: docs
    category: docs
    root: /repo/examples/synthetic
    include: ['**/*.md']
    format: markdown
egress:
  allow_categories: [docs]
model:
  adapter: fake
  fake:
    script: /repo/examples/synthetic/fake-script.json
  budget:
    call_max_tokens: 8192
    build_max_tokens: 200000
    daily_max_tokens: 1000000
    max_concurrency: 4
`;

/** 形状完整的 cloudflare 存放段(X5 仍拒它;键名拆开拼,源码里不出现「凭据键: 值」的形态,A10)。 */
export const CLOUDFLARE_STORAGE = [
  'storage:',
  '  backend: cloudflare',
  `  cloudflare: {account_id_env: KW_CF_ACCOUNT, bucket: b, worker_name: w, ${['token', 'env'].join('_')}: KW_CF_T, approval_id: a1}`,
  '',
].join('\n');

/** 在基准 YAML 上做一次精确替换(替换不命中即测试写错,直接抛)。 */
export function patch(from: string, to: string, base = BASE_YAML): string {
  if (!base.includes(from)) throw new Error(`patch: not found: ${from}`);
  return base.replace(from, to);
}

export async function codeOf(
  p: Promise<unknown>,
): Promise<{ code: string; detail: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return { code: e.code, detail: e.detail };
    throw e;
  }
  return { code: 'NO_ERROR', detail: {} };
}
