/**
 * KW7 7a `kw --version`(CONTRACT §21.6 第 1 条):参数组合严格、取值只来自常量、零读写。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RecordingFs } from '../../src/fs/recording-fs.js';
import { versionRequestOf, versionText } from '../../src/cli/version.js';
import { PROTO } from '../../src/remote/protocol.js';
import {
  CONFIG_VERSION,
  CONTRACT_VERSION,
  READ_CONTRACT_VERSIONS,
  TOOL_VERSION,
} from '../../src/util/versions.js';
import { cliEnv } from '../helpers/cli-env.js';
import { PKG_ROOT } from '../helpers/deps.js';
import { MemFs } from '../helpers/mem-fs.js';

/** 宿主:文件系统全程记录,环境变量一读即抛(证明不读 KW_CONFIG)。 */
function quietEnv(): { run: ReturnType<typeof cliEnv>['run']; rec: RecordingFs } {
  const rec = new RecordingFs(new MemFs(1000));
  const env = new Proxy({} as Record<string, string | undefined>, {
    get: (_t, k) => {
      throw new Error(`env read: ${String(k)}`);
    },
  });
  const e = cliEnv({ host: { fs: rec, env } });
  rec.clear();
  return { run: e.run, rec };
}

describe('M-DIST-VERSION-OUTPUT:--version 取值来自常量,参数组合严格', () => {
  // MUTATION-ANCHOR(测试侧): M-DIST-VERSION-OUTPUT
  it('kw --version:人读输出恰一行,退出码 0,零文件操作,不读环境变量', async () => {
    const { run, rec } = quietEnv();
    const r = await run(['--version']);
    expect(r).toEqual({
      code: 0,
      out: `kw ${TOOL_VERSION} (proto ${PROTO}, kw_contract ${CONTRACT_VERSION})\n`,
      err: '',
    });
    expect(rec.events).toEqual([]);
  });

  it('kw --version --json(任意顺序):规范 JSON 一行,键与取值来自常量', async () => {
    const { run, rec } = quietEnv();
    const want =
      JSON.stringify({
        config_version: CONFIG_VERSION,
        kw: TOOL_VERSION,
        kw_contract: CONTRACT_VERSION,
        kw_contract_read: READ_CONTRACT_VERSIONS,
        proto: PROTO,
      }) + '\n';
    for (const argv of [
      ['--version', '--json'],
      ['--json', '--version'],
    ])
      expect(await run(argv), argv.join(' ')).toEqual({ code: 0, out: want, err: '' });
    expect(rec.events).toEqual([]);
  });

  it('--version 与其他参数同时出现 -> E_CONFIG{path:argv},退出码 2,stdout 为空', async () => {
    const { run, rec } = quietEnv();
    for (const argv of [
      ['--version', 'build'],
      ['build', '--version'],
      ['--version', '--version'],
      ['--version', '--json', '--json'],
      ['--config', '/x/kw.yaml', '--version'],
      ['remote-store', '--stdio', '--version'],
      ['leak-scan', '--version'],
      ['setup', 'ssh', '--version'],
    ]) {
      const r = await run(argv);
      expect(r, argv.join(' ')).toEqual({
        code: 2,
        out: '',
        err: 'error: E_CONFIG {"path":"argv","reason":"version_exclusive"}\n',
      });
    }
    expect(rec.events).toEqual([]);
  });

  it('`--` 之后的 --version 属于 leak-scan 的目标子命令,不按版本请求处理', () => {
    expect(versionRequestOf(['leak-scan', '--run-id', 'r', '--', 'build', '--version'])).toBeNull();
    expect(versionRequestOf(['status'])).toBeNull();
    expect(versionRequestOf(['--version'])).toEqual({ json: false });
  });

  it('输出引用常量而非字面量:version.ts 的模板引用 PROTO / CONTRACT_VERSION / TOOL_VERSION,不引用 src/index.ts 的 KW_CONTRACT', () => {
    const src = readFileSync(join(PKG_ROOT, 'src', 'cli', 'version.ts'), 'utf8');
    expect(src).toContain('kw ${TOOL_VERSION} (proto ${PROTO}, kw_contract ${CONTRACT_VERSION})');
    for (const k of [
      'config_version: CONFIG_VERSION',
      'kw: TOOL_VERSION',
      'kw_contract: CONTRACT_VERSION',
      'kw_contract_read: [...READ_CONTRACT_VERSIONS]',
      'proto: PROTO',
    ])
      expect(src, k).toContain(k);
    expect(src).not.toMatch(/\bKW_CONTRACT\b/);
    expect(src).not.toMatch(/from '\.\.\/index\.js'/);
    expect(versionText({ json: false })).toBe(
      `kw ${TOOL_VERSION} (proto ${PROTO}, kw_contract ${CONTRACT_VERSION})\n`,
    );
  });
});
