/**
 * KW7 7c 工作流结构测试(CONTRACT §21.2、§21.3)。解析 `.github/workflows/` 下的 yaml,对 kw 的两条工作流逐条断言;
 * tag 文法步骤与 dist-tag 输入校验步骤用真 bash 执行(与 runner 的缺省 shell 选项相同)。
 * - M-DIST-TAG-NAMESPACE:主包 `v*` 与 kw `kw-v*` 的命中集合不相交,10 个样本各落预期一侧;
 * - M-DIST-TAG-SHAPE:第一步核 tag 文法;
 * - M-DIST-WORKFLOW-ISOLATED / M-DIST-TOKEN-SCOPE:kw-release 独立、凭据只在发布那一步;
 * - M-DIST-DISTTAG-PINNED:kw-dist-tag 包名写死,输入校验整串匹配;
 * - M-DIST-MAIN-UNTOUCHED(工作流部分):kw 工作流不提主包发布面与冻结字样;
 * - ci.yml 的 kw 打包演练 job 只新增,不进 if / needs / continue-on-error。
 */
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { KW_TAG_RE } from '../../scripts/lib/publish-gate.mjs';
import { REPO_ROOT } from '../helpers/deps.js';
import { tmpRoot } from '../helpers/real-process.js';
import { workflowMainViolations } from '../install/main-surface.mjs';
import { runBash } from './run-bash.js';
import { TAG_SAMPLES } from './tag-samples.js';

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
} & Record<string, unknown>;
type Job = { steps: Step[] } & Record<string, unknown>;
type Wf = { on: Record<string, unknown>; jobs: Record<string, Job> } & Record<string, unknown>;

const WF_DIR = join(REPO_ROOT, '.github', 'workflows');
const text = (f: string): string => readFileSync(join(WF_DIR, f), 'utf8');
/** yaml 1.2:`on` 是普通键(不会被读成布尔值)。 */
const wf = (f: string): Wf => parse(text(f)) as Wf;
const KW_RELEASE = 'kw-release.yml';
const KW_DIST_TAG = 'kw-dist-tag.yml';
const SHA_PIN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/;

/**
 * GitHub tag 过滤的最小实现:模式只许字面字符与 `*`(`*` 不跨 `/`);出现别的特殊字符就抛错(不在这里猜语义)。
 */
