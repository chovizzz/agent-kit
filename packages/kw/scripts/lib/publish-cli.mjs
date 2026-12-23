// kw 发布前置的命令外壳:解析参数、经注入的端口读输入、调纯判定、打印结论。
// 用法:
//   check-kw-publish.mjs preflight --tag <kw-v…> --commit <40 位提交号>
//   check-kw-publish.mjs tgz --tgz <路径> --sha256 <64 位小写十六进制> --tag <kw-v…>
// 退出码:0 通过(打印一行 PASS);1 拒绝(打印 FAIL 与问题清单,不打印 PASS);2 参数错。
import { MAIN_REF, kwTagVersion, preflightProblems, tgzProblems } from './publish-gate.mjs';

const USAGE = [
  'check-kw-publish: usage:',
  '  preflight --tag <kw-vX.Y.Z[-rc.N]> --commit <sha>',
  '  tgz --tgz <path> --sha256 <hex> --tag <kw-vX.Y.Z[-rc.N]>',
];
/** 各子命令恰好接受、且必须给出的参数。 */
const FLAGS = Object.freeze({
  preflight: ['--commit', '--tag'],
  tgz: ['--sha256', '--tag', '--tgz'],
});

/**
 * @param {readonly string[]} argv
 * @param {{
 *   pkgRoot: string;
 *   readFile: (path: string) => Uint8Array;
 *   gitHead: () => string;
 *   isAncestor: (commit: string, ref: string) => boolean;
 *   out: (line: string) => void;
 *   err: (line: string) => void;
 * }} io
 * @returns {number}
 */
export function runCheckKwPublish(argv, io) {
  const usage = () => {
    for (const l of USAGE) io.err(l);
    return 2;
  };
  const cmd = argv[0];
  if (cmd !== 'preflight' && cmd !== 'tgz') return usage();
  /** @type {Record<string, string>} */
  const flags = {};
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i];
    const v = rest[i + 1];
    if (!FLAGS[cmd].includes(k) || k in flags || v === undefined) return usage();
    flags[k] = v;
  }
  if (Object.keys(flags).length !== FLAGS[cmd].length) return usage();
  const fail = (/** @type {string[]} */ problems) => {
    io.err(`check-kw-publish: ${cmd} FAIL`);
    for (const p of problems) io.err(`  ${p}`);
    return 1;
  };
  const text = (/** @type {string} */ p) => {
    try {
      return Buffer.from(io.readFile(p)).toString('utf8');
    } catch {
      return null;
    }
  };

  if (cmd === 'preflight') {
    const commit = flags['--commit'];
    /** @type {string | 'error'} */
    let head;
    try {
      head = io.gitHead().trim();
    } catch {
      head = 'error';
    }
    /** @type {boolean | 'error'} */
    let onMain;
    try {
      onMain = /^[0-9a-f]{40}$/.test(commit) ? io.isAncestor(commit, MAIN_REF) : false;
    } catch {
      onMain = 'error';
    }
    const problems = preflightProblems({
      tag: flags['--tag'],
      commit,
      head,
      onMain,
      packageJsonText: text(`${io.pkgRoot}/package.json`),
      versionsSource: text(`${io.pkgRoot}/src/util/versions.ts`),
    });
    if (problems.length > 0) return fail(problems);
    io.out(
      `check-kw-publish: preflight PASS tag=${flags['--tag']} version=${kwTagVersion(flags['--tag'])} commit=${commit}`,
    );
    return 0;
  }

  if (flags['--tgz'] === '') return fail(['tgz:missing']);
  let tgz;
  try {
    tgz = io.readFile(flags['--tgz']);
  } catch {
    return fail(['tgz:unreadable']);
  }
  const r = tgzProblems({ tag: flags['--tag'], tgz, expectedSha256: flags['--sha256'] });
  if (r.problems.length > 0) return fail(r.problems);
  io.out(
    `check-kw-publish: tgz PASS name=@chovizzz/kw version=${kwTagVersion(flags['--tag'])} sha256=${r.sha256}`,
  );
  return 0;
}
