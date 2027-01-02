/**
 * R21-6.10 读集合:包住 read-fs 的全部函数导出记录被访问的路径,同样的两个世界分别跑普通 hint 与 `--canary`,
 * 两次访问集合之差就是 `--canary` 追加的读取。观测范围 = read-fs 这一读出口。
 */
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeFile } from '../../../src/io/safe-fs.js';
import { buildRsiPolicy, loadRsiConfig, policyFingerprint } from '../../../src/rsi/config.js';
import { runHint } from '../../../src/rsi/hint.js';
import { makeTickFx, type TickFx } from '../b5a-fixture.js';
import {
  NOW,
  baseState,
  countsOf,
  indexOf,
  key,
  mkProject,
  seed,
  validConfirm,
} from '../ro-fixture.js';
import { adm, admitted, canaryDoc } from './w5-fixture.js';

const seen = vi.hoisted(() => ({ paths: new Set<string>() }));
vi.mock('../../../src/io/read-fs.js', async (orig) => {
  const m = await orig<Record<string, unknown>>();
  return Object.fromEntries(
    Object.entries(m).map(([k, v]) =>
      typeof v === 'function' && /^[a-z]/.test(k)
        ? [
            k,
            (...a: unknown[]) => {
              if (typeof a[0] === 'string') seen.paths.add(a[0]);
              return (v as (...x: unknown[]) => unknown)(...a);
            },
          ]
        : [k, v],
    ),
  );
});

/** 跑一次 hint,返回 stdout 与被访问路径(世界相关的前缀换成占位符) */
async function observe(
  canary: boolean,
  agent: 'claude' | 'codex' = 'claude',
): Promise<{ out: string; paths: string[] }> {
  const f: TickFx = await makeTickFx('v1b-read-set-', {
    noSeed: true,
    extra: '\n[rsi.auto]\nenabled = true\n',
  });
  const p = await mkProject(f, 'one');
  await seed(f, {
    state: baseState({ confirm: await validConfirm(f), projects_ack_generation: 5 }),
    index: indexOf([{ key: key(1), path: p.path, dev: p.dev, ino: p.ino, firstGen: 9 }], 9),
    counts: countsOf({ [key(1)]: { total: 1 } }),
  });
  const cfg = await loadRsiConfig({ home: f.home });
  if (cfg.status !== 'on') throw new Error('off');
  const policy_fp = policyFingerprint(await buildRsiPolicy(cfg));
  const put = (name: string, value: unknown) =>
    writeFile(f.io, path.join(f.rsiDir, name), JSON.stringify(value), { mode: 0o600 });
  await put('canary.json', canaryDoc({ policy_fp }));
  await put('canary-admission.json', adm(admitted()));

  seen.paths.clear();
  const out = await runHint(
    ['--agent', agent, '--format', `${agent}-json`, ...(canary ? ['--canary'] : [])],
    {
      env: f.env,
      now: () => new Date(Date.parse(NOW)),
      clockMs: () => 0,
      phase: 2,
      home: f.home,
      agentVersion: async () => '2.1.0',
      random: () => 0.1,
      randomBytes: (k) => new Uint8Array(k).fill(7),
    },
  );
  // 两个世界的临时根目录名不同(且可能经 realpath 换了前缀):整段换成占位符
  const paths = [...seen.paths].map((x) => x.replace(/^.*\/v1b-read-set-[^/]+/, '<root>'));
  return { out, paths };
}

describe('hint --canary 读集合', () => {
  it('R21-6.10 在普通 hint 之外只追加 canary.json、准入文件、两个暂停标记与 HOME 侧撤销凭据', async () => {
    const plain = await observe(false);
    const canary = await observe(true);
    expect(canary.out).toContain('关联标记');
    const added = canary.paths.filter((x) => !plain.paths.includes(x)).sort();
    expect(added).toEqual(
      [
        '<root>/home/.local/state/agent-kit/rsi-personal/revocations.jsonl',
        '<root>/repo/.state/rsi/AUTO_PAUSE',
        '<root>/repo/.state/rsi/AUTO_PAUSE_BREAKER',
        '<root>/repo/.state/rsi/canary-admission.json',
        '<root>/repo/.state/rsi/canary.json',
      ].sort(),
    );
    // 不读私有仓库、不读信号库(普通与 --canary 都不读)
    const forbidden = /\/share\/agent-kit\/personal|signals/;
    expect([...plain.paths, ...canary.paths].filter((x) => forbidden.test(x))).toEqual([]);
  });

  it('R21-6.1 codex 的 --canary 不进入分组路径:访问集合与普通 hint 相同,不碰灰度文件', async () => {
    const plain = await observe(false, 'codex');
    const canary = await observe(true, 'codex');
    expect(canary.out).toContain('agent-kit RSI: ');
    expect(canary.paths.toSorted()).toEqual(plain.paths.toSorted());
    expect(canary.paths.filter((x) => /canary|AUTO_PAUSE|revocations/.test(x))).toEqual([]);
  });
});
