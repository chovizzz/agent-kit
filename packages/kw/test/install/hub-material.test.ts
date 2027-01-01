/**
 * KW7 7h skills-hub 上架材料(CONTRACT §21.8):与已发布 tgz 同源、公开扫描、文件与键集合、共管重名。
 * tgz 由测试构造,技能字节与清单取仓库里的真实文件;版本查询走注入的端口,不联网。
 * 真 registry 的核对在验证作业里跑(`scripts/hub-material.mjs`)。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runHubMaterial } from '../../scripts/lib/hub-cli.mjs';
import {
  HUB_FILES,
  HUB_REGISTRY_URL,
  HUB_REPO_URL,
  buildMaterial,
  checkMaterial,
  hubFiles,
  lsRemoteArgs,
  materialDir,
  npmViewArgs,
  parseSkillFrontmatter,
  skillNameCollisions,
  tagCommitFromLsRemote,
} from '../../scripts/lib/hub-material.mjs';
import type { HubRegistry } from '../../scripts/lib/hub-material.mjs';
import { parseScanRules, sha256Hex } from '../../scripts/lib/pack-gate.mjs';
import { PKG_ROOT, REPO_ROOT } from '../helpers/deps.js';
import { makeTgz } from '../helpers/tar-gz.js';

const VERSION = '0.1.0-rc.0';
const COMMIT = '0123456789abcdef'.repeat(3).slice(0, 40);
const RULES_PATH = join(PKG_ROOT, 'scripts', 'pack-scan-rules.json');
const RULES = parseScanRules(readFileSync(RULES_PATH, 'utf8'));
const SKILL = readFileSync(join(PKG_ROOT, 'skill', 'kw', 'SKILL.md'), 'utf8');
const MANIFEST = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8')) as Record<
  string,
  unknown
>;
/** 合成私有路径:运行时拼,源码里不出现整串。 */
const PRIVATE_PATH = ['', 'Users', 'someone', 'notes'].join('/');

const tgzWith = (skill: string, manifest: Record<string, unknown> = {}): Buffer =>
  makeTgz([
    {
      path: 'package/package.json',
      data: JSON.stringify({ ...MANIFEST, version: VERSION, ...manifest }),
    },
    { path: 'package/skill/kw/SKILL.md', data: skill },
  ]);
const TGZ = tgzWith(SKILL);
const integrity = (b: Uint8Array): string =>
  `sha512-${createHash('sha512').update(b).digest('base64')}`;

const registryFor = (tgz: Uint8Array): HubRegistry => ({
  publishedIntegrity: (v) => (v === VERSION ? integrity(tgz) : null),
  tagCommit: (v) => (v === VERSION ? COMMIT : null),
});

const material = (): Map<string, Buffer> =>
  buildMaterial({ tgz: TGZ, version: VERSION, commit: COMMIT, firstRegistration: true });

const check = (
  files: Map<string, Buffer>,
  o: { tgz?: Buffer; version?: string; registry?: HubRegistry; firstRegistration?: boolean } = {},
): string[] =>
  checkMaterial({
    files,
    tgz: o.tgz ?? TGZ,
    version: o.version ?? VERSION,
    registry: o.registry ?? registryFor(TGZ),
    rules: RULES,
    firstRegistration: o.firstRegistration ?? true,
  }).problems;

const editJson = (
  files: Map<string, Buffer>,
  name: string,
  edit: (o: Record<string, unknown>) => void,
): Map<string, Buffer> => {
  const o = JSON.parse(files.get(name)!.toString('utf8')) as Record<string, unknown>;
  edit(o);
  return files.set(name, Buffer.from(`${JSON.stringify(o, null, 2)}\n`));
};
const textOf = (files: Map<string, Buffer>, name: string): string =>
  files.get(name)!.toString('utf8');

