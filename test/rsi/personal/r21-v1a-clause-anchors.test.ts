/**
 * S5 前置补测:V1a 条款里「没有现成测试可挂标题」的几条(R21-1.1 / 1.3 / 1.8 / 3.9 / 4.6)。
 * 这几条要么是「永不做」类的否定条款,要么是封闭枚举;用源码扫描(只看 AST 里的字符串字面量,不看注释)加封闭集合对拍来钉住。
 * 每条都带一个对照:扫描器在合成输入上必须报出违规(防止扫描器本身退化成永远通过)。
 */
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { HOME_WRITE_TABLE } from '../../../src/contracts/sync.js';
import { RsiAutoSchema } from '../../../src/contracts/rsi.js';
import {
  RSI_TERMINAL_REASONS,
  RSI_TRANSITION_REASONS_NORMAL,
  RSI_TRANSITION_REASONS_TERMINATING,
} from '../../../src/contracts/rsi.js';
import {
  PersonalLifecycleRecordSchema,
  RsiTransitionReasonSchema,
} from '../../../src/contracts/rsi-personal.js';
import { LifecycleRecordSchema } from '../../../src/contracts/lifecycle.js';
import { readDir, readText } from '../../../src/io/read-fs.js';
import { PERSONAL_REPO_REL, PERSONAL_STATE_REL } from '../../../src/rsi/personal/home-paths.js';
import { REPO_ROOT } from '../../helpers/tmp.js';
import { FULL } from '../../contracts/r21-w0-doc.js';
import { rec } from './transition-fixture.js';

