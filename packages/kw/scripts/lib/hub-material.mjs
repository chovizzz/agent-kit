// skills-hub 上架材料的生成与核对(CONTRACT §21.8)。纯判定:IO 与版本查询全部经注入的端口。
// 材料里的 SKILL.md 只取自已发布的 tgz;核对只认「同一份 tgz 字节 = registry 上该版本的字节」。
// 公开扫描复用打包门禁的同一套规则与实现(§21.1 第 3 条),不另写。
import { createHash } from 'node:crypto';
import { KW_PACKAGE_NAME, PackGateError, readTarEntries, scanEntry } from './pack-gate.mjs';
import { KW_TAG_PREFIX, kwTagVersion } from './publish-gate.mjs';

export const HUB_NAMESPACE = 'agent-kit';
export const HUB_NAME = 'kw';
export const HUB_OWNER = Object.freeze({ kind: 'user', login: 'chovizzz' });
/**
 * 按「技能让 agent 做什么」填(CONTRACT §21.8 第 6b 条):调本机 MCP 只读工具,随材料的前置命令要跑 shell。
 * 不碰凭证,故不声明 credentials。
 */
export const HUB_CAPABILITIES = Object.freeze(['external-tool', 'shell']);
export const HUB_CLIENTS = Object.freeze(['claude']);
/** 缺省(namespace 已注册)投稿目录里恰好这几个文件(§21.8 第 7 条;多一个、少一个都拒)。 */
export const HUB_UPDATE_FILES = Object.freeze(['SKILL.md', 'SOURCE.md', 'skill.json']);
/** 显式首次注册时另带认领文件。 */
export const HUB_FILES = Object.freeze(['PROMOTION.json', ...HUB_UPDATE_FILES]);
/** @param {boolean} [firstRegistration] 只有恰为 `true` 才算首次注册 */
export const hubFiles = (firstRegistration) =>
  firstRegistration === true ? HUB_FILES : HUB_UPDATE_FILES;

/** 两个权威来源,钉在这里:版本与字节认公共 npm,tag 与链接认项目仓库。scheme 与主机分开拼。 */
export const HUB_REGISTRY_URL = ['https:', '', 'registry.npmjs.org', ''].join('/');
export const HUB_REPO_URL = ['https:', '', 'github.com', 'chovizzz', 'agent-kit.git'].join('/');

/**
 * `npm view` 的参数。scope 自己的 registry 配置优先于 `--registry`,所以两个都要给。
 * 结果必须是本次向 registry 现查的:关掉离线模式、强制回源,缓存指向调用方给的一次性空目录,
 * 用户配置里的 `offline` 与旧缓存都影响不到(registry 不可达即查询失败,调用方按拒绝处理)。
 * @param {string} version
 * @param {string} cacheDir 本次查询专用的空目录,绝对路径
 */
export function npmViewArgs(version, cacheDir) {
  assertReleaseVersion(version);
  if (typeof cacheDir !== 'string' || !cacheDir.startsWith('/')) {
    throw new PackGateError('cache:shape');
  }
  const scope = KW_PACKAGE_NAME.split('/')[0];
  return [
    'view',
    `${KW_PACKAGE_NAME}@${version}`,
    'dist.integrity',
    `--registry=${HUB_REGISTRY_URL}`,
    `--${scope}:registry=${HUB_REGISTRY_URL}`,
    '--offline=false',
    '--prefer-online',
    `--cache=${cacheDir}`,
  ];
}

/** `git ls-remote` 的参数:按固定 URL 查,不信检出里的远端配置。 @param {string} version */
export function lsRemoteArgs(version) {
  assertReleaseVersion(version);
  const ref = `refs/tags/${KW_TAG_PREFIX}${version}`;
  return ['ls-remote', HUB_REPO_URL, ref, `${ref}^{}`];
}

const SKILL_JSON_KEYS = Object.freeze([
  'capabilities',
  'clients',
  'conflicts',
  'description',
  'kind',
  'license',
  'name',
  'namespace',
  'replaces',
  'schema',
  'version',
]);
const PROMOTION_KEYS = Object.freeze(['claim_owner', 'schema']);
const OWNER_KEYS = Object.freeze(['kind', 'login']);
const SKILL_ENTRY = 'package/skill/kw/SKILL.md';
const MANIFEST_ENTRY = 'package/package.json';

