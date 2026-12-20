import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertEstimateEnvKeys, estimateRealCorpus } from '../../src/cli/real-estimate.js';
import type { EstimateEnv } from '../../src/cli/real-estimate.js';
import { readOnlyFsOf } from '../../src/fs/read-only.js';
import { CANDIDATES_PER_CHUNK_MAX } from '../../src/model/extract.js';
import { KwError } from '../../src/ports/errors.js';
import { FsNotFoundError } from '../../src/ports/fs.js';
import { OUT, TOOL_REPO } from '../corpus/env.js';
import { chainText, RESERVE } from '../helpers/ledger-chain.js';
import {
  BODY_CANARY,
  DATA_DIR,
  FORBIDDEN_IN_OUTPUT,
  KEY_VAR,
  LEDGER_FILE,
  PROTECTED_FILES,
  canaryEntries,
  estimateWorld,
  isWriteOp,
} from '../helpers/real-estimate-env.js';
import type { World } from '../helpers/real-estimate-env.js';
import { syntheticAwsKey } from '../helpers/synthetic-keys.js';
import { CONFIG_PATH, CTL, NOW } from '../real-corpus/env.js';

/**
 * KW5 S5.3b-1(CONTRACT §19.16):real 配置下的 `kw build --estimate`。全部离线:内存文件系统、合成语料、真 YAML 走真实
 * `readConfig` -> `validateConfig`(不替换读配置)。探针从 `runCli` 入口装上:env 严格代理(只放行 KW_REAL_PIN_LOCK,
 * 其余 get / has / 描述符 / 枚举一触即抛)、fs 录制、工厂与 fetch 计数。
 */
afterEach(() => vi.restoreAllMocks());

const EXPECTED_KEYS = [
  'chunks',
  'curate_tokens',
  'endpoint_facts',
  'estimate',
  'estimate_scope',
  'extract_tokens',
  'note',
  'over',
  'public_exception_note',
  'verify_tokens',
];
const opensUnderRoot = (w: World): number =>
  w.fsLog.filter((o) => o.op === 'open' && (o.path ?? '').startsWith(`${OUT}/corpus/`)).length;
const noLeak = (text: string): void => {
  for (const f of [...FORBIDDEN_IN_OUTPUT, syntheticAwsKey()])
    expect(text.includes(f), `输出含 ${f.slice(0, 6)}…`).toBe(false);
};
/** 零副作用:无写类 fs 调用、零工厂、零 fetch、env 无违规访问。 */
function expectInert(w: World): void {
  expect(w.fsLog.filter(isWriteOp)).toEqual([]);
  expect(w.factories).toEqual([]);
  expect(w.fetchCalls()).toBe(0);
  expect(w.envLog.violations).toEqual([]);
}
const code = (e: string): string => /^error: (\S+)/.exec(e)?.[1] ?? 'NONE';
/** 核心入口的直接调用:只读 fs 视图 + 世界里的时钟 / 锁摘要(不经 CLI 与 env 代理)。 */
const directEnv = (w: World): EstimateEnv => ({
  fs: readOnlyFsOf(w.host.fs),
  clock: w.host.clock,
  uid: 1000,
  toolRepoRoot: TOOL_REPO,
  lockPin: w.s.pins.lock,
});
/** 把 KwError 归一成 `码:reason`;成功 -> NO_ERROR;其它类型的错误原样上抛(不被当成「已拒」)。 */
const outcomeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
    throw e;
  }
  return 'NO_ERROR';
};

