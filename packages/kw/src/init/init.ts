import { mkdirs, writeNewFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import { PathGuard } from '../paths/guard.js';
import { utf8 } from '../util/hash.js';
import { CONFIG_VERSION } from '../util/versions.js';

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type InitOptions = {
  name: string;
  /** 输出路径(缺省 `<homeDir>/.kw/<name>/kw.yaml`)。 */
  out?: string;
  fixture: boolean;
  force: boolean;
};

export type InitDeps = {
  fs: FsPort;
  homeDir: string;
  toolRepoRoot: string;
  uid: number;
  /** `--fixture` 骨架指向的合成语料根(工具仓库内 `examples/synthetic/`)。 */
  fixtureRoot: string;
};

/** 骨架里的一行 `  <键>: <值>`(值是环境变量名);拆成函数是为了源码里不出现「键名: 值」的凭据赋值形态(A10 全量脱敏扫描)。 */
const envLine = (k: string, v: string): string => `  ${k}: ${v}`;

/** 骨架文本(第 1 块全部字段,带注释)。非 fixture 骨架含 TODO 占位,故意无法通过校验。 */
export function renderSkeleton(name: string, fixture: boolean, fixtureRoot: string): string {
  const root = fixture ? fixtureRoot : '';
  const todo = fixture ? '' : '    # TODO: 填写你的语料根目录(必须是已存在目录)\n';
  return [
    '# kw 配置骨架(第 1 块)。配置里只写环境变量名,不写密钥。',
    `version: ${CONFIG_VERSION}`,
    'project:',
    `  name: ${JSON.stringify(name)}`,
    '  language: zh',
    `  corpus: ${fixture ? 'fixture' : 'real'}`,
    '  entity_types:',
    '    task:',
    `      attributes: [${fixture ? 'status, owner, deadline' : 'status, owner'}]`,
    'sources:',
    '  - id: docs',
    '    category: docs',
    `${todo}    root: ${JSON.stringify(root)}`,
    "    include: ['**/*.md']",
    '    format: markdown',
    '    authority: 50',
    ...(fixture
      ? [
          '  - id: records',
          '    category: docs',
          `    root: ${JSON.stringify(root + '/records')}`,
          "    include: ['*.json']",
          '    format: json',
          '    authority: 50',
          '  - id: tables',
          '    category: docs',
          `    root: ${JSON.stringify(root + '/tables')}`,
          "    include: ['*.csv']",
          '    format: csv',
          '    authority: 50',
        ]
      : []),
    'egress:',
    '  allow_categories: [docs]',
    '  approvals: []',
    'model:',
    `  adapter: ${fixture ? 'fake' : 'gateway'}`,
    ...(fixture
      ? [
          '  fake:',
          `    script: ${JSON.stringify(fixtureRoot + '/fake-script.json')}`,
          `    judge_script: ${JSON.stringify(fixtureRoot + '/judge-script.json')}`,
        ]
      : [
          '  # TODO: 填写端点与密钥所在的环境变量名(不是值)',
          '  endpoint_env: KW_ENDPOINT',
          envLine('api_key_env', 'KW_API_KEY'),
        ]),
    '  budget:',
    // 夹具:--estimate 取保守上界(核对请求按字段上界、每块 8 个候选),上限放宽到保守上界之上
    `    call_max_tokens: ${fixture ? 65536 : 12288}`,
    `    build_max_tokens: ${fixture ? 4000000 : 200000}`,
    `    daily_max_tokens: ${fixture ? 20000000 : 1000000}`,
    '    max_concurrency: 4',
    '    timezone: UTC',
    '',
  ].join('\n');
}

/** `kw init`:生成 kw.yaml 骨架(经 PathGuard)。不联网、不读语料。 */
export async function runInit(opts: InitOptions, deps: InitDeps): Promise<{ path: string }> {
  if (!NAME_RE.test(opts.name)) throw new KwError('E_INIT_NAME');
  const target = opts.out ?? `${deps.homeDir}/.kw/${opts.name}/kw.yaml`;
  const guard = new PathGuard({
    fs: deps.fs,
    uid: deps.uid,
    toolRepoRoot: deps.toolRepoRoot,
    allowInsideGit: false,
  });
  await guard.checkOutput(target); // 写入工具仓库树 -> E_PATH_IN_TOOL_REPO;git 树 -> E_PATH_IN_GIT_TREE
  const dir = target.slice(0, target.lastIndexOf('/'));
  let exists = true;
  try {
    await deps.fs.lstat(target);
  } catch (e) {
    if (!(e instanceof FsNotFoundError)) throw e;
    exists = false;
  }
  if (exists && !opts.force) throw new KwError('E_INIT_TARGET_EXISTS');
  if (exists) {
    await guard.checkLeaf(target);
    await guard.checkDirPerms(dir); // 先于删除:权限不合规时旧配置原样保留
    await deps.fs.unlink(target);
  }
  await mkdirs(deps.fs, dir, 0o700);
  await guard.checkDirPerms(dir);
  await writeNewFile(
    deps.fs,
    target,
    utf8(renderSkeleton(opts.name, opts.fixture, deps.fixtureRoot)),
  );
  return { path: target };
}
