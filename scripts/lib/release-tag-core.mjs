/**
 * 官方 tag 的核对与创建编排(docs/contracts.md W0-44 第 12 条)。**纯编排**:只依赖调用方注入的端口,
 * 本文件不碰文件系统、进程、环境,也不 import 任何具体端口实现(依赖倒置;真实端口在同目录的端口模块里,由 CLI 壳组装)。
 *
 * fail-closed:
 *  - 端口缺失 / 形状不对 = 拒;**没有验收取数口 = 恒拒**(TAG_ACCEPTANCE_UNWIRED),不得默认放行;
 *  - 每个「确认」都要求严格的 true / false / 'PASS' / 完整 40 位 sha,读不出(抛错、null、undefined)一律按拒绝处理;
 *  - 所有「核对类」拒绝(端口、形态、git 事实、验收记录、worktree 与闸)都发生在 createTag 之前,不会触达 createTag / pushTag / deleteLocalTag;
 *    创建之后的失败(创建 / 推送 / 回滚)是另一类,会触达这些端口并有自己的稳定码;
 *  - 验收记录先校验、先于建 worktree(便宜的拒绝先做),校验后只用快照,不重读对象;
 *  - 隔离 worktree 一律在返回前清理;清理失败阻断原本会成功的路径,已有主失败码时保留主码并附上清理诊断。
 * 永不抛异常:任何意外都折成 TAG_INTERNAL 拒绝。
 */

export const TAG_CODES = Object.freeze([
  'TAG_PORT_MISSING',
  'TAG_ACCEPTANCE_UNWIRED',
  'TAG_BAD_TAG',
  'TAG_BAD_SHA',
  'TAG_COMMIT_UNKNOWN',
  'TAG_NOT_ON_MAIN',
  'TAG_EXISTS',
  'TAG_ACCEPTANCE_MISSING',
  'TAG_WORKTREE_FAILED',
  'TAG_DIRTY_TREE',
  'TAG_SHA_MISMATCH',
  'TAG_BUILD_FAILED',
  'TAG_GATE_RED',
  'TAG_CLEANUP_FAILED',
  'TAG_CREATE_FAILED',
  'TAG_PUSH_FAILED',
  'TAG_ROLLBACK_FAILED',
  'TAG_INTERNAL',
  'TAG_URL_REWRITE',
  'TAG_BAD_OPTION',
]);

const TAG_RE = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const SHA_RE = /^[0-9a-f]{40}$/;

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isFn = (x) => typeof x === 'function';
const msgOf = (e) => {
  try {
    return String(e?.message ?? e).split('\n')[0];
  } catch {
    return '(无法格式化的错误)';
  }
};

/** 不抛的 await:返回 {ok, v} 或 {ok:false, e} */
async function attempt(fn) {
  try {
    return { ok: true, v: await fn() };
  } catch (e) {
    return { ok: false, e };
  }
}

/** 端口抛的错若带稳定码 TAG_URL_REWRITE(远端 URL 重写配置 / 读不出配置),原样报这个码 */
const isRewrite = (att) => !att.ok && isObj(att.e) && att.e.code === 'TAG_URL_REWRITE';

function result(code, message, extra = {}) {
  return {
    ok: false,
    code,
    message: `${code}: ${message}`,
    tagged: false,
    pushed: false,
    warnings: [],
    ...extra,
  };
}

/** 端口形状检查:返回拒绝结果或 undefined。先查 acceptance(无口即拒,优先于其它端口缺失) */
function portProblem(ports) {
  if (!isObj(ports)) return result('TAG_PORT_MISSING', 'ports 缺失或不是对象');
  const acc = ports.acceptance;
  if (!isObj(acc) || !isFn(acc.fetchAcceptance)) {
    return result(
      'TAG_ACCEPTANCE_UNWIRED',
      '没有注入验收记录取数口(fetchAcceptance):官方 tag 恒拒,不默认放行',
    );
  }
  const need = {
    git: [
      'resolveCommit',
      'isAncestorOfMain',
      'tagExists',
      'createTag',
      'pushTag',
      'deleteLocalTag',
    ],
    worktree: ['add', 'remove'],
    gate: ['run'],
  };
  for (const [group, methods] of Object.entries(need)) {
    const p = ports[group];
    if (!isObj(p)) return result('TAG_PORT_MISSING', `端口 ${group} 缺失`);
    for (const m of methods) {
      if (!isFn(p[m])) return result('TAG_PORT_MISSING', `端口 ${group}.${m} 缺失`);
    }
  }
  return undefined;
}

