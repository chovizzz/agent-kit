/**
 * `kw eval-freeze`(CONTRACT §26 第 2 条):仓外题集 + 冻结说明 -> 真语料题集锁(`EVAL.lock.json`、`EVAL.lock.sha256`)。
 *
 * - 只服务 `corpus: real`;判分口径只有 2 版(说明里必须写 `scoring_version: 2`,缺 / 别的值一律拒);
 * - 语料取自估算闸的已验证副本(同 `kw eval --estimate`:只读 `KW_REAL_PIN_LOCK` 一个变量,不读端点与凭据,不发网络);
 * - 题集、对照脚本、说明都在仓外(工具仓库外、git 工作树外、语料根外)且只读:落盘之前的一切读取经只读端口;
 * - 已有锁不覆盖。先发布摘要文件、再发布锁:锁出现 = 完成;停在两步之间时,同样的输入重跑可续,不同的输入拒;
 * - 输出只有摘要、计数与门槛(供负责人在 `grant.eval` 里签字),不含题目、标准值与路径。
 */
import type { ValidatedConfig } from '../config/types.js';
import { assertAnswerModelMatchesLock } from '../eval/answer-model.js';
import { assertRealEvalUsable, buildFreezeV2, verifyFreeze } from '../eval/freeze.js';
import type { FreezeLock, Provenance, Thresholds } from '../eval/freeze.js';
import { publishOnce } from '../fs/publish-once.js';
import { fsPortOfReadOnly, readOnlyFsOf } from '../fs/read-only.js';
import { readSmallFile } from '../fs/util.js';
import { overlaps, PathGuard } from '../paths/guard.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { FsNotFoundError } from '../ports/fs.js';
import { assertRealEstimateGate } from '../realcorpus/estimate-gate.js';
import { EVAL_INPUT_MAX } from '../realcorpus/eval-lock.js';
import { readControlledOutsideRoot } from '../realcorpus/locations.js';
import { readLockPinOnly } from '../realcorpus/pins.js';
import { realScanner, scanLabeled } from '../realcorpus/scan.js';
import { decodeStrict, sha256Hex, utf8 } from '../util/hash.js';
import type { Command } from './args.js';
import { assertQuestionKeys } from './eval-freeze-keys.js';
import { evalFlagPath } from './eval-run.js';
import type { CliHost } from './host.js';
import { assertEstimateNamesDisjoint } from './real-estimate.js';

const LOCK_FILE = 'EVAL.lock.json';
const DIGEST_FILE = 'EVAL.lock.sha256';
const SPEC_KEYS = ['kw_eval_freeze_spec', 'scoring_version', 'provenance', 'thresholds', 'arms'];
const SPEC_OPTIONAL = ['conflict_attributes'];

const bad = (reason: string, extra: Record<string, string> = {}): KwError =>
  new KwError('E_EVAL_FREEZE', { reason, ...extra });
const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

export type EvalFreezeArgs = {
  readonly questions: string;
  readonly controlScript: string;
  readonly spec: string;
  readonly outDir: string;
};

/** 旗标校验(在读配置、读任何 env 之前):全部必带、绝对规范路径;`--config` 不回退环境变量。 */
export function evalFreezeArgsOf(
  c: Extract<Command, { cmd: 'eval-freeze' }>,
  config: string | undefined,
): EvalFreezeArgs {
  evalFlagPath('--config', config);
  return {
    questions: evalFlagPath('--questions', c.questions),
    controlScript: evalFlagPath('--control-script', c.controlScript),
    spec: evalFlagPath('--spec', c.spec),
    outDir: evalFlagPath('--out-dir', c.outDir),
  };
}

export type FreezeSpec = {
  readonly provenance: Provenance;
  readonly thresholds: Thresholds;
  readonly arms: FreezeLock['arms'];
  readonly conflictAttributes: ReadonlyMap<string, string>;
};

