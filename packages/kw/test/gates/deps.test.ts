import { describe, expect, it } from 'vitest';
import { importsOf, srcFiles, violationsOf } from '../helpers/deps.js';

describe('依赖闸(§14.2):扫描 src/ 的真实 import', () => {
  const files = srcFiles();
  it('扫描不是空转:关键目录都有文件', () => {
    for (const d of ['merge/', 'chunk/', 'evidence/', 'source/', 'fs/', 'ports/']) {
      expect(files.filter((f) => f.rel.startsWith(d)).length, d).toBeGreaterThan(0);
    }
    expect(files.some((f) => importsOf(f.text).length > 0)).toBe(true);
  });
  it('src/ 全部文件零违规(merge/ render/ chunk/ 不 import fs/net/child_process/budget/publish/adapters;adapters/* 不 import budget/approval;node:fs 仅 fs/node-fs.ts)', () => {
    const all = files.flatMap((f) => violationsOf(f.rel, importsOf(f.text)));
    expect(all).toEqual([]);
  });
  it('node:fs 的使用者恰为 fs/node-fs.ts(业务模块不直接 import 驱动)', () => {
    const users = files
      .filter((f) => importsOf(f.text).some((s) => /^(node:)?fs(\/promises)?$/.test(s)))
      .map((f) => f.rel);
    expect(users).toEqual(['fs/node-fs.ts']);
  });
  it('配置只在组合根读取:src/ 不读 process.env / process.argv(1a 无 cli 层)', () => {
    const hits = files.filter((f) => /\bprocess\.(env|argv)\b/.test(f.text)).map((f) => f.rel);
    expect(hits).toEqual([]);
  });
  it('只有 evidence/ 能签发(`.sign(` 调用 / createAuthenticator 引用):其余模块只拿 verify 或类型', () => {
    const signers = files.filter((f) => /\.sign\(/.test(f.text)).map((f) => f.rel);
    expect(signers.every((r) => r.startsWith('evidence/'))).toBe(true);
    const makers = files
      .filter((f) => importsOf(f.text).some((s) => /evidence\/auth/.test(s)))
      .map((f) => f.rel);
    expect(makers.every((r) => r.startsWith('evidence/') || r === 'index.ts')).toBe(true);
  });
  it('端口层零运行时依赖:ports/ 只 import 本目录与类型', () => {
    for (const f of files.filter((x) => x.rel.startsWith('ports/'))) {
      for (const s of importsOf(f.text))
        expect(s.startsWith('.') || s.startsWith('node:'), `${f.rel} -> ${s}`).toBe(true);
      expect(
        importsOf(f.text).filter((s) => !s.startsWith('./')),
        f.rel,
      ).toEqual([]);
    }
  });
});

describe('依赖闸检查器本身(负例:违规样本必须被发现)', () => {
  const bad = (rel: string, code: string): string[] => violationsOf(rel, importsOf(code));
  it('merge/ chunk/ render/ 引 node:fs / net / child_process / budget / publish / adapters', () => {
    expect(bad('merge/x.ts', "import fs from 'node:fs';")).toHaveLength(1);
    expect(bad('chunk/x.ts', "import { connect } from 'node:net';")).toHaveLength(1);
    expect(bad('render/x.ts', "const cp = require('child_process');")).toHaveLength(1);
    expect(bad('merge/x.ts', "import { gate } from '../budget/gate.js';")).toHaveLength(1);
    expect(bad('chunk/x.ts', "const m = await import('../publish/commit.js');")).toHaveLength(1);
    expect(bad('merge/x.ts', "export * from '../adapters/fake.js';")).toHaveLength(1);
    expect(
      bad('merge/x.ts', "import { createAuthenticator } from '../evidence/auth.js';"),
    ).toHaveLength(1);
  });
  it('merge/ render/ chunk/ 引 fs/ 实现(含相对路径与动态 import)', () => {
    expect(bad('merge/x.ts', "import { NodeFs } from '../fs/node-fs.js';")).toHaveLength(1);
    expect(bad('chunk/x.ts', "import { readSmallFile } from '../fs/util.js';")).toHaveLength(1);
    expect(bad('render/x.ts', "const m = await import('../fs/recording-fs.js');")).toHaveLength(1);
    // 同名但不是 fs/ 目录的路径不误报
    expect(bad('merge/x.ts', "import { x } from '../ports/fs.js';")).toEqual([]);
    expect(bad('source/x.ts', "import { readSmallFile } from '../fs/util.js';")).toEqual([]);
  });
  it('adapters/* 引 budget / approval;业务模块引 fs 驱动;任何模块引 http', () => {
    expect(bad('adapters/gateway.ts', "import { reserve } from '../budget/gate.js';")).toHaveLength(
      1,
    );
    expect(
      bad('adapters/gateway.ts', "import { check } from '../approval/check.js';"),
    ).toHaveLength(1);
    expect(bad('source/reader.ts', "import { readFileSync } from 'node:fs';")).toHaveLength(1);
    expect(bad('evidence/x.ts', "import https from 'node:https';")).toHaveLength(1);
  });
  it('正向控制:合法 import 不报;注释里的示例不触发;多行 import 能解析', () => {
    expect(
      bad(
        'merge/x.ts',
        "import type { Fact } from '../ports/types.js';\nimport { sha256Hex } from '../util/hash.js';",
      ),
    ).toEqual([]);
    expect(
      bad(
        'merge/x.ts',
        "// import fs from 'node:fs'\n/* import net from 'node:net' */\nconst a = 1;",
      ),
    ).toEqual([]);
    expect(importsOf("import {\n  a,\n  b,\n} from '../x.js';")).toEqual(['../x.js']);
    expect(bad('fs/node-fs.ts', "import { promises } from 'node:fs';")).toEqual([]);
  });
});
