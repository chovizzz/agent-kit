import { describe, expect, it } from 'vitest';
import type { CliHost } from '../../src/cli/host.js';
import { cmdEvalReal, realEvalPortsOf } from '../../src/cli/real-eval.js';
import { assembleRealEval } from '../../src/cli/real-gate.js';
import type { RealEvalPorts } from '../../src/cli/real-gate.js';
import {
  baseWorld,
  codeOfRun,
  EVAL_CAP,
  goodAnswers,
  hostOf,
  OUT_DIR,
  REG,
} from '../helpers/real-eval-env.js';
import type { Base, Case } from '../helpers/real-eval-env.js';
import { sealQuality } from '../helpers/real-eval-quality.js';
import { CONFIG_PATH } from '../real-corpus/env.js';

/**
 * KW5 C8(CONTRACT §26 第 4 条):`assembleRealEval` 的可注入额度件。不注入 = 现状(恒拒);两件同给 = 走完整闸并把通过物交给真装配。
 * 生产入口传的就是 `realEvalPortsOf`(§27;从命令行走到底的用例在 `real-eval-main.test.ts`)。全部离线。
 */

let made: Promise<Base> | undefined;
const world = (): Promise<Base> =>
  (made ??= (async () => {
    const b = await baseWorld();
    await sealQuality(b);
    return b;
  })());

type Ran = Case & { result: string; entered: number };
async function run(b: Base, portsOf?: (h: CliHost) => RealEvalPorts): Promise<Ran> {
  const { pins } = b.s;
  const c = hostOf({
    mem: b.s.mem.clone(),
    reply: goodAnswers(b.factId),
    env: {
      KW_REAL_PIN_LOCK: pins.lock,
      KW_REAL_PIN_OWNER_GRANT: pins.owner_grant,
      KW_REAL_PIN_ACCEPTANCE: pins.acceptance_record,
      KW_REAL_PIN_BUDGET: pins.budget_confirmation,
    },
  });
  const paths = b.s.evalPaths;
  if (paths === undefined) throw new Error('no eval paths');
  let entered = 0;
  const ports = portsOf?.(c.host);
  const result = await codeOfRun(
    assembleRealEval(
      c.host,
      b.cfg,
      CONFIG_PATH,
      { paths, evalMaxTokens: EVAL_CAP, ...(ports !== undefined ? { ports } : {}) },
      (pass) => {
        entered++;
        return cmdEvalReal(
          c.host,
          b.cfg,
          {
            questions: paths.questions,
            evalLock: paths.lock,
            evalLockSha256: paths.lockDigest,
            controlScript: paths.controlScript,
            out: `${OUT_DIR}/wired.json`,
            evalMaxTokens: EVAL_CAP,
          },
          pass,
          {
            flags: { run_id: 'run-wired', registry_root: REG },
            release_id: b.release_id,
            verifyRoot: () => Promise.resolve(),
          },
          () => undefined,
        );
      },
    ),
  );
  return { ...c, result, entered };
}

describe('可注入的额度件', () => {
  it('不注入 = 恒拒:停在 port_not_wired,闸后回调未进入,零登记、零预留、零请求', async () => {
    const r = await run(await world());
    expect(`${r.result}|${r.entered}|${r.log.join(' ')}`).toBe(
      'E_REAL_BUDGET_UNCONFIRMED:port_not_wired|0|',
    );
  });

  it('注入真额度端口与真计划重算:过完整闸,登记、预留、请求依次发生,评测通过', async () => {
    const b = await world();
    const r = await run(b, (h) => realEvalPortsOf(h, b.cfg));
    expect(`${r.result}|${r.entered}`).toBe('exit 0|1');
    expect(r.log.slice(0, 3).join(' ')).toBe('register reserve request');
  });

  it('只给一半 -> eval_ports:不碰文件,不进回调', async () => {
    const b = await world();
    const seen: string[] = [];
    for (const k of ['budget', 'planOf'] as const) {
      const r = await run(b, (h) => {
        const half = { ...realEvalPortsOf(h, b.cfg) } as Record<string, unknown>;
        delete half[k];
        return half as unknown as RealEvalPorts;
      });
      seen.push(`${r.result}|${r.entered}|${r.touched.size}|${r.log.join(' ')}`);
    }
    expect(seen).toEqual(['E_INTERNAL:eval_ports|0|0|', 'E_INTERNAL:eval_ports|0|0|']);
  });
});