function ghGlob(pattern: string): RegExp {
  if (/[?+[\]!\\]|\*\*/.test(pattern)) throw new Error(`unsupported glob: ${pattern}`);
  const body = pattern
    .split('*')
    .map((s) => s.replace(/[.^$|(){}]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${body}$`);
}
const tagPatterns = (w: Wf): string[] => {
  const push = w.on['push'] as { tags?: unknown } | undefined;
  const tags = push?.tags;
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string'))
    throw new Error('no push.tags');
  return tags as string[];
};
const hits = (patterns: string[], tag: string): boolean =>
  patterns.some((p) => ghGlob(p).test(tag));

describe('M-DIST-TAG-NAMESPACE:主包 v* 与 kw-v* 互斥', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-TAG-NAMESPACE
  const main = tagPatterns(wf('release.yml'));
  const kw = tagPatterns(wf(KW_RELEASE));
  it('触发模式:主包原样 v*,kw 恰为 kw-v*', () => {
    expect(main).toEqual(['v*']);
    expect(kw).toEqual(['kw-v*']);
  });
  it.each([...TAG_SAMPLES])('%s -> 主包 %s / kw %s', (tag, inMain, inKw) => {
    expect(hits(main, tag)).toBe(inMain);
    expect(hits(kw, tag)).toBe(inKw);
    expect(hits(main, tag) && hits(kw, tag)).toBe(false);
  });
  it('kw 的合法 tag 都被 kw-v* 触发、都不被 v* 触发(kw 版本 tag 不以 v 开头)', () => {
    for (const [tag, , , ok] of TAG_SAMPLES)
      if (ok) {
        expect(hits(kw, tag)).toBe(true);
        expect(hits(main, tag)).toBe(false);
      }
  });
  it('kw-release 只由 tag push 触发', () => {
    expect(Object.keys(wf(KW_RELEASE).on)).toEqual(['push']);
    expect(Object.keys(wf(KW_RELEASE).on['push'] as object)).toEqual(['tags']);
  });
  it('glob 实现自测:不支持的模式抛错', () => {
    expect(() => ghGlob('v[0-9]*')).toThrow();
    expect(() => ghGlob('kw-v**')).toThrow();
    expect(ghGlob('v*').test('v1/2')).toBe(false);
  });
});

const release = wf(KW_RELEASE);
const relJobs = Object.entries(release.jobs);
const publishJob = release.jobs['kw-publish'] as Job;
const steps = publishJob.steps;
const RELEASE_TEXT = text(KW_RELEASE);

describe('M-DIST-TAG-SHAPE:第一步核 tag 文法', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-TAG-SHAPE
  const first = steps[0] as Step;
  it('第一步是文法检查,不依赖检出;文法与契约 / 脚本逐字相同', () => {
    expect(first.name).toBe('kw tag shape');
    expect(first.uses).toBeUndefined();
    const m = /^KW_TAG_RE='([^']+)'$/m.exec(first.run ?? '');
    expect(m?.[1]).toBe(KW_TAG_RE.source);
    expect(publishJob['env']).toEqual({
      KW_TAG: '${{ github.ref_name }}',
      KW_REF: '${{ github.ref }}',
    });
  });
  const run = (tag: string, ref = `refs/tags/${tag}`): ReturnType<typeof runBash> =>
    runBash(first.run ?? 'exit 99', { KW_TAG: tag, KW_REF: ref });
  it.each([...TAG_SAMPLES].filter(([, , inKw]) => inKw))(
    '%s(命中 kw-v*)执行该步:合文法才退出 0',
    async (tag, _m, _k, ok) => {
      const r = await run(tag);
      expect(r.code === 0).toBe(ok);
      if (!ok) expect(r.err).toContain('kw tag shape: refusing');
    },
  );
  it('ref 不是 refs/tags/<tag>、tag 带换行 -> 非零', async () => {
    expect((await run('kw-v0.1.0', 'refs/heads/kw-v0.1.0')).code).not.toBe(0);
    expect((await run('kw-v0.1.0\nx', 'refs/tags/kw-v0.1.0\nx')).code).not.toBe(0);
  });
});

describe('M-DIST-WORKFLOW-ISOLATED:kw-release 独立,不连带主包', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-WORKFLOW-ISOLATED
  it('只有一个 job,无 needs / if / continue-on-error / strategy', () => {
    expect(relJobs.map(([k]) => k)).toEqual(['kw-publish']);
    for (const key of ['needs', 'if', 'continue-on-error', 'strategy', 'uses'])
      expect(publishJob[key], key).toBeUndefined();
    for (const s of steps) {
      expect(s['if'], s.name).toBeUndefined();
      expect(s['continue-on-error'], s.name).toBeUndefined();
    }
  });
  it('并发组以 kw-release- 开头且不取消进行中的运行', () => {
    const c = release['concurrency'] as { group: string; 'cancel-in-progress': boolean };
    expect(c.group.startsWith('kw-release-')).toBe(true);
    expect(c['cancel-in-progress']).toBe(false);
    const mainGroup = (wf('release.yml')['concurrency'] as { group: string }).group;
    expect(c.group).not.toBe(mainGroup);
  });
  it('权限:工作流级只有 contents: read;id-token: write 只在发布 job', () => {
    expect(release['permissions']).toEqual({ contents: 'read' });
    expect(publishJob['permissions']).toEqual({ contents: 'read', 'id-token': 'write' });
  });
  it('环境与凭据(Q5):npm-publish 与 NPM_TOKEN,不新增别的 secret', () => {
    expect(publishJob['environment']).toBe('npm-publish');
    expect([...RELEASE_TEXT.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1])).toEqual([
      'NPM_TOKEN',
    ]);
  });
  it('action 全部按提交 SHA 钉版;无本地 action / 可复用工作流', () => {
    const uses = steps.flatMap((s) => (s.uses === undefined ? [] : [s.uses]));
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u, u).toMatch(SHA_PIN);
  });
  it('触发与引用:无 pull_request_target / workflow_call / workflow_run / workflow_dispatch', () => {
    for (const w of ['pull_request_target', 'workflow_call', 'workflow_run', 'workflow_dispatch'])
      expect(RELEASE_TEXT).not.toContain(w);
  });
  it('不被任何别的工作流引用;没有工作流以 workflow_run 等待别的工作流', () => {
    const files = readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f));
    expect(files).toContain(KW_RELEASE);
    expect(files).toContain('release.yml');
    for (const f of files) {
      const t = text(f);
      expect(t, f).not.toContain('workflow_run');
      if (f !== KW_RELEASE) {
        expect(t, f).not.toContain('kw-release.yml');
        expect(t, f).not.toMatch(/(?<![\w-])kw-publish(?![\w-])/);
      }
      if (f !== KW_RELEASE && f !== KW_DIST_TAG) expect(t, f).not.toContain('kw-dist-tag.yml');
    }
  });
  it('npm publish 恰一次,在最后一步,只发门禁复核过的 $KW_TGZ,带 --provenance --access public --ignore-scripts --tag', () => {
    expect(RELEASE_TEXT.match(/npm publish/g)?.length).toBe(1);
    const last = steps[steps.length - 1] as Step;
    expect(last.name).toBe('Publish kw to npm');
    const line = (last.run ?? '').split('\n').find((l) => l.includes('npm publish'));
    expect(line?.trim()).toBe(
      'npm publish "$KW_TGZ" --provenance --access public --ignore-scripts --tag "$KW_DIST_TAG"',
    );
    expect(last['working-directory']).toBe('packages/kw');
  });
  it('预发布版本只进 rc,其余进 latest(执行发布步骤里的选择语句)', async () => {
    const last = steps[steps.length - 1] as Step;
    const pick = (last.run ?? '').split('\n')[0] ?? '';
    expect(pick).toMatch(/^case "\$KW_TAG" in/);
    for (const [tag, want] of [
      ['kw-v0.1.0-rc.0', 'rc'],
      ['kw-v0.1.0', 'latest'],
      ['kw-v1.2.3-rc.10', 'rc'],
    ] as const) {
      const r = await runBash(`${pick}\nprintf '%s' "$KW_DIST_TAG"`, { KW_TAG: tag });
      expect([r.code, r.out]).toEqual([0, want]);
    }
  });
  it('检查过的 tgz 就是发布的 tgz:打包步算摘要 → 打包门禁 → 发布核对 → 写入环境;发布前复核同一对变量', () => {
    const names = steps.map((s) => s.name);
    const pack = steps.find((s) => s.name === 'Pack and gate the kw tarball')?.run ?? '';
    const ordered = [
      'KW_TGZ_SHA256="$(sha256sum "$KW_TGZ" | cut -d \' \' -f 1)"',
      'node packages/kw/scripts/pack-check.mjs --tgz "$KW_TGZ" --sha256 "$KW_TGZ_SHA256"',
      'node packages/kw/scripts/check-kw-publish.mjs tgz --tgz "$KW_TGZ" --sha256 "$KW_TGZ_SHA256" --tag "$KW_TAG"',
      'echo "KW_TGZ=$KW_TGZ" >> "$GITHUB_ENV"',
      'echo "KW_TGZ_SHA256=$KW_TGZ_SHA256" >> "$GITHUB_ENV"',
    ];
    let at = -1;
    for (const l of ordered) {
      const i = pack.indexOf(l);
      expect(i, l).toBeGreaterThan(at);
      at = i;
    }
    expect(RELEASE_TEXT.match(/npm pack/g)?.length).toBe(1);
    expect(names.slice(-2)).toEqual(['Re-verify kw tarball before publish', 'Publish kw to npm']);
    expect(steps[steps.length - 2]?.run).toBe(
      'node packages/kw/scripts/check-kw-publish.mjs tgz --tgz "$KW_TGZ" --sha256 "$KW_TGZ_SHA256" --tag "$KW_TAG"',
    );
    expect(names.indexOf('kw build')).toBeLessThan(names.indexOf('Pack and gate the kw tarball'));
  });
  it('发布前置与 kw 全门禁都在打包之前;tag 在 main 上的核对先 fetch main', () => {
    const names = steps.map((s) => s.name ?? '');
    const runs = steps.map((s) => s.run ?? '');
    const pre = runs.findIndex((r) => r.includes('check-kw-publish.mjs preflight'));
    expect(runs[pre]).toBe(
      'git fetch --no-tags origin main\nnode packages/kw/scripts/check-kw-publish.mjs preflight --tag "$KW_TAG" --commit "$GITHUB_SHA"\n',
    );
    const packAt = names.indexOf('Pack and gate the kw tarball');
    for (const cmd of [
      'check-kw-publish.mjs preflight',
      'pnpm --filter @chovizzz/kw run typecheck',
      'pnpm --filter @chovizzz/kw run test',
      'pnpm --filter @chovizzz/kw run test:object-emulated',
      'pnpm --filter @chovizzz/kw run test:ssh-conformance',
      'pnpm exec eslint packages/kw',
      'pnpm exec prettier --check packages/kw',
    ]) {
      const i = runs.findIndex((r) => r.includes(cmd));
      expect(i, cmd).toBeGreaterThan(0);
      expect(i, cmd).toBeLessThan(packAt);
    }
    const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with).toEqual({ 'fetch-depth': 0, 'persist-credentials': false });
  });
  it('三组 kw 测试与 ci.yml 里 kw 的三个 job 是同一组命令', () => {
    const ci = wf('ci.yml');
    const ciRuns = Object.values(ci.jobs).flatMap((j) => j.steps.map((s) => s.run ?? ''));
    for (const cmd of [
      'pnpm --filter @chovizzz/kw run test',
      'pnpm --filter @chovizzz/kw run test:object-emulated',
      'pnpm --filter @chovizzz/kw run test:ssh-conformance',
    ]) {
      expect(ciRuns, cmd).toContain(cmd);
      expect(steps.map((s) => s.run)).toContain(cmd);
    }
  });
  it('不写仓库、不打 tag、不推分支、不改 dist-tag', () => {
    for (const w of ['git push', 'git tag', 'npm dist-tag', 'gh release', 'contents: write'])
      expect(RELEASE_TEXT).not.toContain(w);
  });
});

describe('M-DIST-TOKEN-SCOPE:凭据只在发布那一步', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-TOKEN-SCOPE
  it('kw-release:NODE_AUTH_TOKEN 只在最后一步的 env;工作流级 / job 级 env 没有它', () => {
    expect(RELEASE_TEXT.match(/NODE_AUTH_TOKEN/g)?.length).toBe(1);
    expect(RELEASE_TEXT.match(/secrets\./g)?.length).toBe(1);
    expect(release['env']).toBeUndefined();
    expect(Object.keys((publishJob['env'] ?? {}) as object)).not.toContain('NODE_AUTH_TOKEN');
    const last = steps[steps.length - 1] as Step;
    // 键值对拼出来:字面写「凭据类环境变量名: 值」会被仓库脱敏扫描当成赋值
    const authEnv = ['NODE', 'AUTH', 'TOKEN'].join('_');
    expect(last.env).toEqual(Object.fromEntries([[authEnv, '${{ secrets.NPM_TOKEN }}']]));
    for (const s of steps.slice(0, -1)) expect(JSON.stringify(s), s.name).not.toContain('secrets');
  });
  it('kw-dist-tag:NODE_AUTH_TOKEN 只在设置 dist-tag 那一步', () => {
    const d = wf(KW_DIST_TAG);
    const t = text(KW_DIST_TAG);
    expect(t.match(/NODE_AUTH_TOKEN/g)?.length).toBe(1);
    expect(t.match(/secrets\./g)?.length).toBe(1);
    expect(d['env']).toBeUndefined();
    const ds = (d.jobs['kw-dist-tag'] as Job).steps;
    expect(ds[ds.length - 1]?.env?.['NODE_AUTH_TOKEN']).toBe('${{ secrets.NPM_TOKEN }}');
    for (const s of ds.slice(0, -1)) expect(JSON.stringify(s), s.name).not.toContain('secrets');
  });
});

describe('M-DIST-DISTTAG-PINNED:kw-dist-tag 包名写死、输入校验', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-DISTTAG-PINNED
  const d = wf(KW_DIST_TAG);
  const t = text(KW_DIST_TAG);
  const job = d.jobs['kw-dist-tag'] as Job;
  it('只由 workflow_dispatch 触发,输入恰为 version 与 tag', () => {
    expect(Object.keys(d.on)).toEqual(['workflow_dispatch']);
    const inputs = (d.on['workflow_dispatch'] as { inputs: Record<string, unknown> }).inputs;
    expect(Object.keys(inputs).sort()).toEqual(['tag', 'version']);
    expect(Object.keys(d.jobs)).toEqual(['kw-dist-tag']);
    expect(job['environment']).toBe('npm-publish');
    expect(d['permissions']).toEqual({ contents: 'read' });
    expect(job['permissions']).toBeUndefined();
  });
  it('每条 npm 命令的包名都是字面的 @chovizzz/kw;不发布;run 里不直接展开输入表达式', () => {
    const npmLines = job.steps
      .flatMap((s) => (s.run ?? '').split('\n'))
      .map((l) => l.trim())
      .filter((l) => l.startsWith('npm '));
    expect(npmLines).toEqual([
      'npm dist-tag add "@chovizzz/kw@${VERSION}" "${TAG}"',
      'npm dist-tag ls @chovizzz/kw',
    ]);
    expect(t).not.toContain('agent-kit');
    expect(t).not.toContain('npm publish');
    for (const s of job.steps) expect(s.run ?? '', s.name).not.toContain('${{');
  });
  it('输入校验在设置之前;action 按 SHA 钉版', () => {
    expect(job.steps.map((s) => s.name)).toEqual([
      'Validate inputs',
      'Setup Node',
      'Set kw dist-tag',
    ]);
    for (const s of job.steps) if (s.uses !== undefined) expect(s.uses).toMatch(SHA_PIN);
  });
  const validate = (VERSION: string, TAG: string): ReturnType<typeof runBash> =>
    runBash(job.steps[0]?.run ?? 'exit 99', { VERSION, TAG });
  it('合形状的输入通过', async () => {
    const ok: Array<[string, string]> = [
      ['0.1.0', 'latest'],
      ['0.1.0-rc.0', 'rc'],
      ['12.0.3', 'next-1'],
    ];
    for (const [v, tag] of ok) expect((await validate(v, tag)).code, `${v} ${tag}`).toBe(0);
  });
  it.each([
    ['0.1', 'latest'],
    ['01.0.0', 'latest'],
    ['0.1.0-beta.1', 'latest'],
    ['0.1.0\n9.9.9', 'latest'],
    ['0.1.0', 'Latest'],
    ['0.1.0', 'latest\nrc'],
    ['0.1.0', ''],
    ['', 'latest'],
    ['0.1.0', 'a'.repeat(32)],
  ])('不合形状 %j %j -> 退出码 2', async (v, tag) => {
    expect((await validate(v, tag)).code).toBe(2);
  });
});

describe('M-DIST-MAIN-UNTOUCHED(工作流部分):kw 工作流不提主包发布面与冻结字样', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-MAIN-UNTOUCHED
  it.each([KW_RELEASE, KW_DIST_TAG])('%s 零违例', (f) => {
    expect(workflowMainViolations(text(f))).toEqual([]);
  });
  it('负例:读冻结文件、调根脚本、写根 package.json、引用主包工作流、本地 action 各判红', () => {
    const base = text(KW_RELEASE);
    const add = (line: string): string[] => workflowMainViolations(`${base}\n${line}\n`);
    expect(add('      - run: test ! -e RELEASE_FREEZE')).toContain('mention:RELEASE_FREEZE');
    expect(add('      - run: node scripts/tgz-digest.mjs print x')).toEqual([
      'mention:tgz-digest',
      'root_scripts:scripts/',
    ]);
    expect(add('      - run: node scripts/other.mjs')).toEqual(['root_scripts:scripts/']);
    expect(add('      - run: node ./scripts/other.mjs')).toEqual(['root_scripts:./scripts/']);
    expect(add("      - run: node -e \"require('fs').writeFileSync('package.json','')\"")).toEqual([
      'root_package_json:package.json',
    ]);
    expect(add('      - uses: ./.github/workflows/release.yml')).toEqual([
      'mention:workflows/release.yml',
      'uses:local',
    ]);
    expect(add('      - uses: ./.github/actions/x')).toEqual(['uses:local']);
    // kw 自己的路径不误伤
    expect(add('      - run: node packages/kw/scripts/x.mjs packages/kw/package.json')).toEqual([]);
  });
});

describe('ci.yml 的 kw 打包演练 job(只新增,非必需检查)', () => {
  const ci = wf('ci.yml');
  const job = ci.jobs['kw-pack-dry-run'] as Job;
  it('无条件运行;不引用发布凭据;npm publish 只带 --dry-run', () => {
    expect(job).toBeDefined();
    for (const key of ['if', 'needs', 'continue-on-error', 'environment', 'permissions'])
      expect(job[key], key).toBeUndefined();
    const runs = job.steps.map((s) => s.run ?? '').join('\n');
    expect(JSON.stringify(job)).not.toContain('secrets');
    expect(runs).toContain('node packages/kw/scripts/pack-check.mjs --tgz "$KW_TGZ"');
    expect(runs).toContain('node packages/kw/scripts/check-kw-publish.mjs tgz --tgz "$KW_TGZ"');
    const publishes = runs.split('\n').filter((l) => l.includes('npm publish'));
    expect(publishes).toHaveLength(1);
    expect(publishes[0]).toContain('--dry-run');
    for (const s of job.steps) if (s.uses !== undefined) expect(s.uses).toMatch(SHA_PIN);
  });
  it('安装与 Node 版本同 verify', () => {
    const setup = (j: Job | undefined): unknown[] =>
      (j?.steps ?? [])
        .filter((s) => s.uses !== undefined && !s.uses.startsWith('actions/checkout@'))
        .map((s) => [s.uses, s.with]);
    expect(setup(job)).toEqual(setup(ci.jobs['verify']));
  });
});

describe('两处打包之前都构建查询 Worker 部署包(§21.13)', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-PACK-BUILD-WORKER
  it.each([
    ['kw-release', () => wf(KW_RELEASE).jobs['kw-publish'] as Job],
    ['ci', () => wf('ci.yml').jobs['kw-pack-dry-run'] as Job],
  ])('%s:build:worker 恰一次,且在 npm pack 之前', (_n, job) => {
    const runs = job().steps.map((s) => s.run ?? '');
    const at = runs.indexOf('pnpm --filter @chovizzz/kw run build:worker');
    expect(at).toBeGreaterThan(-1);
    expect(runs.filter((r) => r.includes('build:worker'))).toHaveLength(1);
    expect(at).toBeLessThan(runs.findIndex((r) => r.includes('npm pack')));
  });
});

describe('打包输入只有常规文件:两处安装逐个复制文件,打包前核内置 yaml 无多链接文件', () => {
  const rel = wf(KW_RELEASE).jobs['kw-publish'] as Job;
  const ci = wf('ci.yml').jobs['kw-pack-dry-run'] as Job;
  const INSTALL = 'pnpm install --frozen-lockfile --ignore-scripts --package-import-method=copy';
  const installRun = (j: Job): string[] =>
    j.steps.map((s) => s.run ?? '').filter((r) => r.startsWith('pnpm install'));
  const packRun = (j: Job): string[] =>
    (j.steps.find((s) => (s.run ?? '').includes('npm pack'))?.run ?? '').split('\n');
  const LINK_CHECK = packRun(rel).filter((l) => l.includes('KW_LINKED'));

  it('两处安装同为逐个复制(copy),不用硬链接导入', () => {
    expect(installRun(rel)).toEqual([INSTALL]);
    expect(installRun(ci)).toEqual([INSTALL]);
  });
  it('两处打包步从第一行到打包门禁逐行相同;无多链接检查在 npm pack 之前', () => {
    const upToGate = (j: Job): string[] => {
      const lines = packRun(j);
      return lines.slice(0, lines.findIndex((l) => l.includes('scripts/pack-check.mjs')) + 1);
    };
    expect(upToGate(rel).length).toBeGreaterThan(4);
    expect(upToGate(ci)).toEqual(upToGate(rel));
    expect(LINK_CHECK).toHaveLength(2);
    const lines = packRun(rel);
    const packAt = lines.findIndex((l) => l.includes('npm pack'));
    for (const l of LINK_CHECK) expect(lines.indexOf(l)).toBeLessThan(packAt);
  });

  /** 在临时目录里按 pnpm 的布局放内置 yaml(符号链接指向真实目录),执行打包步的两行检查。 */
  async function linkCheck(layout: 'hardlink' | 'copy' | 'missing'): Promise<{
    code: number | null;
    err: string;
  }> {
    const root = tmpRoot('kw-linkcheck-');
    try {
      const real = join(root, 'store', 'yaml');
      mkdirSync(join(real, 'dist', 'core'), { recursive: true });
      mkdirSync(join(real, 'dist', 'yaml-1.1'), { recursive: true });
      writeFileSync(join(real, 'dist', 'core', 'float.d.ts'), 'export {};\n');
      if (layout === 'hardlink')
        linkSync(
          join(real, 'dist', 'core', 'float.d.ts'),
          join(real, 'dist', 'yaml-1.1', 'float.d.ts'),
        );
      else
        copyFileSync(
          join(real, 'dist', 'core', 'float.d.ts'),
          join(real, 'dist', 'yaml-1.1', 'float.d.ts'),
        );
      mkdirSync(join(root, 'packages', 'kw', 'node_modules'), { recursive: true });
      if (layout !== 'missing')
        symlinkSync(real, join(root, 'packages', 'kw', 'node_modules', 'yaml'), 'dir');
      const r = await runBash(LINK_CHECK.join('\n'), {}, root);
      return { code: r.code, err: r.err };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  it('内置 yaml 里两个文件共用 inode -> 打包前就失败并列出文件', async () => {
    const r = await linkCheck('hardlink');
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('dist/core/float.d.ts');
    expect(r.err).toContain('dist/yaml-1.1/float.d.ts');
  });
  it('内容相同但各自独立的文件 -> 通过', async () => {
    expect(await linkCheck('copy')).toEqual({ code: 0, err: '' });
  });
  it('内置 yaml 不存在 -> 失败(不因 find 出错而空转放行)', async () => {
    expect((await linkCheck('missing')).code).not.toBe(0);
  });
});
