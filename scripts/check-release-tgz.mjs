#!/usr/bin/env node
/**
 * 发布前门禁:对**实际待发布的 tgz**(release.yml 真实 `npm pack` 出来、随后原样 `npm publish <tgz>` 的那个文件)做三项检查,
 * 任一不过即退出 1,workflow 不发布(docs/contracts.md §19.9.1 D-AU3)。
 *
 *   1. tar header 里 `package/dist/cli.js` 的**原始 mode**恰为 0755(直接读 header,不经 readTgz 的归一化;`& 0o7777`,特殊位也不合格)。
 *      目的:≤ 0.3.3 的旧引导版本的安装器要求 bin 为 0755,新版 tarball 里是 0644 就会被旧版误拉黑该版本号。
 *   2. 用安装器自己的 `checkPackage` 与 `staticSmoke`(tsc 构建期产物,来源同 build-payload.mjs)跑一遍,版本取 tag。
 *   3. 解包到临时目录,`node <入口> --version`,stdout 去空白后等于 tag 版本;入口 = 声明入口(包内 package.json 的 `bin['agent-kit']` 或字符串形态的 `bin`,安装器同一份 binEntryOf)与 `dist/cli.js`
 *      (启动器与旧引导版本仍按该固定路径运行;两者不同时各跑一次,任一不符即拒)。
 *   4. 相位闸(W0-44 G5;status 探针入口沿用第 3 项的入口集合(声明入口与 dist/cli.js);第 1 项的 0755 检查仍只看 dist/cli.js,不放宽):tarball 的 `dist/` 里恰好一个相位哨兵,值是 RSI_AUTO_PHASE_ORDER 内的规范整数且不为 1;
 *      哨兵必须等于同一检出的 tsc 构建产物里的 RSI_AUTO_PHASE;哨兵 ≥ 2 时再在解包产物里对声明入口与 `dist/cli.js`(两者不同时各一次)跑 `rsi auto status --json`,其 JSON 的 `auto.phase` 必须与哨兵相等(相位 0 下命令是桩,不读)。读不到 / 多个 / 非法 / 不一致 = 拒。
 *      静态违规(第 1–4 项里不执行包内代码就能定的)已足以拒绝时,**不启动任何包内探针**(`--version` 与 status 都不跑),直接退 1。
 *   5. 摘要绑定(W0-44 G6):给了 `--sha256` 就核对读入的字节,不符立即退出(不解压、不执行包内代码);release.yml 在 `npm pack` 后先算摘要再调本脚本,发布前由 scripts/tgz-digest.mjs 复核。
 *
 * 用法:node scripts/check-release-tgz.mjs <file.tgz> --tag vX.Y.Z [--sha256 <64 位小写十六进制>]
 * 退出码:0 通过 | 1 有违规(stderr 每行 `REL_<码>: …`)| 2 用法错(含 --sha256 缺值 / 重复 / 格式错)| 4 未执行(缺 tsc 构建产物)。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { TSC_OUT } from './lib/paths.mjs';
import {
  extractPhaseSentinels,
  phaseGateViolations,
  phaseStaticAssess,
} from './lib/phase-gate.mjs';
import { digestViolations, isSha256Hex, sha256Hex } from './lib/tgz-digest.mjs';

const BIN_PATH = 'package/dist/cli.js';
/** 启动器与旧引导版本固定使用的入口(包内相对路径) */
const FIXED_ENTRY = 'dist/cli.js';

function usage(msg) {
  if (msg) console.error(`check-release-tgz: ${msg}`);
  console.error(
    '用法: node scripts/check-release-tgz.mjs <file.tgz> --tag vX.Y.Z [--sha256 <hex>]',
  );
  process.exit(2);
}

const args = process.argv.slice(2);
let tgzPath;
let tag;
let expectedSha;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--tag') tag = args[++i];
  else if (args[i] === '--sha256') {
    if (expectedSha !== undefined) usage('--sha256 重复');
    expectedSha = args[++i];
    if (!isSha256Hex(expectedSha)) usage('--sha256 缺值或不是 64 位小写十六进制');
  } else if (tgzPath === undefined && !args[i].startsWith('-')) tgzPath = args[i];
  else usage(`未知参数 ${args[i]}`);
}
if (tgzPath === undefined || tag === undefined) usage('需要 <file.tgz> 与 --tag');
const m = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag);
if (m === null) usage(`tag 形态不对:${tag}`);
const version = m[1];