/** @param {string} algorithm @param {Uint8Array} bytes @param {'hex' | 'base64'} enc */
const digest = (algorithm, bytes, enc) => createHash(algorithm).update(bytes).digest(enc);
/** @param {unknown} o @returns {o is Record<string, unknown>} */
const isObj = (o) => typeof o === 'object' && o !== null && !Array.isArray(o);

/** @param {string} version */
export function assertReleaseVersion(version) {
  if (kwTagVersion(`${KW_TAG_PREFIX}${version}`) !== version)
    throw new PackGateError('version:shape');
}

/** @param {string} version */
export function materialDir(version) {
  assertReleaseVersion(version);
  return `submissions/${HUB_NAMESPACE}/${HUB_NAME}@${version}`;
}

/** 已发布 tgz 里要用的两项:技能字节与清单。各须恰有一个常规文件条目。 @param {Uint8Array} tgz */
export function readPublishedTgz(tgz) {
  const entries = readTarEntries(tgz);
  const one = (/** @type {string} */ path) => {
    const hit = entries.filter((e) => e.path === path);
    if (hit.length !== 1 || (hit[0].type !== '0' && hit[0].type !== '\0'))
      throw new PackGateError(`tgz:entry:${path}`);
    return hit[0].data;
  };
  let pkg;
  try {
    pkg = JSON.parse(one(MANIFEST_ENTRY).toString('utf8'));
  } catch (e) {
    if (e instanceof PackGateError) throw e;
    throw new PackGateError('tgz:manifest');
  }
  if (!isObj(pkg)) throw new PackGateError('tgz:manifest');
  return { skill: one(SKILL_ENTRY), pkg };
}

/**
 * skills-hub 的 frontmatter 子集:`---` 包围、单行 `key: value`;须有与技能名一致的 name 与非空 description,不得带 version。
 * @param {string} text
 */
export function parseSkillFrontmatter(text) {
  const end = text.indexOf('\n---\n', 3);
  if (!text.startsWith('---\n') || end === -1) throw new PackGateError('skill:frontmatter');
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const line of text.slice(4, end).split('\n')) {
    if (line.trim() === '') continue;
    const m = /^([A-Za-z0-9_-]+): (.*)$/.exec(line);
    if (m === null || out.has(m[1])) throw new PackGateError('skill:frontmatter');
    out.set(m[1], m[2]);
  }
  const description = out.get('description');
  if (out.get('name') !== HUB_NAME || out.has('version') || !description)
    throw new PackGateError('skill:frontmatter');
  return { name: HUB_NAME, description };
}

