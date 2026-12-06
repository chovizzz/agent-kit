/**
 * FIX-3 必杀变异(确认记录失效条件 ③ 不再比较磁盘设备号 `dev`;contracts W0-38,订正 R20-1.5 ③)。
 * 执行方式同 D3b:验证机私有检出里 cp 备份 → 按锚点替换(每个锚点在对应文件里**恰好出现一次**)→ 跑 `tests` → 失败集合非空、全部命中 `expectRed`、
 * `mustKill` 每项至少命中一个、没有 skipped → cp 还原并逐文件 sha256 核对。**不用 git checkout / stash 还原**。
 * `expectRed` 是杀手测试名里的字面子串;结果由主代理执行变异后回填 `V1_FIX3_RESULTS`(实装块不执行变异,故留空)。锚点是 prettier 之后的文本。
 */
export interface Edit {
  file: string;
  anchor: string;
  replacement: string;
}

export interface V1Fix3Mutation {
  id: string;
  clause: string;
  edits: readonly Edit[];
  /** 相对 `test/` */
  tests: readonly string[];
  expectRed: readonly string[];
  mustKill: readonly string[];
}

export interface V1Fix3Result {
  id: string;
  failed: number;
  skipped: number;
  killedBy: readonly string[];
  restored: boolean;
}

const ST = 'src/rsi/state.ts';
const T_STATE = 'rsi/state.test.ts';
const COND =
  '  if (confirm.repo_sha256 !== id.repoSha256 || confirm.repo_dev_ino.ino !== id.repoDevIno.ino) {';

export const V1_FIX3_MUTATIONS: readonly V1Fix3Mutation[] = [
  {
    id: 'dev_compared',
    clause: 'W0-38 第 1 条:`dev` 不参与 ③(恢复 dev 比较 = 重启后误失效)',
    edits: [
      {
        file: ST,
        anchor: COND,
        replacement:
          '  if (confirm.repo_sha256 !== id.repoSha256 || confirm.repo_dev_ino.dev !== id.repoDevIno.dev || confirm.repo_dev_ino.ino !== id.repoDevIno.ino) {',
      },
    ],
    tests: [T_STATE],
    expectRed: ['W0-38 只有 dev 变', 'R20-1.5 确认记录的六条失效判据'],
    mustKill: ['W0-38 只有 dev 变'],
  },
  {
    id: 'ino_ignored',
    clause: 'W0-38 第 2 条:`ino` 不同(真换目录)仍失效',
    edits: [
      {
        file: ST,
        anchor: COND,
        replacement: '  if (confirm.repo_sha256 !== id.repoSha256) {',
      },
    ],
    tests: [T_STATE],
    expectRed: [
      '③repo 的 realpath 或 ino',
      'W0-38 dev 与 ino 同时变',
      'R20-1.5 确认记录的六条失效判据',
    ],
    mustKill: ['③repo 的 realpath 或 ino', 'W0-38 dev 与 ino 同时变'],
  },
  {
    id: 'realpath_ignored',
    clause: 'W0-38 第 2 条:`realpath` 不同仍失效',
    edits: [
      {
        file: ST,
        anchor: COND,
        replacement: '  if (confirm.repo_dev_ino.ino !== id.repoDevIno.ino) {',
      },
    ],
    tests: [T_STATE],
    expectRed: [
      '③repo 的 realpath 或 ino',
      'W0-38 dev 与 ino 同时变',
      'R20-1.5 确认记录的六条失效判据',
    ],
    mustKill: ['③repo 的 realpath 或 ino', 'W0-38 dev 与 ino 同时变'],
  },
  {
    id: 'dev_change_masks_others',
    clause: 'W0-38 第 2 条:dev 变化不掩盖 ①②④⑤(把 ③ 提前并在 dev 不同时放行 = 掩盖)',
    edits: [
      {
        file: ST,
        anchor: "  if (confirm.overlay_sha256 !== now.overlay_sha256) return 'overlay_changed';",
        replacement:
          "  if (confirm.overlay_sha256 !== now.overlay_sha256 && confirm.repo_dev_ino.dev === id.repoDevIno.dev) return 'overlay_changed';",
      },
    ],
    tests: [T_STATE],
    expectRed: ['W0-38 dev 变不掩盖其余失效原因', 'R20-1.5 确认记录的六条失效判据'],
    mustKill: ['W0-38 dev 变不掩盖其余失效原因'],
  },
];

export const V1_FIX3_RESULTS: readonly V1Fix3Result[] = [
  {
    id: 'dev_compared',
    failed: 2,
    skipped: 0,
    killedBy: [
      'R20-1.5 确认记录的六条失效判据(失效 → armed,非首次) W0-38 只有 dev 变(重启换号),ino 与 realpath 不变 → 确认仍有效',
      'R20-1.5 确认记录的六条失效判据(失效 → armed,非首次) W0-38 dev 变不掩盖其余失效原因(①②④⑤ 照常命中,且顺序不变)',
    ],
    restored: true,
  },
  {
    id: 'ino_ignored',
    failed: 2,
    skipped: 0,
    killedBy: [
      'R20-1.5 确认记录的六条失效判据(失效 → armed,非首次) ③repo 的 realpath 或 ino 与确认时不同(各自单独触发)',
      'R20-1.5 确认记录的六条失效判据(失效 → armed,非首次) W0-38 dev 与 ino 同时变、dev 与 realpath 同时变,仍是 repo_changed(换目录不放宽)',
    ],
    restored: true,
  },
  {
    id: 'realpath_ignored',
    failed: 3,
    skipped: 0,
    killedBy: [
      'R20-1.5 确认记录的六条失效判据(失效 → armed,非首次) ③repo 的 realpath 或 ino 与确认时不同(各自单独触发)',
      'R20-1.5 确认记录的六条失效判据(失效 → armed,非首次) W0-38 dev 与 ino 同时变、dev 与 realpath 同时变,仍是 repo_changed(换目录不放宽)',
      'R20-1.5 确认记录的六条失效判据(失效 → armed,非首次) W0-38 dev 变不掩盖其余失效原因(①②④⑤ 照常命中,且顺序不变)',
    ],
    restored: true,
  },
  {
    id: 'dev_change_masks_others',
    failed: 1,
    skipped: 0,
    killedBy: [
      'R20-1.5 确认记录的六条失效判据(失效 → armed,非首次) W0-38 dev 变不掩盖其余失效原因(①②④⑤ 照常命中,且顺序不变)',
    ],
    restored: true,
  },
];