/** 验收记录严格校验;返回 undefined(通过)或失败原因字符串。字段只读一次(快照) */
function acceptanceProblem(rec, sha) {
  if (!isObj(rec)) return '记录缺失或不是对象';
  const { sha: rsha, result: res, scope, job } = rec;
  if (typeof rsha !== 'string' || !SHA_RE.test(rsha))
    return '记录的 sha 不是完整 40 位小写十六进制';
  if (rsha !== sha) return '记录的 sha 不是待打 sha';
  if (res !== 'PASS') return '记录结果不是 PASS';
  if (scope !== 'full') return '记录不是全量作业';
  if (typeof job !== 'string' || job.trim() === '') return '记录缺作业标识';
  return undefined;
}

/** gate 返回值判定:返回拒绝结果或 undefined */
function gateProblem(run, sha) {
  if (!run.ok) return result('TAG_GATE_RED', `闸运行器出错:${msgOf(run.e)}`);
  const r = run.v;
  if (!isObj(r)) return result('TAG_GATE_RED', '闸运行器返回值不是对象');
  const { stage, headSha, detail } = r;
  const why = typeof detail === 'string' && detail !== '' ? `(${detail})` : '';
  switch (stage) {
    case 'passed':
      if (headSha !== sha) {
        return result('TAG_SHA_MISMATCH', `worktree 检出 ${String(headSha)} ≠ 待打 ${sha}`);
      }
      return undefined;
    case 'dirty':
      return result('TAG_DIRTY_TREE', `worktree 不干净${why}`);
    case 'sha_mismatch':
      return result('TAG_SHA_MISMATCH', `worktree 检出与待打 sha 不符${why}`);
    case 'build_failed':
      return result('TAG_BUILD_FAILED', `构建失败${why}`);
    default:
      return result('TAG_GATE_RED', `闸未通过(stage=${String(stage)})${why}`);
  }
}

