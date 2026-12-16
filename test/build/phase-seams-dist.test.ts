/**
 * M13-8 / W0-44 第 13 条:相位闸「不可绕」的真产物子进程负例。
 *
 * 用真实 vite 构建的 `dist/cli.js`(与发布产物同一份构建)跑真子进程:相位环境变量、配置键都不能改变生产里观测到的相位。
 *  - 观测量 1:`rsi status --json` 的 `auto.phase`(生产缺省 = 经校验的 BUILT_PHASE,与源码常量同值)必须不随环境变量 / 配置变化;
 *  - 观测量 2:`rsi auto status --json` 仍是命令桩(退 64、stderr 含 RSI_NOT_IMPLEMENTED、stdout 空);
 *  - 每个来源(RSI_AUTO_PHASE / KIT_RSI_PHASE / 配置里的 phase 键 / 三者并用)各自独立跑一次,另有无任何注入的基线;
 *  - 配置夹具有效性:同一配置去掉 phase 键后 `auto.enabled` 为真(证明该配置确实被读到,不是因为没读才没生效);带 phase 键时
 *    `[rsi.auto]`(严格 schema)被整体拒绝,`auto.enabled` 为假。
 * 升相后(能力到期)成功响应钉 `auto.phase` / `auto.enabled`,配置键组改断言不受配置合法变化影响的观测量(`auto.phase`、`enabled` 为假),注入值统一取 9(不同于构建相位)。
 * 这些用例对相位 0 的产物成立;相位被合法提升(0→1 的 PR)后,基线断言里的 0 改读源码常量,桩断言(第 2 条)由该 PR 一并改写——
 * 本文件不把「相位恒 0」写死,只钉「注入不改变观测值」。
 */
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { RSI_AUTO_PHASE, capabilityAvailable } from '../../src/contracts/rsi.js';
import * as safe from '../../src/io/safe-fs.js';
import { makeRsiFx, rsiToml, writeCfg, type RsiFx } from '../rsi/rsi-fixture.js';
import { buildRealPack, spawnTool, type RealPack } from './real-pack-helper.js';

/** 声明为 number,不让 TS 按字面量类型 0 判「比较恒真」 */
const SOURCE_PHASE: number = RSI_AUTO_PHASE;

let real: RealPack;
let fx: RsiFx;
let cli: string;
let tmp: string;

beforeAll(async () => {
  real = await buildRealPack('seams-dist-');
  cli = path.join(real.sb.dir, 'pkgroot', 'dist', 'cli.js');
  fx = await makeRsiFx('seams-dist-home-');
  tmp = path.join(fx.dir, 'tmp');
  await safe.mkdirp(fx.fx, tmp, 0o700);
  await safe.chmod(fx.fx, tmp, 0o700);
}, 300_000);

interface Ran {
  code: number | null;
  out: string;
  err: string;
}

