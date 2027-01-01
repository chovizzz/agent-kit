/**
 * W10b M2(W0-53 第 3 条):pi 的 `shape_version`、两份扩展源码的钉死值,以及安装侧(升级、变体二选一、生产恒 plain)。
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PRODUCTION_SHAPES,
  sourceOf,
  type FileShape,
  type ShapeTable,
} from '../../../src/contracts/rsi-hooks.js';
import { BUILT_PHASE } from '../../../src/contracts/rsi.js';
import { readText } from '../../../src/io/read-fs.js';
import { sha256Hex } from '../../../src/rsi/hooks/entries.js';
import { REPO_ROOT } from '../../helpers/tmp.js';
import { TEST_SHAPES, jsonOf, makeHx, type Hx } from './a5-fixture.js';

const PI = PRODUCTION_SHAPES.pi as FileShape;
const PLAIN = sourceOf(PI, 'plain') as string;
const CANARY = sourceOf(PI, 'canary') as string;
const PI_TARGET = '.pi/agent/extensions/agent-kit-rsi.ts';

/** `pi-1` 的 plain 全文:从基线提交取的原文,不由现行拼装代码反推 */
const pi1 = (): Promise<string> =>
  readText(path.join(REPO_ROOT, 'test', 'fixtures', 'rsi', 'pi-extension-pi-1.txt'));

/** 任一变体的文本有变化:加 `shape_version`,再更新这里 */
const PINNED = {
  shape_version: 'pi-2',
  plain: 'd794c7eb3a8b5f4e17f0d2506d35bae9638cffc5e35ae20a4c71e39bff7b17ab',
  canary: '0d67e6c0eca4a6d7f209bf42412f98d82f258aee819202ca77bddcebb70b3ea8',
};
const triple = (version: string, plain: string, canary: string) => ({
  shape_version: version,
  plain: sha256Hex(plain),
  canary: sha256Hex(canary),
});

const dropVersionLine = (source: string): string => {
  const [head, ...rest] = source.split('\n');
  expect(head).toMatch(/^\/\/ agent-kit rsi hooks — shape pi-\d+ /);
  return rest.join('\n');
};

describe('pi shape_version 与源码钉死值', () => {
  it('去掉头部版本那一行后,pi-2 的 plain 与 pi-1 的 plain 逐字节相同', async () => {
    const old = await pi1();
    expect(old.split('\n')[0]).toContain('shape pi-1 ');
    expect(dropVersionLine(PLAIN)).toBe(dropVersionLine(old));
    expect(PLAIN).toBe(old.replace('shape pi-1 ', 'shape pi-2 '));
  });

  it('三元组(shape_version、plain sha256、canary sha256)与登记值一致', () => {
    expect(triple(PI.shape_version, PLAIN, CANARY)).toEqual(PINNED);
  });

  it('文本改一个字而版本不变 → 与登记值不符', () => {
    expect(
      triple(PI.shape_version, PLAIN.replace('timeout: 5000', 'timeout: 5001'), CANARY),
    ).not.toEqual(PINNED);
    expect(
      triple(PI.shape_version, PLAIN, CANARY.replace('timeout: 5000', 'timeout: 5001')),
    ).not.toEqual(PINNED);
  });

  it('两份源码的头部版本就是形状表的 shape_version;plain 不含 --canary,canary 含', () => {
    for (const source of [PLAIN, CANARY]) {
      expect(source.split('\n')[0]).toContain(`shape ${PI.shape_version} `);
    }
    expect(PLAIN).not.toContain('--canary');
    expect(CANARY).toContain('"--canary"');
  });

  it('其它 agent 的形状表不变:codex 仍没有 canary', () => {
    expect(PRODUCTION_SHAPES.claude.shape_version).toBe('claude-1');
    const codex = PRODUCTION_SHAPES.codex;
    expect(codex.shape_version).toBe('codex-1');
    expect(codex.kind === 'json-merge' && codex.variants.canary).toBeNull();
  });
});

describe('安装侧', () => {
  const piHx = async (prefix: string): Promise<Hx> => {
    const hx = await makeHx(prefix);
    await hx.agentRoot('pi');
    return hx;
  };
  /** 装过 `pi-1` 的现场 */
  const installPi1 = async (hx: Hx): Promise<void> => {
    const shapes: ShapeTable = {
      ...TEST_SHAPES,
      pi: {
        ...(TEST_SHAPES.pi as FileShape),
        shape_version: 'pi-1',
        variants: { plain: await pi1(), canary: null },
      },
    };
    const r = await hx.write(['--install', '--agent', 'pi'], { shapes });
    expect(r.code, r.err).toBe(0);
  };
  const install = async (hx: Hx, variant: 'plain' | 'canary') => {
    const r = await hx.write(['--install', '--agent', 'pi', '--json'], {
      deps: { variantOf: () => variant },
    });
    expect(r.code, r.err).toBe(0);
    return jsonOf(r) as { result: string; plan: { ops: { op: string }[] } };
  };

  it('plain 与 canary 二选一、同一个文件:迁移是一次 remove + add', async () => {
    const hx = await piHx('w10b-m2-variant-');
    await install(hx, 'plain');
    expect(await hx.read(PI_TARGET)).toBe(PLAIN);
    for (const [variant, source] of [
      ['canary', CANARY],
      ['plain', PLAIN],
    ] as const) {
      const r = await install(hx, variant);
      expect(r.plan.ops.map((o) => o.op)).toEqual(['remove', 'add']);
      expect(await hx.read(PI_TARGET)).toBe(source);
      expect(await hx.names('.pi/agent/extensions')).toEqual(['agent-kit-rsi.ts']);
    }
  });

  it('已装 pi-1:按账本指纹认出自有文件,可更新到 pi-2', async () => {
    const hx = await piHx('w10b-m2-upgrade-');
    await installPi1(hx);
    const r = await install(hx, 'plain');
    expect(r.result).toBe('committed');
    expect(r.plan.ops.map((o) => o.op)).toEqual(['remove', 'add']);
    expect(await hx.read(PI_TARGET)).toBe(PLAIN);
  });

  it('已装 pi-1:新形状表下可卸载', async () => {
    const hx = await piHx('w10b-m2-uninstall-');
    await installPi1(hx);
    const r = await hx.write(['--uninstall', '--agent', 'pi']);
    expect(r.code, r.err).toBe(0);
    expect(await hx.has(PI_TARGET)).toBe(false);
  });

  it('相位 1、不注入 variantOf(生产缺省):装出来的是 plain,装不出 canary', async () => {
    expect(BUILT_PHASE).toBe(1);
    const hx = await piHx('w10b-m2-phase1-');
    const r = await hx.write(['--install', '--agent', 'pi'], {
      shapes: PRODUCTION_SHAPES,
      deps: { agentVersion: () => '1.5.0' },
    });
    expect(r.code, r.err).toBe(0);
    expect(await hx.read(PI_TARGET)).toBe(PLAIN);
    const ledger = (await hx.ledger()) as { entries: { variant: string }[] };
    expect(ledger.entries.map((e) => e.variant)).toEqual(['plain']);
    const printed = await hx.run(['--print', '--agent', 'pi'], { shapes: PRODUCTION_SHAPES });
    expect(printed.out).toContain('variant=plain');
    expect(printed.out).not.toContain('--canary');
  });
});