async function run(input, warnings) {
  const { tag, sha, ports } = input;
  const pp = portProblem(ports);
  if (pp !== undefined) return pp;
  // dryRun:省略(undefined)= 默认(真打);只认严格的 true / false,其它显式值(字符串 / 数字 / null)= 接线错误,拒绝且零副作用
  const dryRunIn = input.dryRun; // 只读一次,校验与判定用同一个快照(getter / 代理不能前后给不同的值)
  if (dryRunIn !== undefined && typeof dryRunIn !== 'boolean') {
    return result('TAG_BAD_OPTION', 'dryRun 只能是布尔值(省略则默认不是 dry-run)');
  }
  const dryRun = dryRunIn === true;
  if (typeof tag !== 'string' || !TAG_RE.test(tag)) {
    return result('TAG_BAD_TAG', 'tag 必须形如 vX.Y.Z[-预发布]');
  }
  if (typeof sha !== 'string' || !SHA_RE.test(sha)) {
    return result('TAG_BAD_SHA', 'sha 必须是完整 40 位小写十六进制');
  }
  const { git, worktree, gate, acceptance } = ports;

  // 1. git 事实
  const rc = await attempt(() => git.resolveCommit(sha));
  if (!rc.ok || rc.v !== sha) {
    return result('TAG_COMMIT_UNKNOWN', `本仓库里找不到提交 ${sha}(或它不是提交本身)`);
  }
  const anc = await attempt(() => git.isAncestorOfMain(sha));
  if (isRewrite(anc))
    return result('TAG_URL_REWRITE', msgOf(anc.e).replace(/^TAG_URL_REWRITE: /, ''));
  if (!anc.ok || anc.v !== true) {
    return result(
      'TAG_NOT_ON_MAIN',
      `${sha} 不是(本次 fetch 的)origin/main 的祖先${anc.ok ? '' : `:${msgOf(anc.e)}`}`,
    );
  }
  const ex = await attempt(() => git.tagExists(tag));
  if (isRewrite(ex))
    return result('TAG_URL_REWRITE', msgOf(ex.e).replace(/^TAG_URL_REWRITE: /, ''));
  if (!ex.ok || ex.v !== false) {
    return result(
      'TAG_EXISTS',
      `${tag} 已存在,或无法确认它不存在${ex.ok ? '' : `:${msgOf(ex.e)}`}`,
    );
  }

  // 2. 验收记录(先于构建)
  const rec = await attempt(() => acceptance.fetchAcceptance(sha));
  if (!rec.ok) return result('TAG_ACCEPTANCE_MISSING', `取验收记录失败:${msgOf(rec.e)}`);
  const ap = acceptanceProblem(rec.v, sha);
  if (ap !== undefined) return result('TAG_ACCEPTANCE_MISSING', ap);

  // 3. 隔离 worktree 内的闸;无论结果如何都清理
  const added = await attempt(() => worktree.add(sha));
  if (!added.ok || typeof added.v !== 'string' || added.v === '') {
    return result(
      'TAG_WORKTREE_FAILED',
      `建隔离 worktree 失败${added.ok ? '(返回的目录不合法)' : `:${msgOf(added.e)}`}`,
    );
  }
  const dir = added.v;
  let problem;
  try {
    const ran = await attempt(() => gate.run({ dir, tag, sha }));
    problem = gateProblem(ran, sha);
  } catch (e) {
    // 闸返回值读取本身抛错(getter 等):也归为闸失败,且不能让异常绕过下面 finally 里的清理诊断合并
    problem = result('TAG_GATE_RED', `闸运行器返回值读取失败:${msgOf(e)}`);
  } finally {
    const rm = await attempt(() => worktree.remove(dir));
    if (!rm.ok) {
      const note = `TAG_CLEANUP_FAILED: 隔离 worktree 清理失败(${dir}):${msgOf(rm.e)}`;
      if (problem === undefined) {
        problem = result('TAG_CLEANUP_FAILED', note.slice('TAG_CLEANUP_FAILED: '.length));
      } else {
        problem = { ...problem, message: `${problem.message}; ${note}` };
      }
    }
  }
  if (problem !== undefined) return { ...problem, warnings };
  if (dryRun) return { ok: true, tagged: false, pushed: false, warnings };

  // 4. 创建并推送 tag(此前任何拒绝都不会走到这里)
  const created = await attempt(() => git.createTag(tag, sha));
  if (!created.ok || typeof created.v !== 'string' || created.v === '') {
    return result(
      'TAG_CREATE_FAILED',
      `创建 ${tag} 失败${created.ok ? '(没有返回对象 id)' : `:${msgOf(created.e)}`};请核对本地 tag 是否残留`,
    );
  }
  const objectId = created.v;
  const pushed = await attempt(() => git.pushTag(tag, objectId));
  if (pushed.ok) return { ok: true, tagged: true, pushed: true, warnings };

  const back = await attempt(() => git.deleteLocalTag(tag, objectId));
  if (back.ok && isRewrite(pushed)) {
    // 端口在启动 git push 之前就拒了(推送前复查发现 URL 重写):没发起推送,远端未被触及;本地已回滚
    return result(
      'TAG_URL_REWRITE',
      `推送前发现 URL 重写配置,未发起推送;本地 tag 已回滚:${msgOf(pushed.e)}`,
    );
  }
  if (back.ok) {
    return result(
      'TAG_PUSH_FAILED',
      `推送 ${tag} 报错(${msgOf(pushed.e)});本地 tag 已回滚,远端结果未知(报错不等于远端没收到):先用 ls-remote 核对再处理,不自动重试`,
    );
  }
  return result(
    'TAG_ROLLBACK_FAILED',
    `推送 ${tag} 报错(${msgOf(pushed.e)})且本地回滚失败(${msgOf(back.e)}):本地残留 ${tag},远端结果未知,需人工处理`,
    { tagged: true },
  );
}

/** 编排入口。永不抛 */
export async function releaseTag(input) {
  const warnings = [];
  try {
    return await run(isObj(input) ? input : {}, warnings);
  } catch (e) {
    return result('TAG_INTERNAL', `意外错误:${msgOf(e)}`, { warnings });
  }
}