/** @param {unknown} v */
const jsonFile = (v) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`, 'utf8');

/**
 * 由已发布 tgz 生成投稿目录里的全部文件。`commit` 是该版本 tag 对应的仓库提交(40 位小写十六进制)。
 * @param {{ tgz: Uint8Array; version: string; commit: string; firstRegistration?: boolean }} input
 */
export function buildMaterial({ tgz, version, commit, firstRegistration }) {
  assertReleaseVersion(version);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new PackGateError('version:commit');
  const { skill, pkg } = readPublishedTgz(tgz);
  if (pkg.name !== KW_PACKAGE_NAME) throw new PackGateError('manifest:name');
  if (pkg.version !== version) throw new PackGateError('version:tgz_mismatch');
  if (pkg.license !== 'MIT') throw new PackGateError('manifest:license');
  const node = isObj(pkg.engines) ? /^>=(\d+)$/.exec(String(pkg.engines.node)) : null;
  if (node === null) throw new PackGateError('manifest:engines');
  const repo = isObj(pkg.repository) ? pkg.repository : {};
  if (repo.url !== `git+${HUB_REPO_URL}` || repo.directory !== 'packages/kw')
    throw new PackGateError('manifest:repository');
  const base = HUB_REPO_URL.slice(0, -'.git'.length);
  const { description } = parseSkillFrontmatter(skill.toString('utf8'));
  const tag = `${KW_TAG_PREFIX}${version}`;
  const source = [
    '# kw 技能的来源与前置条件',
    '',
    `- 技能名 \`${HUB_NAME}\``,
    `- 包 npm \`${KW_PACKAGE_NAME}\`,版本 \`${version}\``,
    `- 包文件 sha256 \`${digest('sha256', tgz, 'hex')}\``,
    `- 仓库提交 \`${commit.slice(0, 8)}\`(tag \`${tag}\`)`,
    '- 许可证 MIT',
    '',
    '## 前置',
    '',
    `1. 装好 Node.js ${node[1]} 或更高版本。`,
    `2. \`npm i -g ${KW_PACKAGE_NAME}@${version}\``,
    '3. 按项目生成配置并构建后,注册本机 MCP 服务(Claude Code),`<项目名>` 换成自己的:',
    '   `claude mcp add --scope user kw-<项目名> -- kw mcp --config ~/.kw/<项目名>/kw.yaml`',
    `4. 完整步骤见[安装说明「接入 Claude Code」](${base}/blob/${tag}/packages/kw/docs/INSTALL.md#接入-claude-code)。`,
    '',
  ].join('\n');
  /** @type {[string, Buffer][]} */
  const claim =
    firstRegistration === true
      ? [
          [
            'PROMOTION.json',
            jsonFile({ schema: 'geoly.skills.promotion-file/1', claim_owner: HUB_OWNER }),
          ],
        ]
      : [];
  return new Map([
    ...claim,
    ['SKILL.md', Buffer.from(skill)],
    ['SOURCE.md', Buffer.from(source, 'utf8')],
    [
      'skill.json',
      // 不写 provenance(由 promote 按 PR 事实填);skill.json 没有 digest 字段
      jsonFile({
        schema: 'geoly.skills.skill/1',
        kind: 'skill',
        namespace: HUB_NAMESPACE,
        name: HUB_NAME,
        version,
        description,
        license: 'MIT',
        clients: HUB_CLIENTS,
        capabilities: HUB_CAPABILITIES,
        replaces: [],
        conflicts: [],
      }),
    ],
  ]);
}

/**
 * 键集合核对:多出的键(provenance、digest、owner.id 等)与缺少的键都报。
 * @param {string} label @param {unknown} obj @param {readonly string[]} want
 */
function keyProblems(label, obj, want) {
  if (!isObj(obj)) return [`${label}:shape`];
  const got = Object.keys(obj);
  return [
    ...got.filter((k) => !want.includes(k)).map((k) => `${label}:extra_key:${k}`),
    ...want.filter((k) => !got.includes(k)).map((k) => `${label}:missing_key:${k}`),
  ];
}

