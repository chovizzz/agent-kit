import { describe, expect, it } from 'vitest';
import {
  FS_ALLOW,
  NET_ALLOW,
  importsOf,
  netImportHits,
  srcFiles,
  violationsOf,
} from '../helpers/deps.js';

/**
 * KW2 裁定 3:断网 / 依赖闸的文件级窄例外。禁止集不变;只放行
 *   adapters/http-transport.ts -> node:http / node:https
 *   adapters/cli-runner.ts     -> node:child_process
 * 每条例外配负例:别的文件引同样的模块仍红;例外文件引例外之外的网络 / 子进程模块仍红(交叉)。
 */
const bad = (rel: string, code: string): string[] => violationsOf(rel, importsOf(code));

describe('依赖闸:http 传输文件的窄例外', () => {
  it('adapters/http-transport.ts 可引 node:http / node:https(两种写法)', () => {
    expect(bad('adapters/http-transport.ts', "import http from 'node:http';")).toEqual([]);
    expect(bad('adapters/http-transport.ts', "import https from 'https';")).toEqual([]);
  });
  it('负例:同目录其他文件引 http / https 仍红', () => {
    for (const rel of [
      'adapters/http-adapter.ts',
      'adapters/fake.ts',
      'adapters/http-transport2.ts',
    ])
      expect(bad(rel, "import http from 'node:http';"), rel).toHaveLength(1);
    expect(bad('cli/compose.ts', "import https from 'node:https';")).toHaveLength(1);
    expect(bad('evidence/x.ts', "import http from 'node:http';")).toHaveLength(1);
  });
  it('负例(交叉):http-transport.ts 引 child_process / net / tls / dns / http2 / dgram 仍红', () => {
    for (const m of ['child_process', 'net', 'tls', 'dns', 'http2', 'dgram', 'worker_threads'])
      expect(bad('adapters/http-transport.ts', `import x from 'node:${m}';`), m).toHaveLength(1);
  });
  it('负例:子目录同名文件不继承例外', () => {
    expect(bad('adapters/sub/http-transport.ts', "import http from 'node:http';")).toHaveLength(1);
  });
});

describe('依赖闸:cli-runner 的窄例外', () => {
  it('adapters/cli-runner.ts 可引 node:child_process', () => {
    expect(bad('adapters/cli-runner.ts', "import cp from 'node:child_process';")).toEqual([]);
    expect(bad('adapters/cli-runner.ts', "const c = require('child_process');")).toEqual([]);
  });
  it('负例:其他文件引 child_process 仍红(含 http-transport.ts)', () => {
    for (const rel of ['adapters/claude-cli.ts', 'adapters/http-transport.ts', 'cli/compose.ts'])
      expect(bad(rel, "import cp from 'node:child_process';"), rel).toHaveLength(1);
  });
  it('负例(交叉):cli-runner.ts 引 http / https / net / tls / dns 仍红', () => {
    for (const m of ['http', 'https', 'net', 'tls', 'dns', 'dgram'])
      expect(bad('adapters/cli-runner.ts', `import x from 'node:${m}';`), m).toHaveLength(1);
  });
  it('例外不放宽其他规则:这两个文件引 budget / approval 仍红', () => {
    expect(bad('adapters/http-transport.ts', "import x from '../budget/gate.js';")).toHaveLength(1);
    expect(bad('adapters/cli-runner.ts', "import x from '../approval/check.js';")).toHaveLength(1);
  });
});

describe('断网源码断言(offline.test.ts 同源)的例外判定 netImportHits', () => {
  const f = (rel: string, text: string): { rel: string; text: string } => ({ rel, text });
  it('例外文件内的允许模块不计;其余全部计入', () => {
    expect(
      netImportHits([
        f(
          'adapters/http-transport.ts',
          "import http from 'node:http';\nimport https from 'node:https';",
        ),
        f('adapters/cli-runner.ts', "import cp from 'node:child_process';"),
      ]),
    ).toEqual([]);
    expect(netImportHits([f('adapters/x.ts', "import http from 'node:http';")])).toEqual([
      'adapters/x.ts: node:http',
    ]);
    expect(netImportHits([f('adapters/http-transport.ts', "import net from 'node:net';")])).toEqual(
      ['adapters/http-transport.ts: node:net'],
    );
    expect(netImportHits([f('adapters/cli-runner.ts', "import h from 'node:https';")])).toEqual([
      'adapters/cli-runner.ts: node:https',
    ]);
  });
});