describe('上架材料:生成结果', () => {
  it('恰为四个文件,正例零问题,目录形如 submissions/<namespace>/<name>@<version>', () => {
    const files = material();
    expect([...files.keys()].sort()).toEqual([...HUB_FILES].sort());
    expect(check(files)).toEqual([]);
    expect(materialDir(VERSION)).toBe(`submissions/agent-kit/kw@${VERSION}`);
  });

  it('skill.json 与 PROMOTION.json 的取值', () => {
    const files = material();
    expect(JSON.parse(textOf(files, 'skill.json'))).toEqual({
      schema: 'geoly.skills.skill/1',
      kind: 'skill',
      namespace: 'agent-kit',
      name: 'kw',
      version: VERSION,
      description: parseSkillFrontmatter(SKILL).description,
      license: 'MIT',
      clients: ['claude'],
      capabilities: ['external-tool', 'shell'],
      replaces: [],
      conflicts: [],
    });
    expect(JSON.parse(textOf(files, 'PROMOTION.json'))).toEqual({
      schema: 'geoly.skills.promotion-file/1',
      claim_owner: { kind: 'user', login: 'chovizzz' },
    });
  });

  it('SOURCE.md 带版本、tgz 摘要、提交短号、许可证与前置说明', () => {
    const text = textOf(material(), 'SOURCE.md');
    for (const want of [
      sha256Hex(TGZ),
      COMMIT.slice(0, 8),
      `npm i -g @chovizzz/kw@${VERSION}`,
      'claude mcp add',
      'Node.js 22',
      'MIT',
      `/blob/kw-v${VERSION}/packages/kw/docs/INSTALL.md#`,
    ])
      expect(text).toContain(want);
    expect(text).not.toContain(COMMIT.slice(0, 9));
  });

  it('发布包字段不含 scripts/,材料脚本不进包', () => {
    expect((MANIFEST.files as string[]).filter((f) => f.startsWith('scripts'))).toEqual([]);
  });
});

describe('M-DIST-HUB-SKILL-DIGEST:材料与已发布 tgz 同源', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-HUB-SKILL-DIGEST
  it('SKILL.md 与 tgz 里的逐字节相等', () => {
    expect(material().get('SKILL.md')!.equals(Buffer.from(SKILL, 'utf8'))).toBe(true);
  });
  it('负例:改一个字', () => {
    const files = material();
    files.set('SKILL.md', Buffer.from(SKILL.replace('只读', '只写')));
    expect(files.get('SKILL.md')!.equals(Buffer.from(SKILL))).toBe(false);
    expect(check(files)).toContain('skill:digest');
  });
  it('负例:版本未发布', () => {
    const registry: HubRegistry = { ...registryFor(TGZ), publishedIntegrity: () => null };
    expect(check(material(), { registry })).toEqual(['version:unpublished']);
  });
  it('负例:本地另打的 tgz 不是 registry 上那份字节', () => {
    const other = tgzWith(`${SKILL}\n`);
    const files = buildMaterial({
      tgz: other,
      version: VERSION,
      commit: COMMIT,
      firstRegistration: true,
    });
    expect(check(files, { tgz: other })).toEqual(['version:tgz_not_published']);
  });
  it('负例:摘要不符的 tgz 不解包(连不是 gzip 的字节也只停在摘要门),命令不写任何文件', () => {
    const garbage = Buffer.from('not a tgz');
    expect(check(material(), { tgz: garbage })).toEqual(['version:tgz_not_published']);
  });
  it('负例:材料里的提交与正式 tag 不符', () => {
    const registry: HubRegistry = { ...registryFor(TGZ), tagCommit: () => 'f'.repeat(40) };
    expect(check(material(), { registry })).toEqual(['content:SOURCE.md']);
  });
  it('tag 提交取自远端列表:附注 tag 取解引用行,缺失为 null', () => {
    const ref = `refs/tags/kw-v${VERSION}`;
    const [a, b] = ['a'.repeat(40), 'b'.repeat(40)];
    expect(tagCommitFromLsRemote(`${a}\t${ref}\n${b}\t${ref}^{}\n`, VERSION)).toBe(b);
    expect(tagCommitFromLsRemote(`${a}\t${ref}\n`, VERSION)).toBe(a);
    expect(tagCommitFromLsRemote(`${a}\t${ref}0\n`, VERSION)).toBeNull();
    expect(tagCommitFromLsRemote('', VERSION)).toBeNull();
  });
  it('负例:版本查询出错按拒绝处理', () => {
    const registry: HubRegistry = {
      ...registryFor(TGZ),
      publishedIntegrity: () => {
        throw new Error('offline');
      },
    };
    expect(check(material(), { registry })).toContain('registry:error');
  });
  it('负例:tag 缺失、版本形状不合、tgz 版本与声明不符', () => {
    const registry: HubRegistry = { ...registryFor(TGZ), tagCommit: () => null };
    expect(check(material(), { registry })).toEqual(['version:tag_missing']);
    expect(check(material(), { version: '1.0' })).toEqual(['version:shape']);
    expect(() => buildMaterial({ tgz: TGZ, version: '0.1.0', commit: COMMIT })).toThrow(
      'version:tgz_mismatch',
    );
  });
  it('负例:frontmatter 带 version 或 name 不符时拒绝生成', () => {
    for (const bad of [
      SKILL.replace('name: kw', 'name: other'),
      SKILL.replace('name: kw', 'name: kw\nversion: 1'),
    ])
      expect(() => buildMaterial({ tgz: tgzWith(bad), version: VERSION, commit: COMMIT })).toThrow(
        'skill:frontmatter',
      );
  });
});

