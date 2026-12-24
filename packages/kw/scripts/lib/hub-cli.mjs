// 上架材料的命令外壳:解析参数、读输入、生成或核对、打印结论。IO 全部经注入的端口,便于测试。
// 用法:hub-material.mjs --tgz <路径> --version <版本> --out <目录> [--check]
// 退出码:0 通过;1 拒绝(不打印 PASS);2 参数错。生成前先在内存里核对,不通过就一个字节都不写。
import { buildMaterial, checkMaterial, materialDir, publishedProblems } from './hub-material.mjs';
import { PackGateError, parseScanRules } from './pack-gate.mjs';

/**
 * @param {readonly string[]} argv
 * @param {{
 *   rulesPath: string;
 *   readFile: (path: string) => Uint8Array;
 *   listDir: (path: string) => { name: string; isFile: boolean }[] | null;
 *   makeDir: (path: string) => void;
 *   writeNewFile: (path: string, bytes: Uint8Array) => void;
 *   registry: Parameters<typeof checkMaterial>[0]['registry'];
 *   out: (line: string) => void;
 *   err: (line: string) => void;
 * }} io
 * @returns {number}
 */
export function runHubMaterial(argv, io) {
  /** @type {Map<string, string>} */
  const flags = new Map();
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--check' && !check) {
      check = true;
      continue;
    }
    const v = argv[++i];
    if (!['--tgz', '--version', '--out'].includes(k) || flags.has(k) || !v) return usage(io);
    flags.set(k, v);
  }
  const tgzPath = flags.get('--tgz');
  const version = flags.get('--version');
  const out = flags.get('--out');
  if (tgzPath === undefined || version === undefined || out === undefined) return usage(io);

  const fail = (/** @type {string[]} */ problems) => {
    io.err('hub-material: FAIL');
    for (const p of problems) io.err(`  ${p}`);
    return 1;
  };
  try {
    const rules = parseScanRules(Buffer.from(io.readFile(io.rulesPath)).toString('utf8'));
    const tgz = io.readFile(tgzPath);
    const dir = `${out}/${materialDir(version)}`;
    const judge = (/** @type {Map<string, Uint8Array>} */ files) =>
      checkMaterial({ files, tgz, version, registry: io.registry, rules });
    if (!check) {
      if (io.listDir(dir) !== null) return fail(['out:exists']);
      // 先核「已发布且字节一致」,通过了才解包生成
      const unverified = publishedProblems(tgz, version, io.registry);
      if (unverified.length > 0) return fail(unverified);
      const commit = io.registry.tagCommit(version);
      if (commit === null) return fail(['version:tag_missing']);
      const built = buildMaterial({ tgz, version, commit });
      const before = judge(built);
      if (!before.ok) return fail(before.problems);
      io.makeDir(dir);
      for (const [name, bytes] of built) io.writeNewFile(`${dir}/${name}`, bytes);
    }
    const listed = io.listDir(dir);
    if (listed === null) return fail(['out:missing']);
    const odd = listed.filter((e) => !e.isFile).map((e) => `files:not_regular:${e.name}`);
    if (odd.length > 0) return fail(odd);
    const r = judge(new Map(listed.map((e) => [e.name, io.readFile(`${dir}/${e.name}`)])));
    if (!r.ok) return fail(r.problems);
    io.out(`hub-material: PASS dir=${dir} files=${listed.length}`);
    return 0;
  } catch (e) {
    return fail([e instanceof PackGateError ? e.reason : 'io:error']);
  }
}

/** @param {{ err: (line: string) => void }} io */
function usage(io) {
  io.err('hub-material: usage: --tgz <path> --version <v> --out <dir> [--check]');
  return 2;
}