describe('依赖闸:采集启动助手与启动方的窄例外(KW5 S5.5-c1)', () => {
  const CP = ['adapters/capture-spawn.ts', 'adapters/capture-helper.ts'];
  const FS = ['adapters/capture-helper.ts', 'adapters/capture-probe.ts', 'adapters/fs-watch.ts'];
  it('capture-spawn.ts / capture-helper.ts 可引 node:child_process;例外清单恰好是这两个加上 cli-runner', () => {
    for (const rel of CP)
      expect(bad(rel, "import { spawn } from 'node:child_process';"), rel).toEqual([]);
    expect(
      Object.keys(NET_ALLOW)
        .filter((k) => NET_ALLOW[k]?.includes('child_process'))
        .sort(),
    ).toEqual([
      'adapters/capture-helper.ts',
      'adapters/capture-spawn.ts',
      'adapters/cli-runner.ts',
      'remote/ssh-transport.ts',
    ]);
  });
  it('负例:同目录其他文件 / 子目录同名文件 / 其他目录引 child_process 仍红', () => {
    for (const rel of [
      'adapters/capture-protocol.ts',
      'adapters/fs-watch.ts',
      'adapters/capture-spawn2.ts',
      'adapters/sub/capture-helper.ts',
      'leakscan/attempt-end.ts',
      'ports/capture.ts',
      // S5.5-c2:探针入口 / 自测 / 编排器 / CLI / 组合根都不得引 child_process(子进程只经注入的 CapturePort)
      'adapters/capture-probe.ts',
      'leakscan/selftest.ts',
      'leakscan/runner.ts',
      'cli/leak-scan.ts',
      'cli/bin.ts',
    ])
      expect(bad(rel, "import { spawn } from 'node:child_process';"), rel).toHaveLength(1);
  });
  it('负例(交叉):这两个文件引 http / https / net / tls / dns / dgram / worker_threads / cluster / vm 仍红', () => {
    for (const rel of CP)
      for (const m of [
        'http',
        'https',
        'net',
        'tls',
        'dns',
        'dgram',
        'worker_threads',
        'cluster',
        'vm',
      ])
        expect(bad(rel, `import x from 'node:${m}';`), `${rel} ${m}`).toHaveLength(1);
  });
  it('node:fs 的文件级例外:capture-helper.ts / capture-probe.ts / fs-watch.ts 可引 node:fs(两种写法);其余一律仍红', () => {
    expect(Object.keys(FS_ALLOW).sort()).toEqual([...FS].sort());
    for (const rel of FS) {
      expect(bad(rel, "import { openSync } from 'node:fs';"), rel).toEqual([]);
      expect(bad(rel, "import { openSync } from 'fs';"), rel).toEqual([]);
    }
  });
  it('负例:capture-spawn.ts / capture-protocol.ts / 其他 adapters / leakscan / ports 引 node:fs 仍红;例外文件引 fs/promises 仍红', () => {
    for (const rel of [
      'adapters/capture-spawn.ts',
      'adapters/capture-protocol.ts',
      'adapters/cli-runner.ts',
      'adapters/sub/fs-watch.ts',
      'leakscan/worktree-watch.ts',
      'ports/capture.ts',
    ])
      expect(bad(rel, "import { openSync } from 'node:fs';"), rel).toHaveLength(1);
    for (const rel of FS)
      expect(bad(rel, "import { open } from 'node:fs/promises';"), rel).toHaveLength(1);
  });
  it('例外不放宽其他规则:这些文件引 budget / approval 仍红;netImportHits 只豁免各自的模块', () => {
    for (const rel of [...CP, 'adapters/fs-watch.ts'])
      expect(bad(rel, "import x from '../budget/gate.js';"), rel).toHaveLength(1);
    const f = (rel: string, text: string): { rel: string; text: string } => ({ rel, text });
    expect(
      netImportHits([
        f('adapters/capture-spawn.ts', "import cp from 'node:child_process';"),
        f('adapters/capture-helper.ts', "import cp from 'node:child_process';"),
      ]),
    ).toEqual([]);
    expect(
      netImportHits([f('adapters/fs-watch.ts', "import cp from 'node:child_process';")]),
    ).toEqual(['adapters/fs-watch.ts: node:child_process']);
    expect(netImportHits([f('adapters/capture-helper.ts', "import n from 'node:net';")])).toEqual([
      'adapters/capture-helper.ts: node:net',
    ]);
  });
});

describe('依赖闸:ssh 传输的窄例外(KW6 6a3)', () => {
  it('remote/ssh-transport.ts 可引 node:child_process(两种写法)', () => {
    expect(bad('remote/ssh-transport.ts', "import { spawn } from 'node:child_process';")).toEqual(
      [],
    );
    expect(bad('remote/ssh-transport.ts', "const c = require('child_process');")).toEqual([]);
  });
  it('负例:同目录其他文件 / 子目录同名文件 / 组合根与 setup 引 child_process 仍红', () => {
    for (const rel of [
      'remote/server.ts',
      'remote/protocol.ts',
      'remote/orchestrate.ts',
      'remote/sub/ssh-transport.ts',
      'remote/ssh-transport2.ts',
      'cli/remote-store.ts',
      'cli/setup.ts',
      'setup/ssh.ts',
    ])
      expect(bad(rel, "import { spawn } from 'node:child_process';"), rel).toHaveLength(1);
  });
  it('负例(交叉):ssh-transport.ts 引 http / https / net / tls / dns / dgram / worker_threads 仍红', () => {
    for (const m of ['http', 'https', 'net', 'tls', 'dns', 'dgram', 'worker_threads'])
      expect(bad('remote/ssh-transport.ts', `import x from 'node:${m}';`), m).toHaveLength(1);
  });
  it('netImportHits 只豁免它的 child_process', () => {
    const f = (rel: string, text: string): { rel: string; text: string } => ({ rel, text });
    expect(
      netImportHits([f('remote/ssh-transport.ts', "import { spawn } from 'node:child_process';")]),
    ).toEqual([]);
    expect(netImportHits([f('remote/ssh-transport.ts', "import n from 'node:net';")])).toEqual([
      'remote/ssh-transport.ts: node:net',
    ]);
    expect(netImportHits([f('remote/server.ts', "import cp from 'node:child_process';")])).toEqual([
      'remote/server.ts: node:child_process',
    ]);
  });
});