describe('权威来源固定', () => {
  it('npm 查询同时钉缺省与 scope 的 registry;tag 按固定仓库地址查', () => {
    expect(npmViewArgs(VERSION, '/x/cache')).toEqual([
      'view',
      `@chovizzz/kw@${VERSION}`,
      'dist.integrity',
      `--registry=${HUB_REGISTRY_URL}`,
      `--@chovizzz:registry=${HUB_REGISTRY_URL}`,
      '--offline=false',
      '--prefer-online',
      '--cache=/x/cache',
    ]);
    expect(lsRemoteArgs(VERSION)).toContain(HUB_REPO_URL);
    expect(lsRemoteArgs(VERSION)).not.toContain('origin');
    expect((MANIFEST.repository as { url: string }).url).toBe(`git+${HUB_REPO_URL}`);
    expect(() => npmViewArgs('--x', '/x/cache')).toThrow('version:shape');
  });
  it('负例:npm 查询不给一次性缓存目录、或给相对路径,都拒', () => {
    expect(() => npmViewArgs(VERSION, '')).toThrow('cache:shape');
    expect(() => npmViewArgs(VERSION, 'cache')).toThrow('cache:shape');
    expect(() => npmViewArgs(VERSION, undefined as unknown as string)).toThrow('cache:shape');
  });
  it('负例:tgz 清单指向别的仓库', () => {
    const repository = { type: 'git', url: 'git+x', directory: 'packages/kw' };
    expect(() =>
      buildMaterial({ tgz: tgzWith(SKILL, { repository }), version: VERSION, commit: COMMIT }),
    ).toThrow('manifest:repository');
  });
});

describe('M-DIST-HUB-SCAN:材料全文过公开扫描', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-HUB-SCAN
  it.each(HUB_FILES)('负例:%s 植入合成私有路径', (name) => {
    const files = material();
    files.set(name, Buffer.concat([files.get(name)!, Buffer.from(`\n${PRIVATE_PATH}\n`)]));
    expect(check(files)).toContain(['scan', 'private_path', name].join(':'));
  });
  it('负例:已发布的技能本身含私有路径,同源也照样判红', () => {
    const tgz = tgzWith(`${SKILL}\n${PRIVATE_PATH}\n`);
    const files = buildMaterial({ tgz, version: VERSION, commit: COMMIT, firstRegistration: true });
    expect(check(files, { tgz, registry: registryFor(tgz) })).toEqual([
      ['scan', 'private_path', 'SKILL.md'].join(':'),
    ]);
  });
});

describe('文件集合与键集合', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-HUB-FILE-SET
  it('负例:多带一个内部文件、少一个文件', () => {
    const extra = material().set('kw.yaml', Buffer.from('model: {}\n'));
    expect(check(extra)).toContain('files:extra:kw.yaml');
    const missing = material();
    missing.delete('SOURCE.md');
    expect(check(missing)).toContain('files:missing:SOURCE.md');
  });
  // MUTATION-ANCHOR(测试侧): M-DIST-HUB-FIELDS
  it.each(['provenance', 'digest'])('负例:skill.json 带 %s', (key) => {
    const files = editJson(material(), 'skill.json', (o) => {
      o[key] = 'x';
    });
    expect(check(files)).toContain(`skill_json:extra_key:${key}`);
  });
  it.each(['id', 'author_github_id', 'submitted_by_pr'])('负例:claim_owner 带 %s', (key) => {
    const files = editJson(material(), 'PROMOTION.json', (o) => {
      (o.claim_owner as Record<string, unknown>)[key] = 'x';
    });
    expect(check(files)).toContain(`claim_owner:extra_key:${key}`);
  });
  it('负例:PROMOTION.json 顶层带 provenance;改所有者', () => {
    const extra = editJson(material(), 'PROMOTION.json', (o) => {
      o.provenance = { kind: 'original' };
    });
    expect(check(extra)).toContain('promotion:extra_key:provenance');
    const other = editJson(material(), 'PROMOTION.json', (o) => {
      o.claim_owner = { kind: 'user', login: 'someone-else' };
    });
    expect(check(other)).toEqual(['content:PROMOTION.json']);
  });
});

