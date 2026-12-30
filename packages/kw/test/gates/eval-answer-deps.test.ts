import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles, violationsOf } from '../helpers/deps.js';

/**
 * KW5 S5.3b-3b 依赖与可达性闸(CONTRACT §19.16 续三):
 * - 模型驱动臂(eval/)只经自己声明的发送端口,不引模型 / 适配器 / 预算 / 审批 / cli;
 * - `approveForEval`(夹具 + fake 的装配)只被 `cli/eval-run.ts` 引用;答题预算垫片只被组合根引用;
 * - 真评测装配 `cli/real-eval.ts`(§25)的唯一导入者是 `cli/main.ts`(§27);
 * - `main.ts` 的 real 评测分支只经 `assembleRealEval` 过闸,真装配只在它的闸后回调里被调用,额度件只取 `realEvalPortsOf`。
 */
const files = srcFiles();
const textOf = (rel: string): string => files.find((f) => f.rel === rel)?.text ?? '';

describe('eval/ 新文件的依赖', () => {
  it('扫描不是空转:三个新文件都在,且零违规', () => {
    for (const n of ['answer-prompt', 'answer-action', 'arms-model']) {
      const f = files.find((x) => x.rel === `eval/${n}.ts`);
      expect(f, n).toBeDefined();
      expect(violationsOf(`eval/${n}.ts`, importsOf(f?.text ?? '')), n).toEqual([]);
    }
  });
  it('arms-model 不引 model / adapters / budget / approval / cli / pipeline / ports/model', () => {
    const specs = importsOf(textOf('eval/arms-model.ts'));
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs)
      expect(
        /\/(model|adapters|budget|approval|cli|pipeline)\//.test(s) || /ports\/model/.test(s),
        s,
      ).toBe(false);
  });
  it('负:同样的引用写进 eval/ 会被既有违规检查报出', () => {
    for (const s of ['../model/answer-send.js', '../budget/answer-shim.js', '../adapters/fake.js'])
      expect(violationsOf('eval/x.ts', importsOf(`import x from '${s}';`)), s).toHaveLength(1);
  });
});

