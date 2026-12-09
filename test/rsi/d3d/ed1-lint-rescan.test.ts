/**
 * D3d 第 7 轮 R2-1(口径 A;真实 RSI 读边界,ED1 世界):`lintRepo` 复扫与预算硬限制在 RSI 读边界(`kitRows` 与预算输入)真执行。
 *  - 复扫:kit 库里一条 evidence 摘录含密钥残留(只有真实脱敏器复扫才发现;没有 redactor 时 lint 只记 warning 并放过)→ 闸 `gate_internal` 熔断(B 标记 reason = gate_internal),候选停在 proposed;
 *  - 预算:`[budget] enforce = "block"` 下一个正文超过 `atom_max_bytes` 的原子(只在硬预算下才是 error;`warn` 下只是 warn)→ 同样熔断。
 * 每条都是三轮成对:同一夹具、同样两轮,只改被控变量(摘录含密钥 / 正文超限)——对照世界进 shadow 且无 B 标记;预算那条另有 `enforce = "warn"` 对照,证明起作用的是配置里的硬预算。
 * 熔断原因取 B 标记内容(`by = breaker`、`reason = gate_internal`),不是只判文件存在;候选在第 2 轮已创建(记录存在且 lifecycle = proposed,不是空)。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SLOW_TEST_TIMEOUT_MS } from '../../../vitest.config.js';
import { CANARY_FILES } from '../../../src/rsi/canary/files.js';
import { makeBreakerMarkerReader } from '../../../src/rsi/canary/pause-marker-read.js';
import { exists } from '../../../src/io/read-fs.js';
import { mkdirp, writeFile } from '../../../src/io/safe-fs.js';
import { GOOD_ATOM, OWNER_LINE } from '../../atoms/helpers.js';
import { fakeSk } from '../../redact/helpers.js';
import {
  KIT_TOML,
  T1,
  T2,
  lifecycleFiles,
  makeEd1World,
  recordOf,
  runRound,
  type Ed1World,
} from './ed1-fixture.js';

vi.setConfig({ testTimeout: SLOW_TEST_TIMEOUT_MS, hookTimeout: SLOW_TEST_TIMEOUT_MS });

// 假秘密运行时拼装(A10 全仓扫描不豁免测试夹具;约定见 test/redact/helpers.ts)
const SECRET = fakeSk();

async function putKit(e: Ed1World, rel: string, text: string): Promise<void> {
  const abs = path.join(e.w.s.f.repo, rel);
  await mkdirp(e.w.s.f.fx, path.dirname(abs), 0o755);
  await writeFile(e.w.s.f.fx, abs, text, { mode: 0o644 });
}

async function world(prefix: string, atom: string, kitToml: string = KIT_TOML): Promise<Ed1World> {
  const e = await makeEd1World(prefix);
  await putKit(e, 'kit.toml', kitToml);
  await putKit(e, 'CODEOWNERS', OWNER_LINE);
  // verifier.ref(`cases/x/`)必须真存在,否则 lint 自己就有 `ATOM_VERIFIER_REF_MISSING` error:对照世界会被无关原因熔断,各「熔断」断言也会空转通过
  await putKit(e, 'cases/x/case.yaml', 'name: x\n');
  await putKit(e, 'rules/team/good-atom.md', atom);
  return e;
}

const lifeOf = (e: Ed1World): string[] =>
  (lifecycleFiles(e) ?? []).map((f) => (recordOf(e, f) as { lifecycle: string }).lifecycle);

async function twoRounds(e: Ed1World): Promise<void> {
  const r1 = await runRound(e, T1);
  expect(r1.rounds[0]?.faults).toEqual([]);
  const r2 = await runRound(e, T2);
  expect(r2.rounds[0]?.faults).toEqual([]);
}

async function expectBlocked(e: Ed1World, why: string): Promise<void> {
  expect(lifeOf(e), `${why}:候选已创建且停在 proposed(不是空)`).toEqual(['proposed']);
  const marker = await makeBreakerMarkerReader(e.w.s.rsi).read();
  expect(marker, `${why}:B 标记原因`).toMatchObject({ by: 'breaker', reason: 'gate_internal' });
}

async function expectPasses(e: Ed1World, why: string): Promise<void> {
  expect(lifeOf(e), `${why}:对照世界进 shadow`).toEqual(['shadow']);
  expect(await exists(path.join(e.w.s.rsi, CANARY_FILES.pauseBreaker)), `${why}:无熔断`).toBe(
    false,
  );
}

describe('ED1 lint 复扫与硬预算(R2-1)', () => {
  it('rsi_lint_rescans_kit_evidence:kit 库 evidence 含密钥残留 → gate_internal 熔断;对照(干净摘录)进 shadow', async () => {
    const ctl = await world('ed1-rescan-ctl-', GOOD_ATOM);
    await twoRounds(ctl);
    await expectPasses(ctl, '干净摘录');
    const dirty = await world(
      'ed1-rescan-dirty-',
      GOOD_ATOM.replace('合成的证据摘录', `含 ${SECRET} 的摘录`),
    );
    await twoRounds(dirty);
    await expectBlocked(dirty, '摘录含残留');
  });

  it('rsi_lint_enforces_budget_block:enforce=block 下正文超 atom_max_bytes → gate_internal 熔断;同一超限原子在 enforce=warn 下放行(只改配置一个变量);对照(未超限)进 shadow', async () => {
    const big = GOOD_ATOM.replace('做某件具体的事。', `做某件具体的事。${'超限正文'.repeat(120)}`);
    const small = await world('ed1-budget-ctl-', GOOD_ATOM);
    await twoRounds(small);
    await expectPasses(small, '未超限');
    const warn = await world(
      'ed1-budget-warn-',
      big,
      KIT_TOML.replace('enforce = "block"', 'enforce = "warn"'),
    );
    await twoRounds(warn);
    await expectPasses(warn, 'warn 预算下超限只是 warn');
    const block = await world('ed1-budget-block-', big);
    await twoRounds(block);
    await expectBlocked(block, 'block 预算下超限');
  });
});
