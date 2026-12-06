/**
 * JV-1(docs/contracts.md W0-37):读 Claude Code 写在本机的会话文件 `~/.claude/projects/<编码路径>/<session-id>.jsonl`,只取**宿主自己写的**
 * assistant 消息里的 `message.model`(顶层 `type === "assistant"` 的行,经 `JSON.parse` 结构化取字段;**绝不对原始行做子串 / 正则取值**——
 * agent 输出的文本里写 `"model":"gpt-5"` 只会出现在 `content` 里,不会变成模型证据)。
 *
 * 强度如实:同一用户(同 UID)的进程能改这些文件,所以这比 kit 亲自调用模型弱一档;本模块只保证「读得安全、读不出就不放行」。
 * 边界(全部 fail-closed,原因见 `HostReadFailure`):
 *  - 会话 id 先过严格 UUID 校验才进路径;会话根 `~/.claude/projects` 逐段 lstat(符号链接 / 非目录 → `root_unsafe`);
 *  - 会话文件**不靠重新编码 cwd 定位**(编码有损):在会话根下的每个真目录里找 `<uuid>.jsonl`,恰好一个命中才算(0 → `not_found`,≥2 → `ambiguous_session`);
 *    符号链接的项目目录不跟随;同名文件是符号链接 / 非普通文件 → `file_unsafe`;
 *  - 读取走 `readLinesSafe`(`O_NOFOLLOW` + 句柄 fstat + 单行上限),另设单文件 / 总字节 / 子代理文件数上限;
 *  - 子代理转录 `<uuid>/subagents/*.jsonl` 一并取样(无法分辨是主会话还是子代理跑的 ingest,所以窗口内出现过的全部模型都要能推出同一厂商,由调用方判);
 *  - 会话绑定(`anchor`,必填):环境变量给的会话 id 只是线索,被读会话在锚点窗口内必须有宿主写的 `user` 行 tool_result 含提案的 digest id / run id,否则 `anchor_not_found`;
 *    只认 tool_result 文本(assistant 文本与 tool_use 输入是模型写的,不算),命中行自己的 `sessionId` 须等于被读会话;
 *  - 窗口内零条 assistant → `no_assistant_in_window`(空集不是「单一模型」);窗口内行的 `sessionId` 与请求不一致 → `session_mismatch`;
 *  - 宿主给 API 报错行写的 `<synthetic>` 占位不是任何模型的输出,不计入;
 *  - 坏行(非 JSON / 超长 / 缺时间戳)→ `bad_line`;**只有最后一行**允许是未写完的半行(活文件),其后没有别的行才忽略。
 */
import * as path from 'node:path';
import { evaluateAgentRoot, agentRootPath } from '../rsi/l0/roots.js';
import {
  TOO_LONG_LINE,
  UnsafeSessionFileError,
  endsWithNewline,
  type Stats,
  lstat,
  readDir,
  readLinesSafe,
} from '../io/read-fs.js';
import { HOST_SESSION_ID_RE } from '../contracts/vendor.js';
import {
  dashedSessionId,
  type HostAnchor,
  type HostDiscoverResult,
  type HostModelsResult,
  type HostReadFailure,
  type HostWindow,
} from './types.js';

export interface ClaudeSessionLimits {
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxLineBytes: number;
  readonly maxSubagentFiles: number;
  readonly maxProjectDirs: number;
  readonly maxDistinctModels: number;
  /** 回填定位(discover)扫描的总字节上限 */
  readonly maxDiscoverBytes: number;
}

/** 取值依据:本机一个跨两天的会话文件 14.7 MB、最长行 94 KB;上限取一个数量级的余量 */
export const DEFAULT_CLAUDE_SESSION_LIMITS: ClaudeSessionLimits = Object.freeze({
  maxFileBytes: 256 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxLineBytes: 16 * 1024 * 1024,
  maxSubagentFiles: 64,
  maxProjectDirs: 4096,
  maxDistinctModels: 32,
  maxDiscoverBytes: 4 * 1024 * 1024 * 1024,
});

const ASSISTANT_PLACEHOLDER_MODEL = '<synthetic>';