async function tsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readDir(dir)) {
    const p = path.join(dir, e.name);
    if (e.isDirectory) out.push(...(await tsFiles(p)));
    else if (e.isFile && p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const rel = (p: string): string => path.relative(REPO_ROOT, p).split(path.sep).join('/');

/** 源码里全部字符串字面量 / 模板文本(不含注释) */
export function literalsOf(src: string): string[] {
  const sf = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      out.push(n.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** 全部 import / export-from / 动态 import 的模块说明符 */
export function specifiersOf(src: string): string[] {
  const sf = ts.createSourceFile('x.ts', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier !== undefined &&
      ts.isStringLiteral(n.moduleSpecifier)
    ) {
      out.push(n.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] !== undefined &&
      ts.isStringLiteralLike(n.arguments[0])
    ) {
      out.push(n.arguments[0].text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** 自动路径(worker / tick / 个人层 / 灰度 / 账 / 自动命令 / 装配)的源文件;不含用户显式执行的 `rsi hooks` 与 purge 前台命令 */
async function autoPathFiles(): Promise<string[]> {
  const rsi = path.join(REPO_ROOT, 'src/rsi');
  const dirs = ['personal', 'auto', 'canary', 'store'].map((d) => path.join(rsi, d));
  const out: string[] = [];
  for (const d of dirs) out.push(...(await tsFiles(d)));
  for (const e of await readDir(rsi)) {
    if (
      e.isFile &&
      /^(worker|worker-entry|tick|hint|hook-entry|assemble-[a-z-]+)\.ts$/.test(e.name)
    ) {
      out.push(path.join(rsi, e.name));
    }
  }
  return out.sort();
}

const FORBIDDEN_AUTO_ARGV = new Set([
  'push',
  'fetch',
  'pull',
  'clone',
  'publish',
  'tag',
  'gh',
  'npm',
  'npx',
  'pnpm',
  'curl',
  'wget',
  'ssh',
  'scp',
]);
const FORBIDDEN_AUTO_TARGET =
  /settings(?:\.local)?\.json|hooks\.json|\.codex\/config\.toml|team_project_keys/;

export function autoPathViolations(src: string): string[] {
  const bad: string[] = [];
  for (const lit of literalsOf(src)) {
    if (FORBIDDEN_AUTO_ARGV.has(lit) || FORBIDDEN_AUTO_TARGET.test(lit)) bad.push(lit);
  }
  return bad;
}

const FORBIDDEN_CLAIM = /防篡改|可证明|tamper[- ]?proof|tamper[- ]?evident/i;

describe('R21-1.1 只有个人层', () => {
  it('R21-1.1 私有仓库与本机状态都在 kit 自己的 HOME 目录之内、路径固定;[rsi.auto] 没有团队层 / 远端同步的键', () => {
    const kit = HOME_WRITE_TABLE.filter((e) => e.owner === 'kit').map((e) => e.path);
    expect(PERSONAL_REPO_REL).toBe('.local/share/agent-kit/personal');
    for (const r of [PERSONAL_REPO_REL, PERSONAL_STATE_REL]) {
      expect(
        kit.some((p) => `${r}/`.startsWith(p)),
        r,
      ).toBe(true);
    }
    // 对照:kit 条目之外的位置不算
    expect(kit.some((p) => '.config/agent-kit/personal/'.startsWith(p))).toBe(false);
    // [rsi.auto] 是 strict 对象:只有 enabled / profile / exec,团队 / 远端 / 同步类的键一律不合规;对照:合法键通过
    expect(RsiAutoSchema.safeParse({ enabled: true }).success).toBe(true);
    for (const k of ['team', 'team_repo', 'remote', 'sync_remote', 'push', 'repo']) {
      expect(RsiAutoSchema.safeParse({ enabled: true, [k]: true }).success, k).toBe(false);
    }
  });
});

describe('R21-1.3 自动路径永不做', () => {
  it('R21-1.3 自动路径源码里没有 push / fetch / publish / tag / gh / npm 等外联命令字面量,也不碰 agent 配置与团队键', async () => {
    const files = await autoPathFiles();
    expect(files.length).toBeGreaterThan(50);
    const hits: string[] = [];
    for (const f of files) {
      for (const v of autoPathViolations(await readText(f))) hits.push(`${rel(f)}: ${v}`);
    }
    expect(hits).toEqual([]);
  });

  it('R21-1.3 对照:扫描器对合成源码报出违规,注释里的同形文字不算', () => {
    expect(autoPathViolations(`run(['git', 'push', 'origin'])`)).toEqual(['push']);
    expect(autoPathViolations(`const f = '.claude/settings.json';`)).toEqual([
      '.claude/settings.json',
    ]);
    expect(autoPathViolations(`spawn('npm', ['publish'])`)).toEqual(['npm', 'publish']);
    expect(autoPathViolations(`// push 到远端\n/* settings.json */ const a = 1;`)).toEqual([]);
  });
});

describe('R21-1.8 威胁模型措辞', () => {
  it('R21-1.8 kit 输出与文档文案里不出现「防篡改」「可证明」等承诺性措辞(只看字符串字面量)', async () => {
    const files = [
      ...(await tsFiles(path.join(REPO_ROOT, 'src/rsi'))),
      path.join(REPO_ROOT, 'src/contracts/rsi.ts'),
      path.join(REPO_ROOT, 'src/contracts/rsi-personal.ts'),
      path.join(REPO_ROOT, 'src/contracts/rsi-store.ts'),
    ];
    const hits: string[] = [];
    for (const f of files) {
      for (const lit of literalsOf(await readText(f))) {
        if (FORBIDDEN_CLAIM.test(lit)) hits.push(`${rel(f)}: ${lit.slice(0, 60)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('R21-1.8 对照:扫描器认得这些措辞;「kit 路径可追踪」不在禁用之列', () => {
    for (const bad of ['本日志防篡改', '结果可证明', 'tamper-proof log', 'Tamper Evident']) {
      expect(FORBIDDEN_CLAIM.test(bad), bad).toBe(true);
    }
    expect(FORBIDDEN_CLAIM.test('kit 路径可追踪')).toBe(false);
    expect(literalsOf(`// 可证明\nconst a = '可追踪';`)).toEqual(['可追踪']);
  });
});

describe('R21-3.9 与 §18 不混用', () => {
  it('R21-3.9 两种生命周期记录的 schema 互不接受;框架人工路径的源码不 import 个人层;个人层只借用 rule-hash', async () => {
    const personal = rec('shadow');
    expect(PersonalLifecycleRecordSchema.safeParse(personal).success).toBe(true);
    expect(LifecycleRecordSchema.safeParse(personal).success).toBe(false);

    // 框架人工路径(src/lifecycle/**、attest / promote / retire 命令)不 import 个人层契约或实现
    const framework = [
      ...(await tsFiles(path.join(REPO_ROOT, 'src/lifecycle'))),
      ...['attest', 'promote', 'retire'].map((n) => path.join(REPO_ROOT, `src/commands/${n}.ts`)),
    ];
    expect(framework.length).toBeGreaterThan(8);
    const leaks: string[] = [];
    for (const f of framework) {
      for (const s of specifiersOf(await readText(f))) {
        if (/rsi-personal|\/rsi\/personal\//.test(s)) leaks.push(`${rel(f)} → ${s}`);
      }
    }
    expect(leaks).toEqual([]);

    // 反向:个人层(src/rsi/**)对 src/lifecycle 的依赖只有纯哈希函数模块 rule-hash
    const used = new Set<string>();
    for (const f of await tsFiles(path.join(REPO_ROOT, 'src/rsi'))) {
      for (const s of specifiersOf(await readText(f))) {
        const m = /(?:^|\/)lifecycle\/([^/]+?)(?:\.js)?$/.exec(s);
        if (m !== null) used.add(m[1] as string);
      }
    }
    expect([...used].sort()).toEqual(['rule-hash']);

    // 对照:扫描器认得这种 import
    expect(
      specifiersOf(`import x from '../contracts/rsi-personal.js'; await import('./a.js');`),
    ).toEqual(['../contracts/rsi-personal.js', './a.js']);
  });
});

describe('R21-4.6 终态理由码与转移原因码是封闭枚举', () => {
  // 契约 R21-4.6 的原文清单(手写);N4 另增的码单列
  const CONTRACT_TERMINAL = [
    'auto_rollback',
    'auto_expired',
    'vetoed',
    'no_hit',
    'rejected_gate',
    'tainted',
    'static_sync_timeout',
    'cleared',
  ];
  const N4_TERMINAL = ['judge_rejected'];
  const CONTRACT_NORMAL = [
    'ingested',
    'gates_passed',
    'shadow_hits_met',
    'evidence_ready',
    'decided_better',
    'holdout_passed',
    'deploy_injected',
    'static_released',
    'sync_ok',
    'withdraw_done',
    'residual_ended',
    'exec_enabled',
    'exec_unrestricted',
    'compensation_done',
    'revocation_reconciled',
    'retire_done',
  ];
  const CONTRACT_TERMINATING = [
    'harm_c1',
    'harm_c2',
    'harm_c3',
    'harm_c4',
    'harm_c6',
    'limit_reached',
    'vetoed',
    'tainted',
    'cleared',
    'identity_changed',
    'exec_post_check_failed',
    'exec_timeout_unclean',
    'static_sync_timeout',
    'withdraw_120',
    'no_hit',
  ];
  const N4_TERMINATING = ['judge_reject', 'judge_injection'];

  it('R21-4.6 代码里的三个枚举与契约原文清单逐项相等(N4 增的码单列),且契约行里确有这些码', () => {
    expect([...RSI_TERMINAL_REASONS].sort()).toEqual([...CONTRACT_TERMINAL, ...N4_TERMINAL].sort());
    expect([...RSI_TRANSITION_REASONS_NORMAL].sort()).toEqual([...CONTRACT_NORMAL].sort());
    expect([...RSI_TRANSITION_REASONS_TERMINATING].sort()).toEqual(
      [...CONTRACT_TERMINATING, ...N4_TERMINATING].sort(),
    );
    const line = FULL.split('\n').find((l) => l.startsWith('- R21-4.6 '));
    expect(line).toBeDefined();
    for (const c of [...CONTRACT_TERMINAL, ...CONTRACT_NORMAL, ...CONTRACT_TERMINATING]) {
      expect(line, c).toContain(c);
    }
  });

  it('R21-4.6 转移原因码 schema 只收封闭集合:枚举内的码通过,枚举外的(含大小写变体、前后缀)一律拒', () => {
    for (const c of [...CONTRACT_NORMAL, ...CONTRACT_TERMINATING, ...N4_TERMINATING]) {
      expect(RsiTransitionReasonSchema.safeParse(c).success, c).toBe(true);
    }
    for (const bad of ['', 'bogus', 'Vetoed', 'vetoed ', 'harm_c5', 'auto_rollbackx', 'g9_none']) {
      expect(RsiTransitionReasonSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});