describe('命令外壳', () => {
  const run = (
    argv: string[],
    registry: HubRegistry = registryFor(TGZ),
    tgz: Buffer = TGZ,
  ): { code: number; written: Map<string, Uint8Array>; err: string[]; out: string[] } => {
    const written = new Map<string, Uint8Array>();
    const err: string[] = [];
    const out: string[] = [];
    const code = runHubMaterial(argv, {
      rulesPath: RULES_PATH,
      readFile: (p) =>
        p === 'kw.tgz' ? tgz : p === RULES_PATH ? readFileSync(p) : written.get(p)!,
      listDir: (p) => {
        const names = [...written.keys()].filter((k) => k.startsWith(`${p}/`));
        return names.length === 0
          ? null
          : names.map((k) => ({ name: k.slice(p.length + 1), isFile: true }));
      },
      makeDir: () => undefined,
      writeNewFile: (p, b) => void written.set(p, b),
      registry,
      out: (l) => void out.push(l),
      err: (l) => void err.push(l),
    });
    return { code, written, err, out };
  };
  const argv = ['--tgz', 'kw.tgz', '--version', VERSION, '--out', 'o', '--first-registration'];

  it('正例:写出四个文件并回读核对', () => {
    const r = run(argv);
    expect(r.code).toBe(0);
    expect([...r.written.keys()].sort()).toEqual(
      HUB_FILES.map((f) => `o/${materialDir(VERSION)}/${f}`).sort(),
    );
    expect(r.out.join('\n')).toContain('PASS');
  });
  it('一次运行里版本摘要与 tag 提交各只查一次', () => {
    const calls = { integrity: 0, tag: 0 };
    const base = registryFor(TGZ);
    const r = run(argv, {
      publishedIntegrity: (v) => {
        calls.integrity += 1;
        return base.publishedIntegrity(v);
      },
      tagCommit: (v) => {
        calls.tag += 1;
        return base.tagCommit(v);
      },
    });
    expect(r.code).toBe(0);
    expect(calls).toEqual({ integrity: 1, tag: 1 });
  });
  it('负例:未发布版本一个字节都不写', () => {
    const r = run(argv, { ...registryFor(TGZ), publishedIntegrity: () => null });
    expect(r.code).toBe(1);
    expect(r.written.size).toBe(0);
    expect(r.err).toContain('  version:unpublished');
    expect(r.out).toEqual([]);
  });
  it('负例:摘要不符的字节在解包前就拒,一个字节都不写', () => {
    const r = run(argv, registryFor(TGZ), Buffer.from('not a tgz'));
    expect(r.code).toBe(1);
    expect(r.written.size).toBe(0);
    expect(r.err).toEqual(['hub-material: FAIL', '  version:tgz_not_published']);
  });
  it('负例:--check 遇到多余文件,在读任何材料文件之前就拒', () => {
    const read: string[] = [];
    const err: string[] = [];
    const code = runHubMaterial([...argv, '--check'], {
      rulesPath: RULES_PATH,
      readFile: (p) => {
        read.push(p);
        return p === RULES_PATH ? readFileSync(p) : TGZ;
      },
      listDir: () => [...HUB_FILES, 'huge.bin'].map((name) => ({ name, isFile: true })),
      makeDir: () => undefined,
      writeNewFile: () => undefined,
      registry: registryFor(TGZ),
      out: () => undefined,
      err: (l) => void err.push(l),
    });
    expect(code).toBe(1);
    expect(err).toEqual(['hub-material: FAIL', '  files:extra:huge.bin']);
    expect(read).toEqual([RULES_PATH, 'kw.tgz']);
  });
  it('负例:--check 对空目录判红;参数不全退出码 2', () => {
    expect(run([...argv, '--check']).err).toContain('  out:missing');
    expect(run(argv.slice(0, 4)).code).toBe(2);
  });
});

