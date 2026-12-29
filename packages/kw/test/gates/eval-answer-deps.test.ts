import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles, violationsOf } from '../helpers/deps.js';

/**
 * KW5 S5.3b-3b 依赖与可达性闸(CONTRACT §19.16 续三):
 * - 模型驱动臂(eval/)只经自己声明的发送端口,不引模型 / 适配器 / 预算 / 审批 / cli;
 * - `approveForEval`(夹具 + fake 的装配)只被 `cli/eval-run.ts` 引用;答题预算垫片只被组合根引用;
 * - 真评测装配 `cli/real-eval.ts`(§25)在 `src/` 内零导入者:写好、测透,但没有接到任何命令;
 * - `main.ts` 的 real 评测分支只传 `realEvalUnreachable`(闸后回调恒抛),不传任何构造真传输的装配。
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

describe('real 路径不可达的结构闸', () => {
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
  it('真评测装配在 src/ 内不可达(§25):real-eval 零导入者;它独占的件只被它引用;main 与 real-gate 不提它的任何名字', () => {
    const importers = (target: string): string[] =>
      files
        .filter((f) => importsOf(f.text).some((s) => s.endsWith(`/${target}.js`)))
        .map((f) => f.rel)
        .sort();
    // MUTATION-ANCHOR: M-EVALREAL-NO-IMPORTER(main / real-gate / bin 接上真装配 -> 此处红;换线须单独提交并改这里)
    expect(importers('real-eval')).toEqual([]);
    expect(importers('real-eval-budget')).toEqual(['cli/real-eval.ts']);
    expect(importers('eval-attempt')).toEqual(['cli/real-eval.ts']);
    // 负:检查器认得静态与动态两种引用
    for (const t of ["import { x } from './real-eval.js';", "await import('./real-eval.js');"])
      expect(
        importsOf(t).some((s) => s.endsWith('/real-eval.js')),
        t,
      ).toBe(true);
    for (const [name, where] of [
      ['cmdEvalReal', ['cli/real-eval.ts']],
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
  it('main.ts 的 eval 分支:real 语料只走 assembleRealEval 且回调是 realEvalUnreachable', () => {
    // 先去注释:名字只出现在注释里不算
    const main = textOf('cli/main.ts')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const m = /assembleRealEval\(([\s\S]*?)\n\s*\);/.exec(main);
    expect(m).not.toBeNull();
    const call = m?.[1] ?? '';
    // 最后一个实参(闸后回调)恰是 realEvalUnreachable 本身,不是包装函数;且 real 分支直接返回,不落入夹具装配
    expect(/,\s*realEvalUnreachable,?\s*$/.test(call)).toBe(true);
    expect(/corpus === 'real'\)\s*return await assembleRealEval\(/.test(main)).toBe(true);
    expect(/createAnswerSender|createModelPipeline|approveForEval|adapterFactory/.test(call)).toBe(
      false,
    );
    expect(main.match(/assembleRealEval\(/g)).toHaveLength(1);
    // MUTATION-ANCHOR: M-EVALPORTS-MAIN-NONE(main 把额度端口 / 计划重算传进去 -> 恒拒端口被换掉;换线须单独提交并改这里)
    expect(/\bports\b|\bplanOf\b|\bbudget\b/.test(call)).toBe(false);
    // 第 4 个实参恰是这两个键的字面对象:不经变量、展开或辅助函数间接传
    expect(
      /\{\s*paths:\s*\{[^{}]*\},\s*evalMaxTokens:\s*a\.evalMaxTokens,?\s*\},\s*realEvalUnreachable,?\s*$/.test(
        call,
      ) && !call.includes('...'),
    ).toBe(true);
    expect(/\bports\s*[:,}=]|\bplanOf\b|\brealEvalPortsOf\b/.test(main)).toBe(false);
  });
  it('realEvalUnreachable 的函数体只抛错,不引用任何装配符号', () => {
    const t = textOf('cli/eval-run.ts');
    const m = /export function realEvalUnreachable[\s\S]*?\n}\n/.exec(t);
    expect(m).not.toBeNull();
    const body = m?.[0] ?? '';
    expect(body).toContain('throw new KwError');
    expect(
      /createModelPipeline|approveForEval|adapterFactory|createProvenance|host\./.test(body),
    ).toBe(false);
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