describe('成功路径:合法的真配置、不提供 grant / 验收 / 预算 / 质量报告 / 端点 / 密钥', () => {
  it('估算成功(退出码 0);输出键集精确;curate 恒 0;四项端点事实恒 unconfirmed 且无聚合字段;只放行读 KW_REAL_PIN_LOCK 一次', async () => {
    const w = await estimateWorld();
    const r = await w.run();
    expect(r.err).toBe('');
    expect(r.code, r.err).toBe(0);
    const f = w.fields();
    expect(Object.keys(f).sort()).toEqual(EXPECTED_KEYS);
    expect(f['estimate_scope']).toBe('build');
    expect(f['note']).toBe('not_a_budget_confirmation');
    expect(f['curate_tokens']).toBe(0);
    expect(f['chunks']).toBe(13);
    expect(f['estimate']).toBe((f['extract_tokens'] as number) + (f['verify_tokens'] as number));
    expect(f['over']).toEqual({ call: false, build: false, daily: false });
    const facts = f['endpoint_facts'] as Record<string, string>;
    expect(Object.keys(facts).sort()).toEqual([
      'logs_include_body',
      'retention',
      'third_party_forwarding',
      'visibility_scope',
    ]);
    expect(Object.values(facts)).toEqual([
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
      'unconfirmed',
    ]);
    expect(w.envLog.gets).toEqual(['KW_REAL_PIN_LOCK']);
    expectInert(w);
    noLeak(r.out + r.err);
  });
  it('同一世界,受保护的 env 变量与受控记录文件都真实存在:从不被探测(哨兵未触发),结果与缺失时逐字节相同', async () => {
    const a = await estimateWorld();
    const ra = await a.run();
    const w = await estimateWorld({ protectedPresent: true });
    const r = await w.run();
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(ra.out);
    expect(w.envLog.gets).toEqual(['KW_REAL_PIN_LOCK']);
    expectInert(w);
    for (const p of PROTECTED_FILES) expect(w.fsLog.filter((o) => o.path === p)).toEqual([]);
    noLeak(r.out + r.err);
  });
  it('矩阵行「估算读语料字节」:语料根下的 open 恰 13 次(闸里读一次),之后的读取全部来自封存副本', async () => {
    const w = await estimateWorld();
    {
      const r = await w.run();
      expect(r.code, r.err).toBe(0);
    }
    expect(opensUnderRoot(w)).toBe(13);
  });
  it('矩阵行「估算输出」:零写入、不创建 data_dir / 快照 / 账本;非 --json 输出为逐行键值', async () => {
    const w = await estimateWorld();
    const r = await w.run(['build', '--estimate', '--config', CONFIG_PATH]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('estimate_scope: build\n');
    expect(r.out).toContain('note: not_a_budget_confirmation\n');
    expect(w.fsLog.filter(isWriteOp)).toEqual([]);
    expect(w.mem.exists(DATA_DIR)).toBe(false);
  });
  it('没有 --config 时才读 KW_CONFIG(零读取矩阵「CLI 初始化」行):只多这一个名字', async () => {
    const w = await estimateWorld({
      allowEnv: ['KW_CONFIG'],
      envExtra: { KW_CONFIG: CONFIG_PATH },
    });
    const r = await w.run(['build', '--estimate', '--json']);
    expect(r.code, r.err).toBe(0);
    expect([...w.envLog.gets].sort()).toEqual(['KW_CONFIG', 'KW_REAL_PIN_LOCK']);
    expect(w.envLog.violations).toEqual([]);
  });
  it('引导例外:省略 --config 时 KW_CONFIG 先于配置被读取;配置若把密钥 / 端点变量声明成 KW_CONFIG -> aliases_key,且不再读 pin(只读过 KW_CONFIG 这一个名字)', async () => {
    const w = await estimateWorld({
      allowEnv: ['KW_CONFIG'],
      envExtra: { KW_CONFIG: CONFIG_PATH },
      yaml: { keyEnv: 'KW_CONFIG' },
    });
    const r = await w.run(['build', '--estimate', '--json']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('aliases_key');
    expect(w.envLog.gets).toEqual(['KW_CONFIG']);
    expect(w.envLog.violations).toEqual([]);
    expect(opensUnderRoot(w)).toBe(0);
  });
  it('上限超出 -> 退出码 4,输出仍打印(over 三项都真)', async () => {
    const w = await estimateWorld({ yaml: { call: 512, build: 512, daily: 512 } });
    const r = await w.run();
    expect(r.code, r.err).toBe(4);
    expect(w.fields()['over']).toEqual({ call: true, build: true, daily: true });
    expectInert(w);
  });
  it('只有单次调用上限超出(build / daily 都未超)-> 退出码 4,输出仍打印(over 只有 call 为真;M-S53B-EXIT-OVER-CALL)', async () => {
    // call_max 只比输出上限(512)大 8:任何一次调用的输入上界(含 1024 字节固定信封)都使 input + output 超过它
    const w = await estimateWorld({ yaml: { call: 520 } });
    const r = await w.run();
    expect(r.code, r.err).toBe(4);
    expect(w.fields()['over']).toEqual({ call: true, build: false, daily: false });
    expectInert(w);
  });
});

describe('拒绝路径:先于任何不必要的读取', () => {
  it('带外锁摘要缺失 -> pins{bad_lock}(退出码 3);只读了这一个名字;语料根下零 open', async () => {
    const w = await estimateWorld({ lockPin: null });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toBe('error: E_REAL_CORPUS_GATE {"part":"bad_lock","reason":"pins"}\n');
    expect(r.out).toBe('');
    expect(w.envLog.gets).toEqual(['KW_REAL_PIN_LOCK']);
    expect(opensUnderRoot(w)).toBe(0);
    expectInert(w);
  });
  it('锁摘要格式对但不是这份锁 -> lock_pin(退出码 3);零输出', async () => {
    const w = await estimateWorld({ lockPin: 'e'.repeat(64) });
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('lock_pin');
    expect(r.out).toBe('');
    expect(opensUnderRoot(w)).toBe(0);
    expectInert(w);
  });
  it.each([
    ['密钥变量与端点变量同名', { endpointEnv: KEY_VAR }],
    ['端点变量占用 pin 名', { endpointEnv: 'KW_REAL_PIN_LOCK' }],
    ['密钥变量占用 pin 名', { keyEnv: 'KW_REAL_PIN_OWNER_GRANT' }],
    ['密钥变量与配置路径变量同名', { keyEnv: 'KW_CONFIG' }],
    ['端点变量与配置路径变量同名', { endpointEnv: 'KW_CONFIG' }],
  ])(
    'env 名冲突(%s)-> E_CONFIG{aliases_key}(退出码 2),在读取任何变量之前(连 KW_REAL_PIN_LOCK 都没读)',
    async (_n, yaml) => {
      const w = await estimateWorld({ yaml });
      const r = await w.run();
      expect(r.code).toBe(2);
      expect(code(r.err)).toBe('E_CONFIG');
      expect(r.err).toContain('aliases_key');
      expect(w.envLog.gets).toEqual([]);
      expect(opensUnderRoot(w)).toBe(0);
      expectInert(w);
    },
  );
  it('其余 real 入口保持恒拒:status / mcp -> cli_not_wired、eval-judge(无合成批块,§19.26-w6 订正)-> synth_unconfigured;--estimate 带 --rebuild -> rebuild;全都不读任何 env', async () => {
    for (const [argv, reason] of [
      [['status', '--config', CONFIG_PATH], 'cli_not_wired'],
      [['mcp', '--config', CONFIG_PATH], 'cli_not_wired'],
      [['eval-judge', '--config', CONFIG_PATH], 'synth_unconfigured'],
      [['build', '--estimate', '--rebuild', 'snap-1', '--config', CONFIG_PATH], 'rebuild'],
    ] as const) {
      const w = await estimateWorld({ protectedPresent: true });
      const r = await w.run([...argv]);
      expect(r.code, argv.join(' ')).toBe(3);
      expect(r.err, argv.join(' ')).toContain(reason);
      expect(r.out).toBe('');
      expect(w.envLog.gets, argv.join(' ')).toEqual([]);
      expect(opensUnderRoot(w)).toBe(0);
      expectInert(w);
    }
  });
  it('eval 命令缺评测旗标被拒 eval_args_missing 不再是占位 不碰配置与 env', async () => {
    const w = await estimateWorld({ protectedPresent: true });
    const r = await w.run(['eval', '--config', CONFIG_PATH]);
    expect(r.code).toBe(3);
    expect(r.err).toContain('eval_args_missing');
    expect(w.envLog.gets).toEqual([]);
    expectInert(w);
  });
  it('语料扫描命中 -> E_REAL_CORPUS_SCAN_HIT(退出码 6);stdout 空;stderr 只有规则名与路径摘要前缀,不含命中内容 / 路径 / 文件名 / 正文;不读账本', async () => {
    const entries = canaryEntries();
    (entries[3] as { content: string }).content += `\n${syntheticAwsKey()}\n`;
    const w = await estimateWorld({ entries });
    const r = await w.run();
    expect(r.code).toBe(6);
    expect(code(r.err)).toBe('E_REAL_CORPUS_SCAN_HIT');
    expect(r.out).toBe('');
    noLeak(r.out + r.err);
    expect(w.fsLog.filter((o) => o.path === LEDGER_FILE)).toEqual([]);
    expectInert(w);
  });
  it('导出目录多一个锁外文件 -> files_mismatch(退出码 3),该文件从未被打开;输出不含其路径', async () => {
    const w = await estimateWorld();
    w.mem.writeFile(`${OUT}/corpus/docs/canary-extra.md`, `# x ${BODY_CANARY}\n`);
    const r = await w.run();
    expect(r.code).toBe(3);
    expect(r.err).toContain('files_mismatch');
    expect(opensUnderRoot(w)).toBe(0);
    expect(r.err).not.toContain('canary-extra');
    expectInert(w);
  });
  it('语料目录里的 FIFO / 符号链接条目 -> 拒(entry_kind);不 open', async () => {
    for (const mk of [
      (w: World) => w.mem.mkfifo(`${OUT}/corpus/docs/pipe.md`),
      (w: World) => w.mem.symlink('/etc/x', `${OUT}/corpus/docs/link.md`),
    ]) {
      const w = await estimateWorld();
      mk(w);
      const r = await w.run();
      expect(r.code).toBe(3);
      expect(r.err).toContain('entry_kind');
      expect(opensUnderRoot(w)).toBe(0);
      expectInert(w);
    }
  });
});

describe('路径形态矩阵:配置路径(F / LL / PL / R)', () => {
  it('F:配置是 FIFO -> E_CONFIG{unreadable}(退出码 2),不读 env', async () => {
    const w = await estimateWorld();
    w.mem.mkfifo(`${CTL}/pipe.yaml`);
    const r = await w.run(['build', '--estimate', '--config', `${CTL}/pipe.yaml`, '--json']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('unreadable');
    expect(w.envLog.gets).toEqual([]);
    expectInert(w);
  });
  it('LL:配置路径的叶子是符号链接 -> 拒(E_CONFIG{unreadable}),不读 env', async () => {
    const w = await estimateWorld();
    w.mem.symlink(CONFIG_PATH, `${CTL}/leaf.yaml`);
    const r = await w.run(['build', '--estimate', '--config', `${CTL}/leaf.yaml`, '--json']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('unreadable');
    expect(w.envLog.gets).toEqual([]);
  });
  it('PL:父目录是符号链接且解析后的位置通过检查 -> 接受(对照 LL:链接只在父目录时按解析后的位置判)', async () => {
    const w = await estimateWorld();
    w.mem.symlink(CTL, '/safe/ctl-alias');
    const r = await w.run(['build', '--estimate', '--config', '/safe/ctl-alias/kw.yaml', '--json']);
    expect(r.code, r.err).toBe(0);
    expectInert(w);
  });
  it('附加列(缺失):配置文件不存在 -> E_CONFIG{not_found}(退出码 2),不读任何 env,零读语料', async () => {
    const w = await estimateWorld();
    const r = await w.run(['build', '--estimate', '--config', `${CTL}/absent.yaml`, '--json']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('not_found');
    expect(w.envLog.gets).toEqual([]);
    expect(opensUnderRoot(w)).toBe(0);
  });
  it('CS:data_dir 是语料根的大小写别名 -> root_location{overlap}(G3 折叠比较,退出码 3);不读语料字节', async () => {
    const w = await estimateWorld({ yaml: { dataDir: `${OUT}/CORPUS` } });
    const r = await w.run();
    // 配置层的重叠规则(E_PATH_OVERLAP)或 G3 的折叠比较(root_location)任一先拒;都不得读语料
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/root_location|E_PATH_OVERLAP/);
    expect(r.out).toBe('');
    expect(opensUnderRoot(w)).toBe(0);
    expectInert(w);
  });
  it('R(对照 A):相对 --config 按 cwd 解析后与绝对路径结果逐字节相同', async () => {
    const a = await estimateWorld();
    const ra = await a.run();
    const w = await estimateWorld({ cwd: CTL });
    const r = await w.run(['build', '--estimate', '--config', 'kw.yaml', '--json']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(ra.out);
  });
  it('R:`./kw.yaml` 形态的相对 --config(按 cwd 拼出带 `/./` 的路径)不被误报成 ledger_path,结果与绝对路径逐字节相同(M-S53B-EST-DOT-SEGMENTS)', async () => {
    const a = await estimateWorld();
    const ra = await a.run();
    const w = await estimateWorld({ cwd: CTL });
    const r = await w.run(['build', '--estimate', '--config', './kw.yaml', '--json']);
    expect(r.err).toBe('');
    expect(r.code, r.err).toBe(0);
    expect(r.out).toBe(ra.out);
    expectInert(w);
  });
});

describe('默认文本输出:stdout 只一次输出(§19.16 第 1 条)', () => {
  it('不带 --json 的成功估算:host.stdout 恰好被调用一次,内容是逐键行(每行一个字段)', async () => {
    const w = await estimateWorld();
    const r = await w.run(['build', '--estimate', '--config', CONFIG_PATH]);
    expect(r.code, r.err).toBe(0);
    expect(w.out).toHaveLength(1);
    const lines = (w.out[0] as string).split('\n');
    expect(lines.pop()).toBe(''); // 以换行结尾
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((l) => /^[a-z_]+: /.test(l))).toBe(true);
    expect(lines[0]).toMatch(/^estimate: \d+$/);
  });
});

describe('路径形态矩阵:data_dir/ledger/usage.jsonl 与每一级父目录', () => {
  const heavy = (n = 100_000_000): string =>
    chainText([{ ...RESERVE, day: '2026-12-15', tokens: n, input_upper: n - 10, output_cap: 10 }]);
  it('叶子不存在(可信父链)-> 当日已计 0:over.daily 为假(A 列成功对照,已在首个用例断言);叶子存在 -> 计入', async () => {
    const w = await estimateWorld();
    w.mem.writeFile(LEDGER_FILE, heavy());
    const r = await w.run();
    expect(r.code, r.err).toBe(4);
    expect((w.fields()['over'] as Record<string, boolean>)['daily']).toBe(true);
    expect(NOW.toISOString().slice(0, 10)).toBe('2026-12-15');
    expectInert(w);
  });
  it('父目录是符号链接且目标在其父目录之内 -> 接受解析后的目标(账本照读)', async () => {
    const w = await estimateWorld();
    w.mem.writeFile(`${DATA_DIR}/real-ledger/usage.jsonl`, heavy());
    w.mem.symlink(`${DATA_DIR}/real-ledger`, `${DATA_DIR}/ledger`);
    const r = await w.run();
    expect(r.code, r.err).toBe(4);
    expect((w.fields()['over'] as Record<string, boolean>)['daily']).toBe(true);
  });
  it.each([
    [
      'LL 叶子是符号链接',
      (w: World) => {
        w.mem.writeFile(`${DATA_DIR}/ledger/other`, heavy());
        w.mem.symlink(`${DATA_DIR}/ledger/other`, LEDGER_FILE);
      },
      'ledger_unreadable',
    ],
    [
      'F 叶子是 FIFO',
      (w: World) => {
        w.mem.mkdirp(`${DATA_DIR}/ledger`);
        w.mem.mkfifo(LEDGER_FILE);
      },
      'ledger_unreadable',
    ],
    ['叶子是目录', (w: World) => w.mem.mkdirp(LEDGER_FILE), 'ledger_unreadable'],
    [
      '叶子是悬空符号链接(父链可信)',
      (w: World) => {
        w.mem.mkdirp(`${DATA_DIR}/ledger`);
        w.mem.symlink(`${DATA_DIR}/ledger/nowhere`, LEDGER_FILE);
      },
      'ledger_unreadable',
    ],
    [
      '叶子是符号链接且指向其父目录之外(父链可信)',
      (w: World) => {
        w.mem.writeFile(`${DATA_DIR}/outside-file`, heavy(1000));
        w.mem.mkdirp(`${DATA_DIR}/ledger`);
        w.mem.symlink(`${DATA_DIR}/outside-file`, LEDGER_FILE);
      },
      'ledger_unreadable',
    ],
    [
      '半行(撕裂尾部)',
      (w: World) => w.mem.writeFile(LEDGER_FILE, heavy(1000) + '{"seq":2,"pr'),
      'torn_tail',
    ],
    [
      'PL 父目录链接指向其父目录之外',
      (w: World) => {
        w.mem.mkdirp('/elsewhere');
        w.mem.symlink('/elsewhere', `${DATA_DIR}/ledger`);
      },
      'ledger_path',
    ],
    [
      'PL 父目录链接指向其父目录之外,且那里的叶子是 FIFO(父链不可信优先,不按叶子类型报)',
      (w: World) => {
        w.mem.mkdirp('/elsewhere');
        w.mem.mkfifo('/elsewhere/usage.jsonl');
        w.mem.symlink('/elsewhere', `${DATA_DIR}/ledger`);
      },
      'ledger_path',
    ],
  ])(
    '%s -> E_LEDGER_CORRUPT(退出码 4,detail 只有枚举 reason);不打印 estimate / over;stderr 不含路径',
    async (_n, setup, why) => {
      const w = await estimateWorld();
      setup(w);
      const r = await w.run();
      expect(r.code, r.err).toBe(4);
      expect(r.err).toBe(`error: E_LEDGER_CORRUPT {"reason":"${why}"}\n`);
      expect(r.out).toBe('');
      noLeak(r.err);
      if (why === 'ledger_path')
        expect(
          w.fsLog.filter((o) => o.op === 'open' && String(o.path).endsWith('usage.jsonl')),
        ).toEqual([]);
      expectInert(w);
    },
  );
  it('已见到常规文件、读取时它在同一路径下被删 -> ledger_changed(退出码 4,stdout 空);不当作空账本', async () => {
    const w = await estimateWorld({
      before: (op, path) => {
        if (op === 'open' && path === LEDGER_FILE) w.mem.removeTree(LEDGER_FILE);
      },
    });
    w.mem.writeFile(LEDGER_FILE, heavy(1000));
    const r = await w.run();
    expect(r.code, r.err).toBe(4);
    expect(r.err).toBe('error: E_LEDGER_CORRUPT {"reason":"ledger_changed"}\n');
    expect(r.out).toBe('');
  });
  it.each([
    ['受控记录路径与账本相同', LEDGER_FILE, () => undefined],
    [
      '受控记录经父目录别名指向账本',
      `${DATA_DIR}/ledger-alias/usage.jsonl`,
      (w: World) => w.mem.symlink(`${DATA_DIR}/ledger`, `${DATA_DIR}/ledger-alias`),
    ],
  ])(
    '%s -> ledger_path(退出码 4);账本文件从未被打开(估算永不读取受控记录)',
    async (_n, grantPath, extra) => {
      const w = await estimateWorld({ yaml: { grantPath } });
      w.mem.writeFile(LEDGER_FILE, heavy(1000));
      extra(w);
      const r = await w.run();
      expect(r.code, r.err).toBe(4);
      expect(r.err).toBe('error: E_LEDGER_CORRUPT {"reason":"ledger_path"}\n');
      expect(r.out).toBe('');
      expect(w.fsLog.filter((o) => o.op === 'open' && o.path === LEDGER_FILE)).toEqual([]);
      expectInert(w);
    },
  );
  it('data_dir/ledger 是常规文件(叶子的父路径不是目录)-> ledger_unreadable(退出码 4,stdout 空);不按「账本尚未建立」算 0', async () => {
    const w = await estimateWorld();
    w.mem.mkdirp(DATA_DIR);
    w.mem.writeFile(`${DATA_DIR}/ledger`, 'x');
    const r = await w.run();
    expect(r.code, r.err).toBe(4);
    expect(r.err).toMatch(/^error: E_LEDGER_CORRUPT \{"reason":"ledger_(unreadable|path)"\}\n$/);
    expect(r.out).toBe('');
    expectInert(w);
  });
  it('生产 fs 语义(ENOTDIR 与 ENOENT 同报「不存在」):data_dir/ledger 是常规文件时,叶子 lstat 报不存在 -> 仍是 ledger_unreadable,不算 0(M-S53B-EST-LEDGER-DIR)', async () => {
    const w = await estimateWorld({
      before: (op, path) => {
        if (op === 'lstat' && path === LEDGER_FILE) throw new FsNotFoundError(path);
      },
    });
    w.mem.mkdirp(DATA_DIR);
    w.mem.writeFile(`${DATA_DIR}/ledger`, 'x');
    const r = await w.run();
    expect(r.code, r.err).toBe(4);
    expect(r.err).toBe('error: E_LEDGER_CORRUPT {"reason":"ledger_unreadable"}\n');
    expect(r.out).toBe('');
  });
  it('叶子 lstat 抛出「不存在」之外的错误(权限 / I/O)-> E_LEDGER_CORRUPT(退出码 4,stdout 空),不按缺失算 0', async () => {
    const w = await estimateWorld({
      before: (op, path) => {
        if (op === 'lstat' && path === LEDGER_FILE && armed) throw new Error('EACCES');
      },
    });
    let armed = false;
    w.mem.mkdirp(`${DATA_DIR}/ledger`);
    armed = true;
    const r = await w.run();
    expect(r.code, r.err).toBe(4);
    expect(code(r.err)).toBe('E_LEDGER_CORRUPT');
    expect(r.out).toBe('');
  });
  it('账本内容损坏(不是规范行)-> E_LEDGER_CORRUPT(退出码 4);不打印 over', async () => {
    const w = await estimateWorld();
    w.mem.writeFile(LEDGER_FILE, 'not json\n');
    const r = await w.run();
    expect(r.code, r.err).toBe(4);
    expect(code(r.err)).toBe('E_LEDGER_CORRUPT');
    expect(r.out).toBe('');
  });
  it('竞态:读账本期间父目录链接被换走 -> 前后两次 realpath 不同 -> ledger_changed(不把换走产生的 ENOENT 当缺失)', async () => {
    let n = 0;
    const w = await estimateWorld({
      before: (op, path) => {
        if (op === 'lstat' && path === LEDGER_FILE && ++n === 2) swap();
      },
    });
    const swap = (): void => {
      w.mem.removeTree(`${DATA_DIR}/ledger`);
      w.mem.symlink(`${DATA_DIR}/L2`, `${DATA_DIR}/ledger`);
    };
    w.mem.mkdirp(`${DATA_DIR}/L1`);
    w.mem.mkdirp(`${DATA_DIR}/L2`);
    w.mem.symlink(`${DATA_DIR}/L1`, `${DATA_DIR}/ledger`);
    const r = await w.run();
    expect(n).toBeGreaterThanOrEqual(2);
    expect(r.code, r.err).toBe(4);
    expect(r.err).toBe('error: E_LEDGER_CORRUPT {"reason":"ledger_changed"}\n');
    expect(r.out).toBe('');
  });
  it.each([
    [
      'LL 叶子是符号链接',
      (w: World) => {
        w.mem.writeFile(`${DATA_DIR}/ledger/other`, heavy());
        w.mem.symlink(`${DATA_DIR}/ledger/other`, LEDGER_FILE);
      },
    ],
    [
      'F 叶子是 FIFO',
      (w: World) => {
        w.mem.mkdirp(`${DATA_DIR}/ledger`);
        w.mem.mkfifo(LEDGER_FILE);
      },
    ],
    ['叶子是目录', (w: World) => w.mem.mkdirp(LEDGER_FILE)],
  ])(
    '%s -> 非常规叶子拒为 ledger_unreadable:账本路径上零 open(不对链接 / FIFO 发起打开)',
    async (_n, setup) => {
      const w = await estimateWorld();
      setup(w);
      const r = await w.run();
      expect(r.code, r.err).toBe(4);
      expect(r.err).toBe('error: E_LEDGER_CORRUPT {"reason":"ledger_unreadable"}\n');
      // 本用例钉的是整条链的结果(同一个 reason + 零 open),不区分是入口自己的叶子判定还是读取层(readSmallFile 打开前同样先 lstat、
      // 非常规即拒)先拒:两层对这些静态夹具给出相同结果,所以去掉入口自己那一道(M-S53B-EST-LEDGER-LEAF)在这里是等价变异
      expect(w.fsLog.filter((o) => o.op === 'open' && o.path === LEDGER_FILE)).toEqual([]);
      expectInert(w);
    },
  );
  it.each([
    ['整行不是 JSON', 'not json\n'],
    ['整行是 JSON 但形状不对', '{}\n'],
  ])(
    '账本内容损坏(%s)-> detail 恒为枚举 reason ledger_content(不透出重放层的行号 / 细节;M-S53B-EST-LEDGER-CONTENT-MAP)',
    async (_n, bytes) => {
      const w = await estimateWorld();
      w.mem.writeFile(LEDGER_FILE, bytes);
      const r = await w.run();
      expect(r.code, r.err).toBe(4);
      expect(r.err).toBe('error: E_LEDGER_CORRUPT {"reason":"ledger_content"}\n');
      expect(r.out).toBe('');
    },
  );
  it.each(
    (
      [
        'config',
        'owner_grant',
        'acceptance_record',
        'budget_confirmation',
        'judge_quality_report',
      ] as const
    ).flatMap(
      (role) =>
        [
          [role, '路径与账本相同', LEDGER_FILE, (): void => undefined],
          [
            role,
            '经父目录别名指向账本',
            `${DATA_DIR}/ledger-alias/usage.jsonl`,
            (w: World) => w.mem.symlink(`${DATA_DIR}/ledger`, `${DATA_DIR}/ledger-alias`),
          ],
          // 大小写不敏感的文件系统上是同一个文件:叶名只差大小写也算角色碰撞
          [role, '叶名只差大小写', `${DATA_DIR}/ledger/Usage.JSONL`, (): void => undefined],
        ] as const,
    ),
  )(
    '受控路径「%s」%s -> ledger_path;账本文件从未被打开(估算永不读取受控记录,含配置文件本身;M-S53B-EST-LEDGER-ROLE-NOLOCKCFG)',
    async (role, _n, ledgerPath, extra) => {
      const w = await estimateWorld();
      const cfg = await w.loadCfg();
      w.mem.writeFile(LEDGER_FILE, heavy(1000));
      extra(w);
      // 直接走核心入口:配置路径只用于位置检查与角色碰撞检查(CLI 入口里配置必须是可解析的 YAML,不会同时是账本);
      // 其余四个角色的路径在校验后的配置对象上改(校验层不禁止角色碰撞)
      let configPath = CONFIG_PATH;
      if (role === 'config') configPath = ledgerPath;
      else
        (
          (cfg.egress.real_corpus as unknown as Record<string, { path: string }>)[role] as {
            path: string;
          }
        ).path = ledgerPath;
      const o = await outcomeOf(estimateRealCorpus(directEnv(w), cfg, configPath));
      expect(o).toBe('E_LEDGER_CORRUPT:ledger_path');
      expect(w.fsLog.filter((x) => x.op === 'open' && x.path === LEDGER_FILE)).toEqual([]);
      expect(w.fsLog.filter(isWriteOp)).toEqual([]);
    },
  );
  it('直接调用时受控记录路径是相对路径(形如 ledger/usage.jsonl)-> 仍拒 ledger_path,不被整理成根下的绝对路径;账本零 open(M-S53B-EST-DOT-ABS-ONLY)', async () => {
    for (const rel of ['ledger/usage.jsonl', 'usage.jsonl', '../ledger/usage.jsonl']) {
      const w = await estimateWorld();
      const cfg = await w.loadCfg();
      w.mem.writeFile(LEDGER_FILE, heavy(1000));
      (cfg.egress.real_corpus as unknown as Record<string, { path: string }>)['owner_grant'] = {
        path: rel,
      };
      expect(await outcomeOf(estimateRealCorpus(directEnv(w), cfg, CONFIG_PATH)), rel).toBe(
        'E_LEDGER_CORRUPT:ledger_path',
      );
      expect(
        w.fsLog.filter((x) => x.op === 'open' && x.path === LEDGER_FILE),
        rel,
      ).toEqual([]);
    }
  });
  it('点段只对配置路径整理:受控记录路径带 `/./`(去掉后是合法且不碰撞的路径)仍拒 ledger_path;对照:规范写法估算成功(M-S53B-EST-DOT-CONFIG-ONLY)', async () => {
    for (const role of [
      'owner_grant',
      'acceptance_record',
      'budget_confirmation',
      'judge_quality_report',
    ]) {
      const w = await estimateWorld();
      const cfg = await w.loadCfg();
      const rec = (cfg.egress.real_corpus as unknown as Record<string, { path: string }>)[role] as {
        path: string;
      };
      expect(await outcomeOf(estimateRealCorpus(directEnv(w), cfg, CONFIG_PATH)), role).toBe(
        'NO_ERROR',
      );
      rec.path = `/.${rec.path}`;
      expect(await outcomeOf(estimateRealCorpus(directEnv(w), cfg, CONFIG_PATH)), role).toBe(
        'E_LEDGER_CORRUPT:ledger_path',
      );
    }
  });
});

describe('入口能力:EstimateEnv 精确键集、只读 fs', () => {
  const envOf = async (): Promise<{ w: World; env: EstimateEnv }> => {
    const w = await estimateWorld();
    return {
      w,
      env: {
        fs: readOnlyFsOf(w.host.fs),
        clock: w.host.clock,
        uid: 1000,
        toolRepoRoot: TOOL_REPO,
        lockPin: w.s.pins.lock,
      },
    };
  };
  const refusal = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
    try {
      await (typeof p === 'function' ? p() : p);
    } catch (e) {
      if (e instanceof KwError) return `${e.code}:${String(e.detail['reason'])}`;
      throw e;
    }
    return 'NO_ERROR';
  };
  it('恰好五个键;多一个(适配器工厂 / env / 传输 / 完整 host)或少一个都在任何读取之前拒', async () => {
    const { w, env } = await envOf();
    const cfg = await w.loadCfg();
    expect(() => assertEstimateEnvKeys(env)).not.toThrow();
    for (const extra of [
      'adapterFactory',
      'env',
      'httpTransportFactory',
      'host',
      'processRunnerFactory',
    ]) {
      const bad = { ...env, [extra]: () => 1 };
      expect(await refusal(() => assertEstimateEnvKeys(bad)), extra).toBe(
        'E_INTERNAL:estimate_env',
      );
      expect(await refusal(estimateRealCorpus(bad as EstimateEnv, cfg, CONFIG_PATH)), extra).toBe(
        'E_INTERNAL:estimate_env',
      );
    }
    const missing = Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'lockPin'));
    expect(await refusal(() => assertEstimateEnvKeys(missing))).toBe('E_INTERNAL:estimate_env');
    expect(w.fsLog).toEqual([]);
  });
  it('额外能力不止出现在可枚举字符串键:不可枚举键 / symbol 键 / 继承来的方法 都在任何读取之前拒', async () => {
    const { w, env } = await envOf();
    const cfg = await w.loadCfg();
    const hidden = Object.defineProperty({ ...env }, 'host', { value: {}, enumerable: false });
    const sym = { ...env, [Symbol('cap')]: () => 1 };
    const inherited = Object.assign(Object.create({ adapterFactory: () => 1 }) as object, env);
    for (const [n, bad] of [
      ['不可枚举', hidden],
      ['symbol', sym],
      ['继承', inherited],
    ] as const) {
      expect(await refusal(() => assertEstimateEnvKeys(bad)), n).toBe('E_INTERNAL:estimate_env');
      expect(await refusal(estimateRealCorpus(bad as EstimateEnv, cfg, CONFIG_PATH)), n).toBe(
        'E_INTERNAL:estimate_env',
      );
    }
    expect(w.fsLog).toEqual([]);
  });
  it('调用方传进来的 fs 带写方法:估算全程零写类调用(这一条只保证无写副作用;「闸收到的端口不可写」另由 real-estimate-gate-port.test.ts 钉住)', async () => {
    const w = await estimateWorld();
    const cfg = await w.loadCfg();
    const r = await estimateRealCorpus(
      {
        fs: w.host.fs, // 带写方法的完整 FsPort
        clock: w.host.clock,
        uid: 1000,
        toolRepoRoot: TOOL_REPO,
        lockPin: w.s.pins.lock,
      },
      cfg,
      CONFIG_PATH,
    );
    expect(r.exit).toBe(0);
    expect(w.fsLog.filter(isWriteOp)).toEqual([]);
  });
});

describe('核心入口的配置形态(直接调用;校验层之后的手工构造,运行时仍 fail-closed)', () => {
  it('上界的接线:估算随锁定正文的长度与最长模型名变化(入口真的用语料与模型名算上界,而不是常量;M-S53B-EST-UPPER-WIRING)', async () => {
    const base = await estimateWorld();
    const b = await estimateRealCorpus(directEnv(base), await base.loadCfg(), CONFIG_PATH);
    const bt = b.fields['estimate'] as number;
    // 一份正文变长 2000 字节(重复字符熵为 0,不触发扫描):该文件的每次调用输入上界至少多出这么多
    const entries = canaryEntries();
    (entries[0] as { content: string }).content += 'x'.repeat(2000);
    const longer = await estimateWorld({ entries });
    const l = await estimateRealCorpus(directEnv(longer), await longer.loadCfg(), CONFIG_PATH);
    expect(l.fields['estimate'] as number).toBeGreaterThanOrEqual(bt + 2000);
    // 最长模型名多 n 字节:每次调用的上界恰多 n(信封只取最长名),总额差是 n 的正整数倍
    // 三个角色轮流当最长名:extract 与 verify 的分项各自都按最长名增长(不是只有某一角色的调用用到它),分块数不变
    const longName = 'a-much-longer-model-name';
    const n = longName.length - 'm-e'.length;
    for (const role of ['extract', 'verify', 'curate']) {
      const m = await estimateWorld();
      const mcfg = await m.loadCfg();
      (mcfg.model.models as unknown as Record<string, string>)[role] = longName;
      const mr = await estimateRealCorpus(directEnv(m), mcfg, CONFIG_PATH);
      expect(mr.fields['chunks'], role).toBe(b.fields['chunks']);
      // 独立推导的调用数:每个分块一次抽取调用、每块 CANDIDATES_PER_CHUNK_MAX 次核验调用;每次调用的上界恰多 n
      const chunks = b.fields['chunks'] as number;
      expect(
        (mr.fields['extract_tokens'] as number) - (b.fields['extract_tokens'] as number),
        role,
      ).toBe(n * chunks);
      expect(
        (mr.fields['verify_tokens'] as number) - (b.fields['verify_tokens'] as number),
        role,
      ).toBe(n * chunks * CANDIDATES_PER_CHUNK_MAX);
    }
  });

  it('缺 model.models -> E_CONFIG{model.models, missing}:没有模型表就没有可信上界,不当作空表(M-S53B-MODELS-MISSING)', async () => {
    const w = await estimateWorld();
    const cfg = await w.loadCfg();
    delete (cfg.model as { models?: unknown }).models;
    let detail: unknown;
    try {
      await estimateRealCorpus(directEnv(w), cfg, CONFIG_PATH);
    } catch (e) {
      if (!(e instanceof KwError)) throw e;
      expect(e.code).toBe('E_CONFIG');
      detail = e.detail;
    }
    expect(detail).toEqual({ path: 'model.models', reason: 'missing' });
    expect(w.fsLog.filter(isWriteOp)).toEqual([]);
  });
  it('model.protocol 交给编解码选择器:gateway + responses 照常估算且与缺省(聊天补全)估算相同;claude-api + protocol 被选择器拒(M-S53B-WIRE-PROTOCOL)', async () => {
    // 上界公式与协议无关(只核 wire_version 属于已知集合),所以数值相同;协议是否真的传到选择器,
    // 只在「选择器因协议而拒」时可观察——claude-api 不接受 protocol(配置层本就拒,选择器再拒一次)
    const base = await estimateWorld();
    const baseRes = await estimateRealCorpus(directEnv(base), await base.loadCfg(), CONFIG_PATH);
    const g = await estimateWorld();
    const gcfg = await g.loadCfg();
    (gcfg.model as { protocol?: string }).protocol = 'responses';
    const gRes = await estimateRealCorpus(directEnv(g), gcfg, CONFIG_PATH);
    expect(gRes.exit).toBe(0);
    expect(gRes.fields['estimate']).toBe(baseRes.fields['estimate']);
    const c = await estimateWorld();
    const ccfg = await c.loadCfg();
    (ccfg.model as { adapter: string; protocol?: string }).adapter = 'claude-api';
    (ccfg.model as { protocol?: string }).protocol = 'responses';
    await expect(estimateRealCorpus(directEnv(c), ccfg, CONFIG_PATH)).rejects.toThrow(
      'protocol is not for claude-api',
    );
    // 对照:同一配置不带 protocol 的 claude-api 照常估算(拒绝来自 protocol,不是来自适配器)
    const d = await estimateWorld();
    const dcfg = await d.loadCfg();
    (dcfg.model as { adapter: string }).adapter = 'claude-api';
    expect((await estimateRealCorpus(directEnv(d), dcfg, CONFIG_PATH)).exit).toBe(0);
  });
});