/** 直接读 tar header:返回 BIN_PATH 条目的原始 mode(八进制字段原值),找不到返回 undefined。只认 ustar 普通文件条目与 pax 路径覆盖。 */
function rawModeOf(tar, want) {
  let pos = 0;
  let paxPath;
  while (pos + 512 <= tar.length) {
    const h = tar.subarray(pos, pos + 512);
    if (h.every((b) => b === 0)) return undefined;
    const field = (o, n) => h.toString('latin1', o, o + n).replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(h[156]);
    pos += 512;
    if (type === 'x') {
      const body = tar.toString('utf8', pos, pos + size);
      const mm = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body);
      paxPath = mm?.[1];
    } else {
      const prefix = field(345, 155);
      const name = paxPath ?? (prefix === '' ? field(0, 100) : `${prefix}/${field(0, 100)}`);
      paxPath = undefined;
      if ((type === '0' || type === '\0') && name === want) {
        return parseInt(field(100, 8).trim() || '0', 8);
      }
    }
    pos += Math.ceil(size / 512) * 512;
  }
  return undefined;
}

const violations = [];
const bytes = readFileSync(tgzPath);
const actualSha = sha256Hex(bytes);

// 0. 摘要绑定(G6):检查对象必须就是登记摘要的那个文件。不符立即退出:不解压、不执行包内任何代码
if (expectedSha !== undefined) {
  const dv = digestViolations(expectedSha, bytes);
  if (dv.length > 0) {
    for (const v of dv) console.error(v);
    process.exit(1);
  }
}

// 1. 原始 mode
let tar;
try {
  tar = gunzipSync(bytes);
} catch {
  console.error('REL_TGZ_UNREADABLE: 不是合法的 gzip');
  process.exit(1);
}
const rawMode = rawModeOf(tar, BIN_PATH);
if (rawMode === undefined) violations.push(`REL_BIN_MISSING: tarball 里没有 ${BIN_PATH}`);
else if ((rawMode & 0o7777) !== 0o755) {
  violations.push(
    `REL_BIN_MODE: ${BIN_PATH} 的 tar header mode 是 0${(rawMode & 0o7777).toString(8)},必须恰为 0755(旧引导版本的安装器要求 0755)`,
  );
}