/** 冻结说明(仓外 JSON,键集严格)。门槛与两臂的取值范围由锁的构造与自检核,这里只核版本、键集与能安全传下去的形状。 */
export function parseFreezeSpec(bytes: Uint8Array): FreezeSpec {
  let j: unknown;
  try {
    j = JSON.parse(decodeStrict(bytes));
  } catch {
    throw bad('spec_not_json');
  }
  if (!isObj(j) || j['kw_eval_freeze_spec'] !== 1) throw bad('spec_shape');
  // MUTATION-ANCHOR: M-EVALFREEZE-SCORING-V2(接受别的口径 / 缺省补 2 -> 真题集按旧口径冻结,或说明没写也当写了)
  if (j['scoring_version'] !== 2) throw bad('scoring_version');
  const allowed = new Set([...SPEC_KEYS, ...SPEC_OPTIONAL]);
  const ks = Object.keys(j);
  if (ks.some((k) => !allowed.has(k)) || SPEC_KEYS.some((k) => !ks.includes(k)))
    throw bad('spec_shape');
  const { provenance, thresholds, arms, conflict_attributes: ca } = j;
  if (provenance !== 'draft' && provenance !== 'owner_confirmed_real') throw bad('provenance');
  if (!isObj(thresholds) || !isObj(arms) || typeof arms['model_id'] !== 'string')
    throw bad('spec_shape');
  const conflictAttributes = new Map<string, string>();
  if (ca !== undefined) {
    if (!isObj(ca)) throw bad('spec_shape');
    for (const [id, v] of Object.entries(ca)) {
      if (typeof v !== 'string') throw bad('spec_shape');
      conflictAttributes.set(id, v);
    }
  }
  return {
    provenance,
    thresholds: thresholds as unknown as Thresholds,
    arms: arms as unknown as FreezeLock['arms'],
    conflictAttributes,
  };
}

const fold = (p: string): string => p.normalize('NFC').toLowerCase();
const clash = (a: string, b: string): boolean => overlaps(a, b) || overlaps(fold(a), fold(b));

/** 输出目录:工具仓库与 git 工作树之外,且不与语料导出目录、数据目录、存储根重叠;返回解析后的真实路径。 */
async function outDirOf(guard: PathGuard, cfg: ValidatedConfig, outDir: string): Promise<string> {
  const real = await guard.checkOutput(outDir);
  const lockPath = cfg.egress.real_corpus?.lock.path ?? '/';
  const own = [
    lockPath.slice(0, Math.max(lockPath.lastIndexOf('/'), 1)),
    ...cfg.sources.map((s) => s.root),
    cfg.paths.data_dir,
    cfg.storage.local.root,
  ];
  for (const p of own)
    // MUTATION-ANCHOR: M-EVALFREEZE-OUT-LOCATION(不核重叠 -> 锁写进语料导出目录 / 数据目录)
    if (clash(outDir, p) || clash(real, await guard.resolveTarget(p)))
      throw new KwError('E_PATH_OVERLAP', { what: 'eval_freeze_out' });
  return real;
}

/** 已有的小文件;不存在 -> null;存在但不是能读的常规文件 -> 拒(不当作「没有」)。 */
async function existing(fs: FsPort, path: string): Promise<Uint8Array | null> {
  try {
    if ((await fs.lstat(path)).kind !== 'file') throw bad('out_exists');
  } catch (e) {
    if (e instanceof FsNotFoundError) return null;
    throw e;
  }
  const b = await readSmallFile(fs, path, EVAL_INPUT_MAX).catch(() => null);
  if (b === null) throw bad('out_exists');
  return b;
}

type Inputs = Record<'questions' | 'control_script' | 'spec', Uint8Array>;
async function readInputs(
  ro: FsPort,
  guard: PathGuard,
  root: string,
  a: EvalFreezeArgs,
): Promise<Inputs> {
  const files = [
    { role: 'questions', path: a.questions, maxBytes: EVAL_INPUT_MAX },
    { role: 'control_script', path: a.controlScript, maxBytes: EVAL_INPUT_MAX },
    { role: 'spec', path: a.spec, maxBytes: EVAL_INPUT_MAX },
  ];
  // MUTATION-ANCHOR: M-EVALFREEZE-INPUT-OUTSIDE-REPO(不核 -> 题集与答案放在公开仓库工作树里也照冻)
  for (const f of files) await guard.checkOutput(f.path);
  const got = await readControlledOutsideRoot(ro, root, files);
  const of = (role: string): Uint8Array => {
    const r = got.get(role);
    if (r === undefined || !r.ok)
      throw new KwError('E_REFUSED', {
        reason: 'eval_input_unreadable',
        flag: `--${role.replace('_', '-')}`,
      });
    return r.bytes;
  };
  return { questions: of('questions'), control_script: of('control_script'), spec: of('spec') };
}

