import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeFs } from '../../src/fs/node-fs.js';
import { scanSurfaces } from '../../src/leakscan/scan.js';
import type { CaptureReceipt, ChannelId } from '../../src/leakscan/types.js';
import { loadWordSources } from '../../src/leakscan/words.js';
import { sha256Hex } from '../../src/util/hash.js';
import { settled } from '../helpers/settled.js';
import { ENDPOINT, SAMPLE_A, PROBE } from './env.js';

/** 真实文件系统(NodeFs)上的端到端见证:readlink、硬链接、隐藏文件、符号链接根、非 UTF-8 名字。 */
let tmp = '';
let roots: Record<string, string> = {};
let samples = '';
const fs = new NodeFs();
const uid = process.getuid?.() ?? -1;

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'kwleak-')));
  const d = (n: string): string => {
    const p = join(tmp, n);
    mkdirSync(p, { recursive: true });
    return p;
  };
  const f = (n: string): string => {
    const p = join(tmp, n);
    writeFileSync(p, 'clean\n');
    return p;
  };
  mkdirSync(join(tmp, 'words'), { mode: 0o700 });
  samples = join(tmp, 'words', 'samples.txt');
  writeFileSync(samples, `${SAMPLE_A}\n`, { mode: 0o600 });
  chmodSync(samples, 0o600);
  roots = {
    data_dir: d('data'),
    storage_root: d('store'),
    external_out: d('out'),
    proc_stdout: f('stdout.txt'),
    proc_stderr: f('stderr.txt'),
    logs: d('logs'),
    error_output: f('err.txt'),
    batch_artifacts: d('batch'),
    pr_draft: f('draft.md'),
    tool_worktree: d('repo'),
  };
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const receipts = (): Partial<Record<ChannelId, CaptureReceipt>> => {
  const out: Partial<Record<ChannelId, CaptureReceipt>> = {};
  for (const id of [
    'proc_stdout',
    'proc_stderr',
    'logs',
    'error_output',
    'batch_artifacts',
    'pr_draft',
  ] as const) {
    out[id] = {
      channel_id: id,
      root_sha256: sha256Hex(roots[id] as string),
      closed: true,
      capture_id: sha256Hex(`real:${id}`),
    };
  }
  return out;
};
const run = async (over: Record<string, string> = {}) => {
  const vocab = await loadWordSources({
    fs,
    samplesPath: samples,
    uid,
    keySource: () => PROBE,
    endpoint: ENDPOINT,
  });
  return settled(
    scanSurfaces({
      fs,
      vocab,
      runLocation: 'local',
      surfaces: { ...roots, ...over },
      receipts: receipts(),
    }),
  );
};
const p16 = (rel: string): string => sha256Hex(Buffer.from(rel)).slice(0, 16);

describe('真实文件系统上的泄露扫描核心', () => {
  it('干净的树(含隐藏文件、符号链接、硬链接、空目录)-> clean;两次扫描摘要相同', async () => {
    mkdirSync(join(roots['data_dir'] as string, 'empty'));
    writeFileSync(join(roots['data_dir'] as string, '.hidden'), 'nothing');
    writeFileSync(join(roots['data_dir'] as string, 'a.txt'), 'nothing');
    linkSync(
      join(roots['data_dir'] as string, 'a.txt'),
      join(roots['data_dir'] as string, 'a-hard.txt'),
    );
    symlinkSync('does-not-matter', join(roots['data_dir'] as string, 'dangling'));
    const a = await run();
    const b = await run();
    expect(a.ok, JSON.stringify(a)).toBe(true);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.value.verdict).toBe('clean');
    expect(b.value.manifest).toEqual(a.value.manifest);
    const dd = (a.value.manifest ?? []).find((e) => e.channel_id === 'data_dir');
    expect([dd?.dirs, dd?.files]).toEqual([2, 4]); // 根 + empty;.hidden a.txt a-hard.txt dangling
  });

  it('符号链接目标串被当内容扫(不跟随);隐藏文件里的密钥被报出,偏移是字节', async () => {
    symlinkSync(`/nowhere/${PROBE}`, join(roots['logs'] as string, 'lnk'));
    writeFileSync(join(roots['batch_artifacts'] as string, '.secret'), `é ${PROBE}`);
    const r = await run();
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(r.value.verdict).toBe('hit');
    const raw = r.value.hits.filter((h) => h.rule_id === 'word:secret:raw');
    expect(raw).toContainEqual({
      channel_id: 'logs',
      path_sha256_16: p16('lnk'),
      offset: '/nowhere/'.length + PROBE.length - 1,
      rule_id: 'word:secret:raw',
    });
    expect(raw).toContainEqual({
      channel_id: 'batch_artifacts',
      path_sha256_16: p16('.secret'),
      offset: 3 + PROBE.length - 1,
      rule_id: 'word:secret:raw',
    }); // 'é' 占 2 字节 + 空格
  });

  it('NodeFs.readlink 给出原始字节;根是符号链接 -> unsupported_kind', async () => {
    const target = join(tmp, 'rl-target');
    mkdirSync(target);
    const l = join(tmp, 'rl');
    symlinkSync(target, l);
    expect(Buffer.from(await fs.readlink(l)).toString()).toBe(target);
    const r = await run({ external_out: l });
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : (r.detail as { reason: string }).reason).toBe('unsupported_kind');
  });

  it('非 UTF-8 文件名:能建立时扫描失败(不跳过);文件系统本身拒绝(如 APFS)时见证 EILSEQ', async () => {
    const dir = join(roots['storage_root'] as string);
    let created = true;
    let errCode = '';
    try {
      writeFileSync(Buffer.concat([Buffer.from(dir + '/'), Buffer.from([0xff, 0xfe, 0x41])]), 'x');
    } catch (e) {
      created = false;
      errCode = (e as { code?: string }).code ?? '';
    }
    if (created) {
      const r = await run();
      expect(r.ok).toBe(false);
      expect(r.ok ? '' : (r.detail as { reason: string }).reason).toBe('surface_unreadable');
    } else {
      expect(errCode).toBe('EILSEQ');
    }
  });
});