// 2. checkPackage / staticSmoke(安装器同一份实现,来自 tsc 构建期产物)
const outDir = path.join(process.cwd(), TSC_OUT, 'src/update');
if (!existsSync(path.join(outDir, 'install.js'))) {
  console.error('check-release-tgz: 缺 tsc 构建产物(先 pnpm run build)');
  process.exit(4);
}
const { binEntryOf, checkPackage, staticSmoke } = await import(
  pathToFileURL(path.join(outDir, 'install.js')).href
);
const { readTgz } = await import(pathToFileURL(path.join(outDir, 'tar.js')).href);
/** 同一检出的 tsc 构建产物里的相位事实(RSI_AUTO_PHASE_ORDER 长度与 RSI_AUTO_PHASE);取不到 = 空对象,由相位闸判 REL_PHASE_ORDER_UNKNOWN */
async function readBuildPhaseFacts() {
  try {
    const m = await import(
      pathToFileURL(path.join(process.cwd(), TSC_OUT, 'src/contracts/rsi.js')).href
    );
    return { phaseCount: m.RSI_AUTO_PHASE_ORDER.length, expectedPhase: m.RSI_AUTO_PHASE };
  } catch {
    return {};
  }
}
let listing;
try {
  listing = readTgz(bytes);
} catch (e) {
  violations.push(`REL_TAR: 安装器的 tar 读取器拒绝该包:${e?.code ?? e}`);
}
if (listing !== undefined) {
  const pkg = checkPackage(listing, version);
  if (!pkg.ok) violations.push(`REL_PACKAGE: checkPackage 拒绝:${pkg.detail}`);
  const smoke = staticSmoke(listing);
  if (!smoke.ok) violations.push(`REL_SMOKE: staticSmoke 拒绝:${smoke.detail}`);

  // 4. 相位闸(G5)的静态事实先于任何包内代码执行取定:哨兵取自待发布 tarball 本身,预期相位取自同一检出的 tsc 产物。
  //    (子进程与本脚本同一用户,不是文件系统隔离;所以可信输入在执行前读完,探针各用独立的新解包目录。)
  const sentinels = extractPhaseSentinels(listing.files);
  const phaseFacts = await readBuildPhaseFacts();
  const phaseStatic = phaseStaticAssess({ sentinels, ...phaseFacts });
  violations.push(...phaseStatic.violations);
  // 静态违规已足以拒绝:不解包、不启动任何包内探针(包内代码一行都不执行)
  if (violations.length > 0) {
    for (const v of violations) console.error(v);
    process.exit(1);
  }
  // 声明入口(安装器同一份 binEntryOf):取不到 = 拒(staticSmoke 已先拒过,此处只是不依赖它的 fail-closed)
  const binEntry = binEntryOf(listing);
  if (binEntry === undefined) {
    console.error('REL_SMOKE: 取不到包内 package.json 声明的 bin.agent-kit 入口');
    process.exit(1);
  }

  /** 把待发布内容解到一个新临时目录并以 `entry` 跑 `args`;每次探针独立目录,互不共享可写状态 */
  const probe = (entry, args) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kit-rel-'));
    try {
      for (const f of listing.files) {
        const abs = path.join(dir, 'pkg', ...f.path.split('/'));
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, f.bytes, { mode: f.mode });
      }
      mkdirSync(path.join(dir, 'home'));
      return spawnSync(process.execPath, [path.join(dir, 'pkg', ...entry.split('/')), ...args], {
        encoding: 'utf8',
        timeout: 30_000,
        cwd: dir,
        env: {
          PATH: path.dirname(process.execPath),
          HOME: path.join(dir, 'home'),
          KIT_TMP: dir,
          KIT_LAUNCHED: '1',
          KIT_AUTO_UPDATE: '0',
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // 3. 解包后真执行 `--version`:声明入口,以及(两者不同时)启动器仍在用的固定路径 dist/cli.js
  for (const entry of new Set([binEntry, FIXED_ENTRY])) {
    const r = probe(entry, ['--version']);
    if (r.status !== 0 || (r.stdout ?? '').trim() !== version) {
      violations.push(
        `REL_VERSION_RUN: node ${entry} --version 退出 ${r.status},输出 ${JSON.stringify((r.stdout ?? '').trim())},期望 ${version}`,
      );
    }
  }

  // 哨兵 ≥ 2 才读运行期(新目录里的同一份待发布内容)。声明入口与固定入口不同时两者都读、都要与哨兵一致
  // (启动器把用户命令交给固定入口,只核声明入口会让固定入口的相位分歧溜过)
  const readRuntime = (entry) => {
    const rs = probe(entry, ['rsi', 'auto', 'status', '--json']);
    if (rs.status !== 0) return { ok: false };
    try {
      const j = JSON.parse((rs.stdout ?? '').trim());
      // 真 CLI 的 status 文档形状是 `{ auto: { phase, … }, … }`(src/rsi/auto/read/status.ts),只认 auto.phase
      const auto = j !== null && typeof j === 'object' ? j.auto : undefined;
      return {
        ok: true,
        phase: auto !== null && typeof auto === 'object' ? auto.phase : undefined,
      };
    } catch {
      return { ok: false }; // 读不到(坏 JSON)
    }
  };
  if (phaseStatic.needsRuntime) {
    for (const entry of new Set([binEntry, FIXED_ENTRY])) {
      // 诊断带上入口路径:两个入口分歧(或只有一个出错)时能定位是哪一个
      violations.push(
        ...phaseGateViolations({ sentinels, ...phaseFacts, runtime: readRuntime(entry) }).map(
          (v) => `${v} [入口 ${entry}]`,
        ),
      );
    }
  }
}

if (violations.length > 0) {
  for (const v of violations) console.error(v);
  process.exit(1);
}
console.log(
  `check-release-tgz: ${path.basename(tgzPath)} 通过(bin 0755 / checkPackage / staticSmoke / --version = ${version} / 相位哨兵 / sha256=${actualSha})`,
);
