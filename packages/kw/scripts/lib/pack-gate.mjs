// kw 打包门禁的纯判定(CONTRACT §21.1 第 2–4 条)。输入是 tgz 的字节与期望集合,输出是判定;零 IO。
// 独立实现:不复用仓库根的发布脚本(§21.3 M-DIST-MAIN-UNTOUCHED),主包改脚本时不连带 kw。
// 判定只对同一份字节做:先算摘要并与给定摘要比对,再解包、核白名单、核条目类型、核内置依赖、做文本扫描。
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const KW_PACKAGE_NAME = '@chovizzz/kw';
export const BIN_ENTRY = 'bin/kw.mjs';
/** 清单、入口与用户文档:恰为这几个文件。 */
export const FIXED_ENTRIES = Object.freeze([
  'package.json',
  'README.md',
  'LICENSE',
  BIN_ENTRY,
  'docs/INSTALL.md',
  'docs/SETUP-gateway.md',
  'docs/SETUP-ssh.md',
  'docs/SETUP-cloudflare.md',
]);
/** 查询 Worker 部署包(§21.13):编译入口与产物目录,与 `tsconfig.worker.json` 同一口径。 */
export const WORKER_ENTRY = 'worker/index.ts';
export const WORKER_DIST = 'dist-worker';
export const BUNDLED_PREFIX = 'node_modules/yaml/';
/** 规则文件必须含的规则编号(缺一条 = 规则不完整 = 拒,不当作零命中)。 */
export const REQUIRED_RULE_IDS = Object.freeze([
  'private_path',
  'email',
  'internal_host',
  'private_ipv4',
  'credential_pem',
  'credential_token',
  'long_mixed_run',
]);

export class PackGateError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/** @param {Uint8Array} bytes */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const EXACT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

// ---------- tar ----------

/** @param {Uint8Array} b @param {number} off @param {number} len */
const field = (b, off, len) => {
  const s = b.subarray(off, off + len);
  const nul = s.indexOf(0);
  return Buffer.from(nul < 0 ? s : s.subarray(0, nul)).toString('utf8');
};

/** @param {Uint8Array} b @param {number} off @param {number} len */
const octal = (b, off, len) => {
  const t = field(b, off, len).trim();
  if (!/^[0-7]+$/.test(t)) throw new PackGateError('tar:bad_number');
  return parseInt(t, 8);
};

/** @param {Buffer} buf */
function paxRecords(buf) {
  /** @type {Record<string, string>} */
  const out = {};
  let rest = buf;
  while (rest.length > 0) {
    const sp = rest.indexOf(0x20);
    const lenText = sp > 0 ? rest.subarray(0, sp).toString('latin1') : '';
    if (!/^[1-9]\d*$/.test(lenText)) throw new PackGateError('tar:bad_pax');
    const len = Number(lenText);
    if (len > rest.length || rest[len - 1] !== 0x0a) throw new PackGateError('tar:bad_pax');
    const kv = rest.subarray(sp + 1, len - 1).toString('utf8');
    const eq = kv.indexOf('=');
    if (eq <= 0) throw new PackGateError('tar:bad_pax');
    out[kv.slice(0, eq)] = kv.slice(eq + 1);
    rest = rest.subarray(len);
  }
  return out;
}

/** pax 扩展头里允许出现的键;其余(xattr、全局头等)= 拒。 */
const PAX_KEYS = new Set([
  'path',
  'size',
  'mtime',
  'atime',
  'ctime',
  'uid',
  'gid',
  'uname',
  'gname',
]);

/**
 * 解包(gzip + ustar)。每个条目返回 `{path, type, mode, data}`;`path` 为原样(含 `package/` 前缀)。
 * 头校验和不符、长度越界、未知扩展头 → 抛 `PackGateError`。
 * @param {Uint8Array} tgz
 */
