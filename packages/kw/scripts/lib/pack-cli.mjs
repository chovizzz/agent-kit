// kw 打包门禁的命令外壳:解析参数、读输入、调纯判定、打印结论。IO 全部经注入的端口,便于测试。
// 用法:pack-check.mjs --tgz <路径> --sha256 <64 位小写十六进制>
// 退出码:0 通过(打印一行 PASS);1 拒绝(打印 FAIL 与问题清单,不打印 PASS);2 参数错。
import { PackGateError, checkPack, expectedSets, parseScanRules } from './pack-gate.mjs';
import { moduleSpecifiers } from './pack-imports.mjs';

/** 期望集合的来源目录(相对包目录;`git ls-files` 的参数)。 */
export const TRACKED_DIRS = Object.freeze(['src', 'worker', 'examples/synthetic', 'skill']);

/**
 * @param {readonly string[]} argv
 * @param {{
 *   pkgRoot: string;
 *   rulesPath: string;
 *   readFile: (path: string) => Uint8Array;
 *   lsFiles: (dirs: readonly string[]) => string[];
 *   out: (line: string) => void;
 *   err: (line: string) => void;
 * }} io
 * @returns {number}
 */
export function runPackCheck(argv, io) {
  /** @type {Record<string, string>} */
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if ((k !== '--tgz' && k !== '--sha256') || k in flags || v === undefined) {
      io.err('pack-check: usage: --tgz <path> --sha256 <hex>');
      return 2;
    }
    flags[k] = v;
  }
  const fail = (/** @type {string[]} */ problems) => {
    io.err('pack-check: FAIL');
    for (const p of problems.slice(0, 200)) io.err(`  ${p}`);
    if (problems.length > 200) io.err(`  … ${problems.length - 200} more`);
    return 1;
  };
  if (flags['--tgz'] === undefined || flags['--tgz'] === '') return fail(['tgz:missing']);
  // 摘要变量为空或未设置 = 拒(§21.1 第 4 条)
  const want = flags['--sha256'];
  if (want === undefined || want === '') return fail(['digest:missing']);
  let rules;
  try {
    rules = parseScanRules(Buffer.from(io.readFile(io.rulesPath)).toString('utf8'));
  } catch (e) {
    // 规则读不到或不合形状 = 拒,不当作零命中
    return fail([e instanceof PackGateError ? e.reason : 'rules:unreadable']);
  }
  let expected;
  try {
    const readText = (/** @type {string} */ rel) =>
      Buffer.from(io.readFile(`${io.pkgRoot}/${rel}`)).toString('utf8');
    expected = expectedSets({
      tracked: io.lsFiles(TRACKED_DIRS),
      buildConfig: JSON.parse(readText('tsconfig.build.json')),
      workerConfig: JSON.parse(readText('tsconfig.worker.json')),
      readSource: readText,
      parseImports: moduleSpecifiers,
    });
  } catch (e) {
    return fail([e instanceof PackGateError ? e.reason : 'expected:unreadable']);
  }
  let tgz;
  try {
    tgz = io.readFile(flags['--tgz']);
  } catch {
    return fail(['tgz:unreadable']);
  }
  const r = checkPack({ tgz, expectedSha256: want, expected, rules });
  if (!r.ok) return fail(r.problems);
  io.out(`pack-check: PASS sha256=${r.sha256} entries=${r.entries}`);
  return 0;
}
