import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli/main.js';
import {
  answerLedgerOf,
  baseWorld,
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
 * KW5 换线(CONTRACT §27):从命令行(`runCli`)走 `kw eval` 的真语料分支。全部离线:录制传输、内存文件系统、合成值。
 * 只替换两处:配置解析(另有测试)与登记根核验器(生产实现起子进程 / 读真盘);闸、额度、登记、装配都是真代码。
 */
const cfgOverride = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('../../src/cli/status.js', async (orig) => {
  const actual = await orig<typeof import('../../src/cli/status.js')>();
  return { ...actual, readConfig: () => Promise.resolve(cfgOverride.value as never) };
});
const rootSpy = vi.hoisted(() => ({ seen: [] as string[], fail: false, log: [] as string[] }));
vi.mock('../../src/cli/attempt-wire.js', async (orig) => {
  const actual = await orig<typeof import('../../src/cli/attempt-wire.js')>();
  return {
    ...actual,
    registryRootVerifierOf: () => (root: string) => {
      rootSpy.seen.push(root);
      rootSpy.log.push('root');
      return rootSpy.fail ? Promise.reject(new Error('root refused')) : Promise.resolve();
    },
  };
});
afterEach(() => {
  cfgOverride.value = undefined;
  rootSpy.seen.length = 0;
  rootSpy.fail = false;
  rootSpy.log = [];
});

let made: Promise<Base> | undefined;
const world = (): Promise<Base> =>
  (made ??= (async () => {
    const b = await baseWorld();
    await sealQuality(b);
    return b;
  })());

const RUN_ID = 'run-main';
type Ran = Case & { code: number; envReads: string[] };
async function run(
  b: Base,
  o: { drop?: string; env?: Record<string, string | undefined>; release?: string } = {},
): Promise<Ran> {
  const { pins, evalPaths: p } = b.s;
  if (p === undefined) throw new Error('no eval paths');
  const c = hostOf({
    mem: b.s.mem.clone(),
    reply: goodAnswers(b.factId),
    env: {
      KW_REAL_PIN_LOCK: pins.lock,
      KW_REAL_PIN_OWNER_GRANT: pins.owner_grant,
      KW_REAL_PIN_ACCEPTANCE: pins.acceptance_record,
      KW_REAL_PIN_BUDGET: pins.budget_confirmation,
      ...o.env,
    },
  });
  rootSpy.log = c.log;
  const envReads: string[] = [];
  const env = new Proxy(c.host.env, {
    get(t, k) {
      envReads.push(String(k));
      return Reflect.get(t, k) as unknown;
    },
    ownKeys(t) {
      envReads.push('ownKeys');
      return Reflect.ownKeys(t);
    },
  });
  cfgOverride.value = { cfg: structuredClone(b.cfg), configPath: CONFIG_PATH };
  const flags: Array<[string, string]> = [
    ['--config', CONFIG_PATH],
    ['--questions', p.questions],
    ['--eval-lock', p.lock],
    ['--eval-lock-sha256', p.lockDigest],
    ['--control-script', p.controlScript],
    ['--out', `${OUT_DIR}/main.json`],
    ['--eval-max-tokens', String(EVAL_CAP)],
    ['--release', o.release ?? b.release_id],
    ['--run-id', RUN_ID],
    ['--registry-root', REG],
  ];
  const argv = ['eval', ...flags.filter(([k]) => k !== o.drop).flat()];
  const code = await runCli(argv, { ...c.host, env });
  return { ...c, code, envReads };
}

describe('kw eval 真语料:从命令行到登记的结论', () => {
  it('材料齐全 -> 过闸、核登记根、登记、预留、请求依次发生,退出 0;登记与账本都记在给定的 run_id 与额度身份下', async () => {
    const b = await world();
    const r = await run(b);
    expect(`${r.code}|${r.err.join('')}`).toBe('0|');
    // 登记根先核,再登记、预留、请求(核验在登记前可以不止一次)
    const order = r.log.filter((x, k) => x !== r.log[k - 1]);
    expect(order.slice(0, 2).join(' ')).toBe('root register');
    expect(
      r.log
        .filter((x) => x !== 'root')
        .slice(0, 3)
        .join(' '),
    ).toBe('register reserve request');
    expect(r.log.at(-1)).toBe('result');
    expect(new Set(rootSpy.seen)).toEqual(new Set([REG]));
    expect(r.mem.exists(`${REG}/${RUN_ID}/start.json`)).toBe(true);
    const report = JSON.parse(r.mem.readText(`${OUT_DIR}/main.json`)) as Record<string, unknown> & {
      verdict: { passed: boolean };
    };
    expect([report['release_id'], report['identity_source'], report.verdict.passed]).toEqual([
      b.release_id,
      'real',
      true,
    ]);
    const runs = new Set(
      [...(answerLedgerOf(r.mem, b.pass)?.res.values() ?? [])].map((x) => x.reserve.run_id),
    );
    expect(runs).toEqual(new Set([RUN_ID]));
  });

  it('三个真评测旗标缺一 -> 读任何环境变量、碰任何文件之前拒', async () => {
    const b = await world();
    const seen: string[] = [];
    for (const drop of ['--release', '--run-id', '--registry-root']) {
      const r = await run(b, { drop });
      const line = JSON.parse(r.err.join('').replace(/^error: E_REFUSED /, '')) as {
        reason: string;
        flag: string;
      };
      seen.push(
        `${r.code}|${line.reason}|${line.flag}|${r.envReads.length}|${r.touched.size}|${r.log.length}`,
      );
    }
    expect(seen).toEqual([
      '3|eval_args_missing|--release|0|0|0',
      '3|eval_args_missing|--run-id|0|0|0',
      '3|eval_args_missing|--registry-root|0|0|0',
    ]);
  });

  it('评的不是批准的那一版 / 缺预算确认摘要 / 登记根核验不过 -> 都在第一笔请求与预留之前拒', async () => {
    const b = await world();
    const other = b.release_id.replace(/r\d+$/, 'r999');
    const wrong = await run(b, { release: other });
    expect(wrong.err.join('')).toBe('error: E_REAL_BUDGET_UNCONFIRMED {"part":"release_id"}\n');
    const noPin = await run(b, { env: { KW_REAL_PIN_BUDGET: undefined } });
    expect(noPin.err.join('')).toMatch(/^error: E_REAL_CORPUS_GATE \{[^}]*"pins"[^}]*\}\n$/);
    rootSpy.fail = true;
    const badRoot = await run(b);
    expect(badRoot.code).not.toBe(0);
    for (const r of [wrong, noPin]) {
      expect(r.code).toBe(3);
      expect(r.log).toEqual([]);
      expect(r.built.transport).toBe(0);
    }
    // 传输在核登记根之前已构造(§25 第 2 条第 10 步),但没有登记、预留与请求
    expect(new Set(badRoot.log)).toEqual(new Set(['root']));
    for (const r of [wrong, noPin, badRoot]) expect(r.bodies).toEqual([]);
  });
});