export function readTarEntries(tgz) {
  let tar;
  try {
    tar = gunzipSync(tgz);
  } catch {
    throw new PackGateError('tar:gunzip');
  }
  /** @type {{path: string; type: string; mode: number; data: Buffer}[]} */
  const entries = [];
  /** @type {Record<string, string> | null} */
  let pax = null;
  let off = 0;
  for (;;) {
    if (off + 512 > tar.length) throw new PackGateError('tar:truncated');
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (octal(h, 148, 8) !== sum) throw new PackGateError('tar:checksum');
    const type = String.fromCharCode(h[156]);
    const size = octal(h, 124, 12);
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new PackGateError('tar:truncated');
    const data = tar.subarray(dataStart, dataEnd);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      if (pax !== null) throw new PackGateError('tar:bad_pax');
      pax = paxRecords(data);
      for (const k of Object.keys(pax))
        if (!PAX_KEYS.has(k)) throw new PackGateError(`tar:pax_key:${k}`);
      continue;
    }
    if (type === 'g' || type === 'L' || type === 'K')
      throw new PackGateError(`tar:unsupported_header:${type}`);
    const magic = field(h, 257, 6);
    const prefix = magic === 'ustar' ? field(h, 345, 155) : '';
    const name = field(h, 0, 100);
    let path = prefix === '' ? name : `${prefix}/${name}`;
    if (pax !== null) {
      if (pax['path'] !== undefined) path = pax['path'];
      if (pax['size'] !== undefined && Number(pax['size']) !== size)
        throw new PackGateError('tar:bad_pax');
      pax = null;
    }
    entries.push({ path, type, mode: octal(h, 100, 8), data });
  }
  if (pax !== null) throw new PackGateError('tar:bad_pax');
  return entries;
}

// ---------- 扫描规则 ----------

const RULE_KEYS = {
  regex: ['flags', 'id', 'kind', 'pattern'],
  mixed_run: ['exempt_lower_hex_lengths', 'id', 'kind', 'min_length'],
};
const ALLOW_KEYS = ['path_prefix', 'rule', 'sha256_prefix16'];

/** @param {unknown} o */
const isObj = (o) => typeof o === 'object' && o !== null && !Array.isArray(o);
/** @param {object} o @param {string[]} keys */
const sameKeys = (o, keys) => JSON.stringify(Object.keys(o).sort()) === JSON.stringify(keys);

/**
 * 解析并校验规则文件文本。形状不符、正则编译失败、缺必需规则 → 抛 `PackGateError('rules:…')`。
 * @param {string} text
 */
export function parseScanRules(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new PackGateError('rules:json');
  }
  if (!isObj(doc) || !sameKeys(doc, ['allow', 'rules', 'version']) || doc.version !== 1)
    throw new PackGateError('rules:shape');
  if (!Array.isArray(doc.rules) || !Array.isArray(doc.allow))
    throw new PackGateError('rules:shape');
  /** @type {Map<string, {id: string; test: (t: string) => string[]}>} */
  const rules = new Map();
  for (const r of doc.rules) {
    if (!isObj(r) || typeof r.kind !== 'string' || !(r.kind in RULE_KEYS))
      throw new PackGateError('rules:shape');
    if (!sameKeys(r, RULE_KEYS[r.kind]) || typeof r.id !== 'string' || rules.has(r.id))
      throw new PackGateError('rules:shape');
    if (r.kind === 'regex') {
      if (typeof r.pattern !== 'string' || typeof r.flags !== 'string' || !/^[iu]*$/.test(r.flags))
        throw new PackGateError('rules:shape');
      let re;
      try {
        re = new RegExp(r.pattern, `${r.flags}g`);
      } catch {
        throw new PackGateError(`rules:regex:${r.id}`);
      }
      rules.set(r.id, { id: r.id, test: (t) => [...t.matchAll(re)].map((m) => m[0]) });
    } else {
      const min = r.min_length;
      const ex = r.exempt_lower_hex_lengths;
      if (!Number.isSafeInteger(min) || min < 8) throw new PackGateError('rules:shape');
      if (!Array.isArray(ex) || !ex.every((n) => Number.isSafeInteger(n) && n > 0))
        throw new PackGateError('rules:shape');
      const re = new RegExp(`[A-Za-z0-9]{${min},}`, 'g');
      rules.set(r.id, {
        id: r.id,
        test: (t) =>
          [...t.matchAll(re)]
            .map((m) => m[0])
            .filter((s) => /[A-Za-z]/.test(s) && /\d/.test(s))
            .filter((s) => !(/^[0-9a-f]+$/.test(s) && ex.includes(s.length))),
      });
    }
  }
  for (const id of REQUIRED_RULE_IDS)
    if (!rules.has(id)) throw new PackGateError(`rules:missing:${id}`);
  const allow = doc.allow.map((a) => {
    if (!isObj(a) || !sameKeys(a, ALLOW_KEYS)) throw new PackGateError('rules:shape');
    if (typeof a.rule !== 'string' || !rules.has(a.rule)) throw new PackGateError('rules:shape');
    if (typeof a.path_prefix !== 'string' || a.path_prefix === '')
      throw new PackGateError('rules:shape');
    if (typeof a.sha256_prefix16 !== 'string' || !/^[0-9a-f]{16}$/.test(a.sha256_prefix16))
      throw new PackGateError('rules:shape');
    return { rule: a.rule, path_prefix: a.path_prefix, sha256_prefix16: a.sha256_prefix16 };
  });
  return { rules: [...rules.values()], allow };
}