class Fail extends Error {
  constructor(readonly why: HostReadFailure) {
    super(why);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

async function lstatOrNull(p: string): Promise<Stats | null> {
  try {
    return await lstat(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new Fail('io_error');
  }
}

async function projectDirs(home: string, limits: ClaudeSessionLimits): Promise<string[]> {
  const st = await evaluateAgentRoot(home, 'claude', false);
  if (st.status === 'absent') throw new Fail('not_found');
  if (st.status !== 'ok') throw new Fail('root_unsafe');
  const root = agentRootPath(home, 'claude');
  let entries;
  try {
    entries = await readDir(root);
  } catch {
    throw new Fail('io_error');
  }
  const dirs = entries.filter((e) => e.isDirectory && !e.isSymbolicLink);
  if (dirs.length > limits.maxProjectDirs) throw new Fail('too_large');
  return dirs.map((e) => path.join(root, e.name));
}

interface Transcripts {
  readonly files: string[];
  readonly totalBytes: number;
}

/** 一个会话的全部转录:主文件 + `<uuid>/subagents/*.jsonl`。每个文件都是 lstat 过的普通文件(不是链接) */
async function transcriptsOf(
  projectDir: string,
  uuid: string,
  limits: ClaudeSessionLimits,
): Promise<Transcripts> {
  const main = path.join(projectDir, `${uuid}.jsonl`);
  const ms = await lstatOrNull(main);
  if (ms === null) throw new Fail('not_found');
  if (ms.isSymbolicLink() || !ms.isFile()) throw new Fail('file_unsafe');
  if (ms.size > limits.maxFileBytes) throw new Fail('too_large');
  const files = [main];
  let total = ms.size;
  const uuidDir = await lstatOrNull(path.join(projectDir, uuid));
  if (uuidDir !== null && (uuidDir.isSymbolicLink() || !uuidDir.isDirectory())) {
    throw new Fail('file_unsafe');
  }
  const subDir = path.join(projectDir, uuid, 'subagents');
  const ds = await lstatOrNull(subDir);
  if (ds !== null) {
    if (ds.isSymbolicLink() || !ds.isDirectory()) throw new Fail('file_unsafe');
    let entries;
    try {
      entries = await readDir(subDir);
    } catch {
      throw new Fail('io_error');
    }
    for (const e of entries) {
      if (!e.name.endsWith('.jsonl')) continue;
      if (e.isSymbolicLink || !e.isFile) throw new Fail('file_unsafe');
      if (files.length >= limits.maxSubagentFiles + 1) throw new Fail('too_many_files');
      const fp = path.join(subDir, e.name);
      const fs_ = await lstatOrNull(fp);
      if (fs_ === null || !fs_.isFile() || fs_.isSymbolicLink()) throw new Fail('file_unsafe');
      if (fs_.size > limits.maxFileBytes) throw new Fail('too_large');
      total += fs_.size;
      files.push(fp);
    }
  }
  if (total > limits.maxTotalBytes) throw new Fail('too_large');
  return { files, totalBytes: total };
}

/** 逐行读一个转录;读取层的失败统一映射成 `HostReadFailure` */
async function eachLine(
  file: string,
  limits: ClaudeSessionLimits,
  onLine: (line: string) => void,
): Promise<void> {
  try {
    let fileBytes = 0;
    for await (const line of readLinesSafe(file, limits.maxLineBytes)) {
      if (line === TOO_LONG_LINE) throw new Fail('bad_line');
      // 读前的 lstat.size 只是预检;活文件在读的过程中可能继续增长,这里按实际读到的字节再封顶
      fileBytes += Buffer.byteLength(line, 'utf8') + 1;
      if (fileBytes > limits.maxFileBytes) throw new Fail('too_large');
      onLine(line);
    }
  } catch (e) {
    if (e instanceof Fail) throw e;
    if (e instanceof UnsafeSessionFileError) throw new Fail('file_unsafe');
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Fail('not_found');
    throw new Fail('io_error');
  }
}

/** 文件末尾是否换行终止;读失败 → `io_error`(只有没写完的最后一行才是活文件的半行) */
async function endsWithNewlineOrFail(file: string): Promise<boolean> {
  try {
    return await endsWithNewline(file);
  } catch {
    throw new Fail('io_error');
  }
}

/** 解析一行;空白行 → undefined(跳过)。非 JSON 抛 `SyntaxError` 由调用方处理(半行容忍) */
function parseLine(line: string): Record<string, unknown> | undefined {
  if (line.trim() === '') return undefined;
  const v: unknown = JSON.parse(line);
  if (!isObj(v)) throw new SyntaxError('not an object');
  return v;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** tool_result 的文本片段(宿主写的工具结果;`content` 是字符串或 `{type:'text', text}` 数组) */
function toolResultTexts(content: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(content)) return out;
  for (const item of content) {
    if (!isObj(item) || item['type'] !== 'tool_result') continue;
    const c = item['content'];
    if (typeof c === 'string') out.push(c);
    else if (Array.isArray(c)) {
      for (const x of c) {
        if (isObj(x) && x['type'] === 'text' && typeof x['text'] === 'string') out.push(x['text']);
      }
    }
  }
  return out;
}

const ANCHOR_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * 工具结果文本里是否含该 id(整 token:前后不得再接 id 字符,`run=run-1` 不是 `run=run-12` 的命中)。
 * `digest_id`:裸 token(`rsi digest` 的 JSON 输出经 cat / jq / Read 后形态各异)。`run_id`:`run=<id>` 或 `"run_id":"<id>"`(kit ingest 的两种输出形态)。
 * id 形状不对 → undefined(调用方一律按「找不到」处理)。只用来判断**宿主写的 tool_result 文本**,不对原始行做匹配。
 */
function textMatcher(kind: HostAnchor['kind'], id: string): ((t: string) => boolean) | undefined {
  if (!ANCHOR_ID_RE.test(id)) return undefined;
  const tail = '(?![A-Za-z0-9._-])';
  if (kind === 'digest_id') {
    const re = new RegExp(`(?<![A-Za-z0-9._-])${escapeRe(id)}${tail}`);
    return (t) => re.test(t);
  }
  // run id 后面不能再接 id 字符
  const plainRe = new RegExp(`(?<![A-Za-z0-9._-])run=${escapeRe(id)}${tail}`);
  const jsonRe = new RegExp(`"run_id"\\s*:\\s*"${escapeRe(id)}"`);
  return (t) => plainRe.test(t) || jsonRe.test(t);
}

/**
 * 读会话 `sessionId`(32 位十六进制)在窗口内的 assistant 模型集合。见文件头的边界清单。
 * `home` = 真实 HOME(调用方给,不在这里读环境变量)。
 */
export async function readClaudeSessionModels(args: {
  home: string;
  sessionId: string;
  window: HostWindow;
  /** 会话绑定(必填):窗口内须有宿主写的工具结果行含 anchor.id,否则 `anchor_not_found` */
  anchor: HostAnchor;
  limits?: Partial<ClaudeSessionLimits>;
}): Promise<HostModelsResult> {
  const limits = { ...DEFAULT_CLAUDE_SESSION_LIMITS, ...args.limits };
  try {
    if (!HOST_SESSION_ID_RE.test(args.sessionId)) throw new Fail('session_id_invalid');
    const { fromMs, toMs } = args.window;
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
      throw new Fail('no_assistant_in_window');
    }
    const uuid = dashedSessionId(args.sessionId);
    const hasAnchor = textMatcher(args.anchor.kind, args.anchor.id);
    const aw = args.anchor.window;
    if (hasAnchor === undefined || !Number.isFinite(aw.fromMs) || !Number.isFinite(aw.toMs)) {
      throw new Fail('anchor_not_found');
    }
    // 在每个真项目目录里找 <uuid>.jsonl:恰好一个命中
    let hit: string | undefined;
    for (const dir of await projectDirs(args.home, limits)) {
      const st = await lstatOrNull(path.join(dir, `${uuid}.jsonl`));
      if (st === null) continue;
      if (hit !== undefined) throw new Fail('ambiguous_session');
      hit = dir;
    }
    if (hit === undefined) throw new Fail('not_found');
    const tr = await transcriptsOf(hit, uuid, limits);
    const models = new Set<string>();
    let lines = 0;
    let bytes = 0;
    let anchored = false;
    for (const file of tr.files) {
      let badPending = false;
      await eachLine(file, limits, (line) => {
        bytes += Buffer.byteLength(line, 'utf8') + 1;
        if (bytes > limits.maxTotalBytes) throw new Fail('too_large');
        // 上一行是坏行而后面还有行 → 不是活文件的半行,而是真坏了
        if (badPending) throw new Fail('bad_line');
        let obj: Record<string, unknown> | undefined;
        try {
          obj = parseLine(line);
        } catch {
          badPending = true;
          return;
        }
        // 会话绑定:只认宿主写的 `user` 行里的 tool_result(assistant 自己写的文本 / tool_use 输入、attachment、api-request-blob 都不算),
        // 时间戳在锚点窗口内,且命中行自己声明的会话就是被读的会话
        if (obj !== undefined && obj['type'] === 'user' && !anchored) {
          const ats = typeof obj['timestamp'] === 'string' ? Date.parse(obj['timestamp']) : NaN;
          const content = isObj(obj['message']) ? obj['message']['content'] : undefined;
          if (
            ats >= aw.fromMs &&
            ats <= aw.toMs &&
            obj['sessionId'] === uuid &&
            toolResultTexts(content).some(hasAnchor)
          ) {
            anchored = true;
          }
        }
        if (obj === undefined || obj['type'] !== 'assistant') return;
        const ts = typeof obj['timestamp'] === 'string' ? Date.parse(obj['timestamp']) : NaN;
        if (Number.isNaN(ts)) throw new Fail('bad_line');
        if (ts < fromMs || ts > toMs) return;
        if (obj['sessionId'] !== uuid) throw new Fail('session_mismatch');
        const msg = obj['message'];
        const model = isObj(msg) ? msg['model'] : undefined;
        if (typeof model !== 'string' || model === '') throw new Fail('bad_line');
        if (model === ASSISTANT_PLACEHOLDER_MODEL) return;
        models.add(model);
        if (models.size > limits.maxDistinctModels) throw new Fail('too_many_models');
        lines++;
      });
      if (badPending && (await endsWithNewlineOrFail(file))) throw new Fail('bad_line');
    }
    if (lines === 0) throw new Fail('no_assistant_in_window');
    if (!anchored) throw new Fail('anchor_not_found');
    return { ok: true, models: [...models].sort(), assistantLines: lines };
  } catch (e) {
    return { ok: false, why: e instanceof Fail ? e.why : 'io_error' };
  }
}

/**
 * 回填用:找「kit 当时在工具结果里输出了 `run=<run_id>`(或 `--json` 的 `"run_id":"<run_id>"`)」的会话。只在 `window` 内的 `user` 行里认 tool_result
 * (agent 日后在 assistant 文本里提到 run id 不算);命中的主会话文件与它的子代理转录归到同一个会话 id;**恰好一个会话**才算,否则 `not_found` / `ambiguous_session`。
 * 这只是定位,**不是厂商证据**:厂商仍要再经 {@link readClaudeSessionModels} 读该会话的模型。
 */
export async function discoverClaudeSessionByRun(args: {
  home: string;
  runId: string;
  window: HostWindow;
  limits?: Partial<ClaudeSessionLimits>;
}): Promise<HostDiscoverResult> {
  const limits = { ...DEFAULT_CLAUDE_SESSION_LIMITS, ...args.limits };
  try {
    const hasRun = textMatcher('run_id', args.runId);
    if (hasRun === undefined) throw new Fail('io_error');
    const found = new Set<string>();
    let bytes = 0;
    for (const dir of await projectDirs(args.home, limits)) {
      let entries;
      try {
        entries = await readDir(dir);
      } catch {
        throw new Fail('io_error');
      }
      const candidates: { file: string; session: string }[] = [];
      for (const e of entries) {
        if (e.isFile && !e.isSymbolicLink && e.name.endsWith('.jsonl')) {
          candidates.push({ file: path.join(dir, e.name), session: e.name.slice(0, -6) });
        } else if (e.isDirectory && !e.isSymbolicLink) {
          const sub = path.join(dir, e.name, 'subagents');
          const ds = await lstatOrNull(sub);
          if (ds === null || ds.isSymbolicLink() || !ds.isDirectory()) continue;
          let subs;
          try {
            subs = await readDir(sub);
          } catch {
            throw new Fail('io_error');
          }
          for (const s of subs) {
            if (s.isFile && !s.isSymbolicLink && s.name.endsWith('.jsonl')) {
              candidates.push({ file: path.join(sub, s.name), session: e.name });
            }
          }
        }
      }
      for (const c of candidates) {
        const st = await lstatOrNull(c.file);
        if (st === null || !st.isFile() || st.isSymbolicLink()) continue;
        // 文件最后一次写入早于窗口起点 → 不可能含窗口内的行
        if (st.mtimeMs < args.window.fromMs) continue;
        if (st.size > limits.maxFileBytes) throw new Fail('too_large');
        bytes += st.size;
        if (bytes > limits.maxDiscoverBytes) throw new Fail('too_large');
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(c.session))
          continue;
        let badPending = false;
        await eachLine(c.file, limits, (line) => {
          if (badPending) throw new Fail('bad_line');
          let obj: Record<string, unknown> | undefined;
          try {
            obj = parseLine(line);
          } catch {
            badPending = true;
            return;
          }
          if (obj === undefined || obj['type'] !== 'user') return;
          const ts = typeof obj['timestamp'] === 'string' ? Date.parse(obj['timestamp']) : NaN;
          if (Number.isNaN(ts) || ts < args.window.fromMs || ts > args.window.toMs) return;
          const msg = obj['message'];
          const content = isObj(msg) ? msg['content'] : undefined;
          // 命中行自己声明的会话必须就是这个文件所属的会话(转录被挪错位置 / 拼接别的会话的行 → 不算)
          if (obj['sessionId'] !== c.session) return;
          if (toolResultTexts(content).some(hasRun)) {
            found.add(c.session);
          }
        });
        if (badPending && (await endsWithNewlineOrFail(c.file))) throw new Fail('bad_line');
        if (found.size > 1) throw new Fail('ambiguous_session');
      }
    }
    const only = [...found][0];
    if (only === undefined) throw new Fail('not_found');
    return { ok: true, sessionId: only.replaceAll('-', '') };
  } catch (e) {
    return { ok: false, why: e instanceof Fail ? e.why : 'io_error' };
  }
}