describe('缺省(namespace 已注册):不生成 PROMOTION.json', () => {
  const ROUTINE = ['SKILL.md', 'SOURCE.md', 'skill.json'];
  const argv = ['--tgz', 'kw.tgz', '--version', VERSION, '--out', 'o'];
  const run = (args: string[], disk = new Map<string, Uint8Array>()) => {
    const err: string[] = [];
    const code = runHubMaterial(args, {
      rulesPath: RULES_PATH,
      readFile: (p) => (p === 'kw.tgz' ? TGZ : p === RULES_PATH ? readFileSync(p) : disk.get(p)!),
      listDir: (p) => {
        const names = [...disk.keys()].filter((k) => k.startsWith(`${p}/`));
        return names.length === 0
          ? null
          : names.map((k) => ({ name: k.slice(p.length + 1), isFile: true }));
      },
      makeDir: () => undefined,
      writeNewFile: (p, b) => void disk.set(p, b),
      registry: registryFor(TGZ),
      out: () => undefined,
      err: (l) => void err.push(l),
    });
    const names = [...disk.keys()].map((k) => k.slice(k.lastIndexOf('/') + 1)).sort();
    return { code, err, names, disk };
  };

  it('库口径:缺省生成的集合零问题;带认领文件即判多余', () => {
    const plain = buildMaterial({ tgz: TGZ, version: VERSION, commit: COMMIT });
    expect([...plain.keys()].sort()).toEqual(ROUTINE);
    expect(check(plain, { firstRegistration: false })).toEqual([]);
    expect(check(material(), { firstRegistration: false })).toContain('files:extra:PROMOTION.json');
  });

  it('只有布尔 true 才算首次注册:别的真值一律按更新版本的文件集合', () => {
    const loose = hubFiles as (v: unknown) => readonly string[];
    expect([...loose(true)].sort()).toEqual(['PROMOTION.json', ...ROUTINE]);
    for (const v of [1, 'true', 'false', {}, []]) {
      expect([...loose(v)].sort(), JSON.stringify(v)).toEqual(ROUTINE);
    }
  });

  it('缺省生成恰为三个文件,回读与 --check 都通过', () => {
    const r = run(argv);
    expect([r.code, r.names]).toEqual([0, ROUTINE]);
    expect(run([...argv, '--check'], r.disk).code).toBe(0);
  });

  it('--first-registration 生成带 PROMOTION.json 的四个文件,--check 同样带旗标才通过', () => {
    const r = run([...argv, '--first-registration']);
    expect([r.code, r.names]).toEqual([0, ['PROMOTION.json', ...ROUTINE]]);
    expect(run([...argv, '--first-registration', '--check'], r.disk).code).toBe(0);
    const plain = run([...argv, '--check'], r.disk);
    expect([plain.code, plain.err]).toEqual([
      1,
      ['hub-material: FAIL', '  files:extra:PROMOTION.json'],
    ]);
  });

  it('负例:首次注册的 --check 缺 PROMOTION.json;旗标重复给出退出码 2', () => {
    const r = run(argv);
    expect(run([...argv, '--first-registration', '--check'], r.disk).err).toEqual([
      'hub-material: FAIL',
      '  files:missing:PROMOTION.json',
    ]);
    expect(run([...argv, '--first-registration', '--first-registration']).code).toBe(2);
  });
});

describe('§21.8 第 5 条:主包现有技能里没有名为 kw 的', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-HUB-NO-COLLIDE
  it('仓库根 skills/ 的目录名与 frontmatter name 零重名', () => {
    const root = join(REPO_ROOT, 'skills');
    const dirs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    expect(dirs.length).toBeGreaterThan(0);
    const names = dirs.flatMap((d) => {
      const p = join(root, d, 'SKILL.md');
      const m = existsSync(p) ? /^name: (.+)$/m.exec(readFileSync(p, 'utf8')) : null;
      return m === null ? [d] : [d, m[1]!.trim()];
    });
    expect(skillNameCollisions(names)).toEqual([]);
  });
  it('负例:出现 kw / KW 即报', () => {
    expect(skillNameCollisions(['commit-checklist', 'kw'])).toEqual(['kw']);
    expect(skillNameCollisions(['KW'])).toEqual(['KW']);
  });
});
