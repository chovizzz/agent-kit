/**
 * G8(仅 eval,CONTRACT §19.2 / §19.4):题集锁 v2 的真调用前核对。
 * 顺序(拒绝优先):读四个输入(各读一次)→ `verifyFreeze`(锁摘要 → 形状 → 题集字节 → 答案 → 样本 → **语料清单精确相等** →
 * 对照脚本 → 口径;v2 另核 `corpus_lock_sha256` = 已验证的语料锁摘要)→ `assertRealEvalUsable`(来源标注 / 门槛无 `null` / 种类下限)→
 * **G8b**:`OwnerGrant.eval` 与**已验证**的题集锁比较 → 每道题的**问题文本**过同一扫描(标准答案与判分引用不扫、不外发)。
 * 题集的 owner 确认只认 grant 里命中的冻结版本,不认锁文件自带的字面量。
 */
import type { ValidatedConfig } from '../config/types.js';
import { assertRealEvalUsable, verifyFreeze } from '../eval/freeze.js';
import type { Frozen } from '../eval/freeze.js';
import { readSmallFile } from '../fs/util.js';
import { KwError } from '../ports/errors.js';
import type { FsPort } from '../ports/fs.js';
import { decodeStrict } from '../util/hash.js';
import { assertGrantEvalBound } from './bindings.js';
import type { OwnerGrant } from './records.js';
import { realScanner, scanLabeled } from './scan.js';

export type EvalPaths = {
  lock: string;
  lockDigest: string;
  questions: string;
  controlScript: string;
};

const MAX = 1024 * 1024;
const input = (part: string): KwError =>
  new KwError('E_REAL_CORPUS_GATE', { reason: 'eval_input', part });

async function readOnce(fs: FsPort, path: string, part: string): Promise<Uint8Array> {
  let b: Uint8Array | null;
  try {
    b = await readSmallFile(fs, path, MAX);
  } catch {
    throw input(`${part}_unreadable`);
  }
  if (b === null) throw input(`${part}_missing`);
  return b;
}

export async function verifyRealEval(i: {
  fs: FsPort;
  paths: EvalPaths;
  corpusFiles: ReadonlyMap<string, Uint8Array>;
  corpusLockSha256: string;
  grant: OwnerGrant;
  scan: ValidatedConfig['egress']['scan'];
}): Promise<Frozen> {
  const lockBytes = await readOnce(i.fs, i.paths.lock, 'lock');
  const digest = await readOnce(i.fs, i.paths.lockDigest, 'lock_digest');
  const questionsBytes = await readOnce(i.fs, i.paths.questions, 'questions');
  const controlScriptBytes = await readOnce(i.fs, i.paths.controlScript, 'control_script');
  const corpus = new Map<string, string>();
  try {
    for (const [p, b] of i.corpusFiles) corpus.set(p, decodeStrict(b));
  } catch {
    throw input('corpus_content');
  }
  let digestFile: string;
  try {
    digestFile = decodeStrict(digest);
  } catch {
    throw input('lock_digest_content');
  }
  const frozen = verifyFreeze({
    lockBytes,
    lockDigestFile: digestFile,
    questionsBytes,
    corpus,
    controlScriptBytes,
    corpusLockSha256: i.corpusLockSha256,
  });
  assertRealEvalUsable(frozen);
  // G8b:比较的是已验证的题集锁(上面任一步失败都不会走到这里)
  assertGrantEvalBound(i.grant, frozen.lock.questions_sha256, frozen.lock_sha256);
  // MUTATION-ANCHOR: M-RC-QUESTION-TEXT-SCAN(题集问题文本不扫 -> 带密钥形态的问题文本被外发)
  scanLabeled(
    realScanner(i.scan),
    frozen.questions.map((q) => ({ label: q.id, text: q.question })),
  );
  return frozen;
}