describe('依赖闸:ssh 信任文件测试缝只在传输层与测试装配(KW6 6a3)', () => {
  const files = srcFiles();
  it('固定 known_hosts / 身份文件的选项只出现在 remote/ssh-transport.ts', () => {
    const hits = files
      .filter((f) =>
        /UserKnownHostsFile|GlobalKnownHostsFile|IdentityAgent|IdentitiesOnly/.test(f.text),
      )
      .map((f) => f.rel);
    expect(hits).toEqual(['remote/ssh-transport.ts']);
  });
  it('生产组合根(cli/bin.ts)不设 sshPorts 测试缝;读它的只有 cli/remote-wiring.ts(sshPortsOf,setup 与远端装配共用)', () => {
    const bin = files.find((f) => f.rel === 'cli/bin.ts');
    expect(bin).toBeDefined();
    expect(bin?.text).not.toMatch(/sshPorts/);
    const readers = files
      .filter((f) => f.rel !== 'cli/host.ts' && /\bsshPorts\b/.test(f.text))
      .map((f) => f.rel);
    expect(readers).toEqual(['cli/remote-wiring.ts']);
  });
  it('6b3-3:生产组合根(cli/bin.ts)不设 objectSend 测试缝;读它的只有 cloudflare 的两处装配', () => {
    const bin = files.find((f) => f.rel === 'cli/bin.ts');
    expect(bin).toBeDefined();
    expect(bin?.text).not.toMatch(/objectSend/);
    const readers = files
      .filter((f) => f.rel !== 'cli/host.ts' && /\bobjectSend\b/.test(f.text))
      .map((f) => f.rel);
    expect(readers).toEqual(['cli/remote-purge.ts', 'cli/remote-wiring.ts']);
  });
  it('ssh 的参数只在 sshArgv 组装:别处不出现 StrictHostKeyChecking', () => {
    const hits = files.filter((f) => /StrictHostKeyChecking/.test(f.text)).map((f) => f.rel);
    expect(hits).toEqual(['remote/ssh-transport.ts']);
  });
});

describe('依赖闸:对象存储生产发送端的窄例外(KW6 6b3)', () => {
  it('object/https-send.ts 可引 node:https(两种写法);引 https 的例外恰好是它与 http 传输', () => {
    expect(bad('object/https-send.ts', "import https from 'node:https';")).toEqual([]);
    expect(bad('object/https-send.ts', "import https from 'https';")).toEqual([]);
    expect(
      Object.keys(NET_ALLOW)
        .filter((k) => NET_ALLOW[k]?.includes('https'))
        .sort(),
    ).toEqual(['adapters/http-transport.ts', 'object/https-send.ts']);
  });
  it('负例:同目录其他文件、子目录同名文件、其他目录引 https 仍红', () => {
    for (const rel of [
      'object/s3.ts',
      'object/publish-target.ts',
      'object/purge.ts',
      'object/https-send2.ts',
      'object/sub/https-send.ts',
      'remote/orchestrate.ts',
      'cli/compose.ts',
    ])
      expect(bad(rel, "import https from 'node:https';"), rel).toHaveLength(1);
  });
  it('负例(交叉):https-send.ts 引明文 http / net / tls / dns / http2 / dgram / child_process 仍红', () => {
    for (const m of ['http', 'net', 'tls', 'dns', 'http2', 'dgram', 'child_process', 'vm'])
      expect(bad('object/https-send.ts', `import x from 'node:${m}';`), m).toHaveLength(1);
    expect(
      bad('object/https-send.ts', "import type { IncomingMessage } from 'node:http';"),
    ).toHaveLength(1);
  });
  it('netImportHits 只豁免它的 https', () => {
    const f = (rel: string, text: string): { rel: string; text: string } => ({ rel, text });
    expect(netImportHits([f('object/https-send.ts', "import https from 'node:https';")])).toEqual(
      [],
    );
    expect(netImportHits([f('object/https-send.ts', "import http from 'node:http';")])).toEqual([
      'object/https-send.ts: node:http',
    ]);
    expect(netImportHits([f('object/s3.ts', "import https from 'node:https';")])).toEqual([
      'object/s3.ts: node:https',
    ]);
  });
});