/**
 * 对一个文本条目跑全部规则;放行项只在「规则相同、路径前缀相同、命中串的 sha256 前 16 位相同」时生效。
 * @param {ReturnType<typeof parseScanRules>} rs @param {string} path @param {string} text
 */
export function scanEntry(rs, path, text) {
  /** @type {string[]} */
  const hits = [];
  for (const r of rs.rules) {
    for (const s of r.test(text)) {
      const d = sha256Hex(Buffer.from(s, 'utf8')).slice(0, 16);
      const allowed = rs.allow.some(
        (a) => a.rule === r.id && path.startsWith(a.path_prefix) && a.sha256_prefix16 === d,
      );
      if (!allowed) hits.push(`scan:${r.id}:${path}`);
    }
  }
  return hits;
}

// ---------- 期望集合 ----------

/** 源码里的导入写法:`import / export … from`(含 `import type`)、纯副作用导入、类型位置的 `import('…')`。 */
const IMPORT_SPECS = Object.freeze([
  /\b(?:import|export)\b[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]/g,
]);

/**
 * `tsc` 按 `tsconfig.worker.json` 从入口编译时写出产物的全部源文件:沿全部相对导入走一遍,类型导入指向的模块
 * 也会写出产物。只认 git 跟踪的 `src/`、`worker/` 下的 `.ts`;别的相对说明符 → 抛(映射关系不明时不猜)。
 * 这份推导与真实构建互相独立:漏读或多读一条导入,门禁就以 `missing:` / `extra:` 判红。
 * @param {readonly string[]} tracked @param {(path: string) => string} readSource
 */
export function workerProgram(tracked, readSource) {
  const have = new Set(tracked);
  /** @type {Set<string>} */
  const seen = new Set();
  const queue = [WORKER_ENTRY];
  while (queue.length > 0) {
    const f = /** @type {string} */ (queue.pop());
    if (seen.has(f)) continue;
    if (!have.has(f) || !/^(?:src|worker)\/.*(?<!\.d)\.ts$/.test(f))
      throw new PackGateError('expected:worker_closure');
    seen.add(f);
    const text = readSource(f)
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const re of IMPORT_SPECS)
      for (const m of text.matchAll(re)) {
        const spec = m[1];
        if (!spec.startsWith('.')) continue;
        if (!spec.endsWith('.js')) throw new PackGateError('expected:worker_closure');
        // MUTATION-ANCHOR: M-DIST-PACK-WORKER-CLOSURE(不沿导入走 -> 期望集合只剩入口,真实产物判 extra)
        queue.push(posix.join(posix.dirname(f), `${spec.slice(0, -'.js'.length)}.ts`));
      }
  }
  return seen;
}