/** @param {Uint8Array | undefined} bytes */
function parsed(bytes) {
  try {
    return JSON.parse(Buffer.from(bytes ?? []).toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * 版本已发布、且手上的 tgz 就是 registry 上那份字节。**通过之前不解包**(调用方按返回值决定要不要往下读 tgz)。
 * 返回问题串;空 = 通过。查询端口抛错按拒绝处理。
 * @param {Uint8Array} tgz @param {string} version
 * @param {{ publishedIntegrity: (version: string) => string | null }} registry
 */
export function publishedProblems(tgz, version, registry) {
  let published;
  try {
    published = registry.publishedIntegrity(version);
  } catch {
    return ['registry:error'];
  }
  // MUTATION-ANCHOR: M-DIST-HUB-SKILL-DIGEST(不核版本已发布 -> 指向未发布版本的材料通过)
  if (published === null) return ['version:unpublished'];
  // MUTATION-ANCHOR: M-DIST-HUB-SKILL-DIGEST(不核 tgz 即发布的字节 -> 本地另打的包冒充已发布版本)
  if (published !== `sha512-${digest('sha512', tgz, 'base64')}`)
    return ['version:tgz_not_published'];
  return [];
}

/**
 * git `ls-remote` 输出里该 tag 指向的提交:附注 tag 取解引用行(`^{}`),轻量 tag 取本行;查不到或形状不合 = null。
 * @param {string} text @param {string} version
 */
export function tagCommitFromLsRemote(text, version) {
  const ref = `refs/tags/${KW_TAG_PREFIX}${version}`;
  const refs = new Map(
    text.split('\n').map((line) => {
      const [sha, name] = line.split('\t');
      return [name, sha];
    }),
  );
  const sha = refs.get(`${ref}^{}`) ?? refs.get(ref);
  return sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * 核对一份材料。`problems` 为空 = 通过。版本查询端口任何异常都按拒绝处理。
 * @param {{
 *   files: ReadonlyMap<string, Uint8Array>;
 *   tgz: Uint8Array;
 *   version: string;
 *   registry: {
 *     publishedIntegrity: (version: string) => string | null;
 *     tagCommit: (version: string) => string | null;
 *   };
 *   rules: import('./pack-gate.mjs').ScanRules;
 *   firstRegistration?: boolean;
 * }} input
 */
export function checkMaterial({ files, tgz, version, registry, rules, firstRegistration }) {
  const expected = hubFiles(firstRegistration);
  /** @type {string[]} */
  const problems = [];
  try {
    assertReleaseVersion(version);
  } catch {
    return { ok: false, problems: ['version:shape'] };
  }
  const unverified = publishedProblems(tgz, version, registry);
  const verified = unverified.length === 0;
  problems.push(...unverified);
  let commit = null;
  try {
    commit = registry.tagCommit(version);
    if (commit === null) problems.push('version:tag_missing');
  } catch {
    problems.push('registry:error');
  }

  // MUTATION-ANCHOR: M-DIST-HUB-FILE-SET(不核文件集合 -> 内部文档或配置实例混进投稿目录)
  for (const name of files.keys())
    if (!expected.includes(name)) problems.push(`files:extra:${name}`);
  for (const name of expected) if (!files.has(name)) problems.push(`files:missing:${name}`);

  // MUTATION-ANCHOR: M-DIST-HUB-SKILL-DIGEST(未核实的 tgz 也解包 -> 不可信字节进了解包器)
  if (verified) {
    try {
      const { skill } = readPublishedTgz(tgz);
      const mine = files.get('SKILL.md');
      // MUTATION-ANCHOR: M-DIST-HUB-SKILL-DIGEST(不比技能摘要 -> 改过一个字的 SKILL.md 通过)
      if (mine === undefined || digest('sha256', mine, 'hex') !== digest('sha256', skill, 'hex'))
        problems.push('skill:digest');
    } catch (e) {
      problems.push(e instanceof PackGateError ? e.reason : 'tgz:error');
    }
  }

  // MUTATION-ANCHOR: M-DIST-HUB-FIELDS(放过多余的键 -> provenance / digest / owner.id 进投稿)
  const promotion = parsed(files.get('PROMOTION.json'));
  problems.push(
    ...keyProblems('skill_json', parsed(files.get('skill.json')), SKILL_JSON_KEYS),
    ...(expected.includes('PROMOTION.json')
      ? [
          ...keyProblems('promotion', promotion, PROMOTION_KEYS),
          ...keyProblems(
            'claim_owner',
            isObj(promotion) ? promotion.claim_owner : null,
            OWNER_KEYS,
          ),
        ]
      : []),
  );

  // 其余文件逐字节等于由同一份 tgz 重新生成的结果
  if (verified && commit !== null) {
    try {
      for (const [name, want] of buildMaterial({ tgz, version, commit, firstRegistration })) {
        const got = files.get(name);
        if (got !== undefined && !want.equals(got)) problems.push(`content:${name}`);
      }
    } catch (e) {
      problems.push(e instanceof PackGateError ? e.reason : 'build:error');
    }
  }

  // MUTATION-ANCHOR: M-DIST-HUB-SCAN(跳过扫描 / 吞掉命中 -> 含私有路径的材料通过)
  for (const [name, bytes] of files)
    problems.push(...scanEntry(rules, name, Buffer.from(bytes).toString('utf8')));
  return { ok: problems.length === 0, problems };
}

/**
 * §21.8 第 5 条:主包现有技能名里不得有与本技能同名(不分大小写)的。
 * @param {readonly string[]} names
 */
export function skillNameCollisions(names) {
  // MUTATION-ANCHOR: M-DIST-HUB-NO-COLLIDE(不比重名 -> 主包已有同名技能仍上架)
  return names.filter((n) => n.toLowerCase() === HUB_NAME);
}