const strip = (t: string): string =>
  t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('real 评测只经闸到达的结构闸', () => {
  it('approveForEval 只在 compose.ts 定义、只被 cli/eval-run.ts 引用', () => {
    const users = files
      .filter((f) => /\bapproveForEval\b/.test(f.text) && f.rel !== 'cli/compose.ts')
      .map((f) => f.rel);
    expect(users).toEqual(['cli/eval-run.ts']);
  });
  it('答题预算垫片 / 发送端口实现只被两个评测装配引用(夹具 eval-run、真装配 real-eval) 不被 build 路径或 mcp 引用', () => {
    for (const sym of ['createAnswerBudgetShim', 'createAnswerSender']) {
      const users = files
        .filter(
          (f) =>
            new RegExp(`\\b${sym}\\b`).test(f.text) &&
            f.rel !== 'budget/answer-shim.ts' &&
            f.rel !== 'model/answer-send.ts',
        )
        .map((f) => f.rel);
      expect([...users].sort(), sym).toEqual(['cli/eval-run.ts', 'cli/real-eval.ts']);
    }
  });
  it('真评测装配(§25、§27):real-eval 只被 main 导入;它独占的件只被它引用;real-gate 不提它的任何名字', () => {
    const importers = (target: string): string[] =>
      files
        .filter((f) => importsOf(f.text).some((s) => s.endsWith(`/${target}.js`)))
        .map((f) => f.rel)
        .sort();
    // MUTATION-ANCHOR: M-EVALREAL-NO-IMPORTER(main 以外的模块接上真装配 -> 多出一条不经闸的路,此处红)
    expect(importers('real-eval')).toEqual(['cli/main.ts']);
    expect(importers('real-eval-budget')).toEqual(['cli/real-eval.ts']);
    expect(importers('eval-attempt')).toEqual(['cli/real-eval.ts']);
    // 负:检查器认得静态与动态两种引用
    for (const t of ["import { x } from './real-eval.js';", "await import('./real-eval.js');"])
      expect(
        importsOf(t).some((s) => s.endsWith('/real-eval.js')),
        t,
      ).toBe(true);
    for (const [name, where] of [
      ['cmdEvalReal', ['cli/main.ts', 'cli/real-eval.ts']],
      ['realEvalPortsOf', ['cli/main.ts', 'cli/real-eval-budget.ts', 'cli/real-eval.ts']],
      ['approveForRegisteredEval', ['cli/compose.ts', 'cli/real-eval.ts']],
      ['evalProvenanceOf', ['cli/real-build.ts', 'cli/real-eval.ts']],
      ['evalStartInputOf', ['cli/attempt-wire.ts', 'cli/real-eval.ts']],
    ] as const)
      expect(
        files
          .filter((f) => strip(f.text).includes(name))
          .map((f) => f.rel)
          .sort(),
        name,
      ).toEqual(where);
  });
  it('main.ts 的 eval 分支:real 语料只走 assembleRealEval;额度件恰是 realEvalPortsOf;真装配只在闸后回调里', () => {
    // 先去注释:名字只出现在注释里不算
    const main = strip(textOf('cli/main.ts'));
    const from = main.indexOf("case 'eval': {");
    const to = main.indexOf("case 'export':");
    expect(from).toBeGreaterThan(0);
    expect(to).toBeGreaterThan(from);
    const one = main.slice(from, to).replace(/\s+/g, ' ');
    // MUTATION-ANCHOR: M-EVALWIRE-REACH(绕过闸直接调用真装配 / 换别的额度件 / 另开一条路 -> 此处红)
    // 从旗标到回调是连续的一段原文:守卫、额度件的绑定与使用之间插不进别的语句(遮蔽、改写、另一个条件)
    expect(one).toContain(
      [
        'const real = evalRealFlagsOf(c, cfg.project.corpus);',
        'if (real !== null) {',
        'const { release_id, ...flags } = real;',
        'const verifyRoot = registryRootVerifierOf(host, cfg);',
        'const ports = realEvalPortsOf(host, cfg);',
        'const paths = { lock: a.evalLock, lockDigest: a.evalLockSha256, questions: a.questions, controlScript: a.controlScript, };',
        'return await assembleRealEval( host, cfg, configPath, { paths, evalMaxTokens: a.evalMaxTokens, ports },',
        '(pass) => cmdEvalReal(host, cfg, a, pass, { flags, release_id, verifyRoot }, (f) => emit(host, p.json, f), ), ); }',
        'return await cmdEvalFake(',
      ].join(' '),
    );
    // 每个名字恰出现一次(import 之外),且都在 eval 分支里
    const body = main.replace(/^import\b[^;]*? from '[^']*';/gm, '');
    for (const name of ['assembleRealEval', 'cmdEvalReal', 'realEvalPortsOf'])
      expect(body.split(name).length - 1, name).toBe(1);
    expect(/createAnswerSender|createModelPipeline|approveForEval|adapterFactory/.test(one)).toBe(
      false,
    );
  });
  it('只有评测装配给适配器答题模型(§19.26-c6、§25):`answerModel` 的文件清单,与组合根里仅有的几处位置', () => {
    const users = files.filter((f) => /\banswerModel\b/.test(strip(f.text))).map((f) => f.rel);
    // MUTATION-ANCHOR: M-C6-PROD-NO-ANSWER-MODEL(`constructHttp` 无条件给工厂传 `answerModel`,或 build / 合成批 / 判定评测装配传它 -> 它们能发 answer,且上界多一个名字,此处红)
    expect([...users].sort()).toEqual([
      'adapters/http-adapter.ts',
      'adapters/registry.ts',
      'adapters/wire-bound.ts',
      'cli/compose.ts',
      'cli/eval-run.ts',
      'cli/real-eval-estimate.ts',
      'setup/gateway.ts',
    ]);
    // 组合根:恰四行——类型声明、工厂处的条件传入、评测入口里的取值与传入
    const compose = strip(textOf('cli/compose.ts'));
    const evalAt = compose.indexOf('export function approveForRegisteredEval');
    const evalEnd = compose.indexOf('export function approveForSyntheticBatch');
    expect(evalAt).toBeGreaterThan(0);
    expect(evalEnd).toBeGreaterThan(evalAt);
    const linesOf = (t: string): string[] =>
      t
        .split('\n')
        .filter((l) => /\banswerModel\b/.test(l))
        .map((l) => l.trim());
    expect(linesOf(compose.slice(evalAt, evalEnd))).toEqual([
      'const answerModel = assertAnswerModelMatchesLock(cfg, pass.frozen.lock.arms.model_id);',
      'answerModel,',
    ]);
    expect(linesOf(compose.slice(0, evalAt) + compose.slice(evalEnd))).toEqual([
      'answerModel?: string;',
      '...(scope.answerModel !== undefined ? { answerModel: scope.answerModel } : {}),',
    ]);
    // 配置里的答题模型名(`answer_model`)不得经别的变量名绕进工厂:组合根只在载荷快照的事实里读它
    expect(compose.match(/\banswer_model\b/g)).toHaveLength(1);
    // 其余三个只读配置里的名字,不构造 HTTP 适配器
    for (const rel of ['cli/eval-run.ts', 'cli/real-eval-estimate.ts', 'setup/gateway.ts'])
      expect(
        /\b(?:httpAdapterFactories|createHttpModelAdapter)\b/.test(strip(textOf(rel))),
        rel,
      ).toBe(false);
  });
  it('真适配器文件都在 answer 用途上先判 比较出现在取密钥 / 编码之前;HTTP 缺答题模型即拒的那一行也在编码之前', () => {
    for (const rel of ['adapters/http-adapter.ts', 'adapters/claude-cli.ts']) {
      const t = textOf(rel);
      const at = t.indexOf("req.purpose === 'answer'");
      expect(at, rel).toBeGreaterThan(0);
      for (const later of ['d.secret()', 'd.codec.encode(']) {
        const i = t.indexOf(later);
        if (i >= 0) expect(at, `${rel} ${later}`).toBeLessThan(i);
      }
    }
    const http = textOf('adapters/http-adapter.ts');
    const gate = http.indexOf(
      "if (model === undefined) return protocolError('answer_not_supported')",
    );
    expect(gate).toBeGreaterThan(0);
    for (const later of ['d.secret()', 'd.codec.encode(', 'd.transport.post('])
      expect(gate, later).toBeLessThan(http.indexOf(later));
  });
  it('答题提示常量里不出现 fact_key 字样 模型臂不知道判分键', () => {
    expect(
      /fact_key|source_ref/i.test(
        textOf('eval/answer-prompt.ts').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''),
      ),
    ).toBe(false);
  });
});