/**
 * 由仓库里的文件清单(`git ls-files` 的结果,相对包目录)、`tsconfig.build.json`、`tsconfig.worker.json` 与
 * Worker 源码得出期望集合。构建配置的形状不是「src → dist、只收 src 下 .ts」,或 Worker 配置不是
 * 「入口 worker/index.ts → dist-worker」→ 抛(映射关系不明时不猜)。
 * @param {{
 *   tracked: readonly string[];
 *   buildConfig: unknown;
 *   workerConfig: unknown;
 *   readSource: (path: string) => string;
 * }} input
 */
export function expectedSets(input) {
  const c = input.buildConfig;
  const co = isObj(c) && isObj(c.compilerOptions) ? c.compilerOptions : null;
  if (
    co === null ||
    co.rootDir !== 'src' ||
    co.outDir !== 'dist' ||
    JSON.stringify(c.include) !== JSON.stringify(['src/**/*.ts'])
  )
    throw new PackGateError('expected:build_config');
  const w = input.workerConfig;
  const wo = isObj(w) && isObj(w.compilerOptions) ? w.compilerOptions : null;
  if (
    wo === null ||
    wo.rootDir !== '.' ||
    wo.outDir !== WORKER_DIST ||
    JSON.stringify(w.files) !== JSON.stringify([WORKER_ENTRY]) ||
    JSON.stringify(w.include) !== '[]'
  )
    throw new PackGateError('expected:worker_config');
  const worker = new Set(
    [...workerProgram(input.tracked, input.readSource)].map(
      (f) => `${WORKER_DIST}/${f.slice(0, -'.ts'.length)}.js`,
    ),
  );
  const dist = new Set();
  const synthetic = new Set();
  const skill = new Set();
  for (const f of input.tracked) {
    if (f.startsWith('src/') && f.endsWith('.ts') && !f.endsWith('.d.ts'))
      dist.add(`dist/${f.slice('src/'.length, -'.ts'.length)}.js`);
    else if (f.startsWith('examples/synthetic/')) synthetic.add(f);
    else if (f.startsWith('skill/')) skill.add(f);
  }
  if (dist.size === 0 || synthetic.size === 0 || skill.size === 0)
    throw new PackGateError('expected:empty');
  return { dist, worker, synthetic, skill };
}

// ---------- 判定 ----------

/** @param {string} p */
const badPath = (p) =>
  p === '' ||
  p.startsWith('/') ||
  p.includes('\\') ||
  p.split('/').some((c) => c === '' || c === '.' || c === '..');

/**
 * 门禁主判定。`problems` 为空 = 通过。
 * @param {{
 *   tgz: Uint8Array;
 *   expectedSha256: string | undefined;
 *   expected: ReturnType<typeof expectedSets>;
 *   rules: ReturnType<typeof parseScanRules>;
 * }} input
 */