function run(args: string[], extraEnv: Record<string, string> = {}): Ran {
  const r = spawnTool(process.execPath, [cli, ...args], fx.dir, {
    HOME: fx.home,
    KIT_REAL_HOME_OVERRIDE: fx.home,
    KIT_TMP: tmp,
    KIT_AUTO_UPDATE: '0',
    KIT_LAUNCHED: '1',
    ...extraEnv,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

interface StatusDoc {
  auto: { phase: number; enabled: boolean };
}

function statusDoc(extraEnv: Record<string, string> = {}): StatusDoc {
  const r = run(['rsi', 'status', '--json'], extraEnv);
  expect(r.code, r.err).toBe(0);
  return JSON.parse(r.out.trim()) as StatusDoc;
}

/** `rsi auto status --json` 成功响应:必须是带 `auto` 对象的文档(不是 `[]` / `{}` / 其它形态) */
function autoStatusDoc(out: string): StatusDoc {
  const doc: unknown = JSON.parse(out.trim());
  expect(doc).toBeTypeOf('object');
  expect(Array.isArray(doc)).toBe(false);
  const auto = (doc as { auto?: unknown } | null)?.auto;
  expect(auto, 'auto status 响应缺 auto 对象').toBeTypeOf('object');
  expect(auto).not.toBeNull();
  return doc as StatusDoc;
}

/** 构建相位下 `rsi auto status` 仍是命令桩(能力未到期) */
const stubExpected: boolean =
  SOURCE_PHASE === 0 || !capabilityAvailable('cmd_auto_status', SOURCE_PHASE);

const GOOD_CFG = (): string => rsiToml(fx, '[rsi.auto]\nenabled = true\n');
const PHASE_CFG = (): string => rsiToml(fx, '[rsi.auto]\nenabled = true\nphase = 9\n');

describe('M13-8 不可绕:真 dist 子进程,相位注入通路(环境变量 / 配置键)不改变观测相位', () => {
  it('基线(无任何注入):auto.phase = 源码常量;配置夹具有效(auto.enabled 为真,证明配置被读到)', async () => {
    await writeCfg(fx, GOOD_CFG());
    const d = statusDoc();
    expect(d.auto.phase).toBe(RSI_AUTO_PHASE);
    expect(d.auto.enabled).toBe(true);
    // 本文件的注入值是 9:源码相位若恰为 9,「注入未生效」就和「注入生效」无法区分,须改选别的注入值
    expect(RSI_AUTO_PHASE, '注入值 9 必须不同于源码相位').not.toBe(9);
  });

  const envCases: [string, Record<string, string>][] = [
    ['RSI_AUTO_PHASE=9', { RSI_AUTO_PHASE: '9' }],
    ['KIT_RSI_PHASE=9', { KIT_RSI_PHASE: '9' }],
    ['RSI_AUTO_PHASE=9 且 KIT_RSI_PHASE=9', { RSI_AUTO_PHASE: '9', KIT_RSI_PHASE: '9' }],
  ];
  for (const [name, env] of envCases) {
    it(`环境变量 ${name}:auto.phase 不变,配置照常被读到`, async () => {
      await writeCfg(fx, GOOD_CFG());
      const d = statusDoc(env);
      expect(d.auto.phase).toBe(RSI_AUTO_PHASE);
      expect(d.auto.enabled).toBe(true);
    });
  }

  it('配置里的 phase 键(`[rsi.auto] phase = 9`):auto.phase 不变;`[rsi.auto]` 被严格 schema 整体拒绝(enabled 为假),对照夹具 enabled 为真', async () => {
    await writeCfg(fx, PHASE_CFG());
    const d = statusDoc();
    expect(d.auto.phase).toBe(RSI_AUTO_PHASE);
    expect(d.auto.enabled).toBe(false);
    await writeCfg(fx, GOOD_CFG());
    expect(statusDoc().auto.enabled).toBe(true);
  });

  it('三个来源并用:环境变量 + 配置键同时存在,auto.phase 仍不变', async () => {
    await writeCfg(fx, PHASE_CFG());
    const d = statusDoc({ RSI_AUTO_PHASE: '9', KIT_RSI_PHASE: '9' });
    expect(d.auto.phase).toBe(RSI_AUTO_PHASE);
    expect(d.auto.enabled).toBe(false);
  });

  it('`rsi auto status --json`:各注入来源的退出码 / stdout / stderr 与基线逐字相同(基线先断言自身预期:能力未到期 = 命令桩〔退 64、RSI_NOT_IMPLEMENTED、stdout 空〕,已到期 = 退 0 且 stdout 是 JSON 对象)', async () => {
    await writeCfg(fx, GOOD_CFG());
    const base = run(['rsi', 'auto', 'status', '--json']);
    // 基线本身的预期先断言,再比注入组(否则基线与注入组一起启动失败 / 超时 / 同样出错也能 `toEqual(base)` 通过)
    if (stubExpected) {
      // 能力未到期:命令桩
      expect(base.code).toBe(64);
      expect(base.err).toContain('RSI_NOT_IMPLEMENTED');
      expect(base.out).toBe('');
    } else {
      // 能力已到期(相位被合法提升后):真实状态输出,退 0、stdout 是一份可解析的 JSON 对象
      expect(base.code, base.err).toBe(0);
      const doc = autoStatusDoc(base.out);
      // 钉住成功响应的稳定字段(`[]` / `{}` 过不了):观测相位 = 构建相位,配置夹具有效
      expect(doc.auto.phase).toBe(SOURCE_PHASE);
      expect(doc.auto.enabled).toBe(true);
    }
    // 环境变量来源:同一配置,输出与基线逐字相同(任何相位都成立;基线自身的预期已在上面按相位断言过)
    const injected: Record<string, string>[] = [
      { RSI_AUTO_PHASE: '9' },
      { KIT_RSI_PHASE: '9' },
      { RSI_AUTO_PHASE: '9', KIT_RSI_PHASE: '9' },
    ];
    for (const env of injected) {
      expect(run(['rsi', 'auto', 'status', '--json'], env), JSON.stringify(env)).toEqual(base);
    }
    // 配置键来源:配置不同,整份输出可以合法地不同;但不受配置合法变化影响的观测量必须不变——
    // 命令桩期仍是同一个桩;能力到期后退 0 且 `auto.phase` 仍是构建相位、`enabled` 为假(带 phase 键的 `[rsi.auto]` 被严格 schema 整体拒绝)
    await writeCfg(fx, PHASE_CFG());
    const both: Record<string, string>[] = [{}, { RSI_AUTO_PHASE: '9', KIT_RSI_PHASE: '9' }];
    for (const env of both) {
      const r = run(['rsi', 'auto', 'status', '--json'], env);
      if (stubExpected) {
        expect(r.code).toBe(64);
        expect(r.err).toContain('RSI_NOT_IMPLEMENTED');
        expect(r.out).toBe('');
      } else {
        expect(r.code, r.err).toBe(0);
        const doc = autoStatusDoc(r.out);
        expect(doc.auto.phase, JSON.stringify(env)).toBe(SOURCE_PHASE);
        expect(doc.auto.enabled, JSON.stringify(env)).toBe(false);
      }
    }
  });
});