/** 发布:摘要文件在前、锁在后;任一已存在且字节不同即拒,锁已存在恒拒(哪怕字节相同:冻结只发生一次)。 */
async function publishLock(
  host: Pick<CliHost, 'fs' | 'proc'>,
  dir: string,
  built: { lockBytes: Uint8Array; lockDigestFile: string },
): Promise<void> {
  const digest = utf8(built.lockDigestFile);
  if ((await publishOnce(host.fs, dir, DIGEST_FILE, digest, host.proc.newNonce())) === 'exists') {
    const old = await existing(host.fs, `${dir}/${DIGEST_FILE}`);
    // MUTATION-ANCHOR: M-EVALFREEZE-DIGEST-MATCH(不比 -> 半途留下的别的摘要与新锁配成一对)
    if (old === null || sha256Hex(old) !== sha256Hex(digest)) throw bad('lock_digest_exists');
  }
  // MUTATION-ANCHOR: M-EVALFREEZE-NO-CLOBBER(覆盖 / 已存在当成功 -> 已签字的题集锁被换掉)
  if (
    (await publishOnce(host.fs, dir, LOCK_FILE, built.lockBytes, host.proc.newNonce())) === 'exists'
  )
    throw bad('lock_exists');
}

export async function cmdEvalFreeze(
  host: CliHost,
  cfgIn: ValidatedConfig,
  configPath: string,
  a: EvalFreezeArgs,
  emit: (fields: Record<string, unknown>) => void,
): Promise<void> {
  if (cfgIn.project.corpus !== 'real')
    throw new KwError('E_REFUSED', { reason: 'eval_freeze_real_only' });
  assertEstimateNamesDisjoint(cfgIn);
  const lockPin = readLockPinOnly(host.env);
  // MUTATION-ANCHOR: M-EVALFREEZE-READ-ONLY(改用可写端口 -> 校验阶段可以改动输入)
  const ro = fsPortOfReadOnly(readOnlyFsOf(host.fs));
  const { uid, toolRepoRoot } = host;
  const pass = await assertRealEstimateGate({
    cfg: cfgIn,
    configPath,
    fs: ro,
    uid,
    toolRepoRoot,
    lockPin,
  });
  const { cfg, corpus } = pass;
  const guardOn = (fs: FsPort): PathGuard =>
    new PathGuard({ fs, uid, toolRepoRoot, allowInsideGit: false });
  const dir = await outDirOf(guardOn(ro), cfg, a.outDir);
  if ((await existing(ro, `${dir}/${LOCK_FILE}`)) !== null) throw bad('lock_exists');

  const input = await readInputs(ro, guardOn(ro), corpus.source.root, a);
  const spec = parseFreezeSpec(input.spec);
  assertAnswerModelMatchesLock(cfg, spec.arms.model_id);
  const text = new Map([...corpus.files].map(([p, b]) => [p, decodeStrict(b)] as const));
  const built = buildFreezeV2({
    questionsBytes: input.questions,
    corpus: text,
    controlScriptBytes: input.control_script,
    thresholds: spec.thresholds,
    arms: spec.arms,
    scoringVersion: 2,
    provenance: spec.provenance,
    corpusLockSha256: corpus.lockSha256,
  });
  // 自检:用运行前的同一套核对验一遍将要落盘的字节,之后只用它给出的题目与锁
  const frozen = verifyFreeze({
    lockBytes: built.lockBytes,
    lockDigestFile: built.lockDigestFile,
    questionsBytes: input.questions,
    corpus: text,
    controlScriptBytes: input.control_script,
    corpusLockSha256: corpus.lockSha256,
  });
  if (spec.provenance === 'owner_confirmed_real') assertRealEvalUsable(frozen);
  assertQuestionKeys(frozen.questions, cfg.project.entity_types, spec.conflictAttributes);
  // 真跑前的闸会扫题目文本;命中的题集冻了也用不了,在这里先拒
  scanLabeled(
    realScanner(pass.scan),
    // 命中时只给序号:题 id 也不输出
    frozen.questions.map((q, k) => ({ label: `questions[${k}]`, text: q.question })),
  );

  await guardOn(host.fs).createPrivateDir(dir);
  await publishLock(host, dir, built);
  const { lock } = frozen;
  emit({
    frozen: true,
    eval_lock_sha256: frozen.lock_sha256,
    questions_sha256: lock.questions_sha256,
    corpus_lock_sha256: corpus.lockSha256,
    control_script_sha256: lock.control_script_sha256,
    scoring_version: 2,
    provenance: spec.provenance,
    sample_size: lock.sample_size,
    kinds: { ...lock.kinds },
    thresholds: { ...lock.thresholds },
    answer_model: lock.arms.model_id,
  });
}