export function checkPack(input) {
  /** @type {string[]} */
  const problems = [];
  const sha256 = sha256Hex(input.tgz);
  // MUTATION-ANCHOR: M-DIST-TGZ-DIGEST(不核摘要 / 空摘要放行 -> 门禁后替换的 tgz 仍判通过)
  if (input.expectedSha256 === undefined || !SHA256_RE.test(input.expectedSha256))
    return { ok: false, sha256, entries: 0, problems: ['digest:missing'] };
  if (input.expectedSha256 !== sha256)
    return { ok: false, sha256, entries: 0, problems: ['digest:mismatch'] };
  let raw;
  try {
    raw = readTarEntries(input.tgz);
  } catch (e) {
    return {
      ok: false,
      sha256,
      entries: 0,
      problems: [e instanceof PackGateError ? e.reason : 'tar:error'],
    };
  }
  /** @type {Map<string, {type: string; mode: number; data: Buffer}>} */
  const byPath = new Map();
  for (const e of raw) {
    if (!e.path.startsWith('package/')) {
      problems.push(`path:${e.path}`);
      continue;
    }
    const rel = e.path.slice('package/'.length);
    if (badPath(rel)) {
      problems.push(`path:${e.path}`);
      continue;
    }
    if (byPath.has(rel)) {
      problems.push(`duplicate:${rel}`);
      continue;
    }
    byPath.set(rel, e);
    // MUTATION-ANCHOR: M-DIST-PACK-ENTRY-KIND(放行非常规文件 / 特殊权限位 -> 符号链接或 setuid 条目进包)
    if (e.type !== '0' && e.type !== '\0') problems.push(`kind:${rel}`);
    if ((e.mode & 0o7000) !== 0) problems.push(`mode:${rel}`);
  }
  const bin = byPath.get(BIN_ENTRY);
  if (bin !== undefined && (bin.mode & 0o7777) !== 0o755) problems.push(`mode:${BIN_ENTRY}`);

  // MUTATION-ANCHOR: M-DIST-PACK-WHITELIST(白名单放宽 -> test/、.map、.env 等进包不再判红)
  const fixed = new Set(FIXED_ENTRIES);
  for (const rel of byPath.keys()) {
    const allowed =
      fixed.has(rel) ||
      input.expected.dist.has(rel) ||
      input.expected.worker.has(rel) ||
      input.expected.synthetic.has(rel) ||
      input.expected.skill.has(rel) ||
      (rel.startsWith(BUNDLED_PREFIX) &&
        !rel.slice(BUNDLED_PREFIX.length).split('/').includes('node_modules'));
    if (!allowed) problems.push(`extra:${rel}`);
  }
  for (const want of [
    ...fixed,
    ...input.expected.dist,
    // MUTATION-ANCHOR: M-DIST-PACK-WORKER(部署包不作必需项 -> 没跑 build:worker 打出的包仍通过)
    ...input.expected.worker,
    ...input.expected.synthetic,
    ...input.expected.skill,
  ])
    if (!byPath.has(want)) problems.push(`missing:${want}`);

  // 内置依赖:恰为 yaml,版本等于 package.json 的精确版本,入口文件在包内
  // MUTATION-ANCHOR: M-DIST-PACK-BUNDLED(不核内置版本 / 不核别无他包 -> 版本不符或多带一个包仍通过)
  const json = (rel) => {
    const e = byPath.get(rel);
    if (e === undefined) return null;
    try {
      return JSON.parse(e.data.toString('utf8'));
    } catch {
      return null;
    }
  };
  const pkg = json('package.json');
  if (!isObj(pkg)) problems.push('manifest:unreadable');
  else {
    // MUTATION-ANCHOR: M-DIST-PUBLISH-NAME(不核包名 -> 名为主包的 tgz 也能过门禁)
    if (pkg.name !== KW_PACKAGE_NAME) problems.push('manifest:name');
    const deps = pkg.dependencies;
    const ver = isObj(deps) && sameKeys(deps, ['yaml']) ? deps.yaml : undefined;
    if (typeof ver !== 'string' || !EXACT_SEMVER_RE.test(ver))
      problems.push('bundled:dependencies');
    if (JSON.stringify(pkg.bundleDependencies) !== JSON.stringify(['yaml']))
      problems.push('bundled:declaration');
    const y = json(`${BUNDLED_PREFIX}package.json`);
    if (!isObj(y) || y.name !== 'yaml') problems.push('bundled:missing');
    else {
      if (y.version !== ver) problems.push('bundled:version');
      const main = typeof y.main === 'string' ? y.main.replace(/^\.\//, '') : '';
      if (main === '' || !byPath.has(`${BUNDLED_PREFIX}${main}`)) problems.push('bundled:main');
    }
  }

  // 文本扫描:全部条目都按文本扫(含 NUL 的条目也扫,不以「像二进制」为由跳过)
  // MUTATION-ANCHOR: M-DIST-PACK-SCAN(跳过扫描 / 吞掉命中 -> 合成私有路径或凭据形状进包不判红)
  for (const [rel, e] of byPath)
    problems.push(...scanEntry(input.rules, rel, e.data.toString('utf8')));
  return { ok: problems.length === 0, sha256, entries: byPath.size, problems };
}
